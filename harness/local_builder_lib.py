#!/usr/bin/env python3
"""Shared helpers for the local-builder test suites."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import uuid
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
RUNS = ROOT / "artifacts" / "local-builder" / "runs"
PAYLOAD_TEMPLATE = ROOT / "artifacts" / "payload"
INSTALL_SCRIPT = ROOT / "scripts" / "install-boot-entry.sh"
LAUNCHER = ROOT / "grub-carousel"
BUILD_BOOT_ENTRY = ROOT / "scripts" / "build-boot-entry.sh"
BUILD_RELEASE = ROOT / "scripts" / "build-release.sh"
CLI = ROOT / "generator" / "cli.mjs"


def fresh_workdir(name: str) -> Path:
    wd = RUNS / name
    if wd.exists():
        shutil.rmtree(wd)
    wd.mkdir(parents=True)
    return wd


def ensure_payload_template() -> None:
    if (PAYLOAD_TEMPLATE / "GRUBX64.EFI").is_file() and (PAYLOAD_TEMPLATE / "payload.json").is_file():
        return
    proc = subprocess.run(
        [str(BUILD_BOOT_ENTRY)], cwd=str(ROOT), text=True, capture_output=True, timeout=300
    )
    if proc.returncode != 0:
        raise AssertionError(f"build-boot-entry.sh failed:\n{proc.stdout}\n{proc.stderr}")


def node_env(extra: dict | None = None) -> dict:
    env = os.environ.copy()
    env["CAROUSEL_TOOLS_DIR"] = str(ROOT / ".tools")
    env["PLAYWRIGHT_BROWSERS_PATH"] = str(ROOT / ".tools" / "ms-playwright")
    env["GRUB_CAROUSEL_PAYLOAD_DIR"] = str(PAYLOAD_TEMPLATE)
    if extra:
        env.update({k: str(v) for k, v in extra.items()})
    return env


def run_node_script(
    workdir: Path,
    code: str,
    args: list | None = None,
    *,
    env_extra: dict | None = None,
    timeout: int = 180,
    cwd: Path | None = None,
) -> subprocess.CompletedProcess:
    workdir.mkdir(parents=True, exist_ok=True)
    script = workdir / f"node-script-{uuid.uuid4().hex[:8]}.mjs"
    script.write_text(code, encoding="utf-8")
    proc = subprocess.run(
        ["node", str(script), *[str(a) for a in (args or [])]],
        cwd=str(cwd or ROOT),
        env=node_env(env_extra),
        text=True,
        capture_output=True,
        timeout=timeout,
    )
    return proc


def run_node_json(
    workdir: Path,
    code: str,
    args: list | None = None,
    *,
    env_extra: dict | None = None,
    timeout: int = 180,
    cwd: Path | None = None,
):
    proc = run_node_script(workdir, code, args, env_extra=env_extra, timeout=timeout, cwd=cwd)
    if proc.returncode != 0:
        raise AssertionError(
            f"node script failed ({proc.returncode}):\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
        )
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    if not lines:
        raise AssertionError(f"node script produced no output:\nstderr:\n{proc.stderr}")
    try:
        return json.loads(lines[-1])
    except json.JSONDecodeError as exc:
        raise AssertionError(
            f"node script last line is not JSON ({exc}):\n{lines[-1]}\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
        )


def make_edid(width: int, height: int) -> bytes:
    edid = bytearray(128)
    edid[0:8] = bytes([0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00])
    off = 54
    edid[off] = 0x1F  # nonzero pixel clock (2 bytes LE)
    edid[off + 1] = 0x76
    edid[off + 2] = width & 0xFF
    edid[off + 3] = 0x40  # horizontal blanking (unused)
    edid[off + 4] = ((width >> 8) & 0x0F) << 4
    edid[off + 5] = height & 0xFF
    edid[off + 6] = 0x20
    edid[off + 7] = ((height >> 8) & 0x0F) << 4
    return bytes(edid)


def make_png(path: Path, size: tuple[int, int], color=(200, 40, 40), *, marker: tuple | None = None) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", size, color)
    if marker is not None:
        # Draw a small high-contrast marker in the top-left quadrant so
        # composition/cropping can be checked without changing the solid field.
        mark_color, rect = marker
        draw = ImageDraw.Draw(im)
        draw.rectangle(rect, fill=mark_color)
    im.save(path, "PNG")
    return path


def make_jpeg(path: Path, size: tuple[int, int], color=(40, 120, 200)) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", size, color).save(path, "JPEG", quality=90)
    return path


def make_webp(path: Path, size: tuple[int, int], color=(40, 160, 90)) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", size, color).save(path, "WEBP", quality=90)
    return path


def simple_html(title: str, *, head: str = "", style: str = "", body: str | None = None) -> str:
    if body is None:
        body = f"<h1>{title}</h1><p>Self-contained test card</p>"
    return (
        "<!doctype html><html><head><meta charset='utf-8'>"
        f"<title>{title}</title>"
        f"<style>html,body{{margin:0;height:100%;background:#123456;color:#fff;font-family:sans-serif;"
        f"display:grid;place-items:center}}h1{{font-size:48px}}{style}</style>{head}</head>"
        f"<body>{body}</body></html>"
    )


def make_project(
    project_id: str,
    *,
    title: str = "Test Carousel",
    cards: list | None = None,
    items: list | None = None,
    default_id: str | None = None,
    timeout: dict | None = None,
    advanced: dict | None = None,
) -> dict:
    cards = cards or []
    items = items or [[640, 360]]
    if default_id is None and cards:
        default_id = cards[0]["id"]
    native = items[0]
    return {
        "schema": "grub-carousel-project",
        "version": 1,
        "id": project_id,
        "title": title,
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": "2026-01-01T00:00:00.000Z",
        "cards": cards,
        "defaultCardId": default_id,
        "timeout": timeout or {"enabled": False, "seconds": 0},
        "profiles": {"source": "manual", "native": native, "items": items},
        "advanced": advanced or {"allowNetwork": False, "waitMs": 0, "animations": "disabled"},
        "generated": None,
    }


def compile_project_result(
    workdir: Path,
    project: dict,
    project_dir: Path,
    *,
    out_dir: Path | None = None,
    payload_dir: Path | None = None,
    source_root: Path | None = None,
    contain_sources: bool = True,
    env_extra: dict | None = None,
) -> dict:
    workdir.mkdir(parents=True, exist_ok=True)
    project_file = workdir / f"project-{uuid.uuid4().hex[:8]}.json"
    project_file.write_text(json.dumps(project, indent=2), encoding="utf-8")
    out_dir = out_dir or (workdir / f"out-{uuid.uuid4().hex[:8]}")
    payload_dir = payload_dir or PAYLOAD_TEMPLATE
    source_root = source_root or project_dir
    project_module = (ROOT / "generator" / "lib" / "project.mjs").as_uri()
    code = f"""
import fs from 'node:fs';
import {{ compileProject }} from '{project_module}';
const [projectPath, projectDir, sourceRoot, payloadDir, outDir, containStr] = process.argv.slice(2);
const project = JSON.parse(fs.readFileSync(projectPath, 'utf8'));
try {{
  const r = await compileProject({{
    project, projectDir, sourceRoot, payloadDir, outDir,
    containSources: containStr === '1',
  }});
  console.log(JSON.stringify({{ ok: true, buildInfo: r.buildInfo }}));
}} catch (e) {{
  console.log(JSON.stringify({{
    ok: false, name: e.name, code: e.code || null, message: e.message,
    hint: e.hint || '', cardId: e.cardId || null, cardTitle: e.cardTitle || null,
    profile: e.profile || null,
  }}));
}}
"""
    result = run_node_json(
        workdir,
        code,
        [project_file, project_dir, source_root, payload_dir, out_dir, "1" if contain_sources else "0"],
        env_extra=env_extra,
    )
    result["outDir"] = str(out_dir)
    return result


def compile_fixture_project(
    root: Path,
    project_id: str,
    *,
    title: str = "Mock Carousel",
    pages: list | None = None,
    items: list | None = None,
    timeout: dict | None = None,
) -> Path:
    """Create a small real project + compiled payload under root/projects/<id>."""
    ensure_payload_template()
    project_dir = root / "projects" / project_id
    sources = project_dir / "sources"
    sources.mkdir(parents=True, exist_ok=True)
    cards = []
    pages = pages or [("home", "Home", "restart", None)]
    for idx, (page_id, page_title, kind, target) in enumerate(pages):
        fname = f"{page_id}.html"
        (sources / fname).write_text(simple_html(page_title), encoding="utf-8")
        if target is not None:
            boot_target = target
        elif kind == "restart":
            boot_target = {"kind": "restart"}
        elif kind == "shutdown":
            boot_target = {"kind": "shutdown"}
        elif kind == "firmware-setup":
            boot_target = {"kind": "firmware-setup"}
        else:
            boot_target = {
                "kind": "efi",
                "category": "custom",
                "label": kind,
                "efiPath": "/EFI/Linux/mock.efi",
                "fsUuid": None,
            }
        cards.append(
            {
                "id": page_id,
                "sourceType": "html",
                "source": fname,
                "title": page_title,
                "bootTarget": boot_target,
                "image": None,
            }
        )
    items = items or [[320, 180]]
    project = make_project(
        project_id,
        title=title,
        cards=cards,
        items=items,
        default_id=cards[0]["id"],
        timeout=timeout or {"enabled": False, "seconds": 0},
    )
    out_dir = project_dir / "payload"
    result = compile_project_result(
        root / "compile-work",
        project,
        project_dir,
        out_dir=out_dir,
        source_root=sources,
    )
    if not result.get("ok"):
        raise AssertionError(f"fixture project compile failed: {result}")
    (project_dir / "project.json").write_text(json.dumps(project, indent=2), encoding="utf-8")
    return project_dir
