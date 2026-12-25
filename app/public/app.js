// GRUB Carousel local builder UI (vanilla ES module, no external dependencies).
// Imported HTML is never inserted into this page: every user string is written
// with textContent / input values, and previews are generated PNGs only.

const STEP_META = [
  { n: 1, title: 'Add cards', sub: 'HTML, folders, ZIP, images' },
  { n: 2, title: 'Arrange & assign', sub: 'Order, titles, boot targets' },
  { n: 3, title: 'Generate', sub: 'Profiles, progress, preview' },
  { n: 4, title: 'Ready', sub: 'Copyable commands' },
];

const FALLBACK_PROFILES = [
  [1920, 1080],
  [1280, 720],
  [1024, 768],
];

const COMMON_NATIVE = [
  [2560, 1440],
  [1920, 1080],
  [1366, 768],
  [1280, 800],
  [1280, 720],
  [1024, 768],
];

const PROFILE_SOURCE_LABELS = {
  'drm-edid': 'Detected from the display EDID',
  'drm-modes': 'Detected from Linux display modes (DRM)',
  browser: 'Browser display hint (no Linux display info found)',
  default: 'Conservative default (no display information detected)',
  manual: 'Manually corrected',
};

const ICONS = {
  upload:
    '<path d="M10 12.5V3.5m0 0L6.5 7M10 3.5L13.5 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M3.8 13v1.2a1.8 1.8 0 001.8 1.8h8.8a1.8 1.8 0 001.8-1.8V13" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
  folder:
    '<path d="M3 6.1A1.7 1.7 0 014.7 4.4h3.1l1.6 1.8h5.9A1.7 1.7 0 0117 7.9v6A1.7 1.7 0 0115.3 15.6H4.7A1.7 1.7 0 013 13.9V6.1z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  file:
    '<path d="M5.8 2.8h5.1L14.5 6.5v9.2a1.5 1.5 0 01-1.5 1.5H5.8a1.5 1.5 0 01-1.5-1.5V4.3a1.5 1.5 0 011.5-1.5z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10.9 2.8v3.8h3.6" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  image:
    '<rect x="3" y="4" width="14" height="12" rx="2" stroke="currentColor" stroke-width="1.6"/><circle cx="7.4" cy="8.2" r="1.15" fill="currentColor"/><path d="M3.8 13.8l3.9-3.4 2.8 2.4 2.2-2 3.5 3" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  check: '<path d="M4.3 10.4l3.6 3.6 7.8-8.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  warn:
    '<path d="M10 3.1l7.2 12.6H2.8L10 3.1z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10 8v3.1" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="10" cy="13.6" r="0.95" fill="currentColor"/>',
  arrowRight:
    '<path d="M3.8 10h12.4m0 0l-4.4-4.4M16.2 10l-4.4 4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  arrowLeft:
    '<path d="M16.2 10H3.8m0 0l4.4-4.4M3.8 10l4.4 4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  arrowUp: '<path d="M10 15.5V4.5m0 0L5.6 8.9M10 4.5l4.4 4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  arrowDown: '<path d="M10 4.5v11m0 0l4.4-4.4M10 15.5l-4.4-4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  chevronRight: '<path d="M7.4 4.6L12.8 10l-5.4 5.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  trash:
    '<path d="M4.5 6h11M8 6V4.1h4V6m-6 0l.7 10.2h6.6L14 6M8.6 8.8v4.7M11.4 8.8v4.7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  star:
    '<path d="M10 2.9l2.2 4.5 4.9.7-3.6 3.5.9 4.9L10 14.2l-4.4 2.3.9-4.9L2.9 8.1l4.9-.7L10 2.9z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  grip:
    '<g fill="currentColor"><circle cx="7.2" cy="5.5" r="1.25"/><circle cx="12.8" cy="5.5" r="1.25"/><circle cx="7.2" cy="10" r="1.25"/><circle cx="12.8" cy="10" r="1.25"/><circle cx="7.2" cy="14.5" r="1.25"/><circle cx="12.8" cy="14.5" r="1.25"/></g>',
  copy:
    '<rect x="7.2" y="7.2" width="9" height="9.6" rx="1.7" stroke="currentColor" stroke-width="1.6"/><path d="M12.8 7.2V5.3A1.5 1.5 0 0011.3 3.8H5.4A1.5 1.5 0 003.9 5.3v7.7a1.5 1.5 0 001.5 1.5h1.8" stroke="currentColor" stroke-width="1.6"/>',
  shield:
    '<path d="M10 2.3l6 2.4v4.5c0 3.7-2.4 6.5-6 8-3.6-1.5-6-4.3-6-8V4.7l6-2.4z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M7.2 9.8l2 2 3.6-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  info:
    '<circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.6"/><path d="M10 9.1v4.1" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="10" cy="6.6" r="0.95" fill="currentColor"/>',
  x: '<path d="M5.2 5.2l9.6 9.6M14.8 5.2l-9.6 9.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  refresh:
    '<path d="M15.8 10a5.8 5.8 0 10-1.7 4.1" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M15.9 5.9v4.2h-4.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  play: '<path d="M6.6 4.3l8.7 5.7-8.7 5.7V4.3z" fill="currentColor"/>',
  plus: '<path d="M10 4.5v11M4.5 10h11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  bulb:
    '<path d="M7.4 13.6h5.2M8 16.2h4M10 3a5 5 0 00-3 9c.6.5 1 1.1 1 1.9h4c0-.8.4-1.4 1-1.9a5 5 0 00-3-9z" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
};

function icon(name, size = 16) {
  const span = document.createElement('span');
  span.className = 'icon';
  span.innerHTML = `<svg viewBox="0 0 20 20" width="${size}" height="${size}" fill="none" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  return span;
}

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected' || key === 'open' || key === 'draggable' || key === 'hidden') {
      node[key] = value;
    } else if (key === 'for') {
      node.htmlFor = value;
    } else {
      node.setAttribute(key, value === true ? '' : value);
    }
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) {
      child.forEach(append);
      return;
    }
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  };
  children.forEach(append);
  return node;
}

function clear(node) {
  node.replaceChildren();
}

function fmtDims(w, hh) {
  return `${w} × ${hh}`;
}

class ApiError extends Error {
  constructor(message, { code = 'ERROR', hint = '', status = 0, cardId = null, cardTitle = null, profile = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.hint = hint;
    this.status = status;
    this.cardId = cardId;
    this.cardTitle = cardTitle;
    this.profile = profile;
  }
}

const api = {
  async request(method, path, { json, form } = {}) {
    const opts = { method, credentials: 'same-origin', headers: {} };
    if (json !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(json);
    } else if (form !== undefined) {
      opts.body = form;
    }
    let res;
    try {
      res = await fetch(path, opts);
    } catch {
      throw new ApiError('Could not reach the local GRUB Carousel server. Is the app still running?', { code: 'NETWORK' });
    }
    if (res.status === 403) {
      throw new ApiError('Your session token is no longer valid. Relaunch GRUB Carousel from the terminal to open a fresh session.', {
        code: 'UNAUTHORIZED',
        status: 403,
      });
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const e = (data && data.error) || {};
      throw new ApiError(e.message || `Request failed (${res.status})`, {
        code: e.code || 'ERROR',
        hint: e.hint || '',
        status: res.status,
        cardId: e.cardId || null,
        cardTitle: e.cardTitle || null,
        profile: e.profile || null,
      });
    }
    return data;
  },
  get(path) {
    return this.request('GET', path);
  },
  post(path, json) {
    return this.request('POST', path, { json: json === undefined ? {} : json });
  },
  patch(path, json) {
    return this.request('PATCH', path, { json });
  },
  del(path) {
    return this.request('DELETE', path);
  },
  postForm(path, form) {
    return this.request('POST', path, { form });
  },
};

const state = {
  ready: false,
  fatal: null,
  project: null,
  bootTargets: [],
  commands: null,
  preview: null,
  displayCaveat: '',
  step: 1,
  importBusy: false,
  dragActive: false,
  importError: null,
  importIssues: [],
  importMessage: '',
  pagePicker: null,
  plan: null,
  planLoading: false,
  planManualCustom: false,
  planSelectValue: null,
  job: null,
  jobStarting: false,
  jobError: null,
  pollToken: 0,
  previewProfile: null,
  previewProfileTouched: false,
  previewIndex: 0,
  advancedOpen: false,
  customTarget: null,
  draggingCardId: null,
  selectedNative: null,
};

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function projectId() {
  return state.project ? state.project.id : '';
}

function applyPayload(data) {
  if (!data || typeof data !== 'object') return;
  if (data.project) state.project = data.project;
  if (data.bootTargets) state.bootTargets = data.bootTargets;
  if (data.commands) state.commands = data.commands;
  if ('preview' in data) state.preview = data.preview;
  else if (data.project && !data.project.generated) state.preview = null;
  if (data.displayCaveat) state.displayCaveat = data.displayCaveat;
  if (!state.preview) {
    state.previewProfile = null;
    state.previewIndex = 0;
  }
}

let toastId = 0;
function toast(message, kind = 'info', ms = 4200) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const id = ++toastId;
  const node = h('div', { class: `toast${kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : ''}`, dataset: { toastId: String(id) }, text: message });
  root.append(node);
  setTimeout(() => node.remove(), ms);
}

function toastError(err) {
  const text = err && err.hint ? `${err.message} ${err.hint}` : err && err.message ? err.message : String(err);
  toast(text, 'error', 6000);
}

function browserDisplayHint() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round((window.screen && window.screen.width ? window.screen.width : 0) * dpr);
  const h = Math.round((window.screen && window.screen.height ? window.screen.height : 0) * dpr);
  if (w > 0 && h > 0) return { width: w, height: h };
  return {};
}

function getTargetsForCard(card) {
  if (!card.bootTarget) return null;
  return card.bootTarget;
}

function targetMatches(a, b) {
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind !== 'efi') return true;
  const aUuid = a.fsUuid || '';
  const bUuid = b.fsUuid || '';
  return a.efiPath.toLowerCase() === b.efiPath.toLowerCase() && aUuid === bUuid;
}

function targetDisplayName(target) {
  if (target.kind === 'efi') return target.label || target.efiPath;
  return { 'firmware-setup': 'UEFI Firmware Setup', restart: 'Restart', shutdown: 'Shut Down' }[target.kind] || target.kind;
}

function targetSummary(target) {
  if (!target) return '';
  if (target.kind === 'efi') {
    return `${target.efiPath}${target.fsUuid ? ` · filesystem UUID ${target.fsUuid}` : ''}`;
  }
  if (target.kind === 'firmware-setup') return 'Opens UEFI firmware settings on next boot';
  if (target.kind === 'restart') return 'Restarts the computer';
  if (target.kind === 'shutdown') return 'Shuts down the computer';
  return '';
}

function cleanTargetForSend(target) {
  if (!target) return null;
  if (target.kind === 'efi') {
    return {
      kind: 'efi',
      category: target.category || 'custom',
      label: target.label || 'EFI Boot',
      efiPath: target.efiPath,
      fsUuid: target.fsUuid || null,
    };
  }
  return { kind: target.kind };
}

function missingTargetCards() {
  return state.project.cards.filter((c) => !c.bootTarget);
}

function activeProfileLabels() {
  const excluded = new Set();
  for (const card of state.project.cards) {
    if (card.sourceType === 'image' && card.image) {
      for (const label of card.image.excludeProfiles || []) excluded.add(label);
    }
  }
  return state.project.profiles.items.map(([w, hh]) => `${w}x${hh}`).filter((label) => !excluded.has(label));
}

function fallbackItemsFor(nativeW, nativeH) {
  const out = [[nativeW, nativeH]];
  const seen = new Set([`${nativeW}x${nativeH}`]);
  for (const [w, hh] of FALLBACK_PROFILES) {
    const label = `${w}x${hh}`;
    if (seen.has(label)) continue;
    seen.add(label);
    out.push([w, hh]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Data loading / navigation
// ---------------------------------------------------------------------------

async function loadProject(id) {
  const data = await api.get(`/api/projects/${id}`);
  applyPayload(data);
  localStorage.setItem('grubCarouselProjectId', state.project.id);
}

async function init() {
  try {
    const list = await api.get('/api/projects');
    let id = null;
    try {
      id = localStorage.getItem('grubCarouselProjectId');
    } catch {
      id = null;
    }
    if (!id || !list.projects.some((p) => p.id === id)) {
      id = list.projects.length > 0 ? list.projects[0].id : null;
    }
    if (id) {
      await loadProject(id);
    } else {
      const data = await api.post('/api/projects', {});
      applyPayload(data);
      localStorage.setItem('grubCarouselProjectId', state.project.id);
    }
    state.ready = true;
    if (state.preview) state.step = 4;
    else if (state.project.cards.length > 0) state.step = 2;
    else state.step = 1;
    render();
    if (state.step === 4) state.previewIndex = defaultPreviewIndex();
  } catch (err) {
    state.fatal = err;
    render();
  }
}

function defaultPreviewIndex() {
  if (!state.preview) return 0;
  const profile = state.preview.profiles.find((p) => p.label === state.previewProfile) || state.preview.profiles[0];
  if (!profile) return 0;
  const idx = profile.cards.findIndex((c) => c.cardId === state.preview.defaultCardId);
  return idx >= 0 ? idx : 0;
}

async function refreshProject() {
  const data = await api.get(`/api/projects/${state.project.id}`);
  applyPayload(data);
}

async function prepareStep3({ force = false } = {}) {
  state.planLoading = true;
  renderStepper();
  if (state.step === 3) render();
  try {
    const hint = browserDisplayHint();
    const data = await api.post(`/api/projects/${state.project.id}/profile-plan`, {
      browserWidth: hint.width,
      browserHeight: hint.height,
      force,
    });
    state.plan = data.plan;
    if (data.project) {
      state.project = data.project;
      if (!data.project.generated) state.preview = null;
    }
    if (data.commands) state.commands = data.commands;
    state.selectedNative = null;
    state.planManualCustom = false;
    state.planSelectValue = null;
  } catch (err) {
    toastError(err);
  } finally {
    state.planLoading = false;
    renderStepper();
    render();
  }
}

async function goToStep(n) {
  if (!state.project) return;
  if (n === 2 && state.project.cards.length === 0) {
    toast('Add at least one card in Step 1 first.', 'error');
    return;
  }
  if (n === 3 && state.project.cards.length === 0) {
    toast('Add at least one card in Step 1 first.', 'error');
    return;
  }
  if (n === 4 && !state.preview) {
    toast('Generate the cards in Step 3 first.', 'error');
    return;
  }
  if (n !== 3) state.selectedNative = null;
  if (n === 3) {
    state.step = 3;
    await prepareStep3();
    window.scrollTo({ top: 0, behavior: 'auto' });
    return;
  }
  state.step = n;
  render();
  window.scrollTo({ top: 0, behavior: 'auto' });
}

// ---------------------------------------------------------------------------
// Global render
// ---------------------------------------------------------------------------

function render() {
  const main = document.getElementById('main');
  if (state.fatal) {
    clear(main);
    main.append(
      h('div', { class: 'panel' },
        h('h2', { class: 'panel-title', text: 'Could not start the builder' }),
        h('p', { class: 'panel-sub', text: state.fatal.message || String(state.fatal) }),
        h('div', { class: 'step-actions' }, h('button', { class: 'btn btn-primary', type: 'button', text: 'Reload', onclick: () => location.reload() })),
      ),
    );
    return;
  }
  if (!state.ready || !state.project) {
    document.getElementById('stepper').replaceChildren();
    main.replaceChildren(
      h('div', { class: 'panel' },
        h('h2', { class: 'panel-title', text: 'Opening your local workspace…' }),
        h('p', { class: 'panel-sub', text: 'Your files stay on this computer.' }),
      ),
    );
    return;
  }
  renderStepper();
  for (const n of [1, 2, 3, 4]) {
    const section = document.getElementById(`step-${n}`);
    section.hidden = state.step !== n;
  }
  if (state.step === 1) renderStep1();
  else if (state.step === 2) renderStep2();
  else if (state.step === 3) renderStep3();
  else if (state.step === 4) renderStep4();
}

function renderStepper() {
  const root = document.getElementById('stepper');
  if (!root || !state.project) return;
  clear(root);
  const cards = state.project.cards;
  const missing = cards.filter((c) => !c.bootTarget).length;
  const hasPreview = Boolean(state.preview && state.preview.buildId);
  const stepState = {
    1: { enabled: true, done: cards.length > 0 },
    2: { enabled: cards.length > 0, done: cards.length > 0 && missing === 0 },
    3: { enabled: cards.length > 0, done: hasPreview },
    4: { enabled: hasPreview, done: false },
  };
  for (const meta of STEP_META) {
    const info = stepState[meta.n];
    const active = state.step === meta.n;
    const btn = h(
      'button',
      {
        type: 'button',
        class: `step-btn${active ? ' is-active' : ''}${info.done && !active ? ' is-done' : ''}`,
        disabled: !info.enabled || !state.ready,
        'aria-current': active ? 'step' : null,
        onclick: () => goToStep(meta.n),
      },
      h('span', { class: 'step-num', text: info.done && !active ? '✓' : String(meta.n) }),
      h('span', { class: 'step-label' },
        h('strong', { text: `${meta.n}. ${meta.title}` }),
        h('small', { text: meta.sub }),
      ),
    );
    root.append(btn);
  }
}

// ---------------------------------------------------------------------------
// Step 1 — Add cards
// ---------------------------------------------------------------------------

function makeNotice(kind, iconName, ...children) {
  return h('div', { class: `notice notice-${kind}` }, icon(iconName, 18), h('div', {}, ...children));
}

function thumbNode(card, version = '') {
  const wrap = h('div', { class: 'thumb-wrap' });
  wrap.append(h('span', { class: 'thumb-type', text: card.sourceType === 'image' ? 'Image' : 'HTML page' }));
  const src = `/api/projects/${projectId()}/cards/${encodeURIComponent(card.id)}/thumbnail${version ? `?v=${encodeURIComponent(version)}` : ''}`;
  const img = h('img', { src, alt: `Preview of ${card.title}`, loading: 'lazy' });
  const fallback = () => {
    wrap.replaceChildren(
      h('span', { class: 'thumb-type', text: card.sourceType === 'image' ? 'Image' : 'HTML page' }),
      h('div', { class: 'thumb-fallback' }, icon(card.sourceType === 'image' ? 'image' : 'file', 22), h('span', { text: 'Preview unavailable' })),
    );
  };
  img.addEventListener('error', fallback);
  wrap.append(img);
  return wrap;
}

function setImportError(err) {
  if (!err) {
    state.importError = null;
    return;
  }
  state.importError = { message: err.message || String(err), hint: err.hint || '', code: err.code || '' };
}

async function uploadImport(fileEntries) {
  if (fileEntries.length === 0 || state.importBusy) return;
  state.importBusy = true;
  state.importError = null;
  state.importIssues = [];
  state.importMessage = '';
  state.pagePicker = null;
  if (state.step === 1) render();
  try {
    const form = new FormData();
    const paths = [];
    for (const entry of fileEntries) {
      paths.push(entry.path);
      form.append('files', entry.file, entry.file.name || 'file');
    }
    form.append('paths', JSON.stringify(paths));
    const data = await api.postForm(`/api/projects/${projectId()}/import`, form);
    applyPayload(data);
    const analysis = data.analysis || {};
    state.importIssues = analysis.issues || [];
    state.importMessage = analysis.message || '';
    if (analysis.needsSelection) {
      const candidates = (analysis.candidates || []).filter((c) => !c.existing);
      const suggested = candidates.filter((c) => c.suggested);
      const selected = new Set((suggested.length > 0 ? suggested : candidates).map((c) => c.path));
      state.pagePicker = { candidates, selected };
    } else {
      state.pagePicker = null;
    }
    state.importBusy = false;
    render();
    const added = analysis.addedCards ? analysis.addedCards.length : 0;
    if (added > 0) toast(added === 1 ? 'Card added.' : `${added} cards added.`, 'ok', 2600);
  } catch (err) {
    state.importBusy = false;
    setImportError(err);
    render();
  }
}

function collectInputFiles(input) {
  return Array.from(input.files || []).map((file) => ({
    path: file.webkitRelativePath || file.name,
    file,
  }));
}

async function readEntry(entry, prefix = '') {
  if (!entry) return [];
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [{ path: `${prefix}${entry.name}`, file }];
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const children = [];
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      children.push(...batch);
    }
    const out = [];
    for (const child of children) {
      out.push(...(await readEntry(child, `${prefix}${entry.name}/`)));
    }
    return out;
  }
  return [];
}

async function collectDropFiles(dataTransfer) {
  const out = [];
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  const entries = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
    if (entry) entries.push(entry);
  }
  if (entries.length > 0) {
    for (const entry of entries) out.push(...(await readEntry(entry)));
    return out.filter((e) => e.file);
  }
  return Array.from(dataTransfer.files || []).map((file) => ({ path: file.name, file }));
}

function renderStep1() {
  const root = document.getElementById('step-1');
  clear(root);

  root.append(
    h('div', { class: 'step-head' },
      h('div', {},
        h('h1', { id: 'step-1-title', text: 'Add cards' }),
        h('p', { text: 'Bring in a self-contained HTML page, a website folder, a ZIP archive, or images. Each HTML page or image becomes one carousel card.' }),
      ),
    ),
  );

  const titleInput = h('input', {
    type: 'text',
    id: 'project-title-input',
    value: state.project.title,
    maxlength: '120',
    placeholder: 'My Carousel',
    'aria-label': 'Carousel title',
  });
  titleInput.addEventListener('change', async () => {
    const value = titleInput.value.trim();
    if (!value) {
      titleInput.value = state.project.title;
      toast('Carousel title cannot be empty.', 'error');
      return;
    }
    try {
      const data = await api.patch(`/api/projects/${projectId()}`, { title: value });
      applyPayload(data);
      toast('Carousel title saved.', 'ok', 1800);
    } catch (err) {
      titleInput.value = state.project.title;
      toastError(err);
    }
  });

  const filePicker = document.getElementById('file-picker');
  const folderPicker = document.getElementById('folder-picker');

  const dropzone = h('div', { class: `dropzone${state.importBusy ? ' is-busy' : ''}${state.dragActive ? ' is-dragging' : ''}` });
  dropzone.append(
    h('div', { class: 'drop-illustration' }, icon('upload', 34)),
    h('h2', { class: 'drop-title', text: state.importBusy ? 'Importing your files…' : 'Drop HTML files, a project folder, a ZIP file, or images here' }),
    h('p', { class: 'drop-sub', text: 'A self-contained HTML file, a folder or ZIP with HTML, CSS, JavaScript, images and fonts, or PNG, JPEG and WebP images. Everything is processed locally on this computer.' }),
    h('div', { class: 'drop-actions' },
      h('button', {
        type: 'button', class: 'btn btn-primary', disabled: state.importBusy,
        onclick: () => filePicker.click(),
      }, icon('file', 17), 'Browse Files'),
      h('button', {
        type: 'button', class: 'btn btn-secondary', disabled: state.importBusy,
        onclick: () => folderPicker.click(),
      }, icon('folder', 17), 'Browse Folder'),
    ),
    h('div', { class: 'drop-formats' },
      h('span', { class: 'format-chip', text: '.html' }),
      h('span', { class: 'format-chip', text: 'Project folder' }),
      h('span', { class: 'format-chip', text: '.zip' }),
      h('span', { class: 'format-chip', text: 'PNG · JPEG · WebP' }),
      h('span', { class: 'format-chip', text: 'Up to 64 cards' }),
    ),
  );
  const stop = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  dropzone.addEventListener('dragenter', (e) => {
    stop(e);
    if (!state.dragActive) {
      state.dragActive = true;
      dropzone.classList.add('is-dragging');
    }
  });
  dropzone.addEventListener('dragover', (e) => {
    stop(e);
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  dropzone.addEventListener('dragleave', (e) => {
    stop(e);
    if (e.relatedTarget && dropzone.contains(e.relatedTarget)) return;
    state.dragActive = false;
    dropzone.classList.remove('is-dragging');
  });
  dropzone.addEventListener('drop', async (e) => {
    stop(e);
    state.dragActive = false;
    dropzone.classList.remove('is-dragging');
    try {
      const files = await collectDropFiles(e.dataTransfer);
      await uploadImport(files);
    } catch (err) {
      state.importBusy = false;
      setImportError(err);
      render();
    }
  });

  const importPanel = h('div', { class: 'panel' },
    h('div', { class: 'field', style: null },
      h('label', { class: 'field-label', for: 'project-title-input', text: 'Carousel title' }),
      titleInput,
    ),
    h('div', { class: 'message-box' }),
    dropzone,
  );
  // Note: project title row uses a class-based layout rather than inline style.
  importPanel.firstChild.classList.add('project-title-field');
  root.append(importPanel);

  const messageBox = importPanel.querySelector('.message-box');
  if (state.importError) {
    const hint = state.importError.hint ? h('span', { text: ` The page references: ${state.importError.hint}.` }) : null;
    messageBox.append(
      makeNotice('danger', 'warn',
        h('div', {},
          h('strong', { text: state.importError.message }),
          hint ? h('div', { class: 'field-hint', text: hint.textContent }) : null,
        ),
      ),
    );
  }

  if (state.pagePicker) {
    const picker = state.pagePicker;
    const list = h('div', { class: 'page-picker-list' });
    picker.candidates.forEach((c) => {
      const cb = h('input', { type: 'checkbox', checked: picker.selected.has(c.path) });
      cb.addEventListener('change', () => {
        if (cb.checked) picker.selected.add(c.path);
        else picker.selected.delete(c.path);
        addBtn.disabled = picker.selected.size === 0;
      });
      const badges = [];
      if (c.suggested) badges.push(h('span', { class: 'badge badge-accent', text: 'Entry page' }));
      if (c.missing && c.missing.length > 0) badges.push(h('span', { class: 'badge badge-warn', text: 'Missing assets' }));
      list.append(
        h('label', { class: 'page-option' },
          cb,
          h('span', { class: 'page-option-body' },
            h('span', { class: 'page-option-title' }, h('span', { text: c.title }), ...badges),
            h('span', { class: 'page-option-path', text: c.path }),
            c.missing && c.missing.length > 0
              ? h('span', { class: 'page-option-warn', text: `References assets not in this import: ${c.missing.slice(0, 4).join(', ')}` })
              : null,
          ),
        ),
      );
    });
    const addBtn = h('button', {
      type: 'button', class: 'btn btn-primary', disabled: picker.selected.size === 0,
      onclick: async () => {
        const paths = Array.from(picker.selected);
        if (paths.length === 0) return;
        addBtn.disabled = true;
        try {
          const data = await api.post(`/api/projects/${projectId()}/pages`, { paths });
          applyPayload(data);
          state.pagePicker = null;
          state.importIssues = [...(state.importIssues || []), ...(data.issues || [])];
          state.importMessage = `Added ${data.addedCards.length} card${data.addedCards.length === 1 ? '' : 's'}.`;
          toast(state.importMessage, 'ok', 2600);
          render();
        } catch (err) {
          addBtn.disabled = false;
          toastError(err);
        }
      },
    }, icon('plus', 16), 'Add selected pages');
    const pickerPanel = h('div', { class: 'panel page-picker' },
      h('div', { class: 'panel-head' },
        h('div', {},
          h('h2', { class: 'panel-title', text: 'Which pages should become cards?' }),
          h('p', { class: 'panel-sub', text: 'This import contains several HTML pages. Choose the pages to add — each one becomes a separate carousel card. Unselected pages stay available as assets.' }),
        ),
      ),
      list,
      h('div', { class: 'step-actions' },
        addBtn,
        h('button', {
          type: 'button', class: 'btn btn-ghost',
          onclick: () => {
            state.pagePicker = null;
            render();
          },
        }, 'Skip for now'),
      ),
    );
    root.append(pickerPanel);
  }

  if (state.importIssues && state.importIssues.length > 0) {
    const issuesPanel = h('div', { class: 'panel' },
      h('div', { class: 'panel-head' },
        h('div', {},
          h('h2', { class: 'panel-title', text: 'Import notes' }),
          h('p', { class: 'panel-sub', text: 'These items did not block the import, but you may want to fix them before generating.' }),
        ),
      ),
    );
    const list = h('div', { class: 'image-warnings' });
    for (const issue of state.importIssues.slice(0, 12)) {
      list.append(makeNotice('warn', 'warn', h('div', { text: issue.message || String(issue) })));
    }
    issuesPanel.append(list);
    root.append(issuesPanel);
  }

  const cards = state.project.cards;
  if (cards.length === 0) {
    root.append(
      h('div', { class: 'panel' },
        h('div', { class: 'empty-state' },
          h('strong', { text: 'No cards yet' }),
          h('span', { text: 'Import a self-contained HTML file, a folder or ZIP project, or images above. Your first card will appear here with a preview.' }),
        ),
      ),
    );
    return;
  }

  const grid = h('div', { class: 'import-grid' });
  for (const card of cards) {
    const titleField = h('input', {
      type: 'text',
      value: card.title,
      maxlength: '120',
      'aria-label': `Title for ${card.title}`,
    });
    titleField.addEventListener('change', async () => {
      const value = titleField.value.trim();
      if (!value) {
        titleField.value = card.title;
        toast('Card title cannot be empty.', 'error');
        return;
      }
      try {
        const data = await api.patch(`/api/projects/${projectId()}`, { cards: [{ id: card.id, title: value }] });
        applyPayload(data);
        render();
      } catch (err) {
        titleField.value = card.title;
        toastError(err);
      }
    });
    const removeBtn = h('button', {
      type: 'button', class: 'icon-btn', title: `Remove ${card.title}`, 'aria-label': `Remove ${card.title}`,
      onclick: async () => {
        if (!window.confirm(`Remove "${card.title}" from this carousel?`)) return;
        try {
          const data = await api.del(`/api/projects/${projectId()}/cards/${encodeURIComponent(card.id)}`);
          applyPayload(data);
          toast('Card removed.', 'ok', 1800);
          render();
        } catch (err) {
          toastError(err);
        }
      },
    }, icon('trash', 15));
    grid.append(
      h('div', { class: 'import-card' },
        thumbNode(card, state.project.updatedAt || ''),
        h('div', { class: 'import-card-body' },
          titleField,
          h('div', { class: 'import-card-foot' },
            h('span', { class: 'source-path', title: card.source, text: card.source }),
            removeBtn,
          ),
        ),
      ),
    );
  }
  root.append(
    h('div', { class: 'panel', style: null },
      h('div', { class: 'imported-head' },
        h('h2', { text: `Cards in this carousel (${cards.length})` }),
        h('span', { class: 'muted', text: state.importMessage || 'Edit titles here, then arrange and assign boot targets next.' }),
      ),
      grid,
      h('div', { class: 'step-actions' },
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn btn-primary', onclick: () => goToStep(2) },
          'Continue to arrange & assign', icon('arrowRight', 16)),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------
// Step 2 — Arrange & assign
// ---------------------------------------------------------------------------

function targetOptionLabel(target, dupLabels) {
  let text = target.label || targetDisplayName(target);
  if (target.kind === 'efi' && dupLabels && dupLabels.has(target.label)) {
    text = `${text} — ${target.efiPath}`;
  }
  return text;
}

function buildTargetSelect(card, onSelect) {
  const select = h('select', { class: 'boot-select', 'aria-label': `Boot target for ${card.title}` });
  select.append(h('option', { value: '', text: 'Select boot target…' }));
  const targets = state.bootTargets || [];
  const labelCounts = new Map();
  for (const t of targets) {
    const key = t.kind === 'efi' ? t.label : t.kind;
    labelCounts.set(key, (labelCounts.get(key) || 0) + 1);
  }
  const dupLabels = new Set([...labelCounts.entries()].filter(([, c]) => c > 1).map(([k]) => k));

  const currentTarget = card.bootTarget;
  let matchedIndex = -1;
  if (currentTarget) {
    matchedIndex = targets.findIndex((t) => targetMatches(t, currentTarget));
  }
  let selectedValue = '';
  if (state.customTarget && state.customTarget.cardId === card.id) {
    selectedValue = '__custom__';
  } else if (currentTarget) {
    selectedValue = matchedIndex >= 0 ? `t${matchedIndex}` : '__saved__';
  }
  if (currentTarget && matchedIndex < 0) {
    const label = currentTarget.kind === 'efi'
      ? `${currentTarget.label} (custom) — ${currentTarget.efiPath}`
      : targetDisplayName(currentTarget);
    select.append(h('option', { value: '__saved__', text: label }));
  }

  const groups = [
    { label: 'Discovered on this computer', items: targets.map((t, i) => ({ t, i })).filter(({ t }) => t.origin === 'esp' || t.origin === 'firmware') },
    { label: 'Common targets', items: targets.map((t, i) => ({ t, i })).filter(({ t }) => t.origin === 'preset' && t.kind === 'efi') },
    { label: 'System actions', items: targets.map((t, i) => ({ t, i })).filter(({ t }) => t.kind !== 'efi') },
  ];
  const seenGroupItems = new Set();
  for (const group of groups) {
    const items = group.items.filter(({ i }) => !seenGroupItems.has(i));
    if (items.length === 0) continue;
    const og = h('optgroup', { label: group.label });
    for (const { t, i } of items) {
      seenGroupItems.add(i);
      og.append(h('option', { value: `t${i}`, text: targetOptionLabel(t, dupLabels) }));
    }
    select.append(og);
  }
  // Any targets not covered by the groups above.
  const others = targets.map((t, i) => ({ t, i })).filter(({ i }) => !seenGroupItems.has(i));
  if (others.length > 0) {
    const og = h('optgroup', { label: 'Other targets' });
    for (const { t, i } of others) {
      seenGroupItems.add(i);
      og.append(h('option', { value: `t${i}`, text: targetOptionLabel(t, dupLabels) }));
    }
    select.append(og);
  }
  select.append(h('option', { value: '__custom__', text: 'Custom EFI path…' }));
  select.value = selectedValue;
  select.addEventListener('change', () => onSelect(select.value));
  return select;
}

async function patchProject(patch, { renderAfter = true, successMessage = null } = {}) {
  try {
    const data = await api.patch(`/api/projects/${projectId()}`, patch);
    applyPayload(data);
    if (successMessage) toast(successMessage, 'ok', 2000);
    if (renderAfter) render();
    return true;
  } catch (err) {
    toastError(err);
    if (renderAfter) render();
    return false;
  }
}

function patchCardFields(cardId, fields, options = {}) {
  return patchProject({ cards: [{ id: cardId, ...fields }] }, options);
}

async function reorderCards(draggedId, targetId) {
  if (!draggedId || !targetId || draggedId === targetId) return;
  const order = state.project.cards.map((c) => c.id);
  const from = order.indexOf(draggedId);
  if (from < 0) return;
  order.splice(from, 1);
  const to = order.indexOf(targetId);
  if (to < 0) return;
  order.splice(to, 0, draggedId);
  await patchProject({ order }, { renderAfter: true });
}

async function moveCardBy(cardId, delta) {
  const order = state.project.cards.map((c) => c.id);
  const idx = order.indexOf(cardId);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= order.length) return;
  [order[idx], order[next]] = [order[next], order[idx]];
  await patchProject({ order }, { renderAfter: true });
}

function renderCustomTarget(card) {
  const draft = state.customTarget;
  const existing = card.bootTarget && card.bootTarget.kind === 'efi' ? card.bootTarget : null;
  const panel = h('div', { class: 'custom-target' });
  const pathInput = h('input', {
    type: 'text',
    value: draft.path,
    placeholder: '\\EFI\\Microsoft\\Boot\\bootmgfw.efi',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'ESP-relative EFI path',
  });
  const labelInput = h('input', {
    type: 'text',
    value: draft.label,
    placeholder: 'Boot target name (optional)',
    maxlength: '80',
    'aria-label': 'Boot target label',
  });
  const uuidInput = h('input', {
    type: 'text',
    value: draft.fsUuid || '',
    placeholder: 'Filesystem UUID (optional)',
    spellcheck: 'false',
    autocomplete: 'off',
    'aria-label': 'Filesystem UUID',
  });
  pathInput.addEventListener('input', () => { draft.path = pathInput.value; });
  labelInput.addEventListener('input', () => { draft.label = labelInput.value; });
  uuidInput.addEventListener('input', () => { draft.fsUuid = uuidInput.value; });
  const errorLine = h('div', { class: 'inline-error', text: draft.error || '' });
  const saveBtn = h('button', {
    type: 'button', class: 'btn btn-primary btn-sm',
    onclick: async () => {
      const efiPath = draft.path.trim();
      if (!efiPath) {
        draft.error = 'Enter an ESP-relative EFI path such as \\EFI\\Microsoft\\Boot\\bootmgfw.efi.';
        errorLine.textContent = draft.error;
        pathInput.focus();
        return;
      }
      saveBtn.disabled = true;
      try {
        const target = {
          kind: 'efi',
          category: existing && existing.category ? existing.category : 'custom',
          label: draft.label.trim() || undefined,
          efiPath,
          fsUuid: draft.fsUuid.trim() || null,
        };
        const data = await api.patch(`/api/projects/${projectId()}`, { cards: [{ id: card.id, bootTarget: target }] });
        applyPayload(data);
        state.customTarget = null;
        toast('Custom boot target saved.', 'ok', 2000);
        render();
      } catch (err) {
        saveBtn.disabled = false;
        draft.error = err && err.hint ? `${err.message} ${err.hint}` : err && err.message ? err.message : String(err);
        errorLine.textContent = draft.error;
      }
    },
  }, icon('check', 14), 'Save boot target');
  const cancelBtn = h('button', {
    type: 'button', class: 'btn btn-ghost btn-sm',
    onclick: () => {
      state.customTarget = null;
      render();
    },
  }, 'Cancel');
  panel.append(
    h('label', { class: 'field field-full' }, h('span', { class: 'field-label', text: 'Custom EFI path (ESP-relative)' }), pathInput),
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: 'Display name (optional)' }), labelInput),
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: 'Filesystem UUID (optional)' }), uuidInput),
    h('div', { class: 'custom-target-actions' }, saveBtn, cancelBtn, errorLine),
    h('div', { class: 'field-hint field-full', text: 'Paths start with \\ or / and must end in .efi. Example: \\EFI\\Linux\\arch-linux.efi. Recording the partition UUID lets GRUB find the target even if disk order changes; otherwise GRUB searches for the file.' }),
  );
  return panel;
}

function renderStep2() {
  const root = document.getElementById('step-2');
  clear(root);
  const cards = state.project.cards;
  const missing = missingTargetCards();

  root.append(
    h('div', { class: 'step-head' },
      h('div', {},
        h('h1', { id: 'step-2-title', text: 'Arrange and assign boot targets' }),
        h('p', { text: 'Drag cards into order, edit titles, choose the default card, and pick one boot target for every card. Boot target discovery only fills the list — no card is assigned automatically.' }),
      ),
    ),
  );

  if (missing.length > 0) {
    root.append(
      makeNotice('warn', 'warn',
        h('div', {},
          h('strong', { text: `${missing.length} card${missing.length === 1 ? '' : 's'} still need${missing.length === 1 ? 's' : ''} a boot target.` }),
          h('div', { text: `Choose a target for: ${missing.map((c) => `“${c.title}”`).join(', ')}. Nothing is selected for you.` }),
        ),
      ),
    );
  } else {
    root.append(
      makeNotice('ok', 'check',
        h('div', { text: 'Every card has a manually selected boot target. You can change any of them before generating.' }),
      ),
    );
  }

  const list = h('div', { class: 'arrange-list' });
  list.style.marginTop = '14px';

  const beginCustomTarget = (card) => {
    state.customTarget = {
      cardId: card.id,
      path: card.bootTarget && card.bootTarget.kind === 'efi' ? card.bootTarget.efiPath : '',
      label: card.bootTarget && card.bootTarget.kind === 'efi' ? card.bootTarget.label : '',
      fsUuid: card.bootTarget && card.bootTarget.kind === 'efi' ? card.bootTarget.fsUuid || '' : '',
      error: null,
    };
    render();
    const input = document.querySelector('.custom-target input[type="text"]');
    if (input) input.focus();
  };

  const onSelectTarget = async (card, value) => {
    if (value === '__custom__') {
      beginCustomTarget(card);
      return;
    }
    if (value === '__saved__') return;
    let target = null;
    if (value.startsWith('t')) {
      const found = state.bootTargets[Number(value.slice(1))];
      if (found) target = cleanTargetForSend(found);
    }
    state.customTarget = null;
    await patchCardFields(card.id, { bootTarget: target });
  };

  cards.forEach((card, index) => {
    const isDefault = state.project.defaultCardId === card.id;
    const cardEl = h('div', {
      class: `arrange-card${isDefault ? ' is-default' : ''}`,
      dataset: { cardId: card.id },
      draggable: false,
    });

    const handle = h('div', { class: 'drag-handle', title: 'Drag to reorder', draggable: true, 'aria-label': `Drag ${card.title} to reorder` }, icon('grip', 18));
    handle.addEventListener('dragstart', (e) => {
      state.draggingCardId = card.id;
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', card.id); } catch { /* ignore */ }
      requestAnimationFrame(() => cardEl.classList.add('is-dragging'));
    });
    handle.addEventListener('dragend', () => {
      state.draggingCardId = null;
      document.querySelectorAll('.arrange-card').forEach((el) => el.classList.remove('is-dragging', 'is-drop-target'));
    });
    cardEl.addEventListener('dragover', (e) => {
      if (!state.draggingCardId || state.draggingCardId === card.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      cardEl.classList.add('is-drop-target');
    });
    cardEl.addEventListener('dragleave', (e) => {
      if (e.relatedTarget && cardEl.contains(e.relatedTarget)) return;
      cardEl.classList.remove('is-drop-target');
    });
    cardEl.addEventListener('drop', async (e) => {
      e.preventDefault();
      const dragged = state.draggingCardId || e.dataTransfer.getData('text/plain');
      cardEl.classList.remove('is-drop-target');
      if (dragged && dragged !== card.id) await reorderCards(dragged, card.id);
    });

    const thumb = h('div', { class: 'thumb-box' }, thumbNode(card, state.project.updatedAt || ''));

    const titleInput = h('input', {
      type: 'text', class: 'title-input', value: card.title, maxlength: '120', 'aria-label': `Title for ${card.title}`,
    });
    titleInput.addEventListener('change', async () => {
      const value = titleInput.value.trim();
      if (!value) {
        titleInput.value = card.title;
        toast('Card title cannot be empty.', 'error');
        return;
      }
      await patchCardFields(card.id, { title: value });
    });

    const badges = [];
    if (!card.bootTarget) badges.push(h('span', { class: 'badge badge-warn', text: 'Needs boot target' }));
    if (isDefault) badges.push(h('span', { class: 'badge badge-warn', text: 'Default card' }));
    if (card.sourceType === 'image' && card.image && card.image.allowUpscale) {
      badges.push(h('span', { class: 'badge', text: 'Upscaling allowed' }));
    }

    const select = buildTargetSelect(card, (value) => onSelectTarget(card, value));
    const targetField = h('div', { class: 'target-field' },
      h('div', { class: 'select-row' }, select),
    );
    if (card.bootTarget) {
      targetField.append(h('div', { class: 'target-detail', text: targetSummary(card.bootTarget) }));
    }
    if (state.customTarget && state.customTarget.cardId === card.id) {
      targetField.append(renderCustomTarget(card));
    }

    const body = h('div', { class: 'arrange-body' },
      h('div', { class: 'arrange-title-row' }, h('span', { class: 'arrange-index', text: `#${index + 1}` }), titleInput, ...badges),
      targetField,
    );

    const defaultBtn = h('button', {
      type: 'button', class: `default-btn${isDefault ? ' is-default' : ''}`, disabled: isDefault,
      title: isDefault ? 'This is the default card' : 'Boot this card automatically when the timeout expires',
      onclick: async () => {
        if (isDefault) return;
        await patchProject({ defaultCardId: card.id }, { renderAfter: true, successMessage: `“${card.title}” is now the default card.` });
      },
    }, icon('star', 14), isDefault ? 'Default card' : 'Make default');

    const upBtn = h('button', { type: 'button', class: 'icon-btn', title: 'Move up', 'aria-label': `Move ${card.title} up`, disabled: index === 0, onclick: () => moveCardBy(card.id, -1) }, icon('arrowUp', 15));
    const downBtn = h('button', { type: 'button', class: 'icon-btn', title: 'Move down', 'aria-label': `Move ${card.title} down`, disabled: index === cards.length - 1, onclick: () => moveCardBy(card.id, 1) }, icon('arrowDown', 15));
    const removeBtn = h('button', {
      type: 'button', class: 'icon-btn', title: `Remove ${card.title}`, 'aria-label': `Remove ${card.title}`,
      onclick: async () => {
        if (!window.confirm(`Remove "${card.title}" from this carousel?`)) return;
        try {
          const data = await api.del(`/api/projects/${projectId()}/cards/${encodeURIComponent(card.id)}`);
          applyPayload(data);
          if (state.customTarget && state.customTarget.cardId === card.id) state.customTarget = null;
          if (state.project.cards.length === 0) {
            state.step = 1;
          }
          render();
        } catch (err) {
          toastError(err);
        }
      },
    }, icon('trash', 15));

    cardEl.append(
      handle,
      thumb,
      body,
      h('div', { class: 'arrange-side' },
        defaultBtn,
        h('div', { class: 'row' }, upBtn, downBtn, removeBtn),
      ),
    );
    list.append(cardEl);
  });

  root.append(h('div', { class: 'panel' }, list));

  // Timeout + advanced settings
  const timeout = state.project.timeout;
  const timeoutCheck = h('input', { type: 'checkbox', id: 'timeout-enabled', checked: timeout.enabled });
  const timeoutNum = h('input', {
    type: 'number', id: 'timeout-seconds', min: '1', max: '86400', step: '1',
    value: String(timeout.seconds > 0 ? timeout.seconds : 10), disabled: !timeout.enabled, 'aria-label': 'Timeout in seconds',
  });
  timeoutCheck.addEventListener('change', async () => {
    const enabled = timeoutCheck.checked;
    const seconds = Math.max(1, Math.min(86400, Number(timeoutNum.value) || timeout.seconds || 10));
    await patchProject({ timeout: { enabled, seconds } });
  });
  timeoutNum.addEventListener('change', async () => {
    const seconds = Number(timeoutNum.value);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
      toast('Timeout must be a whole number of seconds between 1 and 86400.', 'error');
      render();
      return;
    }
    await patchProject({ timeout: { enabled: timeout.enabled, seconds } });
  });

  const adv = state.project.advanced;
  const networkCheck = h('input', { type: 'checkbox', id: 'adv-network', checked: adv.allowNetwork, 'aria-label': 'Allow external network access' });
  networkCheck.addEventListener('change', () => patchProject({ advanced: { ...adv, allowNetwork: networkCheck.checked } }));
  const waitInput = h('input', {
    type: 'number', id: 'adv-wait-ms', class: 'advanced-input', min: '0', max: '60000', step: '50', value: String(adv.waitMs), 'aria-label': 'Capture delay in milliseconds',
  });
  waitInput.addEventListener('change', () => {
    const n = Number(waitInput.value);
    if (!Number.isInteger(n) || n < 0 || n > 60000) {
      toast('Capture delay must be a whole number between 0 and 60000 ms.', 'error');
      render();
      return;
    }
    patchProject({ advanced: { ...adv, waitMs: n } });
  });
  const animCheck = h('input', { type: 'checkbox', id: 'adv-anim', checked: adv.animations === 'allow', 'aria-label': 'Allow CSS animations' });
  animCheck.addEventListener('change', () => patchProject({ advanced: { ...adv, animations: animCheck.checked ? 'allow' : 'disabled' } }));

  const details = h('details', { class: 'advanced', open: state.advancedOpen },
    h('summary', {},
      h('span', { class: 'chev' }, icon('chevronRight', 15)),
      'Advanced settings',
      h('small', { text: 'Network, capture delay, animations, custom targets' }),
    ),
    h('div', { class: 'advanced-body' },
      h('div', { class: 'advanced-row' },
        h('div', { class: 'adv-text' },
          h('strong', { text: 'Allow external network access' }),
          h('span', { text: 'Off by default. When off, only local files and localhost are reachable; external images, fonts and scripts are blocked and reported as an error. Turn on only for pages that need remote resources.' }),
        ),
        networkCheck,
      ),
      h('div', { class: 'advanced-row' },
        h('div', { class: 'adv-text' },
          h('strong', { text: 'Capture delay (milliseconds)' }),
          h('span', { text: 'Extra wait after fonts, images and page readiness before each screenshot is taken (0–60000 ms). Useful for slow animations or async content.' }),
        ),
        waitInput,
      ),
      h('div', { class: 'advanced-row' },
        h('div', { class: 'adv-text' },
          h('strong', { text: 'Allow CSS animations' }),
          h('span', { text: 'When off (recommended), finite CSS animations are fast-forwarded and infinite ones cancelled before capture. When on, the frame after the capture delay is saved.' }),
        ),
        animCheck,
      ),
      h('div', { class: 'advanced-row' },
        h('div', { class: 'adv-text' },
          h('strong', { text: 'Custom EFI boot targets' }),
          h('span', { text: 'Pick “Custom EFI path…” in any card’s Boot target menu above to enter an ESP-relative path such as \\EFI\\Linux\\arch-linux.efi, an optional display name and an optional filesystem UUID.' }),
        ),
      ),
      h('div', { class: 'advanced-row' },
        h('div', { class: 'adv-text' },
          h('strong', { text: 'Display profiles and image upscaling' }),
          h('span', { text: 'The detected native resolution, fallback sizes and any image upscaling choices are shown in Step 3, where you can also correct the resolution manually.' }),
        ),
      ),
    ),
  );
  details.addEventListener('toggle', () => { state.advancedOpen = details.open; });

  root.append(
    h('div', { class: 'settings-grid' },
      h('div', { class: 'settings-card' },
        h('h3', { text: 'Automatic boot timeout' }),
        h('p', { text: 'If no key is pressed for this many seconds, the default card is booted automatically. Navigation resets the timer. Turn it off to wait indefinitely for a choice.' }),
        h('label', { class: 'checkbox-row' }, timeoutCheck, h('span', { text: 'Enable automatic boot timeout' })),
        h('div', { class: 'timeout-row' },
          h('span', { class: 'muted timeout-text', text: 'Boot the default card after' }),
          h('span', { class: 'number-wrap' }, timeoutNum, h('span', { class: 'muted', text: 'seconds' })),
        ),
        h('div', { class: 'field-hint', style: null, text: timeout.enabled ? `Current setting: auto-boot the default card after ${timeout.seconds}s.` : 'Current setting: automatic timeout is disabled (waits for ← / → / Enter / Esc).' }),
      ),
      details,
    ),
    h('div', { class: 'step-actions' },
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => goToStep(1) }, icon('arrowLeft', 16), 'Back to add cards'),
      h('span', { class: 'spacer' }),
      h('button', {
        type: 'button', class: 'btn btn-primary',
        disabled: cards.length === 0 || missing.length > 0,
        title: missing.length > 0 ? 'Assign a boot target to every card first' : 'Continue to display profiles and generation',
        onclick: () => goToStep(3),
      }, 'Generate cards', icon('arrowRight', 16)),
    ),
  );
}

// ---------------------------------------------------------------------------
// Step 3 — Generate & preview
// ---------------------------------------------------------------------------

function imageUpscaleConflicts() {
  const items = state.project.profiles.items.map(([w, hh]) => ({ width: w, height: hh, label: `${w}x${hh}` }));
  const conflicts = [];
  for (const card of state.project.cards) {
    if (card.sourceType !== 'image' || !card.image) continue;
    for (const profile of items) {
      if (profile.width > card.image.sourceWidth && profile.height > card.image.sourceHeight) {
        conflicts.push({
          card,
          profile,
          excluded: (card.image.excludeProfiles || []).includes(profile.label),
          allowed: Boolean(card.image.allowUpscale),
        });
      }
    }
  }
  return conflicts;
}

async function applyNativeResolution(w, hh) {
  if (!Number.isInteger(w) || !Number.isInteger(hh) || w < 1 || hh < 1) {
    toast('Enter a valid width and height in pixels.', 'error');
    return;
  }
  const items = fallbackItemsFor(w, hh);
  const ok = await patchProject({ profiles: { source: 'manual', native: [w, hh], items } });
  if (ok) {
    state.selectedNative = null;
    state.planManualCustom = false;
    state.planSelectValue = null;
    toast(`Primary display set to ${fmtDims(w, hh)}.`, 'ok', 2200);
  }
}

function renderDisplayPanel() {
  const p = state.project;
  const [nativeW, nativeH] = p.profiles.native;
  const items = p.profiles.items;
  const fallbacks = items.slice(1);
  const active = activeProfileLabels();
  const excluded = items.map(([w, hh]) => `${w}x${hh}`).filter((label) => !active.includes(label));

  const sourceLabel = PROFILE_SOURCE_LABELS[p.profiles.source] || p.profiles.source;
  const primary = h('div', { class: 'display-primary' },
    h('span', { class: 'display-size', text: `Primary display: ${fmtDims(nativeW, nativeH)}` }),
    h('span', { class: 'badge badge-accent', text: `${items.length} profile${items.length === 1 ? '' : 's'}` }),
    state.planLoading ? h('span', { class: 'badge badge-muted', text: 'Detecting…' }) : null,
  );

  const fallbackRow = h('div', { class: 'fallback-row' });
  fallbackRow.append(h('span', { class: 'fallback-chip is-native', text: `${fmtDims(nativeW, nativeH)} · native` }));
  if (fallbacks.length > 0) {
    fallbackRow.append(h('span', { class: 'fallback-label', text: 'Compatible fallback sizes will also be generated:' }));
    for (const [w, hh] of fallbacks) fallbackRow.append(h('span', { class: 'fallback-chip', text: fmtDims(w, hh) }));
  } else {
    fallbackRow.append(h('span', { class: 'fallback-label', text: 'Compatible fallback sizes will also be generated when available.' }));
  }

  const info = h('div', {},
    primary,
    h('div', { class: 'display-source', text: `Source: ${sourceLabel}` }),
    fallbackRow,
    h('div', { class: 'caveat', text: state.displayCaveat || 'Desktop resolution detection cannot guarantee that firmware exposes the same mode. Compatible fallback sizes are generated, and the text-menu recovery path (Esc) remains available.' }),
    excluded.length > 0
      ? h('div', { class: 'caveat' },
          h('strong', { text: 'Excluded by image choices: ' }),
          `${excluded.join(', ')}. Generated sizes: ${active.length ? active.join(', ') : 'none'}.`,
        )
      : null,
    state.plan && state.plan.notes && state.plan.notes.length > 0 && p.profiles.source !== 'manual'
      ? h('div', { class: 'field-hint', text: state.plan.notes.join(' · ') })
      : null,
  );

  // Manual correction controls.
  const currentLabel = `${nativeW}x${nativeH}`;
  const options = [];
  const seen = new Set();
  const addOption = (w, hh) => {
    const label = `${w}x${hh}`;
    if (seen.has(label)) return;
    seen.add(label);
    options.push({ value: label, label: fmtDims(w, hh) });
  };
  addOption(nativeW, nativeH);
  for (const [w, hh] of COMMON_NATIVE) addOption(w, hh);
  const selectValue = state.planSelectValue || currentLabel;
  const nativeSelect = h('select', { id: 'native-select', 'aria-label': 'Primary display resolution' });
  for (const opt of options) nativeSelect.append(h('option', { value: opt.value, text: opt.label }));
  nativeSelect.append(h('option', { value: '__custom__', text: 'Other size…' }));
  if (![...nativeSelect.options].some((o) => o.value === selectValue)) {
    nativeSelect.append(h('option', { value: selectValue, text: selectValue.replace('x', ' × ') }));
  }
  nativeSelect.value = selectValue;

  const customW = h('input', { type: 'number', id: 'custom-width', min: '1', max: '8192', placeholder: 'Width', value: state.nativeCustomW || '', 'aria-label': 'Custom width' });
  const customH = h('input', { type: 'number', id: 'custom-height', min: '1', max: '8192', placeholder: 'Height', value: state.nativeCustomH || '', 'aria-label': 'Custom height' });
  const customRow = h('div', { class: `custom-res${state.planManualCustom || selectValue === '__custom__' ? '' : ' hidden'}` }, customW, h('span', { class: 'muted', text: '×' }), customH);
  nativeSelect.addEventListener('change', () => {
    state.planSelectValue = nativeSelect.value;
    state.planManualCustom = nativeSelect.value === '__custom__';
    customRow.classList.toggle('hidden', !state.planManualCustom);
    if (state.planManualCustom) customW.focus();
  });
  customW.addEventListener('input', () => { state.nativeCustomW = customW.value; });
  customH.addEventListener('input', () => { state.nativeCustomH = customH.value; });
  const applyBtn = h('button', {
    type: 'button', class: 'btn btn-secondary btn-sm',
    onclick: async () => {
      const value = nativeSelect.value;
      let w;
      let hh;
      if (value === '__custom__') {
        w = Number(customW.value);
        hh = Number(customH.value);
      } else {
        [w, hh] = value.split('x').map(Number);
      }
      await applyNativeResolution(w, hh);
    },
  }, icon('check', 14), 'Apply correction');
  const autoBtn = h('button', {
    type: 'button', class: 'btn btn-ghost btn-sm',
    onclick: () => prepareStep3({ force: true }),
  }, icon('refresh', 14), 'Detect automatically');

  const correctBox = h('div', { class: 'correct-box' },
    h('label', { class: 'field' }, h('span', { class: 'field-label', text: 'Correct display resolution' }), nativeSelect),
    customRow,
    h('div', { class: 'row', style: null }, applyBtn, autoBtn),
  );
  correctBox.lastChild.classList.add('correct-actions');

  return h('div', { class: 'panel' },
    h('div', { class: 'panel-head' },
      h('div', {},
        h('h2', { class: 'panel-title', text: 'Display profiles' }),
        h('p', { class: 'panel-sub', text: 'Profiles are generated in this order and passed to GRUB, which picks the first exact mode the firmware’s GOP exposes at boot.' }),
      ),
    ),
    h('div', { class: 'display-card' }, info, correctBox),
  );
}

function renderUpscalePanel() {
  const conflicts = imageUpscaleConflicts().filter((c) => !c.excluded && !c.allowed);
  const cardsWithExclusions = state.project.cards.filter((c) => c.sourceType === 'image' && c.image.excludeProfiles.length > 0);
  if (conflicts.length === 0 && cardsWithExclusions.length === 0) return null;

  const wrap = h('div', { class: 'panel' });
  if (conflicts.length > 0) {
    wrap.append(
      h('div', { class: 'panel-head' },
        h('div', {},
          h('h2', { class: 'panel-title', text: 'Image upscaling needs a choice' }),
          h('p', { class: 'panel-sub', text: 'These images are smaller than the listed display sizes. GRUB Carousel never silently stretches an image — choose what to do for each one.' }),
        ),
      ),
    );
    const rows = h('div', { class: 'image-warnings' });
    for (const { card, profile } of conflicts) {
      const allowBtn = h('button', {
        type: 'button', class: 'btn btn-secondary btn-sm',
        onclick: () => patchCardFields(card.id, { image: { allowUpscale: true } }),
      }, 'Allow upscaling');
      const excludeBtn = h('button', {
        type: 'button', class: 'btn btn-ghost btn-sm',
        title: `Exclude the ${profile.label} display size from the whole carousel`,
        onclick: () => patchCardFields(card.id, {
          image: { excludeProfiles: [...(card.image.excludeProfiles || []), profile.label] },
        }),
      }, `Exclude ${fmtDims(profile.width, profile.height)}`);
      const replaceBtn = h('button', {
        type: 'button', class: 'btn btn-ghost btn-sm',
        title: 'Go to Step 1 to remove this card and import a larger image',
        onclick: () => {
          toast(`Remove “${card.title}” in Step 1 and import a larger image.`, 'info', 5000);
          goToStep(1);
        },
      }, 'Upload larger image');
      rows.append(
        h('div', { class: 'image-warning-row' },
          h('p', {},
            h('strong', { text: `“${card.title}” ` }),
            `is ${fmtDims(card.image.sourceWidth, card.image.sourceHeight)}, smaller than the ${fmtDims(profile.width, profile.height)} profile — generating it as-is would upscale the image.`,
          ),
          h('div', { class: 'warn-actions' }, allowBtn, excludeBtn, replaceBtn),
        ),
      );
    }
    wrap.append(rows);
    wrap.append(
      h('div', { class: 'field-hint', text: '“Allow upscaling” permits this image to be enlarged (aspect ratio is still preserved). “Exclude” removes that display size from the whole carousel. To replace the image instead, remove the card in Step 1 and import a larger one.' }),
    );
  }
  if (cardsWithExclusions.length > 0) {
    const line = cardsWithExclusions
      .map((c) => `“${c.title}”: excluded ${c.image.excludeProfiles.join(', ')}`)
      .join(' · ');
    wrap.append(
      h('div', { class: 'fallback-row' },
        h('span', { class: 'badge badge-muted', text: 'Image choices' }),
        h('span', { class: 'field-hint', text: line }),
      ),
    );
  }
  return wrap;
}

function renderJobPanel(container) {
  clear(container);
  const job = state.job;
  if (!job) {
    if (state.jobStarting) {
      container.append(h('div', { class: 'progress-track' }, h('div', { class: 'progress-fill', style: null })));
      container.append(h('div', { class: 'progress-meta' }, h('span', { text: 'Starting generation…' }), h('span', { text: '' })));
    }
    return;
  }
  const total = job.total || 0;
  const done = job.done || 0;
  const running = job.state === 'running';
  const succeeded = job.state === 'succeeded';
  const failed = job.state === 'failed';
  const pct = succeeded ? 100 : total > 0 ? Math.min(100, Math.round((done / total) * 100)) : failed ? 100 : 0;
  const fill = h('div', { class: 'progress-fill' });
  fill.style.width = `${pct}%`;
  container.append(h('div', { class: 'progress-track' }, fill));
  const current = (job.steps || []).find((s) => s.status === 'rendering');
  const statusText = succeeded
    ? `${total} of ${total} card renders complete`
    : failed
      ? 'Generation stopped'
      : current
        ? `Rendering “${current.cardTitle}” at ${fmtDims(current.profileWidth, current.profileHeight)}…`
        : 'Preparing and validating…';
  const meta = h('div', { class: 'progress-meta' },
    h('span', { text: statusText }),
    h('span', { text: total > 0 ? `${done} / ${total}` : '' }),
  );
  container.append(meta);

  // Matrix by card -> profiles.
  const byCard = new Map();
  for (const step of job.steps || []) {
    if (!byCard.has(step.cardId)) byCard.set(step.cardId, { title: step.cardTitle, steps: [] });
    byCard.get(step.cardId).steps.push(step);
  }
  if (byCard.size > 0) {
    const matrix = h('div', { class: 'job-matrix' });
    for (const { title, steps } of byCard.values()) {
      const chips = h('div', { class: 'step-chips' });
      for (const step of steps) {
        const stateWord = step.status === 'done' ? 'done' : step.status === 'rendering' ? 'rendering' : step.status === 'error' ? 'error' : 'pending';
        chips.append(
          h('span', {
            class: `step-chip is-${step.status}`,
            title: `${title} at ${step.profile}: ${stateWord}${step.error ? ` — ${step.error}` : ''}`,
          },
            h('span', { class: 'dot' }),
            `${step.profileWidth}×${step.profileHeight}`,
          ),
        );
      }
      matrix.append(h('div', { class: 'job-row' }, h('div', { class: 'job-card-name', title, text: title }), chips));
    }
    container.append(matrix);
  }

  if (job.warnings && job.warnings.length > 0) {
    container.append(
      h('details', { class: 'advanced', style: null },
        h('summary', {}, h('span', { class: 'chev' }, icon('chevronRight', 14)), `${job.warnings.length} render warning${job.warnings.length === 1 ? '' : 's'} (non-blocking)`),
        h('div', { class: 'advanced-body' }, ...job.warnings.slice(0, 20).map((w) => h('div', { class: 'field-hint', text: w }))),
      ),
    );
  }

  if (failed && job.error) {
    const err = job.error;
    const titleBits = [];
    if (err.cardTitle) titleBits.push(`“${err.cardTitle}”`);
    if (err.profile) titleBits.push(`at ${err.profile.replace('x', ' × ')}`);
    const errorBox = h('div', { class: 'notice notice-danger job-error' },
      icon('warn', 18),
      h('div', {},
        h('div', { class: 'error-title', text: titleBits.length ? `Could not generate ${titleBits.join(' ')}` : 'Generation failed' }),
        h('div', { text: err.message }),
        err.hint ? h('div', { class: 'error-hint' }, h('strong', { text: 'How to fix: ' }), err.hint) : null,
      ),
    );
    const actions = h('div', { class: 'error-actions' },
      h('button', {
        type: 'button', class: 'btn btn-primary btn-sm',
        onclick: () => startGeneration(),
      }, icon('refresh', 14), 'Try again'),
    );
    if (err.cardId) {
      actions.append(h('button', {
        type: 'button', class: 'btn btn-secondary btn-sm',
        onclick: () => {
          if (err.cardId) {
            state.customTarget = null;
          }
          goToStep(2);
        },
      }, 'Back to card settings'));
    }
    errorBox.lastChild.append(actions);
    container.append(errorBox);
  } else if (succeeded) {
    container.append(
      makeNotice('ok', 'check',
        h('div', {},
          h('strong', { text: 'All cards generated and validated.' }),
          h('div', { text: 'Every PNG is exact-size, 8-bit RGB and non-interlaced, and the wrapper and fallback menu were generated for this project. Nothing has been installed yet.' }),
        ),
      ),
    );
  }
}

function ensurePreviewSelection() {
  if (!state.preview) return null;
  const profiles = state.preview.profiles.filter((p) => p.cards.length > 0);
  if (profiles.length === 0) return null;
  const nativeLabel = state.project.profiles.items[0].join('x');
  if (!state.previewProfile || !profiles.some((p) => p.label === state.previewProfile)) {
    state.previewProfile = profiles.some((p) => p.label === nativeLabel) ? nativeLabel : profiles[0].label;
    state.previewIndex = defaultPreviewIndex();
  }
  const profile = profiles.find((p) => p.label === state.previewProfile) || profiles[0];
  if (!Number.isInteger(state.previewIndex) || state.previewIndex < 0 || state.previewIndex >= profile.cards.length) {
    state.previewIndex = 0;
  }
  return { profiles, profile };
}

function movePreview(delta) {
  const sel = ensurePreviewSelection();
  if (!sel) return;
  const count = sel.profile.cards.length;
  if (count <= 1) return;
  state.previewIndex = (state.previewIndex + delta + count) % count;
  renderPreviewPanel();
}

function renderPreviewPanel() {
  const root = document.getElementById('preview-panel');
  if (!root) return;
  clear(root);
  root.className = 'panel preview-panel';
  const sel = ensurePreviewSelection();
  if (!sel) {
    root.append(h('div', { class: 'empty-state' }, h('strong', { text: 'No generated preview yet' }), h('span', { text: 'Generate the cards to see them here.' })));
    return;
  }
  const { profiles, profile } = sel;
  const cards = profile.cards;
  const card = cards[Math.min(state.previewIndex, cards.length - 1)];

  const tabs = h('div', { class: 'profile-tabs', role: 'tablist', 'aria-label': 'Preview display profile' });
  for (const p of profiles) {
    const active = p.label === profile.label;
    tabs.append(h('button', {
      type: 'button', role: 'tab', 'aria-selected': active ? 'true' : 'false',
      class: `profile-tab${active ? ' is-active' : ''}`,
      text: fmtDims(p.width, p.height),
      onclick: () => {
        state.previewProfileTouched = true;
        state.previewProfile = p.label;
        state.previewIndex = defaultPreviewIndex();
        renderPreviewPanel();
      },
    }));
  }

  root.append(
    h('div', { class: 'preview-head' },
      h('div', {},
        h('h2', { text: 'Preview' }),
        h('div', { class: 'field-hint', text: 'Interactive preview of the generated cards. Arrows only change cards.' }),
      ),
      tabs,
    ),
  );

  const stage = h('div', { class: 'preview-stage' });
  if (card && card.url) {
    const img = h('img', { src: card.url, alt: `Generated card: ${card.title}`, draggable: false });
    img.addEventListener('error', () => {
      clear(stage);
      stage.append(h('div', { class: 'preview-empty', text: 'This preview image could not be loaded. Try regenerating the cards in Step 3.' }));
    });
    stage.append(img);
  } else {
    stage.append(h('div', { class: 'preview-empty', text: 'This card has no preview image.' }));
  }
  const prevBtn = h('button', {
    type: 'button', class: 'preview-nav prev', 'aria-label': 'Previous card', title: 'Previous card',
    disabled: cards.length <= 1,
    onclick: () => movePreview(-1),
  }, icon('arrowLeft', 20));
  const nextBtn = h('button', {
    type: 'button', class: 'preview-nav next', 'aria-label': 'Next card', title: 'Next card',
    disabled: cards.length <= 1,
    onclick: () => movePreview(1),
  }, icon('arrowRight', 20));
  stage.append(prevBtn, nextBtn);
  root.append(stage);

  const capTitle = h('div', { class: 'cap-title' }, h('span', { text: card ? card.title : '' }));
  if (card && card.cardId === state.preview.defaultCardId) {
    capTitle.append(h('span', { class: 'badge badge-warn', text: 'Default card' }));
  }
  root.append(
    h('div', { class: 'preview-caption' },
      capTitle,
      h('div', { class: 'cap-meta', text: `Card ${state.previewIndex + 1} of ${cards.length} · ${fmtDims(profile.width, profile.height)}` }),
    ),
  );
  root.append(h('div', { class: 'preview-note', text: 'Preview only — the arrows change cards, never boot actions. These are the exact PNGs written to the payload.' }));
}

async function startGeneration() {
  if (state.jobStarting || (state.job && state.job.state === 'running')) return;
  state.jobStarting = true;
  state.job = null;
  state.jobError = null;
  state.pollToken += 1;
  renderJobContainerOnly();
  try {
    const res = await api.post(`/api/projects/${projectId()}/generate`, {});
    state.jobStarting = false;
    state.job = res.job;
    state.previewProfileTouched = false;
    renderJobContainerOnly();
    pollJob(res.job.id, state.pollToken);
  } catch (err) {
    state.jobStarting = false;
    state.job = { state: 'failed', steps: [], total: 0, done: 0, error: { message: err.message, hint: err.hint || '' } };
    renderJobContainerOnly();
  }
}

function renderJobContainerOnly() {
  const jobPanel = document.getElementById('job-panel');
  if (jobPanel) renderJobPanel(jobPanel);
  const genBtn = document.getElementById('generate-btn');
  if (genBtn) {
    const running = state.job && state.job.state === 'running';
    genBtn.disabled = running || state.jobStarting;
    genBtn.replaceChildren(icon(running ? 'refresh' : 'play', 16), running ? 'Generating…' : state.preview ? 'Regenerate cards' : 'Generate cards');
  }
  const nextBtn = document.getElementById('to-ready-btn');
  if (nextBtn) nextBtn.disabled = !state.preview || Boolean(state.job && state.job.state === 'running');
  const statusLine = document.getElementById('generate-status-line');
  if (statusLine) statusLine.textContent = state.job && state.job.state === 'running' ? 'Generation is running. Keep this page open.' : 'Nothing is installed or changed on your system.';
}

async function pollJob(jobId, token) {
  if (token !== state.pollToken) return;
  let job;
  try {
    const res = await api.get(`/api/jobs/${jobId}`);
    job = res.job;
  } catch (err) {
    if (token !== state.pollToken) return;
    state.job = { state: 'failed', steps: state.job ? state.job.steps : [], total: 0, done: 0, error: { message: err.message, hint: err.hint || '' } };
    renderJobContainerOnly();
    return;
  }
  if (token !== state.pollToken) return;
  state.job = job;
  if (job.state === 'running') {
    renderJobContainerOnly();
    setTimeout(() => pollJob(jobId, token), 380);
    return;
  }
  // Finished (succeeded or failed): refresh the project to pick up preview or cleared state.
  try {
    await refreshProject();
  } catch (err) {
    toastError(err);
  }
  if (job.state === 'succeeded' && state.preview && !state.previewProfileTouched) {
    state.previewProfile = null;
    state.previewIndex = 0;
    ensurePreviewSelection();
    state.previewIndex = defaultPreviewIndex();
  }
  if (state.step === 3) render();
  else {
    renderStepper();
    render();
  }
}

function renderStep3() {
  const root = document.getElementById('step-3');
  clear(root);

  root.append(
    h('div', { class: 'step-head' },
      h('div', {},
        h('h1', { id: 'step-3-title', text: 'Generate cards' }),
        h('p', { text: 'Check the display sizes, resolve any image upscaling choices, then generate every card at every active profile. Rendering runs locally in Chromium; nothing is changed on your system.' }),
      ),
    ),
  );

  root.append(renderDisplayPanel());

  const upscale = renderUpscalePanel();
  if (upscale) root.append(upscale);

  const missing = missingTargetCards();
  const running = state.job && state.job.state === 'running';
  const generatePanel = h('div', { class: 'panel' },
    h('div', { class: 'panel-head' },
      h('div', {},
        h('h2', { class: 'panel-title', text: 'Generate' }),
        h('p', { class: 'panel-sub', text: 'Every HTML card is rendered independently at each profile so responsive layouts adapt. Image cards are composed without stretching or cropping. Each output is validated as an exact-size, 8-bit RGB, non-interlaced PNG.' }),
      ),
    ),
  );

  if (missing.length > 0) {
    generatePanel.append(
      makeNotice('warn', 'warn',
        h('div', {},
          h('strong', { text: `${missing.length} card${missing.length === 1 ? '' : 's'} still need a boot target.` }),
          h('div', { text: 'Assign a boot target to every card before generating. Nothing is chosen automatically.' }),
        ),
      ),
    );
    generatePanel.append(
      h('div', { class: 'generate-bar' },
        h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => goToStep(2) }, icon('arrowLeft', 16), 'Go to arrange & assign'),
      ),
    );
  } else {
    const genBtn = h('button', {
      type: 'button', class: 'btn btn-primary', id: 'generate-btn',
      disabled: running || state.jobStarting,
      onclick: () => startGeneration(),
    }, icon(running ? 'refresh' : 'play', 16), running ? 'Generating…' : state.preview ? 'Regenerate cards' : 'Generate cards');
    const excludedAll = activeProfileLabels().length === 0;
    if (excludedAll) genBtn.disabled = true;
    generatePanel.append(
      h('div', { class: 'generate-bar' },
        genBtn,
        h('span', { class: 'field-hint', id: 'generate-status-line', text: running || state.jobStarting ? 'Generation is running. Keep this page open.' : 'Nothing is installed or changed on your system.' }),
      ),
    );
  }
  const jobPanel = h('div', { id: 'job-panel' });
  renderJobPanel(jobPanel);
  generatePanel.append(jobPanel);
  root.append(generatePanel);

  const previewHost = h('div', { id: 'preview-panel' });
  root.append(previewHost);
  if (state.preview) renderPreviewPanel();

  root.append(
    h('div', { class: 'step-actions' },
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => goToStep(2) }, icon('arrowLeft', 16), 'Back to arrange & assign'),
      h('span', { class: 'spacer' }),
      h('button', {
        type: 'button', class: 'btn btn-primary', id: 'to-ready-btn',
        disabled: !state.preview || running || state.jobStarting,
        onclick: () => goToStep(4),
      }, 'Continue to commands', icon('arrowRight', 16)),
    ),
  );
}

// ---------------------------------------------------------------------------
// Step 4 — Ready
// ---------------------------------------------------------------------------

async function copyToClipboard(text, button) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'clipboard-helper';
      document.body.append(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    toast('Could not copy automatically. Select the command text and copy it manually.', 'error');
    return;
  }
  const label = button.querySelector('.copy-label');
  const old = label ? label.textContent : '';
  if (label) label.textContent = 'Copied!';
  button.classList.add('is-copied');
  toast('Copied to clipboard.', 'ok', 1500);
  setTimeout(() => {
    if (label) label.textContent = old || 'Copy';
    button.classList.remove('is-copied');
  }, 1600);
}

function copyButton(text, label = 'Copy') {
  const btn = h('button', { type: 'button', class: 'btn btn-secondary btn-sm copy-btn', 'aria-label': `Copy command: ${text}` },
    icon('copy', 14),
    h('span', { class: 'copy-label', text: label }),
  );
  btn.addEventListener('click', () => copyToClipboard(text, btn));
  return btn;
}

function commandBlock(command, copyLabel = 'Copy') {
  return h('div', { class: 'command-block' },
    h('code', { text: command }),
    copyButton(command, copyLabel),
  );
}

function checkPoint(text) {
  return h('li', {}, icon('check', 15), h('span', { text }));
}

function renderStep4() {
  const root = document.getElementById('step-4');
  clear(root);
  if (!state.preview) {
    root.append(
      h('div', { class: 'panel' },
        h('div', { class: 'empty-state' },
          h('strong', { text: 'No generated payload yet' }),
          h('span', { text: 'Generate your cards in Step 3 to get the try and install commands.' }),
        ),
        h('div', { class: 'step-actions' },
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'btn btn-primary', onclick: () => goToStep(3) }, 'Go to Generate', icon('arrowRight', 16)),
        ),
      ),
    );
    return;
  }
  const p = state.project;
  const preview = state.preview;
  const commands = state.commands || {
    try: `sudo grub-carousel try ${p.id}`,
    install: `sudo grub-carousel install ${p.id}`,
    status: 'sudo grub-carousel status',
    uninstall: 'sudo grub-carousel uninstall',
    reboot: 'systemctl reboot',
  };

  const profileCount = preview.profiles.length;
  root.append(
    h('div', { class: 'ready-hero' },
      h('div', { class: 'ready-icon' }, icon('check', 26)),
      h('div', {},
        h('h1', { id: 'step-4-title', text: 'Your carousel payload is ready' }),
        h('p', { text: `${p.cards.length} card${p.cards.length === 1 ? '' : 's'} · ${profileCount} display profile${profileCount === 1 ? '' : 's'} · payload ${preview.payloadVersion || '1'} · “${p.title}”` }),
      ),
      h('div', { class: 'ready-meta' },
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => goToStep(3) }, icon('image', 15), 'Preview cards'),
      ),
    ),
  );

  root.append(
    h('div', { class: 'command-grid' },
      h('div', { class: 'command-card command-try' },
        h('div', { class: 'command-kicker' }, icon('play', 14), 'Try once on the next real reboot'),
        h('h2', { text: 'Try once' }),
        h('p', { text: 'Test GRUB Carousel on the next reboot without changing your normal default boot entry.' }),
        commandBlock(commands.try),
        h('ul', { class: 'command-points' },
          checkPoint('Uses the real UEFI BootNext mechanism for one boot.'),
          checkPoint('Your normal default boot entry stays unchanged.'),
          checkPoint('If another one-time boot is already armed, the command stops safely instead of overwriting it.'),
          checkPoint('The payload and non-default boot entry stay in place until you uninstall.'),
        ),
      ),
      h('div', { class: 'command-card command-install' },
        h('div', { class: 'command-kicker' }, icon('shield', 14), 'Install permanently as the default boot entry'),
        h('h2', { text: 'Install permanently' }),
        h('p', { text: 'Make GRUB Carousel the first UEFI boot entry while keeping everything that was there before.' }),
        commandBlock(commands.install),
        h('ul', { class: 'command-points' },
          checkPoint('Makes GRUB Carousel the first entry in BootOrder.'),
          checkPoint('Preserves the existing bootloader, its files and all unrelated boot entries.'),
          checkPoint('Signs the payload with your existing sbctl key when available; never disables Secure Boot.'),
          checkPoint('A copy of the existing payload is restored automatically if any step fails.'),
        ),
      ),
    ),
  );

  root.append(
    h('div', { class: 'reboot-note' },
      h('p', {},
        h('strong', { text: 'Neither command reboots automatically. ' }),
        'When a command finishes successfully, reboot with:',
      ),
      commandBlock(commands.reboot, 'Copy'),
    ),
  );

  root.append(
    h('div', { class: 'management' },
      h('h2', { text: 'Manage installation' }),
      h('p', { text: 'Smaller commands for checking status or removing GRUB Carousel later.' }),
      h('div', { class: 'management-rows' },
        h('div', { class: 'management-row' },
          h('div', {},
            h('code', { text: commands.status }),
            h('span', { class: 'mgmt-desc', text: 'Show Secure Boot state, payload files, boot entries, BootOrder and BootNext.' }),
          ),
          copyButton(commands.status),
        ),
        h('div', { class: 'management-row' },
          h('div', {},
            h('code', { text: commands.uninstall }),
            h('span', { class: 'mgmt-desc', text: 'Remove only the GRUB Carousel UEFI entry and its files on the ESP.' }),
          ),
          copyButton(commands.uninstall),
        ),
      ),
    ),
  );

  root.append(
    h('div', { class: 'safety-grid' },
      h('div', { class: 'safety-card is-warn' },
        h('h3', {}, icon('warn', 15), 'Have your BitLocker recovery key ready'),
        h('p', { text: 'Before your first Windows boot-path test, make sure you have your BitLocker recovery key available. Changing which boot path Windows starts through can trigger a BitLocker recovery prompt.' }),
      ),
      h('div', { class: 'safety-card is-info' },
        h('h3', {}, icon('shield', 15), 'Secure Boot stays in control'),
        h('p', { text: 'If Secure Boot is enabled and supported signing is unavailable, the command stops before modifying the ESP or firmware entries. GRUB Carousel never disables Secure Boot or enrolls keys, and firmware still verifies every chainloaded bootloader.' }),
      ),
      h('div', { class: 'safety-card is-ok' },
        h('h3', {}, icon('refresh', 15), 'Esc always gets you back'),
        h('p', { text: 'Press Esc in the carousel to return to the normal text menu. If a boot target file is missing, or a target is rejected under Secure Boot, GRUB shows a clear diagnostic and returns to that menu; your previous bootloader remains untouched.' }),
      ),
    ),
  );

  root.append(
    h('div', { class: 'step-actions' },
      h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => goToStep(3) }, icon('arrowLeft', 16), 'Back to preview'),
      h('span', { class: 'spacer' }),
      h('span', { class: 'field-hint', text: 'System changes happen only when you run one of the commands above.' }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

function wireGlobalEvents() {
  const filePicker = document.getElementById('file-picker');
  const folderPicker = document.getElementById('folder-picker');
  filePicker.addEventListener('change', async () => {
    const entries = collectInputFiles(filePicker);
    filePicker.value = '';
    await uploadImport(entries);
  });
  folderPicker.addEventListener('change', async () => {
    const entries = collectInputFiles(folderPicker);
    folderPicker.value = '';
    await uploadImport(entries);
  });
  // Prevent the browser from navigating away when files are dropped outside
  // the active drop zone.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  document.getElementById('new-project-btn').addEventListener('click', async () => {
    if (!window.confirm('Start a new carousel project? The current project stays saved on this computer.')) return;
    try {
      state.pollToken += 1;
      const data = await api.post('/api/projects', {});
      applyPayload(data);
      localStorage.setItem('grubCarouselProjectId', state.project.id);
      state.step = 1;
      state.job = null;
      state.jobStarting = false;
      state.pagePicker = null;
      state.importError = null;
      state.importIssues = [];
      state.importMessage = '';
      state.plan = null;
      state.customTarget = null;
      state.previewProfile = null;
      state.previewIndex = 0;
      state.advancedOpen = false;
      render();
      toast('Started a new carousel project.', 'ok', 2200);
    } catch (err) {
      toastError(err);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (state.step !== 3 || !state.preview) return;
    const tag = (e.target && e.target.tagName ? e.target.tagName : '').toLowerCase();
    if (['input', 'select', 'textarea'].includes(tag)) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      movePreview(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      movePreview(1);
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    wireGlobalEvents();
    init();
  });
} else {
  wireGlobalEvents();
  init();
}
