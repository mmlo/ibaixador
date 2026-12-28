import { createBrowserLiveRecorder } from '../shared/live-recorder.js';
import { createTabFallbackFetch, base64ToArrayBuffer } from '../shared/tab-fetch.js';
import { createMseMuxer } from '../shared/mse-muxer.js';
import {
  appendRecordingChunk,
  readRecordingAsBlob,
  deleteRecordingChunks,
  stashRecordingFileHandle,
} from '../shared/recording-store.js';
import { getSavedDirHandle } from '../shared/favorites-db.js';
import { openWritableFileInCustomDir, writeBlobToCustomDir, downloadUrlToCustomDir } from '../shared/folder-writer.js';
import {
  runYouTubeVodDownloadJob,
  runYouTubeClipDownloadJob,
  runHlsVodDownloadJob,
  runDirectMp4MediaJob,
} from '../shared/vod-download-jobs.js';

const B = globalThis.IBaixadorBrowser;
const ext = B.getExtApi();
const U = globalThis.IBaixadorUtils;

const activeRecorders = new Map(); // tabId -> { recorder, recordingId, starting, stopRequested }
const activeCaptures = new Map(); // tabId -> capture writer state
const activeMseCaptures = new Map(); // tabId -> mse muxer writer state
const activeVodJobs = new Map(); // jobId -> { controller }
const completingJobIds = new Set(); // jobId awaiting SW acknowledgement
const completingRecTabs = new Map(); // tabId -> recordingId awaiting SW acknowledgement
const pendingBlobUrls = new Map(); // key -> { blobUrl, tmpId, timerId }
let activeDirectWrites = 0;

function clearCompletingRecTab(tabId, recordingId) {
  if (completingRecTabs.get(tabId) === recordingId) {
    completingRecTabs.delete(tabId);
  }
}

async function sendRecordingTerminalMessage(payload) {
  const tabId = payload?.tabId;
  const recordingId = String(payload?.recordingId || '');
  if (tabId !== undefined && recordingId) {
    completingRecTabs.set(tabId, recordingId);
  }
  try {
    const res = await ext.runtime.sendMessage(payload).catch(() => null);
    if (!res?.ok && payload?.type === 'OFFSCREEN_RECORDING_DONE' && recordingId) {
      revokeTrackedBlob(recordingId);
    }
    return res;
  } finally {
    if (tabId !== undefined && recordingId) {
      clearCompletingRecTab(tabId, recordingId);
    }
  }
}

function revokeTrackedBlob(key) {
  const entry = pendingBlobUrls.get(key);
  if (!entry) return;
  pendingBlobUrls.delete(key);
  if (entry.timerId) clearTimeout(entry.timerId);
  try {
    URL.revokeObjectURL(entry.blobUrl);
  } catch {
    // ignore
  }
  if (entry.tmpId) {
    deleteRecordingChunks(entry.tmpId).catch(() => {});
  }
}

const MAX_INFLIGHT_CAPTURE_BYTES = 64 * 1024 * 1024;

function trackBlobUrl(key, blobUrl, tmpId = '') {
  const prev = pendingBlobUrls.get(key);
  if (prev) {
    if (prev.timerId) clearTimeout(prev.timerId);
    if (prev.blobUrl && prev.blobUrl !== blobUrl) {
      try {
        URL.revokeObjectURL(prev.blobUrl);
      } catch {
        // ignore
      }
    }
    if (prev.tmpId && prev.tmpId !== tmpId) {
      deleteRecordingChunks(prev.tmpId).catch(() => {});
    }
  }
  const timerId = setTimeout(() => revokeTrackedBlob(key), 30 * 60 * 1000);
  pendingBlobUrls.set(key, { blobUrl, tmpId, timerId });
}

function formatWriteError(err) {
  const name = String(err?.name || '');
  const msg = String(err?.message || err || 'Erro ao gravar dados no armazenamento local.');
  if (name === 'QuotaExceededError' || /quota/i.test(msg)) {
    return 'Espaço insuficiente no armazenamento do navegador para continuar a gravação.';
  }
  return msg;
}

function failCaptureWriter(map, entry, err, { awaitChain = true } = {}) {
  if (!entry || entry.failed) return;
  entry.failed = true;
  entry.writeError = err;
  if (map.get(entry.tabId)?.recordingId === entry.recordingId) {
    map.delete(entry.tabId);
  }
  activeDirectWrites++;
  (async () => {
    try {
      if (awaitChain && entry.chunkChain) {
        await entry.chunkChain.catch(() => {});
      }
      if (entry.writableInfo?.cleanupOnError) {
        await entry.writableInfo.cleanupOnError().catch(() => {});
      } else if (entry.writableInfo?.writable) {
        await entry.writableInfo.writable.abort?.().catch(() => {});
      }
      await deleteRecordingChunks(entry.recordingId).catch(() => {});
      await sendRecordingTerminalMessage({
        type: 'OFFSCREEN_RECORDING_ERROR',
        tabId: entry.tabId,
        recordingId: entry.recordingId,
        error: formatWriteError(err),
      });
    } finally {
      activeDirectWrites = Math.max(0, activeDirectWrites - 1);
    }
  })();
}

window.addEventListener('pagehide', () => {
  for (const entry of activeVodJobs.values()) {
    try { entry.controller?.abort?.(); } catch { /* ignore */ }
  }
  for (const recEntry of activeRecorders.values()) {
    try { recEntry.recorder?.stop?.(); } catch { /* ignore */ }
  }
  for (const map of [activeCaptures, activeMseCaptures]) {
    for (const entry of map.values()) {
      entry.failed = true;
      entry.writableInfo?.writable?.abort?.().catch(() => {});
    }
  }
});

async function runOffscreenRecording(msg, slot) {
  const {
    tabId,
    recordingId,
    hlsUrl,
    fallbackHlsUrl,
    pageUrl,
    filenameStem,
    baseSubfolder,
    organizeBySite,
    organizeByAuthor,
    siteKey,
    author,
    site,
    stamp,
  } = msg;

  let canDirectDisk = false;
  let customDirHandle = null;
  try {
    const saved = await getSavedDirHandle();
    if (saved && typeof saved.queryPermission === 'function') {
      const perm = await saved.queryPermission({ mode: 'readwrite' });
      if (perm === 'granted') {
        customDirHandle = saved;
        canDirectDisk = true;
      }
    }
  } catch {
    // fallback to IndexedDB
  }

  const baseName = `${filenameStem || 'stream'}_live_${stamp || Date.now()}`;
  let chunkSeq = 0;
  let lastProgressAt = 0;

  let openedFileInfo = null;
  let recorder = null;
  try {
    const openWritable = canDirectDisk && customDirHandle
    ? async (extName) => {
        try {
          const fn = U.sanitizeFilename(`${baseName}.${extName}`, extName);
          const segs = U.buildDownloadSegments(
            { url: hlsUrl, site: site || siteKey, author: author || '', ext: extName, filename: fn },
            {
              baseSubfolder: baseSubfolder ?? 'iBaixador',
              organizeBySite: organizeBySite !== false,
              organizeByAuthor: Boolean(organizeByAuthor),
              useCustomRoot: true,
            }
          );
          openedFileInfo = await openWritableFileInCustomDir(customDirHandle, segs.folders, segs.filename);
          return openedFileInfo;
        } catch {
          openedFileInfo = null;
          return null;
        }
      }
    : undefined;

  const fetchFn = tabId
    ? createTabFallbackFetch({
        allowPrivateNetwork: false,
        sendTabFetch: (req) =>
          ext.runtime
            .sendMessage({ type: 'PROXY_TAB_FETCH', tabId, ...req })
            .catch((err) => ({ ok: false, status: 0, tabGone: true, error: String(err?.message || err) })),
      })
    : undefined;

  const recorderInstance = createBrowserLiveRecorder({
    hlsUrl,
    fallbackHlsUrl: fallbackHlsUrl || '',
    allowPrivateNetwork: false,
    fetchFn,
    getLiveSubPlaylists: tabId
      ? async () => {
          const r = await ext.runtime.sendMessage({ type: 'GET_TAB_LIVE_STREAMS', tabId }).catch(() => null);
          return r?.liveSubPlaylists || [];
        }
      : undefined,
    onHostDiscovered: async (discoveredUrl) => {
      await ext.runtime.sendMessage({
        type: 'ENSURE_REFERER_RULE',
        url: discoveredUrl,
        referer: pageUrl || '',
      }).catch(() => {});
    },
    openWritable,
    onChunk: async (chunk) => {
      await appendRecordingChunk(recordingId, chunkSeq++, chunk);
    },
    onUpdateInitChunk: async (updatedInit) => {
      await appendRecordingChunk(recordingId, 0, updatedInit);
    },
    onUpdate: (upd) => {
      const now = Date.now();
      if (now - lastProgressAt < 850) return;
      lastProgressAt = now;
      ext.runtime.sendMessage({
        type: 'OFFSCREEN_RECORDING_PROGRESS',
        tabId,
        recordingId,
        status: 'recording',
        durationSec: upd.durationSec,
        bytesWritten: upd.bytesWritten,
        segmentsCount: upd.segmentsCount,
        hasAudioTrack: Boolean(upd.hasAudioTrack),
        hasSeparateAudio: Boolean(upd.hasSeparateAudio),
        directDisk: Boolean(upd.directDisk),
        ext: upd.ext || 'mp4',
      }).catch(() => {});
    },
  });

  recorder = recorderInstance;
  if (slot) {
    slot.recorder = recorder;
    slot.starting = false;
    if (slot.stopRequested) {
      recorder.stop();
    }
  } else {
    activeRecorders.set(tabId, { recorder, recordingId, starting: false, stopRequested: false });
  }
  } catch (setupErr) {
    if (activeRecorders.get(tabId)?.recordingId === recordingId) {
      activeRecorders.delete(tabId);
    }
    if (openedFileInfo?.cleanupOnError) {
      await openedFileInfo.cleanupOnError().catch(() => {});
    }
    await deleteRecordingChunks(recordingId).catch(() => {});
    await sendRecordingTerminalMessage({
      type: 'OFFSCREEN_RECORDING_ERROR',
      tabId,
      recordingId,
      error: String(setupErr?.message || setupErr || 'Falha ao iniciar gravador nativo.'),
    });
    return;
  }

  recorder
    .start()
    .then(async (result) => {
      completingRecTabs.set(tabId, recordingId);
      if (activeRecorders.get(tabId)?.recordingId === recordingId) {
        activeRecorders.delete(tabId);
      }
      const finalExt = result.ext || 'mp4';
      const fallbackFilename = U.sanitizeFilename(`${baseName}.${finalExt}`, finalExt);

      try {
        if (result.directDisk) {
          if (openedFileInfo?.fileHandle) {
            await stashRecordingFileHandle(recordingId, openedFileInfo.fileHandle).catch(() => {});
          }
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_DONE',
            tabId,
            recordingId,
            directDisk: true,
            filename: result.filename || fallbackFilename,
            relativePath: result.writtenPath
              ? `${customDirHandle?.name || ''}/${result.writtenPath}`
              : fallbackFilename,
            customDirSubpath: result.writtenPath || openedFileInfo?.writtenPath || '',
            bytesWritten: result.bytesWritten,
            durationSec: result.durationSec,
            hasAudioTrack: Boolean(result.hasAudioTrack),
            ext: finalExt,
            mimeType: result.mimeType || 'video/mp4',
          });
          return;
        }

        const blob = await readRecordingAsBlob(recordingId, result.mimeType || 'video/mp4');
        const blobUrl = URL.createObjectURL(blob);
        trackBlobUrl(recordingId, blobUrl);

        await sendRecordingTerminalMessage({
          type: 'OFFSCREEN_RECORDING_DONE',
          tabId,
          recordingId,
          directDisk: false,
          blobUrl,
          filename: fallbackFilename,
          bytesWritten: result.bytesWritten,
          durationSec: result.durationSec,
          hasAudioTrack: Boolean(result.hasAudioTrack),
          ext: finalExt,
          mimeType: result.mimeType || 'video/mp4',
        });
      } finally {
        clearCompletingRecTab(tabId, recordingId);
      }
    })
    .catch(async (err) => {
      completingRecTabs.set(tabId, recordingId);
      if (activeRecorders.get(tabId)?.recordingId === recordingId) {
        activeRecorders.delete(tabId);
      }
      try {
        if (openedFileInfo?.cleanupOnError) {
          await openedFileInfo.cleanupOnError().catch(() => {});
        }
        await deleteRecordingChunks(recordingId).catch(() => {});
        await sendRecordingTerminalMessage({
          type: 'OFFSCREEN_RECORDING_ERROR',
          tabId,
          recordingId,
          error: String(err?.message || err),
        });
      } finally {
        clearCompletingRecTab(tabId, recordingId);
      }
    });
}

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || !msg.type) return false;
  if (ext.runtime?.id && sender?.id !== ext.runtime.id) return false;
  if (sender?.tab) return false;
  if (sender?.url) {
    const swBase = ext.runtime?.getURL?.('background/') || '';
    const selfOffscreenUrl = ext.runtime?.getURL?.('ui/recorder-offscreen.html') || '';
    const isAllowedSenderUrl =
      (swBase && sender.url.startsWith(swBase)) ||
      (selfOffscreenUrl && sender.url === selfOffscreenUrl);
    if ((swBase || selfOffscreenUrl) && !isAllowedSenderUrl) {
      return false;
    }
  }

  const initQueueByTab = globalThis.__ibxOffscreenInitQueueByTab || (globalThis.__ibxOffscreenInitQueueByTab = new Map());
  const enqueueOffscreenTabInit = (tabId, fn) => {
    const prev = initQueueByTab.get(tabId) || Promise.resolve();
    const next = prev.then(fn, fn);
    initQueueByTab.set(tabId, next);
    next.finally(() => {
      if (initQueueByTab.get(tabId) === next) initQueueByTab.delete(tabId);
    });
    return next;
  };

  if (msg.type === 'OFFSCREEN_CAPTURE_INIT') {
    activeDirectWrites++;
    enqueueOffscreenTabInit(msg.tabId, async () => {
      let writableInfo = null;
      try {
        const {
          tabId,
          recordingId,
          pageUrl,
          filenameStem,
          baseSubfolder,
          organizeBySite,
          organizeByAuthor,
          siteKey,
          author,
          site,
          stamp,
        } = msg;
        const extName = msg.ext || 'webm';
        const mimeType = msg.mimeType || (extName === 'm4a' ? 'audio/mp4' : extName === 'mp4' ? 'video/mp4' : 'video/webm');
        const baseName = msg.baseName || `${filenameStem || 'stream'}_live_${stamp || Date.now()}`;
        let customDirHandle = null;
        let directDisk = false;

        try {
          const saved = await getSavedDirHandle();
          if (saved && typeof saved.queryPermission === 'function') {
            const perm = await saved.queryPermission({ mode: 'readwrite' });
            if (perm === 'granted') {
              customDirHandle = saved;
              const fn = U.sanitizeFilename(`${baseName}.${extName}`, extName);
              const segs = U.buildDownloadSegments(
                { url: pageUrl || '', site: site || siteKey, author: author || '', ext: extName, filename: fn },
                {
                  baseSubfolder: baseSubfolder ?? 'iBaixador',
                  organizeBySite: organizeBySite !== false,
                  organizeByAuthor: Boolean(organizeByAuthor),
                  useCustomRoot: true,
                }
              );
              writableInfo = await openWritableFileInCustomDir(customDirHandle, segs.folders, segs.filename);
              directDisk = Boolean(writableInfo?.writable);
            }
          }
        } catch {
          customDirHandle = null;
          writableInfo = null;
          directDisk = false;
        }

        const prevCapture = activeCaptures.get(tabId);
        if (prevCapture) {
          activeCaptures.delete(tabId);
          prevCapture.failed = true;
          await prevCapture.chunkChain?.catch?.(() => {});
          if (prevCapture.writableInfo?.cleanupOnError) {
            await prevCapture.writableInfo.cleanupOnError().catch(() => {});
          } else if (prevCapture.writableInfo?.writable) {
            await prevCapture.writableInfo.writable.abort?.().catch(() => {});
          }
          await deleteRecordingChunks(prevCapture.recordingId).catch(() => {});
        }

        activeCaptures.set(tabId, {
          tabId,
          recordingId,
          ext: extName,
          mimeType,
          baseName,
          customDirHandle,
          writableInfo,
          directDisk,
          chunkSeq: 0,
          bytesWritten: 0,
          queuedBytes: 0,
          durationSec: 0,
          hasAudioTrack: Boolean(msg.hasAudio),
          chunkChain: Promise.resolve(),
        });
        sendResponse({ ok: true, directDisk });
      } catch (err) {
        if (writableInfo?.cleanupOnError) {
          await writableInfo.cleanupOnError().catch(() => {});
        }
        sendResponse({ ok: false, error: formatWriteError(err) });
      } finally {
        activeDirectWrites = Math.max(0, activeDirectWrites - 1);
      }
    });
    return true;
  }

  if (msg.type === 'OFFSCREEN_CAPTURE_CHUNK') {
    const entry = activeCaptures.get(msg.tabId);
    if (!entry || entry.failed || (msg.recordingId && entry.recordingId !== msg.recordingId)) {
      sendResponse({ ok: false });
      return false;
    }
    const rawB64 = typeof msg.base64 === 'string' ? msg.base64 : '';
    const estBytes = Math.ceil((rawB64.length * 3) / 4);
    if (estBytes > MAX_INFLIGHT_CAPTURE_BYTES || (entry.queuedBytes || 0) + estBytes > MAX_INFLIGHT_CAPTURE_BYTES) {
      failCaptureWriter(activeCaptures, entry, new Error('Fila de gravação excedeu o limite de memória.'));
      sendResponse({ ok: false });
      return false;
    }
    let bytes;
    try {
      bytes = new Uint8Array(base64ToArrayBuffer(rawB64));
    } catch (err) {
      failCaptureWriter(activeCaptures, entry, err);
      sendResponse({ ok: false });
      return false;
    }
    if (bytes.byteLength > 0) {
      if ((entry.queuedBytes || 0) + bytes.byteLength > MAX_INFLIGHT_CAPTURE_BYTES) {
        failCaptureWriter(activeCaptures, entry, new Error('Fila de gravação excedeu o limite de memória.'));
        sendResponse({ ok: false });
        return false;
      }
      entry.queuedBytes = (entry.queuedBytes || 0) + bytes.byteLength;
      entry.chunkChain = entry.chunkChain
        .then(async () => {
          if (entry.failed) return;
          if (entry.directDisk && entry.writableInfo?.writable) {
            await entry.writableInfo.writable.write(bytes);
          } else {
            await appendRecordingChunk(entry.recordingId, entry.chunkSeq++, bytes);
          }
          entry.bytesWritten += bytes.byteLength;
          entry.durationSec = Math.max(entry.durationSec, Number(msg.durationSec) || 0);
          entry.hasAudioTrack = Boolean(msg.hasAudio ?? entry.hasAudioTrack);
        })
        .catch((err) => {
          failCaptureWriter(activeCaptures, entry, err, { awaitChain: false });
        })
        .finally(() => {
          entry.queuedBytes = Math.max(0, (entry.queuedBytes || 0) - bytes.byteLength);
        });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_CAPTURE_FINISH') {
    const entry = activeCaptures.get(msg.tabId);
    if (!entry || entry.failed || (msg.recordingId && entry.recordingId !== msg.recordingId)) {
      sendResponse({ ok: false });
      return false;
    }
    completingRecTabs.set(entry.tabId, entry.recordingId);
    if (activeCaptures.get(msg.tabId)?.recordingId === entry.recordingId) {
      activeCaptures.delete(msg.tabId);
    }
    (async () => {
      try {
        await entry.chunkChain.catch(() => {});
        if (entry.failed) {
          sendResponse({ ok: false });
          return;
        }
        const finalExt = msg.ext || entry.ext || 'webm';
        const finalMime = msg.mimeType || entry.mimeType || (finalExt === 'mp4' ? 'video/mp4' : 'video/webm');
        const fallbackFilename = U.sanitizeFilename(`${entry.baseName}.${finalExt}`, finalExt);
        const durationSec = Math.max(entry.durationSec, Number(msg.durationSec) || 0);
        const hasAudioTrack = Boolean(msg.hasAudio ?? entry.hasAudioTrack);

        if (entry.bytesWritten <= 0) {
          if (entry.writableInfo?.cleanupOnError) {
            await entry.writableInfo.cleanupOnError().catch(() => {});
          } else if (entry.writableInfo?.writable) {
            await entry.writableInfo.writable.abort?.().catch(() => {});
          }
          await deleteRecordingChunks(entry.recordingId).catch(() => {});
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_ERROR',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            error: 'Nenhum dado foi gravado da aba.',
          });
          sendResponse({ ok: false });
          return;
        }

        if (entry.directDisk && entry.writableInfo?.writable) {
          try {
            await entry.writableInfo.writable.close();
          } catch (err) {
            if (entry.writableInfo?.cleanupOnError) {
              await entry.writableInfo.cleanupOnError().catch(() => {});
            }
            await sendRecordingTerminalMessage({
              type: 'OFFSCREEN_RECORDING_ERROR',
              tabId: entry.tabId,
              recordingId: entry.recordingId,
              error: String(err?.message || err),
            });
            sendResponse({ ok: false });
            return;
          }
          if (entry.writableInfo.fileHandle) {
            await stashRecordingFileHandle(entry.recordingId, entry.writableInfo.fileHandle).catch(() => {});
          }
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_DONE',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            directDisk: true,
            filename: entry.writableInfo.filename || fallbackFilename,
            relativePath: entry.writableInfo.writtenPath
              ? `${entry.customDirHandle?.name || ''}/${entry.writableInfo.writtenPath}`
              : fallbackFilename,
            customDirSubpath: entry.writableInfo.writtenPath || '',
            bytesWritten: entry.bytesWritten,
            durationSec,
            hasAudioTrack,
            ext: finalExt,
            mimeType: finalMime,
          });
          sendResponse({ ok: true });
          return;
        }

        try {
          const blob = await readRecordingAsBlob(entry.recordingId, finalMime);
          const blobUrl = URL.createObjectURL(blob);
          trackBlobUrl(entry.recordingId, blobUrl);
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_DONE',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            directDisk: false,
            blobUrl,
            filename: fallbackFilename,
            bytesWritten: entry.bytesWritten,
            durationSec,
            hasAudioTrack,
            ext: finalExt,
            mimeType: finalMime,
          });
          sendResponse({ ok: true });
        } catch (err) {
          await deleteRecordingChunks(entry.recordingId).catch(() => {});
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_ERROR',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            error: String(err?.message || err),
          });
          sendResponse({ ok: false });
        }
      } finally {
        clearCompletingRecTab(entry.tabId, entry.recordingId);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_CAPTURE_ABORT') {
    const entry = activeCaptures.get(msg.tabId);
    if (!entry || (msg.recordingId && entry.recordingId !== msg.recordingId)) {
      sendResponse({ ok: false });
      return false;
    }
    entry.failed = true;
    activeCaptures.delete(msg.tabId);
    activeDirectWrites++;
    (async () => {
      try {
        await entry.chunkChain.catch(() => {});
        if (entry.writableInfo?.cleanupOnError) {
          await entry.writableInfo.cleanupOnError().catch(() => {});
        } else if (entry.writableInfo?.writable) {
          await entry.writableInfo.writable.abort?.().catch(() => {});
        }
        await deleteRecordingChunks(entry.recordingId).catch(() => {});
        sendResponse({ ok: true });
      } finally {
        activeDirectWrites = Math.max(0, activeDirectWrites - 1);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_MSE_INIT') {
    activeDirectWrites++;
    enqueueOffscreenTabInit(msg.tabId, async () => {
      const {
        tabId,
        recordingId,
        pageUrl,
        filenameStem,
        baseSubfolder,
        organizeBySite,
        organizeByAuthor,
        siteKey,
        author,
        site,
        stamp,
        videoContainer,
        audioContainer,
        hasAudio,
        videoInitBase64,
        audioInitBase64,
      } = msg;
      const baseName = `${filenameStem || 'stream'}_live_${stamp || Date.now()}`;
      const extName = 'mp4';
      const mimeType = 'video/mp4';
      let customDirHandle = null;
      let writableInfo = null;
      let directDisk = false;

      try {
      try {
        const saved = await getSavedDirHandle();
        if (saved && typeof saved.queryPermission === 'function') {
          const perm = await saved.queryPermission({ mode: 'readwrite' });
          if (perm === 'granted') {
            customDirHandle = saved;
            const fn = U.sanitizeFilename(`${baseName}.${extName}`, extName);
            const segs = U.buildDownloadSegments(
              { url: pageUrl || '', site: site || siteKey, author: author || '', ext: extName, filename: fn },
              {
                baseSubfolder: baseSubfolder ?? 'iBaixador',
                organizeBySite: organizeBySite !== false,
                organizeByAuthor: Boolean(organizeByAuthor),
                useCustomRoot: true,
              }
            );
            writableInfo = await openWritableFileInCustomDir(customDirHandle, segs.folders, segs.filename);
            directDisk = Boolean(writableInfo?.writable);
          }
        }
      } catch {
        customDirHandle = null;
        writableInfo = null;
        directDisk = false;
      }

      const muxer = createMseMuxer({
        videoContainer: videoContainer || 'mp4',
        audioContainer: audioContainer || '',
        hasAudio: Boolean(hasAudio && audioContainer),
      });

      const entry = {
        tabId,
        recordingId,
        muxer,
        ext: extName,
        mimeType,
        baseName,
        customDirHandle,
        writableInfo,
        directDisk,
        chunkSeq: 0,
        bytesWritten: 0,
        durationSec: 0,
        hasAudioTrack: Boolean(hasAudio && audioContainer),
        chunkChain: Promise.resolve(),
      };

      const writeOutputs = async (outputs) => {
        for (const chunk of outputs) {
          if (!chunk || chunk.byteLength === 0) continue;
          if (entry.directDisk && entry.writableInfo?.writable) {
            await entry.writableInfo.writable.write(chunk);
          } else {
            await appendRecordingChunk(entry.recordingId, entry.chunkSeq++, chunk);
          }
          entry.bytesWritten += chunk.byteLength;
        }
      };

      entry.writeOutputs = writeOutputs;

      const prevMse = activeMseCaptures.get(tabId);
      if (prevMse) {
        activeMseCaptures.delete(tabId);
        prevMse.failed = true;
        await prevMse.chunkChain?.catch?.(() => {});
        if (prevMse.writableInfo?.cleanupOnError) {
          await prevMse.writableInfo.cleanupOnError().catch(() => {});
        } else if (prevMse.writableInfo?.writable) {
          await prevMse.writableInfo.writable.abort?.().catch(() => {});
        }
        await deleteRecordingChunks(prevMse.recordingId).catch(() => {});
      }

      activeMseCaptures.set(tabId, entry);

      if (videoInitBase64) {
        const initOut = muxer.pushVideo(new Uint8Array(base64ToArrayBuffer(videoInitBase64)));
        entry.chunkChain = entry.chunkChain
          .then(() => (entry.failed ? undefined : writeOutputs(initOut)))
          .catch((err) => failCaptureWriter(activeMseCaptures, entry, err, { awaitChain: false }));
      }
      if (hasAudio && audioInitBase64) {
        const initAOut = muxer.pushAudio(new Uint8Array(base64ToArrayBuffer(audioInitBase64)));
        entry.chunkChain = entry.chunkChain
          .then(() => (entry.failed ? undefined : writeOutputs(initAOut)))
          .catch((err) => failCaptureWriter(activeMseCaptures, entry, err, { awaitChain: false }));
      }

      sendResponse({ ok: true, directDisk });
      } catch (initErr) {
        const curEntry = activeMseCaptures.get(tabId);
        if (curEntry && curEntry.recordingId === recordingId) {
          curEntry.failed = true;
          activeMseCaptures.delete(tabId);
        }
        if (writableInfo?.cleanupOnError) {
          await writableInfo.cleanupOnError().catch(() => {});
        } else if (writableInfo?.writable) {
          await writableInfo.writable.abort?.().catch(() => {});
        }
        await deleteRecordingChunks(recordingId).catch(() => {});
        sendResponse({ ok: false, error: formatWriteError(initErr) });
      } finally {
        activeDirectWrites = Math.max(0, activeDirectWrites - 1);
      }
    });
    return true;
  }

  if (msg.type === 'OFFSCREEN_MSE_CHUNK') {
    const entry = activeMseCaptures.get(msg.tabId);
    if (!entry || entry.failed || (msg.recordingId && entry.recordingId !== msg.recordingId)) {
      sendResponse({ ok: false });
      return false;
    }
    const rawB64 = typeof msg.base64 === 'string' ? msg.base64 : '';
    const estBytes = Math.ceil((rawB64.length * 3) / 4);
    if (estBytes > MAX_INFLIGHT_CAPTURE_BYTES || (entry.queuedBytes || 0) + estBytes > MAX_INFLIGHT_CAPTURE_BYTES) {
      failCaptureWriter(activeMseCaptures, entry, new Error('Fila de gravação MSE excedeu o limite de memória.'));
      sendResponse({ ok: false });
      return false;
    }
    let bytes;
    try {
      bytes = new Uint8Array(base64ToArrayBuffer(rawB64));
    } catch (err) {
      failCaptureWriter(activeMseCaptures, entry, err);
      sendResponse({ ok: false });
      return false;
    }
    if (bytes.byteLength > 0) {
      if ((entry.queuedBytes || 0) + bytes.byteLength > MAX_INFLIGHT_CAPTURE_BYTES) {
        failCaptureWriter(activeMseCaptures, entry, new Error('Fila de gravação MSE excedeu o limite de memória.'));
        sendResponse({ ok: false });
        return false;
      }
      entry.queuedBytes = (entry.queuedBytes || 0) + bytes.byteLength;
      entry.chunkChain = entry.chunkChain
        .then(async () => {
          if (entry.failed) return;
          const outputs =
            msg.track === 'audio' ? entry.muxer.pushAudio(bytes) : entry.muxer.pushVideo(bytes);
          await entry.writeOutputs(outputs);
          entry.durationSec = Math.max(entry.durationSec, Number(msg.durationSec) || 0);
          entry.hasAudioTrack = entry.muxer.hasAudioTrack() || Boolean(msg.hasAudio ?? entry.hasAudioTrack);
        })
        .catch((err) => {
          failCaptureWriter(activeMseCaptures, entry, err, { awaitChain: false });
        })
        .finally(() => {
          entry.queuedBytes = Math.max(0, (entry.queuedBytes || 0) - bytes.byteLength);
        });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_MSE_FINISH') {
    const entry = activeMseCaptures.get(msg.tabId);
    if (!entry || entry.failed || (msg.recordingId && entry.recordingId !== msg.recordingId)) {
      sendResponse({ ok: false });
      return false;
    }
    completingRecTabs.set(entry.tabId, entry.recordingId);
    if (activeMseCaptures.get(msg.tabId)?.recordingId === entry.recordingId) {
      activeMseCaptures.delete(msg.tabId);
    }
    (async () => {
      try {
        await entry.chunkChain.catch(() => {});
        if (entry.failed) {
          sendResponse({ ok: false });
          return;
        }
        const finalOutputs = entry.muxer.flush();
        try {
          await entry.writeOutputs(finalOutputs);
          const updatedInit = entry.muxer.getUpdatedInitSegment?.();
          if (updatedInit && updatedInit.byteLength > 0 && entry.bytesWritten >= updatedInit.byteLength) {
            if (entry.directDisk && entry.writableInfo?.writable) {
              await entry.writableInfo.writable.write({ type: 'write', position: 0, data: updatedInit });
            } else {
              await appendRecordingChunk(entry.recordingId, 0, updatedInit);
            }
          }
        } catch (err) {
          entry.failed = true;
          if (entry.writableInfo?.cleanupOnError) {
            await entry.writableInfo.cleanupOnError().catch(() => {});
          } else if (entry.writableInfo?.writable) {
            await entry.writableInfo.writable.abort?.().catch(() => {});
          }
          await deleteRecordingChunks(entry.recordingId).catch(() => {});
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_ERROR',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            error: formatWriteError(err),
          });
          sendResponse({ ok: false });
          return;
        }

        const fallbackFilename = U.sanitizeFilename(`${entry.baseName}.mp4`, 'mp4');
        const durationSec = Math.max(entry.durationSec, Number(msg.durationSec) || 0);
        const hasAudioTrack = entry.muxer.hasAudioTrack();

        if (entry.bytesWritten <= 0) {
          if (entry.writableInfo?.cleanupOnError) {
            await entry.writableInfo.cleanupOnError().catch(() => {});
          } else if (entry.writableInfo?.writable) {
            await entry.writableInfo.writable.abort?.().catch(() => {});
          }
          await deleteRecordingChunks(entry.recordingId).catch(() => {});
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_ERROR',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            error: 'Nenhum segmento MSE foi gravado. Reproduza o vídeo e tente novamente.',
          });
          sendResponse({ ok: false });
          return;
        }

        if (entry.directDisk && entry.writableInfo?.writable) {
          try {
            await entry.writableInfo.writable.close();
          } catch (err) {
            if (entry.writableInfo?.cleanupOnError) {
              await entry.writableInfo.cleanupOnError().catch(() => {});
            }
            await sendRecordingTerminalMessage({
              type: 'OFFSCREEN_RECORDING_ERROR',
              tabId: entry.tabId,
              recordingId: entry.recordingId,
              error: String(err?.message || err),
            });
            sendResponse({ ok: false });
            return;
          }
          if (entry.writableInfo.fileHandle) {
            await stashRecordingFileHandle(entry.recordingId, entry.writableInfo.fileHandle).catch(() => {});
          }
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_DONE',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            directDisk: true,
            filename: entry.writableInfo.filename || fallbackFilename,
            relativePath: entry.writableInfo.writtenPath
              ? `${entry.customDirHandle?.name || ''}/${entry.writableInfo.writtenPath}`
              : fallbackFilename,
            customDirSubpath: entry.writableInfo.writtenPath || '',
            bytesWritten: entry.bytesWritten,
            durationSec,
            hasAudioTrack,
            ext: 'mp4',
            mimeType: 'video/mp4',
          });
          sendResponse({ ok: true });
          return;
        }

        try {
          const blob = await readRecordingAsBlob(entry.recordingId, 'video/mp4');
          const blobUrl = URL.createObjectURL(blob);
          trackBlobUrl(entry.recordingId, blobUrl);
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_DONE',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            directDisk: false,
            blobUrl,
            filename: fallbackFilename,
            bytesWritten: entry.bytesWritten,
            durationSec,
            hasAudioTrack,
            ext: 'mp4',
            mimeType: 'video/mp4',
          });
          sendResponse({ ok: true });
        } catch (err) {
          await deleteRecordingChunks(entry.recordingId).catch(() => {});
          await sendRecordingTerminalMessage({
            type: 'OFFSCREEN_RECORDING_ERROR',
            tabId: entry.tabId,
            recordingId: entry.recordingId,
            error: String(err?.message || err),
          });
          sendResponse({ ok: false });
        }
      } finally {
        clearCompletingRecTab(entry.tabId, entry.recordingId);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_MSE_ABORT') {
    const entry = activeMseCaptures.get(msg.tabId);
    if (!entry || (msg.recordingId && entry.recordingId !== msg.recordingId)) {
      sendResponse({ ok: false });
      return false;
    }
    entry.failed = true;
    activeMseCaptures.delete(msg.tabId);
    activeDirectWrites++;
    (async () => {
      try {
        await entry.chunkChain.catch(() => {});
        if (entry.writableInfo?.cleanupOnError) {
          await entry.writableInfo.cleanupOnError().catch(() => {});
        } else if (entry.writableInfo?.writable) {
          await entry.writableInfo.writable.abort?.().catch(() => {});
        }
        await deleteRecordingChunks(entry.recordingId).catch(() => {});
        sendResponse({ ok: true });
      } finally {
        activeDirectWrites = Math.max(0, activeDirectWrites - 1);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_PING') {
    const completingRecList = [...completingRecTabs.entries()].map(([tabId, recordingId]) => ({
      tabId,
      recordingId: recordingId || '',
    }));
    sendResponse({
      ok: true,
      activeCount:
        activeRecorders.size +
        activeCaptures.size +
        activeMseCaptures.size +
        activeVodJobs.size +
        completingJobIds.size +
        completingRecTabs.size +
        pendingBlobUrls.size +
        activeDirectWrites,
      activeJobIds: [...new Set([...activeVodJobs.keys(), ...completingJobIds])],
      activeRecorders: [
        ...[...activeRecorders.entries()].map(([tabId, v]) => ({
          tabId,
          recordingId: v?.recordingId || '',
        })),
        ...completingRecList,
      ],
      activeCaptures: [...activeCaptures.entries()].map(([tabId, v]) => ({
        tabId,
        recordingId: v?.recordingId || '',
      })),
      activeMseCaptures: [...activeMseCaptures.entries()].map(([tabId, v]) => ({
        tabId,
        recordingId: v?.recordingId || '',
      })),
      pendingBlobKeys: [...pendingBlobUrls.keys()],
    });
    return false;
  }

  if (msg.type === 'OFFSCREEN_EXPORT_RECORDING_BLOB') {
    activeDirectWrites++;
    (async () => {
      try {
        const recId = String(msg.recordingId || '');
        if (!recId) {
          sendResponse({ ok: false, error: 'ID de gravação ausente.' });
          return;
        }
        const blob = await readRecordingAsBlob(recId, String(msg.mimeType || 'video/mp4'));
        if (!blob || blob.size === 0) {
          sendResponse({ ok: false, error: 'Arquivo não encontrado no armazenamento interno.' });
          return;
        }
        const blobUrl = URL.createObjectURL(blob);
        const blobKey = `exp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        trackBlobUrl(blobKey, blobUrl, msg.deleteTmpAfter ? recId : '');
        sendResponse({ ok: true, blobUrl, blobKey, byteLength: blob.size });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        activeDirectWrites = Math.max(0, activeDirectWrites - 1);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_CREATE_DATA_BLOB_URL') {
    try {
      const blob = B.dataUrlToBlob(msg.dataUrl || '');
      const blobUrl = URL.createObjectURL(blob);
      const blobKey = `data_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      trackBlobUrl(blobKey, blobUrl);
      sendResponse({ ok: true, blobUrl, blobKey });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
    return false;
  }

  if (msg.type === 'OFFSCREEN_WRITE_STORED_RECORDING') {
    activeDirectWrites++;
    (async () => {
      try {
        const recId = String(msg.recordingId || '');
        if (!recId) {
          sendResponse({ ok: false, error: 'ID de arquivo ausente.' });
          return;
        }
        const saved = await getSavedDirHandle();
        if (!saved || typeof saved.queryPermission !== 'function') {
          sendResponse({ ok: false, noCustomDir: true });
          return;
        }
        const perm = await saved.queryPermission({ mode: 'readwrite' });
        if (perm !== 'granted') {
          sendResponse({ ok: false, noCustomDir: true });
          return;
        }
        const blob = await readRecordingAsBlob(recId, String(msg.mimeType || 'application/octet-stream'));
        if (!blob || blob.size === 0) {
          sendResponse({ ok: false, error: 'Arquivo não encontrado no armazenamento interno.' });
          return;
        }
        const written = await writeBlobToCustomDir(
          saved,
          Array.isArray(msg.folders) ? msg.folders : [],
          String(msg.filename || 'media.bin'),
          blob
        );
        if (msg.deleteTmpAfter) {
          await deleteRecordingChunks(recId).catch(() => {});
        }
        sendResponse({
          ok: true,
          filename: written.filename || msg.filename,
          relativePath: written.writtenPath ? `${saved.name}/${written.writtenPath}` : written.filename,
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        activeDirectWrites = Math.max(0, activeDirectWrites - 1);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_WRITE_DIRECT_URL') {
    activeDirectWrites++;
    (async () => {
      try {
        const saved = await getSavedDirHandle();
        if (!saved || typeof saved.queryPermission !== 'function') {
          sendResponse({ ok: false, noCustomDir: true });
          return;
        }
        const perm = await saved.queryPermission({ mode: 'readwrite' });
        if (perm !== 'granted') {
          sendResponse({ ok: false, noCustomDir: true });
          return;
        }
        const res = await downloadUrlToCustomDir(
          saved,
          Array.isArray(msg.folders) ? msg.folders : [],
          String(msg.filename || 'media.bin'),
          String(msg.url || '')
        );
        if (res?.ok) {
          sendResponse({
            ok: true,
            filename: res.filename || msg.filename,
            relativePath: res.writtenPath ? `${saved.name}/${res.writtenPath}` : res.filename,
          });
        } else {
          sendResponse({ ok: false, error: res?.error || 'Falha ao gravar na pasta personalizada.' });
        }
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        activeDirectWrites = Math.max(0, activeDirectWrites - 1);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_START_VOD_JOB') {
    const job = msg.job || {};
    const jobId = String(job.jobId || `job_${Date.now()}`);
    if (activeVodJobs.has(jobId)) {
      sendResponse({ ok: false, error: 'Download já está em andamento.' });
      return false;
    }
    const controller = new AbortController();
    activeVodJobs.set(jobId, { controller });
    let lastProgAt = 0;

    const sendProgress = (progress) => {
      const now = Date.now();
      if (progress?.percent < 100 && now - lastProgAt < 350) return;
      lastProgAt = now;
      ext.runtime.sendMessage({
        type: 'OFFSCREEN_BG_JOB_UPDATE',
        jobId,
        tabId: job.tabId || 0,
        status: 'running',
        progress,
      }).catch(() => {});
    };

    (async () => {
      try {
        let result;
        if (job.jobType === 'youtube-vod') {
          result = await runYouTubeVodDownloadJob(job, {
            signal: controller.signal,
            ensureDnrRule: () => ext.runtime.sendMessage({ type: 'ENSURE_YOUTUBE_DNR_RULES' }).catch(() => {}),
            ensureMediaDnrRule: (clientUsed) =>
              ext.runtime.sendMessage({ type: 'ENSURE_YOUTUBE_MEDIA_RULE', clientUsed }).catch(() => {}),
            onProgress: sendProgress,
          });
        } else if (job.jobType === 'youtube-clip') {
          result = await runYouTubeClipDownloadJob(job, {
            signal: controller.signal,
            ensureDnrRule: () => ext.runtime.sendMessage({ type: 'ENSURE_YOUTUBE_DNR_RULES' }).catch(() => {}),
            ensureMediaDnrRule: (clientUsed) =>
              ext.runtime.sendMessage({ type: 'ENSURE_YOUTUBE_MEDIA_RULE', clientUsed }).catch(() => {}),
            onProgress: sendProgress,
          });
        } else if (job.jobType === 'hls-vod' || job.jobType === 'hls-clip') {
          const fetchFn = job.tabId
            ? createTabFallbackFetch({
                allowPrivateNetwork: false,
                sendTabFetch: (req) =>
                  ext.runtime
                    .sendMessage({ type: 'PROXY_TAB_FETCH', tabId: job.tabId, ...req })
                    .catch((err) => ({ ok: false, status: 0, tabGone: true, error: String(err?.message || err) })),
              })
            : undefined;
          result = await runHlsVodDownloadJob(
            { ...job, isClip: job.jobType === 'hls-clip' || Boolean(job.isClip) },
            {
              signal: controller.signal,
              fetchFn,
              onHostDiscovered: (discoveredUrl) =>
                ext.runtime.sendMessage({
                  type: 'ENSURE_REFERER_RULE',
                  url: discoveredUrl,
                  referer: job.pageUrl || '',
                }).catch(() => {}),
              onProgress: sendProgress,
            }
          );
        } else if (job.jobType === 'mp4-audio' || job.jobType === 'mp4-clip') {
          const fetchFn = job.tabId
            ? createTabFallbackFetch({
                allowPrivateNetwork: false,
                sendTabFetch: (req) =>
                  ext.runtime
                    .sendMessage({ type: 'PROXY_TAB_FETCH', tabId: job.tabId, ...req })
                    .catch((err) => ({ ok: false, status: 0, tabGone: true, error: String(err?.message || err) })),
              })
            : undefined;
          result = await runDirectMp4MediaJob(
            {
              ...job,
              audioOnly: job.jobType === 'mp4-audio' || Boolean(job.audioOnly),
              isClip: job.jobType === 'mp4-clip' || Boolean(job.isClip),
            },
            {
              signal: controller.signal,
              fetchFn,
              onHostDiscovered: (discoveredUrl) =>
                ext.runtime.sendMessage({
                  type: 'ENSURE_REFERER_RULE',
                  url: discoveredUrl,
                  referer: job.pageUrl || '',
                }).catch(() => {}),
              onProgress: sendProgress,
            }
          );
        } else {
          throw new Error(`Tipo de download desconhecido: ${job.jobType}`);
        }

        const blobKey = result.blobUrl ? `vod_${jobId}` : '';
        if (result.blobUrl) {
          trackBlobUrl(blobKey, result.blobUrl, result.tmpId || '');
        }
        completingJobIds.add(jobId);
        activeVodJobs.delete(jobId);
        try {
          const ack = await ext.runtime.sendMessage({
            type: 'OFFSCREEN_BG_JOB_UPDATE',
            jobId,
            tabId: job.tabId || 0,
            status: 'ready',
            blobKey,
            result,
          }).catch(() => null);
          if (!ack?.ok && blobKey) {
            revokeTrackedBlob(blobKey);
          }
        } finally {
          completingJobIds.delete(jobId);
        }
      } catch (err) {
        completingJobIds.add(jobId);
        activeVodJobs.delete(jobId);
        const aborted = err?.name === 'AbortError' || controller.signal.aborted;
        try {
          await ext.runtime.sendMessage({
            type: 'OFFSCREEN_BG_JOB_UPDATE',
            jobId,
            tabId: job.tabId || 0,
            status: aborted ? 'cancelled' : 'error',
            error: aborted ? 'Download cancelado.' : String(err?.message || err),
          }).catch(() => {});
        } finally {
          completingJobIds.delete(jobId);
        }
      }
    })();

    sendResponse({ ok: true, jobId });
    return false;
  }

  if (msg.type === 'OFFSCREEN_CANCEL_VOD_JOB') {
    const entry = activeVodJobs.get(String(msg.jobId || ''));
    if (entry?.controller) {
      try { entry.controller.abort(); } catch { /* ignore */ }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_START_RECORDING') {
    if (activeRecorders.has(msg.tabId)) {
      sendResponse({ ok: false, error: 'Já existe uma gravação ativa nesta aba.' });
      return false;
    }
    const slot = {
      recorder: null,
      recordingId: msg.recordingId || '',
      starting: true,
      stopRequested: false,
    };
    activeRecorders.set(msg.tabId, slot);
    runOffscreenRecording(msg, slot).catch((err) => {
      if (activeRecorders.get(msg.tabId)?.recordingId === slot.recordingId) {
        activeRecorders.delete(msg.tabId);
      }
      sendRecordingTerminalMessage({
        type: 'OFFSCREEN_RECORDING_ERROR',
        tabId: msg.tabId,
        recordingId: slot.recordingId,
        error: String(err?.message || err),
      });
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_STOP_RECORDING') {
    const entry = activeRecorders.get(msg.tabId);
    if (!entry || (msg.recordingId && entry.recordingId !== msg.recordingId)) {
      sendResponse({ ok: false, error: 'Gravador não encontrado nesta aba.' });
      return false;
    }
    entry.stopRequested = true;
    entry.recorder?.stop?.();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'OFFSCREEN_REVOKE_BLOB') {
    if (msg.recordingId) revokeTrackedBlob(msg.recordingId);
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
