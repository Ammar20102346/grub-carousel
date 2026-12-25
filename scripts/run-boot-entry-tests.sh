#!/usr/bin/env bash
# Build the test boot-entry payload and run its QEMU + installer-mock tests.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

"$ROOT/scripts/setup-generator.sh"
mkdir -p "$ROOT/artifacts/boot-entry"
exec python3 "$ROOT/harness/test_boot_entry.py" "$@"
