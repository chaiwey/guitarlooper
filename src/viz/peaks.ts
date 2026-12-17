/**
 * Decimate audio into a min/max envelope for drawing.
 *
 * Drawing raw samples is the mistake that tanks the frame rate: a 4-second loop
 * at 44.1k is 176,400 samples competing for ~900 pixels. We reduce to two
 * values per pixel column once, at record time, and redraw from that.
 */

export interface PeakEnvelope {
  /** Minimum sample value per bucket, length === buckets. */
  min: Float32Array;
  /** Maximum sample value per bucket, length === buckets. */
  max: Float32Array;
  buckets: number;
}

export function computePeaks(samples: Float32Array, buckets: number): PeakEnvelope {
  const count = Math.max(1, Math.floor(buckets));
  const min = new Float32Array(count);
  const max = new Float32Array(count);

  if (samples.length === 0) return { min, max, buckets: count };

  const perBucket = samples.length / count;

  for (let bucket = 0; bucket < count; bucket++) {
    const start = Math.floor(bucket * perBucket);
    // Always consume at least one sample, even when buckets outnumber samples.
    const end = Math.max(start + 1, Math.floor((bucket + 1) * perBucket));
    const stop = Math.min(end, samples.length);

    let lo = Infinity;
    let hi = -Infinity;
    for (let i = start; i < stop; i++) {
      const sample = samples[i]!;
      if (sample < lo) lo = sample;
      if (sample > hi) hi = sample;
    }

    // Past the end of the data (possible when buckets > samples).
    if (lo === Infinity) {
      lo = 0;
      hi = 0;
    }
    min[bucket] = lo;
    max[bucket] = hi;
  }

  return { min, max, buckets: count };
}

/** Largest absolute sample, for normalising a display or checking for clipping. */
export function peakAmplitude(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const magnitude = Math.abs(samples[i]!);
    if (magnitude > peak) peak = magnitude;
  }
  return peak;
}
