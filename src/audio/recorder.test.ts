import { describe, expect, it } from 'vitest';
import { LoopRecorder } from './recorder.ts';

/** Build a chunk whose samples encode their own absolute frame index, so a
 *  slice can be checked for correct alignment rather than just correct length. */
function chunk(startFrame: number, length: number) {
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i++) samples[i] = startFrame + i;
  return { samples, startFrame };
}

describe('LoopRecorder.slice', () => {
  it('extracts an exact frame range spanning several chunks', () => {
    const recorder = new LoopRecorder(44100);
    recorder.push(chunk(1000, 100));
    recorder.push(chunk(1100, 100));
    recorder.push(chunk(1200, 100));

    const result = recorder.slice(1050, 1250)!;
    expect(result.requested).toBe(200);
    expect(result.covered).toBe(200);
    expect(result.samples[0]).toBe(1050);
    expect(result.samples[199]).toBe(1249);
  });

  it('aligns a slice that starts mid-chunk', () => {
    const recorder = new LoopRecorder(44100);
    recorder.push(chunk(0, 2048));
    recorder.push(chunk(2048, 2048));

    const result = recorder.slice(2000, 2100)!;
    expect(result.covered).toBe(100);
    for (let i = 0; i < 100; i++) {
      expect(result.samples[i]).toBe(2000 + i);
    }
  });

  it('reports a shortfall instead of failing when history is incomplete', () => {
    const recorder = new LoopRecorder(44100);
    recorder.push(chunk(1000, 100));

    const result = recorder.slice(1050, 1250)!;
    expect(result.requested).toBe(200);
    expect(result.covered).toBe(50);
    expect(result.samples[0]).toBe(1050);
    expect(result.samples[100]).toBe(0);
  });

  it('rejects an empty or inverted range', () => {
    const recorder = new LoopRecorder(44100);
    recorder.push(chunk(0, 100));
    expect(recorder.slice(50, 50)).toBeNull();
    expect(recorder.slice(80, 20)).toBeNull();
  });

  it('drops chunks that fall out of the rolling window', () => {
    const recorder = new LoopRecorder(1000, 1); // 1000 frames of history
    for (let i = 0; i < 10; i++) recorder.push(chunk(i * 200, 200));

    expect(recorder.latestFrame).toBe(2000);
    expect(recorder.earliestFrame).toBeGreaterThanOrEqual(800);
    // The window is honoured, so memory cannot grow without bound.
    expect(recorder.latestFrame! - recorder.earliestFrame!).toBeLessThanOrEqual(1200);
  });
});
