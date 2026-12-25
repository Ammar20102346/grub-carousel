// Headless Chromium rendering of arbitrary HTML/CSS pages to card PNGs.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { finalizePng, describePng } from './png.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');

export class RenderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RenderError';
  }
}

let cachedPlaywright = null;

function toolsDir() {
  return process.env.CAROUSEL_TOOLS_DIR || path.join(REPO_ROOT, '.tools');
}

function loadPlaywright() {
  if (cachedPlaywright) return cachedPlaywright;
  const pwRoot = path.join(toolsDir(), 'generator', 'package.json');
  if (!fs.existsSync(path.join(toolsDir(), 'generator', 'node_modules', 'playwright'))) {
    throw new RenderError(
      `Playwright is not installed under ${path.join(toolsDir(), 'generator')}; run scripts/setup-generator.sh first`,
    );
  }
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(toolsDir(), 'ms-playwright');
  }
  try {
    const require = createRequire(pwRoot);
    cachedPlaywright = require('playwright');
    return cachedPlaywright;
  } catch (err) {
    throw new RenderError(`cannot load Playwright from ${pwRoot}: ${err.message}`);
  }
}

export async function launchBrowser() {
  const { chromium } = loadPlaywright();
  try {
    return await chromium.launch({
      headless: true,
      args: [
        '--force-color-profile=srgb',
        '--hide-scrollbars',
        '--font-render-hinting=none',
        '--disable-lcd-text',
        '--disable-dev-shm-usage',
      ],
    });
  } catch (err) {
    throw new RenderError(
      `cannot launch Chromium (run scripts/setup-generator.sh if it is missing): ${err.message}`,
    );
  }
}

export function browserVersion(browser) {
  return browser ? browser.version() : 'unknown';
}

export function isLocalHost(hostname) {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname === '0.0.0.0'
  );
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RenderError(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function bindFields(page, meta, timeoutMs) {
  await withTimeout(
    page.evaluate((m) => {
      const get = (key) =>
        key.split('.').reduce((cur, part) => (cur == null ? undefined : cur[part]), m);
      for (const el of document.querySelectorAll('[data-carousel-field]')) {
        const value = get(el.getAttribute('data-carousel-field') || '');
        if (value !== undefined && value !== null) el.textContent = String(value);
      }
      return true;
    }, meta),
    timeoutMs,
    `timed out binding data-carousel-field elements after ${timeoutMs}ms`,
  );
}

async function waitForImages(page, timeoutMs) {
  const message = `timed out waiting for visible images after ${timeoutMs}ms`;
  try {
    await page.waitForFunction(
      () => {
        const imgs = Array.from(document.images);
        return imgs.every((img) => {
          if (img.complete) return true;
          if (img.loading === 'lazy') {
            const r = img.getBoundingClientRect();
            const visible =
              r.width > 0 &&
              r.height > 0 &&
              r.bottom > 0 &&
              r.right > 0 &&
              r.top < window.innerHeight &&
              r.left < window.innerWidth;
            return !visible;
          }
          return false;
        });
      },
      null,
      { timeout: timeoutMs, polling: 100 },
    );
  } catch (err) {
    throw new RenderError(message);
  }
}

async function waitForFonts(page, timeoutMs) {
  try {
    await withTimeout(
      page.evaluate(() =>
        document.fonts && document.fonts.ready
          ? document.fonts.ready.then(() => true)
          : true,
      ),
      timeoutMs,
      `timed out waiting for document.fonts.ready after ${timeoutMs}ms`,
    );
  } catch (err) {
    if (err instanceof RenderError) throw err;
    throw new RenderError(`waiting for fonts failed: ${err.message}`);
  }
}

async function waitForPageSignal(page, timeoutMs) {
  try {
    await withTimeout(
      page.evaluate(async () => {
        if (window.carouselReady !== undefined && window.carouselReady !== null) {
          await Promise.resolve(window.carouselReady);
        }
        return true;
      }),
      timeoutMs,
      `timed out waiting for window.carouselReady after ${timeoutMs}ms`,
    );
  } catch (err) {
    if (err instanceof RenderError) throw err;
    throw new RenderError(`window.carouselReady rejected: ${err.message}`);
  }
}

async function installNetworkGuard(context, pageUrl, allowNetwork) {
  const blocked = new Set();
  if (allowNetwork) return blocked;

  const pageOrigin =
    pageUrl.protocol === 'http:' || pageUrl.protocol === 'https:' ? pageUrl.origin : null;

  await context.route(
    (url) => url.protocol === 'http:' || url.protocol === 'https:',
    async (route) => {
      const req = route.request();
      let url;
      try {
        url = new URL(req.url());
      } catch {
        blocked.add(req.url());
        await route.abort('blockedbyclient').catch(() => {});
        return;
      }
      if (isLocalHost(url.hostname) || (pageOrigin && url.origin === pageOrigin)) {
        await route.continue().catch(() => {});
        return;
      }
      blocked.add(url.href);
      await route.abort('blockedbyclient').catch(() => {});
    },
  );

  return blocked;
}

/**
 * Render one page to one PNG.
 *
 * meta is exposed to the page as window.CAROUSEL and via
 * [data-carousel-field="..."] text binding.
 */
export async function renderPage({
  browser,
  pageUrl,
  width,
  height,
  outPath,
  meta,
  waitMs = 0,
  timeoutMs = 30000,
  allowNetwork = false,
  animations = 'disabled',
  verbose = false,
}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(pageUrl);
  } catch {
    throw new RenderError(`invalid page URL: ${pageUrl}`);
  }

  const finalPath = path.resolve(outPath);
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  let context = null;
  const warnings = [];

  try {
    context = await browser.newContext({
      viewport: { width, height },
      screen: { width, height },
      deviceScaleFactor: 1,
    });
    context.setDefaultTimeout(timeoutMs);
    context.setDefaultNavigationTimeout(timeoutMs);

    const blocked = await installNetworkGuard(context, parsedUrl, allowNetwork);
    const page = await context.newPage();

    page.on('pageerror', (err) => {
      warnings.push(`page script error: ${err.message}`);
    });
    page.on('console', (msg) => {
      if (verbose && (msg.type() === 'error' || msg.type() === 'warning')) {
        warnings.push(`console ${msg.type()}: ${msg.text()}`);
      }
    });

    await page.addInitScript((m) => {
      const deepFreeze = (value) => {
        if (value && typeof value === 'object') {
          for (const child of Object.values(value)) deepFreeze(child);
          Object.freeze(value);
        }
        return value;
      };
      window.CAROUSEL = deepFreeze(m);
    }, meta);

    let response;
    try {
      response = await page.goto(parsedUrl.href, { waitUntil: 'load', timeout: timeoutMs });
    } catch (err) {
      throw new RenderError(`could not load ${pageUrl}: ${err.message}`);
    }
    if (response && response.status() >= 400) {
      throw new RenderError(`loading ${pageUrl} returned HTTP ${response.status()}`);
    }

    await bindFields(page, meta, timeoutMs);
    await waitForPageSignal(page, timeoutMs);
    await waitForImages(page, timeoutMs);
    await waitForFonts(page, timeoutMs);

    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    await withTimeout(
      page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          }),
      ),
      timeoutMs,
      `timed out waiting for animation frames after ${timeoutMs}ms`,
    );

    if (blocked.size > 0) {
      const sample = [...blocked].slice(0, 5);
      const more = blocked.size > sample.length ? ` (+${blocked.size - sample.length} more)` : '';
      throw new RenderError(
        `blocked external request(s) while rendering ${pageUrl}: ${sample.join(', ')}${more}. ` +
          'Bundle assets locally or pass --allow-network / set "allow_network": true',
      );
    }

    const brokenImages = await page.evaluate(() =>
      Array.from(document.images)
        .filter((img) => img.complete && img.naturalWidth === 0)
        .map((img) => img.currentSrc || img.src),
    );
    for (const src of brokenImages) warnings.push(`image failed to load: ${src}`);

    const buffer = await page.screenshot({
      type: 'png',
      fullPage: false,
      omitBackground: false,
      animations,
      caret: 'hide',
      timeout: timeoutMs,
    });
    fs.writeFileSync(tmpPath, buffer);
    const info = finalizePng(tmpPath, finalPath, width, height);

    if (verbose) {
      console.error(`[render] ${pageUrl} -> ${finalPath} (${describePng(info)})`);
    }
    return { path: finalPath, info, warnings };
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
    if (context) await context.close().catch(() => {});
  }
}
