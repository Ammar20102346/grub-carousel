#!/usr/bin/env python3
"""Tests for the prebuilt GRUB Carousel payload and generated sample project.

1. Builds the versioned prebuilt payload (artifacts/payload) and compiles the
   sample project through the normal compiler into artifacts/boot/EFI/Carousel;
   verifies payload metadata, generated GRUB configs/manifests and that the
   pinned GRUB source tree is restored after temporary build patches.
2. Boots the generated sample payload from an ESP in QEMU + OVMF: default card,
   navigation, silent hardware-safe config and Esc return to the generated text
   menu.
3. Runs the mocked transactional installer tests for try/install/uninstall.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from PIL import Image, ImageChops  # noqa: E402

from phase0_lib import (  # noqa: E402
    Qemu,
    ensure_qemu_artifacts,
    make_esp,
    png_properties,
    stage_common,
)

from test_local_builder import (  # noqa: E402
    installer_install_and_uninstall_preserves_unrelated,
    installer_try_and_bootnext_semantics,
)

ROOT = Path(__file__).resolve().parent.parent
RUNS = ROOT / "artifacts" / "boot-entry" / "runs"
PAYLOAD = ROOT / "artifacts" / "boot" / "EFI" / "Carousel"
PAYLOAD_TEMPLATE = ROOT / "artifacts" / "payload"
BUILD_SCRIPT = ROOT / "scripts" / "build-boot-entry.sh"
INFO_C = ROOT / "third_party" / "grub-2.14" / "grub-core" / "kern" / "efi" / "init.c"
GOP_C = ROOT / "third_party" / "grub-2.14" / "grub-core" / "video" / "efi_gop.c"
TARBALL = ROOT / "third_party" / "grub-2.14.tar.xz"

TESTS = []


def test(fn):
    TESTS.append(fn)
    return fn


def fresh_workdir(name: str) -> Path:
    wd = RUNS / name
    if wd.exists():
        shutil.rmtree(wd)
    wd.mkdir(parents=True)
    return wd


def match_fraction(shot: Image.Image, expected: Image.Image) -> float:
    a = shot.convert("RGB")
    b = expected.convert("RGB")
    if a.size != b.size:
        return 0.0
    diff = ImageChops.difference(a, b)
    r, g, bl = diff.split()
    mask = ImageChops.lighter(ImageChops.lighter(r, g), bl)
    if mask.getbbox() is None:
        return 1.0
    hist = mask.histogram()
    return hist[0] / (a.width * a.height)


def wait_image(q: Qemu, expected_path: Path, *, timeout=12.0, name="match"):
    with Image.open(expected_path) as im:
        expected = im.convert("RGB").copy()
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        if not q.alive():
            raise AssertionError(
                f"QEMU exited while waiting for {expected_path.name}; "
                f"serial tail:\n{q.serial_text()[-1500:]}"
            )
        try:
            shot = q.screendump(f"{name}-poll")
        except Exception:  # noqa: BLE001
            if not q.alive():
                raise
            time.sleep(0.15)
            continue
        frac = match_fraction(shot, expected)
        last = (shot.size, round(frac, 6))
        if frac >= 0.9999:
            shot.save(q.shot_dir / f"{name}.png")
            poll = q.shot_dir / f"{name}-poll.png"
            if poll.exists():
                poll.unlink()
            return shot, frac, q.shot_dir / f"{name}.png"
        time.sleep(0.15)
    raise AssertionError(f"timed out waiting for {expected_path.name}; last={last}")


def ensure_payload() -> None:
    proc = subprocess.run(
        [str(BUILD_SCRIPT)],
        cwd=str(ROOT),
        text=True,
        capture_output=True,
        timeout=300,
    )
    if proc.returncode != 0:
        raise AssertionError(f"build-boot-entry.sh failed:\n{proc.stdout}\n{proc.stderr}")


@test
def payload_build_and_manifests():
    ensure_payload()
    version = (ROOT / "VERSION").read_text().strip()
    template_meta = json.loads((PAYLOAD_TEMPLATE / "payload.json").read_text())
    template_efi = (PAYLOAD_TEMPLATE / "GRUBX64.EFI").read_bytes()
    assert len(template_efi) > 100_000 and template_efi[:2] == b"MZ"
    assert template_meta["version"] == version and template_meta["grubVersion"] == "2.14"
    assert template_meta["efiSha256"] == hashlib.sha256(template_efi).hexdigest()
    assert template_meta["secureBoot"]["signed"] is False
    for patch in ("patches/0001-disable-signed-image-lockdown-verifiers.patch", "patches/0002-gop-direct-framebuffer-presentation.patch"):
        assert (PAYLOAD_TEMPLATE / patch).stat().st_size > 80, patch

    assert (PAYLOAD / "GRUBX64.EFI").read_bytes() == template_efi
    assert (PAYLOAD / "grub.cfg").is_file() and (PAYLOAD / "original.cfg").is_file()
    build_info = json.loads((PAYLOAD / "build-info.json").read_text())
    assert build_info["projectId"] == "sample-carousel" and build_info["payloadVersion"] == version
    assert build_info["efiSha256"] == template_meta["efiSha256"]
    assert build_info["profiles"] == ["2560x1440", "1920x1080", "1280x720", "1024x768"]
    assert build_info["defaultCardId"] == "arch" and build_info["timeoutSeconds"] == 10

    # Pinned GRUB sources must be restored after temporary boot-image patches.
    for rel, path in (
        ("grub-2.14/grub-core/kern/efi/init.c", INFO_C),
        ("grub-2.14/grub-core/video/efi_gop.c", GOP_C),
    ):
        expected = subprocess.run(["tar", "-xOf", str(TARBALL), rel], check=True, capture_output=True).stdout
        assert path.read_bytes() == expected, f"{rel} was not restored"

    # Generated wrapper: dynamic ordered profiles, fixed bundle path, silent.
    cfg = (PAYLOAD / "grub.cfg").read_text()
    assert 'carousel --bundle /EFI/Carousel/bundle --modes "2560x1440,1920x1080,1280x720,1024x768"' in cfg
    assert "source /EFI/Carousel/original.cfg" in cfg
    for line in cfg.splitlines():
        if line.strip().startswith("carousel "):
            assert "--verbose" not in line, line
    # Generated fallback menu: stable per-card entries + standard actions, no
    # hardcoded old test ids.
    orig = (PAYLOAD / "original.cfg").read_text()
    assert "menuentry --id 'card-1-target' 'Windows' --class windows --class os {" in orig
    assert "chainloader '/EFI/Microsoft/Boot/bootmgfw.efi'" in orig
    assert "menuentry --id 'card-2-target' 'Arch Linux' --class gnu-linux --class os {" in orig
    assert "chainloader '/EFI/Linux/arch-linux.efi'" in orig
    for std in ("firmware-setup", "restart", "shutdown"):
        assert orig.count(f"menuentry --id '{std}'") == 1
    assert "windows-real" not in orig and "arch-real" not in orig

    # Manifests + GRUB-safe PNGs from the compiled sample bundle.
    for label, size in (
        ("2560x1440", (2560, 1440)),
        ("1920x1080", (1920, 1080)),
        ("1280x720", (1280, 720)),
        ("1024x768", (1024, 768)),
    ):
        manifest = (PAYLOAD / "bundle" / label / "manifest.txt").read_text().splitlines()
        assert f"profile {size[0]} {size[1]}" in manifest
        assert "default arch" in manifest and "timeout 10" in manifest and "cards 3" in manifest
        for idx, cid, action in (
            (0, "bios", "fwsetup"),
            (1, "windows", "entry:card-1-target"),
            (2, "arch", "entry:card-2-target"),
        ):
            line = f"card {idx} {cid} /EFI/Carousel/bundle/{label}/card-{idx:02d}-{cid}.png {action}"
            assert line in manifest, f"missing manifest line: {line}"
            png = PAYLOAD / "bundle" / label / f"card-{idx:02d}-{cid}.png"
            info = png_properties(png)
            assert (info["width"], info["height"]) == size
            assert info["bit_depth"] == 8 and info["color_type"] == 2 and info["interlace"] == 0
            assert build_info["files"][f"bundle/{label}/{png.name}"] == hashlib.sha256(png.read_bytes()).hexdigest()


@test
def qemu_payload_boot_and_menu():
    ensure_payload()
    ensure_qemu_artifacts()
    wd = fresh_workdir("qemu-plain")
    stage = wd / "stage"
    stage_common(stage)
    shutil.copytree(PAYLOAD, stage / "EFI" / "Carousel")
    shutil.copy2(PAYLOAD / "GRUBX64.EFI", stage / "EFI" / "BOOT" / "BOOTX64.EFI")
    esp = wd / "esp.img"
    make_esp(esp, stage)

    q = Qemu(esp, wd)
    try:
        q.start()
        qhd = PAYLOAD / "bundle" / "2560x1440"

        shot, frac, _ = wait_image(q, qhd / "card-02-arch.png", timeout=40, name="default")
        assert shot.size == (2560, 1440), f"default card size: {shot.size}"
        assert frac == 1.0, f"default card differs from generated PNG: {frac}"

        q.sendkey("right")
        shot, frac, _ = wait_image(q, qhd / "card-00-bios.png", timeout=30, name="bios")
        assert shot.size == (2560, 1440) and frac == 1.0, (shot.size, frac)

        q.sendkey("right")
        shot, frac, _ = wait_image(q, qhd / "card-01-windows.png", timeout=30, name="windows")
        assert shot.size == (2560, 1440) and frac == 1.0, (shot.size, frac)

        # The real-hardware-safe generated wrapper must not produce EFI console
        # logs after selecting a GOP mode (no --verbose passed to carousel).
        assert "carousel: selected profile" not in q.serial_text(), "generated wrapper enabled --verbose"

        q.sendkey("esc")
        menu = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            assert q.alive(), "QEMU exited after Esc"
            shot = q.screendump("menu-poll")
            if shot.size == (1280, 800):
                hist = shot.convert("L").histogram()
                bright = sum(hist[100:])
                menu_top = shot.crop((0, 60, 1280, 300)).convert("L").histogram()
                if bright > 500 and sum(menu_top[100:]) > 200:
                    menu = shot
                    (q.shot_dir / "menu.png").write_bytes((q.shot_dir / "menu-poll.png").read_bytes())
                    break
            time.sleep(0.15)
        assert menu is not None, "Esc did not return to the generated 1280x800 text menu"
    finally:
        q.stop()
        shutil.rmtree(stage, ignore_errors=True)
        if esp.exists():
            esp.unlink()


@test
def installer_mock_try_install_uninstall():
    installer_try_and_bootnext_semantics()
    installer_install_and_uninstall_preserves_unrelated()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("patterns", nargs="*")
    args = parser.parse_args()
    selected = [fn for fn in TESTS if not args.patterns or any(p in fn.__name__ for p in args.patterns)]
    if not selected:
        print("no tests selected")
        return 2
    RUNS.mkdir(parents=True, exist_ok=True)
    failures = []
    started = time.monotonic()
    for fn in selected:
        t0 = time.monotonic()
        try:
            fn()
        except Exception as exc:  # noqa: BLE001
            failures.append((fn.__name__, exc))
            print(f"FAIL {fn.__name__} ({time.monotonic() - t0:.1f}s): {exc}")
            traceback.print_exc(limit=5)
        else:
            print(f"PASS {fn.__name__} ({time.monotonic() - t0:.1f}s)")
    print()
    print(f"{len(selected) - len(failures)}/{len(selected)} tests passed in {time.monotonic() - started:.1f}s")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
