(function initInstagramAdapter(root) {
  'use strict';

  const U = root.IBaixadorUtils;
  const RESERVED_ROUTE_SEGMENTS = new Set([
    'explore', 'accounts', 'direct', 'stories', 'audio', 'reels', 'reel', 'p', 'tv',
    'api', 'graphql', 'ajax', 'static', 'about', 'legal', 'developer', 'privacy',
    'terms', 'nametag', 'directory', 'challenge', 'oauth', 'session', 'your_activity',
  ]);

  function isInstagramHost(hostname) {
    return U.isInstagramHostname(hostname || (typeof location !== 'undefined' ? location.hostname : ''));
  }

  function getActiveRouteContext(urlString) {
    const raw = urlString || (typeof location !== 'undefined' ? location.href : '');
    const u = U.safeParseUrl(raw);
    if (!u || !isInstagramHost(u.hostname)) {
      return { mode: 'feed', activeShortcode: '', profileUser: '', pageUrl: raw };
    }
    const p = u.pathname || '/';
    const parts = p.split('/').filter(Boolean);
    const first = (parts[0] || '').toLowerCase();
    const postInfo = U.extractInstagramPostInfo(u.href);

    if (first === 'reels') {
      return {
        mode: 'reels',
        activeShortcode: postInfo?.shortcode || '',
        profileUser: '',
        pageUrl: u.href,
      };
    }
    if (p === '/' || p === '') {
      return { mode: 'feed', activeShortcode: '', profileUser: '', pageUrl: u.href };
    }
    if (first === 'explore') {
      return { mode: 'explore', activeShortcode: '', profileUser: '', pageUrl: u.href };
    }
    if (postInfo) {
      if (postInfo.routeKind === 'story') {
        return {
          mode: 'story',
          activeShortcode: postInfo.shortcode,
          profileUser: postInfo.author,
          pageUrl: u.href,
        };
      }
      return {
        mode: 'post',
        activeShortcode: postInfo.shortcode,
        profileUser: postInfo.author || '',
        pageUrl: u.href,
      };
    }
    if (first && !RESERVED_ROUTE_SEGMENTS.has(first)) {
      return {
        mode: 'profile',
        activeShortcode: '',
        profileUser: parts[0],
        pageUrl: u.href,
      };
    }
    return { mode: 'feed', activeShortcode: '', profileUser: '', pageUrl: u.href };
  }

  function buildIgCanonicalPostUrl(shortcode, productType, author, pk) {
    if (productType === 'story' || (!shortcode && pk)) {
      const userSeg = author || 'stories';
      const storyId = pk || shortcode;
      return storyId
        ? `https://www.instagram.com/stories/${userSeg}/${storyId}/`
        : `https://www.instagram.com/stories/${userSeg}/`;
    }
    if (shortcode) {
      if (productType === 'clips') return `https://www.instagram.com/reel/${shortcode}/`;
      return `https://www.instagram.com/p/${shortcode}/`;
    }
    if (author) return `https://www.instagram.com/${author}/`;
    return typeof location !== 'undefined' ? location.href : 'https://www.instagram.com/';
  }

  function buildIgMsePresets() {
    return [];
  }

  function buildIgFilename(author, idPart, ext, width, height, slideIndex) {
    const a = U.sanitizeSegment(author || 'instagram');
    const idSeg = U.sanitizeSegment(String(idPart || Date.now()));
    const slideSeg = slideIndex ? `_slide${slideIndex}` : '';
    const dimSeg = width > 0 && height > 0 ? `_${width}x${height}` : '';
    return U.sanitizeFilename(`${a}_${idSeg}${slideSeg}${dimSeg}.${ext}`, ext);
  }

  function buildPhotoVariants(images) {
    const seen = new Set();
    const out = [];
    for (const img of images || []) {
      if (!img || !img.url || seen.has(img.url)) continue;
      seen.add(img.url);
      const dims = U.formatDimensions(img.width, img.height);
      out.push({
        url: img.url,
        label: out.length === 0 ? (dims ? `${dims} (Original)` : 'Original') : (dims || 'Alternativa'),
        width: Number(img.width) || 0,
        height: Number(img.height) || 0,
      });
    }
    return out;
  }

  function emitVideoItem({
    id,
    shortcode,
    pk,
    author,
    authorName,
    caption,
    postUrl,
    width,
    height,
    durationMs,
    images,
    videos,
    hasDashManifest,
    isPrimaryVideo,
    source,
    orderIndex,
    slideIndex,
  }) {
    const posterUrl = images?.[0]?.url || '';
    const directVideos = (videos || []).filter((v) => v && v.url && !U.isIgnoredMediaUrl(v.url));
    const bestDirect = directVideos[0] || null;
    const w = Number(width || bestDirect?.width || images?.[0]?.width || 0);
    const h = Number(height || bestDirect?.height || images?.[0]?.height || 0);

    if (bestDirect) {
      const variants = directVideos.map((v, idx) => {
        const vw = Number(v.width) || w;
        const vh = Number(v.height) || h;
        const dims = U.formatDimensions(vw, vh);
        return {
          url: v.url,
          label: idx === 0 ? (dims ? `${dims} · MP4 (Direto)` : 'MP4 (Direto)') : (dims ? `${dims} · MP4` : 'MP4'),
          width: vw,
          height: vh,
          mimeType: 'video/mp4',
        };
      });

      return {
        id,
        kind: 'video',
        engine: '',
        isPrimaryVideo: Boolean(isPrimaryVideo),
        url: bestDirect.url,
        previewUrl: posterUrl,
        posterUrl,
        hlsUrl: '',
        mimeType: 'video/mp4',
        ext: 'mp4',
        width: bestDirect.width || w,
        height: bestDirect.height || h,
        durationMs: Number(durationMs) || 0,
        variants,
        source: source || 'ig-graphql',
        site: 'instagram.com',
        author: author || '',
        authorName: authorName || '',
        postId: shortcode || pk || '',
        postUrl,
        caption: caption || '',
        filename: buildIgFilename(author, shortcode || pk, 'mp4', bestDirect.width || w, bestDirect.height || h, slideIndex),
        needsResolve: false,
        isAuxiliary: false,
        orderIndex,
        discoveredAt: Date.now(),
      };
    }

    // DASH-only video (capture via MSE in browser)
    if (!postUrl || (!shortcode && !pk)) return null;
    return {
      id,
      kind: 'video',
      engine: 'mse',
      isPrimaryVideo: Boolean(isPrimaryVideo),
      url: postUrl,
      previewUrl: posterUrl,
      posterUrl,
      hlsUrl: '',
      mimeType: 'video/mp4',
      ext: 'mp4',
      width: w,
      height: h,
      durationMs: Number(durationMs) || 0,
      variants: buildIgMsePresets(),
      source: source || 'ig-graphql',
      site: 'instagram.com',
      author: author || '',
      authorName: authorName || '',
      postId: shortcode || pk || '',
      postUrl,
      caption: caption || '',
      filename: buildIgFilename(author, shortcode || pk, 'mp4', w, h, slideIndex),
      needsResolve: false,
      isAuxiliary: false,
      orderIndex,
      discoveredAt: Date.now(),
    };
  }

  function emitImageItem({
    id,
    shortcode,
    pk,
    author,
    authorName,
    caption,
    postUrl,
    width,
    height,
    images,
    source,
    orderIndex,
    slideIndex,
  }) {
    const validImgs = (images || []).filter((c) => c && c.url && !U.isIgnoredMediaUrl(c.url));
    const best = validImgs[0];
    if (!best) return null;
    const ext = U.getExtensionFromUrlOrMime(best.url) || 'jpg';
    const w = Number(best.width || width || 0);
    const h = Number(best.height || height || 0);
    const preview = (validImgs.find((c) => c.width >= 480 && c.width <= 1080) || best).url;

    return {
      id,
      kind: 'image',
      url: best.url,
      previewUrl: preview,
      posterUrl: '',
      hlsUrl: '',
      mimeType: ext === 'webp' ? 'image/webp' : ext === 'png' ? 'image/png' : 'image/jpeg',
      ext,
      width: w,
      height: h,
      durationMs: 0,
      variants: buildPhotoVariants(validImgs),
      source: source || 'ig-graphql',
      site: 'instagram.com',
      author: author || '',
      authorName: authorName || '',
      postId: shortcode || pk || '',
      postUrl,
      caption: caption || '',
      filename: buildIgFilename(author, shortcode || pk, ext, w, h, slideIndex),
      needsResolve: false,
      isAuxiliary: false,
      orderIndex,
      discoveredAt: Date.now(),
    };
  }

  function normalizePostRecord(record, nextOrderFn, routeCtxInput) {
    if (!record || typeof record !== 'object') return [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => 0);
    const routeCtx = routeCtxInput || getActiveRouteContext();

    const shortcode = String(record.shortcode || '');
    const pk = String(record.pk || '');
    const postKey = shortcode || pk;
    if (!postKey) return [];

    // Strict route filtering so related grids ("More posts from ...") or background feeds don't pollute /p/<id>/
    if (routeCtx.mode === 'post' && routeCtx.activeShortcode && (!shortcode || shortcode !== routeCtx.activeShortcode)) {
      return [];
    }
    if (routeCtx.mode === 'profile' && routeCtx.profileUser && record.author) {
      const targetUser = routeCtx.profileUser.toLowerCase();
      const authorLow = record.author.toLowerCase();
      const isCoauthor = Array.isArray(record.coauthors) && record.coauthors.some((c) => String(c).toLowerCase() === targetUser);
      if (authorLow !== targetUser && !isCoauthor) {
        return [];
      }
    }
    if (routeCtx.mode === 'story' && routeCtx.profileUser && record.author) {
      if (record.author.toLowerCase() !== routeCtx.profileUser.toLowerCase()) {
        return [];
      }
    }

    const author = String(record.author || routeCtx.profileUser || '').trim();
    const authorName = String(record.authorName || '').trim();
    const caption = String(record.caption || '').trim();
    const effectiveProductType = record.productType || (routeCtx.mode === 'story' ? 'story' : '');
    const postUrl = buildIgCanonicalPostUrl(shortcode, effectiveProductType, author, pk);
    const isPrimary = Boolean(
      (routeCtx.mode === 'post' && shortcode && shortcode === routeCtx.activeShortcode) ||
      (routeCtx.mode === 'reels' && shortcode && shortcode === routeCtx.activeShortcode) ||
      (routeCtx.mode === 'story' &&
        (!routeCtx.activeShortcode ||
          pk === routeCtx.activeShortcode ||
          shortcode === routeCtx.activeShortcode))
    );

    const out = [];
    const rawSlides = Array.isArray(record.carousel) ? record.carousel : [];
    const slides = [];
    const seenSlideKeys = new Set();
    for (const sl of rawSlides) {
      if (!sl || typeof sl !== 'object') continue;
      const slideKey =
        (sl.pk ? `pk:${sl.pk}` : '') ||
        (sl.videos?.[0]?.url ? `v:${U.normalizeUrlKey(sl.videos[0].url)}` : '') ||
        (sl.images?.[0]?.url ? `i:${U.normalizeUrlKey(sl.images[0].url)}` : '');
      if (slideKey && seenSlideKeys.has(slideKey)) continue;
      if (slideKey) seenSlideKeys.add(slideKey);
      slides.push(sl);
    }
    if (slides.length > 0) {
      let activeImgIndex = 0;
      try {
        const parsedRoute = U.safeParseUrl(routeCtx.pageUrl || '');
        const rawIdx = Number(parsedRoute?.searchParams?.get('img_index') || 0);
        if (Number.isInteger(rawIdx) && rawIdx >= 1 && rawIdx <= slides.length) {
          activeImgIndex = rawIdx;
        }
      } catch {
        // ignore
      }
      const videoSlideIndices = [];
      slides.forEach((sl, i) => {
        if (sl.mediaType === 2 || (sl.videos?.length || 0) > 0 || sl.hasDashManifest) {
          videoSlideIndices.push(i + 1);
        }
      });
      const primarySlideIndex =
        activeImgIndex > 0
          ? activeImgIndex
          : (videoSlideIndices.length === 1 ? videoSlideIndices[0] : 0);

      slides.forEach((slide, idx) => {
        const slideIdx = idx + 1;
        const total = slides.length;
        const slideUrl = shortcode ? `https://www.instagram.com/p/${shortcode}/?img_index=${slideIdx}` : postUrl;
        const slideCap = caption ? `[${slideIdx}/${total}] ${caption}` : `Slide ${slideIdx}/${total}`;
        const isVideoSlide = slide.mediaType === 2 || (slide.videos?.length || 0) > 0 || slide.hasDashManifest;

        if (isVideoSlide) {
          const item = emitVideoItem({
            id: `ig:video:${postKey}:${slideIdx}`,
            shortcode,
            pk: slide.pk || pk,
            author,
            authorName,
            caption: slideCap,
            postUrl: slideUrl,
            width: slide.width,
            height: slide.height,
            durationMs: slide.durationMs,
            images: slide.images,
            videos: slide.videos,
            hasDashManifest: slide.hasDashManifest,
            isPrimaryVideo: Boolean(isPrimary && primarySlideIndex === slideIdx),
            source: record.source,
            orderIndex: getOrder(),
            slideIndex: slideIdx,
          });
          if (item) out.push(item);
        } else {
          const item = emitImageItem({
            id: `ig:img:${postKey}:${slideIdx}`,
            shortcode,
            pk: slide.pk || pk,
            author,
            authorName,
            caption: slideCap,
            postUrl: slideUrl,
            width: slide.width,
            height: slide.height,
            images: slide.images,
            source: record.source,
            orderIndex: getOrder(),
            slideIndex: slideIdx,
          });
          if (item) out.push(item);
        }
      });
      return out;
    }

    const isVideoPost =
      record.mediaType === 2 ||
      (record.videos?.length || 0) > 0 ||
      Boolean(record.hasDashManifest) ||
      record.productType === 'clips';

    if (isVideoPost) {
      const item = emitVideoItem({
        id: `ig:video:${postKey}`,
        shortcode,
        pk,
        author,
        authorName,
        caption,
        postUrl,
        width: record.width,
        height: record.height,
        durationMs: record.durationMs,
        images: record.images,
        videos: record.videos,
        hasDashManifest: record.hasDashManifest,
        isPrimaryVideo: isPrimary,
        source: record.source,
        orderIndex: isPrimary ? -1 : getOrder(),
        slideIndex: 0,
      });
      if (item) out.push(item);
      return out;
    }

    const imgItem = emitImageItem({
      id: `ig:img:${postKey}`,
      shortcode,
      pk,
      author,
      authorName,
      caption,
      postUrl,
      width: record.width,
      height: record.height,
      images: record.images,
      source: record.source,
      orderIndex: getOrder(),
      slideIndex: 0,
    });
    if (imgItem) out.push(imgItem);
    return out;
  }

  function extractPostInfoFromDomContainer(el, routeCtx, allowFallbackShortcode = true) {
    const out = { shortcode: '', author: '', postUrl: '', caption: '' };
    if (!el || typeof el.querySelectorAll !== 'function') return out;

    const links = el.querySelectorAll('a[href]');
    for (const a of links) {
      const href = a.getAttribute?.('href') || a.href || '';
      if (!href) continue;
      const parsed = U.safeParseUrl(href, 'https://www.instagram.com');
      if (!parsed) continue;
      const info = U.extractInstagramPostInfo(parsed.href);
      if (info && info.shortcode && info.routeKind !== 'story') {
        if (!out.shortcode) {
          out.shortcode = info.shortcode;
          out.postUrl = info.canonicalUrl;
        }
        if (info.author && !out.author) out.author = info.author;
        if (out.shortcode && out.author) break;
        continue;
      }
      if (!out.author) {
        const segs = parsed.pathname.split('/').filter(Boolean);
        if (segs.length === 1 && !RESERVED_ROUTE_SEGMENTS.has(segs[0].toLowerCase())) {
          out.author = segs[0];
          if (out.shortcode) break;
        }
      }
    }

    if (allowFallbackShortcode && !out.shortcode && routeCtx?.activeShortcode) {
      out.shortcode = routeCtx.activeShortcode;
      out.postUrl = buildIgCanonicalPostUrl(routeCtx.activeShortcode, routeCtx.mode === 'reels' ? 'clips' : '', out.author);
    }
    if (!out.author && routeCtx?.profileUser) {
      out.author = routeCtx.profileUser;
    }

    return out;
  }

  function findVideoWrapper(video) {
    let cur = video.parentElement;
    for (let depth = 0; cur && depth < 5; depth++, cur = cur.parentElement) {
      const tag = String(cur.tagName || '').toLowerCase();
      if (tag === 'body' || tag === 'main') break;
      const imgs = cur.querySelectorAll?.('img') || [];
      const vids = cur.querySelectorAll?.('video') || [];
      if (vids.length > 1) break;
      if (imgs.length > 0 || tag === 'article') return cur;
    }
    return video.closest?.('article, [role="dialog"]') || video.parentElement;
  }

  function isAudioOrAvatarImg(img) {
    if (!img) return false;
    if (typeof img.closest === 'function' && img.closest('a[href*="/audio/"]')) return true;
    const alt = (img.getAttribute?.('alt') || '').trim();
    if (/^(?:audio image|imagem do [aá]udio|album art|capa da m[uú]sica)$/i.test(alt)) return true;
    if (/(?:profile picture|foto do perfil|avatar)/i.test(alt)) return true;
    return false;
  }

  function pickCoverImgFromScope(scope, excludeSet) {
    if (!scope || typeof scope.querySelectorAll !== 'function') return { img: null, url: '', width: 0, height: 0, alt: '' };
    const imgs = scope.querySelectorAll('img');
    for (const img of imgs) {
      if (excludeSet && excludeSet.has(img)) continue;
      if (isAudioOrAvatarImg(img)) continue;
      const src = img.currentSrc || img.getAttribute?.('src') || '';
      if (!src || src.startsWith('blob:') || U.isIgnoredMediaUrl(src) || U.isAuxiliaryAssetUrl(src)) continue;
      const rect = img.getBoundingClientRect?.() || { width: 0, height: 0 };
      const nw = img.naturalWidth || 0;
      const nh = img.naturalHeight || 0;
      const rw = Math.round(rect.width) || 0;
      const rh = Math.round(rect.height) || 0;
      if ((nw > 0 && nw <= 150) || (rw > 0 && rw <= 96 && rh > 0 && rh <= 96)) continue;
      return {
        img,
        url: src,
        width: nw || rw,
        height: nh || rh,
        alt: img.getAttribute?.('alt') || '',
      };
    }
    return { img: null, url: '', width: 0, height: 0, alt: '' };
  }

  function pickBestViewportVideo(videos) {
    if (!videos || videos.length === 0) return null;
    if (videos.length === 1) return videos[0];
    const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 900;
    const midY = vh / 2;
    let best = videos[0];
    let bestScore = Infinity;
    for (const v of videos) {
      const rect = v.getBoundingClientRect?.() || { top: 0, bottom: 0, height: 0 };
      const h = Number(rect.height) || 0;
      const visible = h > 20 && rect.bottom > 0 && rect.top < vh;
      const center = (Number(rect.top || 0) + Number(rect.bottom || 0)) / 2;
      const dist = visible ? Math.abs(center - midY) : (100000 + Math.abs(center - midY));
      if (dist < bestScore) {
        bestScore = dist;
        best = v;
      }
    }
    return best;
  }

  function getPostScopeRoot(routeCtx) {
    if (routeCtx.mode === 'post') {
      const dialog = document.querySelector?.('[role="dialog"]');
      if (dialog) return dialog;
      const mainArticle = document.querySelector?.('main article') || document.querySelector?.('article');
      if (mainArticle) return mainArticle;
      return document.querySelector?.('main') || document;
    }
    return document.querySelector?.('main') || document;
  }

  function collectExistingIndex(existingMediaMap) {
    const knownImageStems = new Set();
    const knownVideoShortcodes = new Set();
    const knownPostShortcodes = new Set();
    if (existingMediaMap && typeof existingMediaMap.values === 'function') {
      for (const it of existingMediaMap.values()) {
        if (!it) continue;
        if (it.postId) knownPostShortcodes.add(String(it.postId));
        if (it.kind === 'video' && it.postId) knownVideoShortcodes.add(String(it.postId));
        for (const u of [it.url, it.previewUrl, it.posterUrl]) {
          const stem = U.extractInstagramImageStem(u);
          if (stem) knownImageStems.add(stem);
        }
      }
    }
    return { knownImageStems, knownVideoShortcodes, knownPostShortcodes };
  }

  function scanDom(nextOrderFn, existingMediaMap) {
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);
    const routeCtx = getActiveRouteContext();
    const scopeRoot = getPostScopeRoot(routeCtx);
    const { knownImageStems, knownVideoShortcodes, knownPostShortcodes } = collectExistingIndex(existingMediaMap);
    const usedAsPosterImgs = new Set();

    // 1. Videos in active scope (Feed articles, Modal dialog, Reels/Story viewport, Post page)
    const rawVideos = [...(scopeRoot.querySelectorAll?.('video') || [])];
    const bestReelVideo = routeCtx.mode === 'reels' ? pickBestViewportVideo(rawVideos) : null;
    const bestStoryVideo = routeCtx.mode === 'story' ? pickBestViewportVideo(rawVideos) : null;
    const bestPostVideo = routeCtx.mode === 'post' ? pickBestViewportVideo(rawVideos) : null;
    const igTypeHint = routeCtx.mode === 'story' ? 'story' : (routeCtx.mode === 'reels' ? 'clips' : '');
    const videos = routeCtx.mode === 'reels'
      ? (bestReelVideo ? [bestReelVideo] : [])
      : routeCtx.mode === 'story'
        ? (bestStoryVideo ? [bestStoryVideo] : [])
        : (routeCtx.mode === 'post' && bestPostVideo
            ? [bestPostVideo, ...rawVideos.filter((v) => v !== bestPostVideo)]
            : rawVideos);
    const seenDomVideoShortcodes = new Set();
    for (const video of videos) {
      const article = video.closest?.('article, [role="dialog"]');
      const wrapper = findVideoWrapper(video);
      const postInfo = extractPostInfoFromDomContainer(
        article || wrapper?.parentElement || video.parentElement,
        routeCtx,
        true
      );
      const cover = pickCoverImgFromScope(wrapper, null);
      if (cover.img) usedAsPosterImgs.add(cover.img);

      const directSrc = video.currentSrc || video.getAttribute?.('src') || '';
      const validDirect =
        directSrc &&
        !directSrc.startsWith('blob:') &&
        !U.isIgnoredMediaUrl(directSrc)
          ? directSrc
          : '';
      const posterAttr = video.getAttribute?.('poster') || '';
      const validPoster = posterAttr && !U.isIgnoredMediaUrl(posterAttr) ? posterAttr : cover.url;
      const w = video.videoWidth || cover.width || Math.round(video.getBoundingClientRect?.().width || 0);
      const h = video.videoHeight || cover.height || Math.round(video.getBoundingClientRect?.().height || 0);
      const durMs = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : 0;
      const shortcode = postInfo.shortcode;

      if (!shortcode && !validDirect) {
        // Never emit a broken root-URL item on the feed
        continue;
      }
      if (shortcode && seenDomVideoShortcodes.has(shortcode)) {
        continue;
      }

      if (shortcode && knownVideoShortcodes.has(shortcode)) {
        // GraphQL already emitted full metadata for this video; skip DOM overwrite unless patching existing single-video poster
        if (validPoster && existingMediaMap?.has?.(`ig:video:${shortcode}`)) {
          seenDomVideoShortcodes.add(shortcode);
          items.push({
            id: `ig:video:${shortcode}`,
            kind: 'video',
            engine: 'mse',
            url: postInfo.postUrl || buildIgCanonicalPostUrl(shortcode, igTypeHint, postInfo.author),
            previewUrl: validPoster,
            posterUrl: validPoster,
            hlsUrl: '',
            mimeType: 'video/mp4',
            ext: 'mp4',
            width: w,
            height: h,
            durationMs: durMs,
            variants: [],
            source: 'ig-dom-poster',
            site: 'instagram.com',
            author: postInfo.author || '',
            authorName: '',
            postId: shortcode,
            postUrl: postInfo.postUrl || buildIgCanonicalPostUrl(shortcode, igTypeHint, postInfo.author),
            caption: '',
            filename: buildIgFilename(postInfo.author, shortcode, 'mp4', w, h, 0),
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: getOrder(),
            discoveredAt: Date.now(),
          });
        }
        continue;
      }

      if (shortcode) seenDomVideoShortcodes.add(shortcode);

      const canonicalUrl = shortcode
        ? (postInfo.postUrl || buildIgCanonicalPostUrl(shortcode, igTypeHint, postInfo.author))
        : validDirect;

      if (validDirect) {
        items.push({
          id: shortcode ? `ig:video:${shortcode}` : U.normalizeUrlKey(validDirect),
          kind: 'video',
          engine: '',
          isPrimaryVideo:
            (routeCtx.mode === 'post' && video === bestPostVideo) ||
            (routeCtx.mode === 'reels' && shortcode === routeCtx.activeShortcode) ||
            (routeCtx.mode === 'story' && video === bestStoryVideo),
          url: validDirect,
          previewUrl: validPoster,
          posterUrl: validPoster,
          hlsUrl: '',
          mimeType: 'video/mp4',
          ext: 'mp4',
          width: w,
          height: h,
          durationMs: durMs,
          variants: [{ url: validDirect, label: U.formatDimensions(w, h) || 'MP4', width: w, height: h, mimeType: 'video/mp4' }],
          source: 'ig-dom',
          site: 'instagram.com',
          author: postInfo.author || '',
          authorName: '',
          postId: shortcode || '',
          postUrl: canonicalUrl,
          caption: cover.alt || '',
          filename: buildIgFilename(postInfo.author, shortcode || Date.now(), 'mp4', w, h, 0),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
      } else if (shortcode) {
        items.push({
          id: `ig:video:${shortcode}`,
          kind: 'video',
          engine: 'mse',
          isPrimaryVideo:
            (routeCtx.mode === 'post' && video === bestPostVideo) ||
            (routeCtx.mode === 'reels' && shortcode === routeCtx.activeShortcode) ||
            (routeCtx.mode === 'story' && video === bestStoryVideo),
          url: canonicalUrl,
          previewUrl: validPoster,
          posterUrl: validPoster,
          hlsUrl: '',
          mimeType: 'video/mp4',
          ext: 'mp4',
          width: w,
          height: h,
          durationMs: durMs,
          variants: buildIgMsePresets(),
          source: 'ig-dom',
          site: 'instagram.com',
          author: postInfo.author || '',
          authorName: '',
          postId: shortcode,
          postUrl: canonicalUrl,
          caption: cover.alt || '',
          filename: buildIgFilename(postInfo.author, shortcode, 'mp4', w, h, 0),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
      }
    }

    // 2. Profile / Explore post-card links (/cazetv/reel/<id>/, /cazetv/p/<id>/)
    if (routeCtx.mode === 'profile' || routeCtx.mode === 'explore') {
      const anchors = scopeRoot.querySelectorAll?.('a[href]') || [];
      const seenCardIds = new Set();
      for (const a of anchors) {
        const href = a.getAttribute?.('href') || a.href || '';
        const parsed = U.safeParseUrl(href, 'https://www.instagram.com');
        if (!parsed) continue;
        const info = U.extractInstagramPostInfo(parsed.href);
        if (!info || !info.shortcode || info.routeKind === 'story') continue;
        if (seenCardIds.has(info.shortcode)) continue;
        seenCardIds.add(info.shortcode);

        const cover = pickCoverImgFromScope(a, null);
        if (!cover.url) continue;
        usedAsPosterImgs.add(cover.img);

        if (knownPostShortcodes.has(info.shortcode) || knownVideoShortcodes.has(info.shortcode)) {
          continue;
        }
        const stem = U.extractInstagramImageStem(cover.url);
        if (stem && knownImageStems.has(stem)) continue;

        const isVideoCard =
          info.routeKind === 'reel' ||
          info.routeKind === 'tv' ||
          Boolean(a.querySelector?.('svg[aria-label*="Clip" i], svg[aria-label*="Reel" i], svg[aria-label*="Vídeo" i], svg[aria-label*="Video" i]'));

        const cardAuthor = info.author || routeCtx.profileUser || '';
        if (isVideoCard) {
          items.push({
            id: `ig:video:${info.shortcode}`,
            kind: 'video',
            engine: 'mse',
            isPrimaryVideo: false,
            url: info.canonicalUrl,
            previewUrl: cover.url,
            posterUrl: cover.url,
            hlsUrl: '',
            mimeType: 'video/mp4',
            ext: 'mp4',
            width: cover.width,
            height: cover.height,
            durationMs: 0,
            variants: buildIgMsePresets(),
            source: 'ig-grid',
            site: 'instagram.com',
            author: cardAuthor,
            authorName: '',
            postId: info.shortcode,
            postUrl: info.canonicalUrl,
            caption: cover.alt || '',
            filename: buildIgFilename(cardAuthor, info.shortcode, 'mp4', cover.width, cover.height, 0),
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: getOrder(),
            discoveredAt: Date.now(),
          });
        } else {
          const ext = U.getExtensionFromUrlOrMime(cover.url) || 'jpg';
          items.push({
            id: `ig:img:${info.shortcode}`,
            kind: 'image',
            url: cover.url,
            previewUrl: cover.url,
            posterUrl: '',
            hlsUrl: '',
            mimeType: ext === 'webp' ? 'image/webp' : 'image/jpeg',
            ext,
            width: cover.width,
            height: cover.height,
            durationMs: 0,
            variants: [{ url: cover.url, label: U.formatDimensions(cover.width, cover.height) || 'Original', width: cover.width, height: cover.height }],
            source: 'ig-grid',
            site: 'instagram.com',
            author: cardAuthor,
            authorName: '',
            postId: info.shortcode,
            postUrl: info.canonicalUrl,
            caption: cover.alt || '',
            filename: buildIgFilename(cardAuthor, info.shortcode, ext, cover.width, cover.height, 0),
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: getOrder(),
            discoveredAt: Date.now(),
          });
        }
      }
    }

    // 3. Post photos in DOM (fallback when GraphQL hasn't populated the image yet; skipped on /reels/ feed)
    const imgs = routeCtx.mode === 'reels' ? [] : (scopeRoot.querySelectorAll?.('img') || []);
    for (const img of imgs) {
      if (usedAsPosterImgs.has(img) || isAudioOrAvatarImg(img)) continue;
      if (typeof img.closest === 'function' && img.closest('header, nav, [role="navigation"]')) continue;

      const srcset = img.getAttribute?.('srcset') || '';
      const bestParsed = srcset ? U.parseSrcsetBest(srcset, routeCtx.pageUrl) : null;
      const rawSrc = bestParsed?.url || img.currentSrc || img.getAttribute?.('src') || '';
      if (!rawSrc || rawSrc.startsWith('blob:') || U.isIgnoredMediaUrl(rawSrc) || U.isAuxiliaryAssetUrl(rawSrc)) {
        continue;
      }

      const natW = img.naturalWidth || 0;
      const natH = img.naturalHeight || 0;
      const rect = img.getBoundingClientRect?.() || { width: 0, height: 0 };
      const rw = Math.round(rect.width) || 0;
      const rh = Math.round(rect.height) || 0;
      const w = natW || bestParsed?.width || rw;
      const h = natH || rh;
      if ((natW > 0 && natW < 150) || (rw > 0 && rw < 100 && rh > 0 && rh < 100)) continue;

      const stem = U.extractInstagramImageStem(rawSrc);
      if (stem && knownImageStems.has(stem)) continue;

      const article = img.closest?.('article, [role="dialog"]');
      if (!article && routeCtx.mode === 'feed') continue;
      const postInfo = extractPostInfoFromDomContainer(article, routeCtx);
      const shortcode = postInfo.shortcode;
      if (routeCtx.mode === 'post' && routeCtx.activeShortcode && shortcode && shortcode !== routeCtx.activeShortcode) {
        continue;
      }

      const ext = U.getExtensionFromUrlOrMime(rawSrc) || 'jpg';
      const id = stem ? `ig:img:stem:${stem}` : U.normalizeUrlKey(rawSrc);
      items.push({
        id,
        kind: 'image',
        url: rawSrc,
        previewUrl: img.currentSrc || rawSrc,
        posterUrl: '',
        hlsUrl: '',
        mimeType: ext === 'webp' ? 'image/webp' : ext === 'png' ? 'image/png' : 'image/jpeg',
        ext,
        width: w,
        height: h,
        durationMs: 0,
        variants: bestParsed?.variants?.length ? bestParsed.variants : [{ url: rawSrc, label: U.formatDimensions(w, h) || 'Original', width: w, height: h }],
        source: 'ig-dom',
        site: 'instagram.com',
        author: postInfo.author || '',
        authorName: '',
        postId: shortcode || '',
        postUrl: postInfo.postUrl || routeCtx.pageUrl || 'https://www.instagram.com/',
        caption: img.getAttribute?.('alt') || '',
        filename: buildIgFilename(postInfo.author, shortcode || stem || Date.now(), ext, w, h, 0),
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    return items;
  }

  root.IBaixadorInstagramAdapter = {
    isInstagramHost,
    getActiveRouteContext,
    extractPostInfoFromDomContainer,
    buildIgMsePresets,
    normalizePostRecord,
    scanDom,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
