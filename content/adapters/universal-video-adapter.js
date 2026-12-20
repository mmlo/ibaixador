(function initUniversalVideoAdapter(root) {
  'use strict';

  const U = root.MediaVaultUtils;
  const Sites = root.MediaVaultSites;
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

  function buildPresets(canonicalUrl, maxHeight) {
    const hMax = Number(maxHeight) || 0;
    const variants = [];

    if (hMax > 0) {
      const heights = STANDARD_HEIGHTS.filter((h) => h <= hMax);
      const list = heights.length ? heights : [hMax];
      list.forEach((h, idx) => {
        const w = Math.round((h * 16) / 9);
        const prefix = h >= 2160 ? `${h}p 4K MP4` : h >= 1440 ? `${h}p 2K MP4` : `${h}p MP4`;
        variants.push({
          key: `h${h}`,
          preset: `h${h}`,
          url: canonicalUrl,
          engine: 'yt-dlp',
          height: h,
          width: w,
          audioOnly: false,
          ext: 'mp4',
          label: idx === 0 ? `${prefix} (Melhor)` : prefix,
        });
      });
    } else {
      variants.push(
        {
          key: 'best',
          preset: 'best',
          url: canonicalUrl,
          engine: 'yt-dlp',
          height: 0,
          width: 0,
          audioOnly: false,
          ext: 'mp4',
          label: 'Melhor qualidade (MP4)',
        },
        { key: 'h1080', preset: 'h1080', url: canonicalUrl, engine: 'yt-dlp', height: 1080, width: 1920, audioOnly: false, ext: 'mp4', label: '1080p MP4' },
        { key: 'h720', preset: 'h720', url: canonicalUrl, engine: 'yt-dlp', height: 720, width: 1280, audioOnly: false, ext: 'mp4', label: '720p MP4' },
        { key: 'h480', preset: 'h480', url: canonicalUrl, engine: 'yt-dlp', height: 480, width: 854, audioOnly: false, ext: 'mp4', label: '480p MP4' },
        { key: 'h360', preset: 'h360', url: canonicalUrl, engine: 'yt-dlp', height: 360, width: 640, audioOnly: false, ext: 'mp4', label: '360p MP4' }
      );
    }

    variants.push({
      key: 'audio-mp3',
      preset: 'audio-mp3',
      url: canonicalUrl,
      engine: 'yt-dlp',
      height: 0,
      width: 0,
      audioOnly: true,
      ext: 'mp3',
      label: 'Áudio MP3',
    });

    return variants;
  }

  function cleanTitle(rawTitle, siteName) {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    let cleaned = rawTitle.replace(/\s+/g, ' ').trim();
    if (siteName) {
      const escaped = siteName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
    const videoWidth = maxHeight > 0 ? Math.round((maxHeight * 16) / 9) : Number(raw.videoWidth) || 0;
    const thumbUrl = String(raw.thumbUrl || '');
    const thumbWidth = Number(raw.thumbWidth) || 0;
    const thumbHeight = Number(raw.thumbHeight) || 0;

    const safeTitle = U.sanitizeSegment(title, 56) || siteKey;
    const videoFilename = U.sanitizeFilename(`${safeTitle}_${videoId}.mp4`, 'mp4');
    const thumbExt = U.getExtensionFromUrlOrMime(thumbUrl) || 'jpg';
    const thumbFilename = U.sanitizeFilename(`${safeTitle}_${videoId}_thumb.${thumbExt}`, thumbExt);

    const videoItem = {
      id: `${siteKey}:video:${videoId}`,
      kind: 'video',
      engine: 'yt-dlp',
      isPrimaryVideo: Boolean(raw.isPrimaryVideo),
      url: canonicalUrl,
      previewUrl: thumbUrl,
      posterUrl: thumbUrl,
      hlsUrl: String(raw.hlsUrl || ''),
      mimeType: 'video/mp4',
      ext: 'mp4',
      width: videoWidth,
      height: maxHeight,
      durationMs,
      variants: buildPresets(canonicalUrl, maxHeight),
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

  function findJsonLdVideoObject() {
    const scripts = document.querySelectorAll?.('script[type="application/ld+json"]') || [];
    for (const sc of scripts) {
      const raw = (sc.textContent || '').trim();
      if (!raw || raw.length > 300000) continue;
      try {
        const parsed = JSON.parse(raw);
        const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
        let guard = 0;
        while (queue.length > 0 && guard++ < 40) {
          const node = queue.shift();
          if (!node || typeof node !== 'object') continue;
          const t = String(node['@type'] || '');
          if (t === 'VideoObject' || t.toLowerCase().includes('videoobject')) {
            return node;
          }
          if (Array.isArray(node['@graph'])) {
            queue.push(...node['@graph']);
          }
        }
      } catch {
        // Ignore invalid JSON-LD blocks
      }
    }
    return null;
  }

  function countDistinctImgLinks(el, baseUrl) {
    if (!el || typeof el.querySelectorAll !== 'function') return 0;
    const links = el.querySelectorAll('a[href]');
    const keys = new Set();
    for (const a of links) {
      if (!a.querySelector?.('img')) continue;
      const href = a.getAttribute?.('href') || a.href || '';
      const parsed = U.safeParseUrl(href, baseUrl);
      if (!parsed) continue;
      keys.add(U.normalizeUrlKey(parsed.href));
      if (keys.size > 1) return keys.size;
    }
    return keys.size;
  }

  function hasVideoDataAttribute(el) {
    if (!el || typeof el.getAttribute !== 'function') return false;
    for (const attr of VIDEO_DATA_ATTRS) {
      const val = el.getAttribute(attr);
      if (val !== null && val !== undefined && String(val).trim() !== '') return true;
    }
    return false;
  }

  function findCardContainer(anchor, baseUrl) {
    if (!anchor) return null;
    if (typeof anchor.closest === 'function') {
      const explicit = anchor.closest(CARD_SELECTOR);
      if (explicit && !SKIP_CONTAINER_RE.test(String(explicit.className || ''))) {
        if (countDistinctImgLinks(explicit, baseUrl) <= 1) {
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
      if (countDistinctImgLinks(cur, baseUrl) > 1) break;
      if (tag === 'li' || tag === 'article' || tag === 'figure' || tag === 'div') {
        best = cur;
        if (tag === 'li' || tag === 'article' || hasVideoDataAttribute(cur)) break;
      }
    }
    return best;
  }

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
      const ms = U.parseHumanDurationMs(el.textContent || el.getAttribute?.('datetime') || '');
      if (ms > 0) return ms;
    }

    const leaves = scope.querySelectorAll?.('var, span, div') || [];
    let checked = 0;
    for (const el of leaves) {
      if (checked++ >= 35) break;
      if (el.children && el.children.length > 0) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 28) continue;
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
    const ogVideo = (document.querySelector('meta[property="og:video"], meta[property="og:video:secure_url"], meta[property="og:video:url"]')?.getAttribute('content') || '').trim();
    const jsonLd = findJsonLdVideoObject();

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

    const videoSrc = primaryVideoEl ? (primaryVideoEl.currentSrc || primaryVideoEl.getAttribute?.('src') || '') : '';
    const isStreamOrBlob = Boolean(primaryVideoEl && (!videoSrc || videoSrc.startsWith('blob:') || videoSrc.includes('.m3u8') || videoSrc.includes('.mpd')));

    const isWatchPage =
      urlMatch?.confidence === 'known' ||
      /^video\b/i.test(ogType) ||
      Boolean(jsonLd) ||
      Boolean(ogVideo) ||
      Boolean(shredditPlayer) ||
      Boolean(primaryVideoEl && (isStreamOrBlob || pageSiteInfo.engineSupport === 'yt-dlp'));

    if (isWatchPage && currentUrl) {
      const watchSiteKey = urlMatch?.siteKey || pageSiteInfo.siteKey || 'site';
      let watchVideoId = urlMatch?.videoId || '';
      if (!watchVideoId && watchSiteKey === 'reddit') {
        const rdMatch = (U.safeParseUrl(currentUrl)?.pathname || '').match(/^\/r\/[^/]+\/comments\/([a-z0-9]+)/i);
        if (rdMatch) watchVideoId = rdMatch[1];
      }
      if (!watchVideoId) {
        watchVideoId = U.sanitizeSegment(U.normalizeUrlKey(currentUrl), 40);
      }
      const canonicalWatchUrl = urlMatch?.canonicalUrl || currentUrl.split('#')[0];
      const videoKey = `${watchSiteKey}:${watchVideoId}`;

      const ogTitle = (document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '').trim();
      const h1Title = extractDomText(['h1.title', 'h1', 'h2.page-title']);
      const rawTitle = h1Title || String(jsonLd?.name || '') || ogTitle || cleanTitle(document.title || '', pageSiteInfo.siteName);

      const authorFromJsonLd = typeof jsonLd?.author === 'string'
        ? jsonLd.author
        : String(jsonLd?.author?.name || '');
      const author =
        authorFromJsonLd.trim() ||
        extractDomText([
          '.usernameWrap a',
          '.videoUploaderBlock a',
          '.main-uploader a .name',
          '[class*="uploader"] a',
          '[class*="channel"] a',
          'meta[name="author"]',
        ]);

      const jsonLdDur = jsonLd?.duration ? U.parseHumanDurationMs(String(jsonLd.duration)) : 0;
      const ogDurSec = Number(
        document.querySelector('meta[property="og:duration"], meta[property="video:duration"]')?.getAttribute('content') || 0
      );
      const vidDurMs =
        primaryVideoEl && Number.isFinite(primaryVideoEl.duration) && primaryVideoEl.duration > 0
          ? Math.round(primaryVideoEl.duration * 1000)
          : 0;
      const durationMs = jsonLdDur || (ogDurSec > 0 ? Math.round(ogDurSec * 1000) : 0) || vidDurMs;

      const spPosterRaw = shredditPlayer?.getAttribute?.('poster') || '';
      const spPosterParsed = spPosterRaw ? U.safeParseUrl(spPosterRaw, currentUrl) : null;
      const ogImgRaw = (document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '').trim();
      const ogImgParsed = ogImgRaw ? U.safeParseUrl(ogImgRaw, currentUrl) : null;
      const jsonThumbRaw = Array.isArray(jsonLd?.thumbnailUrl) ? jsonLd.thumbnailUrl[0] : (jsonLd?.thumbnailUrl || '');
      const jsonThumbParsed = jsonThumbRaw ? U.safeParseUrl(String(jsonThumbRaw), currentUrl) : null;
      const vidPosterRaw = primaryVideoEl?.getAttribute?.('poster') || '';
      const vidPosterParsed = vidPosterRaw ? U.safeParseUrl(vidPosterRaw, currentUrl) : null;

      let thumbUrl = '';
      for (const cand of [spPosterParsed, ogImgParsed, jsonThumbParsed, vidPosterParsed]) {
        if (!cand || U.isIgnoredMediaUrl(cand.href)) continue;
        if (cand === ogImgParsed && U.isAuxiliaryAssetUrl && U.isAuxiliaryAssetUrl(cand.href) && (spPosterParsed || jsonThumbParsed || vidPosterParsed)) {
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

      const maxHeight =
        primaryVideoEl?.videoHeight ||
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
            title: rawTitle,
            author,
            durationMs,
            maxHeight,
            videoWidth: primaryVideoEl?.videoWidth || 0,
            thumbUrl,
            hlsUrl,
            source: 'universal-watch',
          },
          getOrder
        )
      );
    }

    // Pass 2: Universal card scan (Search, Home, Channels, Categories, Related)
    const allAnchors = document.querySelectorAll?.('a[href]') || [];
    const groups = new Map();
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

      const cardEl = findCardContainer(a, currentUrl);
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
          videoId: match ? match.videoId : U.sanitizeSegment(`${parsed.pathname}_${parsed.search}`, 40),
          siteKey: match ? match.siteKey : linkSiteInfo.siteKey,
          urlConfidence: match ? match.confidence : 'none',
          isYtDlpHost: linkSiteInfo.engineSupport === 'yt-dlp',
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

      const accepted = grp.isYtDlpHost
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

  root.MediaVaultUniversalVideoAdapter = {
    buildPresets,
    buildItemsForVideo,
    scanDom,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
