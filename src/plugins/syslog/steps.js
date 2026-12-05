// The syslog plugin's command on the syslog conduit (decisions.md 2026-11-17):
//   SYSLOG <severity> <text>      e.g. SYSLOG warning Pump ran too long at {sys.time.hour}:{sys.time.minute}
// Sent to [plugin.syslog] sendTo:sendPort as an RFC 5424 message over UDP (RFC 5426):
//   <PRI>1 TIMESTAMP HOSTNAME APP-NAME - - - MSG      PRI = facility × 8 + severity
// {sys.var.x} / {sys.time.x} placeholders in the text.

import dgram from 'node:dgram';
import os from 'node:os';
import { checkPlaceholders } from '../placeholders.js';

export const SEVERITY_NAMES = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];

export const SYSLOG_STEPS = [{
  kind: 'syslogSend', keyword: 'SYSLOG', channelKinds: ['syslog'], instant: true,
  help: {
    syntax: 'SYSLOG {severity} {text}',
    description: 'Send a line to the syslog server in [plugin.syslog] sendTo.',
    args: { severity: SEVERITY_NAMES.join(' | '), text: 'text' },
  },
  parse(text, { StepError, refs }) {
    const m = /^SYSLOG\s+(\S+)\s+(.+)$/is.exec(text);
    if (!m) throw new StepError('expected SYSLOG <severity> <text>', 1);
    const severity = SEVERITY_NAMES.indexOf(m[1].toLowerCase());
    if (severity < 0) throw new StepError(`SYSLOG: severity '${m[1]}' is not one of ${SEVERITY_NAMES.join(', ')}`, 8);
    checkPlaceholders(m[2], { StepError, refs }, 'SYSLOG');
    return { severity, message: m[2].trim() }; // (step.text is the step's own source)
  },
}];

/** One RFC 5424 message. */
export function formatSyslog({ facility, severity, appName, hostname = os.hostname(), text, date = new Date() }) {
  const clean = (s) => (s && /^[!-~]{1,48}$/.test(s) ? s : '-'); // RFC 5424 §6.2: PRINTUSASCII, no spaces
  return `<${facility * 8 + severity}>1 ${date.toISOString()} ${clean(hostname)} ${clean(appName)} - - - ${text}`;
}

export function syslogRuntimes({ cfg, simulate, logger }) {
  let socket = null;
  let warned = false;
  return {
    syslogSend: {
      onEnter(run, step) {
        const text = run.interpolate(step.message);
        if (!cfg.sendTo) {
          if (!warned) logger.warn('syslog.noTarget', { reason: '[plugin.syslog] sendTo is not set', step: step.text });
          warned = true;
          return;
        }
        const msg = formatSyslog({ facility: cfg.sendFacility, severity: step.severity, appName: cfg.appName, text });
        if (simulate) return void logger.info('syslog.send', { to: `${cfg.sendTo}:${cfg.sendPort}`, simulated: true, msg });
        if (!socket) {
          socket = dgram.createSocket('udp4');
          socket.on('error', (err) => logger.warn('syslog.sendSocketError', { message: err.message }));
          socket.unref();
        }
        socket.send(Buffer.from(msg, 'utf8'), cfg.sendPort, cfg.sendTo, (err) => {
          if (err) logger.warn('syslog.sendFailed', { to: cfg.sendTo, message: err.message });
        });
      },
    },
    close: () => socket?.close(),
  };
}
