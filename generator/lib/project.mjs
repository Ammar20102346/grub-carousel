// Versioned local-builder project model and compiler.
//
// project.json (schema "grub-carousel-project", version 1) holds the user's
// ordered cards, manually assigned boot targets, default/timeout, display
// profiles and image choices. compileProject() turns it into the existing
// GRUB bundle format (manifest.txt + PNGs) plus generated grub.cfg /
// original.cfg files around the prebuilt, ready-to-sign GRUBX64.EFI payload.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ConfigError, isValidId, manifestImagePath, parseSize } from './config.mjs';
import { ImageSourceError, inspectImage, isSupportedImagePath } from './image.mjs';
import { BundleRenderError, ImageUpscaleError, findImageUpscaleConflicts, generateBundle } from './bundle.mjs';
import { PngError } from './png.mjs';
import { ProfileError, validateProfileList } from './profiles.mjs';
import { RenderError } from './render.mjs';
import {
  BUNDLE_GRUB_PATH,
  TargetError,
  cleanLabel,
  generateGrubCfg,
  generateOriginalCfg,
  manifestActionForCard,
  normalizeBootTarget,
  targetLabel,
} from './targets.mjs';

export const PROJECT_SCHEMA = 'grub-carousel-project';
export const PROJECT_VERSION = 1;
export const MAX_CARDS = 64;
export const MAX_TITLE = 120;

export const PROFILE_SOURCES = Object.freeze(['drm-edid', 'drm-modes', 'browser', 'manual', 'default']);

export class ProjectError extends Error {
  constructor(message, { code = 'PROJECT_ERROR', hint = '', cardId = null, cardTitle = null, profile = null, cause = null } = {}) {
    super(message);
    this.name = 'ProjectError';
    this.code = code;
    this.hint = hint;
    this.cardId = cardId;
    this.cardTitle = cardTitle;
    this.profile = profile;
    this.cause = cause;
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function atomicWrite(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
}

function assertString(value, where, { min = 0, max = Infinity } = {}) {
  if (typeof value !== 'string') throw new ProjectError(`${where} must be a string`, { code: 'INVALID_PROJECT' });
  if (value.length < min) throw new ProjectError(`${where} must not be empty`, { code: 'INVALID_PROJECT' });
  if (value.length > max) throw new ProjectError(`${where} is too long (max ${max} characters)`, { code: 'INVALID_PROJECT' });
  return value;
}

export function normalizeTitle(value, where = 'title') {
  if (typeof value !== 'string') throw new ProjectError(`${where} must be a string`, { code: 'INVALID_PROJECT' });
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length === 0) throw new ProjectError(`${where} must not be empty`, { code: 'INVALID_PROJECT' });
  if (text.length > MAX_TITLE) {
    throw new ProjectError(`${where} is too long (max ${MAX_TITLE} characters)`, { code: 'INVALID_PROJECT' });
  }
  return text;
}

function normalizeProjectId(id) {
  assertString(id, 'project.id', { min: 3, max: 64 });
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(id)) {
    throw new ProjectError('project.id must use lowercase letters, digits and dashes', { code: 'INVALID_PROJECT' });
  }
  return id;
}

// Project source paths are relative. The compiler enforces containment inside
// the project folder for app projects (`containSources`), while trusted CLI
// descriptors (for example boot-entry/sample-project.json) may reference
// relative files such as ../generator/examples/pages/arch.html.
function normalizeSourcePath(value, where) {
  assertString(value, where, { min: 1, max: 512 });
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new ProjectError(`${where} must be a relative path`, { code: 'INVALID_PROJECT' });
  }
  if (normalized.split('/').some((segment) => segment === '' || segment === '.')) {
    throw new ProjectError(`${where} must not contain empty or "." segments`, { code: 'INVALID_PROJECT' });
  }
  return normalized;
}

function normalizeImageOptions(raw, where) {
  if (raw === null || raw === undefined) {
    throw new ProjectError(`${where} is required for image cards`, { code: 'INVALID_PROJECT' });
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectError(`${where} must be an object`, { code: 'INVALID_PROJECT' });
  }
  const background = raw.background === undefined ? 'blur' : raw.background;
  if (background !== 'neutral' && background !== 'blur') {
    throw new ProjectError(`${where}.background must be "neutral" or "blur"`, { code: 'INVALID_PROJECT' });
  }
  if (raw.fit !== undefined && raw.fit !== 'contain') {
    throw new ProjectError(`${where}.fit must be "contain" (images are never stretched or cropped)`, {
      code: 'INVALID_PROJECT',
    });
  }
  if (raw.allowUpscale !== undefined && typeof raw.allowUpscale !== 'boolean') {
    throw new ProjectError(`${where}.allowUpscale must be true or false`, { code: 'INVALID_PROJECT' });
  }
  const excludeProfiles = raw.excludeProfiles === undefined ? [] : raw.excludeProfiles;
  if (!Array.isArray(excludeProfiles) || excludeProfiles.some((v) => typeof v !== 'string')) {
    throw new ProjectError(`${where}.excludeProfiles must be a list of profile labels`, { code: 'INVALID_PROJECT' });
  }
  const excluded = [];
  const seen = new Set();
  for (const label of excludeProfiles) {
    let parsed;
    try {
      parsed = parseSize(label);
    } catch {
      throw new ProjectError(`${where}.excludeProfiles: invalid profile label "${label}"`, {
        code: 'INVALID_PROJECT',
      });
    }
    if (!seen.has(parsed.label)) {
      seen.add(parsed.label);
      excluded.push(parsed.label);
    }
  }
  for (const key of ['sourceWidth', 'sourceHeight']) {
    if (!Number.isInteger(raw[key]) || raw[key] < 1) {
      throw new ProjectError(`${where}.${key} must be a positive integer`, { code: 'INVALID_PROJECT' });
    }
  }
  if (!['png', 'jpeg', 'webp'].includes(raw.format)) {
    throw new ProjectError(`${where}.format must be "png", "jpeg" or "webp"`, { code: 'INVALID_PROJECT' });
  }
  return {
    fit: 'contain',
    background,
    allowUpscale: Boolean(raw.allowUpscale),
    excludeProfiles: excluded,
    sourceWidth: raw.sourceWidth,
    sourceHeight: raw.sourceHeight,
    format: raw.format,
  };
}

function normalizeTimeout(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectError('project.timeout must be an object', { code: 'INVALID_PROJECT' });
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new ProjectError('project.timeout.enabled must be true or false', { code: 'INVALID_PROJECT' });
  }
  const seconds = raw.seconds;
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86400) {
    throw new ProjectError('project.timeout.seconds must be an integer between 0 and 86400', {
      code: 'INVALID_PROJECT',
    });
  }
  if (enabled && seconds === 0) {
    throw new ProjectError('project.timeout: automatic boot timeout must be at least 1 second when enabled', {
      code: 'INVALID_PROJECT',
    });
  }
  return { enabled, seconds };
}

function normalizeProfiles(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectError('project.profiles must be an object', { code: 'INVALID_PROJECT' });
  }
  const source = raw.source === undefined ? 'default' : raw.source;
  if (!PROFILE_SOURCES.includes(source)) {
    throw new ProjectError(`project.profiles.source must be one of ${PROFILE_SOURCES.join(', ')}`, {
      code: 'INVALID_PROJECT',
    });
  }
  let native;
  if (Array.isArray(raw.native) && raw.native.length === 2) {
    native = [Number(raw.native[0]), Number(raw.native[1])];
  } else if (raw.native && typeof raw.native === 'object') {
    native = [Number(raw.native.width), Number(raw.native.height)];
  } else {
    throw new ProjectError('project.profiles.native must be [width, height]', { code: 'INVALID_PROJECT' });
  }
  let items;
  try {
    items = validateProfileList(raw.items, native).map((p) => [p.width, p.height]);
  } catch (err) {
    if (err instanceof ProfileError) {
      throw new ProjectError(`project.profiles: ${err.message}`, { code: 'INVALID_PROJECT' });
    }
    throw err;
  }
  return { source, native, items };
}

function normalizeAdvanced(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectError('project.advanced must be an object', { code: 'INVALID_PROJECT' });
  }
  const allowNetwork = raw.allowNetwork === undefined ? false : raw.allowNetwork;
  if (typeof allowNetwork !== 'boolean') {
    throw new ProjectError('project.advanced.allowNetwork must be true or false', { code: 'INVALID_PROJECT' });
  }
  const waitMs = raw.waitMs === undefined ? 0 : raw.waitMs;
  if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 60000) {
    throw new ProjectError('project.advanced.waitMs must be an integer between 0 and 60000', {
      code: 'INVALID_PROJECT',
    });
  }
  const animations = raw.animations === undefined ? 'disabled' : raw.animations;
  if (animations !== 'disabled' && animations !== 'allow') {
    throw new ProjectError('project.advanced.animations must be "disabled" or "allow"', {
      code: 'INVALID_PROJECT',
    });
  }
  return { allowNetwork, waitMs, animations };
}

const PROJECT_KEYS = new Set([
  'schema',
  'version',
  'id',
  'title',
  'createdAt',
  'updatedAt',
  'cards',
  'defaultCardId',
  'timeout',
  'profiles',
  'advanced',
  'generated',
]);
const CARD_KEYS = new Set(['id', 'sourceType', 'source', 'title', 'bootTarget', 'image']);
const IMAGE_KEYS = new Set([
  'fit',
  'background',
  'allowUpscale',
  'excludeProfiles',
  'sourceWidth',
  'sourceHeight',
  'format',
]);

// Validate and normalize a project object. Throws ProjectError with a
// user-facing message. Extra unknown fields are rejected to keep the on-disk
// model versioned and predictable.
export function validateProject(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectError('project must be an object', { code: 'INVALID_PROJECT' });
  }
  for (const key of Object.keys(raw)) {
    if (!PROJECT_KEYS.has(key)) {
      throw new ProjectError(`project: unknown field "${key}"`, { code: 'INVALID_PROJECT' });
    }
  }
  if (raw.schema !== PROJECT_SCHEMA) {
    throw new ProjectError(`project.schema must be "${PROJECT_SCHEMA}"`, { code: 'INVALID_PROJECT' });
  }
  if (raw.version !== PROJECT_VERSION) {
    throw new ProjectError(`project.version must be ${PROJECT_VERSION}`, { code: 'INVALID_PROJECT' });
  }
  const id = normalizeProjectId(raw.id);
  const title = normalizeTitle(raw.title, 'project.title');

  if (!Array.isArray(raw.cards)) {
    throw new ProjectError('project.cards must be a list', { code: 'INVALID_PROJECT' });
  }
  if (raw.cards.length > MAX_CARDS) {
    throw new ProjectError(`project.cards: too many cards (${raw.cards.length}, max ${MAX_CARDS})`, {
      code: 'INVALID_PROJECT',
    });
  }
  const cards = [];
  const seenIds = new Set();
  const seenSources = new Set();
  raw.cards.forEach((card, i) => {
    const where = `project.cards[${i}]`;
    if (card === null || typeof card !== 'object' || Array.isArray(card)) {
      throw new ProjectError(`${where} must be an object`, { code: 'INVALID_PROJECT' });
    }
    for (const key of Object.keys(card)) {
      if (!CARD_KEYS.has(key)) {
        throw new ProjectError(`${where}: unknown field "${key}"`, { code: 'INVALID_PROJECT' });
      }
    }
    if (!isValidId(card.id)) {
      throw new ProjectError(`${where}.id must use [A-Za-z0-9_.-], max 63 chars`, { code: 'INVALID_PROJECT' });
    }
    if (seenIds.has(card.id)) {
      throw new ProjectError(`${where}: duplicate card id "${card.id}"`, { code: 'INVALID_PROJECT' });
    }
    seenIds.add(card.id);
    if (card.sourceType !== 'html' && card.sourceType !== 'image') {
      throw new ProjectError(`${where}.sourceType must be "html" or "image"`, { code: 'INVALID_PROJECT' });
    }
    const source = normalizeSourcePath(card.source, `${where}.source`);
    if (seenSources.has(source)) {
      throw new ProjectError(`${where}: source "${source}" is already used by another card`, {
        code: 'INVALID_PROJECT',
      });
    }
    seenSources.add(source);
    const cardTitle = normalizeTitle(card.title, `${where}.title`);
    let bootTarget = null;
    try {
      bootTarget = normalizeBootTarget(card.bootTarget);
    } catch (err) {
      if (err instanceof TargetError) {
        throw new ProjectError(`${where} ("${cardTitle}").bootTarget: ${err.message}`, {
          code: err.code,
          cardId: card.id,
          cardTitle,
        });
      }
      throw err;
    }
    let image = null;
    if (card.sourceType === 'image') {
      if (card.image && typeof card.image === 'object' && !Array.isArray(card.image)) {
        for (const key of Object.keys(card.image)) {
          if (!IMAGE_KEYS.has(key)) {
            throw new ProjectError(`${where}.image: unknown field "${key}"`, { code: 'INVALID_PROJECT' });
          }
        }
      }
      image = normalizeImageOptions(card.image, `${where}.image`);
      if (!isSupportedImagePath(source)) {
        throw new ProjectError(`${where}.source must be a PNG, JPEG or WebP path`, { code: 'INVALID_PROJECT' });
      }
    } else if (card.image !== null && card.image !== undefined) {
      throw new ProjectError(`${where}.image is only valid for image cards`, { code: 'INVALID_PROJECT' });
    }
    cards.push({ id: card.id, sourceType: card.sourceType, source, title: cardTitle, bootTarget, image });
  });

  let defaultCardId = raw.defaultCardId === undefined ? null : raw.defaultCardId;
  if (cards.length === 0) {
    if (defaultCardId !== null) {
      throw new ProjectError('project.defaultCardId must be null when there are no cards', {
        code: 'INVALID_PROJECT',
      });
    }
  } else {
    if (!seenIds.has(defaultCardId)) {
      throw new ProjectError('project.defaultCardId must reference an existing card', {
        code: 'INVALID_PROJECT',
      });
    }
  }

  const timeout = normalizeTimeout(raw.timeout);
  const profiles = normalizeProfiles(raw.profiles);
  const advanced = normalizeAdvanced(raw.advanced);

  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : null;
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;

  let generated = null;
  if (raw.generated !== null && raw.generated !== undefined) {
    if (typeof raw.generated !== 'object' || Array.isArray(raw.generated)) {
      throw new ProjectError('project.generated must be an object or null', { code: 'INVALID_PROJECT' });
    }
    // Generated metadata is produced by the server; keep the known fields.
    generated = {
      buildId: typeof raw.generated.buildId === 'string' ? raw.generated.buildId : null,
      generatedAt: typeof raw.generated.generatedAt === 'string' ? raw.generated.generatedAt : null,
      payloadVersion: typeof raw.generated.payloadVersion === 'string' ? raw.generated.payloadVersion : null,
      profiles: Array.isArray(raw.generated.profiles) ? raw.generated.profiles.filter((p) => typeof p === 'string') : [],
      efiSha256: typeof raw.generated.efiSha256 === 'string' ? raw.generated.efiSha256 : null,
    };
  }

  return {
    schema: PROJECT_SCHEMA,
    version: PROJECT_VERSION,
    id,
    title,
    createdAt,
    updatedAt,
    cards,
    defaultCardId,
    timeout,
    profiles,
    advanced,
    generated,
  };
}

export function friendlyHintForError(err) {
  const message = String(err && err.message ? err.message : err);
  if (err && err.code === 'IMAGE_UPSCALE') {
    return 'Upload a larger image, enable "Allow upscaling" for this image card, or exclude that display profile.';
  }
  if (/blocked external request/i.test(message)) {
    return 'External network access is blocked by default. Bundle the page and its assets locally, or enable network access under Advanced settings.';
  }
  if (/timed out/i.test(message)) {
    return 'The page took too long to render. Simplify it, or increase the capture delay under Advanced settings.';
  }
  if (/could not load|ERR_FILE_NOT_FOUND|net::ERR/i.test(message)) {
    return 'Check the page and its assets were imported with the same relative folder structure, then try again.';
  }
  if (/HTTP [45][0-9][0-9]/i.test(message)) {
    return 'The page or one of its assets failed to load. Check the imported files and try again.';
  }
  if (/PNG|IHDR|IHDR/i.test(message)) {
    return 'The rendered image could not be converted to a GRUB-safe PNG. Try regenerating; if it persists, simplify the card.';
  }
  return 'Open the card preview, fix the page or image, and generate again.';
}

function resolveCardSource(projectDir, card, { containSources = false } = {}) {
  const resolvedRoot = path.resolve(projectDir);
  const abs = path.resolve(resolvedRoot, card.source);
  if (containSources) {
    let realRoot;
    let realFile;
    try {
      realRoot = fs.realpathSync(resolvedRoot);
      realFile = fs.realpathSync(abs);
    } catch {
      throw new ProjectError(
        `The source file for card "${card.title}" is missing (${card.source}). Re-import it and try again.`,
        { code: 'SOURCE_MISSING', cardId: card.id, cardTitle: card.title, hint: 'Re-import the HTML page or image for this card.' },
      );
    }
    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
      throw new ProjectError(`The source path for card "${card.title}" escapes the project folder.`, {
        code: 'SOURCE_OUTSIDE_PROJECT',
        cardId: card.id,
        cardTitle: card.title,
        hint: 'Re-import the file so it is stored inside the project.',
      });
    }
    const stat = fs.statSync(realFile);
    if (!stat.isFile()) {
      throw new ProjectError(`The source for card "${card.title}" is not a file.`, {
        code: 'SOURCE_MISSING',
        cardId: card.id,
        cardTitle: card.title,
        hint: 'Re-import this card.',
      });
    }
    return realFile;
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new ProjectError(
      `The source file for card "${card.title}" was not found: ${abs}`,
      { code: 'SOURCE_MISSING', cardId: card.id, cardTitle: card.title, hint: 'Check the project source path.' },
    );
  }
  if (!stat.isFile()) {
    throw new ProjectError(`The source for card "${card.title}" is not a file: ${abs}`, {
      code: 'SOURCE_MISSING',
      cardId: card.id,
      cardTitle: card.title,
    });
  }
  return abs;
}

export function readPayloadTemplate(payloadDir) {
  if (!payloadDir) {
    throw new ProjectError('The prebuilt GRUB payload is missing.', {
      code: 'PAYLOAD_MISSING',
      hint: 'Run scripts/build-boot-entry.sh or use the standalone release package that includes the payload.',
    });
  }
  const dir = path.resolve(payloadDir);
  const efiPath = path.join(dir, 'GRUBX64.EFI');
  if (!fs.existsSync(efiPath)) {
    throw new ProjectError(`The prebuilt GRUB payload was not found at ${efiPath}.`, {
      code: 'PAYLOAD_MISSING',
      hint: 'Run scripts/build-boot-entry.sh (release pipeline) to build the pinned GRUB payload, then try again.',
    });
  }
  const efi = fs.readFileSync(efiPath);
  if (efi.length < 2 || efi[0] !== 0x4d || efi[1] !== 0x5a) {
    throw new ProjectError('The prebuilt GRUB payload is not a valid PE/EFI executable.', {
      code: 'PAYLOAD_INVALID',
      hint: 'Rebuild the payload with scripts/build-boot-entry.sh.',
    });
  }
  let meta = {};
  const metaPath = path.join(dir, 'payload.json');
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch (err) {
      throw new ProjectError(`payload.json is not valid JSON: ${err.message}`, {
        code: 'PAYLOAD_INVALID',
        hint: 'Rebuild the payload with scripts/build-boot-entry.sh.',
      });
    }
  }
  const efiSha256 = crypto.createHash('sha256').update(efi).digest('hex');
  if (meta.efiSha256 && meta.efiSha256 !== efiSha256) {
    throw new ProjectError('The prebuilt GRUB payload does not match its recorded checksum.', {
      code: 'PAYLOAD_CHECKSUM',
      hint: 'Rebuild the payload with scripts/build-boot-entry.sh so payload.json and GRUBX64.EFI match.',
    });
  }
  return {
    dir,
    efiPath,
    efiSha256,
    efiBytes: efi.length,
    version: typeof meta.version === 'string' && meta.version ? meta.version : '1',
    meta,
  };
}

function walkFiles(root, base = root, out = []) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, entry.name);
    if (entry.isDirectory()) {
      walkFiles(abs, base, out);
    } else if (entry.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

export function checksumDirectory(rootDir, { exclude = [] } = {}) {
  const excluded = new Set(exclude);
  const files = {};
  for (const abs of walkFiles(rootDir).sort()) {
    const rel = path.relative(rootDir, abs).split(path.sep).join('/');
    if (excluded.has(rel)) continue;
    files[rel] = sha256File(abs);
  }
  return files;
}

function wrapCompileError(err) {
  if (err instanceof ProjectError) return err;
  if (err instanceof ImageUpscaleError) {
    return new ProjectError(err.message, {
      code: 'IMAGE_UPSCALE',
      hint: 'Upload a larger image, enable "Allow upscaling" for this image card, or exclude that display profile.',
      cardId: err.cardId,
      cardTitle: err.cardTitle,
      profile: err.profile ? err.profile.label : null,
      cause: err,
    });
  }
  if (err instanceof BundleRenderError) {
    const card = { id: err.cardId, title: err.cardTitle, profile: err.profile ? err.profile.label : null };
    return new ProjectError(err.message, {
      code: 'RENDER_FAILED',
      hint: friendlyHintForError(err),
      ...card,
      cause: err,
    });
  }
  if (err instanceof TargetError) {
    return new ProjectError(err.message, { code: err.code || 'INVALID_BOOT_TARGET', hint: 'Choose a valid boot target for the affected card.' });
  }
  if (err instanceof ConfigError || err instanceof RenderError || err instanceof PngError || err instanceof ImageSourceError || err instanceof ProfileError) {
    return new ProjectError(err.message, { code: 'RENDER_FAILED', hint: friendlyHintForError(err), cause: err });
  }
  return new ProjectError(`Generation failed: ${err && err.message ? err.message : String(err)}`, {
    code: 'INTERNAL',
    hint: 'Try generating again; if it keeps failing, check the affected card.',
    cause: err,
  });
}

/**
 * Compile a validated project into an ESP-ready payload directory.
 *
 * Output layout (outDir):
 *   GRUBX64.EFI            prebuilt payload template, copied verbatim
 *   grub.cfg               generated wrapper with ordered --modes
 *   original.cfg           generated fallback/target menu
 *   bundle/<profile>/...   manifests + GRUB-safe PNG cards + preview.html
 *   build-info.json        versions, profiles and SHA-256 checksums
 */
export async function compileProject({
  project,
  projectDir,
  sourceRoot = null,
  payloadDir,
  outDir,
  browser = null,
  verbose = false,
  onProgress = null,
  onWarning = null,
  containSources = false,
  log = null,
}) {
  const p = validateProject(project);
  if (p.cards.length === 0) {
    throw new ProjectError('Add at least one card before generating.', {
      code: 'NO_CARDS',
      hint: 'Import an HTML page, a project folder, a ZIP file, or images in Step 1.',
    });
  }
  const missingTargets = p.cards.filter((c) => !c.bootTarget);
  if (missingTargets.length > 0) {
    const names = missingTargets.map((c) => `"${c.title}"`).join(', ');
    throw new ProjectError(
      `Every card needs a boot target before generating. Choose one for: ${names}.`,
      {
        code: 'MISSING_BOOT_TARGET',
        cardId: missingTargets[0].id,
        cardTitle: missingTargets[0].title,
        hint: 'Go back to Step 2 and select a boot target for every card. Nothing is assigned automatically.',
      },
    );
  }

  const payload = readPayloadTemplate(payloadDir);

  let profiles;
  try {
    profiles = validateProfileList(p.profiles.items, p.profiles.native);
  } catch (err) {
    throw new ProjectError(err.message, { code: 'INVALID_PROFILES', hint: 'Correct the display resolution and try again.' });
  }

  // Image cards can exclude specific display profiles when the source is too
  // small; excluding a profile removes it from the generated bundle.
  const excluded = new Set();
  for (const card of p.cards) {
    if (card.sourceType === 'image' && card.image) {
      for (const label of card.image.excludeProfiles) excluded.add(label);
    }
  }
  const activeProfiles = profiles.filter((profile) => !excluded.has(profile.label));
  if (activeProfiles.length === 0) {
    throw new ProjectError(
      'Every display profile was excluded because of small images, so there is nothing to generate.',
      {
        code: 'ALL_PROFILES_EXCLUDED',
        hint: 'Allow upscaling for the affected image(s), upload larger images, or correct the native display resolution first.',
      },
    );
  }

  // Verify card sources and image metadata before doing expensive work.
  const resolvedSourceRoot = path.resolve(sourceRoot || projectDir);
  const sourcePaths = new Map();
  for (const card of p.cards) {
    const abs = resolveCardSource(resolvedSourceRoot, card, { containSources });
    sourcePaths.set(card.id, abs);
    if (card.sourceType === 'image') {
      let info;
      try {
        info = inspectImage(abs);
      } catch (err) {
        throw new ProjectError(`Image card "${card.title}" could not be read: ${err.message}`, {
          code: 'IMAGE_SOURCE',
          cardId: card.id,
          cardTitle: card.title,
          hint: 'Re-import this image card; PNG, JPEG and WebP are supported.',
        });
      }
      if (info.width !== card.image.sourceWidth || info.height !== card.image.sourceHeight) {
        throw new ProjectError(
          `Image card "${card.title}" changed since it was imported (now ${info.width}×${info.height}, expected ${card.image.sourceWidth}×${card.image.sourceHeight}).`,
          {
            code: 'IMAGE_CHANGED',
            cardId: card.id,
            cardTitle: card.title,
            hint: 'Remove and re-import this image card so its dimensions and upscaling choices are recalculated.',
          },
        );
      }
    }
  }

  const cards = p.cards.map((card, index) => {
    let action;
    try {
      action = manifestActionForCard(index, card.bootTarget);
    } catch (err) {
      throw wrapCompileError(err);
    }
    const imagePathByProfile = {};
    for (const profile of activeProfiles) {
      imagePathByProfile[profile.label] = manifestImagePath(BUNDLE_GRUB_PATH, profile, index, card.id);
    }
    return {
      id: card.id,
      title: card.title,
      subtitle: targetLabel(card.bootTarget),
      action,
      sourceType: card.sourceType,
      sourcePath: sourcePaths.get(card.id),
      image:
        card.sourceType === 'image'
          ? {
              background: card.image.background,
              allowUpscale: card.image.allowUpscale,
              sourceWidth: card.image.sourceWidth,
              sourceHeight: card.image.sourceHeight,
              format: card.image.format,
            }
          : null,
      imagePathByProfile,
      bootTarget: card.bootTarget,
    };
  });

  const config = {
    configPath: null,
    configDir: path.resolve(projectDir),
    profiles: activeProfiles,
    bundlePath: BUNDLE_GRUB_PATH,
    defaultId: p.defaultCardId,
    timeout: p.timeout.enabled ? p.timeout.seconds : 0,
    allowNetwork: p.advanced.allowNetwork,
    waitMs: p.advanced.waitMs,
    timeoutMs: 30000,
    animations: p.advanced.animations,
    cards,
  };

  const conflicts = findImageUpscaleConflicts(config);
  if (conflicts.length > 0) {
    const first = conflicts[0];
    const others = conflicts.length > 1 ? ` (${conflicts.length - 1} more profile/image combination(s) also need attention)` : '';
    throw new ProjectError(
      `Image card "${first.cardTitle}" is ${first.sourceWidth}×${first.sourceHeight}, smaller than the ${first.profile.label} profile; rendering it would upscale the image.${others}`,
      {
        code: 'IMAGE_UPSCALE',
        cardId: first.cardId,
        cardTitle: first.cardTitle,
        profile: first.profile.label,
        hint: `Upload a larger image, enable "Allow upscaling" for this image card, or exclude the ${first.profile.label} profile.`,
      },
    );
  }

  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(path.join(resolvedOut, 'bundle'), { recursive: true });

  let grubCfg;
  let originalCfg;
  try {
    grubCfg = generateGrubCfg(activeProfiles);
    originalCfg = generateOriginalCfg(p.cards);
  } catch (err) {
    throw wrapCompileError(err);
  }

  // Write generated configuration from fixed templates, then copy the
  // prebuilt payload verbatim and verify it was not altered.
  atomicWrite(path.join(resolvedOut, 'grub.cfg'), grubCfg);
  atomicWrite(path.join(resolvedOut, 'original.cfg'), originalCfg);
  const outEfi = path.join(resolvedOut, 'GRUBX64.EFI');
  fs.copyFileSync(payload.efiPath, outEfi);
  const copiedSha = sha256File(outEfi);
  if (copiedSha !== payload.efiSha256) {
    throw new ProjectError('The copied GRUB payload failed its checksum check.', {
      code: 'PAYLOAD_CHECKSUM',
      hint: 'Check free disk space and rebuild the payload if the problem persists.',
    });
  }

  let bundleResult;
  try {
    bundleResult = await generateBundle(config, {
      outDir: path.join(resolvedOut, 'bundle'),
      browser,
      verbose,
      onProgress,
      onWarning,
      log,
    });
  } catch (err) {
    throw wrapCompileError(err);
  }

  const buildId = `b-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(4).toString('hex')}`;
  const builtAt = new Date().toISOString();
  const files = checksumDirectory(resolvedOut, { exclude: ['build-info.json'] });
  const buildInfo = {
    schema: 'grub-carousel-build',
    version: 1,
    projectId: p.id,
    title: p.title,
    buildId,
    builtAt,
    payloadVersion: payload.version,
    efiSha256: payload.efiSha256,
    defaultCardId: p.defaultCardId,
    timeoutSeconds: config.timeout,
    profiles: activeProfiles.map((profile) => profile.label),
    cards: p.cards.map((card, index) => ({
      index,
      id: card.id,
      title: card.title,
      sourceType: card.sourceType,
      action: cards[index].action,
      bootTarget: card.bootTarget,
    })),
    grubCfgSha256: files['grub.cfg'],
    originalCfgSha256: files['original.cfg'],
    files,
  };
  atomicWrite(path.join(resolvedOut, 'build-info.json'), `${JSON.stringify(buildInfo, null, 2)}\n`);

  return { outDir: resolvedOut, buildInfo, config, bundle: bundleResult };
}
