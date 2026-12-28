# GRUB Carousel

[English](README.md) | **العربية**

[![License: GPL-3.0-only](https://img.shields.io/badge/license-GPL--3.0--only-blue)](LICENSE)
[![GRUB](https://img.shields.io/badge/GRUB-2.14%20UEFI-6DB33F)](https://www.gnu.org/software/grub/)
[![Platform](https://img.shields.io/badge/platform-x86__64%20UEFI-lightgrey)](#)
[![Node](https://img.shields.io/badge/Node-%E2%89%A520-339933?logo=node.js&logoColor=white)](https://nodejs.org)

## شو يعمل هذا المشروع؟

**GRUB Carousel** يحوّل صفحات HTML والمجلدات وملفات ZIP والصور إلى **بطاقات PNG** تظهر كقائمة إقلاع رسومية داخل **GRUB UEFI**:

| الواجهة المحلية — إضافة البطاقات | الواجهة — جاهز للإقلاع | داخل GRUB UEFI (QEMU) |
| --- | --- | --- |
| <img src="docs/screenshots/builder-add-cards.png" width="280" alt="الواجهة المحلية: إضافة البطاقات"> | <img src="docs/screenshots/builder-ready.png" width="280" alt="الواجهة المحلية: جاهز مع أوامر التجربة والتثبيت"> | <img src="artifacts/phase1/evidence/1080p-arch.png" width="280" alt="بطاقة Arch Linux المولّدة تعمل داخل GRUB UEFI في QEMU"> |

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

ما تبغى تبنيها بنفسك؟ حمّل الحزمة الجاهزة (`grub-carousel-0.3.0-x86_64.tar.zst` + `.sha256`) من [Releases](https://github.com/Ammar20102346/grub-carousel/releases)، أو ابنِها محلياً:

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

- **Phase 0 — وقت تشغيل GRUB:** وحدة GRUB والتنقل والأهداف والمؤقت والقائمة الاحتياطية مطبّقة ومغطّاة باختبارات QEMU + OVMF. التفاصيل: [`docs/phase0.md`](docs/phase0.md).
- **Phase 1 — مولّد البطاقات `carousel-gen`:** مطبّق ومغطّى باختبارات QEMU/OVMF. التفاصيل: [`docs/phase1.md`](docs/phase1.md).
- **التطبيق المحلي (Local builder):** مطبّق ومغطّى باختبارات `scripts/run-local-builder-tests.sh`: تخطيط المقاسات، الصور ومنع التكبير الصامت، توليد GRUB والـ manifests، أمان ZIP والاستيراد، أمان السيرفر المحلي ومسار API كامل، واجهة Chromium، المثبّت (try/install/status/uninstall + Secure Boot + rollback + journal)، إقلاع QEMU/OVMF بحمولة مولّدة، الحزمة المستقلة offline، واختبار البطاقة العربية (RTL). التفاصيل: [`docs/local-builder.md`](docs/local-builder.md).
- **إدخال إقلاع UEFI:** أوامر `grub-carousel try|install|status|uninstall` هي الواجهة المدعومة، وملاحظات Secure Boot والعتاد في [`docs/boot-entry.md`](docs/boot-entry.md).

## تفاصيل إضافية عن التطبيق المحلي

- **المدخلات:** ملف HTML مستقل، مجلد مشروع، ملف ZIP (HTML/CSS/JS/صور/خطوط)، وصور PNG/JPEG/WebP. تُحفظ المسارات النسبية، وتُفحص الاعتماديات المفقودة، وتُرفض ملفات HTML المستقلة التي تشير لملفات غير مرفقة معها برسالة واضحة. مشاريع ويب **ثابتة فقط**؛ لا يشغّل `npm install` أو dev server أو بناء أطر عمل.
- **أهداف الإقلاع:** تُكتشف المحمّلات الموجودة على ESP وإدخالات الفيرموير للقراءة فقط (Linux loader/UKI، Windows Boot Manager) وتُضاف خيارات UEFI Firmware Setup / Restart / Shut Down ومسار EFI مخصص. **لا يُعيَّن أي هدف تلقائياً**؛ يجب اختيار هدف لكل بطاقة قبل التوليد.
- **مقاطع العرض (Profiles):** الكشف من DRM/EDID أولاً، ثم معلومات المتصفح كاحتياط ثانٍ، ثم افتراضي 1920×1080؛ الأصلية أولاً ثم مقاسات احتياطية بدون تكرار (1920×1080، 1280×720، 1024×768). يمكن التصحيح اليدوي. تُمرَّر القائمة المرتبة إلى GRUB الذي يختار أول وضع GOP مطابق تماماً.
- **الصور:** تُقرأ أبعادها قبل التوليد؛ تُركَّب `contain` بدون تمديد أو قص مع خلفية محايدة أو ضبابية؛ لا يوجد تكبير صامت، وعند الحاجة يظهر خيار: صورة أكبر / السماح بالتكبير / استبعاد المقاس من كل الكاروسيل.
- **HTML:** كل صفحة تُرسم مستقلة لكل مقاس عبر Playwright/Chromium في سياق معزول، مع منع الشبكة الخارجية افتراضياً (يمكن تفعيلها من الإعدادات المتقدمة). شبكة التطبيق المحلي تسمح فقط لملفات المشروع وlocalhost.
- **الأمان:** السيرفر يستمع على `127.0.0.1` فقط بمنفذ عشوائي ورمز وصول لكل تشغيل (كوكي HttpOnly/SameSite=Strict)، فحص Host/Origin، CSP صارمة، بدون CORS، ويرفض العمل كـ root. الاستيراد لا يُحقن في صفحة التطبيق؛ المعاينات مجرد PNG مولّدة. حماية ZIP من path traversal والـ symlinks والملفات المشفّرة وZIP64 وdecompression bombs وحدود العدد/الحجم.
- **الحزمة المستقلة:** `scripts/build-release.sh` ينتج `artifacts/release/grub-carousel-<version>-x86_64/` مع Node مرفق + Playwright/Chromium + `GRUBX64.EFI` + باتشات + تراخيص + `SHA256SUMS` + `.tar.zst`. المستخدم النهائي لا يحتاج Node/GCC/GRUB.
- **المثبّت:** `try` يضيف الإدخال آخر `BootOrder` ويضبط `BootNext` (يتوقف إذا كان هناك `BootNext` آخر مثبّت)؛ `install` يضعه أولاً ويحافظ على ترتيب البقية؛ `uninstall` يحذف فقط إدخالات وملفات GRUB Carousel ويترك تغييرات المستخدم اللاحقة. كل العمليات عبر staging + journal + rollback، مع فحص Secure Boot قبل أي تعديل وتوقيع `GRUBX64.EFI` عبر `sbctl` (أو `sbsign`).

## توليد البطاقات من سطر الأوامر (اختياري)

أداة `carousel-gen` تبقى متاحة للاستخدام المتقدم (ملفات محلية، dev server، أو روابط URL):

```bash
# صورة واحدة لمقاس محدد
scripts/carousel-gen.sh shot page.html --size 2560x1440 --out card.png

# حزمة كاملة (بطاقات × مقاسات + manifests + preview)
scripts/carousel-gen.sh bundle --config generator/examples/cards.json --out artifacts/bundle

# تصريف project.json يدوياً
node generator/cli.mjs project --config boot-entry/sample-project.json --out artifacts/boot/EFI/Carousel
```

راجع [`docs/phase1.md`](docs/phase1.md) لتفاصيل الإعدادات (`cards.json`) وشروط الصفحة (`window.CAROUSEL`، `data-carousel-field`، `window.carouselReady`) وسياسة الشبكة.

## تجربة المشروع النموذجي

يوجد مشروع نموذجي في `boot-entry/sample-project.json` (3 بطاقات: UEFI Firmware، Windows Boot Manager، Arch Linux UKI؛ 4 مقاسات؛ مؤقت 10 ثوانٍ). بعد `scripts/build-boot-entry.sh`:

```bash
sudo ./grub-carousel try sample-carousel       # تجربة للإقلاع التالي فقط (BootNext)
sudo ./grub-carousel install sample-carousel   # تثبيت دائم كأول إدخال
sudo ./grub-carousel status
sudo ./grub-carousel uninstall
```

أوامر `try`/`install` لا تعيد التشغيل تلقائياً؛ بعد نجاحها:

```bash
systemctl reboot
```

## الاختبارات والتحقق

| المجموعة | الأمر | العدد | ماذا تغطي |
|---|---|---|---|
| Local builder | `scripts/run-local-builder-tests.sh` | 13/13 | المقاسات، الصور، المشروع وGRUB، ZIP/الاستيراد، أمان السيرفر + API، واجهة Chromium، المثبّت وrollback/journal، QEMU (مقاسات ديناميكية + fallback + chainload)، الحزمة المستقلة، بطاقة RTL |
| Boot entry | `scripts/run-boot-entry-tests.sh` | 3/3 | الحمولة المبنية والباتشات والـ manifests، إقلاع QEMU للحمولة النموذجية، المثبّت الوهمي |
| Phase 1 | `scripts/run-phase1-tests.sh` | 11/11 | مولّد `shot`/`bundle` وسلوكه |
| Phase 0 | `scripts/run-phase0-tests.sh` | 20/20 | وحدة GRUB runtime في QEMU/OVMF |

التقارير: `artifacts/local-builder/test-report.txt`، `artifacts/boot-entry/test-report.txt`، `artifacts/phase0/test-report.txt`، `artifacts/phase1/test-report.txt`. صور الواجهة وQEMU: `artifacts/local-builder/runs/`.

## بنية المستودع (مختصر)

```text
grub-carousel                  المشغّل: التطبيق المحلي + أوامر try/install/status/uninstall
app/                           خادم loopback + واجهة المتصفح (4 خطوات)
generator/                     cli.mjs + lib (config, render, png, profiles, image, targets, bundle, project)
src/grub/carousel.c            وحدة GRUB 2.14 (x86_64-efi)
boot-entry/                    launcher.cfg + sample-project.json
scripts/                       build-grub, setup-generator, build-boot-entry, install-boot-entry,
                               build-release, carousel-gen, run-*-tests
harness/                       اختبارات Python (phase0, phase1, boot_entry, local_builder)
examples/my-first-card.html    بطاقة عربية جاهزة للتجربة
docs/                          phase0.md, phase1.md, boot-entry.md, local-builder.md
artifacts/                     الحمولة المولّدة، الأدلة، التقارير (معظم runs/ وأدوات .tools مستثناة من git)
third_party/                   أرشيف GRUB 2.14 المثبّت + sha256 + sig
```

## ملاحظات مهمة وحدود

- **BitLocker:** جهّز مفتاح الاسترداد قبل أول تجربة لمسار إقلاع Windows.
- **Secure Boot:** الحمولة غير موقّعة في المستودع؛ المثبّت يوقّعها بمفتاح `sbctl` db الموجود لديك (أو `sbsign`). لا يعطّل Secure Boot ولا يسجّل مفاتيح، والفيرموير يبقى يتحقق من صور الإقلاع المتسلسلة. إذا Secure Boot مفعّل والتوقيع غير متاح يتوقف المثبّت قبل أي تعديل.
- **ملاحظة عتاد (مثل بعض تعريفات NVIDIA/AMI GOP):** على بعض الفيرموير لا تعرض `efi_gop` الإطارات عبر Blt؛ الحمولة تستخدم باتش الكتابة المباشرة إلى framebuffer وتشغّل الكاروسيل بصمت (بدون `--verbose`). التفاصيل في [`docs/boot-entry.md`](docs/boot-entry.md).
- **`Esc` والفشل:** أي فشل في عرض البطاقة أو تنفيذ الهدف يعيدك للقائمة النصية المولّدة دون حلقة إقلاع أو شاشة سوداء.
- **حدود المنصة:** x86_64 UEFI فقط؛ لا Legacy BIOS ولا ARM؛ لا يفكّك أنظمة التشغيل ولا يعيد إنتاج إعدادات kernel/initramfs الخاصة بالتوزيعات، بل يعمل chainload لمحمّلاتها/UKI؛ مشاريع الويب الثابتة فقط في واجهة المتصفح.
- **التوثيق الكامل:** [`docs/local-builder.md`](docs/local-builder.md) (بالإنجليزية) — نموذج المشروع، الأمان، المثبّت، الحزم، الاختبارات، والتحقق على العتاد.

## الترخيص

GRUB Carousel مرخّص تحت **GPL-3.0-only** (انظر [`LICENSE`](LICENSE)). ملفات GRUB 2.14 المثبّتة تحت `third_party/` موزّعة تحت ترخيص GPL-3.0-or-later الخاص بها.

## مشاريع ذات صلة

- **[Aster Shell](https://github.com/Ammar20102346/aster-shell)** — قشرة سطح مكتب Wayland مكتوبة بـ Rust + GTK4 لـ Hyprland.
- **[clipvault](https://github.com/Ammar20102346/clipvault)** — مدير سجل حافظة Wayland مكتوب بـ Rust.
- **[n](https://github.com/Ammar20102346/n-notes)** — ملاحظات ومهام من الطرفية مع بحث SQLite FTS5 وتصدير HTML ثابت.
