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
  /** Drawn at 25% and desaturated when the track is muted. */
  muted?: boolean;
}

export class WaveformLane {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly offscreen: HTMLCanvasElement;
  private readonly offscreenCtx: CanvasRenderingContext2D;

  private envelope: PeakEnvelope | null = null;
  private samples: Float32Array | null = null;
  private options: WaveformLaneOptions;
  private cssWidth = 0;
  private cssHeight = 0;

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

    if (!this.envelope) return;

    const mid = height / 2;
    const scale = height / 2 - 1;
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

    if (position === null) return;
    const x = Math.round(position * width) + 0.5;
    this.ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    this.ctx.lineWidth = 1;
    this.ctx.beginPath();
    this.ctx.moveTo(x, 0);
    this.ctx.lineTo(x, height);
    this.ctx.stroke();
  }
}
