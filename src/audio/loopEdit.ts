/**
 * Deriving a playable loop buffer from a recorded take.
 *
 * Trimming is what makes a hand-recorded loop flow: you always close the loop
 * a little late, and that overshoot is an audible stumble every time round.
 *
 * Cutting alone is not enough though. Chop a take at an arbitrary sample and
 * the end no longer joins the start, so the wrap clicks. The fix is to use the
 * material you trimmed off: the audio just past the loop point is the natural
 * continuation of the loop's end, so crossfading it into the loop's start
 * makes the wrap continuous. That material only exists because the take was
 * longer than the loop -- which is exactly the case when trimming.
 */

/** Default seam crossfade. Long enough to hide a discontinuity, short enough
 *  not to smear a transient sitting on the downbeat. */
export const DEFAULT_CROSSFADE_SEC = 0.012;

/** Never let the crossfade eat more than this share of the loop. */
const MAX_CROSSFADE_RATIO = 0.25;

export function crossfadeFramesFor(
  seconds: number,
  sampleRate: number,
  lengthFrames: number,
  availableFrames: number,
): number {
  const requested = Math.round(seconds * sampleRate);
  return Math.max(
    0,
    Math.min(requested, availableFrames, Math.floor(lengthFrames * MAX_CROSSFADE_RATIO)),
  );
}

/**
 * Build a loop of exactly `lengthFrames` from `source`, beginning at
 * `startFrame`.
 *
 * The start offset is what lets the loop be trimmed from the front as well as
 * the back -- a hand-recorded take usually has slack at both ends.
 *
 * Shorter sources are zero-padded (a track recorded at a shorter loop length
 * that is later lengthened). Where the source runs past the loop point, that
 * surplus is crossfaded into the head so the wrap is seamless.
 */
export function buildLoopBuffer(
  source: Float32Array,
  startFrame: number,
  lengthFrames: number,
  crossfadeSec = DEFAULT_CROSSFADE_SEC,
  sampleRate = 44100,
): Float32Array<ArrayBuffer> {
  const length = Math.max(0, Math.floor(lengthFrames));
  const start = Math.max(0, Math.floor(startFrame));
  const out = new Float32Array(length);
  if (length === 0) return out;

  const copy = Math.max(0, Math.min(length, source.length - start));
  if (copy > 0) out.set(source.subarray(start, start + copy), 0);

  const available = source.length - (start + length);
  const fade = crossfadeFramesFor(crossfadeSec, sampleRate, length, available);
  if (fade <= 0) return out;

  // Equal power, so the blend holds a constant level rather than dipping.
  for (let i = 0; i < fade; i++) {
    const w = (i + 0.5) / fade;
    const tail = source[start + length + i] ?? 0;
    const head = source[start + i] ?? 0;
    out[i] = tail * Math.cos((w * Math.PI) / 2) + head * Math.sin((w * Math.PI) / 2);
  }
  return out;
}

/**
 * How badly the loop jumps at the wrap, as the step between the last sample
 * and the first. Used by the tests to show the crossfade earns its place.
 */
export function seamDiscontinuity(loop: Float32Array): number {
  if (loop.length < 2) return 0;
  return Math.abs(loop[0]! - loop[loop.length - 1]!);
}

/** Whole bars at a tempo, in frames. */
export function barFrames(bpm: number, beatsPerBar: number, sampleRate: number): number {
  return Math.round((60 / bpm) * beatsPerBar * sampleRate);
}

/**
 * Snap a take to whole bars.
 *
 * Used when a count-in established the tempo: a loop that is an exact number
 * of bars keeps the click locked to it forever, instead of the two drifting
 * apart a few milliseconds per cycle.
 */
export function quantizeToBars(
  durationFrames: number,
  bpm: number,
  beatsPerBar: number,
  sampleRate: number,
): number {
  const bar = barFrames(bpm, beatsPerBar, sampleRate);
  if (bar <= 0) return durationFrames;
  return Math.max(1, Math.round(durationFrames / bar)) * bar;
}
