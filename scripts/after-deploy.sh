#!/bin/sh
# Runs ON THE TARGET after scripts/deploy.ps1 has copied the source to <base>/engine.
# Installs npm dependencies only when package-lock.json changed, then runs a smoke test.
set -eu

ENGINE_DIR="${ENGINE_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "$ENGINE_DIR"

echo "== node $(node -v), npm $(npm -v)"

want="$(sha256sum package-lock.json | cut -d' ' -f1)"
have="$(cat .deployed-lock.sha256 2>/dev/null || true)"
# node_modules only exists when the lockfile lists packages, so only then is its absence an error.
missing_modules=false
if grep -q '"node_modules/' package-lock.json && [ ! -d node_modules ]; then
  missing_modules=true
fi
if [ "$want" != "$have" ] || [ "$missing_modules" = true ]; then
  echo "== package-lock.json changed: npm ci"
  npm ci --omit=dev --no-audit --no-fund
  echo "$want" > .deployed-lock.sha256
else
  echo "== dependencies unchanged: skipping npm ci"
fi

echo "== smoke test"
node src/engine.js --once --config config/examples --secrets /dev/null # the example needs no secrets
echo "== deploy OK"
