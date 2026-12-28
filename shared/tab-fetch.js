import './media-utils.js';

export function uint8ToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x4000;
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(b64) {
  if (!b64) return new ArrayBuffer(0);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out.buffer;
}

function extractRangeHeader(headers) {
  if (!headers) return '';
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get('Range') || headers.get('range') || '';
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (Array.isArray(entry) && String(entry[0] || '').toLowerCase() === 'range') {
        return String(entry[1] || '');
      }
    }
    return '';
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'range') return String(v || '');
    }
  }
  return '';
}

function buildPlainHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (Array.isArray(entry) && entry[0]) out[entry[0]] = String(entry[1] || '');
    }
    return out;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  return out;
}

function isAbortErr(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 20));
}

function buildResponseFromTabResult(resp, fallbackUrl, wantBinary, { allowPrivateNetwork = false } = {}) {
  const status = Number(resp?.status) || (resp?.ok ? 200 : 0);
  const ok = Boolean(resp?.ok) || (status >= 200 && status < 300);
  const statusText = resp?.error || (ok ? 'OK' : status ? `HTTP ${status}` : 'Error');
  let url = resp?.url || fallbackUrl;
  if (resp?.url && !allowPrivateNetwork) {
    assertSafeMediaFetchUrl(resp.url, { allowPrivateNetwork: false });
  }

  const hdrMap = new Map();
  if (resp?.headers && typeof resp.headers === 'object') {
    for (const [k, v] of Object.entries(resp.headers)) {
      if (v !== undefined && v !== null && String(v) !== '') {
        hdrMap.set(String(k).toLowerCase(), String(v));
      }
    }
  }

  return {
    ok,
    status,
    statusText,
    url,
    headers: {
      get: (name) => hdrMap.get(String(name || '').toLowerCase()) || null,
    },
    text: async () => {
      if (typeof resp?.text === 'string') return resp.text;
      if (resp?.base64) {
        const buf = base64ToArrayBuffer(resp.base64);
        return new TextDecoder().decode(new Uint8Array(buf));
      }
      return '';
    },
    arrayBuffer: async () => {
      if (resp?.base64) return base64ToArrayBuffer(resp.base64);
      if (typeof resp?.text === 'string') {
        const u8 = new TextEncoder().encode(resp.text);
        return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      }
      return new ArrayBuffer(0);
    },
  };
}

export function isLocalLoopbackUrl(url) {
  try {
    const h = new URL(String(url || '')).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h.endsWith('.localhost') || h === '::1';
  } catch {
    return false;
  }
}

const LOOPBACK_REBIND_DOMAINS = [
  'nip.io',
  'sslip.io',
  'localtest.me',
  'lvh.me',
  'vcap.me',
  'traefik.me',
];

function parseIpv6WordsFallback(v6Raw) {
  let v6 = String(v6Raw || '').trim().toLowerCase().split('%')[0];
  if (!v6) return null;
  const lastColon = v6.lastIndexOf(':');
  let tailWords = [];
  if (lastColon >= 0 && v6.slice(lastColon + 1).includes('.')) {
    const octs = v6.slice(lastColon + 1).split('.');
    if (octs.length !== 4 || !octs.every((p) => /^\d+$/.test(p))) return null;
    const nums = octs.map((p) => parseInt(p, 10));
    if (nums.some((n) => n < 0 || n > 255)) return null;
    tailWords = [(nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3]];
    v6 = v6.slice(0, lastColon);
    if (v6 === '' || v6 === ':') v6 = '::';
  }
  const halves = v6.split('::');
  if (halves.length > 2) return null;
  const leftParts = halves[0] ? halves[0].split(':').filter((p) => p.length > 0) : [];
  const rightParts = halves.length === 2 && halves[1] ? halves[1].split(':').filter((p) => p.length > 0) : [];
  const parseW = (s) => (/^[0-9a-f]{1,4}$/i.test(s) ? parseInt(s, 16) : NaN);
  const left = leftParts.map(parseW);
  const right = rightParts.map(parseW);
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return null;
  const total = left.length + right.length + tailWords.length;
  if (halves.length === 1) return total === 8 ? Uint16Array.from([...left, ...tailWords]) : null;
  if (total > 8) return null;
  return Uint16Array.from([...left, ...new Array(8 - total).fill(0), ...right, ...tailWords]);
}

function isPrivateOrLoopbackHostFallback(hostInput) {
  const U = globalThis.IBaixadorUtils;
  if (U && typeof U.isPrivateOrLoopbackHost === 'function') {
    return U.isPrivateOrLoopbackHost(hostInput);
  }
  let h = String(hostInput || '').trim().toLowerCase();
  if (!h) return true;
  if (h.startsWith('[')) {
    const closeIdx = h.indexOf(']');
    h = closeIdx > 0 ? h.slice(1, closeIdx) : h.slice(1);
  } else {
    const firstColon = h.indexOf(':');
    if (firstColon > 0 && h.indexOf(':', firstColon + 1) === -1 && /:\d+$/.test(h)) {
      h = h.slice(0, firstColon);
    }
  }
  h = h.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'home.arpa' ||
    h.endsWith('.home.arpa') ||
    h.endsWith('.lan') ||
    h === 'ip6-localhost' ||
    h === 'ip6-loopback' ||
    LOOPBACK_REBIND_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`))
  ) {
    return true;
  }
  if (h.includes(':')) {
    const w = parseIpv6WordsFallback(h);
    if (!w) return true;
    const z05 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0;
    const z04 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
    if (z05 && w[6] === 0 && (w[7] === 0 || w[7] === 1)) return true;
    const checkV4 = (hi, lo) =>
      isPrivateOrLoopbackHostFallback(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    if (z05) return checkV4(w[6], w[7]);
    if (z04 && w[5] === 0xffff) return checkV4(w[6], w[7]);
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) return checkV4(w[6], w[7]);
    if (w[0] === 0x0064 && w[1] === 0xff9b) {
      if (w[2] === 0x0001) return true;
      if (w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) return checkV4(w[6], w[7]);
    }
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;
    if (w[0] === 0x2002) return checkV4(w[1], w[2]);
    if (w[0] === 0x2001 && (w[1] === 0x0000 || w[1] === 0x0db8)) return true;
    if ((w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0 || (w[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  if (!h.includes('.') || /^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  const parts = h.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
    const [a, b, c, d] = parts.map(Number);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  return false;
}

export function assertSafeMediaFetchUrl(urlStr, { allowPrivateNetwork = false } = {}) {
  const raw = String(urlStr || '').trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    const err = new Error('URL de mídia inválida.');
    err.isSecurityError = true;
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error(`Protocolo não permitido para busca de mídia: ${parsed.protocol}`);
    err.isSecurityError = true;
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('URL com credenciais embutidas bloqueada por segurança.');
    err.isSecurityError = true;
    throw err;
  }
  if (!allowPrivateNetwork && isPrivateOrLoopbackHostFallback(parsed.hostname)) {
    const err = new Error(`Acesso a endereço local/privado bloqueado por segurança (${parsed.hostname}).`);
    err.isSecurityError = true;
    throw err;
  }
  return parsed.href;
}

export async function readBytesWithLimit(res, maxBytes) {
  const limit = Math.max(1, Number(maxBytes) || 15 * 1024 * 1024);
  const contentLen = Number(res?.headers?.get?.('content-length') || 0);
  if (contentLen > limit) {
    res?.body?.cancel?.().catch(() => {});
    throw new Error(`Resposta excede o limite permitido (${Math.round(limit / (1024 * 1024))} MB).`);
  }
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          throw new Error(`Resposta excede o limite permitido (${Math.round(limit / (1024 * 1024))} MB).`);
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > limit) {
    throw new Error(`Resposta excede o limite permitido (${Math.round(limit / (1024 * 1024))} MB).`);
  }
  return new Uint8Array(buf);
}

export async function readTextWithLimit(res, maxBytes = 512 * 1024) {
  if (res?.body && typeof res.body.getReader === 'function') {
    const bytes = await readBytesWithLimit(res, maxBytes);
    return new TextDecoder('utf-8').decode(bytes);
  }
  const text = await res.text();
  if (text.length > maxBytes) {
    throw new Error(`Texto excede o limite permitido (${Math.round(maxBytes / 1024)} KB).`);
  }
  return text;
}

export async function safeMediaFetch(
  url,
  init = {},
  { allowPrivateNetwork = false, maxRedirects = 5, fetchImpl = fetch } = {}
) {
  let currentUrl = assertSafeMediaFetchUrl(url, { allowPrivateNetwork });
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const effectiveInit = { ...init, redirect: init?.redirect || 'follow' };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await doFetch(currentUrl, effectiveInit);

    if (res && res.type === 'opaqueredirect') {
      res.body?.cancel?.().catch(() => {});
      throw new Error('Redirecionamento opaco não suportado neste modo de requisição.');
    }

    if (res && res.url) {
      try {
        assertSafeMediaFetchUrl(res.url, { allowPrivateNetwork });
      } catch (err) {
        res.body?.cancel?.().catch(() => {});
        throw err;
      }
    }

    if (res && res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location') || '';
      if (!loc) return res;
      if (hop >= maxRedirects) {
        res.body?.cancel?.().catch(() => {});
        throw new Error('Limite de redirecionamentos excedido.');
      }
      const nextUrl = new URL(loc, currentUrl).href;
      const safeNext = assertSafeMediaFetchUrl(nextUrl, { allowPrivateNetwork });
      // Strip sensitive headers on cross-origin redirect
      try {
        if (new URL(safeNext).origin !== new URL(currentUrl).origin && effectiveInit.headers) {
          const cleaned = buildPlainHeaders(effectiveInit.headers);
          for (const k of Object.keys(cleaned)) {
            if (/^(authorization|cookie|proxy-authorization)$/i.test(k)) delete cleaned[k];
          }
          effectiveInit.headers = cleaned;
        }
      } catch { /* ignore */ }
      currentUrl = safeNext;
      res.body?.cancel?.().catch(() => {});
      continue;
    }

    return res;
  }

  throw new Error('Limite de redirecionamentos excedido.');
}

export function createTabFallbackFetch({
  fetchDirect,
  sendTabFetch,
  initialPreferTab = false,
  allowPrivateNetwork = false,
} = {}) {
  const rawDirect = typeof fetchDirect === 'function' ? fetchDirect : (...args) => fetch(...args);
  const doDirect = (u, opts) => safeMediaFetch(u, opts, { allowPrivateNetwork, fetchImpl: rawDirect });
  let preferTab = Boolean(initialPreferTab);

  const wrappedFetch = async (url, init = {}) => {
    const urlStr = assertSafeMediaFetchUrl(url, { allowPrivateNetwork });
    const wantBinary =
      init.responseType === 'arraybuffer' ||
      (init.responseType !== 'text' && !/\.m3u8(?:[?#]|$)/i.test(urlStr));
    const range = extractRangeHeader(init.headers);
    const signal = init.signal;

    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const callTab = async () => {
      const resp = await sendTabFetch({
        url: urlStr,
        responseType: wantBinary ? 'arraybuffer' : 'text',
        range,
      });
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return resp;
    };

    if (!preferTab) {
      let res;
      try {
        const directInit = { ...init };
        delete directInit.responseType;
        res = await doDirect(urlStr, directInit);
      } catch (err) {
        if (isAbortErr(err) || err?.isSecurityError || typeof sendTabFetch !== 'function') throw err;
        preferTab = true;
        const resp = await callTab();
        if (resp?.tabGone) {
          preferTab = false;
          throw err;
        }
        return buildResponseFromTabResult(resp, urlStr, wantBinary, { allowPrivateNetwork });
      }

      if ((res.status === 401 || res.status === 403) && typeof sendTabFetch === 'function') {
        preferTab = true;
        const resp = await callTab();
        if (resp?.tabGone) {
          preferTab = false;
          return res;
        }
        return buildResponseFromTabResult(resp, urlStr, wantBinary, { allowPrivateNetwork });
      }

      return res;
    }

    if (typeof sendTabFetch !== 'function') {
      const directInit = { ...init };
      delete directInit.responseType;
      return await doDirect(urlStr, directInit);
    }

    const resp = await callTab();
    if (resp?.tabGone) {
      preferTab = false;
      const directInit = { ...init };
      delete directInit.responseType;
      return await doDirect(urlStr, directInit);
    }
    return buildResponseFromTabResult(resp, urlStr, wantBinary, { allowPrivateNetwork });
  };

  wrappedFetch.isUsingTabProxy = () => preferTab;
  wrappedFetch.setPreferTab = (v) => {
    preferTab = Boolean(v);
  };
  return wrappedFetch;
}

export function createTabProxyHlsLoaderClass({
  BaseLoader,
  tabId,
  sendTabFetch,
  ensureHostReferer,
  proxyState = { useTabProxy: false },
  fetchDirect,
  allowPrivateNetwork = false,
} = {}) {
  const doDirect =
    typeof fetchDirect === 'function'
      ? fetchDirect
      : (u, opts) => safeMediaFetch(u, opts, { allowPrivateNetwork });
  const canUseTab = Boolean(tabId > 0 && typeof sendTabFetch === 'function');

  return class TabProxyHlsLoader extends BaseLoader {
    constructor(config) {
      super(config);
      this._abortCtrl = null;
      this._timeoutId = null;
      this._timedOut = false;
    }

    _clearTimer() {
      if (this._timeoutId) {
        clearTimeout(this._timeoutId);
        this._timeoutId = null;
      }
    }

    abort() {
      this._clearTimer();
      this.stats.aborted = true;
      if (this._abortCtrl) {
        try {
          this._abortCtrl.abort();
        } catch {
          // ignore
        }
        this._abortCtrl = null;
      }
      if (this.callbacks?.onAbort) {
        this.callbacks.onAbort(this.stats, this.context, null);
      }
    }

    destroy() {
      this._clearTimer();
      this.stats.aborted = true;
      if (this._abortCtrl) {
        try {
          this._abortCtrl.abort();
        } catch {
          // ignore
        }
        this._abortCtrl = null;
      }
      this.callbacks = null;
      this.context = null;
      this.config = null;
    }

    load(context, config, callbacks) {
      this.context = context;
      this.config = config;
      this.callbacks = callbacks;
      this._timedOut = false;
      this.stats.loading.start = performance.now();
      this.stats.loading.first = 0;
      this.stats.loading.end = 0;
      this.stats.loaded = 0;
      this.stats.total = 0;
      this.stats.aborted = false;

      const wantBinary = context.responseType === 'arraybuffer';
      const range = context.rangeEnd ? `bytes=${context.rangeStart || 0}-${context.rangeEnd - 1}` : '';
      const timeoutMs = Number(config?.loadPolicy?.maxLoadTimeMs) || 15000;
      const virtualText = proxyState?.virtualManifests?.get(context.url);
      if (typeof virtualText === 'string') {
        Promise.resolve().then(() => {
          if (this.stats.aborted || !this.callbacks) return;
          const now = performance.now();
          if (!this.stats.loading.first) {
            this.stats.loading.first = Math.max(now, this.stats.loading.start);
          }
          this.stats.loading.end = Math.max(now, this.stats.loading.first);
          const byteLen = virtualText.length;
          this.stats.loaded = byteLen;
          this.stats.total = byteLen;
          this.stats.bwEstimate = (8000 * byteLen) / Math.max(1, this.stats.loading.end - this.stats.loading.first);
          this.callbacks.onSuccess(
            { url: context.url, data: virtualText, code: 200 },
            this.stats,
            context,
            { status: 200, url: context.url, getResponseHeader: () => null }
          );
        });
        return;
      }
      const abortCtrl = new AbortController();
      this._abortCtrl = abortCtrl;

      this._timeoutId = setTimeout(() => {
        if (this.stats.aborted || !this.callbacks) return;
        this._timedOut = true;
        this.stats.aborted = true;
        try {
          abortCtrl.abort();
        } catch {
          // ignore
        }
        const cb = this.callbacks;
        if (cb?.onTimeout) cb.onTimeout(this.stats, context, null);
      }, timeoutMs);

      const finishSuccess = (url, data, code, networkDetails) => {
        if (this.stats.aborted || this._timedOut || !this.callbacks) return;
        this._clearTimer();
        const now = performance.now();
        if (!this.stats.loading.first) {
          this.stats.loading.first = Math.max(now, this.stats.loading.start);
        }
        this.stats.loading.end = Math.max(now, this.stats.loading.first);
        const byteLen = wantBinary ? (data?.byteLength || 0) : (data?.length || 0);
        this.stats.loaded = byteLen;
        this.stats.total = byteLen;
        const elapsedMs = Math.max(1, this.stats.loading.end - this.stats.loading.first);
        this.stats.bwEstimate = (8000 * byteLen) / elapsedMs;
        if (this.callbacks.onProgress) {
          this.callbacks.onProgress(this.stats, context, data, networkDetails);
        }
        if (this.stats.aborted || !this.callbacks) return;
        this.callbacks.onSuccess({ url, data, code }, this.stats, context, networkDetails);
      };

      const finishError = (code, text, networkDetails) => {
        if (this.stats.aborted || this._timedOut || !this.callbacks) return;
        this._clearTimer();
        this.callbacks.onError({ code, text }, context, networkDetails, this.stats);
      };

      const runViaTabProxy = async () => {
        const resp = await sendTabFetch({
          url: context.url,
          responseType: wantBinary ? 'arraybuffer' : 'text',
          range,
          timeoutMs,
        });
        if (this.stats.aborted || this._timedOut || !this.callbacks) return;
        if (resp?.ok) {
          let respUrl = resp.url || context.url;
          if (resp.url && !allowPrivateNetwork) {
            try {
              respUrl = assertSafeMediaFetchUrl(resp.url, { allowPrivateNetwork: false });
            } catch (secErr) {
              finishError(0, String(secErr?.message || secErr), null);
              return;
            }
          }
          const respHdrMap = new Map();
          if (resp.headers && typeof resp.headers === 'object') {
            for (const [k, v] of Object.entries(resp.headers)) {
              if (v !== undefined && v !== null && String(v) !== '') {
                respHdrMap.set(String(k).toLowerCase(), String(v));
              }
            }
          }
          const data = wantBinary ? base64ToArrayBuffer(resp.base64 || '') : (resp.text || '');
          const status = Number(resp.status) || 200;
          finishSuccess(respUrl, data, status, {
            status,
            url: respUrl,
            getResponseHeader: (name) => respHdrMap.get(String(name || '').toLowerCase()) || null,
          });
        } else {
          finishError(
            Number(resp?.status) || 0,
            resp?.error || 'Falha ao carregar via aba de origem',
            null
          );
        }
      };

      const run = async () => {
        try {
          assertSafeMediaFetchUrl(context.url, { allowPrivateNetwork });
        } catch (err) {
          finishError(0, String(err?.message || err), null);
          return;
        }
        if (!proxyState.useTabProxy) {
          try {
            if (typeof ensureHostReferer === 'function') {
              await ensureHostReferer(context.url);
            }
            if (this.stats.aborted || this._timedOut || !this.callbacks) return;
            const headers = buildPlainHeaders(context.headers);
            if (range) headers.Range = range;
            const res = await doDirect(context.url, {
              signal: abortCtrl.signal,
              headers,
              cache: 'no-store',
            });
            if (this.stats.aborted || this._timedOut || !this.callbacks) return;
            if ((res.status === 401 || res.status === 403) && canUseTab) {
              proxyState.useTabProxy = true;
              await runViaTabProxy();
              return;
            }
            if (res.ok) {
              this.stats.loading.first = Math.max(performance.now(), this.stats.loading.start);
              const data = wantBinary
                ? (await readBytesWithLimit(res, 32 * 1024 * 1024)).buffer
                : await readTextWithLimit(res, 4 * 1024 * 1024);
              if (this.stats.aborted || this._timedOut || !this.callbacks) return;
              finishSuccess(res.url || context.url, data, res.status, res);
              return;
            }
            finishError(res.status, res.statusText || `HTTP ${res.status}`, res);
            return;
          } catch (err) {
            if (this.stats.aborted || this._timedOut || isAbortErr(err) || !this.callbacks) return;
            if (err?.isSecurityError) {
              finishError(0, String(err?.message || err), null);
              return;
            }
            if (canUseTab) {
              proxyState.useTabProxy = true;
              try {
                await runViaTabProxy();
              } catch (proxyErr) {
                if (this.stats.aborted || this._timedOut || isAbortErr(proxyErr) || !this.callbacks) return;
                finishError(0, String(proxyErr?.message || proxyErr), null);
              }
              return;
            }
            finishError(0, String(err?.message || err), null);
            return;
          }
        }

        try {
          await runViaTabProxy();
        } catch (err) {
          if (this.stats.aborted || this._timedOut || isAbortErr(err) || !this.callbacks) return;
          finishError(0, String(err?.message || err), null);
        }
      };

      run();
    }
  };
}

export function classifyMediaPlaylistText(url, m3u8Text) {
  const text = String(m3u8Text || '');
  if (text.includes('#EXT-X-STREAM-INF:')) return 'master';

  const uris = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:') || line.startsWith('#EXT-X-PART:')) {
      const m = line.match(/URI="([^"]+)"/i);
      if (m && m[1]) uris.push(m[1]);
    } else if (!line.startsWith('#')) {
      uris.push(line);
    }
  }

  let audioHits = 0;
  let videoHits = 0;
  for (const uri of uris) {
    const pathPart = uri.split('?')[0];
    if (
      /\.(?:m4a|aac|opus|mp3|weba)$/i.test(pathPart) ||
      /(?:^|[/_.-])(?:audio|aud|ao|mp4a|aac|tracks-a\d+)(?:[/_.-]|$)/i.test(pathPart)
    ) {
      audioHits++;
    }
    if (
      /\.(?:mp4|m4v)$/i.test(pathPart) ||
      /(?:^|[/_.-])(?:video|vid|avc1?|h264|hevc|hvc1|vp9|av01|tracks-v\d+|2160p|1440p|1080p|720p|480p|360p|240p)(?:[/_.-]|$)/i.test(pathPart)
    ) {
      videoHits++;
    }
  }

  if (audioHits > 0 && videoHits === 0) return 'audio';
  if (videoHits > 0) return 'video';

  let pathname = String(url || '').split('?')[0];
  try {
    pathname = new URL(url).pathname;
  } catch {
    // keep raw pathPart
  }
  if (/(?:^|[/_.-])(?:audio|aud|ao|index-a\d+|mp4a|aac|tracks-a\d+)(?:[/_.-]|$)/i.test(pathname)) {
    return 'audio';
  }
  return 'video';
}

export function buildSyntheticMasterPlaylist(videoUrl, audioUrl) {
  const safeAudio = String(audioUrl || '').replace(/"/g, '\\"');
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="ibx-audio",NAME="Audio",DEFAULT=YES,AUTOSELECT=YES,URI="${safeAudio}"`,
    '#EXT-X-STREAM-INF:BANDWIDTH=3000000,AUDIO="ibx-audio"',
    String(videoUrl || ''),
  ].join('\n');
}

export async function resolveLiveStreamFromSubPlaylists(
  candidates,
  fetchFn,
  { allowPrivateNetwork = false, signal } = {}
) {
  const doFetch =
    typeof fetchFn === 'function'
      ? fetchFn
      : (u, init) => safeMediaFetch(u, init, { allowPrivateNetwork });
  const seen = new Set();
  const urls = [];
  for (const item of Array.isArray(candidates) ? candidates : []) {
    const raw = typeof item === 'string' ? item : item?.url;
    if (!raw || typeof raw !== 'string') continue;
    let safeUrl = '';
    try {
      safeUrl = assertSafeMediaFetchUrl(raw, { allowPrivateNetwork });
    } catch {
      continue;
    }
    if (seen.has(safeUrl)) continue;
    seen.add(safeUrl);
    urls.push(safeUrl);
    if (urls.length >= 6) break;
  }
  if (urls.length === 0) return null;

  const results = await Promise.all(
    urls.map(async (url) => {
      try {
        const res = await doFetch(url, { cache: 'no-store', responseType: 'text', signal });
        if (!res?.ok) return null;
        const text = await readTextWithLimit(res, 2 * 1024 * 1024);
        if (!text || !text.includes('#EXTM3U')) return null;
        const finalUrl = res.url || url;
        assertSafeMediaFetchUrl(finalUrl, { allowPrivateNetwork });
        return { url: finalUrl, text, kind: classifyMediaPlaylistText(finalUrl, text) };
      } catch {
        return null;
      }
    })
  );

  let videoHit = null;
  let audioHit = null;
  for (const r of results) {
    if (!r) continue;
    if (r.kind === 'master') {
      return { mode: 'master', masterUrl: r.url, masterText: r.text };
    }
    if (r.kind === 'video' && !videoHit) videoHit = r;
    if (r.kind === 'audio' && !audioHit) audioHit = r;
  }

  if (videoHit && audioHit) {
    return {
      mode: 'synthetic-master',
      videoUrl: videoHit.url,
      audioUrl: audioHit.url,
      masterText: buildSyntheticMasterPlaylist(videoHit.url, audioHit.url),
    };
  }
  if (videoHit) {
    return { mode: 'single', videoUrl: videoHit.url, videoText: videoHit.text };
  }
  return null;
}
