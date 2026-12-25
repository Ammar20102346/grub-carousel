#!/usr/bin/env bash
# Provision the pinned Playwright + Chromium headless shell under .tools/
# without requiring root. Re-running is a no-op when everything is present.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS="$ROOT/.tools"
GEN_TOOLS="$TOOLS/generator"
BROWSERS="$TOOLS/ms-playwright"

have_playwright() {
  [ -d "$GEN_TOOLS/node_modules/playwright" ] || return 1
  compgen -G "$BROWSERS/chromium_headless_shell-*/INSTALLATION_COMPLETE" >/dev/null
}

if have_playwright; then
  echo "[generator] Playwright/Chromium headless shell already provisioned in $TOOLS"
  exit 0
fi

command -v node >/dev/null || { echo "[generator] node is required (>= 20)" >&2; exit 1; }
command -v npm >/dev/null || { echo "[generator] npm is required" >&2; exit 1; }

mkdir -p "$GEN_TOOLS" "$BROWSERS"
cp "$ROOT/generator/package.json" "$ROOT/generator/package-lock.json" "$GEN_TOOLS/"

if [ ! -d "$GEN_TOOLS/node_modules/playwright" ]; then
  echo "[generator] installing pinned playwright package"
  (cd "$ROOT" && npm --prefix "$GEN_TOOLS" ci --no-audit --no-fund)
fi

if ! compgen -G "$BROWSERS/chromium_headless_shell-*/INSTALLATION_COMPLETE" >/dev/null; then
  echo "[generator] downloading pinned Chromium headless shell"
  PLAYWRIGHT_BROWSERS_PATH="$BROWSERS" \
    "$GEN_TOOLS/node_modules/.bin/playwright" install --only-shell chromium --no-progress
fi

echo "[generator] ready in $TOOLS"
