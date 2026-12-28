import { inspectHlsManifest } from '../shared/hls-downloader.js';
import { readTextWithLimit, safeMediaFetch } from '../shared/tab-fetch.js';
import { getRegistrableDomainRough, sanitizePayloadPostUrls } from './dnr-rules.js';
import { isRecordingActiveStatus } from './recording-manager.js';

const LIVE_HINT_URL_RE = /live-hls|live-fhls|llhls|amlst:|stream\.mux\.com|usher\.ttvnw\.net|\/live\//i;


export function getHeaderValue(headers, name) {
  if (!Array.isArray(headers)) return '';
  const target = name.toLowerCase();
  for (const h of headers) {
    if (h?.name && h.name.toLowerCase() === target) {
      return h.value || '';
    }
  }
  return '';
}

export function isSupportedHttpUrl(url) {
  return typeof url === 'string' && (url.startsWith('http://') || url.startsWith('https://'));
}

export function createTabMediaManager({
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
  fetchViaTab,
}) {
function getOrCreateTabStreamState(tabId) {
  let st = tabStreamState.get(tabId);
  if (!st) {
    st = {
      masterHlsUrl: '',
      masterIsTrueMaster: false,
      latestVideoSubPlaylistUrl: '',
      latestAudioSubPlaylistUrl: '',
      liveSubPlaylistUrls: new Map(), // pathKey -> { url, isAudio, updatedAt }
      manifestHosts: new Set(),
      manifestPrefixes: new Set(),
      lastManifestAt: 0,
      isLiveHint: false,
      hlsStreamMode: 'unknown', // 'unknown' | 'live' | 'vod'
      vodDurationMs: 0,
      hlsVariants: [],
      requiresMseCapture: false,
      probedManifestUrls: new Set(),
      probingManifestUrls: new Set(),
      segmentTemplates: new Set(),
      xhrBursts: new Map(), // key -> { urls: Set<string>, itemIds: string[], firstAt: number, lastAt: number }
    };
    tabStreamState.set(tabId, st);
  }
  return st;
}

const SKIP_HLS_PROBE_HOST_RE = /(?:^|\.)(?:googlevideo\.com|twimg\.com|x\.com|twitter\.com|instagram\.com|cdninstagram\.com|fbcdn\.net|suno\.com|suno\.ai)$/i;

function purgeStreamChunksFromWebStore(tabId, st) {
  const map = webRequestStore.get(tabId);
  if (!map || map.size === 0 || !st) return false;
  let removed = false;
  for (const [id, item] of [...map.entries()]) {
    if (!item) continue;
    const isHlsItem = item.ext === 'm3u8' || Boolean(item.hlsUrl);
    if (st.requiresMseCapture && isHlsItem) {
      map.delete(id);
      removed = true;
      continue;
    }
    if (item.source === 'webRequest' && !isHlsItem && (item.kind === 'video' || item.kind === 'audio')) {
      const u = U.safeParseUrl(item.url);
      const hostLow = u ? u.hostname.toLowerCase() : '';
      let matchesPrefix = false;
      for (const pfx of st.manifestPrefixes) {
        if (item.url.startsWith(pfx)) {
          matchesPrefix = true;
          break;
        }
      }
      const sizeBytes = Number(item.sizeBytes) || 0;
      const matchesHost = Boolean(hostLow && st.manifestHosts.has(hostLow) && (sizeBytes === 0 || sizeBytes < 16 * 1024 * 1024));
      if (matchesPrefix || matchesHost) {
        map.delete(id);
        removed = true;
      }
    }
  }
  return removed;
}

async function probeHlsManifestOnTab(tabId, rawUrl) {
  if (tabId < 0 || !rawUrl || typeof rawUrl !== 'string') return;
  if (!U.isSafeHttpUrl(rawUrl)) return;
  const u = U.safeParseUrl(rawUrl);
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return;
  if (/(?:^|\/)ping\.m3u8$/i.test(u.pathname)) return;
  if (SKIP_HLS_PROBE_HOST_RE.test(u.hostname.toLowerCase())) return;
  if (U.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(rawUrl)) return;

  const cleanUrl = U.cleanHlsPlaylistUrl ? U.cleanHlsPlaylistUrl(rawUrl) : rawUrl;
  const st = getOrCreateTabStreamState(tabId);
  if (st.probedManifestUrls.has(cleanUrl) || st.probingManifestUrls.has(cleanUrl)) return;
  if (st.probedManifestUrls.size >= 16) return;

  st.probingManifestUrls.add(cleanUrl);
  let text = '';
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 4500);
  try {
    await ensurePrivateNetworkBlockDnrRules();
    const tabRes = await fetchViaTab(tabId, {
      url: cleanUrl,
      responseType: 'text',
      timeoutMs: 4500,
      passiveProbe: true,
    });
    if (tabRes?.ok && typeof tabRes.text === 'string') {
      text = tabRes.text.slice(0, 512 * 1024);
    } else if (!tabRes?.tabGone) {
      const liveTab = await ext.tabs.get(tabId).catch(() => null);
      if (liveTab && U.isSafeHttpUrl(liveTab.url || '')) {
        const res = await safeMediaFetch(
          cleanUrl,
          { signal: ctrl.signal, cache: 'no-store', credentials: 'omit' },
          { allowPrivateNetwork: false }
        );
        if (res?.ok) {
          text = await readTextWithLimit(res, 512 * 1024);
        }
      }
    }
  } catch {
    // ignore transient probe errors
  } finally {
    clearTimeout(tid);
    st.probingManifestUrls.delete(cleanUrl);
    st.probedManifestUrls.add(cleanUrl);
  }

  if (!text || !text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) return;
  if (tabStreamState.get(tabId) !== st) return; // tab navigated away

  const info = inspectHlsManifest(text, cleanUrl);
  if (!info.isHls) return;

  let changed = false;
  for (const h of info.segmentHosts || []) {
    if (st.manifestHosts.size >= 32) break;
    if (h && !st.manifestHosts.has(h)) {
      st.manifestHosts.add(h);
      changed = true;
    }
  }
  for (const pfx of info.segmentPrefixes || []) {
    if (st.manifestPrefixes.size >= 32) break;
    if (pfx && !st.manifestPrefixes.has(pfx)) {
      st.manifestPrefixes.add(pfx);
      changed = true;
    }
  }

  if (info.isObfuscatedOrEncrypted) {
    if (!st.requiresMseCapture) {
      st.requiresMseCapture = true;
      changed = true;
    }
    if (!info.isVod && !st.isLiveHint) {
      st.isLiveHint = true;
      changed = true;
    }
  } else if (info.isMaster) {
    const builtVariants = [];
    const seenRes = new Set();
    for (const s of info.streams || []) {
      if (!s?.url) continue;
      let w = 0;
      let h = 0;
      if (s.resolution && s.resolution.includes('x')) {
        const parts = s.resolution.toLowerCase().split('x').map((n) => parseInt(n, 10));
        if (parts[0] > 0 && parts[1] > 0) {
          w = parts[0];
          h = parts[1];
        }
      }
      const dedupKey = h ? `h:${h}` : `u:${s.url}`;
      if (seenRes.has(dedupKey)) continue;
      seenRes.add(dedupKey);
      builtVariants.push({
        url: s.url,
        hlsMasterUrl: cleanUrl,
        label: h ? `${h}p MP4 (HLS)` : 'Melhor MP4 (HLS)',
        width: w,
        height: h,
        ext: 'mp4',
        mimeType: 'video/mp4',
      });
    }
    if (builtVariants.length > 0 && st.hlsVariants.length === 0) {
      st.hlsVariants = builtVariants;
      changed = true;
    }
    if (info.streams?.[0]?.url) {
      const childHost = U.safeParseUrl(info.streams[0].url)?.hostname || '';
      const masterReg = getRegistrableDomainRough(u.hostname);
      const childReg = getRegistrableDomainRough(childHost);
      if (masterReg && childReg && masterReg === childReg) {
        probeHlsManifestOnTab(tabId, info.streams[0].url).catch(() => {});
      }
    }
  } else if (info.isVod) {
    if (st.hlsStreamMode !== 'vod' || st.isLiveHint) {
      st.hlsStreamMode = 'vod';
      st.isLiveHint = false;
      changed = true;
    }
    if (info.durationMs > 0 && info.durationMs > (st.vodDurationMs || 0)) {
      st.vodDurationMs = info.durationMs;
      changed = true;
    }
  } else if (info.isLive) {
    if (st.hlsStreamMode !== 'live' || !st.isLiveHint) {
      st.hlsStreamMode = 'live';
      st.isLiveHint = true;
      changed = true;
    }
  }

  const purged = purgeStreamChunksFromWebStore(tabId, st);
  if (changed || purged) {
    const snap = contentSnapshotByTab.get(tabId);
    if (snap) {
      broadcastMediaUpdated(tabId, mergeWithWebRequest(tabId, snap));
    }
  }
}

function getLiveSubPlaylistsList(st, excludeUrl = '') {
  if (!st?.liveSubPlaylistUrls || st.liveSubPlaylistUrls.size === 0) return [];
  return [...st.liveSubPlaylistUrls.values()]
    .filter((entry) => entry?.url && entry.url !== excludeUrl)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 6)
    .map(({ url, isAudio }) => ({ url, isAudio: Boolean(isAudio) }));
}

function registerManifestOnTab(tabId, url, isHls, { canProbe = true } = {}) {
  if (!U.isSafeHttpUrl(url)) return null;
  const u = U.safeParseUrl(url);
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
  if (/(?:^|\/)ping\.m3u8$/i.test(u.pathname)) return null;
  const st = getOrCreateTabStreamState(tabId);
  if (st.manifestHosts.size < 32) st.manifestHosts.add(u.hostname.toLowerCase());
  const lastSlash = u.pathname.lastIndexOf('/');
  const dirPath = lastSlash >= 0 ? u.pathname.slice(0, lastSlash + 1) : '/';
  if (st.manifestPrefixes.size < 32) st.manifestPrefixes.add(`${u.origin}${dirPath}`);
  st.lastManifestAt = Date.now();
  if (LIVE_HINT_URL_RE.test(url)) {
    st.isLiveHint = true;
  }
  if (isHls && U.isMouflonHlsUrl && U.isMouflonHlsUrl(url)) {
    st.isLiveHint = true;
    st.requiresMseCapture = true;
    return st;
  }
  if (isHls) {
    const hadHlsReloadParams = /[?&]_HLS_(?:msn|part|skip)=/i.test(url);
    const isAudio = Boolean(U.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(url));
    const isSubRaw =
      hadHlsReloadParams ||
      isAudio ||
      Boolean(U.isSubPlaylistHlsUrl && U.isSubPlaylistHlsUrl(url));
    const cleanUrl = U.cleanHlsPlaylistUrl ? U.cleanHlsPlaylistUrl(url) : url;
    if (isSubRaw) {
      const pathKey = `${u.origin}${u.pathname}`;
      st.liveSubPlaylistUrls.set(pathKey, { url: cleanUrl, isAudio, updatedAt: Date.now() });
      if (st.liveSubPlaylistUrls.size > 8) {
        let oldestKey = null;
        let oldestTs = Infinity;
        for (const [k, entry] of st.liveSubPlaylistUrls.entries()) {
          if ((entry?.updatedAt || 0) < oldestTs) {
            oldestTs = entry?.updatedAt || 0;
            oldestKey = k;
          }
        }
        if (oldestKey !== null) st.liveSubPlaylistUrls.delete(oldestKey);
      }
      if (isAudio) {
        st.latestAudioSubPlaylistUrl = cleanUrl;
        return st;
      }
      st.latestVideoSubPlaylistUrl = cleanUrl;
    }
    const prevIsMaster = Boolean(
      st.masterIsTrueMaster && st.masterHlsUrl && (!U.isMasterHlsUrl || U.isMasterHlsUrl(st.masterHlsUrl))
    );
    if (!st.masterHlsUrl || !isSubRaw || !prevIsMaster) {
      st.masterHlsUrl = cleanUrl;
      st.masterIsTrueMaster = !isSubRaw;
    }
    if (!st.requiresMseCapture && canProbe) {
      probeHlsManifestOnTab(tabId, cleanUrl).catch(() => {});
    }
  }
  return st;
}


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

const MAX_WEB_REQUEST_ITEMS_PER_TAB = 1500;
const MAX_XHR_BURSTS_PER_TAB = 120;

function getTabWebMap(tabId) {
  let map = webRequestStore.get(tabId);
  if (!map) {
    map = new Map();
    webRequestStore.set(tabId, map);
  }
  if (map.size >= MAX_WEB_REQUEST_ITEMS_PER_TAB) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  return map;
}

function updateActionBadge(tabId, items) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const activeRec = activeRecordingsByTab.get(tabId);
  if (activeRec && isRecordingActiveStatus(activeRec.status)) {
    ext.action.setBadgeBackgroundColor({ tabId, color: '#ef4444' }).catch(() => {});
    ext.action.setBadgeTextColor?.({ tabId, color: '#ffffff' })?.catch?.(() => {});
    ext.action.setBadgeText({ tabId, text: 'REC' }).catch(() => {});
    return;
  }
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
  const st = tabStreamState.get(tabId);
  const mergedMap = new Map();

  const urlToCanonicalId = new Map();
  const indexItemUrls = (it) => {
    if (!it || !it.id) return;
    const keys = [it.url, it.hlsUrl];
    if (Array.isArray(it.variants)) {
      for (const v of it.variants) {
        if (v?.url) keys.push(v.url);
      }
    }
    for (const rawU of keys) {
      if (typeof rawU === 'string' && /^https?:\/\//i.test(rawU)) {
        const nk = U.normalizeUrlKey(rawU);
        if (nk && !urlToCanonicalId.has(nk)) urlToCanonicalId.set(nk, it.id);
      }
    }
  };

  for (const item of payload.items || []) {
    if (!item || !item.id) continue;
    if (dismissed && dismissed.has(item.id)) continue;
    mergedMap.set(item.id, item);
    indexItemUrls(item);
  }

  const foundPrimary = [...mergedMap.values()].find((it) => it.engine === 'mse' && it.isPrimaryVideo);
  const primaryVideo = foundPrimary ? { ...foundPrimary } : null;
  if (primaryVideo) {
    if (!primaryVideo.durationMs && st?.vodDurationMs > 0) {
      primaryVideo.durationMs = st.vodDurationMs;
    }
    if (st?.requiresMseCapture) {
      primaryVideo.hlsUrl = '';
      primaryVideo.fallbackHlsUrl = '';
      if (st.hlsStreamMode === 'vod') {
        primaryVideo.isLiveStream = false;
        primaryVideo.hlsKnownVod = true;
      } else {
        primaryVideo.isLiveStream = Boolean(st.isLiveHint || primaryVideo.isLiveStream || !primaryVideo.durationMs);
      }
      mergedMap.set(primaryVideo.id, primaryVideo);
    } else if (st?.masterHlsUrl) {
      const masterIsBetter =
        !primaryVideo.hlsUrl ||
        (U.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(primaryVideo.hlsUrl)) ||
        (st.masterIsTrueMaster && U.isMasterHlsUrl && U.isMasterHlsUrl(st.masterHlsUrl)) ||
        (U.isMasterHlsUrl && !U.isMasterHlsUrl(primaryVideo.hlsUrl));
      if (masterIsBetter) {
        primaryVideo.hlsUrl = st.masterHlsUrl;
      }
      if (st.latestVideoSubPlaylistUrl && st.latestVideoSubPlaylistUrl !== primaryVideo.hlsUrl) {
        primaryVideo.fallbackHlsUrl = st.latestVideoSubPlaylistUrl;
      }
      const liveSubs = getLiveSubPlaylistsList(st, primaryVideo.hlsUrl);
      if (liveSubs.length > 0) {
        primaryVideo.liveSubPlaylists = liveSubs;
      }
      if (st.hlsStreamMode === 'vod') {
        primaryVideo.hlsKnownVod = true;
        primaryVideo.isLiveStream = false;
        if (st.hlsVariants?.length > 0) {
          const existingVars = Array.isArray(primaryVideo.variants) ? primaryVideo.variants : [];
          const hasProbedHlsVariants = existingVars.some((v) => v?.hlsMasterUrl && Number(v?.bitrate) > 0);
          if (existingVars.length === 0 || !hasProbedHlsVariants) {
            const directFallbacks = existingVars.filter(
              (v) => v?.url && !String(v.url).includes('.m3u8') && !v.hlsMasterUrl
            );
            primaryVideo.variants = [...st.hlsVariants, ...directFallbacks];
          }
        }
      } else if (st.hlsStreamMode === 'live' || st.isLiveHint || !primaryVideo.durationMs) {
        primaryVideo.isLiveStream = true;
      }
      mergedMap.set(primaryVideo.id, primaryVideo);
    } else if (st?.hlsStreamMode === 'vod') {
      primaryVideo.hlsKnownVod = true;
      primaryVideo.isLiveStream = false;
      mergedMap.set(primaryVideo.id, primaryVideo);
    } else if (st?.isLiveHint && !primaryVideo.durationMs) {
      primaryVideo.isLiveStream = true;
      mergedMap.set(primaryVideo.id, primaryVideo);
    }
  }

  if (webMap && webMap.size > 0) {
    for (const [id, netItem] of webMap.entries()) {
      if (dismissed && dismissed.has(id)) continue;
      const isHlsCandidate = netItem.ext === 'm3u8' || Boolean(netItem.hlsUrl);
      if (isHlsCandidate && st?.requiresMseCapture) continue;
      const netUrlKey = typeof netItem.url === 'string' && /^https?:\/\//i.test(netItem.url)
        ? U.normalizeUrlKey(netItem.url)
        : '';
      const canonicalId = (mergedMap.has(id) ? id : (netUrlKey && urlToCanonicalId.get(netUrlKey))) || '';
      const existing = canonicalId ? mergedMap.get(canonicalId) : null;
      if (existing) {
        mergedMap.set(canonicalId, { ...U.mergeMediaItems(existing, netItem), id: canonicalId });
      } else {
        if (isHlsCandidate && primaryVideo) {
          const candHls = netItem.hlsUrl || netItem.url;
          const shouldUpgrade =
            !primaryVideo.hlsUrl ||
            (candHls && U.isMasterHlsUrl && U.isMasterHlsUrl(candHls) && !U.isMasterHlsUrl(primaryVideo.hlsUrl));
          if (shouldUpgrade && candHls) {
            primaryVideo.hlsUrl = candHls;
          }
          if (st?.hlsStreamMode === 'vod') {
            primaryVideo.hlsKnownVod = true;
            primaryVideo.isLiveStream = false;
            if ((!primaryVideo.variants || primaryVideo.variants.length === 0) && st.hlsVariants?.length > 0) {
              primaryVideo.variants = st.hlsVariants;
            }
          } else if (st?.isLiveHint || netItem.isLiveStream || !primaryVideo.durationMs) {
            primaryVideo.isLiveStream = true;
          }
          mergedMap.set(primaryVideo.id, primaryVideo);
          continue;
        }
        // Collapse non-master HLS sub-playlists when master playlist is known for this tab
        if (
          isHlsCandidate &&
          st?.masterHlsUrl &&
          netItem.url !== st.masterHlsUrl &&
          U.isSubPlaylistHlsUrl &&
          U.isSubPlaylistHlsUrl(netItem.url)
        ) {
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
          if (isHlsCandidate && st?.hlsStreamMode === 'vod') {
            mergedMap.set(id, {
              ...netItem,
              hlsKnownVod: true,
              isLiveStream: false,
              durationMs: netItem.durationMs || st.vodDurationMs || 0,
              variants: netItem.variants?.length ? netItem.variants : (st.hlsVariants || []),
            });
          } else if (isHlsCandidate && st?.hlsStreamMode === 'live') {
            mergedMap.set(id, { ...netItem, isLiveStream: true });
          } else {
            mergedMap.set(id, netItem);
          }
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
  ext.runtime.sendMessage({
    type: 'MEDIA_UPDATED',
    tabId,
    payload: mergedPayload,
  }).catch(() => {});
}

const webRequestNotifyTimers = new Map(); // tabId -> timeoutId

function scheduleWebRequestBroadcast(tabId) {
  if (webRequestNotifyTimers.has(tabId)) return;
  const tid = setTimeout(() => {
    webRequestNotifyTimers.delete(tabId);
    const snap = contentSnapshotByTab.get(tabId);
    if (!snap) return;
    const merged = mergeWithWebRequest(tabId, snap);
    broadcastMediaUpdated(tabId, merged);
  }, 180);
  webRequestNotifyTimers.set(tabId, tid);
}


function handleResponseHeaders(details) {
    const { tabId, url, statusCode, responseHeaders, type: reqType } = details;
    if (tabId < 0 || !url) return;
    if (!U.isSafeHttpUrl(url)) return;
    const reqOrigin = details.initiator || details.documentUrl || details.originUrl || '';
    if (/^(?:chrome|moz)-extension:\/\//i.test(reqOrigin)) return;

    const ct = getHeaderValue(responseHeaders, 'content-type').toLowerCase().split(';')[0].trim();
    const lenStr = getHeaderValue(responseHeaders, 'content-length');
    const contentRange = getHeaderValue(responseHeaders, 'content-range');
    const byteSize = lenStr ? parseInt(lenStr, 10) || 0 : 0;

    // Suno-protected clips are fetched raw by the page player and would be
    // dropped by the generic filters: capture them so any played track is
    // listed (and downloadable) wherever it was played.
    const sunoProtected = U.extractSunoProtectedMedia(url);
    if (!sunoProtected) {
      if (statusCode !== 200 && statusCode !== 206) return;
      // Record manifest hosts/prefixes even for sub-playlists/DASH before filtering segments
      const isHlsManifest = ct.includes('mpegurl') || /\.m3u8(?:[?#]|$)/i.test(url);
      const isDashManifest = ct.includes('dash+xml') || /\.mpd(?:[?#]|$)/i.test(url);
      if (isHlsManifest || isDashManifest) {
        registerManifestOnTab(tabId, url, isHlsManifest, {
          canProbe: reqType === 'media' || reqType === 'xmlhttprequest',
        });
        if (isDashManifest) return;
      }
      if (U.isIgnoredMediaUrl(url)) return;
    }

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

    const streamSt = tabStreamState.get(tabId);
    if (!sunoProtected && isHls && streamSt) {
      const isSub = U.isSubPlaylistHlsUrl ? U.isSubPlaylistHlsUrl(url) : false;
      if (isSub && streamSt.masterHlsUrl && streamSt.masterHlsUrl !== url) {
        return;
      }
    }

    let burstEntryToTrack = null;
    if (!sunoProtected && !isHls && !isGifMime && (reqType === 'xmlhttprequest' || reqType === 'other')) {
      const isAvStreamChunk =
        ct === 'video/mp4' ||
        ct === 'audio/mp4' ||
        ct === 'audio/m4a' ||
        ct === 'audio/x-m4a' ||
        ct === 'video/webm' ||
        ct === 'audio/webm' ||
        /\.(?:mp4|m4a|m4v|webm)(?:[?#]|$)/i.test(url);

      if (isAvStreamChunk) {
        const parsedU = U.safeParseUrl(url);
        const hostLow = parsedU ? parsedU.hostname.toLowerCase() : '';
        const st = getOrCreateTabStreamState(tabId);

        // Case A: Active HLS/DASH manifest observed on this tab
        if (st.manifestHosts.size > 0) {
          if (byteSize === 0) return;
          if (hostLow && st.manifestHosts.has(hostLow)) return;
          for (const prefix of st.manifestPrefixes) {
            if (url.startsWith(prefix)) return;
          }
          if (statusCode === 206 && Boolean(contentRange)) return;
        }

        // Case B: Repeating numeric filename template detector (30s sliding window)
        const tpl = U.getStreamSegmentTemplate ? U.getStreamSegmentTemplate(url) : '';
        if (tpl) {
          const burstKey = `${ct || 'av'}|${tpl}`;
          if (st.segmentTemplates.has(burstKey)) return;

          const now = Date.now();
          let entry = st.xhrBursts.get(burstKey);
          if (!entry || (now - entry.lastAt) > 30000) {
            if (st.xhrBursts.size >= MAX_XHR_BURSTS_PER_TAB) {
              const oldestBurst = st.xhrBursts.keys().next().value;
              if (oldestBurst !== undefined) st.xhrBursts.delete(oldestBurst);
            }
            entry = { urls: new Set(), itemIds: [], firstAt: now, lastAt: now };
            st.xhrBursts.set(burstKey, entry);
          }
          entry.urls.add(url);
          entry.lastAt = now;

          const isBurst =
            (st.manifestHosts.size > 0 && entry.urls.size >= 2) ||
            (entry.urls.size >= 4 && (now - entry.firstAt) <= 15000);
          if (isBurst) {
            if (st.segmentTemplates.size >= 64) {
              const oldestTpl = st.segmentTemplates.values().next().value;
              if (oldestTpl !== undefined) st.segmentTemplates.delete(oldestTpl);
            }
            st.segmentTemplates.add(burstKey);
            const map = webRequestStore.get(tabId);
            if (map && entry.itemIds.length > 0) {
              let removed = false;
              for (const prevId of entry.itemIds) {
                if (map.delete(prevId)) removed = true;
              }
              if (removed) {
                const snap = contentSnapshotByTab.get(tabId);
                if (snap) {
                  broadcastMediaUpdated(tabId, mergeWithWebRequest(tabId, snap));
                }
              }
            }
            entry.itemIds = [];
            return;
          }
          burstEntryToTrack = entry;
        }
      }
    }

    if (sunoProtected) {
      if (statusCode !== 200 && statusCode !== 206 && !(statusCode === 403 && !sunoProtected.clipId)) {
        return;
      }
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
        ext.tabs.get(tabId)
          .then((tab) => {
            const h = U.safeParseUrl(tab?.url || '')?.hostname?.toLowerCase() || '';
            if (h === 'suno.com' || h.endsWith('.suno.com') || h === 'suno.ai' || h.endsWith('.suno.ai')) {
              registerSunoItem(sunoProtected.clipId);
            }
          })
          .catch(() => {});
      } else {
        // /api/forbidden: the id is the song page currently open in the tab.
        ext.tabs.get(tabId)
          .then((tab) => {
            const h = U.safeParseUrl(tab?.url || '')?.hostname?.toLowerCase() || '';
            if (h !== 'suno.com' && !h.endsWith('.suno.com') && h !== 'suno.ai' && !h.endsWith('.suno.ai')) return;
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
    const fileExt =
      U.getExtensionFromUrlOrMime(url, ct) ||
      (isHls ? 'm3u8' : kind === 'gif' ? 'gif' : kind === 'audio' ? 'mp3' : 'mp4');
    const dims = U.parseDimensionsFromUrl(url);
    const u = U.safeParseUrl(url);
    const site = xKey ? 'x.com' : (u ? u.hostname : '');

    const frameRefRaw =
      details.frameId > 0
        ? (details.documentUrl || details.originUrl || details.initiator || '')
        : '';
    const frameReferer = frameRefRaw && U.isSafeHttpUrl(frameRefRaw) ? frameRefRaw : '';

    const item = {
      id,
      kind,
      url,
      previewUrl: kind === 'gif' && !isHls ? url : '',
      posterUrl: '',
      hlsUrl: isHls ? url : '',
      frameReferer,
      mimeType: ct,
      ext: fileExt,
      width: dims.width,
      height: dims.height,
      durationMs: 0,
      variants: isHls ? [] : [{
        url,
        label: U.formatDimensions(dims.width, dims.height) || (byteSize ? U.formatBytes(byteSize) : fileExt.toUpperCase()),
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
      filename: U.sanitizeFilename(`media_${xKey?.mediaId || Date.now()}.${fileExt}`, fileExt),
      needsResolve: false,
      isAuxiliary: false,
      isLiveStream: Boolean(isHls && streamSt?.isLiveHint),
      orderIndex: 100000 + getTabWebMap(tabId).size,
      discoveredAt: Date.now(),
    };

    const map = getTabWebMap(tabId);
    const prev = map.get(id);
    map.set(id, prev ? U.mergeMediaItems(prev, item) : item);
    if (burstEntryToTrack && !burstEntryToTrack.itemIds.includes(id)) {
      burstEntryToTrack.itemIds.push(id);
    }

    const existingSnap = contentSnapshotByTab.get(tabId);
    if (xKey && isHls) {
      const hasInSnap = existingSnap?.items?.some((it) => it.id === id && !it.needsResolve);
      if (!hasInSnap) scheduleNudgeScan(tabId);
    }
    if (existingSnap) {
      scheduleWebRequestBroadcast(tabId);
    }
}
const ensureScriptsInFlight = new Map(); // tabId -> Promise

async function ensureContentScriptsInner(tabId) {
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
    if (ping?.ok) {
      if (!ping.hasMainHook) {
        const injected = await ext.scripting
          .executeScript({
            target: { tabId },
            files: ['content/page-hook.js'],
            world: 'MAIN',
          })
          .then(() => true)
          .catch(() => false);
        if (injected) {
          let frameSet = injectedMainHookByTab.get(tabId);
          if (!frameSet) {
            frameSet = new Set();
            injectedMainHookByTab.set(tabId, frameSet);
          }
          frameSet.add(0);
        }
      }
      return { supported: true, tab };
    }
  } catch {
    // Content script not injected yet (e.g. tab opened prior to extension load)
  }

  try {
    // Inject ISOLATED scripts first so media-detector arms its bootstrap listener, then MAIN hook
    const host = (U.safeParseUrl(tab.url || '')?.hostname || '').toLowerCase();
    const isolatedFiles = [
      'shared/browser-compat.js',
      'shared/site-registry.js',
      'shared/media-utils.js',
    ];
    if (U.isXHostname?.(host)) {
      isolatedFiles.push('content/adapters/x-adapter.js', 'content/x-post-capture.js');
    } else if (U.isInstagramHostname?.(host)) {
      isolatedFiles.push('content/adapters/instagram-adapter.js');
    } else if (U.isSunoHostname?.(host)) {
      isolatedFiles.push('content/adapters/suno-adapter.js');
    }
    isolatedFiles.push(
      'content/adapters/youtube-adapter.js',
      'content/adapters/xvideos-adapter.js',
      'content/adapters/universal-video-adapter.js',
      'content/adapters/generic-adapter.js',
      'content/media-detector.js'
    );
    await ext.scripting.executeScript({
      target: { tabId },
      files: isolatedFiles,
      world: 'ISOLATED',
    });
    await ext.scripting.executeScript({
      target: { tabId },
      files: ['content/page-hook.js'],
      world: 'MAIN',
    });
    let frameSet = injectedMainHookByTab.get(tabId);
    if (!frameSet) {
      frameSet = new Set();
      injectedMainHookByTab.set(tabId, frameSet);
    }
    frameSet.add(0);
    await new Promise((r) => setTimeout(r, 260));
    return { supported: true, tab };
  } catch (err) {
    return { supported: false, url: tab.url, title: tab.title, error: String(err?.message || err) };
  }
}

function ensureContentScripts(tabId) {
  if (!tabId) return Promise.resolve({ supported: false, error: 'Aba não encontrada.' });
  const existing = ensureScriptsInFlight.get(tabId);
  if (existing) return existing;
  const p = ensureContentScriptsInner(tabId).finally(() => {
    if (ensureScriptsInFlight.get(tabId) === p) {
      ensureScriptsInFlight.delete(tabId);
    }
  });
  ensureScriptsInFlight.set(tabId, p);
  return p;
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
    const rawContentPayload = await ext.tabs.sendMessage(tabId, { type: messageType || 'GET_MEDIA' });
    if (rawContentPayload) {
      const trustedTabUrl = status.tab?.url || '';
      const contentPayload = sanitizePayloadPostUrls(
        { ...rawContentPayload, pageUrl: trustedTabUrl || rawContentPayload.pageUrl || '' },
        trustedTabUrl
      );
      contentSnapshotByTab.set(tabId, contentPayload);
      const merged = mergeWithWebRequest(tabId, contentPayload);
      await syncRefererRulesForPayload(merged, trustedTabUrl);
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
  if (providedTabId !== null && providedTabId !== undefined && providedTabId !== '') {
    const n = Number(providedTabId);
    if (Number.isInteger(n) && n > 0) return n;
  }
  const [active] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
  if (active?.id && !isExtensionOriginUrl(active.url || '')) {
    return active.id;
  }
  const winTabs = await ext.tabs.query({ lastFocusedWindow: true }).catch(() => []);
  const candidate = (winTabs || [])
    .filter((t) => t && t.id && !isExtensionOriginUrl(t.url || '') && isSupportedHttpUrl(t.url || ''))
    .sort((a, b) => (Number(b.lastAccessed) || 0) - (Number(a.lastAccessed) || 0))[0];
  return candidate?.id || active?.id || null;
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


  function clearWebRequestNotifyTimer(tabId) {
    if (webRequestNotifyTimers.has(tabId)) {
      clearTimeout(webRequestNotifyTimers.get(tabId));
      webRequestNotifyTimers.delete(tabId);
    }
  }

  function clearNudgeTimer(tabId) {
    if (nudgeTimers.has(tabId)) {
      clearTimeout(nudgeTimers.get(tabId));
      nudgeTimers.delete(tabId);
    }
  }

  function clearTabTimers(tabId) {
    ensureScriptsInFlight.delete(tabId);
    clearWebRequestNotifyTimer(tabId);
    clearNudgeTimer(tabId);
  }

  return {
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
    handleResponseHeaders,
    ensureContentScripts,
    queryTabMedia,
    resolveTargetTabId,
    openGalleryForTab,
    clearWebRequestNotifyTimer,
    clearNudgeTimer,
    clearTabTimers,
  };
}
