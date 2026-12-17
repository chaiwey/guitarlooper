import type { AudioEngine } from './engine.ts';
import type { LoopRecorder } from './recorder.ts';

/**
 * Round-trip latency measurement.
 *
 * Why it matters: when you overdub, you hear the existing loop delayed by the
 * output latency, you play in time with what you hear, and your playing is
 * captured delayed by the input latency. So a take lands late against the
 * loop's own timeline by output + input -- the full round trip. Left
 * uncorrected, every stacked part sits progressively further behind the beat.
 *
 * The correction is to read the take from *later* in the capture history by
 * that many frames, which places the audio earlier in the resulting buffer.
 *
 * Measurement is by loopback: emit a chirp, record it back through the mic,
 * and cross-correlate. A chirp is used rather than a click because its
 * autocorrelation has one sharp unambiguous peak, which survives room noise.
 * No human timing is involved, so there is no tapping bias to correct for.
 */

const STORAGE_KEY = 'guitarlooper.latencyOffsetMs';

export interface CalibrationResult {
  roundTripMs: number;
  /** Per-click measurements, so the UI can show the spread. */
  measurementsMs: number[];
  /** Normalised correlation peak height, 0..1. Below ~0.3 is untrustworthy. */
  confidence: number;
}

export interface CalibrationOptions {
  clicks?: number;
  /** How far ahead of the search window the chirp is scheduled. */
  leadSec?: number;
  /** How long after each chirp to look for its echo. */
  searchSec?: number;
  onProgress?: (done: number, total: number) => void;
}

/** How far above the energy floor a frame must sit to count as an onset. */
const MIN_ONSET_ENERGY_RATIO = 3;

const CHIRP_SEC = 0.012;
const CHIRP_START_HZ = 600;
const CHIRP_END_HZ = 4000;

/** Linear chirp with a raised-cosine envelope, so it has no edge clicks. */
export function buildChirp(sampleRate: number): Float32Array<ArrayBuffer> {
  const length = Math.round(CHIRP_SEC * sampleRate);
  const chirp = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const progress = i / length;
    const freq = CHIRP_START_HZ + (CHIRP_END_HZ - CHIRP_START_HZ) * progress;
    const envelope = 0.5 - 0.5 * Math.cos(2 * Math.PI * progress);
    chirp[i] = Math.sin(2 * Math.PI * freq * t) * envelope;
  }
  return chirp;
}

export interface CorrelationPeak {
  lagFrames: number;
  confidence: number;
}

/**
 * Normalised cross-correlation of `haystack` against `needle`.
 *
 * Normalising per-lag by the haystack window's own energy stops a loud passage
 * elsewhere in the window from outscoring the true match.
 */
export function findCorrelationPeak(
  haystack: Float32Array,
  needle: Float32Array,
): CorrelationPeak {
  const maxLag = haystack.length - needle.length;
  if (maxLag <= 0) return { lagFrames: -1, confidence: 0 };

  let needleEnergy = 0;
  for (let i = 0; i < needle.length; i++) needleEnergy += needle[i]! * needle[i]!;
  const needleNorm = Math.sqrt(needleEnergy);
  if (needleNorm === 0) return { lagFrames: -1, confidence: 0 };

  let bestLag = -1;
  let bestScore = 0;

  for (let lag = 0; lag <= maxLag; lag++) {
    let dot = 0;
    let energy = 0;
    for (let i = 0; i < needle.length; i++) {
      const sample = haystack[lag + i]!;
      dot += sample * needle[i]!;
      energy += sample * sample;
    }
    if (energy === 0) continue;
    const score = dot / (Math.sqrt(energy) * needleNorm);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  return { lagFrames: bestLag, confidence: bestScore };
}

/**
 * Short-time energy onset detector.
 *
 * Used by clap calibration, where the transients are claps rather than a known
 * waveform, so correlation has nothing to match against. Onset strength is the
 * positive frame-to-frame rise in energy; peaks are picked above a threshold
 * derived from the signal's own statistics, with a refractory gap so one clap
 * cannot register twice.
 */
export function detectOnsets(
  samples: Float32Array,
  sampleRate: number,
  options: { sensitivity?: number; minGapSec?: number } = {},
): number[] {
  const sensitivity = options.sensitivity ?? 3;
  const minGapSec = options.minGapSec ?? 0.15;
  const hop = 128;
  const frames = Math.floor(samples.length / hop);
  if (frames < 3) return [];

  const energy = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) sum += samples[i]! * samples[i]!;
    energy[f] = Math.sqrt(sum / hop);
  }

  const flux = new Float32Array(frames);
  for (let f = 1; f < frames; f++) {
    flux[f] = Math.max(0, energy[f]! - energy[f - 1]!);
  }

  let mean = 0;
  for (let f = 0; f < frames; f++) mean += flux[f]!;
  mean /= frames;
  let variance = 0;
  for (let f = 0; f < frames; f++) variance += (flux[f]! - mean) ** 2;
  const threshold = mean + sensitivity * Math.sqrt(variance / frames);

  // A rise in flux alone is not enough: in steady noise a few frames always
  // clear any sigma threshold, producing phantom taps in a silent room. A real
  // tap is also absolutely loud, so require the frame to stand well above the
  // signal's own energy floor.
  const sortedEnergy = Array.from(energy).sort((a, b) => a - b);
  const medianEnergy = sortedEnergy[Math.floor(sortedEnergy.length / 2)] ?? 0;
  const energyFloor = medianEnergy * MIN_ONSET_ENERGY_RATIO;

  const minGapFrames = Math.round((minGapSec * sampleRate) / hop);
  const onsets: number[] = [];
  let lastOnset = -Infinity;

  for (let f = 1; f < frames - 1; f++) {
    const value = flux[f]!;
    if (value < threshold) continue;
    if (energy[f]! < energyFloor) continue;
    if (value < flux[f - 1]! || value < flux[f + 1]!) continue;
    if (f - lastOnset < minGapFrames) continue;
    onsets.push((f * hop) / sampleRate);
    lastOnset = f;
  }
  return onsets;
}

/**
 * Can the microphone actually hear the output right now?
 *
 * Loopback calibration is meaningless with headphones on, but it does not fail
 * loudly -- the detector just locks onto noise and returns a confident-looking
 * number. Checking for an air path first turns that silent wrong answer into a
 * clear message.
 */
export async function detectOutputPath(
  engine: AudioEngine,
): Promise<{ audible: boolean; riseDb: number }> {
  const ctx = engine.ctx;
  if (!ctx) throw new Error('Audio engine not started');

  /**
   * Median RMS, not peak.
   *
   * Peak makes this fragile: one transient during the floor window -- a chair,
   * a cough, a door -- pins the floor near the tone level and the check
   * reports "no air path" in a room that is perfectly fine. A median over RMS
   * readings ignores anything brief.
   */
  const sample = async (ms: number): Promise<number> => {
    const readings: number[] = [];
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) {
      readings.push(engine.readLevel().rms);
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return 20 * Math.log10(Math.max(median(readings), 1e-7));
  };

  engine.setGateEnabled(false);
  try {
    const floorDb = await sample(700);
    const osc = new OscillatorNode(ctx, { frequency: 1000 });
    const gain = new GainNode(ctx, { gain: 0.8 });
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    // Let the tone reach the speaker and come back before judging it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const toneDb = await sample(900);
    osc.stop();
    osc.disconnect();
    gain.disconnect();
    const riseDb = toneDb - floorDb;
    return { audible: riseDb > 10, riseDb };
  } finally {
    engine.setGateEnabled(true);
  }
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? ((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!;
}

export function loadStoredOffsetMs(): number | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function storeOffsetMs(ms: number): void {
  localStorage.setItem(STORAGE_KEY, String(ms));
}

/**
 * Emit chirps through the output, hear them back through the mic, and measure
 * the delay. Requires the speakers -- with headphones on the mic cannot hear
 * the output, which is the whole reason this needs to be a deliberate step.
 */
export async function measureLoopbackLatency(
  engine: AudioEngine,
  recorder: LoopRecorder,
  options: CalibrationOptions = {},
): Promise<CalibrationResult> {
  const ctx = engine.ctx;
  if (!ctx) throw new Error('Audio engine not started');

  const clicks = options.clicks ?? 5;
  const leadSec = options.leadSec ?? 0.15;
  const searchSec = options.searchSec ?? 0.5;
  const sampleRate = ctx.sampleRate;

  // Fail fast and clearly rather than returning a confident-looking number
  // derived from noise.
  const path = await detectOutputPath(engine);
  if (!path.audible) {
    throw new Error(
      `The mic cannot hear the output (${path.riseDb.toFixed(1)} dB rise). ` +
        `Take your headphones off, or use tap calibration instead.`,
    );
  }

  const chirp = buildChirp(sampleRate);
  const chirpBuffer = ctx.createBuffer(1, chirp.length, sampleRate);
  chirpBuffer.copyToChannel(chirp, 0);

  // The gate would suppress a quiet echo before we ever see it.
  engine.setGateEnabled(false);

  const measurements: number[] = [];
  const confidences: number[] = [];

  try {
    for (let click = 0; click < clicks; click++) {
      const when = ctx.currentTime + leadSec;
      const startFrame = Math.round(when * sampleRate);

      const source = new AudioBufferSourceNode(ctx, { buffer: chirpBuffer });
      const gain = new GainNode(ctx, { gain: 0.35 });
      source.connect(gain);
      gain.connect(ctx.destination);
      source.start(when);

      await new Promise((resolve) =>
        setTimeout(resolve, (leadSec + searchSec + 0.1) * 1000),
      );
      source.disconnect();
      gain.disconnect();

      engine.flushCapture();
      await new Promise((resolve) => setTimeout(resolve, 20));

      const slice = recorder.slice(
        startFrame,
        startFrame + Math.round(searchSec * sampleRate),
      );
      if (slice && slice.covered > chirp.length) {
        const peak = findCorrelationPeak(slice.samples, chirp);
        if (peak.lagFrames >= 0) {
          measurements.push((peak.lagFrames / sampleRate) * 1000);
          confidences.push(peak.confidence);
        }
      }

      options.onProgress?.(click + 1, clicks);
    }
  } finally {
    engine.setGateEnabled(true);
  }

  return {
    roundTripMs: median(measurements),
    measurementsMs: measurements,
    confidence: median(confidences),
  };
}

/**
 * Tap calibration: the headphones-on alternative to loopback.
 *
 * Plays a steady click track, you tap along, and the median lag between each
 * click and your tap is the round trip. Loopback cannot work through
 * headphones -- the mic has no air path to the output -- so this is the
 * in-situ option.
 *
 * A caveat worth knowing: people tend to anticipate a beat slightly when
 * synchronising, so this folds your own timing bias into the number. For a
 * looper that is arguably the right thing, since you play with the same
 * anticipation, but it makes this less of a pure electrical measurement than
 * loopback. Prefer loopback when you can.
 */
export async function measureTapLatency(
  engine: AudioEngine,
  recorder: LoopRecorder,
  options: CalibrationOptions & { intervalSec?: number } = {},
): Promise<CalibrationResult> {
  const ctx = engine.ctx;
  if (!ctx) throw new Error('Audio engine not started');

  const beats = options.clicks ?? 8;
  const interval = options.intervalSec ?? 1;
  const sampleRate = ctx.sampleRate;

  const click = buildChirp(sampleRate);
  const clickBuffer = ctx.createBuffer(1, click.length, sampleRate);
  clickBuffer.copyToChannel(click, 0);

  const startTime = ctx.currentTime + 1;
  const sources: AudioBufferSourceNode[] = [];
  for (let beat = 0; beat < beats; beat++) {
    const source = new AudioBufferSourceNode(ctx, { buffer: clickBuffer });
    const gain = new GainNode(ctx, { gain: 0.5 });
    source.connect(gain);
    gain.connect(ctx.destination);
    source.start(startTime + beat * interval);
    sources.push(source);
  }

  // The gate would swallow quieter taps before they reach the detector.
  engine.setGateEnabled(false);
  try {
    for (let beat = 0; beat < beats; beat++) {
      const target = startTime + beat * interval;
      while (ctx.currentTime < target + interval * 0.5) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      options.onProgress?.(beat + 1, beats);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    engine.flushCapture();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    engine.setGateEnabled(true);
    for (const source of sources) source.disconnect();
  }

  const windowStart = Math.round(startTime * sampleRate);
  const windowFrames = Math.round((beats * interval + 0.5) * sampleRate);
  const slice = recorder.slice(windowStart, windowStart + windowFrames);
  if (!slice) throw new Error('Capture history did not cover the click track');

  const onsets = detectOnsets(slice.samples, sampleRate);

  // Match each tap to its nearest click, keeping only plausible lags.
  const measurements: number[] = [];
  for (const onset of onsets) {
    const beat = Math.round(onset / interval);
    if (beat < 0 || beat >= beats) continue;
    const lagMs = (onset - beat * interval) * 1000;
    if (lagMs > -120 && lagMs < 300) measurements.push(lagMs);
  }

  if (measurements.length < 3) {
    throw new Error(
      `Only ${measurements.length} taps detected — tap louder, on each click.`,
    );
  }

  // Spread stands in for confidence here: tight taps mean a trustworthy median.
  const spread = Math.max(...measurements) - Math.min(...measurements);
  return {
    roundTripMs: median(measurements),
    measurementsMs: measurements,
    confidence: Math.max(0, Math.min(1, 1 - spread / 120)),
  };
}
