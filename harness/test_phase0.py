#!/usr/bin/env python3
"""Phase 0 acceptance tests for the GRUB UEFI carousel prototype.

Runs QEMU + OVMF with the matched GRUB 2.14 build and generated test cards.
Every scenario is isolated in artifacts/phase0/runs/<name>.
"""

from __future__ import annotations

import argparse
import re
import shutil
import sys
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from phase0_lib import (  # noqa: E402
    ARTIFACTS,
    Qemu,
    HarnessError,
    color_fraction,
    prepare_scenario,
)
from PIL import Image  # noqa: E402

RED = (176, 48, 40)
GREEN = (40, 140, 80)
BLUE = (36, 96, 180)

ANSI_RE = re.compile(r"\x1b\[[0-9;?=]*[A-Za-z]")


def clean(text: str) -> str:
    return ANSI_RE.sub("", text)


def wait_menu(q: Qemu, start: int, timeout: float = 12.0) -> None:
    q.wait_serial("GNU GRUB  version", timeout=timeout, start=start)
    assert q.alive(), "QEMU exited instead of showing the original text menu"


def wait_press_any(q: Qemu, start: int, timeout: float = 8.0) -> None:
    q.wait_serial("Press any key to continue", timeout=timeout, start=start)


def dismiss_error_to_menu(q: Qemu, timeout: float = 12.0) -> None:
    assert q.alive(), "process exited during error wait"
    start = q.serial_len()
    q.sendkey("spc")
    wait_menu(q, start, timeout=timeout)


def wait_clean_contains(q: Qemu, needle: str, timeout: float = 10.0, start: int = 0) -> str:
    q.wait_serial(needle, timeout=timeout, start=start)
    return clean(q.serial_text())


def wait_count(q: Qemu, needle: str, count: int, timeout: float = 12.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if clean(q.serial_text()).count(needle) >= count:
            return
        if not q.alive():
            raise HarnessError(f"QEMU exited while waiting for count {needle!r}")
        time.sleep(0.05)
    raise HarnessError(f"timed out waiting for count {count} of {needle!r}")


TESTS = []


def test(fn):
    TESTS.append(fn)
    return fn


# ---------------------------------------------------------------------------
# 1. Navigation, ignored keys, Esc and original text menu
# ---------------------------------------------------------------------------

@test
def navigation_esc_and_text_menu():
    workdir, esp = prepare_scenario("navigation-esc")
    q = Qemu(esp, workdir)
    try:
        q.start()
        img = q.wait_color(BLUE, timeout=25, name="default-arch")
        assert img.size == (2560, 1440), f"expected QHD framebuffer, got {img.size}"
        assert color_fraction(img, BLUE) > 0.30

        # Unrecognized keys must be ignored without changing card or state.
        for key in ("x", "up", "down", "spc", "tab"):
            q.sendkey(key)
        time.sleep(0.4)
        img = q.screendump("after-unknown-keys")
        assert color_fraction(img, BLUE) > 0.30
        assert color_fraction(img, RED) < 0.01 and color_fraction(img, GREEN) < 0.01
        assert q.alive()
        assert "shutdown key pressed" not in clean(q.serial_text())

        # Circular navigation, both directions, all cards.
        sequence = [
            ("right", RED),    # arch (2) -> bios (0), wraps
            ("right", GREEN),  # bios -> windows
            ("right", BLUE),   # windows -> arch
            ("left", GREEN),   # arch -> windows
            ("left", RED),     # windows -> bios
            ("left", BLUE),    # bios -> arch, wraps
        ]
        for i, (key, color) in enumerate(sequence):
            q.sendkey(key)
            shot = q.wait_color(color, timeout=8, name=f"nav-{i}-{key}")
            assert color_fraction(shot, color) > 0.30

        # timeout=0 in the manifest must not execute anything while idle.
        assert "TEST:ARCH-ENTRY-EXECUTED" not in clean(q.serial_text())

        # Esc: restore text mode and open the original menu.
        menu_start = q.serial_len()
        q.sendkey("esc")
        wait_menu(q, menu_start)
        time.sleep(0.4)
        shot = q.screendump("original-text-menu")
        assert shot.size == (1280, 800), f"video mode not restored: {shot.size}"
        menu_text = clean(q.serial_text()[menu_start:])
        for label in (
            "Arch Linux (default entry marker)",
            "Windows Boot Manager (chainload marker)",
            "Re-enter carousel (test)",
            "Original text menu marker",
        ):
            assert label in menu_text, f"missing original menu entry: {label}"

        # The original menu must be functional. Its default is entry index 1,
        # the Windows chainload marker, which boots the test EFI app and halts.
        q.sendkey("ret")
        q.wait_serial("TEST:WINDOWS-CHAINLOAD-ENTRY-EXECUTED", timeout=10, start=menu_start)
        q.wait_serial("CAROUSEL-TESTAPP-BOOTED", timeout=20, start=menu_start)
        assert q.wait_exit(timeout=15) == 0
    finally:
        q.stop()


@test
def esc_from_every_card():
    for cid, color in (("bios", RED), ("windows", GREEN), ("arch", BLUE)):
        workdir, esp = prepare_scenario(f"esc-from-{cid}", default_id=cid)
        q = Qemu(esp, workdir)
        try:
            q.start()
            q.wait_color(color, timeout=25, name=f"{cid}-selected")
            start = q.serial_len()
            q.sendkey("esc")
            wait_menu(q, start)
            q.screendump(f"menu-after-esc-{cid}")
            assert q.alive()
        finally:
            q.stop()


# ---------------------------------------------------------------------------
# 2. Actions
# ---------------------------------------------------------------------------

@test
def arch_entry_action_and_fallback():
    workdir, esp = prepare_scenario("action-arch-entry")
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(BLUE, timeout=25, name="arch")
        start = q.serial_len()
        q.sendkey("ret")
        q.wait_serial("TEST:ARCH-ENTRY-EXECUTED", timeout=10, start=start)
        q.wait_serial("did not load a bootable image", timeout=5, start=start)
        wait_press_any(q, start)
        shot = q.screendump("arch-entry-error")
        assert shot.size == (1280, 800), f"error should be shown in text mode: {shot.size}"
        assert color_fraction(shot, BLUE) < 0.05
        dismiss_error_to_menu(q)
    finally:
        q.stop()


@test
def windows_chainload_action():
    workdir, esp = prepare_scenario("action-windows-chainload", default_id="windows")
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(GREEN, timeout=25, name="windows")
        start = q.serial_len()
        q.sendkey("ret")
        q.wait_serial("TEST:WINDOWS-CHAINLOAD-ENTRY-EXECUTED", timeout=10, start=start)
        # The entry only calls chainloader. The module must issue boot itself.
        q.wait_serial("CAROUSEL-TESTAPP-BOOTED", timeout=20, start=start)
        assert q.wait_exit(timeout=15) == 0
    finally:
        q.stop()


@test
def fwsetup_action_ovmf():
    workdir, esp = prepare_scenario("action-fwsetup", default_id="bios")
    # Do not suppress reset: fwsetup must reboot into the firmware-owned path.
    q = Qemu(esp, workdir, no_reboot=False)
    try:
        q.start()
        q.wait_color(RED, timeout=25, name="bios")
        start = q.serial_len()
        q.sendkey("ret")
        # OVMF handles the BootToFWUI OsIndications request after reset and
        # presents its boot/firmware menu containing "EFI Firmware Setup".
        q.wait_serial("EFI Firmware Setup", timeout=15, start=start)
        time.sleep(0.4)
        assert q.alive(), "firmware takeover did not keep the VM in firmware UI"
        shot = q.screendump("after-fwsetup")
        assert color_fraction(shot, RED) < 0.03, "carousel image still on screen after fwsetup"
    finally:
        q.stop()


@test
def shutdown_keys():
    for key, label in (("q", "lower-q"), ("shift-q", "upper-q")):
        workdir, esp = prepare_scenario(f"shutdown-{label}")
        q = Qemu(esp, workdir)
        try:
            q.start()
            q.wait_color(BLUE, timeout=25, name="arch")
            start = q.serial_len()
            q.sendkey(key)
            assert q.wait_exit(timeout=15) == 0
            assert "shutdown key pressed" in clean(q.serial_text()[start:])
        finally:
            q.stop()


@test
def shutdown_failure_falls_back():
    def drop_halt_insmod(stage: Path):
        cfg = stage / "boot" / "grub" / "grub.cfg"
        cfg.write_text(cfg.read_text().replace("insmod halt\n", ""))

    workdir, esp = prepare_scenario(
        "shutdown-missing-halt", mutate_stage=drop_halt_insmod
    )
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(BLUE, timeout=25, name="arch")
        start = q.serial_len()
        q.sendkey("q")
        q.wait_serial("halt command is not available", timeout=10, start=start)
        wait_press_any(q, start, timeout=5)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


# ---------------------------------------------------------------------------
# 3. Timeout
# ---------------------------------------------------------------------------

@test
def timeout_executes_default():
    workdir, esp = prepare_scenario("timeout-basic", timeout=2)
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(BLUE, timeout=25, name="arch")
        t0 = time.monotonic()
        q.wait_serial("TEST:ARCH-ENTRY-EXECUTED", timeout=8)
        elapsed = time.monotonic() - t0
        assert 0.4 <= elapsed <= 4.5, f"timeout fired at unexpected time: {elapsed:.2f}s"
        text = clean(q.serial_text())
        assert "carousel: timeout, executing card 2 `arch'" in text
        wait_press_any(q, 0)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


@test
def timeout_reset_by_navigation():
    workdir, esp = prepare_scenario("timeout-reset", timeout=2)
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(BLUE, timeout=25, name="arch")
        time.sleep(0.9)
        q.sendkey("right")
        q.wait_color(RED, timeout=6, name="bios")
        time.sleep(1.2)
        assert "TEST:ARCH-ENTRY-EXECUTED" not in clean(q.serial_text()), (
            "timeout was not reset by first navigation"
        )
        q.sendkey("left")
        q.wait_color(BLUE, timeout=6, name="arch-again")
        time.sleep(1.2)
        assert "TEST:ARCH-ENTRY-EXECUTED" not in clean(q.serial_text()), (
            "timeout was not reset by second navigation"
        )
        q.wait_serial("TEST:ARCH-ENTRY-EXECUTED", timeout=5)
        wait_press_any(q, 0)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


# ---------------------------------------------------------------------------
# 4. Arbitrary card counts and repeated navigation
# ---------------------------------------------------------------------------

def _card(cid, label, color, action="entry:arch-default"):
    return {
        "id": cid,
        "label": label,
        "desc": f"test card {cid}",
        "bg": color,
        "action": action,
    }


@test
def card_counts_one_two_eight():
    # N = 1: both arrows leave the only card selected.
    cards = [_card("only", "Only Card", (120, 60, 160))]
    workdir, esp = prepare_scenario(
        "cards-n1", cards=cards, default_id="only", profiles=[(1024, 768)]
    )
    q = Qemu(esp, workdir)
    try:
        q.start()
        img = q.wait_color((120, 60, 160), timeout=25, name="only")
        assert img.size == (1024, 768)
        for key in ("right", "left"):
            q.sendkey(key)
            time.sleep(0.3)
            shot = q.screendump(f"n1-{key}")
            assert color_fraction(shot, (120, 60, 160)) > 0.30
        assert q.alive()
        start = q.serial_len()
        q.sendkey("esc")
        wait_menu(q, start)
    finally:
        q.stop()

    # N = 2: left and right both select the other card.
    two_colors = [(176, 48, 40), (36, 96, 180)]
    cards = [
        _card("a", "Card A", two_colors[0]),
        _card("b", "Card B", two_colors[1]),
    ]
    workdir, esp = prepare_scenario(
        "cards-n2", cards=cards, default_id="a", profiles=[(1024, 768)]
    )
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(two_colors[0], timeout=25, name="n2-a")
        for key, expect in (
            ("right", 1), ("right", 0), ("left", 1), ("left", 0),
        ):
            q.sendkey(key)
            q.wait_color(two_colors[expect], timeout=8, name=f"n2-{key}-{expect}")
        assert q.alive()
    finally:
        q.stop()

    # N = 8: circular wrapping and repeated navigation without failure.
    colors8 = [
        (176, 48, 40), (40, 140, 80), (36, 96, 180), (150, 110, 30),
        (120, 50, 150), (30, 140, 150), (160, 70, 100), (95, 95, 95),
    ]
    cards = [_card(f"c{i}", f"Card {i}", c) for i, c in enumerate(colors8)]
    workdir, esp = prepare_scenario(
        "cards-n8", cards=cards, default_id="c5", profiles=[(1024, 768)]
    )
    q = Qemu(esp, workdir)
    try:
        q.start()
        img = q.wait_color(colors8[5], timeout=25, name="n8-c5")
        assert img.size == (1024, 768)
        idx = 5
        for step in range(1, 13):
            q.sendkey("right")
            idx = (idx + 1) % 8
            q.wait_color(colors8[idx], timeout=8, name=f"n8-right-{step}-c{idx}")
        for step in range(1, 9):
            q.sendkey("left")
            idx = (idx + 7) % 8
            q.wait_color(colors8[idx], timeout=8, name=f"n8-left-{step}-c{idx}")
        assert idx == 1
        assert q.alive()
    finally:
        q.stop()


# ---------------------------------------------------------------------------
# 5. Display profile selection and fallback
# ---------------------------------------------------------------------------

@test
def display_profile_fallbacks():
    # Preferred QHD/QHD profile absent -> 1920x1080 bundle selected.
    workdir, esp = prepare_scenario(
        "profile-fallback-1080", profiles=[(1920, 1080), (1024, 768)]
    )
    q = Qemu(esp, workdir)
    try:
        q.start()
        img = q.wait_color(BLUE, timeout=25, name="arch-1080")
        assert img.size == (1920, 1080), f"expected 1080p, got {img.size}"
        text = clean(q.serial_text())
        assert "profile 2560x1440 has no manifest, skipping" in text
        assert "selected profile 1920x1080, mode 1920x1080, 32 bpp, pitch 7680" in text
        start = q.serial_len()
        q.sendkey("esc")
        wait_menu(q, start)
        assert q.screendump("restored-from-1080").size == (1280, 800)
    finally:
        q.stop()

    # Only 1024x768 generated -> 1024x768 selected.
    workdir, esp = prepare_scenario("profile-fallback-1024", profiles=[(1024, 768)])
    q = Qemu(esp, workdir)
    try:
        q.start()
        img = q.wait_color(BLUE, timeout=25, name="arch-1024")
        assert img.size == (1024, 768), f"expected 1024x768, got {img.size}"
        assert "selected profile 1024x768, mode 1024x768" in clean(q.serial_text())
        start = q.serial_len()
        q.sendkey("esc")
        wait_menu(q, start)
    finally:
        q.stop()


@test
def display_profile_no_match():
    # GOP exposes no 3840x2160 mode in this QEMU/OVMF configuration.
    workdir, esp = prepare_scenario(
        "profile-no-mode", profiles=[(3840, 2160)], modes="3840x2160"
    )
    q = Qemu(esp, workdir)
    try:
        q.start()
        text = wait_clean_contains(q, "no matching display profile", timeout=30)
        assert "3840x2160 unavailable" in text
        assert "no suitable video mode found" in text
        shot = q.screendump("no-mode-error")
        assert shot.size == (1280, 800)
        dismiss_error_to_menu(q)
    finally:
        q.stop()

    # A mode exists in the list but no generated bundle matches it.
    workdir, esp = prepare_scenario(
        "profile-no-bundle", profiles=[(2560, 1440)], modes="1920x1080"
    )
    q = Qemu(esp, workdir)
    try:
        q.start()
        wait_clean_contains(q, "no matching display profile", timeout=30)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


# ---------------------------------------------------------------------------
# 6. Malformed/corrupt assets and action failures
# ---------------------------------------------------------------------------

def _replace_in_manifests(stage: Path, old: str, new: str) -> None:
    for manifest in (stage / "boot" / "grub" / "carousel").glob("*/manifest.txt"):
        text = manifest.read_text()
        assert old in text, f"{old!r} not in {manifest}"
        manifest.write_text(text.replace(old, new))


@test
def corrupt_default_png_falls_back():
    def mutate(stage: Path):
        for png in (stage / "boot" / "grub" / "carousel").glob("*/*arch.png"):
            png.write_bytes(b"\x89PNG\r\n\x1a\n" + b"corrupt" * 100)

    workdir, esp = prepare_scenario("fail-corrupt-png", mutate_stage=mutate)
    q = Qemu(esp, workdir)
    try:
        q.start()
        text = wait_clean_contains(q, "error:", timeout=30)
        assert "arch.png" in text
        wait_press_any(q, 0)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


@test
def wrong_dimensions_png_falls_back():
    def mutate(stage: Path):
        for png in (stage / "boot" / "grub" / "carousel").glob("*/*arch.png"):
            Image.new("RGB", (100, 80), (1, 2, 3)).save(png, "PNG")

    workdir, esp = prepare_scenario("fail-wrong-dims", mutate_stage=mutate)
    q = Qemu(esp, workdir)
    try:
        q.start()
        wait_clean_contains(q, "expected 2560x1440", timeout=30)
        text = re.sub(r"\s+", " ", clean(q.serial_text()))
        assert "is 100x80, expected 2560x1440" in text
        wait_press_any(q, 0)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


@test
def malformed_manifest_falls_back():
    for name, old, new, needle in (
        ("fail-bad-version", "version 1", "version 2", "unsupported version 2"),
        ("fail-bad-action", " fwsetup", " bogus-action", "unknown action identifier"),
    ):
        def mutate(stage: Path, old=old, new=new):
            _replace_in_manifests(stage, old, new)

        workdir, esp = prepare_scenario(name, mutate_stage=mutate)
        q = Qemu(esp, workdir)
        try:
            q.start()
            wait_clean_contains(q, needle, timeout=30)
            wait_press_any(q, 0)
            dismiss_error_to_menu(q)
        finally:
            q.stop()


@test
def missing_default_png_falls_back():
    def mutate(stage: Path):
        for png in (stage / "boot" / "grub" / "carousel").glob("*/*arch.png"):
            png.unlink()

    workdir, esp = prepare_scenario("fail-missing-default-png", mutate_stage=mutate)
    q = Qemu(esp, workdir)
    try:
        q.start()
        text = wait_clean_contains(q, "arch.png", timeout=30)
        assert "not found" in text
        wait_press_any(q, 0)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


@test
def missing_neighbor_png_falls_back_without_blank_state():
    def mutate(stage: Path):
        for png in (stage / "boot" / "grub" / "carousel").glob("*/*windows.png"):
            png.unlink()

    workdir, esp = prepare_scenario("fail-nav-missing-png", mutate_stage=mutate)
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(BLUE, timeout=25, name="arch")
        start = q.serial_len()
        q.sendkey("left")  # arch -> windows, whose PNG is missing
        q.wait_serial("windows.png", timeout=10, start=start)
        q.wait_serial("not found", timeout=5, start=start)
        wait_press_any(q, start)
        shot = q.screendump("nav-error")
        assert shot.size == (1280, 800), f"old mode not restored on nav failure: {shot.size}"
        assert color_fraction(shot, BLUE) < 0.05
        dismiss_error_to_menu(q)
    finally:
        q.stop()


@test
def missing_menu_entry_falls_back():
    def mutate(stage: Path):
        _replace_in_manifests(stage, "entry:arch-default", "entry:missing-entry")

    workdir, esp = prepare_scenario("fail-entry-not-found", mutate_stage=mutate)
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(BLUE, timeout=25, name="arch")
        start = q.serial_len()
        q.sendkey("ret")
        q.wait_serial("missing-entry", timeout=10, start=start)
        q.wait_serial("not found", timeout=5, start=start)
        wait_press_any(q, start)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


@test
def no_manifest_anywhere_falls_back():
    def mutate(stage: Path):
        shutil.rmtree(stage / "boot" / "grub" / "carousel")

    workdir, esp = prepare_scenario("fail-no-manifest", mutate_stage=mutate)
    q = Qemu(esp, workdir)
    try:
        q.start()
        wait_clean_contains(q, "no matching display profile", timeout=30)
        wait_press_any(q, 0)
        dismiss_error_to_menu(q)
    finally:
        q.stop()


# ---------------------------------------------------------------------------
# 7. Repeated Esc / re-entry cycles (non-recursive wrapper check)
# ---------------------------------------------------------------------------

@test
def repeated_esc_reentry_cycles():
    workdir, esp = prepare_scenario("reenter-cycles")
    q = Qemu(esp, workdir)
    try:
        q.start()
        q.wait_color(BLUE, timeout=25, name="cycle0-card")
        for cycle in range(3):
            menu_count = clean(q.serial_text()).count("GNU GRUB  version")
            profile_count = clean(q.serial_text()).count("carousel: selected profile")
            q.sendkey("esc")
            wait_count(q, "GNU GRUB  version", menu_count + 1, timeout=12)
            time.sleep(0.35)
            # Default highlighted entry is index 1 (Windows); move down once
            # to the "Re-enter carousel" entry and execute it.
            q.sendkey("down")
            time.sleep(0.1)
            q.sendkey("ret")
            wait_count(q, "carousel: selected profile", profile_count + 1, timeout=15)
            q.wait_color(BLUE, timeout=12, name=f"cycle{cycle + 1}-card")

        # Leave the final cycle to the original text menu and run an entry.
        menu_count = clean(q.serial_text()).count("GNU GRUB  version")
        q.sendkey("esc")
        wait_count(q, "GNU GRUB  version", menu_count + 1, timeout=12)
        time.sleep(0.35)
        q.sendkey("down")
        q.sendkey("down")
        time.sleep(0.1)
        q.sendkey("ret")
        wait_clean_contains(q, "TEST:TEXT-MENU-ENTRY-EXECUTED", timeout=10)
        assert q.alive()
        text = clean(q.serial_text())
        assert text.count("carousel: selected profile") == 4
        assert text.count("GNU GRUB  version") == 4
    finally:
        q.stop()


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("patterns", nargs="*", help="run only tests matching substrings")
    args = parser.parse_args()

    selected = []
    for fn in TESTS:
        if not args.patterns or any(p in fn.__name__ for p in args.patterns):
            selected.append(fn)

    if not selected:
        print("no tests selected")
        return 2

    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    failures = []
    started = time.monotonic()
    for fn in selected:
        t0 = time.monotonic()
        try:
            fn()
        except Exception as exc:  # noqa: BLE001
            failures.append((fn.__name__, exc))
            print(f"FAIL {fn.__name__} ({time.monotonic() - t0:.1f}s): {exc}")
            traceback.print_exc(limit=4)
        else:
            print(f"PASS {fn.__name__} ({time.monotonic() - t0:.1f}s)")

    print()
    print(
        f"{len(selected) - len(failures)}/{len(selected)} tests passed in "
        f"{time.monotonic() - started:.1f}s"
    )
    if failures:
        print("failed tests:")
        for name, exc in failures:
            print(f"  - {name}: {exc}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
