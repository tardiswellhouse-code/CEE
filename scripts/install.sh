#!/bin/sh
# install.sh — set up CEE (the cause-and-effect engine) as a service on any systemd Linux box.
# Run as root from the engine folder, which must sit inside the install folder as <base>/engine:
#
#   sudo sh <base>/engine/scripts/install.sh [options]
#
#   --user <name>            the user the engine runs as (default: whoever ran sudo)
#   --base <dir>             the install folder (default: the folder holding engine/)
#   --with-fan               also the cee-fan service (Raspberry Pi: needs vcgencmd and a fan on a GPIO pin)
#   --with-netwatch <iface>  also the Wi-Fi watchdog for that interface (NetworkManager), e.g. wlan0
#   --with-wifi-setup <iface>  also the setup Wi-Fi: when that interface is on no network for 2 minutes
#                            it becomes an access point "<hostname>-setup" with a page for picking a
#                            network (NetworkManager); its password goes in /etc/cee/wifi-setup.ini
#   --sudo-rule              let <user> start / stop / restart cee and cee-fan without a password
#                            (what the deploy script uses)
#   --from-tardis            move an install made before the rename (decisions.md 2026-11-25):
#                            tardis-* services → cee-*, /etc/tardis → /etc/cee, /var/lib/tardis → /var/lib/cee
#
# Makes: <base>/{config,sounds,plugins,web,media,out} (config from the examples if empty), /etc/cee and
# an empty secrets file only root and <user>'s group can read, the systemd unit(s); then starts them.
# Safe to run again: nothing that exists is overwritten except the generated unit files.
set -eu

die() { echo "install: $*" >&2; exit 1; }
say() { echo "== $*"; }

ENGINE_DIR=$(cd "$(dirname "$0")/.." && pwd)
BASE=$(dirname "$ENGINE_DIR")
USR="${SUDO_USER:-}"
FAN=false; NETWATCH=""; WIFISETUP=""; SUDO_RULE=false; FROM_TARDIS=false

while [ $# -gt 0 ]; do
  case "$1" in
    --user) USR="${2:?--user needs a name}"; shift 2 ;;
    --base) BASE="${2:?--base needs a folder}"; shift 2 ;;
    --with-fan) FAN=true; shift ;;
    --with-netwatch) NETWATCH="${2:?--with-netwatch needs an interface, e.g. wlan0}"; shift 2 ;;
    --with-wifi-setup) WIFISETUP="${2:?--with-wifi-setup needs an interface, e.g. wlan0}"; shift 2 ;;
    --sudo-rule) SUDO_RULE=true; shift ;;
    --from-tardis) FROM_TARDIS=true; shift ;;
    -h|--help) sed -n '2,21p' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

[ "$(id -u)" = 0 ] || die "run it with sudo"
[ -n "$USR" ] || die "say which user runs the engine: --user <name>"
id "$USR" >/dev/null 2>&1 || die "no user '$USR'"
GRP=$(id -gn "$USR")
BASE=$(cd "$BASE" 2>/dev/null && pwd) || die "no folder $BASE"
[ -f "$BASE/engine/src/engine.js" ] || die "$BASE/engine/src/engine.js not found: the engine must be at <base>/engine"
NODE=$(command -v node) || die "node is not installed (Node.js 20 or newer)"
[ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 20 ] || die "Node.js 20 or newer is needed ($("$NODE" -v) found)"
for i in "$NETWATCH" "$WIFISETUP"; do case "$i" in *[!A-Za-z0-9_.-]*) die "bad interface name '$i'" ;; esac; done
if [ -n "$WIFISETUP" ]; then command -v nmcli >/dev/null || die "--with-wifi-setup needs NetworkManager (nmcli)"; fi
as_user() { runuser -u "$USR" -- "$@"; }

if $FROM_TARDIS; then
  say "stopping the old tardis-* services"
  for u in tardis-engine.service tardis-fan.service tardis-netwatch.timer tardis-netwatch.service; do
    systemctl disable --now "$u" 2>/dev/null || true
  done
fi

say "folders in $BASE (owned by $USR)"
for d in config sounds plugins web media out; do
  [ -d "$BASE/$d" ] || install -d -o "$USR" -g "$GRP" -m 0755 "$BASE/$d"
done
if [ ! -f "$BASE/config/plugins.ini" ]; then
  say "config: copying the examples (edit them at /config once it runs)"
  for f in plugins.ini mappings.ini fan.ini; do
    install -o "$USR" -g "$GRP" -m 0644 "$BASE/engine/config/examples/$f" "$BASE/config/$f"
  done
fi

if grep -q '"node_modules/' "$BASE/engine/package-lock.json" && [ ! -d "$BASE/engine/node_modules" ]; then
  say "npm dependencies"
  as_user sh -c "cd '$BASE/engine' && npm ci --omit=dev --no-audit --no-fund"
fi

say "secrets: /etc/cee/secrets.ini (root and group $GRP may read it; never on a share)"
install -d -o root -g "$GRP" -m 0750 /etc/cee
if $FROM_TARDIS && [ -d /etc/tardis ]; then
  for f in /etc/tardis/*; do
    [ -e "$f" ] || continue
    if [ -s "/etc/cee/$(basename "$f")" ]; then echo "   kept /etc/cee/$(basename "$f") (already there); $f left in place"
    else mv "$f" /etc/cee/ && echo "   moved $f"; fi
  done
  rmdir /etc/tardis 2>/dev/null || true
fi
[ -e /etc/cee/secrets.ini ] || install -o root -g "$GRP" -m 0640 /dev/null /etc/cee/secrets.ini
chgrp "$GRP" /etc/cee/secrets.ini && chmod 0640 /etc/cee/secrets.ini   # only this one: wifi-setup.ini stays root's (0600)

if $FROM_TARDIS; then
  if [ -d /var/lib/tardis ] && [ ! -e /var/lib/cee ]; then
    say "state: /var/lib/tardis → /var/lib/cee"
    mv /var/lib/tardis /var/lib/cee
  fi
  say "config: old paths → new (a copy of each changed file is kept as <file>.bak-pre-cee)"
  for f in "$BASE"/config/*.ini; do
    grep -q '/var/lib/tardis\|/run/tardis/\|/etc/tardis/' "$f" || continue
    as_user cp -p "$f" "$f.bak-pre-cee"
    as_user sed -i -e 's|/var/lib/tardis|/var/lib/cee|g' -e 's|/run/tardis/|/run/cee/|g' -e 's|/etc/tardis/|/etc/cee/|g' "$f"
    echo "   $f"
  done
  # Defaults that changed with the rename: the SIP digest realm (the stored phone passwords are hashed with
  # it) and the name syslog lines go out under. Pin the old values where the config relied on the default.
  P="$BASE/config/plugins.ini"
  pin() { # section key value (section and key plain: plugin.sip realm)
    esc=$(printf '%s' "$1" | sed 's/\./\\./g')
    grep -qi "^[[:space:]]*\[$esc\]" "$P" || return 0
    has=$(awk -v s="[$1]" -v k="$2" 'BEGIN { s = tolower(s); k = tolower(k) }
      { l = tolower($0) }
      /^[ \t]*\[/ { ins = (index(l, s) > 0) }
      ins && index(l, k) && l ~ ("^[ \t]*" k "[ \t]*=") { f = 1 }
      END { print f + 0 }' "$P")
    [ "$has" = 1 ] && return 0
    [ -e "$P.bak-pre-cee" ] || as_user cp -p "$P" "$P.bak-pre-cee"
    as_user sed -i "/^[[:space:]]*\[$esc\]/I a $2 = $3   # pinned by install.sh --from-tardis (the default before the rename)" "$P"
    echo "   $P: [$1] $2 = $3"
  }
  if [ -f "$P" ]; then
    pin plugin.sip realm tardis
    pin plugin.syslog appName tardis
  fi
  rm -f /etc/systemd/system/tardis-engine.service /etc/systemd/system/tardis-fan.service \
        /etc/systemd/system/tardis-netwatch.service /etc/systemd/system/tardis-netwatch.timer \
        /usr/local/sbin/tardis-netwatch
  if [ -n "$NETWATCH" ]; then rm -f /etc/NetworkManager/conf.d/tardis-no-acd.conf; fi
fi

unit() { # template → /etc/systemd/system/<name>; $2 = the interface for @IFACE@
  sed -e "s|@USER@|$USR|g" -e "s|@BASE@|$BASE|g" -e "s|@NODE@|$NODE|g" -e "s|@IFACE@|${2:-}|g" \
    "$BASE/engine/systemd/$1" > "/etc/systemd/system/$1"
  chmod 0644 "/etc/systemd/system/$1"
  echo "   /etc/systemd/system/$1"
}
say "services"
unit cee.service
if $FAN; then unit cee-fan.service; fi
if [ -n "$NETWATCH" ]; then
  unit cee-netwatch.service "$NETWATCH"
  unit cee-netwatch.timer "$NETWATCH"
  install -m 0755 "$BASE/engine/scripts/netwatch.sh" /usr/local/sbin/cee-netwatch
  if [ -d /etc/NetworkManager/conf.d ]; then
    install -m 0644 "$BASE/engine/systemd/NetworkManager-no-acd.conf" /etc/NetworkManager/conf.d/cee-no-acd.conf
  fi
fi
if [ -n "$WIFISETUP" ]; then
  # Runs as root, so it is copied out of the (network-shared) engine folder, like the watchdog.
  install -d -m 0755 /usr/local/lib/cee
  install -m 0644 "$BASE/engine/scripts/wifi-setup.mjs" /usr/local/lib/cee/wifi-setup.mjs
  unit cee-wifisetup.service "$WIFISETUP"
  install -d -m 0755 /etc/NetworkManager/dnsmasq-shared.d
  install -m 0644 "$BASE/engine/systemd/dnsmasq-cee-setup.conf" /etc/NetworkManager/dnsmasq-shared.d/cee-setup.conf
  if [ ! -e /etc/cee/wifi-setup.ini ]; then
    printf '# The setup Wi-Fi (cee-wifisetup). password: 8-63 characters; empty = an open setup Wi-Fi.\n[hotspot]\npassword =\n' > /etc/cee/wifi-setup.ini
  fi
  chown root:root /etc/cee/wifi-setup.ini && chmod 0600 /etc/cee/wifi-setup.ini
  if ! grep -q '^password *= *[^ ]' /etc/cee/wifi-setup.ini; then
    echo "   NOTE: the setup Wi-Fi is open until you set a password: sudo nano /etc/cee/wifi-setup.ini"
  fi
fi

if $SUDO_RULE; then
  say "sudo rule: $USR may start / stop / restart cee and cee-fan"
  SYSTEMCTL=$(command -v systemctl)
  tmp=$(mktemp)
  {
    echo "# Written by CEE scripts/install.sh: lets $USR (and the deploy script) control the engine's services."
    for a in start stop restart; do for s in cee cee-fan; do
      echo "$USR ALL=(root) NOPASSWD: $SYSTEMCTL $a $s"
    done; done
  } > "$tmp"
  visudo -cf "$tmp" >/dev/null || { rm -f "$tmp"; die "the sudo rule did not check out; nothing changed"; }
  install -m 0440 "$tmp" /etc/sudoers.d/cee
  rm -f "$tmp"
fi

systemctl daemon-reload
if $FAN; then systemctl enable --now cee-fan.service; fi
if [ -n "$NETWATCH" ]; then systemctl enable --now cee-netwatch.timer; fi
if [ -n "$WIFISETUP" ]; then systemctl enable cee-wifisetup.service; systemctl restart cee-wifisetup.service; fi
systemctl enable cee.service
systemctl restart cee.service
sleep 3
systemctl is-active --quiet cee.service || die "cee did not start: journalctl -u cee -n 50"
say "cee is running. Logs: journalctl -u cee -f   Pages: http://$(hostname).local:<port>/ ([plugin.web] listen.<name>.port)"
