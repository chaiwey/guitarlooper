import { AudioEngine } from '../audio/engine.ts';
import { LoopRecorder } from '../audio/recorder.ts';
import { LoopTrack } from '../audio/track.ts';
import {
  framesToSeconds,
  nextBoundary,
  overdubWindow,
  phaseAt,
  type TransportState,
} from '../audio/transport.ts';

/**
 * Transport and track state. Owns the engine, the rolling recorder, and the
 * tracks; the UI reads from here and never touches audio objects directly.
 */

export const TRACK_COUNT = 6;

/** Fire the auto-close just past the boundary, so the cycle is fully elapsed. */
const AUTO_CLOSE_MARGIN_MS = 25;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Scheduling lead. Long enough that the audio thread reliably picks the start
 *  up, short enough to be imperceptible at the loop seam. */
const SCHEDULE_LOOKAHEAD_SEC = 0.02;

export interface LooperSnapshot {
  state: TransportState;
  armedTrack: number;
  loopFrames: number;
  loopSeconds: number;
  tracks: {
    index: number;
    empty: boolean;
    muted: boolean;
    soloed: boolean;
    peaks: Float32Array | null;
  }[];
}

export class Looper {
  readonly engine = new AudioEngine();

  private recorderInstance: LoopRecorder | null = null;
  private tracks: LoopTrack[] = [];
  private listeners = new Set<() => void>();

  private state: TransportState = 'idle';
  private armedTrack = 0;
  private soloed = new Set<number>();

  /** Length of the master loop in frames. Set by the first recording. */
  private loopFrames = 0;
  /** AudioContext time of loop phase zero. */
  private loopStartTime = 0;
  /** Frame at which the in-progress take began. */
  private takeStartFrame = 0;
  /** Samples of each track's last take, kept for redrawing waveforms. */
  private takeSamples: (Float32Array | null)[] = [];
  /** Round-trip latency compensation, in frames. See audio/latency.ts. */
  private latencyOffsetFrames = 0;
  /** Guards the async tail of finishTake against a second record press. */
  private finalizing = false;
  /** Pending auto-close for an overdub, cancelled if you stop it by hand. */
  private autoCloseTimer: number | null = null;

  /** Exposed so calibration can slice the same rolling history. */
  get recorder(): LoopRecorder | null {
    return this.recorderInstance;
  }

  get transportState(): TransportState {
    return this.state;
  }

  get latencyOffsetMs(): number {
    return this.sampleRate > 0
      ? (this.latencyOffsetFrames / this.sampleRate) * 1000
      : 0;
  }

  setLatencyOffsetMs(ms: number): void {
    this.latencyOffsetFrames = Math.round((ms / 1000) * this.sampleRate);
  }

  get sampleRate(): number {
    return this.engine.sampleRate;
  }

  get loopDuration(): number {
    return this.loopFrames > 0 ? this.loopFrames / this.sampleRate : 0;
  }

  get hasLoop(): boolean {
    return this.loopFrames > 0;
  }

  async start(deviceId?: string): Promise<void> {
    await this.engine.start(deviceId);
    const ctx = this.engine.ctx!;

    this.recorderInstance = new LoopRecorder(ctx.sampleRate);
    this.engine.onChunk((chunk) => this.recorderInstance?.push(chunk));

    this.tracks = Array.from(
      { length: TRACK_COUNT },
      (_, i) => new LoopTrack(ctx, i, this.engine.playbackDestination),
    );
    this.takeSamples = Array.from({ length: TRACK_COUNT }, () => null);
    this.emit();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  /** Phase within the current cycle in seconds, for driving the playhead. */
  playheadSeconds(): number {
    const ctx = this.engine.ctx;
    if (!ctx || !this.hasLoop || this.state === 'stopped' || this.state === 'idle') {
      return 0;
    }
    return phaseAt(ctx.currentTime, this.loopStartTime, this.loopDuration);
  }

  armTrack(index: number): void {
    if (index < 0 || index >= TRACK_COUNT) return;
    this.armedTrack = index;
    this.emit();
  }

  /** Record button. Begins a take, or ends the one in progress. */
  toggleRecord(): void {
    if (this.finalizing) return;
    if (this.state === 'recording-master' || this.state === 'recording-track') {
      this.cancelAutoClose();
      void this.finishTake();
    } else {
      this.beginTake();
    }
  }

  private beginTake(): void {
    const ctx = this.engine.ctx;
    if (!ctx) return;
    this.takeStartFrame = this.engine.currentFrame;

    if (this.hasLoop) {
      this.state = 'recording-track';
      // One-press overdubbing: because capture is retroactive, pressing record
      // part-way through a cycle still yields that whole cycle. So close
      // automatically at the boundary rather than making you catch it.
      const boundary = nextBoundary(
        ctx.currentTime,
        this.loopStartTime,
        this.loopDuration,
      );
      const delayMs = (boundary - ctx.currentTime) * 1000 + AUTO_CLOSE_MARGIN_MS;
      this.autoCloseTimer = window.setTimeout(() => {
        this.autoCloseTimer = null;
        void this.finishTake();
      }, delayMs);
    } else {
      this.state = 'recording-master';
    }
    this.emit();
  }

  private cancelAutoClose(): void {
    if (this.autoCloseTimer !== null) {
      clearTimeout(this.autoCloseTimer);
      this.autoCloseTimer = null;
    }
  }

  /**
   * Close the take and start it looping.
   *
   * Latency compensation reads the take from `latencyOffsetFrames` *later* in
   * the capture history, which places the audio that much earlier in the
   * resulting buffer. That audio is still in flight when the button is
   * pressed, so this waits for it to arrive before slicing -- which is why
   * this is async.
   */
  private async finishTake(): Promise<void> {
    const ctx = this.engine.ctx;
    const recorder = this.recorderInstance;
    if (!ctx || !recorder) return;

    this.finalizing = true;
    try {
      const isMaster = this.state === 'recording-master';
      const offset = this.latencyOffsetFrames;
      const stopFrame = this.engine.currentFrame;

      // Phase zero is anchored to the moment of the press, not to whenever this
      // async work happens to finish, so the loop stays in time regardless.
      const anchorTime = framesToSeconds(stopFrame, ctx.sampleRate);

      let startFrame = this.takeStartFrame + offset;
      let length = stopFrame - this.takeStartFrame;

      if (!isMaster) {
        // An overdub must be cut on the loop grid, not at the moment the button
        // was pressed: buffer offset 0 has to be loop phase 0, or the take plays
        // back rotated against the master by however far into the cycle you
        // happened to stop. Take the last cycle that has fully elapsed.
        const stopTime = framesToSeconds(stopFrame, ctx.sampleRate);
        const window = overdubWindow(
          stopTime,
          this.loopStartTime,
          this.loopDuration,
          ctx.sampleRate,
          offset,
        );
        if (!window) {
          this.state = 'playing';
          this.emit();
          return;
        }
        startFrame = window.startFrame;
        length = window.length;
      }

      if (length <= 0) {
        this.state = this.hasLoop ? 'playing' : 'idle';
        this.emit();
        return;
      }

      // Wait for the compensated tail, which has not been captured yet.
      const waitMs = (offset / ctx.sampleRate) * 1000 + 30;
      if (waitMs > 0) await delay(waitMs);
      this.engine.flushCapture();
      await delay(15);

      const slice = recorder.slice(startFrame, startFrame + length);
      if (!slice) {
        this.state = this.hasLoop ? 'playing' : 'idle';
        this.emit();
        return;
      }

      const buffer = ctx.createBuffer(1, slice.samples.length, ctx.sampleRate);
      buffer.copyToChannel(slice.samples, 0);

      const track = this.tracks[this.armedTrack];
      if (!track) return;
      track.setBuffer(buffer);
      this.takeSamples[this.armedTrack] = slice.samples;

      if (isMaster) {
        this.loopFrames = slice.samples.length;
        this.loopStartTime = anchorTime;
      }

      // Playback necessarily starts after the anchor, so enter at the phase the
      // loop has already reached rather than restarting it from zero.
      const when = ctx.currentTime + SCHEDULE_LOOKAHEAD_SEC;
      const entryPhase = phaseAt(when, this.loopStartTime, this.loopDuration);
      track.start(when, entryPhase);
      if (isMaster) this.startOtherTracks(when, entryPhase);

      this.state = 'playing';
      this.emit();
    } finally {
      this.finalizing = false;
    }
  }

  private startOtherTracks(when: number, offset: number): void {
    for (const track of this.tracks) {
      if (track.index === this.armedTrack || track.isEmpty) continue;
      track.start(when, offset);
    }
  }

  play(): void {
    const ctx = this.engine.ctx;
    if (!ctx || !this.hasLoop || this.state === 'playing') return;
    this.loopStartTime = ctx.currentTime + SCHEDULE_LOOKAHEAD_SEC;
    for (const track of this.tracks) {
      if (!track.isEmpty) track.start(this.loopStartTime, 0);
    }
    this.state = 'playing';
    this.emit();
  }

  stop(): void {
    this.cancelAutoClose();
    for (const track of this.tracks) track.stop();
    this.state = this.hasLoop ? 'stopped' : 'idle';
    this.emit();
  }

  setTrackLevelDb(index: number, db: number): void {
    this.tracks[index]?.setLevelDb(db);
  }

  setMuted(index: number, muted: boolean): void {
    this.tracks[index]?.setMuted(muted);
    this.emit();
  }

  toggleSolo(index: number): void {
    if (this.soloed.has(index)) this.soloed.delete(index);
    else this.soloed.add(index);
    this.applySolo();
    this.emit();
  }

  private applySolo(): void {
    const anySoloed = this.soloed.size > 0;
    for (const track of this.tracks) {
      const audible = !anySoloed || this.soloed.has(track.index);
      track.setMuted(!audible);
    }
  }

  clearTrack(index: number): void {
    this.tracks[index]?.clear();
    this.takeSamples[index] = null;
    this.soloed.delete(index);
    if (this.tracks.every((track) => track.isEmpty)) {
      this.loopFrames = 0;
      this.state = 'idle';
    }
    this.emit();
  }

  clearAll(): void {
    this.cancelAutoClose();
    for (const track of this.tracks) track.clear();
    this.takeSamples = this.takeSamples.map(() => null);
    this.soloed.clear();
    this.loopFrames = 0;
    this.state = 'idle';
    this.emit();
  }

  samplesForTrack(index: number): Float32Array | null {
    return this.takeSamples[index] ?? null;
  }

  snapshot(): LooperSnapshot {
    return {
      state: this.state,
      armedTrack: this.armedTrack,
      loopFrames: this.loopFrames,
      loopSeconds: this.loopDuration,
      tracks: this.tracks.map((track) => ({
        index: track.index,
        empty: track.isEmpty,
        muted: track.isMuted,
        soloed: this.soloed.has(track.index),
        peaks: null,
      })),
    };
  }

  /** Exposed for the drift test: the context time of loop phase zero. */
  get phaseZeroTime(): number {
    return this.loopStartTime;
  }
}

export { nextBoundary };
