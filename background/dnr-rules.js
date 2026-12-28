import { safeMediaFetch, readBytesWithLimit } from '../shared/tab-fetch.js';

// --- Dynamic DNR Referer Session Rules (hotlink protection bypass for thumbnails & images) ---
const REFERER_RULE_BASE_ID = 10001;
const ORIGIN_RULE_OFFSET = 100;
const REFERER_RULE_MAX = 60;
const PRIVATE_NET_BLOCK_RULE_IDS = [9901, 9902, 9903, 9904, 9905, 9906, 9907];
const YT_INNERTUBE_RULE_ID = 9950;
const YT_VISIONOS_RULE_ID = 9951;
const YT_MEDIA_IOS_RULE_ID = 9952;
const YT_MEDIA_VISIONOS_RULE_ID = 9953;
const SUNO_API_RULE_ID = 9954;
const SKIP_REFERER_HOSTS = new Set(['127.0.0.1', 'localhost', 'cdn.jsdelivr.net']);
const SKIP_REFERER_SUFFIXES = [
  '.twimg.com',
  'twimg.com',
  '.ytimg.com',
  'ytimg.com',
  '.ggpht.com',
  '.googleusercontent.com',
  '.googlevideo.com',
  'googlevideo.com',
];
const SHARED_EDGE_PARENT_SUFFIXES = [
  'blob.core.windows.net',
  'web.core.windows.net',
  'global.ssl.fastly.net',
  's3.amazonaws.com',
  'cloudflarestorage.com',
  'githubusercontent.com',
  'azurestaticapps.net',
  'azurewebsites.net',
  'cloudfunctions.net',
  'cdninstagram.com',
  'firebaseapp.com',
  'amazonaws.com',
  'cloudfront.net',
  'storage.googleapis.com',
  'googleapis.com',
  'akamaized.net',
  'herokuapp.com',
  'azureedge.net',
  'akamaihd.net',
  'netlify.app',
  'windows.net',
  'workers.dev',
  'up.railway.app',
  'railway.app',
  'onrender.com',
  'fastly.net',
  'vercel.app',
  'blogspot.com',
  'github.io',
  'pages.dev',
  'fbcdn.net',
  'web.app',
  'run.app',
  'fly.dev',
  'r2.dev',
  'b-cdn.net',
  'digitaloceanspaces.com',
  'azurefd.net',
  'edgekey.net',
  'edgesuite.net',
  'myshopify.com',
  'shopifycdn.com',
];
const MULTI_PART_SLD_LABELS = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'jus', 'mil', 'ne', 'or']);

export { SHARED_EDGE_PARENT_SUFFIXES };

function getUtils() {
  return globalThis.IBaixadorUtils;
}

export function extractOriginReferer(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return `${u.origin}/`;
  } catch {
    return '';
  }
}

export function getParentEdgeDomain(host) {
  const parts = String(host || '').toLowerCase().split('.').filter(Boolean);
  if (parts.length < 4) return '';
  const parent = parts.slice(1).join('.');
  const pParts = parent.split('.');
  if (pParts.length <= 2) return '';
  if (
    pParts.length === 3 &&
    pParts[2].length === 2 &&
    MULTI_PART_SLD_LABELS.has(pParts[1])
  ) {
    return '';
  }
  for (const shared of SHARED_EDGE_PARENT_SUFFIXES) {
    if (parent === shared || parent.endsWith(`.${shared}`)) {
      return '';
    }
  }
  return shouldManageRefererHost(parent) ? parent : '';
}

export function getRegistrableDomainRough(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) {
    return h;
  }
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const regionalS3 = h.match(/(?:^|\.)([^.]+\.s3[.-][a-z0-9-]+\.amazonaws\.com)$/);
  if (regionalS3) return regionalS3[1];
  for (const shared of SHARED_EDGE_PARENT_SUFFIXES) {
    if (h === shared) return h;
    if (h.endsWith(`.${shared}`)) {
      const sharedPartsCount = shared.split('.').length;
      if (parts.length >= sharedPartsCount + 1) {
        return parts.slice(-(sharedPartsCount + 1)).join('.');
      }
      return h;
    }
  }
  if (
    parts[parts.length - 1].length === 2 &&
    MULTI_PART_SLD_LABELS.has(parts[parts.length - 2]) &&
    parts.length >= 3
  ) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

export function sanitizePayloadPostUrls(payload, trustedTabUrl) {
  if (!payload || !Array.isArray(payload.items)) return payload;
  const tabParsed = trustedTabUrl ? getUtils().safeParseUrl(trustedTabUrl) : null;
  const tabOrigin = tabParsed ? tabParsed.origin : '';
  const tabHost = tabParsed ? tabParsed.hostname.toLowerCase().replace(/^\[|\]$/g, '') : '';
  const isLiteralLoopback = tabHost === 'localhost' || tabHost === '127.0.0.1' || tabHost === '::1';
  const onSuno = Boolean(tabHost && getUtils().isSunoHostname?.(tabHost));

  const isAllowedItemUrl = (val, allowData = false) => {
    if (val === '' || val === null || val === undefined) return true;
    if (typeof val !== 'string') return false;
    const s = val.trim();
    if (!s) return true;
    if (/^https?:\/\//i.test(s)) {
      if (isLiteralLoopback) {
        const parsed = getUtils().safeParseUrl(s);
        if (parsed && parsed.origin === tabOrigin && !parsed.username && !parsed.password) return true;
      }
      return getUtils().isSafeHttpUrl(s);
    }
    if (s.startsWith('blob:')) {
      try {
        return Boolean(tabOrigin && new URL(s.slice(5)).origin === tabOrigin);
      } catch {
        return false;
      }
    }
    if (allowData && s.startsWith('data:')) {
      return getUtils().isSafeMediaDataUrl(s);
    }
    return false;
  };

  let changed = false;
  const items = [];
  for (const item of payload.items) {
    if (!item || typeof item !== 'object') {
      changed = true;
      continue;
    }
    if (item.url && !isAllowedItemUrl(item.url, true)) {
      changed = true;
      continue;
    }
    let next = item;
    const ensureCopy = () => {
      if (next === item) next = { ...item };
      changed = true;
      return next;
    };
    if (next.frameReferer) {
      ensureCopy().frameReferer = '';
    }
    if (
      next.postUrl &&
      (!isAllowedItemUrl(next.postUrl, false) ||
        (trustedTabUrl && !isRefererConsistentWithTab(next.postUrl, trustedTabUrl)))
    ) {
      ensureCopy().postUrl = trustedTabUrl || '';
    }
    if (next.pageUrl && (!isAllowedItemUrl(next.pageUrl, false) || (trustedTabUrl && !isRefererConsistentWithTab(next.pageUrl, trustedTabUrl)))) {
      ensureCopy().pageUrl = trustedTabUrl || '';
    }
    if (next.previewUrl && !isAllowedItemUrl(next.previewUrl, true)) {
      ensureCopy().previewUrl = '';
    }
    if (next.posterUrl && !isAllowedItemUrl(next.posterUrl, true)) {
      ensureCopy().posterUrl = '';
    }
    if (next.hlsUrl && !isAllowedItemUrl(next.hlsUrl, false)) {
      ensureCopy().hlsUrl = '';
    }
    if (next.fallbackHlsUrl && !isAllowedItemUrl(next.fallbackHlsUrl, false)) {
      ensureCopy().fallbackHlsUrl = '';
    }
    if (Array.isArray(next.liveSubPlaylists)) {
      const safeSubs = next.liveSubPlaylists.filter((entry) => {
        const u = typeof entry === 'string' ? entry : entry?.url;
        return typeof u === 'string' && u.length > 0 && isAllowedItemUrl(u, false);
      });
      if (safeSubs.length !== next.liveSubPlaylists.length) {
        ensureCopy().liveSubPlaylists = safeSubs;
      }
    }
    if (Array.isArray(next.variants)) {
      const hasBadVar = next.variants.some(
        (v) => (v?.url && !isAllowedItemUrl(v.url, false)) || (v?.hlsMasterUrl && !isAllowedItemUrl(v.hlsMasterUrl, false))
      );
      if (hasBadVar) {
        ensureCopy().variants = next.variants
          .filter((v) => !v?.url || isAllowedItemUrl(v.url, false))
          .map((v) => (v?.hlsMasterUrl && !isAllowedItemUrl(v.hlsMasterUrl, false) ? { ...v, hlsMasterUrl: '' } : v));
      }
    }
    if (!onSuno && (next.sunoClipId || next.sunoEncrypted)) {
      const copy = ensureCopy();
      copy.sunoClipId = '';
      copy.sunoEncrypted = false;
    }
    items.push(next);
  }
  return changed ? { ...payload, items } : payload;
}


export function arrayBufferToDataUrl(buffer, mimeType) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mimeType || 'image/jpeg'};base64,${btoa(binary)}`;
}

export function isRefererConsistentWithTab(candidateUrl, trustedTabUrl) {
  const U = getUtils();
  const tabParsed = U.safeParseUrl(trustedTabUrl);
  const candParsed = U.safeParseUrl(candidateUrl);
  if (!tabParsed || !candParsed) return false;
  if (tabParsed.protocol !== 'http:' && tabParsed.protocol !== 'https:') return false;
  if (candParsed.protocol !== 'http:' && candParsed.protocol !== 'https:') return false;
  if (candParsed.username || candParsed.password) return false;
  if (candParsed.origin === tabParsed.origin) return true;
  const tabReg = getRegistrableDomainRough(tabParsed.hostname);
  const candReg = getRegistrableDomainRough(candParsed.hostname);
  return Boolean(tabReg && candReg && tabReg === candReg);
}

export function shouldManageRefererHost(host) {
  if (!host || typeof host !== 'string') return false;
  const U = getUtils();
  const h = host.toLowerCase();
  if (SKIP_REFERER_HOSTS.has(h)) return false;
  if (U.isPrivateOrLoopbackHost && U.isPrivateOrLoopbackHost(h)) return false;
  for (const suf of SKIP_REFERER_SUFFIXES) {
    if (h === suf || h.endsWith(suf)) return false;
  }
  return true;
}

export function createDnrController({
  ext,
  U,
  Sites,
  B,
  tabStreamState,
  ensureActiveStateHydrated,
  getPinnedActiveRefererHosts,
  ytIosUserAgent,
  ytVisionOsUserAgent,
}) {
const refererRuleByHost = new Map(); // host -> { id, referer, updatedAt }
let refererSyncQueue = Promise.resolve();
let dnrSessionCleaned = false;
let privateNetBlockInstalled = false;
let privateNetBlockPromise = null;
let ytInnertubeRuleInstalled = false;
let ytInnertubeRulePromise = null;
let ytMediaRulesInstalled = false;
let ytMediaRulesPromise = null;
let sunoApiRuleInstalled = false;
let sunoApiRulePromise = null;

  function hasRefererRuleForHost(host) {
    return Boolean(host && refererRuleByHost.has(String(host).toLowerCase()));
  }

async function ensurePrivateNetworkBlockDnrRules() {
  if (privateNetBlockInstalled) return true;
  if (!ext.declarativeNetRequest?.updateSessionRules) return false;
  if (privateNetBlockPromise) return privateNetBlockPromise;
  const extHost = B.getExtensionHost();
  if (!extHost) return false;
  const allTypes = [
    'xmlhttprequest',
    'media',
    'image',
    'other',
    'sub_frame',
    'main_frame',
    'script',
    'stylesheet',
    'font',
    'object',
    'ping',
    'websocket',
  ];
  const rules = [
    {
      id: 9901,
      priority: 1000,
      action: { type: 'block' },
      condition: {
        regexFilter:
          '^https?://(?:[^/?#@]+@)?(?:(?:127|10|0|22[4-9]|23[0-9]|24[0-9]|25[0-5])\\.(?:[0-9]{1,3}\\.){0,2}[0-9]{1,10}|(?:169\\.254|192\\.168|198\\.1[89]|172\\.(?:1[6-9]|2[0-9]|3[01])|100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))\\.(?:[0-9]{1,3}\\.)?[0-9]{1,10}|192\\.0\\.0\\.[0-9]{1,3})\\.?(?:[:/?#]|$)',
        initiatorDomains: [extHost],
        resourceTypes: allTypes,
      },
    },
    {
      id: 9902,
      priority: 1000,
      action: { type: 'block' },
      condition: {
        regexFilter:
          '^https?://(?:[^/?#@]+@)?(?:\\[::1?\\]|\\[0*:|(?:[^/?#@]+\\.)?(?:localhost|local|internal|lan|home\\.arpa|nip\\.io|sslip\\.io|localtest\\.me|lvh\\.me|vcap\\.me|traefik\\.me)\\.?(?:[:/?#]|$))',
        isUrlFilterCaseSensitive: false,
        initiatorDomains: [extHost],
        resourceTypes: allTypes,
      },
    },
    {
      id: 9903,
      priority: 1000,
      action: { type: 'block' },
      condition: {
        requestDomains: ['nip.io', 'sslip.io', 'localtest.me', 'lvh.me', 'vcap.me', 'traefik.me'],
        initiatorDomains: [extHost],
        resourceTypes: allTypes,
      },
    },
    {
      id: 9904,
      priority: 1000,
      action: { type: 'block' },
      condition: {
        regexFilter:
          '^https?://(?:[^/?#@]+@)?\\[(?:f[cd][0-9a-f]{2}:|fe[89a-f][0-9a-f]:|ff[0-9a-f]{2}:|64:ff9b:|100:(?:0*:|:)|2002:|2001:(?:0*:|db8:)|::ffff:|::(?:0*:)*(?:7f[0-9a-f]{2}:|0?a[0-9a-f]{2}:|c0a8:|a9fe:|ac1[0-9a-f]:|64(?:[4-7][0-9a-f]):|(?:127|10|0)\\.|169\\.254\\.|192\\.168\\.|172\\.(?:1[6-9]|2[0-9]|3[01])\\.|100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.))',
        isUrlFilterCaseSensitive: false,
        initiatorDomains: [extHost],
        resourceTypes: allTypes,
      },
    },
    {
      id: 9905,
      priority: 1000,
      action: { type: 'block' },
      condition: {
        regexFilter: '^https?://(?:[^/?#@]+@)?[^/.:\\[\\]?#]+\\.?(?:[:/?#]|$)',
        initiatorDomains: [extHost],
        resourceTypes: allTypes,
      },
    },
  ];
  privateNetBlockPromise = (async () => {
    try {
      let rulesToInstall = rules;
      let droppedUnsupportedRule = false;
      if (typeof ext.declarativeNetRequest?.isRegexSupported === 'function') {
        const supported = [];
        for (const r of rules) {
          if (!r?.condition?.regexFilter) {
            supported.push(r);
            continue;
          }
          try {
            const chk = await ext.declarativeNetRequest.isRegexSupported({
              regex: r.condition.regexFilter,
              isCaseSensitive: r.condition.isUrlFilterCaseSensitive !== false,
            });
            if (chk?.isSupported) {
              supported.push(r);
            } else if (r.id === 9904) {
              // Split complex IPv6 regex into simpler RE2-compatible prefix rules
              supported.push(
                {
                  id: 9904,
                  priority: 1000,
                  action: { type: 'block' },
                  condition: {
                    regexFilter: '^https?://(?:[^/?#@]+@)?\\[(?:f[cd][0-9a-f]{2}:|fe[89a-f][0-9a-f]:|ff[0-9a-f]{2}:|::ffff:)',
                    isUrlFilterCaseSensitive: false,
                    initiatorDomains: [extHost],
                    resourceTypes: allTypes,
                  },
                },
                {
                  id: 9906,
                  priority: 1000,
                  action: { type: 'block' },
                  condition: {
                    regexFilter: '^https?://(?:[^/?#@]+@)?\\[(?:64:ff9b:|100::|2002:|2001:db8:|2001:0*:)',
                    isUrlFilterCaseSensitive: false,
                    initiatorDomains: [extHost],
                    resourceTypes: allTypes,
                  },
                },
                {
                  id: 9907,
                  priority: 1000,
                  action: { type: 'block' },
                  condition: {
                    regexFilter:
                      '^https?://(?:[^/?#@]+@)?\\[::(?:0*:)*(?:7f[0-9a-f]{2}:|0?a[0-9a-f]{2}:|c0a8:|a9fe:|ac1[0-9a-f]:|64[4-7][0-9a-f]:|(?:127|10|0)\\.|169\\.254\\.|192\\.168\\.|172\\.(?:1[6-9]|2[0-9]|3[01])\\.|100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.)',
                    isUrlFilterCaseSensitive: false,
                    initiatorDomains: [extHost],
                    resourceTypes: allTypes,
                  },
                }
              );
            } else {
              droppedUnsupportedRule = true;
            }
          } catch {
            supported.push(r);
          }
        }
        rulesToInstall = supported;
      }
      try {
        await ext.declarativeNetRequest.updateSessionRules({
          removeRuleIds: PRIVATE_NET_BLOCK_RULE_IDS,
          addRules: rulesToInstall,
        });
        privateNetBlockInstalled = !droppedUnsupportedRule;
        return privateNetBlockInstalled;
      } catch (batchErr) {
        console.warn('[iBaixador DNR private-net batch fallback]', batchErr);
        let okCount = 0;
        for (const r of rulesToInstall) {
          try {
            await ext.declarativeNetRequest.updateSessionRules({
              removeRuleIds: [r.id],
              addRules: [r],
            });
            okCount++;
          } catch (singleErr) {
            console.warn(`[iBaixador DNR private-net rule ${r.id}]`, singleErr);
          }
        }
        privateNetBlockInstalled =
          !droppedUnsupportedRule && rulesToInstall.length > 0 && okCount === rulesToInstall.length;
        return privateNetBlockInstalled;
      }
    } catch (err) {
      console.warn('[iBaixador DNR private-net block]', err);
      return false;
    } finally {
      privateNetBlockPromise = null;
    }
  })();
  return privateNetBlockPromise;
}

ensurePrivateNetworkBlockDnrRules().catch(() => {});

async function ensureYouTubeMediaDnrRule() {
  if (ytMediaRulesInstalled || !ext.declarativeNetRequest?.updateSessionRules) {
    return ytMediaRulesInstalled;
  }
  if (ytMediaRulesPromise) return ytMediaRulesPromise;
  const extHost = B.getExtensionHost();
  if (!extHost) return false;
  const iosCondition = {
    regexFilter: '^https?://[^/]+\\.googlevideo\\.com/videoplayback\\?(?:[^#]*&)?c=IOS(?:&|$)',
    initiatorDomains: [extHost],
    resourceTypes: ['xmlhttprequest', 'media', 'other'],
  };
  const visionOsCondition = {
    regexFilter: '^https?://[^/]+\\.googlevideo\\.com/videoplayback\\?(?:[^#]*&)?c=VISIONOS(?:&|$)',
    initiatorDomains: [extHost],
    resourceTypes: ['xmlhttprequest', 'media', 'other'],
  };
  const fullRules = [
    {
      id: YT_MEDIA_IOS_RULE_ID,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'remove' },
          { header: 'Referer', operation: 'remove' },
          { header: 'User-Agent', operation: 'set', value: ytIosUserAgent },
        ],
      },
      condition: iosCondition,
    },
    {
      id: YT_MEDIA_VISIONOS_RULE_ID,
      priority: 9,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
          { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' },
          { header: 'User-Agent', operation: 'set', value: ytVisionOsUserAgent },
        ],
      },
      condition: visionOsCondition,
    },
  ];
  const fallbackRules = [
    {
      id: YT_MEDIA_IOS_RULE_ID,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'remove' },
          { header: 'Referer', operation: 'remove' },
        ],
      },
      condition: iosCondition,
    },
    {
      id: YT_MEDIA_VISIONOS_RULE_ID,
      priority: 9,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
          { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' },
        ],
      },
      condition: visionOsCondition,
    },
  ];
  ytMediaRulesPromise = (async () => {
    try {
      await ext.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [YT_MEDIA_IOS_RULE_ID, YT_MEDIA_VISIONOS_RULE_ID],
        addRules: fullRules,
      });
      ytMediaRulesInstalled = true;
      return true;
    } catch (err) {
      console.warn('[iBaixador DNR YT media rule]', err);
      try {
        await ext.declarativeNetRequest.updateSessionRules({
          removeRuleIds: [YT_MEDIA_IOS_RULE_ID, YT_MEDIA_VISIONOS_RULE_ID],
          addRules: fallbackRules,
        });
        ytMediaRulesInstalled = true;
        return true;
      } catch (err2) {
        console.warn('[iBaixador DNR YT media fallback rule]', err2);
        return false;
      }
    } finally {
      ytMediaRulesPromise = null;
    }
  })();
  return ytMediaRulesPromise;
}

async function ensureSunoApiDnrRule() {
  if (sunoApiRuleInstalled || !ext.declarativeNetRequest?.updateSessionRules) {
    return sunoApiRuleInstalled;
  }
  if (sunoApiRulePromise) return sunoApiRulePromise;
  const extHost = B.getExtensionHost();
  if (!extHost) return false;
  sunoApiRulePromise = (async () => {
    try {
      await ext.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [SUNO_API_RULE_ID],
        addRules: [
          {
            id: SUNO_API_RULE_ID,
            priority: 8,
            action: {
              type: 'modifyHeaders',
              requestHeaders: [
                { header: 'Origin', operation: 'set', value: 'https://suno.com' },
                { header: 'Referer', operation: 'set', value: 'https://suno.com/' },
              ],
            },
            condition: {
              requestDomains: ['studio-api-prod.suno.com', 'studio-api.prod.suno.com'],
              initiatorDomains: [extHost],
              resourceTypes: ['xmlhttprequest', 'other'],
            },
          },
        ],
      });
      sunoApiRuleInstalled = true;
      return true;
    } catch (err) {
      console.warn('[iBaixador DNR Suno rule]', err);
      return false;
    } finally {
      sunoApiRulePromise = null;
    }
  })();
  return sunoApiRulePromise;
}

async function ensureYouTubeInnertubeRule() {
  if (ytInnertubeRuleInstalled || !ext.declarativeNetRequest?.updateSessionRules) {
    return ytInnertubeRuleInstalled;
  }
  const extHost = B.getExtensionHost();
  if (!extHost) return false;

  const iosCondition = {
    urlFilter: '||youtube.com/youtubei/v1/player*ibx_client=ios*',
    initiatorDomains: [extHost],
    resourceTypes: ['xmlhttprequest', 'other'],
  };
  const visionOsCondition = {
    urlFilter: '||youtube.com/youtubei/v1/player*ibx_client=visionos*',
    initiatorDomains: [extHost],
    resourceTypes: ['xmlhttprequest', 'other'],
  };
  const fullRules = [
    {
      id: YT_INNERTUBE_RULE_ID,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'remove' },
          { header: 'Referer', operation: 'remove' },
          { header: 'User-Agent', operation: 'set', value: ytIosUserAgent },
        ],
      },
      condition: iosCondition,
    },
    {
      id: YT_VISIONOS_RULE_ID,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
          { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' },
          { header: 'User-Agent', operation: 'set', value: ytVisionOsUserAgent },
        ],
      },
      condition: visionOsCondition,
    },
  ];
  const fallbackRules = [
    {
      id: YT_INNERTUBE_RULE_ID,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'remove' },
          { header: 'Referer', operation: 'remove' },
        ],
      },
      condition: iosCondition,
    },
    {
      id: YT_VISIONOS_RULE_ID,
      priority: 10,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'https://www.youtube.com' },
          { header: 'Referer', operation: 'set', value: 'https://www.youtube.com/' },
        ],
      },
      condition: visionOsCondition,
    },
  ];

  if (ytInnertubeRulePromise) return ytInnertubeRulePromise;
  ytInnertubeRulePromise = (async () => {
    try {
      await ext.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [YT_INNERTUBE_RULE_ID, YT_VISIONOS_RULE_ID],
        addRules: fullRules,
      });
      ytInnertubeRuleInstalled = true;
      return true;
    } catch (err) {
      console.warn('[iBaixador DNR YT full rule]', err);
      try {
        await ext.declarativeNetRequest.updateSessionRules({
          removeRuleIds: [YT_INNERTUBE_RULE_ID, YT_VISIONOS_RULE_ID],
          addRules: fallbackRules,
        });
        ytInnertubeRuleInstalled = true;
        return true;
      } catch (err2) {
        console.warn('[iBaixador DNR YT fallback rule]', err2);
        return false;
      }
    } finally {
      ytInnertubeRulePromise = null;
    }
  })();
  return ytInnertubeRulePromise;
}


function syncRefererRules(hostToRefererMap) {
  if (!ext.declarativeNetRequest?.updateSessionRules || !hostToRefererMap || hostToRefererMap.size === 0) {
    return Promise.resolve();
  }
  const run = async () => {
    try {
      await ensureActiveStateHydrated().catch(() => {});
      await ensurePrivateNetworkBlockDnrRules();
      const pinnedHosts = getPinnedActiveRefererHosts();
      const removeIdSet = new Set();
      let didRunCleanupScan = false;
      const discoveredPinnedEntries = [];
      if (!dnrSessionCleaned && typeof ext.declarativeNetRequest.getSessionRules === 'function') {
        try {
          const existingRules = await ext.declarativeNetRequest.getSessionRules();
          didRunCleanupScan = true;
          const maxRuleId = REFERER_RULE_BASE_ID + ORIGIN_RULE_OFFSET + REFERER_RULE_MAX;
          for (const r of existingRules || []) {
            if (r && r.id >= REFERER_RULE_BASE_ID && r.id <= maxRuleId) {
              const domains = r.condition?.requestDomains || [];
              const matchedPinnedHost = domains
                .map((d) => String(d || '').toLowerCase())
                .find((d) => pinnedHosts.has(d));
              if (!matchedPinnedHost) {
                removeIdSet.add(r.id);
              } else if (r.id < REFERER_RULE_BASE_ID + ORIGIN_RULE_OFFSET) {
                const refHdr = (r.action?.requestHeaders || []).find(
                  (h) => String(h?.header || '').toLowerCase() === 'referer'
                );
                if (!refererRuleByHost.has(matchedPinnedHost)) {
                  discoveredPinnedEntries.push([
                    matchedPinnedHost,
                    {
                      id: r.id,
                      referer: String(refHdr?.value || ''),
                      updatedAt: Date.now(),
                    },
                  ]);
                }
              }
            }
          }
        } catch (err) {
          console.warn('[iBaixador DNR getSessionRules]', err);
        }
      }
      const addRules = [];
      const pendingDeletes = [];
      const pendingSets = [];
      const stagedByHost = new Map(refererRuleByHost);
      for (const [hKey, entry] of discoveredPinnedEntries) {
        if (!stagedByHost.has(hKey)) stagedByHost.set(hKey, entry);
      }
      const extHost = B.getExtensionHost();
      if (!extHost) return;
      const now = Date.now();

      for (const [rawHost, referer] of hostToRefererMap.entries()) {
        const host = String(rawHost || '').toLowerCase();
        if (!shouldManageRefererHost(host) || !referer) continue;

        const existing = stagedByHost.get(host);
        if (existing && existing.referer === referer) {
          existing.updatedAt = now;
          continue;
        }
        if (existing && pinnedHosts.has(host) && existing.referer && existing.referer !== referer) {
          continue;
        }

        let ruleId;
        if (existing) {
          ruleId = existing.id;
          removeIdSet.add(ruleId);
          removeIdSet.add(ruleId + ORIGIN_RULE_OFFSET);
        } else {
          const usedIds = new Set([...stagedByHost.values()].map((v) => v.id));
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
            for (const [hKey, entry] of stagedByHost.entries()) {
              if (pinnedHosts.has(hKey)) continue;
              if (entry.updatedAt < oldestTs) {
                oldestTs = entry.updatedAt;
                oldestHost = hKey;
              }
            }
            if (oldestHost) {
              freeId = stagedByHost.get(oldestHost).id;
              stagedByHost.delete(oldestHost);
              pendingDeletes.push(oldestHost);
              removeIdSet.add(freeId);
              removeIdSet.add(freeId + ORIGIN_RULE_OFFSET);
            }
          }
          if (freeId === -1) continue;
          ruleId = freeId;
        }

        const newEntry = { id: ruleId, referer, updatedAt: now };
        stagedByHost.set(host, newEntry);
        pendingSets.push([host, newEntry]);
        removeIdSet.add(ruleId);
        removeIdSet.add(ruleId + ORIGIN_RULE_OFFSET);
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
        const originVal = U.safeParseUrl(referer)?.origin || '';
        if (originVal) {
          addRules.push({
            id: ruleId + ORIGIN_RULE_OFFSET,
            priority: 1,
            action: {
              type: 'modifyHeaders',
              requestHeaders: [{ header: 'Origin', operation: 'set', value: originVal }],
            },
            condition: {
              requestDomains: [host],
              initiatorDomains: [extHost],
              resourceTypes: ['media', 'xmlhttprequest', 'other'],
            },
          });
        }
      }

      const removeRuleIds = [...removeIdSet];
      if (removeRuleIds.length > 0 || addRules.length > 0) {
        let committed = false;
        try {
          await ext.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
          committed = true;
        } catch (err) {
          console.warn('[iBaixador DNR]', err);
          const refererOnlyRules = addRules.filter((r) => r.id < REFERER_RULE_BASE_ID + ORIGIN_RULE_OFFSET);
          if (refererOnlyRules.length > 0) {
            await ext.declarativeNetRequest.updateSessionRules({
              removeRuleIds,
              addRules: refererOnlyRules,
            });
            committed = true;
          }
        }
        if (committed) {
          if (didRunCleanupScan) dnrSessionCleaned = true;
          for (const [h, entry] of discoveredPinnedEntries) {
            if (!refererRuleByHost.has(h)) refererRuleByHost.set(h, entry);
          }
          for (const h of pendingDeletes) refererRuleByHost.delete(h);
          for (const [h, entry] of pendingSets) refererRuleByHost.set(h, entry);
        }
      } else if (didRunCleanupScan) {
        dnrSessionCleaned = true;
        for (const [h, entry] of discoveredPinnedEntries) {
          if (!refererRuleByHost.has(h)) refererRuleByHost.set(h, entry);
        }
      }
    } catch (err) {
      console.warn('[iBaixador DNR syncRefererRules]', err);
    }
  };

  refererSyncQueue = refererSyncQueue.then(run, run);
  return refererSyncQueue;
}

async function syncRefererRulesForPayload(payload, trustedTabUrl = '') {
  if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) return;
  const effectivePageUrl = trustedTabUrl || payload.pageUrl || '';
  const pageReferer = extractOriginReferer(effectivePageUrl);
  const hostMap = new Map();
  const MAX_HOSTS_PER_TAB_SYNC = 6;
  const addHost = (h, ref) => {
    if (hostMap.size >= MAX_HOSTS_PER_TAB_SYNC) return;
    if (shouldManageRefererHost(h) && ref) hostMap.set(h, ref);
  };
  for (const item of payload.items) {
    if (!item || hostMap.size >= MAX_HOSTS_PER_TAB_SYNC) break;
    const itemPostRef =
      item.frameReferer && U.isSafeHttpUrl(item.frameReferer)
        ? extractOriginReferer(item.frameReferer)
        : item.postUrl && (!trustedTabUrl || isRefererConsistentWithTab(item.postUrl, trustedTabUrl))
          ? extractOriginReferer(item.postUrl)
          : '';
    const itemReferer = itemPostRef || pageReferer;
    if (!itemReferer) continue;
    const candidates = [item.previewUrl, item.posterUrl, item.hlsUrl];
    if (item.engine !== 'youtube-vod') candidates.push(item.url);
    if (Array.isArray(item.variants) && item.variants[0]?.url) {
      candidates.push(item.variants[0].url);
    }
    for (const rawUrl of candidates) {
      if (hostMap.size >= MAX_HOSTS_PER_TAB_SYNC) break;
      if (!rawUrl || typeof rawUrl !== 'string' || !U.isSafeHttpUrl(rawUrl)) continue;
      const u = U.safeParseUrl(rawUrl);
      if (u && shouldManageRefererHost(u.hostname)) {
        const h = u.hostname.toLowerCase();
        addHost(h, itemReferer);
        if (rawUrl === item.hlsUrl) {
          const parentEdge = getParentEdgeDomain(h);
          if (parentEdge) addHost(parentEdge, itemReferer);
        }
      }
    }
  }
  if (payload.tabId && pageReferer && hostMap.size < MAX_HOSTS_PER_TAB_SYNC) {
    const st = tabStreamState?.get?.(payload.tabId);
    if (st?.manifestHosts) {
      for (const hRaw of st.manifestHosts) {
        if (hostMap.size >= MAX_HOSTS_PER_TAB_SYNC) break;
        const h = String(hRaw || '').toLowerCase();
        addHost(h, pageReferer);
        const parentEdge = getParentEdgeDomain(h);
        if (parentEdge) addHost(parentEdge, pageReferer);
      }
    }
  }
  await syncRefererRules(hostMap);
}

async function ensureRefererRuleForUrl(targetUrl, refererUrl) {
  if (!U.isSafeHttpUrl(targetUrl) || !U.isSafeHttpUrl(refererUrl)) return false;
  const u = U.safeParseUrl(targetUrl);
  const ref = extractOriginReferer(refererUrl);
  if (!u || !ref || !shouldManageRefererHost(u.hostname)) return false;
  const host = u.hostname.toLowerCase();
  const hostMap = new Map([[host, ref]]);
  const parentEdge = getParentEdgeDomain(host);
  if (parentEdge) hostMap.set(parentEdge, ref);
  await syncRefererRules(hostMap);
  return true;
}

async function fetchImageDataUrlWithReferer(targetUrl, refererUrl, maxBytes = 15 * 1024 * 1024) {
  if (!targetUrl || !U.isSafeHttpUrl(targetUrl)) return null;
  await ensurePrivateNetworkBlockDnrRules();
  const originRef = extractOriginReferer(refererUrl);
  if (originRef) {
    await ensureRefererRuleForUrl(targetUrl, originRef);
  }

  // Attempt 1: Extension fetch (applies DNR Referer session rule directly + SSRF redirect validation)
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await safeMediaFetch(
        targetUrl,
        { cache: 'no-store', signal: controller.signal },
        { allowPrivateNetwork: false }
      );
      if (res.ok) {
        const ct = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
        if (ct.startsWith('image/') && ct !== 'image/svg+xml') {
          const bytes = await readBytesWithLimit(res, maxBytes);
          if (bytes.byteLength > 0 && bytes.byteLength <= maxBytes) {
            return arrayBufferToDataUrl(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), ct);
          }
        }
      }
    } finally {
      clearTimeout(tid);
    }
  } catch {
    // Ignore network/CORS/SSRF errors
  }

  return null;
}


  return {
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
  };
}
