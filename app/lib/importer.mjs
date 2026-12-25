// Import processing for the local builder: HTML files, folders, ZIP archives
// and image files. Everything is stored under the project's sources/ folder
// with validated relative paths; HTML is only ever analyzed as text here and
// rendered later in an isolated Chromium context.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { inspectImage, isSupportedImagePath, SUPPORTED_IMAGE_EXTENSIONS } from '../../generator/lib/image.mjs';
import { extractZip, ZipError, safeArchivePath } from './zip.mjs';

export class ImportError extends Error {
  constructor(message, { code = 'IMPORT_FAILED', hint = '', missing = [] } = {}) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
    this.hint = hint;
    this.missing = missing;
  }
}

export const IMPORT_LIMITS = Object.freeze({
  maxFiles: 4000,
  maxFileSize: 128 * 1024 * 1024,
  maxTotalSize: 512 * 1024 * 1024,
  maxHtmlPages: 64,
});

const HTML_EXTENSIONS = new Set(['.html', '.htm']);

export function isHtmlPath(p) {
  return HTML_EXTENSIONS.has(path.posix.extname(String(p)).toLowerCase());
}

export function normalizeUploadPath(raw) {
  if (typeof raw !== 'string') throw new ImportError('uploaded file path is missing', { code: 'IMPORT_BAD_PATH' });
  let name = raw.replace(/\\/g, '/');
  if (name.length === 0 || name.length > 512) {
    throw new ImportError(`invalid uploaded file path: ${String(raw).slice(0, 80)}`, { code: 'IMPORT_BAD_PATH' });
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new ImportError(`uploaded file uses an absolute path: ${name}`, { code: 'IMPORT_BAD_PATH' });
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new ImportError('uploaded file path contains control characters', { code: 'IMPORT_BAD_PATH' });
  }
  const segments = name.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ImportError(`uploaded file path is not a safe relative path: ${name}`, { code: 'IMPORT_BAD_PATH' });
    }
    if (segment.length > 255) {
      throw new ImportError('uploaded file path segment is too long', { code: 'IMPORT_BAD_PATH' });
    }
  }
  return segments.join('/');
}

function isJunkPath(p) {
  const segments = p.split('/');
  if (segments[0] === '__MACOSX') return true;
  const base = segments[segments.length - 1];
  return base === '.DS_Store' || base === 'Thumbs.db' || base === 'desktop.ini';
}

function stripCommonRoot(files) {
  if (files.length === 0) return files;
  const firstSegments = new Set();
  let allNested = true;
  for (const file of files) {
    const segs = file.path.split('/');
    if (segs.length < 2) {
      allNested = false;
      break;
    }
    firstSegments.add(segs[0]);
  }
  if (!allNested || firstSegments.size !== 1) return files;
  const root = [...firstSegments][0];
  return files.map((file) => ({ ...file, path: file.path.slice(root.length + 1) }));
}

// Normalize an uploaded batch: validate paths, enforce size limits, unpack a
// single ZIP upload, strip macOS junk and a shared top-level folder name.
export function normalizeImportBatch(rawFiles) {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw new ImportError('No files were received.', { code: 'IMPORT_EMPTY', hint: 'Choose a file, folder or ZIP archive to import.' });
  }
  let files = rawFiles.map((f) => {
    const p = normalizeUploadPath(f.path);
    if (!Buffer.isBuffer(f.data)) throw new ImportError(`invalid data for ${p}`, { code: 'IMPORT_BAD_PATH' });
    return { path: p, data: f.data };
  });
  if (files.length > IMPORT_LIMITS.maxFiles) {
    throw new ImportError(`Too many files in one import (${files.length}, max ${IMPORT_LIMITS.maxFiles}).`, {
      code: 'IMPORT_TOO_MANY_FILES',
    });
  }

  let extractedZip = false;
  if (files.length === 1 && /\.zip$/i.test(files[0].path)) {
    if (files[0].data.length > IMPORT_LIMITS.maxFileSize) {
      throw new ImportError('ZIP file is too large (max 128 MiB).', { code: 'IMPORT_TOO_LARGE' });
    }
    let result;
    try {
      result = extractZip(files[0].data);
    } catch (err) {
      if (err instanceof ZipError) {
        throw new ImportError(`ZIP import rejected: ${err.message}`, { code: err.code, hint: 'Create a normal ZIP of the project folder and try again.' });
      }
      throw err;
    }
    extractedZip = true;
    files = result.files.map((f) => ({ path: f.path, data: f.data }));
    if (files.length === 0) {
      throw new ImportError('The ZIP archive contains no files.', { code: 'IMPORT_EMPTY' });
    }
  }

  files = files.filter((f) => !isJunkPath(f.path)).map((f) => ({ path: f.path, data: f.data }));

  let total = 0;
  for (const f of files) {
    if (f.data.length > IMPORT_LIMITS.maxFileSize) {
      throw new ImportError(`File "${f.path}" is too large (${f.data.length} bytes, max ${IMPORT_LIMITS.maxFileSize}).`, {
        code: 'IMPORT_TOO_LARGE',
      });
    }
    total += f.data.length;
  }
  if (total > IMPORT_LIMITS.maxTotalSize) {
    throw new ImportError(`Import is too large (${total} bytes, max ${IMPORT_LIMITS.maxTotalSize}).`, {
      code: 'IMPORT_TOO_LARGE',
    });
  }
  if (files.length > IMPORT_LIMITS.maxFiles) {
    throw new ImportError(`Too many files after unpacking (${files.length}, max ${IMPORT_LIMITS.maxFiles}).`, {
      code: 'IMPORT_TOO_MANY_FILES',
    });
  }
  files = stripCommonRoot(files);

  // Duplicate paths after root stripping: keep the last occurrence.
  const byPath = new Map();
  for (const f of files) byPath.set(f.path, f);
  files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (files.length === 0) {
    throw new ImportError('No usable files were found in the import.', { code: 'IMPORT_EMPTY' });
  }
  return { files, extractedZip };
}

// ---------------------------------------------------------------------------
// HTML dependency analysis
// ---------------------------------------------------------------------------

function decodeEntities(value) {
  return String(value)
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function isIgnorableRef(ref) {
  const value = String(ref || '').trim();
  if (value === '') return true;
  if (/^(#|data:|blob:|mailto:|tel:|javascript:|about:|https?:\/\/|\/\/)/i.test(value)) return true;
  if (/[{}]/.test(value) && /\{\{|\$\{/.test(value)) return true; // template placeholders
  return false;
}

// Resolve a local reference relative to the document that contains it.
// Returns null for ignored/external refs, {path} for local refs inside the
// import root, or {outside: true} for refs escaping the root.
export function resolveLocalRef(rawRef, documentPath) {
  if (isIgnorableRef(rawRef)) return null;
  let ref = decodeEntities(String(rawRef).trim());
  ref = ref.split('#')[0].split('?')[0].trim();
  if (ref === '') return null;
  try {
    ref = decodeURIComponent(ref);
  } catch {
    // keep raw
  }
  ref = ref.replace(/\\/g, '/');
  let joined;
  if (ref.startsWith('/')) {
    joined = ref.slice(1);
  } else {
    joined = path.posix.join(path.posix.dirname(documentPath), ref);
  }
  const normalized = path.posix.normalize(joined);
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return { outside: true, raw: rawRef };
  }
  if (normalized === '' || normalized === '.') return { outside: true, raw: rawRef };
  return { path: normalized, raw: rawRef };
}

function extractCssRefs(cssText) {
  const refs = [];
  const text = String(cssText || '');
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi;
  let m;
  while ((m = urlRe.exec(text))) {
    refs.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  const importRe = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^)'"\s;]+))/gi;
  while ((m = importRe.exec(text))) {
    refs.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return refs;
}

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(attrText))) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function srcsetRefs(value) {
  const out = [];
  for (const part of String(value || '').split(',')) {
    const candidate = part.trim();
    if (!candidate) continue;
    const url = candidate.split(/\s+/)[0];
    if (url) out.push(url);
  }
  return out;
}

const LINK_DEP_RELS = /(stylesheet|icon|preload|modulepreload|manifest|apple-touch-icon|mask-icon)/i;

// Extract local asset references from an HTML document (tags, srcset, inline
// style and <style> blocks). Anchor navigation links are intentionally not
// treated as asset dependencies.
export function extractHtmlRefs(htmlText) {
  const refs = [];
  const html = String(htmlText || '').replace(/<!--[\s\S]*?-->/g, '');
  const styleBlocks = [];
  html.replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_, css) => {
    styleBlocks.push(css);
    return '';
  });
  for (const block of styleBlocks) {
    for (const ref of extractCssRefs(block)) refs.push({ ref, kind: 'style' });
  }
  const tagRe = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let m;
  while ((m = tagRe.exec(html))) {
    const tag = m[1].toLowerCase();
    const attrs = parseAttributes(m[2]);
    const add = (value, kind) => {
      if (value !== undefined) refs.push({ ref: value, kind });
    };
    if (attrs.style) {
      for (const ref of extractCssRefs(attrs.style)) refs.push({ ref, kind: 'style' });
    }
    if (tag === 'link') {
      const rel = attrs.rel || '';
      if (rel === '' || LINK_DEP_RELS.test(rel)) add(attrs.href, 'link');
    } else if (tag === 'script') {
      add(attrs.src, 'script');
    } else if (tag === 'img' || tag === 'source') {
      add(attrs.src, 'image');
      for (const ref of srcsetRefs(attrs.srcset || '')) add(ref, 'image');
    } else if (tag === 'video') {
      add(attrs.src, 'video');
      add(attrs.poster, 'image');
    } else if (tag === 'audio' || tag === 'embed' || tag === 'track' || tag === 'iframe') {
      add(attrs.src, tag);
    } else if (tag === 'input' && (attrs.type || '').toLowerCase() === 'image') {
      add(attrs.src, 'image');
    } else if (tag === 'object') {
      add(attrs.data, 'object');
    } else if (tag === 'image' || tag === 'use') {
      add(attrs.href || attrs['xlink:href'], 'svg');
    }
  }
  return refs;
}

/**
 * Compute missing local dependencies for an HTML page.
 * `available` is the set of all imported/stored source-relative paths.
 */
export function missingDependencies(pagePath, available, options = {}) {
  const readText = options.readText || null;
  const maxDepth = options.maxDepth ?? 3;
  const missing = [];
  const seenMissing = new Set();
  const visitedDocs = new Set();

  const checkRef = (ref, docPath, depth) => {
    const resolved = resolveLocalRef(ref, docPath);
    if (!resolved) return;
    if (resolved.outside) {
      if (!seenMissing.has(`../${resolved.raw}`)) {
        seenMissing.add(`../${resolved.raw}`);
        missing.push(resolved.raw);
      }
      return;
    }
    const target = resolved.path;
    if (!available.has(target)) {
      if (!seenMissing.has(target)) {
        seenMissing.add(target);
        missing.push(target);
      }
      return;
    }
    if (depth < maxDepth && /\.css$/i.test(target) && !visitedDocs.has(target)) {
      visitedDocs.add(target);
      const css = readText ? readText(target) : null;
      if (css !== null && css !== undefined) {
        for (const ref of extractCssRefs(css)) checkRef(ref, target, depth + 1);
      }
    }
  };

  for (const { ref } of extractHtmlRefs(options.htmlText ?? '')) {
    // Inline <style> refs are relative to the page; tag refs too.
    checkRef(ref, pagePath, 0);
  }
  return missing;
}

export function titleFromHtml(htmlText, fallback) {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(String(htmlText || ''));
  if (m) {
    const title = decodeEntities(m[1]).replace(/\s+/g, ' ').trim();
    if (title) return title.length > 80 ? title.slice(0, 80).trim() : title;
  }
  return fallback;
}

export function titleFromFilename(filePath) {
  const base = path.posix.basename(filePath).replace(/\.[^.]+$/, '');
  const cleaned = base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || /^index$/i.test(cleaned)) {
    const parent = path.posix.basename(path.posix.dirname(filePath));
    if (parent && parent !== '.') return parent.replace(/[_-]+/g, ' ');
    return 'Home';
  }
  return cleaned.slice(0, 80);
}

export function newCardId(taken = new Set()) {
  for (let i = 0; i < 1000; i++) {
    const id = `card-${crypto.randomBytes(4).toString('hex')}`;
    if (!taken.has(id)) return id;
  }
  throw new ImportError('Could not allocate a card id', { code: 'IMPORT_INTERNAL' });
}

// Write validated upload files into a project's sources/ directory.
// Returns the list of relative paths written.
export function writeSources(sourcesDir, files) {
  const root = path.resolve(sourcesDir);
  fs.mkdirSync(root, { recursive: true });
  const written = [];
  for (const file of files) {
    const rel = normalizeUploadPath(file.path);
    const target = path.resolve(root, ...rel.split('/'));
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new ImportError(`Refusing to write outside the project sources folder: ${rel}`, {
        code: 'IMPORT_BAD_PATH',
      });
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, file.data);
    fs.renameSync(tmp, target);
    written.push(rel);
  }
  return written;
}

export function listSourceFiles(sourcesDir) {
  const root = path.resolve(sourcesDir);
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.push(path.relative(root, abs).split(path.sep).join('/'));
    }
  };
  walk(root);
  out.sort();
  return out;
}

export function readSourceText(sourcesDir, relPath) {
  try {
    return fs.readFileSync(path.join(sourcesDir, ...relPath.split('/')), 'utf8');
  } catch {
    return null;
  }
}

// Analyze the pages/images contained in a batch (already normalized).
// `available` must include existing source files plus the batch files.
export function analyzeBatchFiles({ batchFiles, available, sourcesDir, readBatchText }) {
  const fileSet = new Set(batchFiles.map((f) => f.path));
  const htmlPages = [];
  for (const file of batchFiles) {
    if (!isHtmlPath(file.path)) continue;
    const htmlText = readBatchText(file.path);
    const missing = missingDependencies(file.path, available, {
      htmlText,
      readText: (rel) => {
        if (fileSet.has(rel) && readBatchText(rel) !== undefined) return readBatchText(rel);
        return readSourceText(sourcesDir, rel);
      },
    });
    htmlPages.push({
      path: file.path,
      title: titleFromHtml(htmlText, titleFromFilename(file.path)),
      suggested: /^index\.html?$/i.test(file.path),
      missing,
    });
  }
  const imagePaths = batchFiles.filter((f) => isSupportedImagePath(f.path)).map((f) => f.path);
  return { htmlPages, imagePaths };
}

export function buildImageCardFields(sourcePath, fileData, { projectDir, sourcesDir } = {}) {
  // Inspect from a temp buffer file if the file is not yet on disk.
  let info;
  if (fileData) {
    const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'carousel-inspect-'));
    const tmp = path.join(tmpDir, `image${path.extname(sourcePath) || ''}`);
    try {
      fs.writeFileSync(tmp, fileData);
      info = inspectImage(tmp);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    const abs = projectDir && sourcesDir ? path.join(sourcesDir, ...sourcePath.split('/')) : sourcePath;
    info = inspectImage(abs);
  }
  return {
    sourceWidth: info.width,
    sourceHeight: info.height,
    format: info.format,
  };
}

export { SUPPORTED_IMAGE_EXTENSIONS, ZipError, safeArchivePath };
