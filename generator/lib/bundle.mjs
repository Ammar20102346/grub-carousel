// Reusable bundle generation: render every card at every profile, validate
// PNGs through the existing pipeline, write manifests and a preview gallery.
// Used by the carousel-gen CLI and by the local builder's project compiler.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ConfigError, cardMeta, resolvePageForProfile } from './config.mjs';
import { describePng } from './png.mjs';
import { launchBrowser, renderPage } from './render.mjs';
import { imageNeedsUpscale, inspectImage, renderImageCard } from './image.mjs';

export class ImageUpscaleError extends Error {
  constructor({ cardId, cardTitle, profile, sourceWidth, sourceHeight }) {
    super(
      `Image card "${cardTitle}" is ${sourceWidth}×${sourceHeight}, which is smaller than the ` +
        `${profile.label} profile; rendering it would upscale the image. Upload a larger image, ` +
        `explicitly allow upscaling for this card, or exclude the ${profile.label} profile.`,
    );
    this.name = 'ImageUpscaleError';
    this.code = 'IMAGE_UPSCALE';
    this.cardId = cardId;
    this.cardTitle = cardTitle;
    this.profile = profile;
    this.sourceWidth = sourceWidth;
    this.sourceHeight = sourceHeight;
  }
}

export class BundleRenderError extends Error {
  constructor(message, { cardId, cardTitle, profile, cause } = {}) {
    super(message);
    this.name = 'BundleRenderError';
    this.cardId = cardId;
    this.cardTitle = cardTitle;
    this.profile = profile;
    this.cause = cause;
  }
}

function isImageCard(card) {
  return card.sourceType === 'image';
}

// Check every image card against every requested profile before doing any
// rendering. Profiles excluded by the caller must already be removed.
export function findImageUpscaleConflicts(config) {
  const conflicts = [];
  for (const card of config.cards) {
    if (!isImageCard(card)) continue;
    const source = card.image || {};
    if (source.allowUpscale) continue;
    for (const profile of config.profiles) {
      if (imageNeedsUpscale({ width: source.sourceWidth, height: source.sourceHeight }, profile.width, profile.height)) {
        conflicts.push({
          cardId: card.id,
          cardTitle: card.title,
          profile,
          sourceWidth: source.sourceWidth,
          sourceHeight: source.sourceHeight,
        });
      }
    }
  }
  return conflicts;
}

export function previewHtml(config, results) {
  const esc = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
    );
  const profileSections = config.profiles
    .map((profile) => {
      const cards = results.filter((r) => r.profile.label === profile.label);
      const figures = cards
        .map(
          (r) => `      <figure class="card${r.card.id === config.defaultId ? ' is-default' : ''}">
        <a href="${esc(r.relPath)}"><img src="${esc(r.relPath)}" alt="${esc(r.card.title)} card" loading="lazy"></a>
        <figcaption>
          <div class="title">${esc(r.card.title)}${r.card.id === config.defaultId ? ' <span class="badge">default</span>' : ''}</div>
          <div class="meta"><code>${esc(r.card.id)}</code> · action <code>${esc(r.card.action)}</code></div>
          <div class="meta">${esc(r.relPath)} · ${describePng(r.info)}</div>
        </figcaption>
      </figure>`,
        )
        .join('\n');
      return `  <section class="profile">
    <h2>${esc(profile.width)} × ${esc(profile.height)} <span>${esc(profile.label)}</span></h2>
    <div class="grid">
${figures}
    </div>
  </section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GRUB Carousel — Bundle Preview</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #070b14; color: #e5edf8; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { padding: 40px clamp(20px, 4vw, 56px) 8px; }
  h1 { margin: 0 0 8px; font-size: clamp(24px, 3vw, 38px); letter-spacing: -0.02em; }
  header p { margin: 0; color: #93a4bd; }
  header code { background: #111a2b; border: 1px solid #22314b; border-radius: 6px; padding: 1px 6px; }
  main { padding: 16px clamp(20px, 4vw, 56px) 64px; }
  .profile { margin-top: 36px; }
  .profile h2 { font-size: 20px; margin: 0 0 16px; }
  .profile h2 span { color: #7d8fa8; font-weight: 400; font-size: 14px; margin-left: 8px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 460px), 1fr)); gap: 20px; }
  .card { margin: 0; background: #0d1422; border: 1px solid #1c2940; border-radius: 14px; overflow: hidden; }
  .card.is-default { border-color: #2b6cb0; box-shadow: 0 0 0 1px #2b6cb055, 0 12px 40px -24px #3b82f6; }
  .card a { display: block; background: #050810; line-height: 0; }
  .card img { width: 100%; height: auto; display: block; }
  figcaption { padding: 12px 14px 14px; }
  .title { font-weight: 600; font-size: 15px; margin-bottom: 4px; }
  .badge { display: inline-block; font-size: 11px; text-transform: uppercase; letter-spacing: .08em; padding: 1px 7px; border-radius: 999px; background: #173b66; color: #9ed0ff; vertical-align: 1px; }
  .meta { color: #8ea1bb; font-size: 12.5px; overflow-wrap: anywhere; }
  .meta code { color: #cfe2fb; background: #111a2b; border-radius: 5px; padding: 0 4px; }
</style>
</head>
<body>
<header>
  <h1>GRUB Carousel — Bundle Preview</h1>
  <p>${config.cards.length} card(s) · ${config.profiles.length} profile(s) · default <code>${esc(config.defaultId)}</code> · timeout <code>${config.timeout}s</code> · bundle path <code>${esc(config.bundlePath)}</code></p>
  <p>Open <code>manifest.txt</code> in each profile folder to inspect the generated GRUB manifests.</p>
</header>
<main>
${profileSections}
</main>
</body>
</html>
`;
}

export function writeManifest(pdir, config, profile) {
  const lines = [
    '# grub-carousel bundle generated by carousel-gen (regenerate instead of editing)',
    'version 1',
    `profile ${profile.width} ${profile.height}`,
    `default ${config.defaultId}`,
    `timeout ${config.timeout}`,
    `cards ${config.cards.length}`,
  ];
  config.cards.forEach((card, index) => {
    const line = `card ${index} ${card.id} ${card.imagePathByProfile[profile.label]} ${card.action}`;
    if (Buffer.byteLength(line, 'ascii') > 511) {
      throw new ConfigError(
        `manifest line for card "${card.id}" is too long (${Buffer.byteLength(line, 'ascii')} bytes, max 511)`,
      );
    }
    lines.push(line);
  });
  const target = path.join(pdir, 'manifest.txt');
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${lines.join('\n')}\n`);
  fs.renameSync(tmp, target);
}

function cardDisplay(card, configDir) {
  if (card.sourceType === 'image') {
    return path.basename(card.sourcePath || '') || card.id;
  }
  if (card.sourcePath) {
    const rel = path.relative(configDir || path.dirname(card.sourcePath), card.sourcePath);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : card.sourcePath;
  }
  const pageSpec = card.page && (card.page.default || Object.values(card.page.byProfile || {})[0]);
  if (!pageSpec) return '?';
  const display = pageSpec.display || '';
  if (!/^(https?|file):\/\//i.test(display)) {
    const rel = path.relative(configDir || '.', display);
    return rel && !rel.startsWith('..') ? rel : display;
  }
  return display;
}

function pageHrefFor(card, profile) {
  if (card.sourcePath) return pathToFileURL(card.sourcePath).href;
  return resolvePageForProfile(card, profile.label).href;
}

/**
 * Render a full bundle.
 *
 * config: validated bundle configuration (from loadConfig or the project
 * compiler) with profiles/cards/defaultId/timeout/options.
 * options: { outDir, browser?, verbose?, onProgress?, log? }
 */
export async function generateBundle(config, options = {}) {
  const outDir = path.resolve(options.outDir || 'artifacts/bundle');
  const verbose = Boolean(options.verbose);
  const log = options.log || ((line) => console.error(line));
  const onProgress = options.onProgress || null;

  fs.mkdirSync(outDir, { recursive: true });

  const conflicts = findImageUpscaleConflicts(config);
  if (conflicts.length > 0) {
    const c = conflicts[0];
    throw new ImageUpscaleError(c);
  }

  let browser = options.browser || null;
  let ownBrowser = false;
  if (!browser) {
    browser = await launchBrowser();
    ownBrowser = true;
  }
  const results = [];
  try {
    if (verbose) {
      log(`[bundle] output ${outDir}`);
    }
    const total = config.cards.length * config.profiles.length;
    let done = 0;

    for (const profile of config.profiles) {
      const pdir = path.join(outDir, profile.label);
      fs.mkdirSync(pdir, { recursive: true });

      // The tool owns generated files in profile folders; drop stale ones.
      for (const entry of fs.readdirSync(pdir)) {
        if (entry === 'manifest.txt' || /^card-[0-9]{2}-.*\.png$/.test(entry)) {
          fs.unlinkSync(path.join(pdir, entry));
        }
      }

      for (let index = 0; index < config.cards.length; index++) {
        const card = config.cards[index];
        const meta = cardMeta(config, profile, index);
        const filename = `card-${String(index).padStart(2, '0')}-${card.id}.png`;
        const outPath = path.join(pdir, filename);
        const display = cardDisplay(card, config.configDir);
        done += 1;

        if (onProgress) {
          await onProgress({
            type: 'card-start',
            index,
            cardId: card.id,
            cardTitle: card.title,
            profile,
            filename,
            done: done - 1,
            total,
          });
        }
        if (verbose) {
          log(
            `[bundle ${done}/${total}] ${card.id} @ ${profile.width}×${profile.height} ← ${display}`,
          );
        }

        let result;
        try {
          if (isImageCard(card)) {
            if (!card.sourcePath) {
              throw new Error(`image card "${card.id}" has no source path`);
            }
            const source = card.image || {};
            result = await renderImageCard({
              browser,
              imagePath: card.sourcePath,
              width: profile.width,
              height: profile.height,
              outPath,
              background: source.background || 'blur',
              title: card.title,
              waitMs: config.waitMs || 0,
              timeoutMs: config.timeoutMs || 30000,
              verbose,
            });
          } else {
            result = await renderPage({
              browser,
              pageUrl: pageHrefFor(card, profile),
              width: profile.width,
              height: profile.height,
              outPath,
              meta,
              waitMs: config.waitMs || 0,
              timeoutMs: config.timeoutMs || 30000,
              allowNetwork: config.allowNetwork,
              animations: config.animations || 'disabled',
              verbose,
            });
          }
        } catch (err) {
          if (err instanceof ImageUpscaleError) throw err;
          const wrapped = new BundleRenderError(
            `card "${card.title}" at ${profile.label}: ${err.message}`,
            { cardId: card.id, cardTitle: card.title, profile, cause: err },
          );
          throw wrapped;
        }

        results.push({
          profile,
          card,
          index,
          relPath: `${profile.label}/${filename}`,
          outPath,
          info: result.info,
          pageDisplay: display,
          warnings: result.warnings || [],
        });
        if (onProgress) {
          await onProgress({
            type: 'card-done',
            index,
            cardId: card.id,
            cardTitle: card.title,
            profile,
            filename,
            done,
            total,
            warnings: result.warnings || [],
          });
        }
        if (options.onWarning) {
          for (const w of result.warnings) options.onWarning({ card, profile, warning: w });
        }
        if (!onProgress && verbose) {
          for (const warning of result.warnings) {
            log(`carousel-gen: ${card.id} @ ${profile.label}: warning: ${warning}`);
          }
        }
        if (verbose && cardDisplay) {
          // already logged at start
        }
      }

      writeManifest(pdir, config, profile);
      if (onProgress) {
        await onProgress({ type: 'profile-done', profile, done: results.length, total });
      }
    }

    const previewPath = path.join(outDir, 'preview.html');
    fs.writeFileSync(previewPath, previewHtml(config, results));
    return { outDir, results, previewPath };
  } finally {
    if (ownBrowser) await browser.close().catch(() => {});
  }
}

// Inspect an image file and return the metadata stored in the project model.
export function inspectImageForProject(filePath) {
  return inspectImage(filePath);
}
