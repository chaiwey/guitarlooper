/**
 * Click track for count-in and for playing in time.
 *
 * Clicks are scheduled ahead on the audio clock rather than fired from
 * timers, so they stay sample-accurate regardless of what the main thread is
 * doing. A setTimeout-driven metronome audibly wobbles under UI load.
 */

const LOOKAHEAD_SEC = 0.25;
const SCHEDULE_INTERVAL_MS = 60;

const DOWNBEAT_HZ = 1600;
const BEAT_HZ = 1000;
const CLICK_SEC = 0.035;

export class Metronome {
  private readonly ctx: AudioContext;
  private readonly output: GainNode;

  private timer: number | null = null;
  private nextBeatTime = 0;
  private nextBeatIndex = 0;
  private beatsPerBar = 4;
  private beatDuration = 0.5;
  /** Stop scheduling past this beat index. null runs indefinitely. */
  private stopAfterBeat: number | null = null;

  constructor(ctx: AudioContext, destination: AudioNode) {
    this.ctx = ctx;
    this.output = new GainNode(ctx, { gain: 0.35 });
    this.output.connect(destination);
  }

  get isRunning(): boolean {
    return this.timer !== null;
  }

  setLevel(gain: number): void {
    this.output.gain.setTargetAtTime(gain, this.ctx.currentTime, 0.02);
  }

  /**
   * Start clicking at `startTime`. With `beats` set, stops after that many and
   * resolves -- that is the count-in. Without it, runs until stop().
   */
  start(
    startTime: number,
    bpm: number,
    beatsPerBar: number,
    beats: number | null = null,
  ): void {
    this.stop();
    this.beatDuration = 60 / bpm;
    this.beatsPerBar = Math.max(1, beatsPerBar);
    this.nextBeatTime = startTime;
    this.nextBeatIndex = 0;
    this.stopAfterBeat = beats;
    this.pump();
    this.timer = window.setInterval(() => this.pump(), SCHEDULE_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Beat index currently sounding, for a count-in readout. */
  currentBeat(): number {
    return this.nextBeatIndex;
  }

  private pump(): void {
    const horizon = this.ctx.currentTime + LOOKAHEAD_SEC;
    while (this.nextBeatTime < horizon) {
      if (this.stopAfterBeat !== null && this.nextBeatIndex >= this.stopAfterBeat) {
        this.stop();
        return;
      }
      this.scheduleClick(
        this.nextBeatTime,
        this.nextBeatIndex % this.beatsPerBar === 0,
      );
      this.nextBeatTime += this.beatDuration;
      this.nextBeatIndex++;
    }
  }

  /** A short decaying sine. Accented on the downbeat so bars are audible. */
  private scheduleClick(when: number, accent: boolean): void {
    const osc = new OscillatorNode(this.ctx, {
      frequency: accent ? DOWNBEAT_HZ : BEAT_HZ,
      type: 'sine',
    });
    const env = new GainNode(this.ctx, { gain: 0 });
    osc.connect(env);
    env.connect(this.output);

    const peak = accent ? 1 : 0.62;
    env.gain.setValueAtTime(0, when);
    env.gain.linearRampToValueAtTime(peak, when + 0.001);
    env.gain.exponentialRampToValueAtTime(0.0001, when + CLICK_SEC);

    osc.start(when);
    osc.stop(when + CLICK_SEC + 0.01);
    osc.onended = () => {
      osc.disconnect();
      env.disconnect();
    };
  }

  dispose(): void {
    this.stop();
    this.output.disconnect();
  }
}
