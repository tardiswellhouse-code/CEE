import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inRanges, timeMaskAllows } from '../src/core/timeMask.js';

// 2026-11-16 is a Monday.
const at = (h, m = 0, day = 16) => new Date(2026, 10, day, h, m);

test('ranges include both ends (whole hours)', () => {
  const mask = { allowedHours: [[7, 22]], allowedDays: '*' };
  assert.equal(timeMaskAllows(mask, at(6, 59)), false);
  assert.equal(timeMaskAllows(mask, at(7, 0)), true);
  assert.equal(timeMaskAllows(mask, at(22, 59)), true);
  assert.equal(timeMaskAllows(mask, at(23, 0)), false);
});

test('"no effects from 10 pm to 6 am" = allowedHours 6-21', () => {
  const mask = { allowedHours: [[6, 21]], allowedDays: '*' };
  assert.equal(timeMaskAllows(mask, at(21, 59)), true);
  assert.equal(timeMaskAllows(mask, at(22, 0)), false);
  assert.equal(timeMaskAllows(mask, at(3, 0)), false);
  assert.equal(timeMaskAllows(mask, at(5, 59)), false);
  assert.equal(timeMaskAllows(mask, at(6, 0)), true);
});

test('hour ranges wrap across midnight', () => {
  const night = { allowedHours: [[22, 6]], allowedDays: '*' };
  assert.equal(timeMaskAllows(night, at(21, 59)), false);
  assert.equal(timeMaskAllows(night, at(22, 0)), true);
  assert.equal(timeMaskAllows(night, at(0, 30)), true);
  assert.equal(timeMaskAllows(night, at(6, 59)), true);
  assert.equal(timeMaskAllows(night, at(7, 0)), false);
});

test('day ranges wrap (Fri-Mon) and use the calendar day', () => {
  assert.equal(inRanges([[5, 1]], 5), true);
  assert.equal(inRanges([[5, 1]], 0), true);
  assert.equal(inRanges([[5, 1]], 1), true);
  assert.equal(inRanges([[5, 1]], 3), false);
  const weekdays = { allowedHours: '*', allowedDays: [[1, 5]] };
  assert.equal(timeMaskAllows(weekdays, at(12, 0, 16)), true); // Monday
  assert.equal(timeMaskAllows(weekdays, at(12, 0, 15)), false); // Sunday
});

test('lists and single values', () => {
  assert.equal(inRanges([[1, 1], [3, 4]], 3), true);
  assert.equal(inRanges([[1, 1], [3, 4]], 2), false);
  assert.equal(inRanges('*', 17), true);
});

test('cron-like match rows (sec min hour dom month dow): OR-ed, and combined with the shorthand', async () => {
  const { parseCron } = await import('../src/core/cron.js');
  const rows = (...p) => p.map((x) => parseCron(x));
  // weekdays 07:00–22:59, weekends 09:00–23:59
  const mask = { allowedHours: '*', allowedDays: '*', matchers: rows('* * 7-22 * * 1-5', '* * 9-23 * * 0,6') };
  assert.equal(timeMaskAllows(mask, at(7, 0)), true); // Monday 07:00
  assert.equal(timeMaskAllows(mask, at(8, 0, 21)), false); // Saturday 08:00
  assert.equal(timeMaskAllows(mask, at(23, 30, 22)), true); // Sunday 23:30
  // down to the second and the month: only the first 10 s of each minute, in December
  const dec = { allowedHours: '*', allowedDays: '*', matchers: rows('0-9 * * * 12 *') };
  assert.equal(timeMaskAllows(dec, new Date(2026, 11, 3, 12, 0, 5)), true);
  assert.equal(timeMaskAllows(dec, new Date(2026, 11, 3, 12, 0, 15)), false);
  assert.equal(timeMaskAllows(dec, new Date(2026, 10, 3, 12, 0, 5)), false);
  // the shorthand still applies: hours 8–20 AND a row
  const both = { allowedHours: [[8, 20]], allowedDays: '*', matchers: rows('* * * * * 1-5') };
  assert.equal(timeMaskAllows(both, at(7, 0)), false);
  assert.equal(timeMaskAllows(both, at(9, 0)), true);
});
