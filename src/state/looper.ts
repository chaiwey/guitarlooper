import { AudioEngine } from '../audio/engine.ts';
import { buildLoopBuffer, quantizeToBars } from '../audio/loopEdit.ts';
import { Metronome } from '../audio/metronome.ts';
import { LoopRecorder } from '../audio/recorder.ts';
import { LoopTrack } from '../audio/track.ts';
import { isAudible, isSilencedBySolo, type MixState } from './mix.ts';
import {
  floatToPcm16,
  pcm16ToFloat,
  type StoredSong,
} from './songStore.ts';
import {
  framesToSeconds,
  nextBoundary,
  overdubWindow,
  phaseAt,
  secondsToFrames,
  type TransportState,
} from '../audio/transport.ts';

/**
 * Transport and track state. Owns the engine, the rolling recorder, the
 * metronome and the tracks; the UI reads from here and never touches audio
 * objects directly.
 */

export const TRACK_COUNT = 6;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Scheduling lead. Long enough that the audio thread reliably picks the start
 *  up, short enough to be imperceptible at the loop seam. */
const SCHEDULE_LOOKAHEAD_SEC = 0.02;

/** Fire the auto-close just past the boundary, so the cycle is fully elapsed. */
const AUTO_CLOSE_MARGIN_MS = 25;

/** Lead-in before the first count-in click, so scheduling is never late. */
const COUNT_IN_LEAD_SEC = 0.12;

/**
 * Captured past the end of every take.
 *
 * The seam crossfade needs the audio that comes *after* the loop point -- it
 * is the natural continuation of the loop's end, which is what makes the wrap
 * sound continuous. Without this surplus there is nothing to fade into.
 */
const TAKE_HEADROOM_SEC = 0.15;

/** A loop can never be trimmed below this -- shorter is not a loop. */
export const MIN_LOOP_SEC = 0.25;

/** Ceiling on a single vocal take. Memory grows with what is actually held. */
const VOCAL_MAX_SEC = 600;

/**
 * When an overdub actually captures.
 *
 * 'next'    — wait for the next loop boundary, then record one full cycle.
 *             Predictable: press whenever, it starts at the top.
 * 'current' — capture the cycle already in progress, retroactively. Useful
 *             when you are already playing along and want to keep what you
 *             just played, but surprising if you press record and then start.
 */
export type OverdubMode = 'next' | 'current';

export interface LooperSnapshot {
  state: TransportState;
  armedTrack: number;
  loopFrames: number;
  loopSeconds: number;
  countInBeat: number;
  tracks: {
    index: number;
    empty: boolean;
    /** The user's own mute, which is what the M button reflects. */
    muted: boolean;
    soloed: boolean;
    /** Quiet only because another track is soloed. */
    silencedBySolo: boolean;
  }[];
}

export class Looper {
  readonly engine = new AudioEngine();

  private recorderInstance: LoopRecorder | null = null;
  private metronome: Metronome | null = null;
  private tracks: LoopTrack[] = [];
  private listeners = new Set<() => void>();

  private state: TransportState = 'idle';
  private armedTrack = 0;
  /** Hand mutes, kept separate from solo so releasing a solo cannot erase them. */
  private muted = new Set<number>();
  private soloed = new Set<number>();

  /** Where the loop begins inside the take. Trimming the front moves this. */
  private loopStartFrames = 0;
  /** Active loop length in frames. Trimming changes this; takes do not move. */
  private loopFrames = 0;
  /** Longest take held, which is the ceiling for un-trimming. */
  private recordedFrames = 0;
  /** AudioContext time of loop phase zero. */
  private loopStartTime = 0;
  /** Frame at which the in-progress take began. */
  private takeStartFrame = 0;

  /** Raw takes, captured with headroom past the loop end for the crossfade. */
  private takeSources: (Float32Array | null)[] = [];
  /** Built loop buffers, trimmed and crossfaded. What you see and hear. */
  private loopSamples: (Float32Array | null)[] = [];

  private latencyOffsetFrames = 0;
  private finalizing = false;
  private autoCloseTimer: number | null = null;
  private countInTimer: number | null = null;
  private takeStartTimer: number | null = null;
  private overdubMode: OverdubMode = 'next';
  /** Context time an armed overdub begins capturing. */
  private pendingTakeStart = 0;

  private levels: number[] = Array.from({ length: TRACK_COUNT }, () => 0);

  /** Vocal take recorded over the backing, free length rather than looped. */
  private vocalRecorder: LoopRecorder | null = null;
  private vocalRecording = false;
  private vocalStartFrame = 0;
  private vocalSamples: Float32Array | null = null;
  private vocalLevel = 0;

  private bpm = 90;
  private beatsPerBar = 4;
  private countInBeats = 0;
  private clickEnabled = false;
  private countInStartedAt = 0;
  /** Set when a count-in established a tempo, so the loop snaps to bars. */
  private barLocked = false;

  /* ------------------------------------------------------------ getters */

  get recorder(): LoopRecorder | null {
    return this.recorderInstance;
  }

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

  get phaseZeroTime(): number {
    return this.loopStartTime;
  }

  get latencyOffsetMs(): number {
    return this.sampleRate > 0 ? (this.latencyOffsetFrames / this.sampleRate) * 1000 : 0;
  }

  /** The editable take, and where the loop currently sits inside it. */
  get trim(): { takeSeconds: number; startSec: number; endSec: number; minSec: number } {
    const sr = this.sampleRate || 1;
    return {
      takeSeconds: this.recordedFrames / sr,
      startSec: this.loopStartFrames / sr,
      endSec: (this.loopStartFrames + this.loopFrames) / sr,
      minSec: MIN_LOOP_SEC,
    };
  }

  get overdubTiming(): OverdubMode {
    return this.overdubMode;
  }

  setOverdubMode(mode: OverdubMode): void {
    this.overdubMode = mode;
    this.emit();
  }

  /** Seconds until an armed overdub starts capturing. 0 when not waiting. */
  secondsUntilTakeStart(): number {
    const ctx = this.engine.ctx;
    if (!ctx || this.state !== 'waiting') return 0;
    return Math.max(0, this.pendingTakeStart - ctx.currentTime);
  }

  get tempo(): { bpm: number; beatsPerBar: number; countInBeats: number; click: boolean } {
    return {
      bpm: this.bpm,
      beatsPerBar: this.beatsPerBar,
      countInBeats: this.countInBeats,
      click: this.clickEnabled,
    };
  }

  /* -------------------------------------------------------------- setup */

  async start(deviceId?: string): Promise<void> {
    await this.engine.start(deviceId);
    const ctx = this.engine.ctx!;

    this.recorderInstance = new LoopRecorder(ctx.sampleRate);
    this.vocalRecorder = new LoopRecorder(ctx.sampleRate, VOCAL_MAX_SEC);
    this.engine.onChunk((chunk) => {
      this.recorderInstance?.push(chunk);
      // Fed only while singing, so memory tracks what is actually recorded.
      if (this.vocalRecording) this.vocalRecorder?.push(chunk);
    });
    this.metronome = new Metronome(ctx, ctx.destination);

    this.tracks = Array.from(
      { length: TRACK_COUNT },
      (_, i) => new LoopTrack(ctx, i, this.engine.playbackDestination),
    );
    this.takeSources = Array.from({ length: TRACK_COUNT }, () => null);
    this.loopSamples = Array.from({ length: TRACK_COUNT }, () => null);
    this.emit();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  /* ------------------------------------------------------------- tempo */

  setBpm(bpm: number): void {
    this.bpm = Math.max(30, Math.min(300, bpm));
    this.emit();
  }

  setBeatsPerBar(beats: number): void {
    this.beatsPerBar = Math.max(1, Math.min(12, beats));
    this.emit();
  }

  setCountInBeats(beats: number): void {
    this.countInBeats = Math.max(0, beats);
    this.emit();
  }

  setClickEnabled(enabled: boolean): void {
    this.clickEnabled = enabled;
    if (!enabled) this.metronome?.stop();
    else if (this.state === 'playing') this.startClickWithLoop();
    this.emit();
  }

  /** Which beat of the count-in is sounding, 1-based. 0 when not counting. */
  countInBeat(): number {
    const ctx = this.engine.ctx;
    if (!ctx || this.state !== 'counting-in') return 0;
    const elapsed = ctx.currentTime - this.countInStartedAt;
    return Math.max(1, Math.min(this.countInBeats, Math.floor(elapsed / (60 / this.bpm)) + 1));
  }

  /** Lock the click to the loop grid so the two cannot drift apart. */
  private startClickWithLoop(): void {
    const ctx = this.engine.ctx;
    if (!ctx || !this.metronome || !this.clickEnabled || !this.hasLoop) return;
    const next = nextBoundary(ctx.currentTime, this.loopStartTime, this.loopDuration);
    this.metronome.start(next, this.bpm, this.beatsPerBar, null);
  }

  /* ---------------------------------------------------------- transport */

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

  toggleRecord(): void {
    if (this.finalizing) return;
    if (this.state === 'counting-in') {
      this.cancelCountIn();
      this.state = this.hasLoop ? 'playing' : 'idle';
      this.emit();
      return;
    }
    if (this.state === 'waiting') {
      this.cancelAutoClose();
      this.state = 'playing';
      this.emit();
      return;
    }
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

    if (this.hasLoop) {
      const boundary = nextBoundary(ctx.currentTime, this.loopStartTime, this.loopDuration);
      const duration = this.loopDuration;

      if (this.overdubMode === 'current') {
        // Retroactive: keep the cycle you are already playing. Closes at the
        // boundary that is about to arrive.
        this.state = 'recording-track';
        this.autoCloseTimer = window.setTimeout(
          () => {
            this.autoCloseTimer = null;
            void this.finishTake();
          },
          (boundary - ctx.currentTime) * 1000 + AUTO_CLOSE_MARGIN_MS,
        );
      } else {
        // Wait for the top of the next cycle, then capture exactly one cycle.
        // This is the predictable reading of "record": nothing you played
        // before pressing it ends up in the take.
        this.pendingTakeStart = boundary;
        this.state = 'waiting';
        this.takeStartTimer = window.setTimeout(
          () => {
            this.takeStartTimer = null;
            this.state = 'recording-track';
            this.emit();
          },
          Math.max(0, (boundary - ctx.currentTime) * 1000),
        );
        this.autoCloseTimer = window.setTimeout(
          () => {
            this.autoCloseTimer = null;
            void this.finishTake();
          },
          (boundary + duration - ctx.currentTime) * 1000 + AUTO_CLOSE_MARGIN_MS,
        );
      }
      this.emit();
      return;
    }

    // First take. With a count-in, the take begins on the downbeat after the
    // count, and the tempo it establishes snaps the loop to whole bars.
    if (this.countInBeats > 0 && this.metronome) {
      const startAt = ctx.currentTime + COUNT_IN_LEAD_SEC;
      const beatDuration = 60 / this.bpm;
      const downbeat = startAt + this.countInBeats * beatDuration;

      this.countInStartedAt = startAt;
      this.barLocked = true;
      this.takeStartFrame = secondsToFrames(downbeat, ctx.sampleRate);
      this.state = 'counting-in';
      // Keep clicking through the take when the click is on, else stop at the
      // downbeat.
      this.metronome.start(
        startAt,
        this.bpm,
        this.beatsPerBar,
        this.clickEnabled ? null : this.countInBeats,
      );
      this.countInTimer = window.setTimeout(
        () => {
          this.countInTimer = null;
          this.state = 'recording-master';
          this.emit();
        },
        (downbeat - ctx.currentTime) * 1000,
      );
    } else {
      this.barLocked = false;
      this.takeStartFrame = this.engine.currentFrame;
      this.state = 'recording-master';
      if (this.clickEnabled && this.metronome) {
        this.metronome.start(ctx.currentTime, this.bpm, this.beatsPerBar, null);
      }
    }
    this.emit();
  }

  private cancelAutoClose(): void {
    if (this.autoCloseTimer !== null) {
      clearTimeout(this.autoCloseTimer);
      this.autoCloseTimer = null;
    }
    if (this.takeStartTimer !== null) {
      clearTimeout(this.takeStartTimer);
      this.takeStartTimer = null;
    }
  }

  private cancelCountIn(): void {
    if (this.countInTimer !== null) {
      clearTimeout(this.countInTimer);
      this.countInTimer = null;
    }
    this.metronome?.stop();
  }

  /**
   * Close the take and start it looping.
   *
   * Latency compensation reads the take from `latencyOffsetFrames` later in
   * the capture history, which places the audio that much earlier in the
   * buffer. That audio is still in flight when the button is pressed, so this
   * waits for it -- along with the headroom the seam crossfade needs.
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
      const sampleRate = ctx.sampleRate;
      const headroom = Math.round(TAKE_HEADROOM_SEC * sampleRate);

      let startFrame: number;
      let length: number;

      if (isMaster) {
        startFrame = this.takeStartFrame + offset;
        length = stopFrame - this.takeStartFrame;
        if (this.barLocked) {
          // A loop of whole bars keeps the click locked to it forever. This can
          // round up, in which case we wait for the bar to finish -- which is
          // what you wanted anyway.
          length = quantizeToBars(length, this.bpm, this.beatsPerBar, sampleRate);
        }
      } else {
        const window = overdubWindow(
          framesToSeconds(stopFrame, sampleRate),
          this.loopStartTime,
          this.loopDuration,
          sampleRate,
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

      // Wait for everything we intend to read: the compensated tail, the
      // crossfade headroom, and any bar we rounded up to.
      const needUntilFrame = startFrame + length + headroom;
      const waitMs = Math.max(
        0,
        ((needUntilFrame - this.engine.currentFrame) / sampleRate) * 1000 + 30,
      );
      if (waitMs > 0) await delay(waitMs);
      this.engine.flushCapture();
      await delay(15);

      const slice = recorder.slice(startFrame, startFrame + length + headroom);
      if (!slice) {
        this.state = this.hasLoop ? 'playing' : 'idle';
        this.emit();
        return;
      }

      const track = this.tracks[this.armedTrack];
      if (!track) return;

      this.takeSources[this.armedTrack] = slice.samples;

      if (isMaster) {
        this.loopStartFrames = 0;
        this.loopFrames = length;
        // The musical length, NOT length + headroom. The headroom stays
        // reserved as crossfade material, so there is always something to
        // fade into even at full length.
        this.recordedFrames = length;
        this.loopStartTime = framesToSeconds(stopFrame, sampleRate);
      }

      this.rebuildTrack(this.armedTrack);

      const when = ctx.currentTime + SCHEDULE_LOOKAHEAD_SEC;
      const entryPhase = phaseAt(when, this.loopStartTime, this.loopDuration);
      track.start(when, entryPhase);
      if (isMaster) this.startOtherTracks(when, entryPhase);

      this.state = 'playing';
      if (this.clickEnabled) this.startClickWithLoop();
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

  /* --------------------------------------------------------------- trim */

  /**
   * Set the loop length, in seconds.
   *
   * Every track is rebuilt from its raw take at the new length, with the
   * surplus crossfaded into the head so the wrap stays seamless. Phase zero is
   * re-anchored to now and playback restarts from the top: a length change
   * redefines what a cycle means, and hearing it from the start is how you
   * judge the trim.
   */
  setLoopBounds(startSec: number, endSec: number): void {
    const ctx = this.engine.ctx;
    if (!ctx || this.recordedFrames <= 0) return;

    const sr = ctx.sampleRate;
    const minFrames = Math.round(MIN_LOOP_SEC * sr);

    let start = Math.round(Math.max(0, startSec * sr));
    let end = Math.round(Math.min(endSec * sr, this.recordedFrames));
    // Keep the window valid whichever handle moved.
    if (end - start < minFrames) {
      if (start + minFrames <= this.recordedFrames) end = start + minFrames;
      else {
        end = this.recordedFrames;
        start = Math.max(0, end - minFrames);
      }
    }

    if (start === this.loopStartFrames && end - start === this.loopFrames) return;

    this.loopStartFrames = start;
    this.loopFrames = end - start;
    for (let index = 0; index < TRACK_COUNT; index++) this.rebuildTrack(index);

    const wasPlaying = this.state === 'playing';
    this.cancelAutoClose();
    for (const track of this.tracks) track.stop();

    if (wasPlaying) {
      this.loopStartTime = ctx.currentTime + SCHEDULE_LOOKAHEAD_SEC;
      for (const track of this.tracks) {
        if (!track.isEmpty) track.start(this.loopStartTime, 0);
      }
      if (this.clickEnabled) this.startClickWithLoop();
    }
    this.emit();
  }

  /** Reset the loop to the whole recorded take. */
  resetTrim(): void {
    if (this.sampleRate <= 0) return;
    this.setLoopBounds(0, this.recordedFrames / this.sampleRate);
  }

  /** Rebuild one track's playable buffer from its raw take. */
  private rebuildTrack(index: number): void {
    const ctx = this.engine.ctx;
    const source = this.takeSources[index];
    const track = this.tracks[index];
    if (!ctx || !track) return;

    if (!source || this.loopFrames <= 0) {
      this.loopSamples[index] = null;
      track.setBuffer(null);
      return;
    }

    const samples = buildLoopBuffer(
      source,
      this.loopStartFrames,
      this.loopFrames,
      undefined,
      ctx.sampleRate,
    );
    const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    buffer.copyToChannel(samples, 0);
    this.loopSamples[index] = samples;
    track.setBuffer(buffer);
  }

  /* ------------------------------------------------------------ control */

  play(): void {
    const ctx = this.engine.ctx;
    if (!ctx || !this.hasLoop || this.state === 'playing') return;
    this.loopStartTime = ctx.currentTime + SCHEDULE_LOOKAHEAD_SEC;
    for (const track of this.tracks) {
      if (!track.isEmpty) track.start(this.loopStartTime, 0);
    }
    this.state = 'playing';
    if (this.clickEnabled) this.startClickWithLoop();
    this.emit();
  }

  stop(): void {
    this.cancelAutoClose();
    this.cancelCountIn();
    this.metronome?.stop();
    for (const track of this.tracks) track.stop();
    this.state = this.hasLoop ? 'stopped' : 'idle';
    this.emit();
  }

  setTrackLevelDb(index: number, db: number): void {
    this.levels[index] = db;
    this.tracks[index]?.setLevelDb(db);
  }

  trackLevelDb(index: number): number {
    return this.levels[index] ?? 0;
  }

  /* --------------------------------------------------------------- vocal */

  get vocal(): { samples: Float32Array | null; recording: boolean; levelDb: number } {
    return {
      samples: this.vocalSamples,
      recording: this.vocalRecording,
      levelDb: this.vocalLevel,
    };
  }

  setVocalLevelDb(db: number): void {
    this.vocalLevel = db;
    this.emit();
  }

  /**
   * Sing over the backing.
   *
   * Restarts the loop from the top so the take has a known origin, then
   * records freely -- the vocal is not quantised to the loop, it just runs
   * over however many cycles you sing for.
   */
  startVocal(): void {
    const ctx = this.engine.ctx;
    if (!ctx || !this.hasLoop || this.vocalRecording) return;

    this.vocalRecorder?.clear();
    this.vocalSamples = null;

    const when = ctx.currentTime + SCHEDULE_LOOKAHEAD_SEC;
    this.loopStartTime = when;
    for (const track of this.tracks) {
      if (!track.isEmpty) track.start(when, 0);
    }
    this.state = 'playing';
    if (this.clickEnabled) this.startClickWithLoop();

    // Align the vocal's first sample with loop phase zero, compensated for
    // the round trip exactly as a take is.
    this.vocalStartFrame = secondsToFrames(when, ctx.sampleRate) + this.latencyOffsetFrames;
    this.vocalRecording = true;
    this.emit();
  }

  async stopVocal(): Promise<void> {
    const ctx = this.engine.ctx;
    if (!ctx || !this.vocalRecording) return;

    const endFrame = this.engine.currentFrame + this.latencyOffsetFrames;
    // Wait for the compensated tail, which is still in flight.
    await delay((this.latencyOffsetFrames / ctx.sampleRate) * 1000 + 40);
    this.engine.flushCapture();
    await delay(15);

    this.vocalRecording = false;
    const slice = this.vocalRecorder?.slice(this.vocalStartFrame, endFrame) ?? null;
    this.vocalSamples = slice && slice.covered > 0 ? slice.samples : null;
    this.vocalRecorder?.clear();
    this.emit();
  }

  clearVocal(): void {
    this.vocalRecording = false;
    this.vocalSamples = null;
    this.vocalRecorder?.clear();
    this.emit();
  }

  /* ------------------------------------------------------- save and load */

  /** Everything needed to rebuild this session later. */
  exportSong(name: string): StoredSong | null {
    if (this.recordedFrames <= 0) return null;
    const tracks = [];
    for (let index = 0; index < TRACK_COUNT; index++) {
      const source = this.takeSources[index];
      if (!source) continue;
      tracks.push({
        index,
        levelDb: this.levels[index] ?? 0,
        muted: this.muted.has(index),
        pcm: floatToPcm16(source),
      });
    }
    if (tracks.length === 0) return null;

    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      savedAt: Date.now(),
      sampleRate: this.sampleRate,
      bpm: this.bpm,
      beatsPerBar: this.beatsPerBar,
      loopStartFrames: this.loopStartFrames,
      loopFrames: this.loopFrames,
      recordedFrames: this.recordedFrames,
      tracks,
      // The vocal is part of the session. Saving the backing but losing the
      // take you sang over it would be the worst half to keep.
      vocal: this.vocalSamples
        ? { pcm: floatToPcm16(this.vocalSamples), levelDb: this.vocalLevel }
        : null,
    };
  }

  /**
   * Restore a saved song.
   *
   * A song saved at another sample rate is rescaled by frame count rather than
   * resampled: the pitch would shift, but refusing to open it at all is worse,
   * and this only arises if the audio hardware changed.
   */
  importSong(song: StoredSong): void {
    const ctx = this.engine.ctx;
    if (!ctx) return;

    this.stop();
    this.clearAll();
    // clearAll drops the vocal, so the restore below must come after it.

    const ratio = song.sampleRate > 0 ? ctx.sampleRate / song.sampleRate : 1;
    this.bpm = song.bpm;
    this.beatsPerBar = song.beatsPerBar;
    this.loopStartFrames = Math.round(song.loopStartFrames * ratio);
    this.loopFrames = Math.round(song.loopFrames * ratio);
    this.recordedFrames = Math.round(song.recordedFrames * ratio);

    for (const track of song.tracks) {
      if (track.index < 0 || track.index >= TRACK_COUNT) continue;
      this.takeSources[track.index] = pcm16ToFloat(track.pcm);
      this.levels[track.index] = track.levelDb;
      this.tracks[track.index]?.setLevelDb(track.levelDb);
      if (track.muted) this.muted.add(track.index);
      this.rebuildTrack(track.index);
    }

    if (song.vocal) {
      this.vocalSamples = pcm16ToFloat(song.vocal.pcm);
      this.vocalLevel = song.vocal.levelDb;
    }

    this.applyMix();
    this.state = this.hasLoop ? 'stopped' : 'idle';
    this.emit();
  }

  setMuted(index: number, muted: boolean): void {
    if (muted) this.muted.add(index);
    else this.muted.delete(index);
    this.applyMix();
    this.emit();
  }

  toggleSolo(index: number): void {
    if (this.soloed.has(index)) this.soloed.delete(index);
    else this.soloed.add(index);
    this.applyMix();
    this.emit();
  }

  private get mixState(): MixState {
    return { muted: this.muted, soloed: this.soloed };
  }

  /** Derive every track's audibility from mute and solo together. */
  private applyMix(): void {
    for (const track of this.tracks) {
      track.setMuted(!isAudible(track.index, this.mixState));
    }
  }

  clearTrack(index: number): void {
    this.tracks[index]?.clear();
    this.takeSources[index] = null;
    this.loopSamples[index] = null;
    this.soloed.delete(index);
    this.muted.delete(index);
    this.applyMix();
    if (this.tracks.every((track) => track.isEmpty)) {
      this.loopFrames = 0;
      this.loopStartFrames = 0;
      this.recordedFrames = 0;
      this.barLocked = false;
      this.metronome?.stop();
      this.state = 'idle';
    }
    this.emit();
  }

  clearAll(): void {
    this.cancelAutoClose();
    this.cancelCountIn();
    this.clearVocal();
    for (const track of this.tracks) track.clear();
    this.takeSources = this.takeSources.map(() => null);
    this.loopSamples = this.loopSamples.map(() => null);
    this.soloed.clear();
    this.muted.clear();
    this.loopFrames = 0;
    this.loopStartFrames = 0;
    this.recordedFrames = 0;
    this.barLocked = false;
    this.state = 'idle';
    this.emit();
  }

  samplesForTrack(index: number): Float32Array | null {
    return this.loopSamples[index] ?? null;
  }

  setLatencyOffsetMs(ms: number): void {
    this.latencyOffsetFrames = Math.round((ms / 1000) * this.sampleRate);
  }

  snapshot(): LooperSnapshot {
    return {
      state: this.state,
      armedTrack: this.armedTrack,
      loopFrames: this.loopFrames,
      loopSeconds: this.loopDuration,
      countInBeat: this.countInBeat(),
      tracks: this.tracks.map((track) => ({
        index: track.index,
        empty: track.isEmpty,
        muted: this.muted.has(track.index),
        soloed: this.soloed.has(track.index),
        silencedBySolo: isSilencedBySolo(track.index, this.mixState),
      })),
    };
  }
}

export { nextBoundary };
