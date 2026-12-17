import { AudioEngine } from '../audio/engine.ts';
import { LoopRecorder } from '../audio/recorder.ts';
import { LoopTrack } from '../audio/track.ts';
import {
  nextBoundary,
  phaseAt,
  quantizeToCycles,
  type TransportState,
} from '../audio/transport.ts';

/**
 * Transport and track state. Owns the engine, the rolling recorder, and the
 * tracks; the UI reads from here and never touches audio objects directly.
 */

export const TRACK_COUNT = 6;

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

  private recorder: LoopRecorder | null = null;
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

  get transportState(): TransportState {
    return this.state;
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

    this.recorder = new LoopRecorder(ctx.sampleRate);
    this.engine.onChunk((chunk) => this.recorder?.push(chunk));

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
    if (this.state === 'recording-master' || this.state === 'recording-track') {
      this.finishTake();
    } else {
      this.beginTake();
    }
  }

  private beginTake(): void {
    const ctx = this.engine.ctx;
    if (!ctx) return;
    this.takeStartFrame = this.engine.currentFrame;
    this.state = this.hasLoop ? 'recording-track' : 'recording-master';
    this.emit();
  }

  private finishTake(): void {
    const ctx = this.engine.ctx;
    const recorder = this.recorder;
    if (!ctx || !recorder) return;

    // Push out the partial batch, or the tail of the take is still in the worklet.
    this.engine.flushCapture();

    const endFrame = this.engine.currentFrame;
    const isMaster = this.state === 'recording-master';

    let startFrame = this.takeStartFrame;
    let length = endFrame - startFrame;

    if (!isMaster) {
      // Later takes snap to whole cycles so they can never drift against track one.
      length = quantizeToCycles(length, this.loopFrames);
      startFrame = endFrame - length;
    }

    if (length <= 0) {
      this.state = this.hasLoop ? 'playing' : 'idle';
      this.emit();
      return;
    }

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
      this.loopStartTime = ctx.currentTime + SCHEDULE_LOOKAHEAD_SEC;
      track.start(this.loopStartTime, 0);
      this.startOtherTracks(this.loopStartTime, 0);
    } else {
      // Enter mid-cycle at the right phase so the new track lands in time.
      const when = ctx.currentTime + SCHEDULE_LOOKAHEAD_SEC;
      track.start(when, phaseAt(when, this.loopStartTime, this.loopDuration));
    }

    this.state = 'playing';
    this.emit();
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
    for (const track of this.tracks) track.stop();
    this.state = this.hasLoop ? 'stopped' : 'idle';
    this.emit();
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
