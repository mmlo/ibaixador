import '../shared/browser-compat.js';
import '../shared/site-registry.js';
import '../shared/media-utils.js';
import { putFavorite, recordDownload, generateOfflineThumbnail } from '../shared/favorites-db.js';
import { downloadSunoDecryptedDataUrl } from '../shared/suno-decrypt.js';

const B = globalThis.IBaixadorBrowser;
const ext = B.getExtApi();
const U = globalThis.IBaixadorUtils;
const HELPER_BASE = 'http://127.0.0.1:47891';

const pendingBlobUrlsByDownloadId = new Map(); // downloadId -> { blobUrl, timerId }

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
}

function registerBlobUrlForCleanup(downloadId, blobUrl) {
  const timerId = setTimeout(() => revokeTrackedBlobUrl(downloadId), 5 * 60 * 1000);
  pendingBlobUrlsByDownloadId.set(downloadId, { blobUrl, timerId });
}

async function startBrowserDownload(options) {
  const rawUrl = options?.url;
  if (
    typeof rawUrl === 'string' &&
    rawUrl.startsWith('data:') &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    const blob = B.dataUrlToBlob(rawUrl);
    const blobUrl = URL.createObjectURL(blob);
    try {
      const downloadId = await ext.downloads.download({ ...options, url: blobUrl });
      registerBlobUrlForCleanup(downloadId, blobUrl);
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
  return await ext.downloads.download(options);
}

ext?.downloads?.onChanged?.addListener?.((delta) => {
  if (!delta || typeof delta.id !== 'number') return;
  const st = delta.state?.current;
  if (st === 'complete' || st === 'interrupted') {
    revokeTrackedBlobUrl(delta.id);
  }
});

// --- Dynamic DNR Referer Session Rules (hotlink protection bypass for thumbnails & images) ---
const REFERER_RULE_BASE_ID = 10001;
const REFERER_RULE_MAX = 60;
const SKIP_REFERER_HOSTS = new Set(['127.0.0.1', 'localhost', 'cdn.jsdelivr.net']);
const SKIP_REFERER_SUFFIXES = ['.twimg.com', 'twimg.com', '.ytimg.com', 'ytimg.com', '.ggpht.com', '.googleusercontent.com'];
const refererRuleByHost = new Map(); // host -> { id, referer, updatedAt }
let refererSyncQueue = Promise.resolve();

function extractOriginReferer(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return `${u.origin}/`;
  } catch {
    return '';
  }
}

function shouldManageRefererHost(host) {
  if (!host || typeof host !== 'string') return false;
  const h = host.toLowerCase();
  if (SKIP_REFERER_HOSTS.has(h)) return false;
  for (const suf of SKIP_REFERER_SUFFIXES) {
    if (h === suf || h.endsWith(suf)) return false;
  }
  return true;
}

function syncRefererRules(hostToRefererMap) {
  if (!ext.declarativeNetRequest?.updateSessionRules || !hostToRefererMap || hostToRefererMap.size === 0) {
    return Promise.resolve();
  }
  const run = async () => {
    try {
      const removeIdSet = new Set();
      const addRules = [];
      const extHost = B.getExtensionHost();
      if (!extHost) return;
      const now = Date.now();

      for (const [rawHost, referer] of hostToRefererMap.entries()) {
        const host = String(rawHost || '').toLowerCase();
        if (!shouldManageRefererHost(host) || !referer) continue;

        const existing = refererRuleByHost.get(host);
        if (existing && existing.referer === referer) {
          existing.updatedAt = now;
          continue;
        }

        let ruleId;
        if (existing) {
          ruleId = existing.id;
          removeIdSet.add(ruleId);
        } else {
          const usedIds = new Set([...refererRuleByHost.values()].map((v) => v.id));
          let freeId = -1;
          for (let i = 0; i < REFERER_RULE_MAX; i++) {
            const candidate = REFERER_RULE_BASE_ID + i;
            if (!usedIds.has(candidate)) {
              freeId = candidate;
              break;
            }
          }
          if (freeId === -1) {
            let oldestHost = null;
            let oldestTs = Infinity;
            for (const [hKey, entry] of refererRuleByHost.entries()) {
              if (entry.updatedAt < oldestTs) {
                oldestTs = entry.updatedAt;
                oldestHost = hKey;
              }
            }
            if (oldestHost) {
              freeId = refererRuleByHost.get(oldestHost).id;
              refererRuleByHost.delete(oldestHost);
              removeIdSet.add(freeId);
            }
          }
          if (freeId === -1) continue;
          ruleId = freeId;
        }

        refererRuleByHost.set(host, { id: ruleId, referer, updatedAt: now });
        removeIdSet.add(ruleId);
        addRules.push({
          id: ruleId,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'Referer', operation: 'set', value: referer }],
          },
          condition: {
            requestDomains: [host],
            initiatorDomains: [extHost],
            resourceTypes: ['image', 'media', 'xmlhttprequest', 'other'],
          },
        });
      }

      const removeRuleIds = [...removeIdSet];
      if (removeRuleIds.length > 0 || addRules.length > 0) {
        await ext.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
      }
    } catch {
      // Never break gallery loading if DNR rules fail
    }
  };

  refererSyncQueue = refererSyncQueue.then(run, run);
  return refererSyncQueue;
}

async function syncRefererRulesForPayload(payload) {
  if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) return;
  const pageReferer = extractOriginReferer(payload.pageUrl);
  const hostMap = new Map();
  for (const item of payload.items) {
    if (!item) continue;
    const itemReferer = extractOriginReferer(item.postUrl) || pageReferer;
    if (!itemReferer) continue;
    const candidates = [item.previewUrl, item.posterUrl];
    if (item.engine !== 'yt-dlp') candidates.push(item.url);
    for (const rawUrl of candidates) {
      if (!rawUrl || typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl)) continue;
      const u = U.safeParseUrl(rawUrl);
      if (u && shouldManageRefererHost(u.hostname)) {
        hostMap.set(u.hostname.toLowerCase(), itemReferer);
      }
    }
  }
  await syncRefererRules(hostMap);
}

async function ensureRefererRuleForUrl(targetUrl, refererUrl) {
  const u = U.safeParseUrl(targetUrl);
  const ref = extractOriginReferer(refererUrl);
  if (!u || !ref || !shouldManageRefererHost(u.hostname)) return false;
  await syncRefererRules(new Map([[u.hostname.toLowerCase(), ref]]));
  return true;
}

function arrayBufferToDataUrl(buffer, mimeType) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mimeType || 'image/jpeg'};base64,${btoa(binary)}`;
}

async function fetchImageDataUrlWithReferer(targetUrl, refererUrl, maxBytes = 12 * 1024 * 1024) {
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) return null;
  const originRef = extractOriginReferer(refererUrl);
  if (originRef) {
    await ensureRefererRuleForUrl(targetUrl, originRef);
  }

  // Attempt 1: Extension fetch (applies DNR Referer session rule directly)
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 7000);
    try {
      const res = await fetch(targetUrl, { cache: 'no-store', signal: controller.signal });
      if (res.ok) {
        const ct = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
        if (ct.startsWith('image/')) {
          const buf = await res.arrayBuffer();
          if (buf.byteLength > 0 && buf.byteLength <= maxBytes) {
            return arrayBufferToDataUrl(buf, ct);
          }
        }
      }
    } finally {
      clearTimeout(tid);
    }
  } catch {
    // Fall through to helper proxy
  }

  // Attempt 2: Local companion helper proxy (handles strict Sec-Fetch-Site CDN rejections)
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 6000);
    try {
      const proxyUrl = `${HELPER_BASE}/proxy-img?url=${encodeURIComponent(targetUrl)}${originRef ? `&referer=${encodeURIComponent(originRef)}` : ''}`;
      const res = await fetch(proxyUrl, { cache: 'no-store', signal: controller.signal });
      if (res.ok) {
        const ct = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
        const buf = await res.arrayBuffer();
        if (buf.byteLength > 0 && buf.byteLength <= maxBytes) {
          return arrayBufferToDataUrl(buf, ct.startsWith('image/') ? ct : 'image/jpeg');
        }
      }
    } finally {
      clearTimeout(tid);
    }
  } catch {
    // Helper offline or failed
  }

  return null;
}

async function fetchHelperJson(path, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${HELPER_BASE}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: text || `HTTP ${res.status}` };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}`, ...data };
    }
    return data;
  } catch (err) {
    return {
      ok: false,
      offline: true,
      error: err?.name === 'AbortError' ? 'Tempo esgotado ao conectar ao motor local.' : 'Motor local iBaixador (yt-dlp) offline.',
    };
  } finally {
    clearTimeout(tid);
  }
}

const webRequestStore = new Map(); // tabId -> Map<id, MediaItem>
const lastContextByTab = new Map(); // tabId -> contextKey
const contentSnapshotByTab = new Map(); // tabId -> payload
const dismissedByTab = new Map(); // tabId -> Set<id>
const nudgeTimers = new Map(); // tabId -> timeoutId
const lastCaptureByWindow = new Map(); // windowId -> timestamp

function getDismissedSet(tabId) {
  let set = dismissedByTab.get(tabId);
  if (!set) {
    set = new Set();
    dismissedByTab.set(tabId, set);
  }
  return set;
}

function scheduleNudgeScan(tabId) {
  if (nudgeTimers.has(tabId)) return;
  const tid = setTimeout(() => {
    nudgeTimers.delete(tabId);
    ext.tabs.sendMessage(tabId, { type: 'NUDGE_SCAN' }).catch(() => {});
  }, 220);
  nudgeTimers.set(tabId, tid);
}

function getTabWebMap(tabId) {
  let map = webRequestStore.get(tabId);
  if (!map) {
    map = new Map();
    webRequestStore.set(tabId, map);
  }
  return map;
}

function getHeaderValue(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h?.name && h.name.toLowerCase() === target) {
      return h.value || '';
    }
  }
  return '';
}

function isSupportedHttpUrl(url) {
  return typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'));
}

function updateActionBadge(tabId, items) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  let count = 0;
  for (const it of items || []) {
    if (!it.isAuxiliary) count++;
  }
  const text = count > 0 ? (count > 999 ? '999+' : String(count)) : '';
  ext.action.setBadgeBackgroundColor({ tabId, color: '#1d9bf0' }).catch(() => {});
  ext.action.setBadgeTextColor?.({ tabId, color: '#ffffff' })?.catch?.(() => {});
  ext.action.setBadgeText({ tabId, text }).catch(() => {});
}

function mergeWithWebRequest(tabId, contentPayload) {
  const payload = contentPayload || {
    pageUrl: '',
    pageTitle: '',
    site: '',
    contextKey: '',
    items: [],
  };
  const webMap = webRequestStore.get(tabId);
  const dismissed = dismissedByTab.get(tabId);
  const mergedMap = new Map();

  for (const item of payload.items || []) {
    if (!item || !item.id) continue;
    if (dismissed && dismissed.has(item.id)) continue;
    mergedMap.set(item.id, item);
  }

  const primaryVideo = [...mergedMap.values()].find((it) => it.engine === 'yt-dlp' && it.isPrimaryVideo);

  if (webMap && webMap.size > 0) {
    for (const [id, netItem] of webMap.entries()) {
      if (dismissed && dismissed.has(id)) continue;
      const existing = mergedMap.get(id);
      if (existing) {
        mergedMap.set(id, U.mergeMediaItems(existing, netItem));
      } else {
        const isHlsCandidate = netItem.ext === 'm3u8' || Boolean(netItem.hlsUrl);
        if (isHlsCandidate && primaryVideo) {
          if (!primaryVideo.hlsUrl && netItem.hlsUrl) {
            primaryVideo.hlsUrl = netItem.hlsUrl;
            mergedMap.set(primaryVideo.id, primaryVideo);
          }
          continue;
        }
        // Never spawn standalone blank posterless X.com .m3u8 or Instagram raw CDN orphan video cards
        const isOrphanXHls =
          netItem.site === 'x.com' &&
          netItem.ext === 'm3u8' &&
          !netItem.posterUrl &&
          (!netItem.variants || netItem.variants.length === 0);
        const isOrphanIgVideo =
          U.isInstagramHostname(U.safeParseUrl(payload.pageUrl)?.hostname || '') &&
          netItem.kind === 'video' &&
          !netItem.posterUrl;
        if (!isOrphanXHls && !isOrphanIgVideo) {
          mergedMap.set(id, netItem);
        }
      }
    }
  }

  const items = [...mergedMap.values()].sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
  return {
    ...payload,
    tabId,
    items,
  };
}

function broadcastMediaUpdated(tabId, mergedPayload) {
  updateActionBadge(tabId, mergedPayload.items);
  ext.storage.session?.set?.({
    [`tab_${tabId}`]: {
      pageUrl: mergedPayload.pageUrl,
      pageTitle: mergedPayload.pageTitle,
      count: mergedPayload.items.filter((i) => !i.isAuxiliary).length,
      updatedAt: Date.now(),
    },
  }).catch?.(() => {});

  ext.runtime.sendMessage({
    type: 'MEDIA_UPDATED',
    tabId,
    payload: mergedPayload,
  }).catch(() => {});
}

// Passive webRequest header listener for direct video/gif/HLS streams
ext.webRequest.onHeadersReceived.addListener(
  (details) => {
    const { tabId, url, statusCode, responseHeaders } = details;
    if (tabId < 0 || !url) return;

    // Suno-protected clips are fetched raw by the page player and would be
    // dropped by the generic filters: capture them so any played track is
    // listed (and downloadable) wherever it was played.
    const sunoProtected = U.extractSunoProtectedMedia(url);
    if (!sunoProtected) {
      if (statusCode !== 200 && statusCode !== 206) return;
      if (U.isIgnoredMediaUrl(url)) return;
    }

    const ct = getHeaderValue(responseHeaders, 'content-type').toLowerCase().split(';')[0].trim();
    const lenStr = getHeaderValue(responseHeaders, 'content-length');
    const byteSize = lenStr ? parseInt(lenStr, 10) || 0 : 0;

    const isInterestingMime =
      ct === 'video/mp4' ||
      ct === 'video/webm' ||
      ct === 'video/quicktime' ||
      ct === 'image/gif' ||
      ct === 'application/x-mpegurl' ||
      ct === 'application/vnd.apple.mpegurl' ||
      ct === 'audio/mpeg' ||
      ct === 'audio/mp3' ||
      ct === 'audio/mp4' ||
      ct === 'audio/x-m4a' ||
      ct === 'audio/m4a' ||
      ct === 'audio/aac' ||
      ct === 'audio/aacp' ||
      ct === 'audio/ogg' ||
      ct === 'application/ogg' ||
      ct === 'audio/opus' ||
      ct === 'audio/wav' ||
      ct === 'audio/x-wav' ||
      ct === 'audio/wave' ||
      ct === 'audio/flac' ||
      ct === 'audio/x-flac' ||
      ct === 'audio/webm';

    const isInterestingUrl = /\.(mp4|webm|mov|m4v|m3u8|gif|mp3|m4a|wav|ogg|opus|flac|aac|weba)(?:[?#]|$)/i.test(url);
    if (!sunoProtected) {
      if (!isInterestingMime && !isInterestingUrl) return;
      if (ct === 'application/octet-stream') return;
    }

    // Filter tiny video/audio init chunks (< 8KB) unless it's a GIF or HLS playlist
    const isHls = ct.includes('mpegurl') || /\.m3u8(?:[?#]|$)/i.test(url);
    const isGifMime = ct === 'image/gif' || url.includes('/tweet_video/');
    if (!sunoProtected && !isHls && !isGifMime && byteSize > 0 && byteSize < 8192) return;

    if (sunoProtected) {
      const registerSunoItem = (clipId) => {
        if (!clipId) return;
        const kind = sunoProtected.isVideo ? 'video' : 'audio';
        const id = `suno:${kind}:${clipId}`;
        const map = getTabWebMap(tabId);
        const item = {
          id,
          kind,
          url,
          previewUrl: '',
          posterUrl: '',
          hlsUrl: '',
          mimeType: sunoProtected.isVideo ? 'video/mp4' : 'audio/mp4',
          ext: sunoProtected.ext,
          width: 0,
          height: 0,
          durationMs: 0,
          variants: [{
            url,
            label: sunoProtected.ext.toUpperCase(),
            mimeType: sunoProtected.isVideo ? 'video/mp4' : 'audio/mp4',
          }],
          source: 'webRequest',
          site: 'suno.com',
          author: '',
          authorName: '',
          postId: clipId,
          postUrl: `https://suno.com/song/${clipId}`,
          caption: '',
          filename: U.sanitizeFilename(`suno_${clipId.slice(0, 8)}.${sunoProtected.ext}`, sunoProtected.ext),
          needsResolve: false,
          isAuxiliary: false,
          sunoClipId: clipId,
          sunoEncrypted: true,
          orderIndex: 100000 + map.size,
          discoveredAt: Date.now(),
        };
        const prev = map.get(id);
        map.set(id, prev ? U.mergeMediaItems(prev, item) : item);
        const snap = contentSnapshotByTab.get(tabId);
        if (snap) broadcastMediaUpdated(tabId, mergeWithWebRequest(tabId, snap));
        else scheduleNudgeScan(tabId);
      };

      if (sunoProtected.clipId) {
        registerSunoItem(sunoProtected.clipId);
      } else {
        // /api/forbidden: the id is the song page currently open in the tab.
        ext.tabs.get(tabId)
          .then((tab) => {
            const m = String(tab?.url || '').match(/\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
            if (m) registerSunoItem(m[1].toLowerCase());
          })
          .catch(() => {});
      }
      return;
    }

    const xKey = U.extractXMediaKey(url);
    const kind = (xKey && xKey.kindHint) || U.classifyMediaUrl(url, { mimeType: ct });
    if (!kind) return;

    const id = xKey ? xKey.dedupId : U.normalizeUrlKey(url);
    const ext =
      U.getExtensionFromUrlOrMime(url, ct) ||
      (isHls ? 'm3u8' : kind === 'gif' ? 'gif' : kind === 'audio' ? 'mp3' : 'mp4');
    const dims = U.parseDimensionsFromUrl(url);
    const u = U.safeParseUrl(url);
    const site = xKey ? 'x.com' : (u ? u.hostname : '');

    const item = {
      id,
      kind,
      url,
      previewUrl: kind === 'gif' && !isHls ? url : '',
      posterUrl: '',
      hlsUrl: isHls ? url : '',
      mimeType: ct,
      ext,
      width: dims.width,
      height: dims.height,
      durationMs: 0,
      variants: isHls ? [] : [{
        url,
        label: U.formatDimensions(dims.width, dims.height) || (byteSize ? U.formatBytes(byteSize) : ext.toUpperCase()),
        width: dims.width,
        height: dims.height,
        mimeType: ct,
      }],
      sizeBytes: byteSize,
      source: 'webRequest',
      site,
      author: '',
      authorName: '',
      postId: '',
      postUrl: '',
      caption: '',
      filename: U.sanitizeFilename(`media_${xKey?.mediaId || Date.now()}.${ext}`, ext),
      needsResolve: false,
      isAuxiliary: false,
      orderIndex: 100000 + getTabWebMap(tabId).size,
      discoveredAt: Date.now(),
    };

    const map = getTabWebMap(tabId);
    const prev = map.get(id);
    map.set(id, prev ? U.mergeMediaItems(prev, item) : item);

    const existingSnap = contentSnapshotByTab.get(tabId);
    if (xKey && isHls) {
      const hasInSnap = existingSnap?.items?.some((it) => it.id === id && !it.needsResolve);
      if (!hasInSnap) scheduleNudgeScan(tabId);
    }
    if (existingSnap) {
      const merged = mergeWithWebRequest(tabId, existingSnap);
      broadcastMediaUpdated(tabId, merged);
    }
  },
  {
    urls: ['http://*/*', 'https://*/*'],
    types: ['media', 'xmlhttprequest', 'other', 'image'],
  },
  ['responseHeaders']
);

async function ensureContentScripts(tabId) {
  let tab;
  try {
    tab = await ext.tabs.get(tabId);
  } catch {
    return { supported: false, error: 'Aba não encontrada.' };
  }

  if (!tab || !isSupportedHttpUrl(tab.url)) {
    return { supported: false, url: tab?.url || '', title: tab?.title || '' };
  }

  try {
    const ping = await ext.tabs.sendMessage(tabId, { type: 'PING' });
    if (ping?.ok) return { supported: true, tab };
  } catch {
    // Content script not injected yet (e.g. tab opened prior to extension load)
  }

  try {
    await ext.scripting.executeScript({
      target: { tabId },
      files: ['content/page-hook.js'],
      world: 'MAIN',
    });
    await ext.scripting.executeScript({
      target: { tabId },
      files: [
        'shared/browser-compat.js',
        'shared/site-registry.js',
        'shared/media-utils.js',
        'content/adapters/x-adapter.js',
        'content/adapters/youtube-adapter.js',
        'content/adapters/xvideos-adapter.js',
        'content/adapters/instagram-adapter.js',
        'content/adapters/suno-adapter.js',
        'content/adapters/universal-video-adapter.js',
        'content/adapters/generic-adapter.js',
        'content/x-post-capture.js',
        'content/media-detector.js',
      ],
      world: 'ISOLATED',
    });
    await new Promise((r) => setTimeout(r, 260));
    return { supported: true, tab };
  } catch (err) {
    return { supported: false, url: tab.url, title: tab.title, error: String(err?.message || err) };
  }
}

async function queryTabMedia(tabId, messageType) {
  const status = await ensureContentScripts(tabId);
  if (!status.supported) {
    return {
      supported: false,
      tabId,
      pageUrl: status.url || '',
      pageTitle: status.title || '',
      error: status.error || 'Página interna do navegador não pode ser inspecionada.',
      items: [],
    };
  }

  try {
    const contentPayload = await ext.tabs.sendMessage(tabId, { type: messageType || 'GET_MEDIA' });
    if (contentPayload) {
      contentSnapshotByTab.set(tabId, contentPayload);
      const merged = mergeWithWebRequest(tabId, contentPayload);
      await syncRefererRulesForPayload(merged);
      updateActionBadge(tabId, merged.items);
      return { supported: true, pageFaviconUrl: status.tab?.favIconUrl || '', ...merged };
    }
  } catch (err) {
    return {
      supported: false,
      tabId,
      pageUrl: status.tab?.url || '',
      pageTitle: status.tab?.title || '',
      pageFaviconUrl: status.tab?.favIconUrl || '',
      error: String(err?.message || err),
      items: [],
    };
  }

  return { supported: true, pageFaviconUrl: status.tab?.favIconUrl || '', ...mergeWithWebRequest(tabId, contentSnapshotByTab.get(tabId)) };
}

async function resolveTargetTabId(providedTabId) {
  if (typeof providedTabId === 'number' && providedTabId > 0) return providedTabId;
  const [active] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
  return active?.id || null;
}

async function openGalleryForTab(tabId, opts = {}) {
  const resolved = await resolveTargetTabId(tabId);
  const qs = new URLSearchParams({ mode: 'tab' });
  if (resolved) qs.set('tabId', String(resolved));
  if (opts.view) qs.set('view', opts.view);
  if (opts.action) qs.set('action', opts.action);
  const url = ext.runtime.getURL(`ui/gallery.html?${qs.toString()}`);
  await ext.tabs.create({ url });
}

async function getDownloadSettings(override) {
  const stored = await ext.storage.local.get({
    baseSubfolder: 'iBaixador',
    organizeBySite: true,
    organizeByAuthor: false,
    saveAs: false,
    favoriteAutoDownload: 'demand',
    useBrowserCookies: false,
  });
  return { ...stored, ...(override || {}) };
}

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'CONTENT_MEDIA_UPDATED' && sender.tab?.id) {
    const tabId = sender.tab.id;
    const payload = msg.payload;
    if (payload) {
      if (payload.contextKey) lastContextByTab.set(tabId, payload.contextKey);
      contentSnapshotByTab.set(tabId, payload);
      const merged = mergeWithWebRequest(tabId, payload);
      (async () => {
        await syncRefererRulesForPayload(merged);
        broadcastMediaUpdated(tabId, merged);
      })();
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'TAB_CONTEXT_RESET' && sender.tab?.id) {
    const tabId = sender.tab.id;
    const newCtx = msg.payload?.contextKey || '';
    const prevCtx = lastContextByTab.get(tabId);
    if (prevCtx !== newCtx) {
      lastContextByTab.set(tabId, newCtx);
      webRequestStore.delete(tabId);
      contentSnapshotByTab.delete(tabId);
      dismissedByTab.delete(tabId);
      updateActionBadge(tabId, []);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'GET_TAB_MEDIA' || msg.type === 'RESCAN_TAB' || msg.type === 'CLEAR_TAB') {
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
        contentSnapshotByTab.delete(tabId);
        dismissedByTab.delete(tabId);
      }
      const data = await queryTabMedia(tabId, cmdMap[msg.type]);
      sendResponse(data);
    })();
    return true;
  }

  if (msg.type === 'REMOVE_TAB_ITEMS') {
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
          contentSnapshotByTab.set(tabId, updated);
          snap = updated;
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
    (async () => {
      try {
        const url = msg.url;
        if (!url || typeof url !== 'string') {
          sendResponse({ ok: false, error: 'URL inválida para download.' });
          return;
        }
        const settings = await getDownloadSettings(msg.settings);
        const saveAs = msg.saveAs !== undefined ? Boolean(msg.saveAs) : Boolean(settings.saveAs);
        const item = msg.item || { url, filename: msg.filename };
        const segs = U.buildDownloadSegments({ ...item, url }, {
          baseSubfolder: msg.useSubfolder === false ? '' : settings.baseSubfolder,
          organizeBySite: msg.useSubfolder === false ? false : settings.organizeBySite !== false,
          organizeByAuthor: Boolean(settings.organizeByAuthor),
          useCustomRoot: false,
        });
        let filename = msg.item
          ? segs.relativePath
          : U.sanitizeFilename(msg.filename || 'media', U.getExtensionFromUrlOrMime(url));

        let downloadTargetUrl = url;
        const sunoClipId = String(msg.sunoClipId || item.sunoClipId || '');
        if (sunoClipId) {
          const decrypted = await downloadSunoDecryptedDataUrl({
            clipId: sunoClipId,
            url: /^https?:\/\//i.test(url) ? url : '',
          });
          downloadTargetUrl = decrypted.dataUrl;
          if (decrypted.ext && item.ext && decrypted.ext !== item.ext) {
            item.ext = decrypted.ext;
            item.filename = String(item.filename || segs.filename || 'audio').replace(
              /\.[a-z0-9]{2,5}$/i,
              `.${decrypted.ext}`
            );
            segs.filename = segs.filename.replace(/\.[a-z0-9]{2,5}$/i, `.${decrypted.ext}`);
            filename = filename.replace(/\.[a-z0-9]{2,5}$/i, `.${decrypted.ext}`);
          }
        }

        const isHttpImage =
          /^https?:\/\//i.test(url) &&
          (item.kind === 'image' ||
            /\.(jpe?g|png|webp|avif|gif)(?:[?#]|$)/i.test(url) ||
            (item.ext && ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif'].includes(item.ext.toLowerCase())));

        if (isHttpImage) {
          const parsedDl = U.safeParseUrl(url);
          const refererSrc = item.postUrl || item.pageUrl || '';
          if (refererSrc) {
            await ensureRefererRuleForUrl(url, refererSrc);
          }
          if (parsedDl && refererRuleByHost.has(parsedDl.hostname.toLowerCase())) {
            const dataUrl = await fetchImageDataUrlWithReferer(url, refererSrc);
            if (dataUrl) downloadTargetUrl = dataUrl;
          }
        }

        const downloadId = await startBrowserDownload({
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
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'DECRYPT_SUNO_AUDIO') {
    (async () => {
      try {
        const decrypted = await downloadSunoDecryptedDataUrl({
          clipId: msg.clipId || '',
          url: msg.url || '',
        });
        sendResponse({
          ok: true,
          dataUrl: decrypted.dataUrl,
          mimeType: decrypted.mimeType,
          ext: decrypted.ext,
          sourceUrl: decrypted.sourceUrl,
          byteLength: decrypted.byteLength,
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'FETCH_IMAGE_WITH_REFERER') {
    (async () => {
      const dataUrl = await fetchImageDataUrlWithReferer(msg.url, msg.referer || '');
      sendResponse(dataUrl ? { ok: true, dataUrl } : { ok: false });
    })();
    return true;
  }

  if (msg.type === 'CAPTURE_VISIBLE_TAB') {
    (async () => {
      try {
        const windowId = sender.tab?.windowId ?? ext.windows.WINDOW_ID_CURRENT;
        const last = lastCaptureByWindow.get(windowId) || 0;
        const waitMs = 540 - (Date.now() - last);
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        lastCaptureByWindow.set(windowId, Date.now());
        const dataUrl = await ext.tabs.captureVisibleTab(windowId, { format: 'png' });
        sendResponse({ ok: true, dataUrl });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg.type === 'SHOW_DOWNLOAD_IN_FOLDER') {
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
    (async () => {
      try {
        const rec = msg.record;
        if (!rec || !rec.id) {
          sendResponse({ ok: false, error: 'Registro inválido.' });
          return;
        }
        let thumbDataUrl = rec.thumbDataUrl || '';
        if (!thumbDataUrl && rec.previewUrl) {
          thumbDataUrl = await generateOfflineThumbnail(rec.previewUrl, 480);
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
          const segs = U.buildDownloadSegments({
            id: saved.id,
            kind: saved.kind,
            url: saved.mediaUrl,
            site: saved.siteDomain || saved.siteKey,
            author: saved.author,
            postId: saved.postId,
            ext: saved.ext,
            filename: saved.filename,
          }, {
            baseSubfolder: settings.baseSubfolder,
            organizeBySite: settings.organizeBySite !== false,
            organizeByAuthor: Boolean(settings.organizeByAuthor),
            useCustomRoot: false,
          });
          try {
            let targetUrl = saved.mediaUrl;
            if (saved.sunoClipId) {
              const decrypted = await downloadSunoDecryptedDataUrl({
                clipId: saved.sunoClipId,
                url: saved.mediaUrl,
              });
              targetUrl = decrypted.dataUrl;
              if (decrypted.ext) {
                segs.filename = segs.filename.replace(/\.[a-z0-9]{2,5}$/i, `.${decrypted.ext}`);
                segs.relativePath = segs.relativePath.replace(/\.[a-z0-9]{2,5}$/i, `.${decrypted.ext}`);
              }
            }
            const downloadId = await startBrowserDownload({
              url: targetUrl,
              filename: segs.relativePath,
              conflictAction: 'uniquify',
              saveAs: false,
            });
            await recordDownload({
              id: saved.id,
              url: saved.mediaUrl,
              siteKey: segs.siteKey,
              filename: segs.filename,
              localPath: segs.relativePath,
              downloadId,
              downloadedAt: Date.now(),
            });
          } catch {
            // Auto-download failed silently; favorite link + thumb are safely stored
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
    (async () => {
      const tabId = msg.tabId || sender.tab?.id;
      await openGalleryForTab(tabId, { view: msg.view, action: msg.action });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'OPEN_SIDE_PANEL') {
    (async () => {
      try {
        const tabId = await resolveTargetTabId(msg.tabId);
        if (ext.sidebarAction?.open) {
          await ext.sidebarAction.open();
          sendResponse({ ok: true });
          return;
        }
        if (tabId && ext.sidePanel?.open) {
          await ext.sidePanel.open({ tabId });
          sendResponse({ ok: true });
          return;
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
    (async () => {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (tabId && msg.url && isSupportedHttpUrl(msg.url)) {
        await ext.tabs.update(tabId, { url: msg.url });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'HELPER_HEALTH') {
    fetchHelperJson('/health', { method: 'GET' }, 2500).then(sendResponse);
    return true;
  }

  if (msg.type === 'HELPER_PROBE') {
    (async () => {
      const settings = await getDownloadSettings();
      const useCookies = msg.useCookies !== undefined ? Boolean(msg.useCookies) : Boolean(settings.useBrowserCookies);
      const data = await fetchHelperJson(
        '/probe',
        {
          method: 'POST',
          body: JSON.stringify({
            url: msg.url,
            fallbackUrl: msg.fallbackUrl || '',
            useCookies,
            cookieBrowser: B.getCookieBrowserId(),
            forceRefresh: Boolean(msg.forceRefresh),
          }),
        },
        30000
      );
      sendResponse(data);
    })();
    return true;
  }

  if (msg.type === 'HELPER_DOWNLOAD') {
    (async () => {
      const settings = await getDownloadSettings(msg.settings);
      const useCookies = msg.useCookies !== undefined ? Boolean(msg.useCookies) : Boolean(settings.useBrowserCookies);
      const payload = {
        url: msg.url,
        fallbackUrl: msg.fallbackUrl || '',
        preset: msg.preset || 'best',
        height: Number(msg.height) || 0,
        audioOnly: Boolean(msg.audioOnly),
        baseSubfolder: settings.baseSubfolder ?? 'iBaixador',
        organizeBySite: settings.organizeBySite !== false,
        organizeByAuthor: Boolean(settings.organizeByAuthor),
        siteKey: msg.siteKey || 'site',
        author: msg.author || '',
        filenameStem: msg.filenameStem || '',
        useCookies,
        cookieBrowser: B.getCookieBrowserId(),
      };
      if (msg.clipStart !== undefined && msg.clipStart !== null) {
        payload.clipStart = Number(msg.clipStart);
      }
      if (msg.clipEnd !== undefined && msg.clipEnd !== null) {
        payload.clipEnd = Number(msg.clipEnd);
      }
      if (msg.directClip) {
        payload.directClip = true;
      }
      const data = await fetchHelperJson(
        '/download',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
        8000
      );
      sendResponse(data);
    })();
    return true;
  }

  if (msg.type === 'HELPER_JOB_STATUS') {
    (async () => {
      const data = await fetchHelperJson(`/jobs/${encodeURIComponent(msg.jobId || '')}`, { method: 'GET' }, 3000);
      if (data?.ok && data.job?.status === 'done' && msg.itemId && !msg.skipRecord) {
        await recordDownload({
          id: msg.itemId,
          url: msg.url || '',
          siteKey: msg.siteKey || 'site',
          filename: data.job.filename || '',
          localPath: data.job.outputPath || data.job.relativePath || '',
          downloadId: null,
          downloadedAt: Date.now(),
        }).catch(() => {});
        ext.runtime.sendMessage({ type: 'FAVORITES_UPDATED' }).catch(() => {});
      }
      sendResponse(data);
    })();
    return true;
  }

  if (msg.type === 'HELPER_CANCEL_JOB') {
    fetchHelperJson(`/jobs/${encodeURIComponent(msg.jobId || '')}/cancel`, { method: 'POST', body: '{}' }, 3000).then(sendResponse);
    return true;
  }

  if (msg.type === 'HELPER_OPEN_FILE') {
    fetchHelperJson(
      '/open-file',
      { method: 'POST', body: JSON.stringify({ path: msg.path || '' }) },
      4000
    ).then(sendResponse);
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
  webRequestStore.delete(tabId);
  lastContextByTab.delete(tabId);
  contentSnapshotByTab.delete(tabId);
  dismissedByTab.delete(tabId);
  if (nudgeTimers.has(tabId)) {
    clearTimeout(nudgeTimers.get(tabId));
    nudgeTimers.delete(tabId);
  }
});

ext.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    const newCtx = U.getContextKey(changeInfo.url);
    const prevCtx = lastContextByTab.get(tabId);
    if (prevCtx && prevCtx !== newCtx) {
      lastContextByTab.set(tabId, newCtx);
      webRequestStore.delete(tabId);
      contentSnapshotByTab.delete(tabId);
      dismissedByTab.delete(tabId);
      updateActionBadge(tabId, []);
    }
  }
});
