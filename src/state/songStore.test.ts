import { describe, expect, it } from 'vitest';
import { floatToPcm16, pcm16ToFloat } from './songStore.ts';

describe('PCM conversion', () => {
  it('round-trips within 16-bit resolution', () => {
    const input = new Float32Array([0, 0.5, -0.5, 0.25, -0.75, 1, -1]);
    const out = pcm16ToFloat(floatToPcm16(input));
    for (let i = 0; i < input.length; i++) {
      expect(out[i]).toBeCloseTo(input[i]!, 4);
    }
  });

  it('preserves full scale exactly at both rails', () => {
    const out = pcm16ToFloat(floatToPcm16(new Float32Array([1, -1])));
    expect(out[0]).toBeCloseTo(1, 6);
    expect(out[1]).toBeCloseTo(-1, 6);
  });

  it('clamps rather than wrapping on overs', () => {
    // Wrapping would turn a loud positive peak into a loud negative one.
    const out = pcm16ToFloat(floatToPcm16(new Float32Array([2.5, -3])));
    expect(out[0]).toBeCloseTo(1, 6);
    expect(out[1]).toBeCloseTo(-1, 6);
  });

  it('keeps the quiet end usable', () => {
    const quiet = new Float32Array([0.0001, -0.0001, 0.001]);
    const out = pcm16ToFloat(floatToPcm16(quiet));
    for (let i = 0; i < quiet.length; i++) {
      expect(Math.abs(out[i]! - quiet[i]!)).toBeLessThan(1 / 32767);
    }
  });

  it('halves the byte count versus Float32', () => {
    const input = new Float32Array(1000);
    expect(floatToPcm16(input).byteLength).toBe(2000);
    expect(input.byteLength).toBe(4000);
  });
});
