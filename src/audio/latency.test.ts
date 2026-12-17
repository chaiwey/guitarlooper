import { describe, expect, it } from 'vitest';
import { buildChirp, detectOnsets, findCorrelationPeak } from './latency.ts';

const SR = 44100;

/** Deterministic pseudo-random noise, so failures are reproducible. */
function noise(length: number, amplitude: number, seed = 42): Float32Array {
  const out = new Float32Array(length);
  let state = seed;
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    out[i] = ((state / 0x7fffffff) * 2 - 1) * amplitude;
  }
  return out;
}

function embed(chirp: Float32Array, at: number, length: number, snr: number) {
  const signal = noise(length, 1 / snr, 7);
  for (let i = 0; i < chirp.length; i++) signal[at + i]! += chirp[i]!;
  return signal;
}

describe('buildChirp', () => {
  it('is windowed to zero at both ends, so it has no edge click', () => {
    const chirp = buildChirp(SR);
    expect(Math.abs(chirp[0]!)).toBeLessThan(1e-6);
    expect(Math.abs(chirp[chirp.length - 1]!)).toBeLessThan(1e-3);
    expect(Math.max(...chirp)).toBeGreaterThan(0.5);
  });
});

describe('findCorrelationPeak', () => {
  it('finds a clean echo at the exact lag', () => {
    const chirp = buildChirp(SR);
    const lag = 1234;
    const signal = embed(chirp, lag, SR / 2, 1000);
    const peak = findCorrelationPeak(signal, chirp);
    expect(peak.lagFrames).toBe(lag);
    expect(peak.confidence).toBeGreaterThan(0.9);
  });

  it('still locks on at a realistic room-noise level', () => {
    const chirp = buildChirp(SR);
    const lag = 2205; // 50 ms, a plausible round trip
    const signal = embed(chirp, lag, SR / 2, 3);
    const peak = findCorrelationPeak(signal, chirp);
    expect(Math.abs(peak.lagFrames - lag)).toBeLessThanOrEqual(2);
    expect(peak.confidence).toBeGreaterThan(0.3);
  });

  it('reports low confidence when the echo is absent', () => {
    const chirp = buildChirp(SR);
    const peak = findCorrelationPeak(noise(SR / 2, 0.2, 99), chirp);
    expect(peak.confidence).toBeLessThan(0.3);
  });

  it('degrades safely when the haystack is shorter than the needle', () => {
    const chirp = buildChirp(SR);
    const peak = findCorrelationPeak(new Float32Array(10), chirp);
    expect(peak.lagFrames).toBe(-1);
    expect(peak.confidence).toBe(0);
  });

  it('is not fooled by a louder unrelated burst elsewhere', () => {
    const chirp = buildChirp(SR);
    const lag = 3000;
    const signal = embed(chirp, lag, SR / 2, 50);
    // A loud DC-ish thump that carries more energy than the chirp.
    for (let i = 8000; i < 8600; i++) signal[i] = 3;
    const peak = findCorrelationPeak(signal, chirp);
    expect(peak.lagFrames).toBe(lag);
  });
});

describe('detectOnsets', () => {
  /** Impulsive bursts at known times, buried in noise. */
  function withBursts(times: number[], sr: number, lengthSec: number) {
    const out = noise(Math.round(lengthSec * sr), 0.01, 3);
    for (const t of times) {
      const at = Math.round(t * sr);
      for (let i = 0; i < 200; i++) {
        out[at + i] = Math.sin(i * 0.4) * Math.exp(-i / 60);
      }
    }
    return out;
  }

  it('finds each burst close to its true time', () => {
    const times = [0.2, 1.2, 2.2, 3.2];
    const onsets = detectOnsets(withBursts(times, SR, 4), SR);
    expect(onsets.length).toBe(times.length);
    for (let i = 0; i < times.length; i++) {
      expect(Math.abs(onsets[i]! - times[i]!)).toBeLessThan(0.01);
    }
  });

  it('does not double-count one burst', () => {
    const onsets = detectOnsets(withBursts([1.0], SR, 2), SR);
    expect(onsets.length).toBe(1);
  });

  it('finds nothing in steady noise', () => {
    expect(detectOnsets(noise(SR, 0.05, 11), SR).length).toBe(0);
  });

  it('handles input too short to analyse', () => {
    expect(detectOnsets(new Float32Array(50), SR)).toEqual([]);
  });
});
