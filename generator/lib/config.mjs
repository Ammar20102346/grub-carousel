// Configuration loading and validation for carousel-gen.
//
// The limits mirror the runtime manifest parser in src/grub/carousel.c so a
// generated bundle is always accepted by the Phase 0+ GRUB module.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const LIMITS = Object.freeze({
  maxCards: 64,
  maxProfiles: 16,
  maxIdLength: 63,
  maxPathLength: 255,
  maxDimension: 8192,
  maxPixels: 33554432,
  maxTimeoutSeconds: 86400,
  maxWaitMs: 60000,
  maxPageTimeoutMs: 300000,
});

export const DEFAULT_PROFILES = Object.freeze([
  [2560, 1440],
  [1920, 1080],
  [1024, 768],
]);

const ID_RE = /^[A-Za-z0-9_.-]{1,63}$/;
const PROFILE_KEY_RE = /^[0-9]+x[0-9]+$/i;
const URL_RE = /^(https?|file):\/\//i;

const ROOT_KEYS = new Set([
  'bundle_path',
  'profiles',
  'default',
  'timeout',
  'cards',
  'allow_network',
  'wait_ms',
  'timeout_ms',
  'animations',
]);

const CARD_KEYS = new Set(['id', 'title', 'subtitle', 'action', 'page']);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function isValidId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

export function isPrintableToken(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function expectPlainObject(value, where) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigError(`${where} must be an object`);
  }
}

function parseProfileEntry(entry, index, where) {
  let width;
  let height;

  if (typeof entry === 'string') {
    const m = /^([0-9]+)x([0-9]+)$/i.exec(entry.trim());
    if (!m) {
      throw new ConfigError(`${where}[${index}]: expected WxH like "2560x1440"`);
    }
    width = Number(m[1]);
    height = Number(m[2]);
  } else if (Array.isArray(entry) && entry.length === 2) {
    width = Number(entry[0]);
    height = Number(entry[1]);
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      throw new ConfigError(`${where}[${index}]: width and height must be integers`);
    }
  } else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    width = Number(entry.width);
    height = Number(entry.height);
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      throw new ConfigError(`${where}[${index}]: width and height must be integers`);
    }
  } else {
    throw new ConfigError(
      `${where}[${index}]: expected "WxH", [width, height] or {width, height}`,
    );
  }

  if (width < 1 || height < 1) {
    throw new ConfigError(`${where}[${index}]: dimensions must be positive`);
  }
  if (width > LIMITS.maxDimension || height > LIMITS.maxDimension) {
    throw new ConfigError(
      `${where}[${index}]: dimensions exceed the GRUB limit of ${LIMITS.maxDimension}px per axis`,
    );
  }
  if (width * height > LIMITS.maxPixels) {
    throw new ConfigError(
      `${where}[${index}]: ${width}x${height} exceeds the GRUB limit of ${LIMITS.maxPixels} pixels`,
    );
  }

  return { width, height, label: `${width}x${height}` };
}

export function parseSize(spec) {
  try {
    return parseProfileEntry(spec, 0, 'size');
  } catch (err) {
    if (err instanceof ConfigError) {
      throw new ConfigError(err.message.replace(/^size\[0\]: /, '--size: '));
    }
    throw err;
  }
}

function validateAction(action, where) {
  if (typeof action !== 'string' || !isPrintableToken(action)) {
    throw new ConfigError(`${where}: action must be a non-empty token`);
  }
  if (action === 'fwsetup' || action === 'shutdown') return action;
  if (action.startsWith('entry:')) {
    const target = action.slice('entry:'.length);
    if (!isValidId(target)) {
      throw new ConfigError(
        `${where}: invalid menu entry id in action "${action}" (use [A-Za-z0-9_.-], max 63 chars)`,
      );
    }
    return action;
  }
  throw new ConfigError(
    `${where}: unknown action "${action}" (expected "entry:<id>", "fwsetup" or "shutdown")`,
  );
}

export function resolvePageSpec(spec, configDir, where) {
  if (typeof spec !== 'string' || spec.trim() === '') {
    throw new ConfigError(`${where}: page must be a non-empty file path or URL`);
  }
  const trimmed = spec.trim();

  if (URL_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'file:') {
        const filePath = decodeURIComponent(parsed.pathname);
        if (!fs.existsSync(filePath)) {
          throw new ConfigError(`${where}: page file not found: ${filePath}`);
        }
      }
      return { href: parsed.href, display: trimmed };
    } catch (err) {
      if (err instanceof ConfigError) throw err;
      throw new ConfigError(`${where}: invalid URL "${trimmed}": ${err.message}`);
    }
  }

  const abs = path.resolve(configDir, trimmed);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new ConfigError(`${where}: page file not found: ${abs}`);
  }
  if (!stat.isFile()) {
    throw new ConfigError(`${where}: page path is not a file: ${abs}`);
  }
  return { href: pathToFileURL(abs).href, display: abs };
}

export function resolvePageForProfile(card, profileLabel) {
  if (card.page.byProfile && card.page.byProfile[profileLabel]) {
    return card.page.byProfile[profileLabel];
  }
  if (card.page.default) return card.page.default;
  throw new ConfigError(
    `card "${card.id}": no page configured for profile ${profileLabel} (and no "default" entry)`,
  );
}

export function manifestImagePath(bundlePath, profile, index, id) {
  const base = bundlePath === '/' ? '' : bundlePath.replace(/\/+$/, '');
  return `${base}/${profile.width}x${profile.height}/card-${String(index).padStart(2, '0')}-${id}.png`;
}

export function loadConfig(configPath, cliOverrides = {}) {
  const absConfig = path.resolve(configPath);
  const configDir = path.dirname(absConfig);

  let raw;
  try {
    raw = fs.readFileSync(absConfig, 'utf8');
  } catch (err) {
    throw new ConfigError(`cannot read config ${absConfig}: ${err.message}`);
  }

  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`config ${absConfig} is not valid JSON: ${err.message}`);
  }

  expectPlainObject(cfg, 'config');
  for (const key of Object.keys(cfg)) {
    if (!ROOT_KEYS.has(key)) {
      throw new ConfigError(`config: unknown field "${key}"`);
    }
  }

  // Profiles
  let profileEntries = cfg.profiles ?? DEFAULT_PROFILES;
  if (!Array.isArray(profileEntries) || profileEntries.length === 0) {
    throw new ConfigError('config: "profiles" must be a non-empty array');
  }
  if (profileEntries.length > LIMITS.maxProfiles) {
    throw new ConfigError(
      `config: too many profiles (${profileEntries.length}, max ${LIMITS.maxProfiles})`,
    );
  }
  const profiles = [];
  const seenProfiles = new Set();
  profileEntries.forEach((entry, i) => {
    const profile = parseProfileEntry(entry, i, 'config.profiles');
    if (seenProfiles.has(profile.label)) {
      throw new ConfigError(`config.profiles: duplicate profile ${profile.label}`);
    }
    seenProfiles.add(profile.label);
    profiles.push(profile);
  });
  const profileLabels = new Set(profiles.map((p) => p.label));

  // Bundle path
  const bundlePath =
    typeof cfg.bundle_path === 'string' ? cfg.bundle_path : '/boot/grub/carousel';
  if (!bundlePath.startsWith('/')) {
    throw new ConfigError('config.bundle_path: must be an absolute GRUB path starting with "/"');
  }
  const normalizedBundlePath = bundlePath === '/' ? '/' : bundlePath.replace(/\/+$/, '');
  if (!isPrintableToken(normalizedBundlePath)) {
    throw new ConfigError(
      'config.bundle_path: must contain printable ASCII without spaces (GRUB manifest token)',
    );
  }
  if (normalizedBundlePath.length > LIMITS.maxPathLength) {
    throw new ConfigError('config.bundle_path: path is too long');
  }

  // Timeout
  const timeout = cfg.timeout ?? 0;
  if (
    !Number.isInteger(timeout) ||
    timeout < 0 ||
    timeout > LIMITS.maxTimeoutSeconds
  ) {
    throw new ConfigError(
      `config.timeout: expected an integer between 0 and ${LIMITS.maxTimeoutSeconds}`,
    );
  }

  // Options (config, overridable from CLI)
  const defaultId = cfg.default;
  if (!isValidId(defaultId)) {
    throw new ConfigError(
      'config.default: required card id using [A-Za-z0-9_.-], max 63 chars',
    );
  }

  const allowNetwork = Boolean(
    cliOverrides.allowNetwork ?? cfg.allow_network ?? false,
  );
  if (
    cliOverrides.allowNetwork === undefined &&
    cfg.allow_network !== undefined &&
    typeof cfg.allow_network !== 'boolean'
  ) {
    throw new ConfigError('config.allow_network: expected true or false');
  }

  const waitMs = cliOverrides.waitMs ?? cfg.wait_ms ?? 0;
  if (
    !Number.isInteger(waitMs) ||
    waitMs < 0 ||
    waitMs > LIMITS.maxWaitMs
  ) {
    throw new ConfigError(
      `config.wait_ms: expected an integer between 0 and ${LIMITS.maxWaitMs}`,
    );
  }

  const timeoutMs = cliOverrides.timeoutMs ?? cfg.timeout_ms ?? 30000;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1000 ||
    timeoutMs > LIMITS.maxPageTimeoutMs
  ) {
    throw new ConfigError(
      `config.timeout_ms: expected an integer between 1000 and ${LIMITS.maxPageTimeoutMs}`,
    );
  }

  const animations = cfg.animations ?? 'disabled';
  if (animations !== 'disabled' && animations !== 'allow') {
    throw new ConfigError('config.animations: expected "disabled" or "allow"');
  }

  // Cards
  if (!Array.isArray(cfg.cards) || cfg.cards.length === 0) {
    throw new ConfigError('config.cards: must be a non-empty array');
  }
  if (cfg.cards.length > LIMITS.maxCards) {
    throw new ConfigError(
      `config.cards: too many cards (${cfg.cards.length}, max ${LIMITS.maxCards})`,
    );
  }

  const cards = [];
  const seenIds = new Set();
  cfg.cards.forEach((entry, i) => {
    const where = `config.cards[${i}]`;
    expectPlainObject(entry, where);
    for (const key of Object.keys(entry)) {
      if (!CARD_KEYS.has(key)) {
        throw new ConfigError(`${where}: unknown field "${key}"`);
      }
    }

    const id = entry.id;
    if (!isValidId(id)) {
      throw new ConfigError(
        `${where}.id: required id using [A-Za-z0-9_.-], max 63 chars`,
      );
    }
    if (seenIds.has(id)) {
      throw new ConfigError(`${where}: duplicate card id "${id}"`);
    }
    seenIds.add(id);

    const title = entry.title === undefined ? id : entry.title;
    if (typeof title !== 'string' || title.length === 0) {
      throw new ConfigError(`${where}.title: expected a non-empty string`);
    }
    const subtitle = entry.subtitle === undefined ? '' : entry.subtitle;
    if (typeof subtitle !== 'string') {
      throw new ConfigError(`${where}.subtitle: expected a string`);
    }

    const action = validateAction(entry.action, `${where}.action`);

    // Resolve page(s), either a single path/URL or a { "WxH": ..., "default": ... } map.
    let pageSpec;
    if (typeof entry.page === 'string') {
      pageSpec = {
        default: resolvePageSpec(entry.page, configDir, `${where}.page`),
        byProfile: null,
      };
    } else if (entry.page !== null && typeof entry.page === 'object' && !Array.isArray(entry.page)) {
      const byProfile = {};
      let fallback = null;
      for (const [key, value] of Object.entries(entry.page)) {
        if (key !== 'default' && !profileLabels.has(key)) {
          throw new ConfigError(
            `${where}.page: unknown profile key "${key}" (profiles: ${[...profileLabels].join(', ')})`,
          );
        }
        const resolved = resolvePageSpec(value, configDir, `${where}.page.${key}`);
        if (key === 'default') fallback = resolved;
        else byProfile[key] = resolved;
      }
      for (const profile of profiles) {
        if (!byProfile[profile.label] && !fallback) {
          throw new ConfigError(
            `${where}.page: missing page for profile ${profile.label} (add it or a "default")`,
          );
        }
      }
      pageSpec = { default: fallback, byProfile };
    } else {
      throw new ConfigError(
        `${where}.page: required HTML file path or URL (string, or {"WxH": ...} map)`,
      );
    }

    const imagePathByProfile = {};
    for (const profile of profiles) {
      const imagePath = manifestImagePath(normalizedBundlePath, profile, i, id);
      if (!isPrintableToken(imagePath) || imagePath.length > LIMITS.maxPathLength) {
        throw new ConfigError(
          `${where}: generated GRUB image path is invalid or too long (${imagePath})`,
        );
      }
      imagePathByProfile[profile.label] = imagePath;
    }

    cards.push({
      id,
      title,
      subtitle,
      action,
      sourceType: 'html',
      sourcePath: null,
      image: null,
      page: pageSpec,
      imagePathByProfile,
    });
  });

  const defaultCard = cards.find((card) => card.id === defaultId);
  if (!defaultCard) {
    throw new ConfigError(
      `config.default: card "${defaultId}" is not listed in config.cards`,
    );
  }

  const config = {
    configPath: absConfig,
    configDir,
    profiles,
    bundlePath: normalizedBundlePath,
    defaultId,
    timeout,
    allowNetwork,
    waitMs,
    timeoutMs,
    animations,
    cards,
  };

  return config;
}

export function cardMeta(config, profile, index) {
  const cards = config.cards;
  const total = cards.length;
  const card = cards[index];
  const left = cards[(index - 1 + total) % total];
  const right = cards[(index + 1) % total];
  const def = cards.find((c) => c.id === config.defaultId);
  return {
    id: card.id,
    title: card.title,
    subtitle: card.subtitle,
    action: card.action,
    index,
    position: index + 1,
    total,
    isDefault: card.id === config.defaultId,
    timeout: config.timeout,
    profile: {
      width: profile.width,
      height: profile.height,
      label: `${profile.width} × ${profile.height}`,
    },
    left: { id: left.id, title: left.title },
    right: { id: right.id, title: right.title },
    default: { id: def.id, title: def.title },
  };
}
