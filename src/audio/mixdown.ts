/**
 * Rendering the finished thing: backing loop plus vocal, mixed to one buffer.
 *
 * Rendered offline rather than captured from the live graph, so the result is
 * deterministic and faster than real time. Crucially, playback and export use
 * the SAME render -- what you audition is byte-for-byte what you download.
 */

export interface MixTrack {
  samples: Float32Array;
  levelDb: number;
  muted: boolean;
}

export interface MixRequest {
  /** Loop tracks, each exactly one loop long. They repeat for the duration. */
  tracks: MixTrack[];
  /** The vocal take, laid over the top. Sets the length of the render. */
  vocal: Float32Array | null;
  vocalLevelDb: number;
  sampleRate: number;
  /** Render length. Defaults to the vocal length. */
  durationFrames?: number;
}

function dbToGain(db: number): number {
  return 10 ** (db / 20);
}

export async function renderMix(request: MixRequest): Promise<AudioBuffer> {
  const { tracks, vocal, sampleRate } = request;
  const frames = Math.max(
    1,
    Math.floor(request.durationFrames ?? vocal?.length ?? 0),
  );

  const ctx = new OfflineAudioContext(1, frames, sampleRate);

  // Mirror the live chain, so the export sounds like what you played to.
  const master = new GainNode(ctx, { gain: 1 });
  const limiter = new DynamicsCompressorNode(ctx, {
    threshold: -3,
    knee: 0,
    ratio: 20,
    attack: 0.002,
    release: 0.12,
  });
  master.connect(limiter);
  limiter.connect(ctx.destination);

  for (const track of tracks) {
    if (track.muted || track.samples.length === 0) continue;
    const buffer = ctx.createBuffer(1, track.samples.length, sampleRate);
    buffer.copyToChannel(track.samples as Float32Array<ArrayBuffer>, 0);
    const source = new AudioBufferSourceNode(ctx, {
      buffer,
      loop: true,
      loopStart: 0,
      loopEnd: buffer.duration,
    });
    const gain = new GainNode(ctx, { gain: dbToGain(track.levelDb) });
    source.connect(gain);
    gain.connect(master);
    source.start(0);
  }

  if (vocal && vocal.length > 0) {
    const buffer = ctx.createBuffer(1, vocal.length, sampleRate);
    buffer.copyToChannel(vocal as Float32Array<ArrayBuffer>, 0);
    const source = new AudioBufferSourceNode(ctx, { buffer });
    const gain = new GainNode(ctx, { gain: dbToGain(request.vocalLevelDb) });
    source.connect(gain);
    gain.connect(master);
    source.start(0);
  }

  return ctx.startRendering();
}

/** Peak of a rendered buffer, so the UI can warn about a hot mix. */
export function bufferPeak(buffer: AudioBuffer): number {
  const data = buffer.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < data.length; i++) {
    const magnitude = Math.abs(data[i]!);
    if (magnitude > peak) peak = magnitude;
  }
  return peak;
}

const MP3_BLOCK = 1152; // one MPEG-1 Layer III granule pair

/**
 * Encode mono Float32 to MP3.
 *
 * Yields between blocks so a long song does not freeze the UI thread; the
 * encoder is pure JS and a few minutes of audio is seconds of work.
 */
export async function encodeMp3(
  samples: Float32Array,
  sampleRate: number,
  bitrateKbps = 192,
  onProgress?: (fraction: number) => void,
): Promise<Blob> {
  // Loaded on demand: the encoder is the bulk of the bundle and most visits
  // never export. Keeps the initial load to the app itself.
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const encoder = new Mp3Encoder(1, sampleRate, bitrateKbps);
  const chunks: Uint8Array[] = [];

  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    pcm[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }

  let lastYield = performance.now();
  for (let offset = 0; offset < pcm.length; offset += MP3_BLOCK) {
    const block = pcm.subarray(offset, Math.min(offset + MP3_BLOCK, pcm.length));
    const encoded = encoder.encodeBuffer(block);
    if (encoded.length > 0) chunks.push(new Uint8Array(encoded));

    if (performance.now() - lastYield > 40) {
      onProgress?.(offset / pcm.length);
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }

  const final = encoder.flush();
  if (final.length > 0) chunks.push(new Uint8Array(final));
  onProgress?.(1);

  return new Blob(chunks as BlobPart[], { type: 'audio/mpeg' });
}

/** Hand a blob to the browser as a download. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Give the download a tick to start before revoking.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
