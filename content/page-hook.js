(function installIBaixadorPageHook() {
  'use strict';

  const HOOK_GUARD_SYM = Symbol.for('__ibx_page_hook_installed__');
  const BOOT_NONCE_SYM = Symbol.for('__ibx_boot_nonce__');
  const BOOT_REPROBE_EVT = '__ibx_boot_reprobe__';
  function consumeTransientBootNonce() {
    try {
      if (typeof window === 'undefined') return '';
      const raw = window[BOOT_NONCE_SYM];
      try {
        delete window[BOOT_NONCE_SYM];
      } catch {
        window[BOOT_NONCE_SYM] = undefined;
      }
      return typeof raw === 'string' && /^[0-9a-f]{32}$/.test(raw) ? raw : '';
    } catch {
      return '';
    }
  }
  if (typeof window !== 'undefined' && window[HOOK_GUARD_SYM] === true) {
    const reprobeNonce = consumeTransientBootNonce();
    if (reprobeNonce) {
      try {
        window.dispatchEvent(new CustomEvent(BOOT_REPROBE_EVT, { detail: reprobeNonce }));
      } catch {
        // ignore in locked environments
      }
    }
    return;
  }
  const initialBootNonce = consumeTransientBootNonce();
  try {
    if (typeof window !== 'undefined') {
      Object.defineProperty(window, HOOK_GUARD_SYM, {
        value: true,
        configurable: false,
        enumerable: false,
        writable: false,
      });
    }
  } catch {
    // ignore in locked environments
  }

  // Capture pristine intrinsics before host page scripts can monkey-patch them
  const useEvProto = typeof EventTarget === 'function' && window instanceof EventTarget;
  const rawAddEv = useEvProto ? EventTarget.prototype.addEventListener : window.addEventListener;
  const rawRemoveEv = useEvProto ? EventTarget.prototype.removeEventListener : window.removeEventListener;
  const rawDispatchEv = useEvProto ? EventTarget.prototype.dispatchEvent : window.dispatchEvent;
  const origWinAddEventListener = typeof rawAddEv === 'function' ? rawAddEv.bind(window) : () => {};
  const origWinRemoveEventListener = typeof rawRemoveEv === 'function' ? rawRemoveEv.bind(window) : () => {};
  const origWinDispatchEvent = typeof rawDispatchEv === 'function' ? rawDispatchEv.bind(window) : () => false;
  const OrigCustomEvent = CustomEvent;
  const origObjectCreate = Object.create;
  const rawStopImmediate =
    typeof Event === 'function' && Event.prototype && typeof Event.prototype.stopImmediatePropagation === 'function'
      ? Event.prototype.stopImmediatePropagation
      : typeof OrigCustomEvent === 'function' &&
          OrigCustomEvent.prototype &&
          typeof OrigCustomEvent.prototype.stopImmediatePropagation === 'function'
        ? OrigCustomEvent.prototype.stopImmediatePropagation
        : null;
  const getCustomEventDetail =
    typeof CustomEvent === 'function' && CustomEvent.prototype
      ? Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail')?.get
      : null;
  const jsonParse = JSON.parse;
  const jsonStringify = JSON.stringify;
  const origObjectKeys = Object.keys;
  const origIsArray = Array.isArray;
  const origHasOwn = Object.prototype.hasOwnProperty;

  // Prototype-safe JSON serializer: never invokes Object.prototype.toJSON or Array.prototype.toJSON
  function safeJsonStringify(val) {
    if (val === null || val === undefined) return 'null';
    const t = typeof val;
    if (t === 'string') return jsonStringify(val);
    if (t === 'number') return Number.isFinite(val) ? String(val) : 'null';
    if (t === 'boolean') return val ? 'true' : 'false';
    if (origIsArray(val)) {
      let out = '[';
      for (let i = 0; i < val.length; i++) {
        if (i > 0) out += ',';
        const elem = val[i];
        out += elem === undefined || typeof elem === 'function' || typeof elem === 'symbol'
          ? 'null'
          : safeJsonStringify(elem);
      }
      return out + ']';
    }
    if (t === 'object') {
      const keys = origObjectKeys(val);
      let out = '{';
      let first = true;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!origHasOwn.call(val, k)) continue;
        const v = val[k];
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        if (!first) out += ',';
        first = false;
        out += jsonStringify(k) + ':' + safeJsonStringify(v);
      }
      return out + '}';
    }
    return 'null';
  }

  function safeStopImmediate(ev) {
    try {
      if (typeof rawStopImmediate === 'function') {
        rawStopImmediate.call(ev);
      } else if (ev && typeof ev.stopImmediatePropagation === 'function') {
        ev.stopImmediatePropagation();
      }
    } catch {
      // ignore
    }
  }

  function readEventDetail(ev) {
    try {
      return typeof getCustomEventDetail === 'function' ? getCustomEventDetail.call(ev) : ev?.detail;
    } catch {
      return ev?.detail;
    }
  }

  const hookedFns = new WeakSet();
  function maskWrappedFunction(wrapped, original) {
    hookedFns.add(wrapped);
    try {
      if (typeof original === 'function' && typeof original.toString === 'function') {
        Object.defineProperty(wrapped, 'toString', {
          value: () => original.toString(),
          configurable: true,
          enumerable: false,
          writable: true,
        });
      }
    } catch {
      // ignore non-configurable function properties
    }
    return wrapped;
  }

  function randomHex(bytesLen = 16) {
    try {
      const arr = new Uint8Array(bytesLen);
      crypto.getRandomValues(arr);
      let out = '';
      for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, '0');
      return out;
    } catch {
      return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    }
  }

  const BOOT_INIT_EVT = '__ibx_boot_init__';
  const BOOT_REQ_EVT = '__ibx_boot_req__';
  let bridgeReady = false;
  let bridgeOutEvent = '';
  let bridgeInEvent = '';
  let bridgeToken = '';
  const earlyQueue = [];
  const MAX_EARLY_QUEUE = 64;
  let onBridgeCommand = null;

  function createNullProtoEventInit(detailStr) {
    const o = origObjectCreate(null);
    o.detail = detailStr;
    o.bubbles = false;
    o.cancelable = false;
    o.composed = false;
    return o;
  }

  function dispatchAuthenticated(type, payload) {
    if (!bridgeReady || !bridgeOutEvent) return;
    try {
      const env = origObjectCreate(null);
      env.token = bridgeToken;
      env.type = type;
      env.payload = payload;
      origWinDispatchEvent(
        new OrigCustomEvent(
          bridgeOutEvent,
          createNullProtoEventInit(safeJsonStringify(env))
        )
      );
    } catch {
      // Never break host page
    }
  }

  function completeBootstrap(cfg) {
    if (bridgeReady || !cfg || typeof cfg !== 'object') return;
    const outEvt = origHasOwn.call(cfg, 'p2cEvent') && typeof cfg.p2cEvent === 'string' ? cfg.p2cEvent : '';
    const inEvt = origHasOwn.call(cfg, 'c2pEvent') && typeof cfg.c2pEvent === 'string' ? cfg.c2pEvent : '';
    const tok = origHasOwn.call(cfg, 'token') && typeof cfg.token === 'string' ? cfg.token : '';
    if (!outEvt || !inEvt || !tok) return;
    bridgeReady = true;
    bridgeOutEvent = outEvt;
    bridgeInEvent = inEvt;
    bridgeToken = tok;
    origWinRemoveEventListener(BOOT_INIT_EVT, onBootInit, true);
    origWinRemoveEventListener(bootReplyEvt, onBootReply, true);
    origWinRemoveEventListener(BOOT_REPROBE_EVT, onBootReprobe, true);

    origWinAddEventListener(
      bridgeInEvent,
      (ev) => {
        try {
          const rawDetail = readEventDetail(ev);
          if (typeof rawDetail !== 'string') return;
          const msg = jsonParse(rawDetail);
          if (!msg || typeof msg !== 'object' || !origHasOwn.call(msg, 'token') || msg.token !== bridgeToken) return;
          safeStopImmediate(ev);
          if (typeof onBridgeCommand === 'function') onBridgeCommand(msg);
        } catch {
          // ignore
        }
      },
      true
    );

    // Acknowledge handshake synchronously on dedicated ack channel when provided so ISOLATED world disarms BOOT_REQ_EVT immediately
    if (origHasOwn.call(cfg, 'ackEvent') && typeof cfg.ackEvent === 'string' && cfg.ackEvent) {
      try {
        const ackObj = origObjectCreate(null);
        ackObj.token = bridgeToken;
        origWinDispatchEvent(
          new OrigCustomEvent(cfg.ackEvent, createNullProtoEventInit(safeJsonStringify(ackObj)))
        );
      } catch {
        // ignore
      }
    }

    while (earlyQueue.length > 0) {
      const next = earlyQueue.shift();
      dispatchAuthenticated(next.type, next.payload);
    }
  }

  const bootReplyEvt = `__ibx_r_${randomHex(16)}`;
  function onBootInit(ev) {
    if (bridgeReady) return;
    try {
      const rawDetail = readEventDetail(ev);
      if (typeof rawDetail !== 'string') return;
      const cfg = jsonParse(rawDetail);
      if (cfg && typeof cfg === 'object' && origHasOwn.call(cfg, 'p2cEvent') && origHasOwn.call(cfg, 'token')) {
        safeStopImmediate(ev);
      }
      completeBootstrap(cfg);
    } catch {
      // ignore
    }
  }
  function onBootReply(ev) {
    if (bridgeReady) return;
    try {
      const rawDetail = readEventDetail(ev);
      if (typeof rawDetail !== 'string') return;
      const cfg = jsonParse(rawDetail);
      if (cfg && typeof cfg === 'object' && origHasOwn.call(cfg, 'p2cEvent') && origHasOwn.call(cfg, 'token')) {
        safeStopImmediate(ev);
      }
      completeBootstrap(cfg);
    } catch {
      // ignore
    }
  }

  function emitBootRequest(nonce = '') {
    try {
      const reqObj = origObjectCreate(null);
      reqObj.replyEvent = bootReplyEvt;
      if (nonce) reqObj.nonce = nonce;
      origWinDispatchEvent(
        new OrigCustomEvent(BOOT_REQ_EVT, createNullProtoEventInit(safeJsonStringify(reqObj)))
      );
    } catch {
      // ignore
    }
  }

  function onBootReprobe(ev) {
    if (bridgeReady) return;
    try {
      const rawDetail = readEventDetail(ev);
      if (typeof rawDetail !== 'string' || !/^[0-9a-f]{32}$/.test(rawDetail)) return;
      safeStopImmediate(ev);
      emitBootRequest(rawDetail);
    } catch {
      // ignore
    }
  }

  origWinAddEventListener(BOOT_INIT_EVT, onBootInit, { capture: true });
  origWinAddEventListener(bootReplyEvt, onBootReply, { capture: true });
  origWinAddEventListener(BOOT_REPROBE_EVT, onBootReprobe, { capture: true });
  emitBootRequest(initialBootNonce);

  function isXHost() {
    const h = (location.hostname || '').toLowerCase();
    return h === 'x.com' || h.endsWith('.x.com') || h === 'twitter.com' || h.endsWith('.twitter.com');
  }

  function isYouTubeHost() {
    const h = (location.hostname || '').toLowerCase();
    return h === 'youtube.com' || h.endsWith('.youtube.com') || h === 'youtu.be' || h === 'youtube-nocookie.com' || h.endsWith('.youtube-nocookie.com');
  }

  function isInstagramHost() {
    const h = (location.hostname || '').toLowerCase();
    return h === 'instagram.com' || h.endsWith('.instagram.com') || h === 'instagr.am' || h.endsWith('.instagr.am');
  }

  function isSunoHost() {
    const h = (location.hostname || '').toLowerCase();
    return h === 'suno.com' || h.endsWith('.suno.com') || h === 'suno.ai' || h.endsWith('.suno.ai');
  }

  const ytPlayerCache = new Map();
  const YT_PLAYER_CACHE_MAX = 40;
  const YT_INVALID_IDS = new Set(['videoseries', 'live_stream']);

  function getCurrentYouTubeVideoId() {
    try {
      const u = new URL(location.href);
      const isValidId = (s) =>
        typeof s === 'string' && /^[A-Za-z0-9_-]{11}$/.test(s) && !YT_INVALID_IDS.has(s.toLowerCase());
      if (u.hostname.toLowerCase() === 'youtu.be') {
        const seg = u.pathname.split('/').filter(Boolean)[0] || '';
        return isValidId(seg) ? seg : '';
      }
      const v = u.searchParams.get('v');
      if (isValidId(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(parts[0].toLowerCase())) {
        return isValidId(parts[1]) ? parts[1] : '';
      }
    } catch {
      // ignore
    }
    return '';
  }

  function extractYouTubePlayerPayload(resp, source, { cacheOnly = false } = {}) {
    if (!resp || typeof resp !== 'object') return null;
    const vd = resp.videoDetails;
    if (!vd || !vd.videoId) return null;

    const videoId = String(vd.videoId);
    if (YT_INVALID_IDS.has(videoId.toLowerCase())) return null;

    // Cache lightweight copy of pre-fetched player responses before SPA pushState updates location.href
    const rawSd = resp.streamingData || {};
    const slimThumbs = Array.isArray(vd.thumbnail?.thumbnails)
      ? vd.thumbnail.thumbnails
          .filter((t) => t && t.url)
          .map((t) => ({ url: String(t.url), width: Number(t.width) || 0, height: Number(t.height) || 0 }))
      : [];
    const slimFormats = Array.isArray(rawSd.formats)
      ? rawSd.formats
          .filter((f) => f && f.url && typeof f.url === 'string')
          .map((f) => ({
            url: f.url,
            mimeType: String(f.mimeType || ''),
            qualityLabel: String(f.qualityLabel || ''),
            width: Number(f.width) || 0,
            height: Number(f.height) || 0,
            bitrate: Number(f.bitrate) || 0,
          }))
      : [];
    const slimAdaptive = Array.isArray(rawSd.adaptiveFormats)
      ? rawSd.adaptiveFormats
          .filter((f) => f && typeof f === 'object' && (Number(f.height) || 0) > 0)
          .map((f) => ({
            mimeType: String(f.mimeType || ''),
            width: Number(f.width) || 0,
            height: Number(f.height) || 0,
          }))
      : [];
    const slimResp = {
      videoDetails: {
        videoId,
        title: String(vd.title || ''),
        author: String(vd.author || ''),
        channelId: String(vd.channelId || ''),
        lengthSeconds: Number(vd.lengthSeconds) || 0,
        isLive: Boolean(vd.isLive),
        isLiveContent: Boolean(vd.isLiveContent),
        thumbnail: { thumbnails: slimThumbs },
      },
      streamingData: {
        hlsManifestUrl: typeof rawSd.hlsManifestUrl === 'string' ? rawSd.hlsManifestUrl : '',
        formats: slimFormats,
        adaptiveFormats: slimAdaptive,
      },
    };
    if (ytPlayerCache.has(videoId)) {
      ytPlayerCache.delete(videoId);
    } else if (ytPlayerCache.size >= YT_PLAYER_CACHE_MAX) {
      const oldest = ytPlayerCache.keys().next().value;
      if (oldest !== undefined) ytPlayerCache.delete(oldest);
    }
    ytPlayerCache.set(videoId, { resp: slimResp, source: source || 'player' });

    if (cacheOnly) return null;
    const currentId = getCurrentYouTubeVideoId();
    // Only emit player payloads that match the currently active watch/shorts/live route
    if (!currentId || currentId !== videoId) return null;

    const rawThumbs = Array.isArray(vd.thumbnail?.thumbnails) ? vd.thumbnail.thumbnails : [];
    const thumbnails = rawThumbs
      .filter((t) => t && t.url)
      .map((t) => ({
        url: String(t.url),
        width: Number(t.width) || 0,
        height: Number(t.height) || 0,
      }))
      .sort((a, b) => (b.width * b.height) - (a.width * a.height));

    const sd = resp.streamingData || {};
    const allFmts = [
      ...(Array.isArray(sd.adaptiveFormats) ? sd.adaptiveFormats : []),
      ...(Array.isArray(sd.formats) ? sd.formats : []),
    ];

    const heightSet = new Set();
    let maxWidth = 0;
    let maxHeight = 0;
    const directFormats = [];

    for (const f of allFmts) {
      if (!f || typeof f !== 'object') continue;
      const mt = String(f.mimeType || '').toLowerCase();
      const h = Number(f.height) || 0;
      const w = Number(f.width) || 0;
      if (h > 0 && (mt.startsWith('video/') || w > 0)) {
        heightSet.add(h);
        if (h > maxHeight) maxHeight = h;
        if (w > maxWidth) maxWidth = w;
      }
    }

    if (Array.isArray(sd.formats)) {
      for (const f of sd.formats) {
        if (f && f.url && typeof f.url === 'string') {
          directFormats.push({
            url: f.url,
            mimeType: String(f.mimeType || ''),
            qualityLabel: String(f.qualityLabel || ''),
            width: Number(f.width) || 0,
            height: Number(f.height) || 0,
            bitrate: Number(f.bitrate) || 0,
          });
        }
      }
    }

    const availableHeights = [...heightSet].sort((a, b) => b - a);
    const lengthSec = Number(vd.lengthSeconds) || 0;

    return {
      videoId,
      isPrimaryVideo: Boolean(currentId && currentId === videoId),
      isShorts: typeof location !== 'undefined' && String(location.pathname || '').startsWith('/shorts/'),
      title: String(vd.title || ''),
      author: String(vd.author || ''),
      channelId: String(vd.channelId || ''),
      durationMs: lengthSec > 0 ? Math.round(lengthSec * 1000) : 0,
      thumbnails,
      availableHeights,
      maxWidth,
      maxHeight,
      directFormats,
      hlsManifestUrl: typeof sd.hlsManifestUrl === 'string' ? sd.hlsManifestUrl : '',
      isLive: Boolean(
        vd.isLive ||
        (vd.isLiveContent && lengthSec === 0) ||
        (typeof sd.hlsManifestUrl === 'string' && sd.hlsManifestUrl.length > 0 && lengthSec === 0)
      ),
      source: source || 'player',
    };
  }

  function processYouTubePlayerObject(obj, source) {
    try {
      const payload = extractYouTubePlayerPayload(obj, source);
      if (payload) {
        emit('YT_PLAYER_DATA', payload);
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  function scanYouTubePageInternals() {
    if (!isYouTubeHost()) return;
    try {
      const curId = getCurrentYouTubeVideoId();
      if (curId && ytPlayerCache.has(curId)) {
        const cached = ytPlayerCache.get(curId);
        if (cached?.resp && processYouTubePlayerObject(cached.resp, cached.source || 'yt-cache')) return;
      }
    } catch {
      // ignore
    }
    try {
      const shortsPlayer = document.getElementById('shorts-player');
      if (shortsPlayer && typeof shortsPlayer.getPlayerResponse === 'function') {
        const pr = shortsPlayer.getPlayerResponse();
        if (processYouTubePlayerObject(pr, 'shorts_player')) return;
      }
    } catch {
      // ignore
    }
    try {
      const moviePlayer = document.getElementById('movie_player');
      if (moviePlayer && typeof moviePlayer.getPlayerResponse === 'function') {
        const pr = moviePlayer.getPlayerResponse();
        if (processYouTubePlayerObject(pr, 'movie_player')) return;
      }
    } catch {
      // ignore
    }
    try {
      const flexy = document.querySelector('ytd-watch-flexy');
      if (flexy?.playerData && processYouTubePlayerObject(flexy.playerData, 'watch-flexy')) return;
    } catch {
      // ignore
    }
    try {
      const shorts = document.querySelector('ytd-shorts');
      if (shorts?.playerResponse && processYouTubePlayerObject(shorts.playerResponse, 'ytd-shorts')) return;
    } catch {
      // ignore
    }
    try {
      if (window.ytInitialPlayerResponse) {
        processYouTubePlayerObject(window.ytInitialPlayerResponse, 'ytInitialPlayerResponse');
      }
    } catch {
      // ignore
    }
  }

  function emit(type, payload) {
    if (!bridgeReady) {
      if (earlyQueue.length < MAX_EARLY_QUEUE) {
        earlyQueue.push({ type, payload });
      }
      return;
    }
    dispatchAuthenticated(type, payload);
  }

  function isIgnoredStreamOrSegment(url) {
    if (!url || typeof url !== 'string') return true;
    const low = url.toLowerCase();
    if (low.includes('video.twimg.com') && (/\/vid\/[^/]+\/\d+\/\d+\//.test(low) || low.includes('/aud/') || /\/pl\/(avc1|mp4a|vp9|hevc)\//.test(low) || low.endsWith('.m4s') || low.endsWith('.ts'))) {
      return true;
    }
    if (
      (low.includes('xvideos-cdn.com') || low.includes('xnxx-cdn.com')) &&
      (low.includes('preview.mp4') ||
        low.includes('preview_sfw.mp4') ||
        low.includes('_169.mp4') ||
        low.includes('lightbox-blank.gif') ||
        low.includes('hls-cdn') ||
        low.includes('mp4-cdn') ||
        low.includes('cdn77-vid'))
    ) {
      return true;
    }
    if (
      low.includes('phncdn.com') &&
      (low.includes('//kw.phncdn.com') ||
        low.includes('//ev.phncdn.com') ||
        low.includes('//ev-h.phncdn.com') ||
        low.includes('//cv-h.phncdn.com') ||
        low.includes('//dv.phncdn.com') ||
        low.includes('180p_') ||
        low.includes('.m3u8'))
    ) {
      return true;
    }
    if (/\/(?:preview|preview_sfw|mediabook|thumb_preview)\.(?:mp4|webm)|\/(?:lightbox-blank|blank)\.gif/i.test(low)) {
      return true;
    }
    if (/[?&](?:bytestart|byteend)=/i.test(low)) {
      return true;
    }
    if ((low.includes('fbcdn.net') || low.includes('cdninstagram.com')) && /\/m(?:69|78|367|412)\//i.test(low)) {
      return true;
    }
    if (low.includes('suno.com') && low.includes('/api/forbidden')) {
      return true;
    }
    if (low.includes('d2lwuy8qc234o3.cloudfront.net/1/clip/')) {
      return true;
    }
    if (/(?:^|\/)ping\.m3u8(?:[?#]|$)/i.test(low)) {
      return true;
    }
    if (
      /(?:^|\/\/)(?:[a-z0-9-]+\.)?doppio(?:cdn|streams)\.[a-z0-9-]+\//i.test(low) &&
      /\.(?:m3u8|mp4|m4s|m4a|m4v|aac|ts|webm)(?:[?#]|$)/i.test(low)
    ) {
      return true;
    }
    if (low.endsWith('.m4s') || low.endsWith('.ts') || low.includes('/seg-') || low.includes('chunk_')) {
      return true;
    }
    return false;
  }

  function looksLikeInterestingMediaUrl(url, contentType) {
    if (!url || typeof url !== 'string') return false;
    if (isIgnoredStreamOrSegment(url)) return false;
    const ct = (contentType || '').toLowerCase();
    if (ct.includes('mpegurl') || ct.includes('dash+xml') || ct.startsWith('video/') || ct === 'image/gif') {
      return true;
    }
    return /\.(mp4|webm|mov|m4v|m3u8|mpd|gif)(?:[?#]|$)/i.test(url);
  }

  function extractTweetContext(node, currentCtx) {
    if (!node || typeof node !== 'object') return currentCtx;
    const target = node.__typename === 'TweetWithVisibilityResults' && node.tweet ? node.tweet : node;

    const looksLikeTweet =
      target.__typename === 'Tweet' ||
      target.__isTweetResult === 'Tweet' ||
      typeof target.rest_id === 'string' && (target.media_entities2 || target.legacy || target.details || target.core);

    if (!looksLikeTweet) return currentCtx;

    const next = { ...currentCtx };
    if (target.rest_id) next.postId = String(target.rest_id);
    else if (target.id_str) next.postId = String(target.id_str);

    const userObj =
      target.core?.user_results?.result ||
      target.core?.user_result?.result ||
      target.author ||
      null;

    if (userObj && typeof userObj === 'object') {
      const screenName = userObj.core?.screen_name || userObj.legacy?.screen_name || userObj.screen_name;
      const authorName = userObj.core?.name || userObj.legacy?.name || userObj.name;
      if (screenName) next.author = String(screenName);
      if (authorName) next.authorName = String(authorName);
    }

    const text = target.details?.full_text || target.legacy?.full_text || target.note_tweet?.note_tweet_results?.result?.text || target.full_text;
    if (text && typeof text === 'string') {
      next.caption = text.slice(0, 220);
    }

    return next;
  }

  function normalizeMediaEntity(entity, ctx, source) {
    if (!entity || typeof entity !== 'object') return null;

    const mediaUrlHttps = entity.media_url_https || entity.media_url || '';
    const hasVideoVariants = Array.isArray(entity.video_info?.variants) && entity.video_info.variants.length > 0;
    const xType = entity.type || (hasVideoVariants ? 'video' : mediaUrlHttps ? 'photo' : '');

    if (!xType && !mediaUrlHttps && !hasVideoVariants) return null;
    if (xType && !['photo', 'video', 'animated_gif', 'image'].includes(String(xType).toLowerCase())) {
      if (!hasVideoVariants) return null;
    }

    const normalizedType =
      xType === 'animated_gif'
        ? 'animated_gif'
        : xType === 'video' || hasVideoVariants
          ? 'video'
          : 'photo';

    const variants = [];
    if (hasVideoVariants) {
      for (const v of entity.video_info.variants) {
        if (!v || !v.url || isIgnoredStreamOrSegment(v.url)) continue;
        variants.push({
          url: v.url,
          contentType: v.content_type || v.contentType || '',
          bitrate: Number(v.bitrate) || 0,
        });
      }
    }

    const origW = Number(entity.original_info?.width || entity.sizes?.large?.w || entity.width || 0);
    const origH = Number(entity.original_info?.height || entity.sizes?.large?.h || entity.height || 0);
    const durationMs = Number(entity.video_info?.duration_millis || entity.video_info?.durationMillis || 0);

    let postId = ctx.postId || '';
    let author = ctx.author || '';
    const expandedUrl = entity.expanded_url || entity.expandedUrl || '';
    if ((!postId || !author) && expandedUrl) {
      const m = expandedUrl.match(/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/]+)\/status\/(\d+)/i);
      if (m) {
        if (!author && m[1] !== 'i') author = m[1];
        if (!postId) postId = m[2];
      }
    }

    return {
      mediaId: String(entity.id_str || entity.media_key || entity.id || ''),
      xType: normalizedType,
      mediaUrlHttps: String(mediaUrlHttps || ''),
      expandedUrl: String(expandedUrl || ''),
      width: origW,
      height: origH,
      durationMs,
      variants,
      postId,
      author,
      authorName: ctx.authorName || '',
      caption: ctx.caption || '',
      source: source || 'graphql',
    };
  }

  function extractUnifiedCardMedia(node, ctx, out, source) {
    try {
      const bv = node?.card?.legacy?.binding_values;
      if (!Array.isArray(bv)) return;
      for (const item of bv) {
        if (item?.key === 'unified_card' && typeof item?.value?.string_value === 'string') {
          const parsed = jsonParse(item.value.string_value);
          if (parsed && parsed.media_entities && typeof parsed.media_entities === 'object') {
            for (const entity of Object.values(parsed.media_entities)) {
              const norm = normalizeMediaEntity(entity, ctx, source);
              if (norm) out.push(norm);
            }
          }
        }
      }
    } catch {
      // Ignore malformed card JSON
    }
  }

  function extractXMediaFromPayload(root, source) {
    const out = [];
    const visited = new WeakSet();

    function walk(node, ctx, depth) {
      if (!node || typeof node !== 'object' || depth > 28) return;
      if (visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], ctx, depth + 1);
        }
        return;
      }

      const nextCtx = extractTweetContext(node, ctx);

      // 2026 x-web primary field: media_entities2
      const mediaLists = [
        node.media_entities2,
        node.mediaEntities,
        node.extended_entities?.media,
        node.legacy?.extended_entities?.media,
        node.legacy?.entities?.media,
        node.entities?.media,
      ];

      for (const list of mediaLists) {
        if (Array.isArray(list)) {
          for (const entity of list) {
            const norm = normalizeMediaEntity(entity, nextCtx, source);
            if (norm) out.push(norm);
          }
        }
      }

      if (node.card?.legacy?.binding_values) {
        extractUnifiedCardMedia(node, nextCtx, out, source);
      }

      // Standalone media object (e.g. from Relay record or partial payload)
      if (
        (node.media_url_https || node.video_info?.variants) &&
        (node.type === 'photo' || node.type === 'video' || node.type === 'animated_gif' || node.__typename === 'ApiMediaEntity')
      ) {
        const norm = normalizeMediaEntity(node, nextCtx, source);
        if (norm) out.push(norm);
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === 'media_entities2' || k === 'extended_entities') continue;
        const v = node[k];
        if (v && typeof v === 'object') {
          walk(v, nextCtx, depth + 1);
        }
      }
    }

    walk(root, {}, 0);
    return deduplicateRawRecords(out);
  }

  function deduplicateRawRecords(records) {
    const map = new Map();
    for (const r of records) {
      const key = r.mediaId
        ? `${r.xType}:${r.mediaId}`
        : `${r.xType}:${r.mediaUrlHttps || r.variants?.[0]?.url || ''}`;
      if (!key || key.endsWith(':')) continue;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, r);
      } else {
        map.set(key, {
          ...prev,
          ...r,
          variants: (r.variants?.length || 0) >= (prev.variants?.length || 0) ? r.variants : prev.variants,
          mediaUrlHttps: r.mediaUrlHttps || prev.mediaUrlHttps,
          width: Math.max(prev.width || 0, r.width || 0),
          height: Math.max(prev.height || 0, r.height || 0),
          durationMs: Math.max(prev.durationMs || 0, r.durationMs || 0),
          postId: r.postId || prev.postId,
          author: r.author || prev.author,
          authorName: r.authorName || prev.authorName,
          caption: r.caption || prev.caption,
        });
      }
    }
    return [...map.values()];
  }

  function isXApiUrl(url) {
    return /^https:\/\/(?:(?:api|mobile|pro|www)\.)?(?:x|twitter)\.com\/(?:i\/api\/)?(?:graphql|1\.1|2)\//i.test(url || '');
  }

  function processXJsonText(text, source) {
    if (!text || typeof text !== 'string') return;
    if (!text.includes('media_entities2') && !text.includes('video_info') && !text.includes('media_url_https')) {
      return;
    }
    try {
      const data = jsonParse(text);
      const records = extractXMediaFromPayload(data, source);
      if (records.length > 0) {
        emit('X_MEDIA_BATCH', records);
      }
    } catch {
      // Ignore non-JSON payloads
    }
  }

  // --- Instagram GraphQL / SSR Extractor ---
  const igPostCache = new Map();
  const IG_POST_CACHE_MAX = 250;

  function isInstagramApiUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /^(?:https:\/\/(?:www\.|i\.|graph\.)?instagram\.com)?\/(?:api\/graphql|graphql\/query|api\/v1\/(?:media|feed|clips|reels|stories|users|tags|locations)\/)/i.test(url);
  }

  function parseIsoDurationMs(isoStr) {
    if (!isoStr || typeof isoStr !== 'string') return 0;
    const m = isoStr.match(/^PT?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
    if (!m || (!m[1] && !m[2] && !m[3])) return 0;
    const hrs = parseInt(m[1] || '0', 10);
    const mins = parseInt(m[2] || '0', 10);
    const secs = parseFloat(m[3] || '0');
    const total = hrs * 3600 + mins * 60 + secs;
    return total > 0 ? Math.round(total * 1000) : 0;
  }

  function extractIgDurationMs(node) {
    const rawSec = Number(node?.video_duration || node?.duration || 0);
    if (rawSec > 0) return Math.round(rawSec * 1000);
    const mpd = typeof node?.video_dash_manifest === 'string' ? node.video_dash_manifest : '';
    if (mpd) {
      const m = mpd.match(/(?:mediaPresentationDuration|duration)="(PT[^"]+)"/i);
      if (m) {
        const ms = parseIsoDurationMs(m[1]);
        if (ms > 0) return ms;
      }
    }
    return 0;
  }

  function extractIgImageCandidates(node) {
    const cands = Array.isArray(node?.image_versions2?.candidates) ? node.image_versions2.candidates : [];
    const out = [];
    for (const c of cands) {
      if (!c || !c.url || typeof c.url !== 'string') continue;
      if (isIgnoredStreamOrSegment(c.url)) continue;
      out.push({
        url: String(c.url),
        width: Number(c.width) || 0,
        height: Number(c.height) || 0,
      });
    }
    out.sort((a, b) => (b.width * b.height) - (a.width * a.height));
    return out;
  }

  function extractIgVideoCandidates(node) {
    const vids = Array.isArray(node?.video_versions) ? node.video_versions : [];
    const out = [];
    for (const v of vids) {
      if (!v || !v.url || typeof v.url !== 'string') continue;
      if (isIgnoredStreamOrSegment(v.url)) continue;
      out.push({
        url: String(v.url),
        width: Number(v.width) || 0,
        height: Number(v.height) || 0,
        type: Number(v.type) || 0,
      });
    }
    out.sort((a, b) => (b.width * b.height) - (a.width * a.height));
    return out;
  }

  function normalizeIgSlide(slideNode) {
    if (!slideNode || typeof slideNode !== 'object') return null;
    const images = extractIgImageCandidates(slideNode);
    const videos = extractIgVideoCandidates(slideNode);
    const hasDashManifest = typeof slideNode.video_dash_manifest === 'string' && slideNode.video_dash_manifest.includes('<MPD');
    const mediaType = Number(slideNode.media_type) || (videos.length > 0 || hasDashManifest ? 2 : 1);
    if (images.length === 0 && videos.length === 0 && !hasDashManifest) return null;
    return {
      pk: String(slideNode.pk || slideNode.id || ''),
      mediaType,
      width: Number(slideNode.original_width || videos[0]?.width || images[0]?.width || 0),
      height: Number(slideNode.original_height || videos[0]?.height || images[0]?.height || 0),
      durationMs: extractIgDurationMs(slideNode),
      images,
      videos,
      hasDashManifest,
    };
  }

  function normalizeIgMediaNode(node, source) {
    if (!node || typeof node !== 'object') return null;
    if (node.is_ad === true || node.ad_id || node.product_type === 'ad') return null;

    const shortcode = typeof node.code === 'string' && node.code.length >= 5 ? node.code : '';
    const pk = node.pk ? String(node.pk) : (typeof node.id === 'string' || typeof node.id === 'number' ? String(node.id).split('_')[0] : '');
    if (!shortcode && !pk) return null;

    const rawCarousel = Array.isArray(node.carousel_media) ? node.carousel_media : [];
    const carousel = [];
    for (const s of rawCarousel) {
      const normSlide = normalizeIgSlide(s);
      if (normSlide) carousel.push(normSlide);
    }

    const images = extractIgImageCandidates(node);
    const videos = extractIgVideoCandidates(node);
    const hasDashManifest = typeof node.video_dash_manifest === 'string' && node.video_dash_manifest.includes('<MPD');

    if (carousel.length === 0 && images.length === 0 && videos.length === 0 && !hasDashManifest) {
      return null;
    }

    const userObj = (node.user && typeof node.user === 'object') ? node.user : (node.owner && typeof node.owner === 'object' ? node.owner : {});
    const author = String(userObj.username || '');
    const authorName = String(userObj.full_name || '');
    const rawCaption = typeof node.caption === 'string' ? node.caption : (typeof node.caption?.text === 'string' ? node.caption.text : '');
    const coauthors = Array.isArray(node.coauthor_producers)
      ? node.coauthor_producers.map((c) => c?.username).filter(Boolean).map(String)
      : [];

    const mediaType = Number(node.media_type) || (carousel.length > 0 ? 8 : (videos.length > 0 || hasDashManifest ? 2 : 1));
    return {
      pk,
      shortcode,
      mediaType,
      productType: String(node.product_type || ''),
      author,
      authorName,
      coauthors,
      caption: rawCaption.slice(0, 220),
      width: Number(node.original_width || videos[0]?.width || images[0]?.width || 0),
      height: Number(node.original_height || videos[0]?.height || images[0]?.height || 0),
      durationMs: extractIgDurationMs(node),
      images,
      videos,
      hasDashManifest,
      carousel,
      source: source || 'ig-graphql',
    };
  }

  function extractIgMediaFromPayload(root, source) {
    const out = [];
    const visited = new WeakSet();
    const AD_SKIP_KEYS = new Set(['xdt_injected_reels_units', 'ad_media_items', 'injected', 'ad', 'ad_action']);

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 30) return;
      if (visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1);
        }
        return;
      }

      if (node.is_ad === true || node.ad_id) return;

      const hasIgMediaShape =
        (typeof node.code === 'string' && node.code.length >= 5 || Boolean(node.pk)) &&
        Boolean(node.image_versions2?.candidates || node.video_versions || node.carousel_media || node.video_dash_manifest);

      if (hasIgMediaShape) {
        const norm = normalizeIgMediaNode(node, source);
        if (norm) out.push(norm);
        return;
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (AD_SKIP_KEYS.has(k)) continue;
        const v = node[k];
        if (v && typeof v === 'object') {
          walk(v, depth + 1);
        }
      }
    }

    walk(root, 0);
    return deduplicateIgPosts(out);
  }

  function deduplicateIgPosts(records) {
    const map = new Map();
    for (const r of records) {
      const key = r.shortcode || r.pk;
      if (!key) continue;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, r);
      } else {
        map.set(key, {
          ...prev,
          ...r,
          shortcode: r.shortcode || prev.shortcode,
          pk: r.pk || prev.pk,
          author: r.author || prev.author,
          authorName: r.authorName || prev.authorName,
          caption: r.caption || prev.caption,
          coauthors: (r.coauthors?.length || 0) >= (prev.coauthors?.length || 0) ? r.coauthors : prev.coauthors,
          width: Math.max(prev.width || 0, r.width || 0),
          height: Math.max(prev.height || 0, r.height || 0),
          durationMs: Math.max(prev.durationMs || 0, r.durationMs || 0),
          images: (r.images?.length || 0) >= (prev.images?.length || 0) ? r.images : prev.images,
          videos: (r.videos?.length || 0) >= (prev.videos?.length || 0) ? r.videos : prev.videos,
          hasDashManifest: Boolean(prev.hasDashManifest || r.hasDashManifest),
          carousel: (r.carousel?.length || 0) >= (prev.carousel?.length || 0) ? r.carousel : prev.carousel,
        });
      }
    }
    return [...map.values()];
  }

  function rememberAndEmitIgPosts(records) {
    if (!Array.isArray(records) || records.length === 0) return;
    const deduped = deduplicateIgPosts(records);
    for (const rec of deduped) {
      const key = rec.shortcode || rec.pk;
      if (!key) continue;
      if (!igPostCache.has(key) && igPostCache.size >= IG_POST_CACHE_MAX) {
        const oldest = igPostCache.keys().next().value;
        if (oldest !== undefined) igPostCache.delete(oldest);
      }
      const prev = igPostCache.get(key);
      igPostCache.set(key, prev ? deduplicateIgPosts([prev, rec])[0] : rec);
    }
    emit('IG_MEDIA_BATCH', deduped);
  }

  function processInstagramJsonText(text, source) {
    if (!text || typeof text !== 'string') return;
    if (
      !text.includes('image_versions2') &&
      !text.includes('video_versions') &&
      !text.includes('carousel_media') &&
      !text.includes('video_dash_manifest')
    ) {
      return;
    }
    const cleaned = text.replace(/^\s*for\s*\(;;\)\s*;\s*/, '').trim();
    if (!cleaned) return;
    const collected = [];
    try {
      const parsed = jsonParse(cleaned);
      collected.push(...extractIgMediaFromPayload(parsed, source));
    } catch {
      if (cleaned.includes('\n')) {
        for (const line of cleaned.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('{')) continue;
          try {
            const parsed = jsonParse(trimmed);
            collected.push(...extractIgMediaFromPayload(parsed, source));
          } catch {
            // Ignore partial NDJSON line
          }
        }
      }
    }
    if (collected.length > 0) {
      rememberAndEmitIgPosts(collected);
    }
  }

  // --- Suno Catalog / Workspace Extractor (metadata only; never touches /a/api/mango/rights) ---
  const sunoClipCache = new Map();
  const SUNO_CLIP_CACHE_MAX = 250;

  function isSunoCatalogApiUrl(url) {
    if (!url || typeof url !== 'string') return false;
    if (/\/mango\/rights\b/i.test(url)) return false;
    return /^(?:https:\/\/(?:studio-api(?:[.-]prod)?\.|(?:www\.)?)?suno\.(?:com|ai))?\/(?:a\/)?api\/(?:feed|project|unified\/feed|clip|clips|gen)\b/i.test(url);
  }

  function extractSunoClipsFromPayload(root, source) {
    const out = [];
    const visited = new WeakSet();

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 20) return;
      if (visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }

      const id = typeof node.id === 'string' && /^[0-9a-f-]{16,}$/i.test(node.id) ? node.id : '';
      const looksLikeClip =
        id &&
        (node.entity_type === 'song_schema' ||
          node.audio_url !== undefined ||
          Array.isArray(node.media_urls));

      if (looksLikeClip) {
        const meta = node.metadata && typeof node.metadata === 'object' ? node.metadata : {};
        const durSec = Number(meta.duration) || 0;
        const rawMedia = Array.isArray(node.media_urls) ? node.media_urls : [];
        out.push({
          id,
          title: String(node.title || '').trim(),
          author: String(node.handle || '').trim(),
          authorName: String(node.display_name || '').trim(),
          tags: String(meta.tags || '').trim(),
          durationMs: durSec > 0 ? Math.round(durSec * 1000) : 0,
          audioUrl: typeof node.audio_url === 'string' ? node.audio_url : '',
          videoUrl: typeof node.video_url === 'string' ? node.video_url : '',
          imageUrl: typeof node.image_url === 'string' ? node.image_url : '',
          imageLargeUrl: typeof node.image_large_url === 'string' ? node.image_large_url : '',
          mediaUrls: rawMedia
            .filter((m) => m && typeof m === 'object' && m.url)
            .map((m) => ({
              url: String(m.url),
              contentType: String(m.content_type || ''),
              encoding: String(m.encoding || ''),
            })),
          source: source || 'suno-api',
        });
        return;
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const v = node[keys[i]];
        if (v && typeof v === 'object') walk(v, depth + 1);
      }
    }

    walk(root, 0);
    return out;
  }

  function rememberAndEmitSunoClips(clips) {
    if (!Array.isArray(clips) || clips.length === 0) return;
    const map = new Map();
    for (const c of clips) {
      if (!c || !c.id) continue;
      map.set(c.id, c);
      if (!sunoClipCache.has(c.id) && sunoClipCache.size >= SUNO_CLIP_CACHE_MAX) {
        const oldest = sunoClipCache.keys().next().value;
        if (oldest !== undefined) sunoClipCache.delete(oldest);
      }
      sunoClipCache.set(c.id, c);
    }
    if (map.size > 0) emit('SUNO_MEDIA_BATCH', [...map.values()]);
  }

  function processSunoJsonText(text, source) {
    if (!text || typeof text !== 'string') return;
    if (!text.includes('audio_url') && !text.includes('media_urls') && !text.includes('song_schema')) return;
    try {
      const parsed = jsonParse(text);
      const clips = extractSunoClipsFromPayload(parsed, source);
      if (clips.length > 0) rememberAndEmitSunoClips(clips);
    } catch {
      // Ignore non-JSON payloads
    }
  }

  function scanSunoPageInternals() {
    if (!isSunoHost()) return;
    if (sunoClipCache.size > 0) {
      const songMatch = (location.pathname || '').match(/^\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (songMatch) {
        const targetId = songMatch[1].toLowerCase();
        const exact =
          sunoClipCache.get(targetId) ||
          [...sunoClipCache.values()].find((c) => String(c?.id || '').toLowerCase() === targetId);
        if (exact) {
          emit('SUNO_MEDIA_BATCH', [exact]);
        }
        return;
      }
      const visibleIds = new Set();
      try {
        const nodes = document.querySelectorAll('a[href*="/song/"], [data-clip-id]');
        for (const el of nodes) {
          const cid = el.getAttribute?.('data-clip-id') || '';
          if (cid && /^[0-9a-f-]{16,}$/i.test(cid)) visibleIds.add(cid.toLowerCase());
          const href = el.getAttribute?.('href') || '';
          const m = href.match(/\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
          if (m) visibleIds.add(m[1].toLowerCase());
        }
      } catch {
        // Ignore DOM query errors
      }
      if (visibleIds.size > 0) {
        const scoped = [];
        for (const clip of sunoClipCache.values()) {
          if (clip?.id && visibleIds.has(String(clip.id).toLowerCase())) {
            scoped.push(clip);
          }
        }
        if (scoped.length > 0) {
          emit('SUNO_MEDIA_BATCH', scoped);
        }
      }
    }
  }

  if (isXHost() || isYouTubeHost() || isInstagramHost() || isSunoHost()) {
    const isSuppressedXTimelineOnStatus = (url) =>
      /\/status\/\d+/i.test(location.pathname || '') &&
      /\/(?:HomeTimeline|HomeLatestTimeline)\b/i.test(String(url || ''));

    const MAX_CLONE_TEXT_BYTES = 8 * 1024 * 1024;
    async function readClonedTextBounded(res) {
      const cl = Number(res.headers?.get?.('content-length') || 0);
      if (cl > MAX_CLONE_TEXT_BYTES) return '';
      const cloned = res.clone();
      if (cloned.body && typeof cloned.body.getReader === 'function') {
        const reader = cloned.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > MAX_CLONE_TEXT_BYTES) {
              await reader.cancel().catch(() => {});
              return '';
            }
            chunks.push(value);
          }
        } finally {
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
        const buf = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
        return new TextDecoder('utf-8').decode(buf);
      }
      const txt = await cloned.text();
      return txt.length <= MAX_CLONE_TEXT_BYTES ? txt : '';
    }

    // 1. Hook window.fetch (X.com, YouTube, Instagram & Suno only — prevents unrelated sites from blaming extension in console)
    try {
      const origFetch = window.fetch;
      if (typeof origFetch === 'function' && !hookedFns.has(origFetch)) {
        const hookedFetch = function hookedFetch(input, init) {
          let reqUrl = '';
          try {
            reqUrl =
              typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.href
                  : input?.url || '';
          } catch {
            reqUrl = '';
          }
          const promise = origFetch.apply(this, arguments);

          if (promise && typeof promise.then === 'function') {
            promise.then((res) => {
              try {
                if (!res || !res.ok) return;
                const finalUrl = res.url || reqUrl;
                const ct = (res.headers?.get?.('content-type') || '').toLowerCase();

                if (isXHost() && isXApiUrl(finalUrl) && ct.includes('json')) {
                  if (!isSuppressedXTimelineOnStatus(finalUrl)) {
                    readClonedTextBounded(res).then((txt) => { if (txt) processXJsonText(txt, 'fetch'); }).catch(() => {});
                  }
                } else if (
                  isYouTubeHost() &&
                  (finalUrl.includes('/youtubei/v1/player') || finalUrl.includes('/youtubei/v1/reel/reel_item_watch')) &&
                  ct.includes('json')
                ) {
                  readClonedTextBounded(res).then((txt) => {
                    if (!txt) return;
                    const data = jsonParse(txt);
                    const pr = data?.playerResponse || data;
                    processYouTubePlayerObject(pr, 'fetch-player');
                  }).catch(() => {});
                } else if (isInstagramHost() && isInstagramApiUrl(finalUrl) && (!ct || ct.includes('json') || ct.includes('javascript') || ct.includes('text/plain'))) {
                  readClonedTextBounded(res).then((txt) => { if (txt) processInstagramJsonText(txt, 'ig-fetch'); }).catch(() => {});
                } else if (isSunoHost() && isSunoCatalogApiUrl(finalUrl) && ct.includes('json')) {
                  readClonedTextBounded(res).then((txt) => { if (txt) processSunoJsonText(txt, 'suno-fetch'); }).catch(() => {});
                } else if (!isInstagramHost() && !isSunoHost() && looksLikeInterestingMediaUrl(finalUrl, ct)) {
                  emit('PAGE_MEDIA_URL', { url: finalUrl, contentType: ct });
                }
              } catch {
                // Ignore hook errors
              }
            }).catch(() => {});
          }

          return promise;
        };
        window.fetch = maskWrappedFunction(hookedFetch, origFetch);
      }
    } catch {
      // Ignore if window.fetch is non-configurable
    }

    // 2. Hook XMLHttpRequest (X.com, YouTube, Instagram & Suno only)
    try {
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      const xhrUrlMap = new WeakMap();
      const xhrLoadBound = new WeakSet();

      const readSafeXhrText = (xhr) => {
        const t = xhr.responseText;
        return typeof t === 'string' && t.length > 0 && t.length <= MAX_CLONE_TEXT_BYTES ? t : '';
      };

      const onXhrLoad = function onXhrLoad() {
        try {
          const finalUrl = this.responseURL || xhrUrlMap.get(this) || '';
          const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
          if (isXHost() && isXApiUrl(finalUrl) && ct.includes('json')) {
            if (!isSuppressedXTimelineOnStatus(finalUrl)) {
              if (this.responseType === '' || this.responseType === 'text') {
                const txt = readSafeXhrText(this);
                if (txt) processXJsonText(txt, 'xhr');
              } else if (this.responseType === 'json' && this.response) {
                const records = extractXMediaFromPayload(this.response, 'xhr');
                if (records.length > 0) emit('X_MEDIA_BATCH', records);
              }
            }
          } else if (
            isYouTubeHost() &&
            (finalUrl.includes('/youtubei/v1/player') || finalUrl.includes('/youtubei/v1/reel/reel_item_watch')) &&
            ct.includes('json')
          ) {
            if (this.responseType === '' || this.responseType === 'text') {
              const txt = readSafeXhrText(this);
              if (txt) {
                try {
                  const parsed = jsonParse(txt);
                  processYouTubePlayerObject(parsed?.playerResponse || parsed, 'xhr-player');
                } catch {
                  // ignore
                }
              }
            } else if (this.responseType === 'json' && this.response) {
              processYouTubePlayerObject(this.response?.playerResponse || this.response, 'xhr-player');
            }
          } else if (isInstagramHost() && isInstagramApiUrl(finalUrl) && (!ct || ct.includes('json') || ct.includes('javascript') || ct.includes('text/plain'))) {
            if (this.responseType === '' || this.responseType === 'text') {
              const txt = readSafeXhrText(this);
              if (txt) processInstagramJsonText(txt, 'ig-xhr');
            } else if (this.responseType === 'json' && this.response) {
              const records = extractIgMediaFromPayload(this.response, 'ig-xhr');
              if (records.length > 0) rememberAndEmitIgPosts(records);
            }
          } else if (isSunoHost() && isSunoCatalogApiUrl(finalUrl) && ct.includes('json')) {
            if (this.responseType === '' || this.responseType === 'text') {
              const txt = readSafeXhrText(this);
              if (txt) processSunoJsonText(txt, 'suno-xhr');
            } else if (this.responseType === 'json' && this.response) {
              const clips = extractSunoClipsFromPayload(this.response, 'suno-xhr');
              if (clips.length > 0) rememberAndEmitSunoClips(clips);
            }
          } else if (!isInstagramHost() && !isSunoHost() && looksLikeInterestingMediaUrl(finalUrl, ct)) {
            emit('PAGE_MEDIA_URL', { url: finalUrl, contentType: ct });
          }
        } catch {
          // Ignore XHR inspect errors
        }
      };

      const hookedOpen = function hookedOpen(method, url) {
        try {
          xhrUrlMap.set(this, typeof url === 'string' ? url : url instanceof URL ? url.href : String(url || ''));
        } catch {
          // Never break host XMLHttpRequest.open
        }
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.open = maskWrappedFunction(hookedOpen, origOpen);

      const hookedSend = function hookedSend() {
        try {
          if (!xhrLoadBound.has(this)) {
            xhrLoadBound.add(this);
            if (typeof rawAddEv === 'function') rawAddEv.call(this, 'load', onXhrLoad);
            else this.addEventListener('load', onXhrLoad);
          }
        } catch {
          // Ignore listener errors
        }
        return origSend.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = maskWrappedFunction(hookedSend, origSend);
    } catch {
      // Ignore if XHR prototype locked
    }
  }

  // 3. Hook SPA navigation (pushState / replaceState / popstate)
  try {
    let lastHref = location.href;
    function notifyRouteChange() {
      const current = location.href;
      if (current !== lastHref) {
        let routeChangedPath = true;
        try {
          const prevU = new URL(lastHref);
          const curU = new URL(current);
          routeChangedPath = prevU.pathname !== curU.pathname || prevU.search !== curU.search;
        } catch {
          // keep true
        }
        lastHref = current;
        if (routeChangedPath) {
          if (typeof stopActiveMsePreview === 'function') stopActiveMsePreview();
          if (typeof stopActiveMseCapture === 'function') stopActiveMseCapture();
          if (typeof clearCapturedAudioState === 'function') clearCapturedAudioState();
        }
        emit('ROUTE_CHANGE', { url: current });
        if (isYouTubeHost()) {
          setTimeout(scanYouTubePageInternals, 80);
          setTimeout(scanYouTubePageInternals, 500);
        } else if (isInstagramHost()) {
          setTimeout(scanInstagramPageInternals, 140);
          setTimeout(scanInstagramPageInternals, 850);
        }
      }
    }
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = maskWrappedFunction(function hookedPushState() {
      const ret = origPush.apply(this, arguments);
      try { notifyRouteChange(); } catch { /* Never break host SPA router */ }
      return ret;
    }, origPush);
    history.replaceState = maskWrappedFunction(function hookedReplaceState() {
      const ret = origReplace.apply(this, arguments);
      try { notifyRouteChange(); } catch { /* Never break host SPA router */ }
      return ret;
    }, origReplace);
    origWinAddEventListener('popstate', notifyRouteChange);
    origWinAddEventListener('yt-navigate-finish', () => {
      try { notifyRouteChange(); } catch { /* ignore */ }
      setTimeout(scanYouTubePageInternals, 150);
      setTimeout(scanYouTubePageInternals, 900);
    });
  } catch {
    // Ignore history hook failures
  }

  // 4. SSR <script> Scanner for balanced JSON around media_entities2 / video_info
  function extractBalancedObjectAround(str, anchorIdx) {
    let start = anchorIdx;
    let depth = 0;
    let inString = false;
    let escape = false;

    // Walk backwards from before anchor quote to find enclosing '{'
    for (let i = anchorIdx - 1; i >= 0 && anchorIdx - i < 120000; i--) {
      const ch = str[i];
      if (ch === '"') {
        let bs = 0;
        for (let k = i - 1; k >= 0 && str[k] === '\\'; k--) bs++;
        if (bs % 2 === 0) inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '}') depth++;
      else if (ch === '{') {
        if (depth === 0) {
          start = i;
          break;
        }
        depth--;
      }
    }
    if (str[start] !== '{') return null;

    // Walk forwards from start to find matching '}'
    depth = 0;
    inString = false;
    escape = false;
    for (let i = start; i < str.length && i - start < 500000; i++) {
      const ch = str[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            return { jsonText: str.slice(start, i + 1), endIdx: i + 1 };
          }
        }
      }
    }
    return null;
  }

  function scanXScripts() {
    const out = [];
    const scripts = document.querySelectorAll('script:not([src])');
    for (const sc of scripts) {
      const raw = sc.textContent || '';
      if (!raw || raw.length < 30) continue;
      if (!raw.includes('media_entities2') && !raw.includes('video_info') && !raw.includes('amplify_video')) continue;

      const candidates = [raw];
      // Handle escaped JSON strings inside Next/RSC/SSR script pushes
      if (raw.includes('\\"media_entities2\\"') || raw.includes('\\"video_info\\"')) {
        try {
          candidates.push(raw.replace(/\\(\\|"|\/)/g, '$1'));
        } catch {
          // ignore
        }
      }

      for (const text of candidates) {
        let searchFrom = 0;
        let matches = 0;
        while (matches < 40) {
          const idx1 = text.indexOf('"media_entities2"', searchFrom);
          const idx2 = text.indexOf('"video_info"', searchFrom);
          const idx = idx1 === -1 ? idx2 : idx2 === -1 ? idx1 : Math.min(idx1, idx2);
          if (idx === -1) break;
          matches++;
          const block = extractBalancedObjectAround(text, idx);
          if (block) {
            try {
              const parsed = jsonParse(block.jsonText);
              const extracted = extractXMediaFromPayload(parsed, 'ssr-script');
              for (const r of extracted) out.push(r);
            } catch {
              // Try climbing one level up if partial object
            }
            searchFrom = Math.max(block.endIdx, idx + 16);
          } else {
            searchFrom = idx + 16;
          }
        }
      }
    }
    return out;
  }

  // 5. React 19 Fiber + Relay RecordSource Scanner
  function resolveRelayRecord(recordMap, record, depth, seenIds) {
    if (!record || typeof record !== 'object' || depth > 12) return record;
    if (Array.isArray(record)) {
      return record.map((item) => resolveRelayRecord(recordMap, item, depth + 1, seenIds));
    }

    const out = Object.create(null);
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const v = record[k];
      if (k === '__ref' && typeof v === 'string') {
        if (seenIds.has(v)) return null;
        const target = recordMap.get(v);
        if (target) {
          seenIds.add(v);
          const resolved = resolveRelayRecord(recordMap, target, depth + 1, seenIds);
          seenIds.delete(v);
          return resolved;
        }
        return null;
      }
      if (k === '__refs' && Array.isArray(v)) {
        const arr = [];
        for (const refId of v) {
          if (typeof refId !== 'string' || seenIds.has(refId)) continue;
          const target = recordMap.get(refId);
          if (target) {
            seenIds.add(refId);
            const resolved = resolveRelayRecord(recordMap, target, depth + 1, seenIds);
            seenIds.delete(refId);
            if (resolved) arr.push(resolved);
          }
        }
        return arr;
      }
      // Relay stores field args in keys like media_entities2(...) or variants
      const cleanKey = k.includes('(') ? k.slice(0, k.indexOf('(')) : k;
      if (cleanKey === '__proto__' || cleanKey === 'constructor' || cleanKey === 'prototype') continue;
      if (v && typeof v === 'object') {
        out[cleanKey] = resolveRelayRecord(recordMap, v, depth + 1, seenIds);
      } else {
        out[cleanKey] = v;
      }
    }
    return out;
  }

  function extractFromRelayStore(storeCandidate, out) {
    try {
      let recordSource = null;
      if (typeof storeCandidate?.getStore === 'function') {
        const st = storeCandidate.getStore();
        recordSource = typeof st?.getSource === 'function' ? st.getSource() : st?._recordSource || null;
      } else if (typeof storeCandidate?.getSource === 'function') {
        recordSource = storeCandidate.getSource();
      } else if (typeof storeCandidate?.getRecordIDs === 'function' && typeof storeCandidate?.get === 'function') {
        recordSource = storeCandidate;
      }
      if (!recordSource) return;

      const recordMap = new Map();
      if (typeof recordSource.getRecordIDs === 'function' && typeof recordSource.get === 'function') {
        const ids = recordSource.getRecordIDs();
        for (let i = 0; i < ids.length && i < 12000; i++) {
          const rec = recordSource.get(ids[i]);
          if (rec) recordMap.set(ids[i], rec);
        }
      } else if (recordSource._records instanceof Map) {
        let count = 0;
        for (const [k, v] of recordSource._records.entries()) {
          if (count++ >= 12000) break;
          if (v) recordMap.set(k, v);
        }
      } else if (recordSource._records && typeof recordSource._records === 'object') {
        let count = 0;
        for (const [k, v] of Object.entries(recordSource._records)) {
          if (count++ >= 12000) break;
          if (v) recordMap.set(k, v);
        }
      } else if (typeof recordSource.toJSON === 'function') {
        const json = recordSource.toJSON();
        if (json && typeof json === 'object') {
          let count = 0;
          for (const [k, v] of Object.entries(json)) {
            if (count++ >= 12000) break;
            if (v) recordMap.set(k, v);
          }
        }
      }
      if (recordMap.size === 0) return;

      // On X status routes (including /i/web/status/ and /photo/|/video/ modals), scope Relay store dump to allowed root tweets
      let allowedTweetIds = null;
      const pathname = location.pathname || '';
      const statusRouteMatch = pathname.match(/\/status\/(\d+)/i);
      if (statusRouteMatch) {
        allowedTweetIds = new Set([statusRouteMatch[1]]);
        try {
          const isModal = /\/(?:photo|video)\/\d+/i.test(pathname);
          const modalRoot = isModal ? document.querySelector('[role="dialog"]') : null;
          const scopeNode = modalRoot || document;
          const domLinks = scopeNode.querySelectorAll('article[data-testid="tweet"] a[href*="/status/"], [role="article"] a[href*="/status/"]');
          for (const a of domLinks) {
            const m = (a.getAttribute?.('href') || '').match(/\/status\/(\d+)/i);
            if (m) allowedTweetIds.add(m[1]);
          }
        } catch {
          // ignore
        }
      }

      for (const rec of recordMap.values()) {
        if (!rec || typeof rec !== 'object') continue;
        const type = rec.__typename;
        if (allowedTweetIds) {
          // Scope top-level Relay records to allowed Tweet/TweetWithVisibilityResults roots so nested Quote-Tweets
          // are preserved while unrelated tweets and standalone empty-postId ApiMediaEntity records are excluded.
          if (type !== 'Tweet' && type !== 'TweetWithVisibilityResults') continue;
          let rootId = rec.rest_id ? String(rec.rest_id) : '';
          if (!rootId && type === 'TweetWithVisibilityResults' && rec.tweet) {
            const inner = rec.tweet.__ref ? recordMap.get(rec.tweet.__ref) : rec.tweet;
            if (inner?.rest_id) rootId = String(inner.rest_id);
          }
          if (!rootId || !allowedTweetIds.has(rootId)) continue;
          const resolved = resolveRelayRecord(recordMap, rec, 0, new Set());
          if (resolved) {
            const extracted = extractXMediaFromPayload(resolved, 'relay-store');
            for (const item of extracted) {
              out.push(item);
            }
          }
          continue;
        }
        const keys = Object.keys(rec);
        const hasTweetMedia =
          type === 'Tweet' ||
          type === 'TweetWithVisibilityResults' ||
          type === 'ApiMediaEntity' ||
          keys.some((k) => k.startsWith('media_entities2') || k.startsWith('video_info') || k.startsWith('extended_entities'));
        if (!hasTweetMedia) continue;

        const resolved = resolveRelayRecord(recordMap, rec, 0, new Set());
        if (resolved) {
          const extracted = extractXMediaFromPayload(resolved, 'relay-store');
          for (const item of extracted) {
            out.push(item);
          }
        }
      }
    } catch {
      // Ignore Relay store read errors
    }
  }

  const RELAY_ENV_KEYS = ['environment', 'relayEnvironment', 'value', 'context', 'router', 'options', 'store', '_store'];

  function findRelayEnvs(obj, visitedRelay, out, depth = 0) {
    if (!obj || typeof obj !== 'object') return;
    if (visitedRelay.has(obj)) return;

    if (
      typeof obj.getStore === 'function' ||
      (typeof obj.getRecordIDs === 'function' && typeof obj.get === 'function')
    ) {
      visitedRelay.add(obj);
      extractFromRelayStore(obj, out);
      return;
    }

    if (depth >= 5) return;
    visitedRelay.add(obj);
    for (let i = 0; i < RELAY_ENV_KEYS.length; i++) {
      const k = RELAY_ENV_KEYS[i];
      let child;
      try {
        child = obj[k];
      } catch {
        continue;
      }
      if (child && typeof child === 'object') {
        findRelayEnvs(child, visitedRelay, out, depth + 1);
      }
    }
  }

  function inspectFiberForRelayAndMedia(node, visitedRelay, out) {
    const buckets = [node.memoizedProps, node.pendingProps, node.stateNode];
    for (const b of buckets) {
      if (!b || typeof b !== 'object') continue;
      findRelayEnvs(b, visitedRelay, out, 0);
      if (b.media_entities2 || b.video_info || b.tweet || b.media || b.mediaEntity) {
        const extracted = extractXMediaFromPayload(b, 'react-fiber');
        for (const item of extracted) out.push(item);
      }
    }

    let st = node.memoizedState;
    let stGuard = 0;
    while (st && typeof st === 'object' && stGuard < 20) {
      stGuard++;
      const ms = st.memoizedState;
      if (ms && typeof ms === 'object') {
        findRelayEnvs(ms, visitedRelay, out, 0);
      }
      st = st.next;
    }
  }

  function scanReactFibersAndRelay() {
    const out = [];
    const seeds = [];
    const selectors = ['#root', '#react-root', 'main [role="article"]', 'main video', 'main [role="listitem"]', 'main'];
    for (const sel of selectors) {
      const els = document.querySelectorAll(sel);
      for (let i = 0; i < els.length && i < 20; i++) {
        seeds.push(els[i]);
      }
    }
    if (document.body) seeds.push(document.body);
    if (document.body?.firstElementChild) seeds.push(document.body.firstElementChild);
    if (document.documentElement) seeds.push(document.documentElement);

    const visitedFibers = new WeakSet();
    const visitedAncestors = new WeakSet();
    const visitedRelay = new WeakSet();
    const queue = [];

    for (const el of seeds) {
      if (!el || typeof el !== 'object') continue;
      const keys = Object.keys(el);
      for (const k of keys) {
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$') || k.startsWith('__reactProps$')) {
          const val = el[k];
          if (val && typeof val === 'object') queue.push(val);
        }
      }
    }

    // First pass: climb straight UP .return ancestors from each seed fiber to reach root providers immediately
    for (let i = 0; i < queue.length; i++) {
      let cur = queue[i];
      let upSteps = 0;
      while (cur && typeof cur === 'object' && !visitedAncestors.has(cur) && upSteps < 200) {
        visitedAncestors.add(cur);
        upSteps++;
        inspectFiberForRelayAndMedia(cur, visitedRelay, out);
        cur = cur.return;
      }
    }

    // Second pass: bounded BFS for component memoizedProps / pendingProps
    let steps = 0;
    let qi = 0;
    while (qi < queue.length && steps < 4500) {
      const node = queue[qi++];
      if (!node || typeof node !== 'object' || visitedFibers.has(node)) continue;
      visitedFibers.add(node);
      steps++;

      if (!visitedAncestors.has(node)) {
        inspectFiberForRelayAndMedia(node, visitedRelay, out);
      }

      if (node.child && !visitedFibers.has(node.child)) queue.push(node.child);
      if (node.sibling && !visitedFibers.has(node.sibling)) queue.push(node.sibling);
      if (node.return && !visitedFibers.has(node.return)) queue.push(node.return);
    }

    return out;
  }

  function scanXPageInternals() {
    if (!isXHost()) return;
    const all = [];
    try {
      for (const item of scanXScripts()) all.push(item);
    } catch {
      // ignore
    }
    try {
      for (const item of scanReactFibersAndRelay()) all.push(item);
    } catch {
      // ignore
    }
    const deduped = deduplicateRawRecords(all);
    if (deduped.length > 0) {
      emit('X_MEDIA_BATCH', deduped);
    }
  }

  function scanInstagramScripts() {
    const out = [];
    const scripts = document.querySelectorAll('script[type="application/json"], script[data-sjs]:not([src])');
    for (const sc of scripts) {
      const raw = sc.textContent || '';
      if (!raw || raw.length < 40) continue;
      if (
        !raw.includes('image_versions2') &&
        !raw.includes('video_versions') &&
        !raw.includes('carousel_media') &&
        !raw.includes('video_dash_manifest')
      ) {
        continue;
      }
      try {
        const parsed = jsonParse(raw);
        const extracted = extractIgMediaFromPayload(parsed, 'ig-ssr');
        for (const r of extracted) out.push(r);
      } catch {
        // Ignore non-JSON script tags
      }
    }
    return out;
  }

  function scanInstagramPageInternals() {
    if (!isInstagramHost()) return;
    const all = [];
    try {
      for (const item of scanInstagramScripts()) all.push(item);
    } catch {
      // ignore
    }
    if (igPostCache.size > 0) {
      const p = location.pathname || '/';
      const postMatch = p.match(/^\/(?:[^/]+\/)?(?:p|reels?|tv)\/([A-Za-z0-9_-]+)/);
      const storyMatch = p.match(/^\/stories\/([^/]+)(?:\/(\d+))?/);
      let visibleDomShortcodes = null;
      if (!postMatch && !storyMatch) {
        visibleDomShortcodes = new Set();
        try {
          const anchors = document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/tv/"]');
          for (const a of anchors) {
            const href = a.getAttribute?.('href') || '';
            const m = href.match(/\/(?:p|reels?|tv)\/([A-Za-z0-9_-]{5,})/);
            if (m) visibleDomShortcodes.add(m[1]);
          }
        } catch {
          // ignore
        }
      }
      for (const cached of igPostCache.values()) {
        if (postMatch) {
          if (!cached.shortcode || cached.shortcode !== postMatch[1]) continue;
        } else if (storyMatch) {
          const storyUser = storyMatch[1].toLowerCase();
          const storyPk = storyMatch[2] || '';
          if (storyPk && cached.pk && String(cached.pk) !== storyPk && String(cached.shortcode || '') !== storyPk) continue;
          if (!storyPk && cached.author && cached.author.toLowerCase() !== storyUser) continue;
        } else if (visibleDomShortcodes) {
          if (!cached.shortcode || !visibleDomShortcodes.has(cached.shortcode)) continue;
        }
        all.push(cached);
      }
    }
    const deduped = deduplicateIgPosts(all);
    if (deduped.length > 0) {
      rememberAndEmitIgPosts(deduped);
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

  function concatUint8(chunks) {
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }

  function isMp4InitStart(bytes) {
    if (bytes.byteLength < 8) return false;
    const b4 = bytes[4];
    const b5 = bytes[5];
    const b6 = bytes[6];
    const b7 = bytes[7];
    // 'ftyp' or 'moov'
    return (
      (b4 === 0x66 && b5 === 0x74 && b6 === 0x79 && b7 === 0x70) ||
      (b4 === 0x6d && b5 === 0x6f && b6 === 0x6f && b7 === 0x76)
    );
  }

  function isWebmInitStart(bytes) {
    return (
      bytes.byteLength >= 4 &&
      bytes[0] === 0x1a &&
      bytes[1] === 0x45 &&
      bytes[2] === 0xdf &&
      bytes[3] === 0xa3
    );
  }

  function extractMp4InitEnd(bytes) {
    let pos = 0;
    const len = bytes.byteLength;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, len);
    while (pos + 8 <= len) {
      let size = dv.getUint32(pos, false);
      const t0 = bytes[pos + 4];
      const t1 = bytes[pos + 5];
      const t2 = bytes[pos + 6];
      const t3 = bytes[pos + 7];
      let hdr = 8;
      if (size === 1) {
        if (pos + 16 > len) return 0;
        size = Number(dv.getBigUint64(pos + 8, false));
        hdr = 16;
      } else if (size === 0) {
        return 0;
      }
      if (!Number.isFinite(size) || size < hdr || pos + size > len) return 0;
      if (t0 === 0x6d && t1 === 0x6f && t2 === 0x6f && t3 === 0x76) {
        return pos + size;
      }
      if (t0 === 0x6d && t1 === 0x6f && t2 === 0x6f && t3 === 0x66) {
        return 0;
      }
      pos += size;
    }
    return 0;
  }

  function findWebmClusterOffset(bytes) {
    const limit = bytes.byteLength - 4;
    for (let i = 0; i <= limit; i++) {
      if (
        bytes[i] === 0x1f &&
        bytes[i + 1] === 0x43 &&
        bytes[i + 2] === 0xb6 &&
        bytes[i + 3] === 0x75
      ) {
        return i;
      }
    }
    return -1;
  }

  const msByBlobUrl = new Map(); // blobUrl -> WeakRef<MediaSource> | MediaSource (bounded FIFO, survives revokeObjectURL)
  const msTrackMap = new WeakMap(); // MediaSource -> { sourceBuffers: Set<sbInfo>, lastAppendAt }
  const sbInfoMap = new WeakMap(); // SourceBuffer -> sbInfo
  const allMediaSources = []; // recent WeakRef<MediaSource> (or direct refs fallback), bounded to 20
  const MAX_MS_TRACKED = 20;
  const MAX_INIT_BYTES = 2 * 1024 * 1024;
  let mseCapture = null;
  let msePreview = null;

  // Generic captured audio Blob / HTMLAudioElement tracking (non-dedicated hosts)
  const audioBlobByUrl = new Map(); // blobUrl -> { blob, blobRef, mimeType, sizeBytes, createdAt }
  const untypedBlobByUrl = new Map(); // blobUrl -> { blobRef, sizeBytes, createdAt }
  const boundAudioEls = new WeakSet();
  const lastEmittedAudioKey = new WeakMap();
  const recentAudioRefs = []; // WeakRef<HTMLAudioElement> (bounded to 20)
  const MAX_AUDIO_BLOBS = 12;
  const MAX_AUDIO_BLOB_TOTAL_BYTES = 48 * 1024 * 1024;
  const MAX_SINGLE_STRONG_BLOB_BYTES = 32 * 1024 * 1024;
  const MAX_UNTYPED_BLOBS = 32;
  const MAX_RECENT_AUDIO_ELS = 20;
  const MAX_READ_CAPTURED_BLOB_BYTES = 24 * 1024 * 1024;
  let audioBlobStrongBytes = 0;

  function isDedicatedHost() {
    return isXHost() || isYouTubeHost() || isInstagramHost() || isSunoHost();
  }

  function clearCapturedAudioState() {
    audioBlobByUrl.clear();
    untypedBlobByUrl.clear();
    recentAudioRefs.length = 0;
    audioBlobStrongBytes = 0;
  }

  function unwrapBlobEntry(entry) {
    if (!entry) return null;
    if (entry.blob) return entry.blob;
    if (entry.blobRef && typeof entry.blobRef.deref === 'function') {
      return entry.blobRef.deref() || null;
    }
    return null;
  }

  function evictAudioBlobEntries(neededStrongBytes = 0) {
    while (
      audioBlobByUrl.size > 0 &&
      (audioBlobByUrl.size >= MAX_AUDIO_BLOBS || audioBlobStrongBytes + neededStrongBytes > MAX_AUDIO_BLOB_TOTAL_BYTES)
    ) {
      const oldestKey = audioBlobByUrl.keys().next().value;
      if (oldestKey === undefined) break;
      const old = audioBlobByUrl.get(oldestKey);
      if (old?.blob) {
        audioBlobStrongBytes = Math.max(0, audioBlobStrongBytes - (Number(old.sizeBytes) || 0));
      }
      audioBlobByUrl.delete(oldestKey);
    }
  }

  function rememberAudioBlob(blobUrl, blobObj, mimeType, sizeBytes) {
    if (!blobUrl || !blobObj) return;
    const prev = audioBlobByUrl.get(blobUrl);
    if (prev) {
      if (prev.blob) {
        audioBlobStrongBytes = Math.max(0, audioBlobStrongBytes - (Number(prev.sizeBytes) || 0));
      }
      audioBlobByUrl.delete(blobUrl);
    }
    const sz = Math.max(0, Number(sizeBytes) || 0);
    const keepStrong = sz <= MAX_SINGLE_STRONG_BLOB_BYTES;
    evictAudioBlobEntries(keepStrong ? sz : 0);
    const entry = origObjectCreate(null);
    if (keepStrong && audioBlobStrongBytes + sz <= MAX_AUDIO_BLOB_TOTAL_BYTES) {
      entry.blob = blobObj;
      entry.blobRef = null;
      audioBlobStrongBytes += sz;
    } else {
      entry.blob = null;
      entry.blobRef = typeof WeakRef === 'function' ? new WeakRef(blobObj) : null;
    }
    entry.mimeType = String(mimeType || '');
    entry.sizeBytes = sz;
    entry.createdAt = Date.now();
    audioBlobByUrl.set(blobUrl, entry);
  }

  function rememberUntypedBlob(blobUrl, blobObj, sizeBytes) {
    if (!blobUrl || !blobObj || typeof WeakRef !== 'function') return;
    if (untypedBlobByUrl.has(blobUrl)) untypedBlobByUrl.delete(blobUrl);
    while (untypedBlobByUrl.size >= MAX_UNTYPED_BLOBS) {
      const oldestKey = untypedBlobByUrl.keys().next().value;
      if (oldestKey === undefined) break;
      untypedBlobByUrl.delete(oldestKey);
    }
    const entry = origObjectCreate(null);
    entry.blobRef = new WeakRef(blobObj);
    entry.sizeBytes = Math.max(0, Number(sizeBytes) || 0);
    entry.createdAt = Date.now();
    untypedBlobByUrl.set(blobUrl, entry);
  }

  function detectAudioSigBytes(bytes, assumeAudio) {
    if (!bytes || bytes.byteLength < 4) return null;
    const b0 = bytes[0];
    const b1 = bytes[1];
    const b2 = bytes[2];
    const b3 = bytes[3];
    if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) return 'audio/mpeg';
    if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) return 'audio/ogg';
    if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) return 'audio/flac';
    if (
      bytes.byteLength >= 12 &&
      b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
    ) {
      return 'audio/wav';
    }
    if (
      bytes.byteLength >= 12 &&
      bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
    ) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (brand === 'M4A ' || brand === 'M4B ' || assumeAudio) return 'audio/mp4';
    }
    if (assumeAudio && b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) {
      return 'audio/webm';
    }
    if (b0 === 0xff && (b1 === 0xf1 || b1 === 0xf9)) return 'audio/aac';
    if (
      b0 === 0xff &&
      (b1 & 0xe0) === 0xe0 &&
      (b1 & 0x18) !== 0x08 &&
      (b1 & 0x06) === 0x02 &&
      (b2 & 0xf0) !== 0xf0 &&
      (b2 & 0x0c) !== 0x0c
    ) {
      return 'audio/mpeg';
    }
    return null;
  }

  function sniffAudioBlobHeader(blob, assumeAudio) {
    try {
      if (!blob || typeof blob.slice !== 'function') return Promise.resolve('');
      const headBlob = blob.slice(0, 16);
      if (!headBlob || typeof headBlob.arrayBuffer !== 'function') return Promise.resolve('');
      return headBlob
        .arrayBuffer()
        .then((buf) => detectAudioSigBytes(new Uint8Array(buf), Boolean(assumeAudio)) || '')
        .catch(() => '');
    } catch {
      return Promise.resolve('');
    }
  }

  function getSafePageOrigin() {
    try {
      return new URL(location.href).origin;
    } catch {
      return '';
    }
  }

  function isAudioElementNode(el) {
    if (!el || typeof el !== 'object') return false;
    if (typeof HTMLAudioElement === 'function' && el instanceof HTMLAudioElement) return true;
    return String(el.tagName || '').toUpperCase() === 'AUDIO';
  }

  function registerRecentAudioEl(el) {
    if (!el || typeof WeakRef !== 'function') return;
    for (let i = recentAudioRefs.length - 1; i >= 0; i--) {
      const ref = recentAudioRefs[i];
      const cur = typeof ref?.deref === 'function' ? ref.deref() : null;
      if (!cur) {
        recentAudioRefs.splice(i, 1);
      } else if (cur === el) {
        return;
      }
    }
    recentAudioRefs.push(new WeakRef(el));
    if (recentAudioRefs.length > MAX_RECENT_AUDIO_ELS) {
      recentAudioRefs.shift();
    }
  }

  function inspectAudioElement(el, triggerSource) {
    try {
      if (isDedicatedHost() || !isAudioElementNode(el)) return;
      registerRecentAudioEl(el);
      if (!boundAudioEls.has(el)) {
        boundAudioEls.add(el);
        const onAudioEv = () => inspectAudioElement(el, 'audio-event');
        try {
          if (typeof rawAddEv === 'function') {
            rawAddEv.call(el, 'loadedmetadata', onAudioEv);
            rawAddEv.call(el, 'loadstart', onAudioEv);
          } else if (typeof el.addEventListener === 'function') {
            el.addEventListener('loadedmetadata', onAudioEv);
            el.addEventListener('loadstart', onAudioEv);
          }
        } catch {
          try {
            if (typeof el.addEventListener === 'function') {
              el.addEventListener('loadedmetadata', onAudioEv);
              el.addEventListener('loadstart', onAudioEv);
            }
          } catch {
            // ignore mock or locked element
          }
        }
      }

      let rawSrc = el.currentSrc || el.src || (typeof el.getAttribute === 'function' ? el.getAttribute('src') : '') || '';
      let sourceType = '';
      if (!rawSrc && typeof el.querySelector === 'function') {
        const sEl = el.querySelector('source[src]');
        if (sEl) {
          rawSrc = (typeof sEl.getAttribute === 'function' ? sEl.getAttribute('src') : '') || sEl.src || '';
          sourceType = (typeof sEl.getAttribute === 'function' ? sEl.getAttribute('type') : '') || '';
        }
      }
      rawSrc = typeof rawSrc === 'string' ? rawSrc.trim() : '';
      if (!rawSrc) return;
      if (msByBlobUrl.has(rawSrc)) return;
      if (el.srcObject && !rawSrc) return;

      let resolvedUrl = '';
      if (rawSrc.startsWith('blob:')) {
        const pageOrigin = getSafePageOrigin();
        try {
          const innerOrigin = new URL(rawSrc.slice(5)).origin;
          if (!pageOrigin || innerOrigin !== pageOrigin) return;
          resolvedUrl = rawSrc;
        } catch {
          return;
        }
      } else if (/^data:audio\//i.test(rawSrc)) {
        if (rawSrc.length < 256) return;
        resolvedUrl = rawSrc;
      } else {
        try {
          const parsed = new URL(rawSrc, location.href);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
          resolvedUrl = parsed.href;
        } catch {
          return;
        }
        if (isIgnoredStreamOrSegment(resolvedUrl)) return;
      }

      let mimeType = String(sourceType || '').toLowerCase().split(';')[0].trim();
      let sizeBytes = 0;
      let needsAsyncSniff = null;
      if (resolvedUrl.startsWith('blob:')) {
        const known = audioBlobByUrl.get(resolvedUrl);
        if (known) {
          mimeType = known.mimeType || mimeType;
          sizeBytes = Number(known.sizeBytes) || 0;
        } else {
          const untyped = untypedBlobByUrl.get(resolvedUrl);
          const blobObj = unwrapBlobEntry(untyped);
          if (blobObj) {
            sizeBytes = Number(untyped.sizeBytes) || Number(blobObj.size) || 0;
            rememberAudioBlob(resolvedUrl, blobObj, mimeType, sizeBytes);
            untypedBlobByUrl.delete(resolvedUrl);
            if (!mimeType) {
              needsAsyncSniff = blobObj;
            }
          }
        }
      } else if (/^data:audio\//i.test(resolvedUrl)) {
        const m = resolvedUrl.match(/^data:(audio\/[a-z0-9+.-]+)[;,]/i);
        if (m) mimeType = m[1].toLowerCase();
      }

      const rawDur = Number(el.duration);
      const durationMs = Number.isFinite(rawDur) && rawDur > 0 && rawDur < 86400 * 3 ? Math.round(rawDur * 1000) : 0;
      const title = String(
        (typeof el.getAttribute === 'function' ? (el.getAttribute('title') || el.getAttribute('aria-label')) : '') || ''
      ).trim().slice(0, 200);
      const dedupKey = `${resolvedUrl}|${Math.round(durationMs / 1000)}|${mimeType}`;
      if (lastEmittedAudioKey.get(el) !== dedupKey) {
        lastEmittedAudioKey.set(el, dedupKey);
        const payload = origObjectCreate(null);
        payload.url = resolvedUrl;
        payload.mimeType = mimeType;
        payload.sizeBytes = sizeBytes;
        payload.durationMs = durationMs;
        payload.title = title;
        payload.source = triggerSource || 'audio-el';
        emit('PAGE_AUDIO_MEDIA', payload);
      }

      if (needsAsyncSniff) {
        sniffAudioBlobHeader(needsAsyncSniff, true).then((sniffedMime) => {
          if (!sniffedMime) return;
          const cur = audioBlobByUrl.get(resolvedUrl);
          if (cur) cur.mimeType = sniffedMime;
          const nextKey = `${resolvedUrl}|${Math.round(durationMs / 1000)}|${sniffedMime}`;
          if (lastEmittedAudioKey.get(el) === nextKey) return;
          lastEmittedAudioKey.set(el, nextKey);
          const payload = origObjectCreate(null);
          payload.url = resolvedUrl;
          payload.mimeType = sniffedMime;
          payload.sizeBytes = sizeBytes;
          payload.durationMs = durationMs;
          payload.title = title;
          payload.source = 'audio-sniff';
          emit('PAGE_AUDIO_MEDIA', payload);
        });
      }
    } catch {
      // Never break host page audio
    }
  }

  function handleReadCapturedBlob(msg) {
    const reqId = origHasOwn.call(msg, 'reqId') ? String(msg.reqId || '') : '';
    const url = origHasOwn.call(msg, 'url') ? String(msg.url || '') : '';
    const respond = (ok, extra) => {
      const env = origObjectCreate(null);
      env.reqId = reqId;
      env.ok = Boolean(ok);
      if (extra && typeof extra === 'object') {
        const keys = origObjectKeys(extra);
        for (let i = 0; i < keys.length; i++) {
          env[keys[i]] = extra[keys[i]];
        }
      }
      emit('CAPTURED_BLOB_RES', env);
    };
    if (!reqId || !url) {
      respond(false, { error: 'Requisição de blob inválida.' });
      return;
    }
    const entry = audioBlobByUrl.get(url);
    const blob = unwrapBlobEntry(entry);
    if (!blob || typeof blob.arrayBuffer !== 'function') {
      respond(false, { error: 'Áudio blob expirado ou indisponível.' });
      return;
    }
    const sz = Number(blob.size) || Number(entry?.sizeBytes) || 0;
    if (sz <= 0 || sz > MAX_READ_CAPTURED_BLOB_BYTES) {
      respond(false, { error: 'Áudio blob excede o limite de leitura.' });
      return;
    }
    blob.arrayBuffer().then((buf) => {
      const bytes = new Uint8Array(buf);
      let mimeType = String(entry?.mimeType || blob.type || '').toLowerCase().split(';')[0].trim();
      if (!mimeType || mimeType === 'application/octet-stream' || mimeType === 'binary/octet-stream') {
        mimeType = detectAudioSigBytes(bytes, true) || mimeType;
      }
      if (entry && mimeType && !entry.mimeType) entry.mimeType = mimeType;
      respond(true, {
        base64: bytesToBase64(bytes),
        mimeType,
        size: bytes.byteLength,
      });
    }).catch(() => {
      respond(false, { error: 'Falha ao ler áudio blob capturado.' });
    });
  }

  function installAudioHooks() {
    origWinAddEventListener('pagehide', () => {
      try { clearCapturedAudioState(); } catch { /* ignore */ }
    });

    if (
      typeof HTMLMediaElement === 'function' &&
      HTMLMediaElement.prototype &&
      typeof HTMLMediaElement.prototype.play === 'function' &&
      !hookedFns.has(HTMLMediaElement.prototype.play)
    ) {
      const origPlay = HTMLMediaElement.prototype.play;
      const wrappedPlay = function play() {
        try {
          if (isAudioElementNode(this)) {
            inspectAudioElement(this, 'audio-play');
          }
        } catch {
          // ignore
        }
        return origPlay.apply(this, arguments);
      };
      HTMLMediaElement.prototype.play = maskWrappedFunction(wrappedPlay, origPlay);
    }

    if (typeof window.Audio === 'function' && !hookedFns.has(window.Audio)) {
      const OrigAudio = window.Audio;
      const WrappedAudio = function Audio(src) {
        const inst = arguments.length > 0 ? new OrigAudio(src) : new OrigAudio();
        try {
          inspectAudioElement(inst, 'audio-ctor');
        } catch {
          // ignore
        }
        return inst;
      };
      try {
        WrappedAudio.prototype = OrigAudio.prototype;
        Object.setPrototypeOf(WrappedAudio, OrigAudio);
      } catch {
        // ignore in locked environments
      }
      window.Audio = maskWrappedFunction(WrappedAudio, OrigAudio);
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onDocAudioEvent = (ev) => {
        try {
          const target = ev && ev.target;
          if (target && isAudioElementNode(target)) {
            inspectAudioElement(target, 'dom-audio-event');
          }
        } catch {
          // ignore
        }
      };
      try {
        if (typeof rawAddEv === 'function') {
          rawAddEv.call(document, 'loadedmetadata', onDocAudioEvent, true);
          rawAddEv.call(document, 'play', onDocAudioEvent, true);
        } else {
          document.addEventListener('loadedmetadata', onDocAudioEvent, true);
          document.addEventListener('play', onDocAudioEvent, true);
        }
      } catch {
        // ignore
      }
    }
  }

  function unwrapMsRef(ref) {
    if (!ref) return null;
    if (typeof ref.deref === 'function') return ref.deref() || null;
    return ref;
  }

  function pruneMediaSources() {
    let write = 0;
    for (let i = 0; i < allMediaSources.length; i++) {
      const ms = unwrapMsRef(allMediaSources[i]);
      if (!ms || ms.readyState === 'closed') continue;
      allMediaSources[write++] = allMediaSources[i];
    }
    allMediaSources.length = write;
    for (const [blobUrl, ref] of msByBlobUrl.entries()) {
      const ms = unwrapMsRef(ref);
      if (!ms || ms.readyState === 'closed') {
        msByBlobUrl.delete(blobUrl);
      }
    }
  }

  function registerMediaSource(ms) {
    if (!ms || typeof ms !== 'object') return;
    if (!msTrackMap.has(ms)) {
      pruneMediaSources();
      msTrackMap.set(ms, {
        sourceBuffers: new Set(),
        lastAppendAt: 0,
        lastActiveCheckAt: 0,
        lastActiveEmitAt: 0,
        lastEmittedDimKey: '',
      });
      allMediaSources.push(typeof WeakRef === 'function' ? new WeakRef(ms) : ms);
      if (allMediaSources.length > MAX_MS_TRACKED) {
        allMediaSources.shift();
      }
    }
  }

  function collectRecentMseResourceHints() {
    const hosts = new Set();
    const prefixes = new Set();
    try {
      const entries = typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
        ? performance.getEntriesByType('resource')
        : [];
      const start = Math.max(0, entries.length - 80);
      for (let i = entries.length - 1; i >= start; i--) {
        const entry = entries[i];
        if (!entry || (entry.initiatorType !== 'fetch' && entry.initiatorType !== 'xmlhttprequest')) continue;
        const name = entry.name || '';
        if (!/^https?:\/\//i.test(name)) continue;
        let parsed;
        try {
          parsed = new URL(name);
        } catch {
          continue;
        }
        const pathLow = parsed.pathname.toLowerCase();
        const isChunkLike =
          /\.(?:mp4|m4a|m4v|webm|m4s|ts|aac|cmfv|cmfa)(?:$)/i.test(pathLow) ||
          parsed.searchParams.has('bytestart') ||
          parsed.searchParams.has('part') ||
          parsed.searchParams.has('segment');
        if (!isChunkLike) continue;
        const host = parsed.hostname.toLowerCase();
        if (host && hosts.size < 8) hosts.add(host);
        const slashIdx = parsed.pathname.lastIndexOf('/');
        const dirPath = slashIdx >= 0 ? parsed.pathname.slice(0, slashIdx + 1) : '/';
        if (prefixes.size < 12) prefixes.add(`${parsed.origin}${dirPath}`);
        if (hosts.size >= 8 && prefixes.size >= 12) break;
      }
    } catch {
      // ignore
    }
    return {
      segmentHosts: [...hosts],
      segmentPrefixes: [...prefixes],
    };
  }

  function findVideoElementForMseFast(ms) {
    const ytMain = document.querySelector('video.html5-main-video');
    if (ytMain && ytMain.readyState >= 1) return ytMain;
    let videos = [];
    try {
      videos = [...document.querySelectorAll('video')].filter((v) => v && v.readyState >= 1);
    } catch {
      return null;
    }
    if (videos.length === 0) return null;
    if (ms) {
      const bound = videos.find((v) => {
        if (v.srcObject && v.srcObject === ms) return true;
        const srcKey = v.currentSrc || v.src || '';
        return Boolean(srcKey && msByBlobUrl.has(srcKey) && unwrapMsRef(msByBlobUrl.get(srcKey)) === ms);
      });
      if (bound) return bound;
    }
    videos.sort((a, b) => {
      const aPlaying = !a.paused && !a.ended ? 1 : 0;
      const bPlaying = !b.paused && !b.ended ? 1 : 0;
      if (aPlaying !== bPlaying) return bPlaying - aPlaying;
      return ((b.videoWidth || 0) * (b.videoHeight || 0)) - ((a.videoWidth || 0) * (a.videoHeight || 0));
    });
    return videos[0] || null;
  }

  function emitMseStreamActiveForMs(ms, force = false) {
    if (!ms) return;
    if (!force && (isYouTubeHost() || isXHost() || isInstagramHost() || isSunoHost())) return;
    const msMeta = msTrackMap.get(ms);
    if (!msMeta) return;
    const now = Date.now();
    if (!force && msMeta.lastActiveCheckAt > 0 && (now - msMeta.lastActiveCheckAt) < 4000) return;
    const buffers = [...msMeta.sourceBuffers];
    const videoSb = buffers
      .filter((b) => b.kind === 'video' && (b.container === 'mp4' || b.container === 'webm') && b.initComplete && b.initBytes?.byteLength > 0)
      .sort((a, b) => b.lastAppendAt - a.lastAppendAt)[0] || null;
    if (!videoSb) return;

    msMeta.lastActiveCheckAt = now;

    const audioSb = buffers
      .filter((b) => b.kind === 'audio' && (b.container === 'mp4' || b.container === 'webm') && b.initBytes?.byteLength > 0)
      .sort((a, b) => b.lastAppendAt - a.lastAppendAt)[0] || null;

    const videoEl = force ? findBestVideoElementForMse() : findVideoElementForMseFast(ms);
    const width = Number(videoEl?.videoWidth) || 0;
    const height = Number(videoEl?.videoHeight) || 0;
    const rawVidDur = videoEl ? Number(videoEl.duration) : NaN;
    const rawMsDur = Number(ms.duration);
    const MAX_FINITE_VOD_SEC = 86400 * 3;
    const isLive = Boolean(
      rawVidDur === Infinity ||
      (!Number.isFinite(rawVidDur) && rawMsDur === Infinity) ||
      (Number.isFinite(rawMsDur) && rawMsDur > MAX_FINITE_VOD_SEC && !Number.isFinite(rawVidDur))
    );
    const finiteSec =
      Number.isFinite(rawVidDur) && rawVidDur > 0 && rawVidDur < MAX_FINITE_VOD_SEC
        ? rawVidDur
        : Number.isFinite(rawMsDur) && rawMsDur > 0 && rawMsDur < MAX_FINITE_VOD_SEC
          ? rawMsDur
          : 0;
    const durationMs = finiteSec > 0 ? Math.round(finiteSec * 1000) : 0;
    const dimKey = `${width}x${height}|${isLive ? 'L' : Math.round(durationMs / 1000)}`;

    if (!force && msMeta.lastActiveEmitAt > 0) {
      if (dimKey === msMeta.lastEmittedDimKey && (msMeta.hadSegmentHints || (now - msMeta.lastActiveEmitAt) < 15000)) {
        return;
      }
    }

    const sameDim = dimKey === msMeta.lastEmittedDimKey;
    msMeta.lastActiveEmitAt = now;
    msMeta.lastEmittedDimKey = dimKey;
    const { segmentHosts, segmentPrefixes } = collectRecentMseResourceHints();
    if (segmentHosts.length > 0 || segmentPrefixes.length > 0) {
      msMeta.hadSegmentHints = true;
      msMeta.emptyHintEmits = 0;
    } else {
      msMeta.emptyHintEmits = sameDim ? (msMeta.emptyHintEmits || 0) + 1 : 1;
      msMeta.hadSegmentHints = msMeta.emptyHintEmits >= 2;
    }
    const videoHasEmbeddedAudio = /mp4a|opus|vorbis|ac-3|ec-3/i.test(videoSb.mimeType || '');

    emit('MSE_STREAM_ACTIVE', {
      pageUrl: location.href,
      videoMimeType: videoSb.mimeType || '',
      audioMimeType: audioSb ? (audioSb.mimeType || '') : '',
      videoContainer: videoSb.container,
      hasAudio: Boolean(audioSb || videoHasEmbeddedAudio),
      isLive,
      durationMs,
      width,
      height,
      posterUrl: videoEl?.poster || '',
      segmentHosts,
      segmentPrefixes,
    });
  }

  function installMseHooks() {
    if (typeof URL === 'function' && typeof URL.createObjectURL === 'function' && !hookedFns.has(URL.createObjectURL)) {
      const origCreateObjectURL = URL.createObjectURL;
      const boundCreateObjectURL = origCreateObjectURL.bind(URL);
      const wrappedCreateObjectURL = function createObjectURL(obj) {
        const res = boundCreateObjectURL(obj);
        try {
          const isMs =
            (typeof MediaSource === 'function' && obj instanceof MediaSource) ||
            (typeof ManagedMediaSource === 'function' && obj instanceof ManagedMediaSource);
          if (isMs && typeof res === 'string') {
            registerMediaSource(obj);
            msByBlobUrl.set(res, typeof WeakRef === 'function' ? new WeakRef(obj) : obj);
            if (msByBlobUrl.size > MAX_MS_TRACKED) {
              const oldestKey = msByBlobUrl.keys().next().value;
              if (oldestKey !== undefined) msByBlobUrl.delete(oldestKey);
            }
            if (!isDedicatedHost()) {
              const mseMsg = origObjectCreate(null);
              mseMsg.url = res;
              emit('MSE_BLOB_URL', mseMsg);
            }
          } else if (typeof Blob === 'function' && obj instanceof Blob && typeof res === 'string' && res.startsWith('blob:')) {
            const rawType = String(obj.type || '').toLowerCase().split(';')[0].trim();
            const size = Number(obj.size) || 0;
            if (rawType.startsWith('audio/') || rawType === 'application/ogg') {
              rememberAudioBlob(res, obj, rawType, size);
              if (size >= 2048 && !isDedicatedHost()) {
                const audMsg = origObjectCreate(null);
                audMsg.url = res;
                audMsg.mimeType = rawType;
                audMsg.sizeBytes = size;
                audMsg.durationMs = 0;
                audMsg.title = '';
                audMsg.source = 'blob-url';
                emit('PAGE_AUDIO_MEDIA', audMsg);
              }
            } else if ((!rawType || rawType === 'application/octet-stream' || rawType === 'binary/octet-stream') && size >= 2048) {
              rememberUntypedBlob(res, obj, size);
            }
          }
        } catch {
          // ignore
        }
        return res;
      };
      URL.createObjectURL = maskWrappedFunction(wrappedCreateObjectURL, origCreateObjectURL);
    }

    const hookAddSourceBuffer = (MsCtor) => {
      if (typeof MsCtor !== 'function' || !MsCtor.prototype || typeof MsCtor.prototype.addSourceBuffer !== 'function') {
        return;
      }
      if (hookedFns.has(MsCtor.prototype.addSourceBuffer)) return;
      const origAdd = MsCtor.prototype.addSourceBuffer;
      const wrapped = function addSourceBuffer(mimeType) {
        const sb = origAdd.call(this, mimeType);
        try {
          registerMediaSource(this);
          const mt = String(mimeType || '').toLowerCase();
          const kind = mt.startsWith('video/') ? 'video' : mt.startsWith('audio/') ? 'audio' : 'other';
          const container = mt.includes('webm') ? 'webm' : mt.includes('mp4') ? 'mp4' : 'unknown';
          const info = {
            sb,
            ms: this,
            mimeType: String(mimeType || ''),
            kind,
            container,
            initBytes: null,
            initChunks: [],
            initByteLength: 0,
            initComplete: false,
            lastAppendAt: 0,
          };
          sbInfoMap.set(sb, info);
          msTrackMap.get(this)?.sourceBuffers.add(info);
        } catch {
          // ignore
        }
        return sb;
      };
      MsCtor.prototype.addSourceBuffer = maskWrappedFunction(wrapped, origAdd);
      if (typeof MsCtor.prototype.removeSourceBuffer === 'function' && !hookedFns.has(MsCtor.prototype.removeSourceBuffer)) {
        const origRemove = MsCtor.prototype.removeSourceBuffer;
        const wrappedRemove = function removeSourceBuffer(sb) {
          try {
            const info = sb && sbInfoMap.get(sb);
            if (info) {
              msTrackMap.get(this)?.sourceBuffers.delete(info);
              sbInfoMap.delete(sb);
            }
          } catch {
            // ignore
          }
          return origRemove.call(this, sb);
        };
        MsCtor.prototype.removeSourceBuffer = maskWrappedFunction(wrappedRemove, origRemove);
      }
    };

    hookAddSourceBuffer(typeof MediaSource !== 'undefined' ? MediaSource : null);
    hookAddSourceBuffer(typeof ManagedMediaSource !== 'undefined' ? ManagedMediaSource : null);

    if (
      typeof SourceBuffer === 'function' &&
      SourceBuffer.prototype &&
      typeof SourceBuffer.prototype.appendBuffer === 'function' &&
      !hookedFns.has(SourceBuffer.prototype.appendBuffer)
    ) {
      const origAppend = SourceBuffer.prototype.appendBuffer;
      const wrappedAppend = function appendBuffer(data) {
        const ret = origAppend.call(this, data);
        try {
          const info = sbInfoMap.get(this);
          if (info && info.container !== 'unknown' && info.kind !== 'other' && data) {
            const view =
              data instanceof Uint8Array
                ? data
                : ArrayBuffer.isView(data)
                  ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                  : new Uint8Array(data);
            const now = Date.now();
            info.lastAppendAt = now;
            const msMeta = msTrackMap.get(info.ms);
            if (msMeta) msMeta.lastAppendAt = now;

            const isNewInit =
              info.container === 'mp4' ? isMp4InitStart(view) : isWebmInitStart(view);
            if (isNewInit && (info.initComplete || info.initAttemptExhausted)) {
              info.initChunks = [];
              info.initByteLength = 0;
              info.initComplete = false;
              info.initAttemptExhausted = false;
            }

            if (!info.initComplete && !info.initAttemptExhausted) {
              if (info.initByteLength < MAX_INIT_BYTES && view.byteLength > 0) {
                const remain = MAX_INIT_BYTES - info.initByteLength;
                const slice = view.byteLength > remain ? view.slice(0, remain) : view.slice();
                info.initChunks.push(slice);
                info.initByteLength += slice.byteLength;
              }
              const joined = concatUint8(info.initChunks);
              if (info.container === 'mp4') {
                const moovEnd = extractMp4InitEnd(joined);
                if (moovEnd > 0) {
                  info.initBytes = joined.slice(0, moovEnd);
                  info.initChunks = [];
                  info.initByteLength = 0;
                  info.initComplete = true;
                } else if (info.initByteLength >= MAX_INIT_BYTES) {
                  // Stop churning 2 MiB buffers on mid-stream chunks until a fresh ftyp/moov arrives
                  info.initChunks = [];
                  info.initByteLength = 0;
                  info.initAttemptExhausted = true;
                }
              } else if (info.container === 'webm') {
                const clusterOff = findWebmClusterOffset(joined);
                if (clusterOff >= 0) {
                  if (clusterOff > 0) {
                    info.initBytes = joined.slice(0, clusterOff);
                    info.initComplete = true;
                  } else {
                    info.initAttemptExhausted = true;
                  }
                  info.initChunks = [];
                  info.initByteLength = 0;
                } else if (info.initByteLength >= MAX_INIT_BYTES) {
                  if (isWebmInitStart(joined)) {
                    info.initBytes = joined.slice(0);
                    info.initComplete = true;
                  } else {
                    info.initAttemptExhausted = true;
                  }
                  info.initChunks = [];
                  info.initByteLength = 0;
                }
              }
            }

            if (info.kind === 'video' && info.initComplete) {
              emitMseStreamActiveForMs(info.ms, false);
            }

            if (mseCapture && mseCapture.active && info.ms === mseCapture.targetMs && view.byteLength > 0) {
              const track = info.kind;
              if (track === 'video' || (track === 'audio' && mseCapture.hasSeparateAudio)) {
                const seq = mseCapture.seq++;
                const durationSec = Math.max(0, (now - mseCapture.startedAt) / 1000);
                emit('MSE_CAPTURE_CHUNK', {
                  recordingId: mseCapture.recordingId,
                  track,
                  seq,
                  base64: bytesToBase64(view),
                  byteLength: view.byteLength,
                  durationSec,
                  hasAudio: mseCapture.hasAudio,
                });
              }
            }

            if (msePreview && msePreview.active && info.ms === msePreview.targetMs && view.byteLength > 0) {
              const track = info.kind;
              if (track === 'video' || (track === 'audio' && msePreview.hasSeparateAudio)) {
                emit('MSE_PREVIEW_CHUNK', {
                  previewId: msePreview.previewId,
                  track,
                  seq: msePreview.seq++,
                  base64: bytesToBase64(view),
                });
              }
            }
          }
        } catch {
          // Never break host player appendBuffer
        }
        return ret;
      };
      SourceBuffer.prototype.appendBuffer = maskWrappedFunction(wrappedAppend, origAppend);
    }
  }

  function queryAllVideosDeep(rootNode = document, maxDepth = 4) {
    const out = [];
    const seen = new Set();
    const walk = (scope, depth) => {
      if (!scope || typeof scope.querySelectorAll !== 'function') return;
      try {
        for (const v of scope.querySelectorAll('video')) {
          if (v && !seen.has(v)) {
            seen.add(v);
            out.push(v);
          }
        }
        if (depth >= maxDepth) return;
        let visited = 0;
        for (const el of scope.querySelectorAll('*')) {
          if (++visited > 2000) break;
          if (el && el.shadowRoot) walk(el.shadowRoot, depth + 1);
        }
      } catch {
        // ignore
      }
    };
    walk(rootNode, 0);
    return out;
  }

  function findBestVideoElementForMse() {
    const ytMain = document.querySelector('video.html5-main-video');
    if (ytMain && ytMain.readyState >= 1) return ytMain;
    const videos = queryAllVideosDeep(document).filter((v) => v && v.readyState >= 1);
    if (videos.length === 0) return null;
    videos.sort((a, b) => {
      const aPlaying = !a.paused && !a.ended ? 1 : 0;
      const bPlaying = !b.paused && !b.ended ? 1 : 0;
      if (aPlaying !== bPlaying) return bPlaying - aPlaying;
      const ra = a.getBoundingClientRect?.() || { width: 0, height: 0 };
      const rb = b.getBoundingClientRect?.() || { width: 0, height: 0 };
      return (rb.width * rb.height || b.videoWidth * b.videoHeight || 0) - (ra.width * ra.height || a.videoWidth * a.videoHeight || 0);
    });
    return videos[0] || null;
  }

  function resolveActiveMseTarget({ autoPlayVideo = false } = {}) {
    pruneMediaSources();
    if (allMediaSources.length === 0 && msByBlobUrl.size === 0) {
      return null;
    }
    const videoEl = findBestVideoElementForMse();
    if (autoPlayVideo && videoEl && videoEl.paused && typeof videoEl.play === 'function') {
      try {
        videoEl.play().catch?.(() => {});
      } catch {
        // ignore
      }
    }

    let targetMs = null;
    if (videoEl) {
      if (videoEl.srcObject && msTrackMap.has(videoEl.srcObject)) {
        targetMs = videoEl.srcObject;
      }
      if (!targetMs) {
        const srcKey = videoEl.currentSrc || videoEl.src || '';
        if (srcKey && msByBlobUrl.has(srcKey)) {
          const derefMs = unwrapMsRef(msByBlobUrl.get(srcKey));
          if (derefMs && derefMs.readyState !== 'closed') {
            targetMs = derefMs;
          } else {
            msByBlobUrl.delete(srcKey);
          }
        }
      }
    }
    if (!targetMs) {
      pruneMediaSources();
      let bestTs = -1;
      for (const ref of allMediaSources) {
        const ms = unwrapMsRef(ref);
        if (!ms) continue;
        const meta = msTrackMap.get(ms);
        if (!meta) continue;
        const hasReadyVideo = [...meta.sourceBuffers].some(
          (sb) => sb.kind === 'video' && (sb.container === 'mp4' || sb.container === 'webm') && sb.initBytes?.byteLength > 0
        );
        if (hasReadyVideo && meta.lastAppendAt >= bestTs) {
          bestTs = meta.lastAppendAt;
          targetMs = ms;
        }
      }
    }

    const meta = targetMs ? msTrackMap.get(targetMs) : null;
    const buffers = meta ? [...meta.sourceBuffers] : [];
    const videoSb = buffers
      .filter((b) => b.kind === 'video' && (b.container === 'mp4' || b.container === 'webm') && b.initBytes?.byteLength > 0)
      .sort((a, b) => b.lastAppendAt - a.lastAppendAt)[0] || null;

    if (!targetMs || !videoSb) {
      return null;
    }

    const audioSb = buffers
      .filter((b) => b.kind === 'audio' && (b.container === 'mp4' || b.container === 'webm') && b.initBytes?.byteLength > 0)
      .sort((a, b) => b.lastAppendAt - a.lastAppendAt)[0] || null;

    const videoHasEmbeddedAudio = /mp4a|opus|vorbis|ac-3|ec-3/i.test(videoSb.mimeType || '');
    return {
      targetMs,
      videoSb,
      audioSb,
      hasSeparateAudio: Boolean(audioSb),
      hasAudio: Boolean(audioSb || videoHasEmbeddedAudio),
    };
  }

  function stopActiveMseCapture() {
    if (!mseCapture) return null;
    const cap = mseCapture;
    cap.active = false;
    mseCapture = null;
    if (cap.onPageHide) {
      origWinRemoveEventListener('pagehide', cap.onPageHide);
      cap.onPageHide = null;
    }
    const durationSec = Math.max(0, (Date.now() - cap.startedAt) / 1000);
    emit('MSE_CAPTURE_DONE', {
      recordingId: cap.recordingId,
      durationSec,
      hasAudio: cap.hasAudio,
    });
    return cap;
  }

  function stopActiveMsePreview() {
    if (!msePreview) return null;
    const prev = msePreview;
    prev.active = false;
    msePreview = null;
    if (prev.onPageHide) {
      origWinRemoveEventListener('pagehide', prev.onPageHide);
      prev.onPageHide = null;
    }
    return prev;
  }

  function handleStartMseCapture(msg) {
    const recordingId = String(msg?.recordingId || `mse_${Date.now()}`);
    if (mseCapture && mseCapture.active) {
      emit('MSE_CAPTURE_START_RES', {
        recordingId,
        ok: false,
        fallbackToTabCapture: false,
        error: 'Já existe uma captura MSE ativa nesta aba.',
      });
      return;
    }

    const resolved = resolveActiveMseTarget({ autoPlayVideo: true });
    if (!resolved) {
      emit('MSE_CAPTURE_START_RES', {
        recordingId,
        ok: false,
        fallbackToTabCapture: true,
        error: 'Buffer MSE ainda não disponível nesta aba.',
      });
      return;
    }

    const { targetMs, videoSb, audioSb, hasSeparateAudio, hasAudio } = resolved;
    const onPageHide = () => {
      stopActiveMseCapture();
    };
    origWinAddEventListener('pagehide', onPageHide);

    mseCapture = {
      active: true,
      recordingId,
      targetMs,
      hasAudio,
      hasSeparateAudio,
      startedAt: Date.now(),
      seq: 0,
      onPageHide,
    };

    emit('MSE_CAPTURE_START_RES', {
      recordingId,
      ok: true,
      videoContainer: videoSb.container,
      audioContainer: audioSb ? audioSb.container : '',
      hasAudio,
      hasSeparateAudio,
      videoInitBase64: bytesToBase64(videoSb.initBytes),
      audioInitBase64: audioSb ? bytesToBase64(audioSb.initBytes) : '',
    });
  }

  function handleStartMsePreview(msg) {
    const previewId = String(msg?.previewId || `prev_${Date.now()}`);
    stopActiveMsePreview();

    const resolved = resolveActiveMseTarget({ autoPlayVideo: false });
    if (!resolved) {
      emit('MSE_PREVIEW_START_RES', {
        previewId,
        ok: false,
        error: 'Buffer MSE ainda não disponível nesta aba.',
      });
      return;
    }

    const { targetMs, videoSb, audioSb, hasSeparateAudio, hasAudio } = resolved;
    const onPageHide = () => {
      const stopped = stopActiveMsePreview();
      if (stopped) {
        emit('MSE_PREVIEW_ENDED', { previewId: stopped.previewId });
      }
    };
    origWinAddEventListener('pagehide', onPageHide);

    msePreview = {
      active: true,
      previewId,
      targetMs,
      hasAudio,
      hasSeparateAudio,
      seq: 0,
      onPageHide,
    };

    emit('MSE_PREVIEW_START_RES', {
      previewId,
      ok: true,
      videoMimeType: videoSb.mimeType || 'video/mp4',
      audioMimeType: audioSb ? (audioSb.mimeType || 'audio/mp4') : '',
      videoContainer: videoSb.container,
      audioContainer: audioSb ? audioSb.container : '',
      hasAudio,
      hasSeparateAudio,
      videoInitBase64: bytesToBase64(videoSb.initBytes),
      audioInitBase64: audioSb ? bytesToBase64(audioSb.initBytes) : '',
    });
  }

  function scanGenericPlayerInternals() {
    if (!isDedicatedHost()) {
      for (let i = recentAudioRefs.length - 1; i >= 0; i--) {
        const ref = recentAudioRefs[i];
        const el = typeof ref?.deref === 'function' ? ref.deref() : null;
        if (!el) {
          recentAudioRefs.splice(i, 1);
          continue;
        }
        inspectAudioElement(el, 'audio-rescan');
      }
      for (const [blobUrl, entry] of audioBlobByUrl.entries()) {
        if (!entry || !entry.mimeType || !(entry.mimeType.startsWith('audio/') || entry.mimeType === 'application/ogg')) continue;
        if ((Number(entry.sizeBytes) || 0) < 2048) continue;
        const audMsg = origObjectCreate(null);
        audMsg.url = blobUrl;
        audMsg.mimeType = entry.mimeType;
        audMsg.sizeBytes = Number(entry.sizeBytes) || 0;
        audMsg.durationMs = 0;
        audMsg.title = '';
        audMsg.source = 'blob-url-rescan';
        emit('PAGE_AUDIO_MEDIA', audMsg);
      }
    }

    const resolved = resolveActiveMseTarget({ autoPlayVideo: false });
    if (resolved?.targetMs) {
      emitMseStreamActiveForMs(resolved.targetMs, true);
    }

    const sources = [];
    const seenSrc = new Set();
    let hlsUrl = '';
    let posterUrl = '';
    let title = '';
    let durationMs = 0;
    let isLive = false;

    const addPlayerSrc = (rawUrl, label = '', type = '') => {
      if (!rawUrl || typeof rawUrl !== 'string') return;
      let absUrl = '';
      try {
        const u = new URL(rawUrl, location.href);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
        absUrl = u.href;
      } catch {
        return;
      }
      if (isIgnoredStreamOrSegment(absUrl)) return;
      if (seenSrc.has(absUrl)) return;
      seenSrc.add(absUrl);

      const lowType = String(type || '').toLowerCase();
      const isHls = /\.m3u8(?:[?#]|$)/i.test(absUrl) || lowType.includes('mpegurl');
      if (isHls) {
        if (!hlsUrl) hlsUrl = absUrl;
        return;
      }
      if (/\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(absUrl) || lowType.startsWith('video/')) {
        sources.push({
          url: absUrl,
          label: String(label || '').trim(),
          mimeType: lowType,
        });
      }
    };

    try {
      if (typeof window.jwplayer === 'function') {
        const inst = window.jwplayer();
        const item = inst && typeof inst.getPlaylistItem === 'function' ? inst.getPlaylistItem() : null;
        if (item && typeof item === 'object') {
          if (typeof item.title === 'string' && !title) title = item.title.trim();
          if (typeof item.image === 'string' && !posterUrl) posterUrl = item.image.trim();
          const d = Number(item.duration || (typeof inst.getDuration === 'function' ? inst.getDuration() : 0));
          if (d === Infinity || d < 0) isLive = true;
          else if (Number.isFinite(d) && d > 0) durationMs = Math.round(d * 1000);
          if (typeof item.file === 'string') addPlayerSrc(item.file, item.label || '', item.type || '');
          if (Array.isArray(item.sources)) {
            for (const s of item.sources) {
              if (s && typeof s === 'object') addPlayerSrc(s.file || s.src, s.label || '', s.type || '');
            }
          }
        }
      }
    } catch {
      // ignore
    }

    try {
      if (window.videojs && typeof window.videojs.getAllPlayers === 'function') {
        const players = window.videojs.getAllPlayers();
        if (Array.isArray(players)) {
          for (const pl of players) {
            if (!pl) continue;
            if (!posterUrl && typeof pl.poster === 'function') {
              const p = pl.poster();
              if (typeof p === 'string' && /^https?:\/\//i.test(p)) posterUrl = p;
            }
            if (pl.liveTracker && typeof pl.liveTracker.isLive === 'function' && pl.liveTracker.isLive()) {
              isLive = true;
            }
            if (!durationMs && typeof pl.duration === 'function') {
              const d = Number(pl.duration());
              if (d === Infinity) isLive = true;
              else if (Number.isFinite(d) && d > 0) durationMs = Math.round(d * 1000);
            }
            const curSources = typeof pl.currentSources === 'function' ? pl.currentSources() : [];
            if (Array.isArray(curSources)) {
              for (const s of curSources) {
                if (s && typeof s === 'object') addPlayerSrc(s.src, s.label || '', s.type || '');
              }
            }
            if (typeof pl.currentSrc === 'function') {
              addPlayerSrc(pl.currentSrc(), '', '');
            }
          }
        }
      }
    } catch {
      // ignore
    }

    if (hlsUrl || sources.length > 0) {
      emit('GENERIC_PLAYER_DATA', {
        pageUrl: location.href,
        hlsUrl,
        sources,
        posterUrl,
        title,
        durationMs,
        isLive,
      });
    }
  }

  function scanCurrentPageInternals() {
    if (isXHost()) scanXPageInternals();
    else if (isYouTubeHost()) scanYouTubePageInternals();
    else if (isInstagramHost()) scanInstagramPageInternals();
    else if (isSunoHost()) scanSunoPageInternals();
    else scanGenericPlayerInternals();
  }

  installMseHooks();
  installAudioHooks();

  onBridgeCommand = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const cmd = origHasOwn.call(msg, 'cmd') ? msg.cmd : '';
    const recId = origHasOwn.call(msg, 'recordingId') ? msg.recordingId : '';
    const prevId = origHasOwn.call(msg, 'previewId') ? msg.previewId : '';
    if (cmd === 'SCAN_PAGE_DATA') {
      scanCurrentPageInternals();
    } else if (cmd === 'READ_CAPTURED_BLOB') {
      handleReadCapturedBlob(msg);
    } else if (cmd === 'START_MSE_CAPTURE') {
      handleStartMseCapture(msg);
    } else if (cmd === 'STOP_MSE_CAPTURE') {
      if (!mseCapture || !recId || mseCapture.recordingId === recId) {
        stopActiveMseCapture();
      }
    } else if (cmd === 'START_MSE_PREVIEW') {
      handleStartMsePreview(msg);
    } else if (cmd === 'STOP_MSE_PREVIEW') {
      if (!msePreview || !prevId || msePreview.previewId === prevId) {
        stopActiveMsePreview();
      }
    }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      setTimeout(scanCurrentPageInternals, 150);
      setTimeout(scanCurrentPageInternals, 1000);
      setTimeout(scanCurrentPageInternals, 2500);
    }, { once: true });
  } else {
    setTimeout(scanCurrentPageInternals, 100);
    setTimeout(scanCurrentPageInternals, 1000);
    setTimeout(scanCurrentPageInternals, 2500);
  }
})();
