import { describe, expect, it } from 'vitest';
import { computePeaks, peakAmplitude } from './peaks.ts';

describe('computePeaks', () => {
  it('captures the extremes of each bucket', () => {
    const samples = new Float32Array([0, 1, 0, -1, 0.5, -0.25, 0.75, -0.75]);
    const { min, max } = computePeaks(samples, 2);
    expect(max[0]).toBe(1);
    expect(min[0]).toBe(-1);
    expect(max[1]).toBe(0.75);
    expect(min[1]).toBe(-0.75);
  });

  it('covers every sample, leaving no gaps between buckets', () => {
    const samples = new Float32Array(1000);
    samples[997] = 0.9; // near the very end, easy to lose to rounding
    const { max } = computePeaks(samples, 97);
    expect(Math.max(...max)).toBeCloseTo(0.9);
  });

  it('does not divide by zero when buckets exceed samples', () => {
    const samples = new Float32Array([0.5, -0.5]);
    const { min, max, buckets } = computePeaks(samples, 10);
    expect(buckets).toBe(10);
    expect(max.length).toBe(10);
    expect(Number.isFinite(min[9]!)).toBe(true);
    expect(Number.isFinite(max[9]!)).toBe(true);
  });

  it('handles empty input', () => {
    const { min, max } = computePeaks(new Float32Array(0), 4);
    expect([...min]).toEqual([0, 0, 0, 0]);
    expect([...max]).toEqual([0, 0, 0, 0]);
  });
});

describe('peakAmplitude', () => {
  it('finds the largest magnitude regardless of sign', () => {
    expect(peakAmplitude(new Float32Array([0.1, -0.8, 0.3]))).toBeCloseTo(0.8);
    expect(peakAmplitude(new Float32Array(0))).toBe(0);
  });
});
