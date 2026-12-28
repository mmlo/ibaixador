import './media-utils.js';
import { setSavedDirHandle } from './favorites-db.js';
import { safeMediaFetch } from './tab-fetch.js';

export async function pickCustomDirectory() {
  if (typeof window === 'undefined' || typeof window.showDirectoryPicker !== 'function') {
    throw new Error('Seletor de diretório indisponível neste contexto.');
  }
  const handle = await window.showDirectoryPicker({
    id: 'ibaixador-downloads',
    mode: 'readwrite',
    startIn: 'downloads',
  });
  await setSavedDirHandle(handle);
  return { ok: true, name: handle.name, handle };
}

export async function ensureDirPermission(handle, requestIfNeeded = true) {
  if (!handle) return 'denied';
  try {
    const perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm === 'granted') return 'granted';
    if (perm === 'prompt' && requestIfNeeded) {
      return await handle.requestPermission({ mode: 'readwrite' });
    }
    return perm;
  } catch {
    return 'denied';
  }
}

async function resolveUniqueFilename(dirHandle, filename) {
  const dotIdx = filename.lastIndexOf('.');
  const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';

  let candidate = filename;
  for (let i = 1; i < 999; i++) {
    try {
      await dirHandle.getFileHandle(candidate, { create: false });
      candidate = `${base} (${i})${ext}`;
    } catch (err) {
      if (err?.name === 'NotFoundError') {
        return candidate;
      }
      if (err?.name === 'TypeMismatchError') {
        candidate = `${base} (${i})${ext}`;
        continue;
      }
      throw err;
    }
  }
  return `${base}_${Date.now()}${ext}`;
}

let localAllocLock = Promise.resolve();

async function withCustomDirAllocLock(fn) {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return await navigator.locks.request('ibx-custom-dir-alloc', () => fn());
  }
  const prev = localAllocLock;
  let release;
  localAllocLock = new Promise((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function sanitizeFolderPart(raw) {
  const U = globalThis.IBaixadorUtils;
  const s = String(raw || '').trim();
  if (!s || s === '.' || s === '..') return '';
  if (U && typeof U.sanitizeSegment === 'function') {
    return U.sanitizeSegment(s, 72);
  }
  const cleaned = s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\.+/g, '.').replace(/^\.+|\.+$/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  return cleaned.slice(0, 72).replace(/[. _]+$/g, '');
}

function sanitizeTargetFilename(raw) {
  const U = globalThis.IBaixadorUtils;
  const s = String(raw || '').trim() || 'media.bin';
  if (U && typeof U.sanitizeFilename === 'function') {
    return U.sanitizeFilename(s);
  }
  const cleaned = s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '').trim();
  return cleaned || 'media.bin';
}

export async function openWritableFileInCustomDir(rootHandle, folders, filename) {
  if (!rootHandle) throw new Error('Diretório personalizado não configurado.');
  const safeFolders = [];
  for (const part of folders || []) {
    const cleanPart = sanitizeFolderPart(part);
    if (cleanPart) safeFolders.push(cleanPart);
  }
  const safeFilename = sanitizeTargetFilename(filename);

  const { dir, uniqueName, fileHandle } = await withCustomDirAllocLock(async () => {
    let targetDir = rootHandle;
    for (const part of safeFolders) {
      targetDir = await targetDir.getDirectoryHandle(part, { create: true });
    }
    const allocatedName = await resolveUniqueFilename(targetDir, safeFilename);
    const fh = await targetDir.getFileHandle(allocatedName, { create: true });
    return { dir: targetDir, uniqueName: allocatedName, fileHandle: fh };
  });

  let writable;
  try {
    writable = await fileHandle.createWritable();
  } catch (err) {
    await dir.removeEntry?.(uniqueName).catch(() => {});
    throw err;
  }
  const writtenPath = [...safeFolders, uniqueName].filter(Boolean).join('/');
  const cleanupOnError = async () => {
    await writable?.abort?.().catch(() => {});
    await dir.removeEntry?.(uniqueName).catch(() => {});
  };
  return { writable, writtenPath, filename: uniqueName, fileHandle, cleanupOnError };
}

export async function writeBlobToCustomDir(rootHandle, folders, filename, blob) {
  const info = await openWritableFileInCustomDir(rootHandle, folders, filename);
  try {
    await info.writable.write(blob);
    await info.writable.close();
  } catch (err) {
    await info.cleanupOnError().catch(() => {});
    throw err;
  }
  return { ok: true, writtenPath: info.writtenPath, filename: info.filename, fileHandle: info.fileHandle };
}

export async function readFileFromCustomDir(rootHandle, writtenPath) {
  if (!rootHandle || !writtenPath) return null;
  const parts = String(writtenPath).split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) return null;
  const filename = parts.pop();
  try {
    let dir = rootHandle;
    for (const part of parts) {
      dir = await dir.getDirectoryHandle(part, { create: false });
    }
    const fh = await dir.getFileHandle(filename, { create: false });
    return await fh.getFile();
  } catch {
    return null;
  }
}

export async function downloadUrlToCustomDir(rootHandle, folders, filename, url, signal) {
  try {
    const raw = String(url || '').trim();
    if (!raw) return { ok: false, error: 'URL inválida.' };
    let res;
    if (raw.startsWith('data:')) {
      const U = globalThis.IBaixadorUtils;
      if (!U || typeof U.isSafeMediaDataUrl !== 'function' || !U.isSafeMediaDataUrl(raw)) {
        return { ok: false, error: 'Tipo de data URL bloqueado por segurança.' };
      }
      res = await fetch(raw, { signal });
    } else if (raw.startsWith('blob:')) {
      const extBase = globalThis.IBaixadorBrowser?.getExtApi?.()?.runtime?.getURL?.('') || '';
      let extOrigin = '';
      try {
        extOrigin = extBase ? new URL(extBase).origin : '';
      } catch {
        extOrigin = '';
      }
      if (!extOrigin || !raw.startsWith(`blob:${extOrigin}/`)) {
        return { ok: false, error: 'Origem de blob URL não autorizada.' };
      }
      res = await fetch(raw, { signal });
    } else if (/^https?:\/\//i.test(raw)) {
      res = await safeMediaFetch(raw, { signal }, { allowPrivateNetwork: false });
    } else {
      return { ok: false, error: 'Protocolo de URL não permitido.' };
    }
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      return { ok: false, error: `HTTP ${res.status}` };
    }
    if (res.body && typeof res.body.pipeTo === 'function') {
      const info = await openWritableFileInCustomDir(rootHandle, folders, filename);
      try {
        await res.body.pipeTo(info.writable, signal ? { signal } : undefined);
        return { ok: true, writtenPath: info.writtenPath, filename: info.filename, fileHandle: info.fileHandle };
      } catch (err) {
        await info.cleanupOnError().catch(() => {});
        throw err;
      }
    }
    const blob = await res.blob();
    return await writeBlobToCustomDir(rootHandle, folders, filename, blob);
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    return { ok: false, error: String(err?.message || err) };
  }
}
