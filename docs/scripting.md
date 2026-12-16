# Scripts: commands and names

A sub-effect's **script** is a list of commands separated by `;`, run on one channel or conduit.
In /config each script has a **Help…** button listing exactly the commands its channel accepts,
with a form for each, and a "Names you can use" reference. This page is the same in writing.
Spec: docs/spec-v2.md §4.

## Commands, by channel / conduit

| Where | Commands |
|---|---|
| lights (pwm), relays (onoff) | `LEVEL <0–1> [FOR <seconds> | UNTIL <condition>]` (0 = off, 1 = full; without FOR it stays until the sub-effect ends), `<expression of t> FOR <seconds>` / `FOR a:b` / `UNTIL <condition>` |
| motor | `LEVEL <speed 0–1>`, equations (speed), `RIGHT`, `LEFT`, `STOP` |
| audio | `PLAY <file.wav \| directory> [gain=-6] [t=a:b] [loop]` |
| logic | only the common commands below |
| an email account (`[plugin.email] account.<name>`; the channel is the account's name) | `SEND_EMAIL to=<who> subject=<text> [body=<text>]` — sent from that account; `<who>`: addresses and / or contact names (`contact.<name>`), comma-separated |
| a phone (`[plugin.sip] phone.<name>.aor`; a channel, uncontested: call ownership follows the SIP rules), or `caller`: the phone whose call started the effect list (a `sip_phone` cause, or an EMIT from a sub-effect on a phone) | `SIP_ANSWER`, `SIP_CALL [sip:uri]` (no URI: this phone), `WAIT_ANSWER timeout=<s>`, `SIP_BRIDGE <phone>` (join this call to another phone), `PLAY "text" [voice=<name>]` (text to speech, [plugin.tts]; write `;` for a semicolon), `IVR <menu>` (run an `[ivr.<menu>]` menu: prompt, then one key per option — emit / menu / play / bridge / hangup / back / repeat), `HANGUP`, `PLAY …` (into its call), `ON_NOANSWER` / `ON_HANGUP` / `ON_BUSY emit=<cause>` — all act on the channel's own phone |
| screen (`[plugin.video]`; contested like a light) | `SHOW <image>` (stays until replaced), `PLAY_VIDEO <video> [loop]` (lasts until it ends; afterwards the screen is blank), `BLANK` (idle image or black), `DISPLAY ON` / `DISPLAY OFF` (HDMI-CEC) — names under `[plugin.video] mediaDir`, a folder = one file at random, `"quote"` names with spaces. `| OFF` blanks the screen when the sub-effect ends; `RELEASE` does nothing on a screen |
| file | `WRITE_FILE name=<file> text=<text>`, `APPEND_FILE name=<file> text=<text>` (inside `[plugin.file] writeDir`) |
| syslog | `SYSLOG <severity> <text>` (to `[plugin.syslog] sendTo`) |
| rest | `REST_GET url=<url> [var=<name>]`, `REST_POST url=<url> [json=<text>] [var=<name>]`, `REST_PUT …`, `REST_DELETE …` — `var=` stores the HTTP status (0 = no answer) when it arrives |
| mqtt (`[plugin.mqtt]`) | `MQTT_PUBLISH topic=<topic> [qos=1] [retain] payload=<text>` (payload takes the rest of the step; placeholders filled in) |
| plugin conduits | their own commands, e.g. `SNMP_TRAP oid=…` (snmptrap) |
| **everywhere** | `IF <condition>` … `ELSE IF <condition>` … `ELSE` … `END IF` (each a step between `;`, nestable; checked when reached, again on every LOOP), `CUE <name>`, `WAIT CUE <name>`, `WAIT FOR <s>`, `WAIT UNTIL <condition>`, `EMIT <cause> [AFTER <s>]`, `SET_VAR <name> = <expression>`, `CANCEL_EFFECT <list> [IMMEDIATE]`, `CANCEL_CHANNEL <channel>`, `ACTIVATE_CAUSE <cause | section>`, `DEACTIVATE_CAUSE <cause | section> [UNTIL CAUSE <fix>]` (a cause name: just that cause; a section: all it emits; UNTIL CAUSE: watch for the fix instead — it is switched on, and when it happens the cause is back on and the fix off again; give the fix `startsOff` in its cause section) |
| logic (only) | `ENGINE_RESTART` — restart the engine: everything stops, `sys.shutdown` fires, lights go to their safe level, and the service starts again (`sys.startup`). Put it last, after a goodbye show; only when the engine runs as a service (decisions.md 2026-12-04) |

The **terminate** line: `UNTIL channel.self` (the script finished), `UNTIL channel.<ch>`,
`UNTIL effectList.<list>`, `UNTIL audio.self` (this list's sound finished), `UNTIL CUE <name>`, `UNTIL CAUSE <cause>` (see below), `UNTIL <condition>`,
`LOOP <n>` (0 = for ever), `LOOP FOR <s>`, `LOOP UNTIL <condition>`; then `| RELEASE <s>` to fade out over
that many seconds, or `| OFF` to switch off at once (a sound stops). With neither (or `RELEASE 0`) a light keeps its level.

## Ending on a cause

`UNTIL CAUSE <cause>` (or `LOOP UNTIL CAUSE <cause>`) ends the sub-effect when that cause happens, with its
`| RELEASE` / `| OFF`. The list says itself what ends it, instead of another list sending `CANCEL_EFFECT`.
The cause need not be mapped; it can also start another list (dawn ends the night lights and starts the
dematerialise). It counts once it passes its own cause section (active, `when`, cooldown…). If the list is
waiting to come back after a pre-emption when the cause happens, those sub-effects don't come back; a list
with nothing left leaves the queue. A new request runs everything again.

## Cues: timing one sub-effect from another

Sub-effects of a list all start together. A **cue** lets one tell the others when to start, change or
stop, without leaving the list:

```ini
[subeffect]
channel   = audio
script    = CUE stroke ; PLAY bell.wav
terminate = LOOP 3
[subeffect]
channel   = topLight
script    = WAIT CUE stroke ; t FOR 1
terminate = LOOP 3 | OFF
```

- `CUE <name>` sends it and carries on at once. Names are yours, and private to this run of this list.
- `WAIT CUE <name>` pauses until it is sent. `<equation> UNTIL CUE <name>` runs a light until then.
- `terminate = UNTIL CUE <name>` ends the sub-effect when it is sent, holding until then even if its script finished.
- A cue is remembered, so arriving late is safe. Each `WAIT CUE` uses one sending, so a loop follows a loop.
- If every sub-effect that could send a cue has ended (nobody answered the phone, say), whatever waits on it ends too.
- At load, a cue nothing else sends, or sub-effects each waiting on the other, is a config error.

## One effect, many causes

Map every cause that should give the same show to the same list. An effect runs exactly as written
for every cause that reaches it. A cause that needs anything different gets its own effect list, even
if that list is nearly a copy.

## Names in expressions

Expressions appear in equations, `WAIT UNTIL`, terminate conditions, `SET_VAR`, a cause's
`when`, a cron cause's `probability` and a value rule's `transform`.

| Name | Where | Meaning |
|---|---|---|
| `t` | equations | seconds since the step started (with `FOR a:b`, runs from a to b) |
| `x` | value-rule `transform` | the input's reading |
| `sys.time.hour` · `hour12` · `minute` · `second` · `dayOfWeek` | everywhere | the clock (dayOfWeek 0 = Sunday … 6) |
| `sys.var.<name>` | everywhere | a variable set by `SET_VAR` (0 until set). Reading one nobody sets is a config error. |
| `rm.channel.<channel>.idle` · `.priority` · `.queueDepth` | not in cron `probability` | a channel's state |
| `rm.effectList.<list>.state` · `.active` | not in cron `probability` | `'inactive'`, `'waiting'`, `'active'` / true-false |
| `sip.registered` · `calling` · `ringing` · `inCall` · `incoming` | everywhere | any phone |
| `sip.<phone>.registered` · `calling` · `ringing` · `inCall` · `incoming` | everywhere | that phone |
| `in.<plugin>.<input>` | everywhere | any plugin input's reading now, e.g. `in.onewire.wellTemp`, `in.gpio.phonePir` (1 / 0). 0 until its first reading |
| `in.<plugin>.<input>.stale` | everywhere | true while that input has no good reading (never read yet, or its source stopped answering) |
| `flicker(t [, rate [, seed]])` | equations | a repeatable flicker 0–1: the same t gives the same value, so lights of one effect list flicker together |
| `env('<sound>.wav', t)` | equations | the sound's loudness envelope at time t (0–1) |
| `Math.abs sign floor ceil round trunc sqrt cbrt exp log log2 log10 sin cos tan asin acos atan sinh cosh tanh pow atan2 min max hypot random`, `Math.PI`, `Math.E` | everywhere | maths |

Patterns (event rules, dial patterns) are JavaScript regular expressions; start one with `(?i)` for
case-insensitive (also `(?m)`, `(?s)`).

Operators: `+ - * / % **`, `== != < <= > >=` (always strict), `&& || !`, `a ? b : c`.
Nothing else exists: no assignment, no functions of your own, no property access beyond these
names — and every name is checked when the config loads.

The Diagnostic page's **Names for scripts** box lists every name this config offers, with its value now.

## Placeholders in text

In `SEND_EMAIL`, `WRITE_FILE`, `APPEND_FILE`, `SYSLOG`, a REST `url=` / `json=` (and plugin commands that ask for it):
`{sys.var.<name>}` and `{sys.time.hour}` / `{sys.time.hour12}` / `{sys.time.minute}` /
`{sys.time.second}` / `{sys.time.dayOfWeek}` / `{sys.time.year}` / `{sys.time.month}` / `{sys.time.day}`, and as text
`{sys.time.date}` (2026-12-04) / `{sys.time.clock}` (14:05:09) for logs, filled in when the command runs. A `#` in text
must be written `\#` (it would start a comment); a `;` must be `\;` (it would end the command).
