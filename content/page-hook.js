(function installIBaixadorPageHook() {
  'use strict';

  if (window.__IBX_PAGE_HOOK_INSTALLED__) return;
  window.__IBX_PAGE_HOOK_INSTALLED__ = true;

  const EVT_TO_EXT = '__ibx_page_to_ext__';
  const EVT_FROM_EXT = '__ibx_ext_to_page__';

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

  function getCurrentYouTubeVideoId() {
    try {
      const u = new URL(location.href);
      const isValidId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{11}$/.test(s);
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

  function extractYouTubePlayerPayload(resp, source) {
    if (!resp || typeof resp !== 'object') return null;
    const vd = resp.videoDetails;
    if (!vd || !vd.videoId) return null;

    const videoId = String(vd.videoId);
    const currentId = getCurrentYouTubeVideoId();
    // On watch/shorts/live routes, ignore stale SSR payload from an earlier video
    if (currentId && currentId !== videoId) return null;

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
    try {
      document.dispatchEvent(
        new CustomEvent(EVT_TO_EXT, {
          detail: JSON.stringify({ type, payload }),
        })
      );
    } catch {
      // Never break host page
    }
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
      const m = expandedUrl.match(/https?:\/\/(?:x|twitter)\.com\/([^/]+)\/status\/(\d+)/i);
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
          const parsed = JSON.parse(item.value.string_value);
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
    return /^https:\/\/(?:api\.)?(?:x|twitter)\.com\/(?:i\/api\/)?(?:graphql|1\.1|2)\//i.test(url || '');
  }

  function processXJsonText(text, source) {
    if (!text || typeof text !== 'string') return;
    if (!text.includes('media_entities2') && !text.includes('video_info') && !text.includes('media_url_https')) {
      return;
    }
    try {
      const data = JSON.parse(text);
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
    return /^(?:https:\/\/(?:www\.|i\.|graph\.)?instagram\.com)?\/(?:api\/graphql|graphql\/query|api\/v1\/(?:media|feed|clips|reels|users|tags|locations)\/)/i.test(url);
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
      const parsed = JSON.parse(cleaned);
      collected.push(...extractIgMediaFromPayload(parsed, source));
    } catch {
      if (cleaned.includes('\n')) {
        for (const line of cleaned.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('{')) continue;
          try {
            const parsed = JSON.parse(trimmed);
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
    return /^(?:https:\/\/(?:studio-api(?:\.prod)?\.|(?:www\.)?)?suno\.(?:com|ai))?\/(?:a\/)?api\/(?:feed|project|unified\/feed|clip|clips|gen\/)\b/i.test(url);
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
      const parsed = JSON.parse(text);
      const clips = extractSunoClipsFromPayload(parsed, source);
      if (clips.length > 0) rememberAndEmitSunoClips(clips);
    } catch {
      // Ignore non-JSON payloads
    }
  }

  function scanSunoPageInternals() {
    if (!isSunoHost()) return;
    if (sunoClipCache.size > 0) {
      emit('SUNO_MEDIA_BATCH', [...sunoClipCache.values()]);
    }
  }

  if (isXHost() || isYouTubeHost() || isInstagramHost() || isSunoHost()) {
    // 1. Hook window.fetch (X.com, YouTube, Instagram & Suno only — prevents unrelated sites from blaming extension in console)
    try {
      const origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = function hookedFetch(input, init) {
          const reqUrl = typeof input === 'string' ? input : input?.url || '';
          const promise = origFetch.apply(this, arguments);

          promise.then((res) => {
            try {
              if (!res || !res.ok) return;
              const finalUrl = res.url || reqUrl;
              const ct = (res.headers?.get?.('content-type') || '').toLowerCase();

              if (isXHost() && isXApiUrl(finalUrl) && ct.includes('json')) {
                res.clone().text().then((txt) => processXJsonText(txt, 'fetch')).catch(() => {});
              } else if (isYouTubeHost() && finalUrl.includes('/youtubei/v1/player') && ct.includes('json')) {
                res.clone().json().then((data) => processYouTubePlayerObject(data, 'fetch-player')).catch(() => {});
              } else if (isInstagramHost() && isInstagramApiUrl(finalUrl) && (!ct || ct.includes('json') || ct.includes('javascript') || ct.includes('text/plain'))) {
                res.clone().text().then((txt) => processInstagramJsonText(txt, 'ig-fetch')).catch(() => {});
              } else if (isSunoHost() && isSunoCatalogApiUrl(finalUrl) && ct.includes('json')) {
                res.clone().text().then((txt) => processSunoJsonText(txt, 'suno-fetch')).catch(() => {});
              } else if (!isInstagramHost() && !isSunoHost() && looksLikeInterestingMediaUrl(finalUrl, ct)) {
                emit('PAGE_MEDIA_URL', { url: finalUrl, contentType: ct });
              }
            } catch {
              // Ignore hook errors
            }
          }).catch(() => {});

          return promise;
        };
      }
    } catch {
      // Ignore if window.fetch is non-configurable
    }

    // 2. Hook XMLHttpRequest (X.com, YouTube, Instagram & Suno only)
    try {
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;

      XMLHttpRequest.prototype.open = function hookedOpen(method, url) {
        this.__mvUrl = typeof url === 'string' ? url : String(url || '');
        return origOpen.apply(this, arguments);
      };

      XMLHttpRequest.prototype.send = function hookedSend() {
        try {
          this.addEventListener('load', () => {
            try {
              const finalUrl = this.responseURL || this.__mvUrl || '';
              const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
              if (isXHost() && isXApiUrl(finalUrl) && ct.includes('json')) {
                if (this.responseType === '' || this.responseType === 'text') {
                  processXJsonText(this.responseText, 'xhr');
                } else if (this.responseType === 'json' && this.response) {
                  const records = extractXMediaFromPayload(this.response, 'xhr');
                  if (records.length > 0) emit('X_MEDIA_BATCH', records);
                }
              } else if (isYouTubeHost() && finalUrl.includes('/youtubei/v1/player') && ct.includes('json')) {
                if ((this.responseType === '' || this.responseType === 'text') && this.responseText) {
                  try {
                    processYouTubePlayerObject(JSON.parse(this.responseText), 'xhr-player');
                  } catch {
                    // ignore
                  }
                } else if (this.responseType === 'json' && this.response) {
                  processYouTubePlayerObject(this.response, 'xhr-player');
                }
              } else if (isInstagramHost() && isInstagramApiUrl(finalUrl) && (!ct || ct.includes('json') || ct.includes('javascript') || ct.includes('text/plain'))) {
                if ((this.responseType === '' || this.responseType === 'text') && this.responseText) {
                  processInstagramJsonText(this.responseText, 'ig-xhr');
                } else if (this.responseType === 'json' && this.response) {
                  const records = extractIgMediaFromPayload(this.response, 'ig-xhr');
                  if (records.length > 0) rememberAndEmitIgPosts(records);
                }
              } else if (isSunoHost() && isSunoCatalogApiUrl(finalUrl) && ct.includes('json')) {
                if ((this.responseType === '' || this.responseType === 'text') && this.responseText) {
                  processSunoJsonText(this.responseText, 'suno-xhr');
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
          });
        } catch {
          // Ignore listener errors
        }
        return origSend.apply(this, arguments);
      };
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
        lastHref = current;
        emit('ROUTE_CHANGE', { url: current });
        if (isInstagramHost()) {
          setTimeout(scanInstagramPageInternals, 140);
          setTimeout(scanInstagramPageInternals, 850);
        }
      }
    }
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function hookedPushState() {
      const ret = origPush.apply(this, arguments);
      notifyRouteChange();
      return ret;
    };
    history.replaceState = function hookedReplaceState() {
      const ret = origReplace.apply(this, arguments);
      notifyRouteChange();
      return ret;
    };
    window.addEventListener('popstate', notifyRouteChange);
    window.addEventListener('yt-navigate-finish', () => {
      notifyRouteChange();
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

    // Walk backwards to find enclosing '{'
    for (let i = anchorIdx; i >= 0 && anchorIdx - i < 120000; i--) {
      const ch = str[i];
      if (ch === '}' && !inString) depth++;
      else if (ch === '{' && !inString) {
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
          candidates.push(raw.replace(/\\\\"/g, '\\"').replace(/\\"/g, '"').replace(/\\\\\//g, '/'));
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
              const parsed = JSON.parse(block.jsonText);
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

    const out = {};
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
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
        for (const [k, v] of Object.entries(recordSource._records)) {
          if (v) recordMap.set(k, v);
        }
      } else if (typeof recordSource.toJSON === 'function') {
        const json = recordSource.toJSON();
        if (json && typeof json === 'object') {
          for (const [k, v] of Object.entries(json)) {
            if (v) recordMap.set(k, v);
          }
        }
      }
      if (recordMap.size === 0) return;

      for (const rec of recordMap.values()) {
        if (!rec || typeof rec !== 'object') continue;
        const type = rec.__typename;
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
          for (const item of extracted) out.push(item);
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
    while (queue.length > 0 && steps < 4500) {
      const node = queue.shift();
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
        const parsed = JSON.parse(raw);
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
      for (const cached of igPostCache.values()) {
        all.push(cached);
      }
    }
    const deduped = deduplicateIgPosts(all);
    if (deduped.length > 0) {
      rememberAndEmitIgPosts(deduped);
    }
  }

  function scanCurrentPageInternals() {
    if (isXHost()) scanXPageInternals();
    else if (isYouTubeHost()) scanYouTubePageInternals();
    else if (isInstagramHost()) scanInstagramPageInternals();
    else if (isSunoHost()) scanSunoPageInternals();
  }

  document.addEventListener(EVT_FROM_EXT, (ev) => {
    try {
      const msg = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
      if (msg && msg.cmd === 'SCAN_PAGE_DATA') {
        scanCurrentPageInternals();
      }
    } catch {
      // ignore
    }
  });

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
