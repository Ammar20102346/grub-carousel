# Phase 1 — HTML/CSS Card Generator (`carousel-gen`)

**Status:** Implemented and verified. **11/11** automated tests pass
(`artifacts/phase1/test-report.txt`), including a real QEMU + OVMF run whose
2560×1440 framebuffer is **pixel-identical** to the HTML/CSS-rendered PNGs.

`carousel-gen` is a general tool: **author any web page you want** (plain
HTML/CSS/JS, Tailwind, a Vite/React dev server, a static export, …), point the
tool at it, and it captures exact-screen PNG cards and a GRUB bundle.

![QEMU showing generated Arch card](artifacts/phase1/evidence/qemu-arch.png)

## 1. Pinned toolchain

| Component | Pinned value |
|---|---|
| Node.js / npm | 26.15.1 / 12.2.3 |
| Playwright npm package | `1.66.1` (`generator/package.json` + `package-lock.json`) |
| Browser | Chrome Headless Shell `161.0.8219.4` (Playwright `chromium-headless-shell` revision `1260`) |
| Browser provisioning | `scripts/setup-generator.sh` → npm `ci` in `.tools/generator`, browser in `.tools/ms-playwright` (~297 MB), no root |
| Example fonts | IBM Plex Sans Arabic Regular/Medium/SemiBold/Bold, bundled with OFL license (`generator/examples/fonts/`) |
| PNG normalization fallback | Python 3 + Pillow (already required by the Phase 0 harness) |
| Runtime target | Existing `artifacts/grub/carousel.mod` (GRUB 2.14, `x86_64-efi`, unchanged) |
| QEMU / OVMF | Existing `.tools/root` (QEMU 11.2.0-1, `edk2-ovmf 202611-1`) |

Playwright's installer notes Arch is not an officially supported distro and
downloads the Ubuntu 24.04 fallback build; it ran and rendered correctly in
all tests. Browser download requires internet once; rendering afterwards only
needs the local `.tools/ms-playwright` cache.

## 2. CLI

Wrapper: `scripts/carousel-gen.sh` (auto-provisions tools on first run).

### `shot` — one page → one PNG

```bash
scripts/carousel-gen.sh shot page.html --size 2560x1440 --out card.png
scripts/carousel-gen.sh shot http://localhost:5173 --size 1920x1080 --out card.png
scripts/carousel-gen.sh shot https://example.com --size 2560x1440 --out card.png --allow-network
```

- Accepts a local HTML file (relative to the current directory or absolute), a
  local dev-server URL, or a remote `http(s)` URL.
- The **viewport is the card**: captured at exactly `WxH` (`fullPage: false`,
  `deviceScaleFactor: 1`). Scrollbars are hidden (`--hide-scrollbars`).
- `--allow-network` permits arbitrary external hosts (needed for CDN fonts,
  remote images, etc.). `--wait-ms`, `--timeout-ms`, `--animations`, `--id`,
  `--title`, `--verbose` are also available (`--help` for the full list).

### `bundle` — full card set → GRUB bundle

```bash
scripts/carousel-gen.sh bundle \
  --config generator/examples/cards.json \
  --out artifacts/bundle
```

Output:

```text
artifacts/bundle/
  2560x1440/
    manifest.txt
    card-00-bios.png
    card-01-windows.png
    card-02-arch.png
  1920x1080/...
  1024x768/...
  preview.html
```

- Each profile directory gets a manifest in the **existing Phase 0 v1 format**,
  fully compatible with the unchanged `carousel.mod` parser.
- `preview.html` is a self-contained local gallery of every generated card
  (default badge, actions, PNG details, clickable full-size links).
- Re-running `bundle` removes stale `card-XX-*.png` and `manifest.txt` files in
  the profile output folders it manages; unrelated files are preserved.
- `--out` defaults to `artifacts/bundle`; `--config` is required.

### Bundle config (`generator/examples/cards.json`)

```json
{
  "bundle_path": "/boot/grub/carousel",
  "default": "arch",
  "timeout": 0,
  "wait_ms": 0,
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

Root fields:

| Field | Default | Meaning |
|---|---|---|
| `bundle_path` | `/boot/grub/carousel` | GRUB path prefix written into manifest image paths |
| `default` | required | Card id selected initially |
| `timeout` | `0` | Manifest timeout in seconds (`0` = disabled), 0–86400 |
| `profiles` | 2560×1440, 1920×1080, 1024×768 | List of `"WxH"`, `[w,h]`, or `{width,height}`; 1–16 profiles |
| `cards` | required | 1–64 card objects, in carousel display order |
| `allow_network` | `false` | Allow external HTTP(S) requests |
| `wait_ms` | `0` | Extra settle delay after load (0–60000 ms) |
| `timeout_ms` | `30000` | Per-page timeout (1000–300000 ms) |
| `animations` | `"disabled"` | `"disabled"`: Playwright fast-forwards finite CSS animations / cancels infinite ones; `"allow"`: capture the frame after `wait_ms` |

Card fields:

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | `[A-Za-z0-9_.-]`, max 63 chars, unique; stable manifest/image id |
| `title` | no | Neighbor/display title injected as metadata (default: `id`) |
| `subtitle` | no | Extra metadata string |
| `action` | yes | Registry token: `entry:<menu-id>`, `fwsetup`, or `shutdown` |
| `page` | yes | HTML file path/URL, **or** a map `{ "2560x1440": "…", "default": "…" }` to use different pages per profile |

All limits mirror `src/grub/carousel.c` (64 cards, 16 profiles, 63-char ids,
255-char printable manifest paths, 8192 px per axis, 33,554,432 pixels),
so invalid configs fail early with a clear error instead of producing a bundle
GRUB would reject.

Paths in `page` resolve relative to the **config file's directory**; URLs are
used as-is. Profile-map keys must match configured profiles or `"default"`.

## 3. Page contract (any HTML/CSS/JS)

The tool does not require a framework or a particular HTML structure. It just
renders the page at the exact card viewport. Optional hooks:

### `window.CAROUSEL`

Injected before any page script runs, deep-frozen:

```js
{
  id: "arch", title: "Arch Linux", subtitle: "Default Arch boot entry",
  action: "entry:arch-default",
  index: 2, position: 3, total: 3,   // index is 0-based, position is 1-based
  isDefault: true, timeout: 0,
  profile: { width: 2560, height: 1440, label: "2560 × 1440" },
  left:  { id: "windows", title: "Windows" },      // circular previous
  right: { id: "bios",    title: "UEFI Firmware" }, // circular next
  default: { id: "arch", title: "Arch Linux" }
}
```

For standalone `shot`, `id` defaults to `"shot"` (or `--id`), `total` is `1`,
and `left`/`right`/`default` refer to the card itself.

### `[data-carousel-field="…"]`

After `load`, every element carrying this attribute gets its `textContent` set
from the metadata using dotted keys: `id`, `title`, `subtitle`, `action`,
`index`, `position`, `total`, `isDefault`, `timeout`, `profile.label`,
`profile.width`, `profile.height`, `left.id`, `left.title`, `right.id`,
`right.title`, `default.id`, `default.title`. This works with zero page
JavaScript — the bundled example cards use it for neighbor names, profile size
and position.

### Readiness and delays

- `window.carouselReady` — optional Promise (or value) set by the page; the
  renderer awaits it (with `timeout_ms`) before capture. Example: wait for web
  fonts, async data, custom animation frames.
- The renderer also waits for the `load` event, `document.fonts.ready`,
  non-lazy/visible images to complete, `wait_ms`, and two animation frames.
- Offscreen `loading="lazy"` images are skipped so they cannot stall capture.
- Broken images are reported as warnings without aborting the render. Uncaught
  page script errors are warnings too.
- HTTP responses with status ≥ 400 fail with a clear diagnostic.

### Network policy

- Default (`allow_network: false`): requests to `localhost`, `127.0.0.1`,
  `::1`, `*.localhost` and the entry page's own origin are allowed; any other
  `http(s)` request is aborted and the render fails listing the blocked URLs
  plus a hint to bundle assets locally or pass `--allow-network`.
- `file:`, `data:` and `blob:` URLs are local and unaffected.
- `--allow-network` / `"allow_network": true` disables the guard entirely.
- For reproducible bundles, prefer local assets and served/local pages; remote
  pages are supported for convenience.

## 4. Capture and PNG pipeline

For every page/profile pair:

1. Open a fresh browser context: viewport `W×H`, screen `W×H`, DPR `1`.
2. Install the optional network guard and inject `window.CAROUSEL`.
3. `page.goto(url, { waitUntil: "load" })`, reject HTTP ≥ 400 / load timeout.
4. Bind `[data-carousel-field]`, await `window.carouselReady`, images, fonts,
   `wait_ms`, two `requestAnimationFrame` ticks.
5. Fail if any external request was blocked; check screenshot with
   `animations: "disabled"` and `caret: "hide"`, opaque background.
6. Write a temp PNG, validate **IHDR** exact `W×H`, 8-bit, color type 2 (RGB),
   non-interlaced. If Chromium ever emits another legal variant (alpha/palette)
   convert via Pillow `convert("RGB")` and re-validate; wrong dimensions are a
   hard error.
7. Atomically rename into place, then (after all cards in a profile) write its
   manifest atomically.

Chromium headless shell in this pinned setup produced 8-bit RGB non-interlaced
PNGs directly for every test and example; the normalization branch is covered
by `png_normalization_fallback`.

No manifest changes were made for checksums yet — Phase 0's parser only accepts
`version/profile/default/timeout/cards/card`, so the generator emits exactly
that. Checksums belong to the Phase 2 runtime hardening.

## 5. Adopted card set (bundled examples)

**The three cards generated by the bundled pages are the adopted Phase 1 set:**

| Order | Card id | Title | Action (current) | Accent theme |
|---|---|---|---|---|
| 0 | `bios` | UEFI Firmware | `fwsetup` | orange → rose |
| 1 | `windows` | Windows | `entry:windows-test` | emerald → cyan |
| 2 | `arch` | Arch Linux (**default**) | `entry:arch-default` | cyan → indigo |

They are rendered at all three profiles (2560×1440, 1920×1080, 1024×768). The
adopted bundle is stored at `artifacts/bundle/` (9 PNGs, 3 `manifest.txt`
files, `preview.html`); approved screenshots are under
`artifacts/phase1/evidence/`. The actions still point at the Phase 0
test-wrapper entry ids; Phase 3 replaces them with the real Arch/Windows menu
ids or synchronized action fragments.

`generator/examples/` remains the editable source for the adopted set:

- `pages/arch.html`, `pages/windows.html`, `pages/bios.html` — full-screen
  cards with per-OS accent palette (cyan/indigo, emerald/cyan, orange/rose),
  glass icon tile, large title, Arabic subtitle, CTA, hero ring/emblem,
  neighbor pills populated via `data-carousel-field`, animated position dots
  generated by `card.js`, and keyboard hints footer.
- `style.css` — shared styles built around `--u: min(0.039063vw, 0.069444vh)`
  (= 1 px at 2560×1440). All sizes/spacing scale with the viewport so
  2560×1440, 1920×1080 and 1024×768 look right; a 4:3 media query increases
  the type/spacing scale for 1024×768.
- `card.js` — sets `body.is-default` (shows the Default badge) and draws the
  position dots from `window.CAROUSEL`.
- `fonts/` — local IBM Plex Sans Arabic (Regular/Medium/SemiBold/Bold) plus
  `license.txt`; referenced with relative `@font-face` URLs so the cards
  render offline and Arabic shaping is done by Chromium/HarfBuzz.
- `cards.json` — example bundle config. The sample actions (`fwsetup`,
  `entry:windows-test`, `entry:arch-default`) match the Phase 0 test wrapper's
  menu entries; change them for your real `grub.cfg` ids.

The three example pages were checked visually at all profiles; evidence:
`artifacts/phase1/evidence/qhd-*.png`, `1080p-arch.png`, `1024x768-*.png`.

## 6. Verification

Last run: `11/11 tests passed in 25.1s`
(`scripts/run-phase1-tests.sh`, report at `artifacts/phase1/test-report.txt`).
Per-test workdirs live under `artifacts/phase1/runs/<name>/`.

| Test | What it proves |
|---|---|
| `shot_arbitrary_html_multi_size` | Arbitrary HTML page with external local CSS + PNG asset, shot at 2560×1440 and 1024×768; exact pixel colors for background, box and image; relative page/output paths from page dir and absolute paths from repo root; PNG exact RGB8 non-interlaced |
| `window_metadata_and_field_binding` | 3-card bundle at 640×360 where the page JS asserts every `window.CAROUSEL` field (current, circular left/right, profile, timeout, default, action) and a MutationObserver asserts `data-carousel-field="left.title"` binding; pixel checks confirm success/failure colors on every card |
| `readiness_fonts_arabic_and_wait_ms` | `window.carouselReady` promise gates the screenshot; local `@font-face` loads, `document.fonts.check` passes, Arabic text renders (thousands of glyph pixels); `--wait-ms 500` delays capture until a 300 ms timer changes the page |
| `bundle_examples_all_profiles` | Full example config → 3 cards × 3 profiles; all 9 PNGs exact dimensions and non-blank; manifests match expected `version/profile/default/timeout/cards/card` lines and GRUB paths; preview HTML lists all 9 images with existing targets and marks the default card |
| `deterministic_render` | Two independent shots of the example Arch page at 1024×768 have identical SHA-256 |
| `per_profile_pages_and_cleanup` | Per-profile page map uses `640x360` page for 640×360 and `default` page for 1280×720; colors match; manifest paths match config; stale generated PNG removed on rebuild while an unrelated file is kept |
| `local_http_dev_server` | Shot from a real local `http://127.0.0.1` dev server succeeds without `--allow-network`; missing URL returns HTTP 404 failure and leaves no PNG |
| `blocked_external_request` | Page loading `https://example.invalid/remote.png` fails by default with `blocked external request`, the URL, and the `--allow-network` hint; no output file left |
| `png_normalization_fallback` | `finalizePng` converts an RGBA PNG to exact 8-bit RGB non-interlaced and rejects wrong dimensions |
| `config_and_cli_validation` | Clear exit-2 errors for unknown action, duplicate id, missing default, missing page file, missing profile page mapping, unknown card field, bundle path with spaces, malformed JSON, missing `--size`, oversized dimensions, invalid `--animations`, unknown command |
| `qemu_displays_generated_bundle` | Real QEMU + OVMF boot with the generator-built example bundle on a 64 MiB ESP: default Arch card appears at 2560×1440; framebuffer matches generated PNGs **pixel-for-pixel** (`match fraction == 1.0`), `→` wraps Arch→BIOS, `→` BIOS→Windows, `←` Windows→BIOS, each frame pixel-identical; `Esc` logs fallback and restores the 1280×800 original text menu; serial markers confirm profile and card transitions |

### Evidence files

- `artifacts/phase1/evidence/qhd-arch.png`, `qhd-windows.png`, `qhd-bios.png`
- `1080p-arch.png`, `1024x768-arch.png`, `1024x768-bios.png`
- `qemu-arch.png`, `qemu-bios.png`, `qemu-windows.png` — QEMU framebuffer
  screenshots (identical to the rendered cards)
- `original-menu-after-generated.png` — 1280×800 text menu after `Esc`
- `artifacts/bundle/` — generated example bundle (`manifest.txt` per profile +
  `preview.html`)
- `artifacts/phase1/test-report.txt` — last full run

### Open gaps / not in Phase 1

- Manifest checksum fields/verification and extra runtime hardening are Phase 2
  (the Phase 0 module accepts only the current v1 manifest).
- Binding generator cards to real generated Arch/Windows `grub.cfg` entries
  (stable ids or synchronized actions) is Phase 3.
- Real-hardware validation (native QHD GOP, firmware setup, power-off, BitLocker,
  Secure Boot disabled, real Arch/Windows boot) remains Phase 4/5.
- Browser capture is viewport-only by design; pages taller than the viewport
  are cropped to the first screen. Pages using JS frameworks must be served (or
  built to static files loadable via `file://`) — browser CORS rules for
  `fetch()` on `file://` still apply.
- Static remote dependencies need `--allow-network`; for reproducible cards
  vendor fonts/images locally.
- Determinism depends on the page: timers/random data/animations can vary
  unless awaited via `window.carouselReady` or `wait_ms`; CSS animations are
  fast-forwarded/disabled by default.
- The default page color scheme is Chromium's light scheme unless the page
  styles itself (the example pages style everything explicitly).

## 7. Reproduce

```bash
scripts/setup-generator.sh            # once; provisions Playwright + headless shell
scripts/carousel-gen.sh bundle --config generator/examples/cards.json --out artifacts/bundle
scripts/run-phase1-tests.sh           # 11 tests, ~25 s (includes one QEMU/OVMF run)
python3 harness/test_phase1.py bundle qemu   # filtered subset
```
