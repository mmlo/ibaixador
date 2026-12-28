import {
  base64ToArrayBuffer,
  createTabFallbackFetch,
  createTabProxyHlsLoaderClass,
  resolveLiveStreamFromSubPlaylists,
  safeMediaFetch,
} from '../shared/tab-fetch.js';
import { attachYouTubeDashMse } from '../shared/youtube-vod.js';
import { concatBytes, extractFragments, isVideoFragmentSyncStart } from '../shared/fmp4-muxer.js';
import { updateRecordingMeta } from '../shared/recording-store.js';
import { t } from './i18n.js';

export async function sendTabFetchFromGallery(tabId, req, ext = globalThis.IBaixadorBrowser?.getExtApi?.()) {
  if (!tabId) {
    return { ok: false, status: 0, tabGone: true, error: 'Sem aba de origem.' };
  }
  const msg = {
    type: 'TAB_FETCH_RESOURCE',
    url: req?.url || '',
    responseType: req?.responseType || 'text',
    range: req?.range || '',
    timeoutMs: req?.timeoutMs,
  };
  try {
    return await ext.tabs.sendMessage(tabId, msg);
  } catch {
    return await ext.runtime
      .sendMessage({ type: 'PROXY_TAB_FETCH', tabId, ...req })
      .catch((err) => ({ ok: false, status: 0, tabGone: true, error: String(err?.message || err) }));
  }
}

export async function resolvePlayableLiveHlsUrl(rawUrl, ensureHostReferer, fetchFn) {
  const U = globalThis.IBaixadorUtils;
  const cleanUrl = rawUrl && U?.cleanHlsPlaylistUrl ? U.cleanHlsPlaylistUrl(rawUrl) : rawUrl;
  if (!cleanUrl) return '';
  if (typeof ensureHostReferer === 'function') {
    await ensureHostReferer(cleanUrl);
  }
  const parsed = U?.safeParseUrl ? U.safeParseUrl(cleanUrl) : null;
  if (!parsed) return cleanUrl;
  const isSub = /(?:^|\/)(?:chunklist|llhls[_-]|rendition)[^/]*\.m3u8$/i.test(parsed.pathname);
  const isAudio = Boolean(U?.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(cleanUrl));
  if (!isSub && !isAudio) return cleanUrl;
  let siblingUrl = '';
  try {
    siblingUrl = new URL('playlist.m3u8', cleanUrl).href;
  } catch {
    return cleanUrl;
  }
  if (!siblingUrl || siblingUrl === cleanUrl) return cleanUrl;
  if (typeof ensureHostReferer === 'function') {
    await ensureHostReferer(siblingUrl);
  }
  const doFetch =
    typeof fetchFn === 'function'
      ? fetchFn
      : (u, opts) => safeMediaFetch(u, opts, { allowPrivateNetwork: false });
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await doFetch(siblingUrl, { cache: 'no-store', signal: ctrl.signal, responseType: 'text' });
    if (res.ok) {
      const text = await res.text();
      if (text.includes('#EXTM3U') && text.includes('#EXT-X-STREAM-INF:')) {
        return siblingUrl;
      }
    }
  } catch {
    // Fallback to cleanUrl
  } finally {
    clearTimeout(tid);
  }
  return cleanUrl;
}


function attachTabMseLivePreview(vid, tabId, { onError, ext: extParam } = {}) {
  const ext = extParam || globalThis.IBaixadorBrowser?.getExtApi?.();
  if (!vid || !tabId || typeof MediaSource !== 'function') {
    queueMicrotask(() => onError?.(new Error('Preview MSE indisponível.')));
    return () => {};
  }

  const previewId = `prev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  let destroyed = false;
  let ms = null;
  let objectUrl = '';
  let vSb = null;
  let aSb = null;
  let vBusy = false;
  let aBusy = false;
  let jumpedToLiveEdge = false;
  let isMp4Container = true;
  let seenPreviewKeyframe = false;
  let skippedPreKeyframeChunks = 0;
  let firstChunkTimer = null;
  const vQueue = [];
  const aQueue = [];

  const fail = (err) => {
    if (destroyed) return;
    cleanup();
    onError?.(err);
  };

  const pruneOldBuffer = (sb) => {
    if (!sb || sb.updating || !ms || ms.readyState !== 'open') return false;
    try {
      const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
      if (sb.buffered.length > 0 && cur > 0) {
        const bStart = sb.buffered.start(0);
        if (cur - bStart > 45) {
          sb.remove(bStart, cur - 25);
          return true;
        }
      }
    } catch {
      // ignore
    }
    return false;
  };

  const syncLivePlayhead = () => {
    if (!vSb || destroyed) return;
    try {
      if (vSb.buffered.length === 0) return;
      const bStart = vSb.buffered.start(0);
      const bEnd = vSb.buffered.end(vSb.buffered.length - 1);
      const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
      if (!jumpedToLiveEdge || cur < bStart - 0.5 || cur > bEnd + 2) {
        jumpedToLiveEdge = true;
        const target = bEnd - bStart > 2.2 ? Math.max(bStart, bEnd - 1.5) : bStart;
        vid.currentTime = target;
        vid.play().catch(() => {
          if (!vid.muted) {
            vid.muted = true;
            vid.play().catch(() => {});
          }
        });
      }
    } catch {
      // ignore
    }
  };

  const pumpQueue = (track) => {
    if (destroyed || !ms || ms.readyState !== 'open') return;
    const isAudio = track === 'audio';
    const sb = isAudio ? aSb : vSb;
    const queue = isAudio ? aQueue : vQueue;
    if (!sb || sb.updating || (isAudio ? aBusy : vBusy)) return;
    if (pruneOldBuffer(sb)) return;
    if (queue.length === 0) return;

    const nextBuf = queue.shift();
    if (!nextBuf || nextBuf.byteLength === 0) {
      pumpQueue(track);
      return;
    }
    if (isAudio) aBusy = true;
    else vBusy = true;
    try {
      sb.appendBuffer(nextBuf);
    } catch (err) {
      if (isAudio) aBusy = false;
      else vBusy = false;
      if (err?.name === 'QuotaExceededError') {
        try {
          if (sb.buffered.length > 0) {
            const s = sb.buffered.start(0);
            const e = sb.buffered.end(sb.buffered.length - 1);
            if (e - s > 6) {
              queue.unshift(nextBuf);
              sb.remove(s, s + (e - s) / 2);
              return;
            }
          }
        } catch {
          // ignore
        }
      }
      fail(err);
    }
  };

  const onRuntimeMessage = (msg, sender, sendResponse) => {
    if (destroyed || !msg || msg.previewId !== previewId) return;
    if (ext.runtime?.id && sender?.id !== ext.runtime.id) return;
    if (sender?.tab?.id !== tabId) return;
    if (msg.type === 'MSE_PREVIEW_ENDED') {
      sendResponse?.({ ok: true });
      fail(new Error('Transmissão encerrada na aba.'));
      return;
    }
    if (msg.type === 'MSE_PREVIEW_CHUNK' && msg.base64) {
      sendResponse?.({ ok: true });
      let buf = base64ToArrayBuffer(msg.base64);
      if (!buf || buf.byteLength === 0) return;

      if (isMp4Container && !seenPreviewKeyframe && skippedPreKeyframeChunks < 16) {
        if (msg.track === 'audio') {
          return;
        }
        const frags = extractFragments(new Uint8Array(buf));
        if (frags.length > 0) {
          const kfIdx = frags.findIndex((f) => isVideoFragmentSyncStart(f.moof));
          if (kfIdx === -1) {
            skippedPreKeyframeChunks++;
            return;
          }
          seenPreviewKeyframe = true;
          if (kfIdx > 0) {
            const trimmed = concatBytes(frags.slice(kfIdx).flatMap((f) => [f.moof, f.mdat]));
            buf = trimmed.buffer.slice(trimmed.byteOffset, trimmed.byteOffset + trimmed.byteLength);
          }
        } else {
          skippedPreKeyframeChunks++;
          if (skippedPreKeyframeChunks >= 16) seenPreviewKeyframe = true;
        }
      }

      if (firstChunkTimer) {
        clearTimeout(firstChunkTimer);
        firstChunkTimer = null;
      }
      if (msg.track === 'audio') {
        if (aQueue.length < 30) aQueue.push(buf);
        pumpQueue('audio');
      } else {
        if (vQueue.length < 30) vQueue.push(buf);
        pumpQueue('video');
      }
    }
  };

  ext.runtime.onMessage.addListener(onRuntimeMessage);

  const cleanup = () => {
    if (destroyed) return;
    destroyed = true;
    if (firstChunkTimer) {
      clearTimeout(firstChunkTimer);
      firstChunkTimer = null;
    }
    try {
      ext.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      // ignore
    }
    vQueue.length = 0;
    aQueue.length = 0;
    ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_PREVIEW', previewId }).catch(() => {});
    try {
      if (ms && ms.readyState === 'open') ms.endOfStream();
    } catch {
      // ignore
    }
    if (objectUrl) {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // ignore
      }
      objectUrl = '';
    }
  };

  ext.tabs
    .sendMessage(tabId, { type: 'START_MSE_PREVIEW', previewId })
    .then((res) => {
      if (destroyed) {
        ext.tabs.sendMessage(tabId, { type: 'STOP_MSE_PREVIEW', previewId }).catch(() => {});
        return;
      }
      if (!res?.ok || !res.videoInitBase64) {
        fail(new Error(res?.error || 'Stream MSE da aba indisponível.'));
        return;
      }
      isMp4Container = (res.videoContainer || 'mp4') === 'mp4';
      const vMime = res.videoMimeType || 'video/mp4; codecs="avc1.4d401f,mp4a.40.2"';
      if (!MediaSource.isTypeSupported(vMime)) {
        fail(new Error(`Codec MSE não suportado no preview: ${vMime}`));
        return;
      }
      const wantAudioSb = Boolean(
        res.hasSeparateAudio && res.audioInitBase64 && res.audioMimeType && MediaSource.isTypeSupported(res.audioMimeType)
      );

      ms = new MediaSource();
      objectUrl = URL.createObjectURL(ms);
      ms.addEventListener(
        'sourceopen',
        () => {
          if (destroyed || !ms || ms.readyState !== 'open') return;
          try {
            vSb = ms.addSourceBuffer(vMime);
            vSb.addEventListener('updateend', () => {
              vBusy = false;
              syncLivePlayhead();
              pumpQueue('video');
            });
            vQueue.unshift(base64ToArrayBuffer(res.videoInitBase64));

            if (wantAudioSb) {
              aSb = ms.addSourceBuffer(res.audioMimeType);
              aSb.addEventListener('updateend', () => {
                aBusy = false;
                pumpQueue('audio');
              });
              aQueue.unshift(base64ToArrayBuffer(res.audioInitBase64));
            }
            pumpQueue('video');
            if (wantAudioSb) pumpQueue('audio');
          } catch (err) {
            fail(err);
          }
        },
        { once: true }
      );

      firstChunkTimer = setTimeout(() => {
        if (!destroyed && !jumpedToLiveEdge) {
          fail(new Error('Aguardando dados do player da aba.'));
        }
      }, 9000);

      vid.src = objectUrl;
    })
    .catch((err) => {
      fail(err);
    });

  return cleanup;
}

export function mountCustomVideoPlayer(item, { videoSrc = '', audioSrc = '', hlsUrl = '', videoFormat = null, audioFormat = null, mode = 'direct', isLive = false, startAtSec = 0, autoPlay = true }, deps) {
  const { U, cleanupLightboxMedia, ext, getSelectedAudioTrackIdForItem, isLiveStreamItem, isRecordingMatchingItem, isSafePreviewSrc, isTrimmableVideoItem, isYouTubeVodItem, lbAudioTrack, lbMediaHost, lightbox, reconnectLiveLightbox, renderLightboxMedia, renderPosterWithOverlay, resolveYouTubeVodForItem, saveVodVideoClip, selectAudioTrackForItem, showToast, startRecordingStream, state, stopRecordingStream, updateLightboxSpecs } = deps;
  const liveMode = Boolean(isLive || isLiveStreamItem(item));
  const wrap = document.createElement('div');
  wrap.className = 'lb-player-wrap';

  const vid = document.createElement('video');
  const rawPoster = item.thumbDataUrl || item.posterUrl || item.previewUrl || '';
  if (rawPoster && isSafePreviewSrc(rawPoster)) {
    vid.poster = rawPoster;
  }
  vid.autoplay = autoPlay !== false;
  vid.playsInline = true;
  vid.preload = 'auto';
  wrap.appendChild(vid);

  let hlsInstance = null;
  let dashMseCleanup = null;
  let tabMsePreviewCleanup = null;
  let audio = null;
  let proxyState = null;
  let liveFetchFn = null;
  let tryFailoverToLiveSubPlaylists = null;
  let playerDestroyed = false;
  let lastKnownPlaybackSec = Number(startAtSec) > 0 ? Number(startAtSec) : 0;
  let firstFrameRendered = false;
  let lastHlsError = null;
  let stallRecoveryCount = 0;
  let nonFatalHttpErrors = 0;
  let fallbackTried = false;
  let currentHlsUrl = hlsUrl;
  let watchdogTimer1 = null;
  let watchdogTimer2 = null;
  const clearWatchdogs = () => {
    if (watchdogTimer1) {
      clearTimeout(watchdogTimer1);
      watchdogTimer1 = null;
    }
    if (watchdogTimer2) {
      clearTimeout(watchdogTimer2);
      watchdogTimer2 = null;
    }
  };
  const effectiveTabId = item.isFavorite ? 0 : (state.tabId || 0);
  const itemReferer = item.isFavorite
    ? (item.postUrl || item.pageUrl || '')
    : (item.postUrl || item.pageUrl || state.pageUrl || '');
  const refererEnsuredHosts = new Set();
  const ensureHostReferer = (targetUrl) => {
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return Promise.resolve();
    const u = U.safeParseUrl(targetUrl);
    const h = u ? u.hostname.toLowerCase() : '';
    if (!h || refererEnsuredHosts.has(h)) return Promise.resolve();
    refererEnsuredHosts.add(h);
    if (!itemReferer) return Promise.resolve();
    return ext.runtime
      .sendMessage({
        type: 'ENSURE_REFERER_RULE',
        url: targetUrl,
        referer: itemReferer,
      })
      .catch(() => {});
  };

  if (mode === 'hls' && hlsUrl && typeof window.Hls === 'function' && window.Hls.isSupported()) {
    proxyState = { useTabProxy: false, virtualManifests: new Map() };
    liveFetchFn =
      liveMode && effectiveTabId
        ? createTabFallbackFetch({
            allowPrivateNetwork: false,
            sendTabFetch: (req) => sendTabFetchFromGallery(effectiveTabId, req, ext),
          })
        : null;
    const hlsCfg = {
      enableWorker: false,
      lowLatencyMode: false,
      backBufferLength: 30,
      maxBufferLength: 20,
      maxMaxBufferLength: 40,
      manifestLoadingMaxRetry: 3,
      levelLoadingMaxRetry: 3,
      fragLoadingMaxRetry: 3,
    };
    if (window.Hls.DefaultConfig?.loader) {
      hlsCfg.loader = createTabProxyHlsLoaderClass({
        BaseLoader: window.Hls.DefaultConfig.loader,
        tabId: effectiveTabId,
        sendTabFetch: effectiveTabId ? (req) => sendTabFetchFromGallery(effectiveTabId, req, ext) : null,
        ensureHostReferer,
        proxyState,
        fetchDirect: (u, opts) => safeMediaFetch(u, opts, { allowPrivateNetwork: false }),
        allowPrivateNetwork: false,
      });
    }
    if (liveMode) {
      hlsCfg.liveSyncDurationCount = 3;
      hlsCfg.liveMaxLatencyDurationCount = 10;
      hlsCfg.maxLiveSyncPlaybackRate = 1.15;
      hlsCfg.startPosition = -1;
    }
    hlsInstance = new window.Hls(hlsCfg);
    let activeHlsUrl = hlsUrl;
    tryFailoverToLiveSubPlaylists = async () => {
      if (playerDestroyed || !hlsInstance) return false;
      const candidateUrls = [];
      const seen = new Set([currentHlsUrl]);
      const pushCandidate = (u) => {
        if (!u || typeof u !== 'string' || seen.has(u)) return;
        seen.add(u);
        candidateUrls.push(u);
      };
      if (effectiveTabId) {
        const liveInfo = await ext.runtime
          .sendMessage({ type: 'GET_TAB_LIVE_STREAMS', tabId: effectiveTabId })
          .catch(() => null);
        for (const entry of liveInfo?.liveSubPlaylists || []) {
          pushCandidate(typeof entry === 'string' ? entry : entry?.url);
        }
        pushCandidate(liveInfo?.latestVideoSubPlaylistUrl);
        pushCandidate(liveInfo?.latestAudioSubPlaylistUrl);
      }
      for (const entry of item.liveSubPlaylists || []) {
        pushCandidate(typeof entry === 'string' ? entry : entry?.url);
      }
      pushCandidate(item.fallbackHlsUrl);
      if (candidateUrls.length === 0) return false;

      const resolved = await resolveLiveStreamFromSubPlaylists(
        candidateUrls,
        liveFetchFn || ((u, opts) => safeMediaFetch(u, opts, { allowPrivateNetwork: false }))
      );
      if (proxyState) {
        proxyState.useTabProxy = false;
      }
      if (liveFetchFn?.setPreferTab) {
        liveFetchFn.setPreferTab(false);
      }
      if (playerDestroyed || !hlsInstance || !resolved) return false;

      if (resolved.mode === 'master') {
        await ensureHostReferer(resolved.masterUrl);
        currentHlsUrl = resolved.masterUrl;
        activeHlsUrl = currentHlsUrl;
        hlsInstance.loadSource(currentHlsUrl);
        return true;
      }
      if (resolved.mode === 'synthetic-master') {
        const virtualUrl = 'https://ibx-live-master.local/master.m3u8';
        proxyState.virtualManifests.set(virtualUrl, resolved.masterText);
        await Promise.all([
          ensureHostReferer(resolved.videoUrl),
          ensureHostReferer(resolved.audioUrl),
        ]);
        currentHlsUrl = virtualUrl;
        activeHlsUrl = virtualUrl;
        hlsInstance.loadSource(virtualUrl);
        return true;
      }
      if (resolved.mode === 'single') {
        await ensureHostReferer(resolved.videoUrl);
        currentHlsUrl = resolved.videoUrl;
        activeHlsUrl = currentHlsUrl;
        hlsInstance.loadSource(currentHlsUrl);
        return true;
      }
      return false;
    };
    if (window.Hls.Events.MEDIA_ATTACHED) {
      hlsInstance.on(window.Hls.Events.MEDIA_ATTACHED, () => {
        if (playerDestroyed || !hlsInstance || !activeHlsUrl) return;
        hlsInstance.loadSource(activeHlsUrl);
      });
    }
    if (window.Hls.Events.MANIFEST_LOADED) {
      hlsInstance.on(window.Hls.Events.MANIFEST_LOADED, (_ev, data) => {
        if (data?.networkDetails?.responseURL) ensureHostReferer(data.networkDetails.responseURL);
        if (data?.url) ensureHostReferer(data.url);
        for (const lvl of data?.levels || []) {
          const uList = Array.isArray(lvl?.url) ? lvl.url : [lvl?.url];
          for (const lu of uList) if (lu) ensureHostReferer(lu);
        }
        for (const tr of data?.audioTracks || []) {
          if (tr?.url) ensureHostReferer(tr.url);
        }
      });
    }
    if (window.Hls.Events.LEVEL_LOADING) {
      hlsInstance.on(window.Hls.Events.LEVEL_LOADING, (_ev, data) => {
        if (data?.url) ensureHostReferer(data.url);
      });
    }
    if (window.Hls.Events.AUDIO_TRACK_LOADING) {
      hlsInstance.on(window.Hls.Events.AUDIO_TRACK_LOADING, (_ev, data) => {
        if (data?.url) ensureHostReferer(data.url);
      });
    }
    if (window.Hls.Events.FRAG_LOADING) {
      hlsInstance.on(window.Hls.Events.FRAG_LOADING, (_ev, data) => {
        if (data?.frag?.url) ensureHostReferer(data.frag.url);
        if (data?.frag?.initSegment?.url) ensureHostReferer(data.frag.initSegment.url);
      });
    }
    const resolvePromise = liveMode
      ? resolvePlayableLiveHlsUrl(hlsUrl, ensureHostReferer, liveFetchFn)
      : ensureHostReferer(hlsUrl).then(() => hlsUrl);
    resolvePromise
      .catch(() => hlsUrl)
      .then((resolvedUrl) => {
        if (playerDestroyed || !hlsInstance) return;
        if (liveFetchFn?.isUsingTabProxy?.()) {
          proxyState.useTabProxy = true;
        }
        activeHlsUrl = resolvedUrl || hlsUrl;
        currentHlsUrl = activeHlsUrl;
        if (liveMode && activeHlsUrl && activeHlsUrl !== item.hlsUrl) {
          item.hlsUrl = activeHlsUrl;
        }
        if (Number(state.pendingLightboxSeekSec) > 0) {
          const resumeTo = Number(state.pendingLightboxSeekSec);
          state.pendingLightboxSeekSec = 0;
          vid.addEventListener(
            'loadedmetadata',
            () => {
              if (playerDestroyed) return;
              try { vid.currentTime = resumeTo; } catch { /* ignore */ }
            },
            { once: true }
          );
        }
        hlsInstance.attachMedia(vid);
        if (!window.Hls.Events.MEDIA_ATTACHED) {
          hlsInstance.loadSource(activeHlsUrl);
        }
      });
  } else if (mode === 'tab-mse-live' && effectiveTabId) {
    tabMsePreviewCleanup = attachTabMseLivePreview(vid, effectiveTabId, {
      ext,
      onError: () => {
        if (!playerDestroyed) triggerStreamReloadOverlay();
      },
    });
  } else if (mode === 'yt-dash-mse' && videoFormat?.url) {
    dashMseCleanup = attachYouTubeDashMse(vid, {
      videoFormat,
      audioFormat,
      onRefreshFormats: isYouTubeVodItem(item)
        ? async () => {
            state.ytVodCacheById.delete(item.id);
            const refreshed = await resolveYouTubeVodForItem(item, true);
            const nextStream = refreshed?.item?.previewStream;
            if (refreshed?.ok && nextStream?.videoFormat?.url) {
              return {
                videoFormat: nextStream.videoFormat,
                audioFormat: nextStream.audioFormat || null,
              };
            }
            return null;
          }
        : null,
      onError: () => {
        if (!playerDestroyed) triggerStreamReloadOverlay('Falha ao reproduzir vídeo — clique para tentar novamente');
      },
    });
  } else {
    const directSrc = hlsUrl || videoSrc;
    const hasAudioTrack = mode === 'av-sync' && audioSrc && isSafePreviewSrc(audioSrc);
    if (hasAudioTrack) {
      audio = document.createElement('audio');
      audio.preload = 'auto';
      audio.volume = 1;
    }
    const refPromises = [];
    if (directSrc && isSafePreviewSrc(directSrc) && /^https?:\/\//i.test(directSrc)) {
      refPromises.push(ensureHostReferer(directSrc));
    }
    if (hasAudioTrack && /^https?:\/\//i.test(audioSrc)) {
      refPromises.push(ensureHostReferer(audioSrc));
    }
    const assignSources = () => {
      if (playerDestroyed) return;
      if (directSrc && isSafePreviewSrc(directSrc)) {
        vid.src = directSrc;
      }
      if (hasAudioTrack && audio) {
        audio.src = audioSrc;
      }
      if (Number(state.pendingLightboxSeekSec) > 0) {
        const resumeTo = Number(state.pendingLightboxSeekSec);
        state.pendingLightboxSeekSec = 0;
        vid.addEventListener(
          'loadedmetadata',
          () => {
            if (playerDestroyed) return;
            try { vid.currentTime = resumeTo; } catch { /* ignore */ }
            if (audio) {
              try { audio.currentTime = resumeTo; } catch { /* ignore */ }
            }
          },
          { once: true }
        );
      }
      if (autoPlay !== false) {
        vid.play().catch(() => {
          if (playerDestroyed) return;
          const targetAudio = audio || vid;
          if (!targetAudio.muted) {
            targetAudio.muted = true;
            if (audio) vid.muted = true;
            syncMuteUi();
            vid.play().catch(() => {});
          }
        });
      }
    };
    if (refPromises.length > 0) {
      Promise.all(refPromises).then(assignSources);
    } else {
      assignSources();
    }
  }

  const audioTarget = audio || vid;
  const listeners = [];
  const on = (el, ev, fn, opts) => {
    el.addEventListener(ev, fn, opts);
    listeners.push(() => el.removeEventListener(ev, fn, opts));
  };

  // --- Player Control Deck ---
  const deck = document.createElement('div');
  deck.className = 'lb-player-deck';

  // Timeline
  const timelineWrap = document.createElement('div');
  timelineWrap.className = 'lb-timeline-wrap';

  const track = document.createElement('div');
  track.className = 'lb-timeline-track';
  track.setAttribute('role', 'slider');
  track.tabIndex = 0;
  track.setAttribute('aria-label', t('uiPlayerProgressVideoAria', 'Progresso do vídeo'));
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', '0');

  const bufferedEl = document.createElement('div');
  bufferedEl.className = 'lb-timeline-buffered';

  const clipRangeEl = document.createElement('div');
  clipRangeEl.className = 'lb-timeline-clip-range';
  clipRangeEl.hidden = true;

  const progressEl = document.createElement('div');
  progressEl.className = 'lb-timeline-progress';

  const thumbEl = document.createElement('div');
  thumbEl.className = 'lb-timeline-thumb';

  const handleStart = document.createElement('div');
  handleStart.className = 'lb-trim-handle is-start';
  handleStart.title = t('uiLbTrimHandleStartTitle', 'Arrastar início do recorte');
  handleStart.hidden = true;

  const handleEnd = document.createElement('div');
  handleEnd.className = 'lb-trim-handle is-end';
  handleEnd.title = t('uiLbTrimHandleEndTitle', 'Arrastar fim do recorte');
  handleEnd.hidden = true;

  const hoverTooltip = document.createElement('div');
  hoverTooltip.className = 'lb-timeline-tooltip';
  hoverTooltip.hidden = true;

  track.append(bufferedEl, clipRangeEl, progressEl, thumbEl, handleStart, handleEnd);
  timelineWrap.append(track, hoverTooltip);

  // Controls Row
  const controlsRow = document.createElement('div');
  controlsRow.className = 'lb-controls-row';

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'lb-ctrl-btn is-primary';
  playBtn.title = t('uiPlayerPlayPauseTitle', 'Play / Pause (Espaço ou K)');
  playBtn.setAttribute('aria-label', t('uiPlayerPlayPauseAria', 'Reproduzir ou pausar'));
  playBtn.textContent = '⏸';

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'lb-ctrl-btn';
  stopBtn.title = t('uiPlayerStopTitle', 'Stop (parar e voltar ao início)');
  stopBtn.setAttribute('aria-label', t('uiPlayerStopAria', 'Parar reprodução'));
  stopBtn.textContent = '⏹';

  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'lb-ctrl-btn';
  backBtn.title = t('uiPlayerBackTitle', 'Voltar segundos (J ou Shift+←)');

  const stepSelect = document.createElement('select');
  stepSelect.className = 'lb-step-select';
  stepSelect.setAttribute('aria-label', t('uiPlayerStepAria', 'Salto em segundos'));
  for (const sec of [5, 10, 15, 30, 60]) {
    const opt = document.createElement('option');
    opt.value = String(sec);
    opt.textContent = `${sec}s`;
    if (Number(state.settings.seekStepSec || 10) === sec) opt.selected = true;
    stepSelect.appendChild(opt);
  }

  const fwdBtn = document.createElement('button');
  fwdBtn.type = 'button';
  fwdBtn.className = 'lb-ctrl-btn';
  fwdBtn.title = t('uiPlayerFwdTitle', 'Avançar segundos (L ou Shift+→)');

  const updateStepButtons = () => {
    const s = Number(state.settings.seekStepSec || 10);
    backBtn.textContent = `⏪ -${s}s`;
    backBtn.setAttribute('aria-label', t('uiPlayerBackAria', 'Voltar $1 segundos', [String(s)]));
    fwdBtn.textContent = `+${s}s ⏩`;
    fwdBtn.setAttribute('aria-label', t('uiPlayerFwdAria', 'Avançar $1 segundos', [String(s)]));
  };
  updateStepButtons();

  const timeReadout = document.createElement('span');
  timeReadout.className = 'lb-time-readout';

  const playerAudioSelect = document.createElement('select');
  playerAudioSelect.className = 'lb-step-select lb-audio-select';
  playerAudioSelect.setAttribute('aria-label', t('uiLbAudioTrackAria', 'Canal de áudio'));
  playerAudioSelect.title = t('uiLbAudioTrackTitle', 'Idioma / canal de áudio');
  playerAudioSelect.hidden = true;

  if (!liveMode && Array.isArray(item.audioTracks) && item.audioTracks.length > 1) {
    const activeAudioId = getSelectedAudioTrackIdForItem(item);
    for (const tr of item.audioTracks) {
      const opt = document.createElement('option');
      opt.value = tr.id;
      opt.textContent = `🔊 ${tr.label}`;
      if (tr.id === activeAudioId) opt.selected = true;
      playerAudioSelect.appendChild(opt);
    }
    playerAudioSelect.hidden = false;
  }

  const speedBtn = document.createElement('button');
  speedBtn.type = 'button';
  speedBtn.className = 'lb-ctrl-btn';
  speedBtn.title = t('uiPlayerSpeedTitle', 'Velocidade de reprodução');
  speedBtn.setAttribute('aria-label', t('uiPlayerSpeedTitle', 'Velocidade de reprodução'));
  speedBtn.textContent = '1×';

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'lb-ctrl-btn';
  muteBtn.title = t('uiPlayerMuteTitle', 'Mudo / Som (M)');
  muteBtn.setAttribute('aria-label', t('uiPlayerMuteAria', 'Silenciar ou ativar som'));
  muteBtn.textContent = '🔊';

  const volSlider = document.createElement('input');
  volSlider.type = 'range';
  volSlider.className = 'lb-vol-slider';
  volSlider.min = '0';
  volSlider.max = '1';
  volSlider.step = '0.05';
  volSlider.value = '1';
  volSlider.setAttribute('aria-label', t('uiPlayerVolumeAria', 'Volume'));
  volSlider.setAttribute('aria-valuetext', '100%');

  const fsBtn = document.createElement('button');
  fsBtn.type = 'button';
  fsBtn.className = 'lb-ctrl-btn';
  fsBtn.title = t('uiPlayerFsTitle', 'Tela cheia (F)');
  fsBtn.setAttribute('aria-label', t('uiPlayerFsAria', 'Tela cheia'));
  fsBtn.textContent = '⛶';

  const trimToggleBtn = document.createElement('button');
  trimToggleBtn.type = 'button';
  trimToggleBtn.className = 'lb-ctrl-btn lb-trim-toggle-btn';
  trimToggleBtn.title = t('uiLbTrimToggleVideoTitle', 'Recortar e baixar apenas um trecho do vídeo');
  trimToggleBtn.setAttribute('aria-label', t('uiLbTrimToggleVideoAria', 'Recortar trecho do vídeo'));
  trimToggleBtn.textContent = t('uiLbTrimToggleLabel', '✂ Recortar');
  trimToggleBtn.hidden = liveMode || !isTrimmableVideoItem(item);

  const livePill = document.createElement('span');
  livePill.className = 'lb-live-pill';
  livePill.textContent = liveMode ? t('uiPlayerConnecting', '● CONECTANDO') : `● ${t('uiLiveBadge', 'AO VIVO')}`;
  if (liveMode) livePill.classList.add('is-connecting');
  livePill.hidden = !liveMode;

  const liveStatusEl = document.createElement('span');
  liveStatusEl.className = 'lb-live-status';
  liveStatusEl.textContent = t('uiPlayerLoadingStream', 'Carregando stream...');
  liveStatusEl.hidden = !liveMode;

  const reconnectBtn = document.createElement('button');
  reconnectBtn.type = 'button';
  reconnectBtn.className = 'lb-ctrl-btn';
  reconnectBtn.textContent = t('uiPlayerReconnect', '↻ Reconectar');
  reconnectBtn.title = t('uiPlayerReconnectTitle', 'Reconectar à transmissão ao vivo');
  reconnectBtn.hidden = !liveMode;
  reconnectBtn.addEventListener('click', () => {
    reconnectLiveLightbox(item);
  });

  if (liveMode) {
    timelineWrap.hidden = true;
    stopBtn.hidden = true;
    backBtn.hidden = true;
    stepSelect.hidden = true;
    fwdBtn.hidden = true;
    timeReadout.hidden = true;
    speedBtn.hidden = true;
    trimToggleBtn.hidden = true;
  }

  controlsRow.append(
    playBtn,
    livePill,
    liveStatusEl,
    reconnectBtn,
    stopBtn,
    backBtn,
    stepSelect,
    fwdBtn,
    timeReadout,
    playerAudioSelect,
    trimToggleBtn,
    speedBtn,
    muteBtn,
    volSlider,
    fsBtn
  );

  // Trim Editor Bar
  const trimBar = document.createElement('div');
  trimBar.className = 'lb-trim-bar';
  trimBar.hidden = true;

  const startGroup = document.createElement('label');
  startGroup.className = 'lb-trim-group';
  const startLabel = document.createElement('span');
  startLabel.textContent = t('uiLbTrimStart', 'Início');
  const startInput = document.createElement('input');
  startInput.type = 'text';
  startInput.className = 'lb-trim-input';
  startInput.value = '00:00';
  startInput.title = t('uiLbTrimTimeTitle', 'Tempo inicial (MM:SS ou HH:MM:SS)');
  const markStartBtn = document.createElement('button');
  markStartBtn.type = 'button';
  markStartBtn.className = 'lb-ctrl-btn';
  markStartBtn.textContent = t('uiLbTrimNowStart', '[ Agora');
  markStartBtn.title = t('uiLbTrimMarkStartKeyTitle', 'Marcar tempo atual como início (I)');
  startGroup.append(startLabel, startInput, markStartBtn);

  const endGroup = document.createElement('label');
  endGroup.className = 'lb-trim-group';
  const endLabel = document.createElement('span');
  endLabel.textContent = t('uiLbTrimEnd', 'Fim');
  const endInput = document.createElement('input');
  endInput.type = 'text';
  endInput.className = 'lb-trim-input';
  endInput.value = '00:30';
  endInput.title = t('uiLbTrimTimeTitle', 'Tempo final (MM:SS ou HH:MM:SS)');
  const markEndBtn = document.createElement('button');
  markEndBtn.type = 'button';
  markEndBtn.className = 'lb-ctrl-btn';
  markEndBtn.textContent = t('uiLbTrimNowEnd', 'Agora ]');
  markEndBtn.title = t('uiLbTrimMarkEndKeyTitle', 'Marcar tempo atual como fim (O)');
  endGroup.append(endLabel, endInput, markEndBtn);

  const trimDurEl = document.createElement('span');
  trimDurEl.className = 'lb-trim-dur';

  const previewClipBtn = document.createElement('button');
  previewClipBtn.type = 'button';
  previewClipBtn.className = 'lb-ctrl-btn';
  previewClipBtn.textContent = t('uiLbTrimPreview', '▶ Ver trecho');
  previewClipBtn.title = t('uiLbTrimPreviewTitle', 'Reproduzir somente do início ao fim marcados');

  const resetTrimBtn = document.createElement('button');
  resetTrimBtn.type = 'button';
  resetTrimBtn.className = 'lb-ctrl-btn';
  resetTrimBtn.textContent = t('uiClear', 'Limpar');

  const cutDlBtn = document.createElement('button');
  cutDlBtn.type = 'button';
  cutDlBtn.className = 'primary-btn lb-trim-cut-btn';
  cutDlBtn.textContent = t('uiLbTrimCutDownload', '✂ Baixar trecho');

  trimBar.append(startGroup, endGroup, trimDurEl, previewClipBtn, resetTrimBtn, cutDlBtn);
  deck.append(timelineWrap, controlsRow, trimBar);
  wrap.appendChild(deck);

  // --- Player & Trim State ---
  let trimOpen = false;
  let trimInitialized = false;
  let previewingClip = false;
  let clipStartSec = 0;
  let clipEndSec = 30;
  const speeds = [1, 1.25, 1.5, 2, 0.75];
  let speedIdx = 0;

  const getKnownDuration = () => {
    if (Number.isFinite(vid.duration) && vid.duration > 0) return vid.duration;
    if (item.durationMs > 0) return item.durationMs / 1000;
    return 0;
  };

  const seekTo = (targetSec) => {
    const dur = getKnownDuration();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, targetSec) : targetSec);
    try {
      vid.currentTime = clamped;
    } catch {
      // ignore before metadata
    }
    if (audio) {
      try {
        audio.currentTime = clamped;
      } catch {
        // ignore before metadata
      }
    }
    updateProgressUi();
  };

  const updateTrimUi = () => {
    const dur = getKnownDuration();
    const forceHours = dur >= 3600;
    if (document.activeElement !== startInput) {
      startInput.value = U.formatTimecode(clipStartSec, forceHours);
    }
    if (document.activeElement !== endInput) {
      endInput.value = U.formatTimecode(clipEndSec, forceHours);
    }

    const span = clipEndSec - clipStartSec;
    const valid = span >= 0.5 && clipStartSec >= 0 && (dur <= 0 || clipEndSec <= dur + 0.5);
    startInput.classList.toggle('is-invalid', !valid);
    endInput.classList.toggle('is-invalid', !valid);
    cutDlBtn.disabled = !valid || cutDlBtn.classList.contains('is-progress');
    trimDurEl.textContent = valid
      ? t('uiLbTrimRange', 'Trecho: $1', [U.formatTimecode(span, span >= 3600)])
      : t('uiLbTrimInvalid', 'Trecho inválido');

    if (trimOpen && dur > 0) {
      const leftPct = Math.max(0, Math.min(100, (clipStartSec / dur) * 100));
      const rightPct = Math.max(leftPct, Math.min(100, (clipEndSec / dur) * 100));
      clipRangeEl.hidden = false;
      clipRangeEl.style.left = `${leftPct}%`;
      clipRangeEl.style.width = `${Math.max(0.5, rightPct - leftPct)}%`;
      handleStart.hidden = false;
      handleStart.style.left = `${leftPct}%`;
      handleEnd.hidden = false;
      handleEnd.style.left = `${rightPct}%`;
    } else {
      clipRangeEl.hidden = true;
      handleStart.hidden = true;
      handleEnd.hidden = true;
    }
  };

  const updateProgressUi = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    const forceHours = dur >= 3600;
    const curStr = U.formatTimecode(cur, forceHours);
    const durStr = dur > 0 ? U.formatTimecode(dur, forceHours) : '--:--';
    timeReadout.textContent = `${curStr} / ${durStr}`;

    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    progressEl.style.width = `${pct}%`;
    thumbEl.style.left = `${pct}%`;
    track.setAttribute('aria-valuenow', String(Math.round(pct)));
    track.setAttribute('aria-valuetext', dur > 0 ? `${curStr} / ${durStr}` : curStr);

    if (dur > 0 && vid.buffered && vid.buffered.length > 0) {
      try {
        const bufEnd = vid.buffered.end(vid.buffered.length - 1);
        bufferedEl.style.width = `${Math.max(0, Math.min(100, (bufEnd / dur) * 100))}%`;
      } catch {
        // ignore
      }
    }
  };

  const syncPlayBtn = () => {
    playBtn.textContent = vid.paused ? '▶' : '⏸';
  };

  let lastAudibleVolume = 1;

  const syncMuteUi = () => {
    const isMuted = Boolean(audioTarget.muted || audioTarget.volume === 0);
    muteBtn.textContent = isMuted ? '🔇' : '🔊';
    volSlider.value = String(isMuted ? 0 : audioTarget.volume);
    volSlider.setAttribute(
      'aria-valuetext',
      isMuted ? t('uiPlayerMutedText', 'Sem som') : `${Math.round(audioTarget.volume * 100)}%`
    );
  };

  const togglePlay = () => {
    previewingClip = false;
    if (vid.paused) vid.play().catch(() => {});
    else vid.pause();
  };

  const stopPlayback = () => {
    previewingClip = false;
    vid.pause();
    if (audio) audio.pause();
    seekTo(trimOpen && clipStartSec > 0 ? clipStartSec : 0);
    syncPlayBtn();
  };

  const seekBy = (deltaSec) => {
    previewingClip = false;
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    seekTo(cur + deltaSec);
  };

  const toggleMute = () => {
    if (audioTarget.muted || audioTarget.volume === 0) {
      if (audioTarget.volume === 0) {
        audioTarget.volume = lastAudibleVolume > 0 ? lastAudibleVolume : 1;
      }
      audioTarget.muted = false;
    } else {
      if (audioTarget.volume > 0) lastAudibleVolume = audioTarget.volume;
      audioTarget.muted = true;
    }
    syncMuteUi();
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    } else if (wrap.requestFullscreen) {
      wrap.requestFullscreen().catch(() => vid.requestFullscreen?.());
    } else {
      vid.requestFullscreen?.();
    }
  };

  const markIn = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    clipStartSec = Math.max(0, cur);
    if (clipEndSec <= clipStartSec + 0.5) {
      clipEndSec = dur > 0 ? Math.min(dur, clipStartSec + 30) : clipStartSec + 30;
    }
    updateTrimUi();
  };

  const markOut = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    clipEndSec = dur > 0 ? Math.min(dur, cur) : cur;
    if (clipEndSec <= clipStartSec + 0.5) {
      clipStartSec = Math.max(0, clipEndSec - 10);
    }
    updateTrimUi();
  };

  // --- Timeline & Trim Pointer Drag ---
  let dragMode = null; // 'seek' | 'start' | 'end'
  let dragSeekTimer = null;
  let pendingDragSeekSec = null;

  const clearDragSeekThrottle = () => {
    if (dragSeekTimer) {
      clearTimeout(dragSeekTimer);
      dragSeekTimer = null;
    }
    pendingDragSeekSec = null;
  };

  const renderVisualSeekPreview = (targetSec, dur) => {
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, targetSec) : targetSec);
    const forceHours = dur >= 3600;
    const curStr = U.formatTimecode(clamped, forceHours);
    const durStr = dur > 0 ? U.formatTimecode(dur, forceHours) : '--:--';
    timeReadout.textContent = `${curStr} / ${durStr}`;
    const pct = dur > 0 ? Math.max(0, Math.min(100, (clamped / dur) * 100)) : 0;
    progressEl.style.width = `${pct}%`;
    thumbEl.style.left = `${pct}%`;
    track.setAttribute('aria-valuenow', String(Math.round(pct)));
    track.setAttribute('aria-valuetext', dur > 0 ? `${curStr} / ${durStr}` : curStr);
  };

  const scheduleThrottledSeek = (targetSec) => {
    pendingDragSeekSec = targetSec;
    if (dragSeekTimer) return;
    dragSeekTimer = setTimeout(() => {
      dragSeekTimer = null;
      if (pendingDragSeekSec !== null && !playerDestroyed) {
        const nextSec = pendingDragSeekSec;
        pendingDragSeekSec = null;
        seekTo(nextSec);
      }
    }, 80);
  };

  const finishPointerDrag = () => {
    const flushSec = pendingDragSeekSec;
    const activeDrag = dragMode;
    clearDragSeekThrottle();
    if (activeDrag && flushSec !== null && !playerDestroyed) {
      seekTo(flushSec);
    }
    dragMode = null;
  };

  const secFromPointer = (clientX) => {
    const rect = track.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
    return ratio * getKnownDuration();
  };

  on(handleStart, 'pointerdown', (e) => {
    e.stopPropagation();
    dragMode = 'start';
    timelineWrap.setPointerCapture?.(e.pointerId);
  });
  on(handleEnd, 'pointerdown', (e) => {
    e.stopPropagation();
    dragMode = 'end';
    timelineWrap.setPointerCapture?.(e.pointerId);
  });
  on(timelineWrap, 'pointerdown', (e) => {
    if (getKnownDuration() <= 0) return;
    if (!dragMode) dragMode = 'seek';
    previewingClip = false;
    timelineWrap.setPointerCapture?.(e.pointerId);
    const t = secFromPointer(e.clientX);
    if (dragMode === 'seek') {
      clearDragSeekThrottle();
      seekTo(t);
    }
  });
  on(timelineWrap, 'pointermove', (e) => {
    const dur = getKnownDuration();
    if (dur <= 0) return;
    const rect = track.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
    const t = ratio * dur;
    hoverTooltip.hidden = false;
    hoverTooltip.style.left = `${ratio * 100}%`;
    hoverTooltip.textContent = U.formatTimecode(t, dur >= 3600);

    if (!dragMode) return;
    if (dragMode === 'seek') {
      renderVisualSeekPreview(t, dur);
      scheduleThrottledSeek(t);
    } else if (dragMode === 'start') {
      clipStartSec = Math.max(0, Math.min(t, clipEndSec - 0.5));
      scheduleThrottledSeek(clipStartSec);
      updateTrimUi();
    } else if (dragMode === 'end') {
      clipEndSec = Math.min(dur, Math.max(t, clipStartSec + 0.5));
      scheduleThrottledSeek(clipEndSec);
      updateTrimUi();
    }
  });
  on(timelineWrap, 'pointerup', finishPointerDrag);
  on(timelineWrap, 'pointercancel', finishPointerDrag);
  on(timelineWrap, 'pointerleave', () => {
    if (!dragMode) hoverTooltip.hidden = true;
  });
  on(track, 'keydown', (e) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      seekBy(-Number(state.settings.seekStepSec || 5));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      seekBy(Number(state.settings.seekStepSec || 5));
    }
  });

  // --- Wire UI Control Handlers ---
  on(vid, 'click', togglePlay);
  on(vid, 'dblclick', toggleFullscreen);
  on(playBtn, 'click', togglePlay);
  on(stopBtn, 'click', stopPlayback);
  on(backBtn, 'click', () => seekBy(-Number(state.settings.seekStepSec || 10)));
  on(fwdBtn, 'click', () => seekBy(Number(state.settings.seekStepSec || 10)));
  on(stepSelect, 'change', () => {
    const nextStep = Number(stepSelect.value) || 10;
    state.settings.seekStepSec = nextStep;
    ext.storage.local.set({ seekStepSec: nextStep });
    updateStepButtons();
  });
  const setHlsAudioTrack = (trackIndex) => {
    if (!hlsInstance || !Array.isArray(hlsInstance.audioTracks) || hlsInstance.audioTracks.length <= 1) return;
    const idx = Number(trackIndex);
    if (!Number.isFinite(idx) || idx < 0 || idx >= hlsInstance.audioTracks.length) return;
    hlsInstance.audioTrack = idx;
    playerAudioSelect.value = String(idx);
    if (lbAudioTrack && !lbAudioTrack.hidden && state.lightboxItemId === item.id) {
      lbAudioTrack.value = String(idx);
    }
    const tr = hlsInstance.audioTracks[idx];
    const label = tr?.name || tr?.lang || t('uiPlayerAudioTrackNum', 'Áudio $1', [String(idx + 1)]);
    showToast(t('uiAudioToast', 'Áudio: $1', [label]), 'info');
  };

  const syncHlsAudioTracksUi = () => {
    if (!hlsInstance || !Array.isArray(hlsInstance.audioTracks) || hlsInstance.audioTracks.length <= 1) return;
    const curIdx = hlsInstance.audioTrack >= 0 ? hlsInstance.audioTrack : 0;
    const populateTarget = (sel) => {
      if (!sel) return;
      sel.replaceChildren();
      hlsInstance.audioTracks.forEach((tr, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = `🔊 ${tr.name || tr.lang || t('uiPlayerAudioTrackNum', 'Áudio $1', [String(idx + 1)])}`;
        if (idx === curIdx) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.hidden = false;
    };
    populateTarget(playerAudioSelect);
    if (state.lightboxItemId === item.id) {
      populateTarget(lbAudioTrack);
    }
  };

  on(playerAudioSelect, 'change', () => {
    if (hlsInstance && Array.isArray(hlsInstance.audioTracks) && hlsInstance.audioTracks.length > 1) {
      setHlsAudioTrack(Number(playerAudioSelect.value));
    } else if (Array.isArray(item.audioTracks) && item.audioTracks.length > 1) {
      selectAudioTrackForItem(item, playerAudioSelect.value);
    }
  });

  on(speedBtn, 'click', () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    const rate = speeds[speedIdx];
    vid.playbackRate = rate;
    if (audio) audio.playbackRate = rate;
    speedBtn.textContent = `${rate}×`;
  });
  on(muteBtn, 'click', toggleMute);
  on(volSlider, 'input', () => {
    const raw = parseFloat(volSlider.value);
    const val = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 1;
    audioTarget.volume = val;
    if (val > 0) {
      lastAudibleVolume = val;
      if (audioTarget.muted) audioTarget.muted = false;
    }
    syncMuteUi();
  });
  on(fsBtn, 'click', toggleFullscreen);

  on(trimToggleBtn, 'click', () => {
    trimOpen = !trimOpen;
    trimBar.hidden = !trimOpen;
    trimToggleBtn.classList.toggle('is-active', trimOpen);
    wrap.classList.toggle('is-trim-open', trimOpen);
    if (trimOpen && !trimInitialized) {
      trimInitialized = true;
      const dur = getKnownDuration();
      const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
      clipStartSec = Math.max(0, Math.floor(cur));
      clipEndSec = dur > 0 ? Math.min(dur, clipStartSec + 30) : clipStartSec + 30;
      if (dur > 0 && clipEndSec - clipStartSec < 0.5) {
        clipStartSec = Math.max(0, dur - 10);
        clipEndSec = dur;
      }
    }
    updateTrimUi();
  });

  on(markStartBtn, 'click', markIn);
  on(markEndBtn, 'click', markOut);

  const commitStartInput = () => {
    const parsed = U.parseTimecode(startInput.value);
    const dur = getKnownDuration();
    if (Number.isFinite(parsed) && parsed >= 0) {
      clipStartSec = dur > 0 ? Math.min(parsed, Math.max(0, dur - 0.5)) : parsed;
      if (clipEndSec <= clipStartSec + 0.5) {
        clipEndSec = dur > 0 ? Math.min(dur, clipStartSec + 10) : clipStartSec + 10;
      }
      seekTo(clipStartSec);
    }
    updateTrimUi();
  };
  const commitEndInput = () => {
    const parsed = U.parseTimecode(endInput.value);
    const dur = getKnownDuration();
    if (Number.isFinite(parsed) && parsed > 0) {
      clipEndSec = dur > 0 ? Math.min(parsed, dur) : parsed;
      if (clipEndSec <= clipStartSec + 0.5) {
        clipStartSec = Math.max(0, clipEndSec - 10);
      }
      seekTo(Math.max(0, clipEndSec - 2));
    }
    updateTrimUi();
  };
  on(startInput, 'change', commitStartInput);
  on(startInput, 'blur', commitStartInput);
  on(endInput, 'change', commitEndInput);
  on(endInput, 'blur', commitEndInput);

  on(previewClipBtn, 'click', () => {
    if (clipEndSec - clipStartSec < 0.5) return;
    seekTo(clipStartSec);
    previewingClip = true;
    vid.play().catch(() => {});
  });

  on(resetTrimBtn, 'click', () => {
    previewingClip = false;
    const dur = getKnownDuration();
    clipStartSec = 0;
    clipEndSec = dur > 0 ? dur : 30;
    updateTrimUi();
  });

  on(cutDlBtn, 'click', async () => {
    if (!isTrimmableVideoItem(item)) {
      showToast(t('uiLbTrimAvailableHint', 'Recorte disponível para vídeos MP4, HLS VOD, YouTube e gravações MP4.'), 'info');
      return;
    }
    try {
      const saved = await saveVodVideoClip(item, clipStartSec, clipEndSec, cutDlBtn);
      if (saved?.mode === 'tab-capture-scheduled') {
        const endLabel = U.formatTimecode(clipEndSec, clipEndSec >= 3600);
        showToast(t('uiLbTrimStartedToast', 'Gravando trecho pelo player da aba (para automaticamente em $1).', [endLabel]), 'success');
      } else {
        showToast(t('uiLbTrimDoneToast', 'Trecho salvo em Gravações: $1', [saved.filename]), 'success');
      }
    } catch (err) {
      showToast(String(err?.message || err || t('uiLbTrimCutFail', 'Falha ao recortar trecho.')), 'error');
    }
  });

  // --- Video & Audio Sync Events ---
  const syncAudioAndPlay = () => {
    if (!audio) return;
    if (Math.abs((audio.currentTime || 0) - (vid.currentTime || 0)) > 0.25) {
      try {
        audio.currentTime = vid.currentTime || 0;
      } catch {
        // ignore before metadata
      }
    }
    if (!vid.paused && audio.paused) {
      audio.play().catch(() => {});
    }
  };

  const markLivePlayingIfReady = () => {
    if (!liveMode || firstFrameRendered || playerDestroyed) return;
    if (vid.videoWidth > 0 && vid.videoHeight > 0) {
      firstFrameRendered = true;
      clearWatchdogs();
      vid.removeAttribute('poster');
      livePill.classList.remove('is-connecting');
      livePill.textContent = `● ${t('uiLiveBadge', 'AO VIVO')}`;
      liveStatusEl.hidden = true;
      item.width = vid.videoWidth;
      item.height = vid.videoHeight;
      updateLightboxSpecs(item);
    }
  };

  let appliedInitialStart = false;
  on(vid, 'loadedmetadata', () => {
    if (!appliedInitialStart && startAtSec > 0.25) {
      appliedInitialStart = true;
      try {
        vid.currentTime = startAtSec;
      } catch {
        // ignore
      }
      if (audio) {
        try {
          audio.currentTime = startAtSec;
        } catch {
          // ignore
        }
      }
    }
    if (item?.isSavedRecording) {
      const vw = vid.videoWidth || 0;
      const vh = vid.videoHeight || 0;
      const durMs = Number.isFinite(vid.duration) && vid.duration > 0 ? Math.round(vid.duration * 1000) : 0;
      const changed =
        (vw > 0 && vh > 0 && (!item.width || !item.height)) ||
        (durMs > 0 && !item.durationMs);
      if (changed) {
        if (vw > 0 && vh > 0) {
          item.width = vw;
          item.height = vh;
        }
        if (durMs > 0) item.durationMs = durMs;
        updateLightboxSpecs(item);
        updateRecordingMeta(item.id, {
          width: item.width,
          height: item.height,
          durationMs: item.durationMs,
        }).catch(() => {});
      }
    }
    updateProgressUi();
    updateTrimUi();
  });
  on(vid, 'loadeddata', markLivePlayingIfReady);
  on(vid, 'resize', markLivePlayingIfReady);
  on(vid, 'progress', updateProgressUi);
  on(vid, 'play', () => {
    syncPlayBtn();
    syncAudioAndPlay();
  });
  on(vid, 'playing', () => {
    syncPlayBtn();
    syncAudioAndPlay();
    markLivePlayingIfReady();
  });
  on(vid, 'pause', () => {
    syncPlayBtn();
    if (audio && !audio.paused) audio.pause();
  });
  on(vid, 'waiting', () => {
    if (audio && !audio.paused) audio.pause();
  });
  on(vid, 'seeking', () => {
    if (Number.isFinite(vid.currentTime) && vid.currentTime >= 0) {
      lastKnownPlaybackSec = vid.currentTime;
    }
    if (!audio) return;
    try {
      audio.currentTime = vid.currentTime || 0;
    } catch {
      // ignore
    }
  });
  on(vid, 'seeked', () => {
    if (audio) {
      try {
        audio.currentTime = vid.currentTime || 0;
      } catch {
        // ignore
      }
      if (!vid.paused) audio.play().catch(() => {});
    }
    updateProgressUi();
  });
  on(vid, 'ratechange', () => {
    if (audio) audio.playbackRate = vid.playbackRate || 1;
  });
  on(vid, 'ended', () => {
    previewingClip = false;
    syncPlayBtn();
    if (audio) audio.pause();
  });
  on(vid, 'timeupdate', () => {
    if (Number.isFinite(vid.currentTime) && vid.currentTime >= 0) {
      lastKnownPlaybackSec = vid.currentTime;
    }
    updateProgressUi();
    markLivePlayingIfReady();
    if (previewingClip && vid.currentTime >= clipEndSec) {
      previewingClip = false;
      vid.pause();
      if (audio) audio.pause();
      return;
    }
    if (audio && !vid.paused) {
      const diff = Math.abs((audio.currentTime || 0) - (vid.currentTime || 0));
      if (diff > 0.35) {
        try {
          audio.currentTime = vid.currentTime || 0;
        } catch {
          // ignore
        }
      }
    }
  });

  if (audio) {
    on(audio, 'error', () => {
      showToast(t('uiPlayerAudioTempFail', 'Faixa de áudio temporariamente indisponível para prévia.'), 'error');
    });
  }

  const triggerStreamReloadOverlay = (customMsg = '') => {
    if (!lightbox.hidden && state.lightboxItemId === item.id) {
      const resumeAtSec =
        Number.isFinite(vid.currentTime) && vid.currentTime > 0 ? vid.currentTime : lastKnownPlaybackSec;
      cleanupLightboxMedia();
      if (liveMode && mode === 'hls' && item.isPrimaryVideo && effectiveTabId) {
        mountCustomVideoPlayer(item, { mode: 'tab-mse-live', isLive: true }, deps);
        return;
      }
      if (liveMode && mode === 'tab-mse-live') {
        const isThisRec = isRecordingMatchingItem(state.recording, item);
        renderPosterWithOverlay(
          item,
          isThisRec ? t('uiPlayerStopSaveLive', '■ Parar e salvar gravação') : t('uiPlayerRecordLive', '● Gravar transmissão ao vivo'),
          true,
          () => {
            if (isRecordingMatchingItem(state.recording, item)) {
              stopRecordingStream();
            } else {
              startRecordingStream(item);
            }
          },
          t('uiPlayerLiveTabHint', 'Transmissão reproduzindo na aba — grava na qualidade original com áudio')
        );
        return;
      }
      if (liveMode && item.hlsUrl) {
        renderPosterWithOverlay(item, customMsg || t('uiPlayerReconnectInterrupted', 'Conexão interrompida — reconectar'), true, () => {
          reconnectLiveLightbox(item);
        });
      } else if (isYouTubeVodItem(item)) {
        renderPosterWithOverlay(
          item,
          customMsg || t('uiPlayerRetryPlayback', 'Falha ao reproduzir vídeo — clique para tentar novamente'),
          true,
          () => {
            state.ytVodCacheById.delete(item.id);
            renderLightboxMedia(item, {
              forceRefresh: true,
              startAtSec: resumeAtSec,
            });
          }
        );
      } else if (mode !== 'direct') {
        renderPosterWithOverlay(item, customMsg || t('uiPlayerStreamErr', 'Erro ao reproduzir stream'), false);
      } else {
        renderPosterWithOverlay(item, t('uiPlayerLoadVideoErr', 'Erro ao carregar vídeo'), false);
      }
    }
  };

  if (hlsInstance) {
    let recoverAttempts = 0;
    const maxRecoverAttempts = liveMode ? 2 : 1;
    hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, (_ev, data) => {
      updateProgressUi();
      updateTrimUi();
      syncHlsAudioTracksUi();
      if (
        liveMode &&
        Array.isArray(data?.levels) &&
        data.levels.length > 0 &&
        data.levels.every((lv) => !lv.videoCodec && !lv.width && lv.audioCodec)
      ) {
        liveStatusEl.textContent = t('uiPlayerAudioOnlyReconnect', 'Playlist apenas de áudio — clique em Reconectar');
      }
      if (autoPlay !== false) {
        vid.play().catch(() => {
          if (!vid.muted) {
            vid.muted = true;
            syncMuteUi();
            vid.play().catch(() => {});
          }
        });
      }
    });
    if (window.Hls.Events.AUDIO_TRACKS_UPDATED) {
      hlsInstance.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, () => {
        syncHlsAudioTracksUi();
      });
    }
    hlsInstance.on(window.Hls.Events.ERROR, (_ev, data) => {
      if (!data) return;
      const errCode = Number(data.response?.code) || 0;
      const errDetails = data.details || '';
      lastHlsError = { details: errDetails, code: errCode, type: data.type || '' };
      console.warn('[iBaixador HLS]', { fatal: Boolean(data.fatal), type: data.type, details: errDetails, code: errCode });

      if (
        liveMode &&
        !fallbackTried &&
        (errDetails === 'manifestLoadError' || errCode === 401 || errCode === 403 || errCode === 404 || errCode === 410)
      ) {
        fallbackTried = true;
        liveStatusEl.textContent = t('uiPlayerFindingStream', 'Buscando stream ativo...');
        Promise.resolve(tryFailoverToLiveSubPlaylists?.())
          .then((ok) => {
            if (!ok && data.fatal && !playerDestroyed) {
              const reason = errCode
                ? t('uiPlayerStreamHttpErr', 'Stream indisponível (HTTP $1) — reconectar', [String(errCode)])
                : errDetails
                  ? t('uiPlayerStreamFail', 'Falha no stream ($1) — reconectar', [errDetails])
                  : '';
              triggerStreamReloadOverlay(reason);
            }
          })
          .catch(() => {
            if (data.fatal && !playerDestroyed) triggerStreamReloadOverlay();
          });
        return;
      }

      if (!data.fatal) {
        if (liveMode && !firstFrameRendered) {
          if (errDetails === 'bufferStalledError' && stallRecoveryCount < 2) {
            stallRecoveryCount++;
            try {
              if (Number.isFinite(hlsInstance?.liveSyncPosition) && hlsInstance.liveSyncPosition > 0) {
                vid.currentTime = hlsInstance.liveSyncPosition;
              } else {
                hlsInstance?.startLoad(-1);
              }
            } catch {
              hlsInstance?.startLoad(-1);
            }
          } else if (
            (errCode === 403 || errCode === 404 || errCode === 410) &&
            /manifest|level|frag/i.test(errDetails)
          ) {
            nonFatalHttpErrors++;
            liveStatusEl.textContent = t('uiPlayerHttpLoadingErr', 'Erro HTTP $1 ao carregar stream...', [String(errCode)]);
            if (nonFatalHttpErrors >= 3) {
              triggerStreamReloadOverlay(t('uiPlayerStreamHttpErr', 'Stream indisponível (HTTP $1) — reconectar', [String(errCode)]));
            }
          }
        }
        return;
      }

      if (recoverAttempts < maxRecoverAttempts) {
        recoverAttempts++;
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
          hlsInstance.recoverMediaError();
          return;
        }
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          hlsInstance.startLoad();
          return;
        }
      }
      const reason = errCode
        ? t('uiPlayerStreamHttpErr', 'Stream indisponível (HTTP $1) — reconectar', [String(errCode)])
        : errDetails
          ? t('uiPlayerStreamFail', 'Falha no stream ($1) — reconectar', [errDetails])
          : '';
      triggerStreamReloadOverlay(reason);
    });
  }

  if (liveMode) {
    watchdogTimer1 = setTimeout(() => {
      if (firstFrameRendered || playerDestroyed) return;
      if (lastHlsError?.code) {
        liveStatusEl.textContent = t('uiPlayerHttpLoadingErr', 'Erro HTTP $1 ao carregar stream...', [String(lastHlsError.code)]);
      } else {
        liveStatusEl.textContent = t('uiPlayerLoadingStream', 'Carregando stream...');
      }
      try {
        hlsInstance?.startLoad(-1);
      } catch {
        // ignore
      }
    }, 7000);
    watchdogTimer2 = setTimeout(() => {
      if (firstFrameRendered || playerDestroyed) return;
      if (vid.readyState >= 2 && vid.videoWidth === 0) {
        liveStatusEl.textContent = t('uiPlayerAudioOnlyReconnect', 'Playlist apenas de áudio — clique em Reconectar');
        return;
      }
      const reason = lastHlsError?.code
        ? t('uiPlayerStreamHttpErr', 'Stream indisponível (HTTP $1) — reconectar', [String(lastHlsError.code)])
        : lastHlsError?.details
          ? t('uiPlayerStreamFail', 'Falha no stream ($1) — reconectar', [lastHlsError.details])
          : t('uiPlayerReconnectInterrupted', 'Conexão interrompida — reconectar');
      triggerStreamReloadOverlay(reason);
    }, 15000);
  }

  on(vid, 'error', () => {
    if (hlsInstance) return; // Handled via Hls.Events.ERROR
    triggerStreamReloadOverlay();
  });

  updateProgressUi();
  updateTrimUi();
  syncPlayBtn();
  syncMuteUi();

  state.activeLightboxVideoCtrl = {
    togglePlay,
    stop: stopPlayback,
    seekBy,
    toggleMute,
    toggleFullscreen,
    markIn,
    markOut,
    isTrimOpen: () => trimOpen,
    getCurrentTime: () => (Number.isFinite(vid.currentTime) ? vid.currentTime : 0),
    isPaused: () => Boolean(vid.paused),
    play: () => vid.play().catch(() => {}),
    setHlsAudioTrack,
    switchAudioTrack: async (nextPreview) => {
      if (dashMseCleanup?.setAudioFormat && nextPreview?.audioFormat) {
        const ok = await dashMseCleanup.setAudioFormat(nextPreview.audioFormat);
        if (ok) {
          if (Number.isFinite(vid.currentTime)) {
            const t = vid.currentTime;
            try {
              vid.currentTime = t;
            } catch {
              // ignore
            }
          }
          return true;
        }
        return false;
      }
      if (audio && nextPreview?.audioUrl && isSafePreviewSrc(nextPreview.audioUrl)) {
        const wasPaused = vid.paused;
        const t = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
        audio.src = nextPreview.audioUrl;
        try {
          audio.currentTime = t;
        } catch {
          // ignore
        }
        if (!wasPaused) audio.play().catch(() => {});
        return true;
      }
      return false;
    },
  };

  state.activeLightboxCleanup = () => {
    playerDestroyed = true;
    clearDragSeekThrottle();
    clearWatchdogs();
    proxyState?.virtualManifests?.clear();
    for (const unsub of listeners) unsub();
    if (dashMseCleanup) {
      try {
        dashMseCleanup();
      } catch {
        // ignore
      }
      dashMseCleanup = null;
    }
    if (tabMsePreviewCleanup) {
      try {
        tabMsePreviewCleanup();
      } catch {
        // ignore
      }
      tabMsePreviewCleanup = null;
    }
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch {
        // ignore
      }
      hlsInstance = null;
    }
    try {
      vid.pause();
      vid.removeAttribute('src');
      vid.load();
    } catch {
      // ignore
    }
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // ignore
      }
    }
  };

  lbMediaHost.appendChild(wrap);
}


