import processorUrl from './worklets/capture-processor.js?url';
import { dbToGain } from './units.ts';

/**
 * Owns the AudioContext and the input graph:
 *
 *   MediaStreamSource -> trimGain -> captureNode (gate) -> analyser
 *                                                       -> monitorGain -> destination
 *                                                       -> loopBus (tracks mix in here)
 *
 * The trim sits *before* the gate so the gate threshold is judged against the
 * level you actually set. Monitoring is a separate branch so you can silence
 * your own playing in the headphones without touching the recording level.
 */

export interface CaptureChunk {
  samples: Float32Array;
  /** Audio-thread frame index of this chunk's first sample. */
  startFrame: number;
}

export interface InputStatus {
  gateOpen: boolean;
  envelope: number;
  frame: number;
}

export interface InputDevice {
  deviceId: string;
  label: string;
}

type ChunkListener = (chunk: CaptureChunk) => void;
type StatusListener = (status: InputStatus) => void;

/** getUserMedia constraints. Every browser DSP feature is off on purpose:
 *  echo cancellation would subtract the guitar, AGC would pump the dynamics,
 *  and noise suppression eats string detail and reverb tails. */
function audioConstraints(deviceId?: string): MediaTrackConstraints {
  return {
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 1,
  };
}

export class AudioEngine {
  ctx: AudioContext | null = null;

  private stream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private trimGain: GainNode | null = null;
  private captureNode: AudioWorkletNode | null = null;
  private analyser: AnalyserNode | null = null;
  private monitorGain: GainNode | null = null;
  /** Everything the tracks play back mixes into this, pre-destination. */
  private loopBus: GainNode | null = null;
  private masterGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private masterAnalyser: AnalyserNode | null = null;
  private masterMeterBuffer: Float32Array<ArrayBuffer> = new Float32Array(0);

  private meterBuffer: Float32Array<ArrayBuffer> = new Float32Array(0);
  private chunkListeners = new Set<ChunkListener>();
  private statusListeners = new Set<StatusListener>();

  private currentDeviceId: string | null = null;
  private monitorEnabled = false;
  private monitorDb = 0;

  get isRunning(): boolean {
    return this.ctx !== null && this.ctx.state === 'running';
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 0;
  }

  /** The mic's own rate. If it differs from sampleRate the browser is resampling. */
  get inputSampleRate(): number | null {
    const track = this.stream?.getAudioTracks()[0];
    return track?.getSettings().sampleRate ?? null;
  }

  get deviceId(): string | null {
    return this.currentDeviceId;
  }

  /** Node that loop playback should connect to. */
  get playbackDestination(): AudioNode {
    if (!this.loopBus) throw new Error('AudioEngine not started');
    return this.loopBus;
  }

  /**
   * Must be called from a user gesture -- browsers refuse to start an
   * AudioContext otherwise.
   *
   * The context is created at the hardware's own rate. Forcing a rate here
   * (48k is the usual guess) silently resamples every recording for no benefit.
   */
  async start(deviceId?: string): Promise<void> {
    if (this.ctx) {
      await this.ctx.resume();
      if (deviceId && deviceId !== this.currentDeviceId) {
        await this.setInputDevice(deviceId);
      }
      return;
    }

    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    await ctx.audioWorklet.addModule(processorUrl);

    this.trimGain = new GainNode(ctx, { gain: 1 });
    this.captureNode = new AudioWorkletNode(ctx, 'capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    this.analyser = new AnalyserNode(ctx, { fftSize: 2048, smoothingTimeConstant: 0 });
    this.monitorGain = new GainNode(ctx, { gain: 0 });
    this.loopBus = new GainNode(ctx, { gain: 1 });
    this.masterGain = new GainNode(ctx, { gain: 1 });
    this.masterAnalyser = new AnalyserNode(ctx, { fftSize: 2048, smoothingTimeConstant: 0 });
    // Six tracks peaking near -3 dBFS each would sum well past full scale.
    // Catching that here beats letting it clip, which is irreversible and ugly.
    this.limiter = new DynamicsCompressorNode(ctx, {
      threshold: -3,
      knee: 0,
      ratio: 20,
      attack: 0.002,
      release: 0.12,
    });
    this.masterMeterBuffer = new Float32Array(this.masterAnalyser.fftSize);

    this.meterBuffer = new Float32Array(this.analyser.fftSize);

    this.captureNode.port.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      if (msg.type === 'audio') {
        const chunk: CaptureChunk = { samples: msg.samples, startFrame: msg.startFrame };
        for (const listener of this.chunkListeners) listener(chunk);
      } else if (msg.type === 'status') {
        const status: InputStatus = {
          gateOpen: msg.gateOpen,
          envelope: msg.envelope,
          frame: msg.frame,
        };
        for (const listener of this.statusListeners) listener(status);
      }
    };

    this.trimGain.connect(this.captureNode);
    this.captureNode.connect(this.analyser);
    this.analyser.connect(this.monitorGain);
    this.monitorGain.connect(ctx.destination);
    this.loopBus.connect(this.masterGain);
    this.masterGain.connect(this.limiter);
    this.limiter.connect(this.masterAnalyser);
    this.masterAnalyser.connect(ctx.destination);

    await this.openStream(deviceId);
    await ctx.resume();

    // Capture runs from the moment audio starts, not from the record press, so
    // takes can be sliced retroactively and shifted back for latency.
    this.setCapturing(true);
  }

  private async openStream(deviceId?: string): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || !this.trimGain) throw new Error('AudioEngine not started');

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints(deviceId),
      video: false,
    });

    this.sourceNode?.disconnect();
    for (const track of this.stream?.getTracks() ?? []) track.stop();

    this.stream = stream;
    this.sourceNode = new MediaStreamAudioSourceNode(ctx, { mediaStream: stream });
    this.sourceNode.connect(this.trimGain);
    this.currentDeviceId = stream.getAudioTracks()[0]?.getSettings().deviceId ?? deviceId ?? null;
  }

  async setInputDevice(deviceId: string): Promise<void> {
    await this.openStream(deviceId);
  }

  /** Device labels are blank until mic permission is granted, so call this after start(). */
  async listInputDevices(): Promise<InputDevice[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audioinput')
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Input ${i + 1}` }));
  }

  setTrimDb(db: number): void {
    if (!this.ctx || !this.trimGain) return;
    this.trimGain.gain.setTargetAtTime(dbToGain(db), this.ctx.currentTime, 0.01);
  }

  setMonitorEnabled(enabled: boolean): void {
    this.monitorEnabled = enabled;
    this.applyMonitorGain();
  }

  setMonitorDb(db: number): void {
    this.monitorDb = db;
    this.applyMonitorGain();
  }

  private applyMonitorGain(): void {
    if (!this.ctx || !this.monitorGain) return;
    const target = this.monitorEnabled ? dbToGain(this.monitorDb) : 0;
    // Ramp, never assign -- a step change in gain is an audible click.
    this.monitorGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
  }

  setMasterDb(db: number): void {
    if (!this.ctx || !this.masterGain) return;
    this.masterGain.gain.setTargetAtTime(dbToGain(db), this.ctx.currentTime, 0.015);
  }

  /** How much the limiter is pulling down, in dB (negative when active). */
  get limiterReductionDb(): number {
    return this.limiter?.reduction ?? 0;
  }

  /** Post-limiter peak and RMS of the loop mix, both linear. */
  readMasterLevel(): { peak: number; rms: number } {
    if (!this.masterAnalyser) return { peak: 0, rms: 0 };
    this.masterAnalyser.getFloatTimeDomainData(this.masterMeterBuffer);
    let peak = 0;
    let sumSquares = 0;
    for (let i = 0; i < this.masterMeterBuffer.length; i++) {
      const sample = this.masterMeterBuffer[i]!;
      const magnitude = Math.abs(sample);
      if (magnitude > peak) peak = magnitude;
      sumSquares += sample * sample;
    }
    return { peak, rms: Math.sqrt(sumSquares / this.masterMeterBuffer.length) };
  }

  setGateEnabled(enabled: boolean): void {
    this.captureNode?.port.postMessage({ type: 'setGateEnabled', value: enabled });
  }

  setGateThresholdDb(thresholdDb: number): void {
    this.captureNode?.port.postMessage({ type: 'setGateThreshold', thresholdDb });
  }

  setCapturing(capturing: boolean): void {
    this.captureNode?.port.postMessage({ type: 'setCapturing', value: capturing });
  }

  /** Force out the in-progress partial batch so a take's tail is available. */
  flushCapture(): void {
    this.captureNode?.port.postMessage({ type: 'flush' });
  }

  /** Current position on the audio thread's frame clock. */
  get currentFrame(): number {
    if (!this.ctx) return 0;
    return Math.round(this.ctx.currentTime * this.ctx.sampleRate);
  }

  onChunk(listener: ChunkListener): () => void {
    this.chunkListeners.add(listener);
    return () => this.chunkListeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /** Post-gate peak and RMS, both linear. Read this from rAF for the meter. */
  readLevel(): { peak: number; rms: number } {
    if (!this.analyser) return { peak: 0, rms: 0 };
    this.analyser.getFloatTimeDomainData(this.meterBuffer);
    let peak = 0;
    let sumSquares = 0;
    for (let i = 0; i < this.meterBuffer.length; i++) {
      const sample = this.meterBuffer[i]!;
      const magnitude = Math.abs(sample);
      if (magnitude > peak) peak = magnitude;
      sumSquares += sample * sample;
    }
    return { peak, rms: Math.sqrt(sumSquares / this.meterBuffer.length) };
  }

  async dispose(): Promise<void> {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.chunkListeners.clear();
    this.statusListeners.clear();
    await this.ctx?.close();
    this.ctx = null;
  }
}
