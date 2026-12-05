// Fixes from the code review of 2026-12-05: the version 7 converter (retired [engine] keys, OR'ed event lines,
// number watches), the email converter (no address, separate logins), a corrupt POP3 seen list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { upgrade } from '../scripts/migrate-config.mjs';
import { whereToLines } from '../scripts/migrate-where.mjs';
import { numberWatches } from '../scripts/migrate-number-watch.mjs';
import { emailSection, emailMappings, secretsNote } from '../scripts/migrate-email.mjs';
import { parseIni } from '../src/core/iniParser.js';
import { createPop3 } from '../src/plugins/pop3/index.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
const keys = (text, section) => {
  const s = parseIni(text).sections.find((x) => x.name === section);
  return s ? Object.fromEntries(s.entries.map((e) => [e.key, e.value])) : null;
};

test('6 → 7: the retired [engine] keys go; bootCompleteEffect becomes a sys.startup mapping', () => {
  const plugins = '[config]\nversion = 6\n\n[engine]\nname = Box\nbootCompleteEffect = startup   # the old way\nlogFile = /tmp/x.log\nlogRetentionDays = 7\n\n[plugin.web]\nenabled = true\n';
  const mappings = '[config]\nversion = 6\n\n[effectlist.startup]\npriority = 1\n[subeffect]\nchannel = logic\nscript = WAIT FOR 1\nterminate = UNTIL channel.self\n[end.effectlist.startup]\n';
  const p = upgrade(plugins, 'plugins.ini', mappings).text;
  assert.deepEqual(keys(p, 'engine'), { name: 'Box' });
  const m = upgrade(mappings, 'mappings.ini', plugins).text;
  assert.deepEqual(keys(m, 'mapping.startup'), { cause: 'sys.startup', effectList: 'startup' });
  // already mapped: left alone
  const mapped = `${mappings}\n[mapping.boot]\ncause = sys.startup\neffectList = startup\n`;
  assert.equal(upgrade(mapped, 'mappings.ini', plugins).text.match(/sys\.startup/g).length, 1);
});

test('6 → 7: event lines that fired one cause each on their own move to sections of their own (the OR stays)', () => {
  const t = '[cause.x]\ntype = event\ninput = syslog.messages\ncooldownSec = 10\nstartsOff = other\n'
    + 'line.0.when = contains\nline.0.text = error\nline.0.emit = alarm\n'
    + 'line.1.when = contains\nline.1.text = fail\nline.1.emit = alarm\n'
    + 'line.2.when = contains\nline.2.text = ok\nline.2.emit = other\n\n[cause.y]\ntype = virtual\n';
  const out = whereToLines(t);
  const x = keys(out, 'cause.x');
  assert.equal(x['line.0.text'], 'error');
  assert.equal(x['line.2.text'], 'ok');
  assert.equal(x['line.1.text'], undefined);
  assert.equal(x.startsOff, 'other');
  const or = keys(out, 'cause.x.or2');
  assert.deepEqual(or, { type: 'event', input: 'syslog.messages', cooldownSec: '10', 'line.0.when': 'contains', 'line.0.text': 'fail', 'line.0.emit': 'alarm' });
  assert.ok(keys(out, 'cause.y'));
  // nothing to split: byte for byte
  const single = '[cause.z]\ntype = event\ninput = a.b\nline.0.when = contains\nline.0.text = q\nline.0.emit = z\n';
  assert.equal(whereToLines(single), single);
});

test('6 → 7: a number watch that was an event input becomes format = text; kind goes from number watches', () => {
  const t = '[plugin.file]\nenabled = true\nwatch.a.path = /a\nwatch.a.format = number\n'
    + 'watch.b.path = /b\nwatch.b.format = number\nwatch.b.kind = value\n'
    + 'watch.c.path = /c\nwatch.c.format = json\nwatch.c.kind = event\n[plugin.web]\nwatch.a.format = number\n';
  const out = numberWatches(t);
  const f = keys(out, 'plugin.file');
  assert.equal(f['watch.a.format'], 'text');
  assert.equal(f['watch.b.format'], 'number');
  assert.equal(f['watch.b.kind'], undefined);
  assert.equal(f['watch.c.kind'], 'event');
  assert.equal(keys(out, 'plugin.web')['watch.a.format'], 'number'); // other sections untouched
});

test('4 → 5 email: no address → no account row; different send and read logins → two accounts', () => {
  const stub = '[plugin.smtp]\nenabled = false\n\n[plugin.pop3]\nenabled = false\n';
  const e = keys(emailSection(stub), 'plugin.email');
  assert.equal(e.enabled, 'false');
  assert.ok(!Object.keys(e).some((k) => k.startsWith('account.')));

  const two = '[plugin.smtp]\nenabled = true\nhost = smtp.relay.example\nuser = apikey\nfrom = box@example.com\n\n'
    + '[plugin.pop3]\nenabled = true\nhost = pop.gmail.com\nuser = me@gmail.com\n';
  const t = keys(emailSection(two), 'plugin.email');
  assert.equal(t['account.mail.address'], 'box@example.com');
  assert.equal(t['account.mail.user'], 'apikey');
  assert.equal(t['account.mail.inbox'], undefined);
  assert.equal(t['account.inbox.address'], 'me@gmail.com');
  assert.equal(t['account.inbox.inbox'], 'true');
  assert.equal(t['account.inbox.popHost'], 'pop.gmail.com');
  assert.match(emailMappings('[cause.m]\ninput = pop3.inbox\n', two), /input = email\.inbox/);
  assert.match(secretsNote(two), /account\.inbox\.password/);

  const one = '[plugin.smtp]\nenabled = true\nuser = me@gmail.com\n\n[plugin.pop3]\nenabled = true\nuser = me@gmail.com\n';
  const o = keys(emailSection(one), 'plugin.email');
  assert.equal(o['account.mail.inbox'], 'true');
  assert.equal(o['account.inbox.address'], undefined);
  assert.match(emailMappings('[cause.m]\ninput = pop3.inbox\n', one), /input = email\.mail/);
});

test('POP3: an unreadable or non-list old seen file is logged and the inbox starts fresh (no crash)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cee-pop3-'));
  try {
    for (const bad of ['{not json', '{"a":1}', '5']) {
      await writeFile(path.join(dir, 'pop3-seen.json'), bad);
      const warned = [];
      const p = createPop3({ cfg: { host: 'h', pollSec: 3600 }, stateDir: dir, seenFile: 'pop3-seen-mail.json', adoptSeen: 'pop3-seen.json',
        input: { stale() {}, event() {} }, logger: { ...quiet, warn: (e) => warned.push(e) }, simulate: false,
        fetchImpl: async () => ({ uids: [], messages: [] }) });
      await p.start(); // must not reject
      p.stop();
      assert.deepEqual(warned, ['pop3.stateUnreadable'], bad);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); // a first check may still be saving its list
  }
});
