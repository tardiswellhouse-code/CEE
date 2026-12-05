# Installing CEE (the cause-and-effect engine)

CEE runs on any Linux box with systemd and Node.js 26 (the current LTS): a Raspberry Pi, a mini PC, a
virtual machine. Hardware it doesn't have is simply switched off in the config (`enabled = false`),
and other hardware is added with plugins (docs/plugins.md).

## 1. The folder

Everything for one install lives in one folder, the **base folder** — any name, anywhere the user
who runs the engine can write. This guide uses `~/cee`; the first build (the TARDIS) uses
`/home/doctor/tardis`.

```
~/cee/engine     the engine (this repository)
~/cee/config     plugins.ini, mappings.ini, fan.ini
~/cee/sounds     sound files (PLAY names count from here)
~/cee/plugins    third-party plugins: copy a plugin's folder here
~/cee/web        the look set on /style
~/cee/media      images and videos for the screen plugin
~/cee/out        files written by WRITE_FILE / APPEND_FILE
```

Relative paths in the config count from the base folder (`[engine] baseDir`; empty = the folder that
holds `engine/`). Absolute paths are used as written. Two things are kept **outside** it, because a
base folder is often shared on the network:

- `/etc/cee/secrets.ini` — passwords (mail, SIP, API token); only root and the engine's group can read it.
- `/var/lib/cee` — what the engine writes for itself (mail waiting to be sent, SIP registrations and
  credentials). Set by systemd; `[engine] stateDir` overrides it.

## 2. Install

```sh
sudo apt install nodejs npm sox alsa-utils     # sox / alsa-utils for sound; see setup-notes for the Pi
mkdir -p ~/cee && git clone <this repository> ~/cee/engine
sudo sh ~/cee/engine/scripts/install.sh
```

The script creates the folders, copies the example config if `config/` is empty, makes the secrets
file, writes the `cee` service for your user and folder, and starts it. Options:

| Option | What |
|---|---|
| `--user <name>` | run as another user (default: you) |
| `--base <dir>` | another base folder (the engine must be at `<dir>/engine`) |
| `--sudo-rule` | let that user start / stop / restart the services without a password (needed by `npm run deploy`) |
| `--with-fan` | the `cee-fan` service (Raspberry Pi: a fan on a GPIO pin, uses `vcgencmd`) |
| `--with-netwatch wlan0` | the Wi-Fi watchdog for that interface (NetworkManager) |
| `--with-wifi-setup wlan0` | the setup Wi-Fi: with no known network in range for 2 minutes, the box becomes an access point `<name>-setup` with a page for picking a network (NetworkManager). Set its password in `/etc/cee/wifi-setup.ini` |
| `--from-tardis` | move an install made before the rename (below) |

Running it again is safe: existing folders, config and secrets are kept; only the service files are
rewritten.

## 3. After installing

- Open `http://<box name>.local:<port>/config` (the port is `[plugin.web] listen.<name>.port`, 8080 in the examples) and set the box up:
  its name, which plugins are on, the effects.
- Passwords: `sudo nano /etc/cee/secrets.ini` (sections like `[plugin.email]` with `account.<name>.password = …`, `[plugin.web]` with `adminPassword = …`).
- Wi-Fi on a new site (with `--with-wifi-setup`): power up, wait about 2 minutes, join `<name>-setup` with a
  phone and pick the network on the page that opens (or `http://10.42.0.1/`).
- Logs: `journalctl -u cee -f`. Restart: `sudo systemctl restart cee`.
- A file share is optional; a Samba share of the base folder makes sounds, plugins and config easy to
  reach from a PC (setup-notes §11 has the TARDIS one). Lock it down if your network isn't trusted.

## 4. Deploying from a PC

`npm run deploy` copies the engine over the box's file share and runs `scripts/after-deploy.sh` on it
(npm packages when they changed, then a smoke test). For another box:

```powershell
npm run deploy -- -RemoteHost me@box.local -Share Y:\ -RemoteBase /home/me/cee
```

then `ssh me@box.local sudo systemctl restart cee`.

## 5. Moving an install from before the rename

Until 2026-11-25 the services were `tardis-engine`, `tardis-fan` and `tardis-netwatch`, secrets were in
`/etc/tardis` and state in `/var/lib/tardis`. Running the engine's new code on such a box keeps working
(the old secrets file is still found). To move it over, once:

```sh
sudo sh <base>/engine/scripts/install.sh --from-tardis --sudo-rule [--with-fan] [--with-netwatch wlan0]
```

It stops and removes the old services, moves `/etc/tardis/*` and `/var/lib/tardis`, changes those paths
in the config files (keeping each original as `<file>.bak-pre-cee`), and starts the new services.
