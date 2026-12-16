# Decision Log

Record each design decision as it's made: date, decision, reason. Newest at the bottom.
Hardware and OS decisions made before the repo existed are in `setup-notes.md`.

| Date | Decision | Reason |
|---|---|---|
| 2026-11-14 | Combined Spec v1.0 is the design baseline. It replaces v4.1, v4.0 and `Functional Spec.odt`. `setup-notes.md` overrides it where they conflict. | Combined v1.0 = v4.1 functional spec + Part II module specs. setup-notes records the hardware as built. |
| 2026-11-14 | Repo lives at `G:\Tardisv3\tardis-engine`, local git only (no GitHub for now). | Keeps it apart from the old archive in `G:\Tardisv3`. |
| 2026-11-14 | Custom line-oriented INI parser replaces npm `ini`. | `ini` truncates values at `;` (all scripts) and merges repeated `[subeffect]` sections. See spec-review B1/D1. |
| 2026-11-14 | Math-only restricted expression evaluator replaces `new Function`. | Config is editable over an unauthenticated share/web UI; also gives load-time validation of `rm.*`/`sys.*` refs. See spec-review B3/D2. |
| 2026-11-14 | Audio stays as spec'd: one sox per PLAY + ALSA dmix (addressed by card name). Audio RELEASE = stop after N s (no fade); volume cap = WM8960 headphone volume from `hardware.ini`. | Owner preference for the simpler design; fade limitation accepted. See spec-review B4/D3. |
| 2026-11-14 | Pump alarm triggers on both short-cycling (N starts in a window) and a long continuous run (> N min). Thresholds in config. | Covers both waterlogged tank and leak / lost prime. Spec Appendix A example resets its counter every cycle and must be rewritten. See spec-review B8/D4. |
| 2026-11-14 | Node 26 LTS via NodeSource on the Pi (`/usr/bin/node`); Node 26 on the PC via winget. `engines: >=26 <27`. | Current LTS; apt-managed system path suits systemd. nvm's versioned per-user paths don't. Closes setup-notes §10 #3. |
| 2026-11-14 | ES modules, async/await throughout, `fs/promises` only; built-in `node:test` runner; `.npmrc` `save-exact=true`. No runtime deps until a step needs one; no linter for now. | Owner requirement (async); zero-dependency test setup keeps the Pi install small. |
| 2026-11-14 | Source layout `src/{core,causes,effects,drivers,lib}`; hardware behind `src/drivers/` with recording mocks selected by `enabled = false`. | Software-only mode on the PC and in tests (CLAUDE.md). Spec §13.4 layout, moved under `src/`. |
| 2026-11-14 | Deploy over the Samba share: robocopy to `X:\engine`, then `npm ci` (only on lockfile change) + smoke test over SSH. | Owner preference for the share; node_modules is always built on the Pi. |
| 2026-11-14 | `.gitattributes` forces LF for all text files. | Code, shell scripts and unit files run on Linux; CRLF breaks `sh` scripts. |
| 2026-11-14 | INI comments: `#` at line start or preceded by whitespace; `\#` = literal `#`. `;` is never a comment. | Spec shows inline comments; dial patterns need `#` (`^#$` works unescaped). |
| 2026-11-14 | Strict config loader: duplicate sections (except `[subeffect]`), names differing only in case, duplicate keys and unknown keys are errors. All errors are reported together with file:line and a did-you-mean. Type coercion is per key from a schema (`src/core/configSchemas.js`). | A typo must not silently fall back to a default. Replaces spec §10.1 "first wins, WARN" and §14.3 blind coercion (spec-review B2). |
| 2026-11-14 | Secrets in `/etc/tardis/secrets.ini` (root:doctor 0640, outside the share), same section names as hardware.ini, merged over it. Only schema keys marked `secret` may appear there; secret keys in hardware.ini are rejected. File optional. | Closes setup-notes §10 #5. |
| 2026-11-14 | One cause → one effect list; a second `[mapping.*]` for the same cause is an error. Fan-out is done with `EMIT` steps. | Owner decision; each EMIT hop goes through the cause manager's checks (active, time mask, idempotency). Resolves part of spec-review B7. |
| 2026-11-14 | Mappable cause names = what cause sections *emit*: virtual → own name; single-emitter types → `emitCause` or own name; multi-emitter types → their listed names; plus built-ins `sys.startup` / `sys.shutdown`. Several causes may emit the same name. | Spec mixed cause-section names and emitted names; this makes references checkable at load time. |
| 2026-11-14 | Config additions: `[gpio] reservedPins`; `[smtp] enabled`; `[audio] playbackVolume/headphoneVolume`; `[sip]` registrar fields (`bindAddress`, `user`, `expirySec`, secret `password`); `[system] requireTimeSync`; outputs `onoff.*` kind and `gamma`; causes `bias`, `holdMs`, `offset`/`scale`, `retrigger_timer` type. Removed: `configDir` (CLI arg), `reregisterSec`, gpio `pollIntervalMs`. Time-mask ranges must not wrap (for now). | Hardware as built (setup-notes §12). Cause-plugin parameters stay provisional until each plugin is built. |
| 2026-11-14 | Expression language = strict subset of JS expression syntax (numbers, strings, true/false, `+ - * / % **`, comparisons with strict `==`/`!=` (`===`/`!==` aliases), `&& \|\| !`, `?:`, whitelisted `Math.*`, `t`, `sys.time.*`, `sys.var.*`, `rm.channel.*`, `rm.effectList.*`). Compiled to closures, never eval'd (`src/core/expr.js`). `t` only in equation steps; cron `probability` may not use `rm.*`. | Spec equations work unchanged; nothing else can execute. Resolves spec-review B3. |
| 2026-11-14 | `LOOP <expression>` allowed (e.g. `LOOP sys.time.hour12`), evaluated once when the effect list starts. Only a literal `LOOP 0` / bare `LOOP` means forever; an expression < 1 runs zero iterations. | One hourly cause/effect list instead of 24 (spec-review B9); a variable that is accidentally 0 can't loop forever. |
| 2026-11-14 | Reading `sys.var.x` that no `SET_VAR x` assigns anywhere is a config error. At runtime an unset variable reads 0. | Catches typos at load. |
| 2026-11-14 | Script rules enforced at load: steps allowed per channel kind (equations on pwm/onoff/motor; RIGHT/LEFT/STOP motor only; PLAY on audio/meta; SIP steps meta only; EMIT/CANCEL/SET_VAR/ACTIVATE/SEND_EMAIL/WAIT inline anywhere); onoff output = on when value ≥ 0.5; steps after an open-ended equation are an error; LOOP over an instant-only script is an error; `UNTIL channel.<own channel>` must be `channel.self`; ACTIVATE/DEACTIVATE_CAUSE take a `[cause.*]` section name; `IF/THEN` not supported; `;` cannot appear inside a step. | Turns runtime surprises into load-time errors with file:line, step and column. |
| 2026-11-14 | `\;` in a script is a literal semicolon inside a step (email subject/body, file names). Expressions still reject `;`. | Owner request; spec §15.6 left no way to write one. |
| 2026-11-14 | `SIP_CALL` always takes an explicit `sip:`/`sips:` URI. | Several UAs may be registered in other deployments (owner). |
| 2026-11-14 | Time-mask ranges include both ends (whole hours: `7-22` = 07:00–22:59) and may wrap: `allowedHours = 22-6` = 22:00–06:59, `allowedDays = 5-1` = Fri–Mon. Days are checked against the calendar day. "No effects 10 pm–6 am" = `allowedHours = 6-21`. (`src/core/timeMask.js`) | Owner decision; resolves the time-mask part of spec-review B7. |
| 2026-11-14 | Before NTP sync, causes whose effect list has a time mask are dropped (`cause.suppressed reason=timeNotSynced`), not queued; `timeMask = *` lists run normally. Sync = `/run/systemd/timesync/synchronized` exists (systemd-timesyncd, tmpfs, cleared each boot), checked async every 5 s (`src/lib/timeSync.js`). | Owner decision: a late chime is worse than a missed one. Flag file verified on the Pi. |
| 2026-11-14 | Cause Manager: emissions queued and routed in order on the next tick (no recursion); active state per `[cause.*]` section, EMIT of a virtual cause obeys that section; re-activation always notifies plugins (AND-gate reset); storm guard drops > 20 emissions of one name per second with one WARN. RM reached through `isBusy()` / `request()`. | Spec §16 plus protection against EMIT loops between non-idempotent lists. |
| 2026-11-15 | Preemption: losing any channel to a higher-priority list stops the **whole** list — the default policy `STOP_ALL`. `RESTART_WHEN_CLEAR` reruns the whole list from the beginning when its channels are free. `CONTINUE_PARTIAL` kept as an explicit opt-in: only the taken sub-effects stop, each restarts from its beginning when its channel returns. Preempted sub-effects stop at once (no RELEASE); a RELEASE in progress is cut short. Equal priority never preempts. | Owner decisions 2026-11-14/15. Resolves spec-review B7 (CONTINUE_PARTIAL). |
| 2026-11-15 | Re-triggering a running non-idempotent list stops it at once and restarts it from the beginning. | Owner. Resolves spec-review B7 (re-trigger). |
| 2026-11-15 | Terminate `UNTIL channel.X` / `UNTIL effectList.Y` are level-triggered and event-driven: checked once all of the list's sub-effects have started, and whenever X/Y changes; if X has no owner (Y inactive) the sub-effect gets its RELEASE — including at start. A channel handed straight to another list in the same scheduling pass does not count as idle. | Owner ("stops at once"). Resolves spec-review B7 (UNTIL timing). |
| 2026-11-15 | Two sub-effects of one effect list may not use the same exclusive channel (config error); only `meta` may repeat. Waiting lists never hold part of their channels; queue depth 10 per channel, oldest waiter evicted. | A list must be able to own all its channels at once (spec §9.2). |
| 2026-11-15 | Lights hold their last value: a channel only turns off on a `0` step or a RELEASE. Script end / terminate with `RELEASE N` (N > 0): pwm fades linearly to 0, onoff off, audio plays on N s then stops; `RELEASE 0`: stop where it is (lights keep their level, sound stops). Preempted / IMMEDIATE: stop now, output untouched (the preempting list writes its own value). Engine shutdown: all PWM off (placeholder until safe state A9 is decided). | Owner decision. |
| 2026-11-15 | `EMIT x AFTER n` fires even if its sub-effect has stopped; only engine shutdown / reload drops pending ones. | Owner decision (timeouts must survive interruptions). |
| 2026-11-15 | PWM output: `duty = round(clamp(v)^gamma × maxValue)` — gamma first, then the per-channel cap. onoff: on at ≥ 0.5. Only changed duties are written; one write in flight per channel, newer values coalesce; failed write retried once after 5 ms. | Perceptual ramps (setup-notes §6A [TBD]) with maxValue as the duty cap (§12). Keeps I2C traffic low and never blocks the tick. |
| 2026-11-15 | Executor tick: one 25 ms clock-anchored timer, only while something runs; late ticks skipped (t from real elapsed time); timed steps and LOOP passes chain from their scheduled end (no drift); > 1 s continuously late → one WARN. A PLAY whose file is missing/broken ends that sub-effect (ERROR) instead of letting a LOOP spin. | Spec §18; measured on the Pi 2026-11-15: ~9 % CPU, 55 MB RSS, no late ticks with the example config. |
| 2026-11-15 | Real PCA9685 driver on `i2c-bus@5.2.3` as an **optional** dependency (native, Linux-only in practice), with `allowScripts` approval for npm 11's install-script check. One 4-byte auto-increment block write per channel update (atomic on I2C STOP); duty 0 / 4095 use the full-off / full-on bits; all bus traffic serialised. I2C stays at 100 kHz. | Verified on the bench by the owner 2026-11-15 (setup-notes §6A.1). Resolves spec-review B5. |
| 2026-11-15 | Channel map: 0 south, 1 west, 2 north, 3 door left, 4 door right, 5 topLight, 6 interiorLight (bottom), 7 fan. | Confirmed by the owner on the bench (setup-notes §6A). |
| 2026-11-15 | 5 window boxes, not 8: one box per fixed side (south, west, north) covering both windows, one per door (left, right). 8 PCA9685 channels in total; no more planned for this application. | Owner. Doors must still open. |
| 2026-11-15 | GPIO inputs via the libgpiod v2 command-line tools: `gpioget` for the start level, one `stdbuf -oL gpiomon` child per pin for edges, restarted with backoff (level re-read) if it dies. No native GPIO module; `[gpio] enabled = false` gives mock inputs. | Async by nature, no build, verified on the Pi. Closes setup-notes §10 #2 / spec-review B10. |
| 2026-11-15 | gpio_latch: rising/falling are logical (after activeState); the level found at start is not an edge; holdMs filters bounce/chatter. Bench biases: pump PULL_UP + holdMs 200, PIR PULL_DOWN, light sensor NONE (fault open). | Owner bench test 2026-11-15 (setup-notes §6D). |
| 2026-11-15 | Threshold causes: value = reading × scale + offset; optional per-threshold `hysteresis` dead band; DS18B20 readings of exactly 85.000 °C (power-on value) or outside −55…125 °C are read errors and skipped. | Prevents freeze-alarm chatter and false alarms from a classic bad reading. |
| 2026-11-15 | Cron: own 6-field matcher (lists, ranges, steps, classic dom/dow OR rule), validated at config load; checked once per second; nothing scheduled before NTP sync; at most 5 missed seconds are caught up (a clock step fires nothing in a burst). No node-cron dependency. | Fewer dependencies; the spec all-zeros "at boot" schedule is now a load error (use sys.startup). |
| 2026-11-15 | AND-gate window timer runs from activation / last reset, then emitOnTimeout; (re)activation clears it. retrigger_timer: first watch emission gives emitOnStart, each one restarts holdSec, expiry gives emitOnExpire. Watchers see every emission via the Cause Manager `cause` event, mapped or not. | Spec §25 / setup-notes §12. |
| 2026-11-15 | Logger: `ts` / `level` / `event` can never be overwritten by event fields. | Bench run showed `"level":1` from a GPIO field. |
| 2026-11-15 | Audio output = ALSA `dmix:CARD=wm8960soundcard,DEV=0` (no asound.conf); sounds pre-processed to 48 kHz stereo 16-bit; WM8960 mixer controls set by the engine at every start from `[audio]`, failure = no start. | Verified on the bench; avoids the lost-alsactl-state mute (setup-notes §6.2a). |
| 2026-11-15 | `PLAY <file> gain=<dB>`: fixed per-play level, −90…0 dB (never louder than the file). Idle hum at −28 dB. | Owner wanted "play X at volume Y"; tunable in config on site without reprocessing files; still no live fades (D3). |
| 2026-11-15 | SIP scope for the first version (owner): registrar accepts REGISTER **without digest challenge** (add auth only if the HT801 needs it; the SIP password then becomes optional); inbound INVITE → `dialPatterns` on the Request-URI user part; in-call DTMF via RFC 4733 telephone-event for menus; outbound INVITE to the registered Contact (ring the phone); RTP PCMU playback; no hold / transfer / re-INVITE handling. | Isolated one-device segment; keep it minimal. Hotline vs dial (setup-notes §10 #1) still open. |
| 2026-11-15 | One pooled `audio` channel (replaces exclusive audio1/audio2, now a config error with a hint): up to `[audio] maxStreams` = 3 sounds mix in dmix; a higher-priority request for a full pool preempts the lowest-priority holder (ties: most recently started), applying that list's own policy. `rm.channel.audio.streams` added. | Owner: hum keeps playing under effects; an alarm bumps the least important sound. CPU allows 6+ streams (measured); 3 is about clarity/headroom. |
| 2026-11-15 | `UNTIL audio.self`: met when every audio sub-effect of the same effect list has ended (level-triggered, event-driven). `UNTIL channel.audio` = all sounds quiet. | With a pool, "audio idle" no longer means "my sound ended". |
| 2026-11-15 | Mixing headroom: every PLAY plays `mixHeadroomDb` (−6 dB) quieter, headphone level 109 → 115 to compensate. | Overlapping full-level sounds would clip in dmix. |
| 2026-11-15 | `env('file.wav', t)` in formulas: the sound's 25 ms RMS loudness envelope (0–1), computed at config load. Missing file: error with audio enabled, warning (reads 0) in software mode. Kept as an option. | Owner: useful option, but not the takeoff look. |
| 2026-11-15 | Takeoff light = the V3 `underdamped()` curves: top light dark until 6.06 s, then 0.5·e^−0.12t·(1−cos(2πt/1.6958)) − 0.005t for 20 s; interior light on, then its own curve from 6.91 s. Measured in-flight period 1.706–1.710 s (pure in-flight recording); inside the takeoff the in-motion cycle fits ~1.9–1.97 s only weakly, so V3 drifts up to ~0.8–1.0 s by 14–16 s, where the light is down to ~30 %. | Owner: "close enough"; exact sync not needed. |
| 2026-11-15 | The idle hum is audio only, always running, at priority 999 (lowest of all). No idle light. | Owner. |
| 2026-11-15 | sox runs with `-V2` and any under-run is logged as `audio.underrun`. | Evidence for the intermittent dropout (setup-notes §6.5). |
| 2026-11-15 | The fan is run by an **independent `tardis-fan` service**, not the engine: GPIO26 via `pinctrl` (latched), own `fan.ini` with safe defaults, fail-safe ON (start, any unreadable source, service stop), firmware `gpio=26=op,dh` for power-up. Enclosure 45/38 °C, SoC 70/60 °C, throttling bits 2/3. The engine only watches `/run/tardis/fan.json`. Fan removed from the PCA9685 (ch 7 free). | Owner: the fan is mission-critical; it must not depend on the engine, I2C or the PWM board. |
| 2026-11-15 | New generic cause `file_watch` (text / number / JSON field; exact or regex value matches, edge-triggered; emitOnChange; staleSec → emitOnStale / emitOnFresh). `threshold` file sources gain a JSON `field`. Log tailing will be a separate cause with the syslog step. | Owner: "read a file for information" should be generic, not fan-specific. |
| 2026-11-15 | Generic filters on **every cause section**, per emitted name, in order: `when` (expression guard) → `countN`/`countWindowSec` → `settleSec` (bursts/flapping → the last one after Y s quiet) → `cooldownSec` → `maxPerHour`. **Effect lists** keep `timeMask` and gain `cooldownSec` / `maxPerHour`. Sections with settleSec/countN get the storm guard after their filters. Watchers (AND-gate, retrigger) see the filtered emissions. | Owner: both places — causes filter events, effect lists limit how often an effect (e.g. alarm/email) can run whatever triggers it; time-of-day stays the time mask. |
| 2026-11-15 | Tests use a frozen fixture (`test/fixtures/config/`) instead of the example config. | The example kept changing with the TARDIS config and breaking unrelated tests. |
| 2026-11-15 | `gpio_latch` gains `debounceMs` (kernel debounce via `gpiomon -p`), separate from `holdMs` (engine-side "must persist"). Example: light sensor 100 ms + holdMs 30 s, pump 20 ms + holdMs 200 ms. | Bench: comparator chatter at ~20 µs/edge overflowed the kernel event queue (dropped edges), so the last reported edge could be the wrong level; kernel debounce reports only stable transitions. |
| 2026-11-15 | Phone model = **hotline with delay**: HT801 Off-hook Auto-Dial `0` (delay 10 s, owner set 2026-11-16 for the candlestick dial), dial plan `{ [0-9] }`, pulse dialing. Inbound digits match `dialPatterns`; in-call menus via RFC 4733 telephone-event matched by `dtmfPatterns.N.pattern` / `.emitCause` against the digits so far, `dtmfTimeoutSec` (default 3). Outbound `SIP_CALL` always takes a `sip:` URI. Own minimal SIP stack (no npm library). | Owner. Closes setup-notes §10 #1. |
| 2026-11-16 | Registrar responses: a To tag on every final response (RFC 3261 §8.2.6.2); the 200 lists each binding with its registered Contact header params (`reg-id`, `+sip.instance`, RFC 5626 §6) and `;expires=`, plus an `Expires` header. `[sip] user` default `doctorwho` (the HT801 AOR). `[sip] traceMessages` logs full message text (bench). | Interop with the HT801; none of these turned out to cause the re-REGISTER loop (that was the gateway, below), but all are correct per RFC. |
| 2026-11-16 | HT801 default gateway = the Pi (192.168.10.10). | Its NetworkMonitor re-registers every ~10 s when the gateway is unreachable (found from the HT801's own syslog). |
| 2026-11-16 | New cause `syslog`: one UDP listener (`[syslog_listener]`, port 5140, `bindAddress`) fanned out to every syslog cause; `pattern` (regex), optional `sourceAddress`, `minSeverity` (from an RFC 3164/5424 PRI or a `FACILITY.SEVERITY` token; lines without severity pass); rate limiting via the generic cause filters. Example: `ata.networkError`, `ata.registered` from the HT801. | Owner: build it while the HT801 syslog was set up for debugging; spec §6.4 / §24. |
| 2026-11-16 | Inbound calls (UAS, one call slot): INVITE → 100; no PCMU in the SDP offer → 488; Request-URI user part matched against sip_phone dialPatterns (first match; else noMatchCause; else 404); busy → 486; not answered in `[sip] answerTimeoutSec` (15) → 480; CANCEL → 200 + 487. SIP_ANSWER → 200 + SDP answer (PCMU, telephone-event echoed), 2xx retransmitted until the ACK (no ACK in 64·T1 → BYE). Phone BYE → 200, the call's PLAY ends, ON_HANGUP fires. HANGUP, or any end of the run that answered (script end, terminate, preempt, shutdown), sends BYE. In-dialog re-INVITE → 200 with our unchanged SDP. | Phase 2 plan, approved by the owner. Bench 2026-11-16: 30/30 rotary digits decoded correctly, BYE both ways. |
| 2026-11-16 | Call RTP: G.711 PCMU, 20 ms / 160 bytes, clock-anchored; silence (0xFF) whenever nothing plays, so the stream is continuous from answer to BYE; late timer → at most 3 packets at once, the remaining slots are skipped (timestamp follows real time). PLAY on `meta` streams into the call through sox (8 kHz mono mu-law, gain= honoured, no mix headroom). | Bench: 1078 packets in 21.5 s, 0 skipped, 0 under-runs. |
| 2026-11-16 | In-call digits: RFC 4733 telephone-event only (the PT negotiated in the SDP, 101 from the HT801), no in-band detection. One digit per event, keyed by RTP timestamp (redundant end packets ignored; a lost start packet still counts). Digits go to the answering sip_phone section's `dtmfPatterns`, tested on the digits so far and each suffix (longest first); a match emits and clears; `dtmfTimeoutSec` (3) of silence clears. | Owner. Bench 2026-11-16: the HT801 turns rotary pulses dialled in a call into RFC 4733 events (4/4 digits, ~11 packets each). |
| 2026-11-16 | Call ownership: the call belongs to the effect list that last answered or played into it. A takeover stops the old owner's sound; a meta PLAY that ends because its run no longer has the call (taken / ended / none) ends that sub-effect (`callGone`), so a menu never reaches its HANGUP and a LOOPed prompt can't spin; other sub-effects of the list carry on. HANGUP from a non-owner is ignored; the owner ending (any reason) sends BYE. | Owner (2026-11-16). |
| 2026-11-16 | Outbound calls: `SIP_CALL <uri>` rings the registered Contact of the URI's user and returns at once; `WAIT_ANSWER timeout=N` waits: answered → next step; timeout → CANCEL (deferred until a provisional, RFC 3261 §9.1), rejected, Timer B or not registered → `ON_NOANSWER`; 486/600 → `ON_BUSY` (else ON_NOANSWER); the sub-effect then ends. `[sip] ringTimeoutSec` (60) caps ringing; the run ending while ringing → CANCEL; a 2xx racing a CANCEL → ACK + BYE. INVITE client transaction §17.1.1 (Timer A/B/D); 2xx ACKed end-to-end to the Contact, re-ACKed on retransmission. Caller ID name `[sip] displayName` (TARDIS). | Phase 4 plan, approved by the owner. Bench 2026-11-16: ring-back answered, ring-out CANCEL → 200 + 487 → ACK, all per RFC. |
| 2026-11-16 | Barge-in: a `SIP_CALL` while the phone is on an answered call takes that call over (no ringing) if its effect list has higher priority (lower number) than the call's owner; equal/lower priority, or any call still ringing, is busy (`ON_BUSY`). Amends spec §19.5 (always fail). | Owner. Bench: priority-1 cloister bell barged into a priority-5 call. |
| 2026-11-16 | `ON_HANGUP` / `ON_NOANSWER` / `ON_BUSY` apply to the whole script wherever they are written (collected when the run starts). | Avoids order traps (a modifier after SIP_CALL would otherwise never apply). |
| 2026-11-16 | **IVR (deferred, design agreed in principle):** a separate call process entered from an effect script with an `IVR <name>` step (inbound after SIP_ANSWER, outbound after WAIT_ANSWER); the step blocks until the IVR ends, so the effect list that started it owns the call. The IVR keeps the call state and talks to the engine only through `Emit(cause)` and `WaitEvent(cause, timeout)`. Format: a small Asterisk-dialplan-style subset in its own file (`ivr.conf`, own parser, checked at load), not the full Asterisk app set. Inputs 0–9, plus # and * when the phone can send them; digits arrive only as RFC 4733 events, the first one after the rotary dial has finished returning, so timeouts must allow for rotary speed. While an IVR runs it consumes all digits (dtmfPatterns don't fire). An effect that plays into the call while an IVR owns it is a barge-in under the normal priority rule and ends the IVR (no suspend/resume); audio the IVR wants on the handset belongs in the IVR script, with effects it emits driving the box. The SIP_CALL / WAIT_ANSWER / ON_* effect steps stay for simple calls. | Owner, 2026-11-16. To be planned as its own step later; the TARDIS build does not need it. |
| 2026-11-16 | Email: `nodemailer@10.3.1` (pinned; no dependencies of its own). Gmail via `smtp.gmail.com:587`, STARTTLS required, app password from `/etc/tardis/secrets.ini`. | Owner: spec's choice over an own SMTP client. |
| 2026-11-16 | Mail spool: SEND_EMAIL writes the message to `<stateDir>/mail` (temp + fsync + rename) before sending; one worker, oldest first; retry after 1, 2, 5, 10, 30 min then every 30 min; dropped only when older than `[smtp] spoolMaxAgeHours` (24) **and** tried 10 times (no RTC: the clock can jump at NTP sync). Resumed at engine start. `[system] stateDir` = `/var/lib/tardis`. | Owner: alarms must survive a Wi-Fi outage or power cut. |
| 2026-11-16 | Safe state (closes spec-review A9): optional `safeValue` per pwm / onoff channel in outputs.ini (0–1, default 0), written at engine stop **and** start (so a crash + systemd restart also ends there). All zero → one all-off write. The fan is not involved (own service, fails ON). | Owner. |
| 2026-11-16 | The engine runs as `tardis-engine.service` (User=doctor, Restart=always after 5 s, StateDirectory=tardis, after network-online and tardis-fan). Live config in `~/tardis/config`, built once from the examples. Example config: startup email (shows restarts/power cuts), pump-alarm email (list cooldown 15 min, 4/h). | Step 14 plan, approved by the owner. |
| 2026-11-16 | `PLAY <file> loop`: one sox repeats the file forever (`repeat -`, after any t= trim, before gain) until the sub-effect is stopped — no respawn gap (each new sox took 60–80 ms on the Pi). Not allowed with a directory. Same in calls (RTP). The idle hum uses it with `tardis_hum_loop.wav`: built by `scripts/sounds-process.sh` (`LOOPS`) as processed[X:L−X] + an equal-power (quarter-sine) cross-fade of the last X into the first X, X = 0.2 s, so the end runs into the start without the level jump the original had. Boot-time ALSA under-runs (cloud-init / Samba still starting) are accepted: no engine priority change (it would outrank sshd, journald, NetworkManager), no sound preloading; cloud-init disabled by the owner. | Owner, 2026-11-16. Seam measured: peak −2.4 dB (no clipping), 1.2 dB RMS dip for 0.2 s. |
| 2026-11-16 | Web UI on Node built-ins only (`node:http`) — no Express, no `ws`. Live updates by Server-Sent Events (`/events`: status every 1 s, log lines with `?log=1`, last 200 replayed); buttons and REST are plain HTTP. Pages are static files from a fixed allow-list, no build step. The later config editor builds its dropdowns from `src/core/configSchemas.js`. | Owner: a handful of users; avoids ~30 dependencies; SSE covers server→browser, and the config editor's POSTs fit the same thin routes. |
| 2026-11-16 | Web access: open on the home LAN, no password. Binds only to `[web_server] interface`'s IPv4 (wlan0), never 0.0.0.0, retried every 30 s if absent. Guards for a LAN-open server: Host header must name the box (DNS rebinding); button / REST POSTs must be `Content-Type: application/json` (cross-site forms can't, without a never-approved CORS preflight); no framing; bodies capped at 16 KB. A `rest` cause with `httpMethod = GET` can be fired by any link a browser loads — the owner's choice per cause. | Owner. |
| 2026-11-16 | `webui_button` and `rest` causes are plugins registering with the web server; firing emits with the section, so `active` and the generic filters (cooldownSec, maxPerHour…) apply; inactive → HTTP 409. Logger gains `tap()` for the live log. | Step 15 plan, approved by the owner. |
| 2026-11-16 | Registrar bindings persist in `<stateDir>/sip-bindings.json` (atomic write after every change, the ~1/min refresh included; expired ones dropped on load), so a restart doesn't lose the phone until its next REGISTER. Write errors are logged only. | Bench: `SIP_CALL` right after a restart failed `notRegistered` (the HT801 re-registered 57 s later). |
| 2026-11-16 | Expressions can read the phone: `sip.registered`, `sip.calling` (outbound, not yet answered — from SIP_CALL on), `sip.ringing` (…and a 180/183 arrived), `sip.inCall`, `sip.incoming`. False without SIP. Replaces hand-set variables such as `ringing`. | Owner: effects should follow the phone's state, not a variable. |
| 2026-11-16 | "Call the station" lamp: `0 UNTIL sip.ringing ; <UK cadence>` with `terminate = UNTIL !sip.calling` — dark until the phone reports ringing, then 400 on / 200 off / 400 on / 2000 off (the HT801 ring cadence), so it pulses with the bell; ends on answer / cancel / busy / failure. | Owner. |
| 2026-11-16 | /admin: fire any cause. Password-protected (HTTP Basic, `[web_server] adminUser` (admin) + `adminPassword` from secrets.ini, compared as fixed-length digests with timingSafeEqual); no password → /admin is off (404), never open. Plain HTTP on the LAN, so it guards against casual use, not a LAN attacker. /control and /diagnostic stay open. | Owner. |
| 2026-11-16 | Forced emit (`cm.emit(name, { force: true })`, used by /admin): no cause section is looked up, so its active flag and filters (when, count, settle, cooldown, maxPerHour) don't apply; the storm guard and the effect list's rules (idempotent, time mask, list cooldown / rate limit) do, and the reply says which one stopped it. | Owner. |
| 2026-11-17 | External API: `GET /api/config` (discovery), `GET /api/state` (+ `phone`), `POST /api/causes/<cause>` (any cause as a real event: the emitting section's active flag and filters apply). Every fire reply — API, REST, buttons, /admin — says `started` / `queued` (+ `blockedBy`: channels and holding lists) / `suppressed` (+ reason) / `unmapped` / `pending`. | Owner: let other systems build their own panels without changing the engine. |
| 2026-11-17 | Webhook subscriptions: created and removed only by API (`POST` / `DELETE /api/subscriptions`), stored in `<stateDir>/subscriptions.json` so they survive a reboot; max 20. Filters `cause` / `effectList` / `channel` (names, lists, `*` globs) and `phone`. Delivery fire-and-forget (3 s timeout, no retry, no queue) with per-subscription counters. Effect-list / channel / phone changes found by a 200 ms state comparison (changes only); causes from the Cause Manager as they fire. Phone words: idle / ringing / inCall / unavailable. | Owner (real-time events, no queue; reboot-safe only when created by API). |
| 2026-11-17 | API access: `[api] auth = open` (default) or `token` (Bearer, token in secrets.ini) for /api/config, /api/state, /api/causes, /cause, /api/subscriptions; the web pages and their own calls are unchanged. Webhook targets only on `[api] subscriberNetworks` (default: the web interface's subnet), never the Pi itself — the engine must not be usable to reach the phone segment. | Owner: configurable, open by default; the target guard is the engine's own safety rule. |
| 2026-11-17 | Config editor (/config, admin login): forms generated from `configSchemas.js` (schema JSON with `ref` markers → dropdowns for causes / effect lists / channels / time masks), scripts and terminates as text checked live by the real parser. Saving reconciles the edited model into the file line by line — untouched lines stay byte for byte (the example, fixture and live files round-trip identically); renames rewrite only the header; a moved section is written fresh. Validation with the real loader on a temp copy; hash check refuses a save if the file changed since it was opened (no session lock); `.bak` + atomic write; the engine then exits and systemd restarts it (only under systemd). Secrets are never shown or written. | Owner: keep comments, validate→save→restart, Test-page password, scripts as text + live check. |
| 2026-11-17 | Any cause can have a /control button: `controlButton = true` (+ `controlLabel`, `controlGroup`) on its section; pressing it fires the cause as a real event (its filters apply). `webui_button` stays for button-only causes. | Owner (choose which causes show on the user page). |
| 2026-11-17 | Engine v2 item 1 — plugin interface: a plugin module exports `plugin = { id, name, apiVersion: 1, needs? }` and `create(ctx)` → `{ init, attach, start, stop, reserves }`. Host order: `needs` (cycles / unknown needs / API mismatch / duplicate ids refused); init → core (outputs, executor, RM, CM) → attach → cause plugins → start; stop in reverse. `ctx.provide()` / `ctx.service()` share services; `reserves()` → resource strings (`gpio:17`, `udp:addr:port`, `i2c:bus:addr`), a clash stops start-up. All hardware and services are built-in plugins (system, pca9685, motorhat, alsa, smtp, sip, gpio, onewire, syslog, web); `src/engine.js` only wires the core. | docs/plugin-architecture.md. |
| 2026-11-17 | Plugin script steps: `registerStep({ kind, keyword, channelKinds | "*", instant?, modifier?, parse(text, helpers) })` in the parser; the executor runs them through `registerStepRuntime(kind, { onEnter(run, step) → nothing | { finish, emit?, log? } | { done, stop } })`, plus `setMetaPlayer` (PLAY on meta), `onRunEnd` and `setExpressionSource`. The SIP steps and SEND_EMAIL are plugin steps now; the executor has no SIP or email code. | Same mechanism for third-party steps (e.g. SNMP_TRAP). |
| 2026-11-17 | I²C bus service: one open bus per number, every transfer serialised across devices, reference-counted handles, `scan()` for discovery, mock bus in software mode. | Several I²C device plugins on one bus (PCA9685, motor HAT, sensors). |
| 2026-11-17 | Engine v2 config format: `plugins.ini` = `[engine]` (was `[system]`) + one `[plugin.<id>]` per plugin, validated by that plugin's schema (src/plugins/manifests.js); resources are **keyed rows** — `pin.<BCM>.*` (gpio), `ch.<0–15>.*` (pca9685), `motor.<1–4>.*`, `device.<28-id>.*` (onewire), `watch.<name>.*` (file). Enabled plugins provide **channels** (names unique across plugins; `meta` / `self` reserved) and **inputs** `<plugin>.<name>` of kind logic / value / event. Secrets use the same `[plugin.<id>]` headers. `[api]` merged into `[plugin.web]` as `apiAuth` / `apiToken` / `subscriberNetworks`. | docs/plugin-architecture.md §7; owner decisions 2026-11-17 (no legacy, migrate once). |
| 2026-11-17 | `enabled = false` now means **not loaded** (its resources don't exist; causes / effects using them are config errors). Simulated hardware is a separate switch: `[engine] simulate = true` or `--simulate` — gpio / onewire / pca9685 / alsa run on mocks, SIP opens no socket, syslog no socket, mail is logged not sent, and "needs a secret" isn't enforced, so the Pi's config runs on a PC. | Resolves "disabled = mock" (v1) vs "a disabled plugin is never loaded" (owner, 2026-11-17). |
| 2026-11-17 | Rules replace the input cause types: **logic** (gpio_latch / gpio_momentary: holdMs, emitOnRising / Falling, emitWhileHigh / Low + repeatSec), **value** (threshold: transform of x → smoothing → `rule.N` tests above / below / inside / outside / equals / crossing / rate / change / stale, hysteresis on the way out, holdSec, emitOnEnter / Leave / WhileIn + repeatSec), **event** (file_watch / syslog: `where.N` filters, `match.N` → emitCause, each by equals / pattern / min / max on a field; a missing field passes min / max; emitOnChange / Stale / Fresh). The value found at start only seeds a rule. One reading per input is shared by every rule on it. | The owner's value-rule list (2026-11-17). Behaviour change: hysteresis now widens the way out only — the well-temperature alarm (below 3 °C, hysteresis 0.3) fires at 3.0 °C instead of v1's 2.7 °C and re-arms above 3.3 °C. |
| 2026-11-17 | One-off migration `scripts/migrate-v1-config.mjs <v1> <v2>` (+ `--secrets in out`): hardware.ini + outputs.ini → plugins.ini; pins, DS18B20 devices and watched files move from the causes into their plugins; only converted cause sections in mappings.ini are rewritten (inline comments travel with their key), all other lines byte for byte. Tested on the v1 example (test/fixtures/v1): same emitted cause names. | Owner: migrate once, no legacy loader. |
| 2026-11-17 | Engine v2 item 3 — discovery: plugins may export `discover(env)` → `{ found: [{ key, label, detail, configured, inUse, suggest }], notes }`, run on demand only (`GET /api/admin/discover?plugin=`, Test-page password; never at start-up). Built-ins: gpio (`gpioinfo`: kernel-held pins, ours, reserved, hardware PWM, HAT ID pins 0/1), onewire (`/sys/bus/w1/devices` + a reading), pca9685 / motorhat (I²C scan through the serialised bus service + kernel-bound addresses; 0x70 = PCA9685 all-call, never offered as a board), alsa (`/proc/asound/cards`, `aplay -l`, `arecord -l`). The editor shows the results with Add / Use. | Owner: real devices in dropdowns instead of typed ids. Verified on the Pi 2026-11-17. |
| 2026-11-17 | GPIO pin roles `input | output | pwm`. output = an onoff channel held by one `gpioset` per pin (libgpiod 2.2.1 has no interactive mode; a value change stops the holder, waits for its exit, starts the next). pwm = a pwm channel through the kernel's `pwm-gpio` overlay in sysfs; the chip for a pin is found by its device-tree `gpios` property (verified on the Pi 2026-11-17: `pwm_gpio@6`, compatible `pwm-gpio`, gpios = <7 6 0>); a missing overlay is a warning naming the `dtoverlay=pwm-gpio,gpio=<n>` line, never fatal. The engine never edits config.txt; the editor lists the lines. Hardware-PWM pins 12, 13, 18, 19 refused for any role. Outputs route by the channel's plugin. | Owner decisions 2026-11-17 (software PWM allowed, hardware PWM / I²S left alone). |
| 2026-11-17 | The engine exits explicitly once shutdown is complete (after stdout drains). | Bench 2026-11-17: shutdown finished in 50 ms but an open client connection (a browser's /events stream) kept Node alive until the 5 s watchdog → exit 1 → systemd marked the service failed. |
| 2026-11-17 | Engine v2 item 5 — third-party plugins: one folder each in `[engine] pluginDir` (default `/home/doctor/tardis/plugins`, on the Samba share — owner's choice over a root-owned /opt folder). `plugin.json` (id, name, version, apiVersion, description) is read without running code; `index.js` (the same `plugin` manifest + `create(ctx)` contract as the built-ins) is imported only when `[plugin.<id>] enabled = true`. A disabled plugin's keys are kept, not validated; an id clashing with a built-in, a bad apiVersion or an import failure is a config error naming the plugin. Steps come from `plugin.steps`; `registerStep` accepts the same step again (reloads). | docs/plugins.md. Security of the share left for now (owner) — backlog. |
| 2026-11-17 | Worked example `plugins-examples/snmptrap`: `SNMP_TRAP oid=<oid> [<oid>=<value> …]` sends an SNMPv2c SNMPv2-Trap-PDU (RFC 3416 §4.2.6; tag 0xA7; sysUpTime.0 and snmpTrapOID.0 first) with its own BER encoder, no dependency (owner). OIDs starting with "." are relative to `enterprise` (default the RFC 5612 documentation PEN 32473). Community in the secrets file. Simulated: logged, not sent. | Checked byte for byte against a hand-assembled PDU. |
| 2026-11-17 | **Conduits** (owner's term): each service plugin's one-shot actions are presented as a conduit you pick like a channel in a sub-effect — `email` (SEND_EMAIL), `file` (WRITE_FILE / APPEND_FILE), `syslog` (SYSLOG), `snmptrap` (SNMP_TRAP), … — each with its own commands plus the common logic steps (WAIT, EMIT, SET_VAR, …). Conduits never conflict or preempt (may appear several times in a list). `meta` becomes the **logic** conduit. SIP phones stay real channels (a call holds over time; barge-in = channel priority). Configs migrated once (no legacy). | Owner 2026-11-17: plugins offer both inputs and outputs; a channel-like presentation per service. |
| 2026-11-17 | **Script helper**: a Help button by each script field opens a helper with a dropdown of the commands available on that channel / conduit, each with its syntax and an argument form that inserts the text (then the live check). Step definitions carry `help: { syntax, description, args }`, core steps too. | Owner 2026-11-17 (instead of a "command palette"). |
| 2026-11-17 | Email in: **POP3 over TLS (995)**, our own small client (RFC 1939 + UIDL, no dependency), polled (default 60 s); seen UIDLs kept in the state dir. Each message → an event input `email.inbox` with from / to / subject / body / date; matching with the existing event rule (regex on any field). Gmail: POP must be enabled in its settings; same app password. | Owner prefers POP to IMAP (lighter); push (IMAP IDLE) not needed for a prop. |
| 2026-11-17 | SIP: several registered phones (one channel per phone) and phone-to-phone calls on the LAN through the Pi (B2BUA). Internet federation / outbound registration **dropped for now** (securing a public SIP server is the problem). Motor HAT example plugin later, on the owner's second Pi. | Owner 2026-11-17. |
| 2026-11-17 | Time masks are cron-like: `[timemask.*]` keeps the `allowedHours` / `allowedDays` shorthand (now optional) and adds `match.N.pattern` rows — 6-field cron patterns (sec min hour day-of-month month day-of-week, src/core/cron.js), OR'ed; a moment is allowed when the shorthand allows it and (with rows) any row matches. Every cause has `timeMask` (dropdown; default `*`), checked right after `active`; before time sync a masked cause is held back (`timeNotSynced`), as masked effect lists are; a forced emit skips it. `when` stays the expression guard. | Owner 2026-11-17: masks managed separately and picked per object; down to the second, days of month, months. |
| 2026-11-17 | Conduits built: `meta` is retired (its own "renamed" error); the engine's `logic` conduit plus `email` (smtp), `sip`, `file` (WRITE_FILE / APPEND_FILE inside `writeDir`, plain names), `syslog` (SYSLOG → RFC 5424 / UDP to `sendTo`), and third-party ones (`snmptrap`). A conduit is a channel with `conduit: true`: the RM never holds it, Outputs never drives it, it may repeat in a list. Configs: `node scripts/migrate-v1-config.mjs --conduits <dir>` moves each `channel = meta` to the conduit its commands need. Script helper built: commands carry `help`, `stepCatalog()` feeds /config's Help… dialog. | Owner 2026-11-17. |
| 2026-11-18 | **Rule tests are a registry** (src/causes/ruleTests.js): logic and value rules are rows (`rule.N.test`), each test a small handler (`create(row, api)` → `onValue` / `onStale`) that sets the row in / out or fires; the engine does holds and enter / leave / while emits. Built-ins registered like a plugin's (manifest `ruleTests`); the editor's test list, fields and help come from the registry. New logic tests: active, inactive, retrigger, count, pulse. Event rows: operators from the registry (equals, pattern, min, max). | Owner 2026-11-18: our list may not cover everything; others should extend ours, not write a new GPIO plugin. |
| 2026-11-18 | **logic_function** cause type replaces and_gate and retrigger_timer: `function = and | or | xor | nand | nor | sequence | retrigger` over `condition.N` causes; and / or decide at once, xor / nand / nor when `windowSec` closes; `emitOnMatch` / `emitOnNoMatch` (was emitOnTimeout). Retrigger also exists as a logic test on an input. | Owner 2026-11-18. |
| 2026-11-18 | **REST conduit** (built-in plugin `http`): `REST_GET` / `REST_POST` / `REST_PUT` / `REST_DELETE url=… [json=…] [var=…]`; `var=` stores the HTTP status (0 = no answer) when it comes, the step never waits; `allowedHosts`, `timeoutSec`, optional `bearerToken` (secret); redirects not followed. Inside `json=` only `{sys.…}` is a placeholder (JSON braces are literal). | Owner 2026-11-18. |
| 2026-11-18 | Migration `node scripts/migrate-v1-config.mjs --rules <dir>` (also run by the v1 path): flat logic rules → rows (active, + inactive for a while-low emit), and_gate → logic_function and, retrigger_timer → logic_function retrigger. | No legacy (owner). |
| 2026-11-18 | Webhook subscriptions expire: one whose deliveries have failed continuously for `[plugin.web] subscriptionExpireHours` (default 24; 0 = never) AND at least 20 times in a row is removed (`subscriptions.expired` WARN). The streak's start (`failingSince`) is saved with the subscription and shown in its listing; a success clears it. | Owner 2026-11-18: a subscriber that goes away without unsubscribing kept failing for ever. |
| 2026-11-18 | Email in built: plugin `pop3` (POP3 RFC 1939 over implicit TLS RFC 8314, own client, no dependency), checked every `pollSec` (60); each new message (by UIDL, remembered in `<stateDir>/pop3-seen.json`) is an event on `pop3.inbox` with subject / from / fromAddress / to / body / date; the first check only marks the mail already there; one check at a time; a failed check makes the input stale. Minimal MIME: first text/plain (else html without tags), QP / base64, RFC 2047 subjects. | Owner chose POP over IMAP (2026-11-17). |
| 2026-11-18 | Patterns in the config (event rules, dial patterns) accept a leading `(?i)` / `(?m)` / `(?s)` (or a combination) as PCRE users expect; turned into RegExp flags (src/core/regex.js). JavaScript has no inline flag groups. | Owner hit "Invalid group" with `(?i)dematerial` from my own example. |
| 2026-11-18 | Event rules use rows like logic / value: `rule.N` (was `match.N`) and `where.N`, each with a selectable string `test` on one `field`: equals / contains / startsWith / endsWith (`text`, `ignoreCase`), pattern / notPattern (regex), range (`min` / `max` as a number — only on that test). Plugins add tests to the same registry. Migration `--events` (also in the v1 path); a row that combined two operators is reported to split by hand. | Owner 2026-11-18: event data is text, so string tests; min / max only where chosen. |
| 2026-11-18 | Event inputs declare their fields (`pop3.inbox`: value = subject, subject, from, fromAddress, to, body, date; `syslog.messages`: value = text, text, address, severity, facility; files / phone: value). A row's `field` must be one of them (config error with a suggestion); the editor offers them in a dropdown. `where.N` rows are a filter group: the editor shows them with the cause's filters. | Owner 2026-11-18. |
| 2026-11-18 | Several phones, phase A (owner: phone-to-phone through dial patterns only, no extension table; LAN listener with digest offering SHA-256 and MD5; build A → B → C with a bench test after each). **Phones are channels**: `[plugin.sip] phone.<name>.user = <AOR>` rows; each phone is a channel of kind `phone` (contested, capacity 1) with its own call, replacing the `sip` conduit and the `user` key (`--phones` migration: `user` → `phone.phone.user`, `channel = sip` → `phone`). SIP steps act on their channel's phone; `SIP_CALL` without a URI rings it. An inbound INVITE belongs to the phone whose AOR is the From user. `sip_phone` causes get `phone = <name> \| *`. Inputs `sip.<name>`; expressions `sip.<name>.*`, plain `sip.*` = any phone. Webhook `phone` filter: true / names. | Several phones, and which phone a script is talking to, follow from the channel the sub-effect is on. |
| 2026-11-18 | **Phone channels are not contested** (correction after the bench, same day): phase A first made a phone a contested channel so barge-in would be RM priority. On the bench an in-call digit (dtmf ^2$ → phone.digit2, priority 2) then queued behind the menu list holding the phone at the same priority and only started after the hang-up (sip.play.noCall). Phone channels are therefore uncontested (like the old sip conduit); who owns a call follows the ownership and barge-in rules of 2026-11-16 per phone. The channel only says which phone a sub-effect acts on. | In-call menus need the digit's list to take the call from the list that answered it. |
| 2026-11-18 | A call request that doesn't outrank the call's owner gets **busy at once** (ON_BUSY), never a queue; an inbound call to a phone in use gets 486. Lamps and other per-phone behaviour use `sip.<phone>.*` (live config: the phone is `tardis`; the ring lamp follows `sip.tardis.ringing` / `calling`, so an outside line won't light it). | Owner: a caller won't wait without a prompt, and a "please hold" prompt isn't true to the period. Phones belong to the TARDIS or are outside lines. |
| 2026-11-18 | Several phones, phase B — **LAN listener with digest auth**. `[plugin.sip] lanBindAddress` (+ `lanPort`, `realm`, `nonceTtlSec`) opens a second socket; REGISTER and new INVITEs arriving there are challenged (RFC 3261 §22, 401): two WWW-Authenticate, SHA-256 then MD5 (RFC 8760 §2.3), qop=auth, stateless HMAC nonces with stale=true after nonceTtlSec (RFC 7616 §3.3), nc must grow per nonce, 5 failures in 60 s lock an address out for 5 min (403). A REGISTER may only bind the authenticated user's own AOR (RFC 3261 §10.3 step 3) and an INVITE's From user must be the authenticated user, else 403. ACK / CANCEL are never challenged (§22.1); in-dialog requests ride on the dialog; OPTIONS stays open. Passwords per phone: `phone.<name>.password` in the secrets file (secret fields of keyed groups are now supported). Registrations and calls remember their socket: all we send to a phone leaves by it, with that address in Via / Contact / SDP, and its RTP binds there. The ATA side stays unauthenticated (isolated /24). The LAN address is DHCP on wlan0, so a LAN bind failure is a WARN with a retry every 10 s, never an engine start failure. | Owner: softphones on 10.10.42.x as extra phones; digest offering SHA-256 and MD5. |
| 2026-11-18 | **Phones by AOR, passwords set in /config as digest hashes** (owner). `phone.<name>.aor` replaces `.user`: `user@domain` — a REGISTER / INVITE must match the user and that domain (or the domain may be one of the Pi's listener addresses) — or a bare user (any domain). `phone.<name>.alias` = more users that reach the phone in calls and SIP_CALL URIs (e.g. aor doctorwho@tardis.org, alias 100); never for REGISTER. The registrar answers 404 for any AOR that isn't a phone's (RFC 3261 §10.3 step 3), on both sockets. Passwords are keyed by AOR, set write-only from the /config sip card (POST /api/admin/sip/credentials, admin login, JSON only), effective at once, and stored only as HA1 = H(user:realm:password) for SHA-256 and MD5 in <stateDir>/sip-credentials.ini (0600, outside the Samba share; a realm change voids them). Digest checks the claimed AOR's own hashes (username must be its user part); a LAN REGISTER / INVITE for a phone without a password → 403. Replaces phone.<name>.password in secrets.ini (never deployed). Migration --phones also renames phone.<name>.user → .aor. | Matching credentials to the AOR is what a registrar authorizes (§10.3); the GUI may set a password because only the hash is kept, outside the share, and the engine can already read every secret. |
| 2026-11-18 | A LAN INVITE from the exact address:port a phone registered from (after its digest-authenticated REGISTER) is not challenged; the same From from any other source still is. | Owner: a challenge on every call from a registered endpoint is overkill. The REGISTER proved the password and the call comes on the same flow; spoofing a UDP source on the house LAN is the accepted residual risk. |
| 2026-11-18 | Several phones, phase C — **phone-to-phone through dial patterns**: `SIP_BRIDGE <phone>` on the calling phone's channel. The caller (unanswered: 180 sent and its no-answer timer stopped; or answered) waits while the target rings (From = the calling phone's display name and user; never barges into a call there: busy). Target answers → the caller is answered and the two RTP sessions are bridged: each leg keeps its own 20 ms clock, SSRC, sequence and timestamps and sends the other's PCMU through a re-clocking queue (prefill 40 ms, at most 120 ms, oldest dropped); RFC 4733 events are re-sent with the other leg's PT and one timestamp per event; a PLAY into a leg overrides the relay while it lasts. Either side hanging up ends the other (BYE, or CANCEL while ringing). Target busy → ON_BUSY and the caller gets 486; no answer → ON_NOANSWER, 480. | Owner: phone-to-phone via dial patterns only (no extension table); the HT801 segment and the LAN can't reach each other, so the Pi relays the media. |
| 2026-11-18 | **IVR menus** (owner: all four kinds of option; after an emit the caller stays in the menu; one key per option). `[ivr.<name>]` in mappings.ini (an IVR tab in /config): prompt (a .wav or a directory), `key.<0-9|star|hash>.do` = emit / menu / play / bridge / hangup / back / repeat with `.target`, timeoutSec (8), retries (2), an optional invalid sound, failDo / failTarget (hangup). The step `IVR <menu>` on a phone channel answers (or takes over) the call and runs the menus; a key stops any sound at once (barge-in). emit fires the cause and waits quietly for the next key (no key in timeoutSec: the prompt again, not counted as a failure); if the cause's effect list plays into the call it takes the call over and the menu ends (ownership rule). While a menu runs, the call's digits go to it, not to the dtmfPatterns. The script carries on when the menu ends (hangup, bridge ended, call taken, caller hung up). Targets are checked at load (cause, menu, phone). | Owner 2026-11-18. Rotary phones send only 0–9; star / hash are for softphones. |
| 2026-11-18 | **SIP listeners as rows** (owner: no built-in idea of an "internal" and a "LAN" address; add a line per interface; an option for all interfaces). `[plugin.sip] listen.<name>.address / port / auth` replaces bindAddress / port / lanBindAddress / lanPort: one socket per row; `auth = digest` (default) challenges REGISTER / new INVITEs, `none` never (the isolated ATA segment). `address = 0.0.0.0` = every interface on that port (no other row may use the port); the address we put in Via / Contact / SDP and bind RTP to is then the interface whose subnet holds the peer (Node's UDP API does not give a packet's local address), and any interface address counts as "ours" for AOR domains. Every listener that can't bind warns and retries every 10 s (none stops the engine now). Discover on the sip card lists the Pi's IPv4 interfaces and "all". Migration --phones: bindAddress/port → listen.ata (auth none), lanBindAddress/lanPort → listen.lan (digest). | Owner 2026-11-18. |
| 2026-11-18 | Speaker sox gets `--buffer` (`[plugin.alsa] soxBufferBytes`, default 65536 ≈ 170 ms at 48 kHz S32 stereo) — a trial against audible gaps in tardis_takeoff (owner). Measured before: 8 audio.underrun in 40 min; the dmix hardware buffer is already 16384 frames (341 ms), files are 48 kHz stereo (no resampling), CPU and I/O wait low — so a sox stall, cause not yet known. If gaps remain: Nice=-10 in the service unit, then pressure-stall tracing. | Cheap and reversible; to be judged by the underrun count over a day. |
| 2026-11-18 | **Text to speech** (owner: several engines, chosen in the config; espeak-ng as the standard install for the 80s feel; others — e.g. Piper on a Pi 5 — by pointing at them). New plugin `[plugin.tts]` (on by default): `voice.<name>.engine` = espeak-ng (voice, speed, pitch) | piper (program, voice = the .onnx model) | command (any program: `command` with {out} / {voice}); the text always goes on stdin, never on a command line. No voice rows = espeak-ng, en-gb. A voice is not a channel: `PLAY "text" [voice=<name>] [gain=<dB>]` speaks wherever PLAY plays (the speaker, or into a call); IVR sounds may be "quoted text". Rendered once to <stateDir>/tts/<hash>.wav (temp + rename; same phrase at once renders once; oldest beyond maxCacheFiles pruned); fixed phrases are pre-rendered at start, text with placeholders when it plays. New placeholder `{input.<plugin>.<name>}` (numbers to 1 decimal; "unknown" if stale or unseen) for every step that takes placeholders — live values read out. Simulated: a silent WAV of about the spoken length. | Owner 2026-11-18. espeak-ng is installed with `apt install espeak-ng` (setup-notes); Piper can also render prompts on the PC ahead of time. |
| 2026-11-18 | **SIP trunks** (owner: complete the suite with outbound calling; staged tests — PC first). `[plugin.sip] trunk.<name>`: host, port, domain (default host), user, authUser, register (true), expirySec (300), listen (default: the listener on its subnet). A trunk is a line and a channel (kind phone, uncontested) like a phone. We register (RFC 3261 §10.2; refresh at 80 % of the granted expiry; failures retried after 60 s / Retry-After) and answer 401 / 407 (digest.js authorize: SHA-256 if offered, else MD5; qop=auth, or the RFC 2069 form without qop; at most two challenges in a row, the same nonce twice = wrong credentials). Outbound: `SIP_BRIDGE <trunk> [number=…] [strip=N] [prefix=…]` (number = the caller's dialled digits by default); From = the trunk account with the caller's display name; a 401 / 407 to the INVITE → the same INVITE (CSeq + 1, new branch) with credentials. Inbound: an INVITE from the trunk's resolved address is never challenged; its Request-URI user (DID) is matched by sip_phone phone = <trunk>. One call per trunk. Trunk passwords are set in /config like phones', but kept as-is (needed to answer the provider's realm) in the 0600 credentials file. No NAT traversal yet: LAN / VPN trunks only. | Owner 2026-11-18. Test plan: MicroSIP by IP (register = false), then an Asterisk as the provider (spare Pi, or this Pi on another port). |
| 2026-11-18 | **A trunk carries several calls**: `trunk.<name>.channels` (default 4; beyond it: busy / 486). Calls are now kept by Call-ID (call.line = its phone or trunk); a SIP step acts on the call its run owns, else on one nobody (alive) owns — a new inbound call; a phone still has at most one call, so phones behave as before. Note: an effect list runs once at a time, so two simultaneous inbound calls need dial plans that start different lists. Test tool: `scripts/fake-provider.py` (Python standard library): a provider on the PC — 401 / 407 digest challenges (SHA-256, MD5), answers calls with an audio echo, `--call <DID>` calls the engine with a 440 Hz tone. Verified locally against the engine on 127.0.0.1: register, inbound call, RTP both ways, BYE. | Owner 2026-11-18: why only one call per trunk; a provider to test against without Asterisk. |
| 2026-11-18 | **A trunk is a path, not a channel** (owner: effects never play over a trunk — a call goes out or comes in). Trunks provide no channel and no input. Out: `SIP_BRIDGE trunk=<name> [number=…] [strip=N] [prefix=…]` from a phone's channel (`SIP_BRIDGE <phone>` unchanged); an unknown trunk is a load error. In: `trunk.<name>.inbound = <phone>` — a call from the trunk rings that phone through the bridge with no effect list (the engine holds the call); none set → 480; the phone busy → 486; no answer → 480. A `sip_phone phone = <trunk>` dial plan may still fire a cause per DID (e.g. a ring lamp) but need not exist. Internally a trunk is still a "line" for call tracking (channels = concurrent calls). | Owner 2026-11-18. |
| 2026-11-19 | **Output drivers for plugins; motor channels work; the Motor HAT.** `ctx.provideOutputs({ setDuty, setMotor, setAllOff })` gives a plugin's channels a driver; the Outputs module routes a channel to its plugin's driver with the channel's `ref` (from provides(); gpio pin / PCA9685 channel as before). Motor channels: speed = clamp(v) × 4095 from equation steps, direction from RIGHT (forward) / LEFT (backward) / STOP; forward by default; writes coalesce one per channel; stopped by all-off and by the safe state. `[plugin.motorhat]` is now a real driver (Adafruit DC & Stepper Motor HAT: PCA9685 at 0x60–0x7F, default 1600 Hz → prescale clamped to 3 ≈ 1526 Hz; motors M1–M4 on Adafruit's pins: PWM 8/13/2/7, IN1 10/11/4/5, IN2 9/12/3/6; forward = IN1 on, IN2 off; stop = coast), kept built in (CLAUDE.md: motor code stays in the engine) but written only against the public plugin API, so it is the worked hardware example in docs/plugins.md §5a. Third-party plugins' discover() is now reachable from /config too. Still off on the TARDIS (`enabled = false`). | Owner's backlog item 6; the HAT to be benched on the second Pi (direction sense [VERIFY]). |
| 2026-11-19 | **`UNTIL CANCELLED`** (terminate line): when the script ends the sub-effect holds its last value until the effect list is cancelled (CANCEL_EFFECT, a /control Stop, preemption) — lights that stay on (pump running, room occupied). **`flicker(t [, rate [, seed]])`** in expressions: smooth value noise 0–1 (`rate` new levels per second, default 8), a pure function of t — every sub-effect of one effect list shares t, so windows given the same expression flicker in unison without a shared variable. | Owner 2026-11-19: lights on until motion stops / pump stops; cloister-bell flicker "ideally in unison". |
| 2026-11-19 | **The box effects (live config, owner).** Each effect is one list fired by its own cause (`fx.dematerialize`, `fx.materialize`, `fx.cloister`, `fx.theme`, `chime.stroke`); the phone, /control, REST, alarms and the chime fire those. Lights: V3's sinusoid (period 1.6958 s) in rough sync with the engine sound — not envelope-matched — in two phases: top light 0.5·(1 − cos), interior / doors / windows 0.5·(1 + cos), their amplitude fading linearly over the sound (dematerialise: top dark for the opening 6.06 s, the rest full for 6.91 s, all reach 0 as the 25.85 s sound ends; materialise: the same curves run backwards over 22.44 s, from 0 to full). Cloister bell: windows + interior `0.25 + 0.75·flicker(t, 10)`, in unison. Theme (noon / midnight cron, dial 4): a random file from sounds/themes/, top light pulsing, the rest full. Chimes: each stroke its own list (sound + top-light flash e^−1.5t start together). Pump running: top light on (priority 900, RESTART_WHEN_CLEAR, UNTIL CANCELLED). Occupancy (retrigger, 60 s): interior light on until vacant. Temperature: well ≤ 0.5 °C, enclosure > 50 °C, SoC > 80 °C → cloister bell + an email naming the sensor and its value (one an hour at most). Phone: 1 materialise, 2 dematerialise, 3 cloister bell, 4 theme (the bench tests moved to 6 ring-back, 7 hold). | Owner 2026-11-19; thresholds are first guesses, tuned on site. |
| 2026-11-19 | **Effects round 2** (owner bench): every light the same phase 0.5·(1 + cos) (the antiphase was a misreading of "two phases"); dematerialise: top dark / the rest full for 6.06 s, then one pulse for all fading linearly to 0 at the end of the 25.85 s sound; materialise: one pulse growing from 0 until the landing thump (18.8 s, from the sound's envelope), then full to the end (22.44 s), RELEASE 2. Gamma 2.2 on every light channel (only the top light had it: the others looked like they didn't fade). The door windows flicker with the cloister bell too. Theme files converted to 48 kHz (the mixer's rate; resampling 2–3 min streams on the Zero added load) — originals in sounds-src/themes. Service unit: `Nice=-10` against the remaining under-runs (also seen on 48 kHz files). | Owner 2026-11-19. |
| 2026-11-19 | **Speaker gaps = SD-card stalls, not CPU.** Measured on the Pi while a theme played (inaudibly): CPU 94–98 % idle throughout; at the under-runs the card returned no reads for ~3 s (2 processes blocked, iowait 48 %). Speaker audio never goes through Node (sox reads the file and writes to dmix), so engine activity can't stall it directly; a stalled read can. Fix: `[plugin.alsa] preloadSounds` (default true) — each sound is read into memory first and fed to sox on stdin, so a card stall can only delay a start (≈1 s for a 30 MB theme), not break up playback; loops (the hum) still read their small, cached file. `Nice=-10` withdrawn (not CPU; the fan service stays ahead — owner). Writes: the engine ~12 KB/min (SIP bindings); the card took ~1.3 MB/min in all (root processes: journald syncs every 10 s here, ext4, Samba). Log volume is ~20 lines/min — not the cause. | Owner 2026-11-19: what else interferes with playback? |
| 2026-11-19 | **Head cache + read-ahead replaces preloadSounds** (never deployed). `[plugin.alsa] cacheSeconds` (default 8, 0 = off): at start the first 8 s of every .wav under sounds/ (the whole file if shorter) is read into memory in the background (≈1.5 MB per sound at 48 kHz 16-bit stereo; ≈30 MB for the current set); a PLAY feeds sox's stdin the cached head at once and reads the rest of the file as fast as the card gives it, queued in memory ahead of sox (a 33 MB theme: read in 20 ms on the PC). A card stall shorter than the head can neither delay a start nor break a sound up; PLAY dir/ picks from the cached list (no readdir). Loops still read their file (sox repeats it). A file changed over Samba: fs.watch (recursive) re-reads it after 2 s; feed() also checks size + mtime. Uncached files (TTS, added since) stream the same way from a first 256 KB read. Unit: `UV_THREADPOOL_SIZE=8` (file reads run on libuv's pool). | Owner 2026-11-19: preloading the whole file on demand delays the sound behind its lights (they start at once) — cache the head and buffer the rest, "like any streaming service does"; with the new SanDisk A1 card. |
| 2026-11-19 | **Head cache benched on the Pi (new SanDisk A1 card).** Warm: 73 files, 38.5 MB in 3.5 s. Dematerialise 26.17 s for the 25.85 s sound, no under-runs; a theme 156.8 s complete, no under-runs; during it iowait ≤ 3 %, ≤ 1 blocked process (old card: 48 %, ~3 s of zero reads). Engine afterwards 114 MB RSS + 34 MB in zram (swap is zram only, nothing to the card): the read-ahead is freed after each sound, the heads stay. Owner: lights and sound in step. | Bench 22:25–22:29. |
| 2026-11-19 | **Chime stroke light: two sinusoidal pulses per stroke** (owner: one stroke is one full engine cycle, inhale and exhale; not envelope-following): top light 0.5·(1 − cos(2πt/1.7095)) FOR 3.419 — dark to dark, two peaks, the length of tardis_inflight.wav (3.419 s, measured) and the V3 in-flight period (1.706–1.710 s). Live config only (mappings.ini; backup .before-chime2). | Owner 2026-11-19. |
| 2026-11-19 | **Web UI: fixed header bar and a Style page.** The header (name + Control / Diagnostic / Test / Config / Style) sticks to the top of the screen; other sticky bits sit under it (--bar-h). /style (admin login) sets the header name (empty → [engine] name) and a background image, tiled or stretched; the page content sits on a translucent panel over it. Kept in `[plugin.web] styleDir` (default ~/tardis/web, on the Samba share): style.json + the images, which can be dropped in over Samba or uploaded (JPG / PNG / GIF / WebP, ≤ 5 MB, content checked against the extension; Content-Type image/* so a cross-site form can't post one). Saving writes style.json atomically and needs no engine restart; every page applies it on load (theme.js, GET /api/style, open like the pages). First image: the 2016 V3 UI's background.jpg, tiled. | Owner 2026-11-19. |
| 2026-11-19 | **Style: see-through boxes.** With a background set, every box (cards, buttons, chips, the page area) is translucent: Style page "Box opacity" 20–100 % (default 60 %, style.json `opacity`; the page area behind the boxes is half of it), a slight blur behind the boxes, headings in the normal text colour; sticky bars and dialogs stay solid. Each browser remembers the last style (localStorage) and applies it at once, so switching pages doesn't flash the plain look. | Owner 2026-11-19: the background was hidden under the boxes. |

## 2026-11-19 — Plugin inputs are script names (`in.<input>`)

**Decision:** every input a plugin declares can be read in any expression as `in.<plugin>.<input>`
(its reading now: logic 1/0, a number, an event's value; 0 until the first reading) and
`in.<plugin>.<input>.stale` (true while it has no good reading: never read, or stale). The loader
checks the names like every other (typo → error with a suggestion). The value stays at the last
good reading when an input goes stale.
**Reason:** the owner asked how a plugin could expose a value a script needs. Inputs are already the
plugin contract for publishing values, so no new API: a plugin author exposes a value by declaring
an input. Last-good + `.stale` matches how value rules treat stale inputs.

## 2026-11-19 — Diagnostic "Names for scripts"; fold boxes on every page

**Decision:** the Diagnostic page's Variables box became **Names for scripts**: every readable name
(time, sys.var, in.*, channels, effect lists, phones) with its value now, read through the
executor's own expression context, with a filter. Every page with more than one box lets the box
title fold it; each browser remembers per page and box (localStorage; it's only a convenience).
Diagnostic starts with Engine, Inputs and Log open, the rest closed; Control groups and Config cards
start open.
**Reason:** the Variables box was empty (no SET_VAR in the config) and long pages meant scrolling
(owner, 2026-11-19).

## 2026-11-19 — WAIT FOR takes an expression

**Decision:** `WAIT FOR <expression>` is worked out when the step starts (e.g. `WAIT FOR 5 + 15*Math.random()`);
a plain number or `a:b` parses as before. A value that isn't a finite number ≥ 0 waits 0 s and logs `wait.badSeconds`.
**Reason:** the phone-box scare needs a random 5–20 s pause before the phone rings (owner).

## 2026-11-19 — Phone-box PIR and dusk / dawn (live config, owner)

**Decision:**
- `gpio.phonePir` (GPIO 25) → `phonebox.motion` (cooldownSec 120) → `phonebox.scare`: wait a random 5–20 s, then `EMIT phone.callback` (the phone rings; answered → the takeoff sound).
- Light sensor (HIGH = dark, held 30 s): dusk → `night.on` (materialise, then `night.lights`: all seven lights full, priority 700, RESTART_WHEN_CLEAR, over the pump / room lights, under the effects); dawn → `night.off` (dematerialise, cancel `night.lights`).
- Dead zone: each of night.on / night.off stays active 4 minutes after its effect; the other waits for it to end and then acts only if `in.gpio.lightSensor` still agrees — a flip is deferred, never dropped, and one that reverses inside the dead zone is ignored.
- At start-up in the dark (`night.boot`, `when = in.gpio.lightSensor`), the lights come on full without the materialise effect (the logic rule only seeds at start, so no dusk edge would come).
**Reason:** owner 2026-11-19. Dropping events inside a dead zone (a plain cooldown) could leave the box in the wrong state until the next day.

## 2026-11-19 — Config editor: folded boxes, add-row names, cron boxes

**Decision:** every box on every page starts folded (a box showing an error opens; each browser remembers
what was opened). Keyed rows (pins, phones, trunks, listeners…) are added from a labelled "New <row>:" box
beside its button; the button stays greyed until the name is valid, Enter adds. Messages clear on a tab
change. Time-mask cron rows are six labelled boxes (second, minute, hour, day of month, month, weekday),
stored as one pattern as before.
**Reason:** owner: long pages; the empty key box looked like a hint, so "+ phone row" only gave a red
"'' is not a valid phone key" that then sat on every tab; the cron rows weren't recognisable as cron.

## 2026-11-19 — `| OFF`: lights switch off at once; no fades in the live config

**Decision:** a terminate line can end `| OFF`: when the sub-effect ends (or its list is cancelled) its
light / relay / motor goes to 0 at once and a sound stops. `| RELEASE N` still fades over N s; with
neither (or `RELEASE 0`) a light keeps its level, as before. In the live config every light
sub-effect that had `RELEASE N > 0` now ends `| OFF` (45 of them); the three sounds keep their
play-on. The `daytime` time mask is now a cron row (`* * 7-22 * * *`); the editor shows the
allowedHours / allowedDays shorthand only on a mask that still uses it, and a new mask starts with one row.
**Reason:** owner: "no fade out unless a script calls for it; sudden on/off is fine" — the materialise
RELEASE 2 faded the lights before night.lights took them back, and the room light faded off. RELEASE 0
couldn't be used: it holds the light on.

## 2026-11-23 — Config tabs follow the flow; mappings are one-line rows

**Decision:** the Config tabs run Plugins, Causes, Mappings, Effect lists, Time masks, IVR menus. Each
mapping is a single row (name, cause, effect list, Delete) with no fold arrow (`data-fold="never"`).
**Reason:** owner: causes, then mappings, then effects is the order things happen; folding a one-line
item only added height and clicks.

## 2026-11-23 — `CUE`: sub-effects time each other; one definition per show

**Decision:** new commands on every channel: `CUE <name>`, `WAIT CUE <name>`, `<equation> UNTIL CUE <name>`
and `terminate = UNTIL CUE <name>`. Cues belong to one run of one list and never pass through the cause
manager. They are remembered and counted; a wait on a cue nothing can still send ends its sub-effect; an
unsent cue or a circular wait is a config error.
"One cause, one effect list" (2026-11-14) stands.
**Live config:** the chime and the phone-box scare are self-contained, and each phone show is a full list
of its own (see the next entry).
`EMIT` remains only where two things must be independent: alarm email vs. a bell that may already be
ringing, the background hum, the ring-back and barge-in test, and the dusk/dawn dead zone.
**Reason:** owner: keep every aspect of an effect in its list, with a universal command to start or end
another sub-effect, and have causes share the same definition through mappings.

## 2026-11-23 — An effect runs as written for every cause; no per-cause exceptions

**Decision:** causes share an effect list only when it runs identically for all of them. A cause that needs
any difference gets its own list, even a near copy. `onlyCause` (added and removed the same day) is gone.
The phone versions of dematerialize, materialize, cloister and theme are full lists: the show plus the handset.
**Reason:** owner: conditional parts inside a shared effect become a rat's nest; a copied list is plain to read.

## 2026-11-23 — Bench-only causes and effects removed from the live config

**Decision:** removed dial 6 (ring-back), dial 7 (hold / urgent barge-in), the Cloister bell test button,
in-call digit 2, the outside line with its LAN SIP listener, and the PBX trunk. Dial 5 (IVR) stays, minus its
key 9. The engine keeps these capabilities; only the prop's config dropped them.
**Reason:** owner: the final prop should carry only its real effects.

## 2026-11-23 — Start-up in the dark brings the night lights on

**Decision:** the live `startup` list emits `night.boot`, whose `when` guard passes only with a good, dark
light-sensor reading. It starts `night.lights` without a materialise.
**Reason:** the sensor gives no dusk edge at boot, so a night-time power cut left the box dark until the next cycle.

## 2026-11-23 — Unused dial pattern and REST cause removed

**Decision:** removed the `#` dial pattern with its null mapping, and the unused `restDemat` REST cause, from
the live config. Unmapped causes that only show in Diagnostic (ATA syslog, fan state, missed call) stay.
**Reason:** owner: keep only what the prop actively uses; diagnostic-only causes are fine.

## 2026-11-23 — Pump alarm on; `and` / `or` count over a true moving window

**Decision:** `pumpStartCounter` is active in the live config (5 starts in 10 minutes). The no-match timer of
an `and` / `or` logic function no longer wipes events still inside the window.
**Reason:** owner asked for the alarm on. The timer reset the count every `windowSec`, so 5 quick starts
straddling that moment raised no alarm.

## 2026-11-24 — No IPv4 conflict detection on Wi-Fi; network watchdog

**Decision:** NetworkManager's IPv4 address-conflict detection is off (global conf and the home Wi-Fi
profile). A separate root service, `tardis-netwatch`, checks once a minute that wlan0 has an address and
reaches its gateway, and reconnects (then restarts NetworkManager) when it has not for 3 minutes. It sits
outside the engine, like the fan service, and its script is installed outside the Samba share.
**Reason:** a false conflict at a DHCP renewal removed the Pi's Wi-Fi address while the link stayed up;
the Pi was unreachable until power-cycled. At the wellhouse nobody can power-cycle it.

## 2026-11-24 — Video screen plugin (built in, off by default)

**Decision:** a built-in `video` plugin, off by default like the motor HAT, so props with a screen
need not write their own. One contested `screen` channel with `SHOW <image>` (stays until replaced),
`PLAY_VIDEO <video> [loop]` (the step lasts until the video ends), `BLANK` and `DISPLAY ON|OFF` (HDMI-CEC).
A video leaves the screen blank (the idle image or black) when it ends or is stopped; `| OFF` blanks the
screen when the sub-effect ends, except when another list takes the screen over. Inputs: `video.connected`
(the DRM connector's status), `video.playback` (started / ended / stopped / error) and `video.touch` (the zone
pressed; zones in percent of the screen, from a USB touch device). The player is mpv, kept running full
screen on DRM/KMS and driven over its JSON IPC socket, restarted if it exits. A video's sound goes nowhere,
to HDMI, or into the engine's own mixed ALSA output (`audio = alsa`).
**Reason:** owner: a base capability for other builders. Separate keywords (not PLAY) keep a video step
distinct from a sound. One long-running player avoids the console flashing between files. The TARDIS has no
screen, so nothing here is verified on hardware yet (backlog).

## 2026-11-24 — Video plugin: no touch screen

**Decision:** touch input is removed from the video plugin (the `video.touch` input, touch zones and the
touch device settings). The plugin shows images and video and switches the display; that is all.
**Reason:** owner: USB touch screens won't be supported.

## 2026-11-24 — Light sensor: 2-minute hold, no lockout

**Decision:** in the live config the light sensor must read dark (or light) for 2 minutes (`holdMs = 120000`,
was 30 s) before dusk (or dawn) fires, and the 4-minute `WAIT FOR 240` at the end of `night.on` / `night.off`
is gone. The hold already works on the state, not the edge: any flicker shorter than the hold is ignored.
**Reason:** owner: brightening after a materialise did not dematerialise. The lockout kept `night.on` running
4 minutes; dawn waited behind it, and when the light dipped again before the lockout ended the change was lost
until the next crossing. The longer hold is the debounce the lockout was standing in for (clouds pass in about a minute).

## 2026-11-24 — Terminate `UNTIL CAUSE <cause>`

**Decision:** a terminate line may end a sub-effect on a cause: `UNTIL CAUSE <cause>` / `LOOP UNTIL CAUSE <cause>`
(terminate lines only, not steps). The cause counts once it passes its cause section's filters, mapped or not;
running sub-effects take their RELEASE / OFF, pending ones are dropped, and in a list waiting to (re)start
(RESTART_WHEN_CLEAR behind a pre-empting list) they are not run — a list with nothing left leaves the queue.
A new request clears that. The live `night.lights` ends on `UNTIL CAUSE dawn | OFF`; `night.off` no longer
sends CANCEL_EFFECT.
**Reason:** owner: a long-running effect should declare what ends it, and the same cause that starts the
dematerialise should end the lights. Ending a waiting list too keeps a dawn during an alarm from bringing the
night lights back after it.

## 2026-11-24 — A list already ending is not brought back by a preemption

**Decision:** when a list is preempted while it is already ending — cancelled with a RELEASE, or every
sub-effect ended by its UNTIL CAUSE — it ends (as STOP_ALL), whatever its policy. Under CONTINUE_PARTIAL a
sub-effect its cause has ended is not resumed.
**Reason:** bench 2026-11-24: dawn ended `night.lights` (RELEASE 1); the dematerialise took the lights
mid-fade, RESTART_WHEN_CLEAR re-queued the list and the night lights came back on when it finished.

## 2026-11-24 — Live config tidied with UNTIL CAUSE

**Decision:** `pumpLight` ends `UNTIL CAUSE pump.stopped | OFF` and `roomLight` `UNTIL CAUSE vacant | OFF`;
`pumpLightOff` and `roomLightOff` (lists that only cancelled) are gone. Dawn maps straight to
`fx.dematerialize` and `night.off` is gone (the 2-minute hold made its waits unnecessary); `night.on` is just
the materialise then `night.lights.start`. The virtual sections `pump.excessive`, `fx.theme` and
`phone.callback` are gone (other causes already emit them). `night.lights.start` was kept apart from
`night.boot`: sharing night.boot's sensor guard would let a flicker in the second after dusk leave the box
dark all night.
**Reason:** owner: fewer causes and effects where one command does it. Checked on the live config in a
simulated engine: dusk, pump on/off under the night lights, dawn, and dawn during an alarm.

## 2026-11-24 — Logic / value rules as lines; switching single causes off and on

**Decision:** logic and value causes are written as `line.N` lines, each one trigger and one cause:
`when` (logic: `rises` / `falls` — a change; `high` / `low` — a level; or another test), `for` (seconds held),
`emit`, and `repeatSec` for a level line; other tests take `on = while | enter | leave`. A level line fires once
its state has held `for` seconds, also after a start-up, and again when its cause or section is switched back on
while the state holds (a waver restarts that wait). `rule.N` (emitOnEnter / emitOnLeave / emitWhileIn, holdMs /
holdSec) is refused with a pointer to `scripts/migrate-rule-lines.mjs`, which converts a file without changing
behaviour. Event rules keep `rule.N` (already one emitCause each). `DEACTIVATE_CAUSE` / `ACTIVATE_CAUSE` take a
cause as well as a section: a cause switches only that emission off, the rest of its section keeps watching;
`DEACTIVATE_CAUSE <c> UNTIL CAUSE <d>` switches it back on when `d` happens. All on again after a restart.
**Reason:** owner: one line per condition (goes high, goes low, is high for X, is low for X), and stop
monitoring a condition already known — not the whole cause — until it is put right.

## 2026-11-24 — Live config on lines; night boot replaced by a level

**Decision:** the live config was converted with migrate-rule-lines.mjs. The light sensor's dusk is now
`high for 120` (a level, so a start-up in the dark also brings dusk, 2 minutes after boot, with the materialise);
dawn stays `falls for 120` (a real change only — a level would play a dematerialise 2 minutes after every daytime
start-up). `night.boot`, its mapping and the startup list's EMIT are gone.
**Reason:** owner: replace night boot; fine for it to find out it is dark 2 minutes after boot. Verified on the
Pi 2026-11-24 17:14: started dark, dusk at 17:16:00, materialise, then the night lights.

## 2026-11-24 — A problem watches for its fix (dark / light and every alarm)

**Decision:** a cause section may list `startsOff` causes (each one it emits). `DEACTIVATE_CAUSE <problem>
UNTIL CAUSE <fix>` switches the problem off and the fix on (if it was off); when the fix happens the problem is
switched back on and the fix back off. Live config: dusk (dark 2 min) ↔ dawn (light 2 min, both levels);
freezing (below 0.5 °C) ↔ above 2 °C for 10 min; enclosure above 50 °C ↔ below 45 °C for 10 min; Pi above
80 °C ↔ below 70 °C for 10 min; fan service down ↔ reporting again; pump 5 starts in 10 min ↔ a 10-minute
window with fewer (`emitOnNoMatch = pump.normal`), and the pump bell and flicker now run until that fix
instead of forever. The temperature cooldowns (1 h) and the fan / pump alarm rate limits are gone: they would
swallow a real repeat after a fix.
**Reason:** owner: a long-lasting condition is announced once, then only its rectification is watched for;
when that is seen the original monitoring comes back. Checked on the live config in a simulated engine.

## 2026-11-24 — `LEVEL <value>` step

**Decision:** `LEVEL <value> [FOR … | UNTIL …]` sets a light, relay or motor to a level (0 = off, 1 = full) —
the same step as an equation that is just a number, with a name. The live config's 51 bare-number steps
(`1`, `1 FOR 6.06`, `0 UNTIL sip.tardis.ringing` …) now read `LEVEL …`; every step compared identical before and
after. Equations of t stay as they are.
**Reason:** owner: a bare `1` does not say it means "full on".

## 2026-11-24 — Latched conditions on /diagnostic; latches do not survive a restart

**Decision:** /diagnostic lists what is latched — a problem waiting for its fix, or anything a script switched off —
with the fix it waits for and since when, and a Clear button (`POST /api/clear/<cause>`, JSON like Cancel): the
problem is watched again at once (it fires again if still there) and its fix goes back to resting. Latches are
kept in memory only: after a restart every problem is watched afresh. The swap stays in the alarm effects
(`DEACTIVATE_CAUSE … UNTIL CAUSE …`), not in the cause sections.
**Reason:** owner: a reboot meant to reset things should not preserve a faulty state — the box re-orients itself;
separate lines with commands that act on an emitted cause are clearer than combining problem and fix. Note: an
alarm list mapped from a second cause would also latch its first problem.

## 2026-11-24 — "Watching" on the Test page instead of a latched card

**Decision:** the Latched conditions card on /diagnostic is gone. The Test page (/admin) has a Watching column
per cause: `yes`, `no — until <fix>` (a problem already seen), `yes — the fix for <problem>`, `not yet (a fix)`
(startsOff, resting), `no — section off`; and a Watch button on a cause a script switched off
(`POST /api/admin/clear/<cause>`, password-protected like Fire). Latching stays a choice made in the effects
(`DEACTIVATE_CAUSE … UNTIL CAUSE …`); causes and effects stay strictly apart.
**Reason:** owner: a small indication that something is waiting belongs on the Test page, not in the config
or the cause; the user decides what latches by how the effects are written.

## 2026-11-24 — Event causes on lines too

**Decision:** event causes use `line.N` like logic and value causes: `line.N.when` (the test), `line.N.emit`, plus the
test's own fields and `field`. `where.N` filter rows keep `test`. `rule.N` is refused with a pointer to
`scripts/migrate-rule-lines.mjs`, which now converts event rows as well. Live config converted (ataNetwork,
ataRegistered, fanStatus, YouHaveMail).
**Reason:** owner: one name for the rows that emit, so they read and deactivate the same everywhere.

## 2026-11-24 — Config files carry a version

**Decision:** plugins.ini and mappings.ini start with `[config]` `version = 3` (2 = engine v2 with rule.N rows,
3 = lines). The loader checks it before reading anything else: missing (a pre-2026-11-24 file), older or newer
stops the engine with one message naming the fix. `scripts/migrate-config.mjs <config folder>` converts both
files step by step from their version, keeping `<file>.bak-v<old>` backups; the v1 converter also writes the
current format. No editor "Upgrade" button: an engine that refuses its config has no web pages to offer one.
Live config converted 2026-11-24 (backups `*.bak-v2` on the Pi).
**Reason:** owner: a version number, so a format change is caught at once instead of as a page of key errors.

## 2026-11-24 — IF / ELSE IF / ELSE / END IF in scripts

**Decision:** scripts may branch: `IF <condition> ; … ; ELSE IF <condition> ; … ; ELSE ; … ; END IF`. Each part is a
step (so it works on every channel and conduit) and blocks nest; a condition is an expression like everywhere
else, checked when the script reaches it — again on every LOOP pass. Unmatched parts, a missing condition and a
step after an open level inside a branch are config errors; `IF x THEN y` on one line gets a message showing
the form.
**Reason:** owner: if / else is needed logic.

## 2026-11-24 — A cause may start several effect lists

**Decision:** several `[mapping.*]` may name the same cause. Its lists are requested in priority order (lower
number first); at equal priority the alphabetically first name goes first (`a` before `A` before `b`). Each list
keeps its own rules (time mask, already running, rate limits). Two lists of one cause on the same channel load
with a warning: different priorities — the first wins it and the other waits or is pre-empted by its policy;
equal priorities — "decided by name", discouraged. Names must be unique (also ignoring case); a cause mapped to
null cannot also start lists; the same list twice is an error. Replaces "one effect list per cause"
(2026-11-14). The Test page lists every list a cause starts.
**Reason:** owner: an emit is seen by all; let it enable several effects, priority deciding who wins and the
name breaking a tie, with a warning when the tie-break is needed.

## 2026-11-24 — Several sound outputs, each its own channel and mixer (config version 4)

**Decision:** `[plugin.alsa]` defines one `sound.<name>` row per output the hardware can play at the same time;
each is its own channel (kind audio) with its own pool (`maxStreams`), ALSA `device`, headroom and sox buffer,
and its own `mixer` — a list of amixer controls (`control=value; …`) set on its `card` at start (a failure stops
the engine, as before). The WM8960 controls are no longer built in: the HAT's row lists them. `cacheSeconds`
stays on the plugin (one cache for all). Config version 4: `migrate-config.mjs` turns the old single output
into the row `sound.audio` (channel name unchanged, so no script changes) with the mixer values it had. Live
config converted; the mixer and the hum checked on the Pi. An HDMI row is not verified on hardware (the vc4
HDMI device takes IEC958 data; mixing several sounds on it may need more ALSA set-up).
**Reason:** owner: each simultaneously capable sound output defined and controlled as its own channel, with
its own mixer (HAT: A + B mixed; HDMI: C + D mixed).

## 2026-11-24 — Security: plugins off the share, secrets check, HTTPS selectable

**Decision:** `[engine] pluginDir` defaults to `/home/doctor/tardis-plugins`, off the Samba share (the share's
guests write as the engine's user, so file modes can't protect anything on it). The engine refuses plugin code
— the plugin folder, its parent or index.js — that group or others can write. A secrets file every user can read
stops the engine. `[plugin.web] https` (off by default) serves the pages over TLS with certFile / keyFile, or a
self-signed certificate made once in `<stateDir>/web-tls`. The API token stays optional and off by default
(`apiAuth = open`). On the Pi the plugin folder was moved to ~/tardis-plugins (not deleted).
Still open, the owner's step: the share itself is guest-writable, so anyone on the LAN can change the config;
a login (`guest ok = no`, `valid users = doctor`, `sudo smbpasswd -a doctor`) closes that.
**Reason:** owner: plugin folder yes, API token optional (default no), secrets check yes, HTTPS selectable
(default no). Reverses 2026-11-17 (plugins on the guest-writable share).

## 2026-11-24 — MQTT plugin (built in, off by default, provisional)

**Decision:** a built-in `mqtt` plugin, off by default like the motor HAT: `sub.<name>` rows subscribe to topics
(+ / # allowed) and publish each as the input `mqtt.<name>` — event (the text and topic), value (a number, or a
JSON field) or logic (on / 1 / true / open / yes → 1); `mqtt.connected`; the `mqtt` conduit's
`MQTT_PUBLISH topic=… [qos=1] [retain] payload=…`; an optional status topic (retained online, offline as the
will). The MQTT 3.1.1 client is the engine's own (no npm dependency): QoS 0 and 1, TLS, username / password
(secret), keepalive, reconnect with back-off. Tested against a small broker inside the tests; not yet against a
real broker.
**Reason:** owner: MQTT is the common language of hobby and home-automation devices; no MQTT devices here, so
provisional.

## 2026-11-25 — Plugin folder back on the share

**Decision:** `[engine] pluginDir` defaults to `/home/doctor/tardis/plugins` again — on the guest-writable share,
no password — and the Pi's folder moved back there. A builder installs a plugin by copying its folder, as on
Batocera; anyone who wants it closed gives the share a login or points pluginDir elsewhere. The other security
changes of 2026-11-24 stay except the plugin permission check (removed the same day, below): the secrets-file check, HTTPS and the API token (both optional, off).
**Reason:** owner: plugins should be easy for beginners to reach; the user can always lock it down.

## 2026-11-25 — No permission check on plugin code

**Decision:** the engine no longer refuses plugin code that group or others can write. Where plugins come from
and who may change the folder is the owner's business; the engine enforces no set of permissions.
**Reason:** owner: plugins may come from anywhere, and a check tied to one user doesn't fit every install; those
who want it locked down can do that themselves.

## 2026-11-25 — The engine is CEE; installs anywhere (de-Pi)

**Decision:** the engine's own names are neutral: the service is `cee` (with `cee-fan`, `cee-netwatch`),
secrets `/etc/cee/secrets.ini`, state `/var/lib/cee` (systemd `StateDirectory`; `[engine] stateDir`
empty = `$STATE_DIRECTORY`, else `<baseDir>/state`), SIP Server / User-Agent / Contact user `cee`, default
realm, display name, syslog app name and page title "CEE"/`cee`. A box's own names (its `[engine] name`,
SIP display name, realm) stay in its config; the TARDIS keeps hers (realm and syslog appName pinned to
`tardis`, since the stored phone credentials are hashed with the realm). New `[engine] baseDir` (empty =
the folder holding `engine/`, when it has a `config/` beside it; else the checkout itself): relative
`soundDir`, `pluginDir`, `stateDir`, `[plugin.file] writeDir`, `[plugin.web] styleDir`, `[plugin.video]
mediaDir` count from it, and their defaults are relative (`sounds`, `plugins`, `out`, `web`, `media`).
The web pages answer to the machine's own name and `<name>.local` instead of `tardis`. `scripts/install.sh`
sets up any user and folder (units are templates; fan, netwatch and the sudo rule opt-in; `--from-tardis`
moves an old install). `deploy.ps1` takes `-RemoteHost`, `-Share`, `-RemoteBase`; `pi-install.sh` is
`after-deploy.sh` and finds its own folder. The old `/etc/tardis/secrets.ini` and `TARDIS_CONFIG_DIR`
still work. The TARDIS box keeps `/home/doctor/tardis` (owner). docs/install.md.
**Reason:** owner: the engine should be reusable by other builders on other hardware, with other
hardware supported by plugins, and named neutrally — "Call the service CEE (cause and effect engine)".

## 2026-11-26 — Setup Wi-Fi for picking the network on site

**Decision:** the Wi-Fi stays a client of whatever network is in range (setup-notes §10 #7: no standalone
access point, no second radio). A separate root service `cee-wifisetup` (`scripts/wifi-setup.mjs`,
installed with `install.sh --with-wifi-setup wlan0`) turns the interface into an access point
`<hostname>-setup` when it has been on no network for 2 minutes. It scans *before* that (one radio scans
badly as an access point), serves a page at `http://10.42.0.1/` that phones open as a sign-in page
(NetworkManager's shared-mode dnsmasq answers every name with 10.42.0.1), and joins the picked network.
A failure removes the new profile (or puts back the one it replaced) and brings the setup Wi-Fi back with
the reason. While the page is unused for 5 minutes it tries the known networks in range again, so after a
power cut it finds the router once that is back. Profiles it adds are `cee-wifi-<ssid>` keyfiles written
temp + fsync + rename, mode 600, so no password is on a command line. The setup Wi-Fi's password is in
`/etc/cee/wifi-setup.ini` (root only; not `secrets.ini`, whose unknown sections stop the engine); without one
the setup Wi-Fi is open, and install.sh says so. The script is copied to `/usr/local/lib/cee` because it runs
as root (never from the shared folder). `cee-netwatch` leaves the `cee-setup` connection alone. The web
server now moves to the interface's new address when it changes, and the default webhook network follows the
current subnet, so a change of network needs no engine restart.
**Reason:** owner: the box goes to a site where it is unknown which repeaters can be seen ("lets do the hot
spot option to let me select").

## 2026-12-02 — Live config: handset off hook turns the phone-box scare off; night lights CONTINUE_PARTIAL

**Decision:** `[cause.ataHook]` reads the HT801's syslog hook lines (setup-notes, HT801 Syslog):
off hook from idle → `phone.offHook` → `phone.inUse` cancels a waiting `phonebox.scare` and
`DEACTIVATE_CAUSE phonebox.motion UNTIL CAUSE phone.onHook`. `night.lights` changes from
RESTART_WHEN_CLEAR to CONTINUE_PARTIAL.
**Reason:** owner: someone using the phone as a control panel should not get the jump scare. Field test:
the scare took the top light and stopped the whole night list; its lights were left on (RELEASE 1) with no
owner, so `roomLight` took the interior light and turned it off at `vacant`. With CONTINUE_PARTIAL only the
lights an effect takes leave the list, and each comes back when freed.

## 2026-12-04 — Config editor: Help popups, header controls, effect lists by priority

**Decision:**
- **Help:** every card has a Help button, and so does every line and where row. It opens a scrolling popup
  built from the schema: a plugin's or section's `help`, then each field's `help`, allowed values and
  default. A line's Help explains its chosen test (`fieldHelp` per test field), the line's own keys, and
  every test. A cause's Help covers everything but its lines. All built-in plugins, engine sections and
  rule tests carry help. External plugins may add `help` (docs/plugins.md), and nothing enforces it.
- **Header row (visible folded):** a plugin's `enabled` and a cause's `active` are checkboxes there. A cause
  also shows its type and input there, and an effect list its priority.
- **Effect lists** are shown most important first (lowest priority number; ties by name). The file keeps
  its order. Numbers stay, rather than a drag-to-reorder list: priority compares across lists and
  channels, gaps let a new list fit between, and a renumbered file would hide what changed.
- **`idempotent`** keeps its key but is shown inverted, as a **"restart while active"** checkbox (owner's
  wording): ticked = idempotent = false.
- **Dropdowns that always list every name:** a mapping's cause and effect list, an effect list setting,
  and a logic function's condition causes. A datalist box only offered names starting like the value.
- **Not shown:** `[engine] simulate` (a development switch: set it in the file) and `[config] version`
  (the file format, not a plugin). Script help shows only on the Effect lists tab.
- **`[engine] bootDelaySec`** is now implemented (0–300 s): the engine waits before any plugin opens its
  hardware, for a device slow to appear after power-up. `bootCompleteEffect`, `logFile` and
  `logRetentionDays` are still read but not acted on; their help says "Not used yet" (their future is
  open with the owner).
- **Restart button** on the Diagnostic page (Engine card): `POST /api/admin/restart`, admin login, click
  twice (no browser dialog). It is offered only under systemd, which starts the engine again.
**Reason:** owner review of the config page, 2026-12-04.

## 2026-12-04 — Engine events, ENGINE_RESTART, data logs; the Engine tab and the System page

**Decision:**
- **Retired** `[engine] bootCompleteEffect` (map `sys.startup` instead), `logFile` and `logRetentionDays` (the engine
  logs to the system log). A config that still has them gets an error naming the replacement (schema
  `retiredKeys`); migrate-v1-config leaves them out.
- **`ENGINE_RESTART`** (channel logic): the engine exits as on SIGTERM and systemd starts it again. A "shutdown"
  is a cause → an effect list whose last step is ENGINE_RESTART, so the goodbye show runs before anything stops.
  Not under systemd (a PC), it only warns. `sys.shutdown` still fires on the way down, but shows mapped to it are
  cut off, and its help says so.
- **Engine events** (`ENGINE_EVENTS`, with descriptions): `sys.startup`, `sys.shutdown`, `sys.clock.synced` (once
  per start, when the clock is right), `sys.network.lost` / `sys.network.back`, `sys.power.low` / `sys.power.ok`,
  `sip.registered` / `sip.unregistered`. Network and power come from the System plugin, which also gives them as
  logic inputs `system.network` (the default gateway answers ping, or is REACHABLE in the ARP table; two checks in
  a row, `networkCheckSec` 30) and `system.underVoltage` (`vcgencmd get_throttled` bit 0, `powerCheckSec` 10). A
  bad state found at start-up fires too; a good one does not. The System page lists every engine event with its
  meaning, count and last time; the Config page's Engine tab lists them too.
- **Placeholders** `{sys.time.year|month|day}` (also in expressions) and text-only `{sys.time.date}` /
  `{sys.time.clock}`, for logs.
- **Data logs** in the TARDIS config (owner): `temperature.csv` every 15 minutes (date, time, well, enclosure) and
  `pump.csv` on each start / stop, by APPEND_FILE into `~/tardis/out` (X:\out on the PC).
- **Config page:** the engine has its own **Engine** tab (the first; not a plugin). **Diagnostic is renamed System**
  (`/system`; `/diagnostic` still works).
**Reason:** owner 2026-12-04: the engine's start / stop and health as causes, a restart from a script after an
effect, a year of well temperature and pump use, and settings that do nothing removed.

## 2026-12-04 — File watch: format = lines (tail), and settings shown only where they apply

**Decision:** `[plugin.file] watch.<name>.format = lines` follows a file like `tail -f`: each line added is an
event (value = the line, CR stripped, empty lines skipped), for event causes (e.g. `when = pattern`). It starts at
the end of the file (no replay after a restart). A file replaced (a new inode) or emptied (smaller than the read
position) is read from its start, and so is a file that appears after start. A last line without its newline
waits for it (passed on at 64 KB); at most 256 KB is read per poll. `staleSec` = no new line for that long. The
input's kind now follows the format (text / lines: event, number: value). `kind` is a choice only for json, and
the editor shows `field` and `kind` only when format = json, through a general `showWhen` on row fields. A
number watch is now always a value input; one that was an event input (no kind, or kind = event) is turned into
format = text by the version 7 converter (added 2026-12-05 after the code review; scripts/migrate-number-watch.mjs).
**Reason:** owner: watching a log another program writes was expected, and field / kind made no sense outside JSON.

## 2026-12-04 — Mixer editor: a slider per output, other settings picked from what the card reports

**Decision:** a sound row's `mixer` stays one `control=value; …` line in the file. The config page draws it
from the card's own controls (`GET /api/admin/mixer?card=` → `amixer -c <card> contents`, parsed by
`parseMixerContents`):
- **Volume per output:** a slider for each `<X> Playback Volume` output control (WM8960: Headphone, Speaker;
  every output plays the same sound, so 0 silences one). It shows % and dB. A card with none (HDMI: the display
  sets the volume) shows a greyed 100%.
- **More settings:** any other control, picked from a list grouped Output / Other (input controls only when
  already set). The value box follows the control's type: a number with its range and dB, on / off, or a
  list of choices (stored by number: some names contain ';').
- **Edit as text** stays (folded), and is the only editor when the card can't be read (a PC, a missing card).
Output vs input comes from the control's name (`controlDirection`). Codec drivers such as the WM8960's
often don't declare a direction, so names are the better guide.
**Reason:** owner: the one long mixer box was unreadable, and a plugin per sound board would show only what
its author thought of. The card reports its own controls.

## 2026-12-04 — One email plugin: accounts as channels, contacts, several recipients (config version 5)

**Decision:** `[plugin.email]` replaces `[plugin.smtp]` and `[plugin.pop3]`.
- **Accounts:** one `account.<name>.*` row per mailbox (address, which may be `Name <a@b>`; user; smtpHost and
  smtpPort; with `inbox = true`, popHost, popPort, popTls, pollSec and maxBodyChars). Each account is a channel
  (an email conduit): a sub-effect on it sends from that account. With an inbox, it is also the event input
  `email.<account>`. The password is `account.<name>.password` under `[plugin.email]` in the secrets file,
  required when the plugin is enabled (not when simulated).
- **Spools:** each account keeps its own spool (`<stateDir>/mail/<account>`) and POP3 seen-list
  (`pop3-seen-<account>.json`). The first account takes over the single-account spool and list.
- **Contacts:** `contact.<name>.address` (one address or a comma group). `SEND_EMAIL to=` takes addresses and
  contact names, comma-separated, and an unknown contact is a config error.
- **Conversion:** config version 5. `scripts/migrate-config.mjs` turns the two sections into account `mail` and
  rewrites `channel = email` → `mail` and `pop3.inbox` → `email.mail`. The secrets file is left to the owner
  (the converter prints the change). migrate-v1-config writes the new secret header.
**Reason:** owner: several sending accounts should be possible, the channel choosing the account. The
inbox belongs with the account, and one password serves both. Contacts keep addresses out of scripts.

## 2026-12-04 — Syslog and web: listen rows, one per address (config version 6)

**Decision:** `[plugin.syslog]` (was `bindAddress` / `udpPort`) and `[plugin.web]` (was `interface` / `port`) take
`listen.<name>.address` / `.port` rows, as `[plugin.sip]` does: one socket or HTTP server per row. A row's address
is an IPv4 address of the box, `0.0.0.0` (every interface), or an interface name (e.g. `wlan0`), which follows that
interface's address (DHCP, Wi-Fi setup) and is re-bound when it changes or comes up. Discover lists the box's
interfaces with their addresses. Syslog needs at least one row when enabled. The web with no rows listens on
127.0.0.1:8080 only. Webhooks still go only to the networks the web listens on. A 0.0.0.0 row adds none, since
the phone segment must never be a target, so `subscriberNetworks` must name them in that case. Conversion: config
version 6 renames the keys to a `listen.main` row (old defaults filled in), so everything listens where it did.
**Reason:** owner: people know IP addresses better than interface names, and a service may need to listen on
more than one interface. Syslog only needs the ATA segment, so binding it there keeps the LAN from sending fake
lines that drive causes.

## 2026-12-04 — Every address a plugin binds to: an IPv4 address, 0.0.0.0, or an interface name

**Decision:** the rule from the syslog and web listen rows applies to every plugin that binds: `[plugin.sip]`
`listen.<name>.address` now takes an interface name too (src/lib/listen.js, one check for all three). An
interface row's address is looked up at bind time and re-checked every 30 s. On a change the socket is closed
and bound again, and Via, Contact, the SDP and RTP use the address as it is then. All three accept 0.0.0.0, so
no help text needs to warn that one can't. The other plugins only connect out (MQTT, the HTTP client, SMTP / POP3,
SYSLOG sending) and bind nothing.
**Reason:** owner: the same address choices wherever an address is bound.

## 2026-12-04 — Syslog sources: a named selection of lines is its own input

**Decision:** `[plugin.syslog]` takes `source.<name>.address / severity / facility / hostname / app` rows. Each
source is an event input, `syslog.<name>`, that gets only the lines it picks; `syslog.messages` still gets every
line. Every setting is a comma list, and blank means any. address: IPv4 addresses or subnets (`192.168.10.0/24`),
where `0.0.0.0` means any sender. severity: level names (emerg, alert, crit, err, warning, notice, info, debug,
plus error / warn / critical / emergency / panic), not numbers. A line that carries no level is taken only when
severity is blank. facility: names (user, local0 …) or 0–23. hostname / app: exact, any case. The parser now
fills in `hostname` and `app` on every line, from the RFC 5424 header, the RFC 3164 `HOSTNAME TAG:` header, or
Grandstream's `HT801 [mac] [firmware] GS_ATA:`. It also takes the facility from Grandstream's `USER.INFO` token.
The `where` rows stay for anything else. No config version change: old configs keep working. The Pi's config:
`source.ata.address = 192.168.10.24`, and the three HT801 causes (ataNetwork, ataRegistered, ataHook) are one
`[cause.ata]` on `syslog.ata` with four lines. ataNetwork's `cooldownSec = 600` was dropped, since a cause's
cooldown would also have held back the hook lines (ata.networkError is not mapped yet). ataRegistered's severity
filter was dropped too, because the hook lines and the registration lines are both INFO.
**Reason:** owner: every syslog line has a sender and a level, so a per-cause filter row is the wrong place for
them. Choosing a source is choosing the input. Hostname and app are added for others, even if the TARDIS
doesn't use them.

## 2026-12-04 — Event causes: lines that fire the same cause are ANDed; no where rows (config version 7)

**Decision:** an event cause has only lines. Lines that name the same cause must all pass for that cause to
fire, and lines naming different causes fire on their own, in the order their first line appears. The `where.N`
filter rows are gone (a config error points to the converter). For "but not …", use a line with `notPattern`.
To fire one cause in two different ways, use a pattern alternative (`a|b`) or a second cause.
`emitOnChange` now fires for every event. Conversion: config version 7. `scripts/migrate-where.mjs` copies each
where row (`test` becomes `when`) into a line for every cause the section fires, emitOnChange included. A
section with where rows then drops its emitOnChange, since the lines now say when it fires. The editor marks
each line that is ANDed ("AND with line 1: … fires only when all 2 pass"). On the Pi, YouHaveMail is now two
lines firing fx.dematerialize: subject contains "dematerial" AND fromAddress equals the owner.
**Reason:** owner: a filter row is just another test, and it was awkward to have them apart from the lines.
Grouping by cause name needs no extra setting and doesn't depend on line order. No existing event cause had
two lines firing the same name, so no config changes meaning.

## 2026-12-04 — No Mappings tab: a cause shows what it starts

**Decision:** the config editor has no Mappings tab. Beside every emit (a line's `emit`, `emitCause`,
`emitOn…`, `noMatchCause`, or a virtual cause's own name) there is a "starts" row. It shows the effect lists that
name starts as removable chips, plus a dropdown to add one or "nothing (on purpose)" (= `null`). A cause's folded
header lists each name it fires with what it starts ("phone.offHook → phone.inUse"), so the Causes tab reads as a
cause → effect list. The search box finds a cause by those names and lists too. Engine events (sys.startup …) get
the same rows on the Engine tab. An effect list's folded header has its priority as an editable box (the list
moves to its new place in the order) and "started by …". The file format doesn't change: the editor writes the
`[mapping.*]` sections. Renaming an emit or a virtual cause takes its mappings along (unless another cause still
fires the old name). Renaming an effect list updates its mappings, and deleting one removes them. A mapping
whose name nothing fires any more shows in a "starts with no cause" card, where it can be removed. A mapping
belongs to the name, so when two causes fire one name the row says "also fired by …".
**Reason:** owner: the separate page was redundant, and seeing the effects on the folded cause makes the line to
edit easy to find. The names stay because scripts (UNTIL CAUSE, DEACTIVATE_CAUSE … UNTIL CAUSE, EMIT), logic
functions, startsOff, the Control buttons, the REST API and webhooks all use them. Per-mapping priority was
considered and dropped: a second priority is a duplicated effect list.

## 2026-12-05 — A cause's Control button is ticked in its header; no button-only causes needed

A webui_button cause that only fires another cause (webDemat → fx.dematerialize) duplicated what
`controlButton` (2026-11-17) already does on the cause itself. The editor had hidden that setting inside
the folded Filters, so it was not found. Now each cause header has a **button** tick box beside
**active**, and it shows the button's text when ticked. The button's text and heading go in a
"Control-page button" box in the body. The TARDIS config moved its five web… causes onto the virtual
causes they fired: fx.dematerialize, fx.materialize, the new fx.theme, idleHum.start, and the new
phone.callback, which keeps the 30 s cooldown. The `webui_button` type stays for a button that has no
other cause behind it. No config version change.

## 2026-12-05 — Public repository: MIT, one fresh commit, private files left out

The engine is published as `cee` under the MIT license. The public repository starts from one fresh commit
of the code rather than this repository's history, and leaves out CLAUDE.md, reference/ (the 2016 V3 code),
docs/setup-notes.md (the bench build record) and docs/spec.md (v1.0). `scripts/publish-public.mjs` builds the
`public` branch from master without those files, each update one commit on top of the last; pushing it is a
separate step. The package is renamed `cee`; README.md and LICENSE added. Owner's choice.

## 2026-12-05 — Fixes from the code review (ultrareview of the work since 2026-11-25)

All ten findings held up and were fixed:
- **Converter, 6 → 7:**
  - The [engine] keys retired on 2026-12-04 are removed (logFile, logRetentionDays); `bootCompleteEffect = X` becomes a `sys.startup → X` mapping.
  - An event section whose lines fired one cause each on their own (OR before version 7, AND now) keeps the first line, and each further line moves to a copy of the section (`[cause.<name>.or<N>]`), so the OR is kept.
  - A number file watch that was an event input becomes `format = text`.
- **Email converter, 4 → 5:**
  - A section without any address gets no account row.
  - When the inbox was read with another login than mail was sent with, it becomes two accounts, `mail` and `inbox`, each with its own password.
- **install.sh:**
  - `--from-tardis` pins `[plugin.sip] realm = tardis` and `[plugin.syslog] appName = tardis` where the config relied on the old defaults.
  - Re-running the script no longer makes the setup Wi-Fi password file (wifi-setup.ini) readable by the engine's group.
- **Runtime:**
  - A corrupt or non-list POP3 seen file is logged and the inbox starts fresh, and a failing inbox start is caught, instead of crashing the engine.
  - A `format = lines` watch on a file it can see but not read marks the input stale instead of crashing; the poll loop catches anything else.
  - An empty `stateDir` outside systemd uses /var/lib/cee where it exists, never the base folder (which may be a network share).
**Reason:** a crash loop or a silently changed meaning after an upgrade would hit other installs once the code is public.

## 2026-12-05 — Fix: a CONTINUE_PARTIAL list holding several channels could not be preempted

**Found on the Pi:** with the night lights on, the theme button (priority 3) queued instead of taking the
lights from `night.lights` (priority 700). Effects that need one light (the chime, the phone-box scare) worked.
**Cause:** the resource manager's planner chose the partial list as a victim for the first channel, then skipped
it on every later channel without counting those channels as freed (a CONTINUE_PARTIAL victim gives up only the
channels it is asked for), so no plan was found. **Fix:** a partial victim stays a candidate for each channel it
holds that it hasn't yet been asked for. Test: "theme over night lights" in `test/resourceManager.test.js`.

## 2026-12-05 — Logic test `onTime`: on-time added up over a sliding window

**Decision:** a new logic test, `when = onTime` with `onSec` and `windowSec`: in while the input has been
active for `onSec` or more in total within the last `windowSec`, one long run or many short ones. It wakes
exactly when the total crosses `onSec` (both ways), with no polling. **Reason:** the owner wants an email when
the well pump runs more than 30 minutes of any hour. `for` only sees one continuous run, and `count` counts
starts, not minutes. **Live config:** `cause.pumpDuty` (onSec 1800, windowSec 3600, `on = enter`) emits
`pump.overworked` → `pumpOverworked` emails the owner. Also, the pump light now blinks 4 s on / 4 s off.

## 2026-12-05 — `channel = caller`: one effect list for whichever phone called

**Decision:** a sub-effect may name `channel = caller`. It runs on the phone whose call started the effect
list, bound when the list is requested and kept for that run (a restart or a resume keeps it). The phone
travels with the cause: the SIP manager tags dialled and in-call causes with the call's phone, and a
sub-effect passes its phone on with every cause it emits (EMIT, IVR emit, ON_HANGUP …), so chained lists keep
the same caller. Without a phone (a web button, a timer, a cause from a non-phone effect) the list is not
started and `effectList.noCaller` is logged (WARN). `caller` takes the phone's own contest rule (phones are
conduits: the SIP manager decides who holds a call). The loader checks the script as a phone script and needs
at least one phone; `caller` is a reserved channel name; the editor offers it when there is a phone.
**Reason:** the owner wants any phone to get the same treatment: `[cause.phone] phone = *` already heard every
phone, but its effect lists named one phone's channel, so a call from another phone would have been answered
on the wrong line. Copies of every phone effect per phone were the alternative (no engine change); the owner
chose `caller`.
**Live config:** `[cause.phone] phone = *`; phone.menu / materialize / dematerialize / cloister / theme / ivr on
`channel = caller`. Phone to phone: the police box dials 101 (`[cause.phone.toAndroid]`) and the Android
dials 100 (`[cause.phone.toBox]`), each a `SIP_BRIDGE` to the other. The call-back and the phone-box scare
still ring the police box by name. The police box phone was renamed `policeBoxPhone` (from `tardis`) the same day.

## 2026-12-08 — Graphs of data logs on the System page

**Decision:** a `[plugin.file]` **graph row** names a data log (a file in writeDir that `APPEND_FILE` writes, a
line per reading) and which columns are X and Y; with `show` ticked (the default) the System page's **Graphs**
card offers it as a radio button and draws it from the file as it stands (its last `maxLines` lines, default
5000; `GET /api/graphs`, `GET /api/graphs/<row>`). Columns count from 1. `x = 0`: no X column, the lines in
order; a date / time column makes a time axis (a date column followed by a time column,
`{sys.time.date},{sys.time.clock}`, counts as one X); numbers make a number axis. `y = 0`: the last column (a log
of just the value). Lines whose Y is not a number (`unknown` before a probe answers) are skipped and counted.
`separator` = comma / tab / semicolon / space. The card: one graph at a time, a span (1 h … 30 days, or the
whole file) when X is time, a hover readout, and the last readings as a table; it refreshes every minute.
**Reason:** the owner wants graphs of readings such as temperature, set up the way a cause's Control button is
(a tick box), and from what the box already writes as text: nothing is recorded that the owner did not ask
APPEND_FILE to write. A built-in recorder of every input was started first and dropped at the owner's word.
**Live config:** `graph.wellTemp` and `graph.enclosure` on `temperature.csv` (written every 15 minutes by
`log.temperature`: date, time, well, enclosure; x = 1, y = 3 and 4).

## 2026-12-11 — sys.time is read fresh when an effect list starts

**Decision:** the executor's copy of `sys.time.*` (refreshed once per tick, so light formulas don't read the
clock every frame) is also refreshed when a list starts (`EffectExecutor.start`).
**Reason:** at 1 pm on 2026-12-11 the TARDIS chimed 12 times. The cron fired at 13:00:00.006, and the chime's
`LOOP sys.time.hour12` was counted from the copy the last tick had made at 12:59:59.99x while the pump light
was running (between ticks a starting list saw the hour before). The log shows the same at 6 and 7 pm on
2026-12-10 (5 and 6 strokes, with the night lights running). A list started between ticks now reads the clock.

## 2026-12-16 — sys.time is never a stored copy

**Decision:** `sys.time.*` is read from the clock at every use: in expressions (the context's `time` is a
getter, so a kept context reads live too), `LOOP` counts, `WAIT UNTIL`, and `{sys.time.…}` placeholders. The
per-tick copy is gone, and with it the 2026-12-11 refresh-at-start patch.
**Reason:** the owner: an effect may run for any length of time, so a time value must be the time now. The copy
only saved a clock read per expression (about a microsecond, at ~50 frames a second), and it caused the 12
strokes at 1 pm (2026-12-11).
