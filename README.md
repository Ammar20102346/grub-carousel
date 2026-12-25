# GRUB Carousel

## شو يعمل هذا المشروع؟

**GRUB Carousel** يحوّل صفحات HTML والمجلدات وملفات ZIP والصور إلى **بطاقات PNG** تظهر كقائمة إقلاع رسومية داخل **GRUB UEFI**:

- الواجهة عبارة عن تطبيق محلي يفتح في متصفحك، تختار فيه الملفات وتسحبها وتعاين البطاقات وتعدّل عناوينها وترتيبها.
- لكل بطاقة تختار **هدف إقلاع** يدوياً: توزيعة Linux عبر محمّل EFI الموجود عندها أو UKI، أو Windows Boot Manager، أو مسار EFI مخصص، أو UEFI Firmware Setup، أو Restart، أو Shut Down.
- أثناء الإقلاع تتنقل بين البطاقات بـ `←`/`→`، وتضغط `Enter` لتنفيذ هدف البطاقة، و`Esc` للرجوع إلى القائمة النصية الاحتياطية، و`q` لإيقاف الجهاز. يوجد مؤقت إقلاع تلقائي للبطاقة الافتراضية (يمكن تعطيله).
- بعد التوليد يعطيك التطبيق أمرين جاهزين للنسخ:
  - **تجربة مرة واحدة:** `sudo grub-carousel try <project-id>` — يستخدم UEFI `BootNext` للإقلاع التالي فقط، ويترك الإقلاع الافتراضي كما هو.
  - **تثبيت دائم:** `sudo grub-carousel install <project-id>` — يجعل GRUB Carousel أول خيار في `BootOrder` مع الحفاظ على المحمّل القديم وكل الملفات والإدخالات الأخرى.
  - أوامر إدارة إضافية: `sudo grub-carousel status` و `sudo grub-carousel uninstall` (تحذف فقط ما يملكه GRUB Carousel).
- كل شيء محلي: التطبيق والخادم يعملان على `127.0.0.1` برمز وصول لكل تشغيل، والرندر يتم بـ Chromium محلي. **لا يتغير شيء في النظام** إلا عندما تنفّذ أنت أحد أوامر `sudo` التي تظهر لك.
- الأوامر لا تعيد تشغيل الجهاز تلقائياً؛ بعد نجاحها تطبع `systemctl reboot` لتشغيله أنت. وإذا كان Secure Boot مفعّلاً والتوقيع غير متاح، يتوقف المثبّت قبل أي تعديل (لا يعطّل Secure Boot ولا يسجّل مفاتيح).

**الحدود:** x86_64 UEFI فقط (لا Legacy BIOS ولا ARM)؛ مشاريع ويب ثابتة (HTML/CSS/JS/صور/خطوط) بدون تشغيل `npm install` أو dev server تلقائياً؛ لا يفكّك أنظمة التشغيل بل يعمل Chainload لمحمّلاتها/UKI الموجودة. **قبل أول تجربة لإقلاع Windows، جهّز مفتاح استرداد BitLocker.**

## كيف تشغّله؟

### المتطلبات

- Arch Linux (أو توزيعة مشابهة) بصلاحيات مستخدم عادي.
- `node` ≥ 20 و `npm`، `python3` مع Pillow، `gcc`/`make`/`bison`/`flex`/`autoconf`، `sfdisk`، `bsdtar`.
- اتصال إنترنت **مرة واحدة** لتنزيل Playwright/Chromium المثبّتين (وملف GRUB المثبّت موجود أصلاً في `third_party/`).
- لا تحتاج root للبناء أو التشغيل؛ `sudo` يُستخدم فقط للأوامر التي تعدّل الـ ESP/UEFI.

### تشغيل سريع من المستودع

```bash
git clone https://github.com/Ammar20102346/grub-carousel.git
cd grub-carousel

# مرة واحدة: تجهيز Playwright + Chromium تحت .tools/
scripts/setup-generator.sh

# بناء حمولة GRUB 2.14 الجاهزة (أول مرة فقط، ثم يعاد استخدامها)
scripts/build-boot-entry.sh

# اجعل المشغّل متاحاً على PATH حتى تعمل أوامر sudo المنسوخة من التطبيق
sudo ln -sf "$PWD/grub-carousel" /usr/local/bin/grub-carousel

# افتح المتصفح على التطبيق المحلي
./grub-carousel
```

التطبيق يطبع عنواناً مثل `http://127.0.0.1:<port>/?token=...` ويفتح المتصفح الافتراضي تلقائياً (`--no-open` يمنع الفتح، `--port N` يثبّت المنفذ).

### الاستخدام من المتصفح (4 خطوات)

1. **Add cards:** اسحب/اختر ملف HTML مستقل، مجلد مشروع، ملف ZIP، أو صور PNG/JPEG/WebP. توجد بطاقة عربية جاهزة للتجربة في [`examples/my-first-card.html`](examples/my-first-card.html). إذا وُجدت عدة صفحات HTML تختار أيها يصبح بطاقة.
2. **Arrange & assign:** رتّب البطاقات، عدّل العناوين، اختر البطاقة الافتراضية والمؤقت، واختر **Boot target** لكل بطاقة (لا يُعيَّن تلقائياً).
3. **Generate:** راجع المقاسات المكتشفة (الأصلية + الاحتياطية) واختر ما يلزم للصور الصغيرة، ثم اضغط **Generate cards** وشاهد التقدّم لكل بطاقة × مقاس والمعاينة التفاعلية.
4. **Ready:** انسخ أحد الأمرين:

```bash
sudo grub-carousel try carousel-xxxxxxxx       # تجربة للإقلاع التالي فقط
sudo grub-carousel install carousel-xxxxxxxx   # تثبيت دائم كخيار أول
```

### حزمة مستقلة (بدون Node أو GRUB على جهاز المستخدم)

```bash
scripts/build-release.sh
artifacts/release/grub-carousel-0.3.0-x86_64/grub-carousel
```

تُنشئ الحزمة (وملف `.tar.zst` مع `.sha256`) وتحتوي على المشغّل، التطبيق، Node مرفق، Playwright/Chromium المثبّتين، وحمولة `GRUBX64.EFI` الجاهزة للتوقيع، والتراخيص والباتشات و`SHA256SUMS`. المستخدم النهائي لا يحتاج Node أو GCC أو مصادر GRUB، والحزمة تعمل offline بعد نقلها.

### اختبارات للتأكد أن كل شيء يعمل

```bash
scripts/run-local-builder-tests.sh   # 13 اختباراً: التطبيق، الواجهة، المثبّت، QEMU، الحزمة
scripts/run-boot-entry-tests.sh      # 3 اختبارات للحمولة النموذجية
scripts/run-phase1-tests.sh          # 11 اختباراً للمولّد
scripts/run-phase0-tests.sh          # 20 اختباراً لوقت تشغيل GRUB
```

## كيف يعمل؟

```text
المتصفح (الواجهة)  ⇄  خادم محلي 127.0.0.1 + token
        │
        ├─ استيراد HTML/مجلد/ZIP/صور  →  ~/.local/share/grub-carousel/projects/<id>/sources/
        │     (فحص مسارات آمن، حماية ZIP من traversal/symlinks/bombs، تحليل اعتماديات HTML)
        │
        ├─ Step 2  →  project.json (بطاقات، ترتيب، أهداف إقلاع يدوية، مقاسات، إعدادات)
        │
        ├─ Step 3  →  مولّد المشروع (generator/lib)
        │     • مقاسات العرض من DRM/EDID (أو معلومات المتصفح كاحتياط) + مقاسات احتياطية
        │     • كل صفحة HTML تُرسم مستقلة لكل مقاس عبر Playwright/Chromium في سياق معزول
        │     • الصور تُركّب contain بدون تمديد/قص (خلفية محايدة أو ضبابية) مع منع التكبير الصامت
        │     • التحقق من PNG: أبعاد مضبوطة، 8-bit RGB، non-interlaced
        │     • ينتج GRUBX64.EFI (منسوخ من القالب الجاهز) + bundle/<profile>/manifest.txt + PNGs
        │       + grub.cfg و original.cfg مولّدين من قوالب ثابتة + build-info.json ببصمات SHA-256
        │
        └─ Step 4  →  try/install
              scripts/install-boot-entry.sh (كـ root):
                التحقق من الحمولة والبصمات → إيجاد ESP → فحص Secure Boot والتوقيع → staging ونسخة احتياطية
                → توقيع GRUBX64.EFI (sbctl/sbsign) → إنشاء إدخال UEFI → تحديث BootOrder/BootNext
                → حذف الإدخالات القديمة → commit؛ وأي فشل يعيد كل شيء عبر journal + rollback
```

- **GRUB runtime (`src/grub/carousel.c`):** وحدة GRUB 2.14 (`x86_64-efi`) تعرض PNG ملء الشاشة، تنتقل بين البطاقات، تنفّذ هدف البطاقة عبر `entry:<id>` أو `fwsetup` أو `shutdown`، وتعيد القائمة النصية عند `Esc` أو أي فشل.
- **توليد القائمة:** `original.cfg` يحتوي إدخالاً ثابتاً لكل هدف EFI: يبحث أولاً عن القسم بـ UUID ثم بـ `search --file`، ثم `chainloader`؛ وإذا كان الملف مفقوداً يطبع رسالة واضحة ويعود للقائمة. Secure Boot يبقى يتحقق من صور الإقلاع المتسلسلة.
- **الحمولة (`scripts/build-boot-entry.sh`):** تُبنى مرة واحدة في خط الإصدار من GRUB 2.14 المثبّت مع تعديلين موثّقين في `artifacts/payload/patches/`؛ التطبيق ينسخ `GRUBX64.EFI` فقط ولا يبني GRUB.
- **المثبّت (try/install):** `try` يضيف الإدخال في نهاية `BootOrder` ويضبط `BootNext` (يتوقف إذا كان هناك `BootNext` آخر مثبت)؛ `install` يضع الإدخال أولاً ويحافظ على ترتيب البقية؛ `uninstall` يحذف فقط إدخالات وملفات GRUB Carousel. كل ذلك مع staging وجورنال وrollback.
- **التخزين:** المشاريع في `~/.local/share/grub-carousel/projects/<id>/` (`project.json`، `sources/`، `thumbs/`، `payload/`). الصور المعروضة في المتصفح هي PNG مولّدة فقط؛ لا يُحقن HTML المستورد داخل صفحة التطبيق.

التفاصيل الكاملة (نموذج المشروع، الأمان، واجهة المثبّت، الحزم، الاختبارات، وملاحظات العتاد الحقيقي): [`docs/local-builder.md`](docs/local-builder.md).

## الحالة (Status)

- **Phase 0 — GRUB feasibility spike:** passed in QEMU + OVMF (`20/20` tests,
  `artifacts/phase0/test-report.txt`). See [`docs/phase0.md`](docs/phase0.md).
- **Phase 1 — HTML/CSS card generator (`carousel-gen`):** implemented and
  verified (`11/11` tests including a real QEMU/OVMF boot,
  `artifacts/phase1/test-report.txt`). See [`docs/phase1.md`](docs/phase1.md).
- **Local builder — simplified release flow:** implemented and covered by
  `13/13` automated tests (`scripts/run-local-builder-tests.sh`,
  `artifacts/local-builder/`): loopback browser app with per-launch token,
  drag-and-drop/folder/ZIP/image import, manual boot-target assignment,
  native-first display profile planner with fallbacks, image upscaling
  guards, generated manifests + dynamic `grub.cfg`/`original.cfg`, image and
  browser UI tests, transactional `try` / `install` / `status` / `uninstall`
  installer with Secure Boot preflight + rollback, two QEMU/OVMF boot runs
  (dynamic modes, GOP fallback, generated-entry chainload, Esc menu), and the
  offline standalone package. See [`docs/local-builder.md`](docs/local-builder.md).
- **Earlier test UEFI boot entry:** was verified on the laptop with Secure
  Boot enabled at native **2560×1440** (the Arch UKI chainload from the
  carousel works); its design notes and hardware findings remain in
  [`docs/boot-entry.md`](docs/boot-entry.md). The launcher/installer surface
  is now the simplified `grub-carousel try|install|status|uninstall` flow
  documented in [`docs/local-builder.md`](docs/local-builder.md).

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
cd /home/ammar/Projects/grub-carousel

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
- **Real-hardware display note:** on the test laptop (NVIDIA RTX 5060 GOP +
  AMI firmware), stock `efi_gop` Blt did not present frames, and EFI console
  output after switching GOP mode made the firmware console reclaim the
  display (showing only the top-left 1024×768 region of the card stretched
  across the screen). The boot-entry payload writes the shadow framebuffer
  directly to GOP memory and runs carousel silently (no `--verbose`, no
  console output after mode selection), which displays the full **native
  2560×1440** card; 1920×1080, 1280×720 and 1024×768 profiles remain fallbacks.
  Do not enable `--verbose` for the real boot entry. See
  `docs/boot-entry.md`.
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
  or enrolls keys. Verified in QEMU/OVMF and mocked-root installer tests; real
  Secure Boot hardware evidence is in `docs/boot-entry.md`.

Details, security notes, evidence and caveats: [`docs/boot-entry.md`](docs/boot-entry.md).

## What is verified

Phase 0 runtime (GRUB 2.14 module built against the exact pinned tree):

- GOP display-profile selection at **2560×1440**, **1920×1080**, **1024×768**
  with fallback and clear no-mode diagnostics.
- Full-screen PNG card display, circular `←`/`→` navigation (1, 2, 3, 8
  cards), default card by id, unknown keys ignored, optional timeout that
  resets on navigation.
- `Enter` actions: existing menu entry by id (`entry:<id>`), `fwsetup`
  (`--is-supported` check + real OVMF hand-off), `halt` (`q`/`Q` power off).
- `Esc` restores the text console and opens the functional original menu;
  failure paths (missing/corrupt PNGs, wrong dimensions, bad manifests,
  missing entries, missing `halt`, unsupported modes) fall back safely with
  diagnostics instead of blank screens/reboot loops.
- Chainloader semantics proven: module performs the explicit `boot` step after
  `chainloader`; tested by booting a standalone EFI app.

Phase 1 generator:

- Renders arbitrary local/URL pages at exact profiles; verified pixel colors,
  external local assets, HTTP dev server, fonts/Arabic, readiness promise,
  `--wait-ms`, metadata + field binding, per-profile pages, stale cleanup.
- Blocks external network by default with clear diagnostics; deterministic
  output (identical SHA-256 on repeated renders); config/CLI validation errors.
- Full example bundle: 9 PNGs + 3 manifests + preview; manifests expected
  lines verified.
- QEMU + OVMF boot of the generated bundle: framebuffer **pixel-identical**
  (match fraction `1.0`) to generated cards for Arch → BIOS → Windows → BIOS;
  `Esc` restores the 1280×800 original menu.

Local builder (new):

- Display-profile planning from DRM/EDID/modes with browser fallback and
  deduplicated fallbacks; manual correction; `--modes` order verified in QEMU.
- Image header inspection (PNG/JPEG/WebP), upscale refusal/allow/exclude
  policy, contain composition (no stretch/crop) with neutral/blur backgrounds,
  exact-size RGB8 non-interlaced PNG validation.
- Versioned `project.json` validation + generated manifests/`grub.cfg`/
  `original.cfg`, UUID-first/file-fallback target entries, escaping and
  path/UUID validation, `build-info.json` checksums.
- ZIP/path traversal/symlink/bomb/limits rejection and HTML dependency
  analysis; standalone HTML missing-asset message.
- Loopback server security (127.0.0.1 binding, token auth, cookie flags,
  CSP/headers/no CORS, Host/Origin checks) plus full API workflow (folder/ZIP/
  image imports, page selection, thumbnails, profile planning, job progress/
  failures per card+profile, generation, preview PNG API).
- Real Chromium UI walkthrough (folder upload, page picker, titles, targets
  incl. custom EFI, default, reorder, timeout disable, detection panel,
  generation, preview arrows/tabs/keyboard, ready commands + copy feedback).
- Transactional installer tests: try/refresh/install semantics, BootNext
  conflict refusal, unrelated order/BootNext preservation, uninstall
  ownership, Secure Boot preflight no-op, signing/order/create failure
  rollback, journal recovery, checksum/project validation, ESP detection.
- Two additional QEMU/OVMF boots of generated projects: dynamic native-first
  modes, GOP fallback when first profile is unsupported, Enter chainload of a
  real EFI test app through a generated target entry, Esc to generated menu.
- Standalone release package staged and launched with only its bundled Node
  runtime, pinned Playwright/Chromium and prebuilt EFI template to import,
  generate, preview and verify payload SHA-256 offline.
- Bundled Arabic sample card (`examples/my-first-card.html`) laid out cleanly
  at all four profiles (no RTL horizontal overflow/clipping), with a rendered
  PNG regression check for the right-edge brand tile and padding.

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

`.tools/` holds locally extracted Arch packages for QEMU 11.2.0 / OVMF
`edk2-ovmf 202611-1` / mtools 4.0.50, plus the local Playwright package
(`.tools/generator`) and Chromium headless shell (`.tools/ms-playwright`,
Chrome Headless Shell 161.0.8219.4 / revision 1260). No root is required.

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

Requirements: Arch Linux userland, `gcc`, `make`, `bison`, `flex`, `autoconf`,
`node` ≥ 20 + `npm`, `python3` + Pillow, `sfdisk`, `bsdtar`, KVM access
(`/dev/kvm`), and internet access once for tool/browser provisioning. No root
is required.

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
- **Real-hardware validation:** native QHD GOP/EDID on the actual target
  machines, real Arch/Windows boots through generated target entries, firmware
  setup hand-off, power-off/ACPI behavior, BitLocker recovery with a real key,
  and multi-distribution ESP layouts. Automated evidence is QEMU/OVMF plus
  mocked firmware tools; the earlier laptop hardware findings are in
  [`docs/boot-entry.md`](docs/boot-entry.md).
- **Compatibility boundary:** x86_64 UEFI only; no Legacy BIOS/ARM; GRUB
  Carousel chainloads existing distribution/OS loaders or UKIs and does not
  reproduce their kernel/initramfs/root configuration. Static web projects
  only in the browser app (no automatic npm/dev-server/framework builds).
