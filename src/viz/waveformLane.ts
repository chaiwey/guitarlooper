import { computePeaks, type PeakEnvelope } from './peaks.ts';

/**
 * Draws one track's waveform into a canvas.
 *
 * The envelope is rendered once into an offscreen canvas and blitted each
 * frame; only the playhead is redrawn. Recomputing peaks or re-walking samples
 * per frame is what makes waveform UIs stutter.
 */

export interface WaveformLaneOptions {
  color: string;
  background: string;
  /** Drawn faint when the track is muted. */
  muted?: boolean;
}

/** Vertical breathing room, so a loud take does not touch the lane border. */
const VERTICAL_PAD = 7;

export class WaveformLane {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly offscreen: HTMLCanvasElement;
  private readonly offscreenCtx: CanvasRenderingContext2D;

  private envelope: PeakEnvelope | null = null;
  private trimPreview: { start: number; end: number } | null = null;
  private samples: Float32Array | null = null;
  private options: WaveformLaneOptions;
  private cssWidth = 0;
  private cssHeight = 0;
  private observer: ResizeObserver | null = null;

  constructor(canvas: HTMLCanvasElement, options: WaveformLaneOptions) {
    this.canvas = canvas;
    this.options = options;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d canvas context unavailable');
    this.ctx = ctx;

    this.offscreen = document.createElement('canvas');
    const offscreenCtx = this.offscreen.getContext('2d');
    if (!offscreenCtx) throw new Error('2d canvas context unavailable');
    this.offscreenCtx = offscreenCtx;

    this.resize();

    // Drive sizing off the element itself. A one-shot measurement at startup
    // races layout, and window resize misses container-driven changes.
    const parent = canvas.parentElement;
    if (parent && typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(parent);
    }
  }

  dispose(): void {
    this.observer?.disconnect();
    this.observer = null;
  }

  /** Match the backing store to CSS size × devicePixelRatio, or it blurs. */
  resize(): void {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));
    if (width === this.cssWidth && height === this.cssHeight) return;

    this.cssWidth = width;
    this.cssHeight = height;
    for (const canvas of [this.canvas, this.offscreen]) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.offscreenCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Bucket count follows pixel width, so re-decimate at the new size.
    if (this.samples) this.setSamples(this.samples);
    else this.renderEnvelope();
  }

  setSamples(samples: Float32Array | null): void {
    this.samples = samples;
    this.envelope = samples ? computePeaks(samples, this.cssWidth) : null;
    this.renderEnvelope();
  }

  /**
   * Show where a pending trim would cut, as fractions of the current loop.
   * Deliberately neutral, not red -- red belongs to the record control alone.
   */
  setTrimPreview(range: { start: number; end: number } | null): void {
    this.trimPreview = range;
  }

  setOptions(options: Partial<WaveformLaneOptions>): void {
    this.options = { ...this.options, ...options };
    this.renderEnvelope();
  }

  /** Repaint the cached envelope. Called on data, size, or style change only. */
  private renderEnvelope(): void {
    const ctx = this.offscreenCtx;
    const { cssWidth: width, cssHeight: height } = this;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = this.options.background;
    ctx.fillRect(0, 0, width, height);

    // Even with no audio, a lane should read as a lane.
    ctx.fillStyle = 'rgba(255,255,255,0.07)';
    ctx.fillRect(0, Math.round(height / 2), width, 1);

    if (!this.envelope) return;

    const mid = height / 2;
    const scale = Math.max(1, height / 2 - VERTICAL_PAD);
    ctx.globalAlpha = this.options.muted ? 0.25 : 0.9;
    ctx.fillStyle = this.options.color;

    for (let x = 0; x < this.envelope.buckets; x++) {
      const low = this.envelope.min[x] ?? 0;
      const high = this.envelope.max[x] ?? 0;
      const top = mid - high * scale;
      const bottom = mid - low * scale;
      // Always at least a hairline, so silence still reads as a centre line.
      ctx.fillRect(x, top, 1, Math.max(1, bottom - top));
    }
    ctx.globalAlpha = 1;
  }

  /** Blit the cache and draw the playhead. `position` is 0..1 across the loop. */
  drawFrame(position: number | null): void {
    const { cssWidth: width, cssHeight: height } = this;
    this.ctx.clearRect(0, 0, width, height);
    this.ctx.drawImage(this.offscreen, 0, 0, width, height);

    if (this.trimPreview !== null) {
      const from = this.trimPreview.start * width;
      const to = this.trimPreview.end * width;

      // Dim what would be discarded at each end, so the cut reads as removal.
      this.ctx.fillStyle = 'rgba(11, 12, 14, 0.74)';
      if (from > 0) this.ctx.fillRect(0, 0, from, height);
      if (to < width) this.ctx.fillRect(to, 0, width - to, height);

      this.ctx.save();
      this.ctx.setLineDash([3, 3]);
      this.ctx.strokeStyle = 'rgba(233, 234, 236, 0.9)';
      this.ctx.lineWidth = 1;
      for (const x of [from, to]) {
        if (x <= 0 || x >= width) continue;
        this.ctx.beginPath();
        this.ctx.moveTo(Math.round(x) + 0.5, 0);
        this.ctx.lineTo(Math.round(x) + 0.5, height);
        this.ctx.stroke();
      }
      this.ctx.restore();
    }

    if (position === null) return;
    const x = Math.round(position * width) + 0.5;

    // A bare white hairline disappears against a bright waveform. A dark
    // backing line gives it an edge to read against on any content.
    this.ctx.lineWidth = 3;
    this.ctx.strokeStyle = 'rgba(0,0,0,0.45)';
    this.ctx.beginPath();
    this.ctx.moveTo(x, 0);
    this.ctx.lineTo(x, height);
    this.ctx.stroke();

    this.ctx.lineWidth = 1;
    this.ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    this.ctx.beginPath();
    this.ctx.moveTo(x, 0);
    this.ctx.lineTo(x, height);
    this.ctx.stroke();
  }
}
