(function initGenericAdapter(root) {
  'use strict';

  const U = root.IBaixadorUtils;

  const AUXILIARY_HINT_RE = /\b(avatar|logo|icon|favicon|emoji|badge|sprite|thumb-sm|userpic|profile-pic|award|flair|achievement|trophy|medal|snoovatar|community-icon|subreddit-icon|author-avatar|comment-avatar|user-icon)\b/i;

  const AUXILIARY_ANCESTOR_SELECTOR = [
    'header',
    'footer',
    'nav',
    'aside',
    '[role="navigation"]',
    '[role="banner"]',
    '[role="complementary"]',
    '[id*="right-sidebar"]',
    '[class*="right-rail"]',
    '[data-testid*="right-sidebar"]',
    'pdp-right-rail',
    'shreddit-ad-post',
    'shreddit-comments-page-ad',
    '[data-promoted="true"]',
    '[class*="avatar"]',
    '[class*="award"]',
    '[class*="badge"]',
    '[class*="flair"]',
    '[class*="emoji"]',
    '[class*="logo"]',
    '[class*="user-icon"]',
    '[class*="author-icon"]',
    '[data-testid*="avatar"]',
    '[data-testid*="icon"]',
    '[data-testid*="award"]',
    'shreddit-comment-author-modifier',
    'faceplate-tracker[noun="avatar"]',
  ].join(', ');

  const AD_ANCESTOR_SELECTOR = 'shreddit-ad-post, shreddit-comments-page-ad, [data-promoted="true"]';

  function isLikelyAuxiliaryElement(el, w, h, rectW, rectH, url) {
    if (U.isAuxiliaryAssetUrl && U.isAuxiliaryAssetUrl(url)) return true;
    const ext = U.getExtensionFromUrlOrMime(url);
    if (ext === 'svg' || ext === 'ico') return true;

    if ((w > 0 || h > 0) && (Math.max(w, h) < 150 || (w > 0 && h > 0 && Math.min(w, h) < 64))) {
      return true;
    }

    const inAd = Boolean(typeof el.closest === 'function' && el.closest(AD_ANCESTOR_SELECTOR));
    if (inAd) return true;

    const inAuxAncestor = Boolean(typeof el.closest === 'function' && el.closest(AUXILIARY_ANCESTOR_SELECTOR));

    // Catch Retina comment/user avatars rendered tiny in CSS (e.g. 32x32 CSS with 256x256 backing PNG)
    if (rectW > 0 && rectH > 0 && Math.max(rectW, rectH) <= 72) {
      const aspect = w > 0 && h > 0 ? Math.max(w, h) / Math.min(w, h) : 1;
      if ((w <= 320 && h <= 320) || aspect <= 1.35 || inAuxAncestor) {
        return true;
      }
    }

    if (inAuxAncestor && (w === 0 || Math.max(w, h) < 320)) {
      return true;
    }

    const hintText = [
      el.className && typeof el.className === 'string' ? el.className : '',
      el.id || '',
      el.getAttribute?.('alt') || '',
      el.getAttribute?.('aria-label') || '',
      url || '',
    ].join(' ');
    if (AUXILIARY_HINT_RE.test(hintText) && (w === 0 || Math.max(w, h) < 320)) {
      return true;
    }
    return false;
  }

  function makeFilenameFromUrl(url, kind, extFallback) {
    const u = U.safeParseUrl(url);
    const ext = U.getExtensionFromUrlOrMime(url) || extFallback || (kind === 'video' ? 'mp4' : kind === 'gif' ? 'gif' : 'jpg');
    if (u) {
      const seg = u.pathname.split('/').filter(Boolean).pop() || '';
      if (seg) {
        return U.sanitizeFilename(seg, ext);
      }
    }
    return U.sanitizeFilename(`media_${Date.now()}.${ext}`, ext);
  }

  function scanDom(nextOrderFn) {
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);
    const site = (typeof location !== 'undefined' && location.hostname) ? location.hostname : 'page';
    const baseUrl = (typeof location !== 'undefined' && location.href) ? location.href : undefined;

    const UniAdapter = root.IBaixadorUniversalVideoAdapter;
    const uniResult = UniAdapter && typeof UniAdapter.scanDom === 'function'
      ? UniAdapter.scanDom(getOrder)
      : { items: [], seenThumbUrlKeys: new Set(), seenVideoKeys: new Set(), hasPrimaryVideo: false, cardElements: [] };

    if (Array.isArray(uniResult.items) && uniResult.items.length > 0) {
      items.push(...uniResult.items);
    }
    const uniSeenThumbs = uniResult.seenThumbUrlKeys || new Set();
    const uniHasPrimary = Boolean(uniResult.hasPrimaryVideo);
    const uniCardEls = Array.isArray(uniResult.cardElements) ? uniResult.cardElements : [];
    const uniVideoCount = uniResult.seenVideoKeys ? uniResult.seenVideoKeys.size : 0;

    // 1. <img> and <picture> (including open Shadow DOM)
    const imgs = U.querySelectorAllDeep ? U.querySelectorAllDeep(document, 'img') : document.querySelectorAll('img');
    for (const img of imgs) {
      let bestUrl = '';
      let variants = [];
      let bestWidth = 0;

      // Check <picture> <source> siblings first
      const picture = img.closest('picture');
      if (picture) {
        const sources = picture.querySelectorAll('source[srcset]');
        for (const s of sources) {
          const parsed = U.parseSrcsetBest(s.getAttribute('srcset'), baseUrl);
          if (parsed && parsed.width >= bestWidth) {
            bestUrl = parsed.url;
            bestWidth = parsed.width;
            variants = parsed.variants;
          }
        }
      }

      const srcset = img.getAttribute('srcset') || '';
      if (srcset) {
        const parsed = U.parseSrcsetBest(srcset, baseUrl);
        if (parsed && (!bestUrl || parsed.width >= bestWidth)) {
          bestUrl = parsed.url;
          bestWidth = parsed.width;
          variants = parsed.variants;
        }
      }

      const attrCandidates = [
        img.getAttribute('data-original'),
        img.getAttribute('data-full-src'),
        img.getAttribute('data-src'),
        img.getAttribute('data-image'),
        img.getAttribute('data-mediumthumb'),
        img.getAttribute('data-thumb_url'),
        img.getAttribute('data-thumb'),
        img.getAttribute('data-lazy-src'),
        img.currentSrc,
        img.getAttribute('src'),
      ];
      for (const cand of attrCandidates) {
        if (!cand) continue;
        const resolved = U.safeParseUrl(cand, baseUrl);
        if (resolved && !U.isIgnoredMediaUrl(resolved.href)) {
          if (!bestUrl) bestUrl = resolved.href;
          break;
        }
      }

      if (!bestUrl || U.isIgnoredMediaUrl(bestUrl)) continue;
      if (bestUrl.startsWith('blob:') && !img.currentSrc) continue;
      if (uniSeenThumbs.has(U.normalizeUrlKey(bestUrl))) continue;

      const natW = img.naturalWidth || 0;
      const natH = img.naturalHeight || 0;
      const rect = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
      const rectW = Math.round(rect.width) || 0;
      const rectH = Math.round(rect.height) || 0;
      const w = natW || rectW || bestWidth;
      const h = natH || rectH || 0;

      // Skip 1x1 / tiny UI icons and tracking pixels completely
      if ((natW > 0 && natW <= 24) || (natH > 0 && natH <= 24)) continue;
      if (rectW > 0 && rectW <= 20 && rectH > 0 && rectH <= 20) continue;

      const kind = U.classifyMediaUrl(bestUrl, { tagHint: 'img' }) || 'image';
      const ext = U.getExtensionFromUrlOrMime(bestUrl) || (kind === 'gif' ? 'gif' : 'jpg');
      const inUiChrome = Boolean(typeof img.closest === 'function' && img.closest('header, footer, nav, .avatar, .profile'));
      const isAuxiliary = kind === 'image' && (isLikelyAuxiliaryElement(img, w, h, rectW, rectH, bestUrl) || (uniVideoCount >= 3 && ((w > 0 && w < 180) || inUiChrome)));

      items.push({
        id: U.normalizeUrlKey(bestUrl),
        kind,
        url: bestUrl,
        previewUrl: img.currentSrc || bestUrl,
        posterUrl: '',
        hlsUrl: '',
        mimeType: '',
        ext,
        width: w,
        height: h,
        durationMs: 0,
        variants: variants.length ? variants : [{ url: bestUrl, label: U.formatDimensions(w, h) || 'Original', width: w, height: h }],
        source: 'dom',
        site,
        author: '',
        authorName: '',
        postId: '',
        postUrl: img.closest('a')?.href || baseUrl || '',
        caption: img.getAttribute('alt') || img.getAttribute('title') || '',
        filename: makeFilenameFromUrl(bestUrl, kind, ext),
        needsResolve: bestUrl.startsWith('blob:'),
        isAuxiliary,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    // 2. <video> and <source> (including open Shadow DOM like Reddit shreddit-player)
    const videos = U.querySelectorAllDeep ? U.querySelectorAllDeep(document, 'video') : document.querySelectorAll('video');
    for (const video of videos) {
      const inCardEl =
        (typeof video.closest === 'function' && Boolean(video.closest('[data-mediabook], [data-pvv], .pcVideoListItem, .videoblock, .videoBox, .thumb-block'))) ||
        uniCardEls.some((c) => typeof c.contains === 'function' && c.contains(video));
      if (inCardEl) continue;

      const posterRaw = video.getAttribute('poster') || '';
      const posterParsed = posterRaw ? U.safeParseUrl(posterRaw, baseUrl) : null;
      const posterUrl = posterParsed && !U.isIgnoredMediaUrl(posterParsed.href) ? posterParsed.href : '';

      const sourceEls = Array.from(video.querySelectorAll('source'));
      const candidateUrls = [];

      for (const s of sourceEls) {
        const sUrl = s.getAttribute('src') || s.src;
        const parsed = U.safeParseUrl(sUrl, baseUrl);
        if (parsed && !U.isIgnoredMediaUrl(parsed.href)) {
          candidateUrls.push({
            url: parsed.href,
            mimeType: s.getAttribute('type') || '',
            label: s.getAttribute('label') || s.getAttribute('title') || '',
          });
        }
      }

      const directSrc = video.currentSrc || video.getAttribute('src') || '';
      if (directSrc) {
        const parsed = U.safeParseUrl(directSrc, baseUrl);
        if (parsed && !U.isIgnoredMediaUrl(parsed.href)) {
          candidateUrls.unshift({ url: parsed.href, mimeType: '', label: '' });
        }
      }

      const nonBlob = candidateUrls.filter((c) => !c.url.startsWith('blob:'));
      const best = nonBlob[0] || candidateUrls[0] || null;
      if (!best && !posterUrl) continue;

      const isLoopingMutedVideo = Boolean(video.loop && video.muted && !video.controls);
      const primaryUrl = best ? best.url : posterUrl;
      const kind = U.classifyMediaUrl(primaryUrl, {
        tagHint: 'video',
        mimeType: best?.mimeType || '',
        isLoopingMutedVideo,
      }) || (isLoopingMutedVideo ? 'gif' : 'video');

      const w = video.videoWidth || Math.round(video.getBoundingClientRect().width) || 0;
      const h = video.videoHeight || Math.round(video.getBoundingClientRect().height) || 0;
      const durationMs = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : 0;
      const ext = U.getExtensionFromUrlOrMime(primaryUrl, best?.mimeType) || 'mp4';

      const Sites = root.IBaixadorSites;
      const pageUrl = baseUrl || '';
      const isStreamOrBlob = !best || primaryUrl.startsWith('blob:') || primaryUrl.includes('.m3u8');
      const canUseYtDlp =
        !uniHasPrimary &&
        kind === 'video' &&
        isStreamOrBlob &&
        Sites &&
        typeof Sites.isYtDlpSupportedSite === 'function' &&
        Sites.isYtDlpSupportedSite(pageUrl);

      if (uniHasPrimary && isStreamOrBlob) continue;

      if (canUseYtDlp) {
        const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '';
        const titleText =
          video.getAttribute('aria-label') ||
          video.getAttribute('title') ||
          document.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
          document.title ||
          site;
        const bestPoster = posterUrl || (ogImage && !U.isIgnoredMediaUrl(ogImage) ? ogImage : '');
        const cleanStem = U.sanitizeSegment(titleText, 56) || 'video';
        items.push({
          id: `ytdlp:page:${U.normalizeUrlKey(pageUrl)}`,
          kind: 'video',
          engine: 'yt-dlp',
          url: pageUrl,
          previewUrl: bestPoster,
          posterUrl: bestPoster,
          hlsUrl: primaryUrl.includes('.m3u8') ? primaryUrl : '',
          mimeType: 'video/mp4',
          ext: 'mp4',
          width: w,
          height: h,
          durationMs,
          variants: [
            { key: 'best', preset: 'best', url: pageUrl, engine: 'yt-dlp', height: h || 0, width: w || 0, audioOnly: false, ext: 'mp4', label: 'Melhor qualidade (MP4)' },
            { key: 'h1080', preset: 'h1080', url: pageUrl, engine: 'yt-dlp', height: 1080, width: 1920, audioOnly: false, ext: 'mp4', label: '1080p MP4' },
            { key: 'h720', preset: 'h720', url: pageUrl, engine: 'yt-dlp', height: 720, width: 1280, audioOnly: false, ext: 'mp4', label: '720p MP4' },
            { key: 'h480', preset: 'h480', url: pageUrl, engine: 'yt-dlp', height: 480, width: 854, audioOnly: false, ext: 'mp4', label: '480p MP4' },
            { key: 'audio-mp3', preset: 'audio-mp3', url: pageUrl, engine: 'yt-dlp', height: 0, width: 0, audioOnly: true, ext: 'mp3', label: 'Áudio MP3' },
          ],
          source: 'dom-ytdlp',
          site,
          author: '',
          authorName: '',
          postId: '',
          postUrl: pageUrl,
          caption: titleText,
          filename: U.sanitizeFilename(`${cleanStem}.mp4`, 'mp4'),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
        continue;
      }

      const variants = nonBlob.map((c) => ({
        url: c.url,
        label: c.label || U.formatDimensions(w, h) || ext.toUpperCase(),
        mimeType: c.mimeType,
        width: w,
        height: h,
      }));

      items.push({
        id: U.normalizeUrlKey(primaryUrl),
        kind,
        url: primaryUrl,
        previewUrl: posterUrl || (kind !== 'video' && !primaryUrl.startsWith('blob:') ? primaryUrl : ''),
        posterUrl,
        hlsUrl: primaryUrl.includes('.m3u8') ? primaryUrl : '',
        mimeType: best?.mimeType || '',
        ext,
        width: w,
        height: h,
        durationMs,
        variants,
        source: 'dom',
        site,
        author: '',
        authorName: '',
        postId: '',
        postUrl: video.closest('a')?.href || baseUrl || '',
        caption: video.getAttribute('aria-label') || video.getAttribute('title') || '',
        filename: makeFilenameFromUrl(primaryUrl, kind, ext),
        needsResolve: !best || primaryUrl.startsWith('blob:'),
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    // 2b. <audio> and <source> elements
    const ogPosterAudio = document.querySelector?.('meta[property="og:image"]')?.getAttribute('content') || '';
    const validOgAudioPoster = ogPosterAudio && !U.isIgnoredMediaUrl(ogPosterAudio) ? ogPosterAudio : '';
    const audios = U.querySelectorAllDeep ? U.querySelectorAllDeep(document, 'audio') : (document.querySelectorAll?.('audio') || []);
    for (const audio of audios) {
      const sourceEls = Array.from(audio.querySelectorAll?.('source') || []);
      const candidates = [];
      for (const s of sourceEls) {
        const sUrl = s.getAttribute?.('src') || s.src;
        const parsed = U.safeParseUrl(sUrl, baseUrl);
        if (parsed && !U.isIgnoredMediaUrl(parsed.href)) {
          candidates.push({ url: parsed.href, mimeType: s.getAttribute?.('type') || '' });
        }
      }
      const directSrc = audio.currentSrc || audio.getAttribute?.('src') || '';
      if (directSrc) {
        const parsed = U.safeParseUrl(directSrc, baseUrl);
        if (parsed && !U.isIgnoredMediaUrl(parsed.href)) {
          candidates.unshift({ url: parsed.href, mimeType: '' });
        }
      }
      const nonBlob = candidates.filter((c) => !c.url.startsWith('blob:'));
      const bestAudio = nonBlob[0] || null;
      if (!bestAudio) continue;

      const ext = U.getExtensionFromUrlOrMime(bestAudio.url, bestAudio.mimeType) || 'mp3';
      const durMs = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : 0;
      const audioTitle = audio.getAttribute?.('title') || audio.getAttribute?.('aria-label') || '';
      items.push({
        id: U.normalizeUrlKey(bestAudio.url),
        kind: 'audio',
        url: bestAudio.url,
        previewUrl: validOgAudioPoster,
        posterUrl: validOgAudioPoster,
        hlsUrl: '',
        mimeType: bestAudio.mimeType || (ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg'),
        ext,
        width: 0,
        height: 0,
        durationMs: durMs,
        variants: nonBlob.map((c) => ({
          url: c.url,
          label: (U.getExtensionFromUrlOrMime(c.url, c.mimeType) || ext).toUpperCase(),
          mimeType: c.mimeType || 'audio/mpeg',
        })),
        source: 'dom-audio',
        site,
        author: '',
        authorName: '',
        postId: '',
        postUrl: baseUrl || '',
        caption: audioTitle,
        filename: makeFilenameFromUrl(bestAudio.url, 'audio', ext),
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    // 3. Direct media links <a href="...">
    const links = document.querySelectorAll('a[href]');
    let linkCount = 0;
    for (const a of links) {
      if (linkCount > 400) break;
      linkCount++;
      const href = a.getAttribute('href') || '';
      if (!/\.(mp4|webm|mov|gif|mp3|m4a|wav|ogg|opus|flac|aac|jpe?g|png|webp|avif)(?:[?#]|$)/i.test(href)) continue;
      const parsed = U.safeParseUrl(href, baseUrl);
      if (!parsed || U.isIgnoredMediaUrl(parsed.href)) continue;
      const kind = U.classifyMediaUrl(parsed.href);
      if (!kind) continue;
      const ext = U.getExtensionFromUrlOrMime(parsed.href) || (kind === 'audio' ? 'mp3' : 'jpg');
      items.push({
        id: U.normalizeUrlKey(parsed.href),
        kind,
        url: parsed.href,
        previewUrl: (kind === 'video' || kind === 'audio') ? '' : parsed.href,
        posterUrl: '',
        hlsUrl: '',
        mimeType: '',
        ext,
        width: 0,
        height: 0,
        durationMs: 0,
        variants: [],
        source: 'dom-link',
        site,
        author: '',
        authorName: '',
        postId: '',
        postUrl: baseUrl || '',
        caption: (a.textContent || '').trim().slice(0, 120),
        filename: makeFilenameFromUrl(parsed.href, kind, ext),
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    // 4. Large CSS background-image elements (capped for speed)
    const bgCandidates = document.querySelectorAll('div, section, article, figure, a, span');
    let scannedBg = 0;
    for (const el of bgCandidates) {
      if (scannedBg >= 300) break;
      const styleBg = el.style?.backgroundImage;
      if (!styleBg || !styleBg.includes('url(')) continue;
      scannedBg++;
      const rect = el.getBoundingClientRect();
      if (rect.width < 150 || rect.height < 150) continue;
      const match = styleBg.match(/url\((['"]?)(.*?)\1\)/i);
      if (!match || !match[2]) continue;
      const parsed = U.safeParseUrl(match[2], baseUrl);
      if (!parsed || U.isIgnoredMediaUrl(parsed.href)) continue;
      const kind = U.classifyMediaUrl(parsed.href, { tagHint: 'img' }) || 'image';
      const ext = U.getExtensionFromUrlOrMime(parsed.href) || 'jpg';
      const bgAuxiliary = kind === 'image' && Boolean(U.isAuxiliaryAssetUrl && U.isAuxiliaryAssetUrl(parsed.href));
      items.push({
        id: U.normalizeUrlKey(parsed.href),
        kind,
        url: parsed.href,
        previewUrl: parsed.href,
        posterUrl: '',
        hlsUrl: '',
        mimeType: '',
        ext,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        durationMs: 0,
        variants: [],
        source: 'dom-css',
        site,
        author: '',
        authorName: '',
        postId: '',
        postUrl: baseUrl || '',
        caption: '',
        filename: makeFilenameFromUrl(parsed.href, kind, ext),
        needsResolve: false,
        isAuxiliary: bgAuxiliary,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    // 5. OpenGraph / Twitter meta tags
    const metas = document.querySelectorAll('meta[property="og:image"], meta[property="og:video"], meta[property="og:video:secure_url"], meta[name="twitter:image"]');
    for (const m of metas) {
      const content = m.getAttribute('content') || '';
      const parsed = U.safeParseUrl(content, baseUrl);
      if (!parsed || U.isIgnoredMediaUrl(parsed.href)) continue;
      if (uniSeenThumbs.has(U.normalizeUrlKey(parsed.href))) continue;
      const prop = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase();
      const isVideoMeta = prop.includes('video');
      const kind = U.classifyMediaUrl(parsed.href, { tagHint: isVideoMeta ? 'video' : 'img' }) || (isVideoMeta ? 'video' : 'image');
      const ext = U.getExtensionFromUrlOrMime(parsed.href) || (kind === 'video' ? 'mp4' : 'jpg');
      items.push({
        id: U.normalizeUrlKey(parsed.href),
        kind,
        url: parsed.href,
        previewUrl: parsed.href,
        posterUrl: '',
        hlsUrl: parsed.href.includes('.m3u8') ? parsed.href : '',
        mimeType: '',
        ext,
        width: 0,
        height: 0,
        durationMs: 0,
        variants: [],
        source: 'meta',
        site,
        author: '',
        authorName: '',
        postId: '',
        postUrl: baseUrl || '',
        caption: '',
        filename: makeFilenameFromUrl(parsed.href, kind, ext),
        needsResolve: false,
        isAuxiliary: !isVideoMeta,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    // 6. Performance resource entries for direct video/GIF streams (skip images to avoid 0x0 avatars/awards/UI assets)
    try {
      const entries = performance.getEntriesByType('resource');
      for (const entry of entries) {
        const url = entry.name;
        if (!url || U.isIgnoredMediaUrl(url)) continue;
        if (uniSeenThumbs.has(U.normalizeUrlKey(url))) continue;
        if (entry.initiatorType !== 'video' && entry.initiatorType !== 'xmlhttprequest' && entry.initiatorType !== 'fetch') {
          continue;
        }
        const kind = U.classifyMediaUrl(url);
        if (kind !== 'video' && kind !== 'gif') continue;
        const ext = U.getExtensionFromUrlOrMime(url) || (kind === 'gif' ? 'gif' : 'mp4');
        if (uniHasPrimary && (ext === 'm3u8' || url.includes('.m3u8'))) {
          const primaryVid = items.find((it) => it.isPrimaryVideo);
          if (primaryVid && !primaryVid.hlsUrl) primaryVid.hlsUrl = url;
          continue;
        }
        items.push({
          id: U.normalizeUrlKey(url),
          kind,
          url,
          previewUrl: kind === 'gif' ? url : '',
          posterUrl: '',
          hlsUrl: url.includes('.m3u8') ? url : '',
          mimeType: '',
          ext,
          width: 0,
          height: 0,
          durationMs: 0,
          variants: [],
          source: 'resource',
          site,
          author: '',
          authorName: '',
          postId: '',
          postUrl: baseUrl || '',
          caption: '',
          filename: makeFilenameFromUrl(url, kind, ext),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
      }
    } catch {
      // Ignore
    }

    return items;
  }

  root.IBaixadorGenericAdapter = {
    scanDom,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
