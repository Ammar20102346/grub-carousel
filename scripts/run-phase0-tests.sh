#!/usr/bin/env bash
# Build the pinned GRUB + carousel module and run the Phase 0 QEMU/OVMF tests.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

"$ROOT/scripts/build-grub.sh"
mkdir -p "$ROOT/artifacts/phase0"
exec python3 "$ROOT/harness/test_phase0.py" "$@"
