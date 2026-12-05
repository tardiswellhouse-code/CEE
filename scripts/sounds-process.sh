#!/bin/sh
# Process original sound files for the engine (setup-notes §6C). Runs on the Pi (needs sox).
#
#   sh scripts/sounds-process.sh [SRC_DIR] [OUT_DIR]
#   defaults: ~/tardis/sounds-src  →  ~/tardis/sounds
#
# Per file: 16-bit, gain −6 dB, two 50 Hz high-pass passes (strips sub-bass the exciters can't
# use), normalise to −1 dBFS (setup-notes §6C), then 48 kHz stereo — the ALSA dmix's native
# format, so nothing is resampled or up-mixed at play time (mono is copied to both channels).
# Files are written to a temp name and renamed, so a power cut never leaves a half-written file.
set -eu

SRC="${1:-$HOME/tardis/sounds-src}"
OUT="${2:-$HOME/tardis/sounds}"
mkdir -p "$OUT"

for in in "$SRC"/*.wav "$SRC"/*.WAV; do
  [ -e "$in" ] || continue
  name="$(basename "$in")"
  tmp="$OUT/.$name.tmp.wav"
  sox -q "$in" -b 16 "$tmp" gain -6 highpass 50 highpass 50 norm -1 rate -v 48000 channels 2
  sync "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$OUT/$name"
  printf '%-28s %s\n' "$name" "$(soxi -D "$OUT/$name" | xargs printf '%.2f s')"
done

# Loop-ready versions (decisions.md 2026-11-16) for files played with `PLAY … loop`:
# <name>_loop.wav = processed[X : L−X] + (tail[L−X : L] fading out, mixed with head[0 : X]
# fading in), quarter-sine (equal-power) cross-fade, X = 0.2 s. The loop's end continues straight
# into its start, so `repeat` has no level jump at the seam. Length L − X.
LOOPS="${LOOPS:-tardis_hum.wav}"
for name in $LOOPS; do
  in="$OUT/$name"
  [ -e "$in" ] || { echo "loop: $name not found in $OUT, skipped"; continue; }
  out="$OUT/${name%.wav}_loop.wav"
  work="$(mktemp -d)"
  L=$(soxi -s "$in"); R=$(soxi -r "$in"); X=$((R / 5))
  sox -q "$in" "$work/body.wav" trim ${X}s =$((L - X))s
  sox -q "$in" "$work/tail.wav" trim $((L - X))s fade q 0 ${X}s ${X}s
  sox -q "$in" "$work/head.wav" trim 0 ${X}s fade q ${X}s
  sox -q -m -v 1 "$work/tail.wav" -v 1 "$work/head.wav" "$work/seam.wav"
  sox -q "$work/body.wav" "$work/seam.wav" "$work/loop.wav"
  sync "$work/loop.wav" 2>/dev/null || true
  mv -f "$work/loop.wav" "$out.tmp" && mv -f "$out.tmp" "$out"
  rm -rf "$work"
  printf '%-28s %s (loop, cross-faded %s samples)\n' "$(basename "$out")" "$(soxi -D "$out" | xargs printf '%.2f s')" "$X"
done
