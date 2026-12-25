// On-disk project store for the local builder.
//
// Data lives under ~/.local/share/grub-carousel (or GRUB_CAROUSEL_DATA_DIR):
//   projects/<id>/project.json      versioned project model
//   projects/<id>/sources/          imported HTML/CSS/JS/images/fonts
//   projects/<id>/thumbs/           generated card thumbnails (PNG)
//   projects/<id>/payload/          last successful generated payload
//   projects/<id>/builds/<tmp>/     staging directory for generation
//   projects/<id>/jobs/<jobId>.json optional job records (not required)

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ProjectError, validateProject } from '../../generator/lib/project.mjs';

export class StoreError extends Error {
  constructor(message, { status = 400, code = 'STORE_ERROR' } = {}) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
    this.code = code;
  }
}

export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

export function defaultDataDir() {
  if (process.env.GRUB_CAROUSEL_DATA_DIR) return path.resolve(process.env.GRUB_CAROUSEL_DATA_DIR);
  if (process.env.XDG_DATA_HOME) return path.join(process.env.XDG_DATA_HOME, 'grub-carousel');
  return path.join(os.homedir(), '.local', 'share', 'grub-carousel');
}

export function defaultProjectsDirCandidates(projectId) {
  const out = [];
  if (process.env.GRUB_CAROUSEL_PROJECTS_DIR) {
    out.push(path.join(path.resolve(process.env.GRUB_CAROUSEL_PROJECTS_DIR), projectId));
  }
  if (process.env.GRUB_CAROUSEL_DATA_DIR) {
    out.push(path.join(path.resolve(process.env.GRUB_CAROUSEL_DATA_DIR), 'projects', projectId));
  }
  out.push(path.join(defaultDataDir(), 'projects', projectId));
  return [...new Set(out)];
}

export class ProjectStore {
  constructor({ dataDir = defaultDataDir(), payloadDir = null } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.projectsDir = path.join(this.dataDir, 'projects');
    this.payloadDir = payloadDir;
    this.queues = new Map();
    fs.mkdirSync(this.projectsDir, { recursive: true });
  }

  static validateId(id) {
    if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) {
      throw new StoreError('unknown project id', { status: 404, code: 'PROJECT_NOT_FOUND' });
    }
    return id;
  }

  projectDir(id) {
    ProjectStore.validateId(id);
    return path.join(this.projectsDir, id);
  }

  projectFile(id) {
    return path.join(this.projectDir(id), 'project.json');
  }

  sourcesDir(id) {
    return path.join(this.projectDir(id), 'sources');
  }

  thumbsDir(id) {
    return path.join(this.projectDir(id), 'thumbs');
  }

  payloadOutDir(id) {
    return path.join(this.projectDir(id), 'payload');
  }

  buildsDir(id) {
    return path.join(this.projectDir(id), 'builds');
  }

  exists(id) {
    return fs.existsSync(this.projectFile(id));
  }

  defaultProjectProfilePlan() {
    return {
      source: 'default',
      native: [1920, 1080],
      items: [
        [1920, 1080],
        [1280, 720],
        [1024, 768],
      ],
    };
  }

  newProject({ title = 'My Carousel' } = {}) {
    const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim() || 'My Carousel';
    let id;
    for (let attempt = 0; attempt < 20; attempt++) {
      id = `carousel-${crypto.randomBytes(4).toString('hex')}`;
      if (!this.exists(id)) break;
      id = null;
    }
    if (!id) throw new StoreError('could not allocate a project id', { status: 500 });
    const now = new Date().toISOString();
    const project = validateProject({
      schema: 'grub-carousel-project',
      version: 1,
      id,
      title: cleanTitle.slice(0, 120),
      createdAt: now,
      updatedAt: now,
      cards: [],
      defaultCardId: null,
      timeout: { enabled: true, seconds: 10 },
      profiles: this.defaultProjectProfilePlan(),
      advanced: { allowNetwork: false, waitMs: 0, animations: 'disabled' },
      generated: null,
    });
    fs.mkdirSync(this.sourcesDir(id), { recursive: true });
    fs.mkdirSync(this.thumbsDir(id), { recursive: true });
    fs.writeFileSync(this.projectFile(id), `${JSON.stringify(project, null, 2)}\n`);
    return project;
  }

  loadProject(id) {
    ProjectStore.validateId(id);
    const file = this.projectFile(id);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      throw new StoreError('project not found', { status: 404, code: 'PROJECT_NOT_FOUND' });
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new StoreError(`project.json is not valid JSON: ${err.message}`, {
        status: 500,
        code: 'PROJECT_CORRUPT',
      });
    }
    try {
      return validateProject(parsed);
    } catch (err) {
      if (err instanceof ProjectError) {
        throw new StoreError(`project.json is invalid: ${err.message}`, { status: 500, code: err.code });
      }
      throw err;
    }
  }

  saveProject(project) {
    const sanitized = validateProject(project);
    sanitized.updatedAt = new Date().toISOString();
    fs.mkdirSync(this.projectDir(sanitized.id), { recursive: true });
    const file = this.projectFile(sanitized.id);
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(sanitized, null, 2)}\n`);
    fs.renameSync(tmp, file);
    return sanitized;
  }

  listProjects() {
    const out = [];
    let entries;
    try {
      entries = fs.readdirSync(this.projectsDir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !PROJECT_ID_RE.test(entry.name)) continue;
      try {
        const p = this.loadProject(entry.name);
        out.push({
          id: p.id,
          title: p.title,
          updatedAt: p.updatedAt,
          cardCount: p.cards.length,
          generated: Boolean(p.generated && p.generated.buildId),
        });
      } catch {
        // skip unreadable projects
      }
    }
    out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return out;
  }

  // Serialize mutations per project so concurrent PATCH requests and a
  // background generation completion cannot clobber each other.
  withProject(id, task) {
    ProjectStore.validateId(id);
    const prev = this.queues.get(id) || Promise.resolve();
    const run = prev.then(task, task);
    this.queues.set(
      id,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run;
  }
}
