const DB_NAME = 'iBaixadorDB';
const DB_VERSION = 1;

const STORE_FAVORITES = 'favorites';
const STORE_DOWNLOADS = 'downloads';
const STORE_HANDLES = 'handles';
const DIR_HANDLE_KEY = 'customRootDir';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function txRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function normalizeFavoriteRecord(record) {
  const tags = Array.isArray(record.tags)
    ? [...new Set(record.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))]
    : [];
  return {
    id: String(record.id),
    kind: record.kind || 'image', // video | gif | image | post-capture
    engine: String(record.engine || ''),
    siteKey: String(record.siteKey || 'site'),
    siteName: String(record.siteName || 'Site'),
    siteDomain: String(record.siteDomain || ''),
    iconUrl: String(record.iconUrl || ''),
    fallbackFaviconUrl: String(record.fallbackFaviconUrl || ''),
    pageUrl: String(record.pageUrl || record.postUrl || record.mediaUrl || ''),
    mediaUrl: String(record.mediaUrl || record.url || ''),
    previewUrl: String(record.previewUrl || record.posterUrl || ''),
    thumbDataUrl: String(record.thumbDataUrl || ''),
    title: String(record.title || record.caption || record.filename || 'Mídia salva').slice(0, 240),
    author: String(record.author || ''),
    authorName: String(record.authorName || ''),
    authorUrl: String(record.authorUrl || ''),
    postId: String(record.postId || ''),
    width: Number(record.width) || 0,
    height: Number(record.height) || 0,
    durationMs: Number(record.durationMs) || 0,
    ext: String(record.ext || ''),
    filename: String(record.filename || ''),
    tags,
    collection: String(record.collection || 'Geral').trim() || 'Geral',
    note: String(record.note || '').slice(0, 1000),
    downloaded: Boolean(record.downloaded),
    downloadId: record.downloadId ? Number(record.downloadId) : null,
    localPath: String(record.localPath || ''),
    sunoClipId: String(record.sunoClipId || ''),
    sunoEncrypted: Boolean(record.sunoEncrypted),
    savedAt: Number(record.savedAt) || Date.now(),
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
  if (!record || !record.id) throw new Error('Favorito inválido: ID ausente.');
  const normalized = normalizeFavoriteRecord(record);
  const db = await openDb();
  const store = db.transaction(STORE_FAVORITES, 'readwrite').objectStore(STORE_FAVORITES);
  await txRequest(store.put(normalized));
  return normalized;
}

export async function deleteFavorite(id) {
  if (!id) return;
  const db = await openDb();
  const store = db.transaction(STORE_FAVORITES, 'readwrite').objectStore(STORE_FAVORITES);
  await txRequest(store.delete(String(id)));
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
  const parsed = JSON.parse(jsonText);
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.favorites) ? parsed.favorites : null;
  if (!list) throw new Error('Formato JSON inválido para importação.');

  const db = await openDb();
  const tx = db.transaction(STORE_FAVORITES, 'readwrite');
  const store = tx.objectStore(STORE_FAVORITES);
  let imported = 0;

  for (const raw of list) {
    if (!raw || !raw.id || (!raw.pageUrl && !raw.mediaUrl && !raw.thumbDataUrl)) continue;
    const norm = normalizeFavoriteRecord(raw);
    store.put(norm);
    imported++;
  }

  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return imported;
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
  const normalized = {
    id: String(entry.id),
    url: String(entry.url || ''),
    siteKey: String(entry.siteKey || 'site'),
    filename: String(entry.filename || ''),
    localPath: String(entry.localPath || ''),
    downloadId: entry.downloadId ? Number(entry.downloadId) : null,
    downloadedAt: Number(entry.downloadedAt) || Date.now(),
  };
  const db = await openDb();
  const tx = db.transaction([STORE_DOWNLOADS, STORE_FAVORITES], 'readwrite');
  tx.objectStore(STORE_DOWNLOADS).put(normalized);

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

  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return normalized;
}

export async function deleteDownloadsByIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const db = await openDb();
  const tx = db.transaction(STORE_DOWNLOADS, 'readwrite');
  const store = tx.objectStore(STORE_DOWNLOADS);
  for (const id of ids) {
    if (id) store.delete(String(id));
  }
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearDownloadHistory() {
  const db = await openDb();
  const store = db.transaction(STORE_DOWNLOADS, 'readwrite').objectStore(STORE_DOWNLOADS);
  await txRequest(store.clear());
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
  const store = db.transaction(STORE_HANDLES, 'readwrite').objectStore(STORE_HANDLES);
  await txRequest(store.put({ key: DIR_HANDLE_KEY, handle, savedAt: Date.now() }));
}

export async function clearSavedDirHandle() {
  const db = await openDb();
  const store = db.transaction(STORE_HANDLES, 'readwrite').objectStore(STORE_HANDLES);
  await txRequest(store.delete(DIR_HANDLE_KEY));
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
  if (sourceUrlOrDataUrl.includes('.m3u8') || sourceUrlOrDataUrl.endsWith('.mp4') || sourceUrlOrDataUrl.includes('.mp4?')) {
    return '';
  }

  try {
    // 1. Prefer fetch + OffscreenCanvas/createImageBitmap when available (works in both UI & Service Worker)
    const res = await fetch(sourceUrlOrDataUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (!blob.type.startsWith('image/')) return '';

    if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
      const bmp = await createImageBitmap(blob);
      const scale = Math.min(1, maxSize / Math.max(bmp.width || 1, bmp.height || 1));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bmp, 0, 0, w, h);
      bmp.close?.();
      let outBlob;
      try {
        outBlob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.78 });
      } catch {
        outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
      }
      return await blobToDataUrl(outBlob);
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
