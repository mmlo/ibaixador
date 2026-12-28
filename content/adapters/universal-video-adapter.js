(function initUniversalVideoAdapter(root) {
  'use strict';

  const U = root.IBaixadorUtils;
  const Sites = root.IBaixadorSites;
  const STANDARD_HEIGHTS = [2160, 1440, 1080, 720, 480, 360];

  const CARD_SELECTOR = [
    'li.pcVideoListItem',
    'li.videoblock',
    '.videoblock',
    '.videoBox',
    '.thumb-block',
    '.video-thumb',
    '.video-item',
    '.video-card',
    '.video-box',
    '.video_block',
    'article',
    '[data-video-id]',
    '[data-video-vkey]',
    '[data-eid]',
    '[data-vid]',
  ].join(', ');

  const SKIP_CONTAINER_RE = /\b(?:thumb-block-profile|profile-card|model-card|pornstar|avatar|navbar|site-header|site-footer|breadcrumb)\b/i;
  const AUTHOR_WRAPPER_SELECTOR = '.usernameWrap, .videoUploaderBlock, .metadata, [class*="uploader"], [class*="channel"], [class*="author"]';
  const SIDEBAR_AD_SELECTOR = 'aside, [role="complementary"], [id*="right-sidebar"], [class*="right-rail"], [data-testid*="right-sidebar"], pdp-right-rail, shreddit-ad-post, shreddit-comments-page-ad, [data-promoted="true"]';

  const VIDEO_DATA_ATTRS = [
    'data-video-id',
    'data-video-vkey',
    'data-eid',
    'data-mediabook',
    'data-pvv',
    'data-preview',
    'data-preview-url',
    'data-trailer',
    'data-vid',
  ];

  function buildPresets() {
    return [];
  }

  function cleanTitle(rawTitle, siteName) {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    const bounded = rawTitle.length > 300 ? rawTitle.slice(0, 300) : rawTitle;
    let cleaned = bounded.replace(/\s+/g, ' ').trim();
    if (siteName) {
      const safeSite = String(siteName).slice(0, 80);
      const escaped = safeSite.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      cleaned = cleaned.replace(new RegExp(`\\s*[-|•:]\\s*${escaped}(?:\\.[a-z0-9.]+)?\\s*$`, 'i'), '');
    }
    return cleaned.trim();
  }

  function extractThumbFromImg(img, baseUrl) {
    if (!img) return { url: '', width: 0, height: 0, alt: '' };
    const candidates = [
      img.getAttribute?.('data-src'),
      img.getAttribute?.('data-original'),
      img.getAttribute?.('data-full-src'),
      img.getAttribute?.('data-image'),
      img.getAttribute?.('data-mediumthumb'),
      img.getAttribute?.('data-thumb_url'),
      img.getAttribute?.('data-thumb'),
      img.getAttribute?.('data-lazy-src'),
      img.currentSrc,
      img.getAttribute?.('src'),
      img.getAttribute?.('data-sfwthumb'),
    ];
    let thumbUrl = '';
    for (const cand of candidates) {
      if (!cand || typeof cand !== 'string') continue;
      if (cand.startsWith('data:image/svg') || cand.startsWith('blob:')) continue;
      const parsed = U.safeParseUrl(cand, baseUrl);
      if (parsed && !U.isIgnoredMediaUrl(parsed.href)) {
        thumbUrl = parsed.href;
        break;
      }
    }
    const rect = img.getBoundingClientRect?.() || { width: 0, height: 0 };
    return {
      url: thumbUrl,
      width: img.naturalWidth || Math.round(rect.width) || 0,
      height: img.naturalHeight || Math.round(rect.height) || 0,
      alt: img.getAttribute?.('alt') || img.getAttribute?.('title') || '',
    };
  }

  function buildItemsForVideo(raw, nextOrderFn) {
    if (!raw || !raw.canonicalUrl || !raw.videoId) return [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => 0);
    const canonicalUrl = String(raw.canonicalUrl);
    const videoId = String(raw.videoId);
    const siteInfo = Sites && typeof Sites.resolveSiteInfo === 'function'
      ? Sites.resolveSiteInfo(canonicalUrl)
      : { siteKey: 'site', siteName: 'Site', siteDomain: '' };
    const siteKey = raw.siteKey || siteInfo.siteKey || 'site';
    const siteDomain = siteInfo.siteDomain || (U.safeParseUrl(canonicalUrl)?.hostname || 'site');

    const title = cleanTitle(raw.title, siteInfo.siteName) || `${siteInfo.siteName || 'Video'}_${videoId}`;
    const author = String(raw.author || '').trim();
    const durationMs = Number(raw.durationMs) || 0;
    const maxHeight = Number(raw.maxHeight) || 0;
    const rawVideoWidth = Number(raw.videoWidth) || 0;
    const widthEstimated = rawVideoWidth <= 0 && maxHeight > 0 && !raw.isPrimaryVideo;
    const videoWidth = rawVideoWidth > 0
      ? rawVideoWidth
      : (widthEstimated ? Math.round((maxHeight * 16) / 9) : 0);
    const thumbUrl = String(raw.thumbUrl || '');
    const thumbWidth = Number(raw.thumbWidth) || 0;
    const thumbHeight = Number(raw.thumbHeight) || 0;

    const safeTitle = U.sanitizeSegment(title, 56) || siteKey;
    const videoFilename = U.sanitizeFilename(`${safeTitle}_${videoId}.mp4`, 'mp4');
    const thumbExt = U.getExtensionFromUrlOrMime(thumbUrl) || 'jpg';
    const thumbFilename = U.sanitizeFilename(`${safeTitle}_${videoId}_thumb.${thumbExt}`, thumbExt);

    const directVariants = Array.isArray(raw.variants) && raw.variants.length > 0 && !raw.isLiveStream
      ? raw.variants
      : buildPresets(canonicalUrl, maxHeight);
    const firstDirectUrl = !raw.isLiveStream && directVariants.length > 0 && directVariants[0]?.url && !directVariants[0].url.includes('.m3u8')
      ? directVariants[0].url
      : '';
    const videoExt = firstDirectUrl ? (U.getExtensionFromUrlOrMime(firstDirectUrl, directVariants[0]?.mimeType) || 'mp4') : 'mp4';

    const videoItem = {
      id: `${siteKey}:video:${videoId}`,
      kind: 'video',
      engine: 'mse',
      isPrimaryVideo: Boolean(raw.isPrimaryVideo),
      isLiveStream: Boolean(raw.isLiveStream),
      url: canonicalUrl,
      previewUrl: thumbUrl,
      posterUrl: thumbUrl,
      hlsUrl: String(raw.hlsUrl || ''),
      mimeType: directVariants[0]?.mimeType || 'video/mp4',
      ext: videoExt,
      width: videoWidth,
      height: maxHeight,
      widthEstimated: Boolean(widthEstimated),
      durationMs,
      variants: directVariants,
      source: raw.source || 'universal-card',
      site: siteDomain,
      author,
      authorName: author,
      postId: videoId,
      postUrl: canonicalUrl,
      caption: title,
      filename: videoFilename,
      needsResolve: false,
      isAuxiliary: false,
      orderIndex: getOrder(),
      discoveredAt: Date.now(),
    };

    const items = [videoItem];
    if (thumbUrl) {
      items.push({
        id: `${siteKey}:thumb:${videoId}`,
        kind: 'image',
        url: thumbUrl,
        previewUrl: thumbUrl,
        posterUrl: '',
        hlsUrl: '',
        mimeType: thumbExt === 'avif' ? 'image/avif' : thumbExt === 'webp' ? 'image/webp' : 'image/jpeg',
        ext: thumbExt,
        width: thumbWidth,
        height: thumbHeight,
        durationMs: 0,
        variants: [{
          url: thumbUrl,
          label: U.formatDimensions(thumbWidth, thumbHeight) || 'Original',
          width: thumbWidth,
          height: thumbHeight,
        }],
        source: 'universal-thumb',
        site: siteDomain,
        author,
        authorName: author,
        postId: videoId,
        postUrl: canonicalUrl,
        caption: `Capa — ${title}`,
        filename: thumbFilename,
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    return items;
  }

  function extractDomText(selectors, rootEl) {
    const scope = rootEl || document;
    for (const sel of selectors) {
      const el = scope.querySelector?.(sel);
      if (!el) continue;
      const txt = (el.getAttribute?.('content') || el.textContent || el.getAttribute?.('title') || '').trim();
      if (txt) return txt;
    }
    return '';
  }

  const scannedJsonLdScripts = new WeakMap();

  function findJsonLdVideoObjects() {
    const scripts = document.querySelectorAll?.('script[type="application/ld+json"]') || [];
    const found = [];
    const seenNodes = new WeakSet();
    const NESTED_KEYS = ['video', 'subjectOf', 'associatedMedia', 'mainEntity', 'mainEntityOfPage', 'itemListElement', 'hasPart'];

    for (const sc of scripts) {
      const raw = (sc.textContent || '').trim();
      if (!raw || raw.length > 300000) continue;
      const fp = raw.length > 128 ? raw.slice(0, 64) + raw.slice(-64) : raw;
      const cached = scannedJsonLdScripts.get(sc);
      if (cached && cached.len === raw.length && cached.fp === fp) {
        for (const node of cached.nodes) {
          if (!seenNodes.has(node)) {
            seenNodes.add(node);
            found.push(node);
            if (found.length >= 12) return found;
          }
        }
        continue;
      }
      const scriptNodes = [];
      try {
        const parsed = JSON.parse(raw);
        const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
        let guard = 0;
        while (queue.length > 0 && guard++ < 60) {
          const node = queue.shift();
          if (!node || typeof node !== 'object') continue;
          if (seenNodes.has(node)) continue;
          seenNodes.add(node);

          const rawType = node['@type'];
          const types = Array.isArray(rawType) ? rawType.map(String) : [String(rawType || '')];
          if (types.some((t) => t === 'VideoObject' || t.toLowerCase().includes('videoobject'))) {
            scriptNodes.push(node);
            found.push(node);
            if (found.length >= 12) {
              scannedJsonLdScripts.set(sc, { len: raw.length, fp, nodes: scriptNodes });
              return found;
            }
            continue;
          }
          if (Array.isArray(node['@graph'])) {
            queue.push(...node['@graph']);
          }
          for (const key of NESTED_KEYS) {
            const val = node[key];
            if (!val) continue;
            if (Array.isArray(val)) queue.push(...val);
            else if (typeof val === 'object') queue.push(val);
          }
        }
      } catch {
        // Ignore invalid JSON-LD blocks
      }
      scannedJsonLdScripts.set(sc, { len: raw.length, fp, nodes: scriptNodes });
    }
    return found;
  }

  function parseJsonLdVideoMeta(node, baseUrl) {
    if (!node || typeof node !== 'object') return null;
    const rawContentCandidates = [node.contentUrl, node.embedUrl].filter((u) => typeof u === 'string' && u.trim());
    let contentUrl = '';
    let isHlsContent = false;
    for (const cand of rawContentCandidates) {
      const parsed = U.safeParseUrl(cand.trim(), baseUrl);
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) continue;
      if (U.isIgnoredMediaUrl(parsed.href)) continue;
      const isHls = /\.m3u8(?:[?#]|$)/i.test(parsed.href);
      const isDirectVid = isHls || U.classifyMediaUrl(parsed.href) === 'video';
      if (!isDirectVid) continue;
      contentUrl = parsed.href;
      isHlsContent = isHls;
      break;
    }

    let isLive = node.isLiveBroadcast === true;
    const pubs = Array.isArray(node.publication) ? node.publication : (node.publication ? [node.publication] : []);
    for (const pub of pubs) {
      if (!pub || typeof pub !== 'object') continue;
      if (pub.isLiveBroadcast === true) {
        const endTs = pub.endDate ? Date.parse(String(pub.endDate)) : NaN;
        if (!Number.isFinite(endTs) || endTs > Date.now()) {
          isLive = true;
          break;
        }
      }
    }

    const thumbRaw = Array.isArray(node.thumbnailUrl)
      ? node.thumbnailUrl[0]
      : (typeof node.thumbnailUrl === 'object' ? node.thumbnailUrl?.url : node.thumbnailUrl) || '';
    const thumbParsed = thumbRaw ? U.safeParseUrl(String(thumbRaw), baseUrl) : null;
    const thumbUrl = thumbParsed && !U.isIgnoredMediaUrl(thumbParsed.href) ? thumbParsed.href : '';

    const author = typeof node.author === 'string'
      ? node.author.trim()
      : String(node.author?.name || node.publisher?.name || '').trim();

    return {
      node,
      name: String(node.name || '').trim(),
      author,
      durationMs: node.duration ? U.parseHumanDurationMs(String(node.duration)) : 0,
      thumbUrl,
      contentUrl,
      isHlsContent,
      isLive,
      width: Number(node.width?.value ?? node.width) || 0,
      height: Number(node.height?.value ?? node.height) || 0,
    };
  }

  function fnv1aHex(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function makeStableFallbackId(rawKey) {
    const raw = String(rawKey || '');
    const slug = U.sanitizeSegment(raw, 36);
    if (raw.length <= 36) return slug || fnv1aHex(raw);
    return `${slug}_${fnv1aHex(raw)}`;
  }

  const INLINE_PLAYER_HINT_RE = /(?:jwplayer|videojs|Playerjs|Clappr|flowplayer|Plyr|Hls\b|sources\s*:|hlsUrl\s*:|videoUrl\s*:|streamUrl\s*:|contentUrl\s*:|html5player|setVideo(?:Url|HLS|Title)|setThumbUrl|["']?file["']?\s*:)/i;
  const INLINE_PREVIEW_SKIP_RE = /(?:preview|mediabook|trailer|preroll|vast|sprite|thumb_preview|ad_break)/i;

  function extractInlineAndAttrPlayerStreams(baseUrl) {
    const variantsMap = new Map();
    let hlsUrl = '';
    let posterUrl = '';
    let inlineTitle = '';

    const unescapeRawUrl = (raw) =>
      String(raw || '')
        .trim()
        .replace(/\\\//g, '/')
        .replace(/\\u0026/gi, '&')
        .replace(/&amp;/g, '&');

    const considerMediaUrl = (rawUrl, labelHint = '', mimeHint = '') => {
      if (!rawUrl || typeof rawUrl !== 'string') return;
      const cleaned = unescapeRawUrl(rawUrl);
      if (!cleaned || cleaned.startsWith('blob:') || cleaned.startsWith('data:')) return;
      if (INLINE_PREVIEW_SKIP_RE.test(cleaned)) return;
      const parsed = U.safeParseUrl(cleaned, baseUrl);
      if (!parsed || !U.isSafeHttpUrl(parsed.href)) return;
      if (/\.(?:m4s|ts)(?:[?#]|$)|\/seg-|chunk_|doppio(?:cdn|streams)\./i.test(parsed.href)) return;

      const lowMime = String(mimeHint || '').toLowerCase();
      const isHls = /\.m3u8(?:[?#]|$)/i.test(parsed.pathname) || lowMime.includes('mpegurl');
      if (isHls) {
        if (U.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(parsed.href)) return;
        const cleanHls = U.cleanHlsPlaylistUrl ? U.cleanHlsPlaylistUrl(parsed.href) : parsed.href;
        if (!hlsUrl || (U.isMasterHlsUrl && U.isMasterHlsUrl(cleanHls) && !U.isMasterHlsUrl(hlsUrl))) {
          hlsUrl = cleanHls;
        }
        return;
      }

      if (!/\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(parsed.pathname) && !lowMime.startsWith('video/')) {
        return;
      }
      const key = U.normalizeUrlKey(parsed.href);
      if (variantsMap.has(key)) return;
      const ext = U.getExtensionFromUrlOrMime(parsed.href, lowMime) || 'mp4';
      const dims = U.parseDimensionsFromUrl ? U.parseDimensionsFromUrl(parsed.href) : { width: 0, height: 0 };
      const labelHeight = labelHint ? U.parseQualityBadgeHeight(labelHint) : 0;
      const height = labelHeight || dims.height || 0;
      const width = dims.width || (height > 0 ? Math.round((height * 16) / 9) : 0);
      variantsMap.set(key, {
        url: parsed.href,
        label: labelHint || (height ? `${height}p ${ext.toUpperCase()}` : ext.toUpperCase()),
        width,
        height,
        ext,
        mimeType: lowMime || (ext === 'webm' ? 'video/webm' : 'video/mp4'),
      });
    };

    const considerPosterUrl = (rawPoster) => {
      if (posterUrl || !rawPoster || typeof rawPoster !== 'string') return;
      const parsed = U.safeParseUrl(unescapeRawUrl(rawPoster), baseUrl);
      if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !U.isIgnoredMediaUrl(parsed.href)) {
        posterUrl = parsed.href;
      }
    };

    const parseJsonConfig = (rawJson) => {
      if (!rawJson || typeof rawJson !== 'string' || rawJson.length > 50000) return;
      try {
        const obj = JSON.parse(rawJson);
        if (!obj || typeof obj !== 'object') return;
        if (typeof obj.poster === 'string') considerPosterUrl(obj.poster);
        if (typeof obj.image === 'string') considerPosterUrl(obj.image);
        if (typeof obj.src === 'string') considerMediaUrl(obj.src, obj.label || '', obj.type || '');
        if (typeof obj.file === 'string') considerMediaUrl(obj.file, obj.label || '', obj.type || '');
        const list = Array.isArray(obj.sources) ? obj.sources : [];
        for (const s of list) {
          if (s && typeof s === 'object') {
            considerMediaUrl(s.src || s.file || s.url, String(s.label || s.size || ''), s.type || '');
          }
        }
      } catch {
        // Ignore malformed JSON data attributes
      }
    };

    // 1. HTML5 player data-* attributes
    const playerAttrEls = document.querySelectorAll?.(
      '[data-setup], [data-item], [data-plyr-config], [data-video-src], [data-video-url], [data-hls-url], [data-hls], [data-mp4], [data-stream-url]'
    ) || [];
    let elCount = 0;
    for (const el of playerAttrEls) {
      if (++elCount > 40) break;
      if (typeof el.closest === 'function' && el.closest('li.pcVideoListItem, .videoblock, .videoBox, .thumb-block, [data-mediabook], [data-pvv]')) {
        continue;
      }
      parseJsonConfig(el.getAttribute?.('data-setup'));
      parseJsonConfig(el.getAttribute?.('data-item'));
      parseJsonConfig(el.getAttribute?.('data-plyr-config'));
      for (const attr of ['data-video-src', 'data-video-url', 'data-hls-url', 'data-hls', 'data-mp4', 'data-stream-url']) {
        const val = el.getAttribute?.(attr);
        if (val) considerMediaUrl(val);
      }
      considerPosterUrl(el.getAttribute?.('poster') || el.getAttribute?.('data-poster'));
    }

    // 2. Inline <script> player configs (bounded length & fast pre-filter)
    const scripts = document.querySelectorAll?.('script:not([src])') || [];
    let scriptCount = 0;
    for (const sc of scripts) {
      if (++scriptCount > 60) break;
      const typeAttr = (sc.getAttribute?.('type') || '').toLowerCase();
      if (typeAttr && typeAttr !== 'text/javascript' && typeAttr !== 'application/javascript' && typeAttr !== 'module') {
        continue;
      }
      const txt = sc.textContent || '';
      const fp = txt.length > 128 ? txt.slice(0, 64) + txt.slice(-64) : txt;
      const cached = scannedInlineScripts.get(sc);
      if (cached && cached.len === txt.length && cached.fp === fp) {
        for (const h of cached.hlsUrls) considerMediaUrl(h, 'HLS', 'application/vnd.apple.mpegurl');
        for (const v of cached.variants) considerMediaUrl(v.url, v.label, v.mimeType);
        for (const p of cached.posterUrls) considerPosterUrl(p);
        if (!inlineTitle && cached.title) inlineTitle = cached.title;
        continue;
      }
      if (!txt || txt.length > 180000 || !/(?:\.m3u8|\.mp4|\.webm)\b/i.test(txt) || !INLINE_PLAYER_HINT_RE.test(txt)) {
        scannedInlineScripts.set(sc, { len: txt.length, fp, hlsUrls: [], variants: [], posterUrls: [], title: '' });
        continue;
      }

      const scHlsUrls = [];
      const scVariants = [];
      const scPosterUrls = [];
      let scTitle = '';
      const recordMedia = (rawUrl, label = '', mimeHint = '') => {
        const cleaned = String(rawUrl || '').replace(/\\\//g, '/').trim();
        if (!cleaned) return;
        const lowMime = String(mimeHint || '').toLowerCase();
        if (/\.m3u8(?:[?#]|$)/i.test(cleaned) || lowMime.includes('mpegurl')) {
          scHlsUrls.push(cleaned);
        } else {
          scVariants.push({ url: cleaned, label, mimeType: mimeHint });
        }
        considerMediaUrl(rawUrl, label, mimeHint);
      };
      const recordPoster = (rawUrl) => {
        const cleaned = String(rawUrl || '').replace(/\\\//g, '/').trim();
        if (cleaned) scPosterUrls.push(cleaned);
        considerPosterUrl(rawUrl);
      };

      // Capture html5player.setVideoHLS / setVideoUrlHigh / setVideoUrlLow / setThumbUrl* / setVideoTitle calls
      const html5HlsM = txt.match(/setVideoHLS\s*\(\s*['"]([^'"]+)['"]\s*\)/i);
      if (html5HlsM?.[1]) recordMedia(html5HlsM[1], 'HLS', 'application/vnd.apple.mpegurl');
      const html5HighM = txt.match(/setVideoUrlHigh\s*\(\s*['"]([^'"]+)['"]\s*\)/i);
      if (html5HighM?.[1]) recordMedia(html5HighM[1], 'High MP4', 'video/mp4');
      const html5LowM = txt.match(/setVideoUrlLow\s*\(\s*['"]([^'"]+)['"]\s*\)/i);
      if (html5LowM?.[1]) recordMedia(html5LowM[1], 'Low MP4', 'video/mp4');
      const html5ThumbM = txt.match(/setThumbUrl(?:169)?\s*\(\s*['"]([^'"]+)['"]\s*\)/i);
      if (html5ThumbM?.[1]) recordPoster(html5ThumbM[1]);
      const html5TitleM = txt.match(/setVideoTitle\s*\(\s*['"]([^'"]{2,200})['"]\s*\)/i);
      if (html5TitleM?.[1]) {
        scTitle = html5TitleM[1].trim();
        if (!inlineTitle) inlineTitle = scTitle;
      }

      // Capture explicit object pairs like { file: "https://...", label: "1080p" }
      const objRe = /["']?(?:file|src|url)["']?\s*:\s*["'](https?:\\?\/\\?\/[^"'\s<>?]+\.(?:m3u8|mp4|webm|m4v|mov)(?:\?[^"'\s<>]*)?)["'](?:[^}]{0,120}?["']?(?:label|res|size|quality)["']?\s*:\s*["']?([^"',}\s]+)["']?)?/gi;
      let m;
      let matches = 0;
      while ((m = objRe.exec(txt)) !== null && matches++ < 25) {
        recordMedia(m[1], m[2] || '');
      }

      // Fallback general quoted media URLs in player config scripts
      const urlRe = /["'](https?:\\?\/\\?\/[^"'\s<>?]+\.(?:m3u8|mp4|webm|m4v|mov)(?:\?[^"'\s<>]*)?)["']/gi;
      let um;
      let uMatches = 0;
      while ((um = urlRe.exec(txt)) !== null && uMatches++ < 25) {
        recordMedia(um[1]);
      }

      scannedInlineScripts.set(sc, {
        len: txt.length,
        fp,
        hlsUrls: scHlsUrls,
        variants: scVariants,
        posterUrls: scPosterUrls,
        title: scTitle,
      });
    }

    const variants = [...variantsMap.values()].sort((a, b) => (b.height || 0) - (a.height || 0));
    return { hlsUrl, variants, posterUrl, title: inlineTitle };
  }

  const scannedInlineScripts = new WeakMap();

  function countDistinctImgLinks(el, baseUrl, cache) {
    if (!el || typeof el.querySelectorAll !== 'function') return 0;
    if (cache && cache.has(el)) return cache.get(el);
    const links = el.querySelectorAll('a[href]');
    const keys = new Set();
    for (const a of links) {
      if (!a.querySelector?.('img')) continue;
      const href = a.getAttribute?.('href') || a.href || '';
      const parsed = U.safeParseUrl(href, baseUrl);
      if (!parsed) continue;
      keys.add(U.normalizeUrlKey(parsed.href));
      if (keys.size > 1) break;
    }
    const result = keys.size;
    if (cache) cache.set(el, result);
    return result;
  }

  function hasVideoDataAttribute(el) {
    if (!el || typeof el.getAttribute !== 'function') return false;
    for (const attr of VIDEO_DATA_ATTRS) {
      const val = el.getAttribute(attr);
      if (val !== null && val !== undefined && String(val).trim() !== '') return true;
    }
    return false;
  }

  function findCardContainer(anchor, baseUrl, countCache) {
    if (!anchor) return null;
    if (typeof anchor.closest === 'function') {
      const explicit = anchor.closest(CARD_SELECTOR);
      if (explicit && !SKIP_CONTAINER_RE.test(String(explicit.className || ''))) {
        if (countDistinctImgLinks(explicit, baseUrl, countCache) <= 1) {
          return explicit;
        }
      }
    }

    let cur = anchor.parentElement;
    let best = anchor;
    for (let depth = 0; cur && depth < 4; depth++, cur = cur.parentElement) {
      const tag = String(cur.tagName || '').toLowerCase();
      if (tag === 'body' || tag === 'html' || tag === 'main' || tag === 'ul') break;
      if (SKIP_CONTAINER_RE.test(String(cur.className || ''))) break;
      if (countDistinctImgLinks(cur, baseUrl, countCache) > 1) break;
      if (tag === 'li' || tag === 'article' || tag === 'figure' || tag === 'div') {
        best = cur;
        if (tag === 'li' || tag === 'article' || hasVideoDataAttribute(cur)) break;
      }
    }
    return best;
  }

  const NON_DURATION_META_RE = /\b(?:ago|atr[aá]s|views?|visualiza[cç][oõ]es|likes?|curtidas?|comments?|coment[aá]rios?|subscribers?|inscritos?|followers?|seguidores?)\b/i;

  function extractCardDurationMs(scope) {
    if (!scope || typeof scope.querySelector !== 'function') return 0;
    const directSelectors = [
      'var.duration',
      '.duration',
      '[class*="duration"]',
      '[class*="length"]',
      '[data-role*="duration"]',
      'time',
    ];
    for (const sel of directSelectors) {
      const el = scope.querySelector(sel);
      if (!el) continue;
      const rawTxt = el.textContent || el.getAttribute?.('datetime') || '';
      if (NON_DURATION_META_RE.test(rawTxt)) continue;
      const ms = U.parseHumanDurationMs(rawTxt);
      if (ms > 0) return ms;
    }

    const leaves = scope.querySelectorAll?.('var, span, div') || [];
    let checked = 0;
    for (const el of leaves) {
      if (checked++ >= 35) break;
      if (el.children && el.children.length > 0) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 28) continue;
      if (NON_DURATION_META_RE.test(txt)) continue;
      if (!/^\d{1,2}(?::\d{2}){1,2}$/.test(txt) && !/^\d{1,3}\s*(?:h|hr|hrs|hora|horas|m|min|mins|minuto|minutos|s|sec|secs|seg|segs|segundo|segundos)(?:\s+\d{1,2}\s*(?:m|min|mins|s|sec|secs|seg|segs))?$/i.test(txt)) {
        continue;
      }
      const ms = U.parseHumanDurationMs(txt);
      if (ms > 0) return ms;
    }
    return 0;
  }

  function extractCardTitle(cardEl, anchors, thumbInfo, fallbackId) {
    const scope = cardEl || anchors[0];
    if (scope && typeof scope.querySelector === 'function') {
      const titleLink = scope.querySelector('.title a, p.title a, span.title a, h2 a, h3 a, h4 a');
      if (titleLink) {
        const attrT = (titleLink.getAttribute?.('title') || '').trim();
        if (attrT && attrT.length >= 3) return attrT;
        const txtT = (titleLink.textContent || '').replace(/\s+/g, ' ').trim();
        if (txtT && txtT.length >= 3) return txtT;
      }
    }

    for (const a of anchors) {
      const t = (a.getAttribute?.('title') || a.getAttribute?.('aria-label') || '').trim();
      if (t && t.length >= 3) return t;
    }

    if (thumbInfo?.alt && thumbInfo.alt.trim().length >= 3) {
      return thumbInfo.alt.trim();
    }

    for (const a of anchors) {
      const txt = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt && txt.length >= 4 && !U.parseHumanDurationMs(txt)) return txt;
    }

    return fallbackId ? `Video_${fallbackId}` : '';
  }

  function scanDom(nextOrderFn) {
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);
    const currentUrl = typeof location !== 'undefined' ? location.href : '';
    const currentHost = typeof location !== 'undefined' ? location.hostname : '';
    if (
      currentHost &&
      (U.isXHostname?.(currentHost) ||
        U.isYouTubeHostname?.(currentHost) ||
        U.isInstagramHostname?.(currentHost) ||
        U.isSunoHostname?.(currentHost) ||
        U.isXVideosHostname?.(currentHost))
    ) {
      return {
        items: [],
        seenThumbUrlKeys: new Set(),
        seenVideoKeys: new Set(),
        hasPrimaryVideo: false,
        cardElements: [],
      };
    }
    const pageSiteInfo = Sites && typeof Sites.resolveSiteInfo === 'function'
      ? Sites.resolveSiteInfo(currentUrl || currentHost)
      : { siteKey: 'site', siteName: 'Site', engineSupport: '' };
    const seenVideoKeys = new Set();
    const seenThumbUrlKeys = new Set();
    const cardElements = [];
    let hasPrimaryVideo = false;

    // Pass 1: Active watch page detection
    const urlMatch = U.matchVideoPageUrl(currentUrl);
    const ogType = (document.querySelector('meta[property="og:type"]')?.getAttribute('content') || '').trim();
    const ogVideoEls = [...(document.querySelectorAll?.('meta[property="og:video"], meta[property="og:video:secure_url"], meta[property="og:video:url"]') || [])];
    const ogVideoTypeEls = [...(document.querySelectorAll?.('meta[property="og:video:type"]') || [])];
    let ogVideo = '';
    let ogVideoType = '';
    let ogVideoParsed = null;
    let isHtmlEmbedOgVideo = false;
    let hasDirectOgVideo = false;
    for (let i = 0; i < ogVideoEls.length; i++) {
      const el = ogVideoEls[i];
      const candUrl = (el.getAttribute?.('content') || '').trim();
      const candParsed = candUrl ? U.safeParseUrl(candUrl, currentUrl) : null;
      if (!candParsed || U.isIgnoredMediaUrl(candParsed.href)) continue;
      let candType = '';
      let sib = el.nextElementSibling;
      while (sib) {
        const prop = (sib.getAttribute?.('property') || '').toLowerCase();
        if (prop === 'og:video:type') {
          candType = (sib.getAttribute?.('content') || '').trim().toLowerCase();
          break;
        }
        if (prop === 'og:video' || prop === 'og:video:secure_url' || prop === 'og:video:url') break;
        sib = sib.nextElementSibling;
      }
      if (!candType && ogVideoTypeEls[i]) {
        candType = (ogVideoTypeEls[i].getAttribute?.('content') || '').trim().toLowerCase();
      } else if (!candType && ogVideoEls.length === 1 && ogVideoTypeEls[0]) {
        candType = (ogVideoTypeEls[0].getAttribute?.('content') || '').trim().toLowerCase();
      }
      const lowPath = candParsed.pathname.toLowerCase();
      const hasMediaExt = /\.(?:m3u8|mpd|mp4|webm|m4v|mov)$/i.test(lowPath);
      const isHtmlCand = Boolean(
        candType === 'text/html' ||
        candType === 'application/x-shockwave-flash' ||
        (/\/(?:embed|player|watch|iframe)\b/i.test(lowPath) && !hasMediaExt)
      );
      const isDirectCand = Boolean(
        !isHtmlCand &&
        (candType.startsWith('video/') ||
          candType.includes('mpegurl') ||
          candType.includes('dash') ||
          hasMediaExt ||
          U.classifyMediaUrl(candParsed.href) === 'video')
      );
      if (isDirectCand) {
        ogVideo = candUrl;
        ogVideoType = candType;
        ogVideoParsed = candParsed;
        isHtmlEmbedOgVideo = false;
        hasDirectOgVideo = true;
        break;
      }
      if (!ogVideoParsed) {
        ogVideo = candUrl;
        ogVideoType = candType;
        ogVideoParsed = candParsed;
        isHtmlEmbedOgVideo = isHtmlCand;
      }
    }
    const jsonLdRawList = findJsonLdVideoObjects();
    const jsonLdMetas = jsonLdRawList.map((n) => parseJsonLdVideoMeta(n, currentUrl)).filter(Boolean);
    const primaryJsonLd = jsonLdMetas[0] || null;
    const jsonLd = primaryJsonLd?.node || null;
    const inlineStreams = extractInlineAndAttrPlayerStreams(currentUrl);

    let primaryVideoEl = null;
    const allVideos = U.querySelectorAllDeep ? U.querySelectorAllDeep(document, 'video') : (document.querySelectorAll?.('video') || []);
    for (const v of allVideos) {
      const inCard = typeof v.closest === 'function' && v.closest('li.pcVideoListItem, .videoblock, .videoBox, .thumb-block, [data-mediabook], [data-pvv]');
      if (inCard) continue;
      if (typeof v.closest === 'function' && v.closest(SIDEBAR_AD_SELECTOR)) continue;
      if (v.loop && v.muted && !v.controls) continue;
      primaryVideoEl = v;
      break;
    }

    let shredditPlayer = null;
    const shredditPlayers = document.querySelectorAll?.('shreddit-player, shreddit-player-2') || [];
    for (const sp of shredditPlayers) {
      if (typeof sp.closest === 'function' && sp.closest(SIDEBAR_AD_SELECTOR)) continue;
      shredditPlayer = sp;
      break;
    }

    const videoSrc = primaryVideoEl
      ? (primaryVideoEl.currentSrc ||
          primaryVideoEl.getAttribute?.('src') ||
          primaryVideoEl.querySelector?.('source[src]')?.getAttribute?.('src') ||
          '')
      : '';
    const isStreamOrBlob = Boolean(
      primaryVideoEl &&
      ((!videoSrc && (Boolean(primaryVideoEl.srcObject) || primaryVideoEl.readyState >= 1)) ||
        videoSrc.startsWith('blob:') ||
        Boolean(primaryVideoEl.srcObject) ||
        videoSrc.includes('.m3u8') ||
        videoSrc.includes('.mpd'))
    );

    const isWatchPage =
      Boolean(urlMatch) ||
      /^video\b/i.test(ogType) ||
      Boolean(jsonLd) ||
      hasDirectOgVideo ||
      Boolean(shredditPlayer) ||
      Boolean(inlineStreams.hlsUrl) ||
      inlineStreams.variants.length > 0 ||
      Boolean(
        primaryVideoEl &&
        (isStreamOrBlob ||
          primaryVideoEl.controls ||
          (primaryVideoEl.videoWidth || 0) >= 320 ||
          (primaryVideoEl.clientWidth || 0) >= 300 ||
          pageSiteInfo.isVideoPlatform)
      );

    if (isWatchPage && currentUrl) {
      const watchSiteKey = urlMatch?.siteKey || pageSiteInfo.siteKey || 'site';
      let watchVideoId = urlMatch?.videoId || '';
      if (!watchVideoId && watchSiteKey === 'reddit') {
        const rdMatch = (U.safeParseUrl(currentUrl)?.pathname || '').match(/^\/r\/[^/]+\/comments\/([a-z0-9]+)/i);
        if (rdMatch) watchVideoId = rdMatch[1];
      }
      if (!watchVideoId) {
        watchVideoId = makeStableFallbackId(U.normalizeUrlKey(currentUrl));
      }
      const canonicalWatchUrl = urlMatch?.canonicalUrl || currentUrl.split('#')[0];
      const videoKey = `${watchSiteKey}:${watchVideoId}`;

      const ogTitle = (document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '').trim();
      const h1Title = extractDomText(['h1.title', 'h1', 'h2.page-title']);
      const rawTitle = inlineStreams.title || h1Title || primaryJsonLd?.name || ogTitle || cleanTitle(document.title || '', pageSiteInfo.siteName);

      const author =
        primaryJsonLd?.author ||
        extractDomText([
          '.usernameWrap a',
          '.videoUploaderBlock a',
          '.main-uploader a .name',
          '[class*="uploader"] a',
          '[class*="channel"] a',
          'meta[name="author"]',
        ]);

      const jsonLdDur = primaryJsonLd?.durationMs || 0;
      const ogDurSec = Number(
        document.querySelector('meta[property="og:duration"], meta[property="video:duration"]')?.getAttribute('content') || 0
      );
      const vidDurMs =
        primaryVideoEl && Number.isFinite(primaryVideoEl.duration) && primaryVideoEl.duration > 0
          ? Math.round(primaryVideoEl.duration * 1000)
          : 0;
      const durationMs = jsonLdDur || (ogDurSec > 0 ? Math.round(ogDurSec * 1000) : 0) || vidDurMs;
      const isLiveWatch = Boolean(
        primaryJsonLd?.isLive ||
        (primaryVideoEl && primaryVideoEl.duration === Infinity)
      );

      const spPosterRaw = shredditPlayer?.getAttribute?.('poster') || '';
      const spPosterParsed = spPosterRaw ? U.safeParseUrl(spPosterRaw, currentUrl) : null;
      const ogImgRaw = (document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '').trim();
      const ogImgParsed = ogImgRaw ? U.safeParseUrl(ogImgRaw, currentUrl) : null;
      const jsonThumbParsed = primaryJsonLd?.thumbUrl ? U.safeParseUrl(primaryJsonLd.thumbUrl, currentUrl) : null;
      const vidPosterRaw = primaryVideoEl?.getAttribute?.('poster') || '';
      const vidPosterParsed = vidPosterRaw ? U.safeParseUrl(vidPosterRaw, currentUrl) : null;
      const inlinePosterParsed = inlineStreams.posterUrl ? U.safeParseUrl(inlineStreams.posterUrl, currentUrl) : null;

      let thumbUrl = '';
      for (const cand of [spPosterParsed, ogImgParsed, jsonThumbParsed, vidPosterParsed, inlinePosterParsed]) {
        if (!cand || U.isIgnoredMediaUrl(cand.href)) continue;
        if (cand === ogImgParsed && U.isAuxiliaryAssetUrl && U.isAuxiliaryAssetUrl(cand.href) && (spPosterParsed || jsonThumbParsed || vidPosterParsed || inlinePosterParsed)) {
          continue;
        }
        thumbUrl = cand.href;
        break;
      }

      let hlsUrl = '';
      const spSrc = shredditPlayer?.getAttribute?.('src') || '';
      if (spSrc && (spSrc.includes('.m3u8') || spSrc.includes('v.redd.it'))) {
        const parsedHls = U.safeParseUrl(spSrc, currentUrl);
        if (parsedHls && !U.isIgnoredMediaUrl(parsedHls.href)) {
          hlsUrl = parsedHls.href;
        }
      }
      if (!hlsUrl && videoSrc && videoSrc.includes('.m3u8')) {
        const parsedVidHls = U.safeParseUrl(videoSrc, currentUrl);
        if (parsedVidHls && !U.isIgnoredMediaUrl(parsedVidHls.href)) {
          hlsUrl = parsedVidHls.href;
        }
      }
      if (!hlsUrl && primaryVideoEl?.querySelectorAll) {
        const srcEls = primaryVideoEl.querySelectorAll('source');
        for (const s of srcEls) {
          const sHref = s.getAttribute?.('src') || s.src || '';
          if (sHref.includes('.m3u8')) {
            const parsedS = U.safeParseUrl(sHref, currentUrl);
            if (parsedS && !U.isIgnoredMediaUrl(parsedS.href)) {
              hlsUrl = parsedS.href;
              break;
            }
          }
        }
      }
      if (!hlsUrl && primaryJsonLd?.contentUrl && primaryJsonLd.isHlsContent) {
        hlsUrl = primaryJsonLd.contentUrl;
      }
      if (!hlsUrl && inlineStreams.hlsUrl) {
        hlsUrl = inlineStreams.hlsUrl;
      }
      if (!hlsUrl && hasDirectOgVideo && (ogVideoParsed.href.includes('.m3u8') || ogVideoType.includes('mpegurl'))) {
        hlsUrl = ogVideoParsed.href;
      }

      const directVariants = [];
      const seenDirectKeys = new Set();
      const pushDirectVariant = (vObj) => {
        if (!vObj || !vObj.url || vObj.url.startsWith('blob:') || vObj.url.includes('.m3u8')) return;
        const k = U.normalizeUrlKey(vObj.url);
        if (seenDirectKeys.has(k)) return;
        seenDirectKeys.add(k);
        directVariants.push(vObj);
      };
      if (primaryJsonLd?.contentUrl && !primaryJsonLd.isHlsContent) {
        const extJ = U.getExtensionFromUrlOrMime(primaryJsonLd.contentUrl) || 'mp4';
        pushDirectVariant({
          url: primaryJsonLd.contentUrl,
          label: primaryJsonLd.height ? `${primaryJsonLd.height}p ${extJ.toUpperCase()}` : extJ.toUpperCase(),
          width: primaryJsonLd.width || 0,
          height: primaryJsonLd.height || 0,
          ext: extJ,
          mimeType: extJ === 'webm' ? 'video/webm' : 'video/mp4',
        });
      }
      if (hasDirectOgVideo && !ogVideoParsed.href.includes('.m3u8') && !ogVideoParsed.href.includes('.mpd')) {
        const extOg = U.getExtensionFromUrlOrMime(ogVideoParsed.href, ogVideoType) || 'mp4';
        pushDirectVariant({
          url: ogVideoParsed.href,
          label: extOg.toUpperCase(),
          width: 0,
          height: 0,
          ext: extOg,
          mimeType: ogVideoType.startsWith('video/') ? ogVideoType : (extOg === 'webm' ? 'video/webm' : 'video/mp4'),
        });
      }
      for (const iv of inlineStreams.variants) {
        pushDirectVariant(iv);
      }
      if (primaryVideoEl) {
        const domVidUrls = [];
        if (videoSrc && !videoSrc.startsWith('blob:') && !videoSrc.includes('.m3u8')) {
          const p = U.safeParseUrl(videoSrc, currentUrl);
          if (p && !U.isIgnoredMediaUrl(p.href) && U.classifyMediaUrl(p.href) === 'video') {
            domVidUrls.push({ url: p.href, mimeType: '' });
          }
        }
        for (const s of primaryVideoEl.querySelectorAll?.('source') || []) {
          const sHref = s.getAttribute?.('src') || s.src || '';
          if (!sHref || sHref.startsWith('blob:') || sHref.includes('.m3u8')) continue;
          const p = U.safeParseUrl(sHref, currentUrl);
          if (p && !U.isIgnoredMediaUrl(p.href) && U.classifyMediaUrl(p.href) === 'video') {
            domVidUrls.push({ url: p.href, mimeType: s.getAttribute?.('type') || '' });
          }
        }
        for (const d of domVidUrls) {
          const extD = U.getExtensionFromUrlOrMime(d.url, d.mimeType) || 'mp4';
          pushDirectVariant({
            url: d.url,
            label: primaryVideoEl.videoHeight ? `${primaryVideoEl.videoHeight}p ${extD.toUpperCase()}` : extD.toUpperCase(),
            width: primaryVideoEl.videoWidth || 0,
            height: primaryVideoEl.videoHeight || 0,
            ext: extD,
            mimeType: d.mimeType || (extD === 'webm' ? 'video/webm' : 'video/mp4'),
          });
        }
      }
      directVariants.sort((a, b) => (b.height || 0) - (a.height || 0));

      const maxHeight =
        primaryVideoEl?.videoHeight ||
        directVariants[0]?.height ||
        primaryJsonLd?.height ||
        U.parseQualityBadgeHeight(extractDomText(['.video-hd-mark', '.hd-thumbnail', '[class*="hd-mark"]']));

      seenVideoKeys.add(videoKey);
      if (thumbUrl) seenThumbUrlKeys.add(U.normalizeUrlKey(thumbUrl));
      hasPrimaryVideo = true;

      items.push(
        ...buildItemsForVideo(
          {
            canonicalUrl: canonicalWatchUrl,
            videoId: watchVideoId,
            siteKey: watchSiteKey,
            isPrimaryVideo: true,
            isLiveStream: isLiveWatch,
            title: rawTitle,
            author,
            durationMs,
            maxHeight,
            videoWidth: primaryVideoEl?.videoWidth || directVariants[0]?.width || primaryJsonLd?.width || 0,
            thumbUrl,
            hlsUrl,
            variants: directVariants,
            source: 'universal-watch',
          },
          getOrder
        )
      );

      // Emit additional distinct JSON-LD VideoObjects on multi-video pages (e.g. articles with multiple embedded videos)
      const primaryContentKey = primaryJsonLd?.contentUrl ? U.normalizeUrlKey(primaryJsonLd.contentUrl) : '';
      const primaryHlsKey = hlsUrl ? U.normalizeUrlKey(hlsUrl) : '';
      for (let ji = 1; ji < jsonLdMetas.length; ji++) {
        const extra = jsonLdMetas[ji];
        if (!extra || !extra.contentUrl) continue;
        const cKey = U.normalizeUrlKey(extra.contentUrl);
        if (cKey === primaryContentKey || cKey === primaryHlsKey || seenDirectKeys.has(cKey)) continue;
        seenDirectKeys.add(cKey);
        if (extra.thumbUrl) seenThumbUrlKeys.add(U.normalizeUrlKey(extra.thumbUrl));
        const extraExt = extra.isHlsContent ? 'm3u8' : (U.getExtensionFromUrlOrMime(extra.contentUrl) || 'mp4');
        const extraStem = U.sanitizeSegment(extra.name || `video_${ji + 1}`, 56) || `video_${ji + 1}`;
        items.push({
          id: cKey,
          kind: 'video',
          isPrimaryVideo: false,
          isLiveStream: Boolean(extra.isLive),
          url: extra.contentUrl,
          previewUrl: extra.thumbUrl || '',
          posterUrl: extra.thumbUrl || '',
          hlsUrl: extra.isHlsContent ? extra.contentUrl : '',
          mimeType: extra.isHlsContent ? 'application/vnd.apple.mpegurl' : (extraExt === 'webm' ? 'video/webm' : 'video/mp4'),
          ext: extraExt,
          width: extra.width || 0,
          height: extra.height || 0,
          durationMs: extra.durationMs || 0,
          variants: extra.isHlsContent
            ? []
            : [{ url: extra.contentUrl, label: extra.height ? `${extra.height}p ${extraExt.toUpperCase()}` : extraExt.toUpperCase(), width: extra.width || 0, height: extra.height || 0, ext: extraExt }],
          source: 'jsonld-video',
          site: currentHost || 'site',
          author: extra.author || '',
          authorName: extra.author || '',
          postId: '',
          postUrl: canonicalWatchUrl,
          caption: extra.name || '',
          filename: U.sanitizeFilename(`${extraStem}.${extraExt === 'm3u8' ? 'mp4' : extraExt}`, extraExt === 'm3u8' ? 'mp4' : extraExt),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
      }
    }

    // Pass 2: Universal card scan (Search, Home, Channels, Categories, Related)
    const allAnchors = document.querySelectorAll?.('a[href]') || [];
    const groups = new Map();
    const imgLinkCountCache = new WeakMap();
    let scannedAnchors = 0;

    for (const a of allAnchors) {
      if (scannedAnchors++ > 1200) break;
      const rawHref = a.getAttribute?.('href') || a.href || '';
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:')) {
        continue;
      }
      if (typeof a.closest === 'function' && a.closest(SIDEBAR_AD_SELECTOR)) continue;
      const parsed = U.safeParseUrl(rawHref, currentUrl || 'https://localhost');
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) continue;

      const linkSiteInfo = Sites && typeof Sites.resolveSiteInfo === 'function'
        ? Sites.resolveSiteInfo(parsed.href)
        : { siteKey: 'site', engineSupport: '' };
      const sameSite = parsed.hostname === currentHost || linkSiteInfo.siteKey === pageSiteInfo.siteKey;
      const match = U.matchVideoPageUrl(parsed.href);
      if (!match && U.EXCLUDED_VIDEO_PATH_RE && U.EXCLUDED_VIDEO_PATH_RE.test(parsed.pathname || '/')) continue;
      if (!match && typeof a.closest === 'function' && a.closest(AUTHOR_WRAPPER_SELECTOR)) continue;
      if (!sameSite && !match) continue;
      const hasImgInside = Boolean(a.querySelector?.('img'));
      if (!match && !hasImgInside && !hasVideoDataAttribute(a) && !groups.has(`url:${U.normalizeUrlKey(`${parsed.origin}${parsed.pathname}${parsed.search}`)}`)) {
        continue;
      }

      const cardEl = findCardContainer(a, currentUrl, imgLinkCountCache);
      if (!cardEl) continue;
      if (SKIP_CONTAINER_RE.test(String(cardEl.className || ''))) continue;

      const key = match
        ? `${match.siteKey}:${match.videoId}`
        : `url:${U.normalizeUrlKey(`${parsed.origin}${parsed.pathname}${parsed.search}`)}`;

      let grp = groups.get(key);
      if (!grp) {
        grp = {
          key,
          canonicalUrl: match ? match.canonicalUrl : parsed.href.split('#')[0],
          videoId: match ? match.videoId : makeStableFallbackId(`${parsed.pathname}_${parsed.search}`),
          siteKey: match ? match.siteKey : linkSiteInfo.siteKey,
          urlConfidence: match ? match.confidence : 'none',
          isVideoPlatformHost: Boolean(linkSiteInfo.isVideoPlatform),
          anchors: [],
          cardEl,
        };
        groups.set(key, grp);
      }
      grp.anchors.push(a);
    }

    const confRank = { known: 2, generic: 1, none: 0 };
    const sortedGroups = [...groups.values()].sort(
      (a, b) => (confRank[b.urlConfidence] || 0) - (confRank[a.urlConfidence] || 0)
    );
    const usedCardElements = new Set();

    for (const grp of sortedGroups) {
      if (seenVideoKeys.has(grp.key)) continue;
      if (grp.cardEl && usedCardElements.has(grp.cardEl)) continue;
      if (grp.urlConfidence === 'none' && !grp.anchors.some((a) => Boolean(a.querySelector?.('img')))) continue;

      // Find best thumbnail image inside anchors first, then card container
      let thumbInfo = { url: '', width: 0, height: 0, alt: '' };
      let thumbImgEl = null;
      for (const a of grp.anchors) {
        const imgs = a.querySelectorAll?.('img') || [];
        for (const img of imgs) {
          const info = extractThumbFromImg(img, currentUrl);
          if (info.url) {
            thumbInfo = info;
            thumbImgEl = img;
            break;
          }
        }
        if (thumbInfo.url) break;
      }
      if (!thumbInfo.url && grp.cardEl) {
        const imgs = grp.cardEl.querySelectorAll?.('img') || [];
        for (const img of imgs) {
          const info = extractThumbFromImg(img, currentUrl);
          if (info.url) {
            thumbInfo = info;
            thumbImgEl = img;
            break;
          }
        }
      }
      if (!thumbInfo.url) continue;

      const durationMs = extractCardDurationMs(grp.cardEl) || extractCardDurationMs(grp.anchors[0]);
      const hasDataAttr =
        hasVideoDataAttribute(grp.cardEl) ||
        hasVideoDataAttribute(thumbImgEl) ||
        grp.anchors.some((a) => hasVideoDataAttribute(a));
      const maxHeight = U.parseQualityBadgeHeight(
        extractDomText(['.hd-thumbnail', '.video-hd-mark', '[class*="hd-mark"]', '[class*="hd-badge"]', '[class*="quality"]'], grp.cardEl)
      );

      if (grp.siteKey === 'reddit') {
        const hasRedditVideo = Boolean(grp.cardEl.querySelector?.('video, shreddit-player'));
        if (!hasRedditVideo && !hasDataAttr && durationMs <= 0) continue;
      }

      let score = 0;
      if (grp.urlConfidence === 'known') score += 4;
      else if (grp.urlConfidence === 'generic') score += 2;
      if (durationMs > 0) score += 3;
      if (hasDataAttr) score += 3;
      if (maxHeight > 0) score += 1;

      const accepted = grp.isVideoPlatformHost
        ? (grp.urlConfidence === 'known' || score >= 3)
        : (score >= 5);
      if (!accepted) continue;

      const rawTitle = extractCardTitle(grp.cardEl, grp.anchors, thumbInfo, grp.videoId);
      const author = extractDomText(
        [
          '.usernameWrap a',
          '.videoUploaderBlock a',
          '.metadata .name',
          '[class*="uploader"] a',
          '[class*="channel"] a',
          '[class*="author"] a',
          '[rel="author"]',
        ],
        grp.cardEl
      );

      seenVideoKeys.add(grp.key);
      seenThumbUrlKeys.add(U.normalizeUrlKey(thumbInfo.url));
      if (grp.cardEl) usedCardElements.add(grp.cardEl);
      cardElements.push(grp.cardEl);

      items.push(
        ...buildItemsForVideo(
          {
            canonicalUrl: grp.canonicalUrl,
            videoId: grp.videoId,
            siteKey: grp.siteKey,
            isPrimaryVideo: false,
            title: rawTitle,
            author,
            durationMs,
            maxHeight,
            thumbUrl: thumbInfo.url,
            thumbWidth: thumbInfo.width,
            thumbHeight: thumbInfo.height,
            source: 'universal-card',
          },
          getOrder
        )
      );
    }

    return {
      items,
      seenThumbUrlKeys,
      seenVideoKeys,
      hasPrimaryVideo,
      cardElements,
    };
  }

  root.IBaixadorUniversalVideoAdapter = {
    buildPresets,
    buildItemsForVideo,
    extractInlineAndAttrPlayerStreams,
    scanDom,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
