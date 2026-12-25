#!/usr/bin/env python3
"""Acceptance tests for the simplified local GRUB Carousel builder.

Covers the generator/image/profile additions, ZIP and import safety, the
loopback browser server security + full API workflow, the real browser UI
(Playwright), the transactional installer (mocked efibootmgr/sbctl), dynamic
GRUB payload booting in QEMU/OVMF, and the standalone release package.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import traceback
import urllib.parse
import zipfile
from pathlib import Path

from PIL import Image, ImageChops

sys.path.insert(0, str(Path(__file__).resolve().parent))

from phase0_lib import (  # noqa: E402
    Qemu,
    ensure_qemu_artifacts,
    make_esp,
    png_properties,
    stage_common,
)

from local_builder_lib import (  # noqa: E402
    BUILD_RELEASE,
    INSTALL_SCRIPT,
    LAUNCHER,
    PAYLOAD_TEMPLATE,
    ROOT,
    RUNS,
    simple_html,
    compile_fixture_project,
    compile_project_result,
    ensure_payload_template,
    fresh_workdir,
    make_edid,
    make_jpeg,
    make_png,
    make_project,
    make_webp,
    node_env,
    run_node_json,
    run_node_script,
)

TESTS = []


def test(fn):
    TESTS.append(fn)
    return fn


def mod_uri(rel: str) -> str:
    return (ROOT / rel).as_uri()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ===========================================================================
# 1. Display profile planner
# ===========================================================================


@test
def profile_planner_detection():
    wd = fresh_workdir("profiles")

    def drm_connector(root: Path, name: str, *, status: str, modes: str | None = None, edid: bytes | None = None):
        d = root / name
        d.mkdir(parents=True, exist_ok=True)
        (d / "status").write_text(status + "\n")
        if modes is not None:
            (d / "modes").write_text(modes)
        if edid is not None:
            (d / "edid").write_bytes(edid)

    edid_root = wd / "drm-edid"
    drm_connector(edid_root, "card0-HDMI-A-1", status="connected", modes="2560x1440\n1920x1080\n1280x720\n", edid=make_edid(2560, 1440))
    drm_connector(edid_root, "card0-eDP-1", status="disconnected", modes="3840x2160\n")

    modes_root = wd / "drm-modes"
    drm_connector(modes_root, "card0-DP-1", status="connected", modes="1920x1080\n1680x1050\n1280x720\n")
    drm_connector(modes_root, "card0-eDP-1", status="disconnected", modes="3840x2160\n")

    pref_root = wd / "drm-pref"
    drm_connector(pref_root, "card0-DP-1", status="connected", modes="3840x2160\n1920x1080\n", edid=make_edid(2560, 1440))

    code = f"""
import fs from 'node:fs';
import {{ planDisplayProfiles, parseEdidPreferred, buildProfilePlan, validateProfileList, manualProfilePlan }} from '{mod_uri("generator/lib/profiles.mjs")}';
const [edidRoot, modesRoot, prefRoot] = process.argv.slice(2);
const out = {{}};
out.edid = planDisplayProfiles({{ drmRoot: edidRoot, browserHint: {{ width: 1366, height: 768 }} }});
out.modes = planDisplayProfiles({{ drmRoot: modesRoot }});
out.pref = planDisplayProfiles({{ drmRoot: prefRoot }});
out.browser = planDisplayProfiles({{ drmRoot: '/nonexistent-drm-root', browserHint: {{ width: 1366, height: 768 }} }});
out.default = planDisplayProfiles({{ drmRoot: '/nonexistent-drm-root' }});
out.manual = manualProfilePlan({{ width: 2560, height: 1440 }});
out.edidOk = parseEdidPreferred(fs.readFileSync(process.argv[2] + '/card0-HDMI-A-1/edid'));
const bad = Buffer.alloc(128); bad[0] = 0;
out.edidBad = parseEdidPreferred(bad);
const errors = {{}};
const cases = {{
  tooMany: () => validateProfileList(Array.from({{length: 17}}, (_, i) => [1000 + i, 700])),
  notNativeFirst: () => validateProfileList([[1280, 720], [1920, 1080]], [1920, 1080]),
  dupList: () => validateProfileList([[1280, 720], [1280, 720]]),
  huge: () => buildProfilePlan([9000, 5000]),
  zero: () => buildProfilePlan([0, 720]),
}};
for (const [k, fn] of Object.entries(cases)) {{
  try {{ fn(); errors[k] = null; }} catch (e) {{ errors[k] = e.message; }}
}}
out.errors = errors;
out.dup = buildProfilePlan([1920, 1080], [[1920, 1080], [1280, 720]]).map(p => p.label);
out.valid = validateProfileList([[2560, 1440], [1920, 1080], [1280, 720], [1024, 768]], [2560, 1440]).map(p => p.label);
console.log(JSON.stringify(out));
"""
    res = run_node_json(wd, code, [edid_root, modes_root, pref_root])

    assert res["edid"]["native"] == {"width": 2560, "height": 1440} and res["edid"]["source"] == "drm-edid", res["edid"]
    assert [p["label"] for p in res["edid"]["profiles"]] == ["2560x1440", "1920x1080", "1280x720", "1024x768"], res["edid"]
    assert res["edidOk"] == {"width": 2560, "height": 1440}
    assert res["edidBad"] is None

    assert res["modes"]["native"] == {"width": 1920, "height": 1080} and res["modes"]["source"] == "drm-modes", res["modes"]
    assert [p["label"] for p in res["modes"]["profiles"]] == ["1920x1080", "1280x720", "1024x768"], res["modes"]

    # EDID preferred timing wins over the first modes line.
    assert res["pref"]["native"] == {"width": 2560, "height": 1440} and res["pref"]["source"] == "drm-edid", res["pref"]

    # Browser hint is only used when no Linux DRM information exists.
    assert res["browser"]["native"] == {"width": 1366, "height": 768} and res["browser"]["source"] == "browser", res["browser"]
    assert [p["label"] for p in res["browser"]["profiles"]] == ["1366x768", "1920x1080", "1280x720", "1024x768"], res["browser"]

    # No information -> conservative default; native first with dedupe.
    assert res["default"]["native"] == {"width": 1920, "height": 1080} and res["default"]["source"] == "default", res["default"]
    assert [p["label"] for p in res["default"]["profiles"]] == ["1920x1080", "1280x720", "1024x768"], res["default"]

    assert res["manual"]["source"] == "manual"
    assert [p["label"] for p in res["manual"]["profiles"]] == ["2560x1440", "1920x1080", "1280x720", "1024x768"]
    assert res["dup"] == ["1920x1080", "1280x720"]
    assert res["valid"] == ["2560x1440", "1920x1080", "1280x720", "1024x768"]
    assert all(res["errors"][k] for k in ("tooMany", "notNativeFirst", "dupList", "huge", "zero")), res["errors"]


# ===========================================================================
# 2. Image pipeline: source inspection, upscaling policy, composition
# ===========================================================================


def image_card_fields(card_id, source, title, width, height, fmt, **overrides):
    image = {
        "fit": "contain",
        "background": "neutral",
        "allowUpscale": False,
        "excludeProfiles": [],
        "sourceWidth": width,
        "sourceHeight": height,
        "format": fmt,
    }
    image.update(overrides)
    return {
        "id": card_id,
        "sourceType": "image",
        "source": source,
        "title": title,
        "bootTarget": {"kind": "restart"},
        "image": image,
    }


@test
def image_pipeline_upscale_guard_and_composition():
    ensure_payload_template()
    wd = fresh_workdir("images")
    proj = wd / "proj"
    sources = proj / "sources"
    make_png(sources / "portrait.png", (400, 800), (200, 40, 40))
    make_png(sources / "small.png", (800, 600), (40, 80, 200))
    make_jpeg(sources / "wide.jpg", (1600, 900), (30, 140, 90))
    make_webp(sources / "photo.webp", (1920, 1080), (150, 60, 170))
    (sources / "broken.png").write_bytes(b"this is not an image at all")

    cards = [
        image_card_fields("portrait", "portrait.png", "Portrait", 400, 800, "png"),
        image_card_fields("small", "small.png", "Small Image", 800, 600, "png"),
        image_card_fields("wide", "wide.jpg", "Wide Photo", 1600, 900, "jpeg"),
        image_card_fields("photo", "photo.webp", "WebP Photo", 1920, 1080, "webp"),
    ]
    cards[0]["bootTarget"] = {"kind": "restart"}
    cards[1]["bootTarget"] = {"kind": "firmware-setup"}
    cards[2]["bootTarget"] = {"kind": "restart"}
    cards[3]["bootTarget"] = {"kind": "shutdown"}
    items = [[1280, 720], [1024, 768], [640, 360]]
    project = make_project("image-proj", cards=cards, items=items, default_id="portrait")

    # 1) Small image conflicts with the 1280x720 profile unless resolved.
    res = compile_project_result(wd / "w1", project, proj, source_root=sources)
    assert res["ok"] is False and res["code"] == "IMAGE_UPSCALE", res
    assert res["cardId"] == "small" and res["cardTitle"] == "Small Image" and res["profile"] == "1280x720", res
    assert "800×600" in res["message"] and "1280x720" in res["message"], res["message"]
    assert "Allow upscaling" in res["hint"] and "exclude" in res["hint"].lower(), res["hint"]
    assert not (Path(wd / "w1") / "out").exists() or not any((Path(res["outDir"])).glob("bundle/*/manifest.txt"))

    # 2) Explicitly allow upscaling only for the small image -> succeeds.
    project["cards"][1]["image"]["allowUpscale"] = True
    res = compile_project_result(wd / "w2", project, proj, source_root=sources)
    assert res["ok"] is True, res
    info = res["buildInfo"]
    assert info["profiles"] == ["1280x720", "1024x768", "640x360"], info["profiles"]
    out = Path(res["outDir"])
    expected_dims = {"1280x720": (1280, 720), "1024x768": (1024, 768), "640x360": (640, 360)}
    for label, dims in expected_dims.items():
        manifest = (out / "bundle" / label / "manifest.txt").read_text().splitlines()
        assert f"profile {dims[0]} {dims[1]}" in manifest
        assert "cards 4" in manifest and "default portrait" in manifest and "timeout 0" in manifest
        for idx, card in enumerate(cards):
            png = out / "bundle" / label / f"card-{idx:02d}-{card['id']}.png"
            assert png.is_file(), png
            props = png_properties(png)
            assert (props["width"], props["height"]) == dims, (png, props)
            assert props["bit_depth"] == 8 and props["color_type"] == 2 and props["interlace"] == 0, props
            line = (
                f"card {idx} {card['id']} /EFI/Carousel/bundle/{label}/card-{idx:02d}-{card['id']}.png"
                f" {'fwsetup' if idx == 1 else 'shutdown' if idx == 3 else 'entry:restart'}"
            )
            assert line in manifest, (label, line, manifest)
    cfg = (out / "grub.cfg").read_text()
    assert 'carousel --bundle /EFI/Carousel/bundle --modes "1280x720,1024x768,640x360"' in cfg
    for line in cfg.splitlines():
        if line.strip().startswith("carousel "):
            assert "--verbose" not in line, line

    # Composition: portrait 400x800 into 640x360 is 180px wide centered, with
    # the full height preserved and a neutral background on both sides.
    portrait_png = out / "bundle" / "640x360" / "card-00-portrait.png"
    im = Image.open(portrait_png).convert("RGB")
    center = im.getpixel((320, 180))
    left = im.getpixel((40, 180))
    right = im.getpixel((600, 180))
    assert center[0] > 150 and center[1] < 90 and center[2] < 90, center
    assert left[0] < 90 and right[0] < 90, (left, right)
    # Inside the contained foreground region near its left edge (x~235), the
    # red pixel is present; just outside (x~220) it is background. This proves
    # the image was neither cropped-to-fill nor stretched.
    inside = im.getpixel((245, 180))
    outside = im.getpixel((215, 180))
    assert inside[0] > 150 and inside[1] < 90, inside
    assert outside[0] < 90, outside

    # 3) Blurred background uses the image with brightness/blur, still with
    # a contained foreground.
    proj_blur = json.loads(json.dumps(project))
    proj_blur["id"] = "image-proj-blur"
    proj_blur["cards"][0]["image"]["background"] = "blur"
    proj_blur["profiles"] = {"source": "manual", "native": [640, 360], "items": [[640, 360]]}
    res_blur = compile_project_result(wd / "w3", proj_blur, proj, source_root=sources)
    assert res_blur["ok"] is True, res_blur
    im_blur = Image.open(Path(res_blur["outDir"]) / "bundle" / "640x360" / "card-00-portrait.png").convert("RGB")
    b_left = im_blur.getpixel((40, 180))
    b_center = im_blur.getpixel((320, 180))
    assert b_center[0] > 150 and b_center[1] < 90, b_center
    assert b_left[0] > 25 and b_left[0] > b_left[1] * 1.5, b_left  # blurred red background, not neutral

    # 4) Excluding the two large profiles removes them from the whole bundle.
    proj_ex = json.loads(json.dumps(project))
    proj_ex["id"] = "image-proj-exclude"
    proj_ex["cards"][1]["image"]["allowUpscale"] = False
    proj_ex["cards"][1]["image"]["excludeProfiles"] = ["1280x720", "1024x768"]
    res_ex = compile_project_result(wd / "w4", proj_ex, proj, source_root=sources)
    assert res_ex["ok"] is True, res_ex
    assert res_ex["buildInfo"]["profiles"] == ["640x360"], res_ex["buildInfo"]["profiles"]
    out_ex = Path(res_ex["outDir"])
    dirs = sorted(p.name for p in (out_ex / "bundle").iterdir() if p.is_dir())
    assert dirs == ["640x360"], dirs
    assert '--modes "640x360"' in (out_ex / "grub.cfg").read_text()
    assert not (out_ex / "bundle" / "1280x720").exists()

    # 5) Excluding every profile is a clear error.
    proj_all = json.loads(json.dumps(proj_ex))
    proj_all["id"] = "image-proj-all-excluded"
    proj_all["cards"][1]["image"]["excludeProfiles"] = ["1280x720", "1024x768", "640x360"]
    res_all = compile_project_result(wd / "w5", proj_all, proj, source_root=sources)
    assert res_all["ok"] is False and res_all["code"] == "ALL_PROFILES_EXCLUDED", res_all
    assert "Allow upscaling" in res_all["hint"]

    # 6) Source inspection: PNG/JPEG/WebP headers + invalid image error.
    code = f"""
import {{ inspectImage, imageNeedsUpscale, upscaleProfilesForImage, ImageSourceError }} from '{mod_uri("generator/lib/image.mjs")}';
const dir = process.argv[2];
const out = {{}};
for (const f of ['portrait.png', 'wide.jpg', 'photo.webp']) {{
  const i = inspectImage(dir + '/' + f);
  out[f] = {{ width: i.width, height: i.height, format: i.format }};
}}
try {{ inspectImage(dir + '/broken.png'); out.bad = null; }}
catch (e) {{ out.bad = {{ name: e.name, code: e.code, message: e.message }}; }}
out.needs = {{
  smallTo1280: imageNeedsUpscale({{width: 800, height: 600}}, 1280, 720),
  wideTo1280: imageNeedsUpscale({{width: 1600, height: 900}}, 1280, 720),
  portraitTo640: imageNeedsUpscale({{width: 400, height: 800}}, 640, 360),
}};
out.upscaleList = upscaleProfilesForImage({{width: 800, height: 600}}, [[1280,720],[1024,768],[640,360]]).map(p => p.label);
console.log(JSON.stringify(out));
"""
    ins = run_node_json(wd / "inspect", code, [sources])
    assert ins["portrait.png"] == {"width": 400, "height": 800, "format": "png"}
    assert ins["wide.jpg"] == {"width": 1600, "height": 900, "format": "jpeg"}
    assert ins["photo.webp"] == {"width": 1920, "height": 1080, "format": "webp"}
    assert ins["bad"] and ins["bad"]["code"] == "IMAGE_FORMAT", ins["bad"]
    assert ins["needs"] == {"smallTo1280": True, "wideTo1280": False, "portraitTo640": False}, ins["needs"]
    assert ins["upscaleList"] == ["1280x720", "1024x768"], ins["upscaleList"]


# ===========================================================================
# 3. Project model, target validation and generated GRUB configuration
# ===========================================================================


@test
def project_model_and_grub_generation():
    ensure_payload_template()
    wd = fresh_workdir("project-model")
    proj = wd / "proj"
    sources = proj / "sources"
    sources.mkdir(parents=True)
    for name, title in (("win.html", "Windows Card"), ("arch.html", "Arch Card"), ("restart.html", "Restart Card"), ("off.html", "Shutdown Card")):
        (sources / name).write_text(simple_html(title), encoding="utf-8")
    make_png(sources / "firmware.png", (640, 360), (20, 90, 140))

    cards = [
        {
            "id": "win", "sourceType": "html", "source": "win.html",
            "title": "Bob's \"Windows\"; reboot #",
            "bootTarget": {"kind": "efi", "category": "windows", "label": "Windows Boot Manager", "efiPath": "\\EFI\\Microsoft\\Boot\\bootmgfw.efi", "fsUuid": "ABCD-1234"},
            "image": None,
        },
        {
            "id": "arch", "sourceType": "html", "source": "arch.html", "title": "Arch Linux",
            "bootTarget": {"kind": "efi", "category": "linux", "label": "Arch Linux", "efiPath": "\\EFI\\Linux\\arch-linux.efi", "fsUuid": None},
            "image": None,
        },
        {"id": "restart", "sourceType": "html", "source": "restart.html", "title": "Restart", "bootTarget": {"kind": "restart"}, "image": None},
        {"id": "off", "sourceType": "html", "source": "off.html", "title": "Shut Down", "bootTarget": {"kind": "shutdown"}, "image": None},
        image_card_fields("fw", "firmware.png", "Firmware", 640, 360, "png") | {"bootTarget": {"kind": "firmware-setup"}},
    ]
    items = [[320, 180], [640, 360]]
    project = make_project(
        "grub-proj", cards=cards, items=items, default_id="arch",
        timeout={"enabled": False, "seconds": 999},
    )
    res = compile_project_result(wd / "compile", project, proj, source_root=sources)
    assert res["ok"] is True, res
    info = res["buildInfo"]
    out = Path(res["outDir"])

    # Payload template copy + checksums.
    payload_meta = json.loads((PAYLOAD_TEMPLATE / "payload.json").read_text())
    efi_bytes = (out / "GRUBX64.EFI").read_bytes()
    assert efi_bytes == (PAYLOAD_TEMPLATE / "GRUBX64.EFI").read_bytes()
    efi_sha = hashlib.sha256(efi_bytes).hexdigest()
    assert info["efiSha256"] == efi_sha == payload_meta["efiSha256"]
    assert info["payloadVersion"] == payload_meta["version"]
    assert info["projectId"] == "grub-proj" and info["defaultCardId"] == "arch"
    assert info["profiles"] == ["320x180", "640x360"]
    assert info["timeoutSeconds"] == 0
    for rel, digest in info["files"].items():
        assert sha256_file(out / rel) == digest, f"checksum mismatch for {rel}"
    assert "grub.cfg" in info["files"] and "original.cfg" in info["files"]
    assert any(k.startswith("bundle/320x180/card-00-win.png") for k in info["files"])
    assert not (out / "build-info.json").read_text().count("2560x1440")

    # Manifest content.
    actions = {
        "win": "entry:card-0-target",
        "arch": "entry:card-1-target",
        "restart": "entry:restart",
        "off": "shutdown",
        "fw": "fwsetup",
    }
    for idx, card in enumerate(cards):
        assert info["cards"][idx]["id"] == card["id"]
        assert info["cards"][idx]["action"] == actions[card["id"]], info["cards"][idx]
    for label, dims in (("320x180", (320, 180)), ("640x360", (640, 360))):
        manifest = (out / "bundle" / label / "manifest.txt").read_text().splitlines()
        assert "version 1" in manifest
        assert f"profile {dims[0]} {dims[1]}" in manifest
        assert "default arch" in manifest and "timeout 0" in manifest and "cards 5" in manifest
        for idx, card in enumerate(cards):
            expected = f"card {idx} {card['id']} /EFI/Carousel/bundle/{label}/card-{idx:02d}-{card['id']}.png {actions[card['id']]}"
            assert expected in manifest, (label, expected, manifest)
            props = png_properties(out / "bundle" / label / f"card-{idx:02d}-{card['id']}.png")
            assert (props["width"], props["height"]) == dims and props["bit_depth"] == 8 and props["color_type"] == 2 and props["interlace"] == 0

    # grub.cfg: dynamic ordered profiles, fixed bundle path, silent mode.
    cfg = (out / "grub.cfg").read_text()
    assert 'carousel --bundle /EFI/Carousel/bundle --modes "320x180,640x360"' in cfg
    assert "source /EFI/Carousel/original.cfg" in cfg
    for line in cfg.splitlines():
        if line.strip().startswith("carousel "):
            assert "--verbose" not in line, line
    assert "insmod carousel" in cfg and "insmod efi_gop" in cfg

    # original.cfg: stable ids, validated quoting, UUID search + file fallback.
    orig = (out / "original.cfg").read_text()
    assert "menuentry --id 'card-0-target' 'Bob'\\''s \"Windows\"; reboot #' --class windows --class os {" in orig, orig
    assert "search --no-floppy --fs-uuid --set=root 'ABCD-1234'" in orig
    assert "if [ ! -f '/EFI/Microsoft/Boot/bootmgfw.efi' ]; then" in orig
    assert "search --no-floppy --file --set=root '/EFI/Microsoft/Boot/bootmgfw.efi'" in orig
    assert "chainloader '/EFI/Microsoft/Boot/bootmgfw.efi'" in orig
    assert "GRUB Carousel: boot target not found: /EFI/Microsoft/Boot/bootmgfw.efi" in orig
    assert "sleep 5" in orig
    # Card 1 has no filesystem UUID: only a file search, no UUID search.
    block_arch = orig.split("menuentry --id 'card-1-target'", 1)[1].split("menuentry --id", 1)[0]
    assert "--fs-uuid" not in block_arch and "search --no-floppy --file --set=root '/EFI/Linux/arch-linux.efi'" in block_arch
    assert "chainloader '/EFI/Linux/arch-linux.efi'" in block_arch
    # Restart/shutdown/firmware cards do not emit per-card entries; standard
    # fallback entries exist exactly once.
    assert "menuentry --id 'card-2-target'" not in orig
    assert "menuentry --id 'card-3-target'" not in orig
    assert "menuentry --id 'card-4-target'" not in orig
    for std_id in ("firmware-setup", "restart", "shutdown"):
        assert orig.count(f"menuentry --id '{std_id}'") == 1, std_id
    assert "    fwsetup\n" in orig and "    reboot\n" in orig and "    halt\n" in orig
    # The user title with embedded newline/quotes cannot break out of its line.
    assert "\n" not in "Bob's \"Windows\"; reboot #"
    assert orig.count("menuentry --id 'card-0-target'") == 1

    # Missing boot target is rejected with card identification + hint.
    project_missing = json.loads(json.dumps(project))
    project_missing["cards"][1]["bootTarget"] = None
    miss = compile_project_result(wd / "compile-missing", project_missing, proj, source_root=sources)
    assert miss["ok"] is False and miss["code"] == "MISSING_BOOT_TARGET", miss
    assert miss["cardId"] == "arch" and '"Arch Linux"' in miss["message"], miss
    assert "boot target" in miss["hint"].lower() and "Step 2" in miss["hint"], miss["hint"]

    # Containment: source paths escaping the project folder are rejected.
    outside = proj / "outside.html"
    outside.write_text(simple_html("Outside"), encoding="utf-8")
    project_escape = json.loads(json.dumps(project))
    project_escape["id"] = "grub-escape"
    project_escape["cards"] = [project_escape["cards"][1]]
    project_escape["cards"][0]["source"] = "../outside.html"
    project_escape["defaultCardId"] = "arch"
    project_escape["profiles"] = {"source": "manual", "native": [320, 180], "items": [[320, 180]]}
    esc = compile_project_result(wd / "compile-escape", project_escape, proj, source_root=sources, contain_sources=True)
    assert esc["ok"] is False and esc["code"] == "SOURCE_OUTSIDE_PROJECT", esc

    # Validation + boot-target escaping rules.
    code = f"""
import fs from 'node:fs';
import {{ validateProject }} from '{mod_uri("generator/lib/project.mjs")}';
import {{ normalizeBootTarget, normalizeEfiPath }} from '{mod_uri("generator/lib/targets.mjs")}';
const base = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = {{ validation: {{}}, targets: {{}}, paths: {{}} }};
function tryIt(bucket, key, fn) {{
  try {{ bucket[key] = {{ ok: true, value: fn() }}; }}
  catch (e) {{ bucket[key] = {{ ok: false, name: e.name, code: e.code || null, message: e.message }}; }}
}}
const clone = () => JSON.parse(JSON.stringify(base));
const mutations = {{
  unknownField: (p) => {{ p.extra = 1; }},
  badSchema: (p) => {{ p.schema = 'other'; }},
  badVersion: (p) => {{ p.version = 2; }},
  badId: (p) => {{ p.id = 'Bad_ID'; }},
  badTitle: (p) => {{ p.title = '   '; }},
  tooManyCards: (p) => {{ p.cards = Array.from({{length: 65}}, (_, i) => ({{ ...p.cards[0], id: 'c' + i, source: 's' + i + '.html' }})); }},
  duplicateCardId: (p) => {{ p.cards[1].id = p.cards[0].id; }},
  duplicateSource: (p) => {{ p.cards[1].source = p.cards[0].source; }},
  badSourceType: (p) => {{ p.cards[0].sourceType = 'pdf'; }},
  unknownCardField: (p) => {{ p.cards[0].extra = true; }},
  invalidTargetKind: (p) => {{ p.cards[0].bootTarget = {{ kind: 'bios' }}; }},
  invalidTargetPath: (p) => {{ p.cards[0].bootTarget = {{ kind: 'efi', efiPath: "/EFI/x.efi'; reboot" }}; }},
  missingDefault: (p) => {{ p.defaultCardId = null; }},
  unknownDefault: (p) => {{ p.defaultCardId = 'nope'; }},
  timeoutZeroEnabled: (p) => {{ p.timeout = {{ enabled: true, seconds: 0 }}; }},
  timeoutTooBig: (p) => {{ p.timeout = {{ enabled: true, seconds: 86401 }}; }},
  profileNotNativeFirst: (p) => {{ p.profiles = {{ source: 'manual', native: [640, 360], items: [[320, 180], [640, 360]] }}; }},
  profileDuplicate: (p) => {{ p.profiles = {{ source: 'manual', native: [640, 360], items: [[640, 360], [640, 360]] }}; }},
  profileBadSource: (p) => {{ p.profiles.source = 'guess'; }},
  profileTooLarge: (p) => {{ p.profiles = {{ source: 'manual', native: [9000, 5000], items: [[9000, 5000]] }}; }},
  advancedBad: (p) => {{ p.advanced = {{ allowNetwork: 'yes', waitMs: 0, animations: 'disabled' }}; }},
  imageFitStretch: (p) => {{ p.cards[4].image.fit = 'cover'; }},
  imageUnknownField: (p) => {{ p.cards[4].image.extra = 1; }},
  imageBadFormat: (p) => {{ p.cards[4].image.format = 'gif'; }},
}};
for (const [k, fn] of Object.entries(mutations)) {{
  const p = clone(); fn(p); tryIt(out.validation, k, () => validateProject(p));
}}
out.validation.okCopy = {{ ok: true, value: validateProject(clone()).id }};
tryIt(out.targets, 'custom', () => normalizeBootTarget({{ kind: 'efi', label: "  My \\n Loader  ", efiPath: '\\\\EFI\\\\Custom\\\\app.efi', fsUuid: 'ABCD-1234', category: 'custom', origin: 'ignored' }}));
tryIt(out.targets, 'fixed', () => normalizeBootTarget({{ kind: 'restart' }}));
tryIt(out.targets, 'null', () => normalizeBootTarget(null));
const badTargets = {{
  noLeadingSlash: 'EFI/x.efi',
  traversal: '/EFI/../x.efi',
  quote: "/EFI/a';reboot.efi",
  notEfi: '/EFI/x.exe',
  newline: '/EFI/x\\n.efi',
  tooLong: '/EFI/' + 'a'.repeat(250) + '.efi',
  badChars: '/EFI/x$y.efi',
  trailingDot: '/EFI/dir./x.efi',
  emptySeg: '/EFI/',
}};
for (const [k, p] of Object.entries(badTargets)) {{
  tryIt(out.paths, k, () => normalizeEfiPath(p));
}}
tryIt(out.paths, 'okBackslash', () => normalizeEfiPath('\\\\EFI\\\\Linux\\\\arch-linux.efi'));
tryIt(out.paths, 'badUuid', () => normalizeBootTarget({{ kind: 'efi', efiPath: '/EFI/x.efi', fsUuid: "abc'; reboot" }}));
for (const [k, p] of Object.entries({{ nonAscii: '/EFI/café.efi', delete: '/EFI/a\\x7fb.efi' }})) {{
  tryIt(out.paths, k, () => normalizeEfiPath(p));
}}
console.log(JSON.stringify(out));
"""
    project_file = wd / "validation-project.json"
    project_file.write_text(json.dumps(project))
    val = run_node_json(wd / "validate", code, [project_file])

    for key, value in val["validation"].items():
        if key == "okCopy":
            assert value["ok"] is True and value["value"] == "grub-proj", value
        else:
            assert value["ok"] is False, f"{key} unexpectedly passed: {value}"
            allowed_codes = {"INVALID_PROJECT"}
            if key in ("invalidTargetKind", "invalidTargetPath"):
                allowed_codes.add("INVALID_BOOT_TARGET")
            assert value["code"] in allowed_codes, (key, value)

    t = val["targets"]["custom"]
    assert t["ok"] is True, t
    assert t["value"]["efiPath"] == "/EFI/Custom/app.efi" and t["value"]["category"] == "custom"
    assert t["value"]["label"] == "My Loader" and "\n" not in t["value"]["label"]
    assert t["value"]["fsUuid"] == "ABCD-1234" and "origin" not in t["value"], t["value"]
    assert val["targets"]["fixed"]["value"] == {"kind": "restart", "label": "Restart"}
    assert val["targets"]["null"]["ok"] is True and val["targets"]["null"]["value"] is None

    for key in ("noLeadingSlash", "traversal", "quote", "notEfi", "newline", "tooLong", "badChars", "trailingDot", "emptySeg", "nonAscii", "delete", "badUuid"):
        assert val["paths"][key]["ok"] is False, f"path case {key} should fail: {val['paths'][key]}"
    assert val["paths"]["okBackslash"]["value"] == "/EFI/Linux/arch-linux.efi"
    # Duplicate slashes are normalized safely rather than treated as a target.
    tryit = run_node_json(wd / "validate", f"import {{ normalizeEfiPath }} from '{mod_uri('generator/lib/targets.mjs')}'; console.log(JSON.stringify({{ v: normalizeEfiPath('/EFI//Custom///x.efi') }}));")
    assert tryit["v"] == "/EFI/Custom/x.efi"


# ===========================================================================
# 4. ZIP safety and import analysis
# ===========================================================================


def _zip_patch(data: bytes, *, flag_or: int | None = None, method: int | None = None) -> bytes:
    b = bytearray(data)
    local = b.find(b"PK\x03\x04")
    central = b.find(b"PK\x01\x02")
    assert local >= 0 and central >= 0
    if flag_or is not None:
        b[local + 6] |= flag_or
        b[local + 7] |= 0
        b[central + 8] |= flag_or
        b[central + 9] |= 0
    if method is not None:
        struct.pack_into("<H", b, local + 8, method)
        struct.pack_into("<H", b, central + 10, method)
    return bytes(b)


@test
def zip_and_import_safety():
    wd = fresh_workdir("zip-safety")
    zdir = wd / "zips"
    zdir.mkdir()

    def make_zip(name: str, entries: list[tuple[str, bytes]], *, compression=zipfile.ZIP_DEFLATED, symlinks=(), dirs=()) -> Path:
        path = zdir / name
        with zipfile.ZipFile(path, "w", compression=compression) as zf:
            for d in dirs:
                zf.writestr(d if d.endswith("/") else d + "/", b"")
            for ename, content in entries:
                zf.writestr(ename, content)
            for sname, target in symlinks:
                zi = zipfile.ZipInfo(sname)
                zi.create_system = 3
                zi.external_attr = (0o120777 << 16)
                zf.writestr(zi, target.encode())
        return path

    valid = make_zip(
        "valid.zip",
        [
            ("site/index.html", b"<html>hello</html>"),
            ("site/css/site.css", b"body{color:red}" * 20),
            ("site/assets/pic.bin", bytes(range(256)) * 4),
            ("caf\u00e9/\u9875\u9762.html", "<h1>unicode</h1>".encode()),
        ],
        dirs=["site"],
        compression=zipfile.ZIP_DEFLATED,
    )
    stored = make_zip("stored.zip", [("only.txt", b"plain stored data")], compression=zipfile.ZIP_STORED)

    traversal = make_zip("traversal.zip", [("../evil.txt", b"evil")], compression=zipfile.ZIP_STORED)
    absolute = make_zip("absolute.zip", [("/etc/evil.txt", b"evil")], compression=zipfile.ZIP_STORED)
    backslash = make_zip("backslash.zip", [("..\\evil.txt", b"evil")], compression=zipfile.ZIP_STORED)
    drive = make_zip("drive.zip", [("C:/evil.txt", b"evil")], compression=zipfile.ZIP_STORED)
    symlink = make_zip("symlink.zip", [], symlinks=[("link", "/etc/passwd")], compression=zipfile.ZIP_STORED)
    encrypted = zdir / "encrypted.zip"
    encrypted.write_bytes(_zip_patch(valid.read_bytes(), flag_or=1))
    method = zdir / "method.zip"
    method.write_bytes(_zip_patch(stored.read_bytes(), method=99))
    bomb = make_zip("bomb.zip", [("zeros.bin", b"\x00" * (5 * 1024 * 1024))], compression=zipfile.ZIP_DEFLATED)
    truncated = zdir / "truncated.zip"
    truncated.write_bytes(valid.read_bytes()[: len(valid.read_bytes()) // 2])
    not_zip = zdir / "not.zip"
    not_zip.write_bytes(b"definitely not a zip archive")
    many = make_zip("many.zip", [("a.txt", b"a"), ("b.txt", b"b"), ("c.txt", b"c")], compression=zipfile.ZIP_STORED)
    big = make_zip("big.zip", [("big.bin", b"x" * 100)], compression=zipfile.ZIP_STORED)

    code = f"""
import fs from 'node:fs';
import {{ extractZip, safeArchivePath }} from '{mod_uri("app/lib/zip.mjs")}';
const dir = process.argv[2];
const out = {{}};
function run(key, file, limits) {{
  try {{
    const r = extractZip(fs.readFileSync(dir + '/' + file), limits || {{}});
    out[key] = {{ ok: true, entries: r.entries, files: r.files.map(f => ({{ path: f.path, size: f.data.length, head: f.data.subarray(0, 4).toString('hex') }})) }};
  }} catch (e) {{
    out[key] = {{ ok: false, name: e.name, code: e.code || null, message: e.message }};
  }}
}}
run('valid', 'valid.zip');
run('stored', 'stored.zip');
for (const k of ['traversal', 'absolute', 'backslash', 'drive', 'symlink', 'encrypted', 'method', 'bomb', 'truncated', 'not', 'many', 'big']) {{
  run(k, k + '.zip');
}}
run('limitEntries', 'many.zip', {{ maxEntries: 2 }});
run('limitFileSize', 'big.zip', {{ maxFileSize: 50 }});
run('limitTotal', 'valid.zip', {{ maxTotalSize: 100 }});
for (const p of ['../evil', '/abs', 'C:/x', 'a/./b', 'a//b', 'ok/nested/file.txt', '..\\\\win']) {{
  try {{ out['path:' + p] = {{ ok: true, value: safeArchivePath(p) }}; }}
  catch (e) {{ out['path:' + p] = {{ ok: false, message: e.message }}; }}
}}
console.log(JSON.stringify(out));
"""
    res = run_node_json(wd / "zipcheck", code, [zdir])

    v = res["valid"]
    assert v["ok"] is True, v
    paths = [f["path"] for f in v["files"]]
    assert paths == ["site/index.html", "site/css/site.css", "site/assets/pic.bin", "caf\u00e9/\u9875\u9762.html"], paths
    assert v["files"][0]["size"] == len(b"<html>hello</html>")
    assert v["files"][2]["size"] == 1024 and v["files"][2]["head"] == "00010203"
    assert res["stored"]["ok"] is True and res["stored"]["files"][0]["path"] == "only.txt"

    def failed(key, *needles):
        r = res[key]
        assert r["ok"] is False and r["code"] == "ZIP_INVALID", (key, r)
        for n in needles:
            assert n.lower() in r["message"].lower(), (key, n, r["message"])

    failed("traversal", "safe relative")
    failed("absolute", "absolute")
    failed("backslash", "safe relative")
    failed("drive", "drive")
    failed("symlink", "symbolic link")
    failed("encrypted", "encrypted")
    failed("method", "compression method")
    failed("bomb", "compression ratio")
    failed("truncated", "zip")
    failed("not", "zip")
    failed("limitEntries", "too many entries")
    failed("limitFileSize", "too large")
    failed("limitTotal", "too much data")
    # The default limits do NOT reject many.zip or big.zip.
    assert res["many"]["ok"] is True and res["big"]["ok"] is True

    assert res["path:ok/nested/file.txt"]["value"] == "ok/nested/file.txt"
    for bad in ("../evil", "/abs", "C:/x", "a/./b", "a//b", "..\\win"):
        assert res["path:" + bad]["ok"] is False, bad

    # Import helpers: paths, root stripping, dependency analysis.
    code = f"""
import {{
  normalizeUploadPath, normalizeImportBatch, missingDependencies, extractHtmlRefs, resolveLocalRef, titleFromHtml, titleFromFilename,
}} from '{mod_uri("app/lib/importer.mjs")}';
const out = {{}};
function tryIt(key, fn) {{
  try {{ out[key] = {{ ok: true, value: fn() }}; }}
  catch (e) {{ out[key] = {{ ok: false, name: e.name, code: e.code || null, message: e.message }}; }}
}}
const pathInputs = ['../x', '/abs/x', 'C:/x', 'a/./b', 'ok/a.txt', 'a\\\\b.txt', 'bad\\u0001name'];
out.pathChecks = pathInputs.map(p => {{
  try {{ return {{ input: p, ok: true, value: normalizeUploadPath(p) }}; }}
  catch (e) {{ return {{ input: p, ok: false, code: e.code || null, message: e.message }}; }}
}});
const batch = normalizeImportBatch([
  {{ path: 'site/index.html', data: Buffer.from('<html>') }},
  {{ path: 'site/css/a.css', data: Buffer.from('body{{}}') }},
  {{ path: 'site/.DS_Store', data: Buffer.from('junk') }},
  {{ path: '__MACOSX/site/._index.html', data: Buffer.from('junk') }},
]);
out.batch = batch.files.map(f => f.path);
tryIt('emptyBatch', () => normalizeImportBatch([]));
const html = `<html><head><title>  My &amp; Page  </title>
  <link rel="stylesheet" href="css/a.css">
  <link rel="canonical" href="canonical.html">
  <link rel="preconnect" href="https://cdn.example">
  <script src="js/app.js"></script>
  <style>@import "css/extra.css"; .x {{ background: url(bg.png); }}</style>
  <style>.y {{ background: url(data:image/png;base64,AAAA); }}</style>
  </head><body style="background:url('inline-bg.png')">
  <a href="page2.html">nav</a>
  <img src="assets/logo.png" srcset="assets/logo.png 1x, assets/logo@2x.png 2x">
  <img src="https://example.com/remote.png">
  <script>{{ const u = "{{{{ template }}}}"; }}</script>
  </body></html>`;
const available = new Set(['index.html', 'css/a.css', 'js/missing-ignored.js']);
const css = `@import "more.css"; @font-face {{ src: url('../fonts/f.woff2'); }} .z {{ background: url('/root.png'); }}`;
const missing = missingDependencies('index.html', available, {{ htmlText: html, readText: (p) => p === 'css/a.css' ? css : null }});
out.missing = missing;
out.title = titleFromHtml(html, 'fallback');
out.titles = [titleFromFilename('index.html'), titleFromFilename('sub/index.html'), titleFromFilename('some-page_name.html')];
out.refs = extractHtmlRefs(html).map(r => r.ref);
out.resolved = {{
  ext: resolveLocalRef('https://x/y.js', 'index.html'),
  data: resolveLocalRef('data:image/png;base64,AA', 'index.html'),
  hash: resolveLocalRef('#frag', 'index.html'),
  abs: resolveLocalRef('/assets/a.png', 'dir/index.html'),
  rel: resolveLocalRef('img/a.png', 'dir/page.html'),
  outside: resolveLocalRef('../../etc/passwd', 'dir/page.html'),
  dotdotInside: resolveLocalRef('../logo.png', 'css/a.css'),
}};
console.log(JSON.stringify(out));
"""
    imp = run_node_json(wd / "importcheck", code)

    assert imp["batch"] == ["css/a.css", "index.html"], imp["batch"]
    assert imp["emptyBatch"]["ok"] is False and imp["emptyBatch"]["code"] == "IMPORT_EMPTY"
    checks = {c["input"]: c for c in imp["pathChecks"]}
    assert checks["ok/a.txt"]["ok"] is True and checks["ok/a.txt"]["value"] == "ok/a.txt"
    assert checks["a\\b.txt"]["ok"] is True and checks["a\\b.txt"]["value"] == "a/b.txt", checks["a\\b.txt"]
    for bad in ("../x", "/abs/x", "C:/x", "a/./b", "bad\u0001name"):
        assert checks[bad]["ok"] is False, (bad, checks.get(bad))

    missing = set(imp["missing"])
    expected_missing = {
        "js/app.js", "css/extra.css", "bg.png", "inline-bg.png", "assets/logo.png",
        "assets/logo@2x.png", "css/more.css", "fonts/f.woff2", "root.png",
    }
    assert missing == expected_missing, (sorted(missing), sorted(expected_missing))
    for ignored in ("css/a.css", "page2.html", "canonical.html", "https://cdn.example", "https://example.com/remote.png", "data:image/png;base64,AAAA"):
        assert ignored not in missing, ignored

    assert imp["title"] == "My & Page"
    assert imp["titles"] == ["Home", "sub", "some page name"], imp["titles"]
    assert imp["resolved"]["ext"] is None and imp["resolved"]["data"] is None and imp["resolved"]["hash"] is None
    assert imp["resolved"]["abs"] == {"path": "assets/a.png", "raw": "/assets/a.png"}
    assert imp["resolved"]["rel"] == {"path": "dir/img/a.png", "raw": "img/a.png"}
    assert imp["resolved"]["outside"]["outside"] is True
    assert imp["resolved"]["dotdotInside"] == {"path": "logo.png", "raw": "../logo.png"}


# ===========================================================================
# HTTP helpers for server / UI tests
# ===========================================================================


class Resp:
    def __init__(self, status, headers, body, set_cookies=None):
        self.status = status
        self.headers = headers
        self.body = body
        self.set_cookies = set_cookies or []

    def json(self):
        return json.loads(self.body.decode("utf-8"))

    @property
    def text(self):
        return self.body.decode("utf-8", "replace")


class HttpClient:
    def __init__(self, port, origin=None, cookie=None):
        self.port = port
        self.origin = origin or f"http://127.0.0.1:{port}"
        self.cookie = cookie

    def request(self, method, path, *, json_body=None, data=None, headers=None, use_cookie=True, host=None, origin_header=None):
        hdrs = dict(headers or {})
        body = data
        if json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        if use_cookie and self.cookie:
            hdrs.setdefault("Cookie", self.cookie)
        if origin_header is not None:
            hdrs["Origin"] = origin_header
        host_header = host or f"127.0.0.1:{self.port}"
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=120)
        try:
            conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            conn.putheader("Host", host_header)
            if body is not None:
                hdrs.setdefault("Content-Length", str(len(body)))
            for k, v in hdrs.items():
                conn.putheader(k, v)
            conn.endheaders(body)
            resp = conn.getresponse()
            raw = resp.read()
            headers_lower = {k.lower(): v for k, v in resp.getheaders()}
            set_cookies = resp.headers.get_all("Set-Cookie") or []
            return Resp(resp.status, headers_lower, raw, set_cookies)
        finally:
            conn.close()


def multipart_body(files: list[tuple[str, bytes]], paths: list[str] | None = None, boundary: str = "----carouselTestBoundary7f3a"):
    parts = []
    for name, content in files:
        parts.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="files"; filename="{name}"\r\n'
                "Content-Type: application/octet-stream\r\n\r\n"
            ).encode("utf-8")
            + content
            + b"\r\n"
        )
    if paths is not None:
        parts.append(
            (f"--{boundary}\r\n" f'Content-Disposition: form-data; name="paths"\r\n\r\n').encode("utf-8")
            + json.dumps(paths).encode("utf-8")
            + b"\r\n"
        )
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def post_files(client: HttpClient, path: str, files: list[tuple[str, bytes]], paths: list[str] | None = None) -> Resp:
    body, ctype = multipart_body(files, paths if paths is not None else [n for n, _ in files])
    return client.request("POST", path, data=body, headers={"Content-Type": ctype})


class AppServer:
    def __init__(self, wd: Path, *, drm_root: Path | None = None, data_dir: Path | None = None, env_extra: dict | None = None, payload_dir: Path | None = None):
        self.wd = wd
        self.data_dir = data_dir or (wd / "data")
        self.stderr_lines: list[str] = []
        env = node_env(env_extra)
        env["GRUB_CAROUSEL_NO_OPEN"] = "1"
        if payload_dir:
            env["GRUB_CAROUSEL_PAYLOAD_DIR"] = str(payload_dir)
        cmd = [
            "node", str(ROOT / "app" / "server.mjs"), "--no-open", "--port", "0",
            "--data-dir", str(self.data_dir),
        ]
        if drm_root:
            cmd += ["--drm-root", str(drm_root)]
        self.proc = subprocess.Popen(
            cmd, cwd=str(ROOT), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1,
        )
        self.stdout_lines: list[str] = []
        self.url = None
        self.port = None
        self.token = None

        import queue

        lines: queue.Queue = queue.Queue()

        def read_stdout():
            for line in self.proc.stdout:
                lines.put(line)
            lines.put(None)

        def read_stderr():
            for line in self.proc.stderr:
                self.stderr_lines.append(line.rstrip())

        self._out_thread = threading.Thread(target=read_stdout, daemon=True)
        self._err_thread = threading.Thread(target=read_stderr, daemon=True)
        self._out_thread.start()
        self._err_thread.start()
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            remaining = max(0.05, deadline - time.monotonic())
            try:
                line = lines.get(timeout=min(0.5, remaining))
            except queue.Empty:
                if self.proc.poll() is not None and lines.empty():
                    break
                continue
            if line is None:
                break
            line = line.rstrip("\n")
            self.stdout_lines.append(line)
            m = re.search(r"http://127\.0\.0\.1:(\d+)/\?token=([0-9a-f]+)", line)
            if m:
                self.url = m.group(0)
                self.port = int(m.group(1))
                self.token = m.group(2)
                break
        if not self.url:
            self.stop()
            raise AssertionError(
                f"server did not report a URL (rc={self.proc.returncode})\nstdout:\n"
                + "\n".join(self.stdout_lines)
                + "\nstderr:\n"
                + "\n".join(self.stderr_lines)
            )

    def bootstrap(self) -> HttpClient:
        bare = HttpClient(self.port)
        r = bare.request("GET", f"/?token={self.token}", use_cookie=False)
        assert r.status == 302, (r.status, r.text[:300])
        cookie = None
        for sc in r.set_cookies:
            if sc.startswith("carousel_session="):
                cookie = sc.split(";", 1)[0]
        assert cookie, r.set_cookies
        return HttpClient(self.port, cookie=cookie)

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        try:
            self._out_thread.join(timeout=2)
            self._err_thread.join(timeout=2)
        except Exception:  # noqa: BLE001
            pass


def wait_job(client: HttpClient, job_id: str, *, timeout: float = 120.0) -> tuple[dict, set]:
    deadline = time.monotonic() + timeout
    last = None
    seen_states = set()
    seen_step_states = set()
    while time.monotonic() < deadline:
        r = client.request("GET", f"/api/jobs/{job_id}")
        assert r.status == 200, (r.status, r.text[:500])
        job = r.json()["job"]
        last = job
        seen_states.add(job["state"])
        for s in job.get("steps", []):
            seen_step_states.add(s["status"])
        if job["state"] != "running":
            return job, {"job": seen_states, "steps": seen_step_states}
        time.sleep(0.25)
    raise AssertionError(f"job did not finish in {timeout}s; last={json.dumps(last)[:1200]}")


def start_generation(client: HttpClient, project_id: str) -> str:
    r = client.request("POST", f"/api/projects/{project_id}/generate", json_body={})
    assert r.status == 202, (r.status, r.text[:1000])
    return r.json()["job"]["id"]


def listening_sockets(port: int) -> tuple[bool, bool]:
    """Return (loopback_v4_listening, wildcard_v4_listening) from /proc/net/tcp."""
    port_hex = f"{port:04X}"
    loopback = False
    wildcard = False
    for line in Path("/proc/net/tcp").read_text().splitlines()[1:]:
        cols = line.split()
        local = cols[1]
        state = cols[3]
        if state != "0A":
            continue
        addr, p = local.split(":")
        if p.upper() != port_hex:
            continue
        if addr.upper() == "0100007F":
            loopback = True
        elif addr.upper() == "00000000":
            wildcard = True
    return loopback, wildcard


# ===========================================================================
# 5. Server security + full API workflow (real rendering)
# ===========================================================================


@test
def server_security_and_end_to_end_workflow():
    ensure_payload_template()
    wd = fresh_workdir("server-e2e")
    drm = wd / "drm"
    conn = drm / "card0-eDP-1"
    conn.mkdir(parents=True)
    (conn / "status").write_text("connected\n")
    (conn / "modes").write_text("2560x1440\n1920x1080\n1280x720\n1024x768\n")
    (conn / "edid").write_bytes(make_edid(2560, 1440))

    server = AppServer(wd, drm_root=drm)
    try:
        port = server.port
        # ---- Security: binding, auth, headers, host/origin checks ----
        loopback, wildcard = listening_sockets(port)
        assert loopback and not wildcard, (loopback, wildcard)

        bare = HttpClient(port)
        assert bare.request("GET", "/").status == 403
        assert bare.request("GET", "/app.js").status == 403
        r = bare.request("GET", "/api/health")
        assert r.status == 403 and r.json()["error"]["code"] == "UNAUTHORIZED", r.text
        assert bare.request("GET", "/api/projects").status == 403
        assert bare.request("GET", "/?token=deadbeef").status == 403
        assert bare.request("GET", "/api/health?token=deadbeef").status == 403
        # Header token is accepted for API clients too.
        r = bare.request("GET", "/api/health", headers={"X-Carousel-Token": server.token})
        assert r.status == 200 and r.json()["ok"] is True and r.json()["node"] == subprocess.check_output(["node", "--version"], text=True).strip(), r.text

        client = server.bootstrap()
        home = client.request("GET", "/")
        assert home.status == 200 and "text/html" in home.headers["content-type"]
        assert "Your files stay on this computer" in home.text
        assert "Access-Control-Allow-Origin" not in home.headers
        assert home.headers["x-content-type-options"] == "nosniff"
        assert home.headers["x-frame-options"] == "DENY"
        assert home.headers["referrer-policy"] == "no-referrer"
        csp = home.headers["content-security-policy"]
        assert "default-src 'self'" in csp and "frame-ancestors 'none'" in csp and "script-src 'self'" in csp, csp
        js = client.request("GET", "/app.js")
        assert js.status == 200 and "javascript" in js.headers["content-type"]
        assert "Drop HTML files, a project folder, a ZIP file, or images here" in js.text
        assert "access-control-allow-origin" not in {k.lower() for k in js.headers}
        css = client.request("GET", "/styles.css")
        assert css.status == 200 and "text/css" in css.headers["content-type"]

        # Host header / Origin checks.
        assert client.request("GET", "/api/projects", host="evil.example").status == 403
        assert client.request("GET", "/api/projects", host=f"localhost:{port}").status == 200
        r = client.request("POST", "/api/projects", json_body={"title": "x"}, origin_header="http://evil.example")
        assert r.status == 403, r.status
        r = client.request("POST", "/api/projects", json_body={"title": "x"}, origin_header="null")
        assert r.status == 403, r.status

        # Traversal / source exposure attempts.
        for bad_path in (
            "/api/projects/../../etc/passwd",
            "/api/projects/not-valid!/",
            "/api/projects/carousel-00000000/../other",
            "/app/server.mjs",
            "/../app/server.mjs",
            "/api/projects/..%2f..%2fetc/passwd",
        ):
            rr = client.request("GET", bad_path)
            assert rr.status in (403, 404), (bad_path, rr.status, rr.text[:200])
            assert "root:" not in rr.text and "createServer" not in rr.text

        # ---- Create project ----
        r = client.request("POST", "/api/projects", json_body={"title": "E2E Carousel"}, origin_header=f"http://127.0.0.1:{port}")
        assert r.status == 201, (r.status, r.text[:500])
        created = r.json()
        project = created["project"]
        pid = project["id"]
        assert re.fullmatch(r"carousel-[0-9a-f]{8}", pid), pid
        assert project["title"] == "E2E Carousel" and project["cards"] == [] and project["generated"] is None
        assert created["commands"]["try"] == f"sudo grub-carousel try {pid}"
        assert created["commands"]["install"] == f"sudo grub-carousel install {pid}"
        assert created["commands"]["status"] == "sudo grub-carousel status"
        assert created["commands"]["uninstall"] == "sudo grub-carousel uninstall"
        base_targets = created["bootTargets"]
        kinds = {(t["kind"], t.get("efiPath")) for t in base_targets}
        assert ("efi", "/EFI/Microsoft/Boot/bootmgfw.efi") in kinds, kinds
        assert ("firmware-setup", None) in kinds and ("restart", None) in kinds and ("shutdown", None) in kinds

        # ---- Folder import: relative paths, page picker for multiple pages ----
        css_bytes = b"body{background:#0f2a1a;color:#fff;min-height:100vh} h1{font-size:64px}"
        js_bytes = b"document.documentElement.dataset.ready = '1';"
        logo_bytes = make_png(wd / "inputs" / "logo.png", (200, 100), (240, 200, 40)).read_bytes()
        index_html = (
            "<!doctype html><html><head><title>Home Page</title>"
            "<link rel='stylesheet' href='css/site.css'><script src='js/app.js' defer></script></head>"
            "<body><h1>Home Page</h1><img src='assets/logo.png' width='200' height='100' alt='logo'></body></html>"
        ).encode()
        page2_html = (
            "<!doctype html><html><head><title>Second Page</title>"
            "<link rel='stylesheet' href='css/site.css'></head><body><h1>Second Page</h1></body></html>"
        ).encode()
        landing_html = b"<!doctype html><html><head><title>Landing</title></head><body><h1>Landing</h1></body></html>"
        folder_files = [
            ("index.html", index_html), ("page2.html", page2_html), ("landing.html", landing_html),
            ("css/site.css", css_bytes), ("js/app.js", js_bytes), ("assets/logo.png", logo_bytes),
            (".DS_Store", b"junk"),
        ]
        folder_paths = ["site/" + n for n, _ in folder_files]
        r = post_files(client, f"/api/projects/{pid}/import", folder_files, folder_paths)
        assert r.status == 200, (r.status, r.text[:1000])
        imp = r.json()
        analysis = imp["analysis"]
        assert analysis["needsSelection"] is True and analysis["addedCards"] == [], analysis
        cand_paths = [c["path"] for c in analysis["candidates"]]
        assert cand_paths == ["index.html", "landing.html", "page2.html"], cand_paths
        assert [c["suggested"] for c in analysis["candidates"]] == [True, False, False]
        assert imp["project"]["cards"] == []
        sources_dir = wd / "data" / "projects" / pid / "sources"
        assert (sources_dir / "index.html").is_file() and (sources_dir / "css" / "site.css").is_file()
        assert not (sources_dir / ".DS_Store").exists() and not (sources_dir / "site").exists()

        # Selecting two pages creates two cards with thumbnails; landing stays an asset.
        r = client.request("POST", f"/api/projects/{pid}/pages", json_body={"paths": ["index.html", "page2.html"]})
        assert r.status == 200, (r.status, r.text[:800])
        added = r.json()
        assert [c["source"] for c in added["addedCards"]] == ["index.html", "page2.html"]
        project = added["project"]
        assert len(project["cards"]) == 2
        assert project["defaultCardId"] == project["cards"][0]["id"]
        assert all(c["bootTarget"] is None for c in project["cards"])
        assert [c["title"] for c in project["cards"]] == ["Home Page", "Second Page"]
        index_id, page2_id = project["cards"][0]["id"], project["cards"][1]["id"]
        for cid in (index_id, page2_id):
            tr = client.request("GET", f"/api/projects/{pid}/cards/{cid}/thumbnail")
            assert tr.status == 200 and tr.headers["content-type"] == "image/png", (cid, tr.status)
            tmp = wd / f"thumb-{cid}.png"
            tmp.write_bytes(tr.body)
            tp = png_properties(tmp)
            assert (tp["width"], tp["height"]) == (480, 270) and tp["color_type"] == 2 and tp["bit_depth"] == 8 and tp["interlace"] == 0, tp
        assert client.request("GET", f"/api/projects/{pid}/cards/card-nope/thumbnail").status == 404
        assert client.request("GET", f"/api/projects/{pid}/sources/index.html").status == 404

        # ---- Standalone HTML with missing dependencies: exact message ----
        orphan = b"<!doctype html><html><head><link rel='stylesheet' href='style.css'></head><body>orphan</body></html>"
        r = post_files(client, f"/api/projects/{pid}/import", [("orphan.html", orphan)], ["orphan.html"])
        assert r.status == 422, (r.status, r.text[:500])
        assert r.json()["error"]["code"] == "MISSING_ASSETS", r.text
        assert r.json()["error"]["message"] == "This page references external assets. Import its complete folder or ZIP instead.", r.text
        assert not (sources_dir / "orphan.html").exists()
        assert len(client.request("GET", f"/api/projects/{pid}").json()["project"]["cards"]) == 2

        # Self-contained standalone HTML is accepted directly.
        solo_html = simple_html("Solo Page").encode()
        r = post_files(client, f"/api/projects/{pid}/import", [("solo.html", solo_html)], ["solo.html"])
        assert r.status == 200, (r.status, r.text[:800])
        solo_analysis = r.json()["analysis"]
        assert solo_analysis["needsSelection"] is False and len(solo_analysis["addedCards"]) == 1
        assert solo_analysis["addedCards"][0]["source"] == "solo.html"
        solo_id = solo_analysis["addedCards"][0]["id"]

        # ---- ZIP import (valid, common root stripped, assets resolve) ----
        zip_path = wd / "inputs" / "zip-project.zip"
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("zipproj/", b"")
            zf.writestr("zipproj/zip-page.html", "<!doctype html><html><head><title>Zip Page</title><link rel='stylesheet' href='zip.css'></head><body><h1>Zip Page</h1><img src='zip.png' width='120' height='80'></body></html>")
            zf.writestr("zipproj/zip.css", "body{background:#203a5a;color:#fff}")
            zf.writestr("zipproj/zip.png", make_png(wd / "inputs" / "zip.png", (120, 80), (90, 200, 250)).read_bytes())
        r = post_files(client, f"/api/projects/{pid}/import", [("zip-project.zip", zip_path.read_bytes())], ["zip-project.zip"])
        assert r.status == 200, (r.status, r.text[:800])
        zip_analysis = r.json()["analysis"]
        assert zip_analysis["needsSelection"] is False and len(zip_analysis["addedCards"]) == 1, zip_analysis
        zip_card = zip_analysis["addedCards"][0]
        assert zip_card["source"] == "zip-page.html" and zip_card["title"] == "Zip Page", zip_card
        zip_id = zip_card["id"]
        assert (sources_dir / "zip-page.html").is_file() and (sources_dir / "zip.css").is_file() and (sources_dir / "zip.png").is_file()
        assert client.request("GET", f"/api/projects/{pid}/cards/{zip_id}/thumbnail").status == 200

        # Malicious ZIP is rejected before extraction.
        evil_zip = wd / "inputs" / "evil.zip"
        with zipfile.ZipFile(evil_zip, "w", zipfile.ZIP_STORED) as zf:
            zf.writestr("../evil.txt", b"pwned")
        r = post_files(client, f"/api/projects/{pid}/import", [("evil.zip", evil_zip.read_bytes())], ["evil.zip"])
        assert r.status == 422, (r.status, r.text[:500])
        assert "ZIP" in r.json()["error"]["message"] or "zip" in r.json()["error"]["message"], r.text
        assert not (sources_dir.parent / "evil.txt").exists() and not (wd / "evil.txt").exists()
        assert len(client.request("GET", f"/api/projects/{pid}").json()["project"]["cards"]) == 4

        # ---- Image-only import ----
        tiny_bytes = make_png(wd / "inputs" / "tiny.png", (400, 300), (230, 120, 40)).read_bytes()
        photo_bytes = make_jpeg(wd / "inputs" / "photo.jpg", (1600, 900), (40, 180, 120)).read_bytes()
        r = post_files(client, f"/api/projects/{pid}/import", [("tiny.png", tiny_bytes), ("photo.jpg", photo_bytes)], ["tiny.png", "photo.jpg"])
        assert r.status == 200, (r.status, r.text[:800])
        img_analysis = r.json()["analysis"]
        assert img_analysis["needsSelection"] is False and len(img_analysis["addedCards"]) == 2, img_analysis
        cards_now = r.json()["project"]["cards"]
        assert len(cards_now) == 6
        tiny_card = next(c for c in cards_now if c["source"] == "tiny.png")
        photo_card = next(c for c in cards_now if c["source"] == "photo.jpg")
        assert tiny_card["image"] == {"fit": "contain", "background": "blur", "allowUpscale": False, "excludeProfiles": [], "sourceWidth": 400, "sourceHeight": 300, "format": "png"}, tiny_card
        assert photo_card["image"]["format"] == "jpeg" and photo_card["image"]["sourceWidth"] == 1600 and photo_card["image"]["sourceHeight"] == 900
        assert all(c["bootTarget"] is None for c in cards_now)
        assert client.request("GET", f"/api/projects/{pid}/cards/{tiny_card['id']}/thumbnail").status == 200
        tiny_id, photo_id = tiny_card["id"], photo_card["id"]

        # Invalid single image rejected cleanly.
        r = post_files(client, f"/api/projects/{pid}/import", [("bad.png", b"definitely not an image")], ["bad.png"])
        assert r.status == 422, (r.status, r.text[:500])
        assert "image" in r.json()["error"]["message"].lower(), r.text
        assert len(client.request("GET", f"/api/projects/{pid}").json()["project"]["cards"]) == 6

        # No endpoint leaked imported HTML into the application.
        all_json = client.request("GET", f"/api/projects/{pid}").text
        assert "<h1>Home Page</h1>" not in all_json and "Self-contained test card" not in all_json

        # ---- Display profile planning + manual correction ----
        r = client.request("POST", f"/api/projects/{pid}/profile-plan", json_body={"browserWidth": 1366, "browserHeight": 768})
        assert r.status == 200, (r.status, r.text[:500])
        plan = r.json()
        assert plan["applied"] is True, plan
        assert plan["plan"]["native"] == {"width": 2560, "height": 1440} and plan["plan"]["source"] == "drm-edid", plan["plan"]
        assert [p["label"] for p in plan["plan"]["profiles"]] == ["2560x1440", "1920x1080", "1280x720", "1024x768"]
        assert "cannot guarantee" in plan["plan"]["caveat"]
        assert plan["project"]["profiles"] == {"source": "drm-edid", "native": [2560, 1440], "items": [[2560, 1440], [1920, 1080], [1280, 720], [1024, 768]]}, plan["project"]["profiles"]

        r = client.request("PATCH", f"/api/projects/{pid}", json_body={"profiles": {"source": "manual", "native": [1600, 900], "items": [[1600, 900], [1280, 720]]}})
        assert r.status == 200, (r.status, r.text[:500])
        assert r.json()["project"]["profiles"]["source"] == "manual"
        r = client.request("POST", f"/api/projects/{pid}/profile-plan", json_body={"browserWidth": 1366, "browserHeight": 768})
        assert r.json()["applied"] is False and r.json()["project"]["profiles"]["source"] == "manual"
        assert r.json()["project"]["profiles"]["native"] == [1600, 900]
        r = client.request("POST", f"/api/projects/{pid}/profile-plan", json_body={"browserWidth": 1366, "browserHeight": 768, "force": True})
        assert r.json()["applied"] is True and r.json()["project"]["profiles"]["native"] == [2560, 1440]

        # ---- Generate with missing boot targets -> clear job error ----
        job_id = start_generation(client, pid)
        job, _ = wait_job(client, job_id, timeout=20)
        assert job["state"] == "failed" and job["error"]["code"] == "MISSING_BOOT_TARGET", job
        assert "Every card needs a boot target" in job["error"]["message"] and job["error"]["hint"], job["error"]
        assert job["total"] == 24
        err_steps = [s for s in job["steps"] if s["status"] == "error"]
        assert len(err_steps) == 4 and all(s["cardId"] == index_id and s["error"] and s["hint"] for s in err_steps), err_steps
        assert all(s["status"] == "pending" for s in job["steps"] if s["cardId"] != index_id)
        assert client.request("GET", f"/api/projects/{pid}").json()["preview"] is None
        assert not (wd / "data" / "projects" / pid / "payload").exists()

        # ---- Validation errors on PATCH ----
        bad_target = client.request("PATCH", f"/api/projects/{pid}", json_body={"cards": [{"id": index_id, "bootTarget": {"kind": "efi", "efiPath": "/EFI/x.efi'; reboot"}}]})
        assert bad_target.status == 400, bad_target.text
        assert bad_target.json()["error"]["code"] == "INVALID_BOOT_TARGET", bad_target.text
        assert client.request("PATCH", f"/api/projects/{pid}", json_body={"bogus": 1}).status == 400
        assert client.request("PATCH", f"/api/projects/{pid}", json_body={"order": [index_id, index_id]}).status == 400
        assert client.request("PATCH", f"/api/projects/{pid}", json_body={"cards": [{"id": "nope", "title": "x"}]}).status == 400
        assert client.request("PATCH", f"/api/projects/{pid}", json_body={"defaultCardId": "nope"}).status == 400
        assert client.request("PATCH", f"/api/projects/{pid}", json_body={"timeout": {"enabled": True, "seconds": 0}}).status == 400

        # ---- Assign every card manually + titles + default + timeout + order ----
        patch_cards = [
            {"id": index_id, "title": 'Home "Hero"', "bootTarget": {"kind": "efi", "category": "windows", "label": "Windows Boot Manager", "efiPath": "\\EFI\\Microsoft\\Boot\\bootmgfw.efi", "fsUuid": "ABCD-1234"}},
            {"id": page2_id, "bootTarget": {"kind": "restart"}},
            {"id": solo_id, "bootTarget": {"kind": "efi", "category": "custom", "label": "Solo Loader", "efiPath": "\\EFI\\Linux\\solo.efi", "fsUuid": None}},
            {"id": zip_id, "bootTarget": {"kind": "shutdown"}},
            {"id": tiny_id, "title": "Tiny Icon", "bootTarget": {"kind": "efi", "category": "custom", "label": "Test App", "efiPath": "/EFI/Test/app.efi", "fsUuid": None}},
            {"id": photo_id, "title": "Photo Shot", "bootTarget": {"kind": "firmware-setup"}},
        ]
        r = client.request("PATCH", f"/api/projects/{pid}", json_body={"cards": patch_cards, "defaultCardId": photo_id, "title": "E2E Carousel Final", "timeout": {"enabled": False, "seconds": 30}})
        assert r.status == 200, (r.status, r.text[:1000])
        project = r.json()["project"]
        by_id = {c["id"]: c for c in project["cards"]}
        assert by_id[index_id]["title"] == 'Home "Hero"'
        assert by_id[index_id]["bootTarget"]["efiPath"] == "/EFI/Microsoft/Boot/bootmgfw.efi" and by_id[index_id]["bootTarget"]["fsUuid"] == "ABCD-1234"
        assert by_id[solo_id]["bootTarget"]["efiPath"] == "/EFI/Linux/solo.efi"
        assert by_id[page2_id]["bootTarget"] == {"kind": "restart", "label": "Restart"}
        assert project["defaultCardId"] == photo_id and project["title"] == "E2E Carousel Final"
        assert project["timeout"] == {"enabled": False, "seconds": 30}
        assert r.json()["preview"] is None

        new_order = [photo_id, index_id, page2_id, solo_id, zip_id, tiny_id]
        r = client.request("PATCH", f"/api/projects/{pid}", json_body={"order": new_order})
        assert r.status == 200 and [c["id"] for c in r.json()["project"]["cards"]] == new_order, r.text[:500]

        # ---- Image upscaling conflict -> error identifies card/profile/hint ----
        job_id = start_generation(client, pid)
        job, _ = wait_job(client, job_id, timeout=30)
        assert job["state"] == "failed" and job["error"]["code"] == "IMAGE_UPSCALE", job.get("error")
        assert job["error"]["cardId"] == photo_id and job["error"]["cardTitle"] == "Photo Shot" and job["error"]["profile"] == "2560x1440", job["error"]
        assert "Allow upscaling" in job["error"]["hint"] and "exclude" in job["error"]["hint"].lower(), job["error"]
        assert job["total"] == 24
        bad_steps = [s for s in job["steps"] if s["status"] == "error"]
        assert [(s["cardId"], s["profile"]) for s in bad_steps] == [(photo_id, "2560x1440")], bad_steps
        assert bad_steps[0]["hint"] and "Allow upscaling" in bad_steps[0]["hint"]

        # Resolve: allow upscaling for the tiny image, exclude two profiles for the photo.
        r = client.request("PATCH", f"/api/projects/{pid}", json_body={"cards": [
            {"id": tiny_id, "image": {"allowUpscale": True}},
            {"id": photo_id, "image": {"excludeProfiles": ["2560x1440", "1920x1080"]}},
        ]})
        assert r.status == 200, (r.status, r.text[:800])
        project = r.json()["project"]
        assert next(c for c in project["cards"] if c["id"] == tiny_id)["image"]["allowUpscale"] is True
        assert next(c for c in project["cards"] if c["id"] == photo_id)["image"]["excludeProfiles"] == ["2560x1440", "1920x1080"]

        # ---- Successful generation (6 cards x 2 active profiles) ----
        job_id = start_generation(client, pid)
        job, seen = wait_job(client, job_id, timeout=120)
        assert job["state"] == "succeeded", job.get("error")
        assert job["total"] == 12 and job["done"] == 12, (job["total"], job["done"])
        assert all(s["status"] == "done" and not s["error"] for s in job["steps"]), job["steps"]
        assert sorted({(s["cardId"], s["profile"]) for s in job["steps"]}) == sorted((cid, label) for cid in new_order for label in ("1280x720", "1024x768"))
        assert job["result"]["profiles"] == ["1280x720", "1024x768"], job["result"]
        assert job["result"]["payloadVersion"] == "0.3.0" and re.fullmatch(r"[0-9a-f]{64}", job["result"]["efiSha256"])

        r = client.request("GET", f"/api/projects/{pid}")
        data = r.json()
        project, preview, commands = data["project"], data["preview"], data["commands"]
        assert project["generated"]["buildId"] == job["result"]["buildId"]
        assert project["generated"]["profiles"] == ["1280x720", "1024x768"]
        assert preview and preview["buildId"] == job["result"]["buildId"] and preview["defaultCardId"] == photo_id
        assert [p["label"] for p in preview["profiles"]] == ["1280x720", "1024x768"]
        assert all(len(p["cards"]) == 6 for p in preview["profiles"])
        assert preview["profiles"][0]["cards"][0]["cardId"] == photo_id
        assert commands["try"] == f"sudo grub-carousel try {pid}" and commands["install"] == f"sudo grub-carousel install {pid}"

        payload_dir = wd / "data" / "projects" / pid / "payload"
        assert (payload_dir / "GRUBX64.EFI").read_bytes() == (PAYLOAD_TEMPLATE / "GRUBX64.EFI").read_bytes()
        build_info = json.loads((payload_dir / "build-info.json").read_text())
        assert build_info["projectId"] == pid and build_info["profiles"] == ["1280x720", "1024x768"]
        assert build_info["defaultCardId"] == photo_id and build_info["timeoutSeconds"] == 0
        assert build_info["payloadVersion"] == "0.3.0"
        assert build_info["files"]["GRUBX64.EFI"] == build_info["efiSha256"] == sha256_file(PAYLOAD_TEMPLATE / "GRUBX64.EFI")
        for rel, digest in build_info["files"].items():
            assert sha256_file(payload_dir / rel) == digest, rel
        bundle_dirs = sorted(p.name for p in (payload_dir / "bundle").iterdir() if p.is_dir())
        assert bundle_dirs == ["1024x768", "1280x720"], bundle_dirs
        assert not (payload_dir / "bundle" / "2560x1440").exists()

        expected_actions = {
            photo_id: ("fwsetup", "Photo Shot"),
            index_id: ("entry:card-1-target", 'Home "Hero"'),
            page2_id: ("entry:restart", "Second Page"),
            solo_id: ("entry:card-3-target", "Solo Loader"),
            zip_id: ("shutdown", "Zip Page"),
            tiny_id: ("entry:card-5-target", "Tiny Icon"),
        }
        for label, dims, manifest_actions in (("1280x720", (1280, 720), None), ("1024x768", (1024, 768), None)):
            manifest = (payload_dir / "bundle" / label / "manifest.txt").read_text().splitlines()
            assert "version 1" in manifest and f"profile {dims[0]} {dims[1]}" in manifest
            assert f"default {photo_id}" in manifest and "timeout 0" in manifest and "cards 6" in manifest, manifest[:8]
            for idx, cid in enumerate(new_order):
                action = expected_actions[cid][0]
                line = f"card {idx} {cid} /EFI/Carousel/bundle/{label}/card-{idx:02d}-{cid}.png {action}"
                assert line in manifest, (label, line, manifest)
                png = payload_dir / "bundle" / label / f"card-{idx:02d}-{cid}.png"
                props = png_properties(png)
                assert (props["width"], props["height"]) == dims and props["bit_depth"] == 8 and props["color_type"] == 2 and props["interlace"] == 0, (png, props)

        cfg = (payload_dir / "grub.cfg").read_text()
        assert 'carousel --bundle /EFI/Carousel/bundle --modes "1280x720,1024x768"' in cfg
        assert "source /EFI/Carousel/original.cfg" in cfg
        orig = (payload_dir / "original.cfg").read_text()
        assert "menuentry --id 'card-1-target' 'Home \"Hero\"' --class windows --class os {" in orig, orig
        assert "search --no-floppy --fs-uuid --set=root 'ABCD-1234'" in orig
        assert "chainloader '/EFI/Microsoft/Boot/bootmgfw.efi'" in orig
        assert "search --no-floppy --file --set=root '/EFI/Linux/solo.efi'" in orig
        assert "chainloader '/EFI/Test/app.efi'" in orig
        assert "--fs-uuid" not in orig.split("menuentry --id 'card-3-target'", 1)[1].split("menuentry --id", 1)[0]
        assert "menuentry --id 'restart'" in orig and "menuentry --id 'shutdown'" in orig and "menuentry --id 'firmware-setup'" in orig

        # Preview API serves the generated PNGs and rejects anything else.
        url0 = preview["profiles"][0]["cards"][0]["url"]
        assert url0 == f"/api/projects/{pid}/preview/1280x720/card-00-{photo_id}.png", url0
        r = client.request("GET", url0)
        assert r.status == 200 and r.headers["content-type"] == "image/png" and "access-control-allow-origin" not in r.headers, (r.status, r.headers)
        tmp_png = wd / "preview-0.png"
        tmp_png.write_bytes(r.body)
        pp = png_properties(tmp_png)
        assert (pp["width"], pp["height"]) == (1280, 720) and pp["color_type"] == 2 and pp["bit_depth"] == 8 and pp["interlace"] == 0
        r = client.request("GET", preview["profiles"][1]["cards"][2]["url"])
        tmp_png2 = wd / "preview-1.png"
        tmp_png2.write_bytes(r.body)
        assert png_properties(tmp_png2)["width"] == 1024 and png_properties(tmp_png2)["height"] == 768
        for bad in (
            f"/api/projects/{pid}/preview/1280x720/card-99-nope.png",
            f"/api/projects/{pid}/preview/2560x1440/card-00-{photo_id}.png",
            f"/api/projects/{pid}/preview/1280x720/manifest.txt",
            f"/api/projects/{pid}/preview/1280x720/..%2F..%2Fproject.json",
            f"/api/projects/{pid}/preview/1280x720/card-00-{photo_id}.png%00",
        ):
            rr = client.request("GET", bad)
            assert rr.status == 404, (bad, rr.status, rr.text[:200])
        # Unauthenticated preview access is refused.
        assert HttpClient(port).request("GET", url0).status == 403
        # Preview files are not served from another project id / path traversal.
        assert client.request("GET", f"/api/projects/../../preview/1280x720/card-00-{photo_id}.png").status in (403, 404)

        # Editing after generation invalidates the generated state and preview.
        r = client.request("PATCH", f"/api/projects/{pid}", json_body={"title": "Changed After Generate", "timeout": {"enabled": True, "seconds": 15}})
        assert r.status == 200, r.text[:500]
        data = r.json()
        assert data["project"]["generated"] is None and data["preview"] is None
        assert client.request("GET", url0).status == 404
        # Stored project.json on disk never contains raw imported HTML.
        disk_project = (wd / "data" / "projects" / pid / "project.json").read_text()
        assert "<h1>" not in disk_project and "Self-contained test card" not in disk_project

        unexpected = [line for line in server.stderr_lines if "unexpected error" in line or "Traceback" in line]
        assert not unexpected, unexpected
    finally:
        server.stop()


# ===========================================================================
# 6. Real browser UI workflow (Playwright)
# ===========================================================================


@test
def ui_workflow_end_to_end():
    ensure_payload_template()
    wd = fresh_workdir("ui-e2e")
    drm = wd / "drm"
    conn = drm / "card0-eDP-1"
    conn.mkdir(parents=True)
    (conn / "status").write_text("connected\n")
    (conn / "modes").write_text("2560x1440\n1920x1080\n1280x720\n1024x768\n")
    (conn / "edid").write_bytes(make_edid(2560, 1440))

    site = wd / "site"
    (site / "css").mkdir(parents=True)
    (site / "assets").mkdir()
    (site / "index.html").write_text(
        "<!doctype html><html><head><title>Home UI</title><link rel='stylesheet' href='css/site.css'></head>"
        "<body><h1>Home UI</h1><img src='assets/logo.png' width='160' height='90' alt='logo'></body></html>",
        encoding="utf-8",
    )
    (site / "about.html").write_text("<!doctype html><html><head><title>About UI</title></head><body><h1>About UI</h1></body></html>", encoding="utf-8")
    (site / "css" / "site.css").write_text("html,body{margin:0;height:100%;background:#132b4d;color:#fff;font-family:sans-serif;display:grid;place-items:center}h1{font-size:56px}", encoding="utf-8")
    make_png(site / "assets" / "logo.png", (160, 90), (250, 190, 60))

    shots = wd / "shots"
    shots.mkdir()
    server = AppServer(wd, drm_root=drm)
    script = r"""
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire('/home/ammar/Projects/grub-carousel/.tools/generator/package.json');
const { chromium } = require('playwright');
const [url, siteDir, shotsDir] = process.argv.slice(2);
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const errors = [];
const page = await context.newPage();
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
const shot = async (name) => { await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(350); await page.screenshot({ path: path.join(shotsDir, name + '.png') }); };
const result = { steps: [] };
try {
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('text=Drop HTML files, a project folder, a ZIP file, or images here', { timeout: 10000 });
  if (!(await page.locator('text=Your files stay on this computer').first().isVisible())) throw new Error('privacy indicator missing');
  result.steps.push('empty-step1');

  // Folder picker upload (webkitdirectory input supports a directory path).
  await page.setInputFiles('#folder-picker', siteDir);
  await page.waitForSelector('text=Which pages should become cards?', { timeout: 30000 });
  const options = page.locator('.page-option');
  if ((await options.count()) !== 2) throw new Error('expected 2 page candidates, got ' + (await options.count()));
  // index.html is suggested/pre-checked and listed first; also check about.html.
  const firstCandidate = await options.nth(0).locator('.page-option-path').textContent();
  if (firstCandidate !== 'index.html') throw new Error('suggested entry page not listed first: ' + firstCandidate);
  if (!(await options.nth(0).locator('input[type=checkbox]').isChecked())) throw new Error('suggested entry page is not pre-checked');
  await options.nth(1).locator('input[type=checkbox]').check();
  await page.click('button:has-text("Add selected pages")');
  await page.waitForSelector('text=Cards in this carousel (2)', { timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll('.import-card .thumb-wrap img').length === 2, null, { timeout: 20000 });
  const thumbOk = await page.evaluate(() => Array.from(document.querySelectorAll('.import-card .thumb-wrap img')).every((img) => img.complete && img.naturalWidth > 0));
  if (!thumbOk) throw new Error('thumbnails did not load');
  // Edit a title inline in step 1.
  const titleInput = page.locator('.import-card input[type=text]').first();
  await titleInput.fill('Home UI Renamed');
  await titleInput.press('Tab');
  await page.waitForFunction(() => document.querySelector('.import-card input[type=text]')?.value === 'Home UI Renamed', null, { timeout: 15000 });
  await shot('step1');
  result.steps.push('imported-folder');

  await page.click('button:has-text("Continue to arrange & assign")');
  await page.waitForSelector('#step-2 h1', { timeout: 8000 });
  const selects = page.locator('.boot-select');
  if ((await selects.count()) !== 2) throw new Error('expected 2 boot selects');
  if (!(await page.locator('text=2 cards still need a boot target').isVisible())) throw new Error('missing-target notice not shown');
  // No target is assigned automatically.
  const initialValues = await selects.evaluateAll((els) => els.map((el) => el.value));
  if (initialValues.some((v) => v !== '')) throw new Error('boot target auto-assigned: ' + JSON.stringify(initialValues));
  const opts0 = await selects.nth(0).locator('option').evaluateAll((opts) => opts.map((o) => ({ value: o.value, text: o.textContent.trim() })));
  const optRestart = opts0.find((o) => o.text === 'Restart');
  const optFw = opts0.find((o) => o.text === 'UEFI Firmware Setup');
  if (!optRestart || !optFw) throw new Error('preset targets missing: ' + JSON.stringify(opts0));
  await selects.nth(0).selectOption(optRestart.value);
  await page.waitForSelector('text=1 card still needs a boot target', { timeout: 10000 });
  await page.locator('.boot-select').nth(1).selectOption(optFw.value);
  await page.waitForSelector('text=Every card has a manually selected boot target', { timeout: 10000 });

  // Custom EFI target via inline advanced panel.
  await page.locator('.boot-select').nth(1).selectOption('__custom__');
  await page.waitForSelector('.custom-target', { timeout: 8000 });
  await page.fill('.custom-target input[type=text]', '/EFI/Custom/Test.efi');
  await page.click('button:has-text("Save boot target")');
  await page.waitForSelector('.target-detail:has-text("/EFI/Custom/Test.efi")', { timeout: 10000 });
  // Switch it back to a simple system action.
  const select1b = page.locator('.boot-select').nth(1);
  await select1b.selectOption(optFw.value);
  await page.waitForSelector('text=Every card has a manually selected boot target', { timeout: 10000 });

  // Make the second card default.
  await page.locator('.default-btn').nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('.arrange-card.is-default').length === 1 && document.querySelectorAll('.arrange-card')[1].classList.contains('is-default'), null, { timeout: 10000 });
  result.defaultCard = await page.locator('.arrange-card .title-input').nth(1).inputValue();

  // Move first card down (reorder controls) and then disable timeout.
  await page.locator('.arrange-card').nth(0).locator('button[aria-label^="Move"]').nth(1).click();
  await page.waitForFunction(() => { const inputs = Array.from(document.querySelectorAll('.arrange-card .title-input')).map((i) => i.value); return inputs[0] === 'About UI' && inputs[1] === 'Home UI Renamed'; }, null, { timeout: 10000 });
  await page.locator('#timeout-enabled').uncheck();
  await page.waitForFunction(() => document.querySelector('#timeout-enabled') && !document.querySelector('#timeout-enabled').checked && document.querySelector('#timeout-seconds').disabled, null, { timeout: 10000 });
  // Advanced settings are collapsed by default and open on click.
  const advOpenBefore = await page.evaluate(() => document.querySelector('details.advanced').open);
  if (advOpenBefore) throw new Error('advanced settings should be collapsed by default');
  await shot('step2');
  result.steps.push('arranged');

  await page.click('#step-2 .step-actions .btn-primary');
  await page.waitForSelector('#step-3 h1', { timeout: 10000 });
  await page.waitForSelector('text=Primary display: 2560 × 1440', { timeout: 15000 });
  if (!(await page.locator('text=Compatible fallback sizes will also be generated:').isVisible())) throw new Error('fallback line missing');
  if (!(await page.locator('text=1920 × 1080').first().isVisible())) throw new Error('fallback chip missing');
  if (!(await page.locator('text=Detected from the display EDID').isVisible())) throw new Error('EDID source line missing');
  await page.waitForFunction(() => document.querySelector('#generate-btn') && !document.querySelector('#generate-btn').disabled, null, { timeout: 15000 });
  await shot('step3-before');
  result.steps.push('profiles-shown');

  await page.click('#generate-btn');
  await page.waitForSelector('text=All cards generated and validated', { timeout: 90000 });
  await page.waitForFunction(() => { const img = document.querySelector('.preview-stage img'); return img && img.complete && img.naturalWidth > 0; }, null, { timeout: 15000 });
  const firstMeta = await page.locator('.preview-caption .cap-meta').textContent();
  const firstTitle = await page.locator('.preview-caption .cap-title').textContent();
  if (!/Card 1 of 2/.test(firstMeta)) throw new Error('unexpected preview meta: ' + firstMeta);
  if (!/About UI/.test(firstTitle)) throw new Error('default card should be first? ' + firstTitle);
  await page.click('.preview-nav.next');
  await page.waitForFunction(() => /Card 2 of 2/.test(document.querySelector('.preview-caption .cap-meta')?.textContent || '') && document.querySelector('.preview-stage img')?.complete && document.querySelector('.preview-stage img').naturalWidth === 2560, null, { timeout: 10000 });
  await page.click('.preview-nav.prev');
  await page.waitForFunction(() => /Card 1 of 2/.test(document.querySelector('.preview-caption .cap-meta')?.textContent || '') && document.querySelector('.preview-stage img')?.complete && document.querySelector('.preview-stage img').naturalWidth === 2560, null, { timeout: 10000 });
  // Switch display profile.
  await page.locator('.profile-tab', { hasText: '1920 × 1080' }).click();
  await page.waitForFunction(() => /1920 × 1080/.test(document.querySelector('.preview-caption .cap-meta')?.textContent || ''), null, { timeout: 8000 });
  await page.waitForFunction(() => { const img = document.querySelector('.preview-stage img'); return img && img.complete && img.naturalWidth === 1920; }, null, { timeout: 10000 });
  // Keyboard navigation also only changes cards.
  await page.locator('.preview-stage').click({ position: { x: 10, y: 10 } });
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => /Card 2 of 2/.test(document.querySelector('.preview-caption .cap-meta')?.textContent || ''), null, { timeout: 8000 });
  await shot('step3-done');
  result.steps.push('generated-previewed');

  await page.click('#to-ready-btn');
  await page.waitForSelector('text=Your carousel payload is ready', { timeout: 10000 });
  const commands = await page.locator('.command-card .command-block code').allTextContents();
  if (!/^sudo grub-carousel try carousel-[0-9a-f]{8}$/.test(commands[0] || '')) throw new Error('bad try command: ' + commands[0]);
  if (!/^sudo grub-carousel install carousel-[0-9a-f]{8}$/.test(commands[1] || '')) throw new Error('bad install command: ' + commands[1]);
  if (commands[0].split(' ').pop() !== commands[1].split(' ').pop()) throw new Error('command project ids differ');
  const bodyText = await page.locator('#step-4').innerText();
  for (const needle of ['sudo grub-carousel status', 'sudo grub-carousel uninstall', 'systemctl reboot', 'BitLocker recovery key', 'Secure Boot', 'Esc always gets you back', 'Neither command reboots automatically']) {
    if (!bodyText.includes(needle)) throw new Error('missing step-4 text: ' + needle);
  }
  if (!(await page.locator('.command-card.command-try').isVisible()) || !(await page.locator('.command-card.command-install').isVisible())) throw new Error('command panels missing');
  // Copy button feedback.
  await page.locator('.command-try .copy-btn').click();
  await page.waitForFunction(() => document.querySelector('.command-try .copy-btn .copy-label')?.textContent === 'Copied!', null, { timeout: 5000 });
  await shot('step4');
  result.commands = commands;
  result.steps.push('ready');
  result.errors = errors;
  if (errors.length) throw new Error('browser errors: ' + JSON.stringify(errors));
  console.log(JSON.stringify(result));
} catch (e) {
  await page.screenshot({ path: path.join(shotsDir, 'failure.png') }).catch(() => {});
  console.log(JSON.stringify({ ok: false, error: String(e && e.stack ? e.stack : e), errors, steps: result.steps }));
  process.exitCode = 1;
} finally {
  await browser.close();
}
"""
    try:
        res = run_node_json(wd, script, [server.url, site, shots], timeout=180)
        assert res.get("steps") == ["empty-step1", "imported-folder", "arranged", "profiles-shown", "generated-previewed", "ready"], res
        assert res["defaultCard"] == "About UI"
        assert res["commands"][0].endswith(res["commands"][1].split(" ")[-1])
        assert res["errors"] == []
        # Verify the project stored by the UI flow really has the generated payload.
        projects = list((wd / "data" / "projects").iterdir())
        assert len(projects) == 1
        pdir = projects[0]
        proj = json.loads((pdir / "project.json").read_text())
        assert len(proj["cards"]) == 2 and proj["generated"] and proj["timeout"] == {"enabled": False, "seconds": 10}
        assert proj["defaultCardId"] == proj["cards"][0]["id"]  # About UI moved to front and made default
        assert proj["profiles"]["items"] == [[2560, 1440], [1920, 1080], [1280, 720], [1024, 768]]
        assert [c["bootTarget"].get("label") for c in proj["cards"]] == ["UEFI Firmware Setup", "Restart"], [c["bootTarget"] for c in proj["cards"]]
        assert (pdir / "payload" / "GRUBX64.EFI").read_bytes() == (PAYLOAD_TEMPLATE / "GRUBX64.EFI").read_bytes()
        assert sorted(p.name for p in (pdir / "payload" / "bundle").iterdir() if p.is_dir()) == ["1024x768", "1280x720", "1920x1080", "2560x1440"]
        assert not [l for l in server.stderr_lines if "unexpected error" in l], server.stderr_lines
    finally:
        server.stop()


# ===========================================================================
# Installer test harness (mocked efibootmgr/sbctl/lsblk/id; fake ESP dir)
# ===========================================================================

MOCK_EFIBOOTMGR = r'''#!PYTHON
import json, os, re, sys
STATE = "__STATE__"
LOG = "__LOG__"
WD = "__WD__"
def load():
    if os.path.exists(STATE):
        return json.load(open(STATE))
    return {"order": [], "entries": {}, "next": None}
def save(s):
    json.dump(s, open(STATE, "w"))
args = sys.argv[1:]
with open(LOG, "a") as lf:
    lf.write("efibootmgr " + " ".join(args) + "\n")
def opt(names, default=None):
    for n in names:
        if n in args:
            return args[args.index(n) + 1]
    return default
s = load()
if not args:
    print("BootCurrent: 0002")
    print("Timeout: 1 seconds")
    if s.get("next"):
        print("BootNext: " + s["next"])
    print("BootOrder: " + ",".join(s["order"]))
    for k in sorted(s["entries"]):
        print(f'Boot{k}* {s["entries"][k]}\tHD(5,GPT,abc,0x1,0x2)/\\EFI\\test.efi')
    sys.exit(0)
if "-c" in args:
    if os.path.exists(os.path.join(WD, "fail_create")):
        print("mock efibootmgr: create failed", file=sys.stderr)
        sys.exit(1)
    label = opt(["-L", "--label"], "Linux")
    ids = [int(k, 16) for k in list(s["entries"]) + list(s["order"])]
    new_id = f"{(max(ids) + 1) if ids else 0:04X}"
    s["entries"][new_id] = label
    s["order"].insert(0, new_id)
    save(s)
elif "-b" in args and "-B" in args:
    if os.path.exists(os.path.join(WD, "fail_delete")):
        print("mock efibootmgr: delete failed", file=sys.stderr)
        sys.exit(1)
    bid = opt(["-b", "--bootnum"]).upper()
    s["entries"].pop(bid, None)
    s["order"] = [x for x in s["order"] if x != bid]
    if s.get("next") == bid:
        s["next"] = None
    save(s)
elif "-o" in args:
    if os.path.exists(os.path.join(WD, "fail_order")):
        print("mock efibootmgr: set order failed", file=sys.stderr)
        sys.exit(1)
    s["order"] = [x.upper() for x in opt(["-o", "--bootorder"]).split(",") if x]
    save(s)
elif "-n" in args:
    if os.path.exists(os.path.join(WD, "fail_next")):
        print("mock efibootmgr: set next failed", file=sys.stderr)
        sys.exit(1)
    s["next"] = opt(["-n", "--bootnext"]).upper()
    save(s)
elif "-N" in args:
    s["next"] = None
    save(s)
else:
    print("unhandled efibootmgr args: " + " ".join(args), file=sys.stderr)
    sys.exit(2)
'''

MOCK_SBCTL = r'''#!/usr/bin/env bash
echo "sbctl $*" >> "__LOG__"
if [ "$1" = "sign" ]; then
  if [ -f "__WD__/fail_sign" ]; then
    echo "mock sbctl: signing failed" >&2
    exit 1
  fi
  last="${!#}"
  printf 'MOCK-SIGNED' >> "$last"
fi
exit 0
'''


class InstallerHarness:
    def __init__(self, wd: Path, *, initial_order=None, initial_entries=None, next_id=None, projects_dir: Path | None = None):
        import shutil as _shutil

        if wd.exists():
            _shutil.rmtree(wd)
        wd.mkdir(parents=True)
        self.wd = wd
        self.mockbin = wd / "mockbin"
        self.mockbin.mkdir()
        self.log_path = wd / "mock.log"
        self.log_path.write_text("")
        self.state_path = wd / "state.json"
        self.fake_esp = wd / "fake-esp"
        (self.fake_esp / "EFI" / "Other").mkdir(parents=True)
        (self.fake_esp / "EFI" / "Other" / "keep.txt").write_text("do not touch\n")
        self.fake_dev = wd / "fake-dev"
        self.fake_dev.write_text("")
        self.efivars = wd / "efivars"
        self.efivars.mkdir()
        self.keydir = wd / "sbkeys"
        self.keydir.mkdir()
        (wd / "home").mkdir()
        (wd / "xdg").mkdir()
        self.projects = Path(projects_dir) if projects_dir else (wd / "projects")
        self.projects.mkdir(parents=True, exist_ok=True)

        order = initial_order if initial_order is not None else ["0002", "0003", "0004", "0001", "0005", "0006"]
        entries = initial_entries if initial_entries is not None else {
            "0007": "Arch Linux Secure Boot",
            "0002": "ArchBackup",
            "0003": "UEFI OS",
            "0004": "Windows Boot Manager",
            "0001": "UEFI:CD/DVD Drive",
            "0005": "UEFI:Removable Device",
            "0006": "UEFI:Network Device",
        }
        self.write_state(order=order, entries=entries, next=next_id)
        self._write_mocks()

    def _write_mocks(self):
        import sys as _sys

        py = _sys.executable
        efiboot = (
            MOCK_EFIBOOTMGR.replace("PYTHON", py)
            .replace("__STATE__", str(self.state_path))
            .replace("__LOG__", str(self.log_path))
            .replace("__WD__", str(self.wd))
        )
        (self.mockbin / "efibootmgr").write_text(efiboot)
        (self.mockbin / "efibootmgr").chmod(0o755)
        sbctl = MOCK_SBCTL.replace("__LOG__", str(self.log_path)).replace("__WD__", str(self.wd))
        (self.mockbin / "sbctl").write_text(sbctl)
        (self.mockbin / "sbctl").chmod(0o755)
        (self.mockbin / "id").write_text(
            "#!/usr/bin/env bash\n"
            'if [ "${1:-}" = "-u" ]; then echo 0; else exec /usr/bin/id "$@"; fi\n'
        )
        (self.mockbin / "id").chmod(0o755)
        (self.mockbin / "lsblk").write_text(
            "#!/usr/bin/env bash\n"
            'case "$*" in\n'
            "  *PKNAME*) echo sda ;;\n"
            "  *PARTN*) echo 5 ;;\n"
            "  *) exit 1 ;;\n"
            "esac\n"
        )
        (self.mockbin / "lsblk").chmod(0o755)

    def write_state(self, **changes):
        state = json.loads(self.state_path.read_text()) if self.state_path.exists() else {}
        state.update(changes)
        self.state_path.write_text(json.dumps(state))
        return state

    def state(self) -> dict:
        return json.loads(self.state_path.read_text())

    def enable_secure_boot(self):
        (self.efivars / "SecureBoot-8be4df61-93ca-11d2-aa0d-00e098032b8c").write_bytes(b"\x06\x00\x00\x00\x01")

    def disable_secure_boot(self):
        for f in self.efivars.glob("SecureBoot-*"):
            f.unlink()

    def add_keys(self):
        (self.keydir / "db.key").write_text("dummy-key")
        (self.keydir / "db.pem").write_text("dummy-cert")

    def remove_keys(self):
        for f in self.keydir.iterdir():
            f.unlink()

    def set_fail(self, name: str, enabled: bool = True):
        p = self.wd / f"fail_{name}"
        if enabled:
            p.write_text("fail")
        elif p.exists():
            p.unlink()

    def marker(self) -> int:
        return len(self.log_path.read_text().splitlines())

    def log_since(self, marker: int) -> list[str]:
        lines = self.log_path.read_text().splitlines()
        return lines[marker:]

    def run(self, args, *, extra_env=None, timeout=90):
        env = os.environ.copy()
        env["PATH"] = f"{self.mockbin}:{env.get('PATH', '')}"
        env["CAROUSEL_PROJECTS_DIR"] = str(self.projects)
        env["CAROUSEL_EFIVARS_DIR"] = str(self.efivars)
        env["CAROUSEL_SBCTL_KEY_DIR"] = str(self.keydir)
        env["HOME"] = str(self.wd / "home")
        env["XDG_DATA_HOME"] = str(self.wd / "xdg")
        env["GRUB_CAROUSEL_DATA_DIR"] = str(self.wd / "data")
        env.pop("CAROUSEL_ESP_MOUNT", None)
        env.pop("CAROUSEL_ESP_DEV", None)
        env.pop("CAROUSEL_ESP_SEARCH_ROOTS", None)
        if extra_env:
            env.update({k: str(v) for k, v in extra_env.items()})
        return subprocess.run(
            [str(INSTALL_SCRIPT), *args],
            cwd=str(ROOT), env=env, text=True, capture_output=True, timeout=timeout,
        )

    def device_args(self) -> list[str]:
        return ["--esp-mount", str(self.fake_esp), "--esp-dev", str(self.fake_dev)]

    def target_dir(self) -> Path:
        return self.fake_esp / "EFI" / "Carousel"

    def leftovers(self) -> list[str]:
        out = []
        for name in ("Carousel.new", "Carousel.old", "Carousel.journal"):
            if (self.fake_esp / "EFI" / name).exists():
                out.append(name)
        return out

    def carousel_ids(self) -> list[str]:
        st = self.state()
        return [k for k, v in st["entries"].items() if v == "GRUB Carousel"]


def combined(res) -> str:
    return f"{res.stdout}\n{res.stderr}"


def last_nonempty_line(text: str) -> str:
    lines = [l for l in text.splitlines() if l.strip()]
    return lines[-1].strip() if lines else ""


def assert_no_mutation_reads_only(new_log: list[str], where: str):
    for line in new_log:
        if line.startswith("sbctl"):
            raise AssertionError(f"{where}: unexpected sbctl call: {line}")
        if line.startswith("efibootmgr"):
            args = line.split()[1:]
            for flag in ("-c", "-o", "-n", "-N", "-B"):
                if flag in args:
                    raise AssertionError(f"{where}: unexpected efibootmgr mutation: {line}")


@test
def installer_try_and_bootnext_semantics():
    ensure_payload_template()
    wd = fresh_workdir("installer-try")
    h = InstallerHarness(wd)
    pdir = compile_fixture_project(wd, "carousel-mock", pages=[("home", "Home", "restart", None)])
    h.add_keys()
    payload_files_before = {p.name: sha256_file(p) for p in (pdir / "payload").iterdir() if p.is_file()}

    # Unknown project id fails before any modification.
    marker = h.marker()
    r = h.run(["try", "carousel-missing", *h.device_args()])
    assert r.returncode != 0 and "was not found" in combined(r), combined(r)
    assert not h.target_dir().exists() and h.leftovers() == []
    assert_no_mutation_reads_only(h.log_since(marker), "missing project")

    # try: install/update, create non-default entry, set BootNext, keep default.
    r = h.run(["try", "carousel-mock", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    assert last_nonempty_line(r.stdout) == "systemctl reboot", out
    assert "installed payload at" in out and "signed with sbctl" in out and "BootNext is set to Boot0008" in out, out
    assert "previous default boot entry is unchanged" in out, out
    target = h.target_dir()
    assert (target / "GRUBX64.EFI").read_bytes().endswith(b"MOCK-SIGNED")
    assert (target / "grub.cfg").read_bytes() == (pdir / "payload" / "grub.cfg").read_bytes()
    assert (target / "original.cfg").read_bytes() == (pdir / "payload" / "original.cfg").read_bytes()
    assert (h.fake_esp / "EFI" / "Other" / "keep.txt").read_text() == "do not touch\n"
    assert h.leftovers() == [], h.leftovers()
    st = h.state()
    assert st["entries"]["0008"] == "GRUB Carousel"
    assert st["order"] == ["0002", "0003", "0004", "0001", "0005", "0006", "0008"], st["order"]
    assert st["next"] == "0008" and st["order"][0] == "0002", st
    assert h.carousel_ids() == ["0008"]
    log = h.log_path.read_text()
    assert f"sbctl sign -s {target}/GRUBX64.EFI" in log, log
    # Payload file set matches the compiled project (plus the mock signature suffix).
    for name, digest in payload_files_before.items():
        if name == "GRUBX64.EFI":
            continue
        assert sha256_file(target / name) == digest, name

    # An unrelated armed BootNext stops try before ANY change.
    h.write_state(next="0003")
    before_state = h.state()
    before_efi = (target / "GRUBX64.EFI").read_bytes()
    before_mtime = (target / "GRUBX64.EFI").stat().st_mtime_ns
    marker = h.marker()
    r = h.run(["try", "carousel-mock", *h.device_args()])
    out = combined(r)
    assert r.returncode != 0 and "BootNext is already armed to Boot0003" in out and "Nothing was changed" in out, out
    assert h.state() == before_state, "state changed despite BootNext conflict"
    assert (target / "GRUBX64.EFI").read_bytes() == before_efi
    assert (target / "GRUBX64.EFI").stat().st_mtime_ns == before_mtime
    assert h.leftovers() == []
    assert_no_mutation_reads_only(h.log_since(marker), "BootNext conflict")

    # If BootNext already points to our own entry, re-running try refreshes the
    # entry and BootNext target in place (no duplicates).
    h.write_state(next="0008")
    marker = h.marker()
    r = h.run(["try", "carousel-mock", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    assert last_nonempty_line(r.stdout) == "systemctl reboot", out
    st = h.state()
    assert h.carousel_ids() == ["0009"], st
    assert st["entries"]["0009"] == "GRUB Carousel" and "0008" not in st["entries"]
    assert st["order"] == ["0002", "0003", "0004", "0001", "0005", "0006", "0009"], st["order"]
    assert st["next"] == "0009", st
    assert "0008" not in st["order"]
    log2 = h.log_since(marker)
    assert any("sbctl sign -s" in l for l in log2), log2
    assert any(" -b 0008 -B" in l for l in log2), log2
    assert h.leftovers() == []
    assert (target / "GRUBX64.EFI").read_bytes().count(b"MOCK-SIGNED") == 1, "payload signed twice?"


@test
def installer_install_and_uninstall_preserves_unrelated():
    ensure_payload_template()
    wd = fresh_workdir("installer-install")
    h = InstallerHarness(wd, next_id="0003")
    compile_fixture_project(wd, "carousel-mock", pages=[("home", "Home", "restart", None), ("two", "Two", "shutdown", None)])
    h.add_keys()

    # install puts Carousel FIRST, keeps others' relative order; unrelated
    # BootNext stays untouched.
    r = h.run(["install", "carousel-mock", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    assert last_nonempty_line(r.stdout) == "systemctl reboot", out
    assert "BootOrder set with 'GRUB Carousel' FIRST" in out or "FIRST (default boot entry)" in out, out
    st = h.state()
    assert h.carousel_ids() == ["0008"], st
    assert st["order"] == ["0008", "0002", "0003", "0004", "0001", "0005", "0006"], st["order"]
    assert st["next"] == "0003", f"unrelated BootNext was modified: {st}"
    assert (h.target_dir() / "GRUBX64.EFI").read_bytes().endswith(b"MOCK-SIGNED")

    # status reports everything clearly.
    r = h.run(["status", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    for needle in (
        "Secure Boot: disabled or not exposed",
        "Secure Boot signing: available",
        "payload: present",
        "UEFI entry 'GRUB Carousel': Boot0008",
        "BootOrder: 'GRUB Carousel' is FIRST (default boot entry)",
        "BootNext: Boot0003 (another boot entry)",
    ):
        assert needle in out, (needle, out)

    # Re-running install with BootNext pointing to our own old entry retargets
    # BootNext to the refreshed entry (never leaves a dangling BootNext).
    h.write_state(next="0008")
    r = h.run(["install", "carousel-mock", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    st = h.state()
    assert h.carousel_ids() == ["0009"], st
    assert st["order"] == ["0009", "0002", "0003", "0004", "0001", "0005", "0006"], st["order"]
    assert st["next"] == "0009", st

    # Later unrelated BootOrder changes (and another tool's new entry) must
    # survive uninstall in their relative order; owned BootNext is cleared.
    st = h.state()
    st["entries"]["000A"] = "New Tool"
    st["order"] = ["0007", "0002", "0009", "000A", "0004"]
    st["next"] = "0009"
    h.write_state(**st)
    marker = h.marker()
    r = h.run(["uninstall", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    assert "cleared BootNext" in out and "removed UEFI boot entry Boot0009" in out and "preserved" in out, out
    st = h.state()
    assert h.carousel_ids() == [], st
    assert st["order"] == ["0007", "0002", "000A", "0004"], st["order"]
    assert st["entries"].get("000A") == "New Tool" and st["entries"].get("0007") == "Arch Linux Secure Boot"
    assert st["next"] is None
    assert not h.target_dir().exists()
    assert (h.fake_esp / "EFI" / "Other" / "keep.txt").is_file()
    assert h.leftovers() == []
    log = h.log_since(marker)
    assert any(f"sbctl remove-file {h.target_dir()}/GRUBX64.EFI" in l for l in log), log

    # Unrelated BootNext survives uninstall; no "cleared BootNext" claim.
    h.write_state(next=None)
    r = h.run(["install", "carousel-mock", *h.device_args()])
    assert r.returncode == 0, combined(r)
    st = h.state()
    new_id = h.carousel_ids()[0]
    assert st["next"] is None
    h.write_state(next="0003")
    r = h.run(["uninstall", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    assert "cleared BootNext" not in out, out
    st = h.state()
    assert h.carousel_ids() == [] and st["next"] == "0003", st
    assert "000A" in st["order"] and new_id not in st["order"]
    assert not h.target_dir().exists() and h.leftovers() == []

    # Uninstall on a clean system is a harmless no-op.
    r = h.run(["uninstall", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    assert "no 'GRUB Carousel' UEFI boot entries were present" in out and "already absent" in out, out


@test
def installer_secure_boot_preflight_and_rollback():
    ensure_payload_template()
    wd = fresh_workdir("installer-sb-rollback")
    pdir = compile_fixture_project(wd / "fixture", "carousel-mock", pages=[("home", "Home", "restart", None)])
    payload = pdir / "payload"

    # A) Secure Boot enabled, no supported signer -> stop before any change.
    projdirs = wd / "fixture" / "projects"
    h = InstallerHarness(wd / "a", projects_dir=projdirs)
    h.enable_secure_boot()
    marker = h.marker()
    before = h.state()
    r = h.run(["try", "carousel-mock", *h.device_args()])
    out = combined(r)
    assert r.returncode != 0, out
    assert "Secure Boot is enabled but supported signing is unavailable" in out, out
    assert "Nothing was changed" in out and "will not disable Secure Boot" in out, out
    assert h.state() == before, "firmware state changed on Secure Boot preflight failure"
    assert not h.target_dir().exists() and h.leftovers() == []
    assert_no_mutation_reads_only(h.log_since(marker), "SB preflight")

    # B) Secure Boot enabled with keys -> signs and succeeds.
    h.add_keys()
    r = h.run(["try", "carousel-mock", *h.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    assert "signed with sbctl (db key)" in out, out
    assert (h.target_dir() / "GRUBX64.EFI").read_bytes().endswith(b"MOCK-SIGNED")
    st = h.state()
    assert h.carousel_ids() == ["0008"] and st["next"] == "0008" and st["order"][-1] == "0008", st
    r = h.run(["uninstall", *h.device_args()])
    assert r.returncode == 0, combined(r)
    assert not h.target_dir().exists()

    # C) Signing fails with Secure Boot enabled and no previous payload:
    #    rollback removes the new payload, entry and BootNext state.
    h2 = InstallerHarness(wd / "c", projects_dir=projdirs)
    h2.enable_secure_boot()
    h2.add_keys()
    h2.set_fail("sign")
    before = h2.state()
    marker = h2.marker()
    r = h2.run(["try", "carousel-mock", *h2.device_args()])
    out = combined(r)
    assert r.returncode != 0, out
    assert "signing GRUBX64.EFI failed" in out and "rollback complete" in out, out
    assert h2.state() == before, f"state not rolled back: {h2.state()}"
    assert not h2.target_dir().exists() and h2.leftovers() == [], h2.leftovers()
    assert any("sbctl sign -s" in l for l in h2.log_since(marker)), h2.log_since(marker)
    assert (h2.fake_esp / "EFI" / "Other" / "keep.txt").is_file()

    # D) Sign failure with a previous payload restores the previous payload and
    #    leaves firmware entries untouched.
    h3 = InstallerHarness(wd / "d", projects_dir=projdirs)
    r = h3.run(["install", "carousel-mock", *h3.device_args()])
    assert r.returncode == 0, combined(r)
    prev_state = h3.state()
    prev_efi = (h3.target_dir() / "GRUBX64.EFI").read_bytes()
    prev_files = {p.relative_to(h3.target_dir()): p.read_bytes() for p in h3.target_dir().rglob("*") if p.is_file()}
    h3.enable_secure_boot()
    h3.add_keys()
    h3.set_fail("sign")
    marker = h3.marker()
    r = h3.run(["try", "carousel-mock", *h3.device_args()])
    out = combined(r)
    assert r.returncode != 0 and "rollback complete" in out and "restored previous payload" in out, out
    assert h3.state() == prev_state, (h3.state(), prev_state)
    assert h3.leftovers() == []
    after_files = {p.relative_to(h3.target_dir()): p.read_bytes() for p in h3.target_dir().rglob("*") if p.is_file()}
    assert after_files == prev_files, "previous payload was not restored byte-for-byte"
    assert (h3.target_dir() / "GRUBX64.EFI").read_bytes() == prev_efi

    # E) Failure setting BootOrder rolls back payload, new entry and BootNext.
    h4 = InstallerHarness(wd / "e", projects_dir=projdirs)
    h4.set_fail("order")
    before = h4.state()
    marker = h4.marker()
    r = h4.run(["try", "carousel-mock", *h4.device_args()])
    out = combined(r)
    assert r.returncode != 0, out
    assert "failed to set BootOrder" in out and "rollback complete" in out, out
    assert h4.state() == before, f"state not rolled back: {h4.state()}"
    assert not h4.target_dir().exists() and h4.leftovers() == [], h4.leftovers()
    log4 = h4.log_since(marker)
    assert any(" -c " in f" {l} " for l in log4 if l.startswith("efibootmgr")), log4
    assert any(" -b 0008 -B" in l for l in log4), log4

    # F) Failure creating the boot entry rolls back files with no leftovers.
    h5 = InstallerHarness(wd / "f", projects_dir=projdirs)
    h5.set_fail("create")
    before = h5.state()
    r = h5.run(["try", "carousel-mock", *h5.device_args()])
    out = combined(r)
    assert r.returncode != 0 and "failed to create" in out and "rollback complete" in out, out
    assert h5.state() == before and not h5.target_dir().exists() and h5.leftovers() == [], (h5.state(), h5.leftovers())

    # G) BootOrder failure during a refresh preserves the old payload and entry.
    h3.set_fail("sign", False)
    h3.disable_secure_boot()
    h3.remove_keys()
    h3.set_fail("order")
    prev_state = h3.state()
    prev_files = {p.relative_to(h3.target_dir()): p.read_bytes() for p in h3.target_dir().rglob("*") if p.is_file()}
    r = h3.run(["try", "carousel-mock", *h3.device_args()])
    out = combined(r)
    assert r.returncode != 0 and "rollback complete" in out, out
    assert h3.state() == prev_state, (h3.state(), prev_state)
    after_files = {p.relative_to(h3.target_dir()): p.read_bytes() for p in h3.target_dir().rglob("*") if p.is_file()}
    assert after_files == prev_files and h3.leftovers() == [], "refresh rollback did not restore previous payload"
    assert h3.carousel_ids() == ["0008"], h3.state()


@test
def installer_esp_detection_checksums_and_recovery():
    ensure_payload_template()
    wd = fresh_workdir("installer-misc")
    pdir = compile_fixture_project(wd / "fixture", "carousel-mock", pages=[("home", "Home", "restart", None)])

    # Auto-detection through candidate search roots (mimics /efi or /boot/efi
    # without needing a real mount) and without --esp-mount.
    projdirs = wd / "fixture" / "projects"
    h = InstallerHarness(wd / "auto", projects_dir=projdirs)
    env = {"CAROUSEL_ESP_SEARCH_ROOTS": str(h.fake_esp)}
    r = h.run(["try", "carousel-mock", "--esp-dev", str(h.fake_dev)], extra_env=env)
    out = combined(r)
    assert r.returncode == 0, out
    assert h.carousel_ids() == ["0008"] and (h.target_dir() / "GRUBX64.EFI").is_file(), out
    assert h.state()["next"] == "0008"
    r = h.run(["status", "--esp-dev", str(h.fake_dev)], extra_env=env)
    out = combined(r)
    assert r.returncode == 0 and "ESP: " in out and "payload: present" in out, out
    assert "UEFI entry 'GRUB Carousel': Boot0008" in out, out

    # --payload DIR bypasses project lookup and still validates checksums.
    h2 = InstallerHarness(wd / "direct", projects_dir=projdirs)
    r = h2.run(["install", "--payload", str(pdir / "payload"), *h2.device_args()])
    assert r.returncode == 0, combined(r)
    assert h2.carousel_ids() == ["0008"] and h2.state()["order"][0] == "0008"

    # Project mismatch is refused.
    import shutil as _shutil

    _shutil.copytree(pdir, h.projects / "carousel-copy")
    marker = h.marker()
    before = h.state()
    r = h.run(["install", "carousel-copy", *h.device_args()])
    out = combined(r)
    assert r.returncode != 0 and "belongs to project 'carousel-mock', not 'carousel-copy'" in out, out
    assert h.state() == before
    assert_no_mutation_reads_only(h.log_since(marker), "project mismatch")

    # Tampered payload checksum is refused before any system change.
    tampered = h.projects / "carousel-tampered"
    _shutil.copytree(pdir, tampered)
    info = json.loads((tampered / "payload" / "build-info.json").read_text())
    info["projectId"] = "carousel-tampered"
    (tampered / "payload" / "build-info.json").write_text(json.dumps(info, indent=2))
    with open(tampered / "payload" / "GRUBX64.EFI", "ab") as f:
        f.write(b"tamper")
    marker = h.marker()
    before = h.state()
    r = h.run(["install", "carousel-tampered", *h.device_args()])
    out = combined(r)
    assert r.returncode != 0 and "does not match build-info.json" in out, out
    assert h.state() == before
    assert_no_mutation_reads_only(h.log_since(marker), "tampered payload")

    # Incomplete payload directory is rejected cleanly.
    broken = h.projects / "carousel-broken"
    _shutil.copytree(pdir, broken)
    (broken / "payload" / "original.cfg").unlink()
    r = h.run(["try", "carousel-broken", *h.device_args()])
    out = combined(r)
    assert r.returncode != 0 and "payload is incomplete: missing" in out, out

    # Journal recovery: an interrupted try left a new payload, a backup, a
    # stale entry and journal. The next modifying command recovers first.
    h3 = InstallerHarness(wd / "recover", projects_dir=projdirs)
    st = h3.state()
    st["entries"]["0008"] = "GRUB Carousel"
    st["order"] = ["0008", "0002", "0003"]
    st["next"] = "0008"
    h3.write_state(**st)
    t = h3.target_dir()
    t.mkdir(parents=True)
    (t / "GRUBX64.EFI").write_text("NEW-PAYLOAD")
    old = h3.fake_esp / "EFI" / "Carousel.old"
    old.mkdir()
    (old / "GRUBX64.EFI").write_text("OLD-PAYLOAD")
    new = h3.fake_esp / "EFI" / "Carousel.new"
    new.mkdir()
    (new / "partial.txt").write_text("partial staging")
    journal = h3.fake_esp / "EFI" / "Carousel.journal"
    journal.write_text(
        "TXN_ACTION='try'\n"
        "TXN_ORIG_ORDER='0002,0003'\n"
        "TXN_ORIG_NEXT=''\n"
        "TXN_OLD_IDS=''\n"
        "TXN_HAD_OLD='1'\n"
        "TXN_NEW_ID='0008'\n"
        "TXN_PLACED_NEW='1'\n"
        "TXN_SIGNED_NEW='0'\n"
        "TXN_BOOTNEXT_TOUCHED='1'\n"
    )
    # status reports the journal without modifying anything.
    before_state = h3.state()
    r = h3.run(["status", *h3.device_args()])
    out = combined(r)
    assert r.returncode == 0 and "transaction journal: PRESENT" in out, out
    assert h3.state() == before_state and (t / "GRUBX64.EFI").read_text() == "NEW-PAYLOAD" and journal.exists()

    r = h3.run(["uninstall", *h3.device_args()])
    out = combined(r)
    assert r.returncode == 0, out
    for needle in ("found an incomplete previous transaction; recovering", "restored previous payload from backup", "previous transaction recovered"):
        assert needle in out, (needle, out)
    st = h3.state()
    assert h3.carousel_ids() == [] and "0008" not in st["entries"], st
    assert st["order"] == ["0002", "0003"], st["order"]
    assert st["next"] is None, st
    assert not t.exists() and not old.exists() and not new.exists() and not journal.exists(), h3.leftovers()
    assert (h3.fake_esp / "EFI" / "Other" / "keep.txt").is_file()


# ===========================================================================
# 7. QEMU / OVMF: generated payload, dynamic modes, fallback, chainload
# ===========================================================================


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


def qemu_wait_image(q, expected_path: Path, *, timeout: float = 20.0, name: str = "match"):
    with Image.open(expected_path) as im:
        expected = im.convert("RGB").copy()
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        if not q.alive():
            raise AssertionError(
                f"QEMU exited while waiting for {expected_path.name}; serial tail:\n{q.serial_text()[-1500:]}"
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
            return shot, frac
        time.sleep(0.15)
    raise AssertionError(f"timed out waiting for {expected_path.name}; last={last}; serial tail:\n{q.serial_text()[-1200:]}")


def stage_qemu_payload(stage: Path, payload_dir: Path):
    stage_common(stage)
    shutil.copytree(payload_dir, stage / "EFI" / "Carousel", dirs_exist_ok=True)
    shutil.copy2(payload_dir / "GRUBX64.EFI", stage / "EFI" / "BOOT" / "BOOTX64.EFI")


@test
def qemu_generated_project_modes_and_chainload():
    ensure_payload_template()
    ensure_qemu_artifacts()
    wd = fresh_workdir("qemu-generated")

    # --- Fixture A: native 1024x768 first, generated target entry chainloads
    # a real signed-ready EFI test application from the ESP.
    proj_a = wd / "proj-a"
    src_a = proj_a / "sources"
    src_a.mkdir(parents=True)
    (src_a / "alpha.html").write_text(simple_html("Alpha", style="h1{color:#ffd166}"), encoding="utf-8")
    (src_a / "beta.html").write_text(simple_html("Beta", style="h1{color:#8be9fd}"), encoding="utf-8")
    cards_a = [
        {"id": "alpha", "sourceType": "html", "source": "alpha.html", "title": "Alpha", "bootTarget": {"kind": "restart"}, "image": None},
        {"id": "beta", "sourceType": "html", "source": "beta.html", "title": "Beta", "bootTarget": {"kind": "efi", "category": "custom", "label": "Test App", "efiPath": "/EFI/Test/testapp.efi", "fsUuid": None}, "image": None},
    ]
    project_a = make_project("qemu-a", cards=cards_a, items=[[1024, 768], [1920, 1080]], default_id="alpha")
    res_a = compile_project_result(wd / "compile-a", project_a, proj_a, source_root=src_a, out_dir=wd / "payload-a")
    assert res_a["ok"] is True, res_a
    payload_a = wd / "payload-a"
    assert 'carousel --bundle /EFI/Carousel/bundle --modes "1024x768,1920x1080"' in (payload_a / "grub.cfg").read_text()

    stage_a = wd / "stage-a"
    stage_qemu_payload(stage_a, payload_a)
    esp_a = wd / "a.img"
    make_esp(esp_a, stage_a)
    qa = Qemu(esp_a, wd)
    try:
        qa.start()
        shot, frac = qemu_wait_image(qa, payload_a / "bundle" / "1024x768" / "card-00-alpha.png", timeout=45, name="a-alpha")
        assert shot.size == (1024, 768) and frac == 1.0, (shot.size, frac)
        qa.sendkey("right")
        shot, frac = qemu_wait_image(qa, payload_a / "bundle" / "1024x768" / "card-01-beta.png", timeout=20, name="a-beta")
        assert shot.size == (1024, 768) and frac == 1.0, (shot.size, frac)
        # Enter executes the generated 'card-1-target' fallback entry from the
        # text menu context: search --file + chainloader + runtime boot().
        qa.sendkey("ret")
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if "CAROUSEL-TESTAPP-BOOTED" in qa.serial_text():
                break
            time.sleep(0.2)
        else:
            raise AssertionError(f"chainloaded test app did not run; serial tail:\n{qa.serial_text()[-2000:]}")
    finally:
        qa.stop()
        for p in (esp_a,):
            if p.exists():
                p.unlink()

    # --- Fixture B: first configured profile (1440x1080) is not exposed by
    # QEMU's GOP; GRUB must fall back to the next profile (1024x768) and Esc
    # must return to the generated text fallback menu (1280x800 console).
    proj_b = wd / "proj-b"
    src_b = proj_b / "sources"
    src_b.mkdir(parents=True)
    (src_b / "p1.html").write_text(simple_html("Fallback One", style="background:#3a1c71"), encoding="utf-8")
    (src_b / "p2.html").write_text(simple_html("Fallback Two", style="background:#0f5132"), encoding="utf-8")
    cards_b = [
        {"id": "p1", "sourceType": "html", "source": "p1.html", "title": "Fallback One", "bootTarget": {"kind": "restart"}, "image": None},
        {"id": "p2", "sourceType": "html", "source": "p2.html", "title": "Fallback Two", "bootTarget": {"kind": "shutdown"}, "image": None},
    ]
    project_b = make_project("qemu-b", cards=cards_b, items=[[1440, 1080], [1024, 768]], default_id="p1")
    res_b = compile_project_result(wd / "compile-b", project_b, proj_b, source_root=src_b, out_dir=wd / "payload-b")
    assert res_b["ok"] is True, res_b
    payload_b = wd / "payload-b"
    assert 'carousel --bundle /EFI/Carousel/bundle --modes "1440x1080,1024x768"' in (payload_b / "grub.cfg").read_text()
    stage_b = wd / "stage-b"
    stage_qemu_payload(stage_b, payload_b)
    esp_b = wd / "b.img"
    make_esp(esp_b, stage_b)
    qb = Qemu(esp_b, wd)
    try:
        qb.start()
        shot, frac = qemu_wait_image(qb, payload_b / "bundle" / "1024x768" / "card-00-p1.png", timeout=45, name="b-fallback")
        assert shot.size == (1024, 768) and frac == 1.0, (shot.size, frac)
        assert (payload_b / "bundle" / "1440x1080" / "card-00-p1.png").is_file()  # generated, but not selected by QEMU GOP
        # Esc returns to the generated text menu in 1280x800 mode.
        qb.sendkey("esc")
        menu = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            assert qb.alive(), "QEMU exited after Esc"
            sc = qb.screendump("menu-poll")
            if sc.size == (1280, 800):
                hist = sc.convert("L").histogram()
                bright = sum(hist[100:])
                menu_top = sc.crop((0, 60, 1280, 300)).convert("L").histogram()
                if bright > 500 and sum(menu_top[100:]) > 200:
                    menu = sc
                    (qb.shot_dir / "menu.png").write_bytes((qb.shot_dir / "menu-poll.png").read_bytes())
                    break
            time.sleep(0.15)
        assert menu is not None, f"Esc did not return to the generated text menu; serial:\n{qb.serial_text()[-1500:]}"
    finally:
        qb.stop()
        if esp_b.exists():
            esp_b.unlink()
        if esp_a.exists():
            esp_a.unlink()


# ===========================================================================
# 8. Standalone release package works offline
# ===========================================================================


def spawn_packaged_app(pkg: Path, wd: Path):
    import queue as _queue

    home = wd / "pkg-home"
    xdg = wd / "pkg-xdg"
    data = wd / "pkg-data"
    home.mkdir(parents=True, exist_ok=True)
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(home),
        "XDG_DATA_HOME": str(xdg),
        "GRUB_CAROUSEL_DATA_DIR": str(data),
        "GRUB_CAROUSEL_NO_OPEN": "1",
        "LANG": "C.UTF-8",
    }
    proc = subprocess.Popen(
        [str(pkg / "grub-carousel"), "app", "--no-open", "--port", "0"],
        cwd=str(wd), env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1,
    )
    lines: _queue.Queue = _queue.Queue()
    stderr_lines: list[str] = []
    stdout_lines: list[str] = []
    threading.Thread(target=lambda: [lines.put(l) or None for l in proc.stdout] or lines.put(None), daemon=True).start()
    threading.Thread(target=lambda: [stderr_lines.append(l.rstrip()) for l in proc.stderr], daemon=True).start()
    url = None
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        try:
            line = lines.get(timeout=0.5)
        except _queue.Empty:
            if proc.poll() is not None:
                break
            continue
        if line is None:
            break
        stdout_lines.append(line.rstrip())
        m = re.search(r"http://127\.0\.0\.1:(\d+)/\?token=([0-9a-f]+)", line)
        if m:
            url = m.group(0)
            break
    if not url:
        proc.kill()
        raise AssertionError(f"packaged app did not report URL\nstdout:\n{stdout_lines}\nstderr:\n{stderr_lines}")
    return proc, url, stdout_lines, stderr_lines


@test
def packaging_standalone_offline():
    ensure_payload_template()
    wd = fresh_workdir("packaging")
    proc = subprocess.run([str(BUILD_RELEASE), "--no-tarball"], cwd=str(ROOT), text=True, capture_output=True, timeout=300)
    assert proc.returncode == 0, f"build-release failed:\n{proc.stdout}\n{proc.stderr}"
    version = (ROOT / "VERSION").read_text().strip()
    pkg = ROOT / "artifacts" / "release" / f"grub-carousel-{version}-x86_64"
    assert pkg.is_dir(), proc.stdout
    # Required standalone contents (no Node/GRUB/playwright needed on the host).
    for rel in (
        "grub-carousel", "VERSION", "README.md", "docs/local-builder.md",
        "app/server.mjs", "app/lib/service.mjs", "app/lib/importer.mjs",
        "app/public/index.html", "app/public/app.js", "app/public/styles.css",
        "generator/cli.mjs", "generator/lib/project.mjs", "generator/lib/image.mjs", "generator/lib/profiles.mjs",
        "scripts/install-boot-entry.sh", "payload/GRUBX64.EFI", "payload/payload.json",
        "payload/patches/0001-disable-signed-image-lockdown-verifiers.patch",
        "payload/patches/0002-gop-direct-framebuffer-presentation.patch",
        "runtime/bin/node", "runtime/generator/node_modules/playwright/package.json",
        "GRUB-SOURCE-NOTICE.md", "BUILD-INFO.json", "SHA256SUMS",
        "LICENSES/GRUB-2.14-GPLv3.txt", "LICENSES/Playwright-LICENSE.txt",
    ):
        assert (pkg / rel).is_file(), f"missing from package: {rel}"
    assert os.access(pkg / "grub-carousel", os.X_OK) and os.access(pkg / "runtime/bin/node", os.X_OK)
    assert os.access(pkg / "scripts/install-boot-entry.sh", os.X_OK)
    assert (pkg / "payload" / "GRUBX64.EFI").read_bytes() == (PAYLOAD_TEMPLATE / "GRUBX64.EFI").read_bytes()
    assert "GNU GENERAL PUBLIC LICENSE" in (pkg / "LICENSES/GRUB-2.14-GPLv3.txt").read_text()
    notice = (pkg / "GRUB-SOURCE-NOTICE.md").read_text()
    assert "GNU GRUB" in notice and "GPL" in notice and "patches/" in notice and "2.14" in notice
    for patch in (pkg / "payload" / "patches").glob("*.patch"):
        text = patch.read_text()
        assert "--- a/" in text and "+++ b/" in text and len(text) > 80, patch
    build_info = json.loads((pkg / "BUILD-INFO.json").read_text())
    assert build_info["version"] == version and build_info["payload"]["version"] == "0.3.0"
    assert build_info["payload"]["efiSha256"] == sha256_file(pkg / "payload" / "GRUBX64.EFI")
    assert build_info["runtime"]["playwright"] == "1.66.1" and build_info["runtime"]["chromiumHeadlessShellRevision"] == "1260"
    assert build_info["runtime"]["node"] == subprocess.check_output([str(pkg / "runtime/bin/node"), "--version"], text=True).strip()
    assert build_info["runtime"]["bundled"] is True
    assert list(pkg.glob("runtime/ms-playwright/chromium_headless_shell-*/INSTALLATION_COMPLETE")), "bundled Chromium missing"
    assert os.access(next(pkg.glob("runtime/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell")), os.X_OK)
    # No node_modules or source tree dependencies leak in as absolute paths.
    check = subprocess.run(["sha256sum", "-c", "SHA256SUMS", "--quiet"], cwd=str(pkg), text=True, capture_output=True, timeout=120)
    assert check.returncode == 0, f"SHA256SUMS check failed:\n{check.stdout}\n{check.stderr}"
    v = subprocess.run([str(pkg / "grub-carousel"), "version"], env={"PATH": "/usr/bin:/bin", "HOME": str(wd)}, text=True, capture_output=True)
    assert v.returncode == 0 and v.stdout.strip() == f"grub-carousel {version}", (v.stdout, v.stderr)
    h = subprocess.run([str(pkg / "grub-carousel"), "help"], env={"PATH": "/usr/bin:/bin", "HOME": str(wd)}, text=True, capture_output=True)
    assert h.returncode == 0 and "try <id>" in h.stdout and "install <id>" in h.stdout, h.stdout

    # Launch the packaged app with a minimal environment (no system Node on the
    # chosen PATH requirement, no CAROUSEL_* env vars, no network provisioning)
    # and complete an import -> generate -> preview cycle with the bundled
    # runtime, pinned Playwright/Chromium and prebuilt EFI payload.
    proc, url, stdout_lines, stderr_lines = spawn_packaged_app(pkg, wd)
    try:
        m = re.search(r"http://127\.0\.0\.1:(\d+)/\?token=([0-9a-f]+)", url)
        port, token = int(m.group(1)), m.group(2)
        assert os.path.realpath(f"/proc/{proc.pid}/exe") == str((pkg / "runtime/bin/node").resolve()), os.path.realpath(f"/proc/{proc.pid}/exe")
        environ = Path(f"/proc/{proc.pid}/environ").read_bytes().decode("utf-8", "replace").split("\x00")
        env_map = dict(item.split("=", 1) for item in environ if "=" in item)
        assert env_map.get("CAROUSEL_TOOLS_DIR") == str(pkg / "runtime"), env_map.get("CAROUSEL_TOOLS_DIR")
        assert env_map.get("PLAYWRIGHT_BROWSERS_PATH") == str(pkg / "runtime" / "ms-playwright"), env_map.get("PLAYWRIGHT_BROWSERS_PATH")
        assert env_map.get("GRUB_CAROUSEL_PAYLOAD_DIR") == str(pkg / "payload"), env_map.get("GRUB_CAROUSEL_PAYLOAD_DIR")
        client = HttpClient(port)
        boot = client.request("GET", f"/?token={token}", use_cookie=False)
        assert boot.status == 302
        cookie = next(sc.split(";", 1)[0] for sc in boot.set_cookies if sc.startswith("carousel_session="))
        client.cookie = cookie
        health = client.request("GET", "/api/health")
        assert health.status == 200 and health.json()["ok"] is True and health.json()["node"] == build_info["runtime"]["node"], health.text
        r = client.request("POST", "/api/projects", json_body={"title": "Offline Package Test"})
        assert r.status == 201, r.text[:500]
        pid = r.json()["project"]["id"]
        html = b"<!doctype html><html><head><title>Offline Card</title></head><body style='margin:0;height:100vh;background:#1e3a8a;color:#fff;display:grid;place-items:center'><h1>Offline Card</h1></body></html>"
        r = post_files(client, f"/api/projects/{pid}/import", [("offline.html", html)], ["offline.html"])
        assert r.status == 200, (r.status, r.text[:600])
        card = r.json()["analysis"]["addedCards"][0]
        r = client.request("PATCH", f"/api/projects/{pid}", json_body={
            "cards": [{"id": card["id"], "bootTarget": {"kind": "restart"}}],
            "profiles": {"source": "manual", "native": [320, 180], "items": [[320, 180]]},
        })
        assert r.status == 200, r.text[:600]
        job_id = start_generation(client, pid)
        job, _ = wait_job(client, job_id, timeout=90)
        assert job["state"] == "succeeded", job.get("error")
        data = client.request("GET", f"/api/projects/{pid}").json()
        preview = data["preview"]
        assert preview and [p["label"] for p in preview["profiles"]] == ["320x180"]
        img = client.request("GET", preview["profiles"][0]["cards"][0]["url"])
        assert img.status == 200 and img.headers["content-type"] == "image/png"
        png_path = wd / "offline-preview.png"
        png_path.write_bytes(img.body)
        pp = png_properties(png_path)
        assert (pp["width"], pp["height"]) == (320, 180) and pp["bit_depth"] == 8 and pp["color_type"] == 2 and pp["interlace"] == 0, pp
        payload_efi = wd / "pkg-data" / "projects" / pid / "payload" / "GRUBX64.EFI"
        assert payload_efi.read_bytes() == (pkg / "payload" / "GRUBX64.EFI").read_bytes()
        assert payload_efi.read_bytes() == (PAYLOAD_TEMPLATE / "GRUBX64.EFI").read_bytes()
        assert data["commands"]["try"] == f"sudo grub-carousel try {pid}"
        assert not [l for l in stderr_lines if "unexpected error" in l], stderr_lines
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


# ===========================================================================
# 9. Bundled Arabic sample card (RTL overflow regression)
# ===========================================================================


@test
def sample_arabic_card_rtl_layout_and_render():
    ensure_payload_template()
    wd = fresh_workdir("sample-rtl")
    sample = ROOT / "examples" / "my-first-card.html"
    assert sample.is_file(), "examples/my-first-card.html is missing"
    title = "بطاقتي الأولى — GRUB Carousel"
    script = r"""
import { createRequire } from 'node:module';
const require = createRequire(process.cwd() + '/.tools/generator/package.json');
const { chromium } = require('playwright');
const { pathToFileURL } = await import('node:url');
const [filePath, title] = process.argv.slice(2);
const url = pathToFileURL(filePath).href;
const browser = await chromium.launch({ headless: true });
const results = [];
try {
  for (const [w, h] of [[1024, 768], [1280, 720], [1920, 1080], [2560, 1440]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, screen: { width: w, height: h }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.addInitScript((t) => {
      window.CAROUSEL = {
        id: 'c', title: t, subtitle: '', action: '', index: 0, position: 1, total: 1, isDefault: true, timeout: 10,
        profile: { width: 2560, height: 1440, label: '2560 × 1440' },
        left: { id: 'c', title: t }, right: { id: 'c', title: t }, default: { id: 'c', title: t },
      };
    }, title);
    await page.goto(url, { waitUntil: 'load' });
    await page.evaluate(() => {
      const get = (key) => key.split('.').reduce((cur, part) => (cur == null ? undefined : cur[part]), window.CAROUSEL);
      for (const el of document.querySelectorAll('[data-carousel-field]')) {
        const value = get(el.getAttribute('data-carousel-field') || '');
        if (value !== undefined && value !== null) el.textContent = String(value);
      }
    });
    const layout = await page.evaluate(() => {
      const vw = innerWidth, vh = innerHeight;
      const offenders = [];
      for (const el of document.querySelectorAll('.card, .card *')) {
        const b = el.getBoundingClientRect();
        if (b.width === 0 && b.height === 0) continue;
        if (b.left < -0.5 || b.right > vw + 0.5 || b.top < -0.5 || b.bottom > vh + 0.5) {
          offenders.push({ tag: el.tagName, cls: String(el.className.baseVal ?? el.className), rect: [b.left, b.top, b.right, b.bottom] });
        }
      }
      const prof = document.querySelector('[data-carousel-field="profile.label"]');
      return {
        inner: [vw, vh],
        docSW: document.documentElement.scrollWidth,
        docSH: document.documentElement.scrollHeight,
        offenders: offenders.slice(0, 5),
        profileText: prof ? prof.textContent : null,
        profileDir: prof ? getComputedStyle(prof).direction : null,
        profileDirAttr: prof ? (prof.getAttribute('dir') || '') : '',
        badgeVisible: !document.getElementById('default-badge').hidden,
        titleText: document.querySelector('h1').innerText.replace(/\s+/g, ' ').trim(),
      };
    });
    results.push(layout);
    await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(JSON.stringify(results));
"""
    layouts = run_node_json(wd, script, [sample, title], timeout=90)
    assert len(layouts) == 4
    for expected, layout in zip([(1024, 768), (1280, 720), (1920, 1080), (2560, 1440)], layouts):
        assert tuple(layout["inner"]) == expected, layout
        assert layout["docSW"] == expected[0] and layout["docSH"] == expected[1], layout
        assert layout["offenders"] == [], layout["offenders"]
        assert layout["profileText"] == "2560 × 1440", layout
        assert layout["profileDir"] == "ltr" and layout["profileDirAttr"] == "ltr", layout
        assert layout["badgeVisible"] is True
        assert "بطاقتي الأولى" in layout["titleText"] and "My First Card" in layout["titleText"], layout

    # Full render through the project compiler at all four profiles.
    project = make_project(
        "sample-arabic",
        title="Sample Arabic Card",
        cards=[{
            "id": "samplecard", "sourceType": "html", "source": "examples/my-first-card.html",
            "title": title, "bootTarget": {"kind": "restart"}, "image": None,
        }],
        items=[[1024, 768], [1280, 720], [1920, 1080], [2560, 1440]],
        default_id="samplecard",
    )
    res = compile_project_result(wd / "compile", project, ROOT, source_root=ROOT, out_dir=wd / "out", contain_sources=False)
    assert res["ok"] is True, res
    assert res["buildInfo"]["profiles"] == ["1024x768", "1280x720", "1920x1080", "2560x1440"]
    for label, dims in (("1024x768", (1024, 768)), ("1280x720", (1280, 720)), ("1920x1080", (1920, 1080)), ("2560x1440", (2560, 1440))):
        png = Path(res["outDir"]) / "bundle" / label / "card-00-samplecard.png"
        props = png_properties(png)
        assert (props["width"], props["height"]) == dims and props["color_type"] == 2 and props["bit_depth"] == 8 and props["interlace"] == 0, props
    # Regression check for the RTL clipping bug: the brand-mark "G" tile sits
    # at the right edge of the 2560x1440 card. When decorative overflow shifted
    # the RTL page, the right side (brand tile/title) was cut off and the right
    # padding contained bright text instead of background.
    fixed = Image.open(Path(res["outDir"]) / "bundle" / "2560x1440" / "card-00-samplecard.png").convert("RGB")

    def accent_count(box):
        data = fixed.crop(box).tobytes()
        count = 0
        for i in range(0, len(data), 3):
            r, g, b = data[i], data[i + 1], data[i + 2]
            if g > 150 and b > 150 and r < 140:
                count += 1
        return count

    def max_luma(box):
        data = fixed.crop(box).tobytes()
        best = 0
        for i in range(0, len(data), 3):
            r, g, b = data[i], data[i + 1], data[i + 2]
            best = max(best, int(0.299 * r + 0.587 * g + 0.114 * b))
        return best

    assert accent_count((2340, 60, 2440, 180)) > 100, "right-edge brand tile missing (clipped card?)"
    assert max_luma((2440, 60, 2559, 180)) < 100, "right padding should be plain background, not clipped content"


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
            traceback.print_exc(limit=6)
        else:
            print(f"PASS {fn.__name__} ({time.monotonic() - t0:.1f}s)")
    print()
    print(f"{len(selected) - len(failures)}/{len(selected)} tests passed in {time.monotonic() - started:.1f}s")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
