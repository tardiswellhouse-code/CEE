# Cause-and-Effect Engine — Specification v2.0

**Status:** baseline for the engine as built and running on the TARDIS Pi since 2026-11-17
(git tag `v2.0-switchover`). Supersedes `spec.md` v1.0, which stays frozen as the history of the
first build. Where this document and `docs/decisions.md` differ, decisions.md is newer and wins;
`docs/setup-notes.md` records the TARDIS hardware as built.

**Revision 2026-11-24:** §3.1–§3.3, §4.2 and §4.3 brought up to date — logic / value rules as lines and single causes switched off and on (§3.3), a cause can end an effect
(`UNTIL CAUSE`), cues, `UNTIL CANCELLED`, `| OFF`. Neither v1.0 nor the first v2.0 text had a way
for a cause to end an effect other than a second list sending `CANCEL_EFFECT`.

**Revision 2026-12-05:** checked against the code as built (config version 7): cause types and engine events (§2),
ENGINE_RESTART and date placeholders (§4.2), keyed rows (§5), file / syslog / web plugins (§6), the web pages (§7),
the optional services (§8).

Related documents: `docs/plugins.md` (writing a plugin), `docs/plugin-architecture.md` (why v2
is shaped this way), `docs/decisions.md` (every decision with its date and reason),
`docs/backlog.md` (what is next).

---

# PART I — WHAT THE ENGINE DOES

## 1. Purpose

A generic cause-and-effect engine for interactive props on a Raspberry Pi. **Causes** (a door
switch, a temperature, a phone call, a button on a web page, a time of day) fire **effect lists**
(scripted light fades, sounds, phone calls, emails) under priority rules, so several things can
happen at once without fighting over the same lamp or speaker. Everything specific to one prop
lives in configuration; the engine is the same for every prop.

First application: the TARDIS wellhouse (lights on a PCA9685, sound on a WM8960, a rotary phone
on a Grandstream HT801, GPIO inputs, DS18B20 probes) — see setup-notes.md.

## 2. Concepts

| Term | Meaning |
|---|---|
| **Plugin** | Hardware or a service: GPIO, 1-Wire, PCA9685, ALSA, SIP, email, syslog, files, web, third-party. Provides inputs, channels, script steps. |
| **Input** | A live value a plugin publishes: `<plugin>.<name>`, kind **logic** (0/1), **value** (number + unit) or **event** (things that happen, with fields). Can be **stale**. |
| **Cause** | A named event. Rules (logic / value / event) turn inputs into causes; other cause types: cron, virtual (fired by EMIT), logic_function (and / or / xor / nand / nor / sequence / retrigger over other causes), sip_phone, rest, webui_button (a button and nothing else; any cause can have a /control button with `controlButton`); engine events `sys.startup`, `sys.shutdown`, `sys.clock.synced`, `sys.network.lost` / `.back`, `sys.power.low` / `.ok`, `sip.registered`, `sip.unregistered`. |
| **Mapping** | A cause name → the effect lists it starts (one or several; or none on purpose = acknowledged). In the files a `[mapping.*]` section; /config shows it as "starts" beside the cause that fires the name. |
| **Effect list** | A priority, a time mask, a preemption policy and **sub-effects**. |
| **Sub-effect** | A script on one **channel**, with a terminate line. |
| **Channel** | Something effects compete for: a light (pwm), a relay (onoff), a motor, the pooled sound channel (audio). |
| **Conduit** | A channel that is never contested and carries one service's commands: `logic` (the engine's: WAIT, EMIT, SET_VAR, …), `email`, `file`, `syslog`, plugin ones (`snmptrap`). Every channel and conduit also accepts the logic commands. |

## 3. Behaviour

### 3.1 From cause to effect
1. A plugin publishes an input change (or a web button / REST call / cron tick happens).
2. A rule turns it into a cause name; the Cause Manager applies the section's **filters** in
   order: `active` → `timeMask` → `when` (expression guard) → `countN` within `countWindowSec` →
   `settleSec` (bursts collapse to the last) → `cooldownSec` → `maxPerHour`. A storm guard
   drops a cause emitted more than 20 times a second.
3. Its mappings name the effect lists it starts (several allowed, taken in priority order, ties by name); for each, the Resource Manager checks the list's time mask, its own
   cooldown / rate limit, whether it is already running (`idempotent`), and then schedules it.
4. Each sub-effect gets its channel when free or when its list outranks the holder; the
   executor runs its script on a 25 ms tick.
5. A cause also **ends** every sub-effect whose terminate is `UNTIL CAUSE <it>` (§4.3), whether
   or not it is mapped — so a switch's on cause starts a blinking light and its off cause stops
   it, with no second effect list. A cause may start several effect lists (one `[mapping.*]` each), requested in priority order — ties by name, with a load warning when two of them share a channel.

### 3.2 Priorities and preemption (Resource Manager)
- Lower number = higher priority. A higher-priority list takes channels from a lower one
  according to the loser's **preemptionPolicy**: `STOP_ALL` (whole list ends),
  `RESTART_WHEN_CLEAR` (re-queued, restarts when all its channels are free), `CONTINUE_PARTIAL`
  (only the lost sub-effect stops).
- The **audio** channel is pooled: `[plugin.alsa] maxStreams` sounds at once; a further,
  higher-priority sound bumps the lowest.
- **Cascade termination:** a sub-effect ending `UNTIL channel.X` / `UNTIL effectList.Y` stops
  (with its RELEASE) when its target goes idle — always, transitively.
- **Ending on a cause:** a sub-effect ending `UNTIL CAUSE <c>` stops (with its RELEASE / OFF) when `c`
  happens. If its list is waiting to come back after a preemption, that sub-effect won't come back;
  a list with nothing left leaves the queue. A new request runs everything again.
- A RELEASE fade in progress gives way at once to a higher-priority request.
- States: `inactive`, `waiting` (queued for channels), `active`; per-channel queue depth limit.

### 3.3 Inputs and rules
- **logic** and **value** rules are **lines** (decisions.md 2026-11-24): each `line.N` is one trigger
  and one cause — `when` (a test from the **rule-test registry**, src/causes/ruleTests.js: built-ins
  and plugins' own), `for` (seconds the new state must hold), `emit`, and for a level line `repeatSec`.
  ```ini
  line.0.when = high    # logic: rises | falls (a change) | high | low (a level) | retrigger | count | pulse | onTime
  line.0.for  = 120
  line.0.emit = dusk
  ```
  - A **level** line (`high` / `low`, or another test with `on = while`, the default) fires once the
    state has held `for` seconds — after a start-up too — and again when its cause (or its section) is
    switched back on while the state still holds. `rises` / `falls` (`on = enter` / `leave`) need a
    real change and never fire at start-up. An edge test (`count`, `pulse`, `change`, `crossing`)
    fires when it happens.
  - logic tests besides the four: `retrigger` (in at the first activation, each one keeps it in
    `holdSec` more — occupancy), `count` (`count` activations within `windowSec`; edge), `pulse`
    (active shorter than `maxMs`: a short press; edge), `onTime` (in while the input has been active
    `onSec` in total within the last `windowSec`, a sliding window: e.g. a pump on over 30 minutes of any hour).
  - value: `transform` (expression of `x`) → `smooth` (mean / median of `smoothN`) → tests above,
    below, inside, outside, equals (± tolerance), crossing (edge, by direction), rate (per second,
    by direction), change (edge: moved by N since it last fired), stale. Hysteresis widens the way out.
- **event** cause (event fields are text): each `line.N` tests the event (`when`) and names a cause
  (`emit`). Lines naming the same cause must all pass for it to fire (AND); lines naming different
  causes fire on their own (config version 7, decisions.md 2026-12-04; the `where.N` filter rows are
  gone). A line tests one `field` (default `value`) with one
  string test from the registry: `equals` / `contains` / `startsWith` / `endsWith` (`text`,
  `ignoreCase`), `pattern` / `notPattern` (regex; a leading `(?i)` = any case), `range` (the field as
  a number: `min` and/or `max`; an event without the field passes), plugins' own. `emitOnChange`,
  `emitOnStale`, `emitOnFresh`.
- **logic_function** over other causes (`condition.N`: cause, count, negate): `and` / `or` (at once),
  `xor` / `nand` / `nor` (when `windowSec` closes), `sequence` (in order within the window),
  `retrigger` (`holdSec`, emitOnStart / emitOnExpire). `emitOnMatch`, `emitOnNoMatch` (window closed
  without one), `resetOnEmit`; activating the section clears it.
- The state found at start, or the first reading, only seeds a line (no change), except that a level
  line fires from it once it has held its time. One reading per input is shared by every rule on it.
- **Switching causes off and on** (`DEACTIVATE_CAUSE` / `ACTIVATE_CAUSE`, §4.2): a section name switches
  the whole section; a cause name switches just that cause, wherever it comes from — the other lines of
  its section keep watching. Everything is on again after a restart, except the causes a section lists in
  `startsOff`.
- **A problem and its fix** (the pattern for long-lasting conditions — dark / light, alarms):
  `DEACTIVATE_CAUSE <problem> UNTIL CAUSE <fix>` in the problem's effect stops watching the problem and
  starts watching for the fix (switched on if it was off); when the fix happens the problem is watched
  again and the fix goes back off. The fix is a cause listed in `startsOff`, so it is only watched while
  its problem is known. A problem is announced once until it is put right. A cause whose effect list is already running is
  still ignored (`idempotent`).

### 3.4 Safety and robustness
- Every output channel has a `safeValue`, written at engine start and stop (a crash + restart
  ends in a known state).
- Invalid configuration never runs: every problem is reported with file, line and section.
- Power may be cut at any time: every file the engine writes goes through temp + fsync + rename.
- No RTC: time masks and cron wait for time sync (`[engine] requireTimeSync`); staleness and
  durations use a monotonic clock (an NTP jump is not an event).
- Mail that can't be sent is spooled on disk and retried; it survives restarts.
- The engine exits once its shutdown is complete (open client connections can't hold it).
- Security (decisions.md 2026-11-24, 2026-11-25): the plugin folder is on the file share (easy to install; lock it down with a share login, the engine checks no permissions on it); a secrets file every user can read stops the engine; the
  web pages can use HTTPS (`[plugin.web] https = true`: certFile / keyFile, or a self-signed
  certificate made once); the API can require a token (`apiAuth = token`). The last two are off by default.

### 3.5 Simulated hardware
`[engine] simulate = true` or `--simulate`: hardware plugins run on mocks, SIP and syslog open no
sockets, mail is logged not sent, secrets aren't required — so the prop's real configuration
runs on a PC for development and the tests run anywhere. (`enabled = false` means a plugin is not
loaded at all; it is not the same as simulated.)

## 4. Scripts

### 4.1 Sub-effect
```ini
[effectlist.phone.dematerialize]
priority = 2                       # 1 = highest
timeMask = *                       # or a [timemask.*] name
preemptionPolicy = STOP_ALL        # STOP_ALL | RESTART_WHEN_CLEAR | CONTINUE_PARTIAL
idempotent = true                  # already running → ignore the request
cooldownSec = 0                    # rate limits on the list itself
maxPerHour = 0
[subeffect]
channel   = topLight
script    = 0 FOR 6.06 ; 0.5*Math.exp(-0.12*t)*(Math.cos(t*2*Math.PI/1.69)+1) FOR 0:20
terminate = UNTIL audio.self | RELEASE 0.5
[end.effectlist.phone.dematerialize]
```
Steps are separated by `;`. A channel may appear once per list; `audio` and conduits may repeat.
In /config each script has a **Help…** button: the commands its channel or conduit accepts,
with their syntax and a form that inserts the command.

### 4.2 Steps
| Step | Channels | |
|---|---|---|
| `LEVEL <value> [FOR <s> | UNTIL <cond>]` | pwm, onoff, motor | a level: 0 = off, 1 = full (a motor: speed); without FOR / UNTIL it holds until the sub-effect ends. The same as an equation that is just that number |
| `<expr of t> FOR <s>` / `FOR a:b` / `UNTIL <cond>` | pwm, onoff, motor | equation; `t` in seconds; `FOR a:b` runs t from a to b (backwards when a > b); value 0–1 (onoff: ≥ 0.5 = on) |
| `PLAY <file \| dir> [gain=dB] [t=a:b] [loop]` | audio, sip | WAV; a directory picks one at random; `loop` repeats gaplessly until stopped |
| `RIGHT` / `LEFT` `<speed expr>` / `STOP` | motor | (no motor driver in the first build) |
| `IF <cond>` ; … ; `ELSE IF <cond>` ; … ; `ELSE` ; … ; `END IF` | all | each part is a step; nestable; a condition is checked when the script reaches it (every LOOP pass). Example: `IF in.gpio.lightSensor ; LEVEL 1 ; ELSE ; LEVEL 0.2 ; END IF` |
| `WAIT FOR <s>` / `WAIT UNTIL <cond>` | all | |
| `CUE <name>` / `WAIT CUE <name>` | all | signals between the sub-effects of one run of one list (decisions.md 2026-11-23); also `<equation> UNTIL CUE <name>` |
| `EMIT <cause> [AFTER <s>]` | all | |
| `ENGINE_RESTART` | logic | restarts the engine (`sys.shutdown`, safe levels, then `sys.startup`); put it last |
| `CANCEL_EFFECT <list> [IMMEDIATE]`, `CANCEL_CHANNEL <ch>` | all | |
| `SET_VAR <name> = <expr>` | all | global numeric variables, `sys.var.<name>` |
| `ACTIVATE_CAUSE <cause \| section>`, `DEACTIVATE_CAUSE <cause \| section> [UNTIL CAUSE <c>]` | all | one cause, or a whole section; §3.3 |
| `SEND_EMAIL to=… subject=… [body=…]` | email | spooled, retried |
| `WRITE_FILE name=… text=…` / `APPEND_FILE name=… text=…` | file | inside `[plugin.file] writeDir`; plain file names only; a `[plugin.file] graph` row draws a data log on the System page (decisions.md 2026-12-08) |
| `SYSLOG <severity> <text>` | syslog | RFC 5424 over UDP to `[plugin.syslog] sendTo` |
| `REST_GET` / `REST_DELETE url=… [var=…]`, `REST_POST` / `REST_PUT url=… [json=…] [var=…]` | rest | http plugin; `var=` gets the HTTP status (0 = no answer); allowedHosts; optional bearer token |
| `SIP_CALL`, `SIP_ANSWER`, `HANGUP`, `WAIT_ANSWER timeout=N`, `ON_NOANSWER` / `ON_HANGUP` / `ON_BUSY emit=<cause>` | a phone channel | decisions.md 2026-11-15/16, 2026-11-18 |
| plugin commands, e.g. `SNMP_TRAP oid=…` | their conduit | third-party plugins |

Text in SEND_EMAIL, WRITE_FILE, APPEND_FILE, SYSLOG and MQTT_PUBLISH may contain `{sys.var.<name>}`,
`{sys.time.hour|hour12|minute|second|dayOfWeek|year|month|day}` and, as text, `{sys.time.date}` / `{sys.time.clock}`, filled in when the step runs.

### 4.3 Terminate line
`<condition> [| RELEASE <s> | | OFF]` — what ends the sub-effect:

| Condition | Ends when |
|---|---|
| `UNTIL channel.self` | its own script is done |
| `UNTIL CANCELLED` | never by itself: holds its last value until cancelled (CANCEL_EFFECT, /control Stop) |
| `UNTIL CAUSE <cause>` | that cause happens (§3.1 step 5, §3.2); holds its last value until then |
| `UNTIL CUE <name>` | another sub-effect of the list sends that cue (or none can any more) |
| `UNTIL channel.<ch>` / `UNTIL effectList.<list>` / `UNTIL audio.self` | that channel goes idle / that list ends / the list's sound ends |
| `UNTIL <expr>` | the expression is true, e.g. `UNTIL !in.gpio.mySwitch` (an input's level) |
| `LOOP <n>` (0 = for ever), `LOOP FOR <s>`, `LOOP UNTIL <cond>` | the script repeats; `<cond>` as above, including `CAUSE <cause>` and `CUE <name>` |

`| RELEASE <s>` fades a light to 0 over the given seconds (a sound plays on that long); `| OFF` switches
off at once (a sound stops); with neither (or RELEASE 0) a light keeps its level. A LOOP over a script
that takes no time is refused (it would spin).

Example — a light that blinks while a switch is on:
```ini
[mapping.switch.on]
cause      = switch.on
effectList = blink
[effectlist.blink]
priority = 50
[subeffect]
channel   = doorLeft
script    = 1 FOR 0.5 ; 0 FOR 0.5
terminate = LOOP UNTIL CAUSE switch.off | OFF
[end.effectlist.blink]
```

### 4.4 Expressions
A strict subset of JavaScript expressions, compiled (never eval'd): numbers, strings, booleans,
`+ - * / % **`, comparisons, `&& || !`, `?:`, `Math.<fn>` from a whitelist, `Math.PI` / `Math.E`.
Names: `t` (equations), `x` (value-rule transforms), `sys.time.hour|hour12|minute|second|dayOfWeek`,
`sys.var.<name>`, `rm.channel.<ch>.idle|priority|queueDepth`, `rm.effectList.<l>.state|active`,
`sip.registered|calling|ringing|inCall|incoming`, `env('<sound.wav>', t)` (a sound's loudness
envelope). Every name is checked at load (an unknown channel, list or never-set variable is an error).

## 5. Configuration

Two files in the config directory, plus the secrets file. Each file starts with `[config]` `version = 7`
(the format; decisions.md 2026-11-24): a missing, older or newer version stops the engine with one message —
convert an older folder with `node scripts/migrate-config.mjs <config folder>` (it keeps `*.bak-v<n>` backups).

- **plugins.ini** — `[engine]` (name, soundDir, stateDir, logLevel, bootDelaySec,
  requireTimeSync, simulate, pluginDir) and one `[plugin.<id>]` per plugin: `enabled` + its
  settings + its resources as **keyed rows** (`pin.<BCM>.*`, `ch.<0–15>.*`, `motor.<1–4>.*`,
  `device.<28-id>.*`, `watch.<name>.*`, `sound.<name>.*`, `account.<name>.*`, `phone.<name>.*`,
  `listen.<name>.*`, `source.<name>.*`, `sub.<name>.*`). Each plugin's schema validates its section.
- **mappings.ini** — `[cause.*]`, `[effectlist.*]` … `[subeffect]` … `[end.effectlist.*]`,
  `[mapping.*]`, `[timemask.*]`: `allowedHours` / `allowedDays` shorthand (`a-b` ranges, wrap
  allowed) and/or `match.N.pattern` cron rows (sec min hour day-of-month month day-of-week,
  OR'ed). Effect lists and causes each name a mask (`timeMask`, default `*`).
- **/etc/cee/secrets.ini** (root:<engine group> 640, never in git or on the share; the pre-rename
  `/etc/tardis/secrets.ini` is still read if it is the only one) — the same
  `[plugin.<id>]` headers, secret keys only (SMTP password, Test-page password, API token …).

INI rules: `#` comments (at line start or after whitespace; `\#` literal), `\` continues a line,
keys case-insensitive, duplicates are errors, did-you-mean suggestions for typos.

## 6. Built-in plugins

| Plugin | Provides | Notes |
|---|---|---|
| system | `system.socTemp` | time sync (waits for NTP) |
| gpio | per pin: logic input, onoff output, pwm (software PWM, kernel `pwm-gpio` overlay) | libgpiod tools (gpiomon / gpioset); hardware-PWM pins 12, 13, 18, 19 refused; reservedPins |
| onewire | value input per DS18B20 (offset calibration) | polled every `pollSec`, shared by all rules |
| file | per `watch.<name>` row an input: a status file (text / number / json field: its current contents) or a log (`format = lines`: each new line an event, read like `tail -f`); staleSec | monotonic staleness |
| pca9685 | pwm / onoff channels 0–15 (gamma, maxValue, safeValue) | on the shared I²C bus service |
| motorhat | motor channels 1–4 | stub in the first build |
| video | one `screen` channel (SHOW, PLAY_VIDEO, BLANK, DISPLAY ON/OFF); `video.connected`, `video.playback` | off by default; mpv on DRM/KMS over its IPC socket, HDMI-CEC via cec-ctl (decisions.md 2026-11-24) |
| mqtt | per `sub.<name>` row (a topic, wildcards allowed) an input `mqtt.<name>` — event, value (the text or a JSON field) or logic; `mqtt.connected`; the `mqtt` conduit: `MQTT_PUBLISH topic=… [qos=1] [retain] payload=…` | off by default, provisional (not tried against a real broker yet); MQTT 3.1.1, no dependencies, QoS 0/1, TLS, username + password (secret), optional retained online / offline status topic; reconnects |
| alsa | one sound channel per `sound.<name>` row (a HAT, HDMI, a USB card — each its own pool of `maxStreams` sounds, all playing at once) | per row: ALSA `device` (a dmix by card name), `card` + `mixer` ("control=value; …" set at start), headroom, sox buffer; `cacheSeconds` shared |
| email | an account row per mailbox, each a channel: SEND_EMAIL sends from it; with inbox = true, the event input `email.<account>` (new mail: subject, from, fromAddress, to, body, date); contacts | SMTP: spool + retry per account; POP3 over TLS, polled; Gmail app password (decisions.md 2026-12-04) |
| sip | listeners (`listen.<name>.address`, `.port`, `.auth`; 0.0.0.0 = all interfaces); per phone (`phone.<name>.aor`, `.alias`): a channel (kind phone, uncontested), a `sip.<name>` event input; `sip_phone` causes for one phone or every phone (`phone = *`); a sub-effect on `channel = caller` runs on the phone whose call started the list (decisions.md 2026-12-05); SIP steps; `sip.*` / `sip.<name>.*` expression names | the Pi is registrar and far end (RFC 3261 / 3264 / 4733); one call per phone (decisions.md 2026-11-18) |
| syslog | `syslog.messages` event input (every line: text, address, severity, facility, hostname, app); `syslog.<source>` per `source.<name>` row (address or subnet, severity names, facility, hostname, app; decisions.md 2026-12-04); SYSLOG out | UDP, `listen.<name>` rows (default port 5140) |
| http | the `rest` conduit (REST_GET / POST / PUT / DELETE) | allowedHosts, bearer token |
| web | /control, /diagnostic (System), /admin (Test), /config, /style, REST causes, external API + webhooks | `listen.<name>` rows (an address or an interface name, a port); Node http, SSE; Host check, JSON-only POSTs, CSP |

Third-party plugins: `[engine] pluginDir` (default `~/tardis/plugins`), one folder each with
`plugin.json` and `index.js`; imported only when enabled (docs/plugins.md).

## 7. Web interface

- **/control** — a button per `webui_button` cause and per cause marked `controlButton` (under its `controlGroup` heading), running effects with Stop.
- **/diagnostic** (the System page) — engine, Inputs (value, unit, last update, stale reason, used by), phone,
  mail queue, names for scripts, effect lists (a narrow column per channel: a mark per sub-effect, running / releasing / waiting / idle; Cancel), channels, causes and engine events, live log with filter.
- **/admin** "Test" (password) — fire any cause, forced (skips the section's own filters). Per cause, whether it is being watched: yes / "no — until <fix>" / "yes — ends <problem>'s wait" / "not yet — watched after <problem>" (the problem read from the scripts' `DEACTIVATE_CAUSE … UNTIL CAUSE` steps), with a Watch button for one a script switched off.
- **/config** (password) — Engine (and what each engine event starts), Plugins (one card per plugin from its schema, Discover, provides /
  used by), Causes (each emitted name with the effect lists it starts, also folded; a **button** tick box in the header for `controlButton`; no Mappings tab), Effect lists (live script check with column-exact errors) (priority editable folded; "started by"), Time
  masks. Check runs the real loader; Save keeps comments and untouched lines byte for byte, makes
  a .bak, writes atomically and restarts the engine under systemd.
- **External API** — `/api/config`, `/api/state`, `/api/causes`, `POST /cause/<section>`,
  webhook subscriptions (persisted; targets limited to `subscriberNetworks`); open by default,
  Bearer token optional.

## 8. Logging and operation

One JSON object per line on stdout (journald): `ts`, `level`, `event`, fields. The service is `cee`
(decisions.md 2026-11-25), installed for any user and base folder by `scripts/install.sh`
(docs/install.md); `StateDirectory=/var/lib/cee` (mail spool, SIP bindings, subscriptions).
`[engine] baseDir` (empty = the folder holding `engine/`) is where relative paths in the config count from.
Deploy from the PC: `npm run deploy` (copies to the box over its share, `-RemoteHost` / `-Share` / `-RemoteBase` for another box, `npm ci` when the lockfile
changed, smoke test in simulate mode); `-Target engine-v2` deploys a bench copy beside the
running one. Node.js current LTS; npm versions pinned exactly. Optional services from install.sh: `cee-fan` (a fan on a GPIO pin), `cee-netwatch` (Wi-Fi watchdog: reconnects a dropped link), `cee-wifisetup` (no known network for 2 minutes → an access point `<name>-setup` with a page for picking one).

---

# PART II — MODULES

| Module | Responsibility |
|---|---|
| `src/engine.js` | start-up order: config → I²C service → inputs registry → plugin host init → Outputs (+ safe state) → executor, RM, CM → host attach → cause runners → start causes → host start → `sys.startup`. Shutdown: causes stop → `sys.shutdown` → drain → RM / executor stop → safe state → host stop (reverse) → I²C close → exit. |
| `src/core/configLoader.js` | parse, validate, cross-check, compile; returns one frozen config (`engine`, `plugins`, `channels`, `inputs`, `externalPlugins`, causes, effect lists, mappings, time masks, envelopes) or a ConfigError listing every problem. Pure. |
| `src/core/schema.js` | field types and `applySchema` (fields, numbered and keyed groups, secrets mode, checks). |
| `src/core/configSchemas.js` | mappings.ini schemas: cause types and rules, effect lists, sub-effects, mappings, time masks. |
| `src/plugins/manifests.js` | built-in plugins' settings schemas, `provides`, `reserves`, `discover`. |
| `src/plugins/builtin.js`, `src/plugins/web/` | built-in plugins' run-time parts. |
| `src/core/pluginHost.js` | manifests, `needs` order, lifecycle, services, reservations. |
| `src/core/externalPlugins.js` | scan pluginDir, import enabled plugins. |
| `src/core/inputs.js` | inputs registry: publish handles, subscriptions, snapshot. |
| `src/causes/` | cause runners: rules (logic / value / event; tests in ruleTests.js), logic_function, cron, webui_button, rest; fire-report. |
| `src/core/causeManager.js` | cause filters, storm guard, active flags, force emit, queue → RM. |
| `src/core/resourceManager.js` | effect-list scheduling, priorities, preemption, cascades, queues, time masks, list rate limits. |
| `src/core/effectExecutor.js` | 25 ms tick; runs compiled steps; plugin step runtimes; variables; RELEASE. |
| `src/core/scriptParser.js`, `expr.js` | step / terminate grammar, step registry, the expression compiler. |
| `src/core/i2cBus.js` | one bus per number, serialised transfers, scan. |
| `src/core/discovery.js` | parsers for gpioinfo, ALSA, 1-Wire; runs a plugin's discover hook. |
| `src/effects/outputs.js` | value → duty (gamma, cap), coalesced writes, routing by plugin, safe state. |
| `src/effects/audio.js`, `mixer.js`, `envelope.js`, `notifier.js` | sound player, mixer set-up, loudness envelopes, mail with spool. |
| `src/drivers/` | PCA9685, GPIO in (gpiomon) and out (gpioset / sysfs PWM), sensors, syslog receiver. |
| `src/sip/` | registrar, transactions, calls, RTP, DTMF (RFC 4733). |
| `src/web/` | server, config editor (model ↔ text, comment-preserving), subscriptions; pages in `public/`. |

Tests: `npm test` (node:test), all hardware mocked; captures from the Pi as fixtures; headless
Chrome checks of every page (`scripts/web-check.mjs`).
