import { describe, expect, it } from 'vitest';
import { isAudible, isSilencedBySolo, type MixState } from './mix.ts';

const state = (muted: number[], soloed: number[]): MixState => ({
  muted: new Set(muted),
  soloed: new Set(soloed),
});

describe('isAudible', () => {
  it('passes everything when nothing is muted or soloed', () => {
    const s = state([], []);
    for (let i = 0; i < 6; i++) expect(isAudible(i, s)).toBe(true);
  });

  it('silences a hand-muted track', () => {
    expect(isAudible(2, state([2], []))).toBe(false);
    expect(isAudible(3, state([2], []))).toBe(true);
  });

  it('silences everything that is not soloed', () => {
    const s = state([], [1]);
    expect(isAudible(1, s)).toBe(true);
    for (const i of [0, 2, 3, 4, 5]) expect(isAudible(i, s)).toBe(false);
  });

  it('supports several tracks soloed at once', () => {
    const s = state([], [1, 4]);
    expect(isAudible(1, s)).toBe(true);
    expect(isAudible(4, s)).toBe(true);
    expect(isAudible(2, s)).toBe(false);
  });

  it('lets a hand mute win over a solo on the same track', () => {
    expect(isAudible(1, state([1], [1]))).toBe(false);
  });

  it('remembers hand mutes across a solo being released', () => {
    // The bug this file exists to prevent: mute 2, solo 0, release the solo,
    // and track 2 must still be muted.
    const muted = [2];
    expect(isAudible(2, state(muted, []))).toBe(false);
    expect(isAudible(2, state(muted, [0]))).toBe(false);
    expect(isAudible(2, state(muted, []))).toBe(false);
    expect(isAudible(3, state(muted, []))).toBe(true);
  });
});

describe('isSilencedBySolo', () => {
  it('distinguishes solo-silenced from hand-muted', () => {
    const s = state([2], [0]);
    expect(isSilencedBySolo(1, s)).toBe(true);
    expect(isSilencedBySolo(0, s)).toBe(false); // it is the soloed one
    expect(isSilencedBySolo(2, s)).toBe(false); // hand-muted, not solo's doing
  });

  it('is false when nothing is soloed', () => {
    expect(isSilencedBySolo(1, state([], []))).toBe(false);
  });
});
