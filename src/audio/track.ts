import { dbToGain } from './units.ts';

/**
 * One loop track: a buffer, its own gain, and a looping source node.
 *
 * Playback uses a single AudioBufferSourceNode with loop = true, started once.
 * Re-scheduling a one-shot every cycle would accumulate drift; looping is handled on
 * the audio thread and stays sample-accurate indefinitely.
 */

const MUTE_RAMP_SEC = 0.012;

export class LoopTrack {
  readonly index: number;
  buffer: AudioBuffer | null = null;

  private readonly ctx: AudioContext;
  private readonly gainNode: GainNode;
  private source: AudioBufferSourceNode | null = null;
  private muted = false;
  private levelDb = 0;

  constructor(ctx: AudioContext, index: number, destination: AudioNode) {
    this.ctx = ctx;
    this.index = index;
    this.gainNode = new GainNode(ctx, { gain: 1 });
    this.gainNode.connect(destination);
  }

  get isEmpty(): boolean {
    return this.buffer === null;
  }

  get isPlaying(): boolean {
    return this.source !== null;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  setBuffer(buffer: AudioBuffer | null): void {
    this.buffer = buffer;
  }

  /**
   * Begin looping at AudioContext time `when`, entering the buffer at `offset`
   * seconds so a track added mid-cycle lands already in phase.
   */
  start(when: number, offset = 0): void {
    if (!this.buffer) return;
    this.stop();

    const source = new AudioBufferSourceNode(this.ctx, {
      buffer: this.buffer,
      loop: true,
      loopStart: 0,
      loopEnd: this.buffer.duration,
    });
    source.connect(this.gainNode);
    source.start(when, offset % this.buffer.duration);
    this.source = source;
  }

  stop(when?: number): void {
    if (!this.source) return;
    try {
      this.source.stop(when ?? this.ctx.currentTime);
    } catch {
      // Already stopped; a source can only be started and stopped once.
    }
    this.source.disconnect();
    this.source = null;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyGain();
  }

  setLevelDb(db: number): void {
    this.levelDb = db;
    this.applyGain();
  }

  /** Ramp rather than assign -- a step change in gain is an audible click. */
  private applyGain(): void {
    const target = this.muted ? 0 : dbToGain(this.levelDb);
    this.gainNode.gain.setTargetAtTime(target, this.ctx.currentTime, MUTE_RAMP_SEC);
  }

  clear(): void {
    this.stop();
    this.buffer = null;
  }

  dispose(): void {
    this.stop();
    this.gainNode.disconnect();
  }
}
