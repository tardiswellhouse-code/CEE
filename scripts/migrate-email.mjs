// Config version 4 → 5 (decisions.md 2026-12-04): [plugin.smtp] + [plugin.pop3] → [plugin.email] with one
// account row, `mail`, which is also its channel; the inbox is checked when [plugin.pop3] was enabled.
//   plugins.ini:  the two sections → [plugin.email] (in [plugin.smtp]'s place; [plugin.pop3] removed)
//   mappings.ini: channel = email → channel = mail; pop3.inbox → email.mail (input = …, in.…, {input.…})
// The passwords are in the secrets file, which this does not touch: there, [plugin.smtp] password = … and
// [plugin.pop3] password = … become [plugin.email] account.mail.password = … (printed by migrate-config).

export const ACCOUNT = 'mail';

/** Split INI text into blocks: [{ name (lower-case section, '' before the first), lines }]. */
function blocks(text) {
  const out = [{ name: '', lines: [] }];
  for (const line of text.split(/\r?\n/)) {
    const h = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (h) out.push({ name: h[1].trim().toLowerCase(), lines: [line] });
    else out.at(-1).lines.push(line);
  }
  return out;
}

/** key = value lines of a block → Map(lower-case key → value, comments dropped). */
function values(block) {
  const m = new Map();
  for (const line of block?.lines.slice(1) ?? []) {
    const kv = /^\s*([^#=\s][^=]*?)\s*=\s*(.*?)\s*(#.*)?$/.exec(line);
    if (kv) m.set(kv[1].toLowerCase(), kv[2]);
  }
  return m;
}

/** The account used for reading when the inbox had a login of its own (see plan). */
export const INBOX_ACCOUNT = 'inbox';
const on = (v) => /^(true|yes|on|1)$/i.test(v ?? '');

/**
 * plugins.ini text → how the old sections map to accounts. One account (`mail`) normally; two when the inbox
 * was read with another login than the one mail was sent with (a relay for sending, a mailbox for reading):
 * `mail` sends, `inbox` reads, each with its own login and password.
 */
export function plan(text) {
  const bs = blocks(text);
  const smtp = bs.find((b) => b.name === 'plugin.smtp');
  const pop3 = bs.find((b) => b.name === 'plugin.pop3');
  const s = values(smtp);
  const p = values(pop3);
  const sendLogin = s.get('user') || '';
  const readLogin = p.get('user') || '';
  const split = Boolean(smtp && on(p.get('enabled')) && sendLogin && readLogin && sendLogin.toLowerCase() !== readLogin.toLowerCase());
  return { smtp, pop3, s, p, split, reader: split ? INBOX_ACCOUNT : ACCOUNT };
}

export function emailSection(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const bs = blocks(text);
  const { s, p, split } = plan(text);
  const smtp = bs.find((b) => b.name === 'plugin.smtp'); // from this parse: the blocks are replaced by identity below
  const pop3 = bs.find((b) => b.name === 'plugin.pop3');
  if (!smtp && !pop3) return text;
  const address = s.get('from') || s.get('user') || p.get('user') || '';
  const login = s.get('user') || p.get('user') || '';
  const inboxRows = (acc) => [
    `account.${acc}.inbox = true   # new mail → input email.${acc}`,
    ...(p.has('host') ? [`account.${acc}.popHost = ${p.get('host')}`] : []),
    ...(p.has('port') ? [`account.${acc}.popPort = ${p.get('port')}`] : []),
    ...(p.has('tls') ? [`account.${acc}.popTls = ${p.get('tls')}`] : []),
    ...(p.has('pollsec') ? [`account.${acc}.pollSec = ${p.get('pollsec')}`] : []),
    ...(p.has('maxbodychars') ? [`account.${acc}.maxBodyChars = ${p.get('maxbodychars')}`] : []),
  ];
  // No address anywhere (a disabled stub section): no account row, which would not load with an empty address.
  const mailRows = !address ? [] : [
    `account.${ACCOUNT}.address = ${address}   # the channel "${ACCOUNT}": SEND_EMAIL sends from this account`,
    ...(login && login !== address ? [`account.${ACCOUNT}.user = ${login}`] : []),
    ...(s.has('host') ? [`account.${ACCOUNT}.smtpHost = ${s.get('host')}`] : []),
    ...(s.has('port') ? [`account.${ACCOUNT}.smtpPort = ${s.get('port')}`] : []),
    ...(on(p.get('enabled')) && !split ? inboxRows(ACCOUNT) : []),
  ];
  const readLogin = p.get('user') || '';
  const readerRows = !split ? [] : [
    `account.${INBOX_ACCOUNT}.address = ${readLogin.includes('@') ? readLogin : address}   # [plugin.pop3] had its own login: read with it`,
    ...(readLogin.includes('@') ? [] : [`account.${INBOX_ACCOUNT}.user = ${readLogin}`]),
    ...inboxRows(INBOX_ACCOUNT),
  ];
  const rows = [
    '[plugin.email]   # was [plugin.smtp] + [plugin.pop3] (scripts/migrate-email.mjs, decisions.md 2026-12-04)',
    `enabled = ${address && (on(s.get('enabled')) || on(p.get('enabled'))) ? 'true' : 'false'}`,
    ...(s.has('spoolmaxagehours') ? [`spoolMaxAgeHours = ${s.get('spoolmaxagehours')}`] : []),
    ...mailRows,
    ...readerRows,
    '',
  ];
  const first = smtp ?? pop3;
  return bs.filter((b) => b === first || (b !== smtp && b !== pop3))
    .map((b) => (b === first ? rows : b.lines).join(nl)).filter((t, i) => i > 0 || t !== '').join(nl);
}

/** mappings.ini text (+ the old plugins.ini, which says which account reads the inbox) → converted. */
export function emailMappings(text, pluginsText = '') {
  const { reader } = plan(pluginsText);
  return text
    .replace(/^(\s*channel\s*=\s*)email(?=\s*(#.*)?$)/gim, `$1${ACCOUNT}`)
    .replace(/\bpop3\.inbox\b/g, `email.${reader}`);
}

/** What the owner changes in the secrets file (printed; the converter never reads it), for the old plugins.ini. */
export function secretsNote(pluginsText = '') {
  if (plan(pluginsText).split) {
    return `In the secrets file, the email passwords move (sending and reading had different logins, so there are now two accounts):
  [plugin.smtp]  password = …   →   [plugin.email]  account.${ACCOUNT}.password = …
  [plugin.pop3]  password = …   →   [plugin.email]  account.${INBOX_ACCOUNT}.password = …`;
  }
  return `In the secrets file, the email password moves:
  [plugin.smtp]  password = …   and   [plugin.pop3]  password = …
become
  [plugin.email]
  account.${ACCOUNT}.password = …`;
}
