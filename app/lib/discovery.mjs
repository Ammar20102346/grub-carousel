// Read-only boot-target discovery.
//
// Discovery only populates friendly choices for the per-card dropdown. It
// NEVER associates a card with a target automatically: the user must confirm
// one target for every card in the browser app.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { normalizeEfiPath, normalizeFsUuid } from '../../generator/lib/targets.mjs';

const ESP_CANDIDATES = ['/boot', '/boot/efi', '/efi'];

function runReadOnly(cmd, args, timeout = 2000) {
  const proc = spawnSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 });
  if (proc.error || proc.status !== 0) return null;
  return proc.stdout || '';
}

function vendorFromPath(efiPath) {
  const parts = efiPath.split('/').filter(Boolean);
  if (parts.length >= 2 && parts[0].toLowerCase() === 'efi') return parts[1];
  return parts.length > 1 ? parts[1] : 'EFI';
}

function prettyBase(fileName) {
  return fileName
    .replace(/\.efi$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function guessCategory(efiPath, label = '') {
  const lower = `${efiPath} ${label}`.toLowerCase();
  if (/microsoft|windows|bootmgfw/.test(lower)) return 'windows';
  if (/\/efi\/linux\/|uki|unified kernel/.test(lower)) return 'uki';
  if (
    /\/efi\/linux\/|linux|grub|shim|arch|ubuntu|fedora|debian|opensuse|suse|manjaro|mint|pop|nixos|gentoo|rhel|centos|rocky|alma|void|kali|endeavour|garuda|systemd-boot/.test(
      lower,
    )
  ) {
    return 'linux';
  }
  return 'custom';
}

function espMountsFromOptions(options) {
  if (Array.isArray(options.espRoots)) return options.espRoots;
  const env = process.env.GRUB_CAROUSEL_DISCOVERY_ESP;
  if (env) return env.split(':').map((s) => s.trim()).filter(Boolean);
  return ESP_CANDIDATES;
}

function findEspRoots(options) {
  const roots = [];
  for (const candidate of espMountsFromOptions(options)) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isDirectory()) continue;
      const efiDir = findCaseInsensitive(candidate, 'EFI');
      if (efiDir) roots.push({ mount: candidate, efiDir });
    } catch {
      // not present
    }
  }
  return roots;
}

// VFAT is case-insensitive; return the actual on-disk entry matching `name`.
function findCaseInsensitive(dir, name) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const lower = name.toLowerCase();
  const match = entries.find((e) => e.name.toLowerCase() === lower);
  if (!match) return null;
  return path.join(dir, match.name);
}

function walkEfi(efiDir, mount, maxDepth = 4) {
  const out = [];
  const walk = (dir, relParts, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      const rel = [...relParts, entry.name];
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(abs, rel, depth + 1);
      } else if (entry.isFile() && /\.efi$/i.test(entry.name)) {
        out.push({ abs, rel, mount });
      }
    }
  };
  walk(efiDir, [], 1);
  return out;
}

function uuidForMount(mount, options) {
  if (options.fsUuidByMount && mount in options.fsUuidByMount) {
    try {
      return normalizeFsUuid(options.fsUuidByMount[mount]);
    } catch {
      return null;
    }
  }
  let uuid = runReadOnly('findmnt', ['-no', 'UUID', '--mountpoint', mount]);
  if (!uuid) {
    const source = runReadOnly('findmnt', ['-no', 'SOURCE', '--mountpoint', mount]);
    if (source) uuid = runReadOnly('blkid', ['-s', 'UUID', '-o', 'value', source.trim()]);
  }
  try {
    return normalizeFsUuid((uuid || '').trim());
  } catch {
    return null;
  }
}

function targetsFromEsp(options) {
  const targets = [];
  const seen = new Set();
  for (const { mount, efiDir } of findEspRoots(options)) {
    const fsUuid = uuidForMount(mount, options);
    for (const file of walkEfi(efiDir, mount)) {
      // file.rel is relative to EFI/, so the ESP path starts with /EFI/...
      const relFromMount = path.relative(mount, file.abs).split(path.sep).join('/');
      let efiPath;
      try {
        efiPath = normalizeEfiPath(`/${relFromMount}`);
      } catch {
        continue;
      }
      const lower = efiPath.toLowerCase();
      if (lower.startsWith('/efi/carousel/')) continue;
      if (lower.startsWith('/efi/boot/')) continue;

      const rest = efiPath.slice('/EFI/'.length);
      const parts = rest.split('/');
      const base = parts[parts.length - 1].toLowerCase();
      const vendor = parts[0];
      const underLinuxDir = parts.length >= 2 && parts[0].toLowerCase() === 'linux';
      const knownName =
        base === 'bootmgfw.efi' ||
        base === 'grubx64.efi' ||
        base === 'systemd-bootx64.efi' ||
        /^shim[a-z0-9]*\.efi$/.test(base) ||
        base === 'mmx64.efi';
      const directUnderVendor = parts.length === 2;

      let include = false;
      if (underLinuxDir) include = true;
      else if (base === 'bootmgfw.efi' && parts.length === 3 && /^microsoft$/i.test(vendor)) include = true;
      else if (knownName && parts.length <= 3) include = true;
      else if (directUnderVendor && (knownName || parts.length === 2)) include = true;
      if (!include) continue;

      if (seen.has(lower)) continue;
      seen.add(lower);

      let label;
      let category;
      if (base === 'bootmgfw.efi') {
        label = 'Windows Boot Manager';
        category = 'windows';
      } else if (underLinuxDir) {
        label = `Linux UKI: ${prettyBase(parts[parts.length - 1])}`;
        category = 'uki';
      } else if (/^shim[a-z0-9]*\.efi$/.test(base)) {
        label = `${vendor} (shim)`;
        category = guessCategory(efiPath, vendor);
      } else if (base === 'grubx64.efi') {
        label = `${vendor} GRUB`;
        category = guessCategory(efiPath, vendor);
      } else if (base === 'systemd-bootx64.efi') {
        label = `${vendor} systemd-boot`;
        category = 'linux';
      } else {
        label = `${vendor}: ${prettyBase(parts[parts.length - 1])}`;
        category = guessCategory(efiPath, vendor);
      }
      if (base === 'mmx64.efi') continue; // shim's MokManager helper, not a boot target

      targets.push({
        kind: 'efi',
        category,
        label,
        efiPath,
        fsUuid,
        origin: 'esp',
        description: efiPath,
      });
    }
  }
  return targets;
}

function parseEfibootmgr(output) {
  const entries = [];
  if (!output) return entries;
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    const m = /^Boot([0-9A-Fa-f]{4})\*?\s+(.+)$/.exec(line);
    if (!m) continue;
    const rest = m[2];
    const tab = rest.indexOf('\t');
    if (tab < 0) continue;
    const label = rest.slice(0, tab).trim();
    const devicePath = rest.slice(tab + 1);
    if (!label || /^GRUB Carousel$/i.test(label)) continue;
    // File(\EFI\Microsoft\Boot\bootmgfw.efi) or File(\EFI\...)
    const fileMatch = /File\(([^)]+\.efi)\)/i.exec(devicePath);
    if (!fileMatch) continue;
    let efiPath;
    try {
      efiPath = normalizeEfiPath(fileMatch[1].replace(/\\/g, '/'));
    } catch {
      continue;
    }
    if (efiPath.toLowerCase().startsWith('/efi/carousel/')) continue;
    const pathWithoutRoot = efiPath.replace(/^\/+/, '');
    entries.push({
      bootNum: m[1].toUpperCase(),
      label: label.replace(/\s+/g, ' ').trim().slice(0, 80),
      efiPath: `/${pathWithoutRoot}`,
    });
  }
  return entries;
}

function targetsFromFirmware(existing, options) {
  const output =
    typeof options.efibootmgrOutput === 'string'
      ? options.efibootmgrOutput
      : process.env.GRUB_CAROUSEL_EFIBOOTMGR_OUTPUT !== undefined
        ? process.env.GRUB_CAROUSEL_EFIBOOTMGR_OUTPUT
        : runReadOnly('efibootmgr', ['-v']);
  const targets = [];
  const seen = new Set(existing.map((t) => (t.efiPath || '').toLowerCase()));
  for (const entry of parseEfibootmgr(output)) {
    const lower = entry.efiPath.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    const category = guessCategory(entry.efiPath, entry.label);
    targets.push({
      kind: 'efi',
      category,
      label: entry.label,
      efiPath: entry.efiPath,
      fsUuid: null,
      origin: 'firmware',
      description: entry.efiPath,
    });
  }
  return targets;
}

export function presetTargets() {
  return [
    {
      kind: 'efi',
      category: 'windows',
      label: 'Windows Boot Manager',
      efiPath: '/EFI/Microsoft/Boot/bootmgfw.efi',
      fsUuid: null,
      origin: 'preset',
      description: '/EFI/Microsoft/Boot/bootmgfw.efi',
    },
    {
      kind: 'firmware-setup',
      label: 'UEFI Firmware Setup',
      origin: 'preset',
      description: 'Open UEFI firmware settings on next reboot',
    },
    {
      kind: 'restart',
      label: 'Restart',
      origin: 'preset',
      description: 'Restart the computer',
    },
    {
      kind: 'shutdown',
      label: 'Shut Down',
      origin: 'preset',
      description: 'Shut down the computer',
    },
  ];
}

// Discover friendly boot-target choices. Returns an array of target objects
// with an `origin` hint; safe to call from an unprivileged process.
export function discoverBootTargets(options = {}) {
  const targets = [];
  const seen = new Set();
  const add = (target) => {
    const key = target.kind === 'efi' ? target.efiPath.toLowerCase() : target.kind;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(target);
  };
  try {
    for (const t of targetsFromEsp(options)) add(t);
  } catch {
    // discovery is best-effort
  }
  try {
    for (const t of targetsFromFirmware(targets, options)) add(t);
  } catch {
    // discovery is best-effort
  }
  for (const t of presetTargets()) add(t);
  return targets;
}
