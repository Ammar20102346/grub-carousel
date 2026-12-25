#!/usr/bin/env bash
# Run the simplified local-builder acceptance suite (generator additions,
# import/ZIP safety, loopback server security, browser UI, transactional
# installer mocks, QEMU/OVMF boot, and standalone packaging).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

"$ROOT/scripts/setup-generator.sh"
if [ ! -s "$ROOT/artifacts/payload/GRUBX64.EFI" ] || [ ! -s "$ROOT/artifacts/payload/payload.json" ]; then
  "$ROOT/scripts/build-boot-entry.sh"
fi
mkdir -p "$ROOT/artifacts/local-builder"
exec python3 "$ROOT/harness/test_local_builder.py" "$@"
