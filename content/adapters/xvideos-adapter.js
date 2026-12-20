(function initXVideosAdapter(root) {
  'use strict';

  const U = root.MediaVaultUtils;
  const STANDARD_HEIGHTS = [2160, 1440, 1080, 720, 480, 360];

  function isXVideosHost(hostname) {
    return U.isXVideosHostname(hostname || (typeof location !== 'undefined' ? location.hostname : ''));
  }

  function cleanXVideosTitle(rawTitle) {
    if (!rawTitle || typeof rawTitle !== 'string') return '';
    return rawTitle
      .replace(/\s*-\s*XVIDEOS\.[A-Z0-9.]+\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseDurationText(text) {
    if (!text || typeof text !== 'string') return 0;
    const trimmed = text.trim().toLowerCase();
    if (!trimmed) return 0;

    if (/^\d{1,2}(?::\d{2}){1,2}$/.test(trimmed)) {
      const parts = trimmed.split(':').map((n) => parseInt(n, 10));
      if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
      const totalSec = parts.length === 2
        ? parts[0] * 60 + parts[1]
        : parts[0] * 3600 + parts[1] * 60 + parts[2];
      return totalSec > 0 ? totalSec * 1000 : 0;
    }

    let totalSec = 0;
    let matched = false;
    const re = /(\d+)\s*(horas?|hrs?|h|minutos?|mins?|m|segundos?|segs?|secs?|s)\b/gi;
    let m;
    while ((m = re.exec(trimmed)) !== null) {
      const val = parseInt(m[1], 10);
      if (!Number.isFinite(val) || val < 0) continue;
      const unit = m[2].toLowerCase();
      matched = true;
      if (unit.startsWith('h')) {
        totalSec += val * 3600;
      } else if (unit.startsWith('m')) {
        totalSec += val * 60;
      } else if (unit.startsWith('s')) {
        totalSec += val;
      }
    }

    return matched && totalSec > 0 ? totalSec * 1000 : 0;
  }

  function parseHdMark(text) {
    if (!text || typeof text !== 'string') return 0;
    const t = text.trim().toUpperCase();
    if (!t) return 0;
    if (t.includes('4K') || t.includes('2160')) return 2160;
    if (t.includes('2K') || t.includes('1440')) return 1440;
    if (t.includes('1080')) return 1080;
    if (t.includes('720') || t === 'HD') return 720;
    if (t.includes('480')) return 480;
    if (t.includes('360')) return 360;
    return 0;
  }

  function buildXvPresets(canonicalUrl, maxHeight) {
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

  function extractThumbFromImg(img, baseUrl) {
    if (!img) return { url: '', width: 0, height: 0, alt: '' };
    const candidates = [
      img.getAttribute?.('data-src'),
      img.currentSrc,
      img.getAttribute?.('src'),
      img.getAttribute?.('data-sfwthumb'),
      img.getAttribute?.('data-src-avif'),
    ];
    let thumbUrl = '';
    for (const cand of candidates) {
      if (!cand || typeof cand !== 'string') continue;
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
    if (!raw || !raw.videoId || !raw.canonicalUrl) return [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => 0);
    const videoId = String(raw.videoId);
    const canonicalUrl = String(raw.canonicalUrl);
    const title = cleanXVideosTitle(raw.title) || `XVideos_${videoId}`;
    const author = String(raw.author || '').trim();
    const durationMs = Number(raw.durationMs) || 0;
    const maxHeight = Number(raw.maxHeight) || 0;
    const videoWidth = maxHeight > 0 ? Math.round((maxHeight * 16) / 9) : 0;
    const thumbUrl = String(raw.thumbUrl || '');
    const thumbWidth = Number(raw.thumbWidth) || 0;
    const thumbHeight = Number(raw.thumbHeight) || 0;

    const safeTitle = U.sanitizeSegment(title, 56) || 'xvideos';
    const videoFilename = U.sanitizeFilename(`${safeTitle}_${videoId}.mp4`, 'mp4');
    const thumbExt = U.getExtensionFromUrlOrMime(thumbUrl) || 'jpg';
    const thumbFilename = U.sanitizeFilename(`${safeTitle}_${videoId}_thumb.${thumbExt}`, thumbExt);

    const videoItem = {
      id: `xv:video:${videoId}`,
      kind: 'video',
      engine: 'yt-dlp',
      isPrimaryVideo: Boolean(raw.isPrimaryVideo),
      url: canonicalUrl,
      previewUrl: thumbUrl,
      posterUrl: thumbUrl,
      hlsUrl: '',
      mimeType: 'video/mp4',
      ext: 'mp4',
      width: videoWidth,
      height: maxHeight,
      durationMs,
      variants: buildXvPresets(canonicalUrl, maxHeight),
      source: raw.source || 'xvideos-card',
      site: 'xvideos.com',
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
        id: `xv:thumb:${videoId}`,
        kind: 'image',
        url: thumbUrl,
        previewUrl: thumbUrl,
        posterUrl: '',
        hlsUrl: '',
        mimeType: thumbExt === 'avif' ? 'image/avif' : 'image/jpeg',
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
        source: 'xvideos-thumb',
        site: 'xvideos.com',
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
      if (!el) continue;
      const txt = (el.getAttribute?.('content') || el.textContent || el.getAttribute?.('title') || '').trim();
      if (txt) return txt;
    }
    return '';
  }

  function extractCleanPageTitleText(el) {
    if (!el) return '';
    if (typeof el.cloneNode === 'function') {
      const clone = el.cloneNode(true);
      clone.querySelectorAll?.('.duration, .video-hd-mark')?.forEach((node) => node.remove());
      return (clone.textContent || '').replace(/\s+/g, ' ').trim();
    }
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function scanDom(nextOrderFn) {
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);
    const currentUrl = typeof location !== 'undefined' ? location.href : '';
    const activeVideoId = U.extractXVideosId(currentUrl);
    const seenVideoIds = new Set();
    const seenThumbUrls = new Set();

    // Pass 1: Active watch page video
    if (activeVideoId) {
      const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
      const h2Title = extractCleanPageTitleText(document.querySelector('h2.page-title'));
      const rawTitle = h2Title || ogTitle || cleanXVideosTitle(document.title || '');
      const author = extractDomText([
        '.main-uploader a .name',
        '.video-metadata .main-uploader .name',
        'a.uploader-tag .name',
      ]);

      const ogDurSec = Number(document.querySelector('meta[property="og:duration"]')?.getAttribute('content') || 0);
      const spanDurMs = parseDurationText(extractDomText(['h2.page-title .duration', '.duration']));
      const playerVid = document.querySelector('#html5video video, video');
      const vidDurMs =
        playerVid && Number.isFinite(playerVid.duration) && playerVid.duration > 0
          ? Math.round(playerVid.duration * 1000)
          : 0;
      const durationMs = ogDurSec > 0 ? Math.round(ogDurSec * 1000) : (spanDurMs || vidDurMs);

      const hdText = extractDomText(['h2.page-title .video-hd-mark', '.video-hd-mark']);
      const maxHeight = parseHdMark(hdText);

      const ogImageRaw = document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '';
      const ogParsed = ogImageRaw ? U.safeParseUrl(ogImageRaw, currentUrl) : null;
      const ogImage = ogParsed && !U.isIgnoredMediaUrl(ogParsed.href) ? ogParsed.href : '';
      const playerThumb = extractThumbFromImg(document.querySelector('#html5video img, .video-bg-pic img'), currentUrl);
      const thumbUrl = ogImage || playerThumb.url;

      seenVideoIds.add(activeVideoId);
      if (thumbUrl) seenThumbUrls.add(U.normalizeUrlKey(thumbUrl));

      items.push(
        ...buildItemsForVideo(
          {
            videoId: activeVideoId,
            canonicalUrl: currentUrl.split('#')[0],
            isPrimaryVideo: true,
            title: rawTitle,
            author,
            durationMs,
            maxHeight,
            thumbUrl,
            thumbWidth: playerThumb.width,
            thumbHeight: playerThumb.height,
            source: 'xvideos-watch',
          },
          getOrder
        )
      );
    }

    // Pass 2: All video .thumb-block cards (search, home, channels, categories, related)
    const blocks = document.querySelectorAll('.thumb-block');
    for (const block of blocks) {
      if (
        block.classList?.contains('thumb-block-profile') ||
        String(block.className || '').includes('thumb-block-profile')
      ) {
        continue;
      }

      let canonicalUrl = '';
      let videoId = '';
      const blockLinks = block.querySelectorAll('a[href]');
      for (const a of blockLinks) {
        const rawHref = a.getAttribute('href') || a.href || '';
        const parsed = U.safeParseUrl(rawHref, currentUrl || 'https://www.xvideos.com');
        if (!parsed) continue;
        const vidId = U.extractXVideosId(parsed.href);
        if (vidId) {
          videoId = vidId;
          canonicalUrl = parsed.href.split('#')[0];
          break;
        }
      }

      if (!videoId || seenVideoIds.has(videoId)) continue;

      const thumbImg = block.querySelector('.thumb img') || block.querySelector('img');
      const thumbInfo = extractThumbFromImg(thumbImg, currentUrl || 'https://www.xvideos.com');

      const titleAnchor = block.querySelector('p.title a');
      const rawTitle =
        titleAnchor?.getAttribute('title') ||
        extractCleanPageTitleText(titleAnchor) ||
        thumbInfo.alt ||
        `XVideos_${videoId}`;

      const author = extractDomText(['.metadata .name', '.name'], block);
      const durText = extractDomText(['.metadata .duration', '.duration'], block);
      const durationMs = parseDurationText(durText);
      const maxHeight = parseHdMark(extractDomText(['.video-hd-mark'], block));

      seenVideoIds.add(videoId);
      if (thumbInfo.url) seenThumbUrls.add(U.normalizeUrlKey(thumbInfo.url));

      items.push(
        ...buildItemsForVideo(
          {
            videoId,
            canonicalUrl,
            isPrimaryVideo: false,
            title: rawTitle,
            author,
            durationMs,
            maxHeight,
            thumbUrl: thumbInfo.url,
            thumbWidth: thumbInfo.width,
            thumbHeight: thumbInfo.height,
            source: 'xvideos-card',
          },
          getOrder
        )
      );
    }

    // Fallback pass for video anchors outside .thumb-block
    const videoAnchors = document.querySelectorAll('a[href*="/video"]');
    for (const a of videoAnchors) {
      const rawHref = a.getAttribute('href') || a.href || '';
      const parsed = U.safeParseUrl(rawHref, currentUrl || 'https://www.xvideos.com');
      if (!parsed) continue;
      const vidId = U.extractXVideosId(parsed.href);
      if (!vidId || seenVideoIds.has(vidId)) continue;

      const img = a.querySelector?.('img') || a.closest?.('.thumb-block')?.querySelector('img') || null;
      const thumbInfo = extractThumbFromImg(img, currentUrl || 'https://www.xvideos.com');
      const attrTitle = (a.getAttribute('title') || '').trim();
      if (!thumbInfo.url && !attrTitle) continue;

      seenVideoIds.add(vidId);
      if (thumbInfo.url) seenThumbUrls.add(U.normalizeUrlKey(thumbInfo.url));

      items.push(
        ...buildItemsForVideo(
          {
            videoId: vidId,
            canonicalUrl: parsed.href.split('#')[0],
            isPrimaryVideo: false,
            title: attrTitle || thumbInfo.alt || (a.textContent || '').trim(),
            author: '',
            durationMs: 0,
            maxHeight: 0,
            thumbUrl: thumbInfo.url,
            thumbWidth: thumbInfo.width,
            thumbHeight: thumbInfo.height,
            source: 'xvideos-link',
          },
          getOrder
        )
      );
    }

    // Pass 3: Remaining page images (e.g. profile avatars/banners marked auxiliary)
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      const thumbInfo = extractThumbFromImg(img, currentUrl || 'https://www.xvideos.com');
      if (!thumbInfo.url) continue;
      const key = U.normalizeUrlKey(thumbInfo.url);
      if (seenThumbUrls.has(key)) continue;
      if ((thumbInfo.width > 0 && thumbInfo.width <= 24) || (thumbInfo.height > 0 && thumbInfo.height <= 24)) {
        continue;
      }
      seenThumbUrls.add(key);
      const ext = U.getExtensionFromUrlOrMime(thumbInfo.url) || 'jpg';
      const anchor = img.closest?.('a[href]');
      items.push({
        id: key,
        kind: 'image',
        url: thumbInfo.url,
        previewUrl: thumbInfo.url,
        posterUrl: '',
        hlsUrl: '',
        mimeType: '',
        ext,
        width: thumbInfo.width,
        height: thumbInfo.height,
        durationMs: 0,
        variants: [{
          url: thumbInfo.url,
          label: U.formatDimensions(thumbInfo.width, thumbInfo.height) || 'Original',
          width: thumbInfo.width,
          height: thumbInfo.height,
        }],
        source: 'xvideos-img',
        site: 'xvideos.com',
        author: '',
        authorName: '',
        postId: '',
        postUrl: anchor?.href || currentUrl,
        caption: thumbInfo.alt,
        filename: U.sanitizeFilename(`xv_img_${Date.now()}.${ext}`, ext),
        needsResolve: false,
        isAuxiliary: true,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    return items;
  }

  root.MediaVaultXVideosAdapter = {
    isXVideosHost,
    cleanXVideosTitle,
    parseDurationText,
    parseHdMark,
    buildXvPresets,
    buildItemsForVideo,
    scanDom,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
