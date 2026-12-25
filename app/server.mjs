#!/usr/bin/env node
// Local browser application server for GRUB Carousel.
//
// Security posture:
//   - binds only to 127.0.0.1 on a random port
//   - every request requires a per-launch random access token
//   - validates Host and Origin (DNS-rebinding / CSRF protection)
//   - sends no CORS headers; strict CSP; no sniffing; no framing
//   - never serves imported source files directly; only generated PNGs and
//     thumbnails produced by the isolated Playwright renderer

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { ProjectError } from '../generator/lib/project.mjs';
import { TargetError } from '../generator/lib/targets.mjs';
import { ImportError } from './lib/importer.mjs';
import { CarouselService } from './lib/service.mjs';
import { ProjectStore, StoreError, defaultDataDir } from './lib/store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(HERE, '..');
const STATIC_DIR = path.join(HERE, 'public');

const CSP =
  "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; " +
  "connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; " +
  "frame-ancestors 'none'; form-action 'self'";

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
};

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 600 * 1024 * 1024;

export class HttpError extends Error {
  constructor(status, message, { code = 'HTTP_ERROR', hint = '', extra = {} } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.hint = hint;
    this.extra = extra;
  }
}

export function appVersion(rootDir = APP_ROOT) {
  try {
    return fs.readFileSync(path.join(rootDir, 'VERSION'), 'utf8').trim() || '0.0.0';
  } catch {
    return '0.3.0';
  }
}

export function defaultPayloadDir(rootDir = APP_ROOT) {
  if (process.env.GRUB_CAROUSEL_PAYLOAD_DIR) {
    return path.resolve(process.env.GRUB_CAROUSEL_PAYLOAD_DIR);
  }
  const packaged = path.join(rootDir, 'payload');
  if (fs.existsSync(path.join(packaged, 'payload.json'))) return packaged;
  return path.join(rootDir, 'artifacts', 'payload');
}

function configureBundledTools(rootDir = APP_ROOT) {
  const runtime = path.join(rootDir, 'runtime');
  if (!process.env.CAROUSEL_TOOLS_DIR && fs.existsSync(path.join(runtime, 'generator', 'node_modules', 'playwright'))) {
    process.env.CAROUSEL_TOOLS_DIR = runtime;
  }
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync(path.join(runtime, 'ms-playwright'))) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(runtime, 'ms-playwright');
  }
}

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': CSP,
    ...extra,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  }));
  res.end(body);
}

function sendError(res, status, error) {
  const payload = { error: { code: error.code || 'ERROR', message: error.message || 'Request failed' } };
  if (error.hint) payload.error.hint = error.hint;
  if (error.extra && typeof error.extra === 'object') payload.error = { ...payload.error, ...error.extra };
  sendJson(res, status, payload);
}

function sendText(res, status, text) {
  const body = Buffer.from(String(text));
  res.writeHead(status, baseHeaders({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }));
  res.end(body);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

function tokensEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function readBody(req, maxBytes) {
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, 'Request body is too large', { code: 'TOO_LARGE' });
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        if (!settled) {
          settled = true;
          reject(new HttpError(413, 'Request body is too large', { code: 'TOO_LARGE' }));
        }
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJson(req) {
  const body = await readBody(req, MAX_JSON_BYTES);
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON', { code: 'INVALID_JSON' });
  }
}

function toStoreError(err) {
  if (err instanceof StoreError) return err;
  if (err instanceof HttpError) return err;
  if (err instanceof ImportError) return new StoreError(err.message, { status: 422, code: err.code });
  if (err instanceof ProjectError) return new StoreError(err.message, { status: 400, code: err.code });
  if (err instanceof TargetError) return new StoreError(err.message, { status: 400, code: err.code });
  return null;
}

function safeFilename(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value);
}

/**
 * Create and start the local server. Returns a handle with URL, token and a
 * close() promise. Binds to 127.0.0.1 only.
 */
export async function startServer(options = {}) {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error(
      'refusing to run the GRUB Carousel browser application as root; run grub-carousel as your normal user (sudo is only for the generated try/install commands)',
    );
  }
  const rootDir = options.rootDir || APP_ROOT;
  configureBundledTools(rootDir);
  const dataDir = path.resolve(options.dataDir || defaultDataDir());
  const payloadDir = path.resolve(options.payloadDir || defaultPayloadDir(rootDir));
  const drmRoot = options.drmRoot || '/sys/class/drm';
  const token = options.token || crypto.randomBytes(24).toString('hex');
  const staticDir = options.staticDir || STATIC_DIR;

  const store = new ProjectStore({ dataDir, payloadDir });
  const service = new CarouselService({ store, payloadDir, drmRoot });

  let boundPort = null;
  let boundOrigin = null;

  const handler = async (req, res) => {
    try {
      const method = req.method || 'GET';
      let url;
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        sendText(res, 400, 'bad request');
        return;
      }
      const pathname = url.pathname;

      // DNS-rebinding protection: only accept Host values for our loopback
      // origin. The port is always included in the printed URL.
      const host = String(req.headers.host || '');
      const allowedHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]);
      if (!allowedHosts.has(host)) {
        sendText(res, 403, 'forbidden host');
        return;
      }

      // CSRF protection for state-changing requests: reject cross-origin
      // Origin headers. Same-origin browser fetches send the matching origin.
      if (method !== 'GET' && method !== 'HEAD' && req.headers.origin !== undefined) {
        const origin = String(req.headers.origin);
        if (!allowedHosts.has(origin.replace(/^http:\/\//, '')) || !origin.startsWith('http://')) {
          sendText(res, 403, 'forbidden origin');
          return;
        }
      }

      // Token bootstrap: /?token=<token> sets an HttpOnly, SameSite=Strict
      // session cookie and redirects to / so the token is not kept in the URL.
      if (pathname === '/' && url.searchParams.has('token')) {
        if (!tokensEqual(url.searchParams.get('token'), token)) {
          sendText(res, 403, 'forbidden');
          return;
        }
        res.writeHead(302, baseHeaders({
          Location: '/',
          'Set-Cookie': `carousel_session=${token}; HttpOnly; SameSite=Strict; Path=/`,
          'Cache-Control': 'no-store',
        }));
        res.end();
        return;
      }

      // All other requests must present the per-launch token via cookie,
      // header or query parameter.
      const cookies = parseCookies(req.headers.cookie);
      const presented =
        cookies.carousel_session ||
        req.headers['x-carousel-token'] ||
        url.searchParams.get('token') ||
        '';
      if (!tokensEqual(presented, token)) {
        if (pathname.startsWith('/api/')) {
          sendJson(res, 403, { error: { code: 'UNAUTHORIZED', message: 'Missing or invalid access token' } });
        } else {
          sendText(res, 403, 'forbidden');
        }
        return;
      }

      // ------------------------------------------------------------------
      // Static application shell (no imported content is served here)
      // ------------------------------------------------------------------
      if (method === 'GET' && STATIC_FILES[pathname]) {
        const entry = STATIC_FILES[pathname];
        let data;
        try {
          data = fs.readFileSync(path.join(staticDir, entry.file));
        } catch {
          sendText(res, 404, 'not found');
          return;
        }
        res.writeHead(200, baseHeaders({
          'Content-Type': entry.type,
          'Content-Length': data.length,
          'Cache-Control': 'no-store',
        }));
        res.end(data);
        return;
      }

      // ------------------------------------------------------------------
      // API
      // ------------------------------------------------------------------
      if (pathname === '/api/health' && method === 'GET') {
        sendJson(res, 200, { ok: true, version: appVersion(rootDir), node: process.version, payloadDir });
        return;
      }

      if (pathname === '/api/projects' && method === 'GET') {
        sendJson(res, 200, service.listProjects());
        return;
      }

      if (pathname === '/api/projects' && method === 'POST') {
        const body = await readJson(req);
        const title = body && typeof body === 'object' && !Array.isArray(body) ? body.title : undefined;
        const created = service.createProject({ title });
        sendJson(res, 201, created);
        return;
      }

      let m;
      if (pathname === '/api/boot-targets' && method === 'GET') {
        const { discoverBootTargets } = await import('./lib/discovery.mjs');
        sendJson(res, 200, { bootTargets: discoverBootTargets() });
        return;
      }

      m = /^\/api\/projects\/([a-z0-9][a-z0-9-]{2,63})$/.exec(pathname);
      if (m) {
        const id = m[1];
        if (method === 'GET') {
          sendJson(res, 200, service.getProject(id));
          return;
        }
        if (method === 'PATCH') {
          const body = await readJson(req);
          const updated = await service.updateProject(id, body);
          sendJson(res, 200, updated);
          return;
        }
      }

      m = /^\/api\/projects\/([a-z0-9][a-z0-9-]{2,63})\/cards\/([A-Za-z0-9_.-]{1,63})$/.exec(pathname);
      if (m && method === 'DELETE') {
        const updated = await service.removeCard(m[1], m[2]);
        sendJson(res, 200, updated);
        return;
      }

      m = /^\/api\/projects\/([a-z0-9][a-z0-9-]{2,63})\/cards\/([A-Za-z0-9_.-]{1,63})\/thumbnail$/.exec(pathname);
      if (m && method === 'GET') {
        const file = service.thumbnailFile(m[1], m[2]);
        const data = fs.readFileSync(file);
        res.writeHead(200, baseHeaders({
          'Content-Type': 'image/png',
          'Content-Length': data.length,
          'Cache-Control': 'no-store',
        }));
        res.end(data);
        return;
      }

      m = /^\/api\/projects\/([a-z0-9][a-z0-9-]{2,63})\/import$/.exec(pathname);
      if (m && method === 'POST') {
        const form = await parseMultipart(req);
        const pathsRaw = form.get('paths');
        let paths;
        try {
          paths = JSON.parse(typeof pathsRaw === 'string' ? pathsRaw : '[]');
        } catch {
          throw new HttpError(400, 'Import "paths" field must be valid JSON', { code: 'BAD_REQUEST' });
        }
        if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string')) {
          throw new HttpError(400, 'Import "paths" must be a list of file paths', { code: 'BAD_REQUEST' });
        }
        const fileEntries = form.getAll('files');
        if (fileEntries.length === 0) {
          throw new HttpError(400, 'No files were uploaded', { code: 'IMPORT_EMPTY' });
        }
        if (fileEntries.length !== paths.length) {
          throw new HttpError(400, 'Each uploaded file needs a matching path entry', { code: 'BAD_REQUEST' });
        }
        const files = [];
        for (let i = 0; i < fileEntries.length; i++) {
          const entry = fileEntries[i];
          if (typeof entry === 'string') {
            throw new HttpError(400, 'Uploaded file entry is not a file', { code: 'BAD_REQUEST' });
          }
          const data = Buffer.from(await entry.arrayBuffer());
          files.push({ path: paths[i], data });
        }
        const result = await service.importIntoProject(m[1], files);
        sendJson(res, 200, result);
        return;
      }

      m = /^\/api\/projects\/([a-z0-9][a-z0-9-]{2,63})\/pages$/.exec(pathname);
      if (m && method === 'POST') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, 'Request body must be an object', { code: 'BAD_REQUEST' });
        }
        const result = await service.addPages(m[1], body.paths);
        sendJson(res, 200, result);
        return;
      }

      m = /^\/api\/projects\/([a-z0-9][a-z0-9-]{2,63})\/profile-plan$/.exec(pathname);
      if (m && method === 'POST') {
        const body = await readJson(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, 'Request body must be an object', { code: 'BAD_REQUEST' });
        }
        const result = await service.planProfiles(m[1], {
          browserWidth: body.browserWidth,
          browserHeight: body.browserHeight,
          force: Boolean(body.force),
        });
        sendJson(res, 200, result);
        return;
      }

      m = /^\/api\/projects\/([a-z0-9][a-z0-9-]{2,63})\/generate$/.exec(pathname);
      if (m && method === 'POST') {
        const job = service.startGeneration(m[1]);
        sendJson(res, 202, { job });
        return;
      }

      m = /^\/api\/jobs\/(job-[a-f0-9]+)$/.exec(pathname);
      if (m && method === 'GET') {
        sendJson(res, 200, { job: service.getJob(m[1]) });
        return;
      }

      m = /^\/api\/projects\/([a-z0-9][a-z0-9-]{2,63})\/preview\/([0-9]+x[0-9]+)\/([A-Za-z0-9_.-]+\.png)$/.exec(pathname);
      if (m && method === 'GET') {
        const resolved = service.resolvePreviewFile(m[1], m[2], m[3]);
        const data = fs.readFileSync(resolved.file);
        res.writeHead(200, baseHeaders({
          'Content-Type': 'image/png',
          'Content-Length': data.length,
          'Cache-Control': 'no-store',
          ETag: `"${resolved.sha256}"`,
        }));
        res.end(data);
        return;
      }

      if (pathname.startsWith('/api/')) {
        throw new HttpError(404, 'API endpoint not found', { code: 'NOT_FOUND' });
      }
      sendText(res, 404, 'not found');
    } catch (err) {
      const storeErr = toStoreError(err);
      if (storeErr) {
        sendError(res, storeErr.status || 400, storeErr);
        return;
      }
      if (err instanceof HttpError) {
        sendError(res, err.status, err);
        return;
      }
      console.error('[server] unexpected error:', err && err.stack ? err.stack : err);
      sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Unexpected server error' } });
    }
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      console.error('[server] fatal handler error:', err);
      if (!res.headersSent) sendText(res, 500, 'internal error');
      else res.end();
    });
  });
  server.requestTimeout = 10 * 60 * 1000;
  server.headersTimeout = 60000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  boundPort = server.address().port;
  boundOrigin = `http://127.0.0.1:${boundPort}`;
  const url = `${boundOrigin}/?token=${token}`;
  return {
    server,
    port: boundPort,
    host: '127.0.0.1',
    origin: boundOrigin,
    token,
    url,
    dataDir,
    payloadDir,
    service,
    store,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

async function parseMultipart(req) {
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new HttpError(400, 'Import requires multipart/form-data', { code: 'BAD_REQUEST' });
  }
  const body = await readBody(req, MAX_UPLOAD_BYTES);
  try {
    const request = new Request('http://127.0.0.1/upload', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
    });
    return await request.formData();
  } catch (err) {
    throw new HttpError(400, `Could not parse multipart upload: ${err.message}`, { code: 'BAD_MULTIPART' });
  }
}

function openInBrowser(url) {
  const platform = process.platform;
  let cmd;
  let args;
  if (platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    if (process.env.BROWSER) {
      cmd = process.env.BROWSER;
      args = [url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
  }
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {
      console.error(`[app] could not open a browser automatically; open this URL manually: ${url}`);
    });
    child.unref();
  } catch {
    console.error(`[app] could not open a browser automatically; open this URL manually: ${url}`);
  }
}

function parseCliArgs(argv) {
  const opts = { noOpen: process.env.GRUB_CAROUSEL_NO_OPEN === '1', port: 0 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-open') opts.noOpen = true;
    else if (arg === '--port') opts.port = Number(argv[++i]);
    else if (arg === '--data-dir') opts.dataDir = argv[++i];
    else if (arg === '--payload-dir') opts.payloadDir = argv[++i];
    else if (arg === '--drm-root') opts.drmRoot = argv[++i];
    else if (arg === '--token') opts.token = argv[++i];
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else throw new Error(`unknown option "${arg}" (try --help)`);
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`grub-carousel: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(`Usage: grub-carousel [app] [options]

Starts the local GRUB Carousel builder in your default browser. The server
listens only on 127.0.0.1 with a random port and a per-launch access token.
Run it as your normal user (never as root); sudo is only used for the
generated try/install commands.

Options:
  --no-open             Do not open the default browser automatically
  --port N              Loopback port (default: random free port)
  --data-dir DIR        Project storage (default: ~/.local/share/grub-carousel)
  --payload-dir DIR     Prebuilt payload template directory
  --drm-root DIR        DRM sysfs root for display detection
  -h, --help            Show this help
`);
    return;
  }
  let handle;
  try {
    handle = await startServer(opts);
  } catch (err) {
    console.error(`grub-carousel: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  console.log(`GRUB Carousel local builder ${appVersion()}`);
  console.log(`Data folder: ${handle.dataDir}`);
  console.log(`Your files stay on this computer. The server is bound to ${handle.host} only.`);
  console.log(`Open in your browser: ${handle.url}`);
  console.log('Press Ctrl+C to stop.');
  if (!opts.noOpen) openInBrowser(handle.url);

  const shutdown = async () => {
    try {
      await handle.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`grub-carousel: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  });
}
