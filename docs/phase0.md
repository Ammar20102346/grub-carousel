# Phase 0 — GRUB Feasibility Spike Report

**Status:** Gate passed under QEMU + OVMF. **20/20** automated scenarios pass
(`artifacts/phase0/test-report.txt`). Real-hardware validation is still
required by Phases 4–5.

## 1. Pinned build and test inputs

| Component | Pinned value |
|---|---|
| GRUB source | GNU GRUB 2.14 release tarball |
| GRUB tarball SHA-256 | `bc8d3c73535b8838d8c8e2654d73edc4e6ae8c8acdb45d5df5dc9a1547446d43` |
| GRUB target | `x86_64-efi` (`--target=x86_64 --with-platform=efi`) |
| GRUB configure | `--disable-werror --disable-grub-mkfont --disable-grub-themes --disable-grub-emu-sdl --disable-grub-emu-sdl2 --disable-efiemu`, prefix `artifacts/grub-install` |
| Compiler | GCC 16.2.1 20260810 |
| Custom module | `src/grub/carousel.c`, built into `artifacts/grub/carousel.mod` (22,056 bytes) |
| Module `.moddeps` | `bitmap boot normal video` |
| Emulator | QEMU 11.2.0-1 (`-enable-kvm -machine q35`, 1 GiB RAM, 2 vCPU, `-vga std`) |
| Firmware | `edk2-ovmf 202611-1` (`OVMF_CODE.4m.fd` + writable `OVMF_VARS.4m.fd`) |
| Test OS image | GPT ESP (64 MiB) built with mtools 1:4.0.50-1 |
| Harness Python | Python 3.14.10, Pillow 13.0.0 |
| Host | Arch Linux, 12 cores, ~15 GiB RAM, `/dev/kvm` available |

Local QEMU/OVMF/mtools live in `.tools/root` (extracted Arch packages; see
`scripts/setup-local-tools.sh`). No root privileges are needed.

The module is compiled against the **exact** configured GRUB tree through
`scripts/grub-module.mk` (included from the generated `grub-core/Makefile`),
using the same `TARGET_CPPFLAGS` / `TARGET_CFLAGS` / module flags as stock
modules. It is wrapped by GRUB's own `gensyminfo.sh`, `genmoddep.awk`,
`genmod.sh` and `build-grub-module-verifier`, producing a normal `.mod` with
`.modname = carousel`, `.moddeps = bitmap boot normal video` and GPLv3+ license.

No GRUB autotools files are modified. The only added file in the GRUB source
tree is `grub-core/commands/carousel.c`, copied there by the build script.

## 2. What was implemented

`carousel` is a GRUB command module (`src/grub/carousel.c`):

```text
carousel --bundle DIR --modes "2560x1440,1920x1080,1024x768" [--verbose]
```

Bundle layout:

```text
DIR/<W>x<H>/manifest.txt
DIR/<W>x<H>/card-*.png
```

Manifest v1 (line-based, `#` comments and blank lines allowed, CRLF accepted):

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

Implemented behavior:

- Manual argument parser with `--bundle`, `--modes`, `--verbose`.
- Ordered profile probing with `grub_video_set_mode`, exact width/height check
  with `grub_video_get_info`, and `grub_video_restore` on reject/failure.
- Strict manifest parser and validation: version, profile, unique stable card
  ids, default id resolution, contiguous ordered card records, action registry
  (`entry:<id>`, `fwsetup`, `shutdown`), `.png` path checks, bounded limits
  (64 cards, 16 modes, 255-byte paths, 63-char ids, 512-byte lines, 8192 px per
  axis, 33,554,432 pixels, timeout 0–86400 s).
- On-demand single-image cache: every card change loads and validates the
  target PNG, blits it with `GRUB_VIDEO_BLIT_REPLACE`, calls
  `grub_video_swap_buffers`, and only then replaces the old bitmap and updates
  the current index. A failed decode/blit never produces a blank selected state.
- Input loop using `grub_getkey_noblock` + `grub_cpu_idle`:
  - `LEFT` / `RIGHT`: circular navigation `(i±1) mod N`, timeout reset on every
    arrow press (including `N=1`).
  - `Enter` (`\n` or `\r`): execute selected action.
  - `Esc`: stop, destroy resources, restore video, return to wrapper.
  - `q`/`Q`: immediate shutdown action independent of the current card.
  - Unknown keys: ignored, do not reset timeout.
- Timeout: `grub_get_time_ms` deadline, `0` = disabled, navigation resets it;
  expiry executes the selected card.
- Actions:
  - `entry:<id>`: find unique menu entry in `grub_env_get_menu()`, run the
    normal authentication check (`grub_auth_check_authentication`), execute
    `entry->sourcecode` with `grub_script_execute_new_scope(entry->sourcecode,
    entry->argc, entry->args)`, then call `grub_command_execute("boot", 0,
    NULL)` when `grub_loader_is_loaded()` is true. Rejects submenus, unknown
    or ambiguous ids.
  - `fwsetup`: requires the `fwsetup` command, checks
    `fwsetup --is-supported`, then calls `fwsetup` without arguments.
  - `shutdown`: requires the `halt` command and calls it.
- Failure handling: any error is preserved across cleanup (restore video,
  destroy bitmap, free manifest, unset any loader), printed with
  `grub_print_error`, held for reading with `grub_wait_after_message`
  (10 s max / any key), then the command returns `GRUB_ERR_NONE` so the wrapper
  script always continues to the original menu. No failure triggers automatic
  boot, reboot, retry or recursive invocation.

### Wrapper integration used in the tests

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

The original `grub.cfg` is untouched. `source` runs the original file through
`grub_normal_execute(..., nested=1, batch=1)`, so its top-level commands
execute and its `menuentry` commands populate the current menu context without
displaying it. When `carousel` returns (Esc or handled failure), the wrapper
ends; GRUB's normal menu viewer then draws that populated menu. `set timeout=-1`
prevents the original timeout from auto-booting after the user explicitly
escaped to the text menu.

## 3. Test coverage and results

Last run: `20/20 tests passed in 78.6s` (KVM, full run). Each scenario gets a
fresh ESP image and OVMF variable store under `artifacts/phase0/runs/<name>/`.
Representative screenshots are copied to `artifacts/phase0/evidence/`.

| Test | What was proven |
|---|---|
| `navigation_esc_and_text_menu` | QHD 2560×1440 selected; exact RGB colors and 0.30+ background fraction in screenshots; unknown keys ignored; full circular left/right sequence with wrapping; `timeout=0` does not act; `Esc` restores 1280×800 text console and original menu; all original entries present; original menu is functional (Enter boots the chainload test app via the original entry) |
| `esc_from_every_card` | Esc from BIOS, Windows and Arch cards each reaches the original menu |
| `arch_entry_action_and_fallback` | `entry:arch-default` executes the existing menu entry marker; returning without a loader is detected; error is shown in 1280×800 text mode; any-key dismiss then original menu |
| `windows_chainload_action` | `entry:windows-test` runs `chainloader /EFI/Test/testapp.efi`; module's explicit `boot` step launches the standalone test EFI app (`CAROUSEL-TESTAPP-BOOTED`), which halts QEMU with exit code 0 |
| `fwsetup_action_ovmf` | `fwsetup --is-supported` passes; `fwsetup` sets `OsIndications` and resets; OVMF takes over and displays firmware boot/firmware setup UI (“EFI Firmware Setup”), carousel image gone |
| `shutdown_keys` | Both `q` and `Q` (`shift-q`) power off QEMU (exit code 0) |
| `shutdown_failure_falls_back` | With `insmod halt` removed, `q` reports “halt command is not available”, waits, and opens the text menu |
| `timeout_executes_default` | `timeout 2` with no input executes the selected card (~1.9 s after card appeared) and falls back to the menu on action return |
| `timeout_reset_by_navigation` | Right/left navigation resets the 2 s deadline twice; no premature action; expires after the final navigation |
| `card_counts_one_two_eight` | `N=1` both arrows stay on the card; `N=2` both arrows select the other card; `N=8` 12 right + 8 left presses wrap correctly with a 1024×768 profile |
| `display_profile_fallbacks` | Missing 2560×1440 manifest skips to 1920×1080 (screenshot 1920×1080, serial reports pitch 7680); 1024×768 bundle selected when preferred profiles are absent; Esc restores 1280×800 |
| `display_profile_no_match` | 3840×2160 is not exposed by OVMF GOP here: diagnostic `no suitable video mode found`; no bundle for requested mode: diagnostic; both open the text menu |
| `corrupt_default_png_falls_back` | Corrupt PNG bytes produce `card image ...` + PNG/seek error diagnostic, then text menu |
| `wrong_dimensions_png_falls_back` | 100×80 PNG where 2560×1440 expected is rejected before blit; diagnostic names actual/expected size; text menu |
| `malformed_manifest_falls_back` | `version 2` and unknown action id are rejected with line/field diagnostics; text menu |
| `missing_default_png_falls_back` | Missing default card PNG → `file ... not found` diagnostic; text menu |
| `missing_neighbor_png_falls_back_without_blank_state` | Arch displayed, Windows PNG deleted; Left fails on decode with diagnostics; old video mode restored, error visible, text menu; no hang/blank |
| `missing_menu_entry_falls_back` | Valid syntax `entry:missing-entry` not present in menu → `not found` diagnostic; text menu |
| `no_manifest_anywhere_falls_back` | No profile manifests at all → `no matching display profile with a generated bundle`; text menu |
| `repeated_esc_reentry_cycles` | 3 cycles of Esc → original menu → “Re-enter carousel” entry (`configfile` wrapper) → carousel; then Esc → menu → “Original text menu marker” entry executes; confirms functional nested contexts and non-recursive Esc fallback |

### Test PNG profile verification

The Phase 0 test asset generator (`src/assets` is not needed; generation lives
in `harness/phase0_lib.py`) writes simple full-screen test cards with Pillow.
Every generated PNG is parsed from its IHDR and asserted to be:

- exact target width × height (2560×1440, 1920×1080, 1024×768, 3840×2160 for
  the unsupported-mode test),
- bit depth 8,
- color type 2 (truecolor RGB, no alpha),
- interlace 0 (none).

Screenshots from QEMU are checked for the exact card background RGB
(`color_fraction > 0.30`), which also confirms channel order and stride at
QHD and 1080p.

### Evidence files

- `artifacts/phase0/test-report.txt` — last full run output.
- `artifacts/phase0/evidence/qhd-arch.png`, `qhd-bios.png`, `qhd-windows.png` —
  QHD cards; neighbor labels visually match card order
  (`BIOS → Windows → Arch → BIOS`; BIOS shows left Arch/right Windows, Windows
  shows left BIOS/right Arch, Arch shows left Windows/right BIOS).
- `artifacts/phase0/evidence/fallback-1920x1080.png`,
  `fallback-1024x768.png` — fallback profile screenshots.
- `artifacts/phase0/evidence/original-text-menu.png` — text menu after Esc.
- `artifacts/phase0/evidence/fwsetup-ovmf.png` — OVMF firmware UI after
  `fwsetup`.
- `artifacts/phase0/evidence/no-mode-error.png` — diagnostic before fallback.
- `artifacts/phase0/evidence/ovmf-gop-videoinfo.txt` — baseline `videoinfo`
  capture of OVMF's GOP modes in this QEMU configuration.

## 4. Verification findings (answers to blueprint §11)

1. **Video / GOP / mode selection.**
   - `grub_video_set_mode("WxH", GRUB_VIDEO_MODE_TYPE_PURE_TEXT, 0)` selects an
     exact width/height mode from the registered EFI GOP adapter. The module
     probes one configured profile at a time, reads back `grub_video_get_info`
     and accepts only exact width/height in a non-pure-text RGB mode.
   - OVMF GOP exposed 30 modes (0x000–0x01d), all 32 bpp, 8/8/8/8 masks at
     positions 16/8/0/24. Initial firmware mode is 1280×800. Included:
     1024×768 (0x007), 1920×1080 (0x016), 2560×1440 (0x01c), 2560×1600
     (0x01d). 3840×2160 is not exposed, which provided the negative mode test.
   - `grub_video_restore()` restores the previous GOP mode: after QHD/1080p/
     1024×768 use, OVMF's 1280×800 text console and GRUB menu worked normally.
   - `efi_gop` renders into an allocated offscreen buffer when allocation
     succeeds, so **`grub_video_swap_buffers()` is required after
     `grub_video_blit_bitmap()`**; without it the display is not updated.
   - `grub_video_blit_bitmap(bitmap, GRUB_VIDEO_BLIT_REPLACE, 0, 0, 0, 0,
     width, height)` handles the framebuffer pitch/format through GRUB's
     `video_fb` layer; no assumption about `width * bytes_per_pixel` pitch was
     needed in the module. Observed pitch: 10240 at 2560×1440, 7680 at
     1920×1080, 4096 at 1024×768.
   - No runtime scaling/letterboxing: only exact profile dimensions are used.

2. **PNG reader in GRUB 2.14.**
   From `grub-core/video/readers/png.c`:
   - Supported: palette (color type 3, 4- or 8-bit), RGB (type 2, 8/16-bit),
     RGBA (type 6, 8/16-bit). Gray types 0 and 4 pass the initial mask check
     but are then rejected because they lack `PNG_COLOR_MASK_COLOR`; do not
     emit grayscale PNGs.
   - Interlaced PNGs are rejected (`interlace method not supported`).
   - Maximum per-axis dimension is `IMAGE_HW_MAX_PX` = 16384. Overflow checks
     exist around row/byte calculations, but the module still applies its own
     smaller manifest limits (8192 px/axis, 33,554,432 pixels).
   - `png.mod` registers the `.png` reader; `bitmap.mod` provides
     `grub_video_bitmap_load`/destroy. Both must be present/loaded. `all_video`
     is needed for the GOP adapter; the module's `.moddeps` only includes
     `bitmap boot normal video`.
   - Conservative generator profile validated end-to-end: **8-bit RGB
     (color type 2), non-interlaced, no alpha**, exact dimensions. PNGs that
     opened in desktop tools are not assumed to work; the harness validates
     IHDR properties before boot.

3. **Keyboard input.**
   - `grub_getkey_noblock()` polling plus `grub_cpu_idle()` works for QEMU HMP
     `sendkey` through OVMF's EFI console input. Arrow keys arrive as
     `GRUB_TERM_KEY_LEFT`/`RIGHT`, Enter as `'\n'` (also accept `'\r'`), Esc as
     `GRUB_TERM_ESC`, q/Q as ASCII `'q'`/`'Q'`.
   - Active input availability is checked at start by iterating
     `FOR_ACTIVE_TERM_INPUTS` over `grub_term_inputs`; if none are active the
     command fails to the text-menu path instead of waiting forever.
   - Unknown keys (`x`, up, down, space, tab) were ignored and did not reset the
     timeout.

4. **Existing menu entry execution.**
   - GRUB's normal menu is stored through `grub_env_get_menu()` (normal
     module). After the wrapper runs `source original.cfg`, entries are present
     with their `--id` values.
   - Direct execution used the same core as `grub_menu_execute_entry`:
     auth check, `grub_script_execute_new_scope(entry->sourcecode,
     entry->argc, entry->args)`, then `grub_command_execute("boot", 0, NULL)`
     if `grub_loader_is_loaded()`.
   - Differences from full `grub_menu_execute_entry`: the Phase 0 module does
     not update `chosen`/`default` environment state during entry execution,
     does not open a submenu environment context (submenu entries are
     rejected), does not run `fallback` entries, and does not replicate
     callback notifications. These are acceptable for plain OS boot entries
     but must be aligned/validated for Phase 3 action integration.
   - Standard `grub-mkconfig` output does **not** add stable `--id` values to
     generated entries. Phase 3 must add ids (or synchronized action scripts)
     as a deterministic integration step; the tests use explicit
     `menuentry --id ...` definitions.
   - Authentication is not bypassed: entries marked restricted run
     `grub_auth_check_authentication(entry->users)`. With no `superusers`
     configured it returns success; otherwise the standard GRUB prompt runs.

5. **Windows chainloader semantics.**
   - Invoking `chainloader` from a menu entry script only loads the image; the
     transfer happens through GRUB's implicit `boot` when the entry script
     finishes with a loader loaded. Outside the normal menu loop, the module
     must issue `grub_command_execute("boot", 0, NULL)` itself.
   - Verified with `windows-test` (`chainloader /EFI/Test/testapp.efi`) where
     `testapp.efi` is a standalone GRUB EFI image that prints
     `CAROUSEL-TESTAPP-BOOTED` and halts. The marker appeared and QEMU exited 0.
   - Real Windows `bootmgfw.efi`, ESP UUID lookup and BitLocker behavior remain
     Phase 3/4 work; no TPM or Secure Boot settings were touched.

6. **Firmware setup (`fwsetup`).**
   - `fwsetup --is-supported` returns 0 (success) when supported and
     `GRUB_ERR_TEST_FAILURE` (1) without a `grub_errno` message when
     unsupported. The module maps non-zero to a clear unsupported diagnostic.
   - Success runs the real `fwsetup` command, which sets `OsIndications`
     (`GRUB_EFI_OS_INDICATIONS_BOOT_TO_FW_UI`) and calls `grub_reboot()`.
   - On OVMF (`edk2-ovmf 202611-1`, reset not suppressed), the reboot landed in
     OVMF's boot/firmware menu with “EFI Firmware Setup” selected. Real
     motherboard firmware and actually entering setup must be validated on the
     target machine (Phase 4).

7. **Shutdown (`halt`).**
   - `grub_command_execute("halt", 0, NULL)` → `grub_cmd_halt` → `grub_halt()`:
     machine finalization, `grub_acpi_halt()`, then EFI
     `ResetSystem(GRUB_EFI_RESET_SHUTDOWN, ...)`; it is declared noreturn.
   - Both `q` and `Q` terminated QEMU with exit code 0 in OVMF.
   - If the `halt` command is unavailable or the command returns/fails with an
     error, the module reports it and opens the text menu (tested by removing
     `insmod halt`). **Known limitation:** GRUB's `grub_halt()` loops forever
     internally if EFI `ResetSystem(SHUTDOWN)` returns; a firmware that
     advertises shutdown but does not power off would hang inside GRUB before
     the module regains control. Real-hardware validation (and, if needed, a
     custom EFI shutdown path) is a Phase 4 item.

8. **Escape / restore / non-recursion.**
   - `Esc` stops the loop, destroys the bitmap (if any), calls
     `grub_video_restore()`, returns success from the module; the wrapper then
     ends and `normal` displays the populated original menu. No `configfile`
     recursion is used for the normal fallback.
   - The original menu was verified functional (its entries boot the test app,
     re-enter the carousel, and print the marker).
   - The test exposes an original-menu entry “Re-enter carousel” using
     `configfile /boot/grub/grub.cfg`; three repeated Esc/re-entry cycles
     worked and the fourth menu invocation executed a marker entry. Long-run
     nested context growth and memory leaks were not instrumented here.
   - Restoration was tested with `console` terminal output only. If the
     original configuration switches to `gfxterm`/themes during `source`, the
     wrapper must force `terminal_output console` before/after (or the module
     must save/restore that terminal state); this was not exercised in Phase 0.
     Visual theme preservation is explicitly not required.

9. **Memory strategy.**
   - Single decoded-image slot (`run->bitmap`); a new bitmap is loaded,
     dimension-checked and blitted before the old one is destroyed. Neighbor
     preloading/caching is not implemented.
   - Bounded manifest struct (64 cards × fixed fields ≈ 24 KiB) allocated once.
   - Approximate peak during QHD display: RGB888 bitmap ~11.1 MiB + `efi_gop`
     offscreen buffer 2560×1440×4 ≈ 14.7 MiB + small manifest; no accumulation
     across navigation. Heap usage was not directly instrumented in Phase 0.

## 5. Known gaps and follow-up work

Phase 0 deliberately implements only the feasibility spike, not the completed
MVP:

- **Generator (Phase 1):** HTML/CSS authoring, pinned Chromium/Playwright
  offline rendering, fonts/localization/Arabic shaping, neighbor-label
  generation, checksums, manifest generator, previews. Phase 0 uses Pillow
  test cards with ASCII labels only.
- **Runtime manifest:** no checksum fields/verification yet; fixed Phase 0
  parser limits; no format negotiation beyond `version 1`.
- **Module hardening (Phase 2):** final state-machine structure per blueprint,
  optional bounded neighbor cache if profiling shows need, more detailed
  image-decode diagnostics, allocation-failure injection tests, repeated 100s
  of navigation and memory measurements.
- **Real actions (Phase 3):**
  - Add stable ids to Arch/Windows entries or switch to synchronized action
    generation if direct existing-entry execution is rejected for production.
  - Reuse the actual Windows definition/UUID lookup instead of a marker.
  - Test real Arch default entry boot (kernel/initramfs/microcode/root args),
    not just a marker entry.
  - Decide wrapper `terminal_output` policy and verify with original configs
    that load gfxterm/themes.
  - Confirm `fwsetup` and `halt` behavior on target motherboard.
- **Real machine (Phases 4–5):** QHD panel/EDID/GOP mode reality, BitLocker
  recovery key availability, Secure Boot disabled assumption, separate test
  installation and recovery entry, actual Windows/Arch boots, final default
  activation. QEMU/OVMF success is necessary but not sufficient.
- **Unsupported-firmware `fwsetup` branch:** implemented (maps non-zero
  support check to diagnostic/fallback) but OVMF advertises support, so this
  branch was not exercised on a non-supporting firmware.
- **Deep nesting / leak checks** for repeated wrapper re-entry and **real
  shutdown failure** remain untested; treat as Phase 2/4 acceptance items.

## 6. How to reproduce

```bash
scripts/setup-local-tools.sh   # only if .tools/ was removed
scripts/build-grub.sh          # builds pinned GRUB 2.14 + carousel.mod
scripts/run-phase0-tests.sh    # full 20-test QEMU/OVMF suite
python3 harness/test_phase0.py navigation shutdown  # filtered subset
```

Run artifacts and screenshots are written under `artifacts/phase0/runs/`;
the summary is saved in `artifacts/phase0/test-report.txt`.
