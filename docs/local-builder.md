# GRUB Carousel — Local Builder

**Status:** implemented and covered by the automated local-builder suite
(`13/13` tests, `scripts/run-local-builder-tests.sh`), alongside the existing
Phase 0 runtime (`20/20`), Phase 1 generator (`11/11`) and boot-entry payload
(`3/3`) suites.

The local builder turns HTML/CSS projects or images into GRUB UEFI carousel
cards, lets you manually choose one boot target per card, generates a
GRUB-safe payload, and shows two copyable terminal commands:

```bash
sudo grub-carousel try <project-id>       # try once on the next real reboot
sudo grub-carousel install <project-id>   # install permanently as the default
```

The browser application and rendering run **unprivileged**. System changes
happen only after you explicitly run one of the generated `sudo` commands.

---

## 1. Quick start

### From the repository

```bash
# one-time tool provisioning (Playwright + pinned Chromium headless shell)
scripts/setup-generator.sh

# build the pinned GRUB 2.14 EFI payload template (release pipeline step;
# also compiles the sample project for the QEMU tests)
scripts/build-boot-entry.sh

# open the local builder in your default browser
./grub-carousel
```

`./grub-carousel` starts the loopback server on `127.0.0.1` with a random port
and a random per-launch token, prints the URL, and opens it in your default
browser (`--no-open` skips the browser; `--port N` fixes the port). Run it as
your normal user, never with `sudo`.

The generated commands use the plain command name `grub-carousel`, so make the
launcher reachable on `PATH` for `sudo` (for example, from the repository or
the extracted package):

```bash
sudo ln -sf "$PWD/grub-carousel" /usr/local/bin/grub-carousel
# now the commands shown in Step 4 work as-is:
sudo grub-carousel try <project-id>
```

### Standalone package

```bash
scripts/build-release.sh
artifacts/release/grub-carousel-0.3.0-x86_64/grub-carousel
```

The release package bundles Node.js, pinned Playwright 1.66.1 and Chromium
headless shell 161.0.8219.4 (revision 1260), plus the prebuilt unsigned
`payload/GRUBX64.EFI`. End users do not need Node.js, GCC, GRUB sources,
Autotools or this repository. See section 8.

---

## 2. The four-step workflow

### Step 1 — Add cards

- Drop HTML files, a project folder, a ZIP archive or PNG/JPEG/WebP images on
  the drop zone, or use **Browse Files** / **Browse Folder**.
- A folder or ZIP keeps its relative paths (a single common top-level folder
  is stripped so `index.html` sits at the project root; `__MACOSX` and OS junk
  files are ignored).
- HTML entry detection: when an import contains several HTML pages, the UI
  lists them all (root `index.html` suggested and pre-checked) and lets you
  choose which pages become cards. Unselected pages remain available as assets.
- A **self-contained standalone `.html` file** is accepted directly. If a
  standalone HTML file references relative assets that were not uploaded, the
  import is rejected with:

  > This page references external assets. Import its complete folder or ZIP instead.

- When a folder/ZIP page references missing assets, the page can still be
  added, with a visible warning listing the missing files.
- Imported images (when the import contains no HTML) become image cards.
- Every card gets a local thumbnail (rendered through Chromium, never by
  injecting imported HTML into the application page) and an editable title.
- The **“Your files stay on this computer”** indicator is always visible.
- A ready-to-import Arabic sample card lives at `examples/my-first-card.html`
  (self-contained, RTL, responsive across all four profiles).

### Step 2 — Arrange and assign

- Cards show large thumbnails; drag the handle to reorder (or use the
  accessible move up/down buttons), edit titles, remove cards.
- Choose the **Default card** (the card booted on Enter or when the timeout
  expires).
- Set the **automatic boot timeout** in seconds and optionally disable it.
- Choose a **Boot target** for **every** card from the dropdown. Discovery
  only *populates choices* — no card is ever associated automatically. Until
  every card has a target, generation stays disabled and the UI names the cards
  still missing one.
- **Advanced settings** are collapsed by default:
  - allow external network access (off by default; local files and localhost
    are always allowed),
  - capture delay (0–60000 ms),
  - CSS animation mode,
  - notes about custom EFI targets and display profiles.
- Selecting **Custom EFI path…** reveals inline fields for an ESP-relative path
  (for example `\EFI\Linux\arch-linux.efi`), an optional display name and an
  optional filesystem UUID.

### Step 3 — Generate

- Shows the detected display configuration:

  > **Primary display: 2560 × 1440**  
  > Compatible fallback sizes will also be generated.

  together with its source (EDID preferred timing, DRM modes, browser hint,
  conservative default, or manual correction) and the caveat that desktop
  detection cannot guarantee firmware GOP modes. The resolution can be
  corrected from common presets or a custom size; **Detect automatically**
  re-runs detection.
- Image upscaling is **never silent**. If an image is smaller than a requested
  profile, the UI explains the conflict and offers three choices: upload a
  larger image (Step 1), allow upscaling for that card, or exclude that
  display profile from the whole carousel. Generation refuses to start until
  every conflict is resolved.
- **Generate cards** renders every card × active profile locally. Progress is
  shown as a card-by-profile matrix with `pending` / `rendering` / `done` /
  `error` chips and an overall progress bar. Errors identify the affected card
  (and profile), explain the cause and give a corrective action; no raw stack
  traces are shown.
- After generation, an interactive **Preview** shows the exact generated PNGs
  with left/right arrows, keyboard arrows, profile tabs and a default-card
  badge. Preview arrows only change the displayed card and never execute boot
  actions.

### Step 4 — Ready

Two visually distinct copyable command panels show the actual project ID:

| Panel | Command | Behavior |
|---|---|---|
| **Try once** | `sudo grub-carousel try <id>` | Real UEFI `BootNext`: the next boot starts GRUB Carousel once. The normal default entry is unchanged. Stops safely if another `BootNext` value is already armed. |
| **Install permanently** | `sudo grub-carousel install <id>` | Makes GRUB Carousel the first entry in `BootOrder` (default) while preserving the existing bootloader, its files and all other entries in their relative order. |

A smaller **Manage installation** section provides
`sudo grub-carousel status` and `sudo grub-carousel uninstall`.

Neither command reboots automatically. Successful `try`/`install` output ends
with:

```bash
systemctl reboot
```

The page also warns users to **have their BitLocker recovery key available
before the first Windows boot-path test**, explains the Secure Boot behavior,
and notes that `Esc` always returns to the normal text menu.

---

## 3. Supported inputs and compatibility boundary

### Inputs

- Self-contained `.html` file, website folder or `.zip` archive containing
  HTML, CSS, JavaScript, images and fonts (static web projects).
- PNG, JPEG and WebP images.
- Each selected HTML page or image becomes one card (max 64 cards).

The first browser interface targets **static** web projects. It does not run
`npm install`, start framework dev servers or build React/Vite projects. The
existing generator CLI (`scripts/carousel-gen.sh shot <url>` /
`bundle --config`) still supports dev-server and remote URLs through the
advanced CLI.

### Boot targets

- A Linux distribution's existing UEFI loader (`shimx64.efi`, `grubx64.efi`,
  or a vendor loader discovered on the ESP/firmware entries).
- A Linux UKI (`/EFI/Linux/*.efi`) chainloaded directly through firmware/GRUB.
- Windows Boot Manager (`\EFI\Microsoft\Boot\bootmgfw.efi`).
- Any validated custom ESP-relative `.efi` path.
- UEFI Firmware Setup (`fwsetup`), Restart (generated `reboot` entry), Shut
  Down (`halt`).
- Discovery reads mounted ESP candidates (`/boot`, `/boot/efi`, `/efi`) and
  `efibootmgr -v` read-only, and always adds the Windows Boot Manager preset
  and system actions. It never assigns a card automatically.

**Compatibility boundary:** “Any Linux distribution” means supporting
mainstream x86_64 UEFI distributions through their existing EFI bootloader or
UKI. GRUB Carousel does not parse or reproduce a distribution's kernel,
initramfs, root filesystem or GRUB configuration. Chainloading a
distribution's bootloader can show that distribution's own menu first.

**Platform boundary:** x86_64 UEFI only. No Legacy BIOS or ARM in this
release. Secure Boot uses the existing `sbctl` signing approach; if Secure Boot
is enabled and supported signing is unavailable, installation stops before
modifying the ESP or firmware entries. GRUB Carousel never disables Secure
Boot or enrolls keys.

---

## 4. Display profile planning

`generator/lib/profiles.mjs`:

1. Reads Linux DRM connectors (`/sys/class/drm/card*-*/status`, `modes`,
   `edid`). The preferred timing from base EDID (or CTA extension DTDs) wins;
   otherwise the first DRM mode does. Connected eDP/LVDS/DSI and HDMI/DP/DVI
   connectors are preferred in that order.
2. Uses the browser display hint (`screen × devicePixelRatio`) **only** when no
   Linux DRM information is available.
3. Falls back to a conservative native 1920×1080 when nothing is detected.
4. Places the native resolution first, then appends deduplicated fallback
   profiles: **1920×1080, 1280×720, 1024×768** (max 16 profiles, GRUB limits
   ≤ 8192 px per axis and ≤ 33,554,432 pixels). The default app project starts
   with 1920×1080, 1280×720 and 1024×768 until detection replaces it.
5. The UI allows manual correction at any time (marked source `manual`);
   automatic detection does not overwrite a manual correction unless
   **Detect automatically** is used.

The generated `grub.cfg` passes the ordered labels to the existing carousel
module (`--modes "2560x1440,1920x1080,1280x720,1024x768"`). At boot GRUB probes
each mode and selects only an **exact** GOP-supported profile
(`grub_video_get_info` width/height match); unsupported modes are skipped.
Desktop resolution detection cannot guarantee that firmware exposes the same
mode, so fallback generation and the text-menu recovery path (`Esc`) remain
necessary.

---

## 5. Card rendering rules

### HTML cards

- Every card is rendered independently at every active profile through the
  existing Chromium/Playwright pipeline (`generator/lib/render.mjs`), so
  responsive CSS adapts per profile instead of resizing one screenshot.
- Rendering reuses readiness handling (`window.carouselReady`, fonts, images,
  animation frames), metadata injection (`window.CAROUSEL`,
  `[data-carousel-field]`), options (`wait_ms`, timeout, animations) and the
  default network guard (only the page origin and localhost; external
  HTTP(S) requests are aborted and reported unless `allow_network` is
  enabled).
- Pages are rendered from `file://` URLs in the project's `sources/` folder
  inside a fresh isolated browser context.

### Image cards

- Source dimensions are decoded from PNG IHDR, JPEG SOF and WebP VP8/VP8L/VP8X
  headers (`generator/lib/image.mjs`) before generation. Unsupported or corrupt
  images are rejected at import.
- Generation composes each image onto an exact-size canvas with
  `object-fit: contain` — aspect ratio is preserved and the foreground is
  **never stretched or cropped**. The remaining area uses either a neutral
  radial background or a blurred, darkened cover of the same image.
- Upscaling conflict rule: if `profile.width > source.width &&
  profile.height > source.height`, contain-fitting would enlarge the image.
  Without explicit permission the compiler fails with `IMAGE_UPSCALE`
  identifying the card and profile and suggesting the three choices (larger
  image, allow upscaling, exclude the profile). Exclusions remove that profile
  from the whole generated bundle. Excluding every profile is an error.
- Every output PNG (HTML or image) goes through the existing
  `generator/lib/png.mjs` pipeline: exact viewport dimensions, 8-bit RGB
  (color type 2), non-interlaced; Pillow normalization is used only if a
  screenshot ever differs.

---

## 6. Project model and compilation

`project.json` is the versioned internal model (`schema:
"grub-carousel-project"`, `version: 1`) stored under the data directory. The
browser never edits manifests directly.

```json
{
  "schema": "grub-carousel-project",
  "version": 1,
  "id": "carousel-1a2b3c4d",
  "title": "My Carousel",
  "cards": [
    {
      "id": "card-1a2b3c4d",
      "sourceType": "html",
      "source": "index.html",
      "title": "Home",
      "bootTarget": {
        "kind": "efi",
        "category": "windows",
        "label": "Windows Boot Manager",
        "efiPath": "/EFI/Microsoft/Boot/bootmgfw.efi",
        "fsUuid": "ABCD-1234"
      },
      "image": null
    }
  ],
  "defaultCardId": "card-1a2b3c4d",
  "timeout": { "enabled": true, "seconds": 10 },
  "profiles": {
    "source": "drm-edid",
    "native": [2560, 1440],
    "items": [[2560, 1440], [1920, 1080], [1280, 720], [1024, 768]]
  },
  "advanced": { "allowNetwork": false, "waitMs": 0, "animations": "disabled" },
  "generated": {
    "buildId": "b-20261225071542-d8e7bae6",
    "generatedAt": "2026-12-25T07:15:42.508Z",
    "payloadVersion": "0.3.0",
    "profiles": ["2560x1440", "1920x1080", "1280x720", "1024x768"],
    "efiSha256": "…"
  }
}
```

Boot targets: `efi` (`category` `linux|windows|uki|custom`, `label`, `efiPath`,
optional `fsUuid`), `firmware-setup`, `restart`, `shutdown`. Card fields are
validated strictly; unknown fields are rejected so the model stays versioned
and predictable.

`generator/lib/project.mjs` (`compileProject`) translates the model into the
existing Phase 0 v1 manifest format and generated GRUB files:

```text
<project>/payload/                  ← installed to the ESP as /EFI/Carousel/
  GRUBX64.EFI                       prebuilt payload template, copied verbatim
  grub.cfg                          generated wrapper with dynamic --modes
  original.cfg                      generated fallback/target menu
  bundle/<profile>/manifest.txt     existing v1 manifest format
  bundle/<profile>/card-NN-<id>.png GRUB-safe PNGs
  bundle/preview.html               generated gallery
  build-info.json                   build ID, payload version, SHA-256 of every file
```

- Manifests use `/EFI/Carousel/bundle/<W>x<H>/...` paths. Card IDs are stable
  `[A-Za-z0-9_.-]` tokens. Actions remain the existing runtime tokens:
  `fwsetup`, `shutdown`, `entry:<menu-id>` (restart uses `entry:restart`; EFI
  targets use `entry:card-<index>-target`).
- `grub.cfg` is generated from a fixed template: module loads, `source
  /EFI/Carousel/original.cfg`, `carousel --bundle /EFI/Carousel/bundle --modes
  "<ordered profiles>"`, then `set timeout=-1` for the fallback menu. It never
  passes `--verbose` (real-hardware-safe).
- `original.cfg` is generated from fixed templates and validated values:
  - one stable menu entry per EFI/UKI/Windows/custom card target:
    - locate the partition by recorded filesystem UUID first when available,
      then fall back to validated `search --no-floppy --file --set=root 'path'`;
    - check `[ -f 'path' ]`, `chainloader 'path'`; otherwise print
      `GRUB Carousel: boot target not found: <path>` plus an explanation and
      sleep 5, returning to the menu;
  - standard `firmware-setup`, `restart`, `shutdown` entries.
- Custom EFI paths must be absolute ESP-relative paths ending in `.efi`, with
  no `.`/`..` segments, no control/quote/shell metacharacters, no trailing
  spaces/dots per segment, max 200 characters. Titles, labels and paths are
  quoted with GRUB single-quote escaping; newlines/control characters are
  rejected or collapsed.
- Secure Boot is not bypassed for target images: firmware/GRUB still verifies
  chainloaded PE images. Unsigned/untrusted targets are rejected and control
  returns to the fallback text menu.
- `build-info.json` records `schema`, `version`, `projectId`, `buildId`,
  `builtAt`, `payloadVersion`, `efiSha256`, effective `profiles`, `cards`
  (index/id/title/sourceType/action/bootTarget), `grubCfgSha256`,
  `originalCfgSha256` and `files` (relative path → SHA-256).
- The payload template (`artifacts/payload/` in the repo, `payload/` in the
  release package) is prebuilt by the release pipeline. The compiler copies
  `GRUBX64.EFI` verbatim, verifies its `payload.json` checksum, and re-verifies
  the copy. It never builds or downloads GRUB.

The `carousel-gen` CLI keeps `shot` and `bundle` unchanged and adds a
`project --config project.json --out DIR [--payload-dir DIR]` command for
scripted compilation (used by `scripts/build-boot-entry.sh`).

---

## 7. Local app architecture and security model

```text
grub-carousel                      launcher (app + privileged command dispatch)
app/
  server.mjs                       loopback HTTP server, auth, routes, static shell
  lib/
    store.mjs                      project storage under ~/.local/share/grub-carousel
    importer.mjs                   upload paths, HTML dependency analysis, sources
    zip.mjs                        defensive ZIP reader/extractor
    discovery.mjs                  read-only ESP + efibootmgr target discovery
    service.mjs                    projects, imports, thumbnails, jobs, preview
  public/                          index.html, app.js (vanilla ES module), styles.css
generator/lib/
  profiles.mjs                     DRM/EDID/browser profile planner
  image.mjs                        image header inspection + composition rendering
  targets.mjs                      target validation + GRUB config generation
  bundle.mjs                       reusable bundle rendering + manifests + preview
  project.mjs                      versioned project model + compiler
```

### Application security

- **Loopback only:** `server.listen(port, '127.0.0.1')` with a random free port.
- **Per-launch access token:** a fresh 24-byte random token is required for
  every request, via `/?token=...` bootstrap (sets an `HttpOnly; SameSite=Strict`
  cookie and redirects to `/`), an `X-Carousel-Token` header, or a query
  parameter. Comparisons use `timingSafeEqual`. Without the cookie, the static
  shell and every API route return `403`.
- **Host / Origin checks:** only `Host: 127.0.0.1:<port>` or
  `localhost:<port>` are accepted (DNS-rebinding protection); state-changing
  requests with a cross-origin `Origin` are rejected (CSRF protection).
- **No permissive CORS:** no `Access-Control-Allow-Origin` header is ever sent.
- **Headers:** strict CSP (`default-src 'self'`, `script-src 'self'`,
  `frame-ancestors 'none'`, `object-src 'none'`, …), `nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store`.
  The UI uses no inline scripts or styles.
- **Refuses to run as root:** the app checks `process.getuid() === 0` and
  exits; never run Chromium or imported JavaScript as root. `sudo` is only for
  the generated installer commands.
- **Imported content isolation:** raw imported HTML/CSS/JS is never inserted
  into the application DOM and never served back by the server. Only the
  static app shell, JSON metadata and generated PNGs/thumbnails are served.
  Cards are rendered in a separate Playwright browser with fresh contexts from
  `file://` URLs in the project's `sources/` directory; `window.CAROUSEL` is
  frozen metadata. Static analysis of HTML/CSS references (`extractHtmlRefs`,
  `missingDependencies`) powers import warnings; paths are validated and
  written with atomic renames inside `sources/`.
- **Network policy:** external HTTP(S) requests from rendered pages are
  blocked by default (only the page's own origin and localhost pass).
  `allowNetwork` is an explicit opt-in in Advanced settings; when a blocked
  request occurs the render fails with the blocked URLs and a remediation
  hint.
- **ZIP safety** (`app/lib/zip.mjs`): regular files only (symlinks/special
  files rejected), encrypted entries rejected, ZIP64/multi-disk rejected,
  stored/deflate only, strict relative-path validation (no absolute paths,
  drive letters, `..`, control characters), duplicate entries rejected,
  max 4000 entries, 128 MiB per file, 512 MiB total, compression-ratio and
  declared-size checks, streaming inflate capped to declared size, CRC-32
  verification. Extraction happens in memory before any file is written.
- **Upload limits:** max 4000 files, 128 MiB per file, 512 MiB total; JSON API
  bodies capped at 1 MiB; multipart capped at 600 MiB.
- **Project storage** is user-private files under
  `~/.local/share/grub-carousel/projects/<id>/` (override
  `GRUB_CAROUSEL_DATA_DIR`). Imported sources are not encrypted or sandboxed
  from the user account that owns them; treat them like any downloaded project
  folder. Only the loopback app uses the data directory.

Limitations: static analysis of HTML references is heuristic (template
languages/dynamic `fetch()` are not understood); a rendered page can still
fail at generation time and is reported then.

---

## 8. Installer backend (`scripts/install-boot-entry.sh`)

The launcher dispatches `try`, `install`, `status` and `uninstall` to
`scripts/install-boot-entry.sh` (the standalone package ships the same
script). All modifying actions require root (`id -u` must be 0).

### Common install transaction (`try` / `install`)

1. **Resolve project payload:** `<project-id>` is searched in
   `$CAROUSEL_PROJECTS_DIR`, `$CAROUSEL_DATA_DIR/projects`,
   `/home/$SUDO_USER/.local/share/grub-carousel/projects`,
   `$XDG_DATA_HOME/grub-carousel/projects`, and `~/.local/share/grub-carousel/projects`
   (root's home included). `--payload DIR` bypasses lookup. Project IDs must
   match `^[a-z0-9][a-z0-9-]{1,62}$`.
2. **Verify the payload before any change:** required files
   (`GRUBX64.EFI`, `grub.cfg`, `original.cfg`, `bundle/*/manifest.txt`,
   `build-info.json`), PE magic `MZ`, `projectId` match, and `sha256sum
   GRUBX64.EFI` equal to `build-info.json`'s `efiSha256`.
3. **Resolve the ESP:** candidate mount roots `/boot`, `/boot/efi`, `/efi`
   (plus `/boot/esp`, `/esp`) are checked for a mounted `vfat` filesystem with
   an `EFI` directory; `--esp-mount DIR` uses an existing mount directly;
   `--esp-dev DEV` mounts the partition temporarily when no mount is found.
   Disk/partition numbers for `efibootmgr -d/-p` come from `lsblk` with
   sysfs/regex fallbacks.
4. **Recover any interrupted transaction** (journal at
   `/EFI/Carousel.journal`) before starting.
5. **Preflight Secure Boot / signing** *before modifying anything*: if
   `SecureBoot-*` efivar byte 4 is `1`, supported signing must be available
   (`sbctl` or `sbsign` plus `db.key`/`db.pem` in
   `${CAROUSEL_SBCTL_KEY_DIR:-/var/lib/sbctl/keys/db}`). Otherwise the command
   stops with a message that nothing was changed and that GRUB Carousel will
   not disable Secure Boot or enroll keys.
6. **Preflight `BootNext` for `try`:** if `BootNext` is set to an entry other
   than an existing GRUB Carousel entry, stop before any change.
7. **Check free ESP space:** requires about `2 × payload size + 2048 KiB`.
8. **Journal + staging:** write the journal, copy the payload to
   `EFI/Carousel.new`, move any existing `EFI/Carousel` to `EFI/Carousel.old`,
   move the staging folder to `EFI/Carousel`, sync.
9. **Sign `EFI/Carousel/GRUBX64.EFI` at its final path:** `sbctl sign -s
   <path>` (records the file in sbctl) or `sbsign --key … --cert …` fallback.
   With Secure Boot enabled a signing failure aborts and rolls back. With
   Secure Boot disabled a missing/failed signer is a warning and the payload
   is installed unsigned.
10. **Create/refresh the UEFI entry:** `efibootmgr -c -d <disk> -p <part> -L
    'GRUB Carousel' -l '\EFI\Carousel\GRUBX64.EFI'`; the new entry ID is found
    by comparing `efibootmgr` labels with the snapshot.
11. **Set `BootOrder`:**
    - `try`: other entries in their current relative order, then the new
      Carousel entry **at the end** (non-default); set `BootNext` to the new
      entry.
    - `install`: new Carousel entry **first**, then all other entries in their
      current relative order. If `BootNext` pointed to an old Carousel entry it
      is retargeted to the new one; any unrelated `BootNext` is left untouched.
12. **Delete stale Carousel entries** (only after the new state is in place).
13. **Commit:** remove the journal, mark committed, drop the backup folder,
    sync. Output ends with `systemctl reboot`; nothing reboots automatically.

### Rollback and journal

- Any failure before commit triggers `rollback_txn` via the EXIT trap:
  - delete the new boot entry if one was created;
  - restore the previous payload from `Carousel.old` (or remove the new
    `Carousel` folder if there was none) and drop staging;
  - remove the new sbctl record when no previous payload existed;
  - restore the pre-transaction `BootOrder` (filtered to entries that still
    exist) and the pre-transaction `BootNext`.
- The journal (`EFI/Carousel.journal`) records the action, original
  `BootOrder`/`BootNext`, old Carousel IDs, whether a previous payload existed,
  the new entry ID, and whether files were placed/signed and `BootNext`
  touched. A later `try`/`install`/`uninstall` detects a leftover journal and
  performs the same recovery before proceeding. `status` reports a leftover
  journal without modifying it.
- Deleting old Carousel entries is the last mutating step before commit, so
  rollbacks normally still have every old entry and the previous payload.

### `uninstall`

1. Resolve the ESP and run journal recovery.
2. Move `EFI/Carousel` to `EFI/Carousel.old` (recoverable backup).
3. Remove the sbctl file record for `EFI/Carousel/GRUBX64.EFI` if `sbctl` is
   present.
4. Clear `BootNext` **only if** it points to a Carousel entry.
5. Delete only entries labelled exactly `GRUB Carousel`; every unrelated entry
   and its relative order in the current `BootOrder` (including changes made
   later by the user or other tools) is preserved. Verify no Carousel entries
   remain.
6. Commit: remove journal and backup, sync.

### `status`

Shows Secure Boot state, signing availability, ESP mount/device, journal
presence, payload presence (size, payload version, project ID from
`build-info.json`), Carousel entry IDs, whether Carousel is first/default,
`BootNext` and whether it targets Carousel, plus the relevant `efibootmgr`
lines.

### Options, environment, and tests

```text
--payload DIR, --project ID, --esp-mount DIR, --esp-dev DEV, -h/--help
CAROUSEL_PROJECTS_DIR, CAROUSEL_DATA_DIR, CAROUSEL_ESP_MOUNT, CAROUSEL_ESP_DEV,
CAROUSEL_ESP_SEARCH_ROOTS (override candidate roots; test hook),
CAROUSEL_SBCTL_KEY_DIR, CAROUSEL_EFIVARS_DIR (test hooks)
```

The automated installer tests mock `id`, `lsblk`, `sbctl` and `efibootmgr`
and use a fake ESP directory. They cover: try/refresh/install semantics,
BootNext conflict refusal, unrelated `BootOrder` and `BootNext` preservation,
uninstall ownership and later-order preservation, Secure Boot preflight
failure with zero changes, signing success/failure, rollback on signing,
`BootOrder` and entry-creation failures (with and without a previous payload),
journal recovery, ESP search-root detection, project-ID/payload checksum
validation and direct `--payload` installation.

### Secure Boot and recovery notes

- **BitLocker:** have the BitLocker recovery key available before the first
  Windows boot-path test. Changing which boot path Windows starts through can
  trigger a BitLocker recovery prompt. (Automated tests cannot validate a real
  BitLocker configuration.)
- **Secure Boot model:** the payload is a standalone, unsigned GRUB image that
  the installer signs with your existing `sbctl` db key (fallback `sbsign`).
  It is built with GRUB's own lockdown/shim_lock verifiers compiled out so the
  signed image can chainload firmware-verified OS loaders and use embedded
  modules. Firmware still verifies each chainloaded PE image (UKI,
  `bootmgfw.efi`, `grubx64.efi`, etc.). The payload does not enroll keys,
  disable Secure Boot, or bypass firmware verification for targets. Anyone who
  can modify the ESP or replace the signed payload can already affect boot;
  the token-gated unprivileged app never touches the ESP itself.
- **Esc / failure recovery:** `Esc` returns to the generated text fallback
  menu; missing targets or targets rejected under Secure Boot cause GRUB to
  print a diagnostic and return to that menu. The existing bootloader and its
  files are never replaced.

---

## 9. Release pipeline and standalone package

### Prebuilt payload (`scripts/build-boot-entry.sh`)

This is now a **release pipeline** step, not something end users run. It:

1. ensures the pinned GRUB 2.14 build tree and `carousel.mod` exist;
2. temporarily applies (and records exact diffs to
   `artifacts/payload/patches/`) two patches to the pinned source:
   - `0001-disable-signed-image-lockdown-verifiers.patch`: compiles
     `grub-core/kern/efi/init.c`'s Secure Boot lockdown/shim_lock registration
     out for this standalone signed image;
   - `0002-gop-direct-framebuffer-presentation.patch`: makes
     `grub-core/video/efi_gop.c` copy the shadow buffer directly to the linear
     GOP framebuffer (with Blt fallback) and adds the horizontal reveal
     direction used by the carousel;
3. builds `artifacts/payload/GRUBX64.EFI` with `grub-mkstandalone` (`x86_64-efi`,
   `--disable-shim-lock`, `--core-compress=none`, launcher cfg
   `boot-entry/launcher.cfg`, modules: `normal configfile part_gpt part_msdos
   fat ntfs ext2 search search_fs_file search_fs_uuid search_label chain boot
   halt reboot efifwsetup test echo sleep png bitmap efi_gop carousel terminal
   extcmd gettext`);
4. restores the pinned GRUB sources and rebuilds them (an automated test
   checks the source bytes match the tarball again);
5. writes `artifacts/payload/payload.json` (`schema`, `version`, GRUB 2.14,
   tarball SHA-256, target, `builtAt`, `bytes`, `efiSha256`, module list,
   patch list, Secure Boot note, source notice);
6. compiles `boot-entry/sample-project.json` through the normal project
   compiler into `artifacts/boot/EFI/Carousel/` for the QEMU tests/demo.

The pinned GRUB tarball is `third_party/grub-2.14.tar.xz` with SHA-256
`bc8d3c73535b8838d8c8e2654d73edc4e6ae8c8acdb45d5df5dc9a1547446d43`.

### `scripts/build-release.sh`

Options: `--out DIR` (default `artifacts/release`), `--no-tarball`
(stage-only), `--rebuild-payload`, `--copy-runtime`.

The staged package `grub-carousel-<version>-x86_64/` contains:

```text
grub-carousel                         launcher
VERSION
app/                                  loopback server + static UI
generator/                            renderer library/CLI
scripts/install-boot-entry.sh         privileged backend
payload/GRUBX64.EFI                   prebuilt, unsigned, ready-to-sign EFI
payload/payload.json                  version + checksum + pinned build info
payload/patches/                      exact GRUB patches applied
runtime/bin/node                      bundled Node.js runtime (copy of build host node)
runtime/generator/node_modules/       pinned Playwright 1.66.1 package
runtime/ms-playwright/                pinned Chromium Headless Shell 161.0.8219.4 (rev 1260)
LICENSES/                             GRUB GPLv3, Playwright Apache-2.0, Node/Chromium notices
GRUB-SOURCE-NOTICE.md                 GRUB source availability + patch/build info
BUILD-INFO.json                       pinned versions, payload checksums, runtime versions
SHA256SUMS                            checksums of every file in the package
```

The launcher detects `runtime/bin/node`, `runtime/generator/node_modules`,
`runtime/ms-playwright` and `payload/` relative to itself, so the package runs
offline after installation with no system Node, Playwright download, GRUB
sources or compilers. Re-running `scripts/build-release.sh` without
`--rebuild-payload` reuses the existing prebuilt payload (the application only
copies and configures it). By default the script also creates
`grub-carousel-<version>-x86_64.tar.zst` (or `.tar.gz` if `zstd` is absent)
plus its `.sha256`; use `--no-tarball` for staging only.

### Payload security model (documented)

- The prebuilt `GRUBX64.EFI` is unsigned in the package; the installer signs
  it with the user's existing `sbctl` db key (or `sbsign`). The payload is not
  a general-purpose bootloader replacement and contains only GRUB modules
  needed to show cards and chainload chosen targets.
- The build patch disables GRUB's own Secure Boot lockdown verifiers *in this
  standalone image only* because, with no shim, those verifiers refuse to
  chainload OS loaders and file-backed modules even when they are properly
  signed; firmware still enforces image authentication during `LoadImage` for
  chainloaded targets.
- The launcher searches the ESP for `/EFI/Carousel/grub.cfg` and sources it;
  generated `grub.cfg`/`original.cfg` come from fixed templates and validated
  values (no user-supplied shell/GRUB code is evaluated). Custom EFI paths are
  restricted to safe ASCII paths ending in `.efi` and quoted.
- Secure Boot preflight prevents modifying the ESP or firmware entries when
  Secure Boot is enabled and signing is not available.

---

## 10. Verification and test coverage

| Suite | Command | Tests | Focus |
|---|---|---|---|
| Local builder (new) | `scripts/run-local-builder-tests.sh` | 13/13 | profiles, images, project/GRUB generation, ZIP/import safety, server security + full API workflow, real browser UI, installer mocks/rollback/journal, QEMU dynamic modes/fallback/chainload, standalone packaging, RTL sample card |
| Boot entry | `scripts/run-boot-entry-tests.sh` | 3/3 | prebuilt payload checks/manifests/source restore, QEMU sample payload at 2560×1440, installer mocks |
| Phase 1 generator | `scripts/run-phase1-tests.sh` | 11/11 | existing generator `shot`/`bundle` pipeline unchanged |
| Phase 0 runtime | `scripts/run-phase0-tests.sh` | 20/20 | existing GRUB module behavior unchanged |

Local-builder test details (`harness/test_local_builder.py`):

1. `profile_planner_detection` — DRM modes vs EDID preferred timing vs browser
   hint vs default; native-first ordering and dedupe; validation errors.
2. `image_pipeline_upscale_guard_and_composition` — PNG/JPEG/WebP inspection,
   upscale refusal with card/profile identification, explicit allow, contain
   composition (letterboxed portrait, no crop/stretch), neutral vs blurred
   background, profile exclusion, all-excluded error, exact GRUB-safe PNGs.
3. `project_model_and_grub_generation` — manifests/actions, dynamic modes,
   fixed-template configs, UUID + file-search target entries, quoting of
   hostile titles, missing-target error, source containment, boot-target
   validation, schema/field validation.
4. `zip_and_import_safety` — valid/unicode ZIPs, traversal/absolute/drive/
   backslash/symlink/encrypted/method/bomb/truncation/limits, path
   normalization, HTML/CSS dependency analysis, root stripping, titles.
5. `server_security_and_end_to_end_workflow` — loopback binding, no-auth and
   wrong-token 403s, cookie bootstrap flags, CSP/headers/no CORS, Host/Origin
   rejection, traversal/source leakage attempts, project creation, folder/ZIP/
   image/standalone imports, missing-asset message, page selection, thumbnails,
   profile planning + manual correction, missing-target job error, target
   validation, image-upscale job error, successful 6-card × 2-profile
   generation, preview PNG API, stale invalidation.
6. `ui_workflow_end_to_end` — real Chromium UI walkthrough: drop-zone copy,
   folder upload + page picker + thumbnails + inline title edit, target
   selection (presets + custom EFI path + revert), default card, reorder,
   timeout disable, collapsed advanced settings, display detection panel,
   generation progress, preview arrows/keyboard/profile tabs, ready commands
   with real project ID, copy feedback, BitLocker/Secure Boot/Esc notices.
7. `installer_try_and_bootnext_semantics` — project lookup failure no-op, try
   install/sign/BootNext/append order, `systemctl reboot` last line, unrelated
   BootNext conflict refusal with zero mutation, refresh with own BootNext.
8. `installer_install_and_uninstall_preserves_unrelated` — first-position
   order, unrelated BootNext preserved, refresh retargeting, status output,
   uninstall with later BootOrder/entries changes, owned vs unrelated
   BootNext, sbctl remove-file, clean no-op.
9. `installer_secure_boot_preflight_and_rollback` — SB enabled without keys
   stops with zero changes, SB signing success, sign failure rollback without
   and with a previous payload, BootOrder failure rollback, create failure
   rollback, refresh rollback preserving old payload/entry.
10. `installer_esp_detection_checksums_and_recovery` — search-root ESP
    detection, `--payload`, project mismatch refusal, tampered payload
    checksum, incomplete payload, status journal report, journal recovery.
11. `qemu_generated_project_modes_and_chainload` — two real QEMU + OVMF boots:
    native 1024×768 profile first (dynamic `--modes`), navigation pixel match,
    Enter chainloads `/EFI/Test/testapp.efi` through the generated fallback
    entry; second project's first profile 1440×1080 is unsupported by QEMU GOP
    and falls back to 1024×768, then Esc returns to the generated 1280×800 text
    menu.
12. `packaging_standalone_offline` — stages the release package, checks
    required files/licenses/patches/BUILD-INFO/SHA256SUMS, then launches the
    packaged app with a minimal environment (no repo env), verifies the
    process runs with the bundled Node binary and bundled Playwright/Chromium
    paths, imports an HTML card, generates at 320×180, fetches the preview and
    verifies the copied payload matches the prebuilt EFI.
13. `sample_arabic_card_rtl_layout_and_render` — regression check for the
    bundled Arabic sample card: no RTL horizontal overflow or out-of-viewport
    elements at 1024×768 / 1280×720 / 1920×1080 / 2560×1440, isolated LTR
    dimension label, default badge visibility, full compiler render at all
    profiles and right-edge pixel check proving the brand tile/title are not
    clipped.

Evidence from UI runs is saved under
`artifacts/local-builder/runs/ui-e2e/shots/` (`step1.png`, `step2.png`,
`step3-before.png`, `step3-done.png`, `step4.png`) and QEMU screenshots under
`artifacts/local-builder/runs/qemu-generated/shots/`.

### Still requiring real-hardware validation

Automated tests use QEMU/OVMF and mocked firmware tools. Before calling a
release generally supported, still validate on real x86_64 UEFI hardware:
native GOP resolution/EDID detection on the actual laptop/desktop, real Arch
and Windows boots through the generated entries, firmware setup hand-off,
shutdown/reboot, BitLocker recovery behavior, Secure Boot enabled with sbctl
keys, and multi-distribution ESP layouts (`/boot`, `/boot/efi`, `/efi`, systemd
UKIs, shim-based distros). The plan's compatibility boundary applies: GRUB
Carousel chainloads existing distro/OS loaders and does not reproduce distro
boot configurations.

---

## 11. Repository map (local builder additions)

```text
grub-carousel                         new launcher
VERSION                               0.3.0
app/                                  local browser application
generator/lib/{profiles,image,targets,bundle,project}.mjs   new generator modules
generator/cli.mjs                     shot/bundle preserved + project command
boot-entry/launcher.cfg               embedded launcher cfg (unchanged behavior)
boot-entry/sample-project.json        sample project for pipeline/QEMU tests
scripts/build-boot-entry.sh           release payload pipeline
scripts/install-boot-entry.sh         transactional try/install/status/uninstall backend
scripts/build-release.sh              standalone package builder
scripts/run-local-builder-tests.sh    new test suite runner
harness/test_local_builder.py + harness/local_builder_lib.py   new tests/helpers
examples/my-first-card.html           ready-to-import Arabic sample card
docs/local-builder.md                 this document
artifacts/payload/                    prebuilt payload template + patches + payload.json
artifacts/boot/EFI/Carousel/          compiled sample project payload
```
