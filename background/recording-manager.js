import { generateOfflineThumbnail } from '../shared/favorites-db.js';
import { createBrowserLiveRecorder } from '../shared/live-recorder.js';
import { createTabFallbackFetch, base64ToArrayBuffer } from '../shared/tab-fetch.js';
import { createMseMuxer } from '../shared/mse-muxer.js';
import {
  appendRecordingChunk,
  readRecordingAsBlob,
  deleteRecordingChunks,
  putRecordingMeta,
  pruneRecordingStorage,
} from '../shared/recording-store.js';

export function isRecordingActiveStatus(status) {
  return status === 'starting' || status === 'recording' || status === 'stopping';
}


export function makeTimestampStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}



export function createRecordingManager({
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
  isInitialStateHydrated,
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
  enterOffscreenOp,
  leaveOffscreenOp,
  maybeCloseOffscreenDocument,
  enqueueTabCaptureTask = (_tabId, fn) => fn(),
}) {
function persistActiveRecordings() {
  if (!ext.storage?.session?.set) return;
  const doWrite = () => {
    const serialized = {};
    for (const [tid, rec] of activeRecordingsByTab.entries()) {
      if (
        rec &&
        isRecordingActiveStatus(rec.status) &&
        (
          ((rec.mode === 'browser-bg' || rec.mode === 'mse-capture' || rec.mode === 'tab-capture') &&
            (rec.backend === 'offscreen' || rec.backend === 'bg-native')) ||
          rec.mode === 'yt-vod-clip' ||
          rec.mode === 'browser'
        )
      ) {
        serialized[String(tid)] = { ...rec, updatedAt: Number(rec.updatedAt) || Date.now() };
      }
    }
    ext.storage.session.set({ [RECORDINGS_STORAGE_KEY]: serialized }).catch?.(() => {});
    syncBgKeepAliveHeartbeat();
  };
  if (isInitialStateHydrated()) {
    doWrite();
  } else {
    ensureActiveStateHydrated().then(doWrite, doWrite);
  }
}

async function hydrateRecordingForTab(tabId) {
  await ensureActiveStateHydrated();
  if (activeRecordingsByTab.has(tabId)) return activeRecordingsByTab.get(tabId);
  return null;
}


async function fetchViaTab(tabId, req) {
  if (!tabId) {
    return { ok: false, status: 0, tabGone: true, error: 'Aba de origem indisponível.' };
  }
  const reqUrl = String(req?.url || '');
  if (!U.isSafeHttpUrl(reqUrl)) {
    return { ok: false, status: 0, error: 'URL bloqueada por política de segurança.' };
  }
  const msg = {
    type: 'TAB_FETCH_RESOURCE',
    url: reqUrl,
    responseType: req?.responseType || 'text',
    range: req?.range || '',
    timeoutMs: req?.timeoutMs,
    passiveProbe: Boolean(req?.passiveProbe),
  };
  try {
    return await ext.tabs.sendMessage(tabId, msg);
  } catch (err) {
    const ensured = await ensureContentScripts(tabId).catch(() => ({ supported: false }));
    if (ensured?.supported) {
      try {
        return await ext.tabs.sendMessage(tabId, msg);
      } catch (err2) {
        return { ok: false, status: 0, tabGone: true, error: String(err2?.message || err2) };
      }
    }
    return { ok: false, status: 0, tabGone: true, error: String(err?.message || err) };
  }
}

async function persistCompletedRecording(cur, info = {}) {
  const recId = String(info.recordingId || cur?.recordingId || '');
  if (!recId) return null;
  const siteInfo = Sites.resolveSiteInfo(cur?.pageUrl || cur?.site || cur?.url || '');
  let thumbDataUrl = '';
  if (cur?.posterUrl && U.isSafeRasterImageDataUrl?.(cur.posterUrl)) {
    thumbDataUrl = cur.posterUrl;
  } else if (cur?.posterUrl && U.isSafeHttpUrl?.(cur.posterUrl)) {
    thumbDataUrl = await generateOfflineThumbnail(cur.posterUrl, 480).catch(() => '');
  }
  const directDisk = Boolean(info.directDisk);
  const bytesWritten = Number(info.bytesWritten) || Number(cur?.bytesWritten) || 0;
  const durationSec = Number(info.durationSec) || Number(cur?.durationSec) || 0;
  const finalExt = String(info.ext || cur?.ext || 'mp4').toLowerCase();
  const isAudioKind =
    Boolean(cur?.audioOnly) ||
    ['m4a', 'mp3', 'ogg', 'wav', 'aac'].includes(finalExt) ||
    String(info.mimeType || cur?.mimeType || '').toLowerCase().startsWith('audio/');
  const saved = await putRecordingMeta({
    id: recId,
    itemId: String(cur?.itemId || ''),
    kind: isAudioKind ? 'audio' : 'video',
    isClip: Boolean(cur?.isClip),
    isLive: Boolean(cur?.isLive ?? !cur?.isClip),
    mode: cur?.mode || '',
    title: cur?.title || info.filename || 'Gravação',
    filename: info.filename || '',
    relativePath: info.relativePath || info.filename || '',
    customDirSubpath: info.customDirSubpath || '',
    ext: finalExt,
    mimeType:
      info.mimeType ||
      cur?.mimeType ||
      (finalExt === 'm4a' ? 'audio/mp4' : finalExt === 'webm' ? 'video/webm' : 'video/mp4'),
    bytesWritten,
    storedBytes: directDisk ? 0 : bytesWritten,
    durationSec,
    durationMs: Math.round(durationSec * 1000),
    width: Number(cur?.width) || 0,
    height: Number(cur?.height) || 0,
    hasAudioTrack: Boolean(info.hasAudioTrack ?? cur?.hasAudioTrack),
    ...siteInfo,
    pageUrl: cur?.pageUrl || cur?.url || '',
    author: cur?.author || '',
    posterUrl: cur?.posterUrl || '',
    thumbDataUrl,
    downloadId: typeof info.downloadId === 'number' ? info.downloadId : null,
    directDisk,
    hasStoredMedia: !directDisk,
    createdAt: Date.now(),
  }).catch(() => null);

  ext.runtime.sendMessage({ type: 'RECORDINGS_UPDATED', recordingId: recId }).catch(() => {});
  pruneRecordingStorage({
    activeRecordingIds: getActiveRecordingIdsList(),
    minOrphanAgeMs: ORPHAN_PRUNE_MIN_AGE_MS,
  }).catch(() => {});
  return saved;
}

function startNativeBackgroundRecording(tabId, rec, opts) {
  const { hlsUrl, fallbackHlsUrl = '', pageUrl, filenameStem, stamp, settings } = opts;
  const baseName = `${filenameStem || 'stream'}_live_${stamp}`;
  let chunkSeq = 0;
  let lastProgressAt = 0;
  const fetchFn = createTabFallbackFetch({
    allowPrivateNetwork: false,
    sendTabFetch: (req) => fetchViaTab(tabId, req),
  });

  const recorder = createBrowserLiveRecorder({
    hlsUrl,
    fallbackHlsUrl,
    allowPrivateNetwork: false,
    fetchFn,
    getLiveSubPlaylists: () => {
      const st = tabStreamState.get(tabId);
      return st ? getLiveSubPlaylistsList(st, hlsUrl) : [];
    },
    onHostDiscovered: async (discoveredUrl) => {
      await ensureRefererRuleForUrl(discoveredUrl, pageUrl || '');
    },
    onChunk: async (chunk) => {
      await appendRecordingChunk(rec.recordingId, chunkSeq++, chunk);
    },
    onUpdateInitChunk: async (updatedInit) => {
      await appendRecordingChunk(rec.recordingId, 0, updatedInit);
    },
    onUpdate: (upd) => {
      const now = Date.now();
      if (now - lastProgressAt < 850) return;
      lastProgressAt = now;
      const cur = activeRecordingsByTab.get(tabId);
      if (!cur || cur.recordingId !== rec.recordingId) return;
      const updated = {
        ...cur,
        status: cur.status === 'stopping' ? 'stopping' : 'recording',
        durationSec: upd.durationSec,
        bytesWritten: upd.bytesWritten,
        segmentsCount: upd.segmentsCount,
        hasAudioTrack: Boolean(upd.hasAudioTrack),
        directDisk: false,
        ext: upd.ext || 'mp4',
      };
      activeRecordingsByTab.set(tabId, updated);
      updateActionBadge(tabId, []);
      broadcastRecordingUpdated(tabId, updated);
    },
  });

  bgRecordersByTab.set(tabId, { recorder, recordingId: rec.recordingId });
  persistActiveRecordings();
  syncBgKeepAliveHeartbeat();

  recorder
    .start()
    .then(async (result) => {
      bgRecordersByTab.delete(tabId);
      const finalExt = result.ext || 'mp4';
      const segs = U.buildDownloadSegments(
        {
          url: hlsUrl,
          site: rec.site || rec.siteKey,
          author: rec.author || '',
          ext: finalExt,
          filename: U.sanitizeFilename(`${baseName}.${finalExt}`, finalExt),
        },
        {
          baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
          organizeBySite: settings.organizeBySite !== false,
          organizeByAuthor: Boolean(settings.organizeByAuthor),
          useCustomRoot: false,
        }
      );

      const blob = await readRecordingAsBlob(rec.recordingId, result.mimeType || 'video/mp4');
      if (!blob || blob.size === 0) {
        throw new Error('Gravação vazia no armazenamento interno.');
      }
      const blobUrl = URL.createObjectURL(blob);
      let downloadId = null;
      try {
        downloadId = await ext.downloads.download({
          url: blobUrl,
          filename: segs.relativePath,
          conflictAction: 'uniquify',
          saveAs: Boolean(settings.saveAs),
        });
        trackOwnDownloadId(downloadId);
        registerBlobUrlForCleanup(downloadId, blobUrl);
      } catch {
        try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
        downloadId = null;
      }

      await persistCompletedRecording(rec, {
        recordingId: rec.recordingId,
        filename: segs.filename,
        relativePath: segs.relativePath,
        downloadId,
        bytesWritten: result.bytesWritten,
        durationSec: result.durationSec,
        hasAudioTrack: Boolean(result.hasAudioTrack),
        directDisk: false,
        ext: finalExt,
        mimeType: result.mimeType || 'video/mp4',
      });

      const finalRec = {
        ...rec,
        status: 'done',
        filename: segs.filename,
        relativePath: segs.relativePath,
        outputPath: segs.relativePath,
        downloadId,
        bytesWritten: result.bytesWritten,
        durationSec: result.durationSec,
        hasAudioTrack: Boolean(result.hasAudioTrack),
        directDisk: false,
        ext: finalExt,
      };
      activeRecordingsByTab.delete(tabId);
      persistActiveRecordings();
      restoreBadgeForTab(tabId);
      broadcastRecordingUpdated(tabId, finalRec);
    })
    .catch(async (err) => {
      bgRecordersByTab.delete(tabId);
      await deleteRecordingChunks(rec.recordingId).catch(() => {});
      const cur = activeRecordingsByTab.get(tabId) || rec;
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
          return;
        }
      }
      restoreBadgeForTab(tabId);
      broadcastRecordingUpdated(tabId, {
        ...rec,
        status: 'error',
        error: String(err?.message || err),
      });
    });
}

async function startTabMseOrVideoCapture(tabId, params) {
  const {
    itemId = '',
    title = '',
    url = '',
    pageUrl = '',
    posterUrl = '',
    site = '',
    siteKey = 'site',
    author = '',
    width = 0,
    height = 0,
    isClip = false,
    isLive = true,
    preferTabCapture = false,
    clipStartSec = null,
    clipEndSec = null,
    audioOnly = false,
    filenameStem: rawStem = 'stream',
    settings: rawSettings = null,
  } = params || {};

  const settings = await getDownloadSettings(rawSettings);
  const ensured = await ensureContentScripts(tabId).catch(() => ({ supported: false }));
  if (!ensured?.supported) {
    return {
      ok: false,
      error: 'Não foi possível acessar a aba para gravar este vídeo.',
    };
  }

  const canUseOffscreen = Boolean(ext.offscreen?.createDocument);
  const stamp = makeTimestampStamp();
  const filenameStem = U.sanitizeSegment(rawStem || 'stream', 56) || 'stream';
  const hasClipStart = clipStartSec !== null && clipStartSec !== undefined && Number.isFinite(Number(clipStartSec));
  const hasClipEnd = clipEndSec !== null && clipEndSec !== undefined && Number.isFinite(Number(clipEndSec));
  const cleanClipStart = hasClipStart ? Number(clipStartSec) : null;
  const cleanClipEnd = hasClipEnd ? Number(clipEndSec) : null;
  const effectivePreferTabCapture = Boolean(preferTabCapture || audioOnly || hasClipStart || hasClipEnd);
  const clipBaseName =
    isClip && cleanClipStart !== null && cleanClipEnd !== null && cleanClipEnd > cleanClipStart
      ? `${filenameStem}_clip_${U.formatClipTag ? U.formatClipTag(cleanClipStart, cleanClipEnd) : `${Math.floor(cleanClipStart)}s-${Math.floor(cleanClipEnd)}s`}`
      : isClip
        ? `${filenameStem}_clip_${stamp}`
        : `${filenameStem}_live_${stamp}`;
  const mseRecordingId = `mse_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const mseOutcome = effectivePreferTabCapture
    ? null
    : await enqueueTabCaptureTask(tabId, async () => {
        const mseRes = await ext.tabs
          .sendMessage(tabId, { type: 'START_MSE_CAPTURE', recordingId: mseRecordingId })
          .catch(() => ({ ok: false, fallbackToTabCapture: true }));

        if (!mseRes?.ok) {
          return { fallback: true, error: mseRes?.error || '' };
        }

        let directDisk = false;
        if (canUseOffscreen) {
          enterOffscreenOp();
          let mseInitSucceeded = false;
          try {
            await ensureOffscreenRecorderDocument();
            const initAck = await ext.runtime.sendMessage({
              type: 'OFFSCREEN_MSE_INIT',
              tabId,
              recordingId: mseRecordingId,
              pageUrl: pageUrl || url || '',
              filenameStem,
              stamp,
              videoContainer: mseRes.videoContainer || 'mp4',
              audioContainer: mseRes.audioContainer || '',
              hasAudio: Boolean(mseRes.hasAudio),
              videoInitBase64: mseRes.videoInitBase64 || '',
              audioInitBase64: mseRes.audioInitBase64 || '',
              baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
              organizeBySite: settings.organizeBySite !== false,
              organizeByAuthor: Boolean(settings.organizeByAuthor),
              siteKey: siteKey || 'site',
              author: author || '',
              site: site || '',
            }).catch((err) => ({ ok: false, error: String(err?.message || err) }));

            if (!initAck?.ok) {
              ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_CAPTURE', recordingId: mseRecordingId }).catch(() => {});
              return { ok: false, error: initAck?.error || 'Não foi possível preparar o gravador de vídeo.' };
            }
            mseInitSucceeded = true;
            directDisk = Boolean(initAck.directDisk);
          } finally {
            leaveOffscreenOp();
            if (!mseInitSucceeded) maybeCloseOffscreenDocument();
          }
        } else {
          const muxer = createMseMuxer({
            videoContainer: mseRes.videoContainer || 'mp4',
            audioContainer: mseRes.audioContainer || '',
            hasAudio: Boolean(mseRes.hasAudio && mseRes.audioContainer),
          });
          const entry = {
            tabId,
            recordingId: mseRecordingId,
            muxer,
            baseName: `${filenameStem}_live_${stamp}`,
            chunkSeq: 0,
            bytesWritten: 0,
            durationSec: 0,
            hasAudioTrack: Boolean(mseRes.hasAudio),
            chunkChain: Promise.resolve(),
          };
          const pushOutputs = async (outputs) => {
            for (const chunk of outputs) {
              if (!chunk || chunk.byteLength === 0) continue;
              await appendRecordingChunk(entry.recordingId, entry.chunkSeq++, chunk);
              entry.bytesWritten += chunk.byteLength;
            }
          };
          const failNativeMse = (err) => {
            if (entry.failed) return;
            entry.failed = true;
            bgMseCapturesByTab.delete(tabId);
            ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_CAPTURE', recordingId: entry.recordingId }).catch(() => {});
            deleteRecordingChunks(entry.recordingId).catch(() => {});
            const activeCur = activeRecordingsByTab.get(tabId);
            activeRecordingsByTab.delete(tabId);
            persistActiveRecordings();
            restoreBadgeForTab(tabId);
            broadcastRecordingUpdated(tabId, {
              ...(activeCur || {}),
              status: 'error',
              error: String(err?.message || err || 'Erro ao gravar dados no armazenamento local.'),
            });
          };
          entry.fail = failNativeMse;
          try {
            if (mseRes.videoInitBase64) {
              const outV = muxer.pushVideo(new Uint8Array(base64ToArrayBuffer(mseRes.videoInitBase64)));
              entry.chunkChain = entry.chunkChain
                .then(() => (entry.failed ? undefined : pushOutputs(outV)))
                .catch(failNativeMse);
            }
            if (mseRes.hasAudio && mseRes.audioInitBase64) {
              const outA = muxer.pushAudio(new Uint8Array(base64ToArrayBuffer(mseRes.audioInitBase64)));
              entry.chunkChain = entry.chunkChain
                .then(() => (entry.failed ? undefined : pushOutputs(outA)))
                .catch(failNativeMse);
            }
          } catch (initErr) {
            entry.failed = true;
            bgMseCapturesByTab.delete(tabId);
            ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_CAPTURE', recordingId: mseRecordingId }).catch(() => {});
            await deleteRecordingChunks(mseRecordingId).catch(() => {});
            return { ok: false, error: String(initErr?.message || initErr || 'Falha ao iniciar captura MSE.') };
          }
          bgMseCapturesByTab.set(tabId, entry);
          syncBgKeepAliveHeartbeat();
        }

        const rec = {
          recordingId: mseRecordingId,
          itemId,
          mode: 'mse-capture',
          isClip: Boolean(isClip),
          isLive: Boolean(isLive ?? !isClip),
          backend: canUseOffscreen ? 'offscreen' : 'bg-native',
          status: 'recording',
          title: title || filenameStem,
          site,
          siteKey: siteKey || 'site',
          author,
          url: url || pageUrl || '',
          pageUrl: pageUrl || url || '',
          posterUrl,
          width: Number(width) || 0,
          height: Number(height) || 0,
          startedAt: Date.now(),
          durationSec: 0,
          bytesWritten: 0,
          hasAudioTrack: Boolean(mseRes.hasAudio),
          directDisk,
          ext: 'mp4',
          mimeType: 'video/mp4',
          settings,
          error: '',
        };
        activeRecordingsByTab.set(tabId, rec);
        persistActiveRecordings();
        updateActionBadge(tabId, []);
        broadcastRecordingUpdated(tabId, rec);
        return { ok: true, recording: { ...rec } };
      });

  if (mseOutcome && !mseOutcome.fallback) {
    return mseOutcome;
  }
  const mseResError = mseOutcome?.error || '';

  // Tertiary fallback: capture the active <video> element via MediaRecorder
  return await enqueueTabCaptureTask(tabId, async () => {
    const recordingId = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const tabRes = await ext.tabs
      .sendMessage(tabId, {
        type: 'START_TAB_VIDEO_CAPTURE',
        recordingId,
        seekToSec: cleanClipStart !== null ? cleanClipStart : undefined,
        autoStopAtSec: cleanClipEnd !== null ? cleanClipEnd : undefined,
        audioOnly: Boolean(audioOnly),
      })
      .catch((err) => ({ ok: false, error: String(err?.message || err) }));

    if (!tabRes?.ok) {
      return {
        ok: false,
        error:
          tabRes?.error ||
          mseResError ||
          'Não foi possível capturar o player desta aba. Dê play no vídeo e tente novamente.',
      };
    }

    const capExt = tabRes.ext || (audioOnly ? 'm4a' : 'webm');
    const capMime =
      tabRes.mimeType ||
      (capExt === 'm4a' ? 'audio/mp4' : capExt === 'mp4' ? 'video/mp4' : capExt === 'ogg' ? 'audio/ogg' : 'video/webm');
    let directDisk = false;

    if (canUseOffscreen) {
      enterOffscreenOp();
      let initSucceeded = false;
      try {
        await ensureOffscreenRecorderDocument();
        const initAck = await ext.runtime.sendMessage({
          type: 'OFFSCREEN_CAPTURE_INIT',
          tabId,
          recordingId,
          pageUrl: pageUrl || url || '',
          filenameStem,
          baseName: clipBaseName,
          stamp,
          ext: capExt,
          mimeType: capMime,
          hasAudio: Boolean(tabRes.hasAudio),
          audioOnly: Boolean(audioOnly),
          baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
          organizeBySite: settings.organizeBySite !== false,
          organizeByAuthor: Boolean(settings.organizeByAuthor),
          siteKey: siteKey || 'site',
          author: author || '',
          site: site || '',
        }).catch((err) => ({ ok: false, error: String(err?.message || err) }));

        if (!initAck?.ok) {
          ext.tabs.sendMessage(tabId, { type: 'STOP_TAB_VIDEO_CAPTURE', recordingId }).catch(() => {});
          return { ok: false, error: initAck?.error || 'Não foi possível preparar a gravação da aba.' };
        }
        initSucceeded = true;
        directDisk = Boolean(initAck.directDisk);
      } finally {
        leaveOffscreenOp();
        if (!initSucceeded) maybeCloseOffscreenDocument();
      }
    } else {
      bgCapturesByTab.set(tabId, {
        tabId,
        recordingId,
        ext: capExt,
        mimeType: capMime,
        baseName: clipBaseName,
        chunkSeq: 0,
        bytesWritten: 0,
        queuedBytes: 0,
        durationSec: 0,
        hasAudioTrack: Boolean(tabRes.hasAudio),
        chunkChain: Promise.resolve(),
      });
    }

    const rec = {
      recordingId,
      itemId,
      mode: 'tab-capture',
      isClip: Boolean(isClip),
      isLive: Boolean(isLive ?? !isClip),
      audioOnly: Boolean(audioOnly),
      clipStartSec: cleanClipStart,
      clipEndSec: cleanClipEnd,
      backend: canUseOffscreen ? 'offscreen' : 'bg-native',
      status: 'recording',
      title: title || filenameStem,
      site,
      siteKey: siteKey || 'site',
      author,
      url: url || pageUrl || '',
      pageUrl: pageUrl || url || '',
      posterUrl,
      width: Number(width) || 0,
      height: Number(height) || 0,
      startedAt: Date.now(),
      durationSec: 0,
      bytesWritten: 0,
      hasAudioTrack: Boolean(tabRes.hasAudio),
      muted: Boolean(tabRes.muted),
      directDisk,
      ext: capExt,
      mimeType: capMime,
      settings,
      error: '',
    };
    activeRecordingsByTab.set(tabId, rec);
    persistActiveRecordings();
    updateActionBadge(tabId, []);
    broadcastRecordingUpdated(tabId, rec);
    return { ok: true, recording: { ...rec } };
  });
}

async function finalizeBgTabCapture(tabId, rec, override = {}) {
  const entry = bgCapturesByTab.get(tabId);
  bgCapturesByTab.delete(tabId);
  if (!entry) return;
  await entry.chunkChain.catch(() => {});
  const finalExt = override.ext || entry.ext || rec?.ext || 'webm';
  const finalMime = override.mimeType || entry.mimeType || (finalExt === 'mp4' ? 'video/mp4' : 'video/webm');
  const durationSec = Math.max(entry.durationSec, Number(override.durationSec) || 0);
  const hasAudioTrack = Boolean(override.hasAudio ?? entry.hasAudioTrack);

  if (entry.bytesWritten <= 0) {
    await deleteRecordingChunks(entry.recordingId).catch(() => {});
    activeRecordingsByTab.delete(tabId);
    persistActiveRecordings();
    restoreBadgeForTab(tabId);
    broadcastRecordingUpdated(tabId, {
      ...(rec || {}),
      status: 'error',
      error: 'Nenhum dado foi gravado da aba.',
    });
    return;
  }

  const settings = await getDownloadSettings(rec?.settings);
  const segs = U.buildDownloadSegments(
    {
      url: rec?.url || '',
      site: rec?.site || rec?.siteKey || 'site',
      author: rec?.author || '',
      ext: finalExt,
      filename: U.sanitizeFilename(`${entry.baseName}.${finalExt}`, finalExt),
    },
    {
      baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
      organizeBySite: settings.organizeBySite !== false,
      organizeByAuthor: Boolean(settings.organizeByAuthor),
      useCustomRoot: false,
    }
  );

  try {
    const blob = await readRecordingAsBlob(entry.recordingId, finalMime);
    if (!blob || blob.size === 0) {
      throw new Error('Gravação vazia no armazenamento interno.');
    }
    const blobUrl = URL.createObjectURL(blob);
    let downloadId = null;
    try {
      downloadId = await ext.downloads.download({
        url: blobUrl,
        filename: segs.relativePath,
        conflictAction: 'uniquify',
        saveAs: Boolean(settings.saveAs),
      });
      trackOwnDownloadId(downloadId);
      registerBlobUrlForCleanup(downloadId, blobUrl);
    } catch {
      try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
      downloadId = null;
    }

    await persistCompletedRecording(rec, {
      recordingId: entry.recordingId,
      filename: segs.filename,
      relativePath: segs.relativePath,
      downloadId,
      bytesWritten: entry.bytesWritten,
      durationSec,
      hasAudioTrack,
      directDisk: false,
      ext: finalExt,
      mimeType: finalMime,
    });

    const finalRec = {
      ...(rec || {}),
      status: 'done',
      filename: segs.filename,
      relativePath: segs.relativePath,
      outputPath: segs.relativePath,
      downloadId,
      bytesWritten: entry.bytesWritten,
      durationSec,
      hasAudioTrack,
      directDisk: false,
      ext: finalExt,
    };
    activeRecordingsByTab.delete(tabId);
    persistActiveRecordings();
    restoreBadgeForTab(tabId);
    broadcastRecordingUpdated(tabId, finalRec);
  } catch (err) {
    await deleteRecordingChunks(entry.recordingId).catch(() => {});
    activeRecordingsByTab.delete(tabId);
    persistActiveRecordings();
    restoreBadgeForTab(tabId);
    broadcastRecordingUpdated(tabId, {
      ...(rec || {}),
      status: 'error',
      error: String(err?.message || err),
    });
  }
}

async function finalizeBgMseCapture(tabId, rec, override = {}) {
  const entry = bgMseCapturesByTab.get(tabId);
  bgMseCapturesByTab.delete(tabId);
  if (!entry) return;
  await entry.chunkChain.catch(() => {});
  const finalOutputs = entry.muxer.flush();
  for (const chunk of finalOutputs) {
    if (!chunk || chunk.byteLength === 0) continue;
    await appendRecordingChunk(entry.recordingId, entry.chunkSeq++, chunk).catch(() => {});
    entry.bytesWritten += chunk.byteLength;
  }
  const updatedInit = entry.muxer.getUpdatedInitSegment?.();
  if (updatedInit && updatedInit.byteLength > 0 && entry.bytesWritten >= updatedInit.byteLength) {
    await appendRecordingChunk(entry.recordingId, 0, updatedInit).catch(() => {});
  }
  const durationSec = Math.max(entry.durationSec, Number(override.durationSec) || 0);
  const hasAudioTrack = entry.muxer.hasAudioTrack();

  if (entry.bytesWritten <= 0) {
    await deleteRecordingChunks(entry.recordingId).catch(() => {});
    activeRecordingsByTab.delete(tabId);
    persistActiveRecordings();
    restoreBadgeForTab(tabId);
    broadcastRecordingUpdated(tabId, {
      ...(rec || {}),
      status: 'error',
      error: 'Nenhum trecho de vídeo foi capturado. Dê play no vídeo na aba e tente novamente.',
    });
    return;
  }

  const settings = await getDownloadSettings(rec?.settings);
  const segs = U.buildDownloadSegments(
    {
      url: rec?.url || '',
      site: rec?.site || rec?.siteKey || 'site',
      author: rec?.author || '',
      ext: 'mp4',
      filename: U.sanitizeFilename(`${entry.baseName}.mp4`, 'mp4'),
    },
    {
      baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
      organizeBySite: settings.organizeBySite !== false,
      organizeByAuthor: Boolean(settings.organizeByAuthor),
      useCustomRoot: false,
    }
  );

  try {
    const blob = await readRecordingAsBlob(entry.recordingId, 'video/mp4');
    if (!blob || blob.size === 0) {
      throw new Error('Gravação vazia no armazenamento interno.');
    }
    const blobUrl = URL.createObjectURL(blob);
    let downloadId = null;
    try {
      downloadId = await ext.downloads.download({
        url: blobUrl,
        filename: segs.relativePath,
        conflictAction: 'uniquify',
        saveAs: Boolean(settings.saveAs),
      });
      trackOwnDownloadId(downloadId);
      registerBlobUrlForCleanup(downloadId, blobUrl);
    } catch {
      try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
      downloadId = null;
    }

    await persistCompletedRecording(rec, {
      recordingId: entry.recordingId,
      filename: segs.filename,
      relativePath: segs.relativePath,
      downloadId,
      bytesWritten: entry.bytesWritten,
      durationSec,
      hasAudioTrack,
      directDisk: false,
      ext: 'mp4',
      mimeType: 'video/mp4',
    });

    const finalRec = {
      ...(rec || {}),
      status: 'done',
      filename: segs.filename,
      relativePath: segs.relativePath,
      outputPath: segs.relativePath,
      downloadId,
      bytesWritten: entry.bytesWritten,
      durationSec,
      hasAudioTrack,
      directDisk: false,
      ext: 'mp4',
    };
    activeRecordingsByTab.delete(tabId);
    persistActiveRecordings();
    restoreBadgeForTab(tabId);
    broadcastRecordingUpdated(tabId, finalRec);
  } catch (err) {
    await deleteRecordingChunks(entry.recordingId).catch(() => {});
    activeRecordingsByTab.delete(tabId);
    persistActiveRecordings();
    restoreBadgeForTab(tabId);
    broadcastRecordingUpdated(tabId, {
      ...(rec || {}),
      status: 'error',
      error: String(err?.message || err),
    });
  }
}

function broadcastRecordingUpdated(tabId, rec) {
  ext.runtime.sendMessage({
    type: 'RECORDING_UPDATED',
    tabId,
    recording: rec ? { ...rec } : null,
  }).catch(() => {});
}

function restoreBadgeForTab(tabId) {
  const merged = mergeWithWebRequest(tabId, contentSnapshotByTab.get(tabId));
  updateActionBadge(tabId, merged.items);
}


  return {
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
  };
}
