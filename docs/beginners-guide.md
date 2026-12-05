# A Beginner's Guide to CEE

*Last checked against the engine: 2026-12-05.*

## What this is

CEE turns a Raspberry Pi into the brain of your prop: it blinks the top light, switches the interior light, plays sounds, and answers buttons, switches and even a phone. You don't write a program. You fill in a few settings files that say **when this happens, do that**. The examples here come from the TARDIS police box CEE was first built for.

Everything the engine does comes down to four ideas:

| Idea | In plain words | Example |
| --- | --- | --- |
| **Cause** | Something that happens | A button on the web page is pressed; a switch is flipped |
| **Effect list** | What the box does about it | Blink the top light and play the engine hum |
| **Mapping** | Which cause starts which effect list | The "Blink" button starts the blink effect list (the Config page shows it as "starts" beside the cause) |
| **Channel** | One thing the engine controls | The top light, the interior light, the speaker |

![A cause starts an effect list; its sub-effects drive the channels](images/cause-to-channels.svg)

An effect list is made of one or more **sub-effects**: one small script per channel. A blinking light is literally "on for half a second, off for half a second, repeat".

What you can build with this guide:

- A **top light** that blinks, started and stopped from a web page on your phone or computer
- A **switch** that makes it blink faster
- The **TARDIS sound** playing while it blinks
- An **interior light** you turn on and off from the web page

The same engine also does fading lights, hourly chimes, temperature alarms, email, and a real telephone in the box. Those come after the basics; see Next steps at the end.

## What you need

A Raspberry Pi, a sound board, a way to switch your lamps, and a speaker. The Pi's pins put out only a tiny 3.3 V signal, so they **never** power a lamp directly: a relay or MOSFET module does the heavy lifting.

| Part | What to get | Why |
| --- | --- | --- |
| Raspberry Pi | Pi 3 B/B+, or Pi Zero 2 W | The Pi 3 has Ethernet built in; the Zero 2 W is smaller and cheaper |
| Ethernet (Zero only) | An Ethernet HAT or USB Ethernet adapter | Optional; Wi-Fi works for everything in this guide |
| SD card | 16 GB or larger, "A1" rated (e.g. SanDisk) | A1 cards keep sound playback smooth |
| Power | The official Pi power supply | Weak supplies cause random restarts |
| Sound board | Waveshare WM8960 Audio HAT | What this guide's settings are written for |
| Speaker | A small 4–8 Ω speaker, or an amplifier from the HAT's headphone jack | |
| Light switching | A 2-channel relay module that works at 3.3 V, or a logic-level MOSFET module for 12 V LEDs | One channel per light: top and interior |
| Lamps | Whatever your box uses: 12 V LED bulb, LED strip, mains lamp | Mains wiring: have someone qualified do that side |
| Switch | Any on/off toggle switch | For the fast-blink tutorial |
| Jumper wires | Female-to-female "Dupont" wires | To reach the Pi's pins |

If your sound HAT covers the Pi's pins, use a **stacking header** (a taller pin header) so you can still plug wires in.

## Installing the software

About an hour, most of it waiting. You type commands into the Pi from your computer over the network; copy and paste each grey box exactly.

### 1. Put Raspberry Pi OS on the SD card

1. On your computer, install **Raspberry Pi Imager** from raspberrypi.com and start it.
2. Choose your Pi model, then *Raspberry Pi OS (other)* → **Raspberry Pi OS Lite (64-bit)**, then your SD card.
3. When it offers to customise settings, say yes and set:
    - Hostname: `tardis`
    - Username: `doctor`, with a password you'll remember (the engine's settings expect this name)
    - Your Wi-Fi name, password and country
    - Time zone: yours (the chimes and time-of-day rules use it)
    - Services: **Enable SSH**, with password authentication
4. Write the card, put it in the Pi, connect the sound HAT, and power up. Give it two minutes the first time.

### 2. Connect to the Pi

On Windows open **PowerShell**; on a Mac open **Terminal**. Type:

```
ssh doctor@tardis.local
```

Answer `yes` to the question about the key, then type your password (nothing shows while you type; that's normal). You now have a `doctor@tardis:~ $` prompt: everything below is typed there.

### 3. Update the Pi

```
sudo apt update && sudo apt full-upgrade -y
```

### 4. Turn on the sound HAT

Open the Pi's boot settings:

```
sudo nano /boot/firmware/config.txt
```

At the very bottom, add this line, then press **Ctrl+O**, **Enter**, **Ctrl+X** to save and leave:

```
dtoverlay=wm8960-soundcard
```

Restart, wait a minute, connect again (`ssh doctor@tardis.local`) and check the card is there:

```
sudo reboot
aplay -l
```

You should see a line with `wm8960soundcard`.

### 5. Install Node.js and the helper programs

The engine is written in Node.js. These commands add it, plus `sox` (plays sounds), `gpiod` (reads switches and drives the pins) and `espeak-ng` (a speaking voice, used later):

```
curl -fsSL https://deb.nodesource.com/setup_26.x -o /tmp/ns.sh
sudo bash /tmp/ns.sh
sudo apt install -y nodejs sox gpiod espeak-ng
node -v
```

The last line should print a version starting with `v26`.

### 6. Install the engine

Make the folders the engine uses:

```
mkdir -p ~/tardis/config ~/tardis/sounds
```

Then download the engine into `~/tardis/engine` from [github.com/tardiswellhouse-code/CEE](https://github.com/tardiswellhouse-code/CEE) and install its parts:

```
sudo apt install -y git
git clone https://github.com/tardiswellhouse-code/CEE.git ~/tardis/engine
cd ~/tardis/engine
npm ci --omit=dev
node src/engine.js --once --config config/examples --secrets /dev/null
```

The last command is a quick self-test with the built-in example: it should end with `engine.shutdown`. If it does, the software is installed. Next you wire up a light and tell the engine about it.

## Wiring a light and a switch

Six short wires from the Pi: two lights through a relay module, one switch, and power for the relay. **Unplug the Pi before you wire anything.**

The Pi's pins have two numbers: the **GPIO number** the software uses, and the **pin number**, its position on the header (pin 1 is the corner nearest the SD card, marked with a square pad). This guide always gives both.

| Connect | GPIO | Pin | To |
| --- | --- | --- | --- |
| Top light | GPIO 17 | 11 | Relay module **IN1** |
| Interior light | GPIO 27 | 13 | Relay module **IN2** |
| Speed switch | GPIO 22 | 15 | One side of the switch |
| Ground | GND | 14 | The other side of the switch |
| Relay power | 5V and GND | 2 and 6 | Relay module **VCC** and **GND** |

![Six wires connect the Pi to the relay module and the switch](images/wiring.svg)

The relay's other side (COM and NO) is an ordinary switch in your lamp's own circuit: the lamp's power goes into COM and out of NO to the lamp.

Two things that catch people out:

- **Many cheap relay modules are "active low"**: they click on when the pin goes *low*. If your light is on when it should be off, add `pin.17.activeState = LOW` (and the same for pin 27) in the settings below.
- **Leave GPIO 2, 3, 4 and 18–21 alone.** The sound HAT uses them, and GPIO 4 is kept for a thermometer.

## Tutorial 1: the blinking top light

By the end you have a **Blink the top light** button on a web page, and a **Stop** button next to it while it runs. The engine reads two settings files in `~/tardis/config`: `plugins.ini` says what hardware you have, `mappings.ini` says what to do.

### Tell the engine about your hardware

```
nano ~/tardis/config/plugins.ini
```

Type or paste this, then save (**Ctrl+O**, **Enter**, **Ctrl+X**). Everything after a `#` is a note for you; the engine ignores it.

```
[config]
version = 7                  # the settings format: leave it as it is

[engine]
name = My TARDIS             # shown at the top of the web page

[plugin.gpio]                # the Pi's pins
enabled = true
pin.17.role  = output        # GPIO 17 (pin 11) switches a light
pin.17.name  = topLight
pin.17.label = Top light
pin.27.role  = output        # GPIO 27 (pin 13)
pin.27.name  = interiorLight
pin.27.label = Interior light
pin.22.role        = input   # GPIO 22 (pin 15) reads the switch
pin.22.name        = speedSwitch
pin.22.bias        = PULL_UP # the switch connects the pin to ground
pin.22.activeState = LOW     # so "closed" reads as low
pin.22.debounceMs  = 20      # ignore contact bounce

[plugin.alsa]                # the sound HAT
enabled = true
sound.audio.device = dmix:CARD=wm8960soundcard,DEV=0   # the channel "audio"; several sounds can play at once

[plugin.web]                 # the web page
enabled = true
listen.lan.address = wlan0   # on the Wi-Fi (eth0 for Ethernet)
listen.lan.port    = 8080
```

You've now made three **channels** (`topLight`, `interiorLight` and `audio`, the speaker) and one **input** (`speedSwitch`).

### Say what to do

```
nano ~/tardis/config/mappings.ini
```

```
[config]
version = 7

# The button on the web page (a cause)
[cause.blinkButton]
type        = webui_button
displayName = Blink the top light
group       = Lights
emitCause   = blink.start

# What blinking means (an effect list)
[effectlist.blink]
priority = 10
[subeffect]
channel   = topLight
script    = 1 FOR 0.5 ; 0 FOR 0.5
terminate = LOOP 0
[end.effectlist.blink]

# Connect them (a mapping)
[mapping.blink]
cause      = blink.start
effectList = blink
```

Reading the effect list line by line:

- `channel = topLight`: this sub-effect drives the top light.
- `script = 1 FOR 0.5 ; 0 FOR 0.5`: on (`1`) for half a second, then off (`0`) for half a second. Steps are separated by `;`.
- `terminate = LOOP 0`: repeat the script; `0` means for ever, until someone presses Stop.
- `priority = 10`: lower numbers are more important. It matters in Tutorial 2.

Want a slower blink? Change both `0.5`s to `1`. A quick flash? `1 FOR 0.1 ; 0 FOR 0.9`.

### Start the engine

This sets the engine up as a service called cee, so it starts by itself every time the Pi powers up. It also makes the passwords file, /etc/cee/secrets.ini. Your two settings files are already there, so it leaves them as they are:

```
sudo sh ~/tardis/engine/scripts/install.sh
```

On your phone or computer (same Wi-Fi), open **http://tardis.local:8080**. Press **Blink the top light**. The relay clicks and the light blinks; **Stop** ends it.

**Every time you change a settings file**, restart the engine so it reads the new version:

```
sudo systemctl restart cee
```

## Tutorial 2: a switch for fast blinking

Flip the switch on and the top light blinks fast; flip it off and it goes back to the normal blink. The trick is **priority**: the fast blink is more important than the normal one, so it takes the light over, and the normal blink waits its turn and comes back by itself.

Add these to the **end** of `mappings.ini`, and make one change to the blink list from Tutorial 1.

### 1. Let the normal blink come back after an interruption

In `[effectlist.blink]`, add one line under `priority = 10`:

```
[effectlist.blink]
priority         = 10
preemptionPolicy = RESTART_WHEN_CLEAR   # step aside, then start again
```

### 2. Turn the switch into causes

```
# The switch: closed = fast, open = normal
[cause.speedSwitch]
type        = logic
input       = gpio.speedSwitch
line.0.when = rises          # the switch closes
line.0.emit = blink.fast
line.1.when = falls          # the switch opens
line.1.emit = blink.normal
```

An input becomes causes through **lines**. Each line has a test and the cause it fires: `rises` means the switch has just become *active* (closed), so the engine fires `blink.fast`; `falls` means it has just opened, so it fires `blink.normal`.

### 3. The fast blink, and stopping it

```
# Fast blink: priority 5 beats the normal blink's 10
[effectlist.blinkFast]
priority = 5
[subeffect]
channel   = topLight
script    = 1 FOR 0.2 ; 0 FOR 0.2
terminate = LOOP 0
[end.effectlist.blinkFast]

[mapping.blinkFast]
cause      = blink.fast
effectList = blinkFast

# Switch off: stop the fast blink
[effectlist.stopFast]
priority = 10
[subeffect]
channel   = logic
script    = CANCEL_EFFECT blinkFast
terminate = UNTIL channel.self
[end.effectlist.stopFast]

[mapping.stopFast]
cause      = blink.normal
effectList = stopFast
```

The `logic` channel is for steps that control the engine rather than a light. `CANCEL_EFFECT blinkFast` stops the fast blink; `UNTIL channel.self` means "this sub-effect is done when its script is".

Restart the engine (`sudo systemctl restart cee`). Start the normal blink from the web page, then flip the switch on and off. If the switch was already on when you start, it simply blinks fast until you flip it off.

## Tutorial 3: a sound while it blinks

One more sub-effect in the blink list plays a sound, on repeat, for as long as the light blinks. Pressing Stop ends both.

### 1. Put a sound on the Pi

The engine plays **WAV** files from `~/tardis/sounds`. Best: 48 kHz, 16-bit, stereo (other WAVs work too). From your computer, not the Pi, copy one over; here it's called `hum.wav`:

```
scp hum.wav doctor@tardis.local:tardis/sounds/
```

(Run that in PowerShell or Terminal in the folder where the file is.)

### 2. Add the sound to the blink list

In `mappings.ini`, add the second `[subeffect]` to the blink list, so it reads:

```
[effectlist.blink]
priority         = 10
preemptionPolicy = RESTART_WHEN_CLEAR
[subeffect]
channel   = topLight
script    = 1 FOR 0.5 ; 0 FOR 0.5
terminate = LOOP 0
[subeffect]
channel   = audio
script    = PLAY hum.wav loop
terminate = UNTIL channel.self
[end.effectlist.blink]
```

- `PLAY hum.wav loop`: play the file over and over without a gap.
- Too loud? `PLAY hum.wav gain=-10 loop` plays it 10 dB quieter.
- Want it once, not on repeat? Leave out `loop`.

Restart the engine and press the button: light and sound start together.

**Worth knowing:** when the switch from Tutorial 2 takes over, the *whole* normal blink list steps aside, sound included, and it starts again when you flip back. To hear it during the fast blink too, copy this same `[subeffect]` into the fast blink list.

## Tutorial 4: an interior light that stays on

A button turns the interior light on, and the Stop button beside it turns it off. The new idea is `UNTIL CANCELLED`: when the script ends, the light *stays* where it is until someone stops the list.

Add to the end of `mappings.ini`:

```
[cause.interiorButton]
type        = webui_button
displayName = Interior light
group       = Lights
emitCause   = interior.on

[effectlist.interior]
priority = 10
[subeffect]
channel   = interiorLight
script    = 1 FOR 0.1
terminate = UNTIL CANCELLED
[end.effectlist.interior]

[mapping.interior]
cause      = interior.on
effectList = interior
```

Restart the engine. **Interior light** switches it on; **Stop** switches it off. When the engine shuts down or restarts, every light goes off by itself, so nothing is left burning by accident.

## Next steps

You've used every basic idea: channels, causes, effect lists, mappings, priority. Everything else is more of the same:

- **Fading lights** instead of on/off: set a pin's `role = pwm`, and a script can be a formula of time `t`, such as `0.5*(1 - Math.cos(2*Math.PI*t/1.7)) FOR 3.4` for two smooth pulses.
- **Chimes on the hour**: a cause of `type = cron` fires at set times.
- **Your phone**: an old telephone on a Grandstream HT801 adapter rings, answers, plays sounds and reacts to the digits you dial.
- **Motion and temperature**: a PIR sensor or DS18B20 thermometer becomes causes the same way the switch did.
- **The Config page**: once you set an admin password (`sudo nano /etc/cee/secrets.ini`, then a `[plugin.web]` line and `adminPassword = …` under it), `http://tardis.local:8080/config` edits all of these settings in your browser, with a Help button for every script. Each cause shows the effect lists it starts, and its **button** tick box puts it on the Control page.

Center-console builders: every button, switch and lamp on a console is just more inputs and channels; the same tutorials apply.

The full reference is in the other documents here: [the specification](spec-v2.md), [script commands](scripting.md) and [installing on any Linux box](install.md).

## When something goes wrong

The engine tells you what's wrong in plain words; you just need to know where to look.

- **The System page** (`http://tardis.local:8080/diagnostic`) shows every input live (flip the switch and watch it change), which effect lists are running and on which channels, and the engine's log at the bottom. **The Test page** fires any cause by hand.
- **If the web page won't open at all**, the engine probably refused your settings. This shows its last 30 lines, including the file and line number of the mistake:

```
journalctl -u cee -n 30
```

| What you see | Likely cause | Fix |
| --- | --- | --- |
| `config.error` with a file and line | A typo in a settings file | Fix that line; restart |
| `unknown key` | A misspelled setting name | The message suggests the right spelling |
| `GPIO 18 is reserved` | That pin belongs to the sound HAT | Use another pin (17, 22, 23, 24, 27 are free) |
| Light on when it should be off | An "active low" relay module | Add `pin.17.activeState = LOW` |
| Switch works backwards | Wired the other way | Swap `activeState` between `LOW` and `HIGH` |
| Button does nothing; log says `cause.unmapped` | The names in the cause and mapping differ | Make `emitCause` and the mapping's `cause` identical |
| No sound | Wrong file name, or not a WAV | Check the name (capitals matter) and that `aplay -l` lists the card |
| Page doesn't open on Ethernet | The web page listens on Wi-Fi only | Set `listen.lan.address = eth0` in `[plugin.web]` |

Names are case-sensitive everywhere: `topLight` and `toplight` are different channels.
