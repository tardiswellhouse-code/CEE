# Writing a plugin for the engine

A plugin adds hardware or a service to the engine without changing the engine's code: inputs
(things causes can watch), output channels (things effect scripts can drive), script steps, or
just a service running alongside. The engine's own hardware support (GPIO, 1-Wire, the PCA9685,
ALSA, SIP, email, syslog, the web UI) is built the same way — `src/plugins/manifests.js` and
`src/plugins/builtin.js` are the best reference after this page.

The worked example is **`plugins-examples/snmptrap/`**: a complete plugin that adds an
`SNMP_TRAP` script step and sends SNMPv2c traps, with no dependencies.

## 1. Where plugins live

```
<pluginDir>/<id>/plugin.json     who it is — read without running any code
<pluginDir>/<id>/index.js        the code — imported only when the plugin is enabled
```

`pluginDir` is `[engine] pluginDir` in plugins.ini (default `plugins` in the base folder — on the TARDIS
`/home/doctor/tardis/plugins`, i.e. `X:\plugins` on the Samba share). To install: copy the folder there. The engine checks no file
permissions on plugins; locking the folder down is up to you. To turn it on: tick
**enabled** on its card in /config (or `enabled = true` under `[plugin.<id>]`) and Save & restart.

**A disabled plugin is never loaded** — its code isn't imported, so a broken or unwanted plugin
can always be switched off from the editor. Its keys stay in plugins.ini, unchecked.

> Security: plugins run inside the engine, as its user, with everything the engine can do. The
> plugin folder is on the guest-writable share so installing one is just a copy (owner decision,
> 2026-11-17, kept 2026-11-25) — anyone on the LAN could add one. To lock it down: give the share a
> login (`guest ok = no`, `valid users = <user>`, `sudo smbpasswd -a <user>`), or set `pluginDir` to a
> folder outside the share.

## 2. plugin.json

```json
{ "id": "snmptrap", "name": "SNMP traps (SNMPv2c)", "version": "1.0.0", "apiVersion": 1,
  "description": "Adds the SNMP_TRAP script step …" }
```

- `id`: lower case letters, digits, `-`, `_`; must equal the folder name and must not be a
  built-in's id. It is the `[plugin.<id>]` section name and the prefix of the plugin's inputs.
- `apiVersion`: **1** (this engine). A plugin written for another version is refused.

## 3. index.js

```js
export const plugin = { id, name, apiVersion: 1, needs?, schema?, provides?, reserves?, discover?, steps? };
export function create(ctx) { return { init?, attach?, start?, stop? }; }
```

### Manifest (`plugin`)

| Field | What |
|---|---|
| `help` | what the plugin does, a few plain sentences: the top of its **Help** popup in the editor (falls back to plugin.json's `description`) |
| `needs` | ids of plugins that must start before this one (e.g. `['sip']`) |
| `schema` | the `[plugin.<id>]` settings — see §4 |
| `provides(values)` | `{ channels: [...], inputs: [...] }` the settings declare — see §5 |
| `reserves(values)` | strings like `gpio:17`, `udp:0.0.0.0:5140`, `i2c:1:0x40`; two plugins claiming one = config error |
| `discover(env)` | optional: what's attached, for the editor's Discover button — see §7 |
| `steps` | script steps it adds — see §6 |

### Lifecycle (`create(ctx)` → hooks; every plugin in `needs` order, stop in reverse)

1. **init** — open hardware, create services. `ctx.provide(name, service)` shares one.
2. **attach(engine)** — the core exists (`engine.executor`, `cm`, `rm`, `inputs`, `config`):
   register step runtimes, expression sources.
3. **start** — open sockets, start polling (the causes are subscribed by now).
4. **stop** — release everything. Never throw; errors are logged.

A plugin that throws in init or start stops the engine from starting (logged with its id) —
disable it in the editor.

### `ctx`

| | |
|---|---|
| `ctx.config` | its `[plugin.<id>]` values (defaults filled, secrets merged in) |
| `ctx.engine` | `[engine]` values (`baseDir`, `soundDir`, `stateDir`, …; paths already absolute) |
| `ctx.simulate` | true on a PC / in tests: use mocks, send nothing outward |
| `ctx.logger` | `info / warn / error / debug(event, fields)` — tagged with the plugin id |
| `ctx.input(name)` | the publish handle of its input `<id>.<name>`: `update(v)`, `event(payload)`, `stale(bool, why)`. Every input is also a script name, `in.<id>.<name>` (and `.stale`): publishing a value is all it takes to let scripts read it |
| `ctx.provide(name, svc)` / `ctx.service(name)` | share / use services (`timeSync`, `pwm`, `audio`, `sip`, …) |
| `ctx.i2c` | the shared I²C bus service: `open(bus)` → read/write handles (all transfers serialised), `scan(bus)` |
| `ctx.fullConfig` | the whole loaded config (read only) |

## 4. Settings schema

```js
schema: {
  fields: {
    enabled:   { type: 'bool', default: false },
    target:    { type: 'string', default: '', requiredWhenEnabled: true },
    port:      { type: 'int', default: 162, min: 1, max: 65535 },
    community: { type: 'string', secret: true, requiredWhenEnabled: true },   // secrets file only
  },
  groups: {
    // keyed rows: led.<key>.<field> — one row per key (pins, channels, device ids, names)
    led: { keyed: /^\d+$/, keyMessage: 'a channel number', fields: { name: { type: 'string', required: true } } },
    // numbered rows: rule.0.x, rule.1.x … (0, 1, 2 without gaps)
  },
  check: (values) => ['messages for problems across fields'],
}
```

Types: `string` (`pattern`, `nonEmpty`), `int` / `number` (`min`, `max`, `hex`), `bool`,
`enum` (`values: [...]`), `ipv4`, `intList`, `regex`. Options: `default`, `required`,
`requiredWhenEnabled`, `path` (a string that, when relative, counts from the base folder), `secret` (only in `/etc/cee/secrets.ini` under `[plugin.<id>]`, never
in plugins.ini; not required when simulated). Every problem is reported with file and line; the
editor builds the plugin's card from this schema.

**Give every field a `help`** — one or two plain sentences for someone who is not a programmer:
what it does, its unit, and what 0 / empty means. The card's **Help** button lists each field
with its help, allowed values and default (a group's own `help` heads its rows). Nothing enforces
it, but a field without one shows "(no description)". Also: `hint` = the grey text in an empty box;
`label` = the name the editor shows instead of the key.

```js
port: { type: 'int', default: 162, min: 1, max: 65535, help: "The receiver's UDP port (162 is standard)." },
```

## 5. Inputs and channels

`provides(values)` returns what the settings declare, so the config can be checked before any
code runs:

```js
provides: (v) => ({
  inputs:   [{ name: 'level', kind: 'value', unit: 'dB', label: 'Mic level' }],    // → input <id>.level
  channels: [{ name: v.name, kind: 'pwm', label: '…' }],                           // effect scripts drive it
})
```

- **Inputs** are `logic` (0 / 1), `value` (numbers) or `event` (`{ value, … }` payloads). Publish
  with `ctx.input('level').update(-32.5)` / `.event({ value: 'on' })` / `.stale(true, 'why')`.
  Causes of type logic / value / event then work on them with every rule option (see
  configSchemas.js), and they appear on /diagnostic's Inputs card.
- **Channels** of the existing kinds — `pwm`, `onoff`, `motor` — are driven by the driver your
  plugin hands over in `init()` (see §5a). A new kind with its own steps is registered with
  `registerChannelKindSteps` (talk to the engine author first).
- **Conduits** carry a service's one-shot commands: declare
  `{ name: 'snmptrap', kind: 'snmptrap', conduit: true, label: 'SNMP traps' }` in `channels` and give
  your steps `channelKinds: ['snmptrap']`. A conduit is never contested, may appear several times in
  an effect list, and also accepts the common logic commands (WAIT, EMIT, SET_VAR, …).

## 5a. Output drivers (hardware plugins)

A plugin whose channels drive real outputs gives the engine one driver in `init()`:

```js
ctx.provideOutputs({
  async setDuty(ref, duty) { … },            // pwm / onoff channels: duty 0–4095 (onoff: 0 or 4095)
  async setMotor(ref, { dir, duty }) { … },   // motor channels: dir 'forward' | 'backward' | 'stop', duty 0–4095
  async setAllOff() { … },                    // engine start / stop and the all-off safe state
});
```

`ref` is the channel's `ref` from `provides()` (e.g. a channel or motor number) — say which of your
outputs a channel is there. The engine calls at most one write per channel at a time and merges the
values that arrive meanwhile (the 25 ms tick never waits for the bus), so keep each call a plain
write. Use `ctx.i2c.open(bus)` for I²C (every transfer on a bus is serialised with the other
plugins'), and when `ctx.simulate` is true open nothing — log instead, so scripts run on a PC.

**The worked example is `src/plugins/motorhat/index.js`** (Adafruit DC & Stepper Motor HAT): a
built-in, written only against this public API — schema of plain objects, `provides()` with
`ref`, `reserves()`, `discover()`, `discoverRow`, the PCA9685 start-up over `ctx.i2c`, and a
driver with `setMotor`. Copy it as the start of your own.

## 5b. Rule tests

A plugin can add tests to the logic and value rules (and operators to event rows) instead of
writing a cause type of its own; the built-in tests are registered the same way
(src/causes/ruleTests.js — the best examples). They appear in the editor's test dropdown, with
your `help`, and only your `fields` are shown on a row that picks your test.

```js
ruleTests: [{
  rule: 'value', name: 'aboveAverage',                  // lowerCamel; rule: 'logic' | 'value' | 'event'
  needs: ['factor'], fields: { factor: { type: 'number', min: 1 } },
  help: 'in while the reading is factor × its running average',
  fieldHelp: { factor: 'How many times the average, e.g. 1.5.' },   // the line's Help popup
  create(row, api) {                                    // one per rule row
    let sum = 0, n = 0;
    return { onValue(x) { sum += x; n += 1; api.setState(x >= row.factor * (sum / n)); } };
  },
}]
```

`api.setState(in)` makes the row in / out (the engine does the hold time and the enter / leave /
while emits); `api.fire()` is an edge (the line's cause now — set `edge: true`); `api.isIn()`,
`api.now()`, `api.setTimer(ms, fn)` / `clearTimer(id)`. Logic readings are 0 / 1; `onValue(v, seed)`
gets `seed = true` for the level found at start. An event test (a string test on one field) is
`{ rule: 'event', name, fields, needs, help, compile?(row) → state, passes(value, row, state), missingPasses? }`.

## 6. Script steps

```js
steps: [{
  kind: 'snmpTrap', keyword: 'SNMP_TRAP',      // UPPER_CASE keyword, unique
  channelKinds: ['snmptrap'],                  // the conduit (or channel kind) it belongs to
  help: { syntax: 'SNMP_TRAP oid={oid} [{varOid}={value}]',   // for the editor's script helper:
          description: 'Send a trap …', args: { oid: 'trap OID' } },  // {arg} to fill in, [ … ] optional
  instant: true,                               // takes no time
  parse(text, { StepError }) {                 // the whole step text, e.g. "SNMP_TRAP oid=.1"
    // return the parsed step's fields, or throw new StepError(message, column)
  },
}]
```

Parse errors appear in the editor's live check and at config load with the exact column. At run
time the plugin handles the step in `attach`:

```js
executor.registerStepRuntime('snmpTrap', {
  onEnter(run, step) {
    // run.interpolate(text) fills in {sys.var.x} / {sys.time.hour}; run.log(level, event, fields); run.emit(cause)
    // return nothing (done) — or { done: promise, stop() } for a step that takes time
  },
});
```

## 7. Discovery

`discover(env)` runs only when someone presses **Discover** in the editor (never at start-up):

```js
async discover(env) {   // env: { config, simulate, i2c, readFile, readdir, run(cmd, args) }
  return { found: [{ key, label, detail, configured, inUse, suggest: { field: value } }], notes: [] };
}
```

`suggest` is what **Add** writes (a keyed row for row-based plugins, otherwise section fields).

## 8. Testing

Run the engine on the PC with `--simulate` and your plugin enabled; `ctx.simulate` is true, so
log instead of touching hardware or the network. Unit-test the pure parts (encoders, parsers)
with `node --test` like `test/externalPlugins.test.js` does for the SNMP example.
`scripts/snmptrap-listen.mjs` is a small trap receiver for bench tests.
