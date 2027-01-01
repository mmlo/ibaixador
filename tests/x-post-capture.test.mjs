import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function splitTopLevel(str, delim) {
  const parts = [];
  let buf = '';
  let quote = '';
  let bracket = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      buf += ch;
      if (ch === quote && str[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '[') bracket++;
    else if (ch === ']') bracket--;
    if (ch === delim && bracket === 0) {
      if (buf.trim()) parts.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function parseCompoundSelector(sel) {
  const rest = sel.trim();
  const attrs = [];
  let tag = '';
  let i = 0;
  while (i < rest.length && /[a-zA-Z0-9_-]/.test(rest[i])) {
    tag += rest[i++];
  }
  while (i < rest.length) {
    if (rest[i] === '[') {
      const end = rest.indexOf(']', i + 1);
      if (end === -1) break;
      const body = rest.slice(i + 1, end).trim();
      const m = body.match(/^([a-zA-Z0-9_-]+)(?:\s*(\*?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))(?:\s+([iIsS]))?)?$/);
      if (m) {
        attrs.push({
          name: m[1].toLowerCase(),
          op: m[2] || '',
          val: m[3] ?? m[4] ?? m[5] ?? '',
          ci: (m[6] || '').toLowerCase() === 'i',
        });
      }
      i = end + 1;
    } else if (rest[i] === '#') {
      let id = '';
      i++;
      while (i < rest.length && /[a-zA-Z0-9_-]/.test(rest[i])) id += rest[i++];
      attrs.push({ name: 'id', op: '=', val: id, ci: false });
    } else if (rest[i] === '.') {
      let cls = '';
      i++;
      while (i < rest.length && /[a-zA-Z0-9_-]/.test(rest[i])) cls += rest[i++];
      attrs.push({ name: 'class', op: 'class', val: cls, ci: false });
    } else {
      i++;
    }
  }
  return { tag: tag.toUpperCase(), attrs };
}

function matchesCompound(el, parsed) {
  if (!el || el.nodeType !== 1) return false;
  if (parsed.tag && el.tagName !== parsed.tag) return false;
  for (const attr of parsed.attrs) {
    if (attr.op === 'class') {
      const classes = String(el.getAttribute('class') || '').split(/\s+/);
      if (!classes.includes(attr.val)) return false;
      continue;
    }
    if (!el.hasAttribute(attr.name)) return false;
    if (!attr.op) continue;
    let actual = String(el.getAttribute(attr.name) ?? '');
    let expected = String(attr.val);
    if (attr.ci) {
      actual = actual.toLowerCase();
      expected = expected.toLowerCase();
    }
    if (attr.op === '=' && actual !== expected) return false;
    if (attr.op === '*=' && !actual.includes(expected)) return false;
  }
  return true;
}

function parseComplexSelector(sel) {
  const tokens = [];
  let buf = '';
  let quote = '';
  let bracket = 0;
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (quote) {
      buf += ch;
      if (ch === quote && sel[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '[') bracket++;
    else if (ch === ']') bracket--;
    if (bracket === 0 && ch === '>') {
      if (buf.trim()) tokens.push({ type: 'sel', parsed: parseCompoundSelector(buf) });
      tokens.push({ type: 'comb', value: '>' });
      buf = '';
      continue;
    }
    if (bracket === 0 && /\s/.test(ch)) {
      if (buf.trim()) {
        tokens.push({ type: 'sel', parsed: parseCompoundSelector(buf) });
        tokens.push({ type: 'comb', value: ' ' });
        buf = '';
      }
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) tokens.push({ type: 'sel', parsed: parseCompoundSelector(buf) });
  while (tokens.length > 0 && tokens[tokens.length - 1].type === 'comb') tokens.pop();
  const compact = [];
  for (const tok of tokens) {
    if (tok.type === 'comb' && compact.length > 0 && compact[compact.length - 1].type === 'comb') {
      if (tok.value === '>') compact[compact.length - 1] = tok;
      continue;
    }
    if (tok.type === 'comb' && compact.length === 0) continue;
    compact.push(tok);
  }
  return compact;
}

function matchesComplex(el, tokens, idx = tokens.length - 1) {
  if (!el || el.nodeType !== 1 || idx < 0) return false;
  if (!matchesCompound(el, tokens[idx].parsed)) return false;
  if (idx === 0) return true;
  const comb = tokens[idx - 1].value;
  if (comb === '>') {
    return matchesComplex(el.parentElement, tokens, idx - 2);
  }
  let cur = el.parentElement;
  while (cur) {
    if (matchesComplex(cur, tokens, idx - 2)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function matchesSelectorList(el, selector) {
  const groups = splitTopLevel(String(selector || ''), ',');
  for (const group of groups) {
    const tokens = parseComplexSelector(group);
    if (tokens.length > 0 && matchesComplex(el, tokens)) return true;
  }
  return false;
}

function createStyleObj() {
  const map = new Map();
  return {
    getPropertyValue(k) {
      return map.get(String(k).toLowerCase())?.value || '';
    },
    getPropertyPriority(k) {
      return map.get(String(k).toLowerCase())?.prio || '';
    },
    setProperty(k, v, prio = '') {
      map.set(String(k).toLowerCase(), { value: String(v), prio: String(prio) });
    },
    removeProperty(k) {
      map.delete(String(k).toLowerCase());
    },
    get cssText() {
      return Array.from(map.entries()).map(([k, v]) => `${k}:${v.value}`).join(';');
    },
    set cssText(text) {
      map.clear();
      for (const part of String(text || '').split(';')) {
        const idx = part.indexOf(':');
        if (idx === -1) continue;
        map.set(part.slice(0, idx).trim().toLowerCase(), {
          value: part.slice(idx + 1).trim(),
          prio: '',
        });
      }
    },
  };
}

function createMockElement(tagName, attrs = {}, opts = {}) {
  const attrMap = new Map();
  for (const [k, v] of Object.entries(attrs)) {
    attrMap.set(k.toLowerCase(), String(v));
  }
  const listeners = new Map();
  const el = {
    nodeType: 1,
    tagName: String(tagName || 'DIV').toUpperCase(),
    children: [],
    parentElement: null,
    parentNode: null,
    textContent: opts.textContent || '',
    title: '',
    type: '',
    disabled: false,
    style: createStyleObj(),
    _rect: opts.rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    _computed: opts.computed || {},
    get isConnected() {
      let cur = el;
      while (cur) {
        if (cur._isRoot) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    getAttribute(name) {
      const k = String(name).toLowerCase();
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    setAttribute(name, val) {
      attrMap.set(String(name).toLowerCase(), String(val));
    },
    hasAttribute(name) {
      return attrMap.has(String(name).toLowerCase());
    },
    removeAttribute(name) {
      attrMap.delete(String(name).toLowerCase());
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement) child.parentElement.removeChild(child);
      child.parentElement = el;
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    append(...items) {
      for (const item of items) el.appendChild(item);
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx !== -1) {
        el.children.splice(idx, 1);
        child.parentElement = null;
        child.parentNode = null;
      }
      return child;
    },
    remove() {
      if (el.parentElement) el.parentElement.removeChild(el);
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    matches(selector) {
      return matchesSelectorList(el, selector);
    },
    closest(selector) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (matchesSelectorList(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (matchesSelectorList(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
    getBoundingClientRect() {
      const r = typeof el._rect === 'function' ? el._rect() : el._rect;
      const left = r.left ?? 0;
      const top = r.top ?? 0;
      const width = r.width ?? Math.max(0, (r.right ?? left) - left);
      const height = r.height ?? Math.max(0, (r.bottom ?? top) - top);
      return {
        left,
        top,
        width,
        height,
        right: r.right ?? left + width,
        bottom: r.bottom ?? top + height,
      };
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const fns = listeners.get(evt.type);
      if (!fns) return;
      for (const fn of Array.from(fns)) fn(evt);
    },
  };
  return el;
}

function createHarness(opts = {}) {
  const docEl = createMockElement('html', {}, { computed: { backgroundColor: '#ffffff' } });
  docEl._isRoot = true;
  const body = createMockElement('body', {}, {
    computed: { backgroundColor: opts.bodyBg || 'rgb(255, 255, 255)' },
  });
  docEl.appendChild(body);
  const main = createMockElement('main');
  body.appendChild(main);

  const docListeners = new Map();
  const winListeners = new Map();
  const observers = [];
  const drawCalls = [];
  const watermarkCalls = [];
  let strokeCalls = 0;
  const canvases = [];
  const scheduledTimers = [];
  let nextTimerId = 1;

  const win = {
    innerWidth: opts.innerWidth ?? 1280,
    innerHeight: opts.innerHeight ?? 800,
    devicePixelRatio: opts.dpr ?? 1.5,
    scrollY: opts.scrollY ?? 0,
    visualViewport: opts.visualViewport || null,
    scrollTo({ top }) {
      win.scrollY = Math.max(0, top || 0);
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of Array.from(winListeners.get(type) || [])) fn({ type });
    },
  };

  Object.defineProperty(docEl, 'clientWidth', {
    get: () => opts.clientWidth ?? win.innerWidth,
    configurable: true,
  });
  Object.defineProperty(docEl, 'clientHeight', {
    get: () => opts.clientHeight ?? win.innerHeight,
    configurable: true,
  });

  const doc = {
    readyState: 'complete',
    hidden: Boolean(opts.hidden),
    body,
    documentElement: docEl,
    querySelectorAll: (sel) => docEl.querySelectorAll(sel),
    querySelector: (sel) => docEl.querySelector(sel),
    getElementById: (id) => docEl.querySelector(`#${id}`),
    elementsFromPoint: () => [],
    createElement(tag) {
      if (String(tag).toLowerCase() === 'canvas') {
        const c = {
          width: 0,
          height: 0,
          getContext() {
            return {
              fillStyle: '',
              strokeStyle: '',
              lineWidth: 1,
              lineCap: 'butt',
              lineJoin: 'miter',
              font: '',
              textAlign: 'left',
              textBaseline: 'alphabetic',
              save() {},
              restore() {},
              scale() {},
              beginPath() {},
              moveTo() {},
              lineTo() {},
              stroke() {
                strokeCalls++;
              },
              measureText(text) {
                return { width: String(text || '').length * 6 };
              },
              fillText(text, x, y) {
                watermarkCalls.push({
                  text,
                  x,
                  y,
                  fillStyle: this.fillStyle,
                  font: this.font,
                  textAlign: this.textAlign,
                  textBaseline: this.textBaseline,
                });
              },
              fillRect() {},
              drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh) {
                if (img && img._isMockShot) {
                  drawCalls.push({ imgW: img.width, imgH: img.height, sx, sy, sw, sh, dx, dy, dw, dh });
                }
              },
            };
          },
          toDataURL(mime) {
            return `data:${mime || 'image/png'};base64,MOCK`;
          },
        };
        canvases.push(c);
        return c;
      }
      return createMockElement(tag);
    },
    createElementNS(_ns, tag) {
      return createMockElement(tag);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of Array.from(docListeners.get(type) || [])) fn({ type });
    },
  };

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.active = false;
      observers.push(this);
    }
    observe() {
      this.active = true;
    }
    disconnect() {
      this.active = false;
    }
  }

  class MockImage {
    constructor() {
      this._isMockShot = true;
      this.width = 0;
      this.height = 0;
      this.onload = null;
      this.onerror = null;
    }
    set src(_val) {
      this.width = opts.shotWidth ?? Math.round(win.innerWidth * win.devicePixelRatio);
      this.height = opts.shotHeight ?? Math.round(win.innerHeight * win.devicePixelRatio);
      queueMicrotask(() => this.onload && this.onload());
    }
  }

  const fakeExt = {
    runtime: {
      id: 'test-ext',
      sendMessage: async (msg) => {
        if (msg?.type === 'CAPTURE_VISIBLE_TAB') {
          return { ok: true, dataUrl: 'data:image/png;base64,MOCKSHOT' };
        }
        return { ok: true };
      },
    },
    storage: {
      local: {
        get: async (defaults) => ({ ...defaults, ...(opts.storage || {}) }),
      },
      onChanged: {
        addListener() {},
      },
    },
  };

  const manualTimers = Boolean(opts.manualTimers);
  const ctx = {
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Math,
    Date,
    JSON,
    RegExp,
    Error,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Promise,
    parseFloat,
    parseInt,
    isFinite,
    isNaN,
    location: {
      href: opts.href || 'https://x.com/danuzioneto/status/2139110890527985979',
      hostname: 'x.com',
      origin: 'https://x.com',
      pathname: opts.pathname || '/danuzioneto/status/2139110890527985979',
    },
    document: doc,
    window: win,
    MutationObserver: MockMutationObserver,
    Image: MockImage,
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    setTimeout: (fn, delay) => {
      if (manualTimers) {
        const entry = { id: nextTimerId++, fn, delay, cancelled: false };
        scheduledTimers.push(entry);
        return entry.id;
      }
      return setTimeout(fn, Math.min(delay || 0, 5));
    },
    clearTimeout: (id) => {
      if (manualTimers) {
        const entry = scheduledTimers.find((t) => t.id === id);
        if (entry) entry.cancelled = true;
        return;
      }
      clearTimeout(id);
    },
    getComputedStyle: (el) => ({
      backgroundColor: el?._computed?.backgroundColor ?? 'rgba(0, 0, 0, 0)',
      paddingLeft: el?._computed?.paddingLeft ?? '0px',
      paddingRight: el?._computed?.paddingRight ?? '0px',
      borderLeftWidth: el?._computed?.borderLeftWidth ?? '0px',
      borderRightWidth: el?._computed?.borderRightWidth ?? '0px',
      overflowX: el?._computed?.overflowX ?? 'visible',
      position: el?._computed?.position ?? 'static',
      visibility: el?._computed?.visibility ?? 'visible',
      display: el?._computed?.display ?? 'flex',
      opacity: el?._computed?.opacity ?? '1',
      flexDirection: el?._computed?.flexDirection ?? 'row',
    }),
    chrome: fakeExt,
    browser: fakeExt,
    IBaixadorBrowser: { getExtApi: () => fakeExt },
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;

  const utilsSrc = fs.readFileSync(path.join(rootDir, 'shared/media-utils.js'), 'utf8');
  const captureSrc = fs.readFileSync(path.join(rootDir, 'content/x-post-capture.js'), 'utf8');
  vm.runInNewContext(utilsSrc, ctx, { filename: 'shared/media-utils.js' });
  vm.runInNewContext(captureSrc, ctx, { filename: 'content/x-post-capture.js' });

  return {
    ctx,
    X: ctx.IBaixadorXCapture,
    doc,
    win,
    body,
    main,
    observers,
    drawCalls,
    watermarkCalls,
    get strokeCalls() {
      return strokeCalls;
    },
    canvases,
    flushTimers() {
      const pending = scheduledTimers.splice(0, scheduledTimers.length);
      for (const entry of pending) {
        if (!entry.cancelled) entry.fn();
      }
    },
  };
}

function makeButton(attrs = {}) {
  return createMockElement('button', { type: 'button', ...attrs });
}

function makeRoleButton(attrs = {}) {
  return createMockElement('div', { role: 'button', ...attrs });
}

test('resolveCaptureScale matches viewport width including scrollbar without inflating scale', () => {
  const { X } = createHarness();
  assert.equal(X.resolveCaptureScale(1920, 1280, 1265, 1.5), 1.5);
  assert.equal(X.resolveCaptureScale(1920, 1280, 1280, 1.5), 1.5);
  assert.equal(X.resolveCaptureScale(1898, 1280, 1265, 1.5), 1898 / 1265);
  assert.equal(X.resolveCaptureScale(1280, 1280, 1265, 2), 1);
});

test('captureArticleElement avoids left-edge clipping on zero-padding focal article with scrollbar', async () => {
  const h = createHarness({
    innerWidth: 1280,
    clientWidth: 1265,
    innerHeight: 800,
    clientHeight: 800,
    dpr: 1.5,
    shotWidth: 1920,
    shotHeight: 1200,
    bodyBg: 'rgb(255, 255, 255)',
  });

  const col = createMockElement('div', {}, {
    rect: { left: 264, top: 0, width: 598, height: 1000 },
    computed: { backgroundColor: 'rgba(0, 0, 0, 0)', borderLeftWidth: '1px', borderRightWidth: '1px' },
  });
  const article = createMockElement('article', { role: 'article' }, {
    rect: { left: 280, top: 128, width: 566, height: 400 },
    computed: { paddingLeft: '0px', paddingRight: '0px' },
  });
  const link = createMockElement('a', { href: '/danuzioneto/status/2139110890527985979' });
  article.appendChild(link);
  col.appendChild(article);
  h.main.appendChild(col);

  const rec = await h.X.captureArticleElement(article);
  assert.equal(h.drawCalls.length, 1);
  const call = h.drawCalls[0];
  assert.equal(call.sx, Math.floor((280 - 3) * 1.5));
  assert.ok(call.sx <= 420, `expected srcX <= 420, got ${call.sx}`);
  assert.equal(call.dw, Math.round((call.sw / 1.5) * 1.5));
  assert.equal(rec.width, 566 + 6 + 20);
});

test('captureArticleElement keeps zero bleed on padded timeline article', async () => {
  const h = createHarness({
    innerWidth: 1280,
    clientWidth: 1265,
    innerHeight: 800,
    clientHeight: 800,
    dpr: 1.5,
    shotWidth: 1920,
    shotHeight: 1200,
    bodyBg: 'rgb(255, 255, 255)',
  });

  const col = createMockElement('div', {}, {
    rect: { left: 248, top: 0, width: 630, height: 1000 },
    computed: { backgroundColor: 'rgba(0, 0, 0, 0)', borderLeftWidth: '1px', borderRightWidth: '1px' },
  });
  const article = createMockElement('article', { role: 'article' }, {
    rect: { left: 264, top: 128, width: 598, height: 400 },
    computed: { paddingLeft: '16px', paddingRight: '16px' },
  });
  article.appendChild(createMockElement('a', { href: '/danuzioneto/status/2139110890527985979' }));
  col.appendChild(article);
  h.main.appendChild(col);

  const rec = await h.X.captureArticleElement(article);
  assert.equal(h.drawCalls.length, 1);
  const call = h.drawCalls[0];
  assert.equal(call.sx, Math.floor(264 * 1.5));
  assert.equal(call.sx, 396);
  assert.equal(rec.width, 598 + 20);
});

test('captureArticleElement clamps negative left edge cleanly without stretching destination', async () => {
  const h = createHarness({
    innerWidth: 500,
    clientWidth: 485,
    innerHeight: 800,
    clientHeight: 800,
    dpr: 1.5,
    shotWidth: 750,
    shotHeight: 1200,
  });

  const article = createMockElement('article', { role: 'article' }, {
    rect: { left: -20, top: 128, width: 566, height: 400 },
    computed: { paddingLeft: '16px', paddingRight: '16px' },
  });
  article.appendChild(createMockElement('a', { href: '/danuzioneto/status/2139110890527985979' }));
  h.main.appendChild(article);

  await h.X.captureArticleElement(article);
  assert.equal(h.drawCalls.length, 1);
  const call = h.drawCalls[0];
  assert.equal(call.sx, 0);
  assert.ok(call.dx > 10 * 1.5, `expected destX > pad*dpr, got ${call.dx}`);
  assert.equal(call.dx, Math.round((10 + 20) * 1.5));
  assert.equal(call.dw, Math.round((call.sw / 1.5) * 1.5));
});

test('findActionRow & injectCaptureButtons target focal status [role="group"] and skip inline reply composer', () => {
  const h = createHarness();

  const article = createMockElement('article', { role: 'article' });
  const actionGroup = createMockElement('div', { role: 'group' });
  actionGroup.append(
    makeRoleButton({ 'data-testid': 'reply', 'aria-label': 'Responder' }),
    makeRoleButton({ 'data-testid': 'retweet', 'aria-label': 'Repostar' }),
    makeRoleButton({ 'data-testid': 'like', 'aria-label': 'Curtir' }),
    makeRoleButton({ 'data-testid': 'bookmark', 'aria-label': 'Itens salvos' }),
    makeRoleButton({ 'aria-label': 'Compartilhar' })
  );

  const inlineForm = createMockElement('form');
  const composerToolbar = createMockElement('div', { 'data-testid': 'toolBar' });
  const composerGroup = createMockElement('div', { role: 'group' });
  composerGroup.append(
    makeButton({ 'data-testid': 'mediaBtn', 'aria-label': 'Mídia' }),
    makeButton({ 'data-testid': 'gifBtn', 'aria-label': 'GIF' }),
    makeButton({ 'data-testid': 'pollBtn', 'aria-label': 'Enquete' }),
    makeButton({ 'data-testid': 'tweetButtonInline', 'aria-label': 'Responder' })
  );
  composerToolbar.appendChild(composerGroup);
  inlineForm.appendChild(composerToolbar);

  article.append(actionGroup, inlineForm);
  h.main.appendChild(article);

  const found = h.X.findActionRow(article);
  assert.equal(found?.row, actionGroup);

  h.X.injectCaptureButtons();
  assert.equal(actionGroup.querySelectorAll('[data-ibx-capture-btn="1"]').length, 1);
  assert.equal(composerGroup.querySelectorAll('[data-ibx-capture-btn="1"]').length, 0);
});

test('findActionRow supports locale-independent data-testid buttons inside [role="group"]', () => {
  const h = createHarness();

  const article = createMockElement('article', { 'data-testid': 'tweet' });
  const actionGroup = createMockElement('div', { role: 'group' });
  actionGroup.append(
    makeRoleButton({ 'data-testid': 'reply', 'aria-label': '返信' }),
    makeRoleButton({ 'data-testid': 'retweet', 'aria-label': 'リポスト' }),
    makeRoleButton({ 'data-testid': 'like', 'aria-label': 'いいね' }),
    makeRoleButton({ 'data-testid': 'bookmark', 'aria-label': 'ブックマーク' })
  );
  article.appendChild(actionGroup);
  h.main.appendChild(article);

  const found = h.X.findActionRow(article);
  assert.equal(found?.row, actionGroup);

  h.X.injectCaptureButtons();
  assert.equal(actionGroup.querySelectorAll('[data-ibx-capture-btn="1"]').length, 1);
});

test('injectCaptureButtons works on timeline tweets without [role="group"] via data-engagement-action', () => {
  const h = createHarness();

  const article = createMockElement('article', { role: 'article' });
  const row = createMockElement('div');
  row.append(
    makeButton({ 'data-engagement-action': 'reply' }),
    makeButton({ 'data-engagement-action': 'retweet' }),
    makeButton({ 'data-engagement-action': 'like' }),
    makeButton({ 'data-engagement-action': 'bookmark' }),
    makeButton({ 'data-engagement-action': 'share' })
  );
  let wrap = row;
  for (let i = 0; i < 2; i++) {
    const outer = createMockElement('div');
    outer.appendChild(wrap);
    wrap = outer;
  }
  article.appendChild(wrap);
  h.main.appendChild(article);

  h.X.injectCaptureButtons();
  assert.equal(row.querySelectorAll('[data-ibx-capture-btn="1"]').length, 1);
});

test('injectCaptureButtons re-injects after React detaches button despite stale attached attribute', () => {
  const h = createHarness();

  const article = createMockElement('article', { role: 'article' });
  const actionGroup = createMockElement('div', { role: 'group' });
  actionGroup.append(
    makeRoleButton({ 'data-testid': 'reply' }),
    makeRoleButton({ 'data-testid': 'retweet' }),
    makeRoleButton({ 'data-testid': 'like' }),
    makeRoleButton({ 'data-testid': 'bookmark' })
  );
  article.appendChild(actionGroup);
  h.main.appendChild(article);

  h.X.injectCaptureButtons();
  const firstBtn = actionGroup.querySelector('[data-ibx-capture-btn="1"]');
  assert.ok(firstBtn);
  assert.equal(article.getAttribute('data-ibx-capture-attached'), '1');

  // Simulate React hydration stripping the injected button while leaving data-ibx-capture-attached="1"
  firstBtn.remove();
  assert.equal(actionGroup.querySelector('[data-ibx-capture-btn="1"]'), null);

  h.X.injectCaptureButtons();
  assert.equal(actionGroup.querySelectorAll('[data-ibx-capture-btn="1"]').length, 1);
});

test('background-opened tab scans and injects capture button after visibilitychange', async () => {
  const h = createHarness({ hidden: true, manualTimers: true });
  await Promise.resolve();
  await Promise.resolve();

  const article = createMockElement('article', { role: 'article' });
  const actionGroup = createMockElement('div', { role: 'group' });
  actionGroup.append(
    makeRoleButton({ 'data-testid': 'reply' }),
    makeRoleButton({ 'data-testid': 'retweet' }),
    makeRoleButton({ 'data-testid': 'like' }),
    makeRoleButton({ 'data-testid': 'bookmark' })
  );
  article.appendChild(actionGroup);
  h.main.appendChild(article);

  assert.equal(h.observers.length, 1);
  h.observers[0].cb([{ type: 'childList', addedNodes: [article], removedNodes: [] }]);
  h.flushTimers();
  assert.equal(actionGroup.querySelector('[data-ibx-capture-btn="1"]'), null);

  h.doc.hidden = false;
  h.doc.dispatchEvent('visibilitychange');
  h.flushTimers();
  assert.equal(actionGroup.querySelectorAll('[data-ibx-capture-btn="1"]').length, 1);
});

test('outer article still receives capture button when nested quoted article already has one', () => {
  const h = createHarness();

  const outerArticle = createMockElement('article', { role: 'article' });
  const quotedArticle = createMockElement('article', { role: 'article' });
  const quotedGroup = createMockElement('div', { role: 'group' });
  const existingBtn = makeButton({ 'data-ibx-capture-btn': '1' });
  quotedGroup.append(
    makeRoleButton({ 'data-testid': 'reply' }),
    makeRoleButton({ 'data-testid': 'retweet' }),
    makeRoleButton({ 'data-testid': 'like' }),
    existingBtn
  );
  quotedArticle.appendChild(quotedGroup);

  const outerGroup = createMockElement('div', { role: 'group' });
  outerGroup.append(
    makeRoleButton({ 'data-testid': 'reply' }),
    makeRoleButton({ 'data-testid': 'retweet' }),
    makeRoleButton({ 'data-testid': 'like' }),
    makeRoleButton({ 'data-testid': 'bookmark' })
  );

  outerArticle.append(quotedArticle, outerGroup);
  h.main.appendChild(outerArticle);

  h.X.injectCaptureButtons();
  assert.equal(outerGroup.querySelectorAll('[data-ibx-capture-btn="1"]').length, 1);
  assert.equal(quotedGroup.querySelectorAll('[data-ibx-capture-btn="1"]').length, 1);
});

test('capturePostById("") picks focal status post matching location.pathname over earlier parent post', async () => {
  const h = createHarness({
    href: 'https://x.com/danuzioneto/status/2139110890527985979',
    pathname: '/danuzioneto/status/2139110890527985979',
    innerWidth: 1280,
    clientWidth: 1280,
    innerHeight: 800,
    clientHeight: 800,
    dpr: 1,
    shotWidth: 1280,
    shotHeight: 800,
  });

  const parentArticle = createMockElement('article', { role: 'article' }, {
    rect: { left: 264, top: 0, width: 598, height: 180 },
    computed: { paddingLeft: '16px', paddingRight: '16px' },
  });
  parentArticle.appendChild(createMockElement('a', { href: '/someone/status/1111111111111111111' }));

  const focalArticle = createMockElement('article', { role: 'article' }, {
    rect: { left: 280, top: 200, width: 566, height: 320 },
    computed: { paddingLeft: '0px', paddingRight: '0px' },
  });
  focalArticle.appendChild(createMockElement('a', { href: '/danuzioneto/status/2139110890527985979' }));

  h.main.append(parentArticle, focalArticle);

  const rec = await h.X.capturePostById('');
  assert.equal(rec.postId, '2139110890527985979');
  assert.equal(rec.author, 'danuzioneto');
});

test('captureArticleElement draws subtle iBaixador footer watermark by default on light theme', async () => {
  const h = createHarness({
    innerWidth: 1280,
    clientWidth: 1280,
    innerHeight: 800,
    clientHeight: 800,
    dpr: 1,
    shotWidth: 1280,
    shotHeight: 800,
    bodyBg: 'rgb(255, 255, 255)',
  });

  const article = createMockElement('article', { role: 'article' }, {
    rect: { left: 264, top: 128, width: 598, height: 400 },
    computed: { paddingLeft: '16px', paddingRight: '16px' },
  });
  article.appendChild(createMockElement('a', { href: '/danuzioneto/status/2139110890527985979' }));
  h.main.appendChild(article);

  const rec = await h.X.captureArticleElement(article);
  assert.equal(rec.height, 400 + 20 + 22);
  assert.equal(h.watermarkCalls.length, 1);
  assert.equal(h.watermarkCalls[0].text, 'iBaixador');
  assert.equal(h.watermarkCalls[0].fillStyle, 'rgba(15, 20, 25, 0.42)');
  assert.ok(h.strokeCalls >= 1);
  assert.ok(h.watermarkCalls[0].y > 410 && h.watermarkCalls[0].y < 432, `expected watermark y inside footer, got ${h.watermarkCalls[0].y}`);
});

test('captureArticleElement adapts watermark contrast for dim and dark themes', async () => {
  for (const bodyBg of ['rgb(21, 32, 43)', '#000000']) {
    const h = createHarness({
      innerWidth: 1280,
      clientWidth: 1280,
      innerHeight: 800,
      clientHeight: 800,
      dpr: 1,
      shotWidth: 1280,
      shotHeight: 800,
      bodyBg,
    });

    const article = createMockElement('article', { role: 'article' }, {
      rect: { left: 264, top: 128, width: 598, height: 400 },
      computed: { paddingLeft: '16px', paddingRight: '16px' },
    });
    article.appendChild(createMockElement('a', { href: '/danuzioneto/status/2139110890527985979' }));
    h.main.appendChild(article);

    const rec = await h.X.captureArticleElement(article);
    assert.equal(rec.height, 400 + 20 + 22);
    assert.equal(h.watermarkCalls.length, 1);
    assert.equal(h.watermarkCalls[0].fillStyle, 'rgba(231, 233, 234, 0.42)');
  }
});

test('captureArticleElement omits watermark when disabled via API or storage setting', async () => {
  const h1 = createHarness({
    innerWidth: 1280,
    clientWidth: 1280,
    innerHeight: 800,
    clientHeight: 800,
    dpr: 1,
    shotWidth: 1280,
    shotHeight: 800,
  });
  h1.X.setWatermarkEnabled(false);
  const article1 = createMockElement('article', { role: 'article' }, {
    rect: { left: 264, top: 128, width: 598, height: 400 },
    computed: { paddingLeft: '16px', paddingRight: '16px' },
  });
  article1.appendChild(createMockElement('a', { href: '/danuzioneto/status/2139110890527985979' }));
  h1.main.appendChild(article1);
  const rec1 = await h1.X.captureArticleElement(article1);
  assert.equal(rec1.height, 400 + 20);
  assert.equal(h1.watermarkCalls.length, 0);
  assert.equal(h1.strokeCalls, 0);

  const h2 = createHarness({
    innerWidth: 1280,
    clientWidth: 1280,
    innerHeight: 800,
    clientHeight: 800,
    dpr: 1,
    shotWidth: 1280,
    shotHeight: 800,
    storage: { xCaptureWatermark: false },
  });
  await Promise.resolve();
  await Promise.resolve();
  const article2 = createMockElement('article', { role: 'article' }, {
    rect: { left: 264, top: 128, width: 598, height: 400 },
    computed: { paddingLeft: '16px', paddingRight: '16px' },
  });
  article2.appendChild(createMockElement('a', { href: '/danuzioneto/status/2139110890527985979' }));
  h2.main.appendChild(article2);
  const rec2 = await h2.X.captureArticleElement(article2);
  assert.equal(rec2.height, 400 + 20);
  assert.equal(h2.watermarkCalls.length, 0);
  assert.equal(h2.strokeCalls, 0);
});
