# CEE — Cause and Effect Engine for models, props and general instrumentation

CEE runs an interactive prop from settings files instead of a program. You say what can happen
(a switch flips, a button is pressed, the phone is dialled, a temperature climbs, an email or a
syslog line arrives, a time of day comes round) and what the prop does about it (lights fade or
blink, sounds play, the phone rings, an email goes out). The engine does the rest: priorities,
taking a light from a less important effect and giving it back, safe states at power-up, and a web
page for buttons, testing and editing the settings.

It was built for a TARDIS police box over a water well, and runs it on a Raspberry Pi Zero 2 W. Nothing
in the engine is TARDIS-specific: that prop is just its first configuration
(`config/examples`).

## What it can drive and read

| | |
|---|---|
| Lights | GPIO on/off and software PWM, PCA9685 16-channel PWM boards (gamma, fades, equations of time) |
| Sound | ALSA: one channel per sound output, several sounds mixed at once, a mixer set-up per card |
| Phone | a built-in SIP registrar and endpoint: an old phone on an ATA (e.g. Grandstream HT801) rings, answers, plays sounds and menus, reacts to digits (RFC 3261 / 3264 / 4733) |
| Inputs | GPIO switches and sensors, DS18B20 thermometers, watched files and logs, syslog (with per-sender sources), email inboxes (POP3), MQTT |
| Outputs to the world | email (SMTP, spooled and retried), syslog, REST calls, MQTT, files, webhooks |
| Screen | images and video on HDMI (mpv), HDMI-CEC |
| Web | a Control page of buttons, a System page (live inputs, effects, log), a Test page, a full settings editor, REST causes and an external API |

Hardware it doesn't have is switched off in the settings. Anything else can be added as a plugin
(`docs/plugins.md`; `plugins-examples/snmptrap` is one).

## A taste of the settings

```ini
# A switch: closed → fast blink, open → back to normal
[cause.speedSwitch]
type        = logic
input       = gpio.speedSwitch
line.0.when = rises
line.0.emit = blink.fast
line.1.when = falls
line.1.emit = blink.normal

[effectlist.blinkFast]
priority = 5                       # beats any less important effect on the same light
[subeffect]
channel   = topLight
script    = 1 FOR 0.2 ; 0 FOR 0.2
terminate = LOOP UNTIL CAUSE blink.normal | OFF
[end.effectlist.blinkFast]

[mapping.blinkFast]
cause      = blink.fast
effectList = blinkFast
```

## Getting started

- **New to all this?** [A Beginner's Guide](docs/beginners-guide.md) goes from a blank SD card to a blinking,
  humming top light with a switch, step by step.
- **Install:** `docs/install.md`. It covers any Linux box with systemd and Node.js 26: a Raspberry Pi, a mini PC, a VM.
  `scripts/install.sh` sets up the folders, the `cee` service and the secrets file.
- **Try it on a PC:** `npm ci`, then `node src/engine.js --config config/examples --simulate`. Every
  hardware plugin runs on simulated hardware. The web pages are on the port in `[plugin.web]`.
- **Tests:** `npm test`.

## Documentation

| | |
|---|---|
| `docs/beginners-guide.md` | a step-by-step first build: wiring, settings, four tutorials |
| `docs/spec-v2.md` | the specification: what the engine does, the settings, the modules |
| `docs/scripting.md` | script commands per channel, names in expressions, placeholders |
| `docs/plugins.md` | writing a plugin |
| `docs/decisions.md` | every design decision, with its date and reason |
| `docs/backlog.md` | what is next |

Some documents refer to a bench build record (`setup-notes.md`) and the first specification (`spec.md`).
Those are kept with the prop and are not published here.

## Status

The engine has run the TARDIS since November 2026. Things that haven't been tried on real hardware
yet are marked *provisional* in the spec (for example MQTT).

## License

MIT, see `LICENSE`.
