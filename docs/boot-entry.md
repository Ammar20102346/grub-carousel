# "GRUB Carousel" test UEFI boot entry

> **Status note:** this document records the original Phase 0/1 test boot
> entry, its hardware findings and security analysis. The end-user installer
> surface has since been simplified to
> `grub-carousel try|install|status|uninstall` backed by generated configs and
> a transactional installer; see [`docs/local-builder.md`](local-builder.md)
> for the current flow. The hardware notes below (especially the NVIDIA/AMI
> GOP framebuffer behavior and the Secure Boot payload design) still apply to
> the prebuilt payload.

This adds a **separate, reversible UEFI boot entry** that boots the carousel
with the three adopted cards, without touching the existing bootloader, its
config, or the existing boot files. The entry can be appended at the end of
`BootOrder` for optional testing, or installed with `--default` as the first
(default) boot entry.

**Installed and verified on this laptop** (Secure Boot enabled; signed with
the sbctl db key) at **native 2560×1440**, plus QEMU/OVMF plain + Secure Boot
tests and a mocked installer lifecycle test. The entry lives on the ESP under
`/EFI/Carousel/` and as a UEFI boot entry; `uninstall` removes it and restores
the original boot order. The adopted setup makes **GRUB Carousel the default
(first) boot entry** with a **10-second timeout** that auto-boots the default
Arch Linux card if no key is pressed. Run the root commands below in your
terminal.

## Try it

```bash
cd /home/ammar/Projects/grub-carousel

# Build the payload if needed (already built at artifacts/boot/)
scripts/build-boot-entry.sh

# Install payload to the ESP, sign it, add the boot entry as the FIRST/default
# BootOrder entry (10-second timeout auto-boots the default Arch card)
sudo scripts/install-boot-entry.sh install --default

# Reboot. Normal reboots now enter GRUB Carousel first.
systemctl reboot
```

For a one-time test that leaves the normal default boot entry unchanged, use
`install --boot-next` instead (appends the entry and sets `BootNext` for the
next reboot only). Plain `install` appends the entry at the end of `BootOrder`
without changing the default.

While the carousel is on screen:

- `←` / `→` — navigate the three cards (UEFI Firmware, Windows, Arch Linux).
- `Enter` — run the selected card's action:
  - **Arch Linux** (default): chainloads `/EFI/Linux/arch-linux.efi` (the signed
    Arch UKI on `/boot`).
  - **Windows**: chainloads `/EFI/Microsoft/Boot/bootmgfw.efi` (Windows Boot
    Manager).
  - **UEFI Firmware**: runs `fwsetup` (reboots into firmware setup).
- `Esc` — returns to the curated text menu (Arch Linux, Windows Boot Manager,
  UEFI Firmware Setup, Reboot), which can boot the same targets.
- `q` / `Q` — attempts shutdown via GRUB `halt`.
- **Timeout:** if no key is pressed for **10 seconds**, the default card
  (Arch Linux) is executed automatically; any navigation resets the timer.
  The timeout defaults to 0 (wait forever) in the generic generator example;
  `boot-entry/cards.json` sets it to 10.

Remove the entry and payload when desired (restores the original boot order):

```bash
sudo scripts/install-boot-entry.sh uninstall
```

Other commands:

```bash
sudo scripts/install-boot-entry.sh boot-next   # arm one-time boot again
sudo scripts/install-boot-entry.sh status      # Secure Boot / payload / entries
```

`--default` puts **GRUB Carousel first** in `BootOrder`, keeping all other
entries in their original relative order after it. Without `--default`,
plain `install` appends the new entry to the **end** of `BootOrder` so the
normal default boot stays unchanged. `--boot-next` sets UEFI `BootNext` for a
single boot only. You can also pick **GRUB Carousel** from the firmware boot
menu (F12/F8/Esc depending on firmware).

## What gets installed

Payload is built into `artifacts/boot/EFI/Carousel/` by
`scripts/build-boot-entry.sh` (no root required):

```text
artifacts/boot/EFI/Carousel/
  GRUBX64.EFI             standalone GRUB 2.14 x86_64-efi, 828 KB, embedded modules
  grub.cfg                wrapper: source original.cfg, run carousel, set timeout=-1
  original.cfg            curated text menu with stable --id entries
  bundle/
    1280x720/{manifest.txt, card-00-bios.png, card-01-windows.png, card-02-arch.png}
    2560x1440/{manifest.txt, card-00-bios.png, card-01-windows.png, card-02-arch.png}
    1920x1080/{manifest.txt, card-00-bios.png, card-01-windows.png, card-02-arch.png}
    1024x768/{manifest.txt, card-00-bios.png, card-01-windows.png, card-02-arch.png}
```

Native **2560×1440** is preferred at boot; 1920×1080, 1280×720 and 1024×768
remain fallbacks. Do not add `--verbose` to the real boot-entry config (see
the display presentation notes below).

On the ESP it lives under `/EFI/Carousel/` and is referenced by the UEFI entry
loader path `\EFI\Carousel\GRUBX64.EFI`. The card PNGs are generated from the
same adopted HTML pages and are byte-identical to `artifacts/bundle/`; only the
manifest paths (`/EFI/Carousel/bundle/...`) and actions differ:

```text
bios     → fwsetup
windows  → entry:windows-real
arch     → entry:arch-real     (default card)
```

Bundle manifests set `default arch` and `timeout 10` (from
`boot-entry/cards.json`); the timeout is per manifest in all four profiles.

### `launcher.cfg` (embedded in `GRUBX64.EFI`)

The standalone EFI embeds all needed modules (normal, configfile, part_gpt,
part_msdos, fat, ntfs, ext2, search/search_fs_file/search_fs_uuid/search_label,
chain, boot, halt, reboot, efifwsetup, test, echo, sleep, png, bitmap, efi_gop,
carousel, terminal, extcmd, gettext). It loads only `efi_gop` for video (not
`all_video`, which would also load `video_bochs` and bypass UEFI GOP on QEMU's
stdvga). At start it loads them from the memdisk, then:

```grub
search --no-floppy --file --set=root /EFI/Carousel/grub.cfg
source /EFI/Carousel/grub.cfg
```

Using `search --file` means no disk/partition number or UUID is hard-coded; the
launcher finds whichever partition holds `/EFI/Carousel/grub.cfg`.

### `grub.cfg` (on the ESP)

```grub
set timeout=-1
set timeout_style=menu
source /EFI/Carousel/original.cfg
# Prefer native 2560x1440 first; 16:9 and 4:3 profiles remain fallbacks.
# Run silently: on this laptop's NVIDIA/AMI firmware, EFI ConOut text output
# after the GOP mode switch breaks the display (see display notes below).
carousel --bundle /EFI/Carousel/bundle --modes "2560x1440,1920x1080,1280x720,1024x768"
set timeout=-1
```

On `Esc` or any handled failure, the wrapper ends and GRUB normal mode shows
the populated text menu (no `configfile` recursion).

### `original.cfg` (text menu + action targets)

Entries carry stable `--id` values so `entry:<id>` works:

- `arch-real` — `search --file /EFI/Linux/arch-linux.efi`, chainload it.
- `windows-real` — `search --file /EFI/Microsoft/Boot/bootmgfw.efi`, chainload it.
- `firmware-setup` — `fwsetup`.
- `reboot` — `reboot`.

These mirror the existing custom entries on this machine
(`/etc/grub.d/09_custom_os` and the firmware entries for the Arch UKI and
Windows Boot Manager). `search --file` lets GRUB locate the target on any
partition it can read. If the Arch UKI or Windows loader is missing, the
action fails with a diagnostic and the module falls back to this text menu.

## Secure Boot (host currently has it enabled)

`sbctl status` on this machine reports: Secure Boot **enabled (user)**, vendor
keys Microsoft, custom db/KEK/PK keys present in `/var/lib/sbctl/keys`. A plain
unsigned custom EFI would not boot, so:

1. **Signing:** `install-boot-entry.sh` signs `GRUBX64.EFI` in place with
   `sbctl sign -s /boot/EFI/Carousel/GRUBX64.EFI` (records it in sbctl's
   database). If `sbctl sign` fails it falls back to
   `sbsign --key /var/lib/sbctl/keys/db/db.key --cert /var/lib/sbctl/keys/db/db.pem`.
   If Secure Boot is enabled and both fail, the installer rolls back the copied
   payload and aborts without creating a boot entry.
2. **GRUB lockdown:** GRUB enables a lockdown/shim_lock verifier when Secure
   Boot is on. Booted directly from firmware (no shim), that verifier blocks
   chainloading with `verification requested but nobody cares` and blocks
   file-backed modules. `scripts/build-boot-entry.sh` therefore builds **only
   this standalone boot-entry EFI** with the lockdown registration compiled
   out (`if (0)` around `grub_lockdown()` /
   `grub_shim_lock_verifier_setup()` in `kern/efi/init.c`) and restores the
   pinned source + rebuilds the tree immediately afterwards. The embedded
   modules live in memdisk, and chainloaded EFI images are still verified by
   **firmware** during `LoadImage` (signed UKI / Microsoft-signed Windows Boot
   Manager).
   - The temporary patches are contained to `build-boot-entry.sh`; the pinned
     GRUB source tree's `init.c` and `video/efi_gop.c` hashes match the upstream
     tarball after the build (checked by `harness/test_boot_entry.py`).
   - The `carousel` module, `artifacts/grub/carousel.mod`, Phase 0/1 tests,
     and the main GRUB build tree are built without these changes.
3. **Display presentation (real-hardware findings):**
   - On the test laptop (NVIDIA RTX 5060 GOP / AMI firmware), GRUB's stock
     `efi_gop` shadow-buffer swap via `GOP->Blt(BUFFER_TO_VIDEO)` did not
     present the card; the screen stayed black with only the verbose console
     log visible, even though mode selection and PNG loading had succeeded.
   - The boot-entry GRUB image therefore changes
     `grub_video_gop_swap_buffers()` to copy the shadow buffer directly to the
     linear GOP framebuffer (using `pixels_per_scanline` for the destination
     stride), falling back to Blt only if the framebuffer geometry is unknown.
   - With `--verbose` enabled, GRUB printed verbose logs through EFI ConOut
     after selecting the GOP mode. On this NVIDIA/AMI firmware that made the
     firmware console path reclaim the display: the panel showed only the
     **top-left 1024×768 region of the 2560×1440 card**, stretched
     non-uniformly over the full screen (which at first looked like a "quarter
     of the image"). The GOP still reported 2560×1440 at 32 bpp, pitch 10240.
   - Removing `--verbose` and every console/debug print after the GOP mode
     switch fixed it: the boot entry now runs carousel silently and displays
     the full **native 2560×1440** card on the laptop (confirmed on real
     hardware with Secure Boot enabled). **Do not re-enable `--verbose` or
     write to the EFI console after mode selection on this machine**; keep
     verbose diagnostics for QEMU/OVMF-only runs.
   - Navigation transitions follow the arrow direction on the real display:
     carousel exports `carousel_slide_dir=right|left`; the boot-entry
     direct-copy `efi_gop` path copies the new frame in vertical bands starting
     from the matching edge (`→` reveals from the right, `←` reveals from the
     left), replacing the earlier top-to-bottom refresh artifact with a
     horizontal directional reveal. Generic/QEMU video adapters present the
     final frame directly, so pixel-identity tests are unchanged.
   - The boot-entry mode order is `2560x1440,1920x1080,1280x720,1024x768`
     (native QHD first, other generated profiles as fallbacks).
   - `efi_gop` is loaded explicitly instead of `all_video` so the QEMU test
     path is also genuine efi_gop (all_video would pull in `video_bochs` on
     QEMU's stdvga, hiding this behavior and breaking mode restore).
   - The plain and Secure Boot QEMU/OVMF tests verify the copied framebuffer
     is pixel-identical to the generated 2560×1440 PNGs and that the
     hardware-safe config emits no `carousel:` console output. Both pinned
     source files (`init.c`, `video/efi_gop.c`) are restored right after
     building the payload.

**Verified under Secure Boot in QEMU/OVMF (final payload):** booted
`OVMF_CODE.secboot.4m.fd` with custom OVMF vars enrolled with a temporary test
db/KEK/PK key, a test-signed copy of `GRUBX64.EFI`, and a test-signed EFI app
substituted for the OS entries (because the real OS loaders are not present in
the VM). The signed GRUB booted, the carousel rendered the pixel-identical
2560×1440 Arch card, and pressing `Enter` on the Arch card chainloaded the
signed test app, which printed `CAROUSEL-TESTAPP-BOOTED` (evidence:
`artifacts/boot-entry/evidence/qemu-secureboot-card.png` and
`secureboot-ovmf-serial.txt`). The earlier build without the lockdown patch
failed with `verification requested but nobody cares`, confirming the patch is
required for direct-signed Secure Boot boot.

**Verified on the real laptop with Secure Boot enabled:** the installer signed
`GRUBX64.EFI` with the sbctl db key; the entry booted, displayed the full
HTML-rendered card at **native 2560×1440**, and `Enter` on the Arch card
chainloaded `/EFI/Linux/arch-linux.efi` into Arch (the resulting boot reported
`BootCurrent: 0001` = `GRUB Carousel` and the on-screen status showed
`carousel: Enter, executing card 2 'arch'`).

## Installer details

`scripts/install-boot-entry.sh` (run as root):

- Auto-detects the ESP by checking `/boot` then `/boot/efi` for a mounted vfat
  filesystem with an `EFI` directory. On this host that is `/boot` (vfat
  `/dev/sda5`, ~168 MB free; payload is ~11 MB). It derives disk `/dev/sda`,
  partition `5`. Override with `--esp-dev`, `--esp-mount`,
  `CAROUSEL_ESP_DEV`, or `CAROUSEL_ESP_MOUNT`.
- Copies `artifacts/boot/EFI/Carousel` to `<ESP>/EFI/Carousel` via a staging
  directory and swaps it in; existing payload is rolled back if signing fails.
  Unrelated files on the ESP are never touched.
- Records the original `BootOrder`, removes only entries whose exact label is
  `GRUB Carousel`, creates a new entry via
  `efibootmgr -c -d /dev/sda -p 5 -L "GRUB Carousel" -l '\EFI\Carousel\GRUBX64.EFI'`,
  and sets `BootOrder` to the original order (minus stale carousel entries).
  By default the new entry is appended at the **end**; with `--default` it is
  placed **first** followed by the original order.
- `--boot-next` sets `BootNext` to the new entry (one-time).
- `uninstall` deletes only `GRUB Carousel` entries (removing them from
  `BootOrder`, so the original entries return in their original order), clears
  `BootNext` if it points to one of them, removes `<ESP>/EFI/Carousel`, and
  removes the sbctl database record if present. Other boot entries and files
  are untouched.

No ESP/EFI-variable changes were made from the assistant shell (root password
required); installer logic was validated with mocked `efibootmgr`, `sbctl`,
`lsblk`, and `id` against a fake ESP directory, including reinstall,
`boot-next`, and `uninstall` restoring the original `BootOrder` and clearing
`BootNext`.

## Verification

`scripts/run-boot-entry-tests.sh` → **3/3 tests passed in 42.2 s**
(`artifacts/boot-entry/test-report.txt`):

| Test | What it proves |
|---|---|
| `payload_build_and_manifests` | Builds payload; `GRUBX64.EFI` is a PE; configs/manifests present with `/EFI/Carousel/bundle/...` paths, `timeout 10`, and `windows-real`/`arch-real`/`fwsetup` actions; 1280×720, 2560×1440, 1920×1080 and 1024×768 PNGs match the adopted bundle/are valid RGB8; pinned `kern/efi/init.c` and `video/efi_gop.c` restored to upstream tarball bytes |
| `qemu_payload_boot_and_menu` | Boots the standalone EFI from a simulated ESP in QEMU+OVMF (non-Secure-Boot) with efi_gop only; selects 2560×1440 (32 bpp); default card and navigation (Arch → BIOS → Windows) are pixel-identical to the generated 2560×1440 PNGs; asserts the boot-entry config is silent (no `carousel:` console logs); `Esc` returns to the 1280×800 curated text menu with visible text |
| `installer_mock_install_bootnext_uninstall` | Mocked root/efibootmgr/sbctl/lsblk: install copies payload, signs final path with sbctl, adds single appended boot entry, sets BootNext, preserves unrelated ESP files; reinstall with `--default` does not duplicate and moves the entry first in `BootOrder`; `boot-next` re-arms; uninstall removes entry + payload + BootNext and restores original `BootOrder` |

Additional manual OVMF Secure Boot test: signed EFI booted with test keys,
displayed the pixel-identical 2560×1440 card and chainloaded the signed test
app (see above). On the real laptop (Secure Boot enabled, signed with the
sbctl db key) the entry booted and displayed the full native 2560×1440 card.

Evidence under `artifacts/boot-entry/evidence/`:

- `card-2560x1440-arch.png` — generated 2560×1440 Arch card used by the payload
- `qemu-arch.png`, `qemu-bios.png`, `qemu-windows.png` — QEMU/OVMF framebuffer
  captures of the standalone payload's 2560×1440 cards (pixel-identical to the
  generated PNGs)
- `qemu-text-menu.png` — curated text menu after `Esc` (1280×800)
- `qemu-secureboot-card.png` — 2560×1440 card rendered under OVMF Secure Boot
  with a test db key
- `secureboot-ovmf-serial.txt` — serial trace showing
  `CAROUSEL-TESTAPP-BOOTED` after `Enter` under Secure Boot

## Caveats

- Real-hardware status: the entry booted on the laptop with Secure Boot enabled
  (sbctl-signed), displayed the full HTML-rendered card at native 2560×1440
  after the direct-framebuffer + silent-config fix, and the Arch UKI chainload
  via the Arch card's `Enter` action worked. The adopted default-first setup
  with a 10-second timeout is QEMU/installer-tested (`timeout_executes_default`
  in Phase 0 covers timeout auto-execution; installer-mock covers first
  `BootOrder` placement); reboot after `install --default` exercises it on
  hardware. Still pending hardware click-through: `←`/`→` navigation, `Esc`
  text-menu fallback, Windows Boot Manager chainload, `fwsetup`, and `q`/`Q`
  shutdown (proven in QEMU/OVMF or via matching existing firmware/GRUB
  entries).
- Keep the boot-entry config silent: do **not** add `--verbose` or any EFI
  console output after selecting a GOP mode on this NVIDIA/AMI hardware. With
  verbose output enabled, the display path falls back to the firmware
  1024×768 console and shows only the top-left 1024×768 region of the
  2560×1440 card stretched across the screen. `--verbose` remains available
  for QEMU/OVMF-only diagnostics.
- The Windows action assumes BitLocker recovery is available if Windows asks
  for recovery after any boot-path change; chainloading the same
  `bootmgfw.efi` through the same ESP is equivalent to the existing GRUB
  chainload approach, but have the recovery key handy for the first Windows
  boot test.
- If the Arch UKI path is different from `/EFI/Linux/arch-linux.efi` or
  Windows Boot Manager is not at `/EFI/Microsoft/Boot/bootmgfw.efi`, edit
  `boot-entry/original.cfg`, rerun `scripts/build-boot-entry.sh`, and reinstall.
- If you later change the sbctl db key, re-run `install-boot-entry.sh install`
  to re-sign the payload. If you uninstall and later reinstall, the script
  re-signs again.
- The boot-entry GRUB image is intentionally built without GRUB's own lockdown
  verifier so a direct-signed Secure Boot boot can load the custom module and
  chainload signed OS loaders. Firmware signature enforcement on the
  chainloaded PE images remains active. Do not reuse this specific GRUB image
  as a general-purpose secure bootloader.
- The boot-entry image presents frames by writing the shadow framebuffer
  directly to GOP linear memory to avoid firmware Blt problems seen on the
  test laptop. The normal GRUB build tree and `carousel.mod` are unchanged and
  still use stock blending/Blt behavior in QEMU (where both paths render the
  same pixels).
- The existing system GRUB config, `/boot` contents outside
  `/boot/EFI/Carousel`, and all existing firmware boot entries are untouched;
  everything this test adds can be removed with `uninstall`.
