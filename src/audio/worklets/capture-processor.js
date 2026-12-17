/**
 * Noise gate + loop capture, running on the audio thread.
 *
 * Gate: an envelope follower drives a smoothed gain. Hysteresis (opens at the
 * threshold, closes 6 dB below it) stops the gate chattering on a decaying
 * note, which is the common failure of a bare threshold comparison.
 *
 * Capture: while capturing, batches BATCH_QUANTA render quanta into one
 * Float32Array and posts it as a transferable. Batching holds the message rate
 * near 22/sec instead of ~344/sec at a 128-frame quantum.
 *
 * Each batch carries the `currentFrame` of its first sample. That is the audio
 * thread's own frame clock, so the main thread can place captured audio on an
 * exact timeline rather than inferring position from message arrival time --
 * which is what makes latency compensation possible later.
 */

const QUANTUM = 128;
const BATCH_QUANTA = 16;
const BATCH_FRAMES = QUANTUM * BATCH_QUANTA;
const HYSTERESIS_DB = 6;
// Measured on the built-in mic with an acoustic: noise floor peaks near -44 dBFS,
// playing sits -30 to -15 dBFS. -42 clears the noise without clipping the quiet end.
const DEFAULT_THRESHOLD_DB = -42;
// Slow enough that a decaying chord fades out instead of being chopped off.
const DEFAULT_RELEASE_SEC = 0.25;
const STATUS_INTERVAL_QUANTA = 8;

function dbToGain(db) {
  return 10 ** (db / 20);
}

/** Smoothing coefficient for a one-pole follower with time constant `seconds`. */
function timeConstantCoeff(seconds, sr) {
  if (seconds <= 0) return 0;
  return Math.exp(-1 / (seconds * sr));
}

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.capturing = false;
    this.gateEnabled = true;
    this.openGain = dbToGain(DEFAULT_THRESHOLD_DB);
    this.closeGain = dbToGain(DEFAULT_THRESHOLD_DB - HYSTERESIS_DB);
    this.attackCoeff = timeConstantCoeff(0.002, sampleRate);
    this.releaseCoeff = timeConstantCoeff(DEFAULT_RELEASE_SEC, sampleRate);

    this.envelope = 0;
    this.gateGain = 0;
    this.isOpen = false;

    this.batch = new Float32Array(BATCH_FRAMES);
    this.batchOffset = 0;
    this.batchStartFrame = 0;
    this.quantaSinceStatus = 0;

    this.port.onmessage = (event) => this.handleMessage(event.data);
  }

  /**
   * Post whatever is in the batch, however short.
   *
   * Without this, up to BATCH_FRAMES-1 frames (~46 ms) sit in a partial batch
   * that never reaches the main thread, so every recording loses its tail.
   */
  flushBatch() {
    if (this.batchOffset === 0) return;
    const samples = this.batch.slice(0, this.batchOffset);
    this.port.postMessage(
      { type: 'audio', samples, startFrame: this.batchStartFrame },
      [samples.buffer],
    );
    this.batchOffset = 0;
  }

  handleMessage(msg) {
    switch (msg.type) {
      case 'setCapturing':
        if (!msg.value && this.capturing) this.flushBatch();
        // Drop a partial batch so a new capture never inherits stale audio.
        if (msg.value && !this.capturing) this.batchOffset = 0;
        this.capturing = msg.value;
        break;
      case 'flush':
        this.flushBatch();
        break;
      case 'setGateEnabled':
        this.gateEnabled = msg.value;
        break;
      case 'setGateThreshold':
        this.openGain = dbToGain(msg.thresholdDb);
        this.closeGain = dbToGain(msg.thresholdDb - HYSTERESIS_DB);
        break;
      case 'setGateTimes':
        if (typeof msg.attackSec === 'number') {
          this.attackCoeff = timeConstantCoeff(msg.attackSec, sampleRate);
        }
        if (typeof msg.releaseSec === 'number') {
          this.releaseCoeff = timeConstantCoeff(msg.releaseSec, sampleRate);
        }
        break;
      default:
        break;
    }
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    const outChannel = output?.[0];
    if (!outChannel) return true;

    const inChannel = input?.[0];

    // No input yet (device still opening): emit silence, stay alive.
    if (!inChannel) {
      outChannel.fill(0);
      return true;
    }

    if (this.capturing && this.batchOffset === 0) {
      this.batchStartFrame = currentFrame;
    }

    for (let i = 0; i < inChannel.length; i++) {
      const sample = inChannel[i];
      const rectified = Math.abs(sample);

      // One-pole envelope follower: fast to rise, slow to fall.
      const followCoeff = rectified > this.envelope ? this.attackCoeff : this.releaseCoeff;
      this.envelope = followCoeff * this.envelope + (1 - followCoeff) * rectified;

      if (this.isOpen) {
        if (this.envelope < this.closeGain) this.isOpen = false;
      } else if (this.envelope > this.openGain) {
        this.isOpen = true;
      }

      const target = !this.gateEnabled || this.isOpen ? 1 : 0;
      // Ramp the gain rather than switching it, or every gate action clicks.
      const rampCoeff = target > this.gateGain ? this.attackCoeff : this.releaseCoeff;
      this.gateGain = rampCoeff * this.gateGain + (1 - rampCoeff) * target;

      const gated = sample * this.gateGain;
      outChannel[i] = gated;

      if (this.capturing) {
        this.batch[this.batchOffset++] = gated;
      }
    }

    if (this.capturing && this.batchOffset === BATCH_FRAMES) {
      const samples = this.batch;
      this.port.postMessage(
        { type: 'audio', samples, startFrame: this.batchStartFrame },
        [samples.buffer],
      );
      this.batch = new Float32Array(BATCH_FRAMES);
      this.batchOffset = 0;
    }

    if (++this.quantaSinceStatus >= STATUS_INTERVAL_QUANTA) {
      this.quantaSinceStatus = 0;
      this.port.postMessage({
        type: 'status',
        gateOpen: this.isOpen,
        envelope: this.envelope,
        frame: currentFrame,
      });
    }

    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
