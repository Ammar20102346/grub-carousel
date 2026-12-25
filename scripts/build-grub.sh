#!/usr/bin/env bash
# Build pinned GRUB 2.14 (x86_64-efi) and the carousel module against it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/third_party/grub-2.14"
TARBALL="$ROOT/third_party/grub-2.14.tar.xz"
BUILD="$ROOT/build/grub-2.14"
OUT="$ROOT/artifacts/grub"
JOBS="${JOBS:-$(nproc)}"

mkdir -p "$ROOT/third_party" "$ROOT/build" "$OUT"

if [ ! -x "$BUILD/grub-mkimage" ]; then
  if [ ! -d "$SRC" ]; then
    echo "[build] verifying and extracting GRUB 2.14 source"
    (cd "$ROOT/third_party" && sha256sum -c grub-2.14.tar.xz.sha256)
    tar -xf "$TARBALL" -C "$ROOT/third_party"
    # Keep generated autotools files newer than their inputs so the tarball
    # build never tries to invoke a specific automake version.
    touch "$SRC/grub-core/Makefile.core.def"
    sleep 0.05
    touch "$SRC/grub-core/Makefile.core.am"
    sleep 0.05
    touch "$SRC/grub-core/Makefile.in"
  fi

  echo "[build] configuring GRUB 2.14 (x86_64-efi)"
  mkdir -p "$BUILD"
  (
    cd "$BUILD"
    "$SRC/configure" \
      --target=x86_64 --with-platform=efi \
      --prefix="$ROOT/artifacts/grub-install" \
      --disable-werror \
      --disable-grub-mkfont \
      --disable-grub-themes \
      --disable-grub-emu-sdl \
      --disable-grub-emu-sdl2 \
      --disable-efiemu
    make -j"$JOBS"
  ) > "$ROOT/build/configure-and-make.log" 2>&1 || {
    tail -60 "$ROOT/build/configure-and-make.log"
    exit 1
  }
fi

[ -d "$SRC" ] || { echo "missing $SRC"; exit 1; }

echo "[build] compiling carousel module against pinned tree"
cp "$ROOT/src/grub/carousel.c" "$SRC/grub-core/commands/carousel.c"

cd "$BUILD/grub-core"
rm -f carousel.module carousel_standalone.o carousel.mod
make -s -f Makefile -f "$ROOT/scripts/grub-module.mk" carousel-module

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Extend the build-tree symbol/dependency database with our module so the
# generated .moddeps section matches GRUB's normal module dependency output.
cp syminfo.lst "$WORK/syminfo.lst"
sh gensyminfo.sh carousel.module >> "$WORK/syminfo.lst"
sort "$WORK/syminfo.lst" | awk -f "$SRC/grub-core/genmoddep.awk" > "$WORK/moddep.lst"

DEPS="$(grep '^carousel:' "$WORK/moddep.lst" || true)"
if [ -z "$DEPS" ]; then
  echo "[build] failed to compute module dependencies" >&2
  exit 1
fi

TARGET_OBJ2ELF= sh genmod.sh "$WORK/moddep.lst" carousel.module debug "$OUT/carousel.mod"
cp "$OUT/carousel.mod" "$BUILD/grub-core/carousel.mod"

echo "[build] $DEPS"
echo "[build] module: $OUT/carousel.mod ($(stat -c%s "$OUT/carousel.mod") bytes)"
echo "[build] GRUB build dir: $BUILD"
