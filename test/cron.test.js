import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCron, CronError } from '../src/core/cron.js';

// 2026-11-16 is a Monday.
const at = (h, m = 0, s = 0, day = 16, month = 11) => new Date(2026, month - 1, day, h, m, s);

test('every hour on the hour', () => {
  const c = parseCron('0 0 * * * *');
  assert.equal(c.matches(at(15, 0, 0)), true);
  assert.equal(c.matches(at(15, 0, 1)), false);
  assert.equal(c.matches(at(15, 1, 0)), false);
});

test('lists, ranges and steps', () => {
  const c = parseCron('*/15 0-30/10 7,12,18 * * *');
  assert.equal(c.matches(at(12, 20, 45)), true);
  assert.equal(c.matches(at(12, 25, 45)), false);
  assert.equal(c.matches(at(13, 20, 45)), false);
  assert.equal(c.matches(at(7, 0, 50)), false);
  assert.equal(parseCron('0 5/20 * * * *').matches(at(1, 45)), true); // a/n = a to max
});

test('day-of-week: 0 and 7 are Sunday', () => {
  assert.equal(parseCron('0 0 9 * * 7').matches(at(9, 0, 0, 15)), true); // Sun 15 Nov
  assert.equal(parseCron('0 0 9 * * 1-5').matches(at(9, 0, 0, 15)), false);
});

test('dom and dow both restricted: either matches (classic cron)', () => {
  const c = parseCron('0 0 12 1 * 1'); // the 1st of the month OR any Monday
  assert.equal(c.matches(at(12, 0, 0, 16)), true); // Monday 16th
  assert.equal(c.matches(at(12, 0, 0, 1, 12)), true); // Tue 1 Dec
  assert.equal(c.matches(at(12, 0, 0, 17)), false); // Tue 17th
  assert.equal(parseCron('0 0 12 1 * *').matches(at(12, 0, 0, 16)), false); // dom only
});

test('month field', () => {
  assert.equal(parseCron('0 0 0 25 12 *').matches(at(0, 0, 0, 25, 12)), true);
  assert.equal(parseCron('0 0 0 25 12 *').matches(at(0, 0, 0, 25, 11)), false);
});

test('bad schedules are rejected with a reason', () => {
  const bad = (s, re) => assert.throws(() => parseCron(s), (e) => e instanceof CronError && re.test(e.message));
  bad('0 0 * * *', /expected 6 fields/);
  bad('60 0 * * * *', /second: '60' is outside 0-59/);
  bad('0 0 25 * * *', /hour/);
  bad('0 0 0 0 0 0', /day-of-month/); // the spec's old "all zeros = at boot" is invalid
  bad('0 0 5-1 * * *', /runs backwards/);
  bad('0 */0 * * * *', /step must be at least 1/);
  bad('0 0 * * JAN *', /cannot read 'JAN'/);
});
