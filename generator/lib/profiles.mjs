// Display-profile planning for the local GRUB Carousel builder.
//
// Detection order:
//   1. Linux DRM connector data (/sys/class/drm/card*-*/edid + modes)
//   2. Browser display information (secondary hint only)
//   3. A conservative default (1920x1080)
//
// The native resolution is always placed first, followed by deduplicated
// fallback profiles. At boot GRUB still selects only an exact GOP-supported
// profile from this ordered list, so fallbacks remain essential.

import fs from 'node:fs';
import path from 'node:path';

import { LIMITS } from './config.mjs';

export const FALLBACK_PROFILES = Object.freeze([
  Object.freeze([1920, 1080]),
  Object.freeze([1280, 720]),
  Object.freeze([1024, 768]),
]);

export const DEFAULT_NATIVE = Object.freeze([1920, 1080]);

export class ProfileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProfileError';
  }
}

export function profileLabel(width, height) {
  return `${width}x${height}`;
}

export function validateProfileDims(width, height, where = 'profile') {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new ProfileError(`${where}: dimensions must be positive integers`);
  }
  if (width > LIMITS.maxDimension || height > LIMITS.maxDimension) {
    throw new ProfileError(
      `${where}: ${width}x${height} exceeds the GRUB limit of ${LIMITS.maxDimension}px per axis`,
    );
  }
  if (width * height > LIMITS.maxPixels) {
    throw new ProfileError(
      `${where}: ${width}x${height} exceeds the GRUB limit of ${LIMITS.maxPixels} pixels`,
    );
  }
  return { width, height, label: profileLabel(width, height) };
}

export function parseModeLine(line) {
  const m = /^([0-9]+)x([0-9]+)$/.exec(String(line).trim());
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return null;
  }
  return { width, height };
}

// Parse a Linux DRM `modes` file. The first line is the preferred mode.
export function parseDrmModes(text) {
  const out = [];
  const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const mode = parseModeLine(line);
    if (!mode) continue;
    const label = profileLabel(mode.width, mode.height);
    if (seen.has(label)) continue;
    seen.add(label);
    out.push(mode);
  }
  return out;
}

// Parse the preferred detailed timing from base EDID (and CTA extension DTDs
// if the base block has no timing). Returns {width, height} or null.
export function parseEdidPreferred(buffer) {
  if (!buffer || buffer.length < 128) return null;
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const header = [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00];
  for (let i = 0; i < header.length; i++) {
    if (bytes[i] !== header[i]) return null;
  }

  const timingFromDescriptor = (offset) => {
    const pixelClock = bytes.readUInt16LE(offset);
    // A pixel clock of 0 marks a display descriptor, not a detailed timing.
    if (pixelClock === 0) return null;
    const hActive = bytes[offset + 2] + ((bytes[offset + 4] & 0xf0) << 4);
    const vActive = bytes[offset + 5] + ((bytes[offset + 7] & 0xf0) << 4);
    if (hActive < 320 || vActive < 200) return null;
    return { width: hActive, height: vActive };
  };

  // Preferred timing is the first DTD in the base block (offsets 54..125).
  for (const offset of [54, 72, 90, 108]) {
    const timing = timingFromDescriptor(offset);
    if (timing) return timing;
  }

  // No base-block timing: scan CTA-861 extension blocks for their first DTD.
  const blocks = Math.floor(bytes.length / 128);
  for (let block = 1; block < blocks; block++) {
    const base = block * 128;
    if (bytes[base] !== 0x02) continue; // CTA extension tag
    const dtdOffset = bytes[base + 2];
    if (dtdOffset < 4) continue; // no DTDs present
    const start = base + dtdOffset;
    const end = base + 127;
    for (let offset = start; offset + 18 <= end; offset += 18) {
      const timing = timingFromDescriptor(offset);
      if (timing) return timing;
    }
  }
  return null;
}

function connectorPriority(name) {
  if (/eDP|LVDS|DSI/i.test(name)) return 0;
  if (/HDMI|DP|DVI/i.test(name)) return 1;
  return 2;
}

// Read DRM connector state from a sysfs-like directory.
export function readDrmConnectors(drmRoot = '/sys/class/drm') {
  const connectors = [];
  let entries;
  try {
    entries = fs.readdirSync(drmRoot, { withFileTypes: true });
  } catch {
    return connectors;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!/^card\d+-/.test(entry.name)) continue;
    if (/-Writeback$/i.test(entry.name)) continue;
    const dir = path.join(drmRoot, entry.name);
    let status;
    try {
      status = fs.readFileSync(path.join(dir, 'status'), 'utf8').trim();
    } catch {
      status = 'connected';
    }
    if (status !== 'connected') continue;
    let modes = [];
    try {
      modes = parseDrmModes(fs.readFileSync(path.join(dir, 'modes'), 'utf8'));
    } catch {
      // no modes file
    }
    let edidPreferred = null;
    try {
      edidPreferred = parseEdidPreferred(fs.readFileSync(path.join(dir, 'edid')));
    } catch {
      // no edid
    }
    if (!edidPreferred && modes.length === 0) continue;
    connectors.push({
      name: entry.name,
      status,
      modes,
      edidPreferred,
      priority: connectorPriority(entry.name),
    });
  }
  connectors.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  return connectors;
}

function parseHint(hint) {
  if (!hint) return null;
  if (Array.isArray(hint) && hint.length === 2) {
    return { width: Number(hint[0]), height: Number(hint[1]) };
  }
  if (typeof hint === 'object') {
    return { width: Number(hint.width), height: Number(hint.height) };
  }
  return null;
}

// Detect the native display resolution. Browser information is only used
// when no Linux display information is available.
export function detectNative({ drmRoot = '/sys/class/drm', browserHint = null } = {}) {
  const notes = [];
  const connectors = readDrmConnectors(drmRoot);
  for (const connector of connectors) {
    if (connector.edidPreferred) {
      try {
        validateProfileDims(connector.edidPreferred.width, connector.edidPreferred.height, 'EDID');
        notes.push(`${connector.name}: preferred EDID timing ${connector.edidPreferred.width}x${connector.edidPreferred.height}`);
        return {
          native: { width: connector.edidPreferred.width, height: connector.edidPreferred.height },
          source: 'drm-edid',
          connector: connector.name,
          notes,
        };
      } catch (err) {
        notes.push(`${connector.name}: ignored EDID timing (${err.message})`);
      }
    }
    if (connector.modes.length > 0) {
      const mode = connector.modes[0];
      try {
        validateProfileDims(mode.width, mode.height, 'DRM mode');
        notes.push(`${connector.name}: preferred DRM mode ${mode.width}x${mode.height}`);
        return {
          native: { width: mode.width, height: mode.height },
          source: 'drm-modes',
          connector: connector.name,
          notes,
        };
      } catch (err) {
        notes.push(`${connector.name}: ignored DRM mode (${err.message})`);
      }
    }
  }

  const hint = parseHint(browserHint);
  if (hint) {
    try {
      validateProfileDims(hint.width, hint.height, 'browser display hint');
      notes.push(`no Linux DRM information; using browser display hint ${hint.width}x${hint.height}`);
      return { native: hint, source: 'browser', connector: null, notes };
    } catch (err) {
      notes.push(`ignored browser display hint: ${err.message}`);
    }
  }

  notes.push('no display information detected; using conservative default 1920x1080');
  return {
    native: { width: DEFAULT_NATIVE[0], height: DEFAULT_NATIVE[1] },
    source: 'default',
    connector: null,
    notes,
  };
}

// Build the ordered, deduplicated profile plan: native first, then fallbacks.
export function buildProfilePlan(native, fallbacks = FALLBACK_PROFILES) {
  const hint = parseHint(native);
  if (!hint) throw new ProfileError('native resolution is required');
  const first = validateProfileDims(hint.width, hint.height, 'native resolution');
  const out = [first];
  const seen = new Set([first.label]);
  for (const entry of fallbacks) {
    const fb = parseHint(entry);
    if (!fb) continue;
    let validated;
    try {
      validated = validateProfileDims(fb.width, fb.height, 'fallback profile');
    } catch {
      continue;
    }
    if (seen.has(validated.label)) continue;
    seen.add(validated.label);
    out.push(validated);
    if (out.length >= LIMITS.maxProfiles) break;
  }
  return out;
}

export function planDisplayProfiles({ drmRoot = '/sys/class/drm', browserHint = null, fallbacks = FALLBACK_PROFILES } = {}) {
  const detected = detectNative({ drmRoot, browserHint });
  const profiles = buildProfilePlan(detected.native, fallbacks);
  return {
    native: detected.native,
    source: detected.source,
    connector: detected.connector,
    profiles,
    notes: detected.notes,
  };
}

export function manualProfilePlan(native, fallbacks = FALLBACK_PROFILES) {
  const hint = parseHint(native);
  if (!hint) throw new ProfileError('manual native resolution requires width and height');
  validateProfileDims(hint.width, hint.height, 'native resolution');
  return {
    native: { width: hint.width, height: hint.height },
    source: 'manual',
    connector: null,
    profiles: buildProfilePlan(hint, fallbacks),
    notes: [],
  };
}

export function profilesToArrays(profiles) {
  return profiles.map((p) => [p.width, p.height]);
}

export function validateProfileList(items, native = null) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ProfileError('profiles must be a non-empty list');
  }
  if (items.length > LIMITS.maxProfiles) {
    throw new ProfileError(`too many profiles (${items.length}, max ${LIMITS.maxProfiles})`);
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < items.length; i++) {
    let w;
    let h;
    const entry = items[i];
    if (typeof entry === 'string') {
      const m = /^([0-9]+)x([0-9]+)$/i.exec(entry.trim());
      if (!m) throw new ProfileError(`profiles[${i}]: expected WxH like "1920x1080"`);
      w = Number(m[1]);
      h = Number(m[2]);
    } else if (Array.isArray(entry) && entry.length === 2) {
      w = Number(entry[0]);
      h = Number(entry[1]);
    } else if (entry && typeof entry === 'object') {
      w = Number(entry.width);
      h = Number(entry.height);
    } else {
      throw new ProfileError(`profiles[${i}]: expected WxH, [width, height] or {width, height}`);
    }
    const profile = validateProfileDims(w, h, `profiles[${i}]`);
    if (seen.has(profile.label)) {
      throw new ProfileError(`profiles: duplicate profile ${profile.label}`);
    }
    seen.add(profile.label);
    out.push(profile);
  }
  if (native) {
    const hint = parseHint(native);
    if (!hint) throw new ProfileError('native resolution is invalid');
    validateProfileDims(hint.width, hint.height, 'native resolution');
    if (out[0].label !== profileLabel(hint.width, hint.height)) {
      throw new ProfileError(
        `profiles: native resolution ${hint.width}x${hint.height} must be the first profile (got ${out[0].label})`,
      );
    }
  }
  return out;
}
