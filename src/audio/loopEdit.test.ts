import { describe, expect, it } from 'vitest';
import {
  barFrames,
  buildLoopBuffer,
  crossfadeFramesFor,
  quantizeToBars,
  seamDiscontinuity,
} from './loopEdit.ts';

const SR = 44100;

/** A continuous tone, deliberately not a whole number of periods per loop. */
function tone(frames: number, hz: number): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = Math.sin((2 * Math.PI * hz * i) / SR);
  return out;
}

describe('buildLoopBuffer', () => {
  it('returns exactly the requested length', () => {
    const source = tone(SR, 220);
    expect(buildLoopBuffer(source, 0, 10000, 0.012, SR).length).toBe(10000);
    expect(buildLoopBuffer(source, 0, SR * 2, 0.012, SR).length).toBe(SR * 2);
  });

  it('zero-pads a source shorter than the loop', () => {
    const loop = buildLoopBuffer(tone(1000, 220), 0, 2000, 0.012, SR);
    expect(loop.length).toBe(2000);
    expect(loop[1500]).toBe(0);
  });

  it('crossfades the trimmed surplus into the head, closing the seam', () => {
    const source = tone(SR, 220);
    const length = 13337; // deliberately mid-period, so the raw cut jumps

    const cut = buildLoopBuffer(source, 0, length, 0, SR);
    const faded = buildLoopBuffer(source, 0, length, 0.012, SR);

    // The bar is not an absolute number -- it is the signal's own
    // sample-to-sample step. A seamless wrap is one that is no more of a jump
    // than any other transition in the material.
    const step = (loop: Float32Array) => {
      let worst = 0;
      for (let i = 1; i < loop.length; i++) {
        worst = Math.max(worst, Math.abs(loop[i]! - loop[i - 1]!));
      }
      return worst;
    };

    const ordinaryStep = step(faded);
    expect(seamDiscontinuity(faded)).toBeLessThanOrEqual(ordinaryStep * 1.5);
    // And the crossfade is doing real work: the raw cut jumps several times
    // further. How much depends on where the cut lands in the waveform.
    expect(seamDiscontinuity(cut)).toBeGreaterThan(seamDiscontinuity(faded) * 3);
  });

  it('leaves the body of the loop untouched', () => {
    const source = tone(SR, 220);
    const length = 20000;
    const loop = buildLoopBuffer(source, 0, length, 0.012, SR);
    // Past the crossfade region, samples are verbatim.
    for (const i of [2000, 9000, 19999]) {
      expect(loop[i]).toBeCloseTo(source[i]!, 6);
    }
  });

  it('cannot crossfade when nothing was trimmed off', () => {
    const source = tone(5000, 220);
    const loop = buildLoopBuffer(source, 0, 5000, 0.012, SR);
    for (const i of [0, 1, 50, 200]) expect(loop[i]).toBeCloseTo(source[i]!, 6);
  });

  it('never lets the crossfade swallow the loop', () => {
    // 1s of surplus against a 100-frame loop: the cap has to bite.
    expect(crossfadeFramesFor(1, SR, 100, SR)).toBe(25);
    expect(crossfadeFramesFor(0.012, SR, SR, 10)).toBe(10);
    expect(crossfadeFramesFor(0.012, SR, SR, 0)).toBe(0);
  });

  it('handles a zero-length request', () => {
    expect(buildLoopBuffer(tone(1000, 220), 0, 0, 0.012, SR).length).toBe(0);
  });
});

describe('quantizeToBars', () => {
  it('snaps to the nearest whole bar', () => {
    const bar = barFrames(120, 4, SR); // 2s at 120bpm 4/4
    expect(bar).toBe(88200);
    expect(quantizeToBars(90000, 120, 4, SR)).toBe(bar);
    expect(quantizeToBars(170000, 120, 4, SR)).toBe(bar * 2);
    expect(quantizeToBars(260000, 120, 4, SR)).toBe(bar * 3);
  });

  it('never collapses to nothing', () => {
    expect(quantizeToBars(10, 120, 4, SR)).toBe(barFrames(120, 4, SR));
    expect(quantizeToBars(0, 120, 4, SR)).toBe(barFrames(120, 4, SR));
  });
});

describe('buildLoopBuffer with a start offset', () => {
  it('begins the loop at the offset', () => {
    const source = tone(SR, 220);
    const loop = buildLoopBuffer(source, 5000, 10000, 0, SR);
    expect(loop.length).toBe(10000);
    for (const i of [0, 1, 500, 9999]) {
      expect(loop[i]).toBeCloseTo(source[5000 + i]!, 6);
    }
  });

  it('crossfades using material past the trimmed end, not past the take', () => {
    const source = tone(SR, 220);
    const start = 7000;
    const length = 13337;
    const faded = buildLoopBuffer(source, start, length, 0.012, SR);
    const cut = buildLoopBuffer(source, start, length, 0, SR);

    let ordinary = 0;
    for (let i = 1; i < faded.length; i++) {
      ordinary = Math.max(ordinary, Math.abs(faded[i]! - faded[i - 1]!));
    }
    expect(seamDiscontinuity(faded)).toBeLessThanOrEqual(ordinary * 1.5);
    expect(seamDiscontinuity(cut)).toBeGreaterThan(seamDiscontinuity(faded) * 3);
  });

  it('zero-pads when the window runs past the take', () => {
    const loop = buildLoopBuffer(tone(1000, 220), 800, 500, 0, SR);
    expect(loop.length).toBe(500);
    expect(loop[0]).not.toBe(0);
    expect(loop[400]).toBe(0);
  });

  it('handles an offset past the end of the take', () => {
    const loop = buildLoopBuffer(tone(100, 220), 500, 200, 0, SR);
    expect(loop.length).toBe(200);
    expect([...loop].every((v) => v === 0)).toBe(true);
  });
});
