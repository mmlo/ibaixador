(function initIBaixadorDetector() {
  'use strict';

  if (window.__IBX_DETECTOR_INSTALLED__) return;

  const U = globalThis.IBaixadorUtils;
  const ext = globalThis.IBaixadorBrowser?.getExtApi?.();
  const XAdapter = globalThis.IBaixadorXAdapter;
  const YTAdapter = globalThis.IBaixadorYouTubeAdapter;
  const XVAdapter = globalThis.IBaixadorXVideosAdapter;
  const IGAdapter = globalThis.IBaixadorInstagramAdapter;
  const SunoAdapter = globalThis.IBaixadorSunoAdapter;
  const GenericAdapter = globalThis.IBaixadorGenericAdapter;

  if (!U || !ext || !GenericAdapter) return;
  window.__IBX_DETECTOR_INSTALLED__ = true;

  function randomHex(bytesLen = 16) {
    const arr = new Uint8Array(bytesLen);
    crypto.getRandomValues(arr);
    let out = '';
    for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, '0');
    return out;
  }

  const BOOT_INIT_EVT = '__ibx_boot_init__';
  const BOOT_REQ_EVT = '__ibx_boot_req__';
  const BRIDGE_P2C_EVT = `__ibx_p2c_${randomHex(16)}`;
  const BRIDGE_C2P_EVT = `__ibx_c2p_${randomHex(16)}`;
  const BRIDGE_ACK_EVT = `__ibx_ack_${randomHex(16)}`;
  const BRIDGE_TOKEN = randomHex(32);
  let handshakeDone = false;
  let expectedBootNonce = '';

  function makePageEventInit(detailObj) {
    const detailStr = JSON.stringify(detailObj);
    return typeof cloneInto === 'function'
      ? cloneInto({ detail: detailStr }, document.defaultView)
      : { detail: detailStr };
  }

  function disarmBootListeners() {
    expectedBootNonce = '';
    window.removeEventListener(BOOT_REQ_EVT, onBootReq, true);
    window.removeEventListener(BRIDGE_ACK_EVT, onBootAck, true);
  }

  function onBootAck(ev) {
    try {
      if (typeof ev?.detail !== 'string') return;
      const msg = JSON.parse(ev.detail);
      if (!msg || msg.token !== BRIDGE_TOKEN) return;
      ev.stopImmediatePropagation?.();
      handshakeDone = true;
      disarmBootListeners();
    } catch {
      // ignore
    }
  }

  function onBootReq(ev) {
    if (handshakeDone) return;
    try {
      if (typeof ev?.detail !== 'string') return;
      const req = JSON.parse(ev.detail);
      const replyEvent = typeof req?.replyEvent === 'string' ? req.replyEvent : '';
      if (!/^__ibx_r_[0-9a-f]{32}$/.test(replyEvent)) return;
      if (expectedBootNonce && (typeof req?.nonce !== 'string' || req.nonce !== expectedBootNonce)) return;
      ev.stopImmediatePropagation();
      handshakeDone = true;
      disarmBootListeners();
      window.dispatchEvent(
        new CustomEvent(
          replyEvent,
          makePageEventInit({ p2cEvent: BRIDGE_P2C_EVT, c2pEvent: BRIDGE_C2P_EVT, token: BRIDGE_TOKEN })
        )
      );
    } catch {
      // ignore
    }
  }

  function armBootListenerOnce() {
    if (handshakeDone) return;
    disarmBootListeners();
    window.addEventListener(BRIDGE_ACK_EVT, onBootAck, true);
    window.addEventListener(BOOT_REQ_EVT, onBootReq, true);
  }

  let bootDisarmTimer = null;
  function armBootListenerBounded(ms = 800, nonce = '') {
    armBootListenerOnce();
    expectedBootNonce = nonce;
    if (bootDisarmTimer) clearTimeout(bootDisarmTimer);
    bootDisarmTimer = setTimeout(() => {
      bootDisarmTimer = null;
      disarmBootListeners();
    }, ms);
  }

  const isPristineDocumentStart =
    document.readyState === 'loading' && (!document.scripts || document.scripts.length === 0);
  if (isPristineDocumentStart) {
    armBootListenerOnce();
    try {
      window.dispatchEvent(
        new CustomEvent(
          BOOT_INIT_EVT,
          makePageEventInit({
            p2cEvent: BRIDGE_P2C_EVT,
            c2pEvent: BRIDGE_C2P_EVT,
            ackEvent: BRIDGE_ACK_EVT,
            token: BRIDGE_TOKEN,
          })
        )
      );
    } catch {
      // ignore
    }
    if (!handshakeDone) {
      document.addEventListener('DOMContentLoaded', disarmBootListeners, { once: true });
      setTimeout(disarmBootListeners, 0);
    }
  }

  const mediaMap = new Map();
  const dismissedIds = new Set();
  const sunoProtectedIds = new Set();
  let orderCounter = 0;
  let contextKey = U.getContextKey(location.href);
  let notifyTimer = null;
  let mutationTimer = null;
  let routeRescanTimers = [];
  let lastHandledRouteHref = location.href;
  let lastHandledRouteAt = 0;
  let activeTabCapture = null;
  let startingTabCapture = false;
  const mozCaptureByVideo = new WeakMap();
  const mozCaptureCleanups = new Set();
  const MAX_DISMISSED_IDS = 2000;
  function addDismissedId(id) {
    if (!id) return;
    if (dismissedIds.has(id)) dismissedIds.delete(id);
    dismissedIds.add(id);
    while (dismissedIds.size > MAX_DISMISSED_IDS) {
      const oldest = dismissedIds.values().next().value;
      if (oldest === undefined) break;
      dismissedIds.delete(oldest);
    }
  }
  let pageHookRequested = false;
  let pageHookPromise = null;
  let keepAlivePort = null;
  let keepAliveRetryCount = 0;
  let keepAliveRetryTimer = null;
  const MAX_KEEPALIVE_RETRIES = 6;
  let mseCaptureKeepAliveActive = false;
  let mseKeepAliveGen = 0;
  let pendingMseCaptureBytes = 0;
  let pendingMsePreviewBytes = 0;
  let activeMsePreviewId = '';
  let msePreviewMissedAcks = 0;
  const pendingMseStartResolvers = new Map(); // recordingId -> { resolve, timerId }
  const pendingMsePreviewResolvers = new Map(); // previewId -> { resolve, timerId }
  const pendingCapturedBlobResolvers = new Map(); // reqId -> { resolve, timerId }
  const mseBlobUrls = new Set(); // bounded to 64
  const MAX_MSE_BLOB_URLS = 64;

  function addMseBlobUrl(url) {
    if (!url || typeof url !== 'string' || !url.startsWith('blob:')) return;
    if (mseBlobUrls.has(url)) mseBlobUrls.delete(url);
    mseBlobUrls.add(url);
    while (mseBlobUrls.size > MAX_MSE_BLOB_URLS) {
      const oldest = mseBlobUrls.values().next().value;
      if (oldest === undefined) break;
      mseBlobUrls.delete(oldest);
    }
  }

  function requestCapturedBlobFromPageHook(url) {
    return ensureMainPageHookIfNeeded(true).then(() => new Promise((resolve) => {
      const reqId = `blob_${Date.now()}_${randomHex(8)}`;
      const timerId = setTimeout(() => {
        pendingCapturedBlobResolvers.delete(reqId);
        resolve({ ok: false, error: 'Tempo esgotado aguardando áudio capturado.' });
      }, 4000);
      pendingCapturedBlobResolvers.set(reqId, { resolve, timerId });
      sendCommandToPageHook({ cmd: 'READ_CAPTURED_BLOB', reqId, url });
    }));
  }

  function base64ToUint8(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function normalizeFetchedBlob(blob) {
    if (!blob) return { blob, mimeType: '', detectedExt: '' };
    const rawMime = String(blob.type || '').toLowerCase().split(';')[0].trim();
    const isGenericMime = !rawMime || rawMime === 'application/octet-stream' || rawMime === 'binary/octet-stream';
    const isAudioMime = rawMime.startsWith('audio/') || rawMime === 'application/ogg';
    let finalMime = rawMime;
    let detectedExt = '';
    if ((isGenericMime || isAudioMime) && typeof blob.slice === 'function' && typeof U.detectAudioSignature === 'function') {
      try {
        const headBuf = await blob.slice(0, 16).arrayBuffer();
        const sig = U.detectAudioSignature(headBuf, { assumeAudio: isAudioMime });
        if (sig) {
          detectedExt = sig.ext;
          if (isGenericMime || (isAudioMime && rawMime !== sig.mimeType)) {
            finalMime = sig.mimeType;
            return {
              blob: new Blob([blob], { type: finalMime }),
              mimeType: finalMime,
              detectedExt,
            };
          }
        }
      } catch {
        // ignore header sniff error
      }
    }
    if (!detectedExt && isAudioMime) {
      detectedExt = U.getExtensionFromUrlOrMime('', rawMime) || '';
    }
    return { blob, mimeType: finalMime, detectedExt };
  }

  function ensureMainPageHookIfNeeded(force = false) {
    if (handshakeDone) return Promise.resolve(true);
    if (pageHookPromise) return pageHookPromise;
    if (pageHookRequested && !force) return Promise.resolve(true);
    pageHookRequested = true;
    const bootNonce = randomHex(16);
    armBootListenerBounded(1500, bootNonce);
    pageHookPromise = safeSendMessage({
      type: 'ENSURE_MAIN_PAGE_HOOK',
      force: Boolean(force),
      bootNonce,
    })
      .then((res) => Boolean(handshakeDone || res?.ok))
      .catch(() => Boolean(handshakeDone))
      .finally(() => {
        if (bootDisarmTimer) {
          clearTimeout(bootDisarmTimer);
          bootDisarmTimer = null;
        }
        disarmBootListeners();
        pageHookPromise = null;
      });
    return pageHookPromise;
  }

  const bgKeepAliveInboundPorts = new Set();
  ext?.runtime?.onConnect?.addListener?.((port) => {
    if (!port || port.name !== 'ibx-bg-keepalive') return;
    if (ext?.runtime?.id && port.sender?.id && port.sender.id !== ext.runtime.id) {
      try { port.disconnect(); } catch { /* ignore */ }
      return;
    }
    bgKeepAliveInboundPorts.add(port);
    port.onDisconnect.addListener(() => {
      bgKeepAliveInboundPorts.delete(port);
    });
  });

  function syncKeepAlivePort() {
    const needPort = Boolean(activeTabCapture || mseCaptureKeepAliveActive);
    if (needPort && !keepAlivePort) {
      if (keepAliveRetryTimer) {
        clearTimeout(keepAliveRetryTimer);
        keepAliveRetryTimer = null;
      }
      try {
        keepAlivePort = ext.runtime.connect({ name: 'ibx-capture-keepalive' });
        keepAliveRetryCount = 0;
        keepAlivePort.onDisconnect.addListener(() => {
          keepAlivePort = null;
          if (activeTabCapture || mseCaptureKeepAliveActive) {
            if (keepAliveRetryCount < MAX_KEEPALIVE_RETRIES) {
              const delay = Math.min(8000, 250 * (2 ** keepAliveRetryCount));
              keepAliveRetryCount++;
              keepAliveRetryTimer = setTimeout(() => {
                keepAliveRetryTimer = null;
                syncKeepAlivePort();
              }, delay);
            }
          }
        });
      } catch {
        keepAlivePort = null;
        if (keepAliveRetryCount < MAX_KEEPALIVE_RETRIES) {
          const delay = Math.min(8000, 250 * (2 ** keepAliveRetryCount));
          keepAliveRetryCount++;
          keepAliveRetryTimer = setTimeout(() => {
            keepAliveRetryTimer = null;
            syncKeepAlivePort();
          }, delay);
        }
      }
    } else if (!needPort) {
      keepAliveRetryCount = 0;
      if (keepAliveRetryTimer) {
        clearTimeout(keepAliveRetryTimer);
        keepAliveRetryTimer = null;
      }
      if (keepAlivePort) {
        try {
          keepAlivePort.disconnect();
        } catch {
          // ignore
        }
        keepAlivePort = null;
      }
    }
  }

  function sendCommandToPageHook(payload) {
    try {
      window.dispatchEvent(
        new CustomEvent(BRIDGE_C2P_EVT, makePageEventInit({ ...payload, token: BRIDGE_TOKEN }))
      );
    } catch {
      // ignore
    }
  }

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x4000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function findBestCaptureVideoElement() {
    const ytMain = document.querySelector('video.html5-main-video');
    if (ytMain && ytMain.readyState >= 2 && ytMain.videoWidth > 0) {
      return ytMain;
    }
    const allVideos = U.querySelectorAllDeep
      ? U.querySelectorAllDeep(document, 'video')
      : [...document.querySelectorAll('video')];
    const candidates = allVideos.filter(
      (v) => v && v.readyState >= 2 && v.videoWidth > 0
    );
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const aPlaying = !a.paused && !a.ended ? 1 : 0;
      const bPlaying = !b.paused && !b.ended ? 1 : 0;
      if (aPlaying !== bPlaying) return bPlaying - aPlaying;
      const ra = a.getBoundingClientRect?.() || { width: 0, height: 0 };
      const rb = b.getBoundingClientRect?.() || { width: 0, height: 0 };
      const areaA = ra.width * ra.height || a.videoWidth * a.videoHeight || 0;
      const areaB = rb.width * rb.height || b.videoWidth * b.videoHeight || 0;
      return areaB - areaA;
    });
    return candidates[0] || null;
  }

  function pickMediaRecorderMimeType() {
    if (typeof MediaRecorder?.isTypeSupported !== 'function') return '';
    const candidates = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
      'video/mp4',
    ];
    for (const mt of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(mt)) return mt;
      } catch {
        // ignore
      }
    }
    return '';
  }

  function pickAudioRecorderMimeType() {
    if (typeof MediaRecorder?.isTypeSupported !== 'function') return '';
    const candidates = [
      'audio/mp4;codecs=mp4a.40.2',
      'audio/mp4',
      'audio/webm;codecs=opus',
      'audio/ogg;codecs=opus',
      'audio/webm',
    ];
    for (const mt of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(mt)) return mt;
      } catch {
        // ignore
      }
    }
    return '';
  }

  function computeCaptureBitrates(videoEl) {
    const w = Number(videoEl?.videoWidth) || 0;
    const h = Math.max(Number(videoEl?.videoHeight) || 0, Math.round((w * 9) / 16));
    let videoBitsPerSecond = 3_500_000;
    if (h >= 1440) {
      videoBitsPerSecond = 14_000_000;
    } else if (h >= 1080) {
      videoBitsPerSecond = 8_000_000;
    } else if (h >= 720) {
      videoBitsPerSecond = 5_000_000;
    }
    return {
      videoBitsPerSecond,
      audioBitsPerSecond: 192_000,
    };
  }

  function nextOrder() {
    return orderCounter++;
  }

  function safeSendMessage(msg) {
    try {
      if (!ext?.runtime?.id) return Promise.resolve(null);
      return ext.runtime.sendMessage(msg).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  function scheduleBackgroundSync() {
    if (notifyTimer) clearTimeout(notifyTimer);
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      safeSendMessage({
        type: 'CONTENT_MEDIA_UPDATED',
        payload: buildPayload({ compactCaptures: true }),
      });
    }, 300);
  }

  const MAX_MEDIA_ITEMS = 1500;

  function sanitizePublicPageItemUrls(item) {
    if (!item || typeof item !== 'object') return null;
    const hostLow = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const isLiteralLoopback = hostLow === 'localhost' || hostLow === '127.0.0.1' || hostLow === '::1';
    const isAllowedFieldUrl = (val, allowData = false) => {
      if (val === '' || val === null || val === undefined) return true;
      if (typeof val !== 'string') return false;
      const s = val.trim();
      if (!s) return true;
      if (/^https?:\/\//i.test(s)) {
        if (isLiteralLoopback) {
          const parsed = U.safeParseUrl(s);
          if (
            parsed &&
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            parsed.origin === location.origin &&
            !parsed.username &&
            !parsed.password
          ) {
            return true;
          }
        }
        return U.isSafeHttpUrl(s);
      }
      if (s.startsWith('blob:')) {
        if (!location.origin || location.origin === 'null') return false;
        try {
          return new URL(s.slice(5)).origin === location.origin;
        } catch {
          return false;
        }
      }
      if (allowData && s.startsWith('data:')) {
        return typeof U.isSafeMediaDataUrl === 'function'
          ? U.isSafeMediaDataUrl(s)
          : /^data:(?:image\/(?:png|jpe?g|webp|gif|avif|bmp|x-icon)|audio\/(?:mpeg|mp4|aac|ogg|wav|webm|flac)|video\/(?:mp4|webm|ogg));/i.test(s);
      }
      return false;
    };

    if (!item.url || typeof item.url !== 'string' || !item.url.trim() || !isAllowedFieldUrl(item.url, true)) return null;
    let copy = null;
    const ensureCopy = () => {
      if (!copy) copy = { ...item };
      return copy;
    };
    if (!isAllowedFieldUrl(item.previewUrl, true)) ensureCopy().previewUrl = '';
    if (!isAllowedFieldUrl(item.posterUrl, true)) ensureCopy().posterUrl = '';
    if (!isAllowedFieldUrl(item.hlsUrl, false)) ensureCopy().hlsUrl = '';
    if (!isAllowedFieldUrl(item.postUrl, false)) ensureCopy().postUrl = location.href;
    if (Array.isArray(item.variants) && item.variants.some((v) => !isAllowedFieldUrl(v?.url, false))) {
      ensureCopy().variants = item.variants.filter((v) => isAllowedFieldUrl(v?.url, false));
    }
    return copy || item;
  }

  function evictMediaMapIfFull() {
    while (mediaMap.size >= MAX_MEDIA_ITEMS) {
      let evictKey = null;
      for (const [k, v] of mediaMap.entries()) {
        if (!v?.isPrimaryVideo) {
          evictKey = k;
          break;
        }
      }
      if (evictKey === null) {
        evictKey = mediaMap.keys().next().value;
      }
      if (evictKey === undefined || evictKey === null) break;
      mediaMap.delete(evictKey);
    }
  }

  function upsertItems(items) {
    if (!Array.isArray(items) || items.length === 0) return false;
    let changed = false;

    for (const rawItem of items) {
      const item = sanitizePublicPageItemUrls(rawItem);
      if (!item || !item.id || dismissedIds.has(item.id)) continue;
      if (item.kind === 'video' && item.isPrimaryVideo) {
        if (item.id.startsWith('ig:')) {
          for (const existingIg of mediaMap.values()) {
            if (existingIg && existingIg.id !== item.id && existingIg.id.startsWith('ig:') && existingIg.kind === 'video' && existingIg.isPrimaryVideo) {
              existingIg.isPrimaryVideo = false;
              changed = true;
            }
          }
        }
        const prevPrimary = [...mediaMap.values()].find(
          (it) =>
            it &&
            it.id !== item.id &&
            it.kind === 'video' &&
            it.isPrimaryVideo &&
            it.engine !== 'youtube-vod' &&
            item.engine !== 'youtube-vod' &&
            (it.id.startsWith('mse:page:') || item.id.startsWith('mse:page:')) &&
            (it.engine === 'mse' || item.engine === 'mse')
        );
        if (prevPrimary) {
          const canonicalId =
            prevPrimary.id.startsWith('mse:page:') && !item.id.startsWith('mse:page:')
              ? item.id
              : prevPrimary.id;
          if (dismissedIds.has(canonicalId)) continue;
          if (canonicalId !== prevPrimary.id) {
            mediaMap.delete(prevPrimary.id);
          }
          const merged = {
            ...U.mergeMediaItems(prevPrimary, item),
            id: canonicalId,
            orderIndex: prevPrimary.orderIndex ?? item.orderIndex ?? nextOrder(),
          };
          mediaMap.set(canonicalId, merged);
          changed = true;
          continue;
        }
      }
      const existing = mediaMap.get(item.id);
      if (!existing) {
        evictMediaMapIfFull();
        mediaMap.set(item.id, {
          ...item,
          orderIndex: item.orderIndex ?? nextOrder(),
        });
        changed = true;
      } else {
        const merged = U.mergeMediaItems(existing, item);
        if (
          merged.url !== existing.url ||
          merged.needsResolve !== existing.needsResolve ||
          merged.engine !== existing.engine ||
          merged.caption !== existing.caption ||
          merged.durationMs !== existing.durationMs ||
          merged.variants.length !== existing.variants.length ||
          merged.variants[0]?.preset !== existing.variants?.[0]?.preset ||
          merged.isPrimaryVideo !== existing.isPrimaryVideo ||
          merged.isLiveStream !== existing.isLiveStream ||
          merged.hlsKnownVod !== existing.hlsKnownVod ||
          merged.hlsUrl !== existing.hlsUrl ||
          merged.width !== existing.width ||
          merged.height !== existing.height ||
          Boolean(merged.widthEstimated) !== Boolean(existing.widthEstimated) ||
          merged.isAuxiliary !== existing.isAuxiliary ||
          merged.posterUrl !== existing.posterUrl ||
          merged.kind !== existing.kind ||
          merged.ext !== existing.ext ||
          merged.mimeType !== existing.mimeType ||
          merged.filename !== existing.filename ||
          (merged.sizeBytes || 0) !== (existing.sizeBytes || 0) ||
          merged.author !== existing.author ||
          merged.postId !== existing.postId
        ) {
          mediaMap.set(item.id, merged);
          changed = true;
        }
      }
    }

    if (changed) {
      scheduleBackgroundSync();
    }
    return changed;
  }

  function requestPageDataScan() {
    sendCommandToPageHook({ cmd: 'SCAN_PAGE_DATA' });
  }

  function runDomScan() {
    const curCtx = U.getContextKey(location.href);
    if (curCtx !== contextKey) {
      handleRouteChange(location.href);
      return;
    }
    const onX = Boolean(XAdapter && XAdapter.isXHost(location.hostname));
    const onYouTube = Boolean(YTAdapter && YTAdapter.isYouTubeHost(location.hostname));
    const onXVideos = Boolean(XVAdapter && XVAdapter.isXVideosHost(location.hostname));
    const onInstagram = Boolean(IGAdapter && IGAdapter.isInstagramHost(location.hostname));
    const onSuno = Boolean(SunoAdapter && SunoAdapter.isSunoHost(location.hostname));
    const items = onX
      ? XAdapter.scanDom(nextOrder)
      : onYouTube
        ? YTAdapter.scanDom(nextOrder)
        : onXVideos
          ? XVAdapter.scanDom(nextOrder)
          : onInstagram
            ? IGAdapter.scanDom(nextOrder, mediaMap)
            : onSuno
              ? SunoAdapter.scanDom(nextOrder, mediaMap)
              : GenericAdapter.scanDom(nextOrder, { mseBlobUrls });
    if (onX) {
      // Also pick up any external embeds/videos on X via generic video/link checks (never bogus MSE items or X own URLs)
      const genericItems = GenericAdapter.scanDom(nextOrder, {
        skipImages: true,
        skipPerformance: true,
        skipUniversal: true,
        skipMse: true,
      }).filter((it) => {
        if (!it || it.engine === 'mse' || it.needsResolve || it.isAuxiliary || it.kind === 'image') return false;
        if (!it.url || it.url.includes('twimg.com') || it.url.startsWith('blob:')) return false;
        const h = U.safeParseUrl(it.url)?.hostname || '';
        return !U.isXHostname(h);
      });
      if (genericItems.length > 0) {
        items.push(...genericItems);
      }
    }
    upsertItems(items);
  }

  function buildPayload({ compactCaptures = false } = {}) {
    const sorted = [...mediaMap.values()].sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
    const items = compactCaptures
      ? sorted.map((it) => {
          if (
            it &&
            it.source === 'post-capture' &&
            typeof it.url === 'string' &&
            it.url.startsWith('data:image/') &&
            it.url.length > 64 * 1024 &&
            it.previewUrl
          ) {
            return { ...it, url: it.previewUrl, _compactCapture: true };
          }
          return it;
        })
      : sorted;
    return {
      pageUrl: location.href,
      pageTitle: document.title || location.hostname,
      site: location.hostname || 'page',
      contextKey,
      sunoProtectedCount: sunoProtectedIds.size,
      items,
    };
  }

  function handleRouteChange(newUrl) {
    const resolvedUrl = newUrl || location.href;
    const nextCtx = U.getContextKey(resolvedUrl);
    const now = Date.now();
    if (nextCtx === contextKey && resolvedUrl === lastHandledRouteHref && now - lastHandledRouteAt < 250) {
      return;
    }
    lastHandledRouteHref = resolvedUrl;
    lastHandledRouteAt = now;
    if (nextCtx !== contextKey) {
      contextKey = nextCtx;
      if (mutationTimer) {
        clearTimeout(mutationTimer);
        mutationTimer = null;
      }
      if (notifyTimer) {
        clearTimeout(notifyTimer);
        notifyTimer = null;
      }
      if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
        globalThis.__IBX_ROUTE_RESET_PERF_TIME__ = performance.now();
      }
      if (activeTabCapture) {
        const prevCap = activeTabCapture;
        activeTabCapture = null;
        try {
          prevCap.stoppedByUser = true;
          if (typeof prevCap.stopNow === 'function') {
            prevCap.stopNow();
          } else if (prevCap.recorder && prevCap.recorder.state !== 'inactive') {
            prevCap.recorder.stop();
          }
        } catch {
          // ignore
        }
        try {
          prevCap.cleanupListeners?.();
        } catch {
          // ignore
        }
      }
      activeMsePreviewId = '';
      mseCaptureKeepAliveActive = false;
      syncKeepAlivePort();
      for (const entry of [...mozCaptureCleanups]) {
        if (!entry?.videoEl?.isConnected) {
          try { entry.cleanup(); } catch { /* ignore */ }
        }
      }
      mediaMap.clear();
      dismissedIds.clear();
      sunoProtectedIds.clear();
      mseBlobUrls.clear();
      orderCounter = 0;
      safeSendMessage({
        type: 'TAB_CONTEXT_RESET',
        payload: { pageUrl: location.href, contextKey },
      });
    }
    for (const tid of routeRescanTimers) clearTimeout(tid);
    routeRescanTimers = [
      setTimeout(() => {
        requestPageDataScan();
        runDomScan();
      }, 300),
      setTimeout(() => {
        requestPageDataScan();
        runDomScan();
      }, 1200),
    ];
  }

  // Listen for authenticated events from MAIN world page-hook.js
  let mseIpcChain = Promise.resolve();
  window.addEventListener(BRIDGE_P2C_EVT, (ev) => {
    try {
      if (typeof ev?.detail !== 'string') return;
      const msg = JSON.parse(ev.detail);
      if (!msg || msg.token !== BRIDGE_TOKEN || !msg.type) return;
      ev.stopImmediatePropagation();
      if (!handshakeDone) {
        handshakeDone = true;
        disarmBootListeners();
      }

      if (msg.type === 'BRIDGE_READY') {
        return;
      }

      if (msg.type === 'X_MEDIA_BATCH' && Array.isArray(msg.payload)) {
        if (!XAdapter || !XAdapter.isXHost(location.hostname)) return;
        const normalized = [];
        for (const raw of msg.payload.slice(0, 80)) {
          const item = XAdapter.normalizeRawRecord(raw, nextOrder());
          if (item) normalized.push(item);
        }
        upsertItems(normalized);
      } else if (msg.type === 'YT_PLAYER_DATA' && msg.payload && YTAdapter) {
        if (!YTAdapter.isYouTubeHost(location.hostname)) return;
        const items = YTAdapter.buildItemsFromPlayerData(msg.payload, nextOrder);
        upsertItems(items);
      } else if (msg.type === 'IG_MEDIA_BATCH' && Array.isArray(msg.payload) && IGAdapter) {
        if (!IGAdapter.isInstagramHost(location.hostname)) return;
        const routeCtx = IGAdapter.getActiveRouteContext(location.href);
        const normalized = [];
        let changedStems = false;
        for (const raw of msg.payload.slice(0, 80)) {
          const items = IGAdapter.normalizePostRecord(raw, nextOrder, routeCtx);
          for (const it of items) {
            if (it.kind === 'image' && U.extractInstagramImageStem) {
              const stem = U.extractInstagramImageStem(it.url) || U.extractInstagramImageStem(it.previewUrl);
              if (stem) {
                const stemId = `ig:img:stem:${stem}`;
                const stale = mediaMap.get(stemId);
                if (stale) {
                  it.orderIndex = stale.orderIndex ?? it.orderIndex;
                  mediaMap.delete(stemId);
                  changedStems = true;
                }
              }
            } else if (it.kind === 'video') {
              const carouselMatch = String(it.id || '').match(/^ig:video:([^:]+):\d+$/);
              if (carouselMatch) {
                const singleVidId = `ig:video:${carouselMatch[1]}`;
                const staleVid = mediaMap.get(singleVidId);
                if (staleVid) {
                  it.orderIndex = staleVid.orderIndex ?? it.orderIndex;
                  mediaMap.delete(singleVidId);
                  changedStems = true;
                }
              }
            }
            normalized.push(it);
          }
        }
        const upserted = upsertItems(normalized);
        if (changedStems && !upserted) scheduleBackgroundSync();
      } else if (msg.type === 'SUNO_MEDIA_BATCH' && Array.isArray(msg.payload) && SunoAdapter) {
        if (!SunoAdapter.isSunoHost(location.hostname)) return;
        const songRouteMatch = String(location.pathname || '').match(/^\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i);
        const pageSongId = songRouteMatch ? songRouteMatch[1].toLowerCase() : '';
        const normalized = [];
        const prevProtectedSize = sunoProtectedIds.size;
        for (const clip of msg.payload.slice(0, 80)) {
          if (pageSongId && String(clip?.id || '').toLowerCase() !== pageSongId) continue;
          const res = SunoAdapter.normalizeClipRecord(clip, nextOrder);
          if (res.protectedDetected && clip.id && sunoProtectedIds.size < 2000) {
            sunoProtectedIds.add(String(clip.id));
          }
          for (const it of res.items) normalized.push(it);
        }
        const upserted = upsertItems(normalized);
        if (sunoProtectedIds.size !== prevProtectedSize && !upserted) {
          scheduleBackgroundSync();
        }
      } else if (msg.type === 'MSE_BLOB_URL' && typeof msg.payload?.url === 'string') {
        const onDedicated =
          Boolean(XAdapter && XAdapter.isXHost(location.hostname)) ||
          Boolean(YTAdapter && YTAdapter.isYouTubeHost(location.hostname)) ||
          Boolean(IGAdapter && IGAdapter.isInstagramHost(location.hostname)) ||
          Boolean(SunoAdapter && SunoAdapter.isSunoHost(location.hostname));
        if (!onDedicated) {
          addMseBlobUrl(msg.payload.url);
        }
      } else if (msg.type === 'CAPTURED_BLOB_RES' && msg.payload?.reqId) {
        const reqId = String(msg.payload.reqId);
        const pending = pendingCapturedBlobResolvers.get(reqId);
        if (pending) {
          pendingCapturedBlobResolvers.delete(reqId);
          clearTimeout(pending.timerId);
          pending.resolve(msg.payload);
        }
      } else if (msg.type === 'PAGE_AUDIO_MEDIA' && msg.payload?.url) {
        const onDedicated =
          Boolean(XAdapter && XAdapter.isXHost(location.hostname)) ||
          Boolean(YTAdapter && YTAdapter.isYouTubeHost(location.hostname)) ||
          Boolean(IGAdapter && IGAdapter.isInstagramHost(location.hostname)) ||
          Boolean(SunoAdapter && SunoAdapter.isSunoHost(location.hostname));
        if (onDedicated) return;
        const p = msg.payload;
        const rawUrl = String(p.url || '').trim();
        if (!rawUrl) return;
        const isBlob = rawUrl.startsWith('blob:');
        const isData = rawUrl.startsWith('data:');
        if (isBlob) {
          if (mseBlobUrls.has(rawUrl)) return;
          try {
            if (!location.origin || new URL(rawUrl.slice(5)).origin !== location.origin) return;
          } catch {
            return;
          }
        } else if (isData) {
          if (!rawUrl.toLowerCase().startsWith('data:audio/') || rawUrl.length < 256 || !U.isSafeMediaDataUrl?.(rawUrl)) return;
        } else {
          if (!U.isSafeHttpUrl(rawUrl) || U.isIgnoredMediaUrl(rawUrl)) return;
        }
        const mimeType = typeof p.mimeType === 'string' ? p.mimeType.toLowerCase().split(';')[0].trim().slice(0, 80) : '';
        const sizeBytes = Math.max(0, Number(p.sizeBytes) || 0);
        const durMs = Math.max(0, Number(p.durationMs) || 0);
        let matchedAudioEl = null;
        try {
          const domAudios = U.querySelectorAllDeep ? U.querySelectorAllDeep(document, 'audio') : document.querySelectorAll('audio');
          for (const aEl of domAudios) {
            const aSrc = aEl.currentSrc || aEl.src || aEl.getAttribute?.('src') || '';
            if (aSrc === rawUrl) {
              matchedAudioEl = aEl;
              break;
            }
          }
        } catch {
          // ignore
        }
        const ogPosterRaw = document.querySelector?.('meta[property="og:image"]')?.getAttribute('content') || '';
        const ogPosterParsed = ogPosterRaw ? U.safeParseUrl(ogPosterRaw, location.href) : null;
        const validOgPoster = ogPosterParsed && !U.isIgnoredMediaUrl(ogPosterParsed.href) ? ogPosterParsed.href : '';
        const ctxMeta = typeof GenericAdapter.extractAudioContextMeta === 'function'
          ? GenericAdapter.extractAudioContextMeta(matchedAudioEl, rawUrl, mimeType, location.href, location.hostname, validOgPoster)
          : {
              caption: typeof p.title === 'string' ? p.title.trim() : '',
              author: '',
              posterUrl: validOgPoster,
              ext: U.getExtensionFromUrlOrMime(rawUrl, mimeType) || 'mp3',
              filename: U.sanitizeFilename(`audio_${Date.now()}.${U.getExtensionFromUrlOrMime(rawUrl, mimeType) || 'mp3'}`, U.getExtensionFromUrlOrMime(rawUrl, mimeType) || 'mp3'),
            };
        const ext = U.getExtensionFromUrlOrMime(rawUrl, mimeType) || ctxMeta.ext || 'mp3';
        const caption = (typeof p.title === 'string' && p.title.trim()) ? p.title.trim().slice(0, 200) : ctxMeta.caption;
        const filename = (isBlob || isData)
          ? U.sanitizeFilename(`${U.sanitizeSegment(caption, 64) || `audio_${Date.now()}`}.${ext}`, ext)
          : ctxMeta.filename;
        const id = isData ? rawUrl.slice(0, 128) : U.normalizeUrlKey(rawUrl);
        upsertItems([
          {
            id,
            kind: 'audio',
            url: rawUrl,
            previewUrl: ctxMeta.posterUrl,
            posterUrl: ctxMeta.posterUrl,
            hlsUrl: '',
            mimeType,
            ext,
            sizeBytes,
            width: 0,
            height: 0,
            durationMs: durMs,
            variants: isData ? [] : [{ url: rawUrl, label: ext.toUpperCase(), mimeType }],
            source: typeof p.source === 'string' ? p.source.slice(0, 40) : 'audio-hook',
            site: location.hostname || 'page',
            author: ctxMeta.author || '',
            authorName: ctxMeta.author || '',
            postId: '',
            postUrl: location.href,
            caption,
            filename,
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: nextOrder(),
            discoveredAt: Date.now(),
          },
        ]);
      } else if (msg.type === 'PAGE_MEDIA_URL' && msg.payload?.url) {
        const url = msg.payload.url;
        if (!U.isSafeHttpUrl(url) || U.isIgnoredMediaUrl(url)) return;
        const kind = U.classifyMediaUrl(url, { mimeType: msg.payload.contentType });
        if (!kind) return;
        const isHls = url.includes('.m3u8') || (msg.payload.contentType || '').toLowerCase().includes('mpegurl');
        const ext = U.getExtensionFromUrlOrMime(url, msg.payload.contentType) || (isHls ? 'm3u8' : kind === 'video' ? 'mp4' : kind === 'gif' ? 'gif' : 'jpg');
        const id = U.normalizeUrlKey(url);
        upsertItems([
          {
            id,
            kind,
            url,
            previewUrl: isHls ? '' : url,
            posterUrl: '',
            hlsUrl: isHls ? url : '',
            mimeType: msg.payload.contentType || '',
            ext,
            width: 0,
            height: 0,
            durationMs: 0,
            variants: isHls ? [] : [{ url, label: ext.toUpperCase(), mimeType: msg.payload.contentType || '' }],
            source: 'network-hook',
            site: location.hostname,
            author: '',
            authorName: '',
            postId: '',
            postUrl: location.href,
            caption: '',
            filename: U.sanitizeFilename(`media_${Date.now()}.${ext}`, ext),
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: nextOrder(),
            discoveredAt: Date.now(),
          },
        ]);
      } else if (msg.type === 'MSE_STREAM_ACTIVE' && msg.payload) {
        const rawP = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
        const p = {
          width: Math.max(0, Math.min(16384, Number(rawP.width) || 0)),
          height: Math.max(0, Math.min(16384, Number(rawP.height) || 0)),
          durationMs: Math.max(0, Number(rawP.durationMs) || 0),
          posterUrl: typeof rawP.posterUrl === 'string' ? rawP.posterUrl.slice(0, 2048) : '',
          isLive: Boolean(rawP.isLive),
          segmentHosts: Array.isArray(rawP.segmentHosts)
            ? rawP.segmentHosts.filter((h) => typeof h === 'string' && h.length <= 253).slice(0, 16)
            : [],
          segmentPrefixes: Array.isArray(rawP.segmentPrefixes)
            ? rawP.segmentPrefixes.filter((s) => typeof s === 'string' && s.length <= 1024).slice(0, 24)
            : [],
        };
        const onDedicated =
          Boolean(XAdapter && XAdapter.isXHost(location.hostname)) ||
          Boolean(YTAdapter && YTAdapter.isYouTubeHost(location.hostname)) ||
          Boolean(IGAdapter && IGAdapter.isInstagramHost(location.hostname)) ||
          Boolean(SunoAdapter && SunoAdapter.isSunoHost(location.hostname));
        const onXv = Boolean(XVAdapter && XVAdapter.isXVideosHost(location.hostname));

        if (!onDedicated) {
          safeSendMessage({ type: 'MSE_STREAM_META', payload: p });
          const existingPrimary = [...mediaMap.values()].find((it) => it && it.kind === 'video' && it.isPrimaryVideo);
          if (existingPrimary) {
            let updated = false;
            const next = { ...existingPrimary };
            const pw = Number(p.width) || 0;
            const ph = Number(p.height) || 0;
            if (pw > 0 && ph > 0) {
              const curArea = (Number(next.width) || 0) * (Number(next.height) || 0);
              if (next.widthEstimated || curArea <= 0 || pw * ph >= curArea || (next.height === ph && next.width !== pw)) {
                if (next.width !== pw || next.height !== ph || next.widthEstimated) {
                  next.width = pw;
                  next.height = ph;
                  next.widthEstimated = false;
                  updated = true;
                }
              }
            }
            if (!next.durationMs && p.durationMs > 0) {
              next.durationMs = p.durationMs;
              updated = true;
            }
            if (!next.posterUrl && p.posterUrl && U.isSafeHttpUrl(p.posterUrl) && !U.isIgnoredMediaUrl(p.posterUrl)) {
              next.posterUrl = p.posterUrl;
              if (!next.previewUrl) next.previewUrl = p.posterUrl;
              updated = true;
            }
            if (p.isLive && !next.hlsKnownVod && !next.durationMs && !next.isLiveStream) {
              next.isLiveStream = true;
              updated = true;
            }
            if (updated) {
              mediaMap.set(existingPrimary.id, next);
              scheduleBackgroundSync();
            }
          } else if (!onXv) {
            const pageUrl = location.href;
            const ogImage = document.querySelector?.('meta[property="og:image"]')?.getAttribute('content') || '';
            const safeOgImage = ogImage ? (U.safeParseUrl(ogImage, pageUrl)?.href || '') : '';
            const bestPoster =
              (p.posterUrl && U.isSafeHttpUrl(p.posterUrl) && !U.isIgnoredMediaUrl(p.posterUrl) ? p.posterUrl : '') ||
              (safeOgImage && U.isSafeHttpUrl(safeOgImage) && !U.isIgnoredMediaUrl(safeOgImage) ? safeOgImage : '');
            const titleText =
              document.querySelector?.('h1')?.textContent?.trim() ||
              document.querySelector?.('meta[property="og:title"]')?.getAttribute('content')?.trim() ||
              document.title ||
              location.hostname ||
              'video';
            const cleanStem = U.sanitizeSegment(titleText, 56) || 'video';
            upsertItems([
              {
                id: `mse:page:${U.normalizeUrlKey(pageUrl)}`,
                kind: 'video',
                engine: 'mse',
                isPrimaryVideo: true,
                isLiveStream: Boolean(p.isLive),
                url: pageUrl,
                previewUrl: bestPoster,
                posterUrl: bestPoster,
                hlsUrl: '',
                mimeType: 'video/mp4',
                ext: 'mp4',
                width: Number(p.width) || 0,
                height: Number(p.height) || 0,
                durationMs: Number(p.durationMs) || 0,
                variants: [],
                source: 'mse-hook',
                site: location.hostname || 'page',
                author: '',
                authorName: '',
                postId: '',
                postUrl: pageUrl,
                caption: titleText,
                filename: U.sanitizeFilename(`${cleanStem}.mp4`, 'mp4'),
                needsResolve: false,
                isAuxiliary: false,
                orderIndex: nextOrder(),
                discoveredAt: Date.now(),
              },
            ]);
          }
        }
      } else if (msg.type === 'GENERIC_PLAYER_DATA' && msg.payload) {
        const p = msg.payload;
        const onDedicated =
          Boolean(XAdapter && XAdapter.isXHost(location.hostname)) ||
          Boolean(YTAdapter && YTAdapter.isYouTubeHost(location.hostname)) ||
          Boolean(IGAdapter && IGAdapter.isInstagramHost(location.hostname)) ||
          Boolean(SunoAdapter && SunoAdapter.isSunoHost(location.hostname)) ||
          Boolean(XVAdapter && XVAdapter.isXVideosHost(location.hostname));

        if (!onDedicated && (p.hlsUrl || (Array.isArray(p.sources) && p.sources.length > 0))) {
          const pageUrl = location.href;
          const isExplicitStreamBlocked = (u) =>
            /\.(?:m4s|ts)(?:[?#]|$)|\/seg-|chunk_|doppio(?:cdn|streams)\./i.test(String(u || ''));
          const validHls = typeof p.hlsUrl === 'string' && p.hlsUrl.length <= 4096 && U.isSafeHttpUrl(p.hlsUrl) && !isExplicitStreamBlocked(p.hlsUrl) ? p.hlsUrl : '';
          const directVariants = [];
          const seenKeys = new Set();
          for (const s of (Array.isArray(p.sources) ? p.sources : []).slice(0, 32)) {
            if (!s?.url || typeof s.url !== 'string' || s.url.length > 4096 || !U.isSafeHttpUrl(s.url) || isExplicitStreamBlocked(s.url) || s.url.includes('.m3u8')) continue;
            const k = U.normalizeUrlKey(s.url);
            if (seenKeys.has(k)) continue;
            seenKeys.add(k);
            const extS = U.getExtensionFromUrlOrMime(s.url, s.mimeType) || 'mp4';
            const rawLbl = typeof s.label === 'string' ? s.label.slice(0, 64) : '';
            const hS = (rawLbl ? U.parseQualityBadgeHeight(rawLbl) : 0) || (U.parseDimensionsFromUrl ? U.parseDimensionsFromUrl(s.url).height : 0);
            directVariants.push({
              url: s.url,
              label: rawLbl || (hS ? `${hS}p ${extS.toUpperCase()}` : extS.toUpperCase()),
              width: hS ? Math.round((hS * 16) / 9) : 0,
              height: hS || 0,
              ext: extS,
              mimeType: typeof s.mimeType === 'string' ? s.mimeType.slice(0, 64) : (extS === 'webm' ? 'video/webm' : 'video/mp4'),
            });
          }
          directVariants.sort((a, b) => (b.height || 0) - (a.height || 0));

          if (validHls || directVariants.length > 0) {
            const existingPrimary = [...mediaMap.values()].find((it) => it && it.kind === 'video' && it.isPrimaryVideo);
            const ogImage = document.querySelector?.('meta[property="og:image"]')?.getAttribute('content') || '';
            const safeOgImage = ogImage ? (U.safeParseUrl(ogImage, location.href)?.href || '') : '';
            const bestPoster =
              (typeof p.posterUrl === 'string' && U.isSafeHttpUrl(p.posterUrl) && !U.isIgnoredMediaUrl(p.posterUrl) ? p.posterUrl.slice(0, 2048) : '') ||
              (safeOgImage && U.isSafeHttpUrl(safeOgImage) && !U.isIgnoredMediaUrl(safeOgImage) ? safeOgImage : '');
            const titleText = String(
              (typeof p.title === 'string' ? p.title : '') ||
              document.querySelector?.('h1')?.textContent?.trim() ||
              document.querySelector?.('meta[property="og:title"]')?.getAttribute('content')?.trim() ||
              document.title ||
              location.hostname ||
              'video'
            ).slice(0, 300);
            const cleanStem = U.sanitizeSegment(titleText, 56) || 'video';
            const targetId = existingPrimary ? existingPrimary.id : `mse:page:${U.normalizeUrlKey(pageUrl)}`;
            upsertItems([
              {
                id: targetId,
                kind: 'video',
                engine: 'mse',
                isPrimaryVideo: true,
                isLiveStream: Boolean(p.isLive),
                url: pageUrl,
                previewUrl: bestPoster,
                posterUrl: bestPoster,
                hlsUrl: validHls,
                mimeType: directVariants[0]?.mimeType || 'video/mp4',
                ext: directVariants[0]?.ext || 'mp4',
                width: directVariants[0]?.width || 0,
                height: directVariants[0]?.height || 0,
                durationMs: Number(p.durationMs) || 0,
                variants: p.isLive ? [] : directVariants,
                source: 'player-hook',
                site: location.hostname || 'page',
                author: '',
                authorName: '',
                postId: '',
                postUrl: pageUrl,
                caption: titleText,
                filename: U.sanitizeFilename(`${cleanStem}.mp4`, 'mp4'),
                needsResolve: false,
                isAuxiliary: false,
                orderIndex: existingPrimary?.orderIndex ?? nextOrder(),
                discoveredAt: Date.now(),
              },
            ]);
          }
        }
      } else if (msg.type === 'ROUTE_CHANGE') {
        handleRouteChange(location.href);
      } else if (msg.type === 'MSE_CAPTURE_START_RES') {
        const recId = msg.payload?.recordingId || '';
        if (msg.payload?.ok) {
          mseKeepAliveGen++;
          mseCaptureKeepAliveActive = true;
          syncKeepAlivePort();
        }
        const pending = pendingMseStartResolvers.get(recId);
        if (pending) {
          pendingMseStartResolvers.delete(recId);
          clearTimeout(pending.timerId);
          pending.resolve(msg.payload || { ok: false, fallbackToTabCapture: true });
        }
      } else if (msg.type === 'MSE_CAPTURE_CHUNK') {
        if (!mseCaptureKeepAliveActive && pendingMseStartResolvers.size === 0) return;
        const p = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
        const b64 = typeof p.base64 === 'string' ? p.base64 : '';
        if (!b64 || b64.length > 16 * 1024 * 1024) return;
        if (pendingMseCaptureBytes + b64.length > 32 * 1024 * 1024) {
          mseCaptureKeepAliveActive = false;
          syncKeepAlivePort();
          sendCommandToPageHook({ cmd: 'STOP_MSE_CAPTURE', recordingId: String(p.recordingId || '') });
          safeSendMessage({
            type: 'MSE_CAPTURE_ERROR',
            recordingId: String(p.recordingId || ''),
            error: 'Fila de captura MSE excedeu o limite de memória.',
          });
          return;
        }
        pendingMseCaptureBytes += b64.length;
        const payloadMsg = {
          type: 'MSE_CAPTURE_CHUNK',
          recordingId: String(p.recordingId || ''),
          track: p.track === 'audio' ? 'audio' : 'video',
          seq: Number(p.seq) || 0,
          base64: b64,
          byteLength: Number(p.byteLength) || 0,
          durationSec: Number(p.durationSec) || 0,
          hasAudio: Boolean(p.hasAudio),
        };
        mseIpcChain = mseIpcChain
          .then(async () => {
            const res = await safeSendMessage(payloadMsg);
            if (!res?.ok) {
              mseCaptureKeepAliveActive = false;
              syncKeepAlivePort();
              sendCommandToPageHook({ cmd: 'STOP_MSE_CAPTURE', recordingId: payloadMsg.recordingId });
            }
          })
          .catch(() => {})
          .finally(() => {
            pendingMseCaptureBytes = Math.max(0, pendingMseCaptureBytes - b64.length);
          });
      } else if (msg.type === 'MSE_CAPTURE_DONE') {
        const p = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
        const gen = mseKeepAliveGen;
        const doneMsg = {
          type: 'MSE_CAPTURE_DONE',
          recordingId: String(p.recordingId || ''),
          durationSec: Number(p.durationSec) || 0,
          hasAudio: Boolean(p.hasAudio),
        };
        mseIpcChain = mseIpcChain
          .then(() => safeSendMessage(doneMsg))
          .catch(() => {})
          .finally(() => {
            if (gen === mseKeepAliveGen) {
              mseCaptureKeepAliveActive = false;
              syncKeepAlivePort();
            }
          });
      } else if (msg.type === 'MSE_CAPTURE_ERROR') {
        const p = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
        const gen = mseKeepAliveGen;
        const errMsg = {
          type: 'MSE_CAPTURE_ERROR',
          recordingId: String(p.recordingId || ''),
          error: String(p.error || 'Erro na captura MSE.'),
        };
        mseIpcChain = mseIpcChain
          .then(() => safeSendMessage(errMsg))
          .catch(() => {})
          .finally(() => {
            if (gen === mseKeepAliveGen) {
              mseCaptureKeepAliveActive = false;
              syncKeepAlivePort();
            }
          });
      } else if (msg.type === 'MSE_PREVIEW_START_RES') {
        const previewId = msg.payload?.previewId || '';
        if (msg.payload?.ok && previewId) {
          activeMsePreviewId = String(previewId);
        }
        const pending = pendingMsePreviewResolvers.get(previewId);
        if (pending) {
          pendingMsePreviewResolvers.delete(previewId);
          clearTimeout(pending.timerId);
          pending.resolve(msg.payload || { ok: false });
        }
      } else if (msg.type === 'MSE_PREVIEW_CHUNK') {
        const p = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
        const chunkPreviewId = String(p.previewId || '');
        if (!activeMsePreviewId || chunkPreviewId !== activeMsePreviewId) return;
        const b64 = typeof p.base64 === 'string' ? p.base64 : '';
        if (!b64 || b64.length > 8 * 1024 * 1024) return;
        if (pendingMsePreviewBytes + b64.length > 8 * 1024 * 1024) return;
        pendingMsePreviewBytes += b64.length;
        safeSendMessage({
          type: 'MSE_PREVIEW_CHUNK',
          previewId: chunkPreviewId,
          track: p.track === 'audio' ? 'audio' : 'video',
          seq: Number(p.seq) || 0,
          base64: b64,
        })
          .then((ack) => {
            if (activeMsePreviewId !== chunkPreviewId) return;
            if (ack?.ok) {
              msePreviewMissedAcks = 0;
            } else {
              msePreviewMissedAcks++;
              if (msePreviewMissedAcks >= 3) {
                activeMsePreviewId = '';
                msePreviewMissedAcks = 0;
                sendCommandToPageHook({ cmd: 'STOP_MSE_PREVIEW', previewId: chunkPreviewId });
              }
            }
          })
          .finally(() => {
            pendingMsePreviewBytes = Math.max(0, pendingMsePreviewBytes - b64.length);
          });
      } else if (msg.type === 'MSE_PREVIEW_ENDED') {
        const p = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
        if (String(p.previewId || '') === activeMsePreviewId) {
          activeMsePreviewId = '';
          msePreviewMissedAcks = 0;
        }
        safeSendMessage({
          type: 'MSE_PREVIEW_ENDED',
          previewId: String(p.previewId || ''),
        });
      }
    } catch {
      // Ignore malformed custom event payloads
    }
  }, true);

  // MutationObserver for infinite scroll & dynamic DOM updates
  function startObserver() {
    if (!document.body) return;
    const observer = new MutationObserver((records) => {
      if (document.hidden) return;
      let hasElementChange = false;
      for (const m of records) {
        if (m.type !== 'childList') continue;
        for (const n of m.addedNodes) {
          if (n && n.nodeType === 1) {
            hasElementChange = true;
            break;
          }
        }
        if (hasElementChange) break;
      }
      if (!hasElementChange || mutationTimer) return;
      mutationTimer = setTimeout(() => {
        mutationTimer = null;
        if (!document.hidden) runDomScan();
      }, 450);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        runDomScan();
      }
    });
  }

  function initDomReady() {
    const staleLauncher = document.getElementById('ibaixador-launcher-host');
    if (staleLauncher) staleLauncher.remove();

    window.addEventListener('popstate', () => handleRouteChange(location.href));
    startObserver();
    ensureMainPageHookIfNeeded(false);
    requestPageDataScan();
    runDomScan();
    setTimeout(() => {
      ensureMainPageHookIfNeeded(false);
      requestPageDataScan();
      runDomScan();
    }, 900);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDomReady, { once: true });
  } else {
    initDomReady();
  }

  globalThis.__IBX_ADD_CAPTURED_POST__ = function addCapturedPost(captureRecord) {
    if (!captureRecord || !captureRecord.id || !captureRecord.pngDataUrl) return;
    dismissedIds.delete(captureRecord.id);
    const prev = mediaMap.get(captureRecord.id);
    if (!prev) evictMediaMapIfFull();
    mediaMap.set(captureRecord.id, {
      id: captureRecord.id,
      kind: 'image',
      url: captureRecord.pngDataUrl,
      previewUrl: captureRecord.thumbDataUrl || captureRecord.pngDataUrl,
      posterUrl: '',
      hlsUrl: '',
      mimeType: 'image/png',
      ext: 'png',
      width: captureRecord.width || 0,
      height: captureRecord.height || 0,
      durationMs: 0,
      variants: [],
      source: 'post-capture',
      site: 'x.com',
      author: captureRecord.author || '',
      authorName: captureRecord.authorName || '',
      postId: captureRecord.postId || '',
      postUrl: captureRecord.postUrl || location.href,
      caption: captureRecord.caption || '',
      filename: captureRecord.filename || `post_${Date.now()}.png`,
      needsResolve: false,
      isAuxiliary: false,
      orderIndex: prev?.orderIndex ?? nextOrder(),
      discoveredAt: Date.now(),
    });
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = null;
    }
    const compactPayload = buildPayload({ compactCaptures: true });
    const fullCapturedItem = mediaMap.get(captureRecord.id);
    if (fullCapturedItem && Array.isArray(compactPayload.items)) {
      const idx = compactPayload.items.findIndex((it) => it && it.id === captureRecord.id);
      if (idx >= 0) compactPayload.items[idx] = fullCapturedItem;
    }
    safeSendMessage({
      type: 'CONTENT_MEDIA_UPDATED',
      payload: compactPayload,
    });
  };

  // Message handling with service worker & UI
  ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (ext.runtime?.id && sender?.id !== ext.runtime.id) return false;

    if (msg.type === 'PING') {
      sendResponse({ ok: true, hasMainHook: handshakeDone });
      return false;
    }

    if (msg.type === 'ENSURE_MAIN_HOOK_BRIDGE') {
      ensureMainPageHookIfNeeded(true)
        .then((ok) => sendResponse({ ok: Boolean(ok || handshakeDone), hasMainHook: handshakeDone }))
        .catch(() => sendResponse({ ok: false, hasMainHook: handshakeDone }));
      return true;
    }

    if (msg.type === 'GET_MEDIA') {
      ensureMainPageHookIfNeeded(false);
      requestPageDataScan();
      runDomScan();
      setTimeout(() => {
        runDomScan();
        sendResponse(buildPayload());
      }, 150);
      return true;
    }

    if (msg.type === 'RESCAN_MEDIA') {
      dismissedIds.clear();
      ensureMainPageHookIfNeeded(false);
      requestPageDataScan();
      runDomScan();
      setTimeout(() => {
        runDomScan();
        sendResponse(buildPayload());
      }, 220);
      return true;
    }

    if (msg.type === 'NUDGE_SCAN') {
      requestPageDataScan();
      runDomScan();
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'REMOVE_MEDIA_ITEMS') {
      const ids = Array.isArray(msg.ids) ? msg.ids : [];
      for (const id of ids) {
        mediaMap.delete(id);
        addDismissedId(id);
      }
      sendResponse(buildPayload());
      return false;
    }

    if (msg.type === 'CLEAR_MEDIA') {
      mediaMap.clear();
      dismissedIds.clear();
      orderCounter = 0;
      requestPageDataScan();
      runDomScan();
      setTimeout(() => {
        runDomScan();
        sendResponse(buildPayload());
      }, 150);
      return true;
    }

    if (msg.type === 'SET_X_CAPTURE_BUTTON') {
      globalThis.IBaixadorXCapture?.setButtonEnabled?.(Boolean(msg.visible));
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'CAPTURE_X_POST') {
      const capturer = globalThis.IBaixadorXCapture;
      if (!capturer || typeof capturer.capturePostById !== 'function') {
        sendResponse({ ok: false, error: 'Captura de post disponível apenas em páginas do X.com.' });
        return false;
      }
      capturer
        .capturePostById(msg.postId || '', Boolean(msg.strictPostMatch))
        .then((capture) => sendResponse({ ok: true, capture }))
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }

    if (msg.type === 'TAB_FETCH_RESOURCE') {
      const targetUrl = String(msg.url || '');
      if (!U.isSafeHttpUrl(targetUrl)) {
        sendResponse({ ok: false, status: 0, url: targetUrl, error: 'URL inválida ou não permitida.' });
        return false;
      }
      const timeoutMs = Math.min(Math.max(Number(msg.timeoutMs) || 15000, 3000), 30000);
      const wantBinary = msg.responseType === 'arraybuffer';
      const headers = {};
      if (msg.range) headers.Range = String(msg.range);
      const pageFetch = window.fetch.bind(window);
      const uint8ToBase64 = (bytes) => {
        let binary = '';
        const chunk = 0x4000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
      };

      (async () => {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          let res = await pageFetch(targetUrl, {
            method: 'GET',
            mode: 'cors',
            credentials: 'same-origin',
            cache: 'no-store',
            headers,
            signal: ctrl.signal,
          });
          const acao = (res.headers?.get?.('access-control-allow-origin') || '').trim();
          let isGoogleVideo = false;
          try {
            isGoogleVideo = new URL(targetUrl).hostname.toLowerCase().endsWith('.googlevideo.com');
          } catch {
            // ignore
          }
          if (!msg.passiveProbe && (res.status === 401 || res.status === 403) && acao !== '*' && !isGoogleVideo) {
            try {
              const retryRes = await pageFetch(targetUrl, {
                method: 'GET',
                mode: 'cors',
                credentials: 'include',
                cache: 'no-store',
                headers,
                signal: ctrl.signal,
              });
              if (retryRes.ok || retryRes.status !== res.status) {
                res = retryRes;
              }
            } catch {
              // Keep original response if CORS rejects credentials: 'include'
            }
          }
          if (res.url && !U.isSafeHttpUrl(res.url)) {
            res.body?.cancel?.().catch(() => {});
            sendResponse({
              ok: false,
              status: 403,
              url: targetUrl,
              error: 'Redirecionamento para endereço local/privado bloqueado por segurança.',
            });
            return;
          }
          if (!res.ok) {
            res.body?.cancel?.().catch(() => {});
            sendResponse({
              ok: false,
              status: res.status,
              url: res.url || targetUrl,
              error: res.statusText || `HTTP ${res.status}`,
            });
            return;
          }
          const readStreamLimited = async (response, maxBytes) => {
            const cLen = Number(response.headers?.get?.('content-length') || 0);
            if (cLen > maxBytes) {
              response.body?.cancel?.().catch(() => {});
              return null;
            }
            if (response.body && typeof response.body.getReader === 'function') {
              const reader = response.body.getReader();
              const chunks = [];
              let total = 0;
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (!value || value.byteLength === 0) continue;
                  total += value.byteLength;
                  if (total > maxBytes) {
                    await reader.cancel().catch(() => {});
                    return null;
                  }
                  chunks.push(value);
                }
              } finally {
                try { reader.releaseLock(); } catch { /* ignore */ }
              }
              const merged = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) {
                merged.set(c, off);
                off += c.byteLength;
              }
              return merged;
            }
            const buf = await response.arrayBuffer();
            if (buf.byteLength > maxBytes) return null;
            return new Uint8Array(buf);
          };

          const safeHeaders = {
            'content-type': res.headers?.get?.('content-type') || '',
            'content-range': res.headers?.get?.('content-range') || '',
            'content-length': res.headers?.get?.('content-length') || '',
            'accept-ranges': res.headers?.get?.('accept-ranges') || '',
          };
          if (wantBinary) {
            const bytes = await readStreamLimited(res, 24 * 1024 * 1024);
            if (!bytes) {
              sendResponse({
                ok: false,
                status: 413,
                url: res.url || targetUrl,
                error: 'Segmento excede limite de 24 MB.',
              });
              return;
            }
            sendResponse({
              ok: true,
              status: res.status,
              url: res.url || targetUrl,
              headers: safeHeaders,
              base64: uint8ToBase64(bytes),
              byteLength: bytes.byteLength,
            });
          } else {
            const bytes = await readStreamLimited(res, 2 * 1024 * 1024);
            if (!bytes) {
              sendResponse({
                ok: false,
                status: 413,
                url: res.url || targetUrl,
                error: 'Manifesto/texto excede limite de 2 MB.',
              });
              return;
            }
            const text = new TextDecoder('utf-8').decode(bytes);
            sendResponse({
              ok: true,
              status: res.status,
              url: res.url || targetUrl,
              headers: safeHeaders,
              text,
            });
          }
        } catch (err) {
          sendResponse({
            ok: false,
            status: 0,
            url: targetUrl,
            error: String(err?.message || err),
          });
        } finally {
          clearTimeout(tid);
        }
      })();
      return true;
    }

    if (msg.type === 'GET_TAB_VIDEO_STATE') {
      const v =
        findBestCaptureVideoElement() ||
        document.querySelector('video.html5-main-video') ||
        document.querySelector('video');
      sendResponse({
        ok: Boolean(v),
        currentTime: v && Number.isFinite(v.currentTime) ? v.currentTime : 0,
        duration: v && Number.isFinite(v.duration) ? v.duration : 0,
        paused: v ? Boolean(v.paused) : true,
      });
      return false;
    }

    if (msg.type === 'START_MSE_CAPTURE') {
      const recordingId = String(msg.recordingId || `mse_${Date.now()}`);
      ensureMainPageHookIfNeeded(true).then(() => {
        new Promise((resolve) => {
          const prev = pendingMseStartResolvers.get(recordingId);
          if (prev) {
            clearTimeout(prev.timerId);
            pendingMseStartResolvers.delete(recordingId);
            prev.resolve({ ok: false, error: 'Substituído por nova captura.' });
          }
          const timerId = setTimeout(() => {
            pendingMseStartResolvers.delete(recordingId);
            resolve({ ok: false, fallbackToTabCapture: true, error: 'Tempo esgotado aguardando hook MSE.' });
          }, 2500);
          pendingMseStartResolvers.set(recordingId, { resolve, timerId });
          sendCommandToPageHook({ cmd: 'START_MSE_CAPTURE', recordingId });
        }).then((res) => {
          sendResponse(res);
        });
      });
      return true;
    }

    if (msg.type === 'STOP_MSE_CAPTURE') {
      sendCommandToPageHook({ cmd: 'STOP_MSE_CAPTURE', recordingId: msg.recordingId || '' });
      const gen = mseKeepAliveGen;
      mseIpcChain = mseIpcChain.catch(() => {}).finally(() => {
        if (gen === mseKeepAliveGen) {
          mseCaptureKeepAliveActive = false;
          syncKeepAlivePort();
        }
      });
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'START_MSE_PREVIEW') {
      const previewId = String(msg.previewId || `prev_${Date.now()}`);
      activeMsePreviewId = previewId;
      msePreviewMissedAcks = 0;
      ensureMainPageHookIfNeeded(true).then(() => {
        new Promise((resolve) => {
          const prev = pendingMsePreviewResolvers.get(previewId);
          if (prev) {
            clearTimeout(prev.timerId);
            pendingMsePreviewResolvers.delete(previewId);
            prev.resolve({ ok: false, error: 'Substituído por novo preview.' });
          }
          const timerId = setTimeout(() => {
            pendingMsePreviewResolvers.delete(previewId);
            if (activeMsePreviewId === previewId) {
              activeMsePreviewId = '';
              msePreviewMissedAcks = 0;
            }
            resolve({ ok: false, error: 'Tempo esgotado aguardando preview MSE.' });
          }, 2500);
          pendingMsePreviewResolvers.set(previewId, { resolve, timerId });
          sendCommandToPageHook({ cmd: 'START_MSE_PREVIEW', previewId });
        }).then((res) => {
          if (!res?.ok && activeMsePreviewId === previewId) {
            activeMsePreviewId = '';
            msePreviewMissedAcks = 0;
          }
          sendResponse(res);
        });
      });
      return true;
    }

    if (msg.type === 'STOP_MSE_PREVIEW') {
      if (!msg.previewId || String(msg.previewId) === activeMsePreviewId) {
        activeMsePreviewId = '';
        msePreviewMissedAcks = 0;
      }
      sendCommandToPageHook({ cmd: 'STOP_MSE_PREVIEW', previewId: msg.previewId || '' });
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'START_TAB_VIDEO_CAPTURE') {
      if (activeTabCapture || startingTabCapture) {
        sendResponse({ ok: false, error: 'Já existe uma captura ativa nesta aba.' });
        return false;
      }
      if (typeof MediaRecorder !== 'function') {
        sendResponse({ ok: false, error: 'Este navegador não suporta gravação via MediaRecorder.' });
        return false;
      }
      startingTabCapture = true;
      (async () => {
        try {
          const recordingId = String(msg.recordingId || `cap_${Date.now()}`);
          const rawSeekSec = Number(msg.seekToSec);
          const hasSeekTarget = msg.seekToSec !== undefined && msg.seekToSec !== null && Number.isFinite(rawSeekSec) && rawSeekSec >= 0;
          const rawAutoStopSec = Number(msg.autoStopAtSec);
          const hasAutoStop = msg.autoStopAtSec !== undefined && msg.autoStopAtSec !== null && Number.isFinite(rawAutoStopSec) && rawAutoStopSec > 0;
          const audioOnly = Boolean(msg.audioOnly);

          const videoEl =
            findBestCaptureVideoElement() ||
            (audioOnly ? (document.querySelector('video.html5-main-video') || document.querySelector('video')) : null);
          if (!videoEl) {
            sendResponse({
              ok: false,
              error: 'Nenhum vídeo em reprodução encontrado nesta aba. Dê play na transmissão e tente novamente.',
            });
            return;
          }

          if ((hasSeekTarget || hasAutoStop) && Number.isFinite(videoEl.playbackRate) && videoEl.playbackRate !== 1) {
            try {
              videoEl.playbackRate = 1;
            } catch {
              // ignore
            }
          }

          if (hasSeekTarget) {
            const dur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0;
            const targetSec = Math.max(0, dur > 0 ? Math.min(Math.max(0, dur - 0.1), rawSeekSec) : rawSeekSec);
            if (Math.abs((Number(videoEl.currentTime) || 0) - targetSec) > 0.35) {
              await new Promise((resolve) => {
                let settled = false;
                const done = () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(tid);
                  videoEl.removeEventListener?.('seeked', done);
                  resolve();
                };
                const tid = setTimeout(done, 2500);
                videoEl.addEventListener?.('seeked', done, { once: true });
                try {
                  videoEl.currentTime = targetSec;
                } catch {
                  done();
                }
              });
            }
          }

          if (videoEl.paused) {
            await videoEl.play().catch(() => {});
          }
          if (videoEl.readyState < 2) {
            await new Promise((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(tid);
                videoEl.removeEventListener?.('loadeddata', done);
                videoEl.removeEventListener?.('canplay', done);
                resolve();
              };
              const tid = setTimeout(done, 2000);
              videoEl.addEventListener?.('loadeddata', done, { once: true });
              videoEl.addEventListener?.('canplay', done, { once: true });
            });
          }
          if (videoEl.readyState < 2 || (!audioOnly && videoEl.videoWidth <= 0)) {
            sendResponse({
              ok: false,
              error: 'O player de vídeo ainda está carregando. Aguarde a imagem aparecer e tente novamente.',
            });
            return;
          }
          const isMozCapture =
            typeof videoEl.captureStream !== 'function' && typeof videoEl.mozCaptureStream === 'function';
          const captureFn =
            typeof videoEl.captureStream === 'function'
              ? () => videoEl.captureStream()
              : isMozCapture
                ? () => videoEl.mozCaptureStream()
                : null;
          if (!captureFn) {
            sendResponse({
              ok: false,
              error: 'Captura direta do player não suportada neste navegador.',
            });
            return;
          }
          if (isMozCapture && audioOnly && (videoEl.muted || videoEl.volume === 0)) {
            sendResponse({
              ok: false,
              error: 'Ative o som do vídeo na aba para gravar somente o áudio.',
            });
            return;
          }
          let stream;
          let existingMozEntry = isMozCapture ? mozCaptureByVideo.get(videoEl) : null;
          if (existingMozEntry?.stream && (existingMozEntry.stream.getTracks?.() || []).some((t) => t.readyState !== 'ended')) {
            stream = existingMozEntry.stream;
          } else {
            if (existingMozEntry) {
              existingMozEntry.onPageHideCleanup?.();
            }
            existingMozEntry = null;
            try {
              stream = captureFn();
            } catch (err) {
              const isSecErr = err?.name === 'SecurityError' || /insecure|cross-origin|tainted|security/i.test(String(err?.message || err));
              sendResponse({
                ok: false,
                error: isSecErr
                  ? 'O navegador bloqueou a captura direta deste vídeo (proteção cross-origin/CORS do player).'
                  : `Não foi possível capturar o vídeo da página: ${String(err?.message || err)}`,
              });
              return;
            }
          }

          const videoTracks = stream?.getVideoTracks?.() || [];
          const audioTracks = stream?.getAudioTracks?.() || [];
          let recordStream = stream;
          let mimeType = '';
          let candidates = [];

          // Firefox mozCaptureStream() permanently detaches audio from speakers for the element's lifetime;
          // route persistent pass-through via AudioContext + GainNode synced to volumechange and keep alive until pagehide.
          if (isMozCapture && audioTracks.length > 0 && !existingMozEntry) {
            try {
              const AudioCtxCtor = window.AudioContext || window.webkitAudioContext;
              if (typeof AudioCtxCtor === 'function') {
                const audioCtx = new AudioCtxCtor();
                const srcNode = audioCtx.createMediaStreamSource(stream);
                const gainNode = typeof audioCtx.createGain === 'function' ? audioCtx.createGain() : null;
                const syncGain = () => {
                  if (gainNode?.gain) {
                    const vol = Number(videoEl.volume);
                    gainNode.gain.value = videoEl.muted ? 0 : Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 1));
                  }
                };
                if (gainNode) {
                  syncGain();
                  srcNode.connect(gainNode);
                  gainNode.connect(audioCtx.destination);
                  videoEl.addEventListener?.('volumechange', syncGain);
                } else {
                  srcNode.connect(audioCtx.destination);
                }
                const tryResume = () => {
                  if (audioCtx.state === 'suspended') {
                    audioCtx.resume?.().catch(() => {});
                  }
                };
                tryResume();
                const onUserGesture = () => {
                  tryResume();
                  window.removeEventListener('pointerdown', onUserGesture, true);
                  window.removeEventListener('keydown', onUserGesture, true);
                };
                if (audioCtx.state === 'suspended') {
                  window.addEventListener('pointerdown', onUserGesture, true);
                  window.addEventListener('keydown', onUserGesture, true);
                }
                let cleanupEntry = null;
                const onPageHideCleanup = () => {
                  videoEl.removeEventListener?.('volumechange', syncGain);
                  window.removeEventListener('pointerdown', onUserGesture, true);
                  window.removeEventListener('keydown', onUserGesture, true);
                  window.removeEventListener('pagehide', onPageHideCleanup);
                  if (cleanupEntry) mozCaptureCleanups.delete(cleanupEntry);
                  mozCaptureByVideo.delete(videoEl);
                  try {
                    audioCtx.close?.().catch?.(() => {});
                  } catch {
                    // ignore
                  }
                };
                cleanupEntry = { videoEl, cleanup: onPageHideCleanup };
                mozCaptureCleanups.add(cleanupEntry);
                window.addEventListener('pagehide', onPageHideCleanup, { once: true });
                mozCaptureByVideo.set(videoEl, {
                  stream,
                  audioCtx,
                  gainNode,
                  syncGain,
                  onPageHideCleanup,
                });
              }
            } catch {
              // ignore AudioContext fallback error
            }
          } else if (existingMozEntry?.audioCtx?.state === 'suspended') {
            existingMozEntry.audioCtx.resume?.().catch(() => {});
          }

          if (audioOnly) {
            if (audioTracks.length === 0 || videoEl.muted || videoEl.volume === 0) {
              sendResponse({
                ok: false,
                error: 'Ative o som do vídeo na aba para gravar somente o áudio.',
              });
              return;
            }
            recordStream = typeof MediaStream === 'function' ? new MediaStream(audioTracks) : stream;
            mimeType = pickAudioRecorderMimeType();
            candidates = mimeType
              ? [
                  { mimeType, audioBitsPerSecond: 192_000 },
                  { mimeType },
                  undefined,
                ]
              : [{ audioBitsPerSecond: 192_000 }, undefined];
          } else {
            if (videoTracks.length === 0) {
              sendResponse({
                ok: false,
                error: 'Nenhuma trilha de vídeo ativa encontrada no player.',
              });
              return;
            }
            recordStream =
              isMozCapture && typeof MediaStream === 'function'
                ? new MediaStream([...videoTracks, ...audioTracks])
                : stream;
            mimeType = pickMediaRecorderMimeType();
            const { videoBitsPerSecond, audioBitsPerSecond } = computeCaptureBitrates(videoEl);
            candidates = mimeType
              ? [
                  { mimeType, videoBitsPerSecond, audioBitsPerSecond },
                  { mimeType },
                  undefined,
                ]
              : [{ videoBitsPerSecond, audioBitsPerSecond }, undefined];
          }

          let recorder = null;
          let lastErr = null;
          for (const opts of candidates) {
            try {
              recorder = opts ? new MediaRecorder(recordStream, opts) : new MediaRecorder(recordStream);
              break;
            } catch (err) {
              lastErr = err;
            }
          }
          if (!recorder) {
            sendResponse({
              ok: false,
              error: `Falha ao iniciar gravador do navegador: ${String(lastErr?.message || lastErr || 'erro desconhecido')}`,
            });
            return;
          }

          const actualMime = recorder.mimeType || mimeType || (audioOnly ? 'audio/webm' : 'video/webm');
          const lowerActual = actualMime.toLowerCase();
          let captureExt;
          let normalizedMime;
          if (audioOnly) {
            if (lowerActual.includes('mp4')) {
              captureExt = 'm4a';
              normalizedMime = 'audio/mp4';
            } else if (lowerActual.includes('ogg')) {
              captureExt = 'ogg';
              normalizedMime = actualMime;
            } else {
              captureExt = 'webm';
              normalizedMime = actualMime;
            }
          } else {
            captureExt = lowerActual.includes('mp4') ? 'mp4' : 'webm';
            normalizedMime = actualMime;
          }
          const hasAudio = audioOnly
            ? true
            : (audioTracks.length > 0 && !videoEl.muted && videoEl.volume > 0);
          const startedAt = Date.now();

          const capture = {
            recordingId,
            recorder,
            stream: recordStream,
            videoEl,
            startedAt,
            seq: 0,
            bytesWritten: 0,
            pendingBytes: 0,
            ext: captureExt,
            mimeType: normalizedMime,
            hasAudio,
            audioOnly,
            chunkChain: Promise.resolve(),
            stopRequested: false,
            onPageHide: null,
            onAutoStop: null,
            autoStopTimer: null,
            stopNow: null,
            cleanupListeners: null,
          };

          const stopCaptureNow = () => {
            if (capture.stopRequested) return;
            capture.stopRequested = true;
            try {
              if (capture.recorder.state === 'recording') {
                capture.recorder.requestData?.();
              }
            } catch {
              // ignore
            }
            try {
              if (capture.recorder.state !== 'inactive') {
                capture.recorder.stop();
              }
            } catch {
              // ignore
            }
          };
          capture.stopNow = stopCaptureNow;

          const cleanupCaptureListeners = () => {
            if (capture.onPageHide) {
              window.removeEventListener('pagehide', capture.onPageHide);
              capture.onPageHide = null;
            }
            if (capture.onAutoStop) {
              videoEl.removeEventListener?.('timeupdate', capture.onAutoStop);
              videoEl.removeEventListener?.('ended', capture.onAutoStop);
              capture.onAutoStop = null;
            }
            if (capture.autoStopTimer) {
              clearInterval(capture.autoStopTimer);
              capture.autoStopTimer = null;
            }
          };
          capture.cleanupListeners = cleanupCaptureListeners;

          capture.onPageHide = () => {
            stopCaptureNow();
          };
          window.addEventListener('pagehide', capture.onPageHide);

          if (hasAutoStop) {
            const startMediaSec = Number(videoEl.currentTime) || (hasSeekTarget ? rawSeekSec : 0);
            const expectedSpanSec = Math.max(0.5, rawAutoStopSec - startMediaSec);
            let inRangeSeen = startMediaSec < rawAutoStopSec;
            const checkAutoStop = () => {
              if (capture.stopRequested) return;
              const curT = Number(videoEl.currentTime) || 0;
              if (curT < rawAutoStopSec) inRangeSeen = true;
              const elapsedSec = (Date.now() - capture.startedAt) / 1000;
              const reachedMediaEnd =
                Boolean(videoEl.ended) ||
                (inRangeSeen && elapsedSec >= 0.35 && curT >= rawAutoStopSec - 0.05);
              const reachedWallSafety = elapsedSec >= expectedSpanSec + 4;
              if (reachedMediaEnd || reachedWallSafety) {
                stopCaptureNow();
              }
            };
            capture.onAutoStop = checkAutoStop;
            videoEl.addEventListener?.('timeupdate', checkAutoStop);
            videoEl.addEventListener?.('ended', checkAutoStop);
            capture.autoStopTimer = setInterval(checkAutoStop, 200);
          }

          const MAX_PENDING_TAB_CAPTURE_BYTES = 32 * 1024 * 1024;
          recorder.ondataavailable = (ev) => {
            const blob = ev?.data;
            if (!blob || blob.size === 0) return;
            if (capture.pendingBytes + blob.size > MAX_PENDING_TAB_CAPTURE_BYTES) {
              stopCaptureNow();
              safeSendMessage({
                type: 'TAB_CAPTURE_ERROR',
                recordingId: capture.recordingId,
                error: 'Fila de captura da aba excedeu o limite de memória.',
              });
              return;
            }
            capture.pendingBytes += blob.size;
            capture.chunkChain = capture.chunkChain
              .then(async () => {
                const buf = await blob.arrayBuffer();
                if (!buf || buf.byteLength === 0) return;
                const seq = capture.seq++;
                capture.bytesWritten += buf.byteLength;
                const durationSec = Math.max(0, (Date.now() - capture.startedAt) / 1000);
                const chunkRes = await safeSendMessage({
                  type: 'TAB_CAPTURE_CHUNK',
                  recordingId: capture.recordingId,
                  seq,
                  base64: bytesToBase64(new Uint8Array(buf)),
                  byteLength: buf.byteLength,
                  durationSec,
                  hasAudio: capture.hasAudio,
                  ext: capture.ext,
                  mimeType: capture.mimeType,
                });
                if (!chunkRes?.ok) {
                  stopCaptureNow();
                }
              })
              .catch(() => {})
              .finally(() => {
                capture.pendingBytes = Math.max(0, capture.pendingBytes - blob.size);
              });
          };

          recorder.onstop = () => {
            cleanupCaptureListeners();
            capture.chunkChain
              .catch(() => {})
              .then(() => {
                if (activeTabCapture === capture) {
                  activeTabCapture = null;
                  syncKeepAlivePort();
                }
                const durationSec = Math.max(0, (Date.now() - capture.startedAt) / 1000);
                safeSendMessage({
                  type: 'TAB_CAPTURE_DONE',
                  recordingId: capture.recordingId,
                  bytesWritten: capture.bytesWritten,
                  durationSec,
                  ext: capture.ext,
                  mimeType: capture.mimeType,
                  hasAudio: capture.hasAudio,
                });
              });
          };

          recorder.onerror = (ev) => {
            cleanupCaptureListeners();
            if (activeTabCapture === capture) {
              activeTabCapture = null;
              syncKeepAlivePort();
            }
            const errMsg = String(ev?.error?.message || ev?.error || 'Erro durante captura da aba.');
            safeSendMessage({
              type: 'TAB_CAPTURE_ERROR',
              recordingId: capture.recordingId,
              error: errMsg,
            });
          };

          activeTabCapture = capture;
          syncKeepAlivePort();
          recorder.start(1000);
          sendResponse({
            ok: true,
            recordingId,
            ext: captureExt,
            mimeType: normalizedMime,
            hasAudio,
            audioOnly,
            muted: Boolean(videoEl.muted || videoEl.volume === 0),
          });
        } catch (err) {
          sendResponse({ ok: false, error: String(err?.message || err) });
        } finally {
          startingTabCapture = false;
        }
      })();
      return true;
    }

    if (msg.type === 'STOP_TAB_VIDEO_CAPTURE') {
      if (!activeTabCapture || (msg.recordingId && activeTabCapture.recordingId !== msg.recordingId)) {
        sendResponse({ ok: false, error: 'Nenhuma captura ativa encontrada nesta aba.' });
        return false;
      }
      if (typeof activeTabCapture.stopNow === 'function') {
        activeTabCapture.stopNow();
      } else {
        activeTabCapture.stopRequested = true;
        try {
          if (activeTabCapture.recorder.state !== 'inactive') {
            activeTabCapture.recorder.stop();
          }
        } catch {
          // ignore
        }
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'FETCH_BLOB_DATA_URL') {
      const targetUrl = typeof msg.url === 'string' ? msg.url.trim() : '';
      const filename = msg.filename || 'media.bin';
      if (!targetUrl || !targetUrl.startsWith('blob:')) {
        sendResponse({ ok: false, error: 'Invalid blob URL' });
        return false;
      }
      let blobOrigin = '';
      try {
        blobOrigin = new URL(targetUrl.slice(5)).origin;
      } catch {
        blobOrigin = '';
      }
      if (!blobOrigin || blobOrigin !== location.origin) {
        sendResponse({ ok: false, error: 'Cross-origin blob URL rejected' });
        return false;
      }
      const pageFetch = window.fetch.bind(window);
      const sendNormalizedBlob = async (rawBlob) => {
        const { blob, mimeType, detectedExt } = await normalizeFetchedBlob(rawBlob);
        if (blob.size > 16 * 1024 * 1024) {
          // Stream large blobs safely to extension IndexedDB in 4 MB chunks using the SW-allocated tmpId
          const tmpId = typeof msg.tmpId === 'string' ? msg.tmpId.trim() : '';
          if (!/^blob_tmp_[0-9a-f]{16,64}$/i.test(tmpId)) {
            throw new Error('Identificador temporário de transferência ausente ou inválido.');
          }
          const CHUNK_BYTES = 4 * 1024 * 1024;
          let seq = 0;
          for (let off = 0; off < blob.size; off += CHUNK_BYTES) {
            const sliceBuf = await blob.slice(off, Math.min(blob.size, off + CHUNK_BYTES)).arrayBuffer();
            const chunkRes = await safeSendMessage({
              type: 'APPEND_TEMP_BLOB_CHUNK',
              tmpId,
              seq: seq++,
              base64: bytesToBase64(new Uint8Array(sliceBuf)),
            });
            if (!chunkRes?.ok) {
              throw new Error(chunkRes?.error || 'Falha ao transferir mídia grande.');
            }
          }
          sendResponse({
            ok: true,
            tmpRecordingId: tmpId,
            size: blob.size,
            mimeType: mimeType || blob.type,
            detectedExt,
          });
          return;
        }
        const reader = new FileReader();
        reader.onloadend = () => {
          sendResponse({
            ok: true,
            dataUrl: reader.result,
            mimeType: mimeType || blob.type,
            size: blob.size,
            detectedExt,
          });
        };
        reader.onerror = () => sendResponse({ ok: false, error: 'FileReader error' });
        reader.readAsDataURL(blob);
      };

      pageFetch(targetUrl)
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await res.blob();
        })
        .catch(async (fetchErr) => {
          const fallback = await requestCapturedBlobFromPageHook(targetUrl);
          if (fallback?.ok && fallback.base64) {
            const bytes = base64ToUint8(fallback.base64);
            return new Blob([bytes], { type: fallback.mimeType || '' });
          }
          throw fetchErr;
        })
        .then((blob) => sendNormalizedBlob(blob))
        .catch((err) => {
          sendResponse({ ok: false, error: String(err?.message || err) });
        });
      return true;
    }

    return false;
  });
})();
