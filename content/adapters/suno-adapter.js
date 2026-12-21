(function initSunoAdapter(root) {
  'use strict';

  const U = root.IBaixadorUtils;

  function isSunoHost(hostname) {
    return U.isSunoHostname(hostname || (typeof location !== 'undefined' ? location.hostname : ''));
  }

  function isUnencryptedSunoAudioUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return false;
    const u = U.safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false;
    if (U.isIgnoredMediaUrl(u.href)) return false;
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (host.includes('suno.com') && path.includes('/api/forbidden')) return false;
    if (host === 'd2lwuy8qc234o3.cloudfront.net' && path.startsWith('/1/clip/')) return false;
    return true;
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

    const id = String(clip.id);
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
    if (audioUrl) {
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
    }

    return { items, protectedDetected: !audioUrl && protectedDetected };
  }

  function scanDom(nextOrderFn) {
    const items = [];
    const getOrder = typeof nextOrderFn === 'function' ? nextOrderFn : (() => items.length);
    const pageUrl = typeof location !== 'undefined' ? location.href : 'https://suno.com/';
    const songMatch = (typeof location !== 'undefined' ? location.pathname : '').match(/^\/song\/([A-Za-z0-9-]{8,})/);
    const pageSongId = songMatch ? songMatch[1] : '';

    const coverImg = document.querySelector?.('img[src*="cdn2.suno.ai/image_"], img[src*="cdn1.suno.ai/image_"]');
    let pagePoster = '';
    if (coverImg) {
      const rawPoster = coverImg.currentSrc || coverImg.getAttribute?.('src') || '';
      if (rawPoster && !U.isIgnoredMediaUrl(rawPoster)) {
        pagePoster = rawPoster.replace(/\?width=\d+$/, '');
      }
    }

    // 1. Direct non-blob <audio> tags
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

    // 2. Single song page cover art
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
