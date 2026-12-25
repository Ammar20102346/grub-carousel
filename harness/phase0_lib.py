#!/usr/bin/env python3
"""Phase 0 harness helpers: test assets, ESP images, QEMU/OVMF monitor control."""

from __future__ import annotations

import os
import shutil
import socket
import struct
import subprocess
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ROOT / ".tools" / "root"
TOOLS_BIN = TOOLS / "usr" / "bin"
QEMU = TOOLS_BIN / "qemu-system-x86_64"
QEMU_SHARE = TOOLS / "usr" / "share" / "qemu"
OVMF_CODE = TOOLS / "usr" / "share" / "edk2" / "x64" / "OVMF_CODE.4m.fd"
OVMF_VARS = TOOLS / "usr" / "share" / "edk2" / "x64" / "OVMF_VARS.4m.fd"

GRUB_BUILD = ROOT / "build" / "grub-2.14"
GRUB_CORE = GRUB_BUILD / "grub-core"
CAROUSEL_MOD = ROOT / "artifacts" / "grub" / "carousel.mod"

ARTIFACTS = ROOT / "artifacts" / "phase0"
CORE_EFI = ARTIFACTS / "BOOTX64.EFI"
TESTAPP_EFI = ARTIFACTS / "testapp.efi"

FONT_BOLD = "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf"
FONT_REG = "/usr/share/fonts/TTF/DejaVuSans.ttf"

ESP_PART_OFFSET = 2048 * 512
ESP_PART_SECTORS = 126976
ESP_SIZE = 64 * 1024 * 1024

DEFAULT_MODES = "2560x1440,1920x1080,1024x768"


class HarnessError(RuntimeError):
    pass


def run(cmd, **kwargs):
    proc = subprocess.run(cmd, text=True, capture_output=True, **kwargs)
    if proc.returncode != 0:
        raise HarnessError(
            f"command failed ({proc.returncode}): {cmd}\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
        )
    return proc.stdout


def tool_env():
    env = os.environ.copy()
    env["PATH"] = f"{TOOLS_BIN}:{env.get('PATH', '')}"
    env["LD_LIBRARY_PATH"] = f"{TOOLS / 'usr' / 'lib'}:{env.get('LD_LIBRARY_PATH', '')}"
    return env


def ensure_qemu_artifacts():
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    if CORE_EFI.exists() and TESTAPP_EFI.exists():
        return

    early = ARTIFACTS / "early.cfg"
    early.write_text(
        "search --no-floppy --file --set=root /boot/grub/grub.cfg\n"
        "set prefix=($root)/boot/grub\n"
        "normal\n"
    )

    run(
        [
            str(GRUB_BUILD / "grub-mkimage"),
            "-O", "x86_64-efi",
            "-d", str(GRUB_CORE),
            "-p", "/boot/grub",
            "-c", str(early),
            "-o", str(CORE_EFI),
            "part_gpt", "part_msdos", "fat", "normal", "configfile",
            "search", "search_fs_file",
        ]
    )

    app_cfg = ARTIFACTS / "testapp.cfg"
    app_cfg.write_text(
        'echo "CAROUSEL-TESTAPP-BOOTED"\n'
        "sleep 2\n"
        "halt\n"
    )
    run(
        [
            str(GRUB_BUILD / "grub-mkstandalone"),
            "-O", "x86_64-efi",
            "-d", str(GRUB_CORE),
            "--install-modules=normal echo sleep halt terminal boot extcmd gettext",
            "--locales=", "--fonts=", "--themes=", "--core-compress=none",
            "-o", str(TESTAPP_EFI),
            f"boot/grub/grub.cfg={app_cfg}",
        ]
    )


# --------------------------------------------------------------------------
# Test PNG cards
# --------------------------------------------------------------------------

def png_properties(path: Path) -> dict:
    data = path.read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise HarnessError(f"not a PNG: {path}")
    length, ctype = struct.unpack(">I4s", data[8:16])
    if ctype != b"IHDR" or length != 13:
        raise HarnessError(f"missing IHDR: {path}")
    width, height, bit_depth, color_type, comp, filt, interlace = struct.unpack(
        ">IIBBBBB", data[16:29]
    )
    return {
        "width": width,
        "height": height,
        "bit_depth": bit_depth,
        "color_type": color_type,
        "interlace": interlace,
        "bytes": len(data),
    }


def _fit_font(path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(path, size)


def _centered(draw, y, text, font, fill, width):
    box = draw.textbbox((0, 0), text, font=font)
    tw = box[2] - box[0]
    th = box[3] - box[1]
    draw.text(((width - tw) // 2 - box[0], y - box[1]), text, font=font, fill=fill)
    return th


def make_card_png(
    path: Path,
    width: int,
    height: int,
    *,
    background: tuple[int, int, int],
    title: str,
    subtitle: str,
    left_label: str,
    right_label: str,
    footer: str = "Enter: boot    Esc: text menu    Q: power off",
    profile_label: str = "",
) -> None:
    img = Image.new("RGB", (width, height), background)
    draw = ImageDraw.Draw(img)

    # Simple, deterministic test card layout scaled to the target resolution.
    s = height / 1080.0
    accent = (245, 245, 245)
    muted = (230, 230, 230)
    dim = (40, 40, 40)

    # Top/bottom bars and a central panel.
    draw.rectangle([0, 0, width, int(24 * s)], fill=(20, 20, 20))
    draw.rectangle([0, height - int(24 * s), width, height], fill=(20, 20, 20))
    panel = [int(140 * s), int(190 * s), width - int(140 * s), height - int(190 * s)]
    draw.rounded_rectangle(panel, radius=int(36 * s), fill=dim, outline=accent, width=max(2, int(4 * s)))

    title_font = _fit_font(FONT_BOLD, int(150 * s))
    sub_font = _fit_font(FONT_REG, int(52 * s))
    nav_font = _fit_font(FONT_BOLD, int(46 * s))
    small_font = _fit_font(FONT_REG, int(34 * s))

    y = int(260 * s)
    _centered(draw, y, title, title_font, accent, width)
    y += int(200 * s)
    _centered(draw, y, subtitle, sub_font, muted, width)
    y += int(240 * s)
    _centered(
        draw,
        y,
        f"\u2190  {left_label}          {right_label}  \u2192",
        nav_font,
        accent,
        width,
    )
    y += int(150 * s)
    _centered(draw, y, footer, small_font, muted, width)

    if profile_label:
        _centered(
            draw,
            height - int(86 * s),
            f"{profile_label}  |  {width}x{height}",
            small_font,
            (220, 220, 220),
            width,
        )

    img.save(path, "PNG", optimize=False)
    props = png_properties(path)
    if (props["width"], props["height"]) != (width, height):
        raise HarnessError(f"unexpected PNG dimensions for {path}: {props}")
    if props["bit_depth"] != 8 or props["color_type"] != 2 or props["interlace"] != 0:
        raise HarnessError(f"unexpected PNG encoding for {path}: {props}")


def generate_bundle(
    stage_root: Path,
    grub_prefix: str,
    profiles: list[tuple[int, int]],
    cards: list[dict],
    *,
    default_id: str,
    timeout: int = 0,
    default_index: int | None = None,
) -> None:
    """Generate Phase 0 test cards/manifests under stage_root/<grub_prefix>."""
    if len(cards) < 1:
        raise ValueError("need at least one card")

    bundle_dir = stage_root / grub_prefix.lstrip("/")
    ids = [c["id"] for c in cards]
    if len(set(ids)) != len(ids):
        raise ValueError(f"duplicate card id in {ids}")

    for profile in profiles:
        w, h = profile
        pdir = bundle_dir / f"{w}x{h}"
        pdir.mkdir(parents=True, exist_ok=True)

        for i, card in enumerate(cards):
            left = cards[(i - 1) % len(cards)]["label"]
            right = cards[(i + 1) % len(cards)]["label"]
            image_grub_path = (
                f"{grub_prefix.rstrip('/')}/{w}x{h}/card-{i:02d}-{card['id']}.png"
            )
            make_card_png(
                pdir / f"card-{i:02d}-{card['id']}.png",
                w,
                h,
                background=card["bg"],
                title=card["label"],
                subtitle=card.get("desc", ""),
                left_label=left,
                right_label=right,
                footer=card.get(
                    "footer", "Enter: boot    Esc: text menu    Q: power off"
                ),
                profile_label=card.get("profile_label", "GRUB carousel test"),
            )

        lines = [
            "# grub-carousel Phase 0 test manifest",
            "version 1",
            f"profile {w} {h}",
            f"default {default_id}",
            f"timeout {timeout}",
            f"cards {len(cards)}",
        ]
        for i, card in enumerate(cards):
            image_grub_path = (
                f"{grub_prefix.rstrip('/')}/{w}x{h}/card-{i:02d}-{card['id']}.png"
            )
            lines.append(
                f"card {i} {card['id']} {image_grub_path} {card['action']}"
            )
        (pdir / "manifest.txt").write_text("\n".join(lines) + "\n")

    del default_index  # reserved for future numeric defaults


def main_cards() -> list[dict]:
    return [
        {
            "id": "bios",
            "label": "BIOS",
            "desc": "UEFI Firmware Settings",
            "bg": (176, 48, 40),
            "action": "fwsetup",
        },
        {
            "id": "windows",
            "label": "Windows",
            "desc": "Windows Boot Manager",
            "bg": (40, 140, 80),
            "action": "entry:windows-test",
        },
        {
            "id": "arch",
            "label": "Arch Linux",
            "desc": "Default Arch boot entry",
            "bg": (36, 96, 180),
            "action": "entry:arch-default",
        },
    ]


# --------------------------------------------------------------------------
# ESP image creation
# --------------------------------------------------------------------------

def stage_common(stage: Path) -> None:
    ensure_qemu_artifacts()
    stage.mkdir(parents=True, exist_ok=True)

    efi_boot = stage / "EFI" / "BOOT"
    efi_test = stage / "EFI" / "Test"
    mods = stage / "boot" / "grub" / "x86_64-efi"
    for d in (efi_boot, efi_test, mods, stage / "boot" / "grub"):
        d.mkdir(parents=True, exist_ok=True)

    shutil.copy2(CORE_EFI, efi_boot / "BOOTX64.EFI")
    shutil.copy2(TESTAPP_EFI, efi_test / "testapp.efi")

    for mod in GRUB_CORE.glob("*.mod"):
        shutil.copy2(mod, mods / mod.name)
    shutil.copy2(CAROUSEL_MOD, mods / "carousel.mod")


def make_esp(img_path: Path, stage: Path) -> None:
    if img_path.exists():
        img_path.unlink()
    with open(img_path, "wb") as f:
        f.truncate(ESP_SIZE)

    sfdisk_input = (
        "label: gpt\n"
        f"start=2048, size={ESP_PART_SECTORS}, "
        'type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B, name="ESP"\n'
    )
    proc = subprocess.run(
        [str(Path("/usr/bin/sfdisk")), "-q", str(img_path)],
        input=sfdisk_input,
        text=True,
        capture_output=True,
    )
    if proc.returncode != 0:
        raise HarnessError(f"sfdisk failed: {proc.stderr}")

    env = tool_env()
    offset_img = f"{img_path}@@{ESP_PART_OFFSET}"
    run([str(TOOLS_BIN / "mformat"), "-i", offset_img, "-F", "-v", "CAROUSEL", "::"], env=env)

    tops = [str(p) for p in sorted(stage.iterdir())]
    run([str(TOOLS_BIN / "mcopy"), "-o", "-s", "-i", offset_img, *tops, "::"], env=env)


# --------------------------------------------------------------------------
# QEMU/OVMF control
# --------------------------------------------------------------------------

class Qemu:
    def __init__(
        self,
        esp_img: Path,
        workdir: Path,
        *,
        memory_mb: int = 1024,
        no_reboot: bool = True,
        extra_args: list[str] | None = None,
    ):
        self.esp_img = Path(esp_img)
        self.workdir = Path(workdir)
        self.workdir.mkdir(parents=True, exist_ok=True)
        self.serial = self.workdir / "serial.log"
        self.sock_path = self.workdir / "monitor.sock"
        self.vars = self.workdir / "OVMF_VARS.fd"
        self.shot_dir = self.workdir / "shots"
        self.shot_dir.mkdir(exist_ok=True)
        self.memory_mb = memory_mb
        self.no_reboot = no_reboot
        self.extra_args = list(extra_args or [])
        self.proc: subprocess.Popen | None = None
        self.sock: socket.socket | None = None
        self._sock_buf = b""

    def start(self) -> None:
        for p in (self.serial, self.sock_path):
            if p.exists():
                p.unlink()
        shutil.copy2(OVMF_VARS, self.vars)

        env = tool_env()
        cmd = [
            str(QEMU),
            "-enable-kvm", "-machine", "q35",
            "-m", str(self.memory_mb), "-smp", "2",
            "-drive", f"if=pflash,format=raw,readonly=on,file={OVMF_CODE}",
            "-drive", f"if=pflash,format=raw,file={self.vars}",
            "-drive", f"file={self.esp_img},format=raw,if=virtio",
            "-display", "none", "-vga", "std",
            "-L", str(QEMU_SHARE),
            "-serial", f"file:{self.serial}",
            "-monitor", f"unix:{self.sock_path},server=on,wait=off",
            *self.extra_args,
        ]
        if self.no_reboot:
            cmd.append("-no-reboot")
        self.qemu_out = self.workdir / "qemu.out"
        self.out_fh = open(self.qemu_out, "wb")
        self.proc = subprocess.Popen(cmd, stdout=self.out_fh, stderr=subprocess.STDOUT, env=env)

        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.sock_path.exists():
                try:
                    self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    self.sock.settimeout(2)
                    self.sock.connect(str(self.sock_path))
                    self._read_until_prompt()
                    break
                except OSError:
                    if self.sock:
                        self.sock.close()
                    self.sock = None
            if self.proc.poll() is not None:
                raise HarnessError(
                    f"QEMU exited early ({self.proc.returncode}): {self.qemu_out.read_text(errors='replace')}"
                )
            time.sleep(0.05)

        if self.sock is None:
            raise HarnessError("could not connect to QEMU monitor")

    def _read_until_prompt(self, timeout: float = 5.0) -> str:
        assert self.sock is not None
        data = b""
        deadline = time.monotonic() + timeout
        prompt = b"(qemu) "
        while prompt not in self._sock_buf:
            remain = deadline - time.monotonic()
            if remain <= 0:
                raise HarnessError(f"monitor timeout; buffered: {self._sock_buf!r}")
            self.sock.settimeout(remain)
            try:
                chunk = self.sock.recv(4096)
            except socket.timeout:
                raise HarnessError(f"monitor timeout; buffered: {self._sock_buf!r}")
            if not chunk:
                raise HarnessError("monitor connection closed")
            self._sock_buf += chunk
        idx = self._sock_buf.index(prompt) + len(prompt)
        out = self._sock_buf[:idx]
        self._sock_buf = self._sock_buf[idx:]
        return out.decode(errors="replace")

    def hmp(self, command: str, timeout: float = 10.0) -> str:
        if self.sock is None:
            raise HarnessError("monitor is not connected")
        if self.proc and self.proc.poll() is not None:
            raise HarnessError("QEMU has already exited")
        self.sock.sendall(command.encode() + b"\n")
        return self._read_until_prompt(timeout=timeout)

    def sendkey(self, key: str, hold_ms: int | None = None, settle: float = 0.15) -> None:
        cmd = f"sendkey {key}" + (f" {hold_ms}" if hold_ms is not None else "")
        self.hmp(cmd)
        time.sleep(settle)

    def serial_text(self) -> str:
        if not self.serial.exists():
            return ""
        return self.serial.read_bytes().decode("utf-8", errors="replace")

    def wait_serial(self, needle: str, timeout: float = 20.0, start: int = 0) -> str:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            text = self.serial_text()
            if needle in text[start:]:
                return text
            if self.proc and self.proc.poll() is not None:
                # One last read after exit.
                text = self.serial_text()
                if needle in text[start:]:
                    return text
            time.sleep(0.05)
        tail = self.serial_text()[-3000:]
        raise HarnessError(f"timed out waiting for serial {needle!r}; tail:\n{tail}")

    def serial_len(self) -> int:
        return len(self.serial_text())

    def alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def wait_exit(self, timeout: float = 15.0) -> int:
        assert self.proc is not None
        try:
            return self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            raise HarnessError("timed out waiting for QEMU to exit")

    def screendump(self, name: str) -> Image.Image:
        ppm = self.shot_dir / f"{name}.ppm"
        png = self.shot_dir / f"{name}.png"
        if ppm.exists():
            ppm.unlink()
        self.hmp(f"screendump {ppm}")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if ppm.exists() and ppm.stat().st_size > 0:
                try:
                    with Image.open(ppm) as raw:
                        raw.load()
                        rgb_img = raw.convert("RGB")
                    rgb_img.save(png)
                    ppm.unlink()
                    return rgb_img
                except Exception:
                    pass
            time.sleep(0.03)
        raise HarnessError(f"screendump failed: {ppm}")

    def wait_color(
        self,
        rgb: tuple[int, int, int],
        timeout: float = 20.0,
        name: str = "wait",
        min_fraction: float = 0.20,
    ):
        """Wait until RGB covers at least min_fraction of the framebuffer."""
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            if not self.alive():
                raise HarnessError(
                    f"QEMU exited while waiting for color {rgb}; serial tail:\n{self.serial_text()[-2000:]}"
                )
            try:
                img = self.screendump(f"{name}-poll")
            except HarnessError:
                if not self.alive():
                    raise
                time.sleep(0.15)
                continue
            frac = color_fraction(img, rgb)
            last = (dominant_color(img), round(frac, 4))
            if frac >= min_fraction:
                img.save(self.shot_dir / f"{name}.png")
                poll_path = self.shot_dir / f"{name}-poll.png"
                if poll_path.exists() and poll_path.name != f"{name}.png":
                    poll_path.unlink()
                return img
            time.sleep(0.15)
        raise HarnessError(f"timed out waiting for card color {rgb}, last={last}")

    def stop(self) -> None:
        try:
            if self.sock is not None:
                try:
                    self.sock.sendall(b"quit\n")
                except OSError:
                    pass
                self.sock.close()
                self.sock = None
        finally:
            if self.proc is not None and self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=3)
            if hasattr(self, "out_fh") and self.out_fh:
                self.out_fh.close()


def dominant_color(img: Image.Image) -> tuple[int, int, int]:
    rgb = img.convert("RGB")
    colors = rgb.getcolors(maxcolors=rgb.width * rgb.height)
    if not colors:
        raise HarnessError("cannot count image colors")
    colors.sort(key=lambda item: item[0], reverse=True)
    return colors[0][1]


def color_fraction(img: Image.Image, rgb: tuple[int, int, int]) -> float:
    rgb_img = img.convert("RGB")
    total = rgb_img.width * rgb_img.height
    colors = dict((c, n) for n, c in rgb_img.getcolors(maxcolors=total))
    return colors.get(rgb, 0) / total


def write_standard_configs(
    stage: Path,
    *,
    bundle_grub_path: str = "/boot/grub/carousel",
    modes: str = DEFAULT_MODES,
    original_cfg: str | None = None,
    wrapper_extra: str = "",
    carousel_extra: str = "--verbose",
) -> None:
    grub_dir = stage / "boot" / "grub"
    grub_dir.mkdir(parents=True, exist_ok=True)

    if original_cfg is None:
        original_cfg = """\
set default="1"
set timeout=-1
set timeout_style=menu

menuentry --id 'arch-default' 'Arch Linux (default entry marker)' {
    echo "TEST:ARCH-ENTRY-EXECUTED"
    sleep 1
}

menuentry --id 'windows-test' 'Windows Boot Manager (chainload marker)' {
    echo "TEST:WINDOWS-CHAINLOAD-ENTRY-EXECUTED"
    chainloader /EFI/Test/testapp.efi
}

menuentry --id 'reenter-carousel' 'Re-enter carousel (test)' {
    configfile /boot/grub/grub.cfg
}

menuentry --id 'text-menu-marker' 'Original text menu marker' {
    echo "TEST:TEXT-MENU-ENTRY-EXECUTED"
    sleep 1
}
"""
    (grub_dir / "original.cfg").write_text(original_cfg)

    wrapper = f"""\
# Phase 0 carousel wrapper config.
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

# Load the untouched original configuration to populate the menu context
# without showing it. The carousel executes entries by id from this menu.
source /boot/grub/original.cfg

carousel --bundle {bundle_grub_path} --modes "{modes}" {carousel_extra}
{wrapper_extra}
# After Esc or any handled failure, fall through to the original text menu.
set timeout=-1
"""
    (grub_dir / "grub.cfg").write_text(wrapper)


def prepare_scenario(
    name: str,
    *,
    bundle_grub_path: str = "/boot/grub/carousel",
    cards: list[dict] | None = None,
    profiles: list[tuple[int, int]] | None = None,
    default_id: str | None = None,
    timeout: int = 0,
    modes: str = DEFAULT_MODES,
    original_cfg: str | None = None,
    wrapper_extra: str = "",
    carousel_extra: str = "--verbose",
    mutate_stage=None,
):
    ensure_qemu_artifacts()
    run_root = ARTIFACTS / "runs"
    run_root.mkdir(parents=True, exist_ok=True)
    workdir = run_root / name
    if workdir.exists():
        shutil.rmtree(workdir)
    stage = workdir / "stage"
    stage.mkdir(parents=True)

    stage_common(stage)

    if cards is None:
        cards = main_cards()
    if profiles is None:
        profiles = [(2560, 1440), (1920, 1080), (1024, 768)]
    if default_id is None:
        default_id = "arch"

    generate_bundle(
        stage,
        bundle_grub_path,
        profiles,
        cards,
        default_id=default_id,
        timeout=timeout,
    )
    write_standard_configs(
        stage,
        bundle_grub_path=bundle_grub_path,
        modes=modes,
        original_cfg=original_cfg,
        wrapper_extra=wrapper_extra,
        carousel_extra=carousel_extra,
    )

    if mutate_stage is not None:
        mutate_stage(stage)

    esp = workdir / "esp.img"
    make_esp(esp, stage)
    return workdir, esp
