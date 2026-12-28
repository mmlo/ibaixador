(function initYouTubeAdapter(root) {
  'use strict';

  const U = root.IBaixadorUtils;
  const STANDARD_HEIGHTS = [2160, 1440, 1080, 720, 480, 360];
  const CARD_SELECTOR = [
    'ytd-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-grid-video-renderer',
    'ytd-compact-video-renderer',
    'ytd-playlist-video-renderer',
    'ytd-playlist-panel-video-renderer',
    'ytd-reel-item-renderer',
    'yt-lockup-view-model',
    'ytm-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model-v2',
  ].join(', ');

  function isYouTubeHost(hostname) {
    return U.isYouTubeHostname(hostname || (typeof location !== 'undefined' ? location.hostname : ''));
  }

  function cleanYouTubeTitle(rawTitle) {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    return rawTitle
      .replace(/^\(\d+\)\s+/, '')
      .replace(/\s+-\s+YouTube\s*$/i, '')
      .trim();
  }

  function parseDurationText(text) {
    if (!text || typeof text !== 'string') return 0;
    const trimmed = text.trim();
    if (!trimmed || !/^\d{1,2}(?::\d{2}){1,2}$/.test(trimmed)) return 0;
    const parts = trimmed.split(':').map((n) => parseInt(n, 10));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
    let totalSec = 0;
    if (parts.length === 2) {
      if (parts[1] >= 60) return 0;
      totalSec = parts[0] * 60 + parts[1];
    } else if (parts.length === 3) {
      if (parts[1] >= 60 || parts[2] >= 60) return 0;
      totalSec = parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return totalSec > 0 ? totalSec * 1000 : 0;
  }

  function buildCanonicalVideoUrl(videoId, isShorts = false) {
    if (!videoId) return typeof location !== 'undefined' ? location.href : '';
    if (isShorts) {
      return `https://www.youtube.com/shorts/${videoId}`;
    }
    return `https://www.youtube.com/watch?v=${videoId}`;
  }

  function formatPresetLabel(height, isBest) {
    const prefix = height >= 2160 ? `${height}p 4K MP4` : height >= 1440 ? `${height}p 2K MP4` : `${height}p MP4`;
    return isBest ? `${prefix} (Melhor)` : prefix;
  }

  function buildYtPresets(canonicalUrl, availableHeights, maxWidth, maxHeight) {
    const heightsInput = Array.isArray(availableHeights)
      ? [...new Set(availableHeights.map((n) => Number(n) || 0).filter((n) => n > 0))].sort((a, b) => b - a)
      : [];

    let chosen = STANDARD_HEIGHTS.filter((h) => heightsInput.includes(h));
    if (chosen.length === 0 && heightsInput.length > 0) {
      chosen = heightsInput.slice(0, 4);
    }

    const variants = [];
    if (chosen.length > 0) {
      chosen.forEach((h, idx) => {
        const w = maxHeight > 0 && maxWidth > 0 ? Math.round((maxWidth * h) / maxHeight) : Math.round((h * 16) / 9);
        variants.push({
          key: `h${h}`,
          preset: `h${h}`,
          url: canonicalUrl,
          engine: 'youtube-vod',
          detected: true,
          height: h,
          width: w,
          audioOnly: false,
          ext: 'mp4',
          label: formatPresetLabel(h, idx === 0),
        });
      });
      variants.push({
        key: 'audio-m4a',
        preset: 'audio-m4a',
        url: canonicalUrl,
        engine: 'youtube-vod',
        detected: true,
        height: 0,
        width: 0,
        audioOnly: true,
        ext: 'm4a',
        label: 'Áudio M4A',
      });
    } else {
      variants.push(
        { key: 'h1080', preset: 'h1080', url: canonicalUrl, engine: 'youtube-vod', height: 1080, width: 1920, audioOnly: false, ext: 'mp4', label: '1080p MP4 (Melhor)' },
        { key: 'h720', preset: 'h720', url: canonicalUrl, engine: 'youtube-vod', height: 720, width: 1280, audioOnly: false, ext: 'mp4', label: '720p MP4' },
        { key: 'h480', preset: 'h480', url: canonicalUrl, engine: 'youtube-vod', height: 480, width: 854, audioOnly: false, ext: 'mp4', label: '480p MP4' },
        { key: 'h360', preset: 'h360', url: canonicalUrl, engine: 'youtube-vod', height: 360, width: 640, audioOnly: false, ext: 'mp4', label: '360p MP4' },
        { key: 'audio-m4a', preset: 'audio-m4a', url: canonicalUrl, engine: 'youtube-vod', height: 0, width: 0, audioOnly: true, ext: 'm4a', label: 'Áudio M4A' }
      );
    }

    return variants;
  }

  function isValidVideoThumbUrl(urlString, videoId) {
    if (!urlString || typeof urlString !== 'string') return false;
    const trimmed = urlString.trim();
    if (!trimmed || trimmed.includes('/sb/')) return false;
    if (/\/img\/desktop\/yt_|\/yts\/img\//i.test(trimmed)) return false;
    const embeddedId = extractVideoIdFromThumbUrl(trimmed);
    if (embeddedId && videoId && embeddedId !== videoId) return false;
    return true;
  }

  function pickBestThumbUrl(rawThumbs, videoId) {
    if (Array.isArray(rawThumbs) && rawThumbs.length > 0) {
      const sorted = [...rawThumbs]
        .filter((t) => t && isValidVideoThumbUrl(String(t.url || ''), videoId))
        .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
      if (sorted[0]?.url) return String(sorted[0].url);
    }
    return videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : '';
  }

  function buildThumbVariants(videoId, thumbSrc, isShorts = false) {
    const rawList = [];
    if (thumbSrc) {
      rawList.push({
        url: thumbSrc,
        label: 'Original',
        width: isShorts ? 720 : 1280,
        height: isShorts ? 1280 : 720,
      });
    }
    if (videoId) {
      if (!isShorts) {
        rawList.push({
          url: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
          label: 'MaxRes JPG',
          width: 1280,
          height: 720,
        });
      }
      rawList.push(
        {
          url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          label: 'HQ JPG',
          width: 480,
          height: 360,
        }
      );
    }
    const seen = new Set();
    const out = [];
    for (const v of rawList) {
      if (!v.url || seen.has(v.url)) continue;
      seen.add(v.url);
      out.push(v);
    }
    return out;
  }

  function buildItemsFromPlayerData(raw, nextOrderFn) {
    if (!raw || !raw.videoId) return [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => 0);
    const videoId = String(raw.videoId);
    const isShorts = Boolean(raw.isShorts);
    const canonicalUrl = buildCanonicalVideoUrl(videoId, isShorts);
    const title = cleanYouTubeTitle(raw.title) || `YouTube_${videoId}`;
    const author = String(raw.author || '').trim();
    const durationMs = Number(raw.durationMs) || 0;
    const width = Number(raw.maxWidth) || 0;
    const height = Number(raw.maxHeight) || 0;
    const bestThumb = pickBestThumbUrl(raw.thumbnails, videoId);
    const previewThumb = isValidVideoThumbUrl(raw.thumbSrc, videoId) ? raw.thumbSrc : bestThumb;
    const isLiveStream = Boolean(raw.isLive || (raw.hlsManifestUrl && !durationMs));
    const variants = isLiveStream ? [] : buildYtPresets(canonicalUrl, raw.availableHeights, width, height);

    const safeTitle = U.sanitizeSegment(title, 56) || 'youtube';
    const videoFilename = U.sanitizeFilename(`${safeTitle}_${videoId}.mp4`, 'mp4');
    const thumbFilename = U.sanitizeFilename(`${safeTitle}_${videoId}_thumb.jpg`, 'jpg');

    const videoItem = {
      id: `yt:video:${videoId}`,
      kind: 'video',
      engine: isLiveStream ? 'mse' : 'youtube-vod',
      isPrimaryVideo: Boolean(raw.isPrimaryVideo),
      url: canonicalUrl,
      previewUrl: previewThumb,
      posterUrl: previewThumb,
      hlsUrl: '',
      isLiveStream,
      mimeType: 'video/mp4',
      ext: 'mp4',
      width,
      height,
      durationMs,
      variants,
      source: raw.source || 'youtube-player',
      site: 'youtube.com',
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
    if (previewThumb || bestThumb) {
      const thumbUrl = bestThumb || previewThumb;
      const thumbVariants = buildThumbVariants(videoId, previewThumb, isShorts);
      items.push({
        id: `yt:thumb:${videoId}`,
        kind: 'image',
        url: thumbUrl,
        previewUrl: previewThumb || thumbUrl,
        posterUrl: '',
        hlsUrl: '',
        mimeType: 'image/jpeg',
        ext: U.getExtensionFromUrlOrMime(thumbUrl) || 'jpg',
        width: raw.thumbnails?.[0]?.width || (isShorts ? 720 : 1280),
        height: raw.thumbnails?.[0]?.height || (isShorts ? 1280 : 720),
        durationMs: 0,
        variants: thumbVariants,
        source: 'youtube-thumb',
        site: 'youtube.com',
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
      const el = scope.querySelector(sel);
      const txt = (el?.textContent || el?.getAttribute?.('title') || el?.getAttribute?.('content') || '').trim();
      if (txt) return txt;
    }
    return '';
  }

  function extractVideoIdFromThumbUrl(urlString) {
    const m = String(urlString || '').match(/i\d*\.ytimg\.com\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})\//i);
    return m ? m[1] : '';
  }

  function isAvatarImgElement(img, src) {
    const s = src || '';
    if (s.includes('yt3.ggpht.com') || s.includes('yt3.googleusercontent.com')) return true;
    return Boolean(img.closest('#avatar, yt-img-shadow.ytd-channel-name, #channel-header'));
  }

  function pickCardThumbAndDims(card, fallbackAnchor, videoId) {
    const scope = card || fallbackAnchor;
    if (!scope) return { thumbSrc: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, width: 0, height: 0, alt: '' };
    const imgs = scope.querySelectorAll('img');
    let bestImg = null;
    let bestSrc = '';
    for (const img of imgs) {
      const src = img.currentSrc || img.getAttribute('src') || img.getAttribute('data-thumb') || '';
      if (!src || U.isIgnoredMediaUrl(src) || src.startsWith('data:') || src.startsWith('blob:')) continue;
      if (isAvatarImgElement(img, src)) continue;
      if (src.includes('ytimg.com')) {
        bestImg = img;
        bestSrc = src;
        break;
      }
      if (!bestSrc) {
        bestImg = img;
        bestSrc = src;
      }
    }

    if (!bestImg) {
      return { thumbSrc: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, width: 0, height: 0, alt: '' };
    }
    const rect = bestImg.getBoundingClientRect?.() || { width: 0, height: 0 };
    return {
      thumbSrc: bestSrc,
      width: bestImg.naturalWidth || Math.round(rect.width) || 0,
      height: bestImg.naturalHeight || Math.round(rect.height) || 0,
      alt: bestImg.getAttribute('alt') || bestImg.getAttribute('title') || '',
    };
  }

  function extractCardDurationMs(card) {
    if (!card) return 0;
    const overlay = card.querySelector(
      'ytd-thumbnail-overlay-time-status-renderer #text, ytd-thumbnail-overlay-time-status-renderer span, .yt-badge-shape__text, .badge-shape-wiz__text, badge-shape'
    );
    if (overlay) {
      const ms = parseDurationText(overlay.textContent || '');
      if (ms > 0) return ms;
    }
    const allBadges = card.querySelectorAll('span, div');
    let checked = 0;
    for (const el of allBadges) {
      if (checked++ >= 40) break;
      if (el.children && el.children.length > 0) continue;
      const ms = parseDurationText(el.textContent || '');
      if (ms > 0) return ms;
    }
    return 0;
  }

  function scanDom(nextOrderFn) {
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);
    const currentUrl = typeof location !== 'undefined' ? location.href : '';
    const activeVideoId = U.extractYouTubeVideoId(currentUrl);
    const seenVideoIds = new Set();

    // Pass 1: Primary active video on /watch, /shorts, or /live
    if (activeVideoId) {
      const isShorts = typeof location !== 'undefined' && location.pathname.startsWith('/shorts/');
      const flexyEl = !isShorts ? document.querySelector?.('ytd-watch-flexy') : null;
      const flexyVideoId = flexyEl?.getAttribute?.('video-id') || '';
      const watchDomMatchesActive = !flexyEl || !flexyVideoId || flexyVideoId === activeVideoId;

      if (isShorts || watchDomMatchesActive) {
        const rawTitle = isShorts
          ? extractDomText([
              'ytd-reel-video-renderer[is-active] h2.title',
              'ytd-reel-video-renderer[is-active] yt-shorts-video-title-view-model h2',
              '#shorts-container ytd-reel-video-renderer[is-active] h2',
              'meta[property="og:title"]',
            ]) || cleanYouTubeTitle(document.title || '')
          : extractDomText([
              'ytd-watch-metadata h1 yt-formatted-string',
              '#title h1 yt-formatted-string',
              'ytd-reel-video-renderer[is-active] h2.title',
              'meta[property="og:title"]',
            ]) || cleanYouTubeTitle(document.title || '');

        const author = isShorts
          ? extractDomText([
              'ytd-reel-video-renderer[is-active] ytd-channel-name a',
              'ytd-reel-video-renderer[is-active] #channel-name a',
              '#shorts-container ytd-reel-video-renderer[is-active] a[href^="/@"]',
            ])
          : extractDomText([
              'ytd-watch-metadata ytd-channel-name a',
              '#owner #channel-name a',
              'ytd-reel-video-renderer[is-active] ytd-channel-name a',
              'link[itemprop="name"]',
            ]);

        const playerVid = isShorts
          ? (document.querySelector('ytd-reel-video-renderer[is-active] video, #shorts-player video') ||
              document.querySelector('#movie_player video, ytd-player video'))
          : document.querySelector('#movie_player video, ytd-player video');
        const durationMs =
          playerVid && Number.isFinite(playerVid.duration) && playerVid.duration > 0
            ? Math.round(playerVid.duration * 1000)
            : 0;
        const w = playerVid?.videoWidth || 0;
        const h = playerVid?.videoHeight || 0;

        const rawOgThumb = document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '';
        const validOgThumb = isValidVideoThumbUrl(rawOgThumb, activeVideoId) ? rawOgThumb : '';
        const thumbs = [];
        if (validOgThumb) {
          thumbs.push({ url: validOgThumb, width: 1280, height: 720 });
        } else if (!isShorts) {
          thumbs.push({ url: `https://i.ytimg.com/vi/${activeVideoId}/maxresdefault.jpg`, width: 1280, height: 720 });
        }
        thumbs.push({ url: `https://i.ytimg.com/vi/${activeVideoId}/hqdefault.jpg`, width: 480, height: 360 });

        seenVideoIds.add(activeVideoId);
        items.push(
          ...buildItemsFromPlayerData(
            {
              videoId: activeVideoId,
              isPrimaryVideo: true,
              isShorts,
              title: rawTitle,
              author,
              durationMs,
              maxWidth: w,
              maxHeight: h,
              thumbnails: thumbs,
              thumbSrc: validOgThumb || `https://i.ytimg.com/vi/${activeVideoId}/hqdefault.jpg`,
              availableHeights: h > 0 ? [h] : [],
              source: 'youtube-dom',
            },
            getOrder
          )
        );
      }
    }

    // Pass 2: Every visible video/Shorts card on Home, Feed, Search, Channel, Subscriptions, and Watch Related
    const anchors = document.querySelectorAll('a[href*="/watch?v="], a[href*="/shorts/"], a[href*="/live/"]');
    for (const a of anchors) {
      const rawHref = a.getAttribute('href') || a.href || '';
      let absHref = rawHref;
      try {
        if (absHref && !absHref.startsWith('http')) {
          absHref = new URL(rawHref, currentUrl || 'https://www.youtube.com').href;
        }
      } catch {
        continue;
      }

      const videoId = U.extractYouTubeVideoId(absHref);
      if (!videoId || seenVideoIds.has(videoId)) continue;

      const card = a.closest(CARD_SELECTOR) || a.parentElement;
      if (!card) continue;

      const hasTitle = Boolean(
        extractDomText(
          [
            '#video-title',
            'a#video-title-link',
            '.yt-lockup-metadata-view-model__title',
            '.yt-lockup-metadata-view-model-wiz__title',
            '.shortsLockupViewModelHostMetadataTitle',
            'h3 a',
            'h3',
            'a[title]',
          ],
          card
        )
      );
      const hasThumbImg = Boolean(card.querySelector('img'));
      if (!hasTitle && !hasThumbImg && !(a.getAttribute('title') || '').trim()) continue;

      const isShorts = /\/shorts\//i.test(rawHref);
      const thumbInfo = pickCardThumbAndDims(card, a, videoId);
      const cardTitle =
        extractDomText(
          [
            '#video-title',
            'a#video-title-link',
            '.yt-lockup-metadata-view-model__title',
            '.yt-lockup-metadata-view-model-wiz__title',
            '.shortsLockupViewModelHostMetadataTitle',
            'h3 a',
            'h3',
            'a[title]',
          ],
          card
        ) ||
        (a.getAttribute('title') || '').trim() ||
        (a.getAttribute('aria-label') || '').trim() ||
        thumbInfo.alt;

      const author = extractDomText(
        [
          'ytd-channel-name a',
          '#channel-name a',
          '#channel-name yt-formatted-string',
          '.yt-content-metadata-view-model__metadata-row a',
          '.yt-content-metadata-view-model-wiz__metadata-row a',
          'a[href^="/@"]',
          'a[href^="/channel/"]',
        ],
        card
      );

      const durationMs = extractCardDurationMs(card);
      const thumbs = isShorts
        ? [{ url: thumbInfo.thumbSrc, width: thumbInfo.width || 720, height: thumbInfo.height || 1280 }]
        : [
            { url: thumbInfo.thumbSrc, width: thumbInfo.width || 480, height: thumbInfo.height || 360 },
            { url: `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`, width: 1280, height: 720 },
          ];

      seenVideoIds.add(videoId);
      items.push(
        ...buildItemsFromPlayerData(
          {
            videoId,
            isPrimaryVideo: false,
            isShorts,
            title: cardTitle,
            author,
            durationMs,
            maxWidth: thumbInfo.width,
            maxHeight: thumbInfo.height,
            thumbnails: thumbs,
            thumbSrc: thumbInfo.thumbSrc,
            availableHeights: [],
            source: 'youtube-card',
          },
          getOrder
        )
      );
    }

    // Pass 3: Remaining images (pairing any orphan video thumb with its video, marking avatars/banners auxiliary)
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      const src = img.currentSrc || img.getAttribute('src') || img.getAttribute('data-thumb') || '';
      if (!src || U.isIgnoredMediaUrl(src) || src.startsWith('data:') || src.startsWith('blob:')) continue;

      const rect = img.getBoundingClientRect();
      const natW = img.naturalWidth || Math.round(rect.width) || 0;
      const natH = img.naturalHeight || Math.round(rect.height) || 0;
      if ((natW > 0 && natW <= 24) || (natH > 0 && natH <= 24)) continue;

      const thumbVidId = extractVideoIdFromThumbUrl(src);
      if (thumbVidId) {
        if (seenVideoIds.has(thumbVidId)) continue;
        seenVideoIds.add(thumbVidId);
        const anchor = img.closest('a[href]');
        const isShorts = Boolean(anchor && /\/shorts\//i.test(anchor.getAttribute('href') || ''));
        items.push(
          ...buildItemsFromPlayerData(
            {
              videoId: thumbVidId,
              isPrimaryVideo: false,
              isShorts,
              title: img.getAttribute('alt') || img.getAttribute('title') || '',
              author: '',
              durationMs: 0,
              maxWidth: natW,
              maxHeight: natH,
              thumbnails: [
                { url: src, width: natW || 480, height: natH || 360 },
                { url: `https://i.ytimg.com/vi/${thumbVidId}/maxresdefault.jpg`, width: 1280, height: 720 },
              ],
              thumbSrc: src,
              availableHeights: [],
              source: 'youtube-thumb-pair',
            },
            getOrder
          )
        );
        continue;
      }

      const ext = U.getExtensionFromUrlOrMime(src) || 'jpg';
      const anchor = img.closest('a[href]');
      items.push({
        id: U.normalizeUrlKey(src),
        kind: 'image',
        url: src,
        previewUrl: src,
        posterUrl: '',
        hlsUrl: '',
        mimeType: '',
        ext,
        width: natW,
        height: natH,
        durationMs: 0,
        variants: [{ url: src, label: U.formatDimensions(natW, natH) || 'Original', width: natW, height: natH }],
        source: 'youtube-img',
        site: 'youtube.com',
        author: '',
        authorName: '',
        postId: '',
        postUrl: anchor?.href || currentUrl,
        caption: img.getAttribute('alt') || img.getAttribute('title') || '',
        filename: U.sanitizeFilename(`yt_img_${Date.now()}.${ext}`, ext),
        needsResolve: false,
        isAuxiliary: true,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    return items;
  }

  root.IBaixadorYouTubeAdapter = {
    isYouTubeHost,
    cleanYouTubeTitle,
    parseDurationText,
    buildYtPresets,
    buildItemsFromPlayerData,
    scanDom,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
