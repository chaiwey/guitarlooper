/**
 * Mixer audibility rules.
 *
 * Mute and solo are separate pieces of state, deliberately. Collapsing them
 * into one "is muted" flag per track loses the user's intent: releasing a solo
 * then has no way to know which tracks they had muted by hand, and silently
 * unmutes them.
 *
 * Pure so the interaction is testable without an AudioContext.
 */

export interface MixState {
  /** Tracks the user muted by hand. */
  muted: ReadonlySet<number>;
  /** Tracks the user soloed. */
  soloed: ReadonlySet<number>;
}

/**
 * Whether a track should be heard.
 *
 * A solo anywhere silences every track that is not soloed. A hand mute always
 * wins -- muting a soloed track is a reasonable thing to do and should not be
 * ignored.
 */
export function isAudible(index: number, state: MixState): boolean {
  if (state.muted.has(index)) return false;
  if (state.soloed.size === 0) return true;
  return state.soloed.has(index);
}

/** Whether a track is silenced only because something else is soloed. */
export function isSilencedBySolo(index: number, state: MixState): boolean {
  return (
    !state.muted.has(index) && state.soloed.size > 0 && !state.soloed.has(index)
  );
}
