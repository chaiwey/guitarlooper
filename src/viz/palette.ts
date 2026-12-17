/**
 * Track identity colors.
 *
 * From the dataviz reference palette's dark column, validated with that
 * skill's validator against the lane surface (#13161c) on the adjacent
 * pairlist: worst adjacent CVD ΔE 8.4, worst normal-vision ΔE 19.3, all six
 * at or above 3:1 contrast.
 *
 * Fixed order, assigned by track index, never cycled and never restyled by
 * state -- a muted track is its own hue at lower opacity, not a grey one.
 *
 * All six together do NOT clear the all-pairs floors (magenta and aqua collapse
 * to ΔE 1.6 under deuteranopia). That is only acceptable because color is never
 * the sole identity carrier here: every lane has a fixed row, a number, and a
 * name. Any view that superimposes tracks must carry direct labels or a legend.
 */

export const TRACK_COLORS = [
  '#3987e5', // 1 blue
  '#d95926', // 2 orange
  '#199e70', // 3 aqua
  '#c98500', // 4 yellow
  '#d55181', // 5 magenta
  '#008300', // 6 green
] as const;

/** The vocal is not one of the six tracks, so it gets its own hue. Validated
 *  as a seventh slot against the same lane surface: all checks still pass. */
export const VOCAL_COLOR = '#9085e9';

export const LANE_SURFACE = '#13161c';

export function trackColor(index: number): string {
  return TRACK_COLORS[index] ?? TRACK_COLORS[0];
}

/** Default names. Suggestive of a part, not prescriptive. */
export const TRACK_NAMES = [
  'Rhythm',
  'Bass',
  'Lead',
  'Texture',
  'Percussion',
  'Extra',
] as const;

export function trackName(index: number): string {
  return TRACK_NAMES[index] ?? `Track ${index + 1}`;
}
