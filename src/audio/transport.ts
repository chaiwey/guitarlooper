/**
 * Loop timing. Pure functions over numbers -- no audio objects -- so the
 * arithmetic that everything else depends on is directly testable.
 *
 * Times are AudioContext seconds; frames are sample indices on the audio
 * thread's clock. Both refer to the same timeline: frame = time * sampleRate.
 */

export type TransportState =
  | 'idle'
  | 'counting-in'
  | 'waiting'
  | 'recording-master'
  | 'playing'
  | 'stopped'
  | 'recording-track';

export function secondsToFrames(seconds: number, sampleRate: number): number {
  return Math.round(seconds * sampleRate);
}

export function framesToSeconds(frames: number, sampleRate: number): number {
  return frames / sampleRate;
}

/**
 * The first loop boundary at or after `now`.
 *
 * Returns `now` itself when `now` already sits exactly on a boundary. Callers
 * scheduling audio should add their own lookahead rather than relying on this
 * to round up, so the arithmetic here stays exact.
 */
export function nextBoundary(now: number, loopStart: number, loopDur: number): number {
  if (loopDur <= 0) return now;
  const cycles = Math.ceil((now - loopStart) / loopDur);
  return loopStart + cycles * loopDur;
}

/** Position within the current cycle, in [0, loopDur). */
export function phaseAt(now: number, loopStart: number, loopDur: number): number {
  if (loopDur <= 0) return 0;
  const phase = (now - loopStart) % loopDur;
  return phase < 0 ? phase + loopDur : phase;
}

/** How many complete cycles have elapsed since the loop started. */
export function cycleAt(now: number, loopStart: number, loopDur: number): number {
  if (loopDur <= 0) return 0;
  return Math.floor((now - loopStart) / loopDur);
}

/**
 * Snap a free-running recording to a whole number of loop cycles.
 *
 * Used when a later track is recorded against an established loop: the take is
 * rounded to the nearest whole cycle so it can never drift against track one.
 */
export function quantizeToCycles(
  durationFrames: number,
  loopFrames: number,
): number {
  if (loopFrames <= 0) return durationFrames;
  const cycles = Math.max(1, Math.round(durationFrames / loopFrames));
  return cycles * loopFrames;
}

export interface OverdubWindow {
  startFrame: number;
  length: number;
}

/**
 * Frame range to slice for an overdub, compensated for latency.
 *
 * An overdub must be cut on the loop grid, not at the moment the button was
 * pressed: buffer offset 0 has to correspond to loop phase 0, or the take
 * plays back rotated against the master by however far into the cycle you
 * happened to stop. This returns the last cycle that has fully elapsed,
 * shifted later by `offsetFrames` to undo round-trip latency.
 *
 * Returns null when no complete cycle has elapsed yet.
 */
export function overdubWindow(
  stopTime: number,
  loopStartTime: number,
  loopDur: number,
  sampleRate: number,
  offsetFrames: number,
): OverdubWindow | null {
  if (loopDur <= 0) return null;
  const completed = cycleAt(stopTime, loopStartTime, loopDur);
  if (completed < 1) return null;

  const cycleStart = loopStartTime + (completed - 1) * loopDur;
  return {
    startFrame: secondsToFrames(cycleStart, sampleRate) + offsetFrames,
    length: secondsToFrames(loopDur, sampleRate),
  };
}
