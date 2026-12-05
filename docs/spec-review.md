# Spec Review — Combined Spec v1.0 vs. setup-notes (2026-11-14)

Review of `spec.md` against `setup-notes.md` (which wins on conflict) before any engine code
is written. Items already listed in setup-notes §12 are taken as given and not repeated.
Decisions taken during the review are at the end and in `decisions.md`.

## A. Conflicts with the hardware as built (not previously in §12)

| # | Spec says | As built / required | Action |
|---|---|---|---|
| A1 | 7 lighting channels (north/south/west window, 2 door windows) | 5 window boxes + topLight + interiorLight + fan = 8 of 16 PCA9685 channels | **[Resolved 2026-11-15]** map confirmed on the bench (setup-notes §6A) |
| A2 | outputs.ini has PWM and motor types only | Fan is on/off on a PCA9685 channel | Add an on/off output type (PCA9685 full-on / full-off bits). Hysteresis rule on the enclosure probe; Pi SoC temp available via `threshold` `sourceType=file` |
| A3 | One DS18B20 | Two probes on one bus; `28-5d55d446dc61` is a probable clone | `threshold` cause needs a per-sensor `offset` (calibration) parameter. ID→role map **[TBD]** |
| A4 | Pump example `activeState=HIGH` | Pump contact closed = LOW = running | Config value. Define rising/falling as **logical** (after `activeState`), not electrical |
| A5 | `device=hw:0,0`; dmix slave `hw:0,0` | Card index not stable (`vc4hdmi` is card 1) | Address by name: `hw:wm8960soundcard` |
| A6 | `/home/pi`, `/etc/tardis`, `/var/log/tardis` | `/home/doctor/tardis`; dev config in `~/tardis/config`; under the planned overlay root (§13) only `/data` persists | All engine paths configurable; defaults under the tardis tree, logs/config/state under `/data` at deployment |
| A7 | SMTP password in `hardware.ini` | `hardware.ini` sits on the open Samba share | Secrets file outside the share (§10 #5, still **[TBD]**) |
| A8 | Idle hum = all-zeros cron at boot | `sys.startup` lifecycle cause (§12) | Also: all-zeros is not a valid cron schedule (dom/month cannot be 0). Drop the special case |
| A9 | Shutdown: ramp all PWM to 0 over 500 ms | §12: shutdown effect lists with bounded timeout, then forced safe state | **[Resolved 2026-11-16]** per-channel `safeValue` in outputs.ini (default 0), applied at engine stop and start (decisions.md). Was: **Safe state per output undefined** — e.g. should the fan stay on? The bonnet holds its last outputs after the Pi halts |
| A10 | Boot sequencer pulses on "SIP registered" | Pi is the registrar; the ATA's REGISTER can arrive at any time | Replace with "SIP listener bound"; ATA registration shown as a separate live status |

## B. Spec problems that would cause trouble during implementation

1. **npm `ini` cannot parse these files.** It strips inline `;` and `#` comments from unquoted
   values, so every `;`-delimited script is truncated after its first step, and it merges
   repeated `[subeffect]` sections into a single object, which breaks the §14.5 association
   algorithm. → **Decided: custom parser** (see D1).
2. **[Resolved 2026-11-14: schema-driven coercion]** **Blind type coercion** ("numeric strings → number") mangles values such as `extension=0100`
   or numeric-looking dial patterns. → Coerce per key from a schema, not globally.
3. **[Resolved 2026-11-14: src/core/expr.js]** **`new Function` for expressions** executes arbitrary JavaScript from config that is
   editable over an unauthenticated Samba share and web UI. Also §15.4 passes only `t` and
   `Math`, while UNTIL / LOOP / probability expressions need `rm.*` and `sys.*` — the evaluation
   context is undefined. → **Decided: restricted evaluator** (see D2).
4. **Audio RELEASE cannot fade with one sox process per PLAY** — a running sox has no live
   volume control; the spec's `stopAudio` only delays the kill. → **Decided: keep the spec's
   design and accept it** (see D3).
5. **[Resolved 2026-11-15: src/drivers/pca9685.js]** **PCA9685 writes.** Separate OFF_L / OFF_H byte writes are non-atomic (a visible glitch at
   byte boundaries), and 11 channels × 40 Hz × 2 writes ≈ 880 I2C transactions/s. → Use
   auto-increment block writes of the 4 LEDn registers and only write when the 12-bit value
   changes.
6. **Polling.** WAIT polls every 100 ms; gpio-latch polls. In an async design these should be
   event-driven: the RM emits channel-idle / effect-list-complete events and waiters await them.
7. **[Resolved 2026-11-14/15 — see decisions.md]** **Undefined semantics**, to be settled when the RM / executor are designed:
   - `UNTIL channel.X` when X is already idle at start, or is started by the same effect list
     (needs "all sub-effects of a list start atomically, then conditions are armed").
   - Re-trigger of a non-idempotent list: stop-and-restart? with or without RELEASE?
   - CONTINUE_PARTIAL: does the preempted sub-effect resume when its channel frees?
   - [Resolved 2026-11-14: no — one list per cause, fan out with EMIT] Can one cause map to more than one effect list (e.g. `sys.startup` → idle hum **and** fan)?
   - [Resolved 2026-11-14: inclusive, may wrap] Time-mask hour ranges: inclusive? wrap-around (`22-6`)?
8. **Appendix A pump example never fires.** If start/stop monitoring are mapped to the pump's
   rising/falling edges, the AND-gate is reset on every cycle and can never count 5 starts.
   → Rewrite (see D4).
9. **[Resolved 2026-11-14: LOOP <expression>]** **Chimes need 24 crons + 24 effect lists**, because `LOOP sys.var.*` is evaluated at
   instantiation, before any SET_VAR in the list can run. Allowing `LOOP <expression>`
   (e.g. `LOOP sys.time.hour12`) reduces this to one hourly cause. Proposal, not yet decided.
10. **[Resolved 2026-11-15: libgpiod CLI tools]** **GPIO.** sysfs / `onoff` is gone on Trixie. Candidates: the native `node-libgpiod` binding,
    or spawning libgpiod v2 tools (`gpiomon --bias=pull-up`, `gpioget`) — async by nature, no
    native build. **[VERIFY]** on the Pi; decide in the GPIO driver step.
11. **Logging.** winston daily files wear the SD card and are lost under the overlay root.
    Alternative: JSON lines to stdout → journald, plus an in-memory ring buffer for
    `/diagnostic`. Decide in the logger step.
12. **SIP stack unselected.** The Pi needs registrar + UAS + UAC + RTP pacing on a one-device
    isolated segment. Decide in the SIP step.

## C. Async approach (applies to every module)

- `fs/promises` only — no `*Sync` calls (e.g. the spec's `readdirSync` in audio-output).
- Promise-based I2C, `child_process.spawn` for external tools, EventEmitter between subsystems.
- One clock-anchored 25 ms tick (t computed from elapsed time, as the spec already says).
- Nothing blocks the event loop; hardware drivers sit behind small interfaces with mocks so
  the engine runs on the PC in software-only mode.

## D. Decisions taken in this review

| # | Decision |
|---|---|
| D1 | **Custom INI parser** replaces npm `ini`. Keeps section order and duplicate `[subeffect]` sections; `#` starts a comment only at line start or after whitespace; backslash continuation; unit-tested. |
| D2 | **Math-only expression evaluator** replaces `new Function`. Numbers, arithmetic, comparisons, `&& \|\| !`, `?:`, whitelisted `Math.*`, `t`, and `rm.*` / `sys.*` variables. References are validated when config loads. Existing equation syntax is unchanged. |
| D3 | **Audio stays as spec'd** (sox per PLAY + ALSA dmix). Consequences: audio RELEASE = stop after N s, no fade; the master volume cap is the WM8960 `Headphone Playback Volume`, set from `hardware.ini` at startup (§12), not a software gain. dmix slave addressed by card name. |
| D4 | **Pump alarm on both** short-cycling (N starts within a window) and a long continuous run (> N minutes). Thresholds in config. Appendix A to be rewritten so the start counter is not reset each cycle. |

## E. Housekeeping

- `X:\README.md` on the Pi share is a stale 2026-11-01 copy of setup-notes (old ATA addresses
  `.1`/`.2`). Replace it with the repo copy or delete it — owner's call.
- `tardis.local` does not resolve from the Windows PC; the Pi is at `10.10.42.53` on the house
  LAN (DHCP — consider a reservation).
