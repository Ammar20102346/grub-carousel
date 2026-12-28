# GRUB Carousel

**English** | [العربية](README.ar.md)

[![License: GPL-3.0-only](https://img.shields.io/badge/license-GPL--3.0--only-blue)](LICENSE)
[![Release](https://img.shields.io/github/v/release/Ammar20102346/grub-carousel?label=release)](https://github.com/Ammar20102346/grub-carousel/releases)
[![GRUB](https://img.shields.io/badge/GRUB-2.14%20UEFI-6DB33F)](https://www.gnu.org/software/grub/)
[![Platform](https://img.shields.io/badge/platform-x86__64%20UEFI-lightgrey)](#)
[![Node](https://img.shields.io/badge/Node-%E2%89%A520-339933?logo=node.js&logoColor=white)](https://nodejs.org)

## What does this project do?

**GRUB Carousel** turns HTML pages, project folders, ZIP archives and images into **PNG boot cards** shown as a graphical menu inside **GRUB UEFI**:

| Local builder — add cards | Builder — ready to boot | Inside GRUB UEFI (QEMU) |
| --- | --- | --- |
| <img src="docs/screenshots/builder-add-cards.png" width="280" alt="Local builder: add cards"> | <img src="docs/screenshots/builder-ready.png" width="280" alt="Local builder: ready with try/install commands"> | <img src="artifacts/phase1/evidence/1080p-arch.png" width="280" alt="Generated Arch Linux card running in GRUB UEFI under QEMU"> |

- The builder is a local browser app where you drag and drop files, preview cards, edit titles and reorder cards.
- For every card you manually choose a **boot target**: a Linux distribution's existing EFI loader or UKI, Windows Boot Manager, a custom ESP-relative EFI path, UEFI Firmware Setup, Restart, or Shut Down. Targets are never assigned automatically.
- At boot, `←`/`→` navigate cards, `Enter` executes the selected card's target, `Esc` returns to the generated fallback text menu, and `q` powers off. An optional timeout boots the default card automatically (and can be disabled).
- After generation the app shows two copyable commands:
  - **Try once:** `sudo grub-carousel try <project-id>` — uses UEFI `BootNext` for the next reboot only and leaves the normal default boot entry unchanged.
  - **Install permanently:** `sudo grub-carousel install <project-id>` — makes GRUB Carousel the first entry in `BootOrder` while preserving the existing bootloader, its files and all other entries.
  - Management: `sudo grub-carousel status` and `sudo grub-carousel uninstall` (removes only GRUB Carousel-owned entries and files).
- Everything is local: the app/server run on `127.0.0.1` with a per-launch access token, and rendering uses a local pinned Chromium. **Nothing on the system changes** until you run one of the generated `sudo` commands.
- Commands never reboot automatically; successful `try`/`install` output ends with `systemctl reboot`. If Secure Boot is enabled and supported signing is unavailable, the installer stops before modifying anything (it never disables Secure Boot or enrolls keys).

**Boundaries:** x86_64 UEFI only (no Legacy BIOS or ARM); static web projects (HTML/CSS/JS/images/fonts) without automatic `npm install` or dev servers; GRUB Carousel chainloads existing OS loaders/UKIs and does not reproduce distro boot configurations. **Have your BitLocker recovery key available before the first Windows boot-path test.**

## How do I run it?

### Requirements

- Arch Linux (or a similar distribution) as a normal user.
- `node` ≥ 20 and `npm`, `python3` with Pillow, `gcc`/`make`/`bison`/`flex`/`autoconf`, `sfdisk`, `bsdtar`.
- Internet access **once** to download pinned Playwright/Chromium (the pinned GRUB tarball is already in `third_party/`).
- No root is needed to build or run the builder; `sudo` is only used for the commands that modify the ESP/UEFI.

### Quick start from the repository

```bash
git clone https://github.com/Ammar20102346/grub-carousel.git
cd grub-carousel

# Once: provision pinned Playwright + Chromium under .tools/
scripts/setup-generator.sh

# Build the prebuilt GRUB 2.14 payload (first time only; then reused)
scripts/build-boot-entry.sh

# Make the launcher reachable on PATH so the app's sudo commands work as copied
sudo ln -sf "$PWD/grub-carousel" /usr/local/bin/grub-carousel

# Open the local builder in your default browser
./grub-carousel
```

The app prints a URL like `http://127.0.0.1:<port>/?token=...` and opens your default browser automatically (`--no-open` skips it; `--port N` fixes the port).

### Using the browser app (4 steps)

1. **Add cards:** drag/select a self-contained HTML file, a project folder, a ZIP archive, or PNG/JPEG/WebP images. A ready-to-try Arabic sample card is included at [`examples/my-first-card.html`](examples/my-first-card.html). When several HTML pages exist you choose which ones become cards.
2. **Arrange & assign:** reorder cards, edit titles, choose the default card and timeout, and choose a **Boot target** for every card (never assigned automatically).
3. **Generate:** review the detected native resolution + fallback sizes and resolve any image-upscaling choices, then press **Generate cards** and watch per-card × per-profile progress and the interactive preview.
4. **Ready:** copy one of the commands:

```bash
sudo grub-carousel try carousel-xxxxxxxx       # try once on the next reboot only
sudo grub-carousel install carousel-xxxxxxxx   # install permanently as the first/default entry
```

### Standalone package (no Node or GRUB needed on the user's machine)

Don't want to build it yourself? Download the prebuilt offline package (`grub-carousel-0.3.0-x86_64.tar.zst` + `.sha256`) from [Releases](https://github.com/Ammar20102346/grub-carousel/releases), or build it locally:

```bash
scripts/build-release.sh
artifacts/release/grub-carousel-0.3.0-x86_64/grub-carousel
```

This creates the package (plus a `.tar.zst` and `.sha256`) containing the launcher, app, bundled Node runtime, pinned Playwright/Chromium, the prebuilt unsigned ready-to-sign `GRUBX64.EFI`, patches, licenses and `SHA256SUMS`. End users need no Node, GCC or GRUB sources, and the package runs offline.

### Tests

```bash
scripts/run-local-builder-tests.sh   # 13 tests: app, UI, installer, QEMU, packaging, RTL sample
scripts/run-boot-entry-tests.sh      # 3 tests for the prebuilt payload + sample project
scripts/run-phase1-tests.sh          # 11 generator tests
scripts/run-phase0-tests.sh          # 20 GRUB runtime tests
```

## How does it work?

```text
Browser UI  ⇄  local server 127.0.0.1 + per-launch token
        │
        ├─ import HTML/folder/ZIP/images  →  ~/.local/share/grub-carousel/projects/<id>/sources/
        │     (safe path validation, ZIP traversal/symlink/bomb protection, HTML dependency analysis)
        │
        ├─ Step 2  →  project.json (cards, order, manual boot targets, profiles, settings)
        │
        ├─ Step 3  →  project compiler (generator/lib)
        │     • display profiles from DRM/EDID (browser hint only as fallback) + deduplicated fallbacks
        │     • each HTML page rendered independently per profile via Playwright/Chromium in an isolated context
        │     • images composed with object-fit: contain (never stretched/cropped; neutral or blurred background)
        │       and never silently upscaled
        │     • PNG validation: exact size, 8-bit RGB, non-interlaced
        │     • outputs GRUBX64.EFI (copied from the prebuilt template) + bundle/<profile>/manifest.txt + PNGs
        │       + generated grub.cfg / original.cfg from fixed templates + build-info.json SHA-256 checksums
        │
        └─ Step 4  →  try/install
              scripts/install-boot-entry.sh (as root):
                validate payload + checksums → locate ESP → Secure Boot/signing preflight → staging + backup
                → sign GRUBX64.EFI (sbctl/sbsign) → create UEFI entry → update BootOrder/BootNext
                → delete stale entries → commit; any failure restores everything via journal + rollback
```

- **GRUB runtime (`src/grub/carousel.c`):** a GRUB 2.14 (`x86_64-efi`) module that displays full-screen PNG cards, navigates with arrows, executes each card's target via `entry:<id>`, `fwsetup` or `shutdown`, and returns to the text fallback menu on `Esc` or any handled failure.
- **Fallback/target menu:** generated `original.cfg` contains a stable entry per EFI target: locate the partition by recorded filesystem UUID first, then `search --file`, then `chainloader`; a missing file prints a clear diagnostic and returns to the menu. Secure Boot still verifies every chainloaded PE image.
- **Payload (`scripts/build-boot-entry.sh`):** built once in the release pipeline from pinned GRUB 2.14 with the two documented patches in `artifacts/payload/patches/`; the app only copies `GRUBX64.EFI`, it never builds GRUB.
- **Installer (`try`/`install`):** `try` appends the entry at the end of `BootOrder` and sets `BootNext` (stops safely if another `BootNext` is already armed); `install` places the entry first and preserves the relative order of everything else; `uninstall` removes only GRUB Carousel-owned entries/files. All modifying operations use staging, a journal and rollback.
- **Storage:** projects live in `~/.local/share/grub-carousel/projects/<id>/` (`project.json`, `sources/`, `thumbs/`, `payload/`). The browser only displays generated PNGs; imported HTML is never injected into the app page.

Full details (project model, security model, installer semantics, packaging, tests, and real-hardware caveats): [`docs/local-builder.md`](docs/local-builder.md).

## Status

- **Phase 0 — GRUB feasibility spike:** GRUB module, navigation, boot targets,
  timeout and fallback menu implemented and covered by the Phase 0 QEMU/OVMF
  suite (`20` tests). See [`docs/phase0.md`](docs/phase0.md).
- **Phase 1 — HTML/CSS card generator (`carousel-gen`):** implemented and
  covered by the Phase 1 suite (`11` tests including QEMU/OVMF boots). See
  [`docs/phase1.md`](docs/phase1.md).
- **Local builder — simplified release flow:** implemented and covered by the
  local-builder suite: loopback browser app with per-launch token,
  drag-and-drop/folder/ZIP/image import, manual boot-target assignment,
  native-first display profile planner with fallbacks, image upscaling
  guards, generated manifests + dynamic `grub.cfg`/`original.cfg`, browser UI
  tests, transactional `try` / `install` / `status` / `uninstall` installer
  with Secure Boot preflight + rollback, QEMU/OVMF boot runs, and the offline
  standalone package. See [`docs/local-builder.md`](docs/local-builder.md).
- **UEFI boot entry:** `grub-carousel try|install|status|uninstall` is the
  supported installer flow ([`docs/local-builder.md`](docs/local-builder.md));
  Secure Boot design notes and hardware findings are in
  [`docs/boot-entry.md`](docs/boot-entry.md).

![GRUB showing a generated Arch card in QEMU](artifacts/phase1/evidence/qemu-arch.png)

## Local builder — feature details (English)

The simplified flow is a local browser app that turns HTML/CSS projects or
images into GRUB UEFI carousel cards, lets you manually assign a boot target to
every card, and shows two copyable commands:

```bash
./grub-carousel                 # opens the local builder in your default browser
```

Then, after generating cards in the app (make the launcher reachable on `PATH`
for `sudo`, e.g. `sudo ln -sf "$PWD/grub-carousel" /usr/local/bin/grub-carousel`):

```bash
sudo grub-carousel try <project-id>       # try once on the next reboot (UEFI BootNext, default unchanged)
sudo grub-carousel install <project-id>   # install permanently as the first/default UEFI boot entry
sudo grub-carousel status
sudo grub-carousel uninstall              # removes only GRUB Carousel-owned entries/files
```

- **Supported inputs:** a self-contained HTML file, a folder or ZIP with
  HTML/CSS/JS/images/fonts, and PNG/JPEG/WebP images (drag-and-drop,
  **Browse Files**, **Browse Folder**). Static web projects only; no automatic
  `npm install`/dev-server/framework build. A ready-to-try Arabic sample card
  lives at `examples/my-first-card.html`.
- **Manual boot targets:** discovered Linux loaders/UKIs, Windows Boot Manager,
  custom ESP-relative EFI paths, UEFI Firmware Setup, Restart, Shut Down. The
  dropdown is populated from read-only discovery, but no card is ever assigned
  automatically.
- **Display profiles:** native resolution detected from Linux DRM/EDID first,
  browser hint only as a fallback, then 1920×1080 / 1280×720 / 1024×768
  fallbacks; manual correction is available. The generated `grub.cfg` passes
  the ordered profile list (`--modes`) to the existing carousel module.
- **Images** are never silently stretched, cropped or upscaled: small images
  produce a clear warning with choices (larger image, allow upscaling, exclude
  profile). HTML cards are rendered independently at every profile.
- **Standalone release package:** `scripts/build-release.sh` stages
  `artifacts/release/grub-carousel-<version>-x86_64/` with the launcher, app,
  bundled Node runtime, pinned Playwright + Chromium, the prebuilt unsigned
  ready-to-sign `GRUBX64.EFI`, patches/licenses and `SHA256SUMS` (and a
  `.tar.zst` unless `--no-tarball`). End users need no Node, GCC, GRUB sources
  or build tree.
- **Installer:** `try` appends the Carousel entry as non-default and sets
  `BootNext` for one boot (stops if another `BootNext` is already armed);
  `install` makes Carousel first in `BootOrder` while preserving every other
  entry and the existing bootloader; `uninstall` removes only Carousel-owned
  entries/files and clears `BootNext` only if it points to Carousel. All
  operations are journaled/rolled back on failure. Secure Boot preflight stops
  before any change when signing is unavailable; commands never reboot
  automatically and successful `try`/`install` output ends with
  `systemctl reboot`.

Full documentation (architecture, security model, project model, GRUB
generation, installer transaction details, packaging, tests, and hardware
caveats such as BitLocker): [`docs/local-builder.md`](docs/local-builder.md).

## Make your own cards (any web page → GRUB card PNGs)

`carousel-gen` renders **any HTML/CSS/JS page** — a local file, a
Vite/React/whatever dev-server URL, or a remote page — at exact card sizes,
validates the PNG for GRUB's PNG reader, and writes a ready bundle.

```bash
# Once: provision pinned Playwright + Chromium headless shell under .tools/
scripts/setup-generator.sh

# Render one page to one GRUB-safe PNG
scripts/carousel-gen.sh shot page.html --size 2560x1440 --out card.png
scripts/carousel-gen.sh shot http://localhost:5173 --size 1920x1080 --out card.png

# Or render all cards × display profiles + manifests + preview gallery
scripts/carousel-gen.sh bundle \
  --config generator/examples/cards.json \
  --out artifacts/bundle
```

Example bundle config:

```json
{
  "bundle_path": "/boot/grub/carousel",
  "default": "arch",
  "timeout": 0,
  "profiles": [[2560, 1440], [1920, 1080], [1024, 768]],
  "cards": [
    { "id": "bios", "title": "UEFI Firmware", "action": "fwsetup",
      "page": "pages/bios.html" },
    { "id": "windows", "title": "Windows", "action": "entry:windows-test",
      "page": "pages/windows.html" },
    { "id": "arch", "title": "Arch Linux", "action": "entry:arch-default",
      "page": "pages/arch.html" }
  ]
}
```

Output layout (manifest paths assume the bundle is installed at
`<bundle_path>`, e.g. `/boot/grub/carousel`):

```text
artifacts/bundle/
  2560x1440/{manifest.txt, card-00-bios.png, card-01-windows.png, card-02-arch.png}
  1920x1080/...
  1024x768/...
  preview.html          ← open in a browser to inspect every generated card
```

**Design freedom:** the viewport is the card — design the page to fill
`100vw × 100vh` with your own HTML/CSS/JS. Optional hooks:

- `window.CAROUSEL` (injected before page scripts): current card, circular
  `left`/`right` neighbors, profile size, position/total, default flag, timeout.
- `[data-carousel-field="left.title"]` (etc.): renderer fills text content
  automatically — used by the bundled example pages for neighbor labels.
- `window.carouselReady`: optional Promise to delay capture until your page is
  ready (fonts, data, animations); `--wait-ms` adds an extra delay.
- Different pages per display profile are supported:
  `"page": {"2560x1440": "pages/arch-qhd.html", "default": "pages/arch.html"}`.

**Network policy:** by default only the entry page's origin and
`localhost`/`127.0.0.1` are reachable; other `http(s)` requests fail with a
clear error. Pass `--allow-network` (or `"allow_network": true`) to allow
external CDNs/images. For reproducible cards, keep fonts/images local.

**PNG rules enforced:** exact viewport dimensions, 8-bit RGB (color type 2),
non-interlaced (GRUB's PNG reader rejects interlacing/grayscale; Pillow
normalization is a fallback if a screenshot ever differs). Manifests match the
Phase 0 v1 format exactly, so the existing `carousel.mod` accepts them
unchanged.

### Adopted card set (3 cards)

The three responsive HTML cards in `generator/examples/` are the **adopted
Phase 1 card set**, in this order:

1. **UEFI Firmware** (`bios`, action `fwsetup`) — orange/rose theme
2. **Windows** (`windows`, action `entry:windows-test`) — emerald/cyan theme
3. **Arch Linux** (`arch`, default, action `entry:arch-default`) — cyan/indigo theme

They share the dark ambient-glow design, accent colors per OS, SVG emblems,
Arabic + English typography, circular neighbor labels and key hints. Fonts
(IBM Plex Sans Arabic, OFL) are bundled locally so rendering is offline and
Arabic shaping is correct. The adopted bundle is generated at
`artifacts/bundle/` (all 3 profiles, manifests and `preview.html`); approved
screenshots are in `artifacts/phase1/evidence/` (`qhd-*.png`,
`1024x768-*.png`, `1080p-arch.png`). The manifest actions currently use the
Phase 0 test-wrapper entry ids; binding them to real Arch/Windows entries is
Phase 3 work.

To change the adopted cards, edit `generator/examples/pages/*.html`,
`generator/examples/style.css` or `generator/examples/cards.json`, then
re-run the bundle command above.

Full CLI reference, config schema, page contract and test table:
[`docs/phase1.md`](docs/phase1.md).

## Try the generated sample on your machine

The repository's sample project (`boot-entry/sample-project.json`) is compiled
through the normal project compiler around the prebuilt payload when you run
the release build step. A separate, reversible **GRUB Carousel** UEFI boot
entry can be installed next to the existing bootloader (nothing else on the ESP
or boot order is changed):

```bash
cd grub-carousel

# Release build step: builds the prebuilt payload template
# (artifacts/payload/GRUBX64.EFI) and compiles the sample project to
# artifacts/boot/EFI/Carousel using generated grub.cfg / original.cfg
scripts/build-boot-entry.sh

# Try once on the next reboot through the real BootNext mechanism; the normal
# default boot entry is unchanged. (Stops if another BootNext is armed.)
sudo ./grub-carousel try sample-carousel

# Or make GRUB Carousel the FIRST/default UEFI boot entry; other entries keep
# their relative order and the existing bootloader/files are preserved.
sudo ./grub-carousel install sample-carousel

# Reboot when ready (the installer never reboots automatically)
systemctl reboot

# Inspect or remove only Carousel-owned entries/files later
sudo ./grub-carousel status
sudo ./grub-carousel uninstall
```

Project lookup for `try`/`install` searches `$CAROUSEL_PROJECTS_DIR`,
`$CAROUSEL_DATA_DIR`, the invoking user's `~/.local/share/grub-carousel/projects`
(via `$SUDO_USER`), and root's home; generated app commands use the actual
project ID. The sample project lives at `boot-entry/sample-project.json`
(3 cards: firmware setup, Windows Boot Manager chainload, Arch UKI chainload;
4 profiles with 10-second default timeout). For your own projects, run
`./grub-carousel` and copy the commands shown in Step 4.

- `←`/`→` navigate (with a horizontal reveal from the matching right/left
  direction on the real display); `Enter` boots the selected target; `Esc`
  opens the generated text fallback menu (per-card EFI target entries plus
  Firmware Setup, Restart, Shut Down); `q`/`Q` shutdown. If no key is pressed
  for the configured timeout (10 seconds in the sample), the default card is
  executed automatically; navigation resets the timer.
- **Display note:** on some firmware (for example certain NVIDIA/AMI GOP
  implementations), stock `efi_gop` Blt does not present frames, and EFI
  console output after switching GOP mode can make the firmware console
  reclaim the display (showing only the top-left region of the card stretched
  across the screen). The boot-entry payload writes the shadow framebuffer
  directly to GOP memory and runs carousel silently (no `--verbose`, no
  console output after mode selection), which displays the full native card;
  the lower profiles remain fallbacks. Do not enable `--verbose` for the real
  boot entry. See `docs/boot-entry.md`.
- The installer surface is now the simplified transaction backend
  (`scripts/install-boot-entry.sh`, dispatched by `./grub-carousel`):
  `try <id>` appends the Carousel entry as non-default and sets `BootNext` for
  one boot (stopping safely if another `BootNext` is already armed);
  `install <id>` puts Carousel FIRST in `BootOrder` while keeping all other
  entries in their relative order; `status` reports state; `uninstall` removes
  only Carousel-owned entries/files, clears `BootNext` only when it points to
  Carousel, and preserves later unrelated boot-order changes. Every modifying
  action uses staging, a journal and rollback; see
  [`docs/local-builder.md`](docs/local-builder.md) for the full semantics and
  tests.
- Secure Boot: the installer signs `GRUBX64.EFI` with sbctl's db key (or
  `sbsign`); the standalone payload is built with a temporary GRUB lockdown
  bypass so the signed image can load its custom module and chainload signed
  OS loaders (firmware still verifies the chainloaded PE images). If Secure
  Boot is enabled and supported signing is unavailable, the installer stops
  before modifying the ESP or firmware entries; it never disables Secure Boot
  or enrolls keys. Covered by QEMU/OVMF and mocked-root installer tests; see
  `docs/boot-entry.md` for Secure Boot notes.

Details, security notes, evidence and caveats: [`docs/boot-entry.md`](docs/boot-entry.md).

## Tests and coverage

- **Phase 0 runtime** (`scripts/run-phase0-tests.sh`): GOP display-profile
  selection with fallbacks and no-mode diagnostics; full-screen PNG cards and
  circular navigation; default card by id and timeout reset on navigation;
  `entry:<id>`, `fwsetup` and `halt` actions; `Esc` fallback to the original
  menu; diagnostics for bad manifests/images; chainloader hand-off.
- **Phase 1 generator** (`scripts/run-phase1-tests.sh`): rendering arbitrary
  local/URL pages at exact profiles; local assets, HTTP dev server, fonts and
  Arabic text; readiness promise, `--wait-ms`, metadata/field binding,
  per-profile pages and stale cleanup; network blocking, deterministic output
  and config/CLI validation; QEMU/OVMF boot of the generated bundle.
- **Local builder** (`scripts/run-local-builder-tests.sh`): DRM/EDID/browser
  profile planning and manual correction; image inspection, upscale policy and
  contain composition; project validation, manifests/configs and checksums;
  ZIP/import safety and HTML dependency analysis; loopback server security and
  API workflow; Chromium UI walkthrough; transactional installer semantics,
  rollback and journal recovery; generated-project QEMU boots; offline
  standalone package; RTL sample-card regression check.

## Layout

```text
src/grub/carousel.c            Custom GRUB module (Phase 0 runtime)
grub-carousel                  Launcher: local builder app + try/install/status/uninstall
VERSION                        0.3.0
app/
  server.mjs                   Loopback HTTP server (127.0.0.1, token, CSP, no CORS)
  lib/{store,importer,zip,discovery,service}.mjs   Projects, imports, safe ZIP, target discovery, jobs
  public/{index.html,app.js,styles.css,favicon.svg}  Four-step wizard UI
generator/
  cli.mjs                      carousel-gen CLI (shot, bundle, new project command)
  lib/{config,render,png}.mjs  Existing validation, Playwright capture, PNG checks
  lib/profiles.mjs             DRM/EDID/browser profile planner + fallbacks + manual plans
  lib/image.mjs                PNGu/JPEG/WebP header inspection + contain composition
  lib/targets.mjs              Target validation + escaping + generated grub.cfg/original.cfg
  lib/bundle.mjs               Reusable bundle rendering + manifests + preview gallery
  lib/project.mjs              Versioned project model + compileProject()
  package.json / package-lock  Pinned Playwright 1.66.1
  examples/                    Adopted 3-card HTML/CSS/JS set + config + fonts
boot-entry/
  launcher.cfg                 Embedded launcher in the standalone GRUB EFI
  sample-project.json          Sample project compiled into artifacts/boot/EFI/Carousel
  cards.json                   Legacy example bundle config (kept for reference)
  (grub.cfg / original.cfg are now generated per project by generator/lib/targets.mjs)
scripts/
  build-grub.sh                Pinned GRUB 2.14 build + module build
  grub-module.mk               Out-of-tree module build rules using GRUB flags
  setup-local-tools.sh         QEMU/OVMF/mtools into .tools/ (no root)
  run-phase0-tests.sh          Build + run Phase 0 QEMU/OVMF suite
  setup-generator.sh           Playwright + Chromium headless shell into .tools/
  carousel-gen.sh              Wrapper for the generator CLI
  run-phase1-tests.sh          Generator + QEMU/OVMF Phase 1 suite
  build-boot-entry.sh          Release pipeline: prebuilt payload + patches + sample project
  install-boot-entry.sh        Transactional try/install/status/uninstall backend
  build-release.sh             Standalone offline package builder (+ tarball/SHA256SUMS)
  run-boot-entry-tests.sh      Sample payload QEMU + installer-mock tests
  run-local-builder-tests.sh   Local-builder acceptance suite (13 tests)
examples/
  my-first-card.html           Ready-to-import Arabic sample card (RTL, self-contained)
harness/
  phase0_lib.py                Test assets, ESP builder, QEMU/OVMF driver
  test_phase0.py               20 Phase 0 acceptance tests
  test_phase1.py               11 Phase 1 acceptance tests
  test_boot_entry.py           3 boot-entry tests (payload, QEMU, installer mocks)
  test_local_builder.py        13 local-builder tests (unit, server, UI, installer, QEMU, packaging, RTL sample)
  local_builder_lib.py         Shared helpers for the local-builder tests
third_party/grub-2.14.tar.xz   Pinned upstream source (sha256 in .sha256 file)
docs/phase0.md                 Phase 0 report / verification findings
docs/phase1.md                 Phase 1 generator report
docs/local-builder.md          Local builder: workflow, architecture, security, installer, packaging, tests
docs/boot-entry.md             Earlier boot entry: hardware findings + Secure Boot design notes
artifacts/grub/carousel.mod    Built module artifact
artifacts/bundle/              Generated example bundle + preview.html
artifacts/payload/             Prebuilt unsigned payload template + payload.json + patches
artifacts/boot/                Compiled sample project payload (EFI/Carousel) for demos/tests
artifacts/release/             Standalone package staging + tarball (generated by build-release.sh)
artifacts/phase0/              Phase 0 test report + evidence screenshots
artifacts/phase1/              Phase 1 test report + evidence screenshots
artifacts/boot-entry/          Boot-entry test report + evidence screenshots
artifacts/local-builder/       Local-builder test runs, UI/QEMU screenshots
```

`.tools/` holds the locally provisioned test and rendering tools (QEMU/OVMF,
mtools, Playwright and Chromium headless shell) created by the setup scripts.
No root is required.

## Reproduce

```bash
# Optional: provision local QEMU/OVMF/mtools and generator tools if missing
scripts/setup-local-tools.sh
scripts/setup-generator.sh

# Build pinned GRUB 2.14 (x86_64-efi) + carousel.mod
scripts/build-grub.sh

# Phase 1: generator + QEMU/OVMF tests (~25 s)
scripts/run-phase1-tests.sh

# Phase 0: runtime QEMU/OVMF suite (~80 s; saving report)
mkdir -p artifacts/phase0
scripts/run-phase0-tests.sh 2>&1 | tee artifacts/phase0/test-report.txt

# Filtered tests by name substring
python3 harness/test_phase1.py bundle qemu
python3 harness/test_phase0.py navigation shutdown

# Boot entry payload + patches + sample project + QEMU + installer-mock tests (~40 s)
scripts/run-boot-entry-tests.sh

# Local builder suite: profiles/images/project/GRUB generation, import + ZIP
# safety, server security + API workflow, browser UI, installer rollback,
# QEMU dynamic modes/fallback/chainload, standalone offline package (~40 s)
scripts/run-local-builder-tests.sh

# Build the standalone offline release package (add --no-tarball for staging only)
scripts/build-release.sh
```

Requirements: Arch Linux or a similar distribution, `gcc`, `make`, `bison`,
`flex`, `autoconf`, `node` ≥ 20 + `npm`, `python3` + Pillow, `sfdisk`,
`bsdtar`, KVM access (`/dev/kvm`), and internet access once for tool/browser
provisioning. No root is required.

## Phase 0 runtime interface (manifest reference)

```text
carousel --bundle DIR --modes "2560x1440,1920x1080,1024x768" [--verbose]
```

Bundle layout `DIR/<W>x<H>/manifest.txt` + `card-*.png`; manifest v1:

```text
version 1
profile 2560 1440
default arch
timeout 0
cards 3
card 0 bios /boot/grub/carousel/2560x1440/card-00-bios.png fwsetup
card 1 windows /boot/grub/carousel/2560x1440/card-01-windows.png entry:windows-test
card 2 arch /boot/grub/carousel/2560x1440/card-02-arch.png entry:arch-default
```

Limits (mirrored by the generator): 64 cards, 16 profiles, 63-char ids
(`[A-Za-z0-9_.-]`), 255-char printable image paths, 512-byte lines, 8192 px per
axis, 33,554,432 pixels, timeout 0–86400 s. Unknown fields/actions, duplicate
ids, out-of-order card records and undeclared defaults are rejected.

Test wrapper integration (`grub.cfg` in the test image — the original config is
never edited; see [`docs/phase0.md`](docs/phase0.md) for the wrapper):

```grub
insmod test
insmod echo
insmod sleep
insmod halt
insmod efifwsetup
insmod chain
insmod configfile
insmod png
insmod bitmap
insmod all_video
insmod carousel

source /boot/grub/original.cfg

carousel --bundle /boot/grub/carousel --modes "2560x1440,1920x1080,1024x768" --verbose

set timeout=-1
```

`source` populates the menu context from the untouched original config without
displaying it; the carousel executes menu entries by id from that context. On
`Esc` or any handled failure the wrapper ends and GRUB's normal menu viewer
shows the original menu.

## Not yet implemented / remaining validation

- **Local builder release flow:** implemented (see
  [`docs/local-builder.md`](docs/local-builder.md)). The simplified app,
  generator library additions, dynamic GRUB configs, transactional installer
  and standalone packaging are covered by the automated suites.
- **Phase 2 runtime hardening:** manifest checksum fields/verification,
  optional size tuning, long navigation/memory-leak tests. The generator still
  emits only fields the Phase 0 module accepts; builds are instead
  checksummed in `build-info.json` and verified by the installer/preview.
- **Real-hardware validation:** native QHD GOP/EDID on target machines, real
  Arch/Windows boots through generated target entries, firmware setup
  hand-off, power-off/ACPI behavior, BitLocker recovery with a real key, and
  multi-distribution ESP layouts. Automated coverage is QEMU/OVMF plus mocked
  firmware tools; hardware-specific notes are in
  [`docs/boot-entry.md`](docs/boot-entry.md).
- **Compatibility boundary:** x86_64 UEFI only; no Legacy BIOS/ARM; GRUB
  Carousel chainloads existing distribution/OS loaders or UKIs and does not
  reproduce their kernel/initramfs/root configuration. Static web projects
  only in the browser app (no automatic npm/dev-server/framework builds).

## License

GRUB Carousel is licensed under **GPL-3.0-only** (see [`LICENSE`](LICENSE)). The pinned GRUB 2.14 sources under `third_party/` are distributed under their own GPL-3.0-or-later license.

## Related projects

- **[Aster Shell](https://github.com/Ammar20102346/aster-shell)** — Rust + GTK4 Wayland desktop shell for Hyprland.
- **[clipvault](https://github.com/Ammar20102346/clipvault)** — Wayland clipboard history manager in Rust.
- **[n](https://github.com/Ammar20102346/n-notes)** — terminal notes and tasks with SQLite FTS5 search and static HTML export.
