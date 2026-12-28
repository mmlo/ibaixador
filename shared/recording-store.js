import './media-utils.js';

const DB_NAME = 'ibaixador_live_recordings';
const DB_VERSION = 2;
const STORE_NAME = 'chunks';
const META_STORE_NAME = 'recordings';

let dbPromise = null;

function openRecordingDb() {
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
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: ['recordingId', 'seq'] });
      }
      if (!db.objectStoreNames.contains(META_STORE_NAME)) {
        const metaStore = db.createObjectStore(META_STORE_NAME, { keyPath: 'id' });
        metaStore.createIndex('createdAt', 'createdAt', { unique: false });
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
      reject(req.error || new Error('Falha ao abrir IndexedDB de gravações.'));
    };
    req.onblocked = () => {
      if (settled) return;
      settled = true;
      dbPromise = null;
      reject(new Error('Armazenamento de gravações bloqueado por outra instância.'));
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

function awaitTx(tx, errMsg = 'Falha na transação do armazenamento local.') {
  const p = new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err || tx.error || new Error(errMsg));
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    tx.onerror = () => finishErr(tx.error);
    tx.onabort = () => finishErr(tx.error || new Error(errMsg));
  });
  p.catch(() => {});
  return p;
}

function toExactUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return new Uint8Array(bytes);
}

function sanitizeRecordingHttpUrl(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  const U = globalThis.IBaixadorUtils;
  if (U && typeof U.isSafeHttpUrl === 'function') {
    return U.isSafeHttpUrl(s) ? s : '';
  }
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password) return '';
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '::1' ||
      h.endsWith('.local') ||
      h.endsWith('.localhost') ||
      /^(?:10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(h)
    ) {
      return '';
    }
    return u.href;
  } catch {
    return '';
  }
}

const MAX_RECORDING_ICON_DATA_URL_LEN = 512 * 1024;
const MAX_RECORDING_POSTER_DATA_URL_LEN = 2 * 1024 * 1024;
const SAFE_REC_RASTER_DATA_RE =
  /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:;(?:base64|charset=[a-z0-9_-]+))*?,/i;
const REC_ASCII_CTRL_RE = /[\u0000-\u001f\u007f]/;

function isOwnRecordingExtUrl(s) {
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

function sanitizeRecordingDataImage(val, maxLen = MAX_RECORDING_POSTER_DATA_URL_LEN) {
  const s = String(val || '').trim();
  if (!s || s.length > maxLen || REC_ASCII_CTRL_RE.test(s)) return '';
  const U = globalThis.IBaixadorUtils;
  if (U && typeof U.isSafeRasterImageDataUrl === 'function') {
    return U.isSafeRasterImageDataUrl(s, Math.floor(maxLen / 1.38)) ? s : '';
  }
  return SAFE_REC_RASTER_DATA_RE.test(s) ? s : '';
}

const SAFE_REC_LOCAL_ICON_RE = /^icons\/[a-z0-9/_-]+\.(?:svg|png)$/i;

function sanitizeRecordingIconUrl(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.startsWith('data:')) return sanitizeRecordingDataImage(s, MAX_RECORDING_ICON_DATA_URL_LEN);
  if (SAFE_REC_LOCAL_ICON_RE.test(s) || isOwnRecordingExtUrl(s)) return s;
  return sanitizeRecordingHttpUrl(s);
}

function sanitizeRecordingPosterUrl(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.startsWith('data:')) return sanitizeRecordingDataImage(s, MAX_RECORDING_POSTER_DATA_URL_LEN);
  return sanitizeRecordingHttpUrl(s);
}

export function normalizeRecordingRecord(record, existing = null) {
  const rec = record || {};
  const prev = existing || null;
  const id = String(rec.id || rec.recordingId || prev?.id || '');
  const ext = String(rec.ext || prev?.ext || 'mp4').toLowerCase();
  const isClip = Boolean(rec.isClip ?? prev?.isClip);
  const hasStoredMedia = Boolean(rec.hasStoredMedia ?? rec.hasIndexedDbChunks ?? prev?.hasStoredMedia);
  const bytesWritten = Number(rec.bytesWritten ?? prev?.bytesWritten) || 0;
  const durationSec = Number(rec.durationSec ?? prev?.durationSec) || 0;
  const durationMs =
    Number(rec.durationMs ?? prev?.durationMs) ||
    Math.round(durationSec * 1000);
  const rawDownloadId = rec.downloadId !== undefined ? rec.downloadId : prev?.downloadId;
  const downloadId =
    typeof rawDownloadId === 'number' && Number.isFinite(rawDownloadId)
      ? rawDownloadId
      : null;

  return {
    id,
    itemId: String(rec.itemId ?? prev?.itemId ?? ''),
    isSavedRecording: true,
    kind: (rec.kind || prev?.kind) === 'audio' ? 'audio' : 'video',
    isClip,
    isLive: Boolean(rec.isLive ?? prev?.isLive ?? !isClip),
    mode: String(rec.mode || prev?.mode || ''),
    title: String(rec.title || prev?.title || rec.filename || prev?.filename || 'Gravação').slice(0, 240),
    filename: (() => {
      const rawName = String(rec.filename || prev?.filename || '').slice(0, 320);
      if (!rawName) return '';
      const U = globalThis.IBaixadorUtils;
      return U && typeof U.sanitizeFilename === 'function'
        ? U.sanitizeFilename(rawName, ext)
        : rawName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 180);
    })(),
    relativePath: String(rec.relativePath || prev?.relativePath || ''),
    customDirSubpath: String(rec.customDirSubpath ?? prev?.customDirSubpath ?? ''),
    ext,
    mimeType: String(
      rec.mimeType ||
      prev?.mimeType ||
      (ext === 'm4a' ? 'audio/mp4' : ext === 'webm' ? 'video/webm' : 'video/mp4')
    ),
    bytesWritten,
    hasStoredMedia,
    storedBytes: hasStoredMedia
      ? (Number(rec.storedBytes ?? rec.bytesWritten ?? prev?.storedBytes) || 0)
      : 0,
    durationSec,
    durationMs,
    width: Number(rec.width || prev?.width) || 0,
    height: Number(rec.height || prev?.height) || 0,
    hasAudioTrack:
      rec.hasAudioTrack !== undefined
        ? Boolean(rec.hasAudioTrack)
        : (prev?.hasAudioTrack !== false),
    siteKey: String(rec.siteKey || prev?.siteKey || 'site'),
    siteName: String(rec.siteName || prev?.siteName || rec.site || 'Site'),
    siteDomain: String(rec.siteDomain || prev?.siteDomain || rec.site || ''),
    iconUrl: sanitizeRecordingIconUrl(rec.iconUrl ?? prev?.iconUrl ?? ''),
    fallbackFaviconUrl: sanitizeRecordingIconUrl(rec.fallbackFaviconUrl ?? prev?.fallbackFaviconUrl ?? ''),
    pageUrl: sanitizeRecordingHttpUrl(rec.pageUrl ?? prev?.pageUrl ?? ''),
    author: String(rec.author ?? prev?.author ?? ''),
    posterUrl: sanitizeRecordingPosterUrl(rec.posterUrl ?? prev?.posterUrl ?? ''),
    thumbDataUrl: sanitizeRecordingDataImage(rec.thumbDataUrl || prev?.thumbDataUrl || '', MAX_RECORDING_POSTER_DATA_URL_LEN),
    downloadId,
    directDisk: Boolean(rec.directDisk ?? prev?.directDisk),
    fileHandle: rec.fileHandle !== undefined ? rec.fileHandle : (prev?.fileHandle || null),
    createdAt: Number(rec.createdAt || prev?.createdAt) || Date.now(),
  };
}

export async function appendRecordingChunk(recordingId, seq, bytes, options = {}) {
  const recId = String(recordingId || '');
  const seqNum = Number(seq);
  if (!recId) throw new Error('ID de gravação inválido.');
  if (!Number.isSafeInteger(seqNum) || seqNum < 0) throw new Error('Sequência de chunk inválida.');
  const u8 = toExactUint8Array(bytes);
  const data = typeof Blob === 'function' ? new Blob([u8]) : u8;
  const writeOnce = async () => {
    const db = await openRecordingDb();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put({
      recordingId: recId,
      seq: seqNum,
      data,
      byteLength: u8.byteLength,
      createdAt: Date.now(),
    });
    await awaitTx(tx, 'Falha ao gravar chunk no armazenamento local.');
  };
  try {
    await writeOnce();
  } catch (err) {
    if (err?.name === 'QuotaExceededError') {
      const activeIds = [
        recId,
        ...(Array.isArray(options?.activeRecordingIds) ? options.activeRecordingIds : []),
      ];
      await pruneRecordingStorage({
        activeRecordingIds: activeIds,
        minOrphanAgeMs: 15 * 60 * 1000,
        evictAtLeastBytes: Math.max(u8.byteLength * 4, 32 * 1024 * 1024),
      }).catch(() => {});
      try {
        await writeOnce();
        return;
      } catch (retryErr) {
        if (retryErr?.name === 'QuotaExceededError') {
          await pruneRecordingStorage({
            activeRecordingIds: activeIds,
            minOrphanAgeMs: 15 * 60 * 1000,
            evictAtLeastBytes: Number.MAX_SAFE_INTEGER,
          }).catch(() => {});
          await writeOnce();
          return;
        }
        throw retryErr;
      }
    }
    throw err;
  }
}

export async function readRecordingAsBlob(recordingId, mimeType = 'video/mp4') {
  const recId = String(recordingId || '');
  if (!recId) return new Blob([], { type: mimeType });
  const db = await openRecordingDb();
  const parts = [];
  await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err || new Error('Falha ao finalizar leitura da gravação.'));
    };
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const range = IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]);
    const req = store.openCursor(range);
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (cursor.value?.data) {
        parts.push(cursor.value.data);
      }
      cursor.continue();
    };
    req.onerror = () => fail(req.error || new Error('Falha ao ler chunks da gravação.'));
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error || new Error('Transação de leitura abortada.'));
  });
  return new Blob(parts, { type: mimeType });
}

export async function deleteRecordingChunks(recordingId) {
  const recId = String(recordingId || '');
  if (!recId) return;
  const db = await openRecordingDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const store = tx.objectStore(STORE_NAME);
  const range = IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]);
  store.delete(range);
  await awaitTx(tx, 'Falha ao limpar chunks da gravação.');
}

export async function clearAllRecordingChunks() {
  const db = await openRecordingDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).clear();
  await awaitTx(tx, 'Falha ao limpar armazenamento de gravações.');
}

export async function stashRecordingFileHandle(recordingId, fileHandle) {
  if (!recordingId || !fileHandle) return null;
  const id = String(recordingId);
  const db = await openRecordingDb();
  const tx = db.transaction(META_STORE_NAME, 'readwrite');
  const txDone = awaitTx(tx, 'Falha ao salvar referência do arquivo gravado.');
  const store = tx.objectStore(META_STORE_NAME);
  const existing = (await txRequest(store.get(id))) || null;
  const row = {
    ...(existing || {}),
    id,
    fileHandle,
    createdAt: existing?.createdAt || Date.now(),
    isStub: !existing || Boolean(existing.isStub),
  };
  store.put(row);
  await txDone;
  return row;
}

export async function putRecordingMeta(record) {
  const id = String(record?.id || record?.recordingId || '');
  if (!id) throw new Error('Gravação inválida: ID ausente.');
  const db = await openRecordingDb();
  const tx = db.transaction(META_STORE_NAME, 'readwrite');
  const txDone = awaitTx(tx, 'Falha ao salvar metadados da gravação.');
  const store = tx.objectStore(META_STORE_NAME);
  const existing = (await txRequest(store.get(id))) || null;
  const normalized = normalizeRecordingRecord({ ...record, id }, existing);
  store.put(normalized);
  await txDone;
  return normalized;
}

export async function updateRecordingMeta(id, patch) {
  if (!id) return null;
  const key = String(id);
  const db = await openRecordingDb();
  const tx = db.transaction(META_STORE_NAME, 'readwrite');
  const txDone = awaitTx(tx, 'Falha ao atualizar metadados da gravação.');
  const store = tx.objectStore(META_STORE_NAME);
  const existing = (await txRequest(store.get(key))) || null;
  if (!existing || existing.isStub) {
    await txDone;
    return null;
  }
  const updated = normalizeRecordingRecord({ ...existing, ...(patch || {}), id: key }, existing);
  store.put(updated);
  await txDone;
  return updated;
}

export async function getRecordingMeta(id) {
  if (!id) return null;
  const db = await openRecordingDb();
  const store = db.transaction(META_STORE_NAME, 'readonly').objectStore(META_STORE_NAME);
  const row = (await txRequest(store.get(String(id)))) || null;
  if (!row || row.isStub) return null;
  return normalizeRecordingRecord(row);
}

export async function getAllRecordings() {
  const db = await openRecordingDb();
  const store = db.transaction(META_STORE_NAME, 'readonly').objectStore(META_STORE_NAME);
  const rows = (await txRequest(store.getAll())) || [];
  return rows
    .filter((r) => r && !r.isStub)
    .map((r) => normalizeRecordingRecord(r))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function deleteRecording(id) {
  if (!id) return;
  const key = String(id);
  const db = await openRecordingDb();
  const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
  const chunkStore = tx.objectStore(STORE_NAME);
  const range = IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);
  chunkStore.delete(range);
  tx.objectStore(META_STORE_NAME).delete(key);
  await awaitTx(tx, 'Falha ao excluir gravação.');
}

export async function clearAllRecordings() {
  const db = await openRecordingDb();
  const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
  tx.objectStore(STORE_NAME).clear();
  tx.objectStore(META_STORE_NAME).clear();
  await awaitTx(tx, 'Falha ao limpar biblioteca de gravações.');
}

/**
 * Removes orphan chunk entries (from crashed/aborted sessions) and evicts oldest
 * already-downloaded recordings' raw IDB chunks when total stored bytes exceed
 * maxStoredBytes, keeping metadata and downloadId intact.
 */
export async function pruneRecordingStorage({
  maxStoredBytes = 1024 * 1024 * 1024,
  activeRecordingIds = [],
  minOrphanAgeMs = 0,
  evictAtLeastBytes = 0,
} = {}) {
  const db = await openRecordingDb();
  const activeSet = new Set((activeRecordingIds || []).map((id) => String(id)));
  const now = Date.now();
  const safeMinOrphanAgeMs = Math.max(0, Number(minOrphanAgeMs) || 0);

  const metaRows = await new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE_NAME, 'readonly');
    const req = tx.objectStore(META_STORE_NAME).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
    tx.onabort = () => reject(tx.error || new Error('Transação de leitura de metadados abortada.'));
  });

  const validMetaIds = new Set();
  const staleStubIds = [];
  const storedCompleted = [];
  let totalStoredBytes = 0;

  for (const row of metaRows) {
    if (!row?.id) continue;
    const id = String(row.id);
    if (!row.isStub && row.hasStoredMedia && !row.directDisk) {
      validMetaIds.add(id);
      const b = Number(row.storedBytes || row.bytesWritten) || 0;
      totalStoredBytes += b;
      storedCompleted.push({ id, storedBytes: b, createdAt: Number(row.createdAt) || 0, downloadId: row.downloadId ?? null });
    } else if (row.isStub && !activeSet.has(id)) {
      const stubTs = Number(row.createdAt) || 0;
      if (safeMinOrphanAgeMs === 0 || (stubTs > 0 && (now - stubTs) >= safeMinOrphanAgeMs)) {
        staleStubIds.push(id);
      }
    }
  }

  if (staleStubIds.length > 0) {
    try {
      const stubTx = db.transaction(META_STORE_NAME, 'readwrite');
      const stubStore = stubTx.objectStore(META_STORE_NAME);
      for (const sid of staleStubIds) {
        stubStore.delete(sid);
      }
      await awaitTx(stubTx, 'Falha ao limpar stubs órfãos.');
    } catch {
      // ignore stub cleanup errors
    }
  }

  // 1. Collect and delete orphan chunk recordingIds (prefer openKeyCursor to avoid reading valid blobs)
  const orphanIds = new Set();
  const recentOrphanIds = new Set();
  const candidateOrphanLastKeys = new Map();
  let usedKeyCursor = false;
  await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err || new Error('Falha ao inspecionar chunks órfãos.'));
    };
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    usedKeyCursor = typeof store.openKeyCursor === 'function';
    const req = usedKeyCursor ? store.openKeyCursor() : store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const key = cursor.key;
      const recId = Array.isArray(key) ? String(key[0]) : '';
      if (recId && !validMetaIds.has(recId) && !activeSet.has(recId)) {
        if (usedKeyCursor) {
          if (safeMinOrphanAgeMs > 0) {
            candidateOrphanLastKeys.set(recId, key);
          } else {
            orphanIds.add(recId);
          }
        } else if (safeMinOrphanAgeMs > 0) {
          const chunkTs = Number(cursor.value?.createdAt) || 0;
          if (chunkTs > 0 && (now - chunkTs) < safeMinOrphanAgeMs) {
            recentOrphanIds.add(recId);
          } else {
            orphanIds.add(recId);
          }
        } else {
          orphanIds.add(recId);
        }
      }
      cursor.continue();
    };
    req.onerror = () => fail(req.error);
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error);
  });

  if (usedKeyCursor && safeMinOrphanAgeMs > 0 && candidateOrphanLastKeys.size > 0) {
    const checkTx = db.transaction(STORE_NAME, 'readonly');
    const checkStore = checkTx.objectStore(STORE_NAME);
    const checkDone = awaitTx(checkTx, 'Falha ao verificar idade de chunks órfãos.');
    for (const [recId, lastKey] of candidateOrphanLastKeys.entries()) {
      try {
        const chunkVal = await txRequest(checkStore.get(lastKey));
        const chunkTs = Number(chunkVal?.createdAt) || 0;
        if (chunkTs > 0 && (now - chunkTs) < safeMinOrphanAgeMs) {
          recentOrphanIds.add(recId);
        } else {
          orphanIds.add(recId);
        }
      } catch {
        orphanIds.add(recId);
      }
    }
    await checkDone.catch(() => {});
  }

  for (const recentId of recentOrphanIds) {
    orphanIds.delete(recentId);
  }

  for (const recId of orphanIds) {
    if (activeSet.has(recId)) continue;
    try {
      const delTx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
      const delDone = awaitTx(delTx, 'Falha ao limpar chunks órfãos.');
      const metaNow = await txRequest(delTx.objectStore(META_STORE_NAME).get(recId));
      if (!metaNow || metaNow.isStub || !metaNow.hasStoredMedia || metaNow.directDisk) {
        const range = IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]);
        delTx.objectStore(STORE_NAME).delete(range);
      }
      await delDone;
    } catch {
      // ignore per-recording orphan cleanup failures
    }
  }

  // 2. Evict oldest already-downloaded recording chunks if over budget or under quota pressure (never destroy undownloaded recordings)
  let evictedCount = 0;
  let evictedBytes = 0;
  const needBudgetTrim = maxStoredBytes > 0 && totalStoredBytes > maxStoredBytes;
  const targetEvictBytes = Math.max(0, Number(evictAtLeastBytes) || 0);
  if (needBudgetTrim || targetEvictBytes > 0) {
    storedCompleted.sort((a, b) => a.createdAt - b.createdAt);
    for (const rec of storedCompleted) {
      const budgetSatisfied = !needBudgetTrim || totalStoredBytes <= maxStoredBytes;
      const targetSatisfied = targetEvictBytes === 0 || evictedBytes >= targetEvictBytes;
      if (budgetSatisfied && targetSatisfied) break;
      if (activeSet.has(rec.id)) continue;
      if (rec.downloadId === null && !rec.directDisk) continue;
      try {
        const evTx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
        const evDone = awaitTx(evTx, 'Falha ao liberar espaço de gravações antigas.');
        const metaStore = evTx.objectStore(META_STORE_NAME);
        const metaNow = await txRequest(metaStore.get(rec.id));
        if (metaNow && !metaNow.isStub && metaNow.hasStoredMedia && !metaNow.directDisk && metaNow.downloadId !== null) {
          const range = IDBKeyRange.bound([rec.id, 0], [rec.id, Number.MAX_SAFE_INTEGER]);
          evTx.objectStore(STORE_NAME).delete(range);
          metaStore.put(normalizeRecordingRecord({ ...metaNow, hasStoredMedia: false, storedBytes: 0 }, metaNow));
          totalStoredBytes = Math.max(0, totalStoredBytes - rec.storedBytes);
          evictedBytes += Math.max(rec.storedBytes, 1);
          evictedCount++;
        }
        await evDone;
      } catch {
        // ignore per-recording eviction failures
      }
    }
  }

  return { orphanCount: orphanIds.size, evictedCount, evictedBytes, remainingStoredBytes: totalStoredBytes };
}
