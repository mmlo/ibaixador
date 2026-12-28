import { recordDownload, getSavedDirHandle } from '../shared/favorites-db.js';
import { fetchSunoDecryptedAudio, bytesToDataUrl } from '../shared/suno-decrypt.js';
import { appendRecordingChunk, deleteRecordingChunks } from '../shared/recording-store.js';
import { createTabFallbackFetch } from '../shared/tab-fetch.js';
import {
  runYouTubeVodDownloadJob,
  runYouTubeClipDownloadJob,
  runHlsVodDownloadJob,
  runDirectMp4MediaJob,
} from '../shared/vod-download-jobs.js';

export function createDownloadJobsManager({
  ext,
  U,
  Sites,
  B,
  SUNO_IPC_INLINE_MAX_BYTES,
  activeBgJobs,
  activeBgBatchByTab,
  finalizingBgJobIds,
  pendingOffscreenBlobs,
  tabStreamState = null,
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
  enterOffscreenOp,
  leaveOffscreenOp,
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
  getActiveRecordingForTab,
  isAllowedOwnDownloadUrl,
  releaseAuthorizedTempBlob,
  allocateAuthorizedTempBlob,
  onClipJobSettled = () => {},
}) {
function serializeBgJobsForTab(tabId) {
  const jobs = [];
  const allRunningJobs = [];
  for (const j of activeBgJobs.values()) {
    const serialized = {
      jobId: j.jobId,
      jobType: j.jobType,
      tabId: j.tabId,
      itemId: j.itemId,
      title: j.title || '',
      status: j.status,
      progress: j.progress || null,
      filename: j.filename || '',
      relativePath: j.relativePath || '',
      error: j.error || '',
    };
    if (!tabId || j.tabId === tabId) {
      jobs.push(serialized);
    }
    if (j.status === 'running' && j.itemId) {
      allRunningJobs.push(serialized);
    }
  }
  const batch = (tabId ? activeBgBatchByTab.get(tabId) : null) || activeBgBatchByTab.get(0) || null;
  return {
    jobs,
    allRunningJobs,
    batch: batch
      ? {
          tabId: batch.tabId,
          active: Boolean(batch.active),
          cancelled: Boolean(batch.cancelled),
          done: Number(batch.done) || 0,
          total: Number(batch.total) || 0,
          succeeded: Number(batch.succeeded) || 0,
          failed: Number(batch.failed) || 0,
          currentTitle: batch.currentTitle || '',
        }
      : null,
  };
}

function broadcastBgJobsUpdated(tabId, event = null) {
  const snapshot = serializeBgJobsForTab(tabId);
  ext.runtime
    .sendMessage({
      type: 'BG_JOBS_UPDATED',
      tabId: tabId || 0,
      ...snapshot,
      event,
    })
    .catch(() => {});
}

async function finalizeBgVodJobResult(entry, result, blobKey = '') {
  const job = entry.job || {};
  const settings = await getDownloadSettings(job.settings);
  let downloadId = null;

  if (!result.directDisk && result.blobUrl) {
    if (!isAllowedOwnDownloadUrl(result.blobUrl)) {
      throw new Error('URL de download interno inválida.');
    }
    try {
      downloadId = await ext.downloads.download({
        url: result.blobUrl,
        filename: result.relativePath || result.filename || 'media.mp4',
        conflictAction: 'uniquify',
        saveAs: Boolean(settings.saveAs),
      });
      if (typeof downloadId === 'number') {
        trackOwnDownloadId(downloadId);
        if (entry.backend === 'offscreen' && blobKey) {
          registerOffscreenBlobTracking(downloadId, blobKey, result.tmpId || '');
        } else if (entry.backend === 'bg-native') {
          registerBlobUrlForCleanup(downloadId, result.blobUrl, result.tmpId || '');
        }
      }
    } catch (err) {
      if (entry.backend === 'offscreen' && blobKey) {
        ext.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE_BLOB', recordingId: blobKey }).catch(() => {});
      } else if (entry.backend === 'bg-native') {
        try { URL.revokeObjectURL(result.blobUrl); } catch { /* ignore */ }
        if (result.tmpId) deleteRecordingChunks(result.tmpId).catch(() => {});
      }
      throw err;
    }
  }

  const item = job.item || {};
  const isClipJob = ['youtube-clip', 'hls-clip', 'mp4-clip'].includes(entry.jobType);
  const isAudioOnlyOnVideo =
    item.kind === 'video' &&
    (entry.jobType === 'mp4-audio' ||
      Boolean(job.audioOnly) ||
      job.presetKey === 'audio' ||
      String(result?.ext || '').toLowerCase() === 'm4a');
  if (item.id && !job.skipRecord && !isClipJob && !isAudioOnlyOnVideo) {
    await recordDownload({
      id: item.id,
      url: item.url || job.hlsUrl || '',
      siteKey: item.siteKey || Sites.resolveSiteInfo(item.site || item.postUrl || item.url || '').siteKey || 'site',
      filename: result.filename || item.filename || '',
      localPath: result.relativePath || result.filename || '',
      downloadId,
      downloadedAt: Date.now(),
      variantKey: String(job.variantKey || job.presetKey || ''),
      audioTrackId: String(job.audioTrackId || ''),
      isDefaultVariant: Boolean(job.isDefaultVariant ?? (!job.presetKey || job.presetKey === 'best')),
      isDefaultAudio: Boolean(job.isDefaultAudio ?? !job.audioTrackId),
    }).catch(() => {});
    ext.runtime.sendMessage({ type: 'FAVORITES_UPDATED' }).catch(() => {});
  }

  if (isClipJob && result.recordingId) {
    const resolvedSite = Sites.resolveSiteInfo(item.postUrl || item.site || item.url || job.pageUrl || '');
    const modeLabel = entry.jobType === 'youtube-clip' ? 'yt-clip' : entry.jobType;
    await persistCompletedRecording(
      {
        recordingId: result.recordingId,
        itemId: item.id || '',
        mode: modeLabel,
        isClip: true,
        isLive: false,
        title: item.caption || job.title || result.filename || 'Trecho',
        site: item.site || resolvedSite.siteDomain || 'site',
        siteKey: resolvedSite.siteKey || 'site',
        author: item.author || '',
        url: item.url || item.postUrl || job.mediaUrl || job.hlsUrl || '',
        pageUrl: item.postUrl || job.pageUrl || item.url || '',
        posterUrl: item.posterUrl || item.previewUrl || '',
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        hasAudioTrack: result.hasAudioTrack !== false,
      },
      {
        recordingId: result.recordingId,
        filename: result.filename || '',
        relativePath: result.relativePath || result.filename || '',
        customDirSubpath: result.customDirSubpath || '',
        downloadId,
        bytesWritten: Number(result.bytesWritten) || 0,
        durationSec: Number(result.durationSec) || 0,
        hasAudioTrack: result.hasAudioTrack !== false,
        directDisk: Boolean(result.directDisk),
        ext: result.ext || 'mp4',
        mimeType: result.mimeType || (result.ext === 'm4a' ? 'audio/mp4' : 'video/mp4'),
      }
    );
  }

  return {
    ok: true,
    downloadId,
    directDisk: Boolean(result.directDisk),
    filename: result.filename || '',
    relativePath: result.relativePath || result.filename || '',
    recordingId: result.recordingId || '',
    bytesWritten: Number(result.bytesWritten) || 0,
  };
}

async function startBackgroundVodJob(jobType, payload) {
  await ensureActiveStateHydrated();
  const isClipType = ['youtube-clip', 'hls-clip', 'mp4-clip'].includes(jobType);
  const reqItemId = String(payload.item?.id || payload.itemId || '');
  const reqPresetKey = String(payload.presetKey || '');
  const reqAudioTrackId = String(payload.audioTrackId || '');

  if (!isClipType && reqItemId) {
    for (const existing of activeBgJobs.values()) {
      if (
        existing.status === 'running' &&
        existing.jobType === jobType &&
        existing.itemId === reqItemId &&
        existing.presetKey === reqPresetKey &&
        existing.audioTrackId === reqAudioTrackId
      ) {
        return existing;
      }
    }
  }

  const jobId = `bg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const isExplicitlyDetached =
    Boolean(payload.isolated) || payload.tabId === null || payload.tabId === 0;
  const tabId = isExplicitlyDetached ? 0 : await resolveTargetTabId(payload.tabId);
  const settings = await getDownloadSettings(payload.settings);
  const canUseOffscreen = Boolean(ext.offscreen?.createDocument);
  const job = {
    ...payload,
    jobId,
    jobType,
    tabId: tabId || 0,
    settings,
    recordingId: isClipType
      ? payload.recordingId || `clip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      : '',
  };

  let resolveWaiter;
  const donePromise = new Promise((resolve) => {
    resolveWaiter = resolve;
  });

  const entry = {
    jobId,
    jobType,
    tabId: job.tabId,
    itemId: reqItemId,
    presetKey: reqPresetKey,
    audioTrackId: reqAudioTrackId,
    manifestHosts: job.tabId
      ? [...(tabStreamState?.get?.(job.tabId)?.manifestHosts || [])].slice(0, 32)
      : [],
    title: job.item?.caption || job.title || job.item?.filename || 'Download',
    status: 'running',
    progress: { percent: 0, loadedBytes: 0, totalBytes: 0 },
    backend: canUseOffscreen ? 'offscreen' : 'bg-native',
    controller: canUseOffscreen ? null : new AbortController(),
    job,
    filename: '',
    relativePath: '',
    error: '',
    resolveWaiter,
    donePromise,
  };

  activeBgJobs.set(jobId, entry);
  persistActiveBgJobs();
  syncBgKeepAliveHeartbeat();
  broadcastBgJobsUpdated(entry.tabId, { kind: 'started', jobId, jobType, itemId: entry.itemId });

  if (canUseOffscreen) {
    enterOffscreenOp();
    try {
      await ensurePrivateNetworkBlockDnrRules();
      await ensureOffscreenRecorderDocument();
      const ack = await ext.runtime.sendMessage({
        type: 'OFFSCREEN_START_VOD_JOB',
        job,
      });
      if (!ack?.ok) {
        throw new Error(ack?.error || 'Não foi possível iniciar o download em segundo plano.');
      }
      return entry;
    } catch (err) {
      activeBgJobs.delete(jobId);
      persistActiveBgJobs();
      syncBgKeepAliveHeartbeat();
      const errMsg = String(err?.message || err);
      entry.status = 'error';
      entry.error = errMsg;
      onClipJobSettled(entry.job, { status: 'error', error: errMsg });
      broadcastBgJobsUpdated(entry.tabId, { kind: 'error', jobId, jobType, itemId: entry.itemId, error: errMsg });
      resolveWaiter({ ok: false, error: errMsg });
      throw err;
    } finally {
      leaveOffscreenOp();
      if (entry.status !== 'running') maybeCloseOffscreenDocument();
    }
  }

  // Firefox / non-offscreen native background execution
  (async () => {
    let lastProgAt = 0;
    const onProgress = (progress) => {
      entry.progress = progress;
      const now = Date.now();
      if ((progress?.percent || 0) < 100 && now - lastProgAt < 350) return;
      lastProgAt = now;
      broadcastBgJobsUpdated(entry.tabId);
    };
    try {
      let result;
      if (jobType === 'youtube-vod') {
        result = await runYouTubeVodDownloadJob(job, {
          signal: entry.controller.signal,
          ensureDnrRule: ensureYouTubeInnertubeRule,
          ensureMediaDnrRule: ensureYouTubeMediaDnrRule,
          onProgress,
          canUseCustomDir: false,
        });
      } else if (jobType === 'youtube-clip') {
        result = await runYouTubeClipDownloadJob(job, {
          signal: entry.controller.signal,
          ensureDnrRule: ensureYouTubeInnertubeRule,
          ensureMediaDnrRule: ensureYouTubeMediaDnrRule,
          onProgress,
          canUseCustomDir: false,
        });
      } else if (jobType === 'hls-vod' || jobType === 'hls-clip') {
        const fetchFn = job.tabId
          ? createTabFallbackFetch({
              allowPrivateNetwork: false,
              sendTabFetch: (req) => fetchViaTab(job.tabId, req),
            })
          : undefined;
        result = await runHlsVodDownloadJob(
          { ...job, isClip: jobType === 'hls-clip' || Boolean(job.isClip) },
          {
            signal: entry.controller.signal,
            fetchFn,
            onHostDiscovered: (discoveredUrl) => {
              const host = U.safeParseUrl?.(discoveredUrl)?.hostname?.toLowerCase() || '';
              if (host && entry.manifestHosts.length < 32 && !entry.manifestHosts.includes(host)) {
                entry.manifestHosts.push(host);
              }
              return ensureRefererRuleForUrl(discoveredUrl, job.pageUrl || '');
            },
            onProgress,
            canUseCustomDir: false,
          }
        );
      } else if (jobType === 'mp4-audio' || jobType === 'mp4-clip') {
        const fetchFn = job.tabId
          ? createTabFallbackFetch({
              allowPrivateNetwork: false,
              sendTabFetch: (req) => fetchViaTab(job.tabId, req),
            })
          : undefined;
        result = await runDirectMp4MediaJob(
          {
            ...job,
            audioOnly: jobType === 'mp4-audio' || Boolean(job.audioOnly),
            isClip: jobType === 'mp4-clip' || Boolean(job.isClip),
          },
          {
            signal: entry.controller.signal,
            fetchFn,
            onHostDiscovered: (discoveredUrl) => {
              const host = U.safeParseUrl?.(discoveredUrl)?.hostname?.toLowerCase() || '';
              if (host && entry.manifestHosts.length < 32 && !entry.manifestHosts.includes(host)) {
                entry.manifestHosts.push(host);
              }
              return ensureRefererRuleForUrl(discoveredUrl, job.pageUrl || '');
            },
            onProgress,
            canUseCustomDir: false,
          }
        );
      } else {
        throw new Error(`Tipo de download desconhecido: ${jobType}`);
      }

      const finalized = await finalizeBgVodJobResult(entry, result, '');
      entry.status = 'done';
      entry.filename = finalized.filename;
      entry.relativePath = finalized.relativePath;
      activeBgJobs.delete(jobId);
      syncBgKeepAliveHeartbeat();
      onClipJobSettled(entry.job, { status: 'done', finalized });
      broadcastBgJobsUpdated(entry.tabId, {
        kind: 'done',
        jobId,
        jobType,
        itemId: entry.itemId,
        ...finalized,
      });
      resolveWaiter(finalized);
    } catch (err) {
      const aborted = err?.name === 'AbortError' || entry.controller?.signal?.aborted;
      const errMsg = aborted ? 'Download cancelado.' : String(err?.message || err);
      entry.status = aborted ? 'cancelled' : 'error';
      entry.error = errMsg;
      activeBgJobs.delete(jobId);
      syncBgKeepAliveHeartbeat();
      onClipJobSettled(entry.job, { status: aborted ? 'cancelled' : 'error', error: errMsg });
      broadcastBgJobsUpdated(entry.tabId, {
        kind: aborted ? 'cancelled' : 'error',
        jobId,
        jobType,
        itemId: entry.itemId,
        error: errMsg,
      });
      resolveWaiter({ ok: false, cancelled: aborted, error: errMsg });
    }
  })();

  return entry;
}

async function performSingleDirectItemDownload(item, { tabId, settings, saveAs }) {
  if (!item) return { ok: false, error: 'Item inválido.' };
  if (item.isLiveStream) return { ok: false, error: 'Transmissão ao vivo deve ser gravada.' };
  const rawUrl = item.url || item.hlsUrl || '';
  if (!rawUrl) return { ok: false, error: 'URL ausente.' };

  if (item.engine === 'youtube-vod' || (U.isYouTubeHostname(item.site || '') && !item.url?.includes('.jpg') && item.kind === 'video')) {
    const entry = await startBackgroundVodJob('youtube-vod', {
      tabId,
      item,
      videoId: item.postId || item.videoId || '',
      presetKey: item.presetKey || 'best',
      variantKey: item.variantKey || '',
      isDefaultVariant: Boolean(item.isDefaultVariant),
      audioTrackId: item.audioTrackId || '',
      isDefaultAudio: Boolean(item.isDefaultAudio ?? !item.audioTrackId),
      audioOnly: Boolean(item.audioOnly),
      settings: { ...settings, saveAs: false },
    });
    return await entry.donePromise;
  }

  const hlsCandidate = item.hlsUrl || (rawUrl.includes('.m3u8') ? rawUrl : '');
  if (hlsCandidate && !item.isLiveStream) {
    const entry = await startBackgroundVodJob('hls-vod', {
      tabId,
      item,
      hlsUrl: hlsCandidate,
      variantUrl: item.variantUrl || '',
      variantKey: item.variantKey || '',
      isDefaultVariant: Boolean(item.isDefaultVariant),
      audioTrackId: item.audioTrackId || '',
      isDefaultAudio: Boolean(item.isDefaultAudio ?? !item.audioTrackId),
      audioOnly: Boolean(item.audioOnly),
      pageUrl: item.postUrl || item.pageUrl || '',
      settings: { ...settings, saveAs: false },
    });
    return await entry.donePromise;
  }

  if (item.audioOnly && !item.isLiveStream && /^https?:\/\//i.test(rawUrl)) {
    const entry = await startBackgroundVodJob('mp4-audio', {
      tabId,
      item,
      mediaUrl: rawUrl,
      audioOnly: true,
      pageUrl: item.postUrl || item.pageUrl || '',
      settings: { ...settings, saveAs: false },
    });
    return await entry.donePromise;
  }

  let targetUrl = rawUrl;
  const sunoClipId = String(item.sunoClipId || '');
  const segs = U.buildDownloadSegments({ ...item, url: rawUrl }, {
    baseSubfolder: settings.baseSubfolder,
    organizeBySite: settings.organizeBySite !== false,
    organizeByAuthor: Boolean(settings.organizeByAuthor),
    useCustomRoot: false,
  });
  let filename = segs.relativePath;

  let sunoTmpRecId = '';
  let sunoMimeType = 'audio/mp4';

  try {
  await ensurePrivateNetworkBlockDnrRules();

  if (sunoClipId) {
    await ensureSunoApiDnrRule();
    const decrypted = await fetchSunoDecryptedAudio({
      clipId: sunoClipId,
      url: /^https?:\/\//i.test(rawUrl) ? rawUrl : '',
    });
    sunoMimeType = decrypted.mimeType || 'audio/mp4';
    const safeSunoExt =
      decrypted.ext &&
      /^[a-z0-9]{2,5}$/i.test(decrypted.ext) &&
      (U.ALLOWED_DOWNLOAD_EXTS
        ? U.ALLOWED_DOWNLOAD_EXTS.has(decrypted.ext.toLowerCase())
        : ['m4a', 'mp3', 'mp4', 'wav', 'ogg', 'webm'].includes(decrypted.ext.toLowerCase()))
        ? decrypted.ext.toLowerCase()
        : '';
    if (safeSunoExt) {
      const nextBase = U.sanitizeFilename(
        String(segs.filename || item.filename || 'audio').replace(/\.[a-z0-9]{2,5}$/i, '') + `.${safeSunoExt}`,
        safeSunoExt
      );
      segs.filename = nextBase;
      segs.relativePath = [...(segs.folders || []), nextBase].filter(Boolean).join('/');
      filename = segs.relativePath;
    }
    if (decrypted.bytes.byteLength > SUNO_IPC_INLINE_MAX_BYTES) {
      sunoTmpRecId = `suno_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await appendRecordingChunk(sunoTmpRecId, 0, decrypted.bytes);
      targetUrl = '';
    } else {
      targetUrl = bytesToDataUrl(decrypted.bytes, sunoMimeType);
    }
  } else if (rawUrl.startsWith('blob:') && tabId) {
    const allocatedTmpId = allocateAuthorizedTempBlob(tabId);
    if (!allocatedTmpId) {
      return { ok: false, error: 'Limite de transferências temporárias atingido. Tente novamente em instantes.' };
    }
    const blobRes = await ext.tabs
      .sendMessage(tabId, { type: 'FETCH_BLOB_DATA_URL', url: rawUrl, filename: segs.filename, tmpId: allocatedTmpId })
      .catch(() => null);
    if (
      blobRes?.ok &&
      blobRes.detectedExt &&
      U.ALLOWED_DOWNLOAD_EXTS?.has(String(blobRes.detectedExt).toLowerCase()) &&
      String(blobRes.detectedExt).toLowerCase() !== String(item.ext || '').toLowerCase()
    ) {
      const safeExt = String(blobRes.detectedExt).toLowerCase();
      const nextBase = U.sanitizeFilename(
        String(segs.filename || item.filename || 'media').replace(/\.[a-z0-9]{2,5}$/i, '') + `.${safeExt}`,
        safeExt
      );
      segs.filename = nextBase;
      segs.relativePath = [...(segs.folders || []), nextBase].filter(Boolean).join('/');
      filename = segs.relativePath;
    }
    if (blobRes?.ok && blobRes.tmpRecordingId === allocatedTmpId) {
      releaseAuthorizedTempBlob(allocatedTmpId, { deleteChunks: false });
      sunoTmpRecId = allocatedTmpId;
      sunoMimeType = blobRes.mimeType || 'application/octet-stream';
      targetUrl = '';
    } else if (!blobRes?.ok || !blobRes.dataUrl) {
      releaseAuthorizedTempBlob(allocatedTmpId, { deleteChunks: true });
      return { ok: false, error: blobRes?.error || 'Falha ao ler mídia blob da aba.' };
    } else {
      releaseAuthorizedTempBlob(allocatedTmpId, { deleteChunks: true });
      if (!U.isSafeMediaDataUrl(blobRes.dataUrl)) {
        return { ok: false, error: 'Tipo de mídia blob bloqueado por segurança.' };
      }
      targetUrl = blobRes.dataUrl;
    }
  } else if (rawUrl.startsWith('data:')) {
    if (!U.isSafeMediaDataUrl(rawUrl)) {
      return { ok: false, error: 'Tipo de data URL bloqueado por segurança.' };
    }
  } else {
    if (!U.isSafeHttpUrl(rawUrl)) {
      return { ok: false, error: 'URL bloqueada por segurança.' };
    }
    const refererSrc = item.frameReferer || item.postUrl || item.pageUrl || '';
    if (refererSrc) await ensureRefererRuleForUrl(rawUrl, refererSrc);
    const isHttpImage =
      item.kind === 'image' ||
      /\.(jpe?g|png|webp|avif|gif)(?:[?#]|$)/i.test(rawUrl) ||
      (item.ext && ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif'].includes(item.ext.toLowerCase()));
    if (isHttpImage) {
      const parsedDl = U.safeParseUrl(rawUrl);
      if (parsedDl && hasRefererRuleForHost(parsedDl.hostname.toLowerCase())) {
        const dataUrl = await fetchImageDataUrlWithReferer(rawUrl, refererSrc);
        if (dataUrl) targetUrl = dataUrl;
      }
    }
  }

  // Try writing direct batch item to granted custom PC folder via offscreen document (Chrome/Edge)
  if (ext.offscreen?.createDocument && (targetUrl || sunoTmpRecId)) {
    const savedDir = await getSavedDirHandle().catch(() => null);
    const dirPerm =
      savedDir && typeof savedDir.queryPermission === 'function'
        ? await savedDir.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt')
        : 'prompt';
    if (savedDir && dirPerm === 'granted') {
      enterOffscreenOp();
      try {
        await ensureOffscreenRecorderDocument();
        const customSegs = U.buildDownloadSegments({ ...item, url: rawUrl, ext: segs.ext, filename: segs.filename }, {
          baseSubfolder: settings.baseSubfolder,
          organizeBySite: settings.organizeBySite !== false,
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
                url: targetUrl,
                folders: customSegs.folders,
                filename: customSegs.filename,
              })
              .catch(() => null);
        if (directRes?.ok) {
          if (item.id) {
            const hasVariantMeta =
              item.variantKey !== undefined ||
              item.isDefaultVariant !== undefined ||
              item.audioTrackId !== undefined;
            await recordDownload({
              id: item.id,
              url: rawUrl,
              siteKey: segs.siteKey,
              filename: directRes.filename || customSegs.filename,
              localPath: directRes.relativePath || customSegs.filename,
              downloadId: null,
              downloadedAt: Date.now(),
              ...(hasVariantMeta
                ? {
                    variantKey: item.variantKey || '',
                    audioTrackId: item.audioTrackId || '',
                    isDefaultVariant: Boolean(item.isDefaultVariant),
                    isDefaultAudio: Boolean(item.isDefaultAudio ?? !item.audioTrackId),
                  }
                : {}),
            }).catch(() => {});
          }
          return { ok: true, directDisk: true, filename: directRes.relativePath || customSegs.filename };
        }
      } catch {
        // Fallback to standard Downloads
      } finally {
        leaveOffscreenOp();
        maybeCloseOffscreenDocument();
      }
    }
  }

  const downloadId = sunoTmpRecId
    ? await startDownloadFromStoredRecording({
        recordingId: sunoTmpRecId,
        mimeType: sunoMimeType,
        filename,
        saveAs: Boolean(saveAs),
        deleteTmpAfter: true,
      })
    : await startBrowserDownload({
        url: targetUrl,
        filename,
        conflictAction: 'uniquify',
        saveAs: Boolean(saveAs),
      });
  if (item.id) {
    const hasVariantMeta =
      item.variantKey !== undefined ||
      item.isDefaultVariant !== undefined ||
      item.audioTrackId !== undefined;
    await recordDownload({
      id: item.id,
      url: rawUrl,
      siteKey: segs.siteKey,
      filename: segs.filename,
      localPath: filename,
      downloadId,
      downloadedAt: Date.now(),
      ...(hasVariantMeta
        ? {
            variantKey: item.variantKey || '',
            audioTrackId: item.audioTrackId || '',
            isDefaultVariant: Boolean(item.isDefaultVariant),
            isDefaultAudio: Boolean(item.isDefaultAudio ?? !item.audioTrackId),
          }
        : {}),
    }).catch(() => {});
  }
  return { ok: true, downloadId, filename };
  } catch (err) {
    if (sunoTmpRecId) {
      deleteRecordingChunks(sunoTmpRecId).catch(() => {});
    }
    throw err;
  }
}

async function runBgBatchDownload(tabId, items, rawSettings) {
  const settings = await getDownloadSettings(rawSettings);
  const batch = {
    tabId,
    active: true,
    cancelled: false,
    done: 0,
    total: items.length,
    succeeded: 0,
    failed: 0,
    currentTitle: '',
    currentJobId: '',
  };
  activeBgBatchByTab.set(tabId, batch);
  syncBgKeepAliveHeartbeat();
  broadcastBgJobsUpdated(tabId, { kind: 'batch-started' });

  for (const item of items) {
    if (batch.cancelled) break;
    batch.currentTitle = item.caption || item.filename || item.url || 'Mídia';
    broadcastBgJobsUpdated(tabId);
    try {
      const res = await performSingleDirectItemDownload(item, { tabId, settings, saveAs: false });
      if (batch.cancelled || res?.cancelled) break;
      if (res?.ok) batch.succeeded++;
      else batch.failed++;
    } catch {
      if (batch.cancelled) break;
      batch.failed++;
    }
    batch.done++;
    broadcastBgJobsUpdated(tabId);
    if (!batch.cancelled && batch.done < batch.total) {
      await new Promise((r) => setTimeout(r, 180));
    }
  }

  batch.active = false;
  batch.currentTitle = '';
  activeBgBatchByTab.delete(tabId);
  syncBgKeepAliveHeartbeat();
  ext.runtime.sendMessage({ type: 'FAVORITES_UPDATED' }).catch(() => {});
  broadcastBgJobsUpdated(tabId, {
    kind: batch.cancelled ? 'batch-cancelled' : 'batch-done',
    done: batch.done,
    total: batch.total,
    succeeded: batch.succeeded,
    failed: batch.failed,
  });
}


  return {
    serializeBgJobsForTab,
    broadcastBgJobsUpdated,
    finalizeBgVodJobResult,
    startBackgroundVodJob,
    performSingleDirectItemDownload,
    runBgBatchDownload,
  };
}
