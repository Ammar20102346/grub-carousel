#!/usr/bin/env bash
# Fetch and extract QEMU, OVMF, mtools and their missing shared libraries into
# .tools/ without requiring root. Pinned to the package versions used for the
# Phase 0 spike (Arch Linux packages from 2026-12).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS="$ROOT/.tools"
ROOTFS="$TOOLS/root"
QEMU="$ROOTFS/usr/bin/qemu-system-x86_64"
QEMU_LIB="$ROOTFS/usr/lib"

if [ -x "$QEMU" ] && LD_LIBRARY_PATH="$QEMU_LIB" "$QEMU" --version >/dev/null 2>&1 \
   && [ -f "$ROOTFS/usr/share/edk2/x64/OVMF_CODE.4m.fd" ] \
   && [ -x "$ROOTFS/usr/bin/mformat" ]; then
  echo "[tools] local QEMU/OVMF/mtools already present in $ROOTFS"
  exit 0
fi

mkdir -p "$TOOLS/pkgs" "$ROOTFS"

BASE_EXTRA="https://geo.mirror.pkgbuild.com/extra/os/x86_64"
BASE_CORE="https://geo.mirror.pkgbuild.com/core/os/x86_64"

URLS=(
  "$BASE_EXTRA/qemu-system-x86-11.2.0-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/qemu-common-11.2.0-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/qemu-system-x86-firmware-11.2.0-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/edk2-ovmf-202611-1-any.pkg.tar.zst"
  "$BASE_EXTRA/mtools-1%3A4.0.50-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/seabios-1.17.0-2-any.pkg.tar.zst"
  "$BASE_EXTRA/capstone-5.0.9-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/rdma-core-66.0-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/libslirp-4.9.8-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/vde2-2.3.3-10-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/libxdp-1.6.3-2-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/libcbor-0.14.0-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/ndctl-86-1-x86_64.pkg.tar.zst"
  "$BASE_EXTRA/dtc-1%3A1.8.1-1-x86_64.pkg.tar.zst"
  "$BASE_CORE/libaio-0.3.113-5-x86_64.pkg.tar.zst"
)

for url in "${URLS[@]}"; do
  name="$(basename "$url" | sed 's/%3A/:/g')"
  dest="$TOOLS/pkgs/$name"
  if [ ! -f "$dest" ]; then
    echo "[tools] fetching $name"
    curl -fsSL --retry 3 -o "$dest" "$url"
  fi
  echo "[tools] extracting $name"
  bsdtar -xf "$dest" -C "$ROOTFS"
done

if ! LD_LIBRARY_PATH="$QEMU_LIB" "$QEMU" --version | head -1; then
  echo "[tools] QEMU is still missing shared libraries" >&2
  exit 1
fi
echo "[tools] ready in $ROOTFS"
