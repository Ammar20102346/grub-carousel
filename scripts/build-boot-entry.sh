#!/usr/bin/env bash
# Build the versioned, unsigned, ready-to-sign GRUB Carousel EFI payload from
# the pinned GRUB 2.14 tree (release pipeline; end users never run this):
#
#   artifacts/payload/GRUBX64.EFI    standalone GRUB EFI with the carousel module
#   artifacts/payload/payload.json   version, pinned build info, SHA-256
#   artifacts/payload/patches/       exact patches applied for this build
#
# It then compiles boot-entry/sample-project.json through the normal project
# compiler into artifacts/boot/EFI/Carousel/ (the demo/sample payload used by
# the QEMU tests and documentation). The local browser app only ever copies and
# configures the prebuilt GRUBX64.EFI; it never builds GRUB.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/boot-entry"
BUILD="$ROOT/build/grub-2.14"
OUT="$ROOT/artifacts/payload"
PAYLOAD_EFI="$OUT/GRUBX64.EFI"
SAMPLE_OUT="$ROOT/artifacts/boot/EFI/Carousel"
VERSION="$(cat "$ROOT/VERSION" 2>/dev/null || echo 0.0.0)"
GRUB_TARBALL_SHA="bc8d3c73535b8838d8c8e2654d73edc4e6ae8c8acdb45d5df5dc9a1547446d43"

if [ ! -x "$BUILD/grub-mkstandalone" ] || [ ! -f "$BUILD/grub-core/carousel.mod" ]; then
  "$ROOT/scripts/build-grub.sh"
fi

rm -rf "$OUT"
mkdir -p "$OUT/patches"

# Modules needed by the launcher, carousel, PNG cards, video, and the generated
# OS target entries. grub-mkstandalone adds dependencies from moddep.lst.
# Load only efi_gop for video (not all_video): on QEMU's stdvga, all_video
# would pull in video_bochs and bypass UEFI GOP, which both misrepresents the
# real hardware path and corrupts mode restore on Esc. Real UEFI firmware is
# driven by efi_gop.
MODULES="normal configfile part_gpt part_msdos fat ntfs ext2 search search_fs_file search_fs_uuid search_label chain boot halt reboot efifwsetup test echo sleep png bitmap efi_gop carousel terminal extcmd gettext"

# GRUB enables its lockdown/shim_lock verifiers whenever UEFI Secure Boot is
# on. Booted directly from a signed image (no shim), those verifiers refuse to
# chainload OS loaders and would also refuse any file-backed modules. This
# standalone boot-entry payload is signed with the firmware db key by the
# installer and is meant to chainload already-signed OS images (UKI /
# bootmgfw), which firmware still verifies during LoadImage. Build only this
# standalone image with the lockdown registration compiled out, then restore
# the pinned tree immediately.
#
# efi_gop's swap_buffers normally calls GOP Blt(BUFFER_TO_VIDEO). On some
# firmware (NVIDIA GOP / AMI observed on the real test laptop) that does not
# present the frame. The boot-entry image therefore copies the shadow buffer
# straight into the linear GOP framebuffer (respecting pixels_per_scanline),
# with Blt as fallback, and is restored together with init.c after building.
#
# On that same NVIDIA/AMI firmware, do NOT pass --verbose to carousel after
# selecting a GOP mode: grub_printf goes through EFI ConOut and can make the
# firmware console/text path reclaim the display, breaking the graphics mode.
# The generated wrapper config therefore runs carousel silently and keeps all
# diagnostics for QEMU-only repeated runs.
INIT_C="$ROOT/third_party/grub-2.14/grub-core/kern/efi/init.c"
GOP_C="$ROOT/third_party/grub-2.14/grub-core/video/efi_gop.c"
INIT_BACKUP="$(mktemp)"
GOP_BACKUP="$(mktemp)"
cp -p "$INIT_C" "$INIT_BACKUP"
cp -p "$GOP_C" "$GOP_BACKUP"

restore_grub_sources() {
  local changed=0
  if [ -f "$INIT_BACKUP" ]; then
    cp "$INIT_BACKUP" "$INIT_C"
    rm -f "$INIT_BACKUP"
    changed=1
  fi
  if [ -f "$GOP_BACKUP" ]; then
    cp "$GOP_BACKUP" "$GOP_C"
    rm -f "$GOP_BACKUP"
    changed=1
  fi
  if [ "$changed" -eq 1 ]; then
    make -C "$BUILD" -j"${JOBS:-$(nproc)}" >/dev/null 2>&1 || true
  fi
}
trap restore_grub_sources EXIT

python3 - "$INIT_C" "$GOP_C" <<'PYEOF'
import sys

init_path, gop_path = sys.argv[1], sys.argv[2]

text = open(init_path, encoding="utf-8").read()
old = """  if (grub_efi_get_secureboot () == GRUB_EFI_SECUREBOOT_MODE_ENABLED)
    {
      grub_lockdown ();
      grub_shim_lock_verifier_setup ();
    }"""
new = """  /* carousel boot-entry image: firmware verifies chainloaded PE images */
  if (0)
    {
      grub_lockdown ();
      grub_shim_lock_verifier_setup ();
    }"""
if old not in text:
    raise SystemExit("could not locate grub_efi_init secure boot block")
open(init_path, "w", encoding="utf-8").write(text.replace(old, new, 1))

text = open(gop_path, encoding="utf-8").read()
inc_old = "#include <grub/efi/graphics_output.h>\n"
inc_new = inc_old + "#include <grub/env.h>\n"
if inc_old not in text:
    raise SystemExit("could not locate efi_gop include block")
text = text.replace(inc_old, inc_new, 1)
old = """static grub_err_t
grub_video_gop_swap_buffers (void)
{
  if (framebuffer.offscreen)
    {
      gop->blt (gop, framebuffer.offscreen,
\t\tGRUB_EFI_BLT_BUFFER_TO_VIDEO, 0, 0, 0, 0,
\t\tframebuffer.mode_info.width, framebuffer.mode_info.height,
\t\tframebuffer.mode_info.width * 4);
    }
  return GRUB_ERR_NONE;
}"""
new = """static grub_err_t
grub_video_gop_swap_buffers (void)
{
  if (framebuffer.offscreen)
    {
      /* carousel boot-entry image: write the shadow buffer directly to the
         linear GOP framebuffer; Blt(BUFFER_TO_VIDEO) is unreliable on some
         firmware. Fall back to Blt if the framebuffer geometry is unknown. */
      if (framebuffer.ptr && gop && gop->mode && gop->mode->info
\t  && gop->mode->fb_base && gop->mode->info->pixels_per_scanline)
\t{
\t  grub_uint8_t *src = framebuffer.offscreen;
\t  grub_uint8_t *dst = framebuffer.ptr;
\t  unsigned width = framebuffer.mode_info.width;
\t  unsigned height = framebuffer.mode_info.height;
\t  unsigned src_pitch = width * 4;
\t  unsigned dst_pitch = gop->mode->info->pixels_per_scanline * 4;
\t  unsigned y;
\t  const char *slide = grub_env_get ("carousel_slide_dir");

\t  if (slide && (slide[0] == 'r' || slide[0] == 'l') && width > 0)
\t    {
\t      const unsigned band = 128;
\t      unsigned x0, x1, yy;

\t      if (slide[0] == 'r')
\t\t{
\t\t  /* Next/right: reveal the new frame from the right edge, sweeping
\t\t     leftwards across the display. */
\t\t  for (x1 = width; x1 > 0; )
\t\t    {
\t\t      x0 = x1 > band ? x1 - band : 0;
\t\t      for (yy = 0; yy < height; yy++)
\t\t\tgrub_memcpy (dst + (grub_size_t) yy * dst_pitch
\t\t\t\t       + (grub_size_t) x0 * 4,
\t\t\t\t     src + (grub_size_t) yy * src_pitch
\t\t\t\t       + (grub_size_t) x0 * 4,
\t\t\t\t     (grub_size_t) (x1 - x0) * 4);
\t\t      x1 = x0;
\t\t    }
\t\t}
\t      else
\t\t{
\t\t  /* Previous/left: reveal the new frame from the left edge, sweeping
\t\t     rightwards across the display. */
\t\t  for (x0 = 0; x0 < width; x0 += band)
\t\t    {
\t\t      x1 = x0 + band < width ? x0 + band : width;
\t\t      for (yy = 0; yy < height; yy++)
\t\t\tgrub_memcpy (dst + (grub_size_t) yy * dst_pitch
\t\t\t\t       + (grub_size_t) x0 * 4,
\t\t\t\t     src + (grub_size_t) yy * src_pitch
\t\t\t\t       + (grub_size_t) x0 * 4,
\t\t\t\t     (grub_size_t) (x1 - x0) * 4);
\t\t    }
\t\t}
\t      return GRUB_ERR_NONE;
\t    }

\t  for (y = 0; y < height; y++)
\t    grub_memcpy (dst + (grub_size_t) y * dst_pitch,
\t\t\t src + (grub_size_t) y * src_pitch, src_pitch);
\t  return GRUB_ERR_NONE;
\t}
      gop->blt (gop, framebuffer.offscreen,
\t\tGRUB_EFI_BLT_BUFFER_TO_VIDEO, 0, 0, 0, 0,
\t\tframebuffer.mode_info.width, framebuffer.mode_info.height,
\t\tframebuffer.mode_info.width * 4);
    }
  return GRUB_ERR_NONE;
}"""
if old not in text:
    raise SystemExit("could not locate grub_video_gop_swap_buffers block")
open(gop_path, "w", encoding="utf-8").write(text.replace(old, new, 1))
PYEOF

# Record exact patches for source notices / release packaging.
diff -u --label a/grub-core/kern/efi/init.c --label b/grub-core/kern/efi/init.c \
  "$INIT_BACKUP" "$INIT_C" > "$OUT/patches/0001-disable-signed-image-lockdown-verifiers.patch" || true
diff -u --label a/grub-core/video/efi_gop.c --label b/grub-core/video/efi_gop.c \
  "$GOP_BACKUP" "$GOP_C" > "$OUT/patches/0002-gop-direct-framebuffer-presentation.patch" || true

make -C "$BUILD" -j"${JOBS:-$(nproc)}" >/dev/null

"$BUILD/grub-mkstandalone" \
  -O x86_64-efi \
  -d "$BUILD/grub-core" \
  --install-modules="$MODULES" \
  --locales= \
  --fonts= \
  --themes= \
  --core-compress=none \
  --disable-shim-lock \
  -o "$PAYLOAD_EFI" \
  "boot/grub/grub.cfg=$SRC/launcher.cfg"

restore_grub_sources
trap - EXIT

test -s "$PAYLOAD_EFI"
EFI_SHA="$(sha256sum "$PAYLOAD_EFI" | cut -d' ' -f1)"
EFI_BYTES="$(stat -c%s "$PAYLOAD_EFI")"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

cat > "$OUT/payload.json" <<EOF
{
  "schema": "grub-carousel-payload",
  "version": "$VERSION",
  "grubVersion": "2.14",
  "grubTarballSha256": "$GRUB_TARBALL_SHA",
  "target": "x86_64-efi",
  "builtAt": "$BUILT_AT",
  "bytes": $EFI_BYTES,
  "efiSha256": "$EFI_SHA",
  "modules": "$MODULES",
  "patches": [
    "patches/0001-disable-signed-image-lockdown-verifiers.patch",
    "patches/0002-gop-direct-framebuffer-presentation.patch"
  ],
  "secureBoot": {
    "signed": false,
    "note": "Unsigned, ready-to-sign standalone GRUB image. The installer signs GRUBX64.EFI with the existing sbctl db key (or sbsign). Firmware still verifies every chainloaded PE image."
  },
  "sourceNotice": "GRUB 2.14 (GPLv3+) plus the two patches in patches/. Corresponding source is the pinned upstream release tarball plus those patches."
}
EOF

echo "[payload] built artifacts/payload/GRUBX64.EFI ($EFI_BYTES bytes, sha256 $EFI_SHA)"

# Compile the sample project through the normal compiler around the prebuilt
# template (proves end-to-end project compilation without rebuilding GRUB).
rm -rf "$ROOT/artifacts/boot"
"$ROOT/scripts/carousel-gen.sh" project \
  --config "$SRC/sample-project.json" \
  --out "$SAMPLE_OUT" \
  --payload-dir "$OUT" \
  ${CAROUSEL_VERBOSE:+--verbose}

test -s "$SAMPLE_OUT/GRUBX64.EFI"
echo "[boot-entry] sample payload ready: artifacts/boot/EFI/Carousel"
ls -lh "$PAYLOAD_EFI" "$SAMPLE_OUT/GRUBX64.EFI" "$SAMPLE_OUT/grub.cfg" "$SAMPLE_OUT/original.cfg"
echo "[boot-entry] next: ./grub-carousel   (or sudo ./grub-carousel try <project-id>)"
