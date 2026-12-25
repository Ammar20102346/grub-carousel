#!/usr/bin/env node
// carousel-gen: render arbitrary HTML/CSS pages into GRUB carousel cards,
// or compile a local-builder project.json into an ESP-ready payload.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { ConfigError, loadConfig, parseSize, resolvePageSpec } from './lib/config.mjs';
import { RenderError, browserVersion, launchBrowser, renderPage } from './lib/render.mjs';
import { PngError, describePng } from './lib/png.mjs';
import { generateBundle } from './lib/bundle.mjs';
import { ProjectError, compileProject, validateProject } from './lib/project.mjs';
import { REPO_ROOT } from './lib/render.mjs';

const HELP = `carousel-gen — turn arbitrary HTML/CSS pages into GRUB carousel cards

USAGE
  carousel-gen shot <page.html|URL> --size WxH [--out FILE] [options]
  carousel-gen bundle --config FILE [--out DIR] [options]
  carousel-gen project --config project.json --out DIR [--payload-dir DIR]

COMMANDS
  shot     Render one page (local HTML file, dev-server URL or remote URL)
           at an exact viewport size and save it as a GRUB-safe PNG.
  bundle   Render every configured card at every configured display profile,
           write manifest.txt for each profile and a preview.html gallery.
  project  Compile a local-builder project.json (HTML pages, folder files or
           images with manual boot targets) into an ESP-ready payload using
           a prebuilt GRUBX64.EFI template. GRUB configs are generated from
           fixed templates and validated values.

OPTIONS
  --size WxH          Target viewport for "shot" (e.g. 2560x1440).
  --out PATH          Output PNG ("shot"), bundle directory ("bundle") or
                      payload directory ("project").
  --config FILE       Bundle config JSON or local-builder project.json.
  --payload-dir DIR   Directory containing the prebuilt GRUBX64.EFI and
                      payload.json for "project" (default: artifacts/payload).
  --id ID             Card id metadata for "shot" (default: "shot").
  --title TITLE       Card title metadata for "shot".
  --allow-network     Allow HTTP(S) requests to arbitrary hosts. By default
                      only the entry page's origin and localhost are allowed.
  --wait-ms N         Extra delay after fonts/images are ready.
  --timeout-ms N      Per-page timeout in milliseconds (default 30000).
  --animations MODE   "disabled" (default; fast-forward CSS animations) or
                      "allow" (capture the current frame after --wait-ms).
  --verbose           Print progress and page console warnings.
  -h, --help          Show this help.

PAGE CONTRACT
  The viewport is the card: design the page to fill 100vw x 100vh.
  window.CAROUSEL is injected before page scripts run with ids/titles of the
  current card, its circular neighbours, profile size and default card.
  Elements with data-carousel-field="left.title" (etc.) are filled with the
  same data after load. Optional: set window.carouselReady to a Promise to
  delay capture until your page is ready.

Examples
  scripts/carousel-gen.sh shot page.html --size 2560x1440 --out card.png
  scripts/carousel-gen.sh bundle --config generator/examples/cards.json \\
      --out artifacts/bundle
  scripts/carousel-gen.sh project --config boot-entry/sample-project.json \\
      --out artifacts/boot/EFI/Carousel
`;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const VALUE_FLAGS = new Set([
  'size',
  'out',
  'config',
  'payload-dir',
  'id',
  'title',
  'wait-ms',
  'timeout-ms',
  'animations',
]);
const BOOL_FLAGS = new Set(['allow-network', 'verbose', 'help']);

function parseArgv(argv) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      if (arg.startsWith('-') && arg !== '-') {
        throw new UsageError(`unknown option "${arg}"`);
      }
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    let value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (BOOL_FLAGS.has(name)) {
      if (value !== undefined) {
        if (value === 'true') value = true;
        else if (value === 'false') value = false;
        else throw new UsageError(`option --${name} does not take a value`);
      } else {
        value = true;
      }
      opts[name] = value;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new UsageError(`unknown option "--${name}"`);
    }
    if (value === undefined) {
      if (i + 1 >= argv.length) {
        throw new UsageError(`option --${name} requires a value`);
      }
      value = argv[++i];
    }
    opts[name] = value;
  }
  return { opts, positionals };
}

function parseNonNegativeInt(value, flag, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^[0-9]+$/.test(String(value))) {
    throw new UsageError(`${flag}: expected an integer, got "${value}"`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new UsageError(`${flag}: expected an integer between ${min} and ${max}`);
  }
  return n;
}

async function commandShot(opts, positionals) {
  if (positionals.length !== 1) {
    throw new UsageError('shot expects exactly one <page.html|URL> argument');
  }
  if (!opts.size) throw new UsageError('shot requires --size WxH');
  const size = parseSize(opts.size);
  const page = resolvePageSpec(positionals[0], process.cwd(), 'page');
  const out = path.resolve(opts.out || `card-${size.width}x${size.height}.png`);

  const waitMs =
    opts['wait-ms'] !== undefined
      ? parseNonNegativeInt(opts['wait-ms'], '--wait-ms', { max: 60000 })
      : 0;
  const timeoutMs =
    opts['timeout-ms'] !== undefined
      ? parseNonNegativeInt(opts['timeout-ms'], '--timeout-ms', { min: 1000, max: 300000 })
      : 30000;
  const animations = opts.animations || 'disabled';
  if (animations !== 'disabled' && animations !== 'allow') {
    throw new UsageError('--animations must be "disabled" or "allow"');
  }

  const id = opts.id || 'shot';
  const title = opts.title || id;
  const meta = {
    id,
    title,
    subtitle: '',
    action: '',
    index: 0,
    position: 1,
    total: 1,
    isDefault: true,
    timeout: 0,
    profile: { width: size.width, height: size.height, label: `${size.width} × ${size.height}` },
    left: { id, title },
    right: { id, title },
    default: { id, title },
  };

  const browser = await launchBrowser();
  try {
    const result = await renderPage({
      browser,
      pageUrl: page.href,
      width: size.width,
      height: size.height,
      outPath: out,
      meta,
      waitMs,
      timeoutMs,
      allowNetwork: Boolean(opts['allow-network']),
      animations,
      verbose: Boolean(opts.verbose),
    });
    for (const warning of result.warnings) {
      console.error(`carousel-gen: warning: ${warning}`);
    }
    console.log(`rendered ${describePng(result.info)} (${result.info.bytes} bytes) -> ${out}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

async function commandBundle(opts, positionals) {
  if (positionals.length !== 0) {
    throw new UsageError(`bundle takes no positional arguments (got "${positionals.join(' ')}")`);
  }
  if (!opts.config) throw new UsageError('bundle requires --config FILE');

  const overrides = {};
  if (opts['allow-network'] !== undefined) overrides.allowNetwork = Boolean(opts['allow-network']);
  if (opts['wait-ms'] !== undefined) {
    overrides.waitMs = parseNonNegativeInt(opts['wait-ms'], '--wait-ms', { max: 60000 });
  }
  if (opts['timeout-ms'] !== undefined) {
    overrides.timeoutMs = parseNonNegativeInt(opts['timeout-ms'], '--timeout-ms', {
      min: 1000,
      max: 300000,
    });
  }

  const config = loadConfig(opts.config, overrides);
  if (opts.animations !== undefined) {
    if (opts.animations !== 'disabled' && opts.animations !== 'allow') {
      throw new UsageError('--animations must be "disabled" or "allow"');
    }
    config.animations = opts.animations;
  }

  const outDir = path.resolve(opts.out || 'artifacts/bundle');
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await launchBrowser();
  try {
    if (opts.verbose) {
      console.error(`[bundle] Chromium ${browserVersion(browser)} · output ${outDir}`);
    }
    const result = await generateBundle(config, {
      outDir,
      browser,
      verbose: false,
      log: (line) => console.error(line),
      onProgress: opts.verbose
        ? (event) => {
            if (event.type === 'card-start') {
              console.error(
                `[bundle ${event.done + 1}/${event.total}] ${event.cardId} @ ${event.profile.width}×${event.profile.height}`,
              );
            }
          }
        : null,
      onWarning: ({ card, profile, warning }) => {
        console.error(`carousel-gen: ${card.id} @ ${profile.label}: warning: ${warning}`);
      },
    });

    const previewPath = path.join(outDir, 'preview.html');
    console.log(
      `bundle: ${config.cards.length} card(s) × ${config.profiles.length} profile(s) -> ${outDir}`,
    );
    console.log(
      `manifest(s): ${config.profiles.map((p) => path.join(outDir, p.label, 'manifest.txt')).join(', ')}`,
    );
    console.log(`preview: ${previewPath}`);
    void result;
  } finally {
    await browser.close().catch(() => {});
  }
}

async function commandProject(opts, positionals) {
  if (positionals.length !== 0) {
    throw new UsageError(`project takes no positional arguments (got "${positionals.join(' ')}")`);
  }
  if (!opts.config) throw new UsageError('project requires --config project.json');
  if (!opts.out) throw new UsageError('project requires --out DIR');

  const configPath = path.resolve(opts.config);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new ConfigError(`cannot read project ${configPath}: ${err.message}`);
  }
  const project = validateProject(raw);
  const projectDir = path.dirname(configPath);
  const outDir = path.resolve(opts.out);
  if (outDir === '/' || outDir === path.parse(outDir).root) {
    throw new UsageError('--out must not be the filesystem root');
  }
  const payloadDir =
    opts['payload-dir'] ||
    process.env.GRUB_CAROUSEL_PAYLOAD_DIR ||
    path.join(REPO_ROOT, 'artifacts', 'payload');

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const started = Date.now();
  const result = await compileProject({
    project,
    projectDir,
    payloadDir,
    outDir,
    verbose: Boolean(opts.verbose),
    containSources: false,
    onProgress: opts.verbose
      ? (event) => {
          if (event.type === 'card-start') {
            console.error(
              `[project ${event.done + 1}/${event.total}] ${event.cardTitle} @ ${event.profile.width}×${event.profile.height}`,
            );
          }
        }
      : null,
  });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `project: ${result.buildInfo.cards.length} card(s) × ${result.buildInfo.profiles.length} profile(s) -> ${outDir} (${secs}s)`,
  );
  console.log(`payload: ${result.buildInfo.payloadVersion} (GRUBX64.EFI sha256 ${result.buildInfo.efiSha256.slice(0, 16)}…)`);
  console.log(`profiles: ${result.buildInfo.profiles.join(', ')}`);
  console.log(`build: ${result.buildInfo.buildId}`);
}

async function main() {
  const { opts, positionals } = parseArgv(process.argv.slice(2));
  if (opts.help || positionals.length === 0) {
    if (opts.help) {
      process.stdout.write(HELP);
      return;
    }
    throw new UsageError('missing command (expected "shot", "bundle" or "project"); use --help');
  }
  const [command, ...rest] = positionals;
  if (command === 'shot') {
    await commandShot(opts, rest);
  } else if (command === 'bundle') {
    await commandBundle(opts, rest);
  } else if (command === 'project') {
    await commandProject(opts, rest);
  } else {
    throw new UsageError(`unknown command "${command}" (expected "shot", "bundle" or "project")`);
  }
}

main().catch((err) => {
  if (err instanceof UsageError) {
    console.error(`carousel-gen: ${err.message}\nTry "carousel-gen --help".`);
    process.exitCode = 2;
    return;
  }
  if (err instanceof ProjectError) {
    console.error(`carousel-gen: project error: ${err.message}`);
    if (err.hint) console.error(`carousel-gen: hint: ${err.hint}`);
    process.exitCode =
      ['INVALID_PROJECT', 'INVALID_BOOT_TARGET', 'NO_CARDS', 'MISSING_BOOT_TARGET', 'INVALID_PROFILES'].includes(err.code)
        ? 2
        : 1;
    return;
  }
  if (err instanceof ConfigError) {
    console.error(`carousel-gen: config error: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  if (err instanceof RenderError || err instanceof PngError) {
    console.error(`carousel-gen: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  console.error(`carousel-gen: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exitCode = 1;
});
