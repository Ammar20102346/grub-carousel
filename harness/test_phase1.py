#!/usr/bin/env python3
"""Phase 1 acceptance tests for carousel-gen (HTML/CSS -> GRUB card bundles).

Covers the generic page-to-PNG CLI, metadata injection, page readiness, local
HTTP pages, network guard, config validation, manifest/preview output,
determinism, and a real QEMU + OVMF run displaying the generated bundle.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import socket
import subprocess
import sys
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from PIL import Image, ImageChops  # noqa: E402

from phase0_lib import (  # noqa: E402
    DEFAULT_MODES,
    Qemu,
    ensure_qemu_artifacts,
    make_esp,
    png_properties,
    stage_common,
    write_standard_configs,
)

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "scripts" / "carousel-gen.sh"
EXAMPLES = ROOT / "generator" / "examples"
RUNS = ROOT / "artifacts" / "phase1" / "runs"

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


def run_cli(args: list, *, cwd: Path | str = ROOT, timeout: int = 180):
    return subprocess.run(
        [str(CLI), *[str(a) for a in args]],
        cwd=str(cwd),
        text=True,
        capture_output=True,
        timeout=timeout,
    )


def run_ok(args: list, *, cwd: Path | str = ROOT, timeout: int = 180):
    proc = run_cli(args, cwd=cwd, timeout=timeout)
    assert proc.returncode == 0, (
        f"command failed ({proc.returncode}): {args}\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
    )
    return proc


def assert_png(path: Path, width: int, height: int) -> dict:
    assert path.exists(), f"missing PNG: {path}"
    info = png_properties(path)
    assert (info["width"], info["height"]) == (width, height), (
        f"{path}: wrong size {info['width']}x{info['height']}, expected {width}x{height}"
    )
    assert info["bit_depth"] == 8, f"{path}: bit depth {info['bit_depth']} != 8"
    assert info["color_type"] == 2, f"{path}: color type {info['color_type']} != RGB(2)"
    assert info["interlace"] == 0, f"{path}: PNG is interlaced"
    with Image.open(path) as im:
        im.load()
        assert im.mode == "RGB", f"{path}: Pillow mode {im.mode} != RGB"
        assert im.size == (width, height)
    return info


def pixel(path: Path, x: int, y: int) -> tuple[int, int, int]:
    with Image.open(path) as im:
        im.load()
        rgb = im.convert("RGB")
        return rgb.getpixel((x, y))


def assert_pixel(path: Path, x: int, y: int, expected: tuple[int, int, int]):
    got = pixel(path, x, y)
    assert got == expected, f"{path} pixel ({x},{y}) = {got}, expected {expected}"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def clean(text: str) -> str:
    return re.sub(r"\x1b\[[0-9;?=]*[A-Za-z]", "", text)


# ---------------------------------------------------------------------------
# 1. shot: arbitrary local page with external CSS + image, two sizes
# ---------------------------------------------------------------------------

@test
def shot_arbitrary_html_multi_size():
    wd = fresh_workdir("shot-multi-size")
    (wd / "assets").mkdir()
    Image.new("RGB", (64, 64), (240, 30, 30)).save(wd / "assets" / "tile.png")
    (wd / "page.css").write_text(
        "html,body{margin:0;width:100%;height:100%;overflow:hidden;"
        "background:rgb(18,52,86)}\n"
        ".box{position:absolute;left:10vw;top:20vh;width:30vw;height:30vh;"
        "background:rgb(171,205,239)}\n"
        "img{position:absolute;right:5vw;bottom:5vh;width:64px;height:64px;"
        "image-rendering:pixelated}\n"
    )
    (wd / "page.html").write_text(
        '<!doctype html><html><head><meta charset="utf-8">'
        '<link rel="stylesheet" href="page.css"></head>'
        '<body><div class="box"></div><img src="assets/tile.png" alt=""></body></html>\n'
    )

    # Relative page path and relative --out, run from the page directory.
    qhd = wd / "out" / "qhd.png"
    proc = run_ok(
        ["shot", "page.html", "--size", "2560x1440", "--out", "out/qhd.png"], cwd=wd
    )
    assert "rendered 2560x1440 8-bit RGB non-interlaced" in proc.stdout, proc.stdout
    assert_png(qhd, 2560, 1440)
    assert_pixel(qhd, 5, 5, (18, 52, 86))
    assert_pixel(qhd, int(2560 * 0.2), int(1440 * 0.3), (171, 205, 239))
    assert_pixel(qhd, 2560 - 128 - 40, 1440 - 72 - 40, (240, 30, 30))

    # Absolute page path from the repo root at the 4:3 fallback profile.
    x43 = wd / "out" / "4x3.png"
    run_ok(
        ["shot", str(wd / "page.html"), "--size", "1024x768", "--out", str(x43)],
        cwd=ROOT,
    )
    assert_png(x43, 1024, 768)
    assert_pixel(x43, 5, 5, (18, 52, 86))
    assert_pixel(x43, int(1024 * 0.2), int(768 * 0.3), (171, 205, 239))
    assert_pixel(x43, 1024 - 51 - 40, 768 - 38 - 40, (240, 30, 30))


# ---------------------------------------------------------------------------
# 2. bundle: window.CAROUSEL metadata + data-carousel-field binding
# ---------------------------------------------------------------------------

@test
def window_metadata_and_field_binding():
    wd = fresh_workdir("metadata-fields")
    (wd / "meta.html").write_text(
        """<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}
#meta{position:absolute;left:0;top:0;width:100px;height:100px;background:#f00}
#bind{position:absolute;left:200px;top:0;width:100px;height:100px;background:#000}
#lbl{position:absolute;left:0;top:200px;color:#fff;font:16px sans-serif}
</style></head><body>
<div id="meta"></div><div id="bind"></div>
<div id="lbl" data-carousel-field="left.title"></div>
<script>
  const m = window.CAROUSEL;
  const ok =
    m && m.id === 'card-a' && m.title === 'Card A' && m.index === 0 &&
    m.position === 1 && m.total === 3 && m.isDefault === true &&
    m.timeout === 7 && m.profile.width === 640 && m.profile.height === 360 &&
    m.profile.label === '640 × 360' &&
    m.left.id === 'card-c' && m.left.title === 'Card C' &&
    m.right.id === 'card-b' && m.right.title === 'Card B' &&
    m.default.id === 'card-a' && m.action === 'entry:card-a';
  document.getElementById('meta').style.background =
    ok ? 'rgb(10,200,30)' : 'rgb(220,10,10)';

  const lbl = document.getElementById('lbl');
  const expectedLeft = {'card-a': 'Card C', 'card-b': 'Card A', 'card-c': 'Card B'}[m.id];
  const apply = () => {
    document.getElementById('bind').style.background =
      lbl.textContent === expectedLeft ? 'rgb(20,40,220)' : 'rgb(255,200,0)';
  };
  new MutationObserver(apply).observe(lbl, {childList: true, characterData: true, subtree: true});
  apply();
</script>
</body></html>
"""
    )
    cfg = {
        "bundle_path": "/boot/grub/carousel",
        "default": "card-a",
        "timeout": 7,
        "profiles": [[640, 360]],
        "cards": [
            {"id": "card-a", "title": "Card A", "action": "entry:card-a", "page": "meta.html"},
            {"id": "card-b", "title": "Card B", "action": "entry:card-b", "page": "meta.html"},
            {"id": "card-c", "title": "Card C", "action": "entry:card-c", "page": "meta.html"},
        ],
    }
    (wd / "config.json").write_text(json.dumps(cfg))
    out = wd / "out"
    run_ok(["bundle", "--config", "config.json", "--out", "out"], cwd=wd)

    cards = out / "640x360"
    for name in ("card-00-card-a.png", "card-01-card-b.png", "card-02-card-c.png"):
        assert_png(cards / name, 640, 360)

    # Index 0 sees the expected metadata and the bound left.title = "Card C".
    p0 = cards / "card-00-card-a.png"
    assert_pixel(p0, 50, 50, (10, 200, 30))
    assert_pixel(p0, 250, 50, (20, 40, 220))

    # Other cards fail the card-a-specific metadata check, but still get the
    # circular-left title binding.
    p1 = cards / "card-01-card-b.png"
    assert_pixel(p1, 50, 50, (220, 10, 10))
    assert_pixel(p1, 250, 50, (20, 40, 220))

    p2 = cards / "card-02-card-c.png"
    assert_pixel(p2, 50, 50, (220, 10, 10))
    assert_pixel(p2, 250, 50, (20, 40, 220))

    manifest = (cards / "manifest.txt").read_text().splitlines()
    assert "timeout 7" in manifest
    assert "card 0 card-a /boot/grub/carousel/640x360/card-00-card-a.png entry:card-a" in manifest


# ---------------------------------------------------------------------------
# 3. Page readiness promise, local fonts/Arabic text, and --wait-ms
# ---------------------------------------------------------------------------

@test
def readiness_fonts_arabic_and_wait_ms():
    wd = fresh_workdir("readiness-fonts")
    shutil.copy2(
        EXAMPLES / "fonts" / "IBMPlexSansArabic-Bold.ttf", wd / "font.ttf"
    )
    (wd / "font.html").write_text(
        """<!doctype html>
<html lang="ar"><head><meta charset="utf-8"><style>
@font-face{font-family:"TestArabic";src:url("font.ttf") format("truetype");
  font-weight:700;font-style:normal;font-display:block}
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:rgb(5,5,5)}
#box{position:absolute;left:20px;top:20px;width:120px;height:120px;background:#fff}
#txt{position:absolute;left:20px;top:170px;right:20px;font:700 72px/1.4 "TestArabic";
  color:rgb(255,255,255);background:rgb(5,5,5);direction:rtl}
</style></head><body>
<div id="box"></div><div id="txt">مرحبا بالعالم</div>
<script>
  window.carouselReady = (async () => {
    await document.fonts.load('700 72px "TestArabic"');
    await document.fonts.ready;
    const ok = document.fonts.check('700 72px "TestArabic"');
    document.getElementById('box').style.background =
      ok ? 'rgb(60,220,90)' : 'rgb(230,30,30)';
  })();
</script>
</body></html>
"""
    )
    out_font = wd / "font.png"
    run_ok(
        ["shot", str(wd / "font.html"), "--size", "1280x720", "--out", str(out_font)]
    )
    assert_png(out_font, 1280, 720)
    assert_pixel(out_font, 80, 80, (60, 220, 90))

    # Count light glyph pixels in the Arabic text band: proves real shaped
    # glyphs were rasterized (not a blank line, not invisible text).
    with Image.open(out_font) as im:
        band = im.convert("RGB").crop((20, 170, 1260, 290))
        histogram = band.convert("L").histogram()
        light = sum(histogram[160:])
        assert light > 1500, f"Arabic text band only had {light} light pixels"

    (wd / "late.html").write_text(
        """<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;width:100%;height:100%;overflow:hidden;background:rgb(5,5,5)}
#late{position:absolute;left:0;top:0;width:200px;height:200px;background:rgb(0,0,0)}
</style></head><body><div id="late"></div>
<script>
setTimeout(() => {
  document.getElementById('late').style.background = 'rgb(20,200,120)';
}, 300);
</script></body></html>
"""
    )
    out_late = wd / "late.png"
    t0 = time.monotonic()
    run_ok(
        [
            "shot",
            str(wd / "late.html"),
            "--size",
            "640x360",
            "--out",
            str(out_late),
            "--wait-ms",
            "500",
        ]
    )
    elapsed = time.monotonic() - t0
    assert_png(out_late, 640, 360)
    assert_pixel(out_late, 50, 50, (20, 200, 120))
    assert elapsed >= 0.45, f"--wait-ms 500 did not delay capture: {elapsed:.2f}s"


# ---------------------------------------------------------------------------
# 4. Full example bundle: 3 profiles, manifests, preview gallery
# ---------------------------------------------------------------------------

@test
def bundle_examples_all_profiles():
    wd = fresh_workdir("bundle-examples")
    out = wd / "bundle"
    proc = run_ok(
        [
            "bundle",
            "--config",
            "generator/examples/cards.json",
            "--out",
            str(out),
            "--verbose",
        ],
        cwd=ROOT,
    )
    assert "bundle: 3 card(s) × 3 profile(s)" in proc.stdout, proc.stdout

    spec = [
        ("bios", "UEFI Firmware", "fwsetup"),
        ("windows", "Windows", "entry:windows-test"),
        ("arch", "Arch Linux", "entry:arch-default"),
    ]
    for w, h in ((2560, 1440), (1920, 1080), (1024, 768)):
        label = f"{w}x{h}"
        pdir = out / label
        files = sorted(p.name for p in pdir.glob("card-*.png"))
        assert files == [
            "card-00-bios.png",
            "card-01-windows.png",
            "card-02-arch.png",
        ], files

        for idx, (cid, _title, _action) in enumerate(spec):
            f = pdir / f"card-{idx:02d}-{cid}.png"
            assert_png(f, w, h)
            with Image.open(f) as im:
                lo, hi = im.convert("L").getextrema()
                assert hi - lo > 60, f"{f}: looks blank (extrema {lo}..{hi})"

        expected_rest = [
            "version 1",
            f"profile {w} {h}",
            "default arch",
            "timeout 0",
            "cards 3",
        ]
        for idx, (cid, _title, action) in enumerate(spec):
            expected_rest.append(
                f"card {idx} {cid} /boot/grub/carousel/{label}/card-{idx:02d}-{cid}.png {action}"
            )

        raw_lines = (pdir / "manifest.txt").read_text().splitlines()
        assert raw_lines[0].startswith("#"), raw_lines[0]
        for line in raw_lines:
            assert len(line.encode("ascii")) <= 511, f"manifest line too long: {line}"
        assert [l for l in raw_lines if not l.startswith("#")] == expected_rest, (
            f"manifest mismatch for {label}:\n" + "\n".join(raw_lines)
        )

    preview = (out / "preview.html").read_text()
    assert "GRUB Carousel — Bundle Preview" in preview
    for title in ("UEFI Firmware", "Windows", "Arch Linux"):
        assert title in preview
    srcs = re.findall(r'<img src="([^"]+)"', preview)
    assert len(srcs) == 9, f"expected 9 preview images, got {len(srcs)}"
    for rel in srcs:
        assert (out / rel).exists(), f"preview references missing file {rel}"
        assert rel in preview
    assert 'class="card is-default"' in preview


# ---------------------------------------------------------------------------
# 5. Deterministic output
# ---------------------------------------------------------------------------

@test
def deterministic_render():
    wd = fresh_workdir("deterministic")
    page = EXAMPLES / "pages" / "arch.html"
    a = wd / "a.png"
    b = wd / "b.png"
    run_ok(["shot", str(page), "--size", "1024x768", "--out", str(a)])
    run_ok(["shot", str(page), "--size", "1024x768", "--out", str(b)])
    assert_png(a, 1024, 768)
    assert_png(b, 1024, 768)
    assert sha256(a) == sha256(b), "two renders of the same page produced different PNGs"


# ---------------------------------------------------------------------------
# 6. Per-profile page map + stale output cleanup + preserved user files
# ---------------------------------------------------------------------------

@test
def per_profile_pages_and_cleanup():
    wd = fresh_workdir("per-profile-pages")
    (wd / "small.html").write_text(
        '<!doctype html><html><body style="margin:0;background:rgb(200,30,30);'
        'width:100vw;height:100vh"></body></html>\n'
    )
    (wd / "big.html").write_text(
        '<!doctype html><html><body style="margin:0;background:rgb(30,60,200);'
        'width:100vw;height:100vh"></body></html>\n'
    )
    cfg = {
        "bundle_path": "/boot/grub/carousel",
        "default": "only",
        "timeout": 0,
        "profiles": [[640, 360], [1280, 720]],
        "cards": [
            {
                "id": "only",
                "title": "Only",
                "action": "shutdown",
                "page": {"640x360": "small.html", "default": "big.html"},
            }
        ],
    }
    (wd / "config.json").write_text(json.dumps(cfg))

    run_ok(["bundle", "--config", "config.json", "--out", "out"], cwd=wd)
    small_png = wd / "out" / "640x360" / "card-00-only.png"
    big_png = wd / "out" / "1280x720" / "card-00-only.png"
    assert_png(small_png, 640, 360)
    assert_png(big_png, 1280, 720)
    assert_pixel(small_png, 10, 10, (200, 30, 30))
    assert_pixel(big_png, 10, 10, (30, 60, 200))

    m_small = (wd / "out" / "640x360" / "manifest.txt").read_text()
    assert (
        "card 0 only /boot/grub/carousel/640x360/card-00-only.png shutdown" in m_small
    )
    m_big = (wd / "out" / "1280x720" / "manifest.txt").read_text()
    assert (
        "card 0 only /boot/grub/carousel/1280x720/card-00-only.png shutdown" in m_big
    )

    # Stale generated files are removed on rebuild; unrelated user files stay.
    stale = wd / "out" / "640x360" / "card-99-stale.png"
    stale.write_bytes(b"stale")
    keep = wd / "out" / "640x360" / "notes.txt"
    keep.write_text("keep me")

    run_ok(["bundle", "--config", "config.json", "--out", "out"], cwd=wd)
    assert not stale.exists(), "stale card-*.png was not cleaned up"
    assert keep.exists(), "unrelated file was deleted from output profile folder"
    assert_pixel(small_png, 10, 10, (200, 30, 30))


# ---------------------------------------------------------------------------
# 7. Local dev-server URL (http://127.0.0.1) + HTTP error propagation
# ---------------------------------------------------------------------------

@test
def local_http_dev_server():
    wd = fresh_workdir("local-http")
    (wd / "page.html").write_text(
        '<!doctype html><html><body style="margin:0;background:rgb(33,66,99);'
        'width:100vw;height:100vh"></body></html>\n'
    )
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]

    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"],
        cwd=str(wd),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.3):
                    break
            except OSError:
                time.sleep(0.05)
        else:
            raise AssertionError("local http.server did not start")

        out = wd / "from-http.png"
        run_ok(
            [
                "shot",
                f"http://127.0.0.1:{port}/page.html",
                "--size",
                "800x600",
                "--out",
                str(out),
            ]
        )
        assert_png(out, 800, 600)
        assert_pixel(out, 10, 10, (33, 66, 99))

        missing = wd / "missing.png"
        proc = run_cli(
            [
                "shot",
                f"http://127.0.0.1:{port}/missing.html",
                "--size",
                "800x600",
                "--out",
                str(missing),
            ]
        )
        assert proc.returncode != 0, "HTTP 404 should fail"
        assert "HTTP 404" in proc.stderr, proc.stderr
        assert not missing.exists()
    finally:
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=5)


# ---------------------------------------------------------------------------
# 8. External network requests are blocked by default with a clear error
# ---------------------------------------------------------------------------

@test
def blocked_external_request():
    wd = fresh_workdir("blocked-external")
    (wd / "page.html").write_text(
        '<!doctype html><html><body style="margin:0;background:rgb(10,20,30)">'
        '<img src="https://example.invalid/remote.png" alt="">'
        "</body></html>\n"
    )
    out = wd / "out.png"
    proc = run_cli(
        ["shot", str(wd / "page.html"), "--size", "640x360", "--out", str(out)]
    )
    assert proc.returncode != 0, "external request should fail by default"
    combined = proc.stdout + proc.stderr
    assert "blocked external request" in combined, combined
    assert "https://example.invalid/remote.png" in combined, combined
    assert "allow-network" in combined, combined
    assert not out.exists(), "failed render must not leave an output PNG"


# ---------------------------------------------------------------------------
# 9. PNG normalization fallback (non-RGB screenshot -> GRUB-safe RGB8)
# ---------------------------------------------------------------------------

@test
def png_normalization_fallback():
    wd = fresh_workdir("png-normalize")
    png_module = (ROOT / "generator" / "lib" / "png.mjs").as_uri()
    (wd / "normalize.mjs").write_text(
        f"import {{ finalizePng }} from {json.dumps(png_module)};\n"
        "const [src, dst, w, h] = process.argv.slice(2);\n"
        "const info = finalizePng(src, dst, Number(w), Number(h));\n"
        "console.log(JSON.stringify({width: info.width, height: info.height, "
        "bitDepth: info.bitDepth, colorType: info.colorType, interlace: info.interlace}));\n"
    )

    src = wd / "rgba.png"
    Image.new("RGBA", (64, 32), (10, 20, 30, 128)).save(src)
    out = wd / "out.png"
    proc = subprocess.run(
        ["node", str(wd / "normalize.mjs"), str(src), str(out), "64", "32"],
        text=True,
        capture_output=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    info = json.loads(proc.stdout.strip())
    assert info == {
        "width": 64,
        "height": 32,
        "bitDepth": 8,
        "colorType": 2,
        "interlace": 0,
    }, info
    assert_png(out, 64, 32)
    assert_pixel(out, 5, 5, (10, 20, 30))
    assert not src.exists(), "temporary source PNG should have been moved away"

    wrong = wd / "tiny.png"
    Image.new("RGB", (32, 32), (1, 2, 3)).save(wrong)
    proc = subprocess.run(
        ["node", str(wd / "normalize.mjs"), str(wrong), str(wd / "nope.png"), "64", "64"],
        text=True,
        capture_output=True,
        timeout=30,
    )
    assert proc.returncode != 0, "wrong dimensions should be rejected"
    assert "wrong dimensions" in proc.stderr, proc.stderr


# ---------------------------------------------------------------------------
# 10. Config and CLI validation errors
# ---------------------------------------------------------------------------

def expect_error(args: list, needle: str, *, code: int | None = 2):
    proc = run_cli(args, timeout=60)
    combined = proc.stdout + proc.stderr
    assert proc.returncode != 0, f"expected failure for {args}, got success:\n{combined}"
    if code is not None:
        assert proc.returncode == code, (
            f"expected exit {code}, got {proc.returncode} for {args}:\n{combined}"
        )
    assert needle in combined, f"expected {needle!r} in output:\n{combined}"
    return proc


@test
def config_and_cli_validation():
    wd = fresh_workdir("validation")
    (wd / "page.html").write_text("<!doctype html><html><body>ok</body></html>\n")

    def base():
        return {
            "bundle_path": "/boot/grub/carousel",
            "default": "a",
            "timeout": 0,
            "profiles": [[640, 360]],
            "cards": [
                {"id": "a", "title": "A", "action": "fwsetup", "page": "page.html"}
            ],
        }

    def write(name, cfg):
        p = wd / name
        p.write_text(json.dumps(cfg))
        return p

    cfg = base()
    cfg["cards"][0]["action"] = "boot:arch"
    expect_error(
        ["bundle", "--config", str(write("bad-action.json", cfg)), "--out", str(wd / "o1")],
        "unknown action",
    )

    cfg = base()
    cfg["cards"].append(
        {"id": "a", "title": "A2", "action": "fwsetup", "page": "page.html"}
    )
    expect_error(
        ["bundle", "--config", str(write("dup-id.json", cfg)), "--out", str(wd / "o2")],
        "duplicate card id",
    )

    cfg = base()
    cfg["default"] = "nope"
    expect_error(
        ["bundle", "--config", str(write("bad-default.json", cfg)), "--out", str(wd / "o3")],
        "not listed",
    )

    cfg = base()
    cfg["cards"][0]["page"] = "missing.html"
    expect_error(
        ["bundle", "--config", str(write("missing-page.json", cfg)), "--out", str(wd / "o4")],
        "page file not found",
    )

    cfg = base()
    cfg["profiles"] = [[640, 360], [800, 600]]
    cfg["cards"][0]["page"] = {"640x360": "page.html"}
    expect_error(
        ["bundle", "--config", str(write("missing-profile-page.json", cfg)), "--out", str(wd / "o5")],
        "missing page for profile 800x600",
    )

    cfg = base()
    cfg["cards"][0]["url"] = "page.html"
    expect_error(
        ["bundle", "--config", str(write("unknown-field.json", cfg)), "--out", str(wd / "o6")],
        'unknown field "url"',
    )

    cfg = base()
    cfg["bundle_path"] = "/boot/grub/car bits"
    expect_error(
        ["bundle", "--config", str(write("bad-bundle-path.json", cfg)), "--out", str(wd / "o7")],
        "without spaces",
    )

    bad_json = wd / "bad.json"
    bad_json.write_text("{ definitely not json")
    expect_error(
        ["bundle", "--config", str(bad_json), "--out", str(wd / "o8")],
        "not valid JSON",
    )

    expect_error(["shot", str(wd / "page.html")], "requires --size")
    expect_error(
        ["shot", str(wd / "page.html"), "--size", "9000x100", "--out", str(wd / "big.png")],
        "GRUB limit of 8192px per axis",
    )
    expect_error(
        ["shot", str(wd / "page.html"), "--size", "640x360", "--animations", "wobble"],
        'must be "disabled" or "allow"',
    )
    expect_error(["nonsense"], "unknown command")


# ---------------------------------------------------------------------------
# 11. Real QEMU + OVMF run showing the generated bundle
# ---------------------------------------------------------------------------

def match_fraction(shot: Image.Image, expected: Image.Image) -> float:
    shot_rgb = shot.convert("RGB")
    expected_rgb = expected.convert("RGB")
    if shot_rgb.size != expected_rgb.size:
        return 0.0
    diff = ImageChops.difference(shot_rgb, expected_rgb)
    r, g, b = diff.split()
    mask = ImageChops.lighter(ImageChops.lighter(r, g), b)
    if mask.getbbox() is None:
        return 1.0
    histogram = mask.histogram()
    return histogram[0] / (shot_rgb.width * shot_rgb.height)


def wait_image(
    q: Qemu,
    expected_path: Path,
    *,
    timeout: float = 12.0,
    name: str = "match",
    min_fraction: float = 0.9999,
):
    with Image.open(expected_path) as im:
        expected = im.convert("RGB").copy()
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        if not q.alive():
            raise AssertionError(
                f"QEMU exited while waiting for {expected_path.name}; serial tail:\n"
                f"{q.serial_text()[-2000:]}"
            )
        try:
            shot = q.screendump(f"{name}-poll")
        except Exception:
            if not q.alive():
                raise
            time.sleep(0.15)
            continue
        frac = match_fraction(shot, expected)
        last = (shot.size, round(frac, 6))
        if frac >= min_fraction:
            out = q.shot_dir / f"{name}.png"
            shot.save(out)
            poll = q.shot_dir / f"{name}-poll.png"
            if poll.exists():
                poll.unlink()
            return shot, frac, out
        time.sleep(0.15)
    raise AssertionError(
        f"timed out waiting for screenshot to match {expected_path.name}; last={last}"
    )


@test
def qemu_displays_generated_bundle():
    ensure_qemu_artifacts()
    wd = fresh_workdir("qemu-generated")
    bundle = wd / "bundle"
    run_ok(
        [
            "bundle",
            "--config",
            "generator/examples/cards.json",
            "--out",
            str(bundle),
        ],
        cwd=ROOT,
    )

    stage = wd / "stage"
    stage_common(stage)
    shutil.copytree(bundle, stage / "boot" / "grub" / "carousel")
    write_standard_configs(
        stage,
        bundle_grub_path="/boot/grub/carousel",
        modes=DEFAULT_MODES,
        carousel_extra="--verbose",
    )
    esp = wd / "esp.img"
    make_esp(esp, stage)

    qhd = bundle / "2560x1440"
    q = Qemu(esp, wd)
    try:
        q.start()
        q.wait_serial("carousel: selected profile 2560x1440", timeout=25)
        q.wait_serial("carousel: showing default card 2 `arch'", timeout=10)

        # The framebuffer must be pixel-identical to the HTML-rendered PNG.
        shot, frac, _ = wait_image(q, qhd / "card-02-arch.png", timeout=12, name="gen-arch")
        assert frac >= 0.9999, frac
        assert shot.size == (2560, 1440)
        assert frac == 1.0, f"generated card differs from framebuffer: match={frac}"

        # Circular navigation: arch (2) -> bios (0) -> windows (1) -> bios.
        q.sendkey("right")
        _, frac, _ = wait_image(q, qhd / "card-00-bios.png", timeout=10, name="gen-bios")
        assert frac == 1.0, f"bios card differs from framebuffer: match={frac}"

        q.sendkey("right")
        _, frac, _ = wait_image(q, qhd / "card-01-windows.png", timeout=10, name="gen-windows")
        assert frac == 1.0, f"windows card differs from framebuffer: match={frac}"

        q.sendkey("left")
        _, frac, _ = wait_image(q, qhd / "card-00-bios.png", timeout=10, name="gen-bios-back")
        assert frac == 1.0, f"bios back card differs from framebuffer: match={frac}"

        # Esc restores the 1280x800 text console and the original menu.
        start = q.serial_len()
        q.sendkey("esc")
        q.wait_serial("carousel: Esc, returning to text menu", timeout=10, start=start)
        q.wait_serial("GNU GRUB  version", timeout=12, start=start)
        time.sleep(0.4)
        assert q.alive()
        menu = q.screendump("original-menu-after-generated")
        assert menu.size == (1280, 800), f"video mode not restored: {menu.size}"

        text = clean(q.serial_text())
        for marker in (
            "carousel: selected profile 2560x1440",
            "carousel: showing default card 2 `arch'",
            "carousel: selecting card 0 `bios' (from 2)",
            "carousel: selecting card 1 `windows' (from 0)",
            "carousel: selecting card 0 `bios' (from 1)",
            "carousel: Esc, returning to text menu",
        ):
            assert marker in text, f"missing serial marker: {marker}"
    finally:
        q.stop()
        shutil.rmtree(stage, ignore_errors=True)
        if esp.exists():
            esp.unlink()


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("patterns", nargs="*", help="run only tests matching substrings")
    args = parser.parse_args()

    selected = [
        fn
        for fn in TESTS
        if not args.patterns or any(p in fn.__name__ for p in args.patterns)
    ]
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
