import type { CaptureChunk } from './engine.ts';

/**
 * Keeps a rolling window of recent input so a take can be sliced out
 * *retroactively*, by exact frame range, after the fact.
 *
 * This is why capture runs continuously rather than starting when you press
 * record: it forgives hitting the button slightly early or late, and it is what
 * lets latency compensation shift a take backwards in time -- you cannot shift
 * into audio you never captured.
 */

export interface SliceResult {
  /** Non-shared buffer, so this can go straight into AudioBuffer.copyToChannel. */
  samples: Float32Array<ArrayBuffer>;
  /** Frames actually found in history; less than requested means a gap. */
  covered: number;
  requested: number;
}

const DEFAULT_HISTORY_SECONDS = 30;

export class LoopRecorder {
  private chunks: CaptureChunk[] = [];
  private readonly maxHistoryFrames: number;

  constructor(sampleRate: number, historySeconds = DEFAULT_HISTORY_SECONDS) {
    this.maxHistoryFrames = Math.ceil(sampleRate * historySeconds);
  }

  /** Newest frame held in history, or null when empty. */
  get latestFrame(): number | null {
    const last = this.chunks[this.chunks.length - 1];
    return last ? last.startFrame + last.samples.length : null;
  }

  /** Oldest frame held in history, or null when empty. */
  get earliestFrame(): number | null {
    return this.chunks[0]?.startFrame ?? null;
  }

  push(chunk: CaptureChunk): void {
    this.chunks.push(chunk);
    this.trim();
  }

  clear(): void {
    this.chunks = [];
  }

  /** Drop chunks that have fallen out of the rolling window. */
  private trim(): void {
    const latest = this.latestFrame;
    if (latest === null) return;
    const cutoff = latest - this.maxHistoryFrames;
    let drop = 0;
    while (drop < this.chunks.length) {
      const chunk = this.chunks[drop]!;
      if (chunk.startFrame + chunk.samples.length > cutoff) break;
      drop++;
    }
    if (drop > 0) this.chunks.splice(0, drop);
  }

  /**
   * Copy [startFrame, endFrame) out of history.
   *
   * Any frames not held are left as silence and reported via `covered`, rather
   * than failing the whole take -- a take that is a few frames short at one
   * edge is still usable, and the caller can decide.
   */
  slice(startFrame: number, endFrame: number): SliceResult | null {
    const requested = endFrame - startFrame;
    if (requested <= 0) return null;

    const samples = new Float32Array(requested);
    let covered = 0;

    for (const chunk of this.chunks) {
      const chunkStart = chunk.startFrame;
      const chunkEnd = chunkStart + chunk.samples.length;
      if (chunkEnd <= startFrame || chunkStart >= endFrame) continue;

      const copyStart = Math.max(chunkStart, startFrame);
      const copyEnd = Math.min(chunkEnd, endFrame);
      samples.set(
        chunk.samples.subarray(copyStart - chunkStart, copyEnd - chunkStart),
        copyStart - startFrame,
      );
      covered += copyEnd - copyStart;
    }

    return { samples, covered, requested };
  }
}
