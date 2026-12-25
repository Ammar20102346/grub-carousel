#!/usr/bin/env bash
# carousel-gen: render arbitrary HTML/CSS pages into GRUB carousel cards.
# Usage:
#   scripts/carousel-gen.sh shot page.html --size 2560x1440 --out card.png
#   scripts/carousel-gen.sh bundle --config generator/examples/cards.json --out artifacts/bundle
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS="$ROOT/.tools"

if [ ! -d "$TOOLS/generator/node_modules/playwright" ] \
   || ! compgen -G "$TOOLS/ms-playwright/chromium_headless_shell-*/INSTALLATION_COMPLETE" >/dev/null; then
  "$ROOT/scripts/setup-generator.sh"
fi

export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$TOOLS/ms-playwright}"
exec node "$ROOT/generator/cli.mjs" "$@"
