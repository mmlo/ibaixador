(function initSunoAdapter(root) {
  'use strict';

  const U = root.IBaixadorUtils;

  function isSunoHost(hostname) {
    return U.isSunoHostname(hostname || (typeof location !== 'undefined' ? location.hostname : ''));
  }

  const PROTECTED_HOSTS = [
    'd2lwuy8qc234o3.cloudfront.net',
    'cdn1.suno.ai',
    'cdn2.suno.ai',
    'cdn-o.suno.ai',
    'cdn-o.suno.com',
  ];

  function isUnencryptedSunoAudioUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return false;
    const u = U.safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false;
    if (U.isIgnoredMediaUrl(u.href)) return false;
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (U.matchesDomain(host, 'suno.com') && path.includes('/api/forbidden')) return false;
    if (host === 'd2lwuy8qc234o3.cloudfront.net' && path.startsWith('/1/clip/')) return false;
    if (U.matchesDomain(host, 'cdn-o.suno.ai') || U.matchesDomain(host, 'cdn-o.suno.com')) return false;
    if (/\.(?:mp3|m4a|wav|ogg|opus|flac|aac|mp4|webm)$/i.test(path)) return true;
    const classified = U.classifyMediaUrl(u.href);
    return classified === 'audio' || classified === 'video';
  }

  function isProtectedSunoAudioUrl(urlString) {
    const u = U.safeParseUrl(urlString || '');
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false;
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (U.matchesDomain(host, 'suno.com') && path.includes('/api/forbidden')) return true;
    if (host === 'd2lwuy8qc234o3.cloudfront.net' && path.startsWith('/1/clip/')) return true;
    return PROTECTED_HOSTS.some((h) => U.matchesDomain(host, h)) && /\.(?:m4a|mp3)(?:[?#]|$)/i.test(path);
  }

  // Suno ships AES-CTR encrypted m4a/mp3 for most clips; the player unwraps the
  // per-clip key via /api/mango/rights. Collect those sources so the download
  // pipeline can decrypt them (see shared/suno-decrypt.js).
  function collectProtectedAudioSources(clip, id) {
    const sources = [];
    const seen = new Set();
    const push = (url, trusted = false) => {
      const value = typeof url === 'string' ? url : '';
      if (!value || seen.has(value)) return;
      // /api/forbidden has no extension and answers 403 without session cookies;
      // the downloader already retries it on its own as a last resort.
      if (value.includes('/api/forbidden')) return;
      if (!trusted && !isProtectedSunoAudioUrl(value)) return;
      seen.add(value);
      sources.push(value);
    };

    for (const media of Array.isArray(clip.mediaUrls) ? clip.mediaUrls : []) {
      if (media && typeof media === 'object') push(media.url);
    }
    if (id) {
      // Same CDN candidates the player falls back to; harmless when the clip
      // turns out to be public (the bytes are sniffed before any decrypting).
      push(`https://d2lwuy8qc234o3.cloudfront.net/1/clip/${id}.m4a`, true);
      push(`https://cdn1.suno.ai/${id}.mp3`, true);
    }
    push(clip.audioUrl);
    return sources;
  }

  function describeMediaSource(url) {
    const path = (() => {
      try {
        return new URL(url).pathname.toLowerCase();
      } catch {
        return '';
      }
    })();
    if (path.endsWith('.mp3')) return { ext: 'mp3', mimeType: 'audio/mpeg' };
    if (path.endsWith('.wav')) return { ext: 'wav', mimeType: 'audio/wav' };
    if (path.endsWith('.ogg')) return { ext: 'ogg', mimeType: 'audio/ogg' };
    if (path.endsWith('.flac')) return { ext: 'flac', mimeType: 'audio/flac' };
    if (path.endsWith('.mp4')) return { ext: 'mp4', mimeType: 'video/mp4' };
    return { ext: 'm4a', mimeType: 'audio/mp4' };
  }

  function buildSunoFilename(title, id, ext) {
    const cleanTitle = U.sanitizeSegment(title || 'suno_song') || 'suno_song';
    const cleanId = U.sanitizeSegment(String(id || Date.now())).slice(0, 12);
    return U.sanitizeFilename(`${cleanTitle}_${cleanId}.${ext}`, ext);
  }

  function normalizeClipRecord(clip, nextOrderFn) {
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => 0);
    if (!clip || typeof clip !== 'object' || !clip.id) {
      return { items: [], protectedDetected: false };
    }

    const id = String(clip.id).toLowerCase();
    const title = String(clip.title || '').trim() || `Suno_${id.slice(0, 8)}`;
    const author = String(clip.author || '').trim();
    const authorName = String(clip.authorName || '').trim();
    const tags = String(clip.tags || '').trim();
    const durationMs = Number(clip.durationMs) || 0;
    const posterUrl = clip.imageLargeUrl && !U.isIgnoredMediaUrl(clip.imageLargeUrl)
      ? String(clip.imageLargeUrl)
      : (clip.imageUrl && !U.isIgnoredMediaUrl(clip.imageUrl) ? String(clip.imageUrl) : '');
    const postUrl = `https://suno.com/song/${encodeURIComponent(id)}`;

    let audioUrl = '';
    let audioMime = '';
    if (isUnencryptedSunoAudioUrl(clip.audioUrl)) {
      audioUrl = String(clip.audioUrl);
    }

    const mediaUrls = Array.isArray(clip.mediaUrls) ? clip.mediaUrls : [];
    let protectedDetected = Boolean(
      typeof clip.audioUrl === 'string' && clip.audioUrl.includes('/api/forbidden')
    );

    for (const entry of mediaUrls) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.encoding || (typeof entry.url === 'string' && entry.url.includes('d2lwuy8qc234o3.cloudfront.net/1/clip/'))) {
        protectedDetected = true;
        continue;
      }
      if (!audioUrl && !entry.encoding && isUnencryptedSunoAudioUrl(entry.url)) {
        audioUrl = String(entry.url);
        audioMime = String(entry.contentType || '');
      }
    }

    const items = [];
    if (protectedDetected) {
      // Protected audio source detected: collect available sources for the audio pipeline.
      const sources = collectProtectedAudioSources(clip, id);
      if (sources.length > 0) {
        const primary = sources[0];
        const { ext, mimeType } = describeMediaSource(primary);
        items.push({
          id: `suno:audio:${id}`,
          kind: 'audio',
          url: primary,
          previewUrl: posterUrl,
          posterUrl,
          hlsUrl: '',
          mimeType,
          ext,
          width: 0,
          height: 0,
          durationMs,
          variants: sources.map((sourceUrl) => {
            const described = describeMediaSource(sourceUrl);
            return {
              url: sourceUrl,
              label: described.ext.toUpperCase(),
              mimeType: described.mimeType,
            };
          }),
          source: clip.source || 'suno-api',
          site: 'suno.com',
          author,
          authorName,
          tags,
          postId: id,
          postUrl,
          caption: title,
          filename: buildSunoFilename(title, id, ext),
          needsResolve: false,
          isAuxiliary: false,
          sunoClipId: id,
          sunoEncrypted: true,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
      }
    } else if (audioUrl) {
      const ext = U.getExtensionFromUrlOrMime(audioUrl, audioMime) || 'mp3';
      items.push({
        id: `suno:audio:${id}`,
        kind: 'audio',
        url: audioUrl,
        previewUrl: posterUrl,
        posterUrl,
        hlsUrl: '',
        mimeType: audioMime || (ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg'),
        ext,
        width: 0,
        height: 0,
        durationMs,
        variants: [{ url: audioUrl, label: ext.toUpperCase(), mimeType: audioMime || 'audio/mpeg' }],
        source: clip.source || 'suno-api',
        site: 'suno.com',
        author,
        authorName,
        tags,
        postId: id,
        postUrl,
        caption: title,
        filename: buildSunoFilename(title, id, ext),
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    if (clip.videoUrl && isUnencryptedSunoAudioUrl(clip.videoUrl)) {
      const vExt = U.getExtensionFromUrlOrMime(clip.videoUrl) || 'mp4';
      items.push({
        id: `suno:video:${id}`,
        kind: 'video',
        url: String(clip.videoUrl),
        previewUrl: posterUrl,
        posterUrl,
        hlsUrl: '',
        mimeType: 'video/mp4',
        ext: vExt,
        width: 0,
        height: 0,
        durationMs,
        variants: [{ url: String(clip.videoUrl), label: 'MP4', mimeType: 'video/mp4' }],
        source: clip.source || 'suno-api',
        site: 'suno.com',
        author,
        authorName,
        tags,
        postId: id,
        postUrl,
        caption: title,
        filename: buildSunoFilename(title, id, vExt),
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    } else if (clip.videoUrl && isProtectedSunoAudioUrl(clip.videoUrl)) {
      const vExt = U.getExtensionFromUrlOrMime(clip.videoUrl) || 'mp4';
      items.push({
        id: `suno:video:${id}`,
        kind: 'video',
        url: String(clip.videoUrl),
        previewUrl: posterUrl,
        posterUrl,
        hlsUrl: '',
        mimeType: 'video/mp4',
        ext: vExt,
        width: 0,
        height: 0,
        durationMs,
        variants: [{ url: String(clip.videoUrl), label: 'MP4', mimeType: 'video/mp4' }],
        source: clip.source || 'suno-api',
        site: 'suno.com',
        author,
        authorName,
        tags,
        postId: id,
        postUrl,
        caption: title,
        filename: buildSunoFilename(title, id, vExt),
        needsResolve: false,
        isAuxiliary: false,
        sunoClipId: id,
        sunoEncrypted: true,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    return { items, protectedDetected: protectedDetected && !items.some((it) => it.kind === 'audio') };
  }

  const SONG_LINK_SELECTOR = 'a[href*="/song/"]';
  const SONG_ID_IN_URL_RE = /\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

  function cleanTitle(raw, fallback) {
    let value = String(raw || '').replace(/\s+/g, ' ').trim();
    const quotedMatch = value.match(/^Play\s+"([^"]+)"(?:\s+by\s+.+)?$/i);
    if (quotedMatch) {
      value = quotedMatch[1].trim();
    } else {
      const playMatch = value.match(/^Play\s+(.+)$/i);
      if (playMatch) {
        value = playMatch[1].trim();
        const byIdx = value.lastIndexOf(' by ');
        if (byIdx > 0) value = value.slice(0, byIdx).trim();
      }
    }
    return value || fallback;
  }

  const STOP_CONTAINER_TAGS = new Set(['BODY', 'HTML', 'MAIN', 'SECTION', 'UL', 'OL', 'NAV']);

  function countDistinctSongsInNode(node) {
    const links = node?.querySelectorAll?.(SONG_LINK_SELECTOR);
    if (!links || links.length < 2) return links ? links.length : 0;
    const ids = new Set();
    for (const a of links) {
      const m = String(a.getAttribute?.('href') || a.href || '').match(SONG_ID_IN_URL_RE);
      if (m) {
        ids.add(m[1].toLowerCase());
        if (ids.size > 1) return ids.size;
      }
    }
    return ids.size;
  }

  function closestMatching(node, selector, maxDepth = 6) {
    let current = node;
    for (let depth = 0; depth < maxDepth && current; depth++) {
      const tag = String(current.tagName || '').toUpperCase();
      if (depth > 0 && (STOP_CONTAINER_TAGS.has(tag) || countDistinctSongsInNode(current) > 1)) {
        return null;
      }
      if (current.querySelector?.(selector)) return current;
      current = current.parentElement;
    }
    return null;
  }

  // Grids, feeds, playlists and "related" rails only expose links + cover art:
  // the clip ids are right there in the anchors, so every listed track can be
  // served by the same download/decrypt pipeline.
  function scanSongLinks(existingIds, getOrder, onlySongId = '') {
    const found = [];
    const seen = new Set();
    const anchors = document.querySelectorAll?.(SONG_LINK_SELECTOR) || [];

    for (const anchor of anchors) {
      if (found.length >= 200) break;
      const href = anchor.getAttribute?.('href') || anchor.href || '';
      const match = String(href).match(SONG_ID_IN_URL_RE);
      if (!match) continue;
      const id = match[1].toLowerCase();
      if (onlySongId && id !== onlySongId) continue;
      if (seen.has(id) || existingIds?.has?.(`suno:audio:${id}`)) continue;
      seen.add(id);

      const posterHolder = closestMatching(anchor, 'img[src*="cdn2.suno.ai/"], img[src*="cdn1.suno.ai/"], img[data-src*="cdn2.suno.ai/"]');
      const img = posterHolder?.querySelector?.('img[src*="cdn2.suno.ai/"], img[src*="cdn1.suno.ai/"], img[data-src*="cdn2.suno.ai/"]');
      const rawPoster = img ? (img.currentSrc || img.getAttribute?.('src') || img.getAttribute?.('data-src') || '') : '';
      const poster = rawPoster ? rawPoster.replace(/\?width=\d+$/, '') : '';
      const card = closestMatching(anchor, 'a[href^="/@"]') || posterHolder || anchor;
      const authorAnchor = card?.querySelector?.('a[href^="/@"]');
      const authorHandle = authorAnchor?.getAttribute?.('href')?.replace(/^\/@/, '').split(/[/?#]/)[0] || '';
      const authorName = String(authorAnchor?.textContent || '').replace(/\s+/g, ' ').trim();
      let title = cleanTitle(anchor.textContent || img?.getAttribute?.('alt'), `Suno ${id.slice(0, 8)}`);
      // Card headers read "Title by author"; keep just the track name.
      for (const suffix of [authorName, authorHandle]) {
        if (!suffix) continue;
        const tail = ` by ${suffix}`;
        if (title.toLowerCase().endsWith(tail.toLowerCase())) {
          title = title.slice(0, -tail.length).trim();
          break;
        }
      }
      title = title.replace(/\s*\|\s*Suno\s*$/i, '').trim() || `Suno ${id.slice(0, 8)}`;
      const sourceUrl = `https://d2lwuy8qc234o3.cloudfront.net/1/clip/${id}.m4a`;

      found.push({
        id: `suno:audio:${id}`,
        kind: 'audio',
        url: sourceUrl,
        previewUrl: poster,
        posterUrl: poster,
        hlsUrl: '',
        mimeType: 'audio/mp4',
        ext: 'm4a',
        width: 0,
        height: 0,
        durationMs: 0,
        variants: [
          { url: sourceUrl, label: 'M4A', mimeType: 'audio/mp4' },
          { url: `https://cdn1.suno.ai/${id}.mp3`, label: 'MP3', mimeType: 'audio/mpeg' },
        ],
        source: 'suno-dom',
        site: 'suno.com',
        author: authorHandle,
        authorName,
        tags: '',
        postId: id,
        postUrl: `https://suno.com/song/${id}`,
        caption: title,
        filename: buildSunoFilename(title, id, 'm4a'),
        needsResolve: false,
        isAuxiliary: false,
        sunoClipId: id,
        sunoEncrypted: true,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }
    return found;
  }

  function clipIdFromMediaUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return '';
    if (!/^https?:\/\//i.test(urlString)) return '';
    const u = U.safeParseUrl(urlString);
    if (!u) return '';
    const host = u.hostname.toLowerCase();
    const path = u.pathname;
    const isSunoCdn =
      host === 'cdn1.suno.ai' ||
      host === 'cdn2.suno.ai' ||
      host === 'cdn-o.suno.ai' ||
      host === 'cdn-o.suno.com' ||
      U.matchesDomain(host, 'suno.com');
    const isClipCdn = host === 'd2lwuy8qc234o3.cloudfront.net' && path.startsWith('/1/clip/');
    if (!isSunoCdn && !isClipCdn) return '';
    const match = path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    return match ? match[1].toLowerCase() : '';
  }

  function scanMediaTags(existingIds, getOrder, onlySongId = '') {
    const found = [];
    const videos = document.querySelectorAll?.('video') || [];
    for (const video of videos) {
      if (found.length >= 80) break;
      const sources = [video.currentSrc, video.getAttribute?.('src')];
      for (const s of video.querySelectorAll?.('source') || []) sources.push(s.getAttribute?.('src') || s.src);
      for (const src of sources.filter(Boolean)) {
        const id = clipIdFromMediaUrl(src);
        if (!id) continue;
        if (onlySongId && id !== onlySongId) continue;
        if (existingIds?.has?.(`suno:video:${id}`)) break;
        const poster = video.getAttribute?.('poster') || '';
        const isEncrypted = isProtectedSunoAudioUrl(src);
        found.push({
          id: `suno:video:${id}`,
          kind: 'video',
          url: src,
          previewUrl: poster,
          posterUrl: poster,
          hlsUrl: '',
          mimeType: 'video/mp4',
          ext: 'mp4',
          width: video.videoWidth || 0,
          height: video.videoHeight || 0,
          durationMs: Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : 0,
          variants: [{ url: src, label: 'MP4', mimeType: 'video/mp4' }],
          source: 'suno-dom',
          site: 'suno.com',
          author: '',
          authorName: '',
          tags: '',
          postId: id,
          postUrl: `https://suno.com/song/${id}`,
          caption: cleanTitle(video.getAttribute?.('aria-label'), `Suno ${id.slice(0, 8)}`),
          filename: buildSunoFilename(`Suno ${id.slice(0, 8)}`, id, 'mp4'),
          needsResolve: false,
          isAuxiliary: false,
          sunoClipId: isEncrypted ? id : '',
          sunoEncrypted: isEncrypted,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
        break;
      }
    }
    return found;
  }

  function scanDom(nextOrderFn, existingIds) {
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);
    const pageUrl = typeof location !== 'undefined' ? location.href : 'https://suno.com/';
    const songMatch = (typeof location !== 'undefined' ? location.pathname : '').match(
      /^\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i
    );
    const pageSongId = songMatch ? songMatch[1].toLowerCase() : '';

    let pagePoster = '';
    if (pageSongId) {
      const coverImgs = document.querySelectorAll?.('img[src*="cdn2.suno.ai/image_"], img[src*="cdn1.suno.ai/image_"]') || [];
      for (const img of coverImgs) {
        const rawPoster = img.currentSrc || img.getAttribute?.('src') || '';
        if (!rawPoster || U.isIgnoredMediaUrl(rawPoster)) continue;
        if (rawPoster.toLowerCase().includes(pageSongId)) {
          pagePoster = rawPoster.replace(/\?width=\d+$/, '');
          break;
        }
        if (!pagePoster) pagePoster = rawPoster.replace(/\?width=\d+$/, '');
      }
    } else {
      const coverImg = document.querySelector?.('img[src*="cdn2.suno.ai/image_"], img[src*="cdn1.suno.ai/image_"]');
      if (coverImg) {
        const rawPoster = coverImg.currentSrc || coverImg.getAttribute?.('src') || '';
        if (rawPoster && !U.isIgnoredMediaUrl(rawPoster)) {
          pagePoster = rawPoster.replace(/\?width=\d+$/, '');
        }
      }
    }

    // 1. Song cards anywhere on the page (on single /song/<uuid> pages, restrict strictly to that song ID)
    items.push(...scanSongLinks(existingIds, getOrder, pageSongId));

    // 2. <video> tags already loaded by the page (public or protected MP4)
    items.push(...scanMediaTags(existingIds, getOrder, pageSongId));

    // 3. Direct non-blob <audio> tags
    const audios = document.querySelectorAll?.('audio') || [];
    for (const audio of audios) {
      const candidates = [];
      for (const s of audio.querySelectorAll?.('source') || []) {
        const sUrl = s.getAttribute?.('src') || s.src;
        if (sUrl) candidates.push({ url: sUrl, mimeType: s.getAttribute?.('type') || '' });
      }
      const directSrc = audio.currentSrc || audio.getAttribute?.('src') || '';
      if (directSrc) candidates.unshift({ url: directSrc, mimeType: '' });

      for (const c of candidates) {
        if (!c.url || c.url.startsWith('blob:') || !isUnencryptedSunoAudioUrl(c.url)) continue;
        // Suno's player keeps a looping silence track attached to <audio>: it is
        // not an audible source and must not shadow the real clip.
        if (c.url.includes('sil-100.mp3')) continue;
        if (pageSongId) {
          const urlClipMatch = String(c.url).match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
          if (urlClipMatch && urlClipMatch[1].toLowerCase() !== pageSongId) continue;
        }
        const ext = U.getExtensionFromUrlOrMime(c.url, c.mimeType) || 'mp3';
        const durMs = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : 0;
        const title = audio.getAttribute?.('title') || audio.getAttribute?.('aria-label') || document.title || 'Suno Track';
        items.push({
          id: pageSongId ? `suno:audio:${pageSongId}` : U.normalizeUrlKey(c.url),
          kind: 'audio',
          url: c.url,
          previewUrl: pagePoster,
          posterUrl: pagePoster,
          hlsUrl: '',
          mimeType: c.mimeType || (ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg'),
          ext,
          width: 0,
          height: 0,
          durationMs: durMs,
          variants: [{ url: c.url, label: ext.toUpperCase(), mimeType: c.mimeType || 'audio/mpeg' }],
          source: 'suno-dom',
          site: 'suno.com',
          author: '',
          authorName: '',
          tags: '',
          postId: pageSongId,
          postUrl: pageSongId ? `https://suno.com/song/${pageSongId}` : pageUrl,
          caption: title,
          filename: buildSunoFilename(title, pageSongId || Date.now(), ext),
          needsResolve: false,
          isAuxiliary: false,
          orderIndex: getOrder(),
          discoveredAt: Date.now(),
        });
        break;
      }
    }

    // 4. Song page whose player streams encrypted audio (blob: src or no src).
    // Metadata capture normally already produced this item; this fallback keeps
    // tracks downloadable when the catalog API payload was not intercepted.
    const hasPageSongItem = items.some((it) => it.kind === 'audio' && it.postId === pageSongId);
    if (pageSongId && !hasPageSongItem && !existingIds?.has?.(`suno:audio:${pageSongId}`)) {
      const title = (document.title || '').replace(/\s*\|\s*Suno\s*$/i, '').trim() || `Suno ${pageSongId.slice(0, 8)}`;
      const sourceUrl = `https://d2lwuy8qc234o3.cloudfront.net/1/clip/${pageSongId}.m4a`;
      items.push({
        id: `suno:audio:${pageSongId}`,
        kind: 'audio',
        url: sourceUrl,
        previewUrl: pagePoster,
        posterUrl: pagePoster,
        hlsUrl: '',
        mimeType: 'audio/mp4',
        ext: 'm4a',
        width: 0,
        height: 0,
        durationMs: 0,
        variants: [
          { url: sourceUrl, label: 'M4A', mimeType: 'audio/mp4' },
          { url: `https://cdn1.suno.ai/${pageSongId}.mp3`, label: 'MP3', mimeType: 'audio/mpeg' },
        ],
        source: 'suno-dom',
        site: 'suno.com',
        author: '',
        authorName: '',
        tags: '',
        postId: pageSongId,
        postUrl: `https://suno.com/song/${pageSongId}`,
        caption: title,
        filename: buildSunoFilename(title, pageSongId, 'm4a'),
        needsResolve: false,
        isAuxiliary: false,
        sunoClipId: pageSongId,
        sunoEncrypted: true,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    // 5. Single song page cover art
    if (pageSongId && pagePoster) {
      const ext = U.getExtensionFromUrlOrMime(pagePoster) || 'jpg';
      items.push({
        id: `suno:cover:${pageSongId}`,
        kind: 'image',
        url: pagePoster,
        previewUrl: pagePoster,
        posterUrl: '',
        hlsUrl: '',
        mimeType: 'image/jpeg',
        ext,
        width: 0,
        height: 0,
        durationMs: 0,
        variants: [{ url: pagePoster, label: 'Original', width: 0, height: 0 }],
        source: 'suno-dom',
        site: 'suno.com',
        author: '',
        authorName: '',
        postId: pageSongId,
        postUrl: `https://suno.com/song/${pageSongId}`,
        caption: document.title || `Capa — ${pageSongId}`,
        filename: buildSunoFilename(document.title || 'cover', pageSongId, ext),
        needsResolve: false,
        isAuxiliary: false,
        orderIndex: getOrder(),
        discoveredAt: Date.now(),
      });
    }

    return items;
  }

  root.IBaixadorSunoAdapter = {
    isSunoHost,
    isUnencryptedSunoAudioUrl,
    normalizeClipRecord,
    scanDom,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
