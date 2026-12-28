(function initGenericAdapter(root) {
  'use strict';

  const U = root.IBaixadorUtils;

  const AUXILIARY_HINT_RE = /\b(avatar|logo|icon|favicon|emoji|badge|sprite|thumb-sm|userpic|profile-pic|award|flair|achievement|trophy|medal|snoovatar|community-icon|subreddit-icon|author-avatar|comment-avatar|user-icon|asacp|safe-labeling|safelabeling|rta-label|dmca)\b/i;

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

    if (inAuxAncestor && rectW > 0 && rectH > 0 && Math.max(rectW, rectH) <= 140 && Math.min(rectW, rectH) <= 64) {
      return true;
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

  function isOpaqueAudioPath(url) {
    if (!url || typeof url !== 'string') return true;
    if (url.startsWith('blob:') || url.startsWith('data:')) return true;
    const u = U.safeParseUrl(url);
    if (!u) return true;
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    if (!seg) return true;
    const dotIdx = seg.lastIndexOf('.');
    if (dotIdx <= 0) return true;
    const stem = seg.slice(0, dotIdx);
    if (/^[0-9a-f]{24,}$/i.test(stem)) return true;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stem)) return true;
    return false;
  }

  function cleanSiteSuffixFromTitle(rawTitle, site) {
    const t = String(rawTitle || '').trim();
    if (!t) return '';
    const hostParts = String(site || '').toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
    const brand = hostParts.length >= 2 ? hostParts[0] : '';
    const sepMatch = t.match(/^(.+?)\s+(?:[-–—|•·])\s+([^|–—-]+)$/);
    if (sepMatch) {
      const head = sepMatch[1].trim();
      const tail = sepMatch[2].trim().toLowerCase();
      if (head.length >= 3 && brand && tail.includes(brand)) {
        return head;
      }
    }
    return t;
  }

  function extractAudioContextMeta(audioEl, url, mimeType, baseUrl, site, fallbackOgPoster = '') {
    const ext = U.getExtensionFromUrlOrMime(url, mimeType) || 'mp3';
    const hostLow = String(site || '').toLowerCase().replace(/^www\./, '');
    const siteStem = hostLow.split('.')[0] || '';
    const allAudios = (() => {
      try {
        return U.querySelectorAllDeep ? U.querySelectorAllDeep(document, 'audio') : Array.from(document.querySelectorAll?.('audio') || []);
      } catch {
        return [];
      }
    })();
    const allowMediaSession = Boolean(
      typeof navigator !== 'undefined' &&
      navigator?.mediaSession?.metadata &&
      (allAudios.length <= 1 || (audioEl && !audioEl.paused && !audioEl.ended))
    );
    const msMeta = allowMediaSession ? navigator.mediaSession.metadata : null;

    // Climb up to 3 ancestors around audioEl to locate a local player container
    const playerContainers = [];
    if (audioEl && typeof audioEl === 'object') {
      let cur = audioEl.parentElement || audioEl.parentNode || null;
      let steps = 0;
      while (cur && steps < 3) {
        const tag = String(cur.tagName || '').toUpperCase();
        if (tag === 'BODY' || tag === 'MAIN' || tag === 'HTML') break;
        const txtLen = String(cur.textContent || '').length;
        if (txtLen > 2000) break;
        playerContainers.push(cur);
        cur = cur.parentElement || cur.parentNode || null;
        steps++;
      }
    }

    let title = String(
      audioEl?.getAttribute?.('title') ||
      audioEl?.getAttribute?.('aria-label') ||
      ''
    ).trim();

    if (!title && playerContainers.length > 0) {
      for (const box of playerContainers) {
        const heading = box.querySelector?.('h1, h2, h3, [role="heading"]');
        const ht = String(heading?.textContent || '').trim();
        if (ht.length >= 2 && ht.length <= 120) {
          title = ht;
          break;
        }
      }
    }

    if (!title && msMeta?.title) {
      const mt = String(msMeta.title).trim();
      if (mt.length >= 2 && mt.length <= 160) title = mt;
    }

    if (!title) {
      const h1Text = String(document.querySelector?.('h1')?.textContent || '').trim();
      if (h1Text.length >= 2 && h1Text.length <= 120 && h1Text.toLowerCase() !== hostLow && h1Text.toLowerCase() !== siteStem) {
        title = h1Text;
      }
    }

    if (!title) {
      const ogTitle = String(document.querySelector?.('meta[property="og:title"]')?.getAttribute?.('content') || '').trim();
      const rawDocTitle = ogTitle || String(document.title || '').trim();
      const cleaned = cleanSiteSuffixFromTitle(rawDocTitle, site);
      if (cleaned && cleaned.toLowerCase() !== hostLow && cleaned.toLowerCase() !== siteStem) {
        title = cleaned.slice(0, 140);
      }
    }

    const author = allowMediaSession && msMeta?.artist ? String(msMeta.artist).trim().slice(0, 80) : '';

    let posterUrl = '';
    if (allowMediaSession && Array.isArray(msMeta?.artwork) && msMeta.artwork.length > 0) {
      let bestArea = -1;
      for (const art of msMeta.artwork) {
        const rawSrc = art?.src || '';
        const parsed = rawSrc ? U.safeParseUrl(rawSrc, baseUrl) : null;
        if (!parsed || !U.isSafeHttpUrl(parsed.href) || U.isIgnoredMediaUrl(parsed.href)) continue;
        const sizesStr = String(art.sizes || '');
        const sm = sizesStr.match(/(\d+)\s*x\s*(\d+)/i);
        const area = sm ? (parseInt(sm[1], 10) * parseInt(sm[2], 10)) : 0;
        if (area >= bestArea) {
          bestArea = area;
          posterUrl = parsed.href;
        }
      }
    }

    if (!posterUrl && playerContainers.length > 0) {
      for (const box of playerContainers) {
        const imgs = Array.from(box.querySelectorAll?.('img') || []);
        for (const img of imgs) {
          const rawImg = img.currentSrc || img.getAttribute?.('src') || '';
          if (!rawImg || rawImg.startsWith('blob:') || rawImg.startsWith('data:')) continue;
          const parsed = U.safeParseUrl(rawImg, baseUrl);
          if (!parsed || !U.isSafeHttpUrl(parsed.href) || U.isIgnoredMediaUrl(parsed.href)) continue;
          const imgExt = U.getExtensionFromUrlOrMime(parsed.href);
          if (imgExt === 'svg' || imgExt === 'ico') continue;
          const nw = Number(img.naturalWidth) || 0;
          const w = Number(img.width) || 0;
          const rectW = Math.round(img.getBoundingClientRect?.().width || 0);
          if (nw > 0 && nw < 80) continue;
          if (nw === 0 && w > 0 && w < 80) continue;
          if (nw === 0 && w === 0 && rectW > 0 && rectW < 80) continue;
          if (U.isAuxiliaryAssetUrl && U.isAuxiliaryAssetUrl(parsed.href)) continue;
          posterUrl = parsed.href;
          break;
        }
        if (posterUrl) break;
      }
    }

    if (!posterUrl && fallbackOgPoster) {
      posterUrl = fallbackOgPoster;
    }

    const opaque = isOpaqueAudioPath(url);
    const filename = opaque
      ? U.sanitizeFilename(`${U.sanitizeSegment(title, 64) || `audio_${Date.now()}`}.${ext}`, ext)
      : makeFilenameFromUrl(url, 'audio', ext);

    return {
      caption: title,
      author,
      posterUrl,
      filename,
      ext,
    };
  }

  function scanDom(nextOrderFn, options = {}) {
    const skipImages = Boolean(options?.skipImages);
    const skipPerformance = Boolean(options?.skipPerformance);
    const skipUniversal = Boolean(options?.skipUniversal);
    const skipMse = Boolean(options?.skipMse);
    const mseBlobUrls = options?.mseBlobUrls instanceof Set ? options.mseBlobUrls : null;
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);
    const site = (typeof location !== 'undefined' && location.hostname) ? location.hostname : 'page';
    const baseUrl = (typeof location !== 'undefined' && location.href) ? location.href : undefined;

    const UniAdapter = root.IBaixadorUniversalVideoAdapter;
    const uniResult = !skipUniversal && UniAdapter && typeof UniAdapter.scanDom === 'function'
      ? UniAdapter.scanDom(getOrder)
      : { items: [], seenThumbUrlKeys: new Set(), seenVideoKeys: new Set(), hasPrimaryVideo: false, cardElements: [] };

    if (Array.isArray(uniResult.items) && uniResult.items.length > 0) {
      items.push(...uniResult.items);
    }
    const uniSeenThumbs = uniResult.seenThumbUrlKeys || new Set();
    const uniHasPrimary = Boolean(uniResult.hasPrimaryVideo);
    const uniCardEls = Array.isArray(uniResult.cardElements) ? uniResult.cardElements : [];
    const uniVideoCount = uniResult.seenVideoKeys ? uniResult.seenVideoKeys.size : 0;

    // Canonical URL-key index to deduplicate items already emitted by UniversalVideoAdapter or earlier passes
    const claimedByUrlKey = new Map();
    const registerClaimedItem = (it) => {
      if (!it || typeof it !== 'object') return;
      const urls = [it.url, it.hlsUrl];
      if (Array.isArray(it.variants)) {
        for (const v of it.variants) {
          if (v?.url) urls.push(v.url);
        }
      }
      for (const u of urls) {
        if (!u || typeof u !== 'string' || u.startsWith('blob:') || u.startsWith('data:')) continue;
        const k = U.normalizeUrlKey(u);
        if (k && !claimedByUrlKey.has(k)) claimedByUrlKey.set(k, it);
      }
    };
    for (const it of items) registerClaimedItem(it);

    const findClaimedItem = (urls) => {
      for (const u of urls) {
        if (!u || typeof u !== 'string' || u.startsWith('blob:') || u.startsWith('data:')) continue;
        const k = U.normalizeUrlKey(u);
        if (k && claimedByUrlKey.has(k)) return claimedByUrlKey.get(k);
      }
      return null;
    };

    const mergeIntoClaimed = (existing, patch) => {
      if (!existing || !patch) return;
      if ((!existing.width || !existing.height) && patch.width > 0 && patch.height > 0) {
        existing.width = patch.width;
        existing.height = patch.height;
      }
      if (!existing.durationMs && patch.durationMs > 0) {
        existing.durationMs = patch.durationMs;
      }
      if (!existing.posterUrl && patch.posterUrl) {
        existing.posterUrl = patch.posterUrl;
        if (!existing.previewUrl) existing.previewUrl = patch.posterUrl;
      }
      if (!existing.hlsUrl && patch.hlsUrl) {
        existing.hlsUrl = patch.hlsUrl;
      }
    };

    // 1. <img> and <picture> (including open Shadow DOM)
    const imgs = skipImages
      ? []
      : (U.querySelectorAllDeep ? U.querySelectorAllDeep(document, 'img') : document.querySelectorAll('img'));
    for (const img of imgs) {
      let bestUrl = '';
      let variants = [];
      let bestScore = 0;
      let bestWidth = 0;

      // Check <picture> <source> siblings first
      const picture = img.closest('picture');
      if (picture) {
        const sources = picture.querySelectorAll('source[srcset]');
        for (const s of sources) {
          const parsed = U.parseSrcsetBest(s.getAttribute('srcset'), baseUrl);
          const parsedScore = parsed ? (parsed.score || parsed.width || 0) : 0;
          if (parsed && (!bestUrl || parsedScore > bestScore)) {
            bestUrl = parsed.url;
            bestScore = parsedScore;
            bestWidth = parsed.width || 0;
            variants = parsed.variants;
          }
        }
      }

      const srcset = img.getAttribute('srcset') || '';
      if (srcset) {
        const parsed = U.parseSrcsetBest(srcset, baseUrl);
        const parsedScore = parsed ? (parsed.score || parsed.width || 0) : 0;
        if (parsed && (!bestUrl || parsedScore > bestScore)) {
          bestUrl = parsed.url;
          bestScore = parsedScore;
          bestWidth = parsed.width || 0;
          variants = parsed.variants;
        }
      }

      const lazyAttrCandidates = [
        img.getAttribute('data-original'),
        img.getAttribute('data-full-src'),
        img.getAttribute('data-src'),
        img.getAttribute('data-image'),
        img.getAttribute('data-mediumthumb'),
        img.getAttribute('data-thumb_url'),
        img.getAttribute('data-thumb'),
        img.getAttribute('data-lazy-src'),
      ];
      let fromLazyAttr = false;
      for (const cand of lazyAttrCandidates) {
        if (!cand) continue;
        const resolved = U.safeParseUrl(cand, baseUrl);
        if (resolved && !U.isIgnoredMediaUrl(resolved.href)) {
          if (!bestUrl) {
            bestUrl = resolved.href;
            fromLazyAttr = true;
          }
          break;
        }
      }
      if (!bestUrl) {
        for (const cand of [img.currentSrc, img.getAttribute('src')]) {
          if (!cand) continue;
          const resolved = U.safeParseUrl(cand, baseUrl);
          if (resolved && !U.isIgnoredMediaUrl(resolved.href)) {
            bestUrl = resolved.href;
            break;
          }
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

      // Skip 1x1 / tiny UI icons and tracking pixels completely (unless real URL came from a lazy data-* attr)
      if (!fromLazyAttr && ((natW > 0 && natW <= 24) || (natH > 0 && natH <= 24))) continue;
      if (!fromLazyAttr && rectW > 0 && rectW <= 20 && rectH > 0 && rectH <= 20) continue;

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
      const hasLiveOrStreamObject =
        Boolean(video.srcObject) ||
        (video.readyState >= 1 && (video.videoWidth > 0 || !video.paused));
      if (!best && !posterUrl && !hasLiveOrStreamObject) continue;

      const isLoopingMutedVideo = Boolean(video.loop && video.muted && !video.controls);
      const primaryUrl = best ? best.url : posterUrl;
      const kind = (primaryUrl
        ? U.classifyMediaUrl(primaryUrl, {
            tagHint: 'video',
            mimeType: best?.mimeType || '',
            isLoopingMutedVideo,
          })
        : null) || (isLoopingMutedVideo ? 'gif' : 'video');

      const w = video.videoWidth || Math.round(video.getBoundingClientRect().width) || 0;
      const h = video.videoHeight || Math.round(video.getBoundingClientRect().height) || 0;
      const durationMs = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : 0;
      const isLiveDomVideo = video.duration === Infinity || Boolean(video.srcObject && !durationMs);
      const ext = U.getExtensionFromUrlOrMime(primaryUrl, best?.mimeType) || 'mp4';

      const pageUrl = baseUrl || '';
      const isStreamOrBlob = !best || primaryUrl.startsWith('blob:') || primaryUrl.includes('.m3u8');
      const isMseCandidate =
        !skipMse &&
        !uniHasPrimary &&
        kind === 'video' &&
        isStreamOrBlob &&
        !primaryUrl.includes('.m3u8') &&
        (primaryUrl.startsWith('blob:') ||
          (!best && hasLiveOrStreamObject) ||
          video.readyState >= 1);

      if (uniHasPrimary && isStreamOrBlob) continue;

      if (isMseCandidate) {
        const ogImageRaw = document.querySelector('meta[property="og:image"]')?.getAttribute('content') || '';
        const ogImageParsed = ogImageRaw ? U.safeParseUrl(ogImageRaw, baseUrl) : null;
        const ogImage = ogImageParsed && !U.isIgnoredMediaUrl(ogImageParsed.href) ? ogImageParsed.href : '';
        const titleText =
          video.getAttribute('aria-label') ||
          video.getAttribute('title') ||
          document.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
          document.title ||
          site;
        const bestPoster = posterUrl || ogImage;
        const cleanStem = U.sanitizeSegment(titleText, 56) || 'video';
        items.push({
          id: `mse:page:${U.normalizeUrlKey(pageUrl)}`,
          kind: 'video',
          engine: 'mse',
          isPrimaryVideo: true,
          isLiveStream: Boolean(isLiveDomVideo),
          url: pageUrl,
          previewUrl: bestPoster,
          posterUrl: bestPoster,
          hlsUrl: '',
          mimeType: 'video/mp4',
          ext: 'mp4',
          width: w,
          height: h,
          durationMs,
          variants: [],
          source: 'dom-mse',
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

      const claimedVideo = findClaimedItem([primaryUrl, ...nonBlob.map((c) => c.url)]);
      if (claimedVideo) {
        mergeIntoClaimed(claimedVideo, {
          width: w,
          height: h,
          durationMs,
          posterUrl,
          hlsUrl: primaryUrl.includes('.m3u8') ? primaryUrl : '',
        });
        continue;
      }

      const isMainDirectVideo =
        !uniHasPrimary &&
        kind === 'video' &&
        !items.some((it) => it.isPrimaryVideo) &&
        (video.controls || !video.muted || w >= 320 || videos.length === 1);

      const newVideoItem = {
        id: U.normalizeUrlKey(primaryUrl),
        kind,
        isPrimaryVideo: Boolean(isMainDirectVideo),
        isLiveStream: Boolean(isLiveDomVideo),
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
      };
      items.push(newVideoItem);
      registerClaimedItem(newVideoItem);
    }

    // 2c. Embedded <iframe> players (YouTube embeds and direct media iframe sources)
    try {
      const iframes = U.querySelectorAllDeep
        ? U.querySelectorAllDeep(document, 'iframe[src], iframe[data-src], iframe[data-lazy-src]')
        : document.querySelectorAll('iframe[src], iframe[data-src], iframe[data-lazy-src]');
      const seenEmbedYtIds = new Set();
      let scannedIframes = 0;
      for (const iframe of iframes) {
        if (scannedIframes >= 60) break;
        scannedIframes++;
        const rawSrc =
          iframe.getAttribute?.('src') ||
          iframe.getAttribute?.('data-src') ||
          iframe.getAttribute?.('data-lazy-src') ||
          '';
        if (!rawSrc || rawSrc === 'about:blank' || rawSrc.startsWith('javascript:')) continue;
        const parsed = U.safeParseUrl(rawSrc, baseUrl);
        if (!parsed || !U.isSafeHttpUrl(parsed.href)) continue;

        const ytHostLow = parsed.hostname.toLowerCase();
        const isYtEmbedHost =
          ytHostLow === 'youtube.com' ||
          ytHostLow.endsWith('.youtube.com') ||
          ytHostLow === 'youtube-nocookie.com' ||
          ytHostLow.endsWith('.youtube-nocookie.com');
        let ytEmbedId = '';
        if (isYtEmbedHost) {
          const isValidYtId = (cand) =>
            typeof cand === 'string' &&
            /^[A-Za-z0-9_-]{11}$/.test(cand) &&
            cand.toLowerCase() !== 'videoseries' &&
            cand.toLowerCase() !== 'live_stream';
          const qv = parsed.searchParams.get('v') || '';
          if (isValidYtId(qv)) {
            ytEmbedId = qv;
          } else {
            const pParts = parsed.pathname.split('/').filter(Boolean);
            if (pParts.length >= 2 && (pParts[0].toLowerCase() === 'embed' || pParts[0].toLowerCase() === 'v')) {
              if (isValidYtId(pParts[1])) ytEmbedId = pParts[1];
            }
          }
        }
        if (ytEmbedId) {
          const videoId = ytEmbedId;
          const ytItemId = `yt:video:${videoId}`;
          if (seenEmbedYtIds.has(videoId) || items.some((it) => it.id === ytItemId)) continue;
          seenEmbedYtIds.add(videoId);
          const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
          const thumbUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
          const title = (iframe.getAttribute?.('title') || iframe.getAttribute?.('aria-label') || '').trim();
          const stem = U.sanitizeSegment(title || `youtube_${videoId}`, 60);
          const ytVariants = root.IBaixadorYouTubeAdapter?.buildYtPresets?.(watchUrl, [], 0, 0) || [
            { key: 'h1080', preset: 'h1080', url: watchUrl, engine: 'youtube-vod', height: 1080, width: 1920, audioOnly: false, ext: 'mp4', label: '1080p MP4 (Melhor)' },
            { key: 'h720', preset: 'h720', url: watchUrl, engine: 'youtube-vod', height: 720, width: 1280, audioOnly: false, ext: 'mp4', label: '720p MP4' },
            { key: 'h480', preset: 'h480', url: watchUrl, engine: 'youtube-vod', height: 480, width: 854, audioOnly: false, ext: 'mp4', label: '480p MP4' },
            { key: 'h360', preset: 'h360', url: watchUrl, engine: 'youtube-vod', height: 360, width: 640, audioOnly: false, ext: 'mp4', label: '360p MP4' },
            { key: 'audio-m4a', preset: 'audio-m4a', url: watchUrl, engine: 'youtube-vod', height: 0, width: 0, audioOnly: true, ext: 'm4a', label: 'Áudio M4A' },
          ];
          const ytItem = {
            id: ytItemId,
            kind: 'video',
            engine: 'youtube-vod',
            isPrimaryVideo: !uniHasPrimary && !items.some((it) => it.isPrimaryVideo),
            videoId,
            url: watchUrl,
            previewUrl: thumbUrl,
            posterUrl: thumbUrl,
            hlsUrl: '',
            mimeType: 'video/mp4',
            ext: 'mp4',
            width: 0,
            height: 0,
            durationMs: 0,
            variants: ytVariants,
            source: 'iframe-embed',
            site: 'youtube.com',
            author: '',
            authorName: '',
            postId: videoId,
            postUrl: watchUrl,
            caption: title,
            filename: U.sanitizeFilename(`${stem}.mp4`, 'mp4'),
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: getOrder(),
            discoveredAt: Date.now(),
          };
          items.push(ytItem);
          registerClaimedItem(ytItem);
          continue;
        }

        if (/\.(?:mp4|webm|m3u8)(?:[?#]|$)/i.test(parsed.pathname) && !U.isIgnoredMediaUrl(parsed.href)) {
          if (findClaimedItem([parsed.href])) continue;
          const isHls = parsed.pathname.toLowerCase().endsWith('.m3u8');
          const ext = U.getExtensionFromUrlOrMime(parsed.href) || (isHls ? 'm3u8' : 'mp4');
          const title = (iframe.getAttribute?.('title') || '').trim();
          const embItem = {
            id: U.normalizeUrlKey(parsed.href),
            kind: 'video',
            url: parsed.href,
            previewUrl: '',
            posterUrl: '',
            hlsUrl: isHls ? parsed.href : '',
            mimeType: isHls ? 'application/vnd.apple.mpegurl' : (ext === 'webm' ? 'video/webm' : 'video/mp4'),
            ext,
            width: 0,
            height: 0,
            durationMs: 0,
            variants: [],
            source: 'iframe-embed',
            site,
            author: '',
            authorName: '',
            postId: '',
            postUrl: baseUrl || '',
            caption: title,
            filename: makeFilenameFromUrl(parsed.href, 'video', ext),
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: getOrder(),
            discoveredAt: Date.now(),
          };
          items.push(embItem);
          registerClaimedItem(embItem);
        }
      }
    } catch {
      // Ignore iframe scan errors
    }

    // 2b. <audio> and <source> elements (direct HTTP, same-origin blob:, and safe data:audio/)
    const ogPosterAudioRaw = document.querySelector?.('meta[property="og:image"]')?.getAttribute('content') || '';
    const ogPosterAudioParsed = ogPosterAudioRaw ? U.safeParseUrl(ogPosterAudioRaw, baseUrl) : null;
    const validOgAudioPoster = ogPosterAudioParsed && !U.isIgnoredMediaUrl(ogPosterAudioParsed.href) ? ogPosterAudioParsed.href : '';
    const pageOrigin = baseUrl ? (U.safeParseUrl(baseUrl)?.origin || '') : '';
    const audios = U.querySelectorAllDeep ? U.querySelectorAllDeep(document, 'audio') : (document.querySelectorAll?.('audio') || []);
    for (const audio of audios) {
      const sourceEls = Array.from(audio.querySelectorAll?.('source') || []);
      const candidates = [];
      for (const s of sourceEls) {
        const sUrl = s.getAttribute?.('src') || s.src;
        if (!sUrl) continue;
        if (/^data:audio\//i.test(String(sUrl).trim())) {
          if (U.isSafeMediaDataUrl?.(String(sUrl).trim()) && String(sUrl).trim().length >= 256) {
            const dm = String(sUrl).trim().match(/^data:(audio\/[a-z0-9+.-]+)[;,]/i);
            candidates.push({ url: String(sUrl).trim(), mimeType: s.getAttribute?.('type') || (dm ? dm[1].toLowerCase() : '') });
          }
          continue;
        }
        const parsed = U.safeParseUrl(sUrl, baseUrl);
        if (parsed && !U.isIgnoredMediaUrl(parsed.href)) {
          candidates.push({ url: parsed.href, mimeType: s.getAttribute?.('type') || '' });
        }
      }
      const directSrc = audio.currentSrc || audio.getAttribute?.('src') || '';
      if (directSrc) {
        const trimmedDirect = String(directSrc).trim();
        if (/^data:audio\//i.test(trimmedDirect)) {
          if (U.isSafeMediaDataUrl?.(trimmedDirect) && trimmedDirect.length >= 256) {
            const dm = trimmedDirect.match(/^data:(audio\/[a-z0-9+.-]+)[;,]/i);
            candidates.unshift({ url: trimmedDirect, mimeType: dm ? dm[1].toLowerCase() : '' });
          }
        } else {
          const parsed = U.safeParseUrl(trimmedDirect, baseUrl);
          if (parsed && !U.isIgnoredMediaUrl(parsed.href)) {
            candidates.unshift({ url: parsed.href, mimeType: '' });
          }
        }
      }
      const validCandidates = candidates.filter((c) => {
        if (!c?.url) return false;
        if (c.url.startsWith('blob:')) {
          if (mseBlobUrls && mseBlobUrls.has(c.url)) return false;
          if (!pageOrigin) return false;
          const inner = U.safeParseUrl(c.url.slice(5));
          return Boolean(inner && inner.origin === pageOrigin);
        }
        if (c.url.startsWith('data:')) {
          return Boolean(U.isSafeMediaDataUrl?.(c.url));
        }
        return true;
      });
      const nonBlob = validCandidates.filter((c) => !c.url.startsWith('blob:'));
      const bestAudio = nonBlob[0] || validCandidates[0] || null;
      if (!bestAudio) continue;

      const isBlobOrData = bestAudio.url.startsWith('blob:') || bestAudio.url.startsWith('data:');
      const ctxMeta = extractAudioContextMeta(audio, bestAudio.url, bestAudio.mimeType, baseUrl, site, validOgAudioPoster);
      const ext = ctxMeta.ext || U.getExtensionFromUrlOrMime(bestAudio.url, bestAudio.mimeType) || 'mp3';
      const durMs = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : 0;
      const resolvedMime = bestAudio.mimeType || (isBlobOrData ? '' : (ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg'));
      const audioId = bestAudio.url.startsWith('data:') ? bestAudio.url.slice(0, 128) : U.normalizeUrlKey(bestAudio.url);

      const claimedAudio = !bestAudio.url.startsWith('blob:') && !bestAudio.url.startsWith('data:')
        ? findClaimedItem([bestAudio.url, ...nonBlob.map((c) => c.url)])
        : items.find((it) => it && it.id === audioId);
      if (claimedAudio) {
        mergeIntoClaimed(claimedAudio, {
          durationMs: durMs,
          posterUrl: ctxMeta.posterUrl,
        });
        continue;
      }

      const audioItem = {
        id: audioId,
        kind: 'audio',
        url: bestAudio.url,
        previewUrl: ctxMeta.posterUrl,
        posterUrl: ctxMeta.posterUrl,
        hlsUrl: '',
        mimeType: resolvedMime,
        ext,
        width: 0,
        height: 0,
        durationMs: durMs,
        variants: bestAudio.url.startsWith('data:')
          ? []
          : validCandidates
              .filter((c) => !c.url.startsWith('data:'))
              .map((c) => ({
                url: c.url,
                label: (U.getExtensionFromUrlOrMime(c.url, c.mimeType) || ext).toUpperCase(),
                mimeType: c.mimeType || resolvedMime,
              })),
        source: bestAudio.url.startsWith('blob:') ? 'dom-audio-blob' : 'dom-audio',
        site,
        author: ctxMeta.author,
        authorName: ctxMeta.author,
        postId: '',
        postUrl: baseUrl || '',
        caption: ctxMeta.caption,
        filename: ctxMeta.filename,
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      };
      items.push(audioItem);
      registerClaimedItem(audioItem);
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
      if (findClaimedItem([parsed.href]) || uniSeenThumbs.has(U.normalizeUrlKey(parsed.href))) continue;
      const kind = U.classifyMediaUrl(parsed.href);
      if (!kind) continue;
      const ext = U.getExtensionFromUrlOrMime(parsed.href) || (kind === 'audio' ? 'mp3' : 'jpg');
      const linkItem = {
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
      };
      items.push(linkItem);
      registerClaimedItem(linkItem);
    }

    // 4. Large CSS background-image elements (capped for speed)
    const bgCandidates = skipImages
      ? []
      : document.querySelectorAll('[style*="background"]');
    let scannedBg = 0;
    for (const el of bgCandidates) {
      if (scannedBg >= 300) break;
      let styleBg = el.style?.backgroundImage || el.style?.background || '';
      if (!styleBg) {
        const rawStyle = el.getAttribute?.('style') || '';
        if (rawStyle && rawStyle.length <= 4096) {
          const bgDecl = rawStyle.match(/(?:^|;)\s*background(?:-image)?\s*:([^;]+)/i);
          styleBg = bgDecl ? bgDecl[1] : '';
        }
      }
      if (!styleBg || styleBg.length > 4096 || !styleBg.includes('url(')) continue;
      scannedBg++;
      const rect = el.getBoundingClientRect();
      if (rect.width < 150 || rect.height < 150) continue;
      const match = styleBg.match(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^'"\s()]+(?:\([^)]*\)[^'"\s()]*)*))\s*\)/i);
      const rawCssUrl = match ? (match[1] || match[2] || match[3] || '').trim() : '';
      if (!rawCssUrl) continue;
      const parsed = U.safeParseUrl(rawCssUrl, baseUrl);
      if (!parsed || U.isIgnoredMediaUrl(parsed.href)) continue;
      if (findClaimedItem([parsed.href]) || uniSeenThumbs.has(U.normalizeUrlKey(parsed.href))) continue;
      const kind = U.classifyMediaUrl(parsed.href, { tagHint: 'img' }) || 'image';
      const ext = U.getExtensionFromUrlOrMime(parsed.href) || 'jpg';
      const bgAuxiliary = kind === 'image' && Boolean(U.isAuxiliaryAssetUrl && U.isAuxiliaryAssetUrl(parsed.href));
      const bgItem = {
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
      };
      items.push(bgItem);
      registerClaimedItem(bgItem);
    }

    // 5. OpenGraph / Twitter meta tags
    const metas = [...document.querySelectorAll('meta[property="og:image"], meta[property="og:video"], meta[property="og:video:secure_url"], meta[property="og:video:url"], meta[name="twitter:image"]')];
    const ogVideoTypeEls = [...document.querySelectorAll('meta[property="og:video:type"]')];
    const videoMetaCount = metas.filter((el) => (el.getAttribute('property') || el.getAttribute('name') || '').toLowerCase().includes('video')).length;
    let videoMetaIdx = 0;
    for (const m of metas) {
      const content = m.getAttribute('content') || '';
      const parsed = U.safeParseUrl(content, baseUrl);
      if (!parsed || U.isIgnoredMediaUrl(parsed.href)) continue;
      if (uniSeenThumbs.has(U.normalizeUrlKey(parsed.href))) continue;
      const prop = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase();
      const isVideoMeta = prop.includes('video');
      if (isVideoMeta) {
        const curVIdx = videoMetaIdx++;
        let ogVideoType = '';
        let sib = m.nextElementSibling;
        while (sib) {
          const sp = (sib.getAttribute?.('property') || '').toLowerCase();
          if (sp === 'og:video:type') {
            ogVideoType = (sib.getAttribute?.('content') || '').trim().toLowerCase();
            break;
          }
          if (sp === 'og:video' || sp === 'og:video:secure_url' || sp === 'og:video:url') break;
          sib = sib.nextElementSibling;
        }
        if (!ogVideoType && ogVideoTypeEls[curVIdx]) {
          ogVideoType = (ogVideoTypeEls[curVIdx].getAttribute?.('content') || '').trim().toLowerCase();
        } else if (!ogVideoType && videoMetaCount === 1 && ogVideoTypeEls[0]) {
          ogVideoType = (ogVideoTypeEls[0].getAttribute?.('content') || '').trim().toLowerCase();
        }
        const lowPath = parsed.pathname.toLowerCase();
        const isHtmlEmbedMeta =
          ogVideoType.includes('text/html') ||
          ogVideoType.includes('shockwave-flash') ||
          /(?:^|\/)(?:embed|player|watch)(?:\/|$)|\.(?:html?|php|aspx?|jsp)$/i.test(lowPath);
        const hasVideoExt = /\.(?:mp4|m4v|webm|mov|m3u8|mpd)$/i.test(lowPath);
        if (isHtmlEmbedMeta && !hasVideoExt) continue;
        if (!hasVideoExt && !ogVideoType.startsWith('video/') && !ogVideoType.includes('mpegurl') && !ogVideoType.includes('dash+xml')) {
          continue;
        }
        const claimedMeta = findClaimedItem([parsed.href]);
        if (claimedMeta) {
          if (/\.m3u8$/i.test(lowPath) && !claimedMeta.hlsUrl) claimedMeta.hlsUrl = parsed.href;
          continue;
        }
      }
      const kind = U.classifyMediaUrl(parsed.href, { tagHint: isVideoMeta ? 'video' : 'img' }) || (isVideoMeta ? 'video' : 'image');
      const ext = U.getExtensionFromUrlOrMime(parsed.href) || (kind === 'video' ? 'mp4' : 'jpg');
      const metaItem = {
        id: U.normalizeUrlKey(parsed.href),
        kind,
        url: parsed.href,
        previewUrl: kind === 'video' ? '' : parsed.href,
        posterUrl: '',
        hlsUrl: /\.m3u8(?:[?#]|$)/i.test(parsed.pathname) ? parsed.href : '',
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
      };
      items.push(metaItem);
      if (isVideoMeta) registerClaimedItem(metaItem);
    }

    // 6. Performance resource entries for direct video/GIF streams (skip images to avoid 0x0 avatars/awards/UI assets)
    if (!skipPerformance) try {
      const routeCutoff = Number(globalThis.__IBX_ROUTE_RESET_PERF_TIME__) || 0;
      const rawEntries = performance.getEntriesByType('resource') || [];
      const entries = routeCutoff > 0
        ? rawEntries.filter((e) => !Number.isFinite(e?.startTime) || e.startTime >= routeCutoff - 50)
        : rawEntries;
      const manifestHosts = new Set();
      const manifestPrefixes = new Set();
      const templateCounts = new Map();

      for (const entry of entries) {
        const uStr = entry?.name;
        if (!uStr) continue;
        const parsed = U.safeParseUrl(uStr);
        if (!parsed) continue;
        const pLow = parsed.pathname.toLowerCase();
        if (pLow.endsWith('.m3u8') || pLow.endsWith('.mpd')) {
          manifestHosts.add(parsed.hostname.toLowerCase());
          const slashIdx = parsed.pathname.lastIndexOf('/');
          const dir = slashIdx >= 0 ? parsed.pathname.slice(0, slashIdx + 1) : '/';
          manifestPrefixes.add(`${parsed.origin}${dir}`);
          continue;
        }
        if (entry.initiatorType === 'xmlhttprequest' || entry.initiatorType === 'fetch') {
          const perfKind = U.classifyMediaUrl(uStr);
          if (perfKind === 'video' || perfKind === 'audio') {
            const tpl = U.getStreamSegmentTemplate ? U.getStreamSegmentTemplate(uStr) : '';
            if (tpl) {
              templateCounts.set(tpl, (templateCounts.get(tpl) || 0) + 1);
            }
          }
        }
      }

      for (const entry of entries) {
        const rawUrl = entry.name;
        if (!rawUrl) continue;
        const isHlsRaw = /\.m3u8(?:[?#]|$)/i.test(rawUrl);
        if (isHlsRaw && U.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(rawUrl)) continue;
        const url = isHlsRaw && U.cleanHlsPlaylistUrl ? U.cleanHlsPlaylistUrl(rawUrl) : rawUrl;
        if (U.isIgnoredMediaUrl(url)) continue;
        if (uniSeenThumbs.has(U.normalizeUrlKey(url))) continue;
        if (
          entry.initiatorType !== 'video' &&
          entry.initiatorType !== 'audio' &&
          entry.initiatorType !== 'xmlhttprequest' &&
          entry.initiatorType !== 'fetch'
        ) {
          continue;
        }
        const kind = U.classifyMediaUrl(url);
        if (kind !== 'video' && kind !== 'gif' && kind !== 'audio') continue;
        const ext = U.getExtensionFromUrlOrMime(url) || (kind === 'gif' ? 'gif' : kind === 'audio' ? 'mp3' : 'mp4');
        const isHlsEntry = ext === 'm3u8' || url.includes('.m3u8');

        if ((entry.initiatorType === 'xmlhttprequest' || entry.initiatorType === 'fetch') && !isHlsEntry) {
          if (manifestHosts.size > 0) {
            const parsed = U.safeParseUrl(url);
            const hLow = parsed ? parsed.hostname.toLowerCase() : '';
            let matchesPrefix = false;
            for (const pfx of manifestPrefixes) {
              if (url.startsWith(pfx)) {
                matchesPrefix = true;
                break;
              }
            }
            if ((hLow && manifestHosts.has(hLow)) || matchesPrefix) continue;
          }
          const tpl = U.getStreamSegmentTemplate ? U.getStreamSegmentTemplate(url) : '';
          if (tpl && (templateCounts.get(tpl) || 0) >= 2) continue;
        }

        const cleanHlsUrl = isHlsEntry && U.cleanHlsPlaylistUrl ? U.cleanHlsPlaylistUrl(url) : url;
        const targetPerfUrl = isHlsEntry ? cleanHlsUrl : url;
        const claimedPerf = findClaimedItem([targetPerfUrl, url]);
        if (claimedPerf) {
          if (isHlsEntry) {
            const shouldUpgrade =
              !claimedPerf.hlsUrl ||
              (U.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(claimedPerf.hlsUrl)) ||
              (U.isMasterHlsUrl && U.isMasterHlsUrl(cleanHlsUrl) && !U.isMasterHlsUrl(claimedPerf.hlsUrl));
            if (shouldUpgrade) claimedPerf.hlsUrl = cleanHlsUrl;
          }
          continue;
        }

        if (uniHasPrimary && isHlsEntry) {
          const primaryVid = items.find((it) => it.isPrimaryVideo);
          if (primaryVid) {
            const shouldUpgrade =
              !primaryVid.hlsUrl ||
              (U.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(primaryVid.hlsUrl)) ||
              (U.isMasterHlsUrl && U.isMasterHlsUrl(cleanHlsUrl) && !U.isMasterHlsUrl(primaryVid.hlsUrl));
            if (shouldUpgrade) primaryVid.hlsUrl = cleanHlsUrl;
          }
          continue;
        }
        const perfItem = {
          id: U.normalizeUrlKey(targetPerfUrl),
          kind,
          url: targetPerfUrl,
          previewUrl: kind === 'gif' ? url : '',
          posterUrl: '',
          hlsUrl: isHlsEntry ? cleanHlsUrl : '',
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
          filename: makeFilenameFromUrl(targetPerfUrl, kind, ext),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        };
        items.push(perfItem);
        registerClaimedItem(perfItem);
      }
    } catch {
      // Ignore
    }

    return items;
  }

  root.IBaixadorGenericAdapter = {
    scanDom,
    extractAudioContextMeta,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
