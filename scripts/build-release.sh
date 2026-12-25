#!/usr/bin/env bash
# Build the standalone GRUB Carousel release package.
#
# The package is self-contained and works offline after installation:
#   grub-carousel                 launcher (app + try/install/status/uninstall)
#   app/                          loopback browser application
#   generator/                    card renderer library/CLI
#   payload/GRUBX64.EFI           prebuilt, unsigned, ready-to-sign EFI payload
#   payload/payload.json          version, pinned GRUB build info, checksum
#   payload/patches/              exact patches applied to pinned GRUB 2.14
#   runtime/bin/node              bundled Node.js runtime
#   runtime/generator/            pinned Playwright package
#   runtime/ms-playwright/        pinned Chromium Headless Shell (offline)
#   LICENSES/, GRUB-SOURCE-NOTICE.md, BUILD-INFO.json, SHA256SUMS
#
# Usage: scripts/build-release.sh [--out DIR] [--no-tarball] [--rebuild-payload]
#                                 [--copy-runtime]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(cat "$ROOT/VERSION")"
ARCH="x86_64"
OUT_DIR="$ROOT/artifacts/release"
MAKE_TARBALL=1
REBUILD_PAYLOAD=0
COPY_RUNTIME=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || { echo "--out requires a directory" >&2; exit 2; }; OUT_DIR="$2"; shift 2 ;;
    --no-tarball|--stage-only) MAKE_TARBALL=0; shift ;;
    --rebuild-payload) REBUILD_PAYLOAD=1; shift ;;
    --copy-runtime) COPY_RUNTIME=1; shift ;;
    -h|--help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "build-release: unknown option $1" >&2; exit 2 ;;
  esac
done

log() { printf '[release] %s\n' "$*"; }
die() { printf '[release] error: %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "node is required to stage the package"
command -v npm >/dev/null 2>&1 || die "npm is required to stage the package"

# ---------------------------------------------------------------------------
# Prebuilt payload (release pipeline builds/checksums GRUB once here; the
# installed application only copies this template around generated configs)
# ---------------------------------------------------------------------------
if [ "$REBUILD_PAYLOAD" -eq 1 ] || [ ! -s "$ROOT/artifacts/payload/GRUBX64.EFI" ] || [ ! -s "$ROOT/artifacts/payload/payload.json" ]; then
  log "building pinned GRUB payload + sample project"
  "$ROOT/scripts/build-boot-entry.sh"
fi
[ -s "$ROOT/artifacts/payload/GRUBX64.EFI" ] || die "missing artifacts/payload/GRUBX64.EFI"
[ -s "$ROOT/artifacts/payload/payload.json" ] || die "missing artifacts/payload/payload.json"

PAYLOAD_VERSION="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$ROOT/artifacts/payload/payload.json" | head -n 1)"
PAYLOAD_SHA="$(sha256sum "$ROOT/artifacts/payload/GRUBX64.EFI" | cut -d' ' -f1)"
RECORDED_SHA="$(sed -n 's/.*"efiSha256": *"\([^"]*\)".*/\1/p' "$ROOT/artifacts/payload/payload.json" | head -n 1)"
[ "$PAYLOAD_SHA" = "$RECORDED_SHA" ] || die "payload.json checksum does not match artifacts/payload/GRUBX64.EFI"

# ---------------------------------------------------------------------------
# Pinned runtime provisioning (Node binary, Playwright, Chromium)
# ---------------------------------------------------------------------------
if [ ! -d "$ROOT/.tools/generator/node_modules/playwright" ] \
   || ! compgen -G "$ROOT/.tools/ms-playwright/chromium_headless_shell-*/INSTALLATION_COMPLETE" >/dev/null; then
  log "provisioning pinned Playwright + Chromium"
  "$ROOT/scripts/setup-generator.sh"
fi

NODE_SRC="$(readlink -f "$(command -v node)")"
[ -x "$NODE_SRC" ] || die "cannot resolve node binary"
NODE_VERSION="$("$NODE_SRC" --version)"
PLAYWRIGHT_VERSION="$(node -e 'console.log(require(process.argv[1]).version)' "$ROOT/.tools/generator/node_modules/playwright/package.json")"
CHROMIUM_DIR="$(compgen -G "$ROOT/.tools/ms-playwright/chromium_headless_shell-*" | head -n 1)"
[ -n "$CHROMIUM_DIR" ] || die "pinned Chromium headless shell folder not found"
CHROMIUM_REV="$(basename "$CHROMIUM_DIR" | sed 's/^chromium_headless_shell-//')"

# ---------------------------------------------------------------------------
# Stage the package directory
# ---------------------------------------------------------------------------
PKG_NAME="grub-carousel-${VERSION}-${ARCH}"
PKG="$OUT_DIR/$PKG_NAME"
rm -rf "$PKG"
mkdir -p "$PKG"/{app,generator,scripts,payload,runtime/bin,runtime/generator,runtime/ms-playwright,LICENSES,docs}

log "staging $PKG"
cp "$ROOT/grub-carousel" "$PKG/grub-carousel"
cp "$ROOT/VERSION" "$PKG/VERSION"
chmod 755 "$PKG/grub-carousel"
cp "$ROOT/docs/local-builder.md" "$PKG/docs/local-builder.md"
cp "$ROOT/docs/local-builder.md" "$PKG/README.md"

# App (server + static UI) and generator library (no node_modules).
cp -R "$ROOT/app/." "$PKG/app/"
cp -R "$ROOT/generator/cli.mjs" "$ROOT/generator/lib" "$ROOT/generator/package.json" "$ROOT/generator/package-lock.json" "$PKG/generator/"
cp "$ROOT/scripts/install-boot-entry.sh" "$PKG/scripts/install-boot-entry.sh"
chmod 755 "$PKG/scripts/install-boot-entry.sh"

# Prebuilt payload template + patches/notices.
cp "$ROOT/artifacts/payload/GRUBX64.EFI" "$PKG/payload/GRUBX64.EFI"
cp "$ROOT/artifacts/payload/payload.json" "$PKG/payload/payload.json"
cp -R "$ROOT/artifacts/payload/patches" "$PKG/payload/patches"

# Bundled Node runtime.
cp "$NODE_SRC" "$PKG/runtime/bin/node"
chmod 755 "$PKG/runtime/bin/node"
"$PKG/runtime/bin/node" --version >/dev/null || die "bundled node runtime is not executable"

# Bundled Playwright package + pinned Chromium headless shell.
cp -R "$ROOT/.tools/generator/node_modules" "$PKG/runtime/generator/node_modules"
cp "$ROOT/.tools/generator/package.json" "$PKG/runtime/generator/package.json" 2>/dev/null || true
if [ "$COPY_RUNTIME" -eq 1 ]; then
  cp -a "$ROOT/.tools/ms-playwright/." "$PKG/runtime/ms-playwright/"
else
  cp -al "$ROOT/.tools/ms-playwright/." "$PKG/runtime/ms-playwright/" 2>/dev/null \
    || cp -a "$ROOT/.tools/ms-playwright/." "$PKG/runtime/ms-playwright/"
fi
compgen -G "$PKG/runtime/ms-playwright/chromium_headless_shell-*/INSTALLATION_COMPLETE" >/dev/null \
  || die "bundled Chromium headless shell is incomplete"
[ -d "$PKG/runtime/generator/node_modules/playwright" ] || die "bundled Playwright package missing"

# ---------------------------------------------------------------------------
# Licenses, source notice, build info
# ---------------------------------------------------------------------------
if [ -f "$ROOT/third_party/grub-2.14/COPYING" ]; then
  cp "$ROOT/third_party/grub-2.14/COPYING" "$PKG/LICENSES/GRUB-2.14-GPLv3.txt"
elif [ -f "$ROOT/third_party/grub-2.14.tar.xz" ]; then
  tar -xOf "$ROOT/third_party/grub-2.14.tar.xz" grub-2.14/COPYING > "$PKG/LICENSES/GRUB-2.14-GPLv3.txt" || true
fi
for f in LICENSE NOTICE; do
  if [ -f "$ROOT/.tools/generator/node_modules/playwright/$f" ]; then
    cp "$ROOT/.tools/generator/node_modules/playwright/$f" "$PKG/LICENSES/Playwright-$f.txt"
  fi
done
if [ -f "$ROOT/.tools/generator/node_modules/playwright-core/LICENSE" ]; then
  cp "$ROOT/.tools/generator/node_modules/playwright-core/LICENSE" "$PKG/LICENSES/playwright-core-LICENSE.txt"
fi
# Node.js license text ships next to some distributions; include if found.
NODE_LICENSE=""
for cand in /usr/share/licenses/nodejs/LICENSE /usr/share/doc/nodejs/LICENSE /usr/share/licenses/nodejs/LICENSES; do
  if [ -f "$cand" ]; then NODE_LICENSE="$cand"; break; fi
done
if [ -n "$NODE_LICENSE" ]; then cp "$NODE_LICENSE" "$PKG/LICENSES/Node.js-LICENSE.txt"; fi
# Chromium license files bundled with the headless shell, if present.
find "$CHROMIUM_DIR" -maxdepth 3 -type f \( -iname 'LICENSE*' -o -iname 'ABOUT' \) 2>/dev/null | while IFS= read -r lf; do
  cp "$lf" "$PKG/LICENSES/Chromium-$(basename "$lf")" 2>/dev/null || true
done
cat > "$PKG/LICENSES/README.md" <<'EOF'
# Third-party notices

- **GRUB 2.14** — GNU General Public License v3 or later. See `GRUB-2.14-GPLv3.txt`,
  `../GRUB-SOURCE-NOTICE.md` and `../payload/patches/`.
- **GRUB Carousel** (`app/`, `generator/`, `scripts/`, `src/grub/carousel.c`) — GPLv3+ for the
  GRUB module; the local builder application is provided under the repository's terms.
- **Playwright** — Apache License 2.0 (see `Playwright-LICENSE.txt`, `Playwright-NOTICE.txt`).
- **Chromium Headless Shell** — BSD-style and other open-source licenses as included with the
  browser distribution in `../runtime/ms-playwright/` (see `Chromium-*` files here when present).
- **Node.js** — MIT-style license with bundled third-party components (see `Node.js-LICENSE.txt`
  when present, or the license distributed with the Node.js binary).
EOF

BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
GRUB_TARBALL_SHA="bc8d3c73535b8838d8c8e2654d73edc4e6ae8c8acdb45d5df5dc9a1547446d43"
cat > "$PKG/GRUB-SOURCE-NOTICE.md" <<EOF
# GRUB source notice

This package distributes a prebuilt, **unsigned, ready-to-sign** GRUB EFI
payload at \`payload/GRUBX64.EFI\` (SHA-256 \`$PAYLOAD_SHA\`).

- Upstream: GNU GRUB **2.14** (\`x86_64-efi\` target), GNU GPL v3 or later.
- Corresponding source: the pinned GRUB 2.14 release tarball with SHA-256
  \`$GRUB_TARBALL_SHA\`, plus the patches in \`payload/patches/\`:
  - \`0001-disable-signed-image-lockdown-verifiers.patch\` — builds this
    standalone signed image without GRUB's lockdown/shim_lock verifiers so it
    can chainload firmware-verified OS loaders (UKI / bootmgfw); firmware still
    verifies every chainloaded PE image.
  - \`0002-gop-direct-framebuffer-presentation.patch\` — writes the shadow
    framebuffer directly into the linear GOP framebuffer on firmware where
    GOP Blt(BUFFER_TO_VIDEO) does not present; falls back to Blt, and adds a
    horizontal reveal direction used by the carousel module.
- Build configuration: \`--target=x86_64 --with-platform=efi\`, standalone
  image built with \`grub-mkstandalone --disable-shim-lock --core-compress=none\`.
- Installed modules: see \`payload/payload.json\`.

The GRUB Carousel module source (\`src/grub/carousel.c\`, GPLv3+) and build
scripts are part of the GRUB Carousel project repository. The application
never downloads or compiles GRUB; it only copies this prebuilt payload and
generates manifest/config files around it.
EOF

cat > "$PKG/BUILD-INFO.json" <<EOF
{
  "schema": "grub-carousel-release",
  "version": "$VERSION",
  "arch": "$ARCH",
  "builtAt": "$BUILT_AT",
  "payload": {
    "version": "$PAYLOAD_VERSION",
    "efiSha256": "$PAYLOAD_SHA",
    "grubVersion": "2.14",
    "grubTarballSha256": "$GRUB_TARBALL_SHA"
  },
  "runtime": {
    "node": "$NODE_VERSION",
    "playwright": "$PLAYWRIGHT_VERSION",
    "chromiumHeadlessShellRevision": "$CHROMIUM_REV",
    "bundled": true
  },
  "platform": "x86_64 UEFI only; no Legacy BIOS, no ARM",
  "application": {
    "bind": "127.0.0.1 (random port, random per-launch token)",
    "imports": ["HTML file", "project folder", "ZIP archive", "PNG/JPEG/WebP images"],
    "systemChanges": "only via generated sudo grub-carousel try/install commands"
  }
}
EOF
if [ -f "$ROOT/src/grub/carousel.c" ]; then
  mkdir -p "$PKG/src/grub"
  cp "$ROOT/src/grub/carousel.c" "$PKG/src/grub/carousel.c"
fi

# ---------------------------------------------------------------------------
# Checksums
# ---------------------------------------------------------------------------
log "computing SHA256SUMS"
(
  cd "$PKG"
  find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
)

# ---------------------------------------------------------------------------
# Optional tarball
# ---------------------------------------------------------------------------
tarball=""
if [ "$MAKE_TARBALL" -eq 1 ]; then
  if command -v zstd >/dev/null 2>&1; then
    tarball="$OUT_DIR/$PKG_NAME.tar.zst"
    log "creating $tarball"
    tar --zstd -cf "$tarball" -C "$OUT_DIR" "$PKG_NAME"
  else
    tarball="$OUT_DIR/$PKG_NAME.tar.gz"
    log "creating $tarball"
    tar -czf "$tarball" -C "$OUT_DIR" "$PKG_NAME"
  fi
  sha256sum "$tarball" > "$tarball.sha256"
fi

log "package ready: $PKG"
du -sh "$PKG" | sed 's/^/[release]   /'
if [ -n "$tarball" ]; then
  ls -lh "$tarball" | sed 's/^/[release]   /'
fi
log "smoke test: $PKG/grub-carousel version"
log "launch:     $PKG/grub-carousel"
