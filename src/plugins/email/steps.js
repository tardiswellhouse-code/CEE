// The email plugin's step (decisions.md 2026-12-04): SEND_EMAIL to=<who> subject=<s> [body=<b>], on an
// account's channel — the mail is sent from that account. <who>: addresses and / or contact names
// ([plugin.email] contact.<name>.address), separated by commas.
// {sys.var.x} / {sys.time.x} / {input.…} placeholders in subject and body (src/plugins/placeholders.js).

import { checkPlaceholders, keyFields } from '../placeholders.js';

const ADDRESS = /^[^\s@,;]+@[^\s@,;]+$/;
const CONTACT = /^[A-Za-z][A-Za-z0-9_]*$/;

export const EMAIL_STEPS = [
  {
    kind: 'sendEmail', keyword: 'SEND_EMAIL', channelKinds: ['email'], instant: true,
    help: {
      syntax: 'SEND_EMAIL to={who} subject={subject} [body={body}]',
      description: 'Send an email from this channel\'s account (spooled and retried if the network is down). to: addresses '
        + 'and / or contact names ([plugin.email] contact.<name>), separated by commas. {sys.var.name}, {sys.time.hour}, '
        + '{input.<plugin>.<name>} fill in.',
      args: { who: 'e.g. owner  or  a@b.com, c@d.com', subject: 'text', body: 'text' },
    },
    parse(text, { StepError, refs }) {
      const fields = keyFields(text, 'SEND_EMAIL', ['to', 'subject', 'body'], StepError);
      if (!fields.to || !fields.subject) throw new StepError('expected SEND_EMAIL to=<address or contact> subject=<text> [body=<text>]', 1);
      const to = [];
      for (const w of fields.to.split(',').map((x) => x.trim()).filter(Boolean)) {
        if (ADDRESS.test(w)) to.push({ address: w });
        else if (CONTACT.test(w)) {
          to.push({ contact: w });
          refs.contacts?.push({ name: w, column: 1 }); // checked against [plugin.email] contact rows
        } else throw new StepError(`SEND_EMAIL: '${w}' is neither an email address nor a contact name`, 1);
      }
      if (!to.length) throw new StepError('SEND_EMAIL: to= names nobody', 1);
      const body = fields.body ?? '';
      for (const part of [fields.subject, body]) checkPlaceholders(part, { StepError, refs }, 'SEND_EMAIL');
      return { to, subject: fields.subject, body };
    },
  },
];

/** Recipients → "a@b, c@d" (contacts resolved; a contact may be a group of addresses). */
export function recipients(to, contacts) {
  return [...new Set(to.flatMap((r) => (r.address ? [r.address]
    : String(contacts.get(r.contact) ?? '').split(',').map((x) => x.trim()).filter(Boolean))))].join(', ');
}

/**
 * Executor runtime: hand the message to the channel's account (its notifier spools / retries / skips).
 * @param {{notifiers: Map<string, object>, contacts: Map<string, string>}} o  account → notifier; contact → address(es)
 */
export function emailRuntimes({ notifiers, contacts = new Map() }) {
  return {
    sendEmail: {
      onEnter(run, step) {
        const notifier = notifiers.get(run.channel);
        const to = recipients(step.to, contacts);
        if (!notifier) return run.log('error', 'email.noAccount', { channel: run.channel, to });
        if (!to) return run.log('error', 'email.noRecipient', { channel: run.channel, contacts: step.to.map((r) => r.contact).filter(Boolean).join(', ') });
        const msg = { to, subject: run.interpolate(step.subject), body: run.interpolate(step.body) };
        notifier.send(msg).catch((err) => run.log('error', 'email.failed', { to: msg.to, err }));
      },
    },
  };
}
