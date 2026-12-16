// Data-log graphs (src/plugins/file/graph.js, decisions.md 2026-12-08).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseLog, parseTime, createGraphs } from '../src/plugins/file/graph.js';

test('parseTime: {sys.time.date} {sys.time.clock} is local time; ISO and ms work; other text is NaN', () => {
  assert.equal(parseTime('2026-12-08 14:05:09'), new Date(2026, 11, 8, 14, 5, 9).getTime());
  assert.equal(parseTime('2026-12-08T14:05:09Z'), Date.UTC(2026, 11, 8, 14, 5, 9));
  assert.equal(parseTime('1765200000000'), 1765200000000);
  assert.ok(Number.isNaN(parseTime('14:05:09')));
  assert.ok(Number.isNaN(parseTime('7.5')));
});

test('parseLog: date-time X column → time axis; Y = last column by default; bad lines skipped', () => {
  const text = '2026-12-08 14:00:00,7.5\n2026-12-08 14:01:00,7.6\nbroken line\n2026-12-08 14:02:00,n/a\n\n2026-12-08 14:03:00,7.4\n';
  const g = parseLog(text, { separator: 'comma', x: 1, y: 0 });
  assert.equal(g.axis, 'time');
  assert.deepEqual(g.points.map((p) => p[1]), [7.5, 7.6, 7.4]);
  assert.equal(g.points[0][2], '2026-12-08 14:00:00');
  assert.equal(g.skipped, 2);
});

test('parseLog: a date column then a time column is one X (the TARDIS temperature.csv)', () => {
  const text = '2026-12-04,10:15:00,unknown,18.2\n2026-12-08,15:15:00,7.6,21.8\n2026-12-08,15:30:00,7.4,22.3\n';
  const well = parseLog(text, { separator: 'comma', x: 1, y: 3 });
  assert.equal(well.axis, 'time');
  assert.deepEqual(well.points.map((p) => [p[0], p[1], p[2]]), [
    [new Date(2026, 11, 8, 15, 15).getTime(), 7.6, '2026-12-08 15:15:00'],
    [new Date(2026, 11, 8, 15, 30).getTime(), 7.4, '2026-12-08 15:30:00']]);
  assert.equal(well.skipped, 1);
  assert.deepEqual(parseLog(text, { x: 1, y: 4 }).points.map((p) => p[1]), [18.2, 21.8, 22.3]);
});

test('parseLog: x = 0 → the lines in order; a log of just the value', () => {
  const g = parseLog('7.5\n7.6\n7.7\n', { x: 0, y: 0 });
  assert.equal(g.axis, 'line');
  assert.deepEqual(g.points.map((p) => [p[0], p[1]]), [[1, 7.5], [2, 7.6], [3, 7.7]]);
});

test('parseLog: chosen columns, number axis, other separators', () => {
  const g = parseLog('a;1;10;x\nb;2;20;y\n', { separator: 'semicolon', x: 2, y: 3 });
  assert.equal(g.axis, 'number');
  assert.deepEqual(g.points.map((p) => [p[0], p[1]]), [[1, 10], [2, 20]]);
  const t = parseLog('mon\t5\ntue\t6\n', { separator: 'tab', x: 1, y: 2 });
  assert.equal(t.axis, 'line'); // X is neither time nor number: the lines in order, the text kept for the tip
  assert.deepEqual(t.points.map((p) => p[2]), ['mon', 'tue']);
});

test('createGraphs: only shown rows are listed; read() tails the file; a missing file says so', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cee-graph-'));
  try {
    const lines = Array.from({ length: 30 }, (_, i) => `2026-12-08 14:${String(i).padStart(2, '0')}:00,${i}`).join('\n');
    await writeFile(path.join(dir, 'well.csv'), `${lines}\n`);
    const graphs = createGraphs({ writeDir: dir, rows: [
      { key: 'well', file: 'well.csv', show: true, label: 'Well', unit: '°C', separator: 'comma', x: 1, y: 2, maxLines: 10 },
      { key: 'hidden', file: 'x.csv', show: false, label: '', unit: '', separator: 'comma', x: 1, y: 0, maxLines: 10 },
      { key: 'later', file: 'later.csv', show: true, label: '', unit: '', separator: 'comma', x: 1, y: 0, maxLines: 10 },
    ] });
    assert.deepEqual(graphs.list().map((g) => g.key), ['well', 'later']);
    const g = await graphs.read('well');
    assert.equal(g.axis, 'time');
    assert.deepEqual(g.points.map((p) => p[1]), [20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
    assert.equal((await graphs.read('later')).error, 'the file is not there yet');
    assert.equal(await graphs.read('hidden'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
