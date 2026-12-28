import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function compareKeys(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
      const cmp = compareKeys(a[i], b[i]);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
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

  function makeReq() {
    return { result: undefined, error: null, onsuccess: null, onerror: null };
  }

  function resolveReq(req, value, onAfter) {
    queueMicrotask(() => {
      req.result = value;
      req.onsuccess?.({ target: req });
      onAfter?.();
    });
  }

  function extractKey(storeMeta, value) {
    if (Array.isArray(storeMeta.keyPath)) {
      return storeMeta.keyPath.map((k) => value[k]);
    }
    return value[storeMeta.keyPath];
  }

  function createFakeDb(dbState) {
    return {
      objectStoreNames: {
        contains: (name) => dbState.stores.has(name),
      },
      createObjectStore(name, opts) {
        const meta = {
          name,
          keyPath: opts?.keyPath || 'id',
          rows: new Map(), // serializedKey -> { key, value }
          indexes: new Set(),
        };
        dbState.stores.set(name, meta);
        return {
          createIndex(indexName) {
            meta.indexes.add(indexName);
          },
        };
      },
      transaction(names) {
        const list = Array.isArray(names) ? names : [names];
        const tx = { oncomplete: null, onerror: null, error: null };
        let pendingOps = 0;
        let scheduledComplete = false;

        const maybeComplete = () => {
          if (pendingOps === 0 && !scheduledComplete) {
            scheduledComplete = true;
            queueMicrotask(() => {
              if (pendingOps === 0) {
                tx.oncomplete?.({ target: tx });
              } else {
                scheduledComplete = false;
              }
            });
          }
        };

        const trackOp = (fn) => {
          pendingOps++;
          const req = makeReq();
          queueMicrotask(() => {
            try {
              const val = fn();
              req.result = val;
              req.onsuccess?.({ target: req });
            } catch (err) {
              req.error = err;
              tx.error = err;
              req.onerror?.({ target: req });
              tx.onerror?.({ target: tx });
            } finally {
              pendingOps--;
              maybeComplete();
            }
          });
          return req;
        };

        tx.objectStore = (name) => {
          if (!list.includes(name)) throw new Error(`Store ${name} not in transaction`);
          const meta = dbState.stores.get(name);
          if (!meta) throw new Error(`Store ${name} does not exist`);

          return {
            put(value) {
              return trackOp(() => {
                const key = extractKey(meta, value);
                meta.rows.set(JSON.stringify(key), { key, value });
                return key;
              });
            },
            get(key) {
              return trackOp(() => meta.rows.get(JSON.stringify(key))?.value);
            },
            getAll() {
              return trackOp(() => [...meta.rows.values()].map((entry) => entry.value));
            },
            delete(keyOrRange) {
              return trackOp(() => {
                if (keyOrRange && typeof keyOrRange === 'object' && ('lower' in keyOrRange || 'upper' in keyOrRange)) {
                  for (const [kStr, entry] of [...meta.rows.entries()]) {
                    if (keyInRange(entry.key, keyOrRange)) {
                      meta.rows.delete(kStr);
                    }
                  }
                } else {
                  meta.rows.delete(JSON.stringify(keyOrRange));
                }
              });
            },
            clear() {
              return trackOp(() => {
                meta.rows.clear();
              });
            },
            openCursor(range) {
              pendingOps++;
              const req = makeReq();
              const matched = [...meta.rows.values()]
                .filter((entry) => keyInRange(entry.key, range))
                .sort((a, b) => compareKeys(a.key, b.key));
              let idx = 0;

              const emitNext = () => {
                if (idx >= matched.length) {
                  resolveReq(req, null, () => {
                    pendingOps--;
                    maybeComplete();
                  });
                  return;
                }
                const curEntry = matched[idx++];
                const cursor = {
                  key: curEntry.key,
                  value: curEntry.value,
                  continue: () => emitNext(),
                };
                resolveReq(req, cursor);
              };

              emitNext();
              return req;
            },
          };
        };

        return tx;
      },
      close() {},
      onversionchange: null,
      onclose: null,
    };
  }

  globalThis.indexedDB = {
    open(name, version = 1) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        let state = databases.get(name);
        const needsUpgrade = !state || state.version < version;
        if (!state) {
          state = { version, stores: new Map() };
          databases.set(name, state);
        }
        const db = createFakeDb(state);
        req.result = db;
        if (needsUpgrade) {
          state.version = version;
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

installMockIndexedDb();

const store = await import('../shared/recording-store.js');
const favDb = await import('../shared/favorites-db.js');

test('recording-store persists ordered chunks and reads exact Blob per recordingId', async () => {
  await store.clearAllRecordings();

  await store.appendRecordingChunk('rec_1', 1, new Uint8Array([4, 5, 6]));
  await store.appendRecordingChunk('rec_1', 0, new Uint8Array([1, 2, 3]));
  await store.appendRecordingChunk('rec_2', 0, new Uint8Array([9, 8]));

  const blob1 = await store.readRecordingAsBlob('rec_1', 'video/mp4');
  assert.equal(blob1.type, 'video/mp4');
  assert.deepEqual([...new Uint8Array(await blob1.arrayBuffer())], [1, 2, 3, 4, 5, 6]);

  const blob2 = await store.readRecordingAsBlob('rec_2', 'video/webm');
  assert.equal(blob2.type, 'video/webm');
  assert.deepEqual([...new Uint8Array(await blob2.arrayBuffer())], [9, 8]);
});

test('stashRecordingFileHandle preserves fileHandle on putRecordingMeta without exposing stub rows', async () => {
  await store.clearAllRecordings();
  const fakeHandle = { name: 'live_stream.mp4', kind: 'file' };

  await store.stashRecordingFileHandle('rec_disk_1', fakeHandle);
  assert.deepEqual(await store.getAllRecordings(), []);
  assert.equal(await store.getRecordingMeta('rec_disk_1'), null);

  const saved = await store.putRecordingMeta({
    id: 'rec_disk_1',
    title: 'Live Test',
    filename: 'live_stream.mp4',
    directDisk: true,
    hasStoredMedia: false,
    bytesWritten: 2048,
    durationSec: 12,
    createdAt: 1000,
  });

  assert.equal(saved.isSavedRecording, true);
  assert.equal(saved.fileHandle, fakeHandle);
  assert.equal(saved.storedBytes, 0);
  assert.equal(saved.durationMs, 12000);

  const all = await store.getAllRecordings();
  assert.equal(all.length, 1);
  assert.equal(all[0].fileHandle, fakeHandle);
});

test('updateRecordingMeta, ordering, deleteRecording and clearAllRecordings work atomically', async () => {
  await store.clearAllRecordings();

  await store.appendRecordingChunk('rec_a', 0, new Uint8Array([10, 20]));
  await store.putRecordingMeta({
    id: 'rec_a',
    title: 'Older Live',
    filename: 'older.mp4',
    bytesWritten: 1000,
    hasStoredMedia: true,
    createdAt: 1000,
  });

  await store.appendRecordingChunk('rec_b', 0, new Uint8Array([30, 40, 50]));
  await store.putRecordingMeta({
    id: 'rec_b',
    title: 'Newer Clip',
    filename: 'newer.mp4',
    isClip: true,
    bytesWritten: 2500,
    hasStoredMedia: true,
    createdAt: 2000,
  });

  const updated = await store.updateRecordingMeta('rec_a', {
    thumbDataUrl: 'data:image/webp;base64,AAAA',
    width: 1920,
    height: 1080,
    durationMs: 45000,
  });
  assert.equal(updated.isSavedRecording, true);
  assert.equal(updated.width, 1920);
  assert.equal(updated.height, 1080);
  assert.equal(updated.thumbDataUrl, 'data:image/webp;base64,AAAA');

  const ordered = await store.getAllRecordings();
  assert.deepEqual(ordered.map((r) => r.id), ['rec_b', 'rec_a']);

  await store.deleteRecording('rec_a');
  const afterDelete = await store.getAllRecordings();
  assert.deepEqual(afterDelete.map((r) => r.id), ['rec_b']);

  const deletedBlob = await store.readRecordingAsBlob('rec_a', 'video/mp4');
  assert.equal(deletedBlob.size, 0);
  const survivingBlob = await store.readRecordingAsBlob('rec_b', 'video/mp4');
  assert.deepEqual([...new Uint8Array(await survivingBlob.arrayBuffer())], [30, 40, 50]);

  await store.clearAllRecordings();
  assert.deepEqual(await store.getAllRecordings(), []);
  assert.equal((await store.readRecordingAsBlob('rec_b', 'video/mp4')).size, 0);
});

test('clip/recording saves stay isolated from full-item downloads, player bar stays single-row, and Lightbox shows active BG download progress', () => {
  const html = fs.readFileSync(path.join(rootDir, 'ui/gallery.html'), 'utf8');
  const css = fs.readFileSync(path.join(rootDir, 'ui/gallery.css'), 'utf8');
  const galleryJs = fs.readFileSync(path.join(rootDir, 'ui/gallery.js'), 'utf8');
  const audioJs = fs.readFileSync(path.join(rootDir, 'ui/audio-player.js'), 'utf8');
  const swJs = fs.readFileSync(path.join(rootDir, 'background/service-worker.js'), 'utf8');

  // 1. Lightbox progress banner elements exist inside #lightbox
  const lbStart = html.indexOf('id="lightbox"');
  const lbFooter = html.indexOf('class="lightbox-footer"', lbStart);
  assert.ok(lbStart >= 0 && lbFooter > lbStart);
  const lbHeadSlice = html.slice(lbStart, lbFooter);
  assert.match(lbHeadSlice, /id="lb-progress-wrap"/);
  assert.match(lbHeadSlice, /id="lb-progress-text"/);
  assert.match(lbHeadSlice, /id="lb-progress-fill"/);
  assert.match(lbHeadSlice, /id="lb-cancel-job"/);

  // 2. Single-row player controls bar with trimToggleBtn before speedBtn / fsBtn
  assert.match(css, /\.lb-controls-row\s*\{[^}]*flex-wrap:\s*nowrap;/s);
  assert.match(css, /\.lb-audio-select\s*\{[^}]*flex:\s*0\s+1\s+\d+px;/s);
  assert.match(css, /\.lb-vol-slider\s*\{[^}]*flex:\s*0\s+1\s+\d+px;/s);
  const videoJs = fs.readFileSync(path.join(rootDir, 'ui/video-player.js'), 'utf8');
  const clipJs = fs.readFileSync(path.join(rootDir, 'ui/clip-recorder.js'), 'utf8');
  const lbJs = fs.readFileSync(path.join(rootDir, 'ui/lightbox-view.js'), 'utf8');
  const cardsJs = fs.readFileSync(path.join(rootDir, 'ui/media-cards.js'), 'utf8');
  const videoAppendMatch = videoJs.match(/controlsRow\.append\(([\s\S]*?)\);/);
  assert.ok(videoAppendMatch, 'Expected controlsRow.append in ui/video-player.js');
  assert.ok(
    videoAppendMatch[1].indexOf('trimToggleBtn') < videoAppendMatch[1].indexOf('speedBtn') &&
      videoAppendMatch[1].indexOf('speedBtn') < videoAppendMatch[1].indexOf('fsBtn'),
    'trimToggleBtn must come before speedBtn and fsBtn so Fullscreen stays anchored on the right'
  );
  const audioAppendMatch = audioJs.match(/controlsRow\.append\(([\s\S]*?)\);/);
  assert.ok(audioAppendMatch, 'Expected controlsRow.append in ui/audio-player.js');
  assert.ok(
    audioAppendMatch[1].indexOf('trimToggleBtn') < audioAppendMatch[1].indexOf('speedBtn'),
    'Audio player trimToggleBtn must come before speedBtn'
  );

  // 3. Clip jobs and stream/tab recordings never mark full media items via recordDownload
  const recMgrJs = fs.readFileSync(path.join(rootDir, 'background/recording-manager.js'), 'utf8');
  const dlJobsJs = fs.readFileSync(path.join(rootDir, 'background/download-jobs.js'), 'utf8');
  assert.match(dlJobsJs, /allRunningJobs/);
  for (const fnName of ['startNativeBackgroundRecording', 'finalizeBgTabCapture', 'finalizeBgMseCapture']) {
    const fnStart = recMgrJs.indexOf(`function ${fnName}`);
    assert.ok(fnStart >= 0, `Expected ${fnName} in recording-manager.js`);
    const nextPersist = recMgrJs.indexOf('await persistCompletedRecording(', fnStart);
    assert.ok(nextPersist > fnStart);
    const bodyBeforePersist = recMgrJs.slice(fnStart, nextPersist);
    assert.ok(
      !bodyBeforePersist.includes('recordDownload('),
      `${fnName} must not mark parent item as downloaded via recordDownload`
    );
  }
  const offDoneStart = swJs.indexOf("msg.type === 'OFFSCREEN_RECORDING_DONE'");
  const offDonePersist = swJs.indexOf('await persistCompletedRecording(', offDoneStart);
  assert.ok(offDoneStart >= 0 && offDonePersist > offDoneStart);
  assert.ok(
    !swJs.slice(offDoneStart, offDonePersist).includes('recordDownload('),
    'OFFSCREEN_RECORDING_DONE must not mark parent item as downloaded via recordDownload'
  );

  // 4. gallery/clip-recorder/lightbox pass skipRecord on clips, prune stale clip download records, and sync Lightbox progress
  const combinedUiSrc = `${galleryJs}\n${clipJs}\n${lbJs}\n${cardsJs}`;
  assert.ok((combinedUiSrc.match(/skipRecord:\s*true/g) || []).length >= 5, 'Expected skipRecord: true on all clip requests');
  assert.match(galleryJs, /CLIP_OR_LIVE_DL_FILENAME_RE/);
  assert.match(galleryJs, /function syncLightboxDownloadState\(/);

  // 5. Audio-only extraction on video skips recordDownload, clip counter, hover re-download label, and history reset UI
  assert.match(dlJobsJs, /isAudioOnlyOnVideo/);
  assert.match(dlJobsJs, /if\s*\(item\.id\s*&&\s*!job\.skipRecord\s*&&\s*!isClipJob\s*&&\s*!isAudioOnlyOnVideo\)/);
  assert.match(html, /id="btn-clear-dl-history"/);
  assert.match(galleryJs, /function countSavedClipsForItem\(/);
  assert.match(cardsJs, /● Trecho \(\$\{savedClips\}\)/);
  assert.match(galleryJs, /Baixar de novo ↻/);
  assert.match(galleryJs, /btnClearDlHistory/);
});

test('recording-store persists itemId and favorites-db tracks downloadedVariants and resets Favorites on delete/clear', async () => {
  await store.clearAllRecordings();
  await favDb.clearDownloadHistory();

  // 1. recording-store preserves itemId for clip badges
  const rec = await store.putRecordingMeta({
    id: 'clip_item_1',
    itemId: 'yt:video:1EKzKrN3n1I',
    isClip: true,
    isLive: false,
    title: 'Trecho teste',
    filename: 'video_clip_00m10s-00m20s.mp4',
    bytesWritten: 1024,
    hasStoredMedia: true,
    createdAt: 3000,
  });
  assert.equal(rec.itemId, 'yt:video:1EKzKrN3n1I');
  const allRecs = await store.getAllRecordings();
  assert.equal(allRecs[0].itemId, 'yt:video:1EKzKrN3n1I');

  // 2. favorites-db accumulates downloadedVariants across presets/audio tracks
  await favDb.putFavorite({
    id: 'yt:video:abc123',
    kind: 'video',
    siteKey: 'youtube',
    title: 'Test Video',
    pageUrl: 'https://www.youtube.com/watch?v=abc123',
    mediaUrl: 'https://www.youtube.com/watch?v=abc123',
    downloaded: false,
  });
  await favDb.putFavorite({
    id: 'yt:video:def456',
    kind: 'video',
    siteKey: 'youtube',
    title: 'Second Video',
    pageUrl: 'https://www.youtube.com/watch?v=def456',
    mediaUrl: 'https://www.youtube.com/watch?v=def456',
    downloaded: false,
  });

  await favDb.recordDownload({
    id: 'yt:video:abc123',
    url: 'https://www.youtube.com/watch?v=abc123',
    siteKey: 'youtube',
    filename: 'test_1080p_pt.mp4',
    variantKey: 'best',
    audioTrackId: 'pt-BR.4',
    isDefaultVariant: true,
    isDefaultAudio: true,
  });
  await favDb.recordDownload({
    id: 'yt:video:abc123',
    url: 'https://www.youtube.com/watch?v=abc123',
    siteKey: 'youtube',
    filename: 'test_720p_en.mp4',
    variantKey: '720p',
    audioTrackId: 'en.3',
    isDefaultVariant: false,
    isDefaultAudio: false,
  });
  await favDb.recordDownload({
    id: 'yt:video:def456',
    url: 'https://www.youtube.com/watch?v=def456',
    siteKey: 'youtube',
    filename: 'second_1080p.mp4',
    variantKey: 'best',
    isDefaultVariant: true,
    isDefaultAudio: true,
  });

  const dlMap1 = await favDb.getDownloadMap();
  assert.equal(dlMap1.get('yt:video:abc123')?.downloadedVariants?.length, 2);
  let favs = await favDb.getAllFavorites();
  assert.equal(favs.find((f) => f.id === 'yt:video:abc123')?.downloaded, true);
  assert.equal(favs.find((f) => f.id === 'yt:video:def456')?.downloaded, true);

  // 3. deleteDownloadsByIds atomically clears both STORE_DOWNLOADS and matching STORE_FAVORITES.downloaded
  await favDb.deleteDownloadsByIds(['yt:video:abc123']);
  const dlMap2 = await favDb.getDownloadMap();
  assert.equal(dlMap2.has('yt:video:abc123'), false);
  assert.equal(dlMap2.has('yt:video:def456'), true);
  favs = await favDb.getAllFavorites();
  assert.equal(favs.find((f) => f.id === 'yt:video:abc123')?.downloaded, false);
  assert.equal(favs.find((f) => f.id === 'yt:video:def456')?.downloaded, true);

  // 4. clearDownloadHistory clears all STORE_DOWNLOADS and resets all STORE_FAVORITES.downloaded
  await favDb.clearDownloadHistory();
  const dlMap3 = await favDb.getDownloadMap();
  assert.equal(dlMap3.size, 0);
  favs = await favDb.getAllFavorites();
  assert.equal(favs.find((f) => f.id === 'yt:video:def456')?.downloaded, false);
});

test('Phase 2: recording-store protects recent orphan chunks, accepts hasIndexedDbChunks, and updateFavoriteMeta preserves audio metadata', async () => {
  await store.clearAllRecordings();

  // 1. Recent orphan chunks are preserved when minOrphanAgeMs > 0, and pruned when minOrphanAgeMs = 0
  await store.appendRecordingChunk('orphan_recent_1', 0, new Uint8Array([1, 2, 3, 4]));
  const resProtected = await store.pruneRecordingStorage({
    activeRecordingIds: [],
    minOrphanAgeMs: 45 * 60 * 1000,
  });
  assert.equal(resProtected.orphanCount, 0);
  const stillThere = await store.readRecordingAsBlob('orphan_recent_1', 'video/mp4');
  assert.equal(stillThere.size, 4);

  const resPruned = await store.pruneRecordingStorage({
    activeRecordingIds: [],
    minOrphanAgeMs: 0,
  });
  assert.equal(resPruned.orphanCount, 1);
  const removed = await store.readRecordingAsBlob('orphan_recent_1', 'video/mp4');
  assert.equal(removed.size, 0);

  // 2. normalizeRecordingRecord backward-compat alias hasIndexedDbChunks -> hasStoredMedia
  const norm = store.normalizeRecordingRecord({
    id: 'clip_alias_1',
    hasIndexedDbChunks: true,
    bytesWritten: 512,
  });
  assert.equal(norm.hasStoredMedia, true);
  assert.equal(norm.storedBytes, 512);

  // 3. updateFavoriteMeta atomically updates title/tags/note while preserving sunoClipId/sunoEncrypted/downloaded
  await favDb.putFavorite({
    id: 'suno:clip:test-uuid',
    kind: 'audio',
    siteKey: 'suno',
    title: 'Original Track',
    pageUrl: 'https://suno.com/song/test-uuid',
    mediaUrl: 'https://cdn1.suno.ai/test-uuid.mp3',
    sunoClipId: '11111111-2222-3333-4444-555555555555',
    sunoEncrypted: true,
    downloaded: true,
    savedAt: 1234567,
  });

  const updated = await favDb.updateFavoriteMeta('suno:clip:test-uuid', {
    title: 'Renamed Track',
    collection: 'Playlist A',
    tags: ['synthwave'],
    note: 'Great track',
  });
  assert.equal(updated.title, 'Renamed Track');
  assert.equal(updated.collection, 'Playlist A');
  assert.equal(updated.sunoClipId, '11111111-2222-3333-4444-555555555555');
  assert.equal(updated.sunoEncrypted, true);
  assert.equal(updated.downloaded, true);
  assert.equal(updated.savedAt, 1234567);

  // 4. SVG data URLs are stripped from favorites
  const svgFav = await favDb.putFavorite({
    id: 'img:svg-test',
    kind: 'image',
    siteKey: 'example',
    title: 'SVG test',
    pageUrl: 'https://example.com/p',
    mediaUrl: 'data:image/svg+xml,<svg onload=alert(1)></svg>',
    thumbDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    iconUrl: 'data:image/svg+xml,<svg></svg>',
  });
  assert.equal(svgFav.mediaUrl, '');
  assert.equal(svgFav.thumbDataUrl, '');
  assert.equal(svgFav.iconUrl, '');
});

test('P0: importFavoritesJson enforces schema/tag/count limits and strips foreign downloadId and tracking icons', async () => {
  await assert.rejects(
    () =>
      favDb.importFavoritesJson(
        JSON.stringify({
          favorites: Array.from({ length: 5001 }, (_, i) => ({
            id: `fav:${i}`,
            pageUrl: 'https://example.com/p',
          })),
        })
      ),
    /5000|5\.000|limite/i
  );

  const manyTags = Array.from({ length: 60 }, (_, i) => `tag_${i}_${'x'.repeat(60)}`);
  const payload = JSON.stringify({
    favorites: [
      { id: '   ', pageUrl: 'https://example.com/blank' },
      {
        id: 'imported:1',
        kind: { evil: true },
        engine: 'evil-engine',
        pageUrl: 'https://example.com/post',
        mediaUrl: 'https://cdn.example.com/img.jpg',
        iconUrl: 'https://tracker.evil.example/pixel.png',
        fallbackFaviconUrl: 'icons/../../secret.png',
        tags: manyTags,
        downloaded: true,
        downloadId: 999,
        localPath: '/etc/passwd',
      },
    ],
  });

  const count = await favDb.importFavoritesJson(payload);
  assert.equal(count, 1);

  const saved = await favDb.getFavorite('imported:1');
  assert.ok(saved);
  assert.equal(saved.kind, 'image');
  assert.equal(saved.engine, '');
  assert.equal(saved.downloaded, false);
  assert.equal(saved.downloadId, null);
  assert.equal(saved.localPath, '');
  assert.equal(saved.iconUrl, '');
  assert.equal(saved.fallbackFaviconUrl, '');
  assert.equal(saved.tags.length, 32);
  assert.ok(saved.tags.every((t) => t.length <= 48));
});

test('P0: pruneRecordingStorage never evicts undownloaded recordings (downloadId === null, directDisk === false)', async () => {
  await store.clearAllRecordings();

  await store.appendRecordingChunk('rec_undownloaded_1', 0, new Uint8Array(4000));
  await store.putRecordingMeta({
    id: 'rec_undownloaded_1',
    title: 'Clip Nunca Exportado',
    bytesWritten: 4000,
    storedBytes: 4000,
    downloadId: null,
    directDisk: false,
    hasStoredMedia: true,
    createdAt: Date.now() - 10_000,
  });

  await store.appendRecordingChunk('rec_downloaded_1', 0, new Uint8Array(4000));
  await store.putRecordingMeta({
    id: 'rec_downloaded_1',
    title: 'Clip Já Baixado',
    bytesWritten: 4000,
    storedBytes: 4000,
    downloadId: 42,
    directDisk: false,
    hasStoredMedia: true,
    createdAt: Date.now() - 20_000,
  });

  // Set maxStoredBytes tiny (1000 bytes -> total 8000 > 2*maxStoredBytes):
  // downloaded clip may be evicted, undownloaded clip MUST be preserved
  const pruneRes = await store.pruneRecordingStorage({
    activeRecordingIds: [],
    maxStoredBytes: 1000,
    minOrphanAgeMs: 0,
  });
  assert.equal(pruneRes.evictedCount, 1);

  const undownloadedBlob = await store.readRecordingAsBlob('rec_undownloaded_1', 'video/mp4');
  assert.equal(undownloadedBlob.size, 4000, 'Undownloaded recording chunks must not be destroyed');

  const downloadedBlob = await store.readRecordingAsBlob('rec_downloaded_1', 'video/mp4');
  assert.equal(downloadedBlob.size, 0, 'Already-downloaded recording chunks should be evicted when over budget');
});
