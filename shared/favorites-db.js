import { safeMediaFetch, readBytesWithLimit } from './tab-fetch.js';

const DB_NAME = 'iBaixadorDB';
const DB_VERSION = 1;

const STORE_FAVORITES = 'favorites';
const STORE_DOWNLOADS = 'downloads';
const STORE_HANDLES = 'handles';
const DIR_HANDLE_KEY = 'customRootDir';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  const nextPromise = new Promise((resolve, reject) => {
    let settled = false;
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      settled = true;
      reject(err);
      return;
    }
    req.onupgradeneeded = (ev) => {
      const db = ev.target.result;
      if (!db.objectStoreNames.contains(STORE_FAVORITES)) {
        const favStore = db.createObjectStore(STORE_FAVORITES, { keyPath: 'id' });
        favStore.createIndex('siteKey', 'siteKey', { unique: false });
        favStore.createIndex('kind', 'kind', { unique: false });
        favStore.createIndex('savedAt', 'savedAt', { unique: false });
        favStore.createIndex('collection', 'collection', { unique: false });
        favStore.createIndex('tags', 'tags', { unique: false, multiEntry: true });
      }
      if (!db.objectStoreNames.contains(STORE_DOWNLOADS)) {
        const dlStore = db.createObjectStore(STORE_DOWNLOADS, { keyPath: 'id' });
        dlStore.createIndex('downloadedAt', 'downloadedAt', { unique: false });
        dlStore.createIndex('siteKey', 'siteKey', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        try { db.close(); } catch { /* ignore */ }
        return;
      }
      settled = true;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      if (settled) return;
      settled = true;
      dbPromise = null;
      reject(new Error('Armazenamento local bloqueado por outra instância.'));
    };
  });
  dbPromise = nextPromise;
  nextPromise.catch(() => {
    if (dbPromise === nextPromise) dbPromise = null;
  });
  return dbPromise;
}

function txRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function awaitTx(tx, errMsg = 'Falha na transação do banco de dados.') {
  const p = new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err || tx.error || new Error(errMsg));
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error || new Error(errMsg));
  });
  p.catch(() => {});
  return p;
}

const MAX_INLINE_IMAGE_DATA_URL_LEN = 15 * 1024 * 1024;

function isSafeHttpUrlCheck(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  const U = globalThis.IBaixadorUtils;
  if (U && typeof U.isSafeHttpUrl === 'function') {
    return U.isSafeHttpUrl(urlStr);
  }
  try {
    const u = new URL(urlStr.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || h.endsWith('.localhost')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const SAFE_RASTER_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:;(?:base64|charset=[a-z0-9_-]+))*?,/i;
const FAV_ASCII_CTRL_RE = /[\u0000-\u001f\u007f]/;

function isSafeRasterDataImageCheck(s, maxLen = MAX_INLINE_IMAGE_DATA_URL_LEN) {
  if (!s || s.length > maxLen || FAV_ASCII_CTRL_RE.test(s)) return false;
  const U = globalThis.IBaixadorUtils;
  if (U && typeof U.isSafeRasterImageDataUrl === 'function') {
    return U.isSafeRasterImageDataUrl(s, maxLen);
  }
  return SAFE_RASTER_DATA_IMAGE_RE.test(s);
}

const SAFE_LOCAL_ICON_PATH_RE = /^icons\/[a-z0-9/_-]+\.(?:svg|png)$/i;
const DASHBOARD_ICONS_PREFIX = 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/';
const ALLOWED_FAVORITE_KINDS = new Set(['video', 'audio', 'gif', 'image', 'post-capture']);
const ALLOWED_FAVORITE_ENGINES = new Set(['', 'mse', 'youtube-vod']);
const MAX_FAVORITE_IMPORT_BYTES = 25 * 1024 * 1024;
const MAX_FAVORITE_IMPORT_ITEMS = 5000;
const MAX_FAVORITE_TAGS = 32;
const MAX_FAVORITE_TAG_LEN = 48;

function isOwnExtensionUrl(s) {
  const extApi = globalThis.browser || globalThis.chrome;
  const ownPrefix = typeof extApi?.runtime?.getURL === 'function' ? extApi.runtime.getURL('') : '';
  const hasAllowedExtPath = (urlStr) => {
    try {
      const p = new URL(urlStr).pathname || '';
      return p.startsWith('/icons/') || p.startsWith('/_favicon');
    } catch {
      return false;
    }
  };
  if (ownPrefix) return s.startsWith(ownPrefix) && hasAllowedExtPath(s);
  return (s.startsWith('chrome-extension://') || s.startsWith('moz-extension://')) && hasAllowedExtPath(s);
}

function sanitizeSafeHttp(val) {
  const s = String(val || '').trim();
  return isSafeHttpUrlCheck(s) ? s : '';
}

function sanitizeMediaOrDataImage(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.startsWith('data:')) return isSafeRasterDataImageCheck(s, MAX_INLINE_IMAGE_DATA_URL_LEN) ? s : '';
  return isSafeHttpUrlCheck(s) ? s : '';
}

function sanitizeDataImageOnly(val) {
  const s = String(val || '').trim();
  return isSafeRasterDataImageCheck(s, MAX_INLINE_IMAGE_DATA_URL_LEN) ? s : '';
}

function isDashboardIconUrl(s) {
  if (!s || typeof s !== 'string') return false;
  if (s.includes('..') || s.includes('\\') || /%(?:2e|2f|5c)/i.test(s)) return false;
  try {
    const u = new URL(s);
    if (u.origin !== 'https://cdn.jsdelivr.net' || u.username || u.password) return false;
    return (
      u.pathname.startsWith('/gh/homarr-labs/dashboard-icons/svg/') &&
      u.pathname.length > '/gh/homarr-labs/dashboard-icons/svg/'.length &&
      /\.svg$/i.test(u.pathname)
    );
  } catch {
    return false;
  }
}

function sanitizeIconUrl(val, { allowExternalHttps = true } = {}) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.startsWith('data:')) return isSafeRasterDataImageCheck(s, 512 * 1024) ? s : '';
  if (isOwnExtensionUrl(s) || SAFE_LOCAL_ICON_PATH_RE.test(s)) {
    return s;
  }
  if (s.startsWith('https://') && isSafeHttpUrlCheck(s)) {
    if (allowExternalHttps || isDashboardIconUrl(s)) {
      return s;
    }
  }
  return '';
}

function normalizeFavoriteRecord(record, { fromImport = false } = {}) {
  const safeNonNegFinite = (val, max = Number.MAX_SAFE_INTEGER) => {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : 0;
  };
  const tags = Array.isArray(record.tags)
    ? [...new Set(
        record.tags
          .slice(0, MAX_FAVORITE_TAGS * 4)
          .map((t) => String(t).trim().toLowerCase().slice(0, MAX_FAVORITE_TAG_LEN))
          .filter(Boolean)
      )].slice(0, MAX_FAVORITE_TAGS)
    : [];
  const safePageUrl = sanitizeSafeHttp(record.pageUrl || record.postUrl || record.mediaUrl || '');
  const safeMediaUrl = sanitizeMediaOrDataImage(record.mediaUrl || record.url || '');
  const safePreviewUrl = sanitizeMediaOrDataImage(record.previewUrl || record.posterUrl || '');
  const safeThumbDataUrl = sanitizeDataImageOnly(record.thumbDataUrl || '');
  const safeAuthorUrl = sanitizeSafeHttp(record.authorUrl || '');
  const cleanId = String(record.id || '').trim().slice(0, 512);
  const rawKind = typeof record.kind === 'string' ? record.kind.trim() : '';
  const kind = ALLOWED_FAVORITE_KINDS.has(rawKind) ? rawKind : 'image';
  const rawEngine = typeof record.engine === 'string' ? record.engine.trim() : '';
  const engine = ALLOWED_FAVORITE_ENGINES.has(rawEngine) ? rawEngine : '';
  const iconOpts = { allowExternalHttps: !fromImport };
  const rawSavedAt = Number(record.savedAt);
  return {
    id: cleanId,
    kind, // video | audio | gif | image | post-capture
    engine,
    siteKey: String(record.siteKey || 'site').trim().slice(0, 64) || 'site',
    siteName: String(record.siteName || 'Site').trim().slice(0, 80) || 'Site',
    siteDomain: String(record.siteDomain || '').trim().slice(0, 128),
    iconUrl: sanitizeIconUrl(record.iconUrl || '', iconOpts),
    fallbackFaviconUrl: sanitizeIconUrl(record.fallbackFaviconUrl || '', iconOpts),
    pageUrl: safePageUrl,
    mediaUrl: safeMediaUrl,
    previewUrl: safePreviewUrl,
    thumbDataUrl: safeThumbDataUrl,
    title: String(record.title || record.caption || record.filename || 'Mídia salva').slice(0, 240),
    author: String(record.author || '').trim().slice(0, 120),
    authorName: String(record.authorName || '').trim().slice(0, 160),
    authorUrl: safeAuthorUrl,
    postId: String(record.postId || '').trim().slice(0, 120),
    width: safeNonNegFinite(record.width, 100000),
    height: safeNonNegFinite(record.height, 100000),
    durationMs: safeNonNegFinite(record.durationMs, 86400 * 365 * 1000),
    ext: String(record.ext || '').trim().slice(0, 12),
    filename: record.filename && globalThis.IBaixadorUtils?.sanitizeFilename
      ? globalThis.IBaixadorUtils.sanitizeFilename(String(record.filename), String(record.ext || '').trim().slice(0, 12) || undefined)
      : String(record.filename || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 180),
    tags,
    collection: (String(record.collection || 'Geral').trim().slice(0, 80)) || 'Geral',
    note: String(record.note || '').slice(0, 1000),
    downloaded: fromImport ? false : Boolean(record.downloaded),
    downloadId: fromImport ? null : (record.downloadId ? Number(record.downloadId) : null),
    localPath: fromImport ? '' : String(record.localPath || '').slice(0, 512),
    sunoClipId: String(record.sunoClipId || '').trim().slice(0, 64),
    sunoEncrypted: Boolean(record.sunoEncrypted),
    savedAt: Number.isFinite(rawSavedAt) && rawSavedAt > 0 ? rawSavedAt : Date.now(),
    updatedAt: Date.now(),
  };
}

export async function getAllFavorites() {
  const db = await openDb();
  const store = db.transaction(STORE_FAVORITES, 'readonly').objectStore(STORE_FAVORITES);
  const all = await txRequest(store.getAll());
  return (all || []).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

export async function getFavorite(id) {
  if (!id) return null;
  const db = await openDb();
  const store = db.transaction(STORE_FAVORITES, 'readonly').objectStore(STORE_FAVORITES);
  return (await txRequest(store.get(String(id)))) || null;
}

export async function putFavorite(record) {
  if (!record || !String(record.id || '').trim()) throw new Error('Favorito inválido: ID ausente.');
  const normalized = normalizeFavoriteRecord(record);
  const write = async (rec) => {
    const db = await openDb();
    const tx = db.transaction(STORE_FAVORITES, 'readwrite');
    tx.objectStore(STORE_FAVORITES).put(rec);
    await awaitTx(tx, 'Falha ao salvar favorito.');
    return rec;
  };
  try {
    return await write(normalized);
  } catch (err) {
    if (err?.name === 'QuotaExceededError' && normalized.thumbDataUrl) {
      return await write({ ...normalized, thumbDataUrl: '' });
    }
    throw err;
  }
}

export async function updateFavoriteMeta(id, patch) {
  if (!id) return null;
  const key = String(id);
  const db = await openDb();
  const tx = db.transaction(STORE_FAVORITES, 'readwrite');
  const txDone = awaitTx(tx, 'Falha ao atualizar favorito.');
  const store = tx.objectStore(STORE_FAVORITES);
  const existing = (await txRequest(store.get(key))) || null;
  if (!existing) {
    await txDone;
    return null;
  }
  const p = patch || {};
  const merged = normalizeFavoriteRecord({
    ...existing,
    ...p,
    id: key,
    engine: p.engine !== undefined ? p.engine : existing.engine,
    sunoClipId: p.sunoClipId !== undefined ? p.sunoClipId : existing.sunoClipId,
    sunoEncrypted: p.sunoEncrypted !== undefined ? p.sunoEncrypted : existing.sunoEncrypted,
    downloaded: p.downloaded !== undefined ? p.downloaded : existing.downloaded,
    downloadId: p.downloadId !== undefined ? p.downloadId : existing.downloadId,
    localPath: p.localPath !== undefined ? p.localPath : existing.localPath,
    savedAt: existing.savedAt,
  });
  store.put(merged);
  await txDone;
  return merged;
}

export async function deleteFavorite(id) {
  if (!id) return;
  const db = await openDb();
  const tx = db.transaction(STORE_FAVORITES, 'readwrite');
  tx.objectStore(STORE_FAVORITES).delete(String(id));
  await awaitTx(tx, 'Falha ao excluir favorito.');
}

export async function exportFavoritesJson() {
  const items = await getAllFavorites();
  return JSON.stringify(
    {
      app: 'iBaixador',
      version: 1,
      exportedAt: new Date().toISOString(),
      favorites: items,
    },
    null,
    2
  );
}

export async function importFavoritesJson(jsonText) {
  if (typeof jsonText !== 'string' || jsonText.length > MAX_FAVORITE_IMPORT_BYTES) {
    throw new Error('Arquivo JSON excede o limite máximo de 25 MB.');
  }
  const parsed = JSON.parse(jsonText);
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.favorites) ? parsed.favorites : null;
  if (!list) throw new Error('Formato JSON inválido para importação.');
  if (list.length > MAX_FAVORITE_IMPORT_ITEMS) {
    throw new Error(`Arquivo JSON excede o limite de ${MAX_FAVORITE_IMPORT_ITEMS} favoritos por importação.`);
  }

  const normalizedItems = [];
  for (const raw of list) {
    if (!raw || !String(raw.id || '').trim() || (!raw.pageUrl && !raw.mediaUrl && !raw.thumbDataUrl)) continue;
    const norm = normalizeFavoriteRecord(raw, { fromImport: true });
    if (!norm.id || (!norm.pageUrl && !norm.mediaUrl && !norm.thumbDataUrl)) continue;
    normalizedItems.push(norm);
  }

  const writeImportBatch = async (stripThumbs) => {
    const db = await openDb();
    const tx = db.transaction(STORE_FAVORITES, 'readwrite');
    const txDone = awaitTx(tx, 'Falha ao importar favoritos.');
    const store = tx.objectStore(STORE_FAVORITES);
    let imported = 0;

    for (const norm of normalizedItems) {
      const existing = (await txRequest(store.get(norm.id))) || null;
      const merged = existing
        ? {
            ...norm,
            downloaded: Boolean(existing.downloaded),
            downloadId: existing.downloadId ?? null,
            localPath: String(existing.localPath || ''),
          }
        : norm;
      store.put(stripThumbs ? { ...merged, thumbDataUrl: '' } : merged);
      imported++;
    }

    await txDone;
    return imported;
  };

  try {
    return await writeImportBatch(false);
  } catch (err) {
    if (err?.name === 'QuotaExceededError') {
      return await writeImportBatch(true);
    }
    throw err;
  }
}

export async function getAllDownloads() {
  const db = await openDb();
  const store = db.transaction(STORE_DOWNLOADS, 'readonly').objectStore(STORE_DOWNLOADS);
  return (await txRequest(store.getAll())) || [];
}

export async function getDownloadMap() {
  const all = await getAllDownloads();
  const map = new Map();
  for (const entry of all) {
    if (entry?.id) map.set(entry.id, entry);
  }
  return map;
}

export async function recordDownload(entry) {
  if (!entry || !entry.id) return null;
  const id = String(entry.id);
  const db = await openDb();
  const tx = db.transaction([STORE_DOWNLOADS, STORE_FAVORITES], 'readwrite');
  const txDone = awaitTx(tx, 'Falha ao registrar download.');
  const dlStore = tx.objectStore(STORE_DOWNLOADS);
  const existingDl = await txRequest(dlStore.get(id));

  const prevVariants = Array.isArray(existingDl?.downloadedVariants)
    ? existingDl.downloadedVariants.filter((v) => v && typeof v === 'object')
    : [];
  const nextVariants = [...prevVariants];
  if (
    entry.variantKey !== undefined ||
    entry.isDefaultVariant !== undefined ||
    entry.audioTrackId !== undefined
  ) {
    const vRec = {
      variantKey: String(entry.variantKey || ''),
      audioTrackId: String(entry.audioTrackId || ''),
      isDefaultVariant: Boolean(entry.isDefaultVariant),
      isDefaultAudio: Boolean(entry.isDefaultAudio ?? !entry.audioTrackId),
    };
    const vSig = `${vRec.variantKey}|${vRec.audioTrackId}|${vRec.isDefaultVariant ? 1 : 0}|${vRec.isDefaultAudio ? 1 : 0}`;
    const hasSig = nextVariants.some(
      (v) =>
        `${String(v.variantKey || '')}|${String(v.audioTrackId || '')}|${v.isDefaultVariant ? 1 : 0}|${v.isDefaultAudio ? 1 : 0}` ===
        vSig
    );
    if (!hasSig) {
      nextVariants.push(vRec);
      if (nextVariants.length > 16) nextVariants.splice(0, nextVariants.length - 16);
    }
  }

  const rawDlId = entry.downloadId;
  const parsedDlId = typeof rawDlId === 'number' || typeof rawDlId === 'string' ? Number(rawDlId) : NaN;
  const normalized = {
    id: id.slice(0, 512),
    url: sanitizeSafeHttp(entry.url || '').slice(0, 4096),
    siteKey: String(entry.siteKey || 'site').trim().slice(0, 64) || 'site',
    filename: String(entry.filename || '').slice(0, 255),
    localPath: String(entry.localPath || '').slice(0, 512),
    downloadId: Number.isFinite(parsedDlId) && parsedDlId > 0 ? parsedDlId : null,
    downloadedAt: Number.isFinite(Number(entry.downloadedAt)) && Number(entry.downloadedAt) > 0
      ? Number(entry.downloadedAt)
      : Date.now(),
    downloadedVariants: nextVariants,
  };
  dlStore.put(normalized);

  // Sync downloaded status if this item is also in Favorites
  const favStore = tx.objectStore(STORE_FAVORITES);
  const existingFav = await txRequest(favStore.get(normalized.id));
  if (existingFav) {
    favStore.put({
      ...existingFav,
      downloaded: true,
      downloadId: normalized.downloadId ?? existingFav.downloadId,
      localPath: normalized.localPath || existingFav.localPath,
      updatedAt: Date.now(),
    });
  }

  await txDone;
  return normalized;
}

export async function deleteDownloadsByIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const cleanIds = ids.map((id) => (id ? String(id) : '')).filter(Boolean);
  if (cleanIds.length === 0) return;
  const db = await openDb();
  const tx = db.transaction([STORE_DOWNLOADS, STORE_FAVORITES], 'readwrite');
  const txDone = awaitTx(tx, 'Falha ao remover histórico de downloads.');
  const dlStore = tx.objectStore(STORE_DOWNLOADS);
  const favStore = tx.objectStore(STORE_FAVORITES);
  await Promise.all(
    cleanIds.map(async (id) => {
      dlStore.delete(id);
      const existingFav = await txRequest(favStore.get(id));
      if (existingFav && existingFav.downloaded) {
        favStore.put({
          ...existingFav,
          downloaded: false,
          updatedAt: Date.now(),
        });
      }
    })
  );
  await txDone;
}

export async function clearDownloadHistory() {
  const db = await openDb();
  const tx = db.transaction([STORE_DOWNLOADS, STORE_FAVORITES], 'readwrite');
  const txDone = awaitTx(tx, 'Falha ao limpar histórico de downloads.');
  const dlStore = tx.objectStore(STORE_DOWNLOADS);
  const favStore = tx.objectStore(STORE_FAVORITES);
  dlStore.clear();
  const allFavs = await txRequest(favStore.getAll());
  for (const fav of allFavs || []) {
    if (fav && fav.downloaded) {
      favStore.put({
        ...fav,
        downloaded: false,
        updatedAt: Date.now(),
      });
    }
  }
  await txDone;
}

export async function getSavedDirHandle() {
  const db = await openDb();
  const store = db.transaction(STORE_HANDLES, 'readonly').objectStore(STORE_HANDLES);
  const row = await txRequest(store.get(DIR_HANDLE_KEY));
  return row?.handle || null;
}

export async function setSavedDirHandle(handle) {
  if (!handle) return;
  const db = await openDb();
  const tx = db.transaction(STORE_HANDLES, 'readwrite');
  tx.objectStore(STORE_HANDLES).put({ key: DIR_HANDLE_KEY, handle, savedAt: Date.now() });
  await awaitTx(tx, 'Falha ao salvar referência da pasta.');
}

export async function clearSavedDirHandle() {
  const db = await openDb();
  const tx = db.transaction(STORE_HANDLES, 'readwrite');
  tx.objectStore(STORE_HANDLES).delete(DIR_HANDLE_KEY);
  await awaitTx(tx, 'Falha ao limpar referência da pasta.');
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function generateOfflineThumbnail(sourceUrlOrDataUrl, maxSize = 480) {
  if (!sourceUrlOrDataUrl || typeof sourceUrlOrDataUrl !== 'string') return '';
  const trimmed = sourceUrlOrDataUrl.trim();
  if (trimmed.includes('.m3u8') || trimmed.endsWith('.mp4') || trimmed.includes('.mp4?')) {
    return '';
  }
  if (!(trimmed.startsWith('data:') ? isSafeRasterDataImageCheck(trimmed) : isSafeHttpUrlCheck(trimmed))) {
    return '';
  }

  const MAX_THUMB_FETCH_BYTES = 15 * 1024 * 1024;
  const MAX_THUMB_PIXELS = 64_000_000;

  try {
    // 1. Prefer fetch + OffscreenCanvas/createImageBitmap when available (works in both UI & Service Worker)
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 7000);
    let blob;
    try {
      const res = trimmed.startsWith('data:image/')
        ? await fetch(trimmed, { signal: ctrl.signal })
        : await safeMediaFetch(trimmed, { signal: ctrl.signal }, { allowPrivateNetwork: false });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ct = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      if (ct && (!ct.startsWith('image/') || ct === 'image/svg+xml')) {
        res.body?.cancel?.().catch(() => {});
        return '';
      }
      const bytes = await readBytesWithLimit(res, MAX_THUMB_FETCH_BYTES);
      blob = new Blob([bytes], { type: ct || 'image/jpeg' });
    } finally {
      clearTimeout(tid);
    }
    if (!blob || blob.size === 0 || blob.size > MAX_THUMB_FETCH_BYTES) return '';
    if (!blob.type.startsWith('image/') || blob.type === 'image/svg+xml') return '';

    if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
      const bmp = await createImageBitmap(blob);
      try {
        if ((bmp.width || 0) * (bmp.height || 0) > MAX_THUMB_PIXELS) {
          return '';
        }
        const scale = Math.min(1, maxSize / Math.max(bmp.width || 1, bmp.height || 1));
        const w = Math.max(1, Math.round(bmp.width * scale));
        const h = Math.max(1, Math.round(bmp.height * scale));
        const canvas = new OffscreenCanvas(w, h);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bmp, 0, 0, w, h);
        let outBlob;
        try {
          outBlob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.78 });
        } catch {
          outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
        }
        return await blobToDataUrl(outBlob);
      } finally {
        bmp.close?.();
      }
    }

    // 2. Fallback to DOM Image + <canvas>
    if (typeof document !== 'undefined') {
      const objUrl = URL.createObjectURL(blob);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = objUrl;
        });
        if ((img.naturalWidth || 0) * (img.naturalHeight || 0) > MAX_THUMB_PIXELS) {
          return '';
        }
        const scale = Math.min(1, maxSize / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        const webp = canvas.toDataURL('image/webp', 0.78);
        return webp.startsWith('data:image/') ? webp : canvas.toDataURL('image/jpeg', 0.8);
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    }
  } catch {
    // Fallback if fetch blocked or non-image
  }
  return '';
}
