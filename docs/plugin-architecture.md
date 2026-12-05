# Plugin architecture — design (draft 2, 2026-11-17)

Status: **agreed in principle (owner, 2026-11-17)**; not built yet. Built as one release, "engine
v2", on a `v2/plugins` branch, then folded into spec v2.0 (the generic engine spec; v1.0 stays
frozen as history). **No legacy support in the engine:** the v1 build is tag `v1-final` (live v1
config copied to `~/tardis/config-v1/` on the Pi); the TARDIS config is migrated once by a
one-off script and the engine only reads the v2 format.

## 1. Why

The engine is meant to be released for general prop building. Today its hardware is fixed
(`hardware.ini` sections and `outputs.ini` channel kinds are built in) and each kind of input has its
own cause type (`gpio_latch`, `threshold`, `syslog`, …). Other builders will want addressable LEDs,
video, cameras with detection, SNMP, IR remotes and more — without changing the engine.

The model: **plugins provide resources; causes are rules over input resources; effects are scripts
on output resources (channels).**

```
plugins ──provide──▶ inputs (logic / value / event) ──▶ causes (rules) ──▶ mappings ──▶ effect lists
        └─provide──▶ channels (pwm / onoff / motor / audio / meta / plugin kinds) ◀── sub-effect scripts
```

## 2. Terms

| Term | Meaning |
|---|---|
| **Plugin** | A module that drives hardware or a service: Pi GPIO, Pi 1-Wire, ALSA, PCA9685 HAT, motor HAT, SIP phone, syslog, SMTP, web/REST, SNMP… |
| **Resource** | Something a plugin offers: an **input** (§4) or a **channel** (§5). Named `<plugin>.<resource>`, e.g. `gpio.pin23`, `onewire.28-000000840d91.temperature`, `pwm.topLight`, `sip.phone`. |
| **Role** | How the owner assigns a resource that can be used several ways — a GPIO pin is *unassigned*, *input*, *output* or *reserved*. |
| **Discovery** | A plugin listing what is actually there: 1-Wire devices on the bus, I²C addresses, ALSA cards. |

## 3. A plugin

A plugin is one ES module (in `src/plugins/<id>/` for built-ins, `~/tardis/plugins/<id>/` for
external ones) exporting a manifest and a factory:

```js
export const plugin = {
  id: 'snmp',                    // also the config section and the resource prefix
  name: 'SNMP traps',
  apiVersion: 1,                 // the engine refuses plugins for an API it doesn't speak
  schema: { fields: { … }, groups: { … } },  // its config section, same schema system as today
  provides: { inputs: ['event'], channelKinds: [] , metaSteps: ['SNMP_TRAP'] },
  needs: [],                     // other plugins it requires (e.g. a GPIO-IR plugin needs 'gpio')
};

export function create(ctx) {    // ctx: { config, logger, emitInput, registerChannel, stateDir, … }
  return {
    async discover() { … },      // optional: what's present (for the editor's dropdowns)
    resources() { … },           // the inputs / channels it offers with the current config
    async start() { … },
    stop() { … },
  };
}
```

- **In-process and trusted.** A plugin runs inside the engine with its permissions; installing one
  is like installing any program. No sandbox (out of scope; documented).
- **Reserved resources** are declared, so two plugins can't claim one pin: the GPIO plugin shows
  I²C SDA/SCL, the I²S pins, the 1-Wire pin and the fan pin as *reserved by <plugin>*.
- **Built-ins use the same interface.** Nothing a third party writes is second-class.

## 4. Inputs

Three kinds, so causes can be generic:

| Kind | Value | Examples | Rule (cause) |
|---|---|---|---|
| **logic** | true / false (+ timestamp of the change) | GPIO input pin, pump relay, PIR, "phone off hook" | **logic rule**: rising edge, falling edge, held true for X s, held false for X s; optional engine-side debounce |
| **value** | number (+ unit, + timestamp) | 1-Wire temperature, SoC temperature, mic level (dBFS), any JSON field from a file | **value rule** (§4.1) |
| **event** | a message: text + optional fields | syslog line, dialled digits, in-call DTMF, SNMP trap, IR code, "person detected" | **event rule**: pattern / field match, optional source filter |

Rules carry the generic filters that exist today (when, count, settle, cooldown, maxPerHour). A
**kernel** debounce belongs to the pin (the GPIO plugin's role settings), an **engine** "held for
X s" to the rule — as today (`debounceMs` vs `holdMs`).

### 4.1 Value rules

A value input goes through, in order: **transform** (optional equation of `x`, e.g. a thermistor
curve or a scale/offset) → **smoothing** (optional moving average or median over N samples —
rejects spikes such as the DS18B20's 85 °C power-on reading) → **the rule**:

- **equals** (whole numbers, or with a tolerance ±d for decimals);
- **above / below** a level, with **hysteresis** (no chatter at the edge);
- **inside X–Y**, **outside X–Y**;
- **crossing** a level, rising or falling only;
- **rate of change**: faster than N per second / minute, rising or falling (freeze trend);
- **changed by ≥ N** since the last fire, or **any change** beyond a dead band;
- **stale**: no new value for X s (the sensor went quiet).

Options on every rule: **held for X s** (the condition must persist), and separate causes for
**entering** and **leaving** the condition. Plus the generic filters below.

Not tied to an input, and unchanged: **virtual** (fired by EMIT), **cron**, **and_gate**,
**retrigger_timer**.

## 5. Channels

Effect scripts run on channels of a **kind**; the kind decides which script steps are allowed.

| Kind | Provided by (built-in) | Steps |
|---|---|---|
| pwm | PCA9685 plugin; GPIO plugin (software PWM pins, kernel `pwm-gpio` overlay) | equations of `t` (0–1) |
| onoff | PCA9685 plugin, GPIO plugin (output pins) | equations (≥ 0.5 = on) |
| motor | motor-HAT plugin | equations, RIGHT / LEFT / STOP |
| audio | ALSA plugin | PLAY … |
| meta | the engine | EMIT, WAIT, SET_VAR, … and plugin meta steps |

A plugin may add:
- **a channel kind** with its own steps — e.g. `ledstrip` with `PATTERN rainbow speed=2` /
  `FILL #ff0000`, or `video` with `PLAY_VIDEO x.mp4`. It registers a **step grammar** (keyword,
  arguments → parsed step, checked at config load like every other step) and a **runner** (start /
  tick / stop, like the audio player), so the editor's live check and the resource manager's
  priorities and preemption work unchanged;
- **meta steps** — e.g. `SNMP_TRAP oid=… value=…` — the same way, on the meta channel.

## 6. Built-ins as plugins

| Plugin | Config today | Provides |
|---|---|---|
| `gpio` (Pi GPIO) | `[gpio]` + per-cause pins | per pin: *unassigned*, logic *input* (bias, active level, kernel debounce), *output* (onoff channel), *software PWM* (pwm channel through the kernel's `pwm-gpio` overlay — one `dtoverlay=pwm-gpio,gpio=N` line per pin in config.txt, shown by the editor; high-resolution-timer PWM, fine for lights), or *reserved* (I²C 2/3, I²S 18–21 — also the hardware-PWM pins, left alone — 1-Wire 4, the fan pin, a gpio-shutdown pin) |
| `gpio-ir` | — | event input: decoded IR codes (kernel `gpio-ir` overlay). **Designed, built only when there is a receiver to test with** |
| `onewire` (Pi 1-Wire) | `[onewire]` | discovery of `/sys/bus/w1/devices`; value inputs per device reading (multi-value devices → several); switch chips as channels later |
| `alsa` | `[audio]` | the `audio` channel (device, mixer, streams, headroom); the mic as **a level value input only** (dBFS), unassigned by default; richer audio analysis is for other plugins (they can share the capture through dsnoop) |
| `pca9685` | `[pwm_board]` + `outputs.ini` | discovery by I²C scan; 16 channels, each disabled / pwm / onoff with name, gamma, max, safe value |
| `motorhat` | `[motor_hat]` | motor channels (the Adafruit Motor HAT is a PCA9685 at 0x60 driving TB6612s, so it reuses the PCA9685 driver) |

**I²C:** one plugin per device type (PCA9685, motor HAT, later ADCs, sensors…), all on a shared
**I²C bus service** in the engine that serialises access and does the bus scan for discovery.
| `sip` | `[sip]` + `sip_phone` causes | event inputs (dialled digits, in-call digits), logic/value phone state, the SIP meta steps |
| `syslog` | `[syslog_listener]` | event input per configured source |
| `smtp` | `[smtp]` | the SEND_EMAIL meta step |
| `web` | `[web_server]`, `[api]` | event inputs (buttons, REST), the web UI and API |
| `file` | `file_watch` causes | value / event inputs from files |
| `system` | — | value inputs: SoC temperature, throttling; `sys.*` names |

## 7. Config format

Proposal (owner to decide, §10): **`plugins.ini` replaces `hardware.ini` + `outputs.ini`**:

```ini
[plugin.gpio]
enabled = true
pin.17.role   = input        # unassigned | input | output | reserved
pin.17.name   = pumpRelay
pin.17.bias   = PULL_UP
pin.17.debounceMs = 20

[plugin.pca9685]
enabled = true
i2cAddr = 0x40
ch.5.mode = pwm              # off | pwm | onoff
ch.5.name = topLight
ch.5.gamma = 2.2

[plugin.onewire]
enabled = true
device.28-000000840d91.name = enclosure
```

and causes in `mappings.ini` point at resources:

```ini
[cause.pump]
type   = logic
input  = gpio.pumpRelay
on     = rising              # rising | falling | high | low
holdMs = 200
emitCause = pump.on
```

The editor's **Plugins** tab replaces the Hardware and Outputs tabs: one card per plugin, its
discovered devices, its resources with their roles, and which causes / effect lists use each.
Dropdowns in causes and effects list only resources of enabled plugins.

## 8. Migration

One-off: `node scripts/migrate-v1-config.mjs <v1 dir> <v2 dir>` converts the TARDIS config
(hardware.ini + outputs.ini → plugins.ini; gpio_latch / threshold / syslog / file_watch causes →
logic / value / event rules), keeping comments where lines map one to one. The engine reads only
the v2 format; the v1 build stays available as tag `v1-final`.

## 9. Build order (one release, "engine v2")

On branch `v2/plugins`, tested at each point; the Pi keeps running v1 until v2 is complete:
1. plugin interface + I²C bus service; the built-ins as plugins;
2. resources, the v2 config format, logic / value / event rules;
3. discovery (1-Wire devices, I²C scan, ALSA cards), GPIO pin table with reserved pins and
   software PWM;
4. the editor's Plugins tab (provides / used-by, enable / disable, filtered dropdowns);
5. external plugins, `docs/plugins.md` for authors, an SNMP trap plugin as the worked example;
6. migrate the TARDIS config, bench test, switch the Pi over. Then spec v2.0.

## 10. Decisions (owner, 2026-11-17)

1. **Config:** the new format (`plugins.ini` replaces `hardware.ini` + `outputs.ini`); no legacy
   support — migrate once.
2. **GPIO:** software PWM allowed as a pin role (kernel `pwm-gpio`); hardware PWM / I²S pins left
   reserved.
3. **GPIO-IR:** its own plugin; built when there is hardware to test it with.
4. **Mic:** a level value input only.
5. **Plugins:** ours ship inside the engine; third-party plugins in a separate folder
   (proposed: root-owned `/opt/tardis/plugins/`); **every plugin can be disabled from the config
   editor, and a disabled plugin is never loaded** (third-party code isn't imported).
6. **All at once:** one release on a branch instead of five deployed stages.

Still open:
- **The Samba share exposes the engine code** (`X:\engine`, guest read-write) — anyone on the LAN can
  change it. Before a public release: make `engine/` read-only on the share, or move the engine to
  `/opt`. (A protected plugin folder only helps once the engine itself is protected.)
