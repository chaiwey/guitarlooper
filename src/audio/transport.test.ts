import { describe, expect, it } from 'vitest';
import {
  cycleAt,
  framesToSeconds,
  nextBoundary,
  overdubWindow,
  phaseAt,
  quantizeToCycles,
  secondsToFrames,
} from './transport.ts';

describe('nextBoundary', () => {
  it('finds the next boundary mid-cycle', () => {
    expect(nextBoundary(10.5, 10, 2)).toBeCloseTo(12);
    expect(nextBoundary(13.9, 10, 2)).toBeCloseTo(14);
  });

  it('returns now when exactly on a boundary', () => {
    expect(nextBoundary(14, 10, 2)).toBeCloseTo(14);
  });

  it('handles a now that precedes the loop start', () => {
    expect(nextBoundary(9, 10, 2)).toBeCloseTo(10);
  });

  it('degrades safely when no loop is established', () => {
    expect(nextBoundary(5, 0, 0)).toBe(5);
  });
});

describe('phaseAt', () => {
  it('reports position within the cycle', () => {
    expect(phaseAt(10, 10, 4)).toBeCloseTo(0);
    expect(phaseAt(13, 10, 4)).toBeCloseTo(3);
    expect(phaseAt(14, 10, 4)).toBeCloseTo(0);
    expect(phaseAt(27, 10, 4)).toBeCloseTo(1);
  });

  it('stays in range before the loop start', () => {
    const phase = phaseAt(9, 10, 4);
    expect(phase).toBeGreaterThanOrEqual(0);
    expect(phase).toBeCloseTo(3);
  });

  it('never returns the loop duration itself', () => {
    for (let i = 0; i < 200; i++) {
      const phase = phaseAt(10 + i * 0.37, 10, 4);
      expect(phase).toBeGreaterThanOrEqual(0);
      expect(phase).toBeLessThan(4);
    }
  });
});

describe('cycleAt', () => {
  it('counts completed cycles', () => {
    expect(cycleAt(10, 10, 4)).toBe(0);
    expect(cycleAt(13.9, 10, 4)).toBe(0);
    expect(cycleAt(14, 10, 4)).toBe(1);
    expect(cycleAt(26, 10, 4)).toBe(4);
  });
});

describe('quantizeToCycles', () => {
  it('rounds a take to whole cycles', () => {
    expect(quantizeToCycles(4300, 4410)).toBe(4410);
    expect(quantizeToCycles(8900, 4410)).toBe(8820);
    expect(quantizeToCycles(13000, 4410)).toBe(13230);
  });

  it('never collapses a take to nothing', () => {
    expect(quantizeToCycles(10, 4410)).toBe(4410);
    expect(quantizeToCycles(0, 4410)).toBe(4410);
  });

  it('passes through when no loop is established', () => {
    expect(quantizeToCycles(1234, 0)).toBe(1234);
  });
});

describe('frame/second conversion', () => {
  it('round-trips', () => {
    expect(secondsToFrames(2, 44100)).toBe(88200);
    expect(framesToSeconds(88200, 44100)).toBeCloseTo(2);
  });

  it('a 50-cycle run accumulates no drift, because phase is computed not summed', () => {
    const loopStart = 7.25;
    const loopDur = 4;
    for (let cycle = 0; cycle < 50; cycle++) {
      const now = loopStart + cycle * loopDur;
      expect(phaseAt(now, loopStart, loopDur)).toBeCloseTo(0, 9);
      expect(cycleAt(now, loopStart, loopDur)).toBe(cycle);
    }
  });
});

describe('overdubWindow', () => {
  const SR = 44100;
  const LOOP = 2; // seconds
  const ZERO = 10; // loop phase zero at t=10

  it('cuts on the loop grid, not at the moment stop was pressed', () => {
    // Stop 1.3s into the third cycle. The take must still start on a boundary.
    const window = overdubWindow(ZERO + 2 * LOOP + 1.3, ZERO, LOOP, SR, 0)!;
    expect(window.startFrame).toBe(secondsToFrames(ZERO + LOOP, SR));
    expect(window.length).toBe(secondsToFrames(LOOP, SR));
  });

  it('gives the same grid start wherever in the cycle you stop', () => {
    const starts = [0.05, 0.5, 1.0, 1.9].map(
      (into) => overdubWindow(ZERO + 2 * LOOP + into, ZERO, LOOP, SR, 0)!.startFrame,
    );
    expect(new Set(starts).size).toBe(1);
  });

  it('shifts the window later by the latency offset', () => {
    const offset = 2560;
    const plain = overdubWindow(ZERO + 3 * LOOP + 0.4, ZERO, LOOP, SR, 0)!;
    const shifted = overdubWindow(ZERO + 3 * LOOP + 0.4, ZERO, LOOP, SR, offset)!;
    expect(shifted.startFrame - plain.startFrame).toBe(offset);
    expect(shifted.length).toBe(plain.length);
  });

  it('refuses before a full cycle has elapsed', () => {
    expect(overdubWindow(ZERO + 0.5, ZERO, LOOP, SR, 0)).toBeNull();
    expect(overdubWindow(ZERO + 1.99, ZERO, LOOP, SR, 0)).toBeNull();
  });

  it('takes the most recent complete cycle as cycles accumulate', () => {
    for (let cycle = 1; cycle < 20; cycle++) {
      const window = overdubWindow(ZERO + cycle * LOOP + 0.7, ZERO, LOOP, SR, 0)!;
      expect(window.startFrame).toBe(secondsToFrames(ZERO + (cycle - 1) * LOOP, SR));
    }
  });

  it('degrades safely with no loop established', () => {
    expect(overdubWindow(12, 10, 0, SR, 0)).toBeNull();
  });
});
