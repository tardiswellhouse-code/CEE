#!/bin/sh
# cee-netwatch — brings the uplink (Wi-Fi) back when it has silently died.
# Run once a minute by cee-netwatch.timer, as root, from /usr/local/sbin (never from the
# Samba-shared engine folder: a root script must not be writable over the network).
#
# Healthy = the interface has an IPv4 address and its default gateway answers ping or ARP.
# 3 bad checks in a row (about 3 minutes) → reconnect the connection, again every 3 more; every
# 10 → also restart NetworkManager. The engine and the phone keep working throughout; only remote access is lost.
# Why: 2026-11-24 a false address-conflict (NetworkManager ACD) removed the Pi's address at a
# DHCP renewal while Wi-Fi stayed associated, and the Pi was unreachable until power-cycled.
set -u

IFACE="${NETWATCH_IFACE:-wlan0}"
STATE=/run/cee-netwatch
mkdir -p "$STATE"
log() { logger -t cee-netwatch "$*"; }

healthy() {
  ip -4 -o addr show dev "$IFACE" | grep -q ' inet ' || return 1
  gw=$(ip -4 route show default dev "$IFACE" | awk '{print $3; exit}')
  [ -n "$gw" ] || return 1
  ping -c 2 -W 2 -I "$IFACE" "$gw" >/dev/null 2>&1 && return 0
  arping -c 2 -w 4 -I "$IFACE" "$gw" >/dev/null 2>&1 # some routers ignore ping
}

# Remember the connection while it is up, so it can be brought back after it has gone.
conn=$(nmcli -g GENERAL.CONNECTION device show "$IFACE" 2>/dev/null)
# The setup Wi-Fi (scripts/wifi-setup.mjs) has no gateway by design, and is not one to bring back.
# While that service runs it also owns an interface that is on no network at all (it brings the known
# networks back itself, or offers the setup Wi-Fi); reconnecting here would cut the setup Wi-Fi off
# while it starts (2026-11-26). This watchdog keeps the case it was made for: on a network, but dead.
if [ "$conn" = cee-setup ]; then echo 0 > "$STATE/count"; exit 0; fi
if [ -z "$conn" ] && systemctl is-active --quiet cee-wifisetup.service; then echo 0 > "$STATE/count"; exit 0; fi
[ -n "$conn" ] && printf '%s\n' "$conn" > "$STATE/connection"

count=$(cat "$STATE/count" 2>/dev/null || echo 0)
if healthy; then
  [ "$count" -ge 3 ] && log "$IFACE recovered after $count bad checks"
  echo 0 > "$STATE/count"
  exit 0
fi

count=$((count + 1))
echo "$count" > "$STATE/count"
log "$IFACE unhealthy ($count): $(ip -4 -o addr show dev "$IFACE" | awk '{print $4}' | head -1)"
[ "$count" -lt 3 ] && exit 0
[ $((count % 3)) -eq 0 ] || [ $((count % 10)) -eq 0 ] || exit 0 # give a reconnect time to finish

if [ $((count % 10)) -eq 0 ]; then
  log "restarting NetworkManager"
  systemctl restart NetworkManager
  sleep 15
fi
last=$(cat "$STATE/connection" 2>/dev/null)
if [ -n "$last" ]; then
  log "reconnecting '$last'"
  nmcli connection up "$last" ifname "$IFACE" >/dev/null 2>&1 || log "reconnect failed"
else
  log "reconnecting $IFACE"
  nmcli device connect "$IFACE" >/dev/null 2>&1 || log "reconnect failed"
fi
