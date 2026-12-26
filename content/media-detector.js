(function initIBaixadorDetector() {
  'use strict';

  if (window.__IBX_DETECTOR_INSTALLED__) return;
  window.__IBX_DETECTOR_INSTALLED__ = true;

  const U = globalThis.IBaixadorUtils;
  const ext = globalThis.IBaixadorBrowser?.getExtApi?.() || globalThis.browser || globalThis.chrome;
  const XAdapter = globalThis.IBaixadorXAdapter;
  const YTAdapter = globalThis.IBaixadorYouTubeAdapter;
  const XVAdapter = globalThis.IBaixadorXVideosAdapter;
  const IGAdapter = globalThis.IBaixadorInstagramAdapter;
  const SunoAdapter = globalThis.IBaixadorSunoAdapter;
  const GenericAdapter = globalThis.IBaixadorGenericAdapter;

  if (!U || !XAdapter || !GenericAdapter) return;

  const EVT_TO_EXT = '__ibx_page_to_ext__';
  const EVT_FROM_EXT = '__ibx_ext_to_page__';

  const mediaMap = new Map();
  const dismissedIds = new Set();
  const sunoProtectedIds = new Set();
  let orderCounter = 0;
  let contextKey = U.getContextKey(location.href);
  let notifyTimer = null;
  let mutationTimer = null;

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
        payload: buildPayload(),
      });
    }, 300);
  }

  function upsertItems(items) {
    if (!Array.isArray(items) || items.length === 0) return false;
    let changed = false;

    for (const item of items) {
      if (!item || !item.id || dismissedIds.has(item.id)) continue;
      const existing = mediaMap.get(item.id);
      if (!existing) {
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
          merged.isAuxiliary !== existing.isAuxiliary ||
          merged.posterUrl !== existing.posterUrl ||
          merged.kind !== existing.kind ||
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
    try {
      const detailStr = JSON.stringify({ cmd: 'SCAN_PAGE_DATA' });
      const eventInit = typeof cloneInto === 'function'
        ? cloneInto({ detail: detailStr }, document.defaultView)
        : { detail: detailStr };
      document.dispatchEvent(new CustomEvent(EVT_FROM_EXT, eventInit));
    } catch {
      // ignore
    }
  }

  function runDomScan() {
    const onX = XAdapter.isXHost(location.hostname);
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
              : GenericAdapter.scanDom(nextOrder);
    if (onX) {
      // Also pick up any external embeds/videos on X via generic video/link checks if needed
      const genericItems = GenericAdapter.scanDom(nextOrder).filter(
        (it) => !it.url.includes('twimg.com') && !it.url.startsWith('blob:') && !it.needsResolve && !it.isAuxiliary && it.kind !== 'image'
      );
      if (genericItems.length > 0) {
        items.push(...genericItems);
      }
    }
    upsertItems(items);
  }

  function buildPayload() {
    return {
      pageUrl: location.href,
      pageTitle: document.title || location.hostname,
      site: location.hostname || 'page',
      contextKey,
      sunoProtectedCount: sunoProtectedIds.size,
      items: [...mediaMap.values()].sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0)),
    };
  }

  function handleRouteChange(newUrl) {
    const nextCtx = U.getContextKey(newUrl || location.href);
    if (nextCtx !== contextKey) {
      contextKey = nextCtx;
      mediaMap.clear();
      dismissedIds.clear();
      sunoProtectedIds.clear();
      orderCounter = 0;
      safeSendMessage({
        type: 'TAB_CONTEXT_RESET',
        payload: { pageUrl: location.href, contextKey },
      });
    }
    setTimeout(() => {
      requestPageDataScan();
      runDomScan();
    }, 300);
    setTimeout(() => {
      requestPageDataScan();
      runDomScan();
    }, 1200);
  }

  // Listen for events from MAIN world page-hook.js
  document.addEventListener(EVT_TO_EXT, (ev) => {
    try {
      const msg = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
      if (!msg || !msg.type) return;

      if (msg.type === 'X_MEDIA_BATCH' && Array.isArray(msg.payload)) {
        const normalized = [];
        for (const raw of msg.payload) {
          const item = XAdapter.normalizeRawRecord(raw, nextOrder());
          if (item) normalized.push(item);
        }
        upsertItems(normalized);
      } else if (msg.type === 'YT_PLAYER_DATA' && msg.payload && YTAdapter) {
        const items = YTAdapter.buildItemsFromPlayerData(msg.payload, nextOrder);
        upsertItems(items);
      } else if (msg.type === 'IG_MEDIA_BATCH' && Array.isArray(msg.payload) && IGAdapter) {
        const routeCtx = IGAdapter.getActiveRouteContext(location.href);
        const normalized = [];
        let changedStems = false;
        for (const raw of msg.payload) {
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
            }
            normalized.push(it);
          }
        }
        const upserted = upsertItems(normalized);
        if (changedStems && !upserted) scheduleBackgroundSync();
      } else if (msg.type === 'SUNO_MEDIA_BATCH' && Array.isArray(msg.payload) && SunoAdapter) {
        const normalized = [];
        const prevProtectedSize = sunoProtectedIds.size;
        for (const clip of msg.payload) {
          const res = SunoAdapter.normalizeClipRecord(clip, nextOrder);
          if (res.protectedDetected && clip.id) {
            sunoProtectedIds.add(String(clip.id));
          }
          for (const it of res.items) normalized.push(it);
        }
        const upserted = upsertItems(normalized);
        if (sunoProtectedIds.size !== prevProtectedSize && !upserted) {
          scheduleBackgroundSync();
        }
      } else if (msg.type === 'PAGE_MEDIA_URL' && msg.payload?.url) {
        const url = msg.payload.url;
        if (U.isIgnoredMediaUrl(url)) return;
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
      } else if (msg.type === 'ROUTE_CHANGE') {
        handleRouteChange(msg.payload?.url);
      }
    } catch {
      // Ignore malformed custom event payloads
    }
  });

  // MutationObserver for infinite scroll & dynamic DOM updates
  function startObserver() {
    if (!document.body) return;
    const observer = new MutationObserver(() => {
      if (mutationTimer) return;
      mutationTimer = setTimeout(() => {
        mutationTimer = null;
        runDomScan();
      }, 450);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function initDomReady() {
    const staleLauncher = document.getElementById('ibaixador-launcher-host');
    if (staleLauncher) staleLauncher.remove();

    startObserver();
    requestPageDataScan();
    runDomScan();
    setTimeout(() => {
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
    mediaMap.set(captureRecord.id, {
      id: captureRecord.id,
      kind: 'image',
      url: captureRecord.pngDataUrl,
      previewUrl: captureRecord.pngDataUrl,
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
    scheduleBackgroundSync();
  };

  // Message handling with service worker & UI
  ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    if (msg.type === 'PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'GET_MEDIA') {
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
        dismissedIds.add(id);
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

    if (msg.type === 'FETCH_BLOB_DATA_URL') {
      const targetUrl = msg.url;
      const filename = msg.filename || 'media.bin';
      if (!targetUrl) {
        sendResponse({ ok: false, error: 'Missing URL' });
        return false;
      }
      fetch(targetUrl)
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          if (blob.size > 24 * 1024 * 1024) {
            // Direct browser download fallback for large blobs
            const objUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = objUrl;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(objUrl), 4000);
            sendResponse({ ok: true, directTriggered: true, size: blob.size, mimeType: blob.type });
            return;
          }
          const reader = new FileReader();
          reader.onloadend = () => {
            sendResponse({ ok: true, dataUrl: reader.result, mimeType: blob.type, size: blob.size });
          };
          reader.onerror = () => sendResponse({ ok: false, error: 'FileReader error' });
          reader.readAsDataURL(blob);
        })
        .catch((err) => {
          sendResponse({ ok: false, error: String(err?.message || err) });
        });
      return true;
    }

    return false;
  });
})();
