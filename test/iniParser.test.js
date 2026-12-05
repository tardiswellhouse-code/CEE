import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIni } from '../src/core/iniParser.js';

const ok = (text) => {
  const r = parseIni(text, 't.ini');
  assert.deepEqual(r.errors, []);
  return r.sections;
};
const entries = (text) => ok(text).flatMap((s) => s.entries.map(({ key, value }) => [key, value]));

test('sections and entries with line numbers, in file order', () => {
  const s = ok('# header\n[a]\nx = 1\n\n[b]\ny=2\n');
  assert.deepEqual(s, [
    { name: 'a', line: 2, entries: [{ key: 'x', value: '1', line: 3, endLine: 3 }] },
    { name: 'b', line: 5, entries: [{ key: 'y', value: '2', line: 6, endLine: 6 }] },
  ]);
});

test('repeated sections are kept in order (e.g. [subeffect])', () => {
  const s = ok('[effectlist.x]\n[subeffect]\nchannel=a\n[subeffect]\nchannel=b\n[end.effectlist.x]\n');
  assert.deepEqual(s.map((x) => x.name), ['effectlist.x', 'subeffect', 'subeffect', 'end.effectlist.x']);
  assert.equal(s[2].entries[0].value, 'b');
});

test('semicolons are data, never comments', () => {
  assert.deepEqual(entries('[s]\nscript = A; B ; C\n'), [['script', 'A; B ; C']]);
});

test('value may contain = and |', () => {
  assert.deepEqual(entries('[s]\nterminate = UNTIL x == 1 | RELEASE 0.5\n'), [
    ['terminate', 'UNTIL x == 1 | RELEASE 0.5'],
  ]);
});

test('# comments: line start, after whitespace, indented; not mid-token', () => {
  assert.deepEqual(entries('# full\n  # indented\n[s]\na = INFO   # trailing\nb = ^#$\nc = x#y\n'), [
    ['a', 'INFO'],
    ['b', '^#$'],
    ['c', 'x#y'],
  ]);
});

test('\\# is a literal # even after whitespace', () => {
  assert.deepEqual(entries('[s]\nsubject = Alarm \\#1 # comment\n'), [['subject', 'Alarm #1']]);
});

test('backslash continuation joins lines with one space; line = first line', () => {
  const s = ok('[s]\nscript = EMIT a; \\\n         EMIT b; \\\n   EMIT c\nnext = 1\n');
  assert.deepEqual(s[0].entries, [
    { key: 'script', value: 'EMIT a; EMIT b; EMIT c', line: 2, endLine: 4 },
    { key: 'next', value: '1', line: 5, endLine: 5 },
  ]);
});

test('continuation with a trailing comment, and dangling continuation at EOF', () => {
  assert.deepEqual(entries('[s]\na = x \\  # note\n  y\nb = z \\'), [
    ['a', 'x y'],
    ['b', 'z'],
  ]);
});

test('continuation stops at an empty line', () => {
  assert.deepEqual(entries('[s]\na = x \\\n\nb = 2\n'), [
    ['a', 'x'],
    ['b', '2'],
  ]);
});

test('CRLF, CR and a UTF-8 BOM are accepted', () => {
  assert.deepEqual(entries('﻿[s]\r\na = 1\r\nb = 2\rc = 3'), [
    ['a', '1'],
    ['b', '2'],
    ['c', '3'],
  ]);
});

test('empty value is allowed; keys and values are trimmed; case preserved', () => {
  assert.deepEqual(entries('[S]\n  NoMatchCause   =   \nLabel =  Top Light \n'), [
    ['NoMatchCause', ''],
    ['Label', 'Top Light'],
  ]);
});

test('syntax errors are collected with line numbers', () => {
  const r = parseIni('x = 1\n[ok]\nno equals here\n[]\n[broken\nbad key = 1\n', 'f.ini');
  assert.deepEqual(
    r.errors.map((e) => [e.file, e.line]),
    [['f.ini', 1], ['f.ini', 3], ['f.ini', 4], ['f.ini', 5], ['f.ini', 6]],
  );
  assert.match(r.errors[0].message, /before any \[section\]/);
  assert.match(r.errors[1].message, /expected 'key = value'/);
  assert.match(r.errors[2].message, /empty section name/);
  assert.match(r.errors[3].message, /malformed section header/);
  assert.match(r.errors[4].message, /invalid key name/);
});
