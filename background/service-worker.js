import { sanitizePayloadPostUrls, createDnrController } from './dnr-rules.js';
import { isRecordingActiveStatus, makeTimestampStamp, createRecordingManager } from './recording-manager.js';
import { isSupportedHttpUrl, createTabMediaManager } from './tab-media.js';
import { createDownloadJobsManager } from './download-jobs.js';

import '../shared/browser-compat.js';
import '../shared/site-registry.js';
import '../shared/media-utils.js';
import { putFavorite, recordDownload, generateOfflineThumbnail, getSavedDirHandle } from '../shared/favorites-db.js';
import { fetchSunoDecryptedAudio, bytesToDataUrl } from '../shared/suno-decrypt.js';
import { base64ToArrayBuffer } from '../shared/tab-fetch.js';
import { YT_IOS_USER_AGENT, YT_VISIONOS_USER_AGENT, fetchYouTubeVodInfo } from '../shared/youtube-vod.js';
import {
  appendRecordingChunk,
  readRecordingAsBlob,
  deleteRecordingChunks,
  pruneRecordingStorage,
} from '../shared/recording-store.js';

const B = globalThis.IBaixadorBrowser;
const ext = B.getExtApi();
const U = globalThis.IBaixadorUtils;
const Sites = globalThis.IBaixadorSites;

const pendingBlobUrlsByDownloadId = new Map(); // downloadId -> { blobUrl, tmpId, timerId }
const pendingOffscreenBlobs = new Map(); // downloadId -> recordingId/blobKey
const recentTerminalDownloadIds = new Map(); // downloadId -> timestamp (resolves download() vs onChanged race)
const bgRecordersByTab = new Map(); // tabId -> { recorder, recordingId }
const bgCapturesByTab = new Map(); // tabId -> tab capture writer state (Firefox/non-offscreen)
const bgMseCapturesByTab = new Map(); // tabId -> mse muxer writer state (Firefox/non-offscreen)
const activeBgJobs = new Map(); // jobId -> { jobId, jobType, tabId, itemId, status, progress, backend, controller, job, error }
const activeBgBatchByTab = new Map(); // tabId -> { tabId, active, cancelled, done, total, currentTitle, items }
const injectedMainHookByTab = new Map(); // tabId -> Set<frameId>
const keepAlivePorts = new Set();
const captureQueueByTab = new Map(); // tabId -> Promise chain
const startingRecordingTabs = new Set(); // tabId lock during START_STREAM_RECORDING
const authorizedTempBlobs = new Map(); // tmpId -> { tabId, bytes, createdAt, timerId }
const ownDownloadIds = new Set(); // extension-initiated downloadIds
let bgKeepAliveTimer = null;
let bgNativeKeepAlivePort = null;
let bgNativeKeepAliveConnecting = false;
const firefoxKeepAliveCooldownByTab = new Map(); // tabId -> retryAfterTs
let firefoxKeepAliveRetryTimer = null;
const finalizingBgJobIds = new Set();
const finalizingRecTabs = new Set();
let offscreenCreating = null;
let offscreenClosing = null;
let inFlightOffscreenOps = 0;
let initialStateHydrationPromise = null;
let initialStateHydrated = false;
let reconcileOffscreenPromise = null;
const SUNO_IPC_INLINE_MAX_BYTES = 12 * 1024 * 1024;
const MAX_INFLIGHT_CAPTURE_BYTES = 64 * 1024 * 1024;
const MAX_TEMP_BLOB_TOTAL_BYTES = 512 * 1024 * 1024;
const ORPHAN_PRUNE_MIN_AGE_MS = 45 * 60 * 1000;
const BROWSER_REC_STALE_TTL_MS = 30 * 60 * 1000;
const BG_JOBS_STORAGE_KEY = 'ibx_active_bg_jobs';
const PENDING_OFFSCREEN_BLOBS_KEY = 'ibx_pending_offscreen_blobs';
const OWN_DOWNLOAD_IDS_KEY = 'ibx_own_download_ids';

function allocateAuthorizedTempBlob(tabId) {
  let totalActiveBytes = 0;
  for (const v of authorizedTempBlobs.values()) totalActiveBytes += Number(v?.bytes) || 0;
  if (totalActiveBytes >= MAX_TEMP_BLOB_TOTAL_BYTES || authorizedTempBlobs.size >= 8) {
    return '';
  }
  const randBytes = new Uint8Array(16);
  crypto.getRandomValues(randBytes);
  const hex = Array.from(randBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const tmpId = `blob_tmp_${hex}`;
  const timerId = setTimeout(() => {
    authorizedTempBlobs.delete(tmpId);
    syncBgKeepAliveHeartbeat();
    deleteRecordingChunks(tmpId).catch(() => {});
  }, 5 * 60 * 1000);
  authorizedTempBlobs.set(tmpId, { tabId: Number(tabId) || 0, bytes: 0, createdAt: Date.now(), timerId });
  syncBgKeepAliveHeartbeat();
  return tmpId;
}

function releaseAuthorizedTempBlob(tmpId, { deleteChunks = false } = {}) {
  const entry = authorizedTempBlobs.get(tmpId);
  if (entry) {
    if (entry.timerId) clearTimeout(entry.timerId);
    authorizedTempBlobs.delete(tmpId);
    syncBgKeepAliveHeartbeat();
  }
  if (deleteChunks && tmpId) {
    deleteRecordingChunks(tmpId).catch(() => {});
  }
}

function enqueueTabCaptureTask(tabId, fn) {
  const prev = captureQueueByTab.get(tabId) || Promise.resolve();
  const run = async () => {
    try {
      return await fn();
    } catch {
      return undefined;
    }
  };
  const next = prev.then(run, run);
  captureQueueByTab.set(tabId, next);
  next.finally(() => {
    if (captureQueueByTab.get(tabId) === next) {
      captureQueueByTab.delete(tabId);
    }
  });
  return next;
}

ext?.runtime?.onConnect?.addListener?.((port) => {
  const isTabKeepAlive =
    port?.name === 'ibx-capture-keepalive' &&
    (!ext.runtime?.id || port.sender?.id === ext.runtime.id) &&
    Boolean(port.sender?.tab?.id);
  const isUiKeepAlive = port?.name === 'ibx-ui-keepalive' && isExtensionUiSender(port.sender);
  if (!port || (!isTabKeepAlive && !isUiKeepAlive)) {
    try {
      port?.disconnect?.();
    } catch {
      // ignore
    }
    return;
  }
  keepAlivePorts.add(port);
  port.onDisconnect.addListener(() => {
    keepAlivePorts.delete(port);
    syncBgKeepAliveHeartbeat();
  });
});

async function ensureFirefoxNativeKeepAlivePort() {
  if (ext.offscreen?.createDocument || bgNativeKeepAlivePort || bgNativeKeepAliveConnecting) return;
  if (keepAlivePorts.size > 0 || typeof ext.tabs?.connect !== 'function') return;
  bgNativeKeepAliveConnecting = true;
  try {
    const candidateTabIds = [];
    for (const tid of bgRecordersByTab.keys()) candidateTabIds.push(tid);
    for (const tid of bgCapturesByTab.keys()) candidateTabIds.push(tid);
    for (const tid of bgMseCapturesByTab.keys()) candidateTabIds.push(tid);
    for (const j of activeBgJobs.values()) {
      if (j?.tabId > 0) candidateTabIds.push(j.tabId);
    }
    for (const b of activeBgBatchByTab.values()) {
      if (b?.active && b.tabId > 0) candidateTabIds.push(b.tabId);
    }
    if (typeof ext.tabs?.query === 'function') {
      const openTabs = await ext.tabs.query({ url: ['http://*/*', 'https://*/*'] }).catch(() => []);
      for (const t of openTabs || []) {
        if (t?.id > 0 && !candidateTabIds.includes(t.id)) candidateTabIds.push(t.id);
      }
      if (candidateTabIds.length === 0 && typeof ext.runtime?.getURL === 'function') {
        const extTabs = await ext.tabs.query({ url: ext.runtime.getURL('*') }).catch(() => []);
        for (const t of extTabs || []) {
          if (t?.id > 0 && !candidateTabIds.includes(t.id)) candidateTabIds.push(t.id);
        }
      }
    }
    const now = Date.now();
    for (const tid of candidateTabIds) {
      const cooldownUntil = firefoxKeepAliveCooldownByTab.get(tid) || 0;
      if (now < cooldownUntil) continue;
      const tabObj = await ext.tabs.get(tid).catch(() => null);
      if (!tabObj || !isSupportedHttpUrl(tabObj.url || '')) {
        firefoxKeepAliveCooldownByTab.set(tid, Date.now() + 30_000);
        continue;
      }
      try {
        const connectedAt = Date.now();
        const port = ext.tabs.connect(tid, { name: 'ibx-bg-keepalive' });
        bgNativeKeepAlivePort = port;
        port.onDisconnect.addListener(() => {
          if (bgNativeKeepAlivePort === port) bgNativeKeepAlivePort = null;
          if (Date.now() - connectedAt < 1500) {
            firefoxKeepAliveCooldownByTab.set(tid, Date.now() + 30_000);
          }
          if (!firefoxKeepAliveRetryTimer) {
            firefoxKeepAliveRetryTimer = setTimeout(() => {
              firefoxKeepAliveRetryTimer = null;
              syncBgKeepAliveHeartbeat();
            }, 600);
          }
        });
        break;
      } catch {
        firefoxKeepAliveCooldownByTab.set(tid, Date.now() + 30_000);
      }
    }
  } finally {
    bgNativeKeepAliveConnecting = false;
  }
}

function syncBgKeepAliveHeartbeat() {
  const hasNativeWork =
    bgRecordersByTab.size > 0 ||
    bgCapturesByTab.size > 0 ||
    bgMseCapturesByTab.size > 0 ||
    activeBgJobs.size > 0 ||
    pendingBlobUrlsByDownloadId.size > 0 ||
    pendingOffscreenBlobs.size > 0 ||
    authorizedTempBlobs.size > 0 ||
    [...activeRecordingsByTab.values()].some((r) => r && isRecordingActiveStatus(r.status)) ||
    [...activeBgBatchByTab.values()].some((b) => b && b.active);

  if (hasNativeWork) {
    if (!bgKeepAliveTimer) {
      bgKeepAliveTimer = setInterval(() => {
        try {
          const p = ext.runtime?.getPlatformInfo?.();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          // ignore
        }
        if (!ext.offscreen?.createDocument && !bgNativeKeepAlivePort) {
          ensureFirefoxNativeKeepAlivePort().catch(() => {});
        }
      }, 20_000);
    }
    if (!ext.offscreen?.createDocument) {
      ensureFirefoxNativeKeepAlivePort().catch(() => {});
    }
  } else {
    if (bgKeepAliveTimer) {
      clearInterval(bgKeepAliveTimer);
      bgKeepAliveTimer = null;
    }
    if (firefoxKeepAliveRetryTimer) {
      clearTimeout(firefoxKeepAliveRetryTimer);
      firefoxKeepAliveRetryTimer = null;
    }
    if (bgNativeKeepAlivePort) {
      try {
        bgNativeKeepAlivePort.disconnect();
      } catch {
        // ignore
      }
      bgNativeKeepAlivePort = null;
    }
  }
}

function persistActiveBgJobs() {
  if (!ext.storage?.session?.set) return;
  const doWrite = () => {
    const serialized = {};
    for (const [jid, entry] of activeBgJobs.entries()) {
      if (!entry || entry.backend !== 'offscreen' || entry.status !== 'running') continue;
      const rawJob = entry.job && typeof entry.job === 'object' ? entry.job : {};
      const slimJob = { ...rawJob };
      delete slimJob.vodInfo;
      delete slimJob.rawPlayerResponse;
      delete slimJob.playerResponse;
      delete slimJob.bytes;
      delete slimJob.buffer;
      if (slimJob.item && typeof slimJob.item === 'object') {
        const itCopy = { ...slimJob.item };
        delete itCopy.vodInfo;
        delete itCopy.rawPlayerResponse;
        if (typeof itCopy.url === 'string' && itCopy.url.startsWith('data:') && itCopy.url.length > 4096) itCopy.url = '';
        if (typeof itCopy.previewUrl === 'string' && itCopy.previewUrl.startsWith('data:') && itCopy.previewUrl.length > 4096) itCopy.previewUrl = '';
        slimJob.item = itCopy;
      }
      serialized[jid] = {
        jobId: entry.jobId,
        jobType: entry.jobType,
        tabId: entry.tabId,
        itemId: entry.itemId,
        presetKey: entry.presetKey || '',
        audioTrackId: entry.audioTrackId || '',
        title: entry.title || 'Download',
        status: entry.status,
        progress: entry.progress || { percent: 0, loadedBytes: 0, totalBytes: 0 },
        backend: entry.backend,
        manifestHosts: Array.isArray(entry.manifestHosts) ? entry.manifestHosts.slice(0, 32) : [],
        job: slimJob,
        updatedAt: Date.now(),
      };
    }
    ext.storage.session.set({ [BG_JOBS_STORAGE_KEY]: serialized }).catch?.(() => {});
  };
  if (initialStateHydrated) doWrite();
  else ensureActiveStateHydrated().then(doWrite, doWrite);
}

function normalizePendingOffscreenBlobEntry(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return { blobKey: raw, tmpId: '' };
  if (typeof raw === 'object' && raw.blobKey) {
    return { blobKey: String(raw.blobKey), tmpId: String(raw.tmpId || '') };
  }
  return null;
}

function persistPendingOffscreenBlobs() {
  if (!ext.storage?.session?.set) return;
  const doWrite = () => {
    const serialized = {};
    for (const [dlId, raw] of pendingOffscreenBlobs.entries()) {
      const entry = normalizePendingOffscreenBlobEntry(raw);
      if (typeof dlId === 'number' && entry?.blobKey) {
        serialized[String(dlId)] = entry;
      }
    }
    ext.storage.session.set({ [PENDING_OFFSCREEN_BLOBS_KEY]: serialized }).catch?.(() => {});
  };
  if (initialStateHydrated) doWrite();
  else ensureActiveStateHydrated().then(doWrite, doWrite);
}

function persistOwnDownloadIds() {
  if (!ext.storage?.session?.set) return;
  const doWrite = () => {
    const arr = [...ownDownloadIds].slice(-500);
    ext.storage.session.set({ [OWN_DOWNLOAD_IDS_KEY]: arr }).catch?.(() => {});
  };
  if (initialStateHydrated) doWrite();
  else ensureActiveStateHydrated().then(doWrite, doWrite);
}

function trackOwnDownloadId(dlId) {
  if (typeof dlId !== 'number') return;
  ownDownloadIds.add(dlId);
  while (ownDownloadIds.size > 500) {
    const oldest = ownDownloadIds.values().next().value;
    if (oldest === undefined) break;
    ownDownloadIds.delete(oldest);
  }
  persistOwnDownloadIds();
}

async function reconcileOffscreenState() {
  if (!ext.offscreen?.createDocument) return;
  if (offscreenCreating || inFlightOffscreenOps > 0 || startingRecordingTabs.size > 0) return;

  let hasOffscreenState = pendingOffscreenBlobs.size > 0;
  if (!hasOffscreenState) {
    for (const j of activeBgJobs.values()) {
      if (j?.backend === 'offscreen' && j.status === 'running') {
        hasOffscreenState = true;
        break;
      }
    }
  }
  if (!hasOffscreenState) {
    for (const r of activeRecordingsByTab.values()) {
      if (r?.backend === 'offscreen' && isRecordingActiveStatus(r.status)) {
        hasOffscreenState = true;
        break;
      }
    }
  }
  if (!hasOffscreenState) return;
  if (reconcileOffscreenPromise) return reconcileOffscreenPromise;

  reconcileOffscreenPromise = (async () => {
    try {
      let hasOffscreenDoc = false;
      if (ext.runtime?.getContexts) {
        const ctxs = await ext.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => []);
        hasOffscreenDoc = Array.isArray(ctxs) && ctxs.length > 0;
      } else {
        // Chrome < 116 lacks runtime.getContexts: probe offscreen directly before assuming gone
        const probe = await ext.runtime.sendMessage({ type: 'OFFSCREEN_PING' }).catch(() => null);
        if (!probe?.ok) return;
        hasOffscreenDoc = true;
      }
      let ping = hasOffscreenDoc
        ? await ext.runtime.sendMessage({ type: 'OFFSCREEN_PING' }).catch(() => null)
        : null;
      if (hasOffscreenDoc && !ping?.ok) {
        // Retry once on transient IPC failure while offscreen doc exists; never wipe state if still alive
        await new Promise((r) => setTimeout(r, 300));
        ping = await ext.runtime.sendMessage({ type: 'OFFSCREEN_PING' }).catch(() => null);
        if (!ping?.ok) return;
      }
      if (offscreenCreating || inFlightOffscreenOps > 0 || startingRecordingTabs.size > 0) return;

      const liveJobIds = new Set(Array.isArray(ping?.activeJobIds) ? ping.activeJobIds : []);
      const liveRecTabs = new Set();
      for (const list of [ping?.activeRecorders, ping?.activeCaptures, ping?.activeMseCaptures]) {
        for (const item of Array.isArray(list) ? list : []) {
          if (item && Number.isFinite(Number(item.tabId))) liveRecTabs.add(Number(item.tabId));
        }
      }
      const liveBlobKeys = new Set(Array.isArray(ping?.pendingBlobKeys) ? ping.pendingBlobKeys : []);

      let jobsChanged = false;
      for (const [jid, entry] of [...activeBgJobs.entries()]) {
        if (finalizingBgJobIds.has(jid)) continue;
        if (entry?.backend === 'offscreen' && entry.status === 'running' && !liveJobIds.has(jid)) {
          activeBgJobs.delete(jid);
          jobsChanged = true;
          try {
            entry.resolveWaiter?.({ ok: false, error: 'Download interrompido após reinício do navegador.' });
          } catch {
            // ignore
          }
        }
      }
      if (jobsChanged) persistActiveBgJobs();

      let recsChanged = false;
      for (const [tid, rec] of [...activeRecordingsByTab.entries()]) {
        if (finalizingRecTabs.has(tid)) continue;
        if (rec?.backend === 'offscreen' && isRecordingActiveStatus(rec.status) && !liveRecTabs.has(tid)) {
          activeRecordingsByTab.delete(tid);
          recsChanged = true;
          restoreBadgeForTab(tid);
        }
      }
      if (recsChanged) persistActiveRecordings();

      let blobsChanged = false;
      for (const [dlId, raw] of [...pendingOffscreenBlobs.entries()]) {
        const entry = normalizePendingOffscreenBlobEntry(raw);
        if (!entry || !liveBlobKeys.has(entry.blobKey)) {
          pendingOffscreenBlobs.delete(dlId);
          blobsChanged = true;
          if (entry?.tmpId) deleteRecordingChunks(entry.tmpId).catch(() => {});
        }
      }
      if (blobsChanged) persistPendingOffscreenBlobs();
      if (jobsChanged || recsChanged || blobsChanged) {
        syncBgKeepAliveHeartbeat();
        scheduleCloseOffscreenDocument(200);
      }
    } catch {
      // ignore reconciliation errors
    } finally {
      reconcileOffscreenPromise = null;
    }
  })();

  return reconcileOffscreenPromise;
}

function ensureActiveStateHydrated() {
  if (initialStateHydrated) return Promise.resolve();
  if (initialStateHydrationPromise) return initialStateHydrationPromise;
  initialStateHydrationPromise = (async () => {
    if (!ext.storage?.session?.get) {
      initialStateHydrated = true;
      return;
    }
    try {
      const data = await ext.storage.session.get([
        RECORDINGS_STORAGE_KEY,
        BG_JOBS_STORAGE_KEY,
        PENDING_OFFSCREEN_BLOBS_KEY,
        OWN_DOWNLOAD_IDS_KEY,
      ]);
      const recMap = data?.[RECORDINGS_STORAGE_KEY];
      if (recMap && typeof recMap === 'object') {
        for (const [tidStr, rec] of Object.entries(recMap)) {
          const tid = Number(tidStr);
          if (!Number.isFinite(tid) || activeRecordingsByTab.has(tid)) continue;
          if (!rec || !isRecordingActiveStatus(rec.status)) continue;
          if (
            (rec.mode === 'yt-vod-clip' || rec.mode === 'browser') &&
            Date.now() - (Number(rec.updatedAt || rec.startedAt) || 0) > BROWSER_REC_STALE_TTL_MS
          ) {
            continue;
          }
          if (
            rec.backend === 'bg-native' &&
            !bgRecordersByTab.has(tid) &&
            !bgCapturesByTab.has(tid) &&
            !bgMseCapturesByTab.has(tid)
          ) {
            continue;
          }
          activeRecordingsByTab.set(tid, rec);
        }
      }
      const jobsMap = data?.[BG_JOBS_STORAGE_KEY];
      if (jobsMap && typeof jobsMap === 'object') {
        for (const [jid, savedJob] of Object.entries(jobsMap)) {
          if (!jid || activeBgJobs.has(jid)) continue;
          if (!savedJob || savedJob.backend !== 'offscreen' || savedJob.status !== 'running') continue;
          if (Date.now() - (Number(savedJob.updatedAt) || 0) > 4 * 60 * 60 * 1000) continue;
          let resolveWaiter;
          const donePromise = new Promise((r) => {
            resolveWaiter = r;
          });
          activeBgJobs.set(jid, {
            ...savedJob,
            controller: null,
            filename: '',
            relativePath: '',
            error: '',
            resolveWaiter,
            donePromise,
          });
        }
      }
      const blobsMap = data?.[PENDING_OFFSCREEN_BLOBS_KEY];
      if (blobsMap && typeof blobsMap === 'object') {
        for (const [dlIdStr, rawEntry] of Object.entries(blobsMap)) {
          const dlId = Number(dlIdStr);
          const entry = normalizePendingOffscreenBlobEntry(rawEntry);
          if (Number.isFinite(dlId) && entry && !pendingOffscreenBlobs.has(dlId)) {
            pendingOffscreenBlobs.set(dlId, entry);
          }
        }
      }
      const savedOwnIds = data?.[OWN_DOWNLOAD_IDS_KEY];
      if (Array.isArray(savedOwnIds)) {
        for (const dlId of savedOwnIds) {
          if (typeof dlId === 'number' && Number.isFinite(dlId)) ownDownloadIds.add(dlId);
        }
      }
    } catch {
      // ignore storage read errors
    } finally {
      initialStateHydrated = true;
      await reconcileOffscreenState().catch(() => {});
      syncBgKeepAliveHeartbeat();
    }
  })();
  return initialStateHydrationPromise;
}

function getActiveRecordingIdsList() {
  const ids = [];
  for (const rec of activeRecordingsByTab.values()) {
    if (rec?.recordingId) ids.push(rec.recordingId);
  }
  for (const j of activeBgJobs.values()) {
    if (j?.job?.recordingId) ids.push(j.job.recordingId);
    if (j?.jobId) ids.push(`vod_tmp_${j.jobId}`);
  }
  for (const entry of pendingBlobUrlsByDownloadId.values()) {
    if (entry?.tmpId) ids.push(entry.tmpId);
  }
  for (const raw of pendingOffscreenBlobs.values()) {
    const entry = normalizePendingOffscreenBlobEntry(raw);
    if (entry?.blobKey) ids.push(entry.blobKey);
    if (entry?.tmpId) ids.push(entry.tmpId);
  }
  for (const tmpId of authorizedTempBlobs.keys()) {
    ids.push(tmpId);
  }
  return ids;
}

setTimeout(async () => {
  await ensureActiveStateHydrated().catch(() => {});
  pruneRecordingStorage({
    activeRecordingIds: getActiveRecordingIdsList(),
    minOrphanAgeMs: ORPHAN_PRUNE_MIN_AGE_MS,
  }).catch(() => {});
}, 10_000);

async function ensureOffscreenRecorderDocument() {
  if (!ext.offscreen?.createDocument) return false;
  if (offscreenClosing) {
    await offscreenClosing.catch(() => {});
  }
  if (offscreenCreating) {
    await offscreenCreating;
    return true;
  }
  try {
    if (ext.runtime?.getContexts) {
      const existing = await ext.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (Array.isArray(existing) && existing.length > 0) return true;
    }
  } catch {
    // Fall through to createDocument
  }
  if (!offscreenCreating) {
    offscreenCreating = ext.offscreen
      .createDocument({
        url: 'ui/recorder-offscreen.html',
        reasons: ['BLOBS'],
        justification: 'Record live HLS media streams in the background without external dependencies.',
      })
      .catch((err) => {
        const msg = String(err?.message || err);
        if (!/single offscreen document|already exists/i.test(msg)) {
          throw err;
        }
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  await offscreenCreating;
  return true;
}

function hasActiveOffscreenWork() {
  if (offscreenCreating || inFlightOffscreenOps > 0 || pendingOffscreenBlobs.size > 0) return true;
  if (finalizingBgJobIds.size > 0 || finalizingRecTabs.size > 0) return true;
  for (const j of activeBgJobs.values()) {
    if (j && j.backend === 'offscreen' && j.status === 'running') return true;
  }
  for (const rec of activeRecordingsByTab.values()) {
    if (rec && rec.backend === 'offscreen' && isRecordingActiveStatus(rec.status)) {
      return true;
    }
  }
  return false;
}

let offscreenCloseTimer = null;

function scheduleCloseOffscreenDocument(delayMs = 200) {
  if (!ext.offscreen?.closeDocument) return;
  if (offscreenCloseTimer) clearTimeout(offscreenCloseTimer);
  offscreenCloseTimer = setTimeout(() => {
    offscreenCloseTimer = null;
    maybeCloseOffscreenDocument().catch(() => {});
  }, delayMs);
}

async function maybeCloseOffscreenDocument() {
  if (!ext.offscreen?.closeDocument) return;
  if (offscreenClosing) return offscreenClosing;
  await ensureActiveStateHydrated().catch(() => {});
  if (hasActiveOffscreenWork()) return;
  try {
    const ping = await ext.runtime.sendMessage({ type: 'OFFSCREEN_PING' }).catch(() => null);
    if (ping?.ok && Number(ping.activeCount) > 0) return;
  } catch {
    // proceed
  }
  if (hasActiveOffscreenWork()) return;
  offscreenClosing = ext.offscreen
    .closeDocument()
    .catch(() => {})
    .finally(() => {
      offscreenClosing = null;
    });
  await offscreenClosing;
}

function revokeTrackedBlobUrl(downloadId) {
  const entry = pendingBlobUrlsByDownloadId.get(downloadId);
  if (!entry) return;
  pendingBlobUrlsByDownloadId.delete(downloadId);
  if (entry.timerId) clearTimeout(entry.timerId);
  try {
    URL.revokeObjectURL(entry.blobUrl);
  } catch {
    // ignore
  }
  if (entry.tmpId) {
    deleteRecordingChunks(entry.tmpId).catch(() => {});
  }
  syncBgKeepAliveHeartbeat();
}

function registerBlobUrlForCleanup(downloadId, blobUrl, tmpId = '') {
  if (typeof downloadId === 'number' && recentTerminalDownloadIds.has(downloadId)) {
    recentTerminalDownloadIds.delete(downloadId);
    try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
    if (tmpId) deleteRecordingChunks(tmpId).catch(() => {});
    syncBgKeepAliveHeartbeat();
    return;
  }
  const scheduleCheck = () =>
    setTimeout(async () => {
      const current = pendingBlobUrlsByDownloadId.get(downloadId);
      if (!current) return;
      try {
        if (typeof ext.downloads?.search === 'function') {
          const items = await ext.downloads.search({ id: downloadId });
          if (Array.isArray(items) && items[0]?.state === 'in_progress') {
            current.timerId = scheduleCheck();
            return;
          }
        }
      } catch {
        // proceed with cleanup
      }
      revokeTrackedBlobUrl(downloadId);
    }, 5 * 60 * 1000);
  const timerId = scheduleCheck();
  pendingBlobUrlsByDownloadId.set(downloadId, { blobUrl, tmpId, timerId });
  syncBgKeepAliveHeartbeat();
}

async function startDownloadFromStoredRecording({
  recordingId,
  mimeType = 'video/mp4',
  filename,
  saveAs = false,
  deleteTmpAfter = false,
}) {
  await ensureActiveStateHydrated();
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = await readRecordingAsBlob(recordingId, mimeType);
    if (!blob || blob.size === 0) {
      throw new Error('Arquivo não encontrado no armazenamento interno.');
    }
    const blobUrl = URL.createObjectURL(blob);
    try {
      const downloadId = await ext.downloads.download({
        url: blobUrl,
        filename,
        conflictAction: 'uniquify',
        saveAs: Boolean(saveAs),
      });
      trackOwnDownloadId(downloadId);
      registerBlobUrlForCleanup(downloadId, blobUrl, deleteTmpAfter ? recordingId : '');
      return downloadId;
    } catch (err) {
      try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
      if (deleteTmpAfter) await deleteRecordingChunks(recordingId).catch(() => {});
      throw err;
    }
  }
  if (ext.offscreen?.createDocument) {
    inFlightOffscreenOps++;
    try {
      await ensureOffscreenRecorderDocument();
      const created = await ext.runtime
        .sendMessage({
          type: 'OFFSCREEN_EXPORT_RECORDING_BLOB',
          recordingId,
          mimeType,
          deleteTmpAfter: Boolean(deleteTmpAfter),
        })
        .catch(() => null);
      if (!created?.ok || !created.blobUrl) {
        if (deleteTmpAfter) await deleteRecordingChunks(recordingId).catch(() => {});
        throw new Error(created?.error || 'Falha ao preparar arquivo para download.');
      }
      try {
        const downloadId = await ext.downloads.download({
          url: created.blobUrl,
          filename,
          conflictAction: 'uniquify',
          saveAs: Boolean(saveAs),
        });
        trackOwnDownloadId(downloadId);
        if (typeof downloadId === 'number' && created.blobKey) {
          registerOffscreenBlobTracking(downloadId, created.blobKey, deleteTmpAfter ? recordingId : '');
        }
        return downloadId;
      } catch (err) {
        if (created.blobKey) {
          ext.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', recordingId: created.blobKey }).catch(() => {});
        }
        if (deleteTmpAfter) await deleteRecordingChunks(recordingId).catch(() => {});
        throw err;
      }
    } finally {
      inFlightOffscreenOps = Math.max(0, inFlightOffscreenOps - 1);
      maybeCloseOffscreenDocument();
    }
  }
  throw new Error('Contexto indisponível para exportar gravação.');
}

function registerOffscreenBlobTracking(downloadId, blobKey, tmpId = '') {
  if (typeof downloadId !== 'number' || !blobKey) return;
  if (recentTerminalDownloadIds.has(downloadId)) {
    recentTerminalDownloadIds.delete(downloadId);
    ext.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', recordingId: blobKey }).catch(() => {});
    if (tmpId) deleteRecordingChunks(tmpId).catch(() => {});
    scheduleCloseOffscreenDocument(200);
    return;
  }
  pendingOffscreenBlobs.set(downloadId, { blobKey, tmpId });
  persistPendingOffscreenBlobs();
  syncBgKeepAliveHeartbeat();
  if (typeof ext.downloads?.search === 'function') {
    ext.downloads.search({ id: downloadId }).then((rows) => {
      const st = Array.isArray(rows) ? rows[0]?.state : '';
      if (st === 'complete' || st === 'interrupted') {
        const entry = normalizePendingOffscreenBlobEntry(pendingOffscreenBlobs.get(downloadId));
        if (entry && entry.blobKey === blobKey) {
          pendingOffscreenBlobs.delete(downloadId);
          persistPendingOffscreenBlobs();
          syncBgKeepAliveHeartbeat();
          ext.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', recordingId: entry.blobKey }).catch(() => {});
          if (entry.tmpId) deleteRecordingChunks(entry.tmpId).catch(() => {});
          maybeCloseOffscreenDocument();
        }
      }
    }).catch(() => {});
  }
}

async function startBrowserDownload(options) {
  await ensureActiveStateHydrated();
  const rawUrl = options?.url;
  if (typeof rawUrl === 'string' && rawUrl.startsWith('data:')) {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blob = B.dataUrlToBlob(rawUrl);
      const blobUrl = URL.createObjectURL(blob);
      try {
        const downloadId = await ext.downloads.download({ ...options, url: blobUrl });
        trackOwnDownloadId(downloadId);
        if (recentTerminalDownloadIds.has(downloadId)) {
          recentTerminalDownloadIds.delete(downloadId);
          try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
        } else {
          registerBlobUrlForCleanup(downloadId, blobUrl);
        }
        return downloadId;
      } catch (err) {
        try {
          URL.revokeObjectURL(blobUrl);
        } catch {
          // ignore
        }
        throw err;
      }
    }
    if (rawUrl.length > 65536 && ext.offscreen?.createDocument) {
      inFlightOffscreenOps++;
      try {
        await ensureOffscreenRecorderDocument();
        const created = await ext.runtime
          .sendMessage({ type: 'OFFSCREEN_CREATE_DATA_BLOB_URL', dataUrl: rawUrl })
          .catch(() => null);
        if (created?.ok && created.blobUrl) {
          try {
            const downloadId = await ext.downloads.download({ ...options, url: created.blobUrl });
            trackOwnDownloadId(downloadId);
            if (typeof downloadId === 'number' && created.blobKey) {
              registerOffscreenBlobTracking(downloadId, created.blobKey, '');
            }
            return downloadId;
          } catch (err) {
            if (created.blobKey) {
              ext.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', recordingId: created.blobKey }).catch(() => {});
            }
            throw err;
          }
        }
      } finally {
        inFlightOffscreenOps = Math.max(0, inFlightOffscreenOps - 1);
        maybeCloseOffscreenDocument();
      }
      throw new Error('Não foi possível criar Blob URL temporário para download grande.');
    }
  }
  const downloadId = await ext.downloads.download(options);
  trackOwnDownloadId(downloadId);
  return downloadId;
}

function isAllowedOwnDownloadUrl(urlStr) {
  if (typeof urlStr !== 'string') return false;
  const s = urlStr.trim();
  if (!s) return false;
  if (s.startsWith('blob:')) {
    const extBase = ext.runtime?.getURL?.('') || '';
    try {
      const extOrigin = extBase ? new URL(extBase).origin : '';
      return Boolean(extOrigin && s.startsWith(`blob:${extOrigin}/`));
    } catch {
      return false;
    }
  }
  if (s.startsWith('data:')) {
    return U.isSafeMediaDataUrl(s);
  }
  return U.isSafeHttpUrl(s);
}

ext?.downloads?.onChanged?.addListener?.((delta) => {
  if (!delta || typeof delta.id !== 'number') return;
  const dlId = delta.id;
  const candidateUrls = [delta.finalUrl?.current, delta.url?.current].filter(
    (u) => typeof u === 'string' && u.trim().length > 0
  );
  if (candidateUrls.length > 0) {
    (async () => {
      await ensureActiveStateHydrated().catch(() => {});
      let isOwn = ownDownloadIds.has(dlId) || pendingOffscreenBlobs.has(dlId) || pendingBlobUrlsByDownloadId.has(dlId);
      if (!isOwn && typeof ext.downloads?.search === 'function' && ext.runtime?.id) {
        try {
          const found = await ext.downloads.search({ id: dlId });
          isOwn = Boolean(Array.isArray(found) && found[0]?.byExtensionId === ext.runtime.id);
        } catch {
          isOwn = false;
        }
      }
      if (!isOwn) return;
      for (const cand of candidateUrls) {
        if (!isAllowedOwnDownloadUrl(cand)) {
          await ext.downloads.cancel?.(dlId)?.catch?.(() => {});
          await ext.downloads.removeFile?.(dlId)?.catch?.(() => {});
          await ext.downloads.erase?.({ id: dlId })?.catch?.(() => {});
          return;
        }
      }
    })();
  }
  const st = delta.state?.current;
  if (st === 'complete' || st === 'interrupted') {
    const nowTs = Date.now();
    recentTerminalDownloadIds.set(dlId, nowTs);
    if (recentTerminalDownloadIds.size > 128) {
      for (const [k, ts] of recentTerminalDownloadIds.entries()) {
        if (nowTs - ts > 60_000) recentTerminalDownloadIds.delete(k);
      }
    }
    if (typeof ext.downloads?.search === 'function' && ext.runtime?.id) {
      ext.downloads.search({ id: dlId }).then(async (rows) => {
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row || row.byExtensionId !== ext.runtime.id) return;
        const urls = [row.finalUrl, row.url].filter((u) => typeof u === 'string' && u.trim().length > 0);
        if (urls.some((u) => !isAllowedOwnDownloadUrl(u))) {
          await ext.downloads.removeFile?.(dlId)?.catch?.(() => {});
          await ext.downloads.erase?.({ id: dlId })?.catch?.(() => {});
        }
      }).catch(() => {});
    }
    revokeTrackedBlobUrl(dlId);
    (async () => {
      await ensureActiveStateHydrated().catch(() => {});
      if (ownDownloadIds.delete(dlId)) {
        persistOwnDownloadIds();
      }
      const rawEntry = pendingOffscreenBlobs.get(dlId);
      const entry = normalizePendingOffscreenBlobEntry(rawEntry);
      if (entry) {
        pendingOffscreenBlobs.delete(dlId);
        persistPendingOffscreenBlobs();
        syncBgKeepAliveHeartbeat();
        const ack = await ext.runtime
          .sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', recordingId: entry.blobKey })
          .catch(() => null);
        if (!ack?.ok && entry.tmpId) {
          await deleteRecordingChunks(entry.tmpId).catch(() => {});
        }
        maybeCloseOffscreenDocument();
      }
    })();
  }
});


const webRequestStore = new Map(); // tabId -> Map<id, MediaItem>
const tabStreamState = new Map(); // tabId -> stream tracking state
const lastContextByTab = new Map(); // tabId -> contextKey
const contentSnapshotByTab = new Map(); // tabId -> payload
const dismissedByTab = new Map(); // tabId -> Set<id>
const nudgeTimers = new Map(); // tabId -> timeoutId
const lastCaptureByWindow = new Map(); // windowId -> timestamp

const RECORDINGS_STORAGE_KEY = 'ibx_active_recordings';
const activeRecordingsByTab = new Map(); // tabId -> recording state

function getPinnedActiveRefererHosts() {
  const pinned = new Set();
  const addWithParent = (urlOrHost) => {
    const parsed = urlOrHost && urlOrHost.includes('://') ? U.safeParseUrl(urlOrHost) : null;
    const h = (parsed ? parsed.hostname : String(urlOrHost || '')).toLowerCase();
    if (!h) return;
    pinned.add(h);
    const parent = h.split('.').length >= 4 ? h.split('.').slice(1).join('.') : '';
    if (parent && parent.split('.').length >= 3) pinned.add(parent);
  };
  for (const [tid, rec] of activeRecordingsByTab.entries()) {
    if (!rec || !isRecordingActiveStatus(rec.status)) continue;
    addWithParent(rec.url || '');
    for (const mh of rec.manifestHosts || []) addWithParent(mh);
    const st = tabStreamState.get(tid);
    if (st?.manifestHosts) {
      for (const mh of st.manifestHosts) addWithParent(mh);
    }
  }
  for (const j of activeBgJobs.values()) {
    if (!j || j.status !== 'running') continue;
    addWithParent(j.job?.hlsUrl || j.job?.mediaUrl || '');
    for (const mh of j.manifestHosts || j.job?.manifestHosts || []) addWithParent(mh);
    const st = j.tabId ? tabStreamState.get(j.tabId) : null;
    if (st?.manifestHosts) {
      for (const mh of st.manifestHosts) addWithParent(mh);
    }
  }
  return pinned;
}

ext.runtime?.onInstalled?.addListener?.(() => {
  ensurePrivateNetworkBlockDnrRules().catch(() => {});
});
ext.runtime?.onStartup?.addListener?.(() => {
  ensurePrivateNetworkBlockDnrRules().catch(() => {});
});
ext.windows?.onRemoved?.addListener?.((windowId) => {
  lastCaptureByWindow.delete(windowId);
});


async function getDownloadSettings(override) {
  const stored = await ext.storage.local.get({
    baseSubfolder: 'iBaixador',
    organizeBySite: true,
    organizeByAuthor: false,
    saveAs: false,
    favoriteAutoDownload: 'demand',
  });
  return { ...stored, ...(override || {}) };
}

function isExtensionOriginUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  const base = ext.runtime?.getURL?.('') || '';
  return Boolean(base && urlStr.startsWith(base));
}

function isExtensionContextSender(sender) {
  if (!sender) return false;
  if (!ext.runtime?.id || sender.id !== ext.runtime.id) return false;
  if (typeof sender.frameId === 'number' && sender.frameId !== 0) return false;
  const directUrl = sender.url || sender.documentUrl || '';
  if (directUrl) return isExtensionOriginUrl(directUrl);
  if (sender.tab?.url) return isExtensionOriginUrl(sender.tab.url);
  return false;
}

function isOffscreenSender(sender) {
  if (!isExtensionContextSender(sender)) return false;
  const senderUrl = sender.url || sender.documentUrl || '';
  const expectedPrefix = ext.runtime?.getURL?.('ui/recorder-offscreen.html') || '';
  return Boolean(expectedPrefix && senderUrl.startsWith(expectedPrefix));
}

function isExtensionUiSender(sender) {
  return isExtensionContextSender(sender) && !isOffscreenSender(sender);
}

function isValidCapturedPngDataUrl(str) {
  if (typeof str !== 'string') return false;
  if (str.length < 38 || str.length > 15 * 1024 * 1024) return false;
  return /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(str);
}

function isContentScriptSender(sender) {
  if (!sender?.tab?.id) return false;
  if (!ext.runtime?.id || sender.id !== ext.runtime.id) return false;
  if (typeof sender.frameId === 'number' && sender.frameId !== 0) return false;
  return !isExtensionContextSender(sender);
}



const dnrCtrl = createDnrController({
  ext,
  U,
  Sites,
  B,
  tabStreamState,
  ensureActiveStateHydrated,
  getPinnedActiveRefererHosts,
  ytIosUserAgent: YT_IOS_USER_AGENT,
  ytVisionOsUserAgent: YT_VISIONOS_USER_AGENT,
});
const {
  ensurePrivateNetworkBlockDnrRules,
  ensureYouTubeMediaDnrRule,
  ensureSunoApiDnrRule,
  ensureYouTubeInnertubeRule,
  isRefererConsistentWithTab,
  shouldManageRefererHost,
  hasRefererRuleForHost,
  syncRefererRules,
  syncRefererRulesForPayload,
  ensureRefererRuleForUrl,
  fetchImageDataUrlWithReferer,
} = dnrCtrl;

const tabMedia = createTabMediaManager({
  ext,
  U,
  Sites,
  B,
  webRequestStore,
  tabStreamState,
  lastContextByTab,
  contentSnapshotByTab,
  dismissedByTab,
  nudgeTimers,
  injectedMainHookByTab,
  activeRecordingsByTab,
  isExtensionOriginUrl,
  syncRefererRulesForPayload,
  ensurePrivateNetworkBlockDnrRules,
  fetchViaTab: (...args) => recordingMgr.fetchViaTab(...args),
});
const {
  getOrCreateTabStreamState,
  purgeStreamChunksFromWebStore,
  probeHlsManifestOnTab,
  getLiveSubPlaylistsList,
  registerManifestOnTab,
  getDismissedSet,
  scheduleNudgeScan,
  getTabWebMap,
  updateActionBadge,
  mergeWithWebRequest,
  broadcastMediaUpdated,
  scheduleWebRequestBroadcast,
  ensureContentScripts,
  queryTabMedia,
  resolveTargetTabId,
  openGalleryForTab,
  clearWebRequestNotifyTimer,
  clearNudgeTimer,
  clearTabTimers,
} = tabMedia;

ext.webRequest.onHeadersReceived.addListener(
  (details) => tabMedia.handleResponseHeaders(details),
  {
    urls: ['http://*/*', 'https://*/*'],
    types: ['media', 'xmlhttprequest', 'other', 'image'],
  },
  ['responseHeaders']
);

const recordingMgr = createRecordingManager({
  ext,
  U,
  Sites,
  B,
  RECORDINGS_STORAGE_KEY,
  ORPHAN_PRUNE_MIN_AGE_MS,
  MAX_INFLIGHT_CAPTURE_BYTES,
  activeRecordingsByTab,
  bgRecordersByTab,
  bgCapturesByTab,
  bgMseCapturesByTab,
  finalizingRecTabs,
  tabStreamState,
  contentSnapshotByTab,
  isInitialStateHydrated: () => initialStateHydrated,
  ensureActiveStateHydrated,
  getActiveRecordingIdsList,
  syncBgKeepAliveHeartbeat,
  trackOwnDownloadId,
  ensureContentScripts,
  ensurePrivateNetworkBlockDnrRules,
  ensureRefererRuleForUrl,
  getOrCreateTabStreamState,
  getLiveSubPlaylistsList,
  mergeWithWebRequest,
  updateActionBadge,
  getDownloadSettings,
  startBrowserDownload,
  registerBlobUrlForCleanup,
  ensureOffscreenRecorderDocument,
  enterOffscreenOp: () => { inFlightOffscreenOps++; },
  leaveOffscreenOp: () => { inFlightOffscreenOps = Math.max(0, inFlightOffscreenOps - 1); },
  maybeCloseOffscreenDocument,
  enqueueTabCaptureTask,
});
const {
  persistActiveRecordings,
  hydrateRecordingForTab,
  fetchViaTab,
  persistCompletedRecording,
  startNativeBackgroundRecording,
  startTabMseOrVideoCapture,
  finalizeBgTabCapture,
  finalizeBgMseCapture,
  broadcastRecordingUpdated,
  restoreBadgeForTab,
} = recordingMgr;

function settleYtVodClipRecording(job, { status = 'done', finalized = null, error = '' } = {}) {
  if (!job || typeof job !== 'object') return;
  const isYtClip = job.jobType === 'youtube-clip';
  const targetRecId = String(job.recordingId || '');
  if (!isYtClip && !targetRecId) return;
  let changed = false;
  for (const [tid, rec] of [...activeRecordingsByTab.entries()]) {
    if (!rec || rec.mode !== 'yt-vod-clip') continue;
    const matchesId = Boolean(targetRecId && rec.recordingId === targetRecId);
    const matchesTabStopping = Boolean(isYtClip && job.tabId && tid === job.tabId && rec.status === 'stopping');
    if (!matchesId && !matchesTabStopping) continue;
    activeRecordingsByTab.delete(tid);
    changed = true;
    restoreBadgeForTab(tid);
    if (status === 'done') {
      broadcastRecordingUpdated(tid, {
        ...rec,
        status: 'done',
        filename: finalized?.filename || '',
        relativePath: finalized?.relativePath || '',
        bytesWritten: Number(finalized?.bytesWritten) || 0,
        downloadId: finalized?.downloadId ?? null,
      });
    } else if (status === 'cancelled') {
      broadcastRecordingUpdated(tid, null);
    } else {
      broadcastRecordingUpdated(tid, {
        ...rec,
        status: 'error',
        error: error || 'Falha ao salvar trecho.',
      });
    }
  }
  if (changed) persistActiveRecordings();
}

const downloadJobsMgr = createDownloadJobsManager({
  ext,
  U,
  Sites,
  B,
  SUNO_IPC_INLINE_MAX_BYTES,
  activeBgJobs,
  activeBgBatchByTab,
  finalizingBgJobIds,
  pendingOffscreenBlobs,
  tabStreamState,
  ensureActiveStateHydrated,
  resolveTargetTabId,
  startDownloadFromStoredRecording,
  persistActiveBgJobs,
  persistPendingOffscreenBlobs,
  registerOffscreenBlobTracking,
  syncBgKeepAliveHeartbeat,
  trackOwnDownloadId,
  ensureOffscreenRecorderDocument,
  maybeCloseOffscreenDocument,
  enterOffscreenOp: () => { inFlightOffscreenOps++; },
  leaveOffscreenOp: () => { inFlightOffscreenOps = Math.max(0, inFlightOffscreenOps - 1); },
  registerBlobUrlForCleanup,
  startBrowserDownload,
  getDownloadSettings,
  fetchViaTab,
  ensurePrivateNetworkBlockDnrRules,
  ensureRefererRuleForUrl,
  hasRefererRuleForHost,
  fetchImageDataUrlWithReferer,
  ensureYouTubeInnertubeRule,
  ensureYouTubeMediaDnrRule,
  ensureSunoApiDnrRule,
  persistCompletedRecording,
  getActiveRecordingForTab: (tid) => activeRecordingsByTab.get(tid),
  isAllowedOwnDownloadUrl,
  releaseAuthorizedTempBlob,
  allocateAuthorizedTempBlob,
  onClipJobSettled: settleYtVodClipRecording,
});
const {
  serializeBgJobsForTab,
  broadcastBgJobsUpdated,
  finalizeBgVodJobResult,
  startBackgroundVodJob,
  performSingleDirectItemDownload,
  runBgBatchDownload,
} = downloadJobsMgr;

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'CONTENT_MEDIA_UPDATED' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    const rawPayload = msg.payload;
    if (rawPayload && typeof rawPayload === 'object') {
      const trustedTabUrl = sender.url || sender.tab?.url || '';
      const cappedItems = Array.isArray(rawPayload.items) ? rawPayload.items.slice(0, 1500) : [];
      const payload = sanitizePayloadPostUrls(
        {
          ...rawPayload,
          pageUrl: trustedTabUrl || rawPayload.pageUrl || '',
          items: cappedItems,
        },
        trustedTabUrl
      );
      if (payload.contextKey) lastContextByTab.set(tabId, payload.contextKey);
      const prevSnap = contentSnapshotByTab.get(tabId);
      if (prevSnap && Array.isArray(prevSnap.items) && Array.isArray(payload.items)) {
        const prevFullCaptures = new Map();
        for (const prevIt of prevSnap.items) {
          if (
            prevIt &&
            prevIt.source === 'post-capture' &&
            prevIt.id &&
            typeof prevIt.url === 'string' &&
            prevIt.url.startsWith('data:image/') &&
            !prevIt._compactCapture
          ) {
            prevFullCaptures.set(prevIt.id, prevIt.url);
          }
        }
        if (prevFullCaptures.size > 0) {
          payload.items = payload.items.map((it) => {
            if (it && it._compactCapture && it.source === 'post-capture' && prevFullCaptures.has(it.id)) {
              const restored = { ...it, url: prevFullCaptures.get(it.id) };
              delete restored._compactCapture;
              return restored;
            }
            return it;
          });
        }
      }
      contentSnapshotByTab.set(tabId, payload);
      const merged = mergeWithWebRequest(tabId, payload);
      broadcastMediaUpdated(tabId, merged);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'ALLOCATE_TEMP_BLOB_ID') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    const tabId = Number(msg.tabId) || 0;
    const tmpId = allocateAuthorizedTempBlob(tabId);
    if (!tmpId) {
      sendResponse({ ok: false, error: 'Limite de transferências temporárias atingido.' });
      return false;
    }
    sendResponse({ ok: true, tmpId });
    return false;
  }

  if (msg.type === 'RELEASE_TEMP_BLOB_ID') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    const tmpId = String(msg.tmpId || '');
    if (tmpId) {
      releaseAuthorizedTempBlob(tmpId, { deleteChunks: Boolean(msg.deleteChunks) });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'APPEND_TEMP_BLOB_CHUNK' && isContentScriptSender(sender)) {
    (async () => {
      try {
        const tmpId = String(msg.tmpId || '');
        const auth = authorizedTempBlobs.get(tmpId);
        if (!auth || auth.tabId !== sender.tab.id) {
          sendResponse({ ok: false, error: 'Transferência temporária não autorizada.' });
          return;
        }
        const seq = Math.max(0, Math.floor(Number(msg.seq) || 0));
        const rawB64 = typeof msg.base64 === 'string' ? msg.base64 : '';
        const estBytes = Math.ceil((rawB64.length * 3) / 4);
        let globalBytes = 0;
        for (const v of authorizedTempBlobs.values()) globalBytes += Number(v?.bytes) || 0;
        if (!rawB64 || estBytes > MAX_TEMP_BLOB_TOTAL_BYTES || auth.bytes + estBytes > MAX_TEMP_BLOB_TOTAL_BYTES || globalBytes + estBytes > MAX_TEMP_BLOB_TOTAL_BYTES) {
          releaseAuthorizedTempBlob(tmpId, { deleteChunks: true });
          sendResponse({ ok: false, error: 'Arquivo blob excede o limite permitido.' });
          return;
        }
        const bytes = new Uint8Array(base64ToArrayBuffer(rawB64));
        if (bytes.byteLength === 0 || auth.bytes + bytes.byteLength > MAX_TEMP_BLOB_TOTAL_BYTES || globalBytes + bytes.byteLength > MAX_TEMP_BLOB_TOTAL_BYTES) {
          releaseAuthorizedTempBlob(tmpId, { deleteChunks: true });
          sendResponse({ ok: false, error: 'Arquivo blob excede o limite permitido.' });
          return;
        }
        auth.bytes += bytes.byteLength;
        await appendRecordingChunk(tmpId, seq, bytes);
        sendResponse({ ok: true, byteLength: bytes.byteLength });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'COPY_IMAGE_DATA_URL' && isContentScriptSender(sender)) {
    const tabHost = U.safeParseUrl(sender.url || sender.tab?.url || '')?.hostname || '';
    if (!U.isXHostname(tabHost) || !isValidCapturedPngDataUrl(msg.dataUrl)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      try {
        if (typeof ext.clipboard?.setImageData !== 'function') {
          sendResponse({ ok: false, error: 'API clipboard.setImageData indisponível.' });
          return;
        }
        const blob = B.dataUrlToBlob(msg.dataUrl);
        const buf = await blob.arrayBuffer();
        await ext.clipboard.setImageData(buf, 'png');
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'ENSURE_MAIN_PAGE_HOOK' && isContentScriptSender(sender)) {
    (async () => {
      const tabId = sender.tab.id;
      const frameId = 0;
      const tabUrl = sender.url || sender.tab.url || '';
      if (!isSupportedHttpUrl(tabUrl)) {
        sendResponse({ ok: false });
        return;
      }
      const bootNonce =
        typeof msg.bootNonce === 'string' && /^[0-9a-f]{32}$/.test(msg.bootNonce) ? msg.bootNonce : '';
      let frameSet = injectedMainHookByTab.get(tabId);
      if (!frameSet) {
        frameSet = new Set();
        injectedMainHookByTab.set(tabId, frameSet);
      }
      if (frameSet.has(frameId) && !msg.force && !bootNonce) {
        sendResponse({ ok: true, alreadyInjected: true });
        return;
      }
      try {
        if (bootNonce) {
          await ext.scripting.executeScript({
            target: { tabId, frameIds: [frameId] },
            world: 'MAIN',
            injectImmediately: true,
            func: (nonce) => {
              try {
                Object.defineProperty(window, Symbol.for('__ibx_boot_nonce__'), {
                  value: nonce,
                  configurable: true,
                  enumerable: false,
                  writable: true,
                });
              } catch {
                window[Symbol.for('__ibx_boot_nonce__')] = nonce;
              }
            },
            args: [bootNonce],
          });
        }
        await ext.scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          files: ['content/page-hook.js'],
          world: 'MAIN',
          injectImmediately: true,
        });
        frameSet.add(frameId);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'MSE_STREAM_META' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    const p = msg.payload || {};
    const st = getOrCreateTabStreamState(tabId);
    let changed = false;
    for (const h of Array.isArray(p.segmentHosts) ? p.segmentHosts : []) {
      if (st.manifestHosts.size >= 16) break;
      const hostLow = String(h || '').trim().toLowerCase();
      if (hostLow && !U.isPrivateOrLoopbackHost(hostLow) && !st.manifestHosts.has(hostLow)) {
        st.manifestHosts.add(hostLow);
        changed = true;
      }
    }
    for (const pfx of Array.isArray(p.segmentPrefixes) ? p.segmentPrefixes : []) {
      if (st.manifestPrefixes.size >= 24) break;
      if (typeof pfx === 'string' && U.isSafeHttpUrl(pfx) && !st.manifestPrefixes.has(pfx)) {
        st.manifestPrefixes.add(pfx);
        changed = true;
      }
    }
    if (p.isLive && st.hlsStreamMode !== 'vod' && !st.isLiveHint) {
      st.isLiveHint = true;
      changed = true;
    }
    const durMs = Number(p.durationMs) || 0;
    if (durMs > 0 && durMs > (st.vodDurationMs || 0)) {
      st.vodDurationMs = durMs;
      changed = true;
    }
    const purged = purgeStreamChunksFromWebStore(tabId, st);
    if (changed || purged) {
      const snap = contentSnapshotByTab.get(tabId);
      if (snap) {
        broadcastMediaUpdated(tabId, mergeWithWebRequest(tabId, snap));
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'TAB_CONTEXT_RESET' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    const newCtx = msg.payload?.contextKey || '';
    const prevCtx = lastContextByTab.get(tabId);
    if (prevCtx !== newCtx) {
      lastContextByTab.set(tabId, newCtx);
      webRequestStore.delete(tabId);
      tabStreamState.delete(tabId);
      contentSnapshotByTab.delete(tabId);
      dismissedByTab.delete(tabId);
      clearWebRequestNotifyTimer(tabId);
      updateActionBadge(tabId, []);
      const resetUrl = sender.tab?.url || (U.isSafeHttpUrl(msg.payload?.pageUrl || '') ? msg.payload.pageUrl : '');
      const resetSite = U.safeParseUrl(resetUrl)?.hostname || '';
      broadcastMediaUpdated(tabId, {
        pageUrl: resetUrl,
        pageTitle: sender.tab?.title || resetSite,
        site: resetSite,
        contextKey: newCtx,
        items: [],
      });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'GET_TAB_MEDIA' || msg.type === 'RESCAN_TAB' || msg.type === 'CLEAR_TAB') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ supported: false, error: 'Acesso negado.', items: [] });
      return false;
    }
    const cmdMap = {
      GET_TAB_MEDIA: 'GET_MEDIA',
      RESCAN_TAB: 'RESCAN_MEDIA',
      CLEAR_TAB: 'CLEAR_MEDIA',
    };
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (!tabId) {
        sendResponse({ supported: false, error: 'Nenhuma aba ativa encontrada.', items: [] });
        return;
      }
      if (msg.type === 'RESCAN_TAB') {
        dismissedByTab.delete(tabId);
      }
      if (msg.type === 'CLEAR_TAB') {
        webRequestStore.delete(tabId);
        tabStreamState.delete(tabId);
        contentSnapshotByTab.delete(tabId);
        dismissedByTab.delete(tabId);
      }
      const data = await queryTabMedia(tabId, cmdMap[msg.type]);
      sendResponse(data);
    })();
    return true;
  }

  if (msg.type === 'REMOVE_TAB_ITEMS') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.', items: [] });
      return false;
    }
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      const ids = Array.isArray(msg.ids) ? msg.ids.filter(Boolean) : [];
      if (!tabId || ids.length === 0) {
        sendResponse({ ok: false, items: [] });
        return;
      }
      const dismissed = getDismissedSet(tabId);
      const webMap = webRequestStore.get(tabId);
      for (const id of ids) {
        dismissed.add(id);
        webMap?.delete(id);
      }
      let snap = contentSnapshotByTab.get(tabId);
      if (snap && Array.isArray(snap.items)) {
        snap = {
          ...snap,
          items: snap.items.filter((it) => !dismissed.has(it.id)),
        };
        contentSnapshotByTab.set(tabId, snap);
      }
      try {
        const updated = await ext.tabs.sendMessage(tabId, { type: 'REMOVE_MEDIA_ITEMS', ids });
        if (updated) {
          const trustedTab = await ext.tabs.get(tabId).catch(() => null);
          const trustedUrl = trustedTab?.url || '';
          const sanitizedUpdated = sanitizePayloadPostUrls(
            { ...updated, pageUrl: trustedUrl || updated.pageUrl || '' },
            trustedUrl
          );
          contentSnapshotByTab.set(tabId, sanitizedUpdated);
          snap = sanitizedUpdated;
        }
      } catch {
        // Tab may not have content script active
      }
      const merged = mergeWithWebRequest(tabId, snap);
      broadcastMediaUpdated(tabId, merged);
      sendResponse({ ok: true, ...merged });
    })();
    return true;
  }

  if (msg.type === 'CAPTURE_X_POST_FROM_GALLERY') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      const callerTabId = sender.tab?.id || null;
      const sourceTabId = await resolveTargetTabId(msg.tabId);
      if (!sourceTabId) {
        sendResponse({ ok: false, error: 'Aba de origem do X.com não encontrada.' });
        return;
      }
      const status = await ensureContentScripts(sourceTabId);
      if (!status.supported) {
        sendResponse({ ok: false, error: status.error || 'Aba de origem inválida.' });
        return;
      }
      let switched = false;
      try {
        const sourceTab = await ext.tabs.get(sourceTabId);
        if (!sourceTab.active) {
          switched = true;
          await ext.tabs.update(sourceTabId, { active: true });
          if (sourceTab.windowId) {
            await ext.windows.update(sourceTab.windowId, { focused: true }).catch(() => {});
          }
          await new Promise((r) => setTimeout(r, 320));
        }
        const res = await ext.tabs.sendMessage(sourceTabId, {
          type: 'CAPTURE_X_POST',
          postId: msg.postId || '',
          strictPostMatch: Boolean(msg.postId),
        });
        sendResponse(res || { ok: false, error: 'Sem resposta da aba do X.com.' });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        if (switched && callerTabId && callerTabId !== sourceTabId) {
          await ext.tabs.update(callerTabId, { active: true }).catch(() => {});
        }
      }
    })();
    return true;
  }

  if (msg.type === 'DOWNLOAD_MEDIA') {
    const fromUi = isExtensionUiSender(sender);
    if (!fromUi) {
      const tabHost = U.safeParseUrl(sender.url || sender.tab?.url || '')?.hostname || '';
      const validXCapture =
        isContentScriptSender(sender) &&
        U.isXHostname(tabHost) &&
        !msg.sunoClipId &&
        isValidCapturedPngDataUrl(msg.url);
      if (!validXCapture) {
        sendResponse({ ok: false, error: 'Acesso negado.' });
        return false;
      }
    }
    (async () => {
      let sunoTmpRecId = '';
      try {
        const url = msg.url;
        if (!url || typeof url !== 'string') {
          sendResponse({ ok: false, error: 'URL inválida para download.' });
          return;
        }
        if (url.trim().startsWith('data:') && !U.isSafeMediaDataUrl(url)) {
          sendResponse({ ok: false, error: 'Tipo de data URL bloqueado por segurança.' });
          return;
        }
        const isSafeTarget =
          url.startsWith('data:') ||
          (url.startsWith('blob:') && isAllowedOwnDownloadUrl(url)) ||
          U.isSafeHttpUrl(url);
        if (!isSafeTarget) {
          sendResponse({ ok: false, error: 'URL não permitida para download.' });
          return;
        }
        await ensurePrivateNetworkBlockDnrRules();
        const settings = await getDownloadSettings(fromUi ? msg.settings : null);
        const saveAs = fromUi && msg.saveAs !== undefined ? Boolean(msg.saveAs) : Boolean(settings.saveAs);
        const item = fromUi
          ? (msg.item || { url, filename: msg.filename })
          : {
              id: String(msg.item?.id || `x:post-capture:${Date.now()}`).slice(0, 128),
              kind: 'post-capture',
              site: 'x.com',
              author: U.sanitizeSegment(String(msg.item?.author || 'x'), 40),
              postId: String(msg.item?.postId || '').replace(/\D+/g, '').slice(0, 24),
              ext: 'png',
              filename: U.sanitizeFilename(
                `${String(msg.item?.filename || 'post').replace(/\.[a-z0-9]{1,6}$/i, '')}.png`,
                'png'
              ),
            };
        const useSubfolder = fromUi ? msg.useSubfolder !== false : true;
        const segs = U.buildDownloadSegments({ ...item, url }, {
          baseSubfolder: !useSubfolder ? '' : settings.baseSubfolder,
          organizeBySite: !useSubfolder ? false : settings.organizeBySite !== false,
          organizeByAuthor: Boolean(settings.organizeByAuthor),
          useCustomRoot: false,
        });
        let filename = (msg.item || !fromUi)
          ? segs.relativePath
          : U.sanitizeFilename(msg.filename || 'media', U.getExtensionFromUrlOrMime(url));

        let downloadTargetUrl = url;
        let sunoMimeType = 'audio/mp4';
        const sunoClipId = fromUi ? String(msg.sunoClipId || item.sunoClipId || '') : '';
        if (sunoClipId) {
          await ensureSunoApiDnrRule();
          const decrypted = await fetchSunoDecryptedAudio({
            clipId: sunoClipId,
            url: /^https?:\/\//i.test(url) ? url : '',
          });
          sunoMimeType = decrypted.mimeType || 'audio/mp4';
          const safeSunoExt =
            decrypted.ext && /^[a-z0-9]{2,5}$/i.test(decrypted.ext) && (U.ALLOWED_DOWNLOAD_EXTS ? U.ALLOWED_DOWNLOAD_EXTS.has(decrypted.ext.toLowerCase()) : ['m4a', 'mp3', 'mp4', 'wav', 'ogg', 'webm'].includes(decrypted.ext.toLowerCase()))
              ? decrypted.ext.toLowerCase()
              : '';
          if (safeSunoExt && (!item.ext || safeSunoExt !== String(item.ext).toLowerCase())) {
            item.ext = safeSunoExt;
            const nextBase = U.sanitizeFilename(
              String(segs.filename || item.filename || 'audio').replace(/\.[a-z0-9]{2,5}$/i, '') + `.${safeSunoExt}`,
              safeSunoExt
            );
            item.filename = nextBase;
            segs.filename = nextBase;
            segs.relativePath = [...(segs.folders || []), nextBase].filter(Boolean).join('/');
            filename = (msg.item || !fromUi) ? segs.relativePath : nextBase;
          }
          if (decrypted.bytes.byteLength > SUNO_IPC_INLINE_MAX_BYTES) {
            sunoTmpRecId = `suno_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            await appendRecordingChunk(sunoTmpRecId, 0, decrypted.bytes);
          } else {
            downloadTargetUrl = bytesToDataUrl(decrypted.bytes, sunoMimeType);
          }
        }

        if (!sunoTmpRecId && /^https?:\/\//i.test(url)) {
          const refererSrc = item.frameReferer || item.postUrl || item.pageUrl || '';
          if (refererSrc) {
            await ensureRefererRuleForUrl(url, refererSrc);
          }
          const isHttpImage =
            item.kind === 'image' ||
            /\.(jpe?g|png|webp|avif|gif)(?:[?#]|$)/i.test(url) ||
            (item.ext && ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif'].includes(item.ext.toLowerCase()));
          if (isHttpImage) {
            const parsedDl = U.safeParseUrl(url);
            if (parsedDl && hasRefererRuleForHost(parsedDl.hostname.toLowerCase())) {
              const dataUrl = await fetchImageDataUrlWithReferer(url, refererSrc);
              if (dataUrl) downloadTargetUrl = dataUrl;
            }
          }
        }

        // Write directly to custom PC folder when configured (and not forcing Save As)
        if (!saveAs && ext.offscreen?.createDocument && (downloadTargetUrl || sunoTmpRecId)) {
          const savedDir = await getSavedDirHandle().catch(() => null);
          const dirPerm =
            savedDir && typeof savedDir.queryPermission === 'function'
              ? await savedDir.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt')
              : 'prompt';
          if (savedDir && dirPerm === 'granted') {
            inFlightOffscreenOps++;
            try {
              await ensureOffscreenRecorderDocument();
              const customSegs = U.buildDownloadSegments({ ...item, url, ext: segs.ext, filename: segs.filename }, {
                baseSubfolder: !useSubfolder ? '' : settings.baseSubfolder,
                organizeBySite: !useSubfolder ? false : settings.organizeBySite !== false,
                organizeByAuthor: Boolean(settings.organizeByAuthor),
                useCustomRoot: true,
              });
              const directRes = sunoTmpRecId
                ? await ext.runtime
                    .sendMessage({
                      type: 'OFFSCREEN_WRITE_STORED_RECORDING',
                      recordingId: sunoTmpRecId,
                      mimeType: sunoMimeType,
                      folders: customSegs.folders,
                      filename: customSegs.filename,
                      deleteTmpAfter: true,
                    })
                    .catch(() => null)
                : await ext.runtime
                    .sendMessage({
                      type: 'OFFSCREEN_WRITE_DIRECT_URL',
                      url: downloadTargetUrl,
                      folders: customSegs.folders,
                      filename: customSegs.filename,
                    })
                    .catch(() => null);
              if (directRes?.ok) {
                if (item.id && !msg.skipRecord) {
                  await recordDownload({
                    id: item.id,
                    url,
                    siteKey: segs.siteKey,
                    filename: directRes.filename || customSegs.filename,
                    localPath: directRes.relativePath || customSegs.filename,
                    downloadId: null,
                    downloadedAt: Date.now(),
                  }).catch(() => {});
                }
                sendResponse({ ok: true, directDisk: true, filename: directRes.relativePath || customSegs.filename });
                return;
              }
            } catch {
              // Fall back to standard browser downloads
            } finally {
              inFlightOffscreenOps = Math.max(0, inFlightOffscreenOps - 1);
              maybeCloseOffscreenDocument();
            }
          }
        }

        const downloadId = sunoTmpRecId
          ? await startDownloadFromStoredRecording({
              recordingId: sunoTmpRecId,
              mimeType: sunoMimeType,
              filename,
              saveAs,
              deleteTmpAfter: true,
            })
          : await startBrowserDownload({
              url: downloadTargetUrl,
              filename,
              conflictAction: 'uniquify',
              saveAs,
            });

        if (item.id && !msg.skipRecord) {
          await recordDownload({
            id: item.id,
            url,
            siteKey: segs.siteKey,
            filename: segs.filename,
            localPath: filename,
            downloadId,
            downloadedAt: Date.now(),
          }).catch(() => {});
        }

        sendResponse({ ok: true, downloadId, filename });
      } catch (err) {
        if (sunoTmpRecId) {
          deleteRecordingChunks(sunoTmpRecId).catch(() => {});
        }
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'EXPORT_RECORDING_DOWNLOAD') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      try {
        const recordingId = String(msg.recordingId || '');
        if (!recordingId) {
          sendResponse({ ok: false, error: 'ID de gravação inválido.' });
          return;
        }
        releaseAuthorizedTempBlob(recordingId, { deleteChunks: false });
        const settings = await getDownloadSettings(msg.settings);
        const item = msg.item || {};
        const segs = U.buildDownloadSegments(
          {
            ...item,
            url: item.url || '',
            ext: item.ext || 'mp4',
            filename: item.filename || `gravacao_${recordingId}.${item.ext || 'mp4'}`,
          },
          {
            baseSubfolder: settings.baseSubfolder,
            organizeBySite: settings.organizeBySite !== false,
            organizeByAuthor: Boolean(settings.organizeByAuthor),
            useCustomRoot: false,
          }
        );
        const downloadId = await startDownloadFromStoredRecording({
          recordingId,
          mimeType: String(msg.mimeType || 'video/mp4'),
          filename: segs.relativePath,
          saveAs: msg.saveAs !== undefined ? Boolean(msg.saveAs) : Boolean(settings.saveAs),
          deleteTmpAfter: Boolean(msg.deleteTmpAfter),
        });
        sendResponse({ ok: true, downloadId, filename: segs.relativePath });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'DECRYPT_SUNO_AUDIO') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      try {
        await ensurePrivateNetworkBlockDnrRules();
        await ensureSunoApiDnrRule();
        const decrypted = await fetchSunoDecryptedAudio({
          clipId: msg.clipId || '',
          url: msg.url || '',
        });
        if (decrypted.bytes.byteLength > SUNO_IPC_INLINE_MAX_BYTES) {
          const tmpRecordingId = `suno_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          await appendRecordingChunk(tmpRecordingId, 0, decrypted.bytes);
          sendResponse({
            ok: true,
            tmpRecordingId,
            dataUrl: '',
            mimeType: decrypted.mimeType,
            ext: decrypted.ext,
            sourceUrl: decrypted.sourceUrl,
            byteLength: decrypted.bytes.byteLength,
          });
          return;
        }
        sendResponse({
          ok: true,
          dataUrl: bytesToDataUrl(decrypted.bytes, decrypted.mimeType),
          mimeType: decrypted.mimeType,
          ext: decrypted.ext,
          sourceUrl: decrypted.sourceUrl,
          byteLength: decrypted.bytes.byteLength,
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'FETCH_IMAGE_WITH_REFERER') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      const dataUrl = await fetchImageDataUrlWithReferer(msg.url, msg.referer || '');
      sendResponse(dataUrl ? { ok: true, dataUrl } : { ok: false });
    })();
    return true;
  }

  if (msg.type === 'CAPTURE_VISIBLE_TAB') {
    const senderHost = U.safeParseUrl(sender.url || sender.tab?.url || '')?.hostname || '';
    if (!isContentScriptSender(sender) || !sender.tab?.active || !U.isXHostname(senderHost)) {
      sendResponse({ ok: false, error: 'Captura permitida apenas na aba ativa do X.com.' });
      return false;
    }
    (async () => {
      try {
        const windowId = sender.tab?.windowId ?? ext.windows.WINDOW_ID_CURRENT;
        const now = Date.now();
        const last = lastCaptureByWindow.get(windowId) || 0;
        const nextAllowedAt = Math.max(now, last + 540);
        lastCaptureByWindow.set(windowId, nextAllowedAt);
        const waitMs = nextAllowedAt - now;
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        // Re-verify tab active state & host after sleep to eliminate TOCTOU window
        const freshTab = await ext.tabs.get(sender.tab.id).catch(() => null);
        const freshHost = U.safeParseUrl(freshTab?.url || '')?.hostname || '';
        if (!freshTab?.active || !U.isXHostname(freshHost)) {
          sendResponse({ ok: false, error: 'A aba do X.com não está mais ativa.' });
          return;
        }
        const targetWinId = freshTab.windowId ?? windowId;
        const dataUrl = await ext.tabs.captureVisibleTab(targetWinId, { format: 'png' });
        sendResponse({ ok: true, dataUrl });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'SHOW_DOWNLOAD_IN_FOLDER') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      try {
        if (msg.downloadId) {
          await ext.downloads.show(Number(msg.downloadId));
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'SAVE_FAVORITE_FROM_CONTENT') {
    const fromUi = isExtensionUiSender(sender);
    const fromContent = isContentScriptSender(sender);
    if (!fromUi && !fromContent) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      try {
        const rawRec = msg.record;
        if (!rawRec || !rawRec.id) {
          sendResponse({ ok: false, error: 'Registro inválido.' });
          return;
        }
        if (fromContent && !fromUi) {
          const tabUrl = sender.url || sender.tab?.url || '';
          const parsedTab = U.safeParseUrl(tabUrl);
          if (
            !parsedTab ||
            !U.isXHostname(parsedTab.hostname) ||
            rawRec.kind !== 'post-capture' ||
            !/^x:post-capture:[A-Za-z0-9_-]{1,40}$/.test(String(rawRec.id || '')) ||
            !isValidCapturedPngDataUrl(rawRec.mediaUrl)
          ) {
            sendResponse({ ok: false, error: 'Origem não autorizada para salvar favoritos.' });
            return;
          }
        }
        const safePageUrlFromContent =
          fromContent && !fromUi
            ? (U.isSafeHttpUrl(rawRec.pageUrl) && U.isXHostname(U.safeParseUrl(rawRec.pageUrl)?.hostname || '')
                ? rawRec.pageUrl
                : (sender.tab?.url || 'https://x.com/'))
            : rawRec.pageUrl;
        const safeAuthorUrlFromContent =
          fromContent && !fromUi && U.isSafeHttpUrl(rawRec.authorUrl) && U.isXHostname(U.safeParseUrl(rawRec.authorUrl)?.hostname || '')
            ? rawRec.authorUrl
            : '';
        const safeCompactThumbFromContent =
          fromContent && !fromUi && U.isSafeRasterImageDataUrl(rawRec.thumbDataUrl, 512 * 1024)
            ? rawRec.thumbDataUrl
            : '';
        const rec = (fromContent && !fromUi)
          ? {
              id: String(rawRec.id),
              kind: 'post-capture',
              siteKey: 'x',
              siteName: 'X',
              siteDomain: 'x.com',
              title: String(rawRec.title || rawRec.caption || 'Post do X').slice(0, 180),
              caption: String(rawRec.caption || '').slice(0, 280),
              author: String(rawRec.author || '').slice(0, 64),
              authorName: String(rawRec.authorName || '').slice(0, 120),
              authorUrl: safeAuthorUrlFromContent,
              postId: String(rawRec.postId || '').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 40),
              pageUrl: safePageUrlFromContent,
              mediaUrl: rawRec.mediaUrl,
              previewUrl: safeCompactThumbFromContent || '',
              thumbDataUrl: safeCompactThumbFromContent || '',
              width: Number(rawRec.width) || 0,
              height: Number(rawRec.height) || 0,
              ext: 'png',
              filename: U.sanitizeFilename(
                `${String(rawRec.filename || 'post').replace(/\.[a-z0-9]{1,6}$/i, '')}.png`,
                'png'
              ),
              collection: String(rawRec.collection || 'Geral').slice(0, 60),
              tags: Array.isArray(rawRec.tags) ? rawRec.tags.slice(0, 12) : [],
              note: String(rawRec.note || '').slice(0, 300),
              sunoClipId: '',
              sunoEncrypted: false,
            }
          : rawRec;
        let thumbDataUrl = rec.thumbDataUrl || '';
        if (!thumbDataUrl && (rec.previewUrl || rec.mediaUrl)) {
          thumbDataUrl = await generateOfflineThumbnail(rec.previewUrl || rec.mediaUrl, 480);
        }
        const saved = await putFavorite({
          ...rec,
          thumbDataUrl,
        });

        const settings = await getDownloadSettings();
        const modeFav = settings.favoriteAutoDownload || 'demand';
        const shouldAutoDl =
          modeFav === 'always' ||
          (modeFav === 'images-gifs' && saved.kind !== 'video');

        if (shouldAutoDl && saved.mediaUrl) {
          try {
            await performSingleDirectItemDownload(
              {
                id: saved.id,
                kind: saved.kind,
                url: saved.mediaUrl,
                site: saved.siteDomain || saved.siteKey,
                author: saved.author,
                postId: saved.postId,
                postUrl: saved.pageUrl || '',
                pageUrl: saved.pageUrl || '',
                ext: saved.ext,
                filename: saved.filename,
                sunoClipId: saved.sunoClipId || '',
              },
              {
                tabId: sender.tab?.id || 0,
                settings,
                saveAs: false,
              }
            );
          } catch (dlErr) {
            console.warn('[iBaixador favorite auto-dl]', dlErr);
          }
        }

        ext.runtime.sendMessage({ type: 'FAVORITES_UPDATED' }).catch(() => {});
        sendResponse({ ok: true, favorite: saved });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'OPEN_GALLERY_TAB') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      const tabId = msg.tabId || sender.tab?.id;
      await openGalleryForTab(tabId, { view: msg.view, action: msg.action });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'OPEN_SIDE_PANEL') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    // Firefox requires sidebarAction.open() to be called synchronously inside user-activation
    // without any preceding await!
    if (ext.sidebarAction?.open) {
      Promise.resolve(ext.sidebarAction.open())
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    if (ext.sidePanel?.open && Number.isInteger(Number(msg.windowId)) && Number(msg.windowId) > 0) {
      Promise.resolve(ext.sidePanel.open({ windowId: Number(msg.windowId) }))
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    if (ext.sidePanel?.open && Number.isInteger(Number(msg.tabId)) && Number(msg.tabId) > 0) {
      Promise.resolve(ext.sidePanel.open({ tabId: Number(msg.tabId) }))
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    (async () => {
      try {
        const tabId = await resolveTargetTabId(msg.tabId);
        const tab = tabId ? await ext.tabs.get(tabId).catch(() => null) : null;
        if (ext.sidePanel?.open) {
          if (tab?.windowId) {
            await ext.sidePanel.open({ windowId: tab.windowId });
            sendResponse({ ok: true });
            return;
          }
          if (tabId) {
            await ext.sidePanel.open({ tabId });
            sendResponse({ ok: true });
            return;
          }
        }
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
        return;
      }
      sendResponse({ ok: false, error: 'Painel lateral indisponível neste navegador.' });
    })();
    return true;
  }

  if (msg.type === 'RELOAD_SOURCE_TAB') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (tabId) {
        await ext.tabs.reload(tabId);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'NAVIGATE_SOURCE_TAB') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (tabId && msg.url && U.isSafeHttpUrl(msg.url)) {
        await ext.tabs.update(tabId, { url: msg.url });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'GET_TAB_RECORDING') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.', recording: null });
      return false;
    }
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (!tabId) {
        sendResponse({ ok: true, recording: null });
        return;
      }
      await ensureActiveStateHydrated();
      await reconcileOffscreenState();
      const rec = await hydrateRecordingForTab(tabId);
      if (!rec) {
        sendResponse({ ok: true, recording: null });
        return;
      }
      if (
        (rec.mode === 'browser-bg' || rec.mode === 'mse-capture' || rec.mode === 'tab-capture') &&
        rec.backend === 'offscreen' &&
        isRecordingActiveStatus(rec.status)
      ) {
        try {
          if (ext.runtime?.getContexts) {
            const ctxs = await ext.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
            if (!Array.isArray(ctxs) || ctxs.length === 0) {
              activeRecordingsByTab.delete(tabId);
              persistActiveRecordings();
              restoreBadgeForTab(tabId);
              sendResponse({ ok: true, recording: null });
              return;
            }
          }
        } catch {
          // keep rec
        }
        sendResponse({ ok: true, recording: { ...rec } });
        return;
      }
      sendResponse({ ok: true, recording: { ...rec } });
    })();
    return true;
  }

  if (msg.type === 'ENSURE_REFERER_RULE') {
    if (!isExtensionContextSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    (async () => {
      const ok = await ensureRefererRuleForUrl(msg.url || '', msg.referer || '');
      sendResponse({ ok });
    })();
    return true;
  }

  if (msg.type === 'ENSURE_YOUTUBE_DNR_RULES') {
    if (!isExtensionContextSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    ensureYouTubeInnertubeRule().then((ok) => sendResponse({ ok }));
    return true;
  }

  if (msg.type === 'ENSURE_YOUTUBE_MEDIA_RULE') {
    if (!isExtensionContextSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    ensureYouTubeMediaDnrRule(msg.clientUsed || 'visionos').then((ok) => sendResponse({ ok }));
    return true;
  }

  if (msg.type === 'RESOLVE_YOUTUBE_VOD') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      try {
        const res = await fetchYouTubeVodInfo(msg.videoId || msg.url || '', {
          ensureDnrRule: ensureYouTubeInnertubeRule,
          forceRefresh: Boolean(msg.forceRefresh),
          hl: msg.hl || 'pt-BR',
          gl: msg.gl || 'BR',
        });
        if (res?.ok) {
          await ensureYouTubeMediaDnrRule(res.clientUsed || 'visionos');
        }
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err || 'Falha ao resolver vídeo do YouTube.') });
      }
    })();
    return true;
  }

  if (msg.type === 'GET_SOURCE_TAB_VIDEO_STATE') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, currentTime: 0, duration: 0, paused: true });
      return false;
    }
    (async () => {
      try {
        const tabId = await resolveTargetTabId(msg.tabId);
        if (!tabId) {
          sendResponse({ ok: false, currentTime: 0, duration: 0, paused: true });
          return;
        }
        const res = await ext.tabs.sendMessage(tabId, { type: 'GET_TAB_VIDEO_STATE' }).catch(() => null);
        sendResponse(res || { ok: false, currentTime: 0, duration: 0, paused: true });
      } catch {
        sendResponse({ ok: false, currentTime: 0, duration: 0, paused: true });
      }
    })();
    return true;
  }

  if (msg.type === 'PROXY_TAB_FETCH') {
    if (!isExtensionContextSender(sender)) {
      sendResponse({ ok: false, status: 0, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (!tabId) {
        sendResponse({ ok: false, status: 0, tabGone: true, error: 'Aba de origem indisponível.' });
        return;
      }
      const resp = await fetchViaTab(tabId, {
        url: msg.url,
        responseType: msg.responseType,
        range: msg.range,
        timeoutMs: msg.timeoutMs,
      });
      sendResponse(resp);
    })();
    return true;
  }

  if (msg.type === 'GET_TAB_LIVE_STREAMS') {
    if (!isExtensionContextSender(sender)) {
      sendResponse({ ok: false, liveSubPlaylists: [] });
      return false;
    }
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      const st = tabId ? tabStreamState.get(tabId) : null;
      sendResponse({
        ok: true,
        masterHlsUrl: st?.masterHlsUrl || '',
        latestVideoSubPlaylistUrl: st?.latestVideoSubPlaylistUrl || '',
        latestAudioSubPlaylistUrl: st?.latestAudioSubPlaylistUrl || '',
        liveSubPlaylists: st ? getLiveSubPlaylistsList(st) : [],
      });
    })();
    return true;
  }

  if (
    msg.type === 'START_BG_VOD_DOWNLOAD' ||
    msg.type === 'START_BG_CLIP_DOWNLOAD' ||
    msg.type === 'START_BG_HLS_DOWNLOAD' ||
    msg.type === 'START_BG_MEDIA_CUT_JOB'
  ) {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    const typeMap = {
      START_BG_VOD_DOWNLOAD: 'youtube-vod',
      START_BG_CLIP_DOWNLOAD: 'youtube-clip',
      START_BG_HLS_DOWNLOAD: 'hls-vod',
    };
    const allowedCutTypes = new Set(['hls-clip', 'mp4-audio', 'mp4-clip']);
    const jobType =
      msg.type === 'START_BG_MEDIA_CUT_JOB'
        ? (allowedCutTypes.has(msg.jobType) ? msg.jobType : '')
        : typeMap[msg.type];
    if (!jobType) {
      sendResponse({ ok: false, error: 'Tipo de trabalho de mídia inválido.' });
      return false;
    }
    (async () => {
      try {
        const entry = await startBackgroundVodJob(jobType, msg);
        if (msg.waitForCompletion) {
          const res = await entry.donePromise;
          sendResponse({ ...res, jobId: entry.jobId });
          return;
        }
        sendResponse({ ok: true, jobId: entry.jobId, status: 'running' });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'START_BG_BATCH_DOWNLOAD') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      const tabId = (await resolveTargetTabId(msg.tabId)) || 0;
      const existing = activeBgBatchByTab.get(tabId);
      if (existing && existing.active) {
        sendResponse({ ok: false, error: 'Já existe um download em lote em andamento nesta aba.' });
        return;
      }
      const items = Array.isArray(msg.items) ? msg.items.filter(Boolean) : [];
      if (items.length === 0) {
        sendResponse({ ok: false, error: 'Nenhum item selecionado para baixar.' });
        return;
      }
      runBgBatchDownload(tabId, items, msg.settings);
      sendResponse({ ok: true, total: items.length });
    })();
    return true;
  }

  if (msg.type === 'CANCEL_BG_JOB') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    (async () => {
      await ensureActiveStateHydrated();
      const cancelEntry = async (entry) => {
        if (!entry) return;
        if (entry.backend === 'offscreen') {
          const ack = await ext.runtime
            .sendMessage({ type: 'OFFSCREEN_CANCEL_VOD_JOB', jobId: entry.jobId })
            .catch(() => null);
          if (!ack?.ok) {
            entry.status = 'cancelled';
            activeBgJobs.delete(entry.jobId);
            persistActiveBgJobs();
            syncBgKeepAliveHeartbeat();
            try { entry.resolveWaiter?.({ ok: false, cancelled: true, error: 'Download cancelado.' }); } catch { /* ignore */ }
            broadcastBgJobsUpdated(entry.tabId, {
              kind: 'cancelled',
              jobId: entry.jobId,
              jobType: entry.jobType,
              itemId: entry.itemId,
              error: 'Download cancelado.',
            });
          }
        } else if (entry.controller) {
          try { entry.controller.abort(); } catch { /* ignore */ }
        }
      };
      if (msg.jobId) {
        await cancelEntry(activeBgJobs.get(String(msg.jobId)));
      }
      if (msg.cancelBatch) {
        const tid =
          msg.tabId === 0 || msg.tabId === null
            ? 0
            : (msg.tabId ? (Number(msg.tabId) || 0) : ((await resolveTargetTabId(msg.tabId)) || 0));
        if (tid >= 0) {
          const batch = activeBgBatchByTab.get(tid);
          if (batch) batch.cancelled = true;
          for (const entry of [...activeBgJobs.values()]) {
            if (entry.tabId === tid) {
              await cancelEntry(entry);
            }
          }
        }
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'GET_BG_JOBS_STATE') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, jobs: [], batch: null });
      return false;
    }
    (async () => {
      await ensureActiveStateHydrated();
      await reconcileOffscreenState();
      const tabId = (await resolveTargetTabId(msg.tabId)) || 0;
      sendResponse({ ok: true, ...serializeBgJobsForTab(tabId) });
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_BG_JOB_UPDATE') {
    if (!isOffscreenSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    const jid = String(msg.jobId || '');
    const isTerminal = msg.status !== 'running';
    if (jid && isTerminal) finalizingBgJobIds.add(jid);
    (async () => {
      let shouldCloseOffscreen = false;
      try {
        await ensureActiveStateHydrated();
        const entry = activeBgJobs.get(jid);
        if (!entry) {
          sendResponse({ ok: false });
          return;
        }
        if (msg.status === 'running') {
          entry.progress = msg.progress || entry.progress;
          broadcastBgJobsUpdated(entry.tabId);
          sendResponse({ ok: true });
          return;
        }
        if (msg.status === 'ready' && msg.result) {
          try {
            const finalized = await finalizeBgVodJobResult(entry, msg.result, msg.blobKey || '');
            entry.status = 'done';
            entry.filename = finalized.filename;
            entry.relativePath = finalized.relativePath;
            activeBgJobs.delete(entry.jobId);
            persistActiveBgJobs();
            syncBgKeepAliveHeartbeat();
            settleYtVodClipRecording(entry.job, { status: 'done', finalized });
            broadcastBgJobsUpdated(entry.tabId, {
              kind: 'done',
              jobId: entry.jobId,
              jobType: entry.jobType,
              itemId: entry.itemId,
              ...finalized,
            });
            entry.resolveWaiter(finalized);
            if (msg.result.directDisk) shouldCloseOffscreen = true;
          } catch (err) {
            const errMsg = String(err?.message || err);
            entry.status = 'error';
            entry.error = errMsg;
            activeBgJobs.delete(entry.jobId);
            persistActiveBgJobs();
            syncBgKeepAliveHeartbeat();
            settleYtVodClipRecording(entry.job, { status: 'error', error: errMsg });
            broadcastBgJobsUpdated(entry.tabId, {
              kind: 'error',
              jobId: entry.jobId,
              jobType: entry.jobType,
              itemId: entry.itemId,
              error: errMsg,
            });
            entry.resolveWaiter({ ok: false, error: errMsg });
            shouldCloseOffscreen = true;
          }
          sendResponse({ ok: true });
          return;
        }
        const aborted = msg.status === 'cancelled';
        const errMsg = msg.error || (aborted ? 'Download cancelado.' : 'Falha no download.');
        entry.status = aborted ? 'cancelled' : 'error';
        entry.error = errMsg;
        activeBgJobs.delete(entry.jobId);
        persistActiveBgJobs();
        syncBgKeepAliveHeartbeat();
        settleYtVodClipRecording(entry.job, { status: aborted ? 'cancelled' : 'error', error: errMsg });
        broadcastBgJobsUpdated(entry.tabId, {
          kind: aborted ? 'cancelled' : 'error',
          jobId: entry.jobId,
          jobType: entry.jobType,
          itemId: entry.itemId,
          error: errMsg,
        });
        entry.resolveWaiter({ ok: false, cancelled: aborted, error: errMsg });
        shouldCloseOffscreen = true;
        sendResponse({ ok: true });
      } finally {
        if (jid && isTerminal) finalizingBgJobIds.delete(jid);
        if (shouldCloseOffscreen) scheduleCloseOffscreenDocument(200);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_RECORDING_PROGRESS') {
    if (!isOffscreenSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    const tabId = msg.tabId;
    const applyProgress = (cur) => {
      if (cur && cur.recordingId === msg.recordingId) {
        const updated = {
          ...cur,
          status: cur.status === 'stopping' ? 'stopping' : (msg.status || 'recording'),
          durationSec: Number(msg.durationSec) || cur.durationSec || 0,
          bytesWritten: Number(msg.bytesWritten) || cur.bytesWritten || 0,
          segmentsCount: Number(msg.segmentsCount) || cur.segmentsCount || 0,
          hasAudioTrack: Boolean(msg.hasAudioTrack),
          hasSeparateAudio: Boolean(msg.hasSeparateAudio),
          directDisk: Boolean(msg.directDisk),
          ext: msg.ext || cur.ext || 'mp4',
        };
        activeRecordingsByTab.set(tabId, updated);
        persistActiveRecordings();
        updateActionBadge(tabId, []);
        broadcastRecordingUpdated(tabId, updated);
      }
    };
    const cached = activeRecordingsByTab.get(tabId);
    if (cached) {
      applyProgress(cached);
      sendResponse({ ok: true });
      return false;
    }
    (async () => {
      const hydrated = await hydrateRecordingForTab(tabId);
      applyProgress(hydrated);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_RECORDING_DONE') {
    if (!isOffscreenSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    const finTabId = Number(msg.tabId) || 0;
    if (finTabId) finalizingRecTabs.add(finTabId);
    (async () => {
      let shouldCloseOffscreen = false;
      try {
        const tabId = msg.tabId;
        const cur = (await hydrateRecordingForTab(tabId)) || {};
        if (msg.recordingId && cur?.recordingId && cur.recordingId !== msg.recordingId) {
          sendResponse({ ok: false, stale: true });
          return;
        }
        const finalExt = msg.ext || cur.ext || 'mp4';
        const settings = await getDownloadSettings(cur.settings);
        let savedFilename = msg.filename || `stream.${finalExt}`;
        let savedPath = msg.relativePath || savedFilename;
        let downloadId = null;

        if (!msg.directDisk && msg.blobUrl) {
          if (!isAllowedOwnDownloadUrl(msg.blobUrl)) {
            ext.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', recordingId: msg.recordingId }).catch(() => {});
            sendResponse({ ok: false, error: 'URL de gravação inválida.' });
            return;
          }
          const segs = U.buildDownloadSegments(
            {
              url: cur.url || '',
              site: cur.site || cur.siteKey || 'site',
              author: cur.author || '',
              ext: finalExt,
              filename: savedFilename,
            },
            {
              baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
              organizeBySite: settings.organizeBySite !== false,
              organizeByAuthor: Boolean(settings.organizeByAuthor),
              useCustomRoot: false,
            }
          );
          savedFilename = segs.filename;
          savedPath = segs.relativePath;
          try {
            downloadId = await ext.downloads.download({
              url: msg.blobUrl,
              filename: segs.relativePath,
              conflictAction: 'uniquify',
              saveAs: Boolean(settings.saveAs),
            });
            if (typeof downloadId === 'number' && msg.recordingId) {
              trackOwnDownloadId(downloadId);
              registerOffscreenBlobTracking(downloadId, msg.recordingId, '');
            }
          } catch {
            downloadId = null;
            ext.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', recordingId: msg.recordingId }).catch(() => {});
          }
        }

        await persistCompletedRecording(cur, {
          recordingId: msg.recordingId || cur.recordingId,
          filename: savedFilename,
          relativePath: savedPath,
          customDirSubpath: msg.customDirSubpath || '',
          downloadId,
          bytesWritten: Number(msg.bytesWritten) || cur.bytesWritten || 0,
          durationSec: Number(msg.durationSec) || cur.durationSec || 0,
          hasAudioTrack: Boolean(msg.hasAudioTrack),
          directDisk: Boolean(msg.directDisk),
          ext: finalExt,
          mimeType: msg.mimeType || cur.mimeType || '',
        });

        const finalRec = {
          ...cur,
          status: 'done',
          filename: savedFilename,
          relativePath: savedPath,
          outputPath: savedPath,
          downloadId,
          bytesWritten: Number(msg.bytesWritten) || cur.bytesWritten || 0,
          durationSec: Number(msg.durationSec) || cur.durationSec || 0,
          hasAudioTrack: Boolean(msg.hasAudioTrack),
          directDisk: Boolean(msg.directDisk),
          ext: finalExt,
        };
        activeRecordingsByTab.delete(tabId);
        persistActiveRecordings();
        restoreBadgeForTab(tabId);
        broadcastRecordingUpdated(tabId, finalRec);
        if (msg.directDisk || downloadId === null) {
          shouldCloseOffscreen = true;
        }
        sendResponse({ ok: true });
      } finally {
        if (finTabId) finalizingRecTabs.delete(finTabId);
        if (shouldCloseOffscreen) scheduleCloseOffscreenDocument(200);
      }
    })();
    return true;
  }

  if (msg.type === 'OFFSCREEN_RECORDING_ERROR') {
    if (!isOffscreenSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    const finTabId = Number(msg.tabId) || 0;
    if (finTabId) finalizingRecTabs.add(finTabId);
    (async () => {
      let shouldCloseOffscreen = false;
      try {
        const tabId = msg.tabId;
        const cur = (await hydrateRecordingForTab(tabId)) || {};
        if (msg.recordingId && cur?.recordingId && cur.recordingId !== msg.recordingId) {
          sendResponse({ ok: false, stale: true });
          return;
        }
        if (cur.mode === 'mse-capture') {
          ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_CAPTURE', recordingId: cur.recordingId || '' }).catch(() => {});
        } else if (cur.mode === 'tab-capture') {
          ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: cur.recordingId || '' }).catch(() => {});
        }
        const canFallback =
          cur.mode === 'browser-bg' &&
          cur.status === 'recording' &&
          (Number(cur.bytesWritten) || 0) === 0 &&
          Boolean(cur.fallbackParams);
        activeRecordingsByTab.delete(tabId);
        persistActiveRecordings();
        if (canFallback) {
          getOrCreateTabStreamState(tabId).requiresMseCapture = true;
          const fb = await startTabMseOrVideoCapture(tabId, cur.fallbackParams);
          if (fb?.ok && fb.recording) {
            sendResponse({ ok: true, recovered: true });
            return;
          }
        }
        restoreBadgeForTab(tabId);
        broadcastRecordingUpdated(tabId, {
          ...cur,
          status: 'error',
          error: msg.error || 'Falha ao gravar stream.',
        });
        shouldCloseOffscreen = true;
        sendResponse({ ok: true });
      } finally {
        if (finTabId) finalizingRecTabs.delete(finTabId);
        if (shouldCloseOffscreen) scheduleCloseOffscreenDocument(200);
      }
    })();
    return true;
  }

  if (msg.type === 'MSE_CAPTURE_CHUNK' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    enqueueTabCaptureTask(tabId, async () => {
      const cur = await hydrateRecordingForTab(tabId);
      if (!cur || cur.mode !== 'mse-capture' || cur.recordingId !== msg.recordingId) {
        ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_CAPTURE', recordingId: msg.recordingId || '' }).catch(() => {});
        sendResponse({ ok: false });
        return;
      }
      const byteLength = Number(msg.byteLength) || 0;
      const now = Date.now();
      const updated = {
        ...cur,
        durationSec: Math.max(Number(cur.durationSec) || 0, Number(msg.durationSec) || 0),
        bytesWritten: (Number(cur.bytesWritten) || 0) + byteLength,
        hasAudioTrack: Boolean(msg.hasAudio ?? cur.hasAudioTrack),
      };
      activeRecordingsByTab.set(tabId, updated);
      if (cur.backend === 'offscreen') {
        const ack = await ext.runtime.sendMessage({
          type: 'OFFSCREEN_MSE_CHUNK',
          tabId,
          recordingId: msg.recordingId,
          track: msg.track,
          seq: msg.seq,
          base64: msg.base64,
          byteLength,
          durationSec: msg.durationSec,
          hasAudio: msg.hasAudio,
        }).catch(() => null);
        if (!ack?.ok) {
          ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_CAPTURE', recordingId: msg.recordingId }).catch(() => {});
          activeRecordingsByTab.delete(tabId);
          persistActiveRecordings();
          restoreBadgeForTab(tabId);
          sendResponse({ ok: false });
          return;
        }
      } else {
        const entry = bgMseCapturesByTab.get(tabId);
        if (entry && !entry.failed && entry.recordingId === msg.recordingId) {
          const rawB64 = typeof msg.base64 === 'string' ? msg.base64 : '';
          const estBytes = Math.ceil((rawB64.length * 3) / 4);
          if (estBytes > MAX_INFLIGHT_CAPTURE_BYTES || (entry.queuedBytes || 0) + estBytes > MAX_INFLIGHT_CAPTURE_BYTES) {
            if (typeof entry.fail === 'function') {
              entry.fail(new Error('Fila de gravação MSE excedeu o limite de memória.'));
            }
            sendResponse({ ok: false });
            return;
          } else {
            let bytes = null;
            try {
              bytes = new Uint8Array(base64ToArrayBuffer(rawB64));
            } catch (err) {
              if (typeof entry.fail === 'function') entry.fail(err);
              sendResponse({ ok: false });
              return;
            }
            if (bytes && bytes.byteLength > 0) {
              if ((entry.queuedBytes || 0) + bytes.byteLength > MAX_INFLIGHT_CAPTURE_BYTES) {
                if (typeof entry.fail === 'function') {
                  entry.fail(new Error('Fila de gravação MSE excedeu o limite de memória.'));
                }
                sendResponse({ ok: false });
                return;
              } else {
                entry.queuedBytes = (entry.queuedBytes || 0) + bytes.byteLength;
                entry.chunkChain = entry.chunkChain
                  .then(async () => {
                    if (entry.failed) return;
                    const outputs =
                      msg.track === 'audio' ? entry.muxer.pushAudio(bytes) : entry.muxer.pushVideo(bytes);
                    for (const chunk of outputs) {
                      if (!chunk || chunk.byteLength === 0) continue;
                      await appendRecordingChunk(entry.recordingId, entry.chunkSeq++, chunk);
                      entry.bytesWritten += chunk.byteLength;
                    }
                    entry.durationSec = Math.max(entry.durationSec, Number(msg.durationSec) || 0);
                    entry.hasAudioTrack = entry.muxer.hasAudioTrack() || Boolean(msg.hasAudio ?? entry.hasAudioTrack);
                  })
                  .catch((err) => {
                    if (typeof entry.fail === 'function') entry.fail(err);
                  })
                  .finally(() => {
                    entry.queuedBytes = Math.max(0, (entry.queuedBytes || 0) - bytes.byteLength);
                  });
              }
            }
          }
        }
      }
      if (activeRecordingsByTab.get(tabId)?.recordingId !== msg.recordingId) {
        sendResponse({ ok: false });
        return;
      }
      if (!cur._lastProgressAt || (now - cur._lastProgressAt) >= 850) {
        updated._lastProgressAt = now;
        activeRecordingsByTab.set(tabId, updated);
        persistActiveRecordings();
        updateActionBadge(tabId, []);
        broadcastRecordingUpdated(tabId, updated);
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'MSE_CAPTURE_DONE' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    enqueueTabCaptureTask(tabId, async () => {
      const cur = await hydrateRecordingForTab(tabId);
      if (!cur || cur.mode !== 'mse-capture' || cur.recordingId !== msg.recordingId) {
        ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_CAPTURE', recordingId: msg.recordingId || '' }).catch(() => {});
        sendResponse({ ok: false });
        return;
      }
      if (cur.backend === 'offscreen') {
        await ext.runtime.sendMessage({
          type: 'OFFSCREEN_MSE_FINISH',
          tabId,
          recordingId: msg.recordingId,
          durationSec: msg.durationSec,
          hasAudio: msg.hasAudio,
        }).catch(() => {});
      } else {
        await finalizeBgMseCapture(tabId, cur, {
          durationSec: msg.durationSec,
          hasAudio: msg.hasAudio,
        });
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'MSE_CAPTURE_ERROR' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    enqueueTabCaptureTask(tabId, async () => {
      const cur = await hydrateRecordingForTab(tabId);
      if (cur && cur.mode === 'mse-capture' && cur.recordingId === msg.recordingId) {
        if (cur.backend === 'offscreen') {
          await ext.runtime.sendMessage({ type: 'OFFSCREEN_MSE_ABORT', tabId }).catch(() => {});
          maybeCloseOffscreenDocument();
        } else {
          const entry = bgMseCapturesByTab.get(tabId);
          bgMseCapturesByTab.delete(tabId);
          if (entry) {
            entry.failed = true;
            await entry.chunkChain?.catch?.(() => {});
            await deleteRecordingChunks(entry.recordingId).catch(() => {});
          }
        }
        activeRecordingsByTab.delete(tabId);
        persistActiveRecordings();
        restoreBadgeForTab(tabId);
        broadcastRecordingUpdated(tabId, {
          ...cur,
          status: 'error',
          error: msg.error || 'Falha durante a captura do vídeo.',
        });
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'TAB_CAPTURE_CHUNK' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    enqueueTabCaptureTask(tabId, async () => {
      const cur = await hydrateRecordingForTab(tabId);
      if (!cur || cur.mode !== 'tab-capture' || cur.recordingId !== msg.recordingId) {
        ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: msg.recordingId || '' }).catch(() => {});
        sendResponse({ ok: false });
        return;
      }
      const byteLength = Number(msg.byteLength) || 0;
      const now = Date.now();
      const updated = {
        ...cur,
        durationSec: Math.max(Number(cur.durationSec) || 0, Number(msg.durationSec) || 0),
        bytesWritten: (Number(cur.bytesWritten) || 0) + byteLength,
        hasAudioTrack: Boolean(msg.hasAudio ?? cur.hasAudioTrack),
        ext: msg.ext || cur.ext || 'webm',
      };
      activeRecordingsByTab.set(tabId, updated);
      if (cur.backend === 'offscreen') {
        const ack = await ext.runtime.sendMessage({
          type: 'OFFSCREEN_CAPTURE_CHUNK',
          tabId,
          recordingId: msg.recordingId,
          seq: msg.seq,
          base64: msg.base64,
          byteLength,
          durationSec: msg.durationSec,
          hasAudio: msg.hasAudio,
        }).catch(() => null);
        if (!ack?.ok) {
          ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: msg.recordingId }).catch(() => {});
          activeRecordingsByTab.delete(tabId);
          persistActiveRecordings();
          restoreBadgeForTab(tabId);
          sendResponse({ ok: false });
          return;
        }
      } else {
        const entry = bgCapturesByTab.get(tabId);
        if (entry && !entry.failed && entry.recordingId === msg.recordingId) {
          const rawB64 = typeof msg.base64 === 'string' ? msg.base64 : '';
          const estBytes = Math.ceil((rawB64.length * 3) / 4);
          let bytes = null;
          if (estBytes > MAX_INFLIGHT_CAPTURE_BYTES || (entry.queuedBytes || 0) + estBytes > MAX_INFLIGHT_CAPTURE_BYTES) {
            entry.failed = true;
            bgCapturesByTab.delete(tabId);
            ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: entry.recordingId }).catch(() => {});
            const prevChain = entry.chunkChain || Promise.resolve();
            prevChain.catch(() => {}).finally(() => { deleteRecordingChunks(entry.recordingId).catch(() => {}); });
            activeRecordingsByTab.delete(tabId);
            persistActiveRecordings();
            restoreBadgeForTab(tabId);
            broadcastRecordingUpdated(tabId, {
              ...cur,
              status: 'error',
              error: 'Fila de gravação excedeu o limite de memória.',
            });
            sendResponse({ ok: false });
            return;
          } else {
            try {
              bytes = new Uint8Array(base64ToArrayBuffer(rawB64));
            } catch (err) {
              entry.failed = true;
              bgCapturesByTab.delete(tabId);
              ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: entry.recordingId }).catch(() => {});
              const prevChain = entry.chunkChain || Promise.resolve();
              prevChain.catch(() => {}).finally(() => { deleteRecordingChunks(entry.recordingId).catch(() => {}); });
              activeRecordingsByTab.delete(tabId);
              persistActiveRecordings();
              restoreBadgeForTab(tabId);
              broadcastRecordingUpdated(tabId, {
                ...cur,
                status: 'error',
                error: String(err?.message || err || 'Chunk de gravação inválido.'),
              });
              sendResponse({ ok: false });
              return;
            }
          }
          if (bytes && bytes.byteLength > 0) {
            if ((entry.queuedBytes || 0) + bytes.byteLength > MAX_INFLIGHT_CAPTURE_BYTES) {
              entry.failed = true;
              bgCapturesByTab.delete(tabId);
              ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: entry.recordingId }).catch(() => {});
              const prevChain = entry.chunkChain || Promise.resolve();
              prevChain.catch(() => {}).finally(() => { deleteRecordingChunks(entry.recordingId).catch(() => {}); });
              activeRecordingsByTab.delete(tabId);
              persistActiveRecordings();
              restoreBadgeForTab(tabId);
              broadcastRecordingUpdated(tabId, {
                ...cur,
                status: 'error',
                error: 'Fila de gravação excedeu o limite de memória.',
              });
              sendResponse({ ok: false });
              return;
            } else {
              entry.queuedBytes = (entry.queuedBytes || 0) + bytes.byteLength;
              entry.chunkChain = entry.chunkChain
                .then(async () => {
                  if (entry.failed) return;
                  await appendRecordingChunk(entry.recordingId, entry.chunkSeq++, bytes);
                  entry.bytesWritten += bytes.byteLength;
                  entry.durationSec = Math.max(entry.durationSec, Number(msg.durationSec) || 0);
                  entry.hasAudioTrack = Boolean(msg.hasAudio ?? entry.hasAudioTrack);
                })
                .catch((err) => {
                  if (entry.failed) return;
                  entry.failed = true;
                  bgCapturesByTab.delete(tabId);
                  ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: entry.recordingId }).catch(() => {});
                  deleteRecordingChunks(entry.recordingId).catch(() => {});
                  activeRecordingsByTab.delete(tabId);
                  persistActiveRecordings();
                  restoreBadgeForTab(tabId);
                  broadcastRecordingUpdated(tabId, {
                    ...cur,
                    status: 'error',
                    error: String(err?.message || err || 'Erro ao gravar dados no armazenamento local.'),
                  });
                })
                .finally(() => {
                  entry.queuedBytes = Math.max(0, (entry.queuedBytes || 0) - bytes.byteLength);
                });
            }
          }
        }
      }
      if (activeRecordingsByTab.get(tabId)?.recordingId !== msg.recordingId) {
        sendResponse({ ok: false });
        return;
      }
      if (!cur._lastProgressAt || (now - cur._lastProgressAt) >= 850) {
        updated._lastProgressAt = now;
        activeRecordingsByTab.set(tabId, updated);
        persistActiveRecordings();
        updateActionBadge(tabId, []);
        broadcastRecordingUpdated(tabId, updated);
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'TAB_CAPTURE_DONE' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    enqueueTabCaptureTask(tabId, async () => {
      const cur = await hydrateRecordingForTab(tabId);
      if (!cur || cur.mode !== 'tab-capture' || cur.recordingId !== msg.recordingId) {
        ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: msg.recordingId || '' }).catch(() => {});
        sendResponse({ ok: false });
        return;
      }
      if (cur.backend === 'offscreen') {
        await ext.runtime.sendMessage({
          type: 'OFFSCREEN_CAPTURE_FINISH',
          tabId,
          recordingId: msg.recordingId,
          durationSec: msg.durationSec,
          ext: msg.ext,
          mimeType: msg.mimeType,
          hasAudio: msg.hasAudio,
        }).catch(() => {});
      } else {
        await finalizeBgTabCapture(tabId, cur, {
          durationSec: msg.durationSec,
          ext: msg.ext,
          mimeType: msg.mimeType,
          hasAudio: msg.hasAudio,
        });
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'TAB_CAPTURE_ERROR' && isContentScriptSender(sender)) {
    const tabId = sender.tab.id;
    enqueueTabCaptureTask(tabId, async () => {
      const cur = await hydrateRecordingForTab(tabId);
      if (cur && cur.mode === 'tab-capture' && cur.recordingId === msg.recordingId) {
        if (cur.backend === 'offscreen') {
          await ext.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_ABORT', tabId }).catch(() => {});
          maybeCloseOffscreenDocument();
        } else {
          const entry = bgCapturesByTab.get(tabId);
          bgCapturesByTab.delete(tabId);
          if (entry) {
            entry.failed = true;
            await entry.chunkChain?.catch?.(() => {});
            await deleteRecordingChunks(entry.recordingId).catch(() => {});
          }
        }
        activeRecordingsByTab.delete(tabId);
        persistActiveRecordings();
        restoreBadgeForTab(tabId);
        broadcastRecordingUpdated(tabId, {
          ...cur,
          status: 'error',
          error: msg.error || 'Falha durante gravação pela aba.',
        });
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === 'START_STREAM_RECORDING') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      let lockedTabId = 0;
      try {
        const tabId = await resolveTargetTabId(msg.tabId);
        if (!tabId) {
          sendResponse({ ok: false, error: 'Aba de origem não encontrada.' });
          return;
        }
        if (startingRecordingTabs.has(tabId)) {
          sendResponse({ ok: false, error: 'Já existe uma gravação iniciando nesta aba.' });
          return;
        }
        await ensureActiveStateHydrated();
        await reconcileOffscreenState();
        if (startingRecordingTabs.has(tabId)) {
          sendResponse({ ok: false, error: 'Já existe uma gravação iniciando nesta aba.' });
          return;
        }
        startingRecordingTabs.add(tabId);
        lockedTabId = tabId;
        const existing = await hydrateRecordingForTab(tabId);
        if (existing && isRecordingActiveStatus(existing.status)) {
          sendResponse({ ok: false, error: 'Já existe uma gravação ativa nesta aba.', recording: existing });
          return;
        }
        await ensurePrivateNetworkBlockDnrRules();
        const settings = await getDownloadSettings(msg.settings);
        const clipStartSec =
          msg.clipStartSec !== undefined && msg.clipStartSec !== null && Number.isFinite(Number(msg.clipStartSec))
            ? Number(msg.clipStartSec)
            : null;
        const clipEndSec =
          msg.clipEndSec !== undefined && msg.clipEndSec !== null && Number.isFinite(Number(msg.clipEndSec))
            ? Number(msg.clipEndSec)
            : null;
        const audioOnly = Boolean(msg.audioOnly);
        const preferTabCapture = Boolean(msg.preferTabCapture || audioOnly || clipStartSec !== null || clipEndSec !== null);
        const isClip = Boolean(msg.isClip);
        const rawHlsTarget = (msg.hlsUrl && /\.m3u8(?:[?#]|$)/i.test(msg.hlsUrl))
          ? msg.hlsUrl
          : ((msg.url && /\.m3u8(?:[?#]|$)/i.test(msg.url)) ? msg.url : '');
        const hlsTarget = rawHlsTarget && U.cleanHlsPlaylistUrl ? U.cleanHlsPlaylistUrl(rawHlsTarget) : rawHlsTarget;
        const tabSt = tabStreamState.get(tabId);
        const forceTabMse =
          preferTabCapture ||
          Boolean(tabSt?.requiresMseCapture) ||
          Boolean(hlsTarget && U.isMouflonHlsUrl && U.isMouflonHlsUrl(hlsTarget));

        const fallbackParams = {
          itemId: msg.itemId || '',
          title: msg.title || '',
          url: msg.url || msg.pageUrl || '',
          pageUrl: msg.pageUrl || msg.url || '',
          posterUrl: msg.posterUrl || '',
          site: msg.site || '',
          siteKey: msg.siteKey || 'site',
          author: msg.author || '',
          width: Number(msg.width) || 0,
          height: Number(msg.height) || 0,
          isClip,
          isLive: Boolean(msg.isLive ?? !isClip),
          preferTabCapture,
          clipStartSec,
          clipEndSec,
          audioOnly,
          filenameStem: msg.filenameStem || 'stream',
          settings,
        };

        // Primary path: 100% pure-browser background HLS recording
        if (hlsTarget && !forceTabMse) {
          await ensureRefererRuleForUrl(hlsTarget, msg.pageUrl || '');
          const recordingId = `rec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const stamp = makeTimestampStamp();
          const filenameStem = U.sanitizeSegment(msg.filenameStem || 'stream', 56) || 'stream';
          const canUseOffscreen = Boolean(ext.offscreen?.createDocument);

          const rec = {
            recordingId,
            itemId: msg.itemId || '',
            mode: 'browser-bg',
            isClip,
            isLive: Boolean(msg.isLive ?? !isClip),
            backend: canUseOffscreen ? 'offscreen' : 'bg-native',
            status: 'recording',
            title: msg.title || filenameStem,
            site: msg.site || '',
            siteKey: msg.siteKey || 'site',
            author: msg.author || '',
            url: hlsTarget,
            pageUrl: msg.pageUrl || hlsTarget || '',
            manifestHosts: [...(tabSt?.manifestHosts || [])].slice(0, 32),
            posterUrl: msg.posterUrl || '',
            width: Number(msg.width) || 0,
            height: Number(msg.height) || 0,
            startedAt: Date.now(),
            durationSec: 0,
            bytesWritten: 0,
            segmentsCount: 0,
            hasAudioTrack: false,
            directDisk: false,
            settings,
            fallbackParams,
            error: '',
          };

          if (canUseOffscreen) {
            inFlightOffscreenOps++;
            let started = false;
            try {
              await ensureOffscreenRecorderDocument();
              activeRecordingsByTab.set(tabId, rec);
              persistActiveRecordings();
              const ack = await ext.runtime.sendMessage({
                type: 'OFFSCREEN_START_RECORDING',
                tabId,
                recordingId,
                hlsUrl: hlsTarget,
                fallbackHlsUrl: msg.fallbackUrl || '',
                pageUrl: msg.pageUrl || '',
                filenameStem,
                stamp,
                baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
                organizeBySite: settings.organizeBySite !== false,
                organizeByAuthor: Boolean(settings.organizeByAuthor),
                siteKey: msg.siteKey || 'site',
                author: msg.author || '',
                site: msg.site || '',
              }).catch((err) => ({ ok: false, error: String(err?.message || err) }));

              if (!ack?.ok) {
                activeRecordingsByTab.delete(tabId);
                persistActiveRecordings();
                sendResponse({ ok: false, error: ack?.error || 'Não foi possível iniciar o gravador nativo.' });
                return;
              }
              started = true;
            } finally {
              inFlightOffscreenOps = Math.max(0, inFlightOffscreenOps - 1);
              if (!started) maybeCloseOffscreenDocument();
            }
          } else {
            activeRecordingsByTab.set(tabId, rec);
            startNativeBackgroundRecording(tabId, rec, {
              hlsUrl: hlsTarget,
              fallbackHlsUrl: msg.fallbackUrl || '',
              pageUrl: msg.pageUrl || '',
              filenameStem,
              stamp,
              settings,
            });
          }

          updateActionBadge(tabId, []);
          broadcastRecordingUpdated(tabId, rec);
          sendResponse({ ok: true, recording: { ...rec } });
          return;
        }

        // Secondary & tertiary paths: lossless MSE capture -> MediaRecorder tab capture
        const res = await startTabMseOrVideoCapture(tabId, fallbackParams);
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      } finally {
        if (lockedTabId) startingRecordingTabs.delete(lockedTabId);
      }
    })();
    return true;
  }

  if (msg.type === 'STOP_STREAM_RECORDING') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false, error: 'Acesso negado.' });
      return false;
    }
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (!tabId) {
        sendResponse({ ok: false, error: 'Aba não encontrada.' });
        return;
      }
      await ensureActiveStateHydrated();
      await reconcileOffscreenState();
      const rec = await hydrateRecordingForTab(tabId);
      if (!rec) {
        sendResponse({ ok: false, error: 'Nenhuma gravação ativa encontrada para esta aba.' });
        return;
      }
      if (rec.mode === 'mse-capture') {
        rec.status = 'stopping';
        rec.stageLabel = 'Finalizando...';
        activeRecordingsByTab.set(tabId, rec);
        persistActiveRecordings();
        broadcastRecordingUpdated(tabId, rec);
        const stopAck = await ext.tabs
          .sendMessage(tabId, { type: 'STOP_MSE_CAPTURE', recordingId: rec.recordingId })
          .catch(() => null);
        if (!stopAck?.ok) {
          await enqueueTabCaptureTask(tabId, async () => {
            if (rec.backend === 'offscreen') {
              const finAck = await ext.runtime.sendMessage({
                type: 'OFFSCREEN_MSE_FINISH',
                tabId,
                recordingId: rec.recordingId,
                durationSec: rec.durationSec,
                hasAudio: rec.hasAudioTrack,
              }).catch(() => null);
              if (!finAck?.ok) {
                activeRecordingsByTab.delete(tabId);
                persistActiveRecordings();
                restoreBadgeForTab(tabId);
                broadcastRecordingUpdated(tabId, { ...rec, status: 'error', error: 'Gravação interrompida.' });
              }
            } else {
              await finalizeBgMseCapture(tabId, rec);
            }
          });
        }
        sendResponse({ ok: true, recording: { ...rec } });
        return;
      }

      if (rec.mode === 'tab-capture') {
        rec.status = 'stopping';
        rec.stageLabel = 'Finalizando...';
        activeRecordingsByTab.set(tabId, rec);
        persistActiveRecordings();
        broadcastRecordingUpdated(tabId, rec);
        const stopAck = await ext.tabs
          .sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: rec.recordingId })
          .catch(() => null);
        if (!stopAck?.ok) {
          await enqueueTabCaptureTask(tabId, async () => {
            if (rec.backend === 'offscreen') {
              const finAck = await ext.runtime.sendMessage({
                type: 'OFFSCREEN_CAPTURE_FINISH',
                tabId,
                recordingId: rec.recordingId,
                durationSec: rec.durationSec,
                ext: rec.ext,
                mimeType: rec.mimeType,
                hasAudio: rec.hasAudioTrack,
              }).catch(() => null);
              if (!finAck?.ok) {
                activeRecordingsByTab.delete(tabId);
                persistActiveRecordings();
                restoreBadgeForTab(tabId);
                broadcastRecordingUpdated(tabId, { ...rec, status: 'error', error: 'Gravação interrompida.' });
              }
            } else {
              await finalizeBgTabCapture(tabId, rec);
            }
          });
        }
        sendResponse({ ok: true, recording: { ...rec } });
        return;
      }

      if (rec.mode === 'browser-bg') {
        rec.status = 'stopping';
        rec.stageLabel = 'Finalizando...';
        activeRecordingsByTab.set(tabId, rec);
        persistActiveRecordings();
        broadcastRecordingUpdated(tabId, rec);

        if (rec.backend === 'offscreen') {
          const stopAck = await ext.runtime.sendMessage({ type: 'OFFSCREEN_STOP_RECORDING', tabId }).catch(() => null);
          if (!stopAck?.ok) {
            activeRecordingsByTab.delete(tabId);
            persistActiveRecordings();
            restoreBadgeForTab(tabId);
            broadcastRecordingUpdated(tabId, { ...rec, status: 'error', error: 'Gravação interrompida.' });
          }
        } else {
          const entry = bgRecordersByTab.get(tabId);
          if (entry?.recorder) {
            entry.recorder.stop();
          } else {
            activeRecordingsByTab.delete(tabId);
            persistActiveRecordings();
            restoreBadgeForTab(tabId);
            broadcastRecordingUpdated(tabId, { ...rec, status: 'error', error: 'Gravação interrompida.' });
          }
        }
        sendResponse({ ok: true, recording: { ...rec } });
        return;
      }

      sendResponse({ ok: false, error: 'Nenhuma gravação ativa encontrada para esta aba.' });
    })();
    return true;
  }

  if (msg.type === 'BROWSER_RECORDING_STATE') {
    if (!isExtensionUiSender(sender)) {
      sendResponse({ ok: false });
      return false;
    }
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (!tabId) {
        sendResponse({ ok: false });
        return;
      }
      const rec = msg.recording || null;
      if (rec && isRecordingActiveStatus(rec.status)) {
        const allowedMode = rec.mode === 'yt-vod-clip' ? 'yt-vod-clip' : 'browser';
        const storedRec = { ...rec, mode: allowedMode, updatedAt: Date.now() };
        activeRecordingsByTab.set(tabId, storedRec);
        persistActiveRecordings();
        updateActionBadge(tabId, []);
        broadcastRecordingUpdated(tabId, storedRec);
      } else {
        activeRecordingsByTab.delete(tabId);
        persistActiveRecordings();
        restoreBadgeForTab(tabId);
        broadcastRecordingUpdated(tabId, null);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});

ext.commands.onCommand.addListener((command) => {
  if (command === 'open-gallery-tab') {
    openGalleryForTab(null);
  }
});

ext.tabs.onRemoved.addListener((tabId) => {
  injectedMainHookByTab.delete(tabId);
  firefoxKeepAliveCooldownByTab.delete(tabId);
  clearTabTimers(tabId);
  const tabBatch = activeBgBatchByTab.get(tabId);
  if (tabBatch) tabBatch.cancelled = true;
  for (const [tmpId, entry] of [...authorizedTempBlobs.entries()]) {
    if (entry?.tabId === tabId) releaseAuthorizedTempBlob(tmpId, { deleteChunks: true });
  }
  enqueueTabCaptureTask(tabId, async () => {
    await ensureActiveStateHydrated();
    const activeRec = activeRecordingsByTab.get(tabId);
    if (activeRec && isRecordingActiveStatus(activeRec.status)) {
      if (activeRec.mode === 'mse-capture') {
        if ((Number(activeRec.bytesWritten) || 0) > 0) {
          if (activeRec.backend === 'offscreen') {
            activeRec.status = 'stopping';
            activeRecordingsByTab.set(tabId, activeRec);
            persistActiveRecordings();
            const finAck = await ext.runtime.sendMessage({
              type: 'OFFSCREEN_MSE_FINISH',
              tabId,
              recordingId: activeRec.recordingId,
              durationSec: activeRec.durationSec,
              hasAudio: activeRec.hasAudioTrack,
            }).catch(() => null);
            if (!finAck?.ok) {
              activeRecordingsByTab.delete(tabId);
              persistActiveRecordings();
              restoreBadgeForTab(tabId);
              broadcastRecordingUpdated(tabId, { ...activeRec, status: 'error', error: 'Gravação interrompida.' });
              scheduleCloseOffscreenDocument(200);
            }
          } else {
            await finalizeBgMseCapture(tabId, activeRec);
          }
        } else {
          if (activeRec.backend === 'offscreen') {
            await ext.runtime.sendMessage({ type: 'OFFSCREEN_MSE_ABORT', tabId }).catch(() => {});
            maybeCloseOffscreenDocument();
          } else {
            const entry = bgMseCapturesByTab.get(tabId);
            bgMseCapturesByTab.delete(tabId);
            if (entry) {
              entry.failed = true;
              await entry.chunkChain?.catch?.(() => {});
              await deleteRecordingChunks(entry.recordingId).catch(() => {});
            }
          }
          activeRecordingsByTab.delete(tabId);
          persistActiveRecordings();
        }
        webRequestStore.delete(tabId);
        tabStreamState.delete(tabId);
        lastContextByTab.delete(tabId);
        contentSnapshotByTab.delete(tabId);
        dismissedByTab.delete(tabId);
        clearNudgeTimer(tabId);
        return;
      }
      if (activeRec.mode === 'tab-capture') {
        if ((Number(activeRec.bytesWritten) || 0) > 0) {
          if (activeRec.backend === 'offscreen') {
            activeRec.status = 'stopping';
            activeRecordingsByTab.set(tabId, activeRec);
            persistActiveRecordings();
            const finAck = await ext.runtime.sendMessage({
              type: 'OFFSCREEN_CAPTURE_FINISH',
              tabId,
              recordingId: activeRec.recordingId,
              durationSec: activeRec.durationSec,
              ext: activeRec.ext,
              mimeType: activeRec.mimeType,
              hasAudio: activeRec.hasAudioTrack,
            }).catch(() => null);
            if (!finAck?.ok) {
              activeRecordingsByTab.delete(tabId);
              persistActiveRecordings();
              restoreBadgeForTab(tabId);
              broadcastRecordingUpdated(tabId, { ...activeRec, status: 'error', error: 'Gravação interrompida.' });
              scheduleCloseOffscreenDocument(200);
            }
          } else {
            await finalizeBgTabCapture(tabId, activeRec);
          }
        } else {
          if (activeRec.backend === 'offscreen') {
            await ext.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_ABORT', tabId }).catch(() => {});
            maybeCloseOffscreenDocument();
          } else {
            const entry = bgCapturesByTab.get(tabId);
            bgCapturesByTab.delete(tabId);
            if (entry) {
              entry.failed = true;
              await entry.chunkChain?.catch?.(() => {});
              await deleteRecordingChunks(entry.recordingId).catch(() => {});
            }
          }
          activeRecordingsByTab.delete(tabId);
          persistActiveRecordings();
        }
        webRequestStore.delete(tabId);
        tabStreamState.delete(tabId);
        lastContextByTab.delete(tabId);
        contentSnapshotByTab.delete(tabId);
        dismissedByTab.delete(tabId);
        clearNudgeTimer(tabId);
        return;
      }
      if (activeRec.mode === 'browser-bg') {
        if (activeRec.backend === 'offscreen') {
          activeRec.status = 'stopping';
          activeRecordingsByTab.set(tabId, activeRec);
          persistActiveRecordings();
          const stopAck = await ext.runtime.sendMessage({ type: 'OFFSCREEN_STOP_RECORDING', tabId }).catch(() => null);
          if (!stopAck?.ok) {
            activeRecordingsByTab.delete(tabId);
            persistActiveRecordings();
            broadcastRecordingUpdated(tabId, { ...activeRec, status: 'error', error: 'Gravação interrompida.' });
          }
        } else {
          const entry = bgRecordersByTab.get(tabId);
          if (entry?.recorder) {
            entry.recorder.stop();
          } else {
            activeRecordingsByTab.delete(tabId);
            persistActiveRecordings();
            broadcastRecordingUpdated(tabId, { ...activeRec, status: 'error', error: 'Gravação interrompida.' });
          }
        }
        webRequestStore.delete(tabId);
        tabStreamState.delete(tabId);
        lastContextByTab.delete(tabId);
        contentSnapshotByTab.delete(tabId);
        dismissedByTab.delete(tabId);
        clearNudgeTimer(tabId);
        return;
      }
    }
    if (activeRecordingsByTab.delete(tabId)) {
      persistActiveRecordings();
    }
    injectedMainHookByTab.delete(tabId);

    webRequestStore.delete(tabId);
    tabStreamState.delete(tabId);
    lastContextByTab.delete(tabId);
    contentSnapshotByTab.delete(tabId);
    dismissedByTab.delete(tabId);
    clearNudgeTimer(tabId);
  });
});

ext.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    injectedMainHookByTab.delete(tabId);
  }
  if (changeInfo.url) {
    injectedMainHookByTab.delete(tabId);
    const newCtx = U.getContextKey(changeInfo.url);
    const prevCtx = lastContextByTab.get(tabId);
    const curRec = activeRecordingsByTab.get(tabId);
    const recCtxChanged = Boolean(curRec?.pageUrl && U.getContextKey(curRec.pageUrl) !== newCtx);
    const needsHydratedCheck = !initialStateHydrated;
    if ((prevCtx && prevCtx !== newCtx) || recCtxChanged || needsHydratedCheck) {
      if ((prevCtx && prevCtx !== newCtx) || recCtxChanged) {
        clearTabTimers(tabId);
      }
      enqueueTabCaptureTask(tabId, async () => {
        await ensureActiveStateHydrated();
        const activeRec = activeRecordingsByTab.get(tabId);
        const activeRecCtxChanged = Boolean(activeRec?.pageUrl && U.getContextKey(activeRec.pageUrl) !== newCtx);
        if (
          activeRec &&
          activeRecCtxChanged &&
          isRecordingActiveStatus(activeRec.status) &&
          (activeRec.mode === 'mse-capture' || activeRec.mode === 'tab-capture')
        ) {
          if (activeRec.mode === 'mse-capture') {
            if ((Number(activeRec.bytesWritten) || 0) > 0) {
              activeRec.status = 'stopping';
              activeRecordingsByTab.set(tabId, activeRec);
              persistActiveRecordings();
              if (activeRec.backend === 'offscreen') {
                const finAck = await ext.runtime.sendMessage({
                  type: 'OFFSCREEN_MSE_FINISH',
                  tabId,
                  recordingId: activeRec.recordingId,
                  durationSec: activeRec.durationSec,
                  hasAudio: activeRec.hasAudioTrack,
                }).catch(() => null);
                if (!finAck?.ok) {
                  activeRecordingsByTab.delete(tabId);
                  persistActiveRecordings();
                  restoreBadgeForTab(tabId);
                  broadcastRecordingUpdated(tabId, {
                    ...activeRec,
                    status: 'error',
                    error: 'Gravação interrompida pela navegação.',
                  });
                  scheduleCloseOffscreenDocument(200);
                }
              } else {
                await finalizeBgMseCapture(tabId, activeRec);
              }
            } else {
              if (activeRec.backend === 'offscreen') {
                await ext.runtime.sendMessage({ type: 'OFFSCREEN_MSE_ABORT', tabId }).catch(() => {});
                scheduleCloseOffscreenDocument(200);
              } else {
                const entry = bgMseCapturesByTab.get(tabId);
                bgMseCapturesByTab.delete(tabId);
                if (entry) {
                  entry.failed = true;
                  await entry.chunkChain?.catch?.(() => {});
                  await deleteRecordingChunks(entry.recordingId).catch(() => {});
                }
              }
              activeRecordingsByTab.delete(tabId);
              persistActiveRecordings();
              restoreBadgeForTab(tabId);
              broadcastRecordingUpdated(tabId, {
                ...activeRec,
                status: 'error',
                error: 'Gravação interrompida pela navegação.',
              });
            }
          } else if (activeRec.mode === 'tab-capture') {
            if ((Number(activeRec.bytesWritten) || 0) > 0) {
              activeRec.status = 'stopping';
              activeRecordingsByTab.set(tabId, activeRec);
              persistActiveRecordings();
              if (activeRec.backend === 'offscreen') {
                const finAck = await ext.runtime.sendMessage({
                  type: 'OFFSCREEN_CAPTURE_FINISH',
                  tabId,
                  recordingId: activeRec.recordingId,
                  durationSec: activeRec.durationSec,
                  ext: activeRec.ext,
                  mimeType: activeRec.mimeType,
                  hasAudio: activeRec.hasAudioTrack,
                }).catch(() => null);
                if (!finAck?.ok) {
                  activeRecordingsByTab.delete(tabId);
                  persistActiveRecordings();
                  restoreBadgeForTab(tabId);
                  broadcastRecordingUpdated(tabId, {
                    ...activeRec,
                    status: 'error',
                    error: 'Gravação interrompida pela navegação.',
                  });
                  scheduleCloseOffscreenDocument(200);
                }
              } else {
                await finalizeBgTabCapture(tabId, activeRec);
              }
            } else {
              if (activeRec.backend === 'offscreen') {
                await ext.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_ABORT', tabId }).catch(() => {});
                scheduleCloseOffscreenDocument(200);
              } else {
                const entry = bgCapturesByTab.get(tabId);
                bgCapturesByTab.delete(tabId);
                if (entry) {
                  entry.failed = true;
                  await entry.chunkChain?.catch?.(() => {});
                  await deleteRecordingChunks(entry.recordingId).catch(() => {});
                }
              }
              activeRecordingsByTab.delete(tabId);
              persistActiveRecordings();
              restoreBadgeForTab(tabId);
              broadcastRecordingUpdated(tabId, {
                ...activeRec,
                status: 'error',
                error: 'Gravação interrompida pela navegação.',
              });
            }
          }
        }
      });
      if ((prevCtx && prevCtx !== newCtx) || recCtxChanged) {
        lastContextByTab.set(tabId, newCtx);
        webRequestStore.delete(tabId);
        tabStreamState.delete(tabId);
        contentSnapshotByTab.delete(tabId);
        dismissedByTab.delete(tabId);
        updateActionBadge(tabId, []);
      }
    }
  }
});
