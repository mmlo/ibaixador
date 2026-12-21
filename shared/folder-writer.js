import { setSavedDirHandle } from './favorites-db.js';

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
      throw err;
    }
  }
  return `${base}_${Date.now()}${ext}`;
}

export async function writeBlobToCustomDir(rootHandle, folders, filename, blob) {
  if (!rootHandle) throw new Error('Diretório personalizado não configurado.');
  let dir = rootHandle;
  for (const part of folders || []) {
    if (!part) continue;
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  const uniqueName = await resolveUniqueFilename(dir, filename);
  const fileHandle = await dir.getFileHandle(uniqueName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(blob);
    await writable.close();
  } catch (err) {
    await writable.abort?.().catch(() => {});
    throw err;
  }
  const writtenPath = [...(folders || []), uniqueName].filter(Boolean).join('/');
  return { ok: true, writtenPath, filename: uniqueName };
}

export async function downloadUrlToCustomDir(rootHandle, folders, filename, url, signal) {
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const blob = await res.blob();
    return await writeBlobToCustomDir(rootHandle, folders, filename, blob);
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
