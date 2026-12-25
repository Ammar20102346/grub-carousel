// Boot-target validation and dynamic GRUB configuration generation.
//
// GRUB configuration is produced only from fixed templates and validated
// values. User-provided titles, custom EFI paths and filesystem UUIDs are
// never interpolated as raw script; every value is quoted for GRUB.

import path from 'node:path';

export const PAYLOAD_ROOT_GRUB = '/EFI/Carousel';
export const BUNDLE_GRUB_PATH = '/EFI/Carousel/bundle';
export const TARGET_KINDS = Object.freeze(['efi', 'firmware-setup', 'restart', 'shutdown']);
export const EFI_CATEGORIES = Object.freeze(['linux', 'windows', 'uki', 'custom']);

export const FIXED_TARGET_LABELS = Object.freeze({
  'firmware-setup': 'UEFI Firmware Setup',
  restart: 'Restart',
  shutdown: 'Shut Down',
});

export class TargetError extends Error {
  constructor(message, code = 'INVALID_BOOT_TARGET') {
    super(message);
    this.name = 'TargetError';
    this.code = code;
  }
}

const MAX_LABEL = 80;
const MAX_EFI_PATH = 200;

// Keep labels single-line printable ASCII so text menu fallbacks and
// diagnostics never break on unusual firmware or filesystem strings.
export function cleanLabel(value, fallback = 'Boot target') {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let ascii = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7e) ascii += ch;
  }
  ascii = ascii.trim();
  const label = ascii || fallback;
  return label.length > MAX_LABEL ? label.slice(0, MAX_LABEL).trim() : label;
}

export function normalizeEfiPath(value) {
  if (typeof value !== 'string') {
    throw new TargetError('EFI path must be a string such as \\EFI\\Microsoft\\Boot\\bootmgfw.efi');
  }
  const p = value.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (!p.startsWith('/')) {
    throw new TargetError(
      'EFI path must be an absolute ESP path starting with \\ or / (for example \\EFI\\Microsoft\\Boot\\bootmgfw.efi)',
    );
  }
  if (p.length > MAX_EFI_PATH) {
    throw new TargetError(`EFI path is too long (max ${MAX_EFI_PATH} characters)`);
  }
  const segments = p.split('/').slice(1);
  if (segments.length === 0 || segments.some((s) => s.length === 0)) {
    throw new TargetError('EFI path contains an empty path segment');
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new TargetError('EFI path must not contain "." or ".." segments');
    }
    if (seg.startsWith(' ') || seg.endsWith(' ') || seg.endsWith('.')) {
      throw new TargetError(`EFI path segment "${seg}" has leading/trailing spaces or a trailing dot`);
    }
    if (!/^[A-Za-z0-9 _.+()@~-]+$/.test(seg)) {
      throw new TargetError(
        `EFI path segment "${seg}" contains unsupported characters (allowed: letters, digits, space _ . + ( ) @ ~ -)`,
      );
    }
  }
  if (!/\.efi$/i.test(p)) {
    throw new TargetError('EFI path must end in .efi');
  }
  return p;
}

export function normalizeFsUuid(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new TargetError('filesystem UUID must be a string or empty');
  const uuid = value.trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z-]{3,35}$/.test(uuid)) {
    throw new TargetError('filesystem UUID contains unsupported characters');
  }
  return uuid;
}

// Validate and normalize a boot target object from the project model.
export function normalizeBootTarget(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TargetError('boot target must be an object');
  }
  const kind = raw.kind;
  if (!TARGET_KINDS.includes(kind)) {
    throw new TargetError(
      `unknown boot target kind "${String(kind)}" (expected efi, firmware-setup, restart or shutdown)`,
    );
  }
  if (kind !== 'efi') {
    return { kind, label: FIXED_TARGET_LABELS[kind] };
  }
  const efiPath = normalizeEfiPath(raw.efiPath);
  const category = raw.category === undefined || raw.category === null ? 'custom' : raw.category;
  if (!EFI_CATEGORIES.includes(category)) {
    throw new TargetError(`unknown EFI category "${String(category)}"`);
  }
  const fallbackLabel = path.posix.basename(efiPath).replace(/\.efi$/i, '') || 'EFI Boot';
  const label = cleanLabel(raw.label, fallbackLabel);
  const fsUuid = normalizeFsUuid(raw.fsUuid);
  return { kind: 'efi', category, label, efiPath, fsUuid };
}

export function targetLabel(target) {
  if (!target) return '';
  if (target.kind === 'efi') return target.label;
  return FIXED_TARGET_LABELS[target.kind] || target.kind;
}

export function targetKey(target) {
  if (!target) return '';
  if (target.kind === 'efi') {
    return `efi:${target.efiPath}:${target.fsUuid || ''}`;
  }
  return target.kind;
}

// Quote a value for GRUB script using POSIX-style single-quote escaping.
// Validated labels/paths never contain CR/LF or NUL, but assert it anyway.
export function grubQuote(value) {
  const text = String(value);
  if (/[\u0000\r\n]/.test(text)) {
    throw new TargetError('value contains characters that cannot appear in GRUB configuration');
  }
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export function menuEntryIdForCard(index) {
  return `card-${index}-target`;
}

// Manifest action tokens: the existing carousel module understands only
// entry:<id>, fwsetup and shutdown.
export function manifestActionForCard(index, target) {
  if (!target) throw new TargetError('card has no boot target');
  if (target.kind === 'firmware-setup') return 'fwsetup';
  if (target.kind === 'shutdown') return 'shutdown';
  if (target.kind === 'restart') return 'entry:restart';
  if (target.kind === 'efi') return `entry:${menuEntryIdForCard(index)}`;
  throw new TargetError(`unknown boot target kind "${target.kind}"`);
}

function menuTitle(rawTitle, fallback) {
  // Strip non-ASCII and collapse whitespace; quoting still handles any quote.
  let text = '';
  for (const ch of String(rawTitle ?? '')) {
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7e) text += ch;
    else text += ' ';
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 64) text = text.slice(0, 64).trim();
  return text || fallback;
}

const ENTRY_INSMODS = [
  'part_gpt',
  'part_msdos',
  'fat',
  'ntfs',
  'ext2',
  'search',
  'search_fs_file',
  'search_fs_uuid',
  'chain',
];

function efiMenuEntry({ id, title, target }) {
  const efi = target.efiPath;
  const categoryClass =
    target.category === 'windows'
      ? '--class windows --class os'
      : '--class gnu-linux --class os';
  const lines = [];
  lines.push(`menuentry --id ${grubQuote(id)} ${grubQuote(title)} ${categoryClass} {`);
  for (const mod of ENTRY_INSMODS) lines.push(`    insmod ${mod}`);
  if (target.fsUuid) {
    lines.push(`    search --no-floppy --fs-uuid --set=root ${grubQuote(target.fsUuid)}`);
    lines.push(`    if [ ! -f ${grubQuote(efi)} ]; then`);
    lines.push(`        search --no-floppy --file --set=root ${grubQuote(efi)}`);
    lines.push('    fi');
  } else {
    lines.push(`    search --no-floppy --file --set=root ${grubQuote(efi)}`);
  }
  lines.push(`    if [ -f ${grubQuote(efi)} ]; then`);
  lines.push(`        chainloader ${grubQuote(efi)}`);
  lines.push('    else');
  lines.push(`        echo ${grubQuote(`GRUB Carousel: boot target not found: ${efi}`)}`);
  lines.push(
    `        echo ${grubQuote('The target file is missing or its disk is not connected. Returning to the menu in 5 seconds.')}`,
  );
  lines.push('        sleep 5');
  lines.push('    fi');
  lines.push('}');
  return lines.join('\n');
}

function simpleMenuEntry(id, title, command) {
  return [`menuentry --id ${grubQuote(id)} ${grubQuote(title)} {`, `    ${command}`, '}'].join('\n');
}

// Generate original.cfg: the curated text-menu fallback plus one stable
// entry per EFI chainload target so card actions can reference them by id.
export function generateOriginalCfg(cards) {
  const entries = [];
  cards.forEach((card, index) => {
    const target = card.bootTarget;
    if (!target) throw new TargetError(`card "${card.title}" has no boot target`);
    if (target.kind === 'efi') {
      const title = menuTitle(card.title, target.label);
      entries.push(efiMenuEntry({ id: menuEntryIdForCard(index), title, target }));
    }
    // firmware-setup and shutdown use the carousel's direct actions; restart
    // uses the shared standard "restart" entry below.
  });

  entries.push(simpleMenuEntry('firmware-setup', 'UEFI Firmware Setup', 'fwsetup'));
  entries.push(simpleMenuEntry('restart', 'Restart', 'reboot'));
  entries.push(simpleMenuEntry('shutdown', 'Shut Down', 'halt'));

  return `# Generated by GRUB Carousel. Do not edit by hand.
# Curated fallback menu: every entry has a stable --id so the carousel can
# execute it, and pressing Esc inside the carousel returns to this menu.
#
# EFI chainload entries locate the target partition by recorded filesystem
# UUID first (when available) and fall back to a file search. Missing targets
# print a clear diagnostic and return to the menu. Secure Boot, when enabled,
# still verifies chainloaded PE images; unsigned or untrusted targets are
# rejected by firmware/GRUB and control returns to the menu.

set default="0"
set timeout=-1
set timeout_style=menu

${entries.join('\n\n')}
`;
}

export function validateModeList(profiles) {
  if (!Array.isArray(profiles) || profiles.length === 0) {
    throw new TargetError('at least one display profile is required');
  }
  if (profiles.length > 16) throw new TargetError('too many display profiles (max 16)');
  const labels = [];
  for (const p of profiles) {
    const width = p.width;
    const height = p.height;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new TargetError('invalid display profile dimensions');
    }
    labels.push(`${width}x${height}`);
  }
  return labels.join(',');
}

// Generate the ESP wrapper grub.cfg with dynamic display profiles.
export function generateGrubCfg(profiles) {
  const modes = validateModeList(profiles);
  return `# Generated by GRUB Carousel. Do not edit by hand.
# Wrapper for the standalone GRUB Carousel boot entry on the ESP.
# It loads the generated fallback menu into the menu context, runs the
# carousel with the ordered display profile list, and falls through to the
# text menu on Esc or any handled error.

insmod part_gpt
insmod part_msdos
insmod fat
insmod ntfs
insmod ext2
insmod search
insmod search_fs_file
insmod search_fs_uuid
insmod search_label
insmod chain
insmod boot
insmod configfile
insmod test
insmod echo
insmod sleep
insmod halt
insmod reboot
insmod efifwsetup
insmod bitmap
insmod png
insmod efi_gop
insmod carousel

set timeout=-1
set timeout_style=menu

source /EFI/Carousel/original.cfg

# Ordered native-first profiles; GRUB selects the first exact mode its GOP
# exposes. Native resolution is first, followed by generated fallback sizes.
# Do NOT add --verbose here: EFI console output after switching GOP modes can
# make firmware reclaim the display on some hardware.
carousel --bundle /EFI/Carousel/bundle --modes "${modes}"

# After Esc or any handled failure GRUB normal mode shows the populated menu.
set timeout=-1
`;
}
