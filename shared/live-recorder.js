import { parseMasterPlaylist, parseMediaPlaylist, isValidRawTsPayload, bufferStartsWithMp4Init } from './hls-downloader.js';
import { createFmp4Muxer } from './fmp4-muxer.js';
import { resolveLiveStreamFromSubPlaylists, assertSafeMediaFetchUrl, safeMediaFetch, readTextWithLimit, readBytesWithLimit } from './tab-fetch.js';
import { detectSegmentContainer, createTsToFmp4Transmuxer } from './ts-to-fmp4.js';

function rememberSegmentKey(set, key, maxSize = 250) {
  if (!key) return;
  if (set.has(key)) return;
  set.add(key);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function createAbortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const tid = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(tid);
      resolve();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 20));
}

function makeTabCaptureFallbackError(message) {
  const err = new Error(message);
  err.requiresTabCapture = true;
  return err;
}

function isCustomMouflonManifest(text) {
  return /#EXT-X-MOUFLON(?::|-ADVERT\b)/i.test(String(text || ''));
}

function buildRangeHeader(byteRange) {
  if (!byteRange || typeof byteRange !== 'string') return null;
  const [lenStr, offStr] = byteRange.split('@');
  const len = parseInt(lenStr, 10);
  const offset = offStr === undefined || offStr === '' ? 0 : parseInt(offStr, 10);
  if (!Number.isFinite(len) || len <= 0 || !Number.isFinite(offset) || offset < 0) {
    return null;
  }
  return `bytes=${offset}-${offset + len - 1}`;
}

function pickAudioTrack(audioTracks, audioGroup) {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return null;
  const inGroup = audioGroup
    ? audioTracks.filter((t) => t.groupId === audioGroup)
    : [];
  const pool = inGroup.length > 0 ? inGroup : audioTracks;
  return (
    pool.find((t) => t.isDefault) ||
    pool.find((t) => t.autoselect) ||
    pool[0]
  );
}

async function tryResolveSiblingMaster(hlsUrl, doFetch, signal, notifyHost, safeCheck) {
  try {
    const parsed = new URL(hlsUrl);
    if (!/(?:^|\/)(?:chunklist|llhls[_-]|rendition)[^/]*\.m3u8$/i.test(parsed.pathname)) {
      return null;
    }
    const siblingUrl = new URL('playlist.m3u8', hlsUrl).href;
    if (siblingUrl === hlsUrl) return null;
    if (typeof notifyHost === 'function') await notifyHost(siblingUrl);
    const res = await doFetch(siblingUrl, { signal, cache: 'no-store' });
    if (!res?.ok) return null;
    const text = await readTextWithLimit(res, 4 * 1024 * 1024);
    if (text.includes('#EXTM3U') && text.includes('#EXT-X-STREAM-INF:')) {
      const resolvedUrl = res.url ? (typeof safeCheck === 'function' ? safeCheck(res.url) : res.url) : siblingUrl;
      return { url: resolvedUrl, text };
    }
  } catch {
    // Fallback to provided hlsUrl
  }
  return null;
}

export function createBrowserLiveRecorder({
  hlsUrl,
  fallbackHlsUrl = '',
  allowPrivateNetwork = false,
  fetchFn,
  getLiveSubPlaylists,
  onHostDiscovered,
  openWritable,
  onChunk,
  onUpdateInitChunk,
  onUpdate,
} = {}) {
  if (!hlsUrl || typeof hlsUrl !== 'string') {
    throw new Error('URL HLS inválida para gravação.');
  }
  const safeCheck = (u) => assertSafeMediaFetchUrl(u, { allowPrivateNetwork });
  const doFetch =
    typeof fetchFn === 'function'
      ? fetchFn
      : (u, init) => safeMediaFetch(u, init, { allowPrivateNetwork });
  const controller = new AbortController();
  const discoveredHosts = new Set();
  let stopRequested = false;

  const stop = () => {
    stopRequested = true;
    try {
      controller.abort();
    } catch {
      // ignore
    }
  };

  const notifyHost = async (url) => {
    if (typeof onHostDiscovered !== 'function' || !url) return;
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (!host || discoveredHosts.has(host)) return;
      discoveredHosts.add(host);
      await onHostDiscovered(url);
    } catch {
      // ignore malformed URLs or host registration failures
    }
  };

  const fetchWithRetry = async (fetchOp, { maxAttempts = 3, allowNotFoundRetry = false } = {}) => {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (stopRequested || controller.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      try {
        const res = await fetchOp();
        const isTransientStatus =
          !res.ok &&
          (res.status === 408 ||
            res.status === 429 ||
            res.status >= 500 ||
            (allowNotFoundRetry && res.status === 404 && attempt < Math.min(maxAttempts, 3)));
        if (isTransientStatus && attempt < maxAttempts) {
          const retryAfterRaw = res.headers?.get?.('retry-after') || '';
          const retryAfterSec = /^\d+$/.test(retryAfterRaw.trim()) ? Number(retryAfterRaw.trim()) : 0;
          const jitter = Math.floor(Math.random() * 180);
          const delayMs = retryAfterSec > 0
            ? Math.min(5000, retryAfterSec * 1000)
            : 350 * attempt + jitter;
          res.body?.cancel?.().catch(() => {});
          await createAbortableSleep(delayMs, controller.signal);
          continue;
        }
        return res;
      } catch (err) {
        if (stopRequested || isAbortError(err)) throw err;
        lastErr = err;
        if (attempt < maxAttempts) {
          const jitter = Math.floor(Math.random() * 180);
          await createAbortableSleep(350 * attempt + jitter, controller.signal);
          continue;
        }
        throw lastErr;
      }
    }
    throw lastErr || new Error('Falha ao baixar recurso HLS.');
  };

  const fetchWithRange = async (url, byteRange, retryOpts = {}) => {
    const safeUrl = safeCheck(url);
    await notifyHost(safeUrl);
    const rangeHdr = buildRangeHeader(byteRange);
    const opts = {
      signal: controller.signal,
      cache: 'no-store',
    };
    if (rangeHdr) {
      opts.headers = { Range: rangeHdr };
    }
    return await fetchWithRetry(async () => {
      const res = await doFetch(safeUrl, opts);
      if (res?.url) {
        try { safeCheck(res.url); } catch (e) { res.body?.cancel?.().catch(() => {}); throw e; }
      }
      return res;
    }, {
      maxAttempts: retryOpts.maxAttempts ?? 3,
      allowNotFoundRetry: Boolean(retryOpts.allowNotFoundRetry),
    });
  };

  const emitUpdate = (payload) => {
    if (typeof onUpdate === 'function') {
      try {
        onUpdate(payload);
      } catch {
        // never break recording loop on UI listener error
      }
    }
  };

  const start = async () => {
    let videoMediaUrl = hlsUrl;
    let audioMediaUrl = '';
    let hasSeparateAudio = false;
    let lastVideoInitKey = '';
    let lastAudioInitKey = '';
    let writableInfo = null;
    let directDisk = false;
    let isFmp4 = false;
    let useTsTransmux = false;
    let videoTsTransmuxer = null;
    let audioTsTransmuxer = null;
    let audioIsTs = false;
    let tsMuxedAudioDetected = false;
    let videoInitSet = false;
    let audioInitSet = false;
    let muxer = null;
    let ext = 'ts';
    let mimeType = 'video/mp2t';
    let bytesWritten = 0;
    let durationSec = 0;
    let segmentsCount = 0;
    let audioSegmentsCount = 0;
    const seenVideoSegments = new Set();
    const seenAudioSegments = new Set();
    let lastProcessedVideoSeq = -1;
    let lastProcessedAudioSeq = -1;
    let consecutiveVideoSeqDrops = 0;
    let consecutiveAudioSeqDrops = 0;
    let inFlightAudioTask = Promise.resolve();
    const evaluateSequenceReset = (mediaSeq, segments, lastProcessedSeq, consecutiveDrops) => {
      if (mediaSeq >= 0 && lastProcessedSeq >= 0 && segments.length > 0) {
        const windowEndSeq = mediaSeq + segments.length - 1;
        if (windowEndSeq < lastProcessedSeq) {
          const dropGap = lastProcessedSeq - windowEndSeq;
          const largeDropThreshold = Math.max(segments.length * 2, 10);
          const nextDrops = consecutiveDrops + 1;
          if (dropGap > largeDropThreshold || nextDrops >= 2) {
            return { reset: true, consecutiveDrops: 0 };
          }
          return { reset: false, consecutiveDrops: nextDrops };
        }
      }
      return { reset: false, consecutiveDrops: 0 };
    };
    const chunks = [];
    const MAX_FALLBACK_MEMORY_BYTES = 512 * 1024 * 1024;
    let isFirstVideoPoll = true;
    let isFirstAudioPoll = true;
    let formatDecided = false;
    let videoEnded = false;
    let audioEnded = false;
    let audioFailed = false;
    let hasAudioTrack = false;
    let lastVideoDisc = null;
    let lastAudioDisc = null;

    let writeChain = Promise.resolve();
    let writeError = null;

    const writeBytes = (chunkInput) => {
      if (writeError) return Promise.reject(writeError);
      const bytes = chunkInput instanceof Uint8Array ? chunkInput : new Uint8Array(chunkInput);
      if (bytes.byteLength <= 0) return Promise.resolve();
      const task = writeChain.then(async () => {
        if (writeError) throw writeError;
        if (writableInfo?.writable) {
          await writableInfo.writable.write(bytes);
        } else if (typeof onChunk === 'function') {
          await onChunk(bytes);
        } else {
          if (bytesWritten + bytes.byteLength > MAX_FALLBACK_MEMORY_BYTES) {
            throw new Error('Limite de memória atingido para gravação sem armazenamento em disco.');
          }
          chunks.push(bytes);
        }
        bytesWritten += bytes.byteLength;
      });
      writeChain = task.catch((err) => {
        if (!writeError) writeError = err;
      });
      return task;
    };

    const writeMuxedChunks = (outList) => {
      if (!Array.isArray(outList) || outList.length === 0) return Promise.resolve();
      let lastTask = Promise.resolve();
      for (const chunk of outList) {
        lastTask = writeBytes(chunk);
      }
      return lastTask;
    };

    const ensureFormatAndSink = async (useFmp4, hasAudioFlag = Boolean(audioMediaUrl)) => {
      if (formatDecided) return;
      formatDecided = true;
      isFmp4 = useFmp4;
      ext = isFmp4 ? 'mp4' : 'ts';
      mimeType = isFmp4 ? 'video/mp4' : 'video/mp2t';
      if (isFmp4) {
        muxer = createFmp4Muxer({ hasAudio: Boolean(hasAudioFlag) });
      }
      if (typeof openWritable === 'function') {
        writableInfo = await openWritable(ext);
        directDisk = Boolean(writableInfo?.writable);
      }
    };

    const finalizeResult = async () => {
      if (writeError) throw writeError;
      if (muxer) {
        const flushed = muxer.flushPending();
        await writeMuxedChunks(flushed);
        hasAudioTrack = muxer.hasAudioTrack();
      }
      await writeChain;
      if (writeError) throw writeError;
      const updatedInit = muxer?.getUpdatedInitSegment?.();
      if (updatedInit && updatedInit.byteLength > 0 && bytesWritten >= updatedInit.byteLength) {
        if (writableInfo?.writable) {
          await writableInfo.writable.write({ type: 'write', position: 0, data: updatedInit });
        } else if (typeof onUpdateInitChunk === 'function') {
          await onUpdateInitChunk(updatedInit);
        } else if (chunks.length > 0 && chunks[0].byteLength === updatedInit.byteLength) {
          chunks[0] = updatedInit;
        }
      }
      if (segmentsCount === 0) {
        if (typeof writableInfo?.cleanupOnError === 'function') {
          await writableInfo.cleanupOnError().catch(() => {});
        } else if (writableInfo?.writable) {
          await writableInfo.writable.abort?.().catch(() => {});
        }
        throw new Error('Nenhum segmento foi capturado antes de encerrar a gravação.');
      }
      if (writableInfo?.writable) {
        await writableInfo.writable.close();
      }
      const useExternalChunks = typeof onChunk === 'function';
      const blob = (directDisk || useExternalChunks) ? null : new Blob(chunks, { type: mimeType });
      return {
        ok: true,
        blob,
        ext,
        mimeType,
        bytesWritten,
        durationSec,
        segmentsCount,
        audioSegmentsCount,
        hasAudioTrack,
        hasSeparateAudio,
        directDisk,
        writtenPath: writableInfo?.writtenPath || '',
        filename: writableInfo?.filename || '',
      };
    };

    try {
      const safePrimaryUrl = safeCheck(hlsUrl);
      videoMediaUrl = safePrimaryUrl;
      await notifyHost(safePrimaryUrl);
      let activeMasterUrl = safePrimaryUrl;
      let initialVideoText = '';
      const upgraded = await tryResolveSiblingMaster(safePrimaryUrl, doFetch, controller.signal, notifyHost, safeCheck);
      if (upgraded) {
        activeMasterUrl = safeCheck(upgraded.url);
        videoMediaUrl = activeMasterUrl;
        initialVideoText = upgraded.text;
      } else {
        let initialErr = null;
        const tryFetchInitialPlaylist = async (candidateUrl) => {
          const safeCand = safeCheck(candidateUrl);
          await notifyHost(safeCand);
          const res = await doFetch(safeCand, { signal: controller.signal, cache: 'no-store' });
          if (!res.ok) {
            res.body?.cancel?.().catch(() => {});
            const e = new Error(`Falha ao carregar playlist HLS (${res.status})`);
            e.status = res.status;
            throw e;
          }
          const txt = await readTextWithLimit(res, 4 * 1024 * 1024);
          if (!txt || !/#EXTM3U|#EXT-X-/i.test(txt)) {
            throw new Error('Playlist HLS inválida (conteúdo não é #EXTM3U).');
          }
          return { url: res.url ? safeCheck(res.url) : safeCand, text: txt };
        };

        try {
          const primaryLoaded = await tryFetchInitialPlaylist(safePrimaryUrl);
          activeMasterUrl = primaryLoaded.url;
          videoMediaUrl = primaryLoaded.url;
          initialVideoText = primaryLoaded.text;
        } catch (err) {
          if (stopRequested || isAbortError(err)) throw err;
          initialErr = err;
        }

        if (initialErr && fallbackHlsUrl && fallbackHlsUrl !== hlsUrl) {
          try {
            const fbLoaded = await tryFetchInitialPlaylist(fallbackHlsUrl);
            activeMasterUrl = fbLoaded.url;
            videoMediaUrl = fbLoaded.url;
            initialVideoText = fbLoaded.text;
            initialErr = null;
          } catch (fbErr) {
            if (stopRequested || isAbortError(fbErr)) throw fbErr;
            initialErr = fbErr;
          }
        }

        if (initialErr) {
          const canRecoverFromSubs =
            typeof getLiveSubPlaylists === 'function' &&
            (!initialErr.status || [401, 403, 404, 410].includes(initialErr.status));
          if (!canRecoverFromSubs) throw initialErr;

          const candidates = await getLiveSubPlaylists();
          const resolved = await resolveLiveStreamFromSubPlaylists(candidates, doFetch, {
            allowPrivateNetwork,
            signal: controller.signal,
          });
          if (!resolved) throw initialErr;
          if (typeof doFetch.setPreferTab === 'function') {
            doFetch.setPreferTab(false);
          }

          if (resolved.mode === 'master' || resolved.mode === 'synthetic-master') {
            activeMasterUrl = safeCheck(resolved.masterUrl || resolved.videoUrl || safePrimaryUrl);
            initialVideoText = resolved.masterText;
            await notifyHost(activeMasterUrl);
            if (resolved.videoUrl) await notifyHost(resolved.videoUrl);
            if (resolved.audioUrl) await notifyHost(resolved.audioUrl);
          } else if (resolved.mode === 'single') {
            videoMediaUrl = safeCheck(resolved.videoUrl);
            initialVideoText = resolved.videoText;
            await notifyHost(videoMediaUrl);
          } else {
            throw initialErr;
          }
        }
      }

      if (isCustomMouflonManifest(initialVideoText)) {
        throw makeTabCaptureFallbackError(
          'Stream usa manifesto customizado do player — alternando para captura direta da aba.'
        );
      }

      if (initialVideoText.includes('#EXT-X-STREAM-INF:')) {
        const parsedMaster = parseMasterPlaylist(initialVideoText, activeMasterUrl);
        hasSeparateAudio = Boolean(parsedMaster.hasSeparateAudio);
        if (!parsedMaster.streams.length) {
          throw new Error('Nenhuma variante de vídeo encontrada na playlist HLS.');
        }
        const bestStream = parsedMaster.streams[0];
        videoMediaUrl = safeCheck(bestStream.url);
        const selectedAudio = pickAudioTrack(parsedMaster.audioTracks, bestStream.audioGroup);
        if (selectedAudio?.url) {
          audioMediaUrl = safeCheck(selectedAudio.url);
        }
        initialVideoText = '';
      }

      const fetchPlaylistText = async (url, cachedText = '', { allowNotFoundRetry = false } = {}) => {
        if (cachedText) return cachedText;
        const safeUrl = safeCheck(url);
        await notifyHost(safeUrl);
        const res = await fetchWithRetry(
          async () => {
            const r = await doFetch(safeUrl, { signal: controller.signal, cache: 'no-store' });
            if (r?.url) {
              try { safeCheck(r.url); } catch (e) { r.body?.cancel?.().catch(() => {}); throw e; }
            }
            return r;
          },
          { maxAttempts: 3, allowNotFoundRetry }
        );
        if (!res.ok) {
          const err = new Error(`Falha ao atualizar playlist HLS (${res.status})`);
          err.status = res.status;
          throw err;
        }
        return await readTextWithLimit(res, 4 * 1024 * 1024);
      };

      let targetLiveTailSec = 0;

      const disableAudioOnMuxer = async () => {
        audioFailed = true;
        if (muxer && typeof muxer.disableAudio === 'function') {
          await writeMuxedChunks(muxer.disableAudio());
        }
      };

      const fetchAudioOnce = async () => {
        if (!audioMediaUrl || audioEnded || audioFailed || !isFmp4 || !muxer || tsMuxedAudioDetected) return;
        let audioText;
        try {
          audioText = await fetchPlaylistText(audioMediaUrl);
        } catch (err) {
          if (stopRequested || isAbortError(err)) return;
          await disableAudioOnMuxer();
          return;
        }
        const parsedAudio = parseMediaPlaylist(audioText, audioMediaUrl);
        if (parsedAudio.encrypted) {
          await disableAudioOnMuxer();
          return;
        }
        const { initUri, initByteRange, segments, segmentDurations, segmentByteRanges, segmentDiscontinuities, hasEndlist } = parsedAudio;

        let audioMediaSeq = parsedAudio.hasMediaSequence && Number.isInteger(parsedAudio.mediaSequence) ? parsedAudio.mediaSequence : -1;
        const audioSeenCap = Math.max(250, segments.length * 2);
        const audioSeqCheck = evaluateSequenceReset(audioMediaSeq, segments, lastProcessedAudioSeq, consecutiveAudioSeqDrops);
        consecutiveAudioSeqDrops = audioSeqCheck.consecutiveDrops;
        if (audioSeqCheck.reset) {
          lastProcessedAudioSeq = -1;
          seenAudioSegments.clear();
          if (audioTsTransmuxer) audioTsTransmuxer.notifyDiscontinuity();
          if (muxer && !audioIsTs) muxer.notifyDiscontinuity?.('audio');
        }
        let startIndex = 0;
        if (isFirstAudioPoll) {
          isFirstAudioPoll = false;
          if (!hasEndlist && segments.length > 5) {
            // Walk back at least targetLiveTailSec + 3s (minimum 5 segments) so shifted
            // live playlists still overlap video start and createFmp4Muxer trims cleanly to firstVideoSec
            const desiredAudioLookbackSec = Math.max(targetLiveTailSec + 3, 5 * (parsedAudio.targetDuration || 1));
            if (Array.isArray(segmentDurations) && segmentDurations.length === segments.length) {
              let acc = 0;
              let idx = segments.length - 1;
              while (idx > 0 && (acc < desiredAudioLookbackSec || (segments.length - idx) < 5)) {
                acc += Number(segmentDurations[idx]) || parsedAudio.targetDuration || 1;
                idx--;
              }
              startIndex = Math.max(0, Math.min(segments.length - 5, idx));
            } else {
              startIndex = Math.max(0, segments.length - 5);
            }
            for (let i = 0; i < startIndex; i++) {
              rememberSegmentKey(seenAudioSegments, `${segments[i]}#${segmentByteRanges?.[i] || ''}`, audioSeenCap);
              if (audioMediaSeq >= 0) lastProcessedAudioSeq = Math.max(lastProcessedAudioSeq, audioMediaSeq + i);
            }
          }
        }

        const initKey = initUri ? `${initUri}#${initByteRange || ''}` : '';
        if (initKey && initKey !== lastAudioInitKey && !stopRequested) {
          try {
            const initRes = await fetchWithRange(initUri, initByteRange);
            if (!initRes.ok) {
              initRes.body?.cancel?.().catch(() => {});
              await disableAudioOnMuxer();
              return;
            }
            muxer.setAudioInit((await readBytesWithLimit(initRes, 64 * 1024 * 1024)).buffer);
            audioInitSet = true;
            lastAudioInitKey = initKey;
          } catch (err) {
            if (stopRequested || isAbortError(err)) return;
            await disableAudioOnMuxer();
            return;
          }
        }

        for (let i = startIndex; i < segments.length; i++) {
          if (stopRequested) break;
          const segUrl = segments[i];
          const segRange = segmentByteRanges?.[i] || '';
          const segAudioSeq = audioMediaSeq >= 0 ? audioMediaSeq + i : -1;
          if (segAudioSeq >= 0 && segAudioSeq <= lastProcessedAudioSeq) continue;
          const segKey = `${segUrl}#${segRange}`;
          if (seenAudioSegments.has(segKey)) continue;
          rememberSegmentKey(seenAudioSegments, segKey, audioSeenCap);
          if (segAudioSeq >= 0) lastProcessedAudioSeq = segAudioSeq;
          const curAudioDisc = segmentDiscontinuities?.[i] ?? 0;
          if (lastAudioDisc !== null && curAudioDisc !== lastAudioDisc) {
            if (audioTsTransmuxer) audioTsTransmuxer.notifyDiscontinuity();
            if (muxer && !audioIsTs) muxer.notifyDiscontinuity?.('audio');
          }
          lastAudioDisc = curAudioDisc;

          const hasAudioInitArr = Array.isArray(parsedAudio.segmentInitUris) && i < parsedAudio.segmentInitUris.length;
          const segAudioMapUri = hasAudioInitArr ? parsedAudio.segmentInitUris[i] : initUri;
          const segAudioMapRange = segAudioMapUri ? (hasAudioInitArr ? (parsedAudio.segmentInitByteRanges?.[i] || '') : (initByteRange || '')) : '';
          const segAudioMapKey = segAudioMapUri ? `${segAudioMapUri}#${segAudioMapRange}` : '';
          if (segAudioMapKey && segAudioMapKey !== lastAudioInitKey && !stopRequested) {
            try {
              const aMapRes = await fetchWithRange(segAudioMapUri, segAudioMapRange);
              if (aMapRes.ok) {
                muxer.setAudioInit((await readBytesWithLimit(aMapRes, 64 * 1024 * 1024)).buffer);
                audioInitSet = true;
                lastAudioInitKey = segAudioMapKey;
              }
            } catch (err) {
              if (stopRequested || isAbortError(err)) break;
            }
          }

          try {
            const segRes = await fetchWithRange(segUrl, segRange);
            if (!segRes.ok) {
              segRes.body?.cancel?.().catch(() => {});
              if (stopRequested) break;
              continue;
            }
            const segBuf = (await readBytesWithLimit(segRes, 64 * 1024 * 1024)).buffer;
            if (segAudioMapUri) {
              if (!audioInitSet && detectSegmentContainer(segBuf) === 'fmp4' && bufferStartsWithMp4Init(segBuf)) {
                muxer.setAudioInit(segBuf);
                audioInitSet = true;
              }
              const out = muxer.pushAudioSegment(segBuf);
              await writeMuxedChunks(out);
            } else {
              const container = detectSegmentContainer(segBuf);
              if (container === 'fmp4') {
                if (!audioInitSet && bufferStartsWithMp4Init(segBuf)) {
                  muxer.setAudioInit(segBuf);
                  audioInitSet = true;
                }
                const out = muxer.pushAudioSegment(segBuf);
                await writeMuxedChunks(out);
              } else if (container === 'mpegts' || container === 'adts') {
                audioIsTs = true;
                if (!audioTsTransmuxer) audioTsTransmuxer = createTsToFmp4Transmuxer();
                const tx = audioTsTransmuxer.transmuxAudioSegment(segBuf);
                if (tx.unsupported) {
                  await disableAudioOnMuxer();
                  return;
                }
                if (tx.audioInit && !audioInitSet) {
                  muxer.setAudioInit(tx.audioInit);
                  audioInitSet = true;
                }
                if (tx.audioFragment) {
                  const out = muxer.pushAudioSegment(tx.audioFragment);
                  await writeMuxedChunks(out);
                }
              } else {
                await disableAudioOnMuxer();
                return;
              }
            }
            audioSegmentsCount++;
            hasAudioTrack = muxer.hasAudioTrack();
          } catch (err) {
            if (stopRequested || isAbortError(err)) break;
          }
        }

        if (hasEndlist) audioEnded = true;
      };

      const feedTransmuxResult = async (tx) => {
        if (tx.videoInit) {
          muxer.setVideoInit(tx.videoInit);
          videoInitSet = true;
        }
        if (tx.audioInit && !audioInitSet) {
          muxer.setAudioInit(tx.audioInit);
          audioInitSet = true;
        }
        if (tx.videoFragment) {
          const out = muxer.pushVideoSegment(tx.videoFragment);
          await writeMuxedChunks(out);
        }
        if (tx.audioFragment) {
          const out = muxer.pushAudioSegment(tx.audioFragment);
          await writeMuxedChunks(out);
          audioSegmentsCount++;
        }
        hasAudioTrack = muxer.hasAudioTrack();
      };

      let consecutiveSegmentFailures = 0;
      let consecutiveEmptyPolls = 0;

      while (!stopRequested) {
        let videoText;
        try {
          videoText = await fetchPlaylistText(videoMediaUrl, initialVideoText, {
            allowNotFoundRetry: segmentsCount > 0,
          });
          initialVideoText = '';
        } catch (err) {
          if (stopRequested || isAbortError(err)) break;
          if (segmentsCount > 0 && !writeError) {
            videoEnded = true;
            break;
          }
          throw err;
        }

        if (isCustomMouflonManifest(videoText)) {
          throw makeTabCaptureFallbackError(
            'Stream usa manifesto customizado do player — alternando para captura direta da aba.'
          );
        }

        const parsedVideo = parseMediaPlaylist(videoText, videoMediaUrl);
        if (parsedVideo.encrypted) {
          throw makeTabCaptureFallbackError(
            'Stream HLS com chave externa — alternando para captura direta da aba.'
          );
        }

        const {
          initUri,
          initByteRange,
          segments,
          segmentDurations,
          segmentByteRanges,
          segmentDiscontinuities,
          targetDuration,
          hasEndlist,
        } = parsedVideo;

        if (segments.length >= 2) {
          const distinctSegKeys = new Set(
            segments.map((segUrl, idx) => `${segUrl}#${segmentByteRanges?.[idx] || ''}`)
          );
          if (distinctSegKeys.size === 1) {
            throw makeTabCaptureFallbackError(
              'Playlist HLS com URLs de segmento ocultas — alternando para captura direta da aba.'
            );
          }
        }

        if (!formatDecided && initUri) {
          await ensureFormatAndSink(true, Boolean(audioMediaUrl));
        }

        let videoMediaSeq = parsedVideo.hasMediaSequence && Number.isInteger(parsedVideo.mediaSequence) ? parsedVideo.mediaSequence : -1;
        const videoSeenCap = Math.max(250, segments.length * 2);
        const videoSeqCheck = evaluateSequenceReset(videoMediaSeq, segments, lastProcessedVideoSeq, consecutiveVideoSeqDrops);
        consecutiveVideoSeqDrops = videoSeqCheck.consecutiveDrops;
        if (videoSeqCheck.reset) {
          lastProcessedVideoSeq = -1;
          seenVideoSegments.clear();
          if (videoTsTransmuxer) videoTsTransmuxer.notifyDiscontinuity();
          if (muxer && !videoTsTransmuxer) muxer.notifyDiscontinuity?.('video');
        }
        let newSegsThisPoll = 0;
        let startIndex = 0;
        if (isFirstVideoPoll) {
          isFirstVideoPoll = false;
          if (!hasEndlist && segments.length > 2) {
            startIndex = segments.length - 2;
            for (let i = 0; i < startIndex; i++) {
              rememberSegmentKey(seenVideoSegments, `${segments[i]}#${segmentByteRanges?.[i] || ''}`, videoSeenCap);
              if (videoMediaSeq >= 0) lastProcessedVideoSeq = Math.max(lastProcessedVideoSeq, videoMediaSeq + i);
            }
          }
          if (!hasEndlist && segments.length > 0) {
            let tailSec = 0;
            for (let i = startIndex; i < segments.length; i++) {
              tailSec += Number(segmentDurations?.[i]) || targetDuration || 1;
            }
            targetLiveTailSec = tailSec;
          }
        }

        // Poll audio track in parallel with video init/segments when format is already decided as fMP4
        inFlightAudioTask =
          formatDecided && isFmp4 && audioMediaUrl && !audioEnded && !audioFailed && !tsMuxedAudioDetected
            ? fetchAudioOnce()
            : Promise.resolve();

        const hasStartInitArr = Array.isArray(parsedVideo.segmentInitUris) && startIndex < parsedVideo.segmentInitUris.length;
        const effectiveVideoInitUri = hasStartInitArr && parsedVideo.segmentInitUris[startIndex]
          ? parsedVideo.segmentInitUris[startIndex]
          : initUri;
        const effectiveVideoInitRange = hasStartInitArr && parsedVideo.segmentInitUris[startIndex]
          ? (parsedVideo.segmentInitByteRanges?.[startIndex] || '')
          : (initByteRange || '');
        const initKey = effectiveVideoInitUri ? `${effectiveVideoInitUri}#${effectiveVideoInitRange}` : '';
        if (initKey && initKey !== lastVideoInitKey && !stopRequested) {
          let initRes;
          try {
            initRes = await fetchWithRange(effectiveVideoInitUri, effectiveVideoInitRange);
          } catch (err) {
            if (stopRequested || isAbortError(err)) {
              await inFlightAudioTask;
              break;
            }
            throw err;
          }
          if (!initRes.ok) {
            initRes.body?.cancel?.().catch(() => {});
            if (stopRequested) {
              await inFlightAudioTask;
              break;
            }
            throw new Error(`Falha ao baixar segmento inicial (${initRes.status})`);
          }
          const initBuf = (await readBytesWithLimit(initRes, 64 * 1024 * 1024)).buffer;
          if (isFmp4 && muxer) {
            muxer.setVideoInit(initBuf);
            videoInitSet = true;
          } else {
            await writeBytes(initBuf);
          }
          lastVideoInitKey = initKey;
        }

        for (let i = startIndex; i < segments.length; i++) {
          if (stopRequested) break;
          const segUrl = segments[i];
          const segRange = segmentByteRanges?.[i] || '';
          const segVideoSeq = videoMediaSeq >= 0 ? videoMediaSeq + i : -1;
          if (segVideoSeq >= 0 && segVideoSeq <= lastProcessedVideoSeq) continue;
          const segKey = `${segUrl}#${segRange}`;
          if (seenVideoSegments.has(segKey)) continue;
          rememberSegmentKey(seenVideoSegments, segKey, videoSeenCap);
          if (segVideoSeq >= 0) lastProcessedVideoSeq = segVideoSeq;
          newSegsThisPoll++;
          const curVideoDisc = segmentDiscontinuities?.[i] ?? 0;
          if (lastVideoDisc !== null && curVideoDisc !== lastVideoDisc) {
            if (videoTsTransmuxer) videoTsTransmuxer.notifyDiscontinuity();
            if (muxer && !videoTsTransmuxer) muxer.notifyDiscontinuity?.('video');
          }
          lastVideoDisc = curVideoDisc;

          const hasVideoInitArr = Array.isArray(parsedVideo.segmentInitUris) && i < parsedVideo.segmentInitUris.length;
          const segMapUri = hasVideoInitArr ? parsedVideo.segmentInitUris[i] : initUri;
          const segMapRange = segMapUri ? (hasVideoInitArr ? (parsedVideo.segmentInitByteRanges?.[i] || '') : (initByteRange || '')) : '';
          const segMapKey = segMapUri ? `${segMapUri}#${segMapRange}` : '';
          if (segMapKey && segMapKey !== lastVideoInitKey && !stopRequested) {
            let mapRes;
            try {
              mapRes = await fetchWithRange(segMapUri, segMapRange);
            } catch (err) {
              if (stopRequested || isAbortError(err)) break;
              throw err;
            }
            if (mapRes.ok) {
              const mapBuf = (await readBytesWithLimit(mapRes, 64 * 1024 * 1024)).buffer;
              if (isFmp4 && muxer) {
                muxer.setVideoInit(mapBuf);
                videoInitSet = true;
              } else {
                await writeBytes(mapBuf);
              }
              lastVideoInitKey = segMapKey;
            }
          }

          let segRes;
          try {
            segRes = await fetchWithRange(segUrl, segRange, {
              maxAttempts: 3,
              allowNotFoundRetry: segmentsCount > 0,
            });
          } catch (err) {
            if (stopRequested || isAbortError(err)) break;
            if (segmentsCount > 0 && !writeError) {
              consecutiveSegmentFailures++;
              if (consecutiveSegmentFailures >= 3) {
                videoEnded = true;
                break;
              }
              continue;
            }
            throw err;
          }
          if (!segRes.ok) {
            segRes.body?.cancel?.().catch(() => {});
            if (stopRequested) break;
            if (segmentsCount > 0 && !writeError) {
              consecutiveSegmentFailures++;
              if (consecutiveSegmentFailures >= 3) {
                videoEnded = true;
                break;
              }
              continue;
            }
            const segErr = new Error(`Falha ao baixar segmento (${segRes.status})`);
            segErr.status = segRes.status;
            throw segErr;
          }
          consecutiveSegmentFailures = 0;
          const segBuf = (await readBytesWithLimit(segRes, 64 * 1024 * 1024)).buffer;

          if (!formatDecided) {
            const container = detectSegmentContainer(segBuf);
            if (container === 'fmp4') {
              await ensureFormatAndSink(true, Boolean(audioMediaUrl));
              if (!videoInitSet && bufferStartsWithMp4Init(segBuf)) {
                muxer.setVideoInit(segBuf);
                videoInitSet = true;
              }
              const out = muxer.pushVideoSegment(segBuf);
              await writeMuxedChunks(out);
              hasAudioTrack = muxer.hasAudioTrack();
            } else if (container === 'mpegts') {
              videoTsTransmuxer = createTsToFmp4Transmuxer();
              const tx = videoTsTransmuxer.transmuxVideoTs(segBuf, { ignoreEmbeddedAudio: Boolean(audioMediaUrl) });
              if (!tx.unsupported && tx.videoInit && tx.videoFragment) {
                useTsTransmux = true;
                tsMuxedAudioDetected = Boolean(tx.audioInit);
                await ensureFormatAndSink(true, Boolean(audioMediaUrl || tsMuxedAudioDetected));
                await feedTransmuxResult(tx);
              } else {
                videoTsTransmuxer = null;
                await ensureFormatAndSink(false, false);
                await writeBytes(segBuf);
              }
            } else {
              if (!isValidRawTsPayload(segBuf)) {
                throw new Error('Segmento recebido não é mídia MPEG-TS nem MP4 válida.');
              }
              await ensureFormatAndSink(false, false);
              await writeBytes(segBuf);
            }
            if (isFmp4 && audioMediaUrl && !audioEnded && !audioFailed && !tsMuxedAudioDetected) {
              inFlightAudioTask = fetchAudioOnce();
            }
          } else if (useTsTransmux && videoTsTransmuxer) {
            const tx = videoTsTransmuxer.transmuxVideoTs(segBuf, { ignoreEmbeddedAudio: Boolean(audioMediaUrl) });
            if (!tx.unsupported) {
              await feedTransmuxResult(tx);
            }
          } else if (isFmp4 && muxer) {
            const out = muxer.pushVideoSegment(segBuf);
            await writeMuxedChunks(out);
            hasAudioTrack = muxer.hasAudioTrack();
          } else {
            await writeBytes(segBuf);
          }

          segmentsCount++;
          const segDur = Number(segmentDurations?.[i]) || targetDuration || 0;
          if (segDur > 0) durationSec += segDur;

          emitUpdate({
            status: 'recording',
            durationSec,
            bytesWritten,
            segmentsCount,
            audioSegmentsCount,
            hasAudioTrack,
            hasSeparateAudio,
            directDisk,
            ext,
            mimeType,
          });
        }

        await inFlightAudioTask;

        if (newSegsThisPoll === 0 && !hasEndlist) {
          consecutiveEmptyPolls++;
          if (consecutiveEmptyPolls >= 15 && segmentsCount > 0) {
            videoEnded = true;
            break;
          }
          if (consecutiveEmptyPolls >= 15 && segmentsCount === 0) {
            throw new Error('Playlist HLS vazia ou sem novos segmentos.');
          }
        } else {
          consecutiveEmptyPolls = 0;
        }
        if (hasEndlist) videoEnded = true;
        if (stopRequested || videoEnded) break;

        const waitMs = Math.min(3000, Math.max(800, Math.round((targetDuration || 2) * 500)));
        await createAbortableSleep(waitMs, controller.signal);
      }

      return await finalizeResult();
    } catch (err) {
      stopRequested = true;
      controller.abort();
      await inFlightAudioTask.catch(() => {});
      if (segmentsCount > 0 && !writeError && !err?.requiresTabCapture && !err?.preferTabCapture) {
        return await finalizeResult();
      }
      if (typeof writableInfo?.cleanupOnError === 'function') {
        await writableInfo.cleanupOnError().catch(() => {});
      } else if (writableInfo?.writable) {
        await writableInfo.writable.abort?.().catch(() => {});
      }
      throw err;
    }
  };

  return { start, stop };
}
