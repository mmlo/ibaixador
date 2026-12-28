import './media-utils.js';
import {
  fetchYouTubeVodInfo,
  pickYouTubeVodStream,
  downloadYouTubeVodStream,
  downloadYouTubeVodClipRange,
} from './youtube-vod.js';
import { downloadHlsToBlob } from './hls-downloader.js';
import { extractOrTrimMp4 } from './media-cutter.js';
import {
  appendRecordingChunk,
  readRecordingAsBlob,
  deleteRecordingChunks,
  stashRecordingFileHandle,
} from './recording-store.js';
import { getSavedDirHandle } from './favorites-db.js';
import { openWritableFileInCustomDir, writeBlobToCustomDir } from './folder-writer.js';

async function tryGetGrantedCustomDir(canUseCustomDir = true, settings = null) {
  if (!canUseCustomDir || settings?.saveAs) return null;
  try {
    const saved = await getSavedDirHandle();
    if (saved && typeof saved.queryPermission === 'function') {
      const perm = await saved.queryPermission({ mode: 'readwrite' });
      if (perm === 'granted') return saved;
    }
  } catch {
    // Fallback to browser Downloads
  }
  return null;
}

function buildFinalFilename(baseFilename, finalExt, U) {
  const stem = String(baseFilename || 'media')
    .replace(/\.[a-z0-9]{2,5}$/i, '');
  return U.sanitizeFilename(`${stem}.${finalExt}`, finalExt);
}

export async function runYouTubeVodDownloadJob(job, ctx = {}) {
  const U = globalThis.IBaixadorUtils;
  const {
    jobId,
    videoId = '',
    presetKey = 'best',
    audioTrackId = '',
    item = {},
    settings = {},
  } = job || {};
  const { signal, ensureDnrRule, ensureMediaDnrRule, onProgress, canUseCustomDir = true } = ctx;

  let vodInfo = job.vodInfo || null;
  const now = Date.now();
  const isExpired =
    !vodInfo?.ok ||
    (vodInfo.expiresAtMs && now >= vodInfo.expiresAtMs - 60_000);
  if (isExpired) {
    vodInfo = await fetchYouTubeVodInfo(videoId || item.url || item.postUrl || '', {
      ensureDnrRule,
      forceRefresh: true,
      signal,
    });
  }
  if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
  if (!vodInfo?.ok) {
    throw new Error(vodInfo?.error || 'Não foi possível resolver os streams deste vídeo do YouTube.');
  }
  if (typeof ensureMediaDnrRule === 'function') {
    await ensureMediaDnrRule(vodInfo.clientUsed || 'visionos');
  }

  const choice = pickYouTubeVodStream(vodInfo, presetKey, audioTrackId);
  if (!choice) {
    throw new Error('Qualidade selecionada indisponível para este vídeo.');
  }

  const qualityTag = choice.audioOnly
    ? (choice.ext === 'webm' ? 'audio' : 'm4a')
    : (choice.video?.height ? `${choice.video.height}p` : '');
  let langTag = '';
  if (audioTrackId && Array.isArray(vodInfo.audioTracks) && vodInfo.audioTracks.length > 1) {
    const matchedTrack = vodInfo.audioTracks.find((t) => t && t.id === audioTrackId);
    const rawLang = matchedTrack?.lang || matchedTrack?.label || audioTrackId;
    const cleanLang = U.sanitizeSegment(String(rawLang || '').replace(/[^a-zA-Z0-9_-]/g, ''), 12);
    if (cleanLang) langTag = `_${cleanLang}`;
  }
  const baseTitle = U.sanitizeSegment(item.caption || vodInfo.title || item.filename || 'youtube', 56) || 'youtube';
  const rawName = qualityTag ? `${baseTitle}_${qualityTag}${langTag}.${choice.ext}` : `${baseTitle}${langTag}.${choice.ext}`;
  const cleanFile = U.sanitizeFilename(rawName, choice.ext);

  const customDirHandle = await tryGetGrantedCustomDir(canUseCustomDir, settings);
  const buildVodSegs = (useCustomRoot) =>
    U.buildDownloadSegments(
      {
        ...item,
        url: item.url || item.postUrl || `https://www.youtube.com/watch?v=${vodInfo.videoId}`,
        site: item.site || 'youtube.com',
        author: item.author || vodInfo.author || '',
        ext: choice.ext,
        filename: cleanFile,
      },
      {
        baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
        organizeBySite: settings.organizeBySite !== false,
        organizeByAuthor: Boolean(settings.organizeByAuthor),
        useCustomRoot,
      }
    );
  let segs = buildVodSegs(Boolean(customDirHandle));

  let writableInfo = null;
  let directDisk = false;
  const tmpId = `vod_tmp_${jobId || Date.now()}`;
  let chunkSeq = 0;

  if (customDirHandle) {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    try {
      writableInfo = await openWritableFileInCustomDir(customDirHandle, segs.folders, segs.filename);
      directDisk = Boolean(writableInfo?.writable);
    } catch {
      writableInfo = null;
      directDisk = false;
    }
    if (!directDisk) {
      segs = buildVodSegs(false);
    }
  }

  try {
    const res = await downloadYouTubeVodStream(choice, {
      signal,
      onRefreshChoice: async () => {
        const refreshed = await fetchYouTubeVodInfo(videoId || item.url || item.postUrl || '', {
          ensureDnrRule,
          forceRefresh: true,
        });
        if (!refreshed?.ok) return null;
        if (typeof ensureMediaDnrRule === 'function') {
          await ensureMediaDnrRule(refreshed.clientUsed || 'visionos');
        }
        return pickYouTubeVodStream(refreshed, presetKey, audioTrackId);
      },
      onProgress: (p) => {
        if (typeof onProgress === 'function') {
          onProgress({
            percent: Number(p?.percent) || 0,
            loadedBytes: Number(p?.loadedBytes) || 0,
            totalBytes: Number(p?.totalBytes) || 0,
          });
        }
      },
      onChunk: async (chunk) => {
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.write(chunk);
        } else {
          await appendRecordingChunk(tmpId, chunkSeq++, chunk);
        }
      },
      onUpdateInitChunk: async (updatedInit) => {
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.write({ type: 'write', position: 0, data: updatedInit });
        } else {
          await appendRecordingChunk(tmpId, 0, updatedInit);
        }
      },
    });

    if (directDisk && writableInfo?.writable) {
      await writableInfo.writable.close();
      const relPath = writableInfo.writtenPath
        ? `${customDirHandle?.name || ''}/${writableInfo.writtenPath}`
        : segs.filename;
      return {
        ok: true,
        directDisk: true,
        blobUrl: '',
        tmpId: '',
        filename: writableInfo.filename || segs.filename,
        relativePath: relPath,
        bytesWritten: res.writtenBytes,
        ext: res.ext || choice.ext,
        mimeType: res.mimeType || choice.mimeType,
      };
    }

    const blob = await readRecordingAsBlob(tmpId, res.mimeType || choice.mimeType || 'video/mp4');
    const blobUrl = URL.createObjectURL(blob);
    return {
      ok: true,
      directDisk: false,
      blobUrl,
      tmpId,
      filename: segs.filename,
      relativePath: segs.relativePath,
      bytesWritten: res.writtenBytes,
      ext: res.ext || choice.ext,
      mimeType: res.mimeType || choice.mimeType,
    };
  } catch (err) {
    if (writableInfo?.cleanupOnError) {
      await writableInfo.cleanupOnError().catch(() => {});
    } else if (writableInfo?.writable) {
      await writableInfo.writable.abort?.().catch(() => {});
    }
    await deleteRecordingChunks(tmpId).catch(() => {});
    throw err;
  }
}

export async function runYouTubeClipDownloadJob(job, ctx = {}) {
  const U = globalThis.IBaixadorUtils;
  const {
    recordingId,
    videoId = '',
    presetKey = 'best',
    audioTrackId = '',
    startSec = 0,
    endSec = 0,
    item = {},
    settings = {},
  } = job || {};
  const { signal, ensureDnrRule, ensureMediaDnrRule, onProgress, canUseCustomDir = true } = ctx;

  let vodInfo = job.vodInfo || null;
  const now = Date.now();
  const isExpired =
    !vodInfo?.ok ||
    (vodInfo.expiresAtMs && now >= vodInfo.expiresAtMs - 60_000);
  if (isExpired) {
    vodInfo = await fetchYouTubeVodInfo(videoId || item.url || item.postUrl || '', {
      ensureDnrRule,
      forceRefresh: true,
      signal,
    });
  }
  if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
  if (!vodInfo?.ok) {
    throw new Error(vodInfo?.error || 'Não foi possível resolver o vídeo do YouTube para recorte.');
  }
  if (typeof ensureMediaDnrRule === 'function') {
    await ensureMediaDnrRule(vodInfo.clientUsed || 'visionos');
  }

  const choice = pickYouTubeVodStream(vodInfo, presetKey, audioTrackId);
  if (!choice) {
    throw new Error('Qualidade selecionada indisponível para recorte.');
  }

  const targetExt = choice.audioOnly ? 'm4a' : 'mp4';
  const clipTag = U.formatClipTag ? U.formatClipTag(startSec, endSec) : `${Math.floor(startSec)}s-${Math.floor(endSec)}s`;
  const baseTitle = U.sanitizeSegment(item.caption || vodInfo.title || 'clip', 48) || 'clip';
  const cleanFile = U.sanitizeFilename(`${baseTitle}_clip_${clipTag}.${targetExt}`, targetExt);
  const recId = recordingId || `clip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const customDirHandle = await tryGetGrantedCustomDir(canUseCustomDir, settings);
  const buildClipSegs = (useCustomRoot) =>
    U.buildDownloadSegments(
      {
        ...item,
        url: item.url || item.postUrl || `https://www.youtube.com/watch?v=${vodInfo.videoId}`,
        site: item.site || 'youtube.com',
        author: item.author || vodInfo.author || '',
        ext: targetExt,
        filename: cleanFile,
      },
      {
        baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
        organizeBySite: settings.organizeBySite !== false,
        organizeByAuthor: Boolean(settings.organizeByAuthor),
        useCustomRoot,
      }
    );
  let segs = buildClipSegs(Boolean(customDirHandle));

  let writableInfo = null;
  let directDisk = false;
  let chunkSeq = 0;

  if (customDirHandle) {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    try {
      writableInfo = await openWritableFileInCustomDir(customDirHandle, segs.folders, segs.filename);
      directDisk = Boolean(writableInfo?.writable);
    } catch {
      writableInfo = null;
      directDisk = false;
    }
    if (!directDisk) {
      segs = buildClipSegs(false);
    }
  }

  try {
    const res = await downloadYouTubeVodClipRange(vodInfo, presetKey, {
      startSec,
      endSec,
      audioTrackId,
      ensureMediaDnrRule,
      onRefreshInfo: () =>
        fetchYouTubeVodInfo(vodInfo?.videoId || videoId || item?.url || item?.postUrl || '', {
          ensureDnrRule,
          forceRefresh: true,
        }),
      signal,
      onProgress: (p) => {
        if (typeof onProgress === 'function') {
          onProgress({
            percent: Number(p?.percent) || 0,
            loadedBytes: Number(p?.loadedBytes) || 0,
            totalBytes: Number(p?.totalBytes) || 0,
          });
        }
      },
      onChunk: async (chunk) => {
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.write(chunk);
        } else {
          await appendRecordingChunk(recId, chunkSeq++, chunk);
        }
      },
      onUpdateInitChunk: async (updatedInit) => {
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.write({ type: 'write', position: 0, data: updatedInit });
        } else {
          await appendRecordingChunk(recId, 0, updatedInit);
        }
      },
    });

    const finalExt = res.ext || targetExt;
    const finalMime = res.mimeType || (finalExt === 'm4a' ? 'audio/mp4' : 'video/mp4');
    const durationSec = Math.max(0.5, (Number(res.actualEndSec) || endSec) - (Number(res.actualStartSec) || startSec));

    if (directDisk && writableInfo?.writable) {
      await writableInfo.writable.close();
      if (writableInfo.fileHandle) {
        await stashRecordingFileHandle(recId, writableInfo.fileHandle).catch(() => {});
      }
      return {
        ok: true,
        recordingId: recId,
        directDisk: true,
        blobUrl: '',
        filename: writableInfo.filename || segs.filename,
        relativePath: writableInfo.writtenPath
          ? `${customDirHandle?.name || ''}/${writableInfo.writtenPath}`
          : segs.filename,
        customDirSubpath: writableInfo.writtenPath || '',
        bytesWritten: res.writtenBytes,
        durationSec,
        ext: finalExt,
        mimeType: finalMime,
        hasAudioTrack: res.hasAudioTrack !== false,
      };
    }

    const blob = await readRecordingAsBlob(recId, finalMime);
    const blobUrl = URL.createObjectURL(blob);
    return {
      ok: true,
      recordingId: recId,
      directDisk: false,
      blobUrl,
      filename: segs.filename,
      relativePath: segs.relativePath,
      customDirSubpath: '',
      bytesWritten: res.writtenBytes,
      durationSec,
      ext: finalExt,
      mimeType: finalMime,
      hasAudioTrack: res.hasAudioTrack !== false,
    };
  } catch (err) {
    if (writableInfo?.cleanupOnError) {
      await writableInfo.cleanupOnError().catch(() => {});
    } else if (writableInfo?.writable) {
      await writableInfo.writable.abort?.().catch(() => {});
    }
    await deleteRecordingChunks(recId).catch(() => {});
    throw err;
  }
}

export async function runHlsVodDownloadJob(job, ctx = {}) {
  const U = globalThis.IBaixadorUtils;
  const {
    jobId,
    recordingId = '',
    hlsUrl = '',
    variantUrl = '',
    audioOnly = false,
    startSec = null,
    endSec = null,
    isClip = false,
    item = {},
    settings = {},
  } = job || {};
  const { signal, fetchFn, onHostDiscovered, onProgress, canUseCustomDir = true } = ctx;

  if (!hlsUrl) throw new Error('URL HLS inválida para download.');

  const clipMode = Boolean(isClip || (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec));
  const recId = clipMode
    ? (recordingId || `clip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
    : `vod_tmp_${jobId || Date.now()}`;
  const customDirHandle = await tryGetGrantedCustomDir(canUseCustomDir, settings);
  const baseStem = U.sanitizeSegment(item.caption || item.filename || 'video', 48) || 'video';
  const buildHlsSegs = (resolvedExt, useCustomRoot) => {
    let cleanFile;
    if (clipMode) {
      const clipTag = U.formatClipTag ? U.formatClipTag(startSec, endSec) : `${Math.floor(startSec)}s-${Math.floor(endSec)}s`;
      cleanFile = U.sanitizeFilename(`${baseStem}_clip_${clipTag}.${resolvedExt}`, resolvedExt);
    } else if (audioOnly) {
      cleanFile = U.sanitizeFilename(`${baseStem}_m4a.${resolvedExt}`, resolvedExt);
    } else {
      cleanFile = buildFinalFilename(item.filename || item.caption || 'video', resolvedExt, U);
    }
    return U.buildDownloadSegments(
      {
        ...item,
        url: item.url || hlsUrl,
        ext: resolvedExt,
        filename: cleanFile,
      },
      {
        baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
        organizeBySite: settings.organizeBySite !== false,
        organizeByAuthor: Boolean(settings.organizeByAuthor),
        useCustomRoot: Boolean(useCustomRoot),
      }
    );
  };

  let writableInfo = null;
  let directDisk = false;
  let chunkSeq = 0;

  try {
    const res = await downloadHlsToBlob(hlsUrl, {
      signal,
      fetchFn,
      onHostDiscovered,
      variantUrl: variantUrl || undefined,
      allowPrivateNetwork: false,
      audioOnly: Boolean(audioOnly),
      clipStartSec: clipMode ? startSec : null,
      clipEndSec: clipMode ? endSec : null,
      onProgress: (done, total) => {
        if (typeof onProgress === 'function') {
          const pct = total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 0;
          onProgress({ percent: pct, done, total });
        }
      },
      onFormatDecided: customDirHandle
        ? async (resolvedExt) => {
            try {
              const directSegs = buildHlsSegs(resolvedExt || (audioOnly ? 'm4a' : 'mp4'), true);
              writableInfo = await openWritableFileInCustomDir(
                customDirHandle,
                directSegs.folders,
                directSegs.filename
              );
              directDisk = Boolean(writableInfo?.writable);
            } catch {
              writableInfo = null;
              directDisk = false;
            }
          }
        : undefined,
      onChunk: async (chunk) => {
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.write(chunk);
        } else {
          await appendRecordingChunk(recId, chunkSeq++, chunk);
        }
      },
      onUpdateInitChunk: async (updatedInit) => {
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.write({ type: 'write', position: 0, data: updatedInit });
        } else {
          await appendRecordingChunk(recId, 0, updatedInit);
        }
      },
    });

    const finalExt = res.ext || (audioOnly ? 'm4a' : 'mp4');
    const finalMime =
      res.mimeType || (finalExt === 'm4a' ? 'audio/mp4' : finalExt === 'ts' ? 'video/mp2t' : 'video/mp4');
    const durationSec = Math.max(
      0,
      Number(res.durationSec) || (clipMode ? (Number(endSec) - Number(startSec)) : 0)
    );

    if (directDisk && writableInfo?.writable) {
      await writableInfo.writable.close();
      if (clipMode && writableInfo.fileHandle) {
        await stashRecordingFileHandle(recId, writableInfo.fileHandle).catch(() => {});
      }
      return {
        ok: true,
        recordingId: clipMode ? recId : '',
        directDisk: true,
        blobUrl: '',
        tmpId: '',
        filename: writableInfo.filename,
        relativePath: writableInfo.writtenPath
          ? `${customDirHandle?.name || ''}/${writableInfo.writtenPath}`
          : writableInfo.filename,
        customDirSubpath: writableInfo.writtenPath || '',
        bytesWritten: res.bytesWritten,
        durationSec,
        ext: finalExt,
        mimeType: finalMime,
        hasAudioTrack: res.hasAudioTrack !== false,
      };
    }

    const segs = buildHlsSegs(finalExt, Boolean(customDirHandle));
    const blob = await readRecordingAsBlob(recId, finalMime);
    if (customDirHandle) {
      try {
        const written = await writeBlobToCustomDir(customDirHandle, segs.folders, segs.filename, blob);
        if (clipMode && written.fileHandle) {
          await stashRecordingFileHandle(recId, written.fileHandle).catch(() => {});
        }
        await deleteRecordingChunks(recId).catch(() => {});
        return {
          ok: true,
          recordingId: clipMode ? recId : '',
          directDisk: true,
          blobUrl: '',
          tmpId: '',
          filename: written.filename || segs.filename,
          relativePath: written.writtenPath
            ? `${customDirHandle?.name || ''}/${written.writtenPath}`
            : segs.filename,
          customDirSubpath: written.writtenPath || '',
          bytesWritten: res.bytesWritten,
          durationSec,
          ext: finalExt,
          mimeType: finalMime,
          hasAudioTrack: res.hasAudioTrack !== false,
        };
      } catch {
        // Fall through to standard Downloads
      }
    }

    const stdSegs = buildHlsSegs(finalExt, false);
    const blobUrl = URL.createObjectURL(blob);
    return {
      ok: true,
      recordingId: clipMode ? recId : '',
      directDisk: false,
      blobUrl,
      tmpId: clipMode ? '' : recId,
      filename: stdSegs.filename,
      relativePath: stdSegs.relativePath,
      customDirSubpath: '',
      bytesWritten: res.bytesWritten,
      durationSec,
      ext: finalExt,
      mimeType: finalMime,
      hasAudioTrack: res.hasAudioTrack !== false,
    };
  } catch (err) {
    if (writableInfo?.cleanupOnError) {
      await writableInfo.cleanupOnError().catch(() => {});
    } else if (writableInfo?.writable) {
      await writableInfo.writable.abort?.().catch(() => {});
    }
    await deleteRecordingChunks(recId).catch(() => {});
    throw err;
  }
}

export async function runDirectMp4MediaJob(job, ctx = {}) {
  const U = globalThis.IBaixadorUtils;
  const {
    jobId,
    recordingId = '',
    mediaUrl = '',
    audioOnly = false,
    startSec = null,
    endSec = null,
    isClip = false,
    item = {},
    settings = {},
  } = job || {};
  const { signal, fetchFn, onHostDiscovered, onProgress, canUseCustomDir = true } = ctx;

  const targetUrl = mediaUrl || item.url || '';
  if (!targetUrl) throw new Error('URL MP4 inválida.');
  if (typeof onHostDiscovered === 'function') {
    await onHostDiscovered(targetUrl).catch(() => {});
  }

  const clipMode = Boolean(isClip || (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec));
  const targetExt = audioOnly ? 'm4a' : 'mp4';
  const baseStem = U.sanitizeSegment(item.caption || item.filename || 'media', 48) || 'media';
  let cleanFile;
  if (clipMode) {
    const clipTag = U.formatClipTag ? U.formatClipTag(startSec, endSec) : `${Math.floor(startSec)}s-${Math.floor(endSec)}s`;
    cleanFile = U.sanitizeFilename(`${baseStem}_clip_${clipTag}.${targetExt}`, targetExt);
  } else if (audioOnly) {
    cleanFile = U.sanitizeFilename(`${baseStem}_m4a.${targetExt}`, targetExt);
  } else {
    cleanFile = U.sanitizeFilename(`${baseStem}.${targetExt}`, targetExt);
  }

  const recId = clipMode
    ? (recordingId || `clip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
    : `vod_tmp_${jobId || Date.now()}`;
  const customDirHandle = await tryGetGrantedCustomDir(canUseCustomDir, settings);
  const buildDirectSegs = (useCustomRoot) =>
    U.buildDownloadSegments(
      {
        ...item,
        url: item.url || targetUrl,
        ext: targetExt,
        filename: cleanFile,
      },
      {
        baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
        organizeBySite: settings.organizeBySite !== false,
        organizeByAuthor: Boolean(settings.organizeByAuthor),
        useCustomRoot,
      }
    );
  let segs = buildDirectSegs(Boolean(customDirHandle));

  let writableInfo = null;
  let directDisk = false;
  let chunkSeq = 0;

  if (customDirHandle) {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    try {
      writableInfo = await openWritableFileInCustomDir(customDirHandle, segs.folders, segs.filename);
      directDisk = Boolean(writableInfo?.writable);
    } catch {
      writableInfo = null;
      directDisk = false;
    }
    if (!directDisk) {
      segs = buildDirectSegs(false);
    }
  }

  try {
    const res = await extractOrTrimMp4({
      url: targetUrl,
      fetchFn,
      audioOnly: Boolean(audioOnly),
      startSec: clipMode ? startSec : null,
      endSec: clipMode ? endSec : null,
      allowPrivateNetwork: false,
      signal,
      onProgress: (p) => {
        if (typeof onProgress === 'function') {
          onProgress({
            percent: Number(p?.percent) || 0,
            loadedBytes: Number(p?.loadedBytes) || 0,
            totalBytes: Number(p?.totalBytes) || 0,
          });
        }
      },
      onChunk: async (chunk) => {
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.write(chunk);
        } else {
          await appendRecordingChunk(recId, chunkSeq++, chunk);
        }
      },
      onUpdateInitChunk: async (updatedInit) => {
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.write({ type: 'write', position: 0, data: updatedInit });
        } else {
          await appendRecordingChunk(recId, 0, updatedInit);
        }
      },
    });

    const finalExt = res.ext || targetExt;
    const finalMime = res.mimeType || (finalExt === 'm4a' ? 'audio/mp4' : 'video/mp4');
    const durationSec = Math.max(
      0,
      Number(res.durationSec) || (clipMode ? (Number(endSec) - Number(startSec)) : 0)
    );

    if (directDisk && writableInfo?.writable) {
      await writableInfo.writable.close();
      if (clipMode && writableInfo.fileHandle) {
        await stashRecordingFileHandle(recId, writableInfo.fileHandle).catch(() => {});
      }
      return {
        ok: true,
        recordingId: clipMode ? recId : '',
        directDisk: true,
        blobUrl: '',
        tmpId: '',
        filename: writableInfo.filename || segs.filename,
        relativePath: writableInfo.writtenPath
          ? `${customDirHandle?.name || ''}/${writableInfo.writtenPath}`
          : segs.filename,
        customDirSubpath: writableInfo.writtenPath || '',
        bytesWritten: res.bytesWritten,
        durationSec,
        ext: finalExt,
        mimeType: finalMime,
        hasAudioTrack: Boolean(res.hasAudioTrack),
      };
    }

    const blob = await readRecordingAsBlob(recId, finalMime);
    const blobUrl = URL.createObjectURL(blob);
    return {
      ok: true,
      recordingId: clipMode ? recId : '',
      directDisk: false,
      blobUrl,
      tmpId: clipMode ? '' : recId,
      filename: segs.filename,
      relativePath: segs.relativePath,
      customDirSubpath: '',
      bytesWritten: res.bytesWritten,
      durationSec,
      ext: finalExt,
      mimeType: finalMime,
      hasAudioTrack: Boolean(res.hasAudioTrack),
    };
  } catch (err) {
    if (writableInfo?.cleanupOnError) {
      await writableInfo.cleanupOnError().catch(() => {});
    } else if (writableInfo?.writable) {
      await writableInfo.writable.abort?.().catch(() => {});
    }
    await deleteRecordingChunks(recId).catch(() => {});
    throw err;
  }
}
