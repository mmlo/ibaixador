import test from 'node:test';
import assert from 'node:assert/strict';

import { openWritableFileInCustomDir } from '../shared/folder-writer.js';
import {
  appendRecordingChunk,
  putRecordingMeta,
  pruneRecordingStorage,
  readRecordingAsBlob,
} from '../shared/recording-store.js';

function createMockDirectoryHandle() {
  const dirs = new Map();
  const files = new Map();

  const makeDir = (prefix = '') => ({
    kind: 'directory',
    name: prefix || 'root',
    async queryPermission() {
      return 'granted';
    },
    async getDirectoryHandle(name, opts) {
      const key = prefix ? `${prefix}/${name}` : name;
      if (!dirs.has(key)) {
        if (!opts?.create) {
          const err = new Error('NotFoundError');
          err.name = 'NotFoundError';
          throw err;
        }
        dirs.set(key, makeDir(key));
      }
      return dirs.get(key);
    },
    async getFileHandle(name, opts) {
      // Simulate realistic async filesystem latency to expose TOCTOU races if unlocked
      await new Promise((r) => setTimeout(r, 5));
      const key = prefix ? `${prefix}/${name}` : name;
      if (!files.has(key)) {
        if (!opts?.create) {
          const err = new Error('NotFoundError');
          err.name = 'NotFoundError';
          throw err;
        }
        const entry = {
          name,
          key,
          data: [],
          async createWritable() {
            return {
              async write(chunk) {
                entry.data.push(chunk);
              },
              async close() {},
              async abort() {},
            };
          },
        };
        files.set(key, entry);
      }
      return files.get(key);
    },
  });

  return { root: makeDir(''), files, dirs };
}

function compareKeys(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const cmp = compareKeys(a[i], b[i]);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function keyInRange(key, range) {
  if (!range) return true;
  if (range.lower !== undefined && compareKeys(key, range.lower) < 0) return false;
  if (range.upper !== undefined && compareKeys(key, range.upper) > 0) return false;
  return true;
}

function installMockIndexedDb() {
  const databases = new Map();
  globalThis.IDBKeyRange = {
    bound(lower, upper) {
      return { lower, upper };
    },
  };
  const makeReq = () => ({ result: undefined, error: null, onsuccess: null, onerror: null });
  const extractKey = (meta, val) => (Array.isArray(meta.keyPath) ? meta.keyPath.map((k) => val[k]) : val[meta.keyPath]);

  const createFakeDb = (dbState) => ({
    objectStoreNames: { contains: (n) => dbState.stores.has(n) },
    createObjectStore(name, opts) {
      const meta = { name, keyPath: opts?.keyPath || 'id', rows: new Map(), indexes: new Set() };
      dbState.stores.set(name, meta);
      return { createIndex: (idx) => meta.indexes.add(idx) };
    },
    transaction(names) {
      const list = Array.isArray(names) ? names : [names];
      const tx = { oncomplete: null, onerror: null, error: null };
      let pending = 0;
      let doneScheduled = false;
      const maybeComplete = () => {
        if (pending === 0 && !doneScheduled) {
          doneScheduled = true;
          queueMicrotask(() => {
            if (pending === 0) tx.oncomplete?.({ target: tx });
            else doneScheduled = false;
          });
        }
      };
      const track = (fn) => {
        pending++;
        const req = makeReq();
        queueMicrotask(() => {
          try {
            req.result = fn();
            req.onsuccess?.({ target: req });
          } catch (err) {
            req.error = err;
            tx.error = err;
            req.onerror?.({ target: req });
            tx.onerror?.({ target: tx });
          } finally {
            pending--;
            maybeComplete();
          }
        });
        return req;
      };
      tx.objectStore = (name) => {
        if (!list.includes(name)) throw new Error(`Missing store ${name}`);
        const meta = dbState.stores.get(name);
        return {
          put: (v) => track(() => { const k = extractKey(meta, v); meta.rows.set(JSON.stringify(k), { key: k, value: v }); return k; }),
          get: (k) => track(() => meta.rows.get(JSON.stringify(k))?.value),
          delete: (k) =>
            track(() => {
              if (k && typeof k === 'object' && ('lower' in k || 'upper' in k)) {
                for (const [sk, row] of [...meta.rows.entries()]) {
                  if (keyInRange(row.key, k)) meta.rows.delete(sk);
                }
              } else {
                meta.rows.delete(JSON.stringify(k));
              }
            }),
          getAll: () => track(() => [...meta.rows.values()].map((r) => r.value)),
          getAllKeys: (range) => track(() => [...meta.rows.values()].filter((r) => keyInRange(r.key, range)).map((r) => r.key).sort(compareKeys)),
          openCursor: (range) => {
            pending++;
            const req = makeReq();
            const matched = [...meta.rows.values()].filter((r) => keyInRange(r.key, range)).sort((a, b) => compareKeys(a.key, b.key));
            let i = 0;
            const emit = () => {
              queueMicrotask(() => {
                if (i >= matched.length) {
                  req.result = null;
                  req.onsuccess?.({ target: req });
                  pending--;
                  maybeComplete();
                  return;
                }
                const row = matched[i++];
                req.result = {
                  key: row.key,
                  value: row.value,
                  delete: () => meta.rows.delete(JSON.stringify(row.key)),
                  continue: emit,
                };
                req.onsuccess?.({ target: req });
              });
            };
            emit();
            return req;
          },
        };
      };
      return tx;
    },
  });

  globalThis.indexedDB = {
    open(name, version = 1) {
      const req = makeReq();
      queueMicrotask(() => {
        let st = databases.get(name);
        const upgrade = !st || st.version < version;
        if (!st) {
          st = { name, version, stores: new Map() };
          databases.set(name, st);
        }
        const db = createFakeDb(st);
        req.result = db;
        if (upgrade) {
          st.version = version;
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

test('openWritableFileInCustomDir serializes concurrent allocations and sanitizes traversal/reserved names', async () => {
  const { root } = createMockDirectoryHandle();

  const [a, b, c] = await Promise.all([
    openWritableFileInCustomDir(root, ['youtube'], 'video.mp4'),
    openWritableFileInCustomDir(root, ['youtube'], 'video.mp4'),
    openWritableFileInCustomDir(root, ['youtube'], 'video.mp4'),
  ]);

  const names = [a.filename, b.filename, c.filename].sort();
  assert.deepEqual(names, ['video (1).mp4', 'video (2).mp4', 'video.mp4']);

  const safe = await openWritableFileInCustomDir(root, ['..', 'sub/dir', 'CON'], '../CON.artist.mp4');
  assert.equal(safe.writtenPath.includes('..'), false);
  assert.equal(/^CON(?:\.|$)/i.test(safe.filename), false, `Reserved filename was not neutralized: ${safe.filename}`);
});

test('pruneRecordingStorage garbage-collects leaked chunks for directDisk and hasStoredMedia=false records', async () => {
  installMockIndexedDb();

  await putRecordingMeta({
    id: 'rec_direct_disk',
    title: 'Direct Disk Video',
    directDisk: true,
    hasStoredMedia: false,
    bytesWritten: 1024,
    createdAt: Date.now(),
  });
  await appendRecordingChunk('rec_direct_disk', 0, new Uint8Array(256).fill(1));

  await putRecordingMeta({
    id: 'rec_stored_ok',
    title: 'Stored Video',
    directDisk: false,
    hasStoredMedia: true,
    bytesWritten: 512,
    createdAt: Date.now(),
  });
  await appendRecordingChunk('rec_stored_ok', 0, new Uint8Array(256).fill(2));

  await pruneRecordingStorage();

  const leakedBlob = await readRecordingAsBlob('rec_direct_disk', 'video/mp4');
  const validBlob = await readRecordingAsBlob('rec_stored_ok', 'video/mp4');
  assert.equal(leakedBlob ? leakedBlob.size : 0, 0, 'Chunks for directDisk / hasStoredMedia=false must be deleted by pruneRecordingStorage');
  assert.ok(validBlob && validBlob.size === 256, 'Chunks for valid stored recording must be preserved');
});
