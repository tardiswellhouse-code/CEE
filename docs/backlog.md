# Backlog — noticed, not yet worked on

Effects / mappings (config work, once the engine is trusted; owner 2026-11-17):
- ~~Dematerialize: the interior light ends early and drifts out of step~~ — done 2026-11-19 (effects
  round 2 + head cache; owner: "everything looked as it should").
- ~~Chime: the top light doesn't run~~ — done 2026-11-19: each stroke (fx.chimeStroke) pulses the top
  light twice, sinusoidally (one engine cycle = inhale + exhale), over the 3.42 s stroke.
- **Many causes are unmapped** (`cause.unmapped` in the log): decide what each should do.

Engine / features (planned):
- Plugin architecture (docs/plugin-architecture.md, stages 1–5), then spec v2.0 (generic engine spec; v1.0 kept frozen).
- Boot light sequence (spec §20), IVR (decisions.md 2026-11-16), two-digit dial plan, motor support.

- **RTCP from the HT801 (optional, owner 2026-11-19: "if you really want to test"):** bind RTP port + 1,
  log the receiver reports' fraction lost / interarrival jitter (RFC 3550 §6.4.1, A.8) and the send-side
  packet spacing — the evidence for or against a C++ RTP sender. Node's RTP works fine today.

Planned (owner 2026-11-19):
- ~~**Second PIR in the phone-box door**~~ **Done 2026-11-19:** GPIO 25 → after a random 5–20 s the phone rings; cooldown 2 min (decisions.md). Still to be tried live.

Hardware (owner):
- ~~Light sensor solder joint~~ (fixed by the owner 2026-11-19: HIGH = dark); ice-bath check of the clone DS18B20; rotary dial through cold
  weather once the box is outside.

Before any public release (owner: "leave it for now", 2026-11-17):
- The Samba share `\tardis\tardis` is guest read-write (force user doctor) and holds the engine
  code (`engine/`) and the plugin folder (`plugins/`): anyone on the LAN can change code that runs
  on the Pi. Options: hide `engine/` from the share and deploy over SSH; or move the engine and
  plugins to root-owned `/opt/tardis`.

Engine v2 follow-ons (owner, 2026-11-17; see decisions.md):
1. Merge v2/plugins → master; spec v2.0.
2. Time masks: `timeMask` on every cause (dropdown); masks cron-like (sec, min, hour, day of month, month, day of week; several rows = OR), reusing src/core/cron.js.
3. Conduits (email, file, syslog, snmptrap; logic = old meta) + the script helper window; file and syslog output steps.
4. Email in over POP3/TLS → `email.inbox` event input.
5. SIP: several phones as channels; LAN phone-to-phone (B2BUA). Testing needs a second phone: the HT801 has one port, so SIP must also listen on the 10.10.42.x LAN (wlan0) for a softphone — with digest auth on that side (owner, 2026-11-17).
6. ~~Motor HAT example plugin~~ — done 2026-11-19 (src/plugins/motorhat; bench on the owner's second Pi still to do: direction sense, speed).
   Video screen plugin — done 2026-11-24 (src/plugins/video), simulated and unit-tested only. **[VERIFY]** on a Pi with a screen: mpv's DRM output options and H.264 hardware decode on a Zero 2 W, HDMI audio, CEC on / off / input switch.

Input plugins for a bigger Pi (owner 2026-12-04: "make sure someone with a Pi 5 can add it"):
- **Microphone plugin** (capture, separate from [plugin.alsa], which stays playback only): an ALSA capture
  device shared through dsnoop; a sound-level input (value) and sound events (a clap / finger snap: an onset
  above a threshold) as an event input; voice keywords through a speech engine (Vosk / whisper.cpp) on a Pi 4 / 5
  — beyond a Pi Zero 2. Its own mixer settings (Capture, ADC, ALC): the editor's controlDirection() already
  tells input controls from output ones. Example: snap your fingers → the door latch servo opens the TARDIS.
- **Camera plugin:** face / gesture recognition as event inputs (who is there, which gesture), so a cause can
  require "the right person snapped" (logic_function: and over the snap and the face). Pi 5 territory.
- Both fit the plugin API as it is (docs/plugins.md: inputs published with ctx.input(), causes on them).
