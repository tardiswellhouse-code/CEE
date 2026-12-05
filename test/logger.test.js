import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../src/lib/logger.js';

function capture() {
  const lines = [];
  return { lines, stream: { write: (s) => lines.push(s) } };
}
const fixedClock = () => new Date('2026-11-14T12:00:00.000Z');

test('writes one JSON object per line with ts, level, event and fields', () => {
  const { lines, stream } = capture();
  const log = createLogger({ stream, clock: fixedClock });
  log.info('cause.fired', { cause: 'phone.dematerialize' });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith('\n'));
  assert.deepEqual(JSON.parse(lines[0]), {
    ts: '2026-11-14T12:00:00.000Z',
    level: 'INFO',
    event: 'cause.fired',
    cause: 'phone.dematerialize',
  });
});

test('filters entries below the configured level', () => {
  const { lines, stream } = capture();
  const log = createLogger({ level: 'warn', stream, clock: fixedClock });
  log.debug('a');
  log.info('b');
  log.warn('c');
  log.error('d');
  assert.deepEqual(lines.map((l) => JSON.parse(l).event), ['c', 'd']);
});

test('rejects an unknown level', () => {
  assert.throws(() => createLogger({ level: 'LOUD' }), RangeError);
});

test('child loggers add fields and keep the level', () => {
  const { lines, stream } = capture();
  const log = createLogger({ level: 'INFO', stream, clock: fixedClock }).child({ module: 'rm' });
  log.debug('hidden');
  log.info('rm.channel.assigned', { channel: 'topLight' });
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.module, 'rm');
  assert.equal(entry.channel, 'topLight');
});

test('serialises Error objects with message and stack', () => {
  const { lines, stream } = capture();
  const log = createLogger({ stream, clock: fixedClock });
  const err = Object.assign(new Error('boom'), { code: 'EIO' });
  log.error('error', { err });
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.err.message, 'boom');
  assert.equal(entry.err.code, 'EIO');
  assert.match(entry.err.stack, /boom/);
});

test('fields named ts / level / event cannot overwrite the entry header', () => {
  const { lines, stream } = capture();
  const log = createLogger({ stream, clock: fixedClock });
  log.info('gpio.initial', { level: 1, event: 'x', ts: 'y', pin: 17 });
  const e = JSON.parse(lines[0]);
  assert.deepEqual([e.level, e.event, e.ts, e.pin], ['INFO', 'gpio.initial', '2026-11-14T12:00:00.000Z', 17]);
});
