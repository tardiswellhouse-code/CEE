// Time-mask evaluation (spec §5.2, amended decisions.md 2026-11-14).
//
// allowedHours / allowedDays are '*' or lists of [a, b] ranges, both ends INCLUSIVE.
// a > b wraps around: hours [22, 6] allow 22:00 through 06:59; days [5, 1] allow Fri..Mon.
// Hours are whole clock hours: [7, 22] allows 07:00:00 through 22:59:59.
// allowedDays is checked against the current calendar day (Sunday = 0), including the
// after-midnight part of a wrapping hour range.

/** @param {'*'|number[][]} ranges @param {number} value */
export function inRanges(ranges, value) {
  if (ranges === '*') return true;
  return ranges.some(([a, b]) => (a <= b ? value >= a && value <= b : value >= a || value <= b));
}

/**
 * @param {{allowedHours: '*'|number[][], allowedDays: '*'|number[][], matchers?: {matches(d: Date): boolean}[]}} mask
 * @param {Date} date local time
 */
export function timeMaskAllows(mask, date) {
  if (!inRanges(mask.allowedDays, date.getDay()) || !inRanges(mask.allowedHours, date.getHours())) return false;
  return !mask.matchers?.length || mask.matchers.some((m) => m.matches(date));
}
