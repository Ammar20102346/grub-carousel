// Application service layer: project mutations, imports, thumbnails, profile
// planning, boot-target discovery and background generation jobs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  MAX_CARDS,
  PROJECT_SCHEMA,
  PROJECT_VERSION,
  ProjectError,
  compileProject,
  normalizeTitle,
  validateProject,
} from '../../generator/lib/project.mjs';
import { targetLabel, TargetError, normalizeBootTarget } from '../../generator/lib/targets.mjs';
import { planDisplayProfiles, validateProfileList } from '../../generator/lib/profiles.mjs';
import { ImageSourceError, inspectImage, isSupportedImagePath, renderImageCard } from '../../generator/lib/image.mjs';
import { RenderError, launchBrowser, renderPage } from '../../generator/lib/render.mjs';
import { describePng } from '../../generator/lib/png.mjs';
import { discoverBootTargets } from './discovery.mjs';
import {
  ImportError,
  analyzeBatchFiles,
  buildImageCardFields,
  isHtmlPath,
  listSourceFiles,
  missingDependencies,
  newCardId,
  normalizeImportBatch,
  readSourceText,
  titleFromFilename,
  titleFromHtml,
  writeSources,
} from './importer.mjs';
import { ProjectStore, StoreError } from './store.mjs';

export const DISPLAY_CAVEAT =
  'Desktop resolution detection cannot guarantee that firmware exposes the same mode. Compatible fallback sizes are generated too, and the text-menu recovery path (Esc) remains available.';

export const THUMBNAIL_WIDTH = 480;
export const THUMBNAIL_HEIGHT = 270;

function randomId(prefix, bytes = 6) {
  return `${prefix}-${crypto.randomBytes(bytes).toString('hex')}`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function revisionOf(project) {
  const hash = crypto.createHash('sha256');
  hash.update(
    JSON.stringify({
      id: project.id,
      cards: project.cards,
      defaultCardId: project.defaultCardId,
      timeout: project.timeout,
      profiles: project.profiles,
      advanced: project.advanced,
    }),
  );
  return hash.digest('hex');
}

function activeProfileLabels(project) {
  const excluded = new Set();
  for (const card of project.cards) {
    if (card.sourceType === 'image' && card.image) {
      for (const label of card.image.excludeProfiles) excluded.add(label);
    }
  }
  return project.profiles.items.map(([w, h]) => `${w}x${h}`).filter((label) => !excluded.has(label));
}

function projectErrorToStoreError(err, fallbackStatus = 400) {
  if (err instanceof StoreError) return err;
  if (err instanceof ImportError) {
    return new StoreError(err.message, { status: fallbackStatus, code: err.code });
  }
  if (err instanceof ProjectError) {
    return new StoreError(err.message, { status: fallbackStatus, code: err.code });
  }
  if (err instanceof TargetError) {
    return new StoreError(err.message, { status: fallbackStatus, code: err.code });
  }
  if (err && err.message) return new StoreError(err.message, { status: fallbackStatus, code: 'ERROR' });
  return new StoreError('Unexpected error', { status: 500, code: 'ERROR' });
}

export class CarouselService {
  constructor({ dataDir, payloadDir, drmRoot = '/sys/class/drm', store = null } = {}) {
    this.store = store || new ProjectStore({ dataDir, payloadDir });
    this.payloadDir = payloadDir;
    this.drmRoot = drmRoot;
    this.jobs = new Map();
    this.running = new Map();
  }

  commandsFor(projectId) {
    return {
      try: `sudo grub-carousel try ${projectId}`,
      install: `sudo grub-carousel install ${projectId}`,
      status: 'sudo grub-carousel status',
      uninstall: 'sudo grub-carousel uninstall',
      reboot: 'systemctl reboot',
    };
  }

  projectPayloadInfo(project) {
    const preview = this.previewInfo(project);
    return {
      project,
      bootTargets: discoverBootTargets(),
      commands: this.commandsFor(project.id),
      preview,
      displayCaveat: DISPLAY_CAVEAT,
      capabilities: {
        platform: 'x86_64 UEFI only',
        maxCards: MAX_CARDS,
        thumbnail: { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT },
      },
    };
  }

  createProject({ title } = {}) {
    const project = this.store.newProject({ title });
    return this.projectPayloadInfo(project);
  }

  getProject(id) {
    return this.projectPayloadInfo(this.store.loadProject(id));
  }

  listProjects() {
    return { projects: this.store.listProjects() };
  }

  async updateProject(id, patch) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new StoreError('update body must be a JSON object', { status: 400, code: 'BAD_REQUEST' });
    }
    const allowed = new Set(['title', 'cards', 'order', 'defaultCardId', 'timeout', 'profiles', 'advanced']);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) {
        throw new StoreError(`unknown update field "${key}"`, { status: 400, code: 'BAD_REQUEST' });
      }
    }
    return this.store.withProject(id, async () => {
      const current = this.store.loadProject(id);
      const next = structuredClone(current);

      if ('title' in patch) {
        try {
          next.title = normalizeTitle(patch.title, 'title');
        } catch (err) {
          throw projectErrorToStoreError(err);
        }
      }

      if ('cards' in patch) {
        if (!Array.isArray(patch.cards)) {
          throw new StoreError('cards must be a list', { status: 400, code: 'BAD_REQUEST' });
        }
        for (const item of patch.cards) {
          if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            throw new StoreError('each card update must be an object', { status: 400, code: 'BAD_REQUEST' });
          }
          const itemKeys = new Set(['id', 'title', 'bootTarget', 'image']);
          for (const key of Object.keys(item)) {
            if (!itemKeys.has(key)) {
              throw new StoreError(`unknown card update field "${key}"`, { status: 400, code: 'BAD_REQUEST' });
            }
          }
          const card = next.cards.find((c) => c.id === item.id);
          if (!card) throw new StoreError(`unknown card id "${String(item.id)}"`, { status: 400, code: 'UNKNOWN_CARD' });
          if ('title' in item) {
            try {
              card.title = normalizeTitle(item.title, 'title');
            } catch (err) {
              throw projectErrorToStoreError(err);
            }
          }
          if ('bootTarget' in item) {
            try {
              card.bootTarget = normalizeBootTarget(item.bootTarget);
            } catch (err) {
              if (err instanceof TargetError) {
                throw new StoreError(`Boot target for "${card.title}": ${err.message}`, {
                  status: 400,
                  code: err.code,
                });
              }
              throw err;
            }
          }
          if ('image' in item) {
            if (card.sourceType !== 'image') {
              throw new StoreError('image options are only valid for image cards', { status: 400, code: 'BAD_REQUEST' });
            }
            if (item.image === null || typeof item.image !== 'object' || Array.isArray(item.image)) {
              throw new StoreError('image options must be an object', { status: 400, code: 'BAD_REQUEST' });
            }
            const imgKeys = new Set(['background', 'allowUpscale', 'excludeProfiles']);
            for (const key of Object.keys(item.image)) {
              if (!imgKeys.has(key)) {
                throw new StoreError(`unknown image option "${key}"`, { status: 400, code: 'BAD_REQUEST' });
              }
            }
            card.image = { ...card.image, ...item.image };
          }
        }
      }

      if ('order' in patch) {
        if (!Array.isArray(patch.order) || patch.order.some((v) => typeof v !== 'string')) {
          throw new StoreError('order must be a list of card ids', { status: 400, code: 'BAD_REQUEST' });
        }
        const ids = next.cards.map((c) => c.id);
        if (patch.order.length !== ids.length || new Set(patch.order).size !== ids.length) {
          throw new StoreError('order must list every card exactly once', { status: 400, code: 'BAD_REQUEST' });
        }
        const byId = new Map(next.cards.map((c) => [c.id, c]));
        if (patch.order.some((cid) => !byId.has(cid))) {
          throw new StoreError('order contains an unknown card id', { status: 400, code: 'BAD_REQUEST' });
        }
        next.cards = patch.order.map((cid) => byId.get(cid));
      }

      if ('defaultCardId' in patch) {
        next.defaultCardId = patch.defaultCardId;
      }
      if ('timeout' in patch) next.timeout = patch.timeout;
      if ('profiles' in patch) next.profiles = patch.profiles;
      if ('advanced' in patch) next.advanced = patch.advanced;

      let validated;
      try {
        validated = validateProject(next);
      } catch (err) {
        throw projectErrorToStoreError(err);
      }
      if (revisionOf(validated) !== revisionOf(current)) {
        validated.generated = null;
      } else {
        validated.generated = current.generated;
      }
      const saved = this.store.saveProject(validated);

      // Refresh thumbnails for image cards whose background changed.
      if (Array.isArray(patch.cards)) {
        const changedImageCards = [];
        for (const item of patch.cards) {
          if (item && item.image && 'background' in item.image) {
            const card = saved.cards.find((c) => c.id === item.id);
            if (card && card.sourceType === 'image') changedImageCards.push(card);
          }
        }
        if (changedImageCards.length > 0) {
          await this.generateThumbnails(saved, changedImageCards);
        }
      }
      return this.projectPayloadInfo(saved);
    });
  }

  // -----------------------------------------------------------------------
  // Thumbnails
  // -----------------------------------------------------------------------

  thumbnailMeta(card) {
    return {
      id: card.id,
      title: card.title,
      subtitle: card.bootTarget ? targetLabel(card.bootTarget) : '',
      action: '',
      index: 0,
      position: 1,
      total: 1,
      isDefault: true,
      timeout: 0,
      profile: { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT, label: `${THUMBNAIL_WIDTH} × ${THUMBNAIL_HEIGHT}` },
      left: { id: card.id, title: card.title },
      right: { id: card.id, title: card.title },
      default: { id: card.id, title: card.title },
    };
  }

  async renderThumbnail(browser, project, card) {
    const thumbsDir = this.store.thumbsDir(project.id);
    fs.mkdirSync(thumbsDir, { recursive: true });
    const outPath = path.join(thumbsDir, `${card.id}.png`);
    const sourceAbs = path.join(this.store.sourcesDir(project.id), ...card.source.split('/'));
    if (card.sourceType === 'image') {
      return renderImageCard({
        browser,
        imagePath: sourceAbs,
        width: THUMBNAIL_WIDTH,
        height: THUMBNAIL_HEIGHT,
        outPath,
        background: card.image.background,
        title: card.title,
        timeoutMs: 20000,
      });
    }
    return renderPage({
      browser,
      pageUrl: pathToFileURL(sourceAbs).href,
      width: THUMBNAIL_WIDTH,
      height: THUMBNAIL_HEIGHT,
      outPath,
      meta: this.thumbnailMeta(card),
      waitMs: 0,
      timeoutMs: 20000,
      allowNetwork: project.advanced.allowNetwork,
      animations: 'disabled',
    });
  }

  async generateThumbnails(project, cards) {
    const issues = [];
    if (!cards || cards.length === 0) return { issues };
    let browser;
    try {
      browser = await launchBrowser();
    } catch (err) {
      for (const card of cards) {
        issues.push({ cardId: card.id, message: `Thumbnail could not be rendered: ${err.message}` });
      }
      return { issues };
    }
    try {
      for (const card of cards) {
        try {
          await this.renderThumbnail(browser, project, card);
        } catch (err) {
          issues.push({
            cardId: card.id,
            message: `Thumbnail could not be rendered for "${card.title}": ${err.message}`,
          });
        }
      }
    } finally {
      await browser.close().catch(() => {});
    }
    return { issues };
  }

  thumbnailFile(id, cardId) {
    if (typeof cardId !== 'string' || !/^[A-Za-z0-9_.-]{1,63}$/.test(cardId)) {
      throw new StoreError('card not found', { status: 404, code: 'CARD_NOT_FOUND' });
    }
    const project = this.store.loadProject(id);
    if (!project.cards.some((c) => c.id === cardId)) {
      throw new StoreError('card not found', { status: 404, code: 'CARD_NOT_FOUND' });
    }
    const file = path.join(this.store.thumbsDir(id), `${cardId}.png`);
    if (!fs.existsSync(file)) {
      throw new StoreError('thumbnail not available', { status: 404, code: 'NO_THUMBNAIL' });
    }
    return file;
  }

  // -----------------------------------------------------------------------
  // Import
  // -----------------------------------------------------------------------

  makePageCard(project, relPath, title, existingMissing = []) {
    const card = {
      id: newCardId(new Set(project.cards.map((c) => c.id))),
      sourceType: 'html',
      source: relPath,
      title: title || titleFromFilename(relPath),
      bootTarget: null,
      image: null,
    };
    project.cards.push(card);
    if (!project.defaultCardId) project.defaultCardId = card.id;
    return card;
  }

  makeImageCard(project, relPath, title, fields, existingMissing = []) {
    const card = {
      id: newCardId(new Set(project.cards.map((c) => c.id))),
      sourceType: 'image',
      source: relPath,
      title: title || titleFromFilename(relPath),
      bootTarget: null,
      image: {
        fit: 'contain',
        background: 'blur',
        allowUpscale: false,
        excludeProfiles: [],
        sourceWidth: fields.sourceWidth,
        sourceHeight: fields.sourceHeight,
        format: fields.format,
      },
    };
    project.cards.push(card);
    if (!project.defaultCardId) project.defaultCardId = card.id;
    void existingMissing;
    return card;
  }

  validateOrThrow(project) {
    try {
      return validateProject(project);
    } catch (err) {
      throw projectErrorToStoreError(err, 400);
    }
  }

  async importIntoProject(id, rawFiles) {
    const batch = normalizeImportBatch(rawFiles);
    return this.store.withProject(id, async () => {
      const project = structuredClone(this.store.loadProject(id));
      const sourcesDir = this.store.sourcesDir(id);
      const existingFiles = listSourceFiles(sourcesDir);
      const batchByPath = new Map(batch.files.map((f) => [f.path, f]));
      const available = new Set([...existingFiles, ...batch.files.map((f) => f.path)]);
      const existingBySource = new Map(project.cards.map((c) => [c.source, c]));
      const readBatchOrSource = (rel) => {
        if (batchByPath.has(rel)) return batchByPath.get(rel).data.toString('utf8');
        return readSourceText(sourcesDir, rel);
      };

      // HTML pages in the batch. Entry pages (root index.html) are listed first
      // so the selection UI suggests them naturally.
      const htmlCandidates = [];
      for (const file of batch.files) {
        if (!isHtmlPath(file.path)) continue;
        const htmlText = file.data.toString("utf8");
        const missing = missingDependencies(file.path, available, {
          htmlText,
          readText: readBatchOrSource,
        });
        htmlCandidates.push({
          path: file.path,
          title: titleFromHtml(htmlText, titleFromFilename(file.path)),
          suggested: /^index\.html?$/i.test(file.path),
          missing,
        });
      }
      htmlCandidates.sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.path.localeCompare(b.path));

      // A standalone HTML file with relative dependencies that were not part
      // of the upload cannot render correctly: explain the exact remedy.
      if (batch.files.length === 1 && htmlCandidates.length === 1 && htmlCandidates[0].missing.length > 0) {
        const missing = htmlCandidates[0].missing;
        throw new StoreError(
          'This page references external assets. Import its complete folder or ZIP instead.',
          {
            status: 422,
            code: 'MISSING_ASSETS',
          },
        );
      }

      const issues = [];
      const addedCards = [];
      let needsSelection = false;
      let candidates = [];
      let message = '';

      if (htmlCandidates.length > 0) {
        writeSources(sourcesDir, batch.files);
        const newCandidates = htmlCandidates.filter((c) => !existingBySource.has(c.path));
        for (const c of htmlCandidates) {
          if (c.missing.length > 0) {
            issues.push({
              path: c.path,
              message: `"${c.title}" references assets that are not in the import: ${c.missing.slice(0, 5).join(', ')}`,
              missing: c.missing,
            });
          }
        }
        candidates = htmlCandidates.map((c) => ({
          path: c.path,
          title: c.title,
          suggested: c.suggested,
          missing: c.missing,
          existing: existingBySource.has(c.path),
        }));
        if (newCandidates.length === 0) {
          message = 'Those HTML pages are already in the carousel. Any referenced assets were updated.';
        } else if (newCandidates.length === 1) {
          if (project.cards.length >= MAX_CARDS) {
            throw new StoreError(`This carousel already has the maximum of ${MAX_CARDS} cards.`, {
              status: 400,
              code: 'TOO_MANY_CARDS',
            });
          }
          const c = newCandidates[0];
          const card = this.makePageCard(project, c.path, c.title);
          addedCards.push(card);
          message = `Added "${card.title}".`;
        } else {
          needsSelection = true;
          message = `${newCandidates.length} HTML pages were found. Choose which pages should become carousel cards.`;
        }
      } else {
        // No HTML pages: valid supported images become cards; everything
        // else (including invalid images) is reported without blocking.
        const imageCandidates = [];
        for (const file of batch.files) {
          if (!isSupportedImagePath(file.path)) continue;
          try {
            const fields = buildImageCardFields(file.path, file.data);
            imageCandidates.push({ path: file.path, title: titleFromFilename(file.path), fields });
          } catch (err) {
            issues.push({ path: file.path, message: `Skipped image "${file.path}": ${err.message}` });
          }
        }
        if (imageCandidates.length === 0) {
          if (issues.length > 0) {
            throw new StoreError(`No readable images were found. ${issues[0].message}`, {
              status: 422,
              code: 'IMAGE_INVALID',
            });
          }
          throw new StoreError(
            'No HTML pages or images were found in this import. Supported cards are .html pages and PNG, JPEG or WebP images.',
            { status: 422, code: 'NO_CONTENT' },
          );
        }
        writeSources(sourcesDir, batch.files);
        for (const candidate of imageCandidates) {
          if (existingBySource.has(candidate.path)) {
            issues.push({ path: candidate.path, message: `"${candidate.path}" is already in the carousel.` });
            continue;
          }
          if (project.cards.length >= MAX_CARDS) {
            throw new StoreError(`This carousel already has the maximum of ${MAX_CARDS} cards.`, {
              status: 400,
              code: 'TOO_MANY_CARDS',
            });
          }
          const card = this.makeImageCard(project, candidate.path, candidate.title, candidate.fields);
          addedCards.push(card);
        }
        if (addedCards.length > 0) {
          message =
            addedCards.length === 1
              ? `Added image "${addedCards[0].title}".`
              : `Added ${addedCards.length} images.`;
        } else {
          message = 'Those images are already in the carousel.';
        }
      }

      // Thumbnails for newly added cards (best effort; errors are surfaced as
      // non-blocking issues next to the card).
      let validated = this.validateOrThrow(project);
      validated.generated = null;
      if (addedCards.length > 0) {
        const thumb = await this.generateThumbnails(validated, addedCards);
        issues.push(...thumb.issues);
      }
      const saved = this.store.saveProject(validated);
      return {
        project: saved,
        analysis: {
          needsSelection,
          candidates,
          addedCards: saved.cards.filter((c) => addedCards.some((a) => a.id === c.id)),
          issues,
          message,
        },
        commands: this.commandsFor(id),
        bootTargets: discoverBootTargets(),
        preview: this.previewInfo(saved),
        displayCaveat: DISPLAY_CAVEAT,
      };
    });
  }

  async addPages(id, paths) {
    if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => typeof p !== 'string')) {
      throw new StoreError('paths must be a non-empty list of page paths', { status: 400, code: 'BAD_REQUEST' });
    }
    return this.store.withProject(id, async () => {
      const project = structuredClone(this.store.loadProject(id));
      const sourcesDir = this.store.sourcesDir(id);
      const existingFiles = new Set(listSourceFiles(sourcesDir));
      const existingBySource = new Map(project.cards.map((c) => [c.source, c]));
      const added = [];
      const issues = [];
      for (const rel of [...new Set(paths)]) {
        if (!existingFiles.has(rel)) {
          throw new StoreError(`Page not found in the project sources: ${rel}`, {
            status: 400,
            code: 'PAGE_NOT_FOUND',
          });
        }
        if (!isHtmlPath(rel)) {
          throw new StoreError(`Not an HTML page: ${rel}`, { status: 400, code: 'NOT_HTML' });
        }
        if (existingBySource.has(rel)) continue;
        if (project.cards.length >= MAX_CARDS) {
          throw new StoreError(`This carousel already has the maximum of ${MAX_CARDS} cards.`, {
            status: 400,
            code: 'TOO_MANY_CARDS',
          });
        }
        const htmlText = readSourceText(sourcesDir, rel) ?? '';
        const missing = missingDependencies(rel, existingFiles, {
          htmlText,
          readText: (p) => readSourceText(sourcesDir, p),
        });
        if (missing.length > 0) {
          issues.push({
            path: rel,
            message: `"${titleFromFilename(rel)}" references missing assets: ${missing.slice(0, 5).join(', ')}`,
            missing,
          });
        }
        const title = titleFromHtml(htmlText, titleFromFilename(rel));
        const card = this.makePageCard(project, rel, title);
        added.push(card);
      }
      if (added.length === 0) {
        throw new StoreError('None of the selected pages are new cards.', { status: 400, code: 'NO_NEW_PAGES' });
      }
      const validated = this.validateOrThrow(project);
      validated.generated = null;
      const thumb = await this.generateThumbnails(validated, added);
      issues.push(...thumb.issues);
      const saved = this.store.saveProject(validated);
      return {
        project: saved,
        addedCards: saved.cards.filter((c) => added.some((a) => a.id === c.id)),
        issues,
        commands: this.commandsFor(id),
        bootTargets: discoverBootTargets(),
        preview: this.previewInfo(saved),
        displayCaveat: DISPLAY_CAVEAT,
      };
    });
  }

  async removeCard(id, cardId) {
    return this.store.withProject(id, async () => {
      const project = structuredClone(this.store.loadProject(id));
      const index = project.cards.findIndex((c) => c.id === cardId);
      if (index < 0) throw new StoreError('card not found', { status: 404, code: 'CARD_NOT_FOUND' });
      project.cards.splice(index, 1);
      if (project.defaultCardId === cardId) {
        project.defaultCardId = project.cards.length > 0 ? project.cards[0].id : null;
      }
      project.generated = null;
      const saved = this.store.saveProject(this.validateOrThrow(project));
      try {
        fs.rmSync(path.join(this.store.thumbsDir(id), `${cardId}.png`), { force: true });
      } catch {
        // ignore
      }
      return this.projectPayloadInfo(saved);
    });
  }

  // -----------------------------------------------------------------------
  // Display profile planning
  // -----------------------------------------------------------------------

  async planProfiles(id, { browserWidth, browserHeight, force = false } = {}) {
    let hint = null;
    const bw = Number(browserWidth);
    const bh = Number(browserHeight);
    if (Number.isInteger(bw) && Number.isInteger(bh) && bw > 0 && bh > 0) {
      hint = { width: bw, height: bh };
    }
    const plan = planDisplayProfiles({ drmRoot: this.drmRoot, browserHint: hint });
    const planInfo = {
      native: plan.native,
      source: plan.source,
      connector: plan.connector,
      profiles: plan.profiles,
      notes: plan.notes,
      caveat: DISPLAY_CAVEAT,
    };
    return this.store.withProject(id, async () => {
      let project = this.store.loadProject(id);
      if (project.profiles.source === 'manual' && !force) {
        return { applied: false, plan: planInfo, project, commands: this.commandsFor(id) };
      }
      const next = structuredClone(project);
      next.profiles = {
        source: plan.source,
        native: [plan.native.width, plan.native.height],
        items: plan.profiles.map((p) => [p.width, p.height]),
      };
      let validated;
      try {
        validated = validateProject(next);
      } catch (err) {
        throw projectErrorToStoreError(err, 400);
      }
      if (revisionOf(validated) !== revisionOf(project)) {
        validated.generated = null;
        project = this.store.saveProject(validated);
      } else {
        project = project;
      }
      return { applied: true, plan: planInfo, project, commands: this.commandsFor(id) };
    });
  }

  // -----------------------------------------------------------------------
  // Generation jobs
  // -----------------------------------------------------------------------

  startGeneration(id) {
    if (this.running.has(id)) {
      throw new StoreError('Generation is already running for this project.', {
        status: 409,
        code: 'GENERATION_RUNNING',
      });
    }
    const project = this.store.loadProject(id);
    const jobId = randomId('job');
    const labels = activeProfileLabels(project);
    const steps = [];
    project.cards.forEach((card) => {
      labels.forEach((label) => {
        const [w, h] = label.split('x').map(Number);
        steps.push({
          key: `${card.id}@${label}`,
          cardId: card.id,
          cardTitle: card.title,
          profile: label,
          profileWidth: w,
          profileHeight: h,
          status: 'pending',
          error: null,
          hint: null,
        });
      });
    });
    const job = {
      id: jobId,
      projectId: id,
      state: 'running',
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: null,
      total: steps.length,
      done: 0,
      steps,
      warnings: [],
      error: null,
      result: null,
    };
    this.jobs.set(jobId, job);
    this.running.set(id, jobId);
    // Keep only the most recent finished jobs in memory.
    if (this.jobs.size > 40) {
      for (const [jid, j] of this.jobs) {
        if (this.jobs.size <= 30) break;
        if (j.state !== 'running') this.jobs.delete(jid);
      }
    }
    this.runGeneration(job, project).catch((err) => {
      // runGeneration handles its own errors; this is a last-resort guard.
      job.state = 'failed';
      job.finishedAt = new Date().toISOString();
      job.error = {
        message: `Generation failed: ${err && err.message ? err.message : String(err)}`,
        hint: 'Try generating again. If it keeps failing, check the project files.',
        code: 'INTERNAL',
      };
      this.running.delete(id);
    });
    return job;
  }

  getJob(jobId) {
    const job = this.jobs.get(String(jobId));
    if (!job) throw new StoreError('job not found', { status: 404, code: 'JOB_NOT_FOUND' });
    return job;
  }

  findStep(job, cardId, profileLabel = null) {
    if (!cardId) return null;
    return (
      job.steps.find((s) => s.cardId === cardId && (profileLabel === null || s.profile === profileLabel)) || null
    );
  }

  async runGeneration(job, project) {
    const id = project.id;
    const snapshot = revisionOf(project);
    const buildsDir = this.store.buildsDir(id);
    fs.mkdirSync(buildsDir, { recursive: true });
    const staging = path.join(buildsDir, job.id);
    fs.rmSync(staging, { recursive: true, force: true });
    const outDir = path.join(staging, 'payload');
    try {
      const result = await compileProject({
        project,
        projectDir: this.store.projectDir(id),
        sourceRoot: this.store.sourcesDir(id),
        payloadDir: this.payloadDir,
        outDir,
        verbose: false,
        containSources: true,
        onProgress: (event) => {
          if (event.type === 'card-start') {
            const step = this.findStep(job, event.cardId, event.profile.label);
            if (step) {
              step.status = 'rendering';
              step.error = null;
              step.hint = null;
            }
          } else if (event.type === 'card-done') {
            const step = this.findStep(job, event.cardId, event.profile.label);
            if (step) {
              step.status = 'done';
              step.error = null;
              step.hint = null;
            }
            job.done = job.steps.filter((s) => s.status === 'done').length;
            for (const warning of event.warnings || []) {
              if (job.warnings.length < 100) job.warnings.push(`${event.cardTitle} @ ${event.profile.label}: ${warning}`);
            }
          }
        },
      });

      const finalize = await this.store.withProject(id, async () => {
        const latest = this.store.loadProject(id);
        if (revisionOf(latest) !== snapshot) return { stale: true };
        const payloadDir = this.store.payloadOutDir(id);
        const oldDir = `${payloadDir}.old-${job.id}`;
        fs.rmSync(oldDir, { recursive: true, force: true });
        let movedOld = false;
        if (fs.existsSync(payloadDir)) {
          fs.renameSync(payloadDir, oldDir);
          movedOld = true;
        }
        try {
          fs.renameSync(outDir, payloadDir);
        } catch (err) {
          if (movedOld && !fs.existsSync(payloadDir)) fs.renameSync(oldDir, payloadDir);
          throw err;
        }
        fs.rmSync(oldDir, { recursive: true, force: true });
        latest.generated = {
          buildId: result.buildInfo.buildId,
          generatedAt: result.buildInfo.builtAt,
          payloadVersion: result.buildInfo.payloadVersion,
          profiles: result.buildInfo.profiles,
          efiSha256: result.buildInfo.efiSha256,
        };
        const saved = this.store.saveProject(latest);
        return { stale: false, project: saved };
      });

      if (finalize.stale) {
        job.state = 'failed';
        job.finishedAt = new Date().toISOString();
        job.error = {
          message: 'The project changed while it was generating, so this build was discarded.',
          hint: 'Run Generate again with the current cards and settings.',
          code: 'PROJECT_CHANGED',
        };
      } else {
        job.state = 'succeeded';
        job.finishedAt = new Date().toISOString();
        job.done = job.steps.length;
        job.result = {
          buildId: result.buildInfo.buildId,
          generatedAt: result.buildInfo.builtAt,
          payloadVersion: result.buildInfo.payloadVersion,
          efiSha256: result.buildInfo.efiSha256,
          profiles: result.buildInfo.profiles,
        };
        job.steps = job.steps.map((s) => (s.status === 'pending' ? { ...s, status: 'done' } : s));
      }
    } catch (err) {
      const pe =
        err instanceof ProjectError
          ? err
          : new ProjectError(`Generation failed: ${err && err.message ? err.message : String(err)}`, {
              code: 'INTERNAL',
              hint: 'Try generating again; if it persists, check the affected card.',
            });
      job.state = 'failed';
      job.finishedAt = new Date().toISOString();
      job.error = {
        message: pe.message,
        hint: pe.hint || '',
        code: pe.code || 'GENERATION_FAILED',
        cardId: pe.cardId || null,
        cardTitle: pe.cardTitle || null,
        profile: pe.profile || null,
      };
      if (pe.cardId) {
        let matched = false;
        for (const step of job.steps) {
          if (step.cardId !== pe.cardId) continue;
          if (pe.profile && step.profile !== pe.profile) continue;
          step.status = 'error';
          step.error = pe.message;
          step.hint = pe.hint || '';
          matched = true;
        }
        if (!matched) {
          const step = job.steps.find((s) => s.cardId === pe.cardId);
          if (step) {
            step.status = 'error';
            step.error = pe.message;
            step.hint = pe.hint || '';
          }
        }
      }
    } finally {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
      this.running.delete(id);
    }
  }

  // -----------------------------------------------------------------------
  // Preview
  // -----------------------------------------------------------------------

  previewInfo(project) {
    const generated = project.generated;
    if (!generated || !generated.buildId) return null;
    const payloadDir = this.store.payloadOutDir(project.id);
    const infoPath = path.join(payloadDir, 'build-info.json');
    let info;
    try {
      info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    } catch {
      return null;
    }
    if (!info || info.buildId !== generated.buildId || !Array.isArray(info.profiles)) return null;
    if (!fs.existsSync(path.join(payloadDir, 'GRUBX64.EFI'))) return null;
    const cards = Array.isArray(info.cards) ? info.cards : [];
    const profiles = info.profiles.map((label) => {
      const [width, height] = String(label).split('x').map(Number);
      const profileCards = cards
        .map((card) => {
          const filename = `card-${pad2(card.index)}-${card.id}.png`;
          const rel = `bundle/${label}/${filename}`;
          const exists = Boolean(info.files && info.files[rel]);
          const current = project.cards.find((c) => c.id === card.id);
          return {
            index: card.index,
            cardId: card.id,
            title: current ? current.title : card.title,
            filename,
            url: exists ? `/api/projects/${project.id}/preview/${label}/${filename}` : null,
            exists,
          };
        })
        .filter((c) => c.exists);
      return { label, width, height, cards: profileCards };
    });
    return {
      buildId: info.buildId,
      generatedAt: info.builtAt,
      payloadVersion: info.payloadVersion,
      efiSha256: info.efiSha256,
      defaultCardId: info.defaultCardId,
      profiles,
      frameCards: Math.max(0, ...profiles.map((p) => p.cards.length)),
    };
  }

  resolvePreviewFile(id, profileLabel, filename) {
    if (!/^[0-9]+x[0-9]+$/.test(String(profileLabel))) {
      throw new StoreError('preview file not found', { status: 404, code: 'PREVIEW_NOT_FOUND' });
    }
    if (!/^card-[0-9]{2}-[A-Za-z0-9_.-]{1,63}\.png$/.test(String(filename))) {
      throw new StoreError('preview file not found', { status: 404, code: 'PREVIEW_NOT_FOUND' });
    }
    const project = this.store.loadProject(id);
    if (!project.generated || !project.generated.buildId) {
      throw new StoreError('preview not available; generate the carousel first', {
        status: 404,
        code: 'PREVIEW_NOT_FOUND',
      });
    }
    const payloadDir = this.store.payloadOutDir(id);
    let info;
    try {
      info = JSON.parse(fs.readFileSync(path.join(payloadDir, 'build-info.json'), 'utf8'));
    } catch {
      throw new StoreError('preview not available', { status: 404, code: 'PREVIEW_NOT_FOUND' });
    }
    if (info.buildId !== project.generated.buildId || !info.profiles.includes(profileLabel)) {
      throw new StoreError('preview file not found', { status: 404, code: 'PREVIEW_NOT_FOUND' });
    }
    const rel = `bundle/${profileLabel}/${filename}`;
    if (!info.files || !info.files[rel]) {
      throw new StoreError('preview file not found', { status: 404, code: 'PREVIEW_NOT_FOUND' });
    }
    const abs = path.join(payloadDir, 'bundle', profileLabel, filename);
    if (!abs.startsWith(path.join(payloadDir, 'bundle') + path.sep) || !fs.existsSync(abs)) {
      throw new StoreError('preview file not found', { status: 404, code: 'PREVIEW_NOT_FOUND' });
    }
    return { file: abs, sha256: info.files[rel], buildId: info.buildId };
  }
}

// Re-export helpers used by the server.
export { StoreError, ProjectStore, validateProfileList, describePng, inspectImage, ImageSourceError, RenderError, isSupportedImagePath };
