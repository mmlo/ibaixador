(function initXAdapter(root) {
  'use strict';

  const U = root.IBaixadorUtils;

  function isXHost(hostname) {
    return U.isXHostname(hostname || (typeof location !== 'undefined' ? location.hostname : ''));
  }

  function extractPostInfoFromElement(el) {
    const out = { postUrl: '', postId: '', author: '' };
    if (!el || typeof el.closest !== 'function') return out;

    const directLink = el.closest('a[href*="/status/"]');
    const article = el.closest('[role="article"], article');
    const link = directLink || (article ? article.querySelector('a[href*="/status/"]') : null);

    if (link) {
      const href = (link.getAttribute('href') || '').trim();
      const m = href.match(/^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com)?\/([^/?#]+)\/status\/(\d+)/i);
      if (m) {
        out.author = m[1] !== 'i' ? m[1] : '';
        out.postId = m[2];
        out.postUrl = `https://x.com/${m[1]}/status/${m[2]}`;
      }
    }

    if (!out.author && typeof location !== 'undefined') {
      const pathMatch = location.pathname.match(/^\/([A-Za-z0-9_]{1,30})(?:\/|$)/);
      const reserved = new Set([
        'home', 'explore', 'notifications', 'messages', 'i', 'search', 'compose',
        'settings', 'bookmarks', 'lists', 'communities', 'jobs', 'grok', 'tos',
        'privacy', 'login', 'signup', 'intent', 'hashtag', 'logout',
      ]);
      if (pathMatch && !reserved.has(pathMatch[1].toLowerCase())) {
        out.author = pathMatch[1];
      }
    }

    return out;
  }

  function buildXFilename(author, postId, mediaId, ext, width, height) {
    const a = U.sanitizeSegment(author || 'x');
    const idPart = U.sanitizeSegment(postId || mediaId || String(Date.now()));
    const dimPart = width > 0 && height > 0 ? `_${width}x${height}` : '';
    return U.sanitizeFilename(`${a}_${idPart}${dimPart}.${ext}`, ext);
  }

  function buildVariantLabel(url, bitrate, width, height) {
    let w = Number(width) || 0;
    let h = Number(height) || 0;
    if (!w || !h) {
      const dims = U.parseDimensionsFromUrl(url);
      w = dims.width;
      h = dims.height;
    }
    const dimText = U.formatDimensions(w, h);
    const rateText = U.formatBitrate(bitrate);
    if (dimText && rateText) return `${dimText} · ${rateText}`;
    if (dimText) return dimText;
    if (rateText) return rateText;
    return 'MP4';
  }

  function normalizeRawRecord(raw, orderIndex) {
    if (!raw || typeof raw !== 'object') return null;

    const site = 'x.com';
    const author = raw.author || '';
    const postId = String(raw.postId || '').replace(/\D+/g, '');
    const safeExpanded = U.isSafeHttpUrl(raw.expandedUrl) ? raw.expandedUrl : '';
    const postUrl = postId ? `https://x.com/${author || 'i'}/status/${postId}` : safeExpanded;
    const caption = raw.caption || '';
    const xType = raw.xType || 'photo';

    if (xType === 'photo') {
      const rawUrl = raw.mediaUrlHttps || '';
      if (!rawUrl || U.isIgnoredMediaUrl(rawUrl)) return null;
      const upgraded = U.upgradeXImageUrl(rawUrl);
      const xKey = U.extractXMediaKey(rawUrl);
      const mediaId = (upgraded && upgraded.mediaId) || (xKey && xKey.mediaId) || raw.mediaId;
      if (!mediaId && !rawUrl) return null;

      const ext = (upgraded && upgraded.ext) || U.getExtensionFromUrlOrMime(rawUrl) || 'jpg';
      const url = (upgraded && upgraded.origUrl) || rawUrl;
      const previewUrl = (upgraded && upgraded.previewUrl) || rawUrl;
      const id = mediaId ? `x:photo:${mediaId}` : U.normalizeUrlKey(url);

      return {
        id,
        kind: 'image',
        url,
        previewUrl,
        posterUrl: '',
        hlsUrl: '',
        mimeType: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg',
        ext,
        width: Number(raw.width) || 0,
        height: Number(raw.height) || 0,
        durationMs: 0,
        variants: [{ url, label: 'Original', width: Number(raw.width) || 0, height: Number(raw.height) || 0 }],
        source: raw.source || 'graphql',
        site,
        author,
        authorName: raw.authorName || '',
        postId,
        postUrl,
        caption,
        filename: buildXFilename(author, postId, mediaId, ext, raw.width, raw.height),
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: orderIndex ?? 0,
        discoveredAt: Date.now(),
      };
    }

    if (xType === 'animated_gif') {
      const allVariants = Array.isArray(raw.variants) ? raw.variants : [];
      const mp4s = allVariants
        .filter((v) => v && v.url && !U.isIgnoredMediaUrl(v.url) && ((v.contentType || '').includes('mp4') || v.url.includes('.mp4')))
        .map((v) => {
          const dims = U.parseDimensionsFromUrl(v.url);
          return {
            url: v.url,
            bitrate: Number(v.bitrate) || 0,
            width: dims.width || Number(raw.width) || 0,
            height: dims.height || Number(raw.height) || 0,
            label: 'GIF (MP4)',
            mimeType: 'video/mp4',
          };
        })
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

      const best = mp4s[0];
      const posterUrl = raw.mediaUrlHttps || '';
      const xKey = U.extractXMediaKey((best && best.url) || posterUrl);
      const mediaId = (xKey && xKey.mediaId) || raw.mediaId;
      if (!best && !posterUrl) return null;

      const id = mediaId ? `x:gif:${mediaId}` : U.normalizeUrlKey(best ? best.url : posterUrl);
      return {
        id,
        kind: 'gif',
        url: best ? best.url : posterUrl,
        previewUrl: best ? best.url : posterUrl,
        posterUrl,
        hlsUrl: '',
        mimeType: best ? 'video/mp4' : 'image/jpeg',
        ext: best ? 'mp4' : 'jpg',
        width: Number(raw.width) || (best && best.width) || 0,
        height: Number(raw.height) || (best && best.height) || 0,
        durationMs: Number(raw.durationMs) || 0,
        variants: mp4s,
        source: raw.source || 'graphql',
        site,
        author,
        authorName: raw.authorName || '',
        postId,
        postUrl,
        caption,
        filename: buildXFilename(author, postId, mediaId, best ? 'mp4' : 'jpg', raw.width, raw.height),
        needsResolve: !best,
        isAuxiliary: false,
        orderIndex: orderIndex ?? 0,
        discoveredAt: Date.now(),
      };
    }

    // Video
    const allVariants = Array.isArray(raw.variants) ? raw.variants : [];
    const mp4Variants = allVariants
      .filter((v) => v && v.url && !U.isIgnoredMediaUrl(v.url) && ((v.contentType || '').toLowerCase().includes('mp4') || /\.mp4(?:[?#]|$)/i.test(v.url)))
      .map((v) => {
        const dims = U.parseDimensionsFromUrl(v.url);
        const w = dims.width || Number(raw.width) || 0;
        const h = dims.height || Number(raw.height) || 0;
        return {
          url: v.url,
          bitrate: Number(v.bitrate) || 0,
          width: w,
          height: h,
          label: buildVariantLabel(v.url, v.bitrate, w, h),
          mimeType: 'video/mp4',
        };
      })
      .sort((a, b) => {
        if ((b.bitrate || 0) !== (a.bitrate || 0)) return (b.bitrate || 0) - (a.bitrate || 0);
        return (b.width * b.height) - (a.width * a.height);
      });

    const hlsVariant = allVariants.find(
      (v) => v && v.url && ((v.contentType || '').toLowerCase().includes('mpegurl') || v.url.includes('.m3u8'))
    );

    const bestMp4 = mp4Variants[0] || null;
    const posterUrl = raw.mediaUrlHttps || '';
    const primaryUrl = bestMp4 ? bestMp4.url : (hlsVariant ? hlsVariant.url : posterUrl);
    const xKey = U.extractXMediaKey(primaryUrl) || U.extractXMediaKey(posterUrl);
    const mediaId = (xKey && xKey.mediaId) || raw.mediaId;
    if (!primaryUrl && !mediaId) return null;

    const ext = bestMp4 ? 'mp4' : (hlsVariant ? 'm3u8' : 'jpg');
    const width = (bestMp4 && bestMp4.width) || Number(raw.width) || 0;
    const height = (bestMp4 && bestMp4.height) || Number(raw.height) || 0;
    const id = mediaId ? `x:video:${mediaId}` : U.normalizeUrlKey(primaryUrl);

    return {
      id,
      kind: 'video',
      url: primaryUrl,
      previewUrl: posterUrl || primaryUrl,
      posterUrl,
      hlsUrl: hlsVariant ? hlsVariant.url : '',
      mimeType: bestMp4 ? 'video/mp4' : (hlsVariant ? 'application/x-mpegURL' : ''),
      ext,
      width,
      height,
      durationMs: Number(raw.durationMs) || 0,
      variants: mp4Variants,
      source: raw.source || 'graphql',
      site,
      author,
      authorName: raw.authorName || '',
      postId,
      postUrl,
      caption,
      filename: buildXFilename(author, postId, mediaId, ext, width, height),
      needsResolve: !bestMp4 && !hlsVariant,
      isAuxiliary: false,
      orderIndex: orderIndex ?? 0,
      discoveredAt: Date.now(),
    };
  }

  function scanDom(nextOrderFn) {
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);

    // 1. Photos & Video/GIF thumbnails in DOM
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      const src = img.currentSrc || img.getAttribute('src') || '';
      if (!src || U.isIgnoredMediaUrl(src)) continue;

      const xKey = U.extractXMediaKey(src);
      const postInfo = extractPostInfoFromElement(img);
      const natW = img.naturalWidth || 0;
      const natH = img.naturalHeight || 0;

      if (xKey && xKey.kindHint === 'image') {
        const up = U.upgradeXImageUrl(src);
        const ext = (up && up.ext) || 'jpg';
        const url = (up && up.origUrl) || src;
        const previewUrl = (up && up.previewUrl) || src;
        items.push({
          id: xKey.dedupId,
          kind: 'image',
          url,
          previewUrl,
          posterUrl: '',
          hlsUrl: '',
          mimeType: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg',
          ext,
          width: natW,
          height: natH,
          durationMs: 0,
          variants: [{ url, label: 'Original', width: natW, height: natH }],
          source: 'dom',
          site: 'x.com',
          author: postInfo.author,
          authorName: '',
          postId: postInfo.postId,
          postUrl: postInfo.postUrl,
          caption: (img.alt && img.alt !== 'Image' && img.alt !== 'Imagem') ? img.alt : '',
          filename: buildXFilename(postInfo.author, postInfo.postId, xKey.mediaId, ext, natW, natH),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
        continue;
      }

      if (xKey && (xKey.kindHint === 'video' || xKey.kindHint === 'gif')) {
        // NEVER place amplify_video_thumb / ext_tw_video_thumb / tweet_video_thumb under Images!
        items.push({
          id: xKey.dedupId,
          kind: xKey.kindHint,
          url: src,
          previewUrl: src,
          posterUrl: src,
          hlsUrl: '',
          mimeType: '',
          ext: xKey.kindHint === 'gif' ? 'mp4' : 'mp4',
          width: natW,
          height: natH,
          durationMs: 0,
          variants: [],
          source: 'dom-poster',
          site: 'x.com',
          author: postInfo.author,
          authorName: '',
          postId: postInfo.postId,
          postUrl: postInfo.postUrl,
          caption: '',
          filename: buildXFilename(postInfo.author, postInfo.postId, xKey.mediaId, 'mp4', natW, natH),
          needsResolve: true,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
        continue;
      }

      // Auxiliary images (profile avatars, header banners, card thumbs)
      if (U.isXAuxiliaryImageUrl(src)) {
        const isBanner = src.includes('/profile_banners/');
        let highRes = U.upgradeXAvatarUrl(src);
        if (isBanner) {
          const parsedBanner = U.safeParseUrl(src);
          if (parsedBanner) {
            parsedBanner.pathname = parsedBanner.pathname.replace(/\/\d+x\d+$/, '/1500x500');
            highRes = parsedBanner.href;
          } else {
            highRes = src.replace(/\/\d+x\d+(?=[?#]|$)/, '/1500x500');
          }
        }
        const ext = U.getExtensionFromUrlOrMime(highRes) || 'jpg';
        const dims = U.parseDimensionsFromUrl(highRes);
        items.push({
          id: `x:aux:${U.normalizeUrlKey(src)}`,
          kind: 'image',
          url: highRes,
          previewUrl: highRes,
          posterUrl: '',
          hlsUrl: '',
          mimeType: ext === 'png' ? 'image/png' : 'image/jpeg',
          ext,
          width: dims.width || natW,
          height: dims.height || natH,
          durationMs: 0,
          variants: [],
          source: 'dom',
          site: 'x.com',
          author: postInfo.author,
          authorName: '',
          postId: postInfo.postId,
          postUrl: postInfo.postUrl,
          caption: img.alt || '',
          filename: U.sanitizeFilename(`${postInfo.author || 'x'}_${isBanner ? 'banner' : 'avatar'}.${ext}`, ext),
          needsResolve: false,
          isAuxiliary: true,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
      }
    }

    // 2. <video> elements in DOM
    const videos = document.querySelectorAll('video');
    for (const video of videos) {
      const poster = video.getAttribute('poster') || '';
      const src = video.currentSrc || video.getAttribute('src') || video.querySelector('source')?.src || '';
      const postInfo = extractPostInfoFromElement(video);
      const w = video.videoWidth || 0;
      const h = video.videoHeight || 0;
      const durationMs = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : 0;

      const srcKey = src && !src.startsWith('blob:') ? U.extractXMediaKey(src) : null;
      const posterKey = poster ? U.extractXMediaKey(poster) : null;
      const keyObj = srcKey || posterKey;

      if (src && !src.startsWith('blob:') && !U.isIgnoredMediaUrl(src)) {
        const kind = (keyObj && keyObj.kindHint === 'gif') || src.includes('/tweet_video/') ? 'gif' : 'video';
        const mediaId = keyObj ? keyObj.mediaId : '';
        const id = keyObj ? keyObj.dedupId : U.normalizeUrlKey(src);
        items.push({
          id,
          kind,
          url: src,
          previewUrl: poster || src,
          posterUrl: poster,
          hlsUrl: '',
          mimeType: 'video/mp4',
          ext: 'mp4',
          width: w,
          height: h,
          durationMs,
          variants: [{ url: src, label: buildVariantLabel(src, 0, w, h), width: w, height: h }],
          source: 'dom',
          site: 'x.com',
          author: postInfo.author,
          authorName: '',
          postId: postInfo.postId,
          postUrl: postInfo.postUrl,
          caption: '',
          filename: buildXFilename(postInfo.author, postInfo.postId, mediaId, 'mp4', w, h),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
      } else if (poster && posterKey) {
        items.push({
          id: posterKey.dedupId,
          kind: posterKey.kindHint,
          url: poster,
          previewUrl: poster,
          posterUrl: poster,
          hlsUrl: '',
          mimeType: '',
          ext: 'mp4',
          width: w,
          height: h,
          durationMs,
          variants: [],
          source: 'dom-poster',
          site: 'x.com',
          author: postInfo.author,
          authorName: '',
          postId: postInfo.postId,
          postUrl: postInfo.postUrl,
          caption: '',
          filename: buildXFilename(postInfo.author, postInfo.postId, posterKey.mediaId, 'mp4', w, h),
          needsResolve: true,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
      }
    }

    // 3. Performance resource entries (catches SSR-loaded photos and progressive MP4s; skipped on /status/<id> so previous tweets don't leak in)
    try {
      const onStatusRoute = typeof location !== 'undefined' && /\/status\/\d+/i.test(location.pathname || '');
      const routeCutoff = Number(globalThis.__IBX_ROUTE_RESET_PERF_TIME__) || 0;
      const rawEntries = onStatusRoute ? [] : (performance.getEntriesByType('resource') || []);
      const entries = routeCutoff > 0
        ? rawEntries.filter((e) => !Number.isFinite(e?.startTime) || e.startTime >= routeCutoff - 50)
        : rawEntries;
      for (const entry of entries) {
        const url = entry.name;
        if (!url || U.isIgnoredMediaUrl(url)) continue;
        const xKey = U.extractXMediaKey(url);
        if (!xKey) continue;
        if (xKey.kindHint === 'image') {
          const up = U.upgradeXImageUrl(url);
          if (!up) continue;
          items.push({
            id: xKey.dedupId,
            kind: 'image',
            url: up.origUrl,
            previewUrl: up.previewUrl,
            posterUrl: '',
            hlsUrl: '',
            mimeType: up.ext === 'png' ? 'image/png' : 'image/jpeg',
            ext: up.ext,
            width: 0,
            height: 0,
            durationMs: 0,
            variants: [{ url: up.origUrl, label: 'Original', width: 0, height: 0 }],
            source: 'resource',
            site: 'x.com',
            author: '',
            authorName: '',
            postId: '',
            postUrl: '',
            caption: '',
            filename: buildXFilename('', '', xKey.mediaId, up.ext, 0, 0),
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: getOrder(),
            discoveredAt: Date.now(),
          });
        } else if (url.includes('video.twimg.com') && /\.mp4(?:[?#]|$)/i.test(url)) {
          const dims = U.parseDimensionsFromUrl(url);
          items.push({
            id: xKey.dedupId,
            kind: xKey.kindHint,
            url,
            previewUrl: url,
            posterUrl: '',
            hlsUrl: '',
            mimeType: 'video/mp4',
            ext: 'mp4',
            width: dims.width,
            height: dims.height,
            durationMs: 0,
            variants: [{ url, label: buildVariantLabel(url, 0, dims.width, dims.height), width: dims.width, height: dims.height }],
            source: 'resource',
            site: 'x.com',
            author: '',
            authorName: '',
            postId: '',
            postUrl: '',
            caption: '',
            filename: buildXFilename('', '', xKey.mediaId, 'mp4', dims.width, dims.height),
            needsResolve: false,
            isAuxiliary: false,
            orderIndex: getOrder(),
            discoveredAt: Date.now(),
          });
        }
      }
    } catch {
      // Ignore performance API restrictions
    }

    return items;
  }

  root.IBaixadorXAdapter = {
    isXHost,
    normalizeRawRecord,
    scanDom,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
