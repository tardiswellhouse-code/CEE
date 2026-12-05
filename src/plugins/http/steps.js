// The http plugin's commands on the rest conduit (decisions.md 2026-11-18):
//   REST_GET    url=<url> [var=<name>]
//   REST_POST   url=<url> [json=<text>] [var=<name>]
//   REST_PUT    url=<url> [json=<text>] [var=<name>]
//   REST_DELETE url=<url> [var=<name>]
// {sys.var.x} / {sys.time.x} placeholders in url and json. var= stores the HTTP status in
// sys.var.<name> when the answer comes (0 = no answer / refused), so later steps can WAIT UNTIL or
// check it; the step itself never waits. Hosts can be limited ([plugin.http] allowedHosts); an
// optional bearer token (secrets file) is sent as Authorization: Bearer.

import { checkPlaceholders, keyFields } from '../placeholders.js';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const step = (method) => {
  const keyword = `REST_${method}`;
  const body = method === 'POST' || method === 'PUT';
  return {
    kind: `rest${method[0]}${method.slice(1).toLowerCase()}`, keyword, channelKinds: ['rest'], instant: true,
    help: {
      syntax: `${keyword} url={url}${body ? ' [json={json}]' : ''} [var={name}]`,
      description: `Send an HTTP ${method}${body ? ' (with a JSON body)' : ''}. var= puts the HTTP status in sys.var.<name> when the answer comes (0 = no answer).`,
      args: { url: 'http://host:port/path — {sys.var.x} allowed', ...(body ? { json: '{"state": "on"}' } : {}), name: 'variable name' },
    },
    parse(text, { StepError, refs }) {
      const fv = keyFields(text, keyword, ['url', ...(body ? ['json'] : []), 'var'], StepError);
      if (!fv.url) throw new StepError(`expected ${keyword} url=<url>${body ? ' [json=<text>]' : ''} [var=<name>]`, 1);
      checkPlaceholders(fv.url, { StepError, refs }, keyword);
      let u;
      try {
        u = new URL(fv.url.replace(/\{[^}]*\}/g, '0'));
      } catch {
        throw new StepError(`${keyword}: '${fv.url}' is not a URL`, 1);
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new StepError(`${keyword}: only http:// and https:// URLs`, 1);
      if (fv.json !== undefined) {
        checkPlaceholders(fv.json, { StepError, refs }, keyword, { sysOnly: true }); // JSON braces are literal
        try {
          JSON.parse(fv.json.replace(/\{sys\.[^}]*\}/g, '0'));
        } catch {
          throw new StepError(`${keyword}: json= is not valid JSON`, 1);
        }
      }
      if (fv.var !== undefined) {
        if (!NAME.test(fv.var)) throw new StepError(`${keyword}: var=${fv.var} is not a variable name`, 1);
        refs.varsSet.push({ name: fv.var, column: 1 });
      }
      return { method, url: fv.url, json: fv.json ?? null, varName: fv.var ?? null };
    },
  };
};

export const HTTP_STEPS = ['GET', 'POST', 'PUT', 'DELETE'].map(step);

export function httpRuntimes({ cfg, simulate, logger, fetchFn = globalThis.fetch }) {
  const allowed = (cfg.allowedHosts ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const runtime = {
    onEnter(run, s) {
      const url = run.interpolate(s.url);
      const json = s.json === null ? null : run.interpolate(s.json);
      const fields = { method: s.method, url };
      let host;
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        run.log('warn', 'rest.badUrl', fields);
        if (s.varName) run.setVar(s.varName, 0);
        return;
      }
      if (allowed.length && !allowed.includes(host)) {
        run.log('warn', 'rest.hostNotAllowed', { ...fields, allowedHosts: allowed.join(', ') });
        if (s.varName) run.setVar(s.varName, 0);
        return;
      }
      if (simulate) {
        logger.info('rest.request', { ...fields, simulated: true });
        if (s.varName) run.setVar(s.varName, 200);
        return;
      }
      const headers = {};
      if (json !== null) headers['Content-Type'] = 'application/json';
      if (cfg.bearerToken) headers.Authorization = `Bearer ${cfg.bearerToken}`;
      fetchFn(url, { method: s.method, headers, body: json ?? undefined, signal: AbortSignal.timeout(cfg.timeoutSec * 1000), redirect: 'manual' })
        .then((res) => {
          logger.info('rest.response', { ...fields, status: res.status });
          if (s.varName) run.setVar(s.varName, res.status);
          res.body?.cancel?.().catch(() => {}); // the body isn't used
        })
        .catch((err) => {
          logger.warn('rest.failed', { ...fields, message: err.name === 'TimeoutError' ? `no answer in ${cfg.timeoutSec} s` : err.message });
          if (s.varName) run.setVar(s.varName, 0);
        });
    },
  };
  return Object.fromEntries(HTTP_STEPS.map((d) => [d.kind, runtime]));
}
