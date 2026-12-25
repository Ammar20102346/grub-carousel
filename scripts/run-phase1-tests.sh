#!/usr/bin/env bash
# Provision the pinned generator tools if needed, build the GRUB module if
# missing, and run the Phase 1 generator + QEMU/OVMF acceptance suite.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

"$ROOT/scripts/setup-generator.sh"
if [ ! -f "$ROOT/artifacts/grub/carousel.mod" ]; then
  "$ROOT/scripts/build-grub.sh"
fi
mkdir -p "$ROOT/artifacts/phase1"
exec python3 "$ROOT/harness/test_phase1.py" "$@"
