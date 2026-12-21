(function initIBaixadorUtils(root) {
  'use strict';

  const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'bmp', 'ico', 'svg']);
  const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv', 'avi']);
  const AUDIO_EXTS = new Set(['mp3', 'm4a', 'wav', 'ogg', 'opus', 'flac', 'aac', 'weba']);
  const GIF_EXTS = new Set(['gif']);
  const STREAM_EXTS = new Set(['m3u8', 'mpd']);

  function safeParseUrl(urlString, baseUrl) {
    if (!urlString || typeof urlString !== 'string') return null;
    try {
      return baseUrl ? new URL(urlString, baseUrl) : new URL(urlString);
    } catch {
      return null;
    }
  }

  function isXHostname(hostname) {
    if (!hostname) return false;
    const h = hostname.toLowerCase();
    return h === 'x.com' || h.endsWith('.x.com') || h === 'twitter.com' || h.endsWith('.twitter.com');
  }

  function isYouTubeHostname(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    const h = hostname.toLowerCase();
    return (
      h === 'youtube.com' ||
      h.endsWith('.youtube.com') ||
      h === 'youtu.be' ||
      h === 'youtube-nocookie.com' ||
      h.endsWith('.youtube-nocookie.com')
    );
  }

  function isInstagramHostname(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    const h = hostname.toLowerCase();
    return h === 'instagram.com' || h.endsWith('.instagram.com') || h === 'instagr.am' || h.endsWith('.instagr.am');
  }

  function isSunoHostname(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    const h = hostname.toLowerCase();
    return h === 'suno.com' || h.endsWith('.suno.com') || h === 'suno.ai' || h.endsWith('.suno.ai');
  }

  const SUNO_CLIP_CDN_RE = /^\/1\/clip\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(m4a|mp3|mp4|wav)$/i;

  // Audio/video the Suno player streams for protected clips. The clip id lives in
  // the CDN path; `/api/forbidden` carries none and must be paired with the tab URL.
  function extractSunoProtectedMedia(urlString) {
    if (!urlString || typeof urlString !== 'string') return null;
    const u = safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
    const host = u.hostname.toLowerCase();
    if (host === 'd2lwuy8qc234o3.cloudfront.net') {
      const m = u.pathname.match(SUNO_CLIP_CDN_RE);
      if (!m) return null;
      const ext = m[2].toLowerCase();
      return { clipId: m[1].toLowerCase(), ext, isVideo: ext === 'mp4' };
    }
    if ((host === 'studio-api.prod.suno.com' || host === 'studio-api-prod.suno.com') && u.pathname.includes('/api/forbidden')) {
      return { clipId: '', ext: 'm4a', isVideo: false };
    }
    return null;
  }

  function isAudioUrlLike(urlString, mimeType = '') {
    if (mimeType && typeof mimeType === 'string') {
      const m = mimeType.toLowerCase().split(';')[0].trim();
      if (m.startsWith('audio/')) return true;
    }
    if (!urlString || typeof urlString !== 'string') return false;
    const trimmed = urlString.trim();
    if (!trimmed || trimmed.startsWith('data:image/')) return false;
    const ext = getExtensionFromUrlOrMime(trimmed, mimeType);
    if (AUDIO_EXTS.has(ext)) return true;
    return /\.(?:mp3|m4a|wav|ogg|opus|flac|aac|weba)(?:[?#]|$)/i.test(trimmed);
  }

  function isMetaCdnHostname(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    const h = hostname.toLowerCase();
    return h === 'cdninstagram.com' || h.endsWith('.cdninstagram.com') || h === 'fbcdn.net' || h.endsWith('.fbcdn.net');
  }

  function decodeMetaEfgTag(urlOrString) {
    if (!urlOrString) return null;
    try {
      let rawEfg = '';
      if (typeof urlOrString === 'string') {
        if (/^https?:\/\//i.test(urlOrString)) {
          const u = safeParseUrl(urlOrString);
          rawEfg = u ? (u.searchParams.get('efg') || '') : '';
        } else {
          rawEfg = urlOrString;
        }
      } else if (urlOrString instanceof URL) {
        rawEfg = urlOrString.searchParams.get('efg') || '';
      }
      if (!rawEfg) return null;
      let b64 = rawEfg.trim().replace(/-/g, '+').replace(/_/g, '/');
      if (b64.includes('%')) {
        try { b64 = decodeURIComponent(b64); } catch { /* ignore */ }
      }
      while (b64.length % 4 !== 0) b64 += '=';
      if (typeof atob !== 'function') return null;
      const decoded = atob(b64);
      const parsed = JSON.parse(decoded);
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        vencodeTag: String(parsed.vencode_tag || ''),
        xpvAssetId: parsed.xpv_asset_id ? String(parsed.xpv_asset_id) : '',
        durationS: Number(parsed.duration_s) || 0,
      };
    } catch {
      return null;
    }
  }

  function isVideoUrlLike(urlString, mimeType = '') {
    if (mimeType && typeof mimeType === 'string') {
      const m = mimeType.toLowerCase().split(';')[0].trim();
      if (m.startsWith('video/') || m.includes('mpegurl') || m.includes('dash+xml')) return true;
    }
    if (!urlString || typeof urlString !== 'string') return false;
    const trimmed = urlString.trim();
    if (!trimmed || trimmed.startsWith('data:image/')) return false;
    const ext = getExtensionFromUrlOrMime(trimmed, mimeType);
    if (VIDEO_EXTS.has(ext) || STREAM_EXTS.has(ext)) return true;
    return /\.(?:mp4|webm|mov|m4v|ogv|mkv|avi|m3u8|mpd)(?:[?#]|$)/i.test(trimmed);
  }

  const IG_RESERVED_PATH_SEGMENTS = new Set([
    'explore', 'accounts', 'direct', 'stories', 'audio', 'reels', 'reel', 'p', 'tv',
    'api', 'graphql', 'ajax', 'static', 'about', 'legal', 'developer', 'privacy',
    'terms', 'nametag', 'directory', 'challenge', 'oauth', 'session', 'your_activity',
  ]);

  const IG_RESERVED_SHORTCODES = new Set([
    'audio', 'videos', 'clips', 'explore', 'tagged', 'saved', 'channel', 'feed',
    'reels', 'reel', 'stories', 'profile', 'about', 'reposts',
  ]);

  function extractInstagramPostInfo(urlString) {
    const u = safeParseUrl(urlString);
    if (!u || !isInstagramHostname(u.hostname)) return null;
    const p = u.pathname || '/';

    const storyMatch = p.match(/^\/stories\/([A-Za-z0-9._]{1,40})(?:\/(\d+))?(?:\/|$)/i);
    if (storyMatch) {
      return {
        routeKind: 'story',
        shortcode: storyMatch[2] || storyMatch[1],
        author: storyMatch[1],
        canonicalUrl: storyMatch[2] ? `${u.origin}/stories/${storyMatch[1]}/${storyMatch[2]}/` : `${u.origin}/stories/${storyMatch[1]}/`,
      };
    }

    const rootMatch = p.match(/^\/(reel|reels|p|tv)\/([A-Za-z0-9_-]{5,})(?:\/|$)/i);
    if (rootMatch && !IG_RESERVED_SHORTCODES.has(rootMatch[2].toLowerCase())) {
      const seg = rootMatch[1].toLowerCase();
      const routeKind = seg === 'p' ? 'post' : seg === 'tv' ? 'tv' : 'reel';
      const canonicalSeg = seg === 'reels' ? 'reels' : routeKind === 'post' ? 'p' : routeKind === 'tv' ? 'tv' : 'reel';
      return {
        routeKind,
        shortcode: rootMatch[2],
        author: '',
        canonicalUrl: `${u.origin}/${canonicalSeg}/${rootMatch[2]}/`,
      };
    }

    const userPostMatch = p.match(/^\/([A-Za-z0-9._]{1,40})\/(reel|reels|p|tv)\/([A-Za-z0-9_-]{5,})(?:\/|$)/i);
    if (
      userPostMatch &&
      !IG_RESERVED_PATH_SEGMENTS.has(userPostMatch[1].toLowerCase()) &&
      !IG_RESERVED_SHORTCODES.has(userPostMatch[3].toLowerCase())
    ) {
      const seg = userPostMatch[2].toLowerCase();
      const routeKind = seg === 'p' ? 'post' : seg === 'tv' ? 'tv' : 'reel';
      const canonicalSeg = routeKind === 'post' ? 'p' : routeKind === 'tv' ? 'tv' : 'reel';
      return {
        routeKind,
        shortcode: userPostMatch[3],
        author: userPostMatch[1],
        canonicalUrl: `${u.origin}/${canonicalSeg}/${userPostMatch[3]}/`,
      };
    }

    return null;
  }

  function isInstagramAuxiliaryImageUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return false;
    const u = safeParseUrl(urlString);
    if (!u || !isMetaCdnHostname(u.hostname)) return false;
    const host = u.hostname.toLowerCase();
    const p = u.pathname.toLowerCase();
    if (host.startsWith('static.') || p.includes('/rsrc.php/')) return true;
    // Meta profile pic bucket suffix (-19)
    if (/\/t\d+(?:\.\d+)?-19\//i.test(p)) return true;
    const stp = (u.searchParams.get('stp') || '').toLowerCase();
    if (/\/(?:s|p)(?:32|44|48|50|64|75|96|100|150)x\d+\//i.test(p)) return true;
    if (/(?:^|_)(?:s|p)(?:32|44|48|50|64|75|96|100|150)x\d+(?:_|$)/i.test(stp)) return true;
    return false;
  }

  function extractInstagramImageStem(urlString) {
    if (!urlString || typeof urlString !== 'string') return '';
    const u = safeParseUrl(urlString);
    if (!u || !isMetaCdnHostname(u.hostname)) return '';
    if (u.pathname.includes('/o1/v/')) return '';
    const lastSeg = u.pathname.split('/').filter(Boolean).pop() || '';
    const m = lastSeg.match(/^([^/]+?)\.(?:jpe?g|webp|png|avif|heic)$/i);
    return m ? m[1] : '';
  }

  function isXVideosHostname(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    const h = hostname.toLowerCase();
    return (
      h === 'xvideos.com' ||
      h.endsWith('.xvideos.com') ||
      h === 'xvideos.es' ||
      h.endsWith('.xvideos.es') ||
      h === 'xvideos2.com' ||
      h.endsWith('.xvideos2.com') ||
      h === 'xvideos3.com' ||
      h.endsWith('.xvideos3.com') ||
      h === 'xvideos.red' ||
      h.endsWith('.xvideos.red')
    );
  }

  function extractXVideosId(urlString) {
    const u = safeParseUrl(urlString);
    if (!u) return '';
    if (!isXVideosHostname(u.hostname)) return '';
    const p = u.pathname || '';
    const dotMatch = p.match(/^\/video\.([a-z0-9]+)(?:\/|$)/i);
    if (dotMatch) return dotMatch[1];
    const numMatch = p.match(/^\/video(\d+)(?:\/|$)/i);
    if (numMatch) return numMatch[1];
    const embedMatch = p.match(/^\/embedframe\/([a-z0-9]+)(?:\/|$)/i);
    if (embedMatch) return embedMatch[1];
    return '';
  }

  function extractYouTubeVideoId(urlString) {
    const u = safeParseUrl(urlString);
    if (!u) return '';
    const host = u.hostname.toLowerCase();
    if (!isYouTubeHostname(host)) return '';

    const isValidId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{11}$/.test(s);

    if (host === 'youtu.be') {
      const seg = u.pathname.split('/').filter(Boolean)[0] || '';
      return isValidId(seg) ? seg : '';
    }

    const vParam = u.searchParams.get('v');
    if (isValidId(vParam)) return vParam;

    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(parts[0].toLowerCase())) {
      return isValidId(parts[1]) ? parts[1] : '';
    }
    return '';
  }

  const EXCLUDED_VIDEO_PATH_RE = /^\/(?:search|video\/search|videos\/search|videos-i-like|video-tags|categor(?:y|ies)|channels?|models?|pornstars?|profiles?|users?|tags?|login|signup|register|premium|playlists?|photos?|albums?|gifs?|actors?|stars?|creators?|studios?|about|privacy|terms|settings)(?:\/|$)/i;

  function parseHumanDurationMs(text) {
    if (!text || typeof text !== 'string') return 0;
    const raw = text.trim();
    if (!raw) return 0;

    // 1. ISO-8601 duration (e.g. PT15M28S, PT1H2M3S, PT57S)
    if (/^P(?:T|\d)/i.test(raw)) {
      const iso = raw.match(/^PT?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
      if (iso && (iso[1] || iso[2] || iso[3])) {
        const hrs = parseInt(iso[1] || '0', 10);
        const mins = parseInt(iso[2] || '0', 10);
        const secs = Math.round(parseFloat(iso[3] || '0'));
        const total = hrs * 3600 + mins * 60 + secs;
        return total > 0 ? total * 1000 : 0;
      }
    }

    const trimmed = raw.toLowerCase();

    // 2. Clock notation MM:SS or H:MM:SS
    if (/^\d{1,2}(?::\d{2}){1,2}$/.test(trimmed)) {
      const parts = trimmed.split(':').map((n) => parseInt(n, 10));
      if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
      let totalSec = 0;
      if (parts.length === 2) {
        if (parts[1] >= 60) return 0;
        totalSec = parts[0] * 60 + parts[1];
      } else {
        if (parts[1] >= 60 || parts[2] >= 60) return 0;
        totalSec = parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
      return totalSec > 0 ? totalSec * 1000 : 0;
    }

    // 3. Localized human strings ("57 segundos", "12 minutos", "1 h 12 min", "12m 30s")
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

  function parseQualityBadgeHeight(text) {
    if (!text || typeof text !== 'string') return 0;
    const t = text.trim().toUpperCase();
    if (!t) return 0;
    if (t.includes('4K') || t.includes('2160') || t.includes('UHD')) return 2160;
    if (t.includes('2K') || t.includes('1440')) return 1440;
    if (t.includes('1080') || t.includes('FHD')) return 1080;
    if (t.includes('720') || t === 'HD') return 720;
    if (t.includes('480')) return 480;
    if (t.includes('360')) return 360;
    return 0;
  }

  function matchVideoPageUrl(urlString) {
    const u = safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const p = u.pathname || '/';

    if (EXCLUDED_VIDEO_PATH_RE.test(p)) return null;

    const Sites = root.IBaixadorSites;
    const siteInfo = Sites && typeof Sites.resolveSiteInfo === 'function'
      ? Sites.resolveSiteInfo(host)
      : { siteKey: fallbackSiteKey(host) };
    const siteKey = siteInfo.siteKey || fallbackSiteKey(host);

    // Pornhub
    if (host === 'pornhub.com' || host.endsWith('.pornhub.com') || host === 'pornhubpremium.com' || host.endsWith('.pornhubpremium.com') || host === 'pornhub.org' || host.endsWith('.pornhub.org')) {
      if (p === '/view_video.php') {
        const vkey = u.searchParams.get('viewkey') || '';
        if (/^[A-Za-z0-9_-]{5,}$/.test(vkey)) {
          return { siteKey: 'pornhub', videoId: vkey, canonicalUrl: `${u.origin}/view_video.php?viewkey=${vkey}`, confidence: 'known' };
        }
      }
      const sh = p.match(/^\/shorties\/([A-Za-z0-9_-]{5,})(?:\/|$)/i);
      if (sh) {
        return { siteKey: 'pornhub', videoId: sh[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' };
      }
      return null;
    }

    // XVideos
    if (isXVideosHostname(host)) {
      const vid = extractXVideosId(u.href);
      return vid ? { siteKey: 'xvideos', videoId: vid, canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // XNXX
    if (host === 'xnxx.com' || host.endsWith('.xnxx.com') || host === 'xnxx.es' || host.endsWith('.xnxx.es') || host === 'xnxx2.com' || host === 'xnxx3.com') {
      const m = p.match(/^\/video-([a-z0-9]+)(?:\/|$)/i);
      return m ? { siteKey: 'xnxx', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // xHamster
    if (host === 'xhamster.com' || host.endsWith('.xhamster.com') || host === 'xhamster2.com' || host === 'xhamster3.com' || host === 'xhamster.desi') {
      const m = p.match(/^\/videos\/[^/]*-([A-Za-z0-9]{5,})(?:\/|$)/i);
      return m ? { siteKey: 'xhamster', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // RedTube
    if (host === 'redtube.com' || host.endsWith('.redtube.com') || host === 'redtube.com.br' || host.endsWith('.redtube.com.br')) {
      const m = p.match(/^\/(\d{4,})(?:\/|$)/);
      return m ? { siteKey: 'redtube', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // YouPorn
    if (host === 'youporn.com' || host.endsWith('.youporn.com')) {
      const m = p.match(/^\/watch\/(\d{4,})(?:\/|$)/i);
      return m ? { siteKey: 'youporn', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // SpankBang
    if (host === 'spankbang.com' || host.endsWith('.spankbang.com')) {
      const m = p.match(/^\/([a-z0-9]{4,})\/video(?:\/|$)/i);
      return m ? { siteKey: 'spankbang', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // Eporner
    if (host === 'eporner.com' || host.endsWith('.eporner.com')) {
      const m = p.match(/^\/(?:video-|hd-porn\/)([A-Za-z0-9]{5,})(?:\/|$)/i);
      return m ? { siteKey: 'eporner', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // Vimeo
    if (host === 'vimeo.com' || host.endsWith('.vimeo.com')) {
      const m = p.match(/^\/(?:channels\/[^/]+\/)?(\d{6,})(?:\/|$)/);
      return m ? { siteKey: 'vimeo', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // Dailymotion
    if (host === 'dailymotion.com' || host.endsWith('.dailymotion.com') || host === 'dai.ly') {
      const m = host === 'dai.ly'
        ? p.match(/^\/([A-Za-z0-9]{5,})(?:\/|$)/)
        : p.match(/^\/video\/([A-Za-z0-9]{5,})(?:\/|$)/i);
      return m ? { siteKey: 'dailymotion', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // Rumble
    if (host === 'rumble.com' || host.endsWith('.rumble.com')) {
      const m = p.match(/^\/(v[a-z0-9]{4,})(?:[-./]|$)/i);
      return m ? { siteKey: 'rumble', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // Twitch
    if (host === 'twitch.tv' || host.endsWith('.twitch.tv')) {
      const vid = p.match(/^\/videos\/(\d{5,})(?:\/|$)/i);
      if (vid) return { siteKey: 'twitch', videoId: vid[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' };
      const clip = p.match(/^\/[^/]+\/clip\/([A-Za-z0-9_-]{5,})(?:\/|$)/i) || (host === 'clips.twitch.tv' ? p.match(/^\/([A-Za-z0-9_-]{5,})(?:\/|$)/) : null);
      if (clip) return { siteKey: 'twitch', videoId: clip[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' };
      return null;
    }

    // Kick
    if (host === 'kick.com' || host.endsWith('.kick.com')) {
      const clipParam = u.searchParams.get('clip');
      if (clipParam && /^[A-Za-z0-9_-]{5,}$/.test(clipParam)) {
        return { siteKey: 'kick', videoId: clipParam, canonicalUrl: `${u.origin}${p}?clip=${clipParam}`, confidence: 'known' };
      }
      const m = p.match(/^\/(?:[^/]+\/)?videos?\/([A-Za-z0-9_-]{6,})(?:\/|$)/i);
      return m ? { siteKey: 'kick', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // TikTok
    if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
      const m = p.match(/^\/@[^/]+\/video\/(\d{6,})(?:\/|$)/i);
      return m ? { siteKey: 'tiktok', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // Instagram (supports /reel/<id>/, /reels/<id>/, /tv/<id>/, and /<user>/reel/<id>/)
    if (isInstagramHostname(host)) {
      const igInfo = extractInstagramPostInfo(u.href);
      if (igInfo && (igInfo.routeKind === 'reel' || igInfo.routeKind === 'tv')) {
        return {
          siteKey: 'instagram',
          videoId: igInfo.shortcode,
          canonicalUrl: igInfo.canonicalUrl,
          confidence: 'known',
        };
      }
      return null;
    }

    // Facebook
    if (host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.watch') {
      const vParam = u.searchParams.get('v');
      if (p.startsWith('/watch') && vParam && /^\d{5,}$/.test(vParam)) {
        return { siteKey: 'facebook', videoId: vParam, canonicalUrl: `${u.origin}/watch/?v=${vParam}`, confidence: 'known' };
      }
      const m = p.match(/^\/(?:reel|videos|[^/]+\/videos)\/(\d{5,})(?:\/|$)/i);
      if (m) return { siteKey: 'facebook', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' };
      if (host === 'fb.watch' && p.length > 2) {
        const seg = p.split('/').filter(Boolean)[0] || '';
        if (seg) return { siteKey: 'facebook', videoId: seg, canonicalUrl: `${u.origin}/${seg}`, confidence: 'known' };
      }
      return null;
    }

    // Bilibili
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const m = p.match(/^\/video\/((?:BV|av)[A-Za-z0-9]+)(?:\/|$)/i);
      return m ? { siteKey: 'bilibili', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
    }

    // Other known video platforms (Tube8, TNAFlix, HQPorner, Rule34Video, Streamable, VK, Odysee)
    if (siteInfo.engineSupport === 'yt-dlp') {
      if (siteKey === 'vk') {
        const m = p.match(/^\/video(-?\d+_\d+)(?:\/|$)/i);
        return m ? { siteKey: 'vk', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
      }
      if (siteKey === 'streamable') {
        const m = p.match(/^\/([a-z0-9]{4,})(?:\/|$)/i);
        return m ? { siteKey: 'streamable', videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' } : null;
      }
      const m = p.match(/^\/(?:video|videos|hdvideo|watch|w)\/([A-Za-z0-9_-]{4,})(?:\/|$)/i);
      if (m) return { siteKey, videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'known' };
    }

    // Generic video URL patterns (works on unknown/custom PeerTube/tube/video sites)
    if (/^\/view_video(?:\.php)?$/i.test(p)) {
      const vid = u.searchParams.get('viewkey') || u.searchParams.get('id') || u.searchParams.get('v') || '';
      if (/^[A-Za-z0-9_-]{4,}$/.test(vid)) {
        return { siteKey, videoId: vid, canonicalUrl: `${u.origin}${p}${u.search}`, confidence: 'generic' };
      }
    }
    if (/^\/watch(?:\.php)?$/i.test(p)) {
      const vid = u.searchParams.get('v') || u.searchParams.get('id') || '';
      if (/^[A-Za-z0-9_-]{4,}$/.test(vid)) {
        return { siteKey, videoId: vid, canonicalUrl: `${u.origin}${p}${u.search}`, confidence: 'generic' };
      }
    }
    const genPatterns = [
      /^\/watch\/([A-Za-z0-9_-]{4,})(?:\/|$)/i,
      /^\/video[./_-]([A-Za-z0-9_-]{4,})(?:\/|$)/i,
      /^\/videos?\/([A-Za-z0-9_-]*\d[A-Za-z0-9_-]{3,})(?:\/|$)/i,
      /^\/clip\/([A-Za-z0-9_-]{4,})(?:\/|$)/i,
      /^\/embed\/([A-Za-z0-9_-]{4,})(?:\/|$)/i,
    ];
    for (const re of genPatterns) {
      const m = p.match(re);
      if (m) {
        return { siteKey, videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'generic' };
      }
    }

    return null;
  }

  function extractXMediaKey(urlString) {
    const u = safeParseUrl(urlString);
    if (!u) return null;
    const host = u.hostname.toLowerCase();
    const path = u.pathname;

    if (host === 'pbs.twimg.com' || host.endsWith('.twimg.com')) {
      const photoMatch = path.match(/^\/media\/([A-Za-z0-9_-]+)/);
      if (photoMatch) {
        return { kindHint: 'image', mediaId: photoMatch[1], dedupId: 'x:photo:' + photoMatch[1] };
      }
      const ampThumb = path.match(/^\/amplify_video_thumb\/(\d+)/);
      if (ampThumb) {
        return { kindHint: 'video', mediaId: ampThumb[1], dedupId: 'x:video:' + ampThumb[1] };
      }
      const extThumb = path.match(/^\/ext_tw_video_thumb\/(\d+)/);
      if (extThumb) {
        return { kindHint: 'video', mediaId: extThumb[1], dedupId: 'x:video:' + extThumb[1] };
      }
      const gifThumb = path.match(/^\/tweet_video_thumb\/([A-Za-z0-9_-]+)/);
      if (gifThumb) {
        return { kindHint: 'gif', mediaId: gifThumb[1], dedupId: 'x:gif:' + gifThumb[1] };
      }
    }

    if (host === 'video.twimg.com') {
      const ampVid = path.match(/^\/amplify_video\/(\d+)\//);
      if (ampVid) {
        return { kindHint: 'video', mediaId: ampVid[1], dedupId: 'x:video:' + ampVid[1] };
      }
      const extVid = path.match(/^\/ext_tw_video\/(\d+)\//);
      if (extVid) {
        return { kindHint: 'video', mediaId: extVid[1], dedupId: 'x:video:' + extVid[1] };
      }
      const tweetGif = path.match(/^\/tweet_video\/([A-Za-z0-9_-]+)/);
      if (tweetGif) {
        return { kindHint: 'gif', mediaId: tweetGif[1], dedupId: 'x:gif:' + tweetGif[1] };
      }
    }

    return null;
  }

  function upgradeXImageUrl(urlString) {
    const u = safeParseUrl(urlString);
    if (!u) return null;
    const match = u.pathname.match(/^\/media\/([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9]+))?$/);
    if (!match) return null;

    const mediaId = match[1];
    const pathExt = match[2] ? match[2].toLowerCase() : null;
    const queryFmt = u.searchParams.get('format');
    let ext = (queryFmt || pathExt || 'jpg').toLowerCase();
    if (ext === 'webp') {
      // Keep jpg unless explicitly png; pbs.twimg.com supports jpg/png/webp
      ext = pathExt && pathExt !== 'webp' ? pathExt : 'jpg';
    }
    if (ext === 'jpeg') ext = 'jpg';

    const origUrl = `https://pbs.twimg.com/media/${mediaId}?format=${ext}&name=orig`;
    const previewUrl = `https://pbs.twimg.com/media/${mediaId}?format=${ext}&name=medium`;
    return { origUrl, previewUrl, ext, mediaId };
  }

  function upgradeXAvatarUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return urlString;
    if (!urlString.includes('pbs.twimg.com/profile_images/')) return urlString;
    return urlString.replace(/_(normal|bigger|mini|x96|200x200)(\.[a-z0-9]+)$/i, '_400x400$2');
  }

  function isIgnoredMediaUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return true;
    const trimmed = urlString.trim();
    if (!trimmed) return true;
    if (trimmed.startsWith('chrome-extension://') || trimmed.startsWith('moz-extension://') || trimmed.startsWith('about:')) {
      return true;
    }

    if (trimmed.startsWith('data:')) {
      if (!trimmed.startsWith('data:image/')) return true;
      // Ignore tiny inline SVG/1x1 data placeholders
      if (trimmed.length < 180) return true;
      return false;
    }

    if (trimmed.startsWith('blob:')) {
      return false;
    }

    const u = safeParseUrl(trimmed);
    if (!u) return true;
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;

    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    const full = trimmed.toLowerCase();

    // Byte-range DASH/MSE chunk URLs (e.g. Meta/Instagram ?bytestart=...&byteend=...)
    if (u.searchParams.has('bytestart') || u.searchParams.has('byteend')) {
      return true;
    }

    // Meta / Instagram static bundles and demuxed DASH video/audio streams (keep muxed xpv_progressive MP4)
    if (isMetaCdnHostname(host)) {
      if (host.startsWith('static.') || path.includes('/rsrc.php/')) {
        return true;
      }
      if (isVideoUrlLike(trimmed) || path.includes('/o1/v/')) {
        if (/\/m(?:69|78|367|412)\//i.test(path)) {
          return true;
        }
        const efg = decodeMetaEfgTag(u);
        if (
          efg &&
          efg.vencodeTag &&
          !/xpv_progressive/i.test(efg.vencodeTag) &&
          /(?:^ig-xpvds\.|\.dash_|_audio\b)/i.test(efg.vencodeTag)
        ) {
          return true;
        }
      }
    }

    // X.com / Twitter MSE init files, fragmented fMP4 chunks, demuxed audio streams, and demuxed HLS sub-playlists
    if (host === 'video.twimg.com') {
      if (/\/vid\/[^/]+\/\d+\/\d+\//.test(path)) return true;
      if (path.includes('/aud/')) return true;
      if (/\/pl\/(avc1|mp4a|vp9|hevc)\//.test(path)) return true;
      if (path.endsWith('.m4s') || path.endsWith('.ts')) return true;
    }

    // YouTube DASH/SABR chunks and storyboard 3x3 sprite sheets / telemetry
    if (host === 'googlevideo.com' || host.endsWith('.googlevideo.com')) {
      return true;
    }
    if ((host === 'i.ytimg.com' || host === 'i9.ytimg.com' || host.endsWith('.ytimg.com')) && path.startsWith('/sb/')) {
      return true;
    }
    if (path.includes('/generate_204') || path.includes('/api/stats/')) {
      return true;
    }

    // Pornhub preview clips, raw stream CDNs & HLS/MP4 endpoints (keep pix/ei/di/ci thumbnails)
    if (host === 'phncdn.com' || host.endsWith('.phncdn.com')) {
      if (
        host.startsWith('kw.') ||
        host.startsWith('ev.') ||
        host.startsWith('ev-h.') ||
        host.startsWith('cv-h.') ||
        host.startsWith('dv.')
      ) {
        return true;
      }
      if (path.includes('180p_') || path.endsWith('.m3u8') || path.endsWith('.ts')) {
        return true;
      }
    }

    // XVideos / XNXX static assets, lightbox placeholders, mosaic sprites, hover preview clips, and raw stream CDNs
    if (host === 'xvideos-cdn.com' || host.endsWith('.xvideos-cdn.com') || host === 'xnxx-cdn.com' || host.endsWith('.xnxx-cdn.com')) {
      if (
        host.startsWith('assets-cdn') ||
        host.startsWith('static-cdn') ||
        host.startsWith('hls-cdn') ||
        host.startsWith('mp4-cdn') ||
        host.startsWith('cdn77-vid')
      ) {
        return true;
      }
      if (
        path.includes('lightbox-blank.gif') ||
        path.includes('mozaique') ||
        path.endsWith('/preview.mp4') ||
        path.endsWith('/preview_sfw.mp4') ||
        path.endsWith('_169.mp4') ||
        path.endsWith('.m3u8') ||
        path.endsWith('.ts')
      ) {
        return true;
      }
    }

    // Universal UI placeholders, mosaic sprites, and hover mediabook/preview clips
    if (/\/(?:lightbox-blank|blank|spacer|transparent|1x1)\.gif(?:[?#]|$)/i.test(path)) return true;
    if (/\/(?:preview|preview_sfw|mediabook|thumb_preview)\.(?:mp4|webm)(?:[?#]|$)/i.test(path)) return true;
    if (/\/mozaique[_a-z0-9-]*\.(?:jpe?g|webp|png)(?:[?#]|$)/i.test(path)) return true;

    // X.com UI icons, emojis, static app bundles, hashflags
    if (host.endsWith('twimg.com')) {
      if (path.startsWith('/emoji/') || path.startsWith('/responsive-web/') || path.startsWith('/x-web/')) return true;
      if (path.startsWith('/hashflag/') || path.startsWith('/sticky/') || path.startsWith('/fonts/')) return true;
    }

    // Reddit UI icons, awards, sprites, flair emojis, and v.redd.it sub-playlists/CMAF chunks
    if (host === 'redditstatic.com' || host.endsWith('.redditstatic.com')) {
      return true;
    }
    if (host === 'emoji.redditmedia.com') {
      return true;
    }
    if (host === 'v.redd.it') {
      if (/\/HLS_(?:Audio|\d+)[^/]*\.m3u8$/i.test(path)) return true;
      if (/\/(?:CMAF|DASH)_(?:AUDIO_)?\d+\.mp4$/i.test(path)) return true;
      if (/\/DASHPlaylist\.mpd$/i.test(path)) return true;
      if (path.endsWith('.m4s') || path.endsWith('.ts') || path.endsWith('.aac')) return true;
    }
    if (host === 'preview.redd.it' || host === 'external-preview.redd.it') {
      if (u.searchParams.has('blur')) return true;
      const wParam = Number(u.searchParams.get('width') || 0);
      if (wParam > 0 && wParam <= 128) return true;
    }
    if (/\/(?:audio|index-a\d+|chunklist[^/]*)\.m3u8(?:[?#]|$)/i.test(path)) {
      return true;
    }

    if (host.includes('suno.com') && path.includes('/api/forbidden')) {
      return true;
    }
    if (host === 'd2lwuy8qc234o3.cloudfront.net' && path.startsWith('/1/clip/')) {
      return true;
    }
    // Suno keeps a looping silence track attached to its player
    if (host.endsWith('suno.com') && /\/sil-\d+\.mp3$/i.test(path)) return true;

    // Common trackers, beacons, favicons
    if (path.endsWith('/favicon.ico') || path === '/favicon.ico') return true;
    if (host.includes('doubleclick.') || host.includes('google-analytics.') || host.includes('googletagmanager.')) return true;
    if (/(\/pixel\b|\/1x1\b|\/spacer\b|\/beacon\b|\/analytics\b)/.test(full)) return true;

    return false;
  }

  const AUXILIARY_URL_TOKEN_RE = /(?:^|[/._-])(avatar|avatars|snoovatar|userpic|profile[_-]?pic|profile[_-]?img|pfp|favicon|logo|logos|icon|icons|badge|badges|award|awards|emoji|emojis|emote|emotes|flair|flairs|sprite|sprites|achievement|trophy|trophies|medal)(?:[/._-]|$)/i;
  const AUXILIARY_DIM_SUFFIX_RE = /(?:_|-)(\d{2})x\1\.(?:png|jpe?g|webp|gif)$/i;
  const AUXILIARY_ICON_NUM_SUFFIX_RE = /(?:_|-)([1-6]\d|72|80|96)\.(?:png|webp|gif)$/i;

  function isAuxiliaryAssetUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return false;
    if (isXAuxiliaryImageUrl(urlString)) return true;
    if (isInstagramAuxiliaryImageUrl(urlString)) return true;
    const u = safeParseUrl(urlString);
    if (!u) return false;
    const host = u.hostname.toLowerCase();
    const p = u.pathname.toLowerCase();
    const ext = getExtensionFromUrlOrMime(u.href);

    if (host === 'styles.redditmedia.com') return true;
    if (p.includes('/snoovatar/') || p.includes('/avatars/') || p.includes('/avatar/')) return true;
    if (ext === 'svg' || ext === 'ico') return true;
    if (AUXILIARY_URL_TOKEN_RE.test(p)) return true;

    const dimMatch = p.match(AUXILIARY_DIM_SUFFIX_RE);
    if (dimMatch && parseInt(dimMatch[1], 10) <= 96) return true;
    if (AUXILIARY_ICON_NUM_SUFFIX_RE.test(p)) return true;

    return false;
  }

  function querySelectorAllDeep(rootNode, selector, maxDepth = 4, maxNodes = 2500) {
    const rootScope = rootNode || (typeof document !== 'undefined' ? document : null);
    if (!rootScope || typeof rootScope.querySelectorAll !== 'function') return [];
    const results = [];
    const seen = new Set();

    const addMatches = (node) => {
      try {
        const list = node.querySelectorAll(selector);
        if (list) {
          for (const el of list) {
            if (!seen.has(el)) {
              seen.add(el);
              results.push(el);
            }
          }
        }
      } catch {
        // ignore invalid selector in mock/fragment
      }
    };

    addMatches(rootScope);

    const walkShadow = (scope, depth) => {
      if (depth >= maxDepth || seen.size >= maxNodes) return;
      let all = [];
      try {
        all = scope.querySelectorAll('*') || [];
      } catch {
        return;
      }
      let visited = 0;
      for (const el of all) {
        if (++visited > maxNodes) break;
        const sr = el && el.shadowRoot;
        if (sr && typeof sr.querySelectorAll === 'function') {
          addMatches(sr);
          walkShadow(sr, depth + 1);
        }
      }
    };

    walkShadow(rootScope, 0);
    return results;
  }

  function isXAuxiliaryImageUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return false;
    const u = safeParseUrl(urlString);
    if (!u) return false;
    const host = u.hostname.toLowerCase();
    if (!host.endsWith('twimg.com')) return false;
    const p = u.pathname.toLowerCase();
    return (
      p.startsWith('/profile_images/') ||
      p.startsWith('/profile_banners/') ||
      p.startsWith('/semantic_core_img/') ||
      p.startsWith('/card_img/') ||
      p.startsWith('/ad_img/')
    );
  }

  function getExtensionFromUrlOrMime(urlString, mimeType) {
    if (mimeType && typeof mimeType === 'string') {
      const m = mimeType.toLowerCase().split(';')[0].trim();
      if (m === 'image/jpeg' || m === 'image/jpg') return 'jpg';
      if (m === 'image/png') return 'png';
      if (m === 'image/webp') return 'webp';
      if (m === 'image/gif') return 'gif';
      if (m === 'image/avif') return 'avif';
      if (m === 'image/svg+xml') return 'svg';
      if (m === 'video/mp4') return 'mp4';
      if (m === 'video/webm') return 'webm';
      if (m === 'video/quicktime') return 'mov';
      if (m === 'audio/mpeg' || m === 'audio/mp3') return 'mp3';
      if (m === 'audio/mp4' || m === 'audio/x-m4a' || m === 'audio/m4a') return 'm4a';
      if (m === 'audio/wav' || m === 'audio/x-wav' || m === 'audio/wave') return 'wav';
      if (m === 'audio/ogg' || m === 'application/ogg') return 'ogg';
      if (m === 'audio/opus') return 'opus';
      if (m === 'audio/flac' || m === 'audio/x-flac') return 'flac';
      if (m === 'audio/aac' || m === 'audio/aacp') return 'aac';
      if (m === 'audio/webm') return 'weba';
      if (m === 'application/x-mpegurl' || m === 'application/vnd.apple.mpegurl') return 'm3u8';
      if (m === 'application/dash+xml') return 'mpd';
    }

    if (urlString && typeof urlString === 'string') {
      if (urlString.startsWith('data:image/')) {
        const dm = urlString.match(/^data:image\/([a-z0-9+.-]+)[;,]/i);
        if (dm) {
          const e = dm[1].toLowerCase();
          return e === 'jpeg' ? 'jpg' : e === 'svg+xml' ? 'svg' : e;
        }
      }
      const u = safeParseUrl(urlString);
      if (u) {
        const fmt = u.searchParams.get('format') || u.searchParams.get('fm') || u.searchParams.get('ext');
        if (fmt) {
          const clean = fmt.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (clean === 'jpeg') return 'jpg';
          if (clean) return clean;
        }
        const m = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
        if (m) {
          const ext = m[1].toLowerCase();
          return ext === 'jpeg' ? 'jpg' : ext;
        }
      }
    }
    return '';
  }

  function classifyMediaUrl(urlString, hints) {
    const h = hints || {};
    if (h.xType === 'animated_gif') return 'gif';
    if (h.xType === 'video') return 'video';
    if (h.xType === 'photo') return 'image';

    if (!urlString || typeof urlString !== 'string') return null;
    if (isIgnoredMediaUrl(urlString)) return null;

    const u = safeParseUrl(urlString);
    const host = u ? u.hostname.toLowerCase() : '';
    const path = u ? u.pathname.toLowerCase() : '';
    const ext = getExtensionFromUrlOrMime(urlString, h.mimeType);

    if (h.isLoopingMutedVideo) return 'gif';
    if (host === 'video.twimg.com' && path.startsWith('/tweet_video/')) return 'gif';
    if (host === 'pbs.twimg.com' && path.startsWith('/tweet_video_thumb/')) return 'gif';
    if (host.includes('giphy.com') || host.includes('tenor.com') || host.includes('redgifs.com')) {
      if (ext === 'mp4' || ext === 'webm' || ext === 'gif' || path.includes('gif')) return 'gif';
    }
    if (host.includes('imgur.com') && path.endsWith('.gifv')) return 'gif';

    if (GIF_EXTS.has(ext)) return 'gif';
    if (AUDIO_EXTS.has(ext)) return 'audio';
    if (h.mimeType) {
      const mt = h.mimeType.toLowerCase();
      if (mt.startsWith('audio/')) return 'audio';
    }
    if (h.tagHint === 'audio') return 'audio';
    if (VIDEO_EXTS.has(ext) || STREAM_EXTS.has(ext)) return 'video';
    if (IMAGE_EXTS.has(ext)) return 'image';

    if (h.mimeType) {
      const mt = h.mimeType.toLowerCase();
      if (mt === 'image/gif') return 'gif';
      if (mt.startsWith('video/') || mt.includes('mpegurl') || mt.includes('dash+xml')) return 'video';
      if (mt.startsWith('image/')) return 'image';
    }

    if (host === 'pbs.twimg.com' && (path.startsWith('/amplify_video_thumb/') || path.startsWith('/ext_tw_video_thumb/'))) {
      return 'video';
    }
    if (host === 'pbs.twimg.com' && path.startsWith('/media/')) {
      return 'image';
    }

    if (h.tagHint === 'video') return 'video';
    if (h.tagHint === 'img') return 'image';
    return null;
  }

  function parseDimensionsFromUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return { width: 0, height: 0 };
    const match = urlString.match(/(?:\/|_|-)(\d{2,4})x(\d{2,4})(?:\/|\.|_|-|\?|$)/);
    if (!match) return { width: 0, height: 0 };
    const width = Number(match[1]) || 0;
    const height = Number(match[2]) || 0;
    if (width > 10000 || height > 10000) return { width: 0, height: 0 };
    return { width, height };
  }

  function parseSrcsetBest(srcset, baseUrl) {
    if (!srcset || typeof srcset !== 'string') return null;
    const candidates = [];
    const parts = srcset.split(',');
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const tokens = trimmed.split(/\s+/);
      const rawUrl = tokens[0];
      if (!rawUrl) continue;
      const resolved = safeParseUrl(rawUrl, baseUrl);
      if (!resolved) continue;
      const desc = tokens[1] || '';
      let score = 0;
      let width = 0;
      if (desc.endsWith('w')) {
        width = parseInt(desc.slice(0, -1), 10) || 0;
        score = width;
      } else if (desc.endsWith('x')) {
        const dpr = parseFloat(desc.slice(0, -1)) || 1;
        score = dpr * 1000;
      } else {
        score = 1;
      }
      candidates.push({
        url: resolved.href,
        width,
        score,
        label: desc || 'default',
      });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.score - a.score);
    return {
      url: candidates[0].url,
      width: candidates[0].width,
      variants: candidates.map((c) => ({
        url: c.url,
        label: c.label,
        width: c.width || 0,
      })),
    };
  }

  function normalizeUrlKey(urlString) {
    const u = safeParseUrl(urlString);
    if (!u) return String(urlString || '');
    const xKey = extractXMediaKey(u.href);
    if (xKey) return xKey.dedupId;

    // Strip common cache-buster or sizing noise while preserving real path/query
    const clone = new URL(u.href);
    clone.hash = '';
    return clone.href;
  }

  function sanitizeSegment(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .replace(/\.\./g, '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[._]+|[._]+$/g, '')
      .slice(0, 64);
  }

  function sanitizeFilename(name, fallbackExt) {
    const extClean = (fallbackExt || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
    if (!name || typeof name !== 'string') {
      return `media_${Date.now()}.${extClean}`;
    }
    let cleaned = name
      .replace(/\.\./g, '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[._]+/, '');

    // Strip trailing dots/underscores before checking extension
    cleaned = cleaned.replace(/[._]+$/, '');
    const dotIdx = cleaned.lastIndexOf('.');
    let base = dotIdx > 0 ? cleaned.slice(0, dotIdx) : cleaned;
    let ext = dotIdx > 0 ? cleaned.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, '') : '';

    if (!ext || ext.length > 5) {
      ext = extClean;
    }
    if (!base) base = 'media';
    const maxBase = Math.max(8, 100 - ext.length - 1);
    if (base.length > maxBase) base = base.slice(0, maxBase);
    return `${base}.${ext}`;
  }

  function fallbackSiteKey(sourceStr) {
    if (!sourceStr || typeof sourceStr !== 'string') return 'site';
    const u = safeParseUrl(sourceStr.includes('://') ? sourceStr : `https://${sourceStr}`);
    const host = (u ? u.hostname : sourceStr).toLowerCase().replace(/^www\./, '');
    if (isXHostname(host)) return 'x';
    const parts = host.split('.').filter(Boolean);
    const seg = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
    return sanitizeSegment(seg || 'site').toLowerCase() || 'site';
  }

  function buildDownloadSegments(item, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const baseSubfolder = opts.baseSubfolder !== undefined ? String(opts.baseSubfolder) : 'iBaixador';
    const organizeBySite = opts.organizeBySite !== false;
    const organizeByAuthor = Boolean(opts.organizeByAuthor);
    const useCustomRoot = Boolean(opts.useCustomRoot);

    const ext =
      item.ext ||
      getExtensionFromUrlOrMime(item.url, item.mimeType) ||
      (item.kind === 'post-capture'
        ? 'png'
        : item.kind === 'audio'
          ? 'mp3'
          : item.kind === 'video'
            ? 'mp4'
            : item.kind === 'gif'
              ? 'gif'
              : 'jpg');

    const filename = sanitizeFilename(
      item.filename || `${item.author || 'media'}_${item.postId || item.id || Date.now()}.${ext}`,
      ext
    );

    const siteSource = item.site || item.postUrl || item.pageUrl || item.url || '';
    const siteInfo = root.IBaixadorSites && typeof root.IBaixadorSites.resolveSiteInfo === 'function'
      ? root.IBaixadorSites.resolveSiteInfo(siteSource)
      : null;
    const siteKey = (siteInfo && siteInfo.siteKey) || fallbackSiteKey(siteSource);

    const folders = [];
    if (!useCustomRoot && baseSubfolder.trim()) {
      const baseParts = baseSubfolder.split(/[/\\]+/).map((p) => sanitizeSegment(p)).filter(Boolean);
      for (const p of baseParts) folders.push(p);
    }

    if (organizeBySite && siteKey) {
      folders.push(sanitizeSegment(siteKey) || 'site');
    }

    if (organizeByAuthor && item.author) {
      const authorSeg = sanitizeSegment(item.author);
      if (authorSeg) folders.push(authorSeg);
    }

    return {
      folders,
      filename,
      relativePath: [...folders, filename].join('/'),
      siteKey,
    };
  }

  function buildDownloadPath(item, useSubfolderOrOptions) {
    if (useSubfolderOrOptions && typeof useSubfolderOrOptions === 'object') {
      return buildDownloadSegments(item, useSubfolderOrOptions).relativePath;
    }
    const useSubfolder = Boolean(useSubfolderOrOptions);
    return buildDownloadSegments(item, {
      baseSubfolder: useSubfolder ? 'iBaixador' : '',
      organizeBySite: useSubfolder,
      organizeByAuthor: false,
      useCustomRoot: false,
    }).relativePath;
  }

  function chooseBetterUrl(a, b) {
    if (!a) return b || '';
    if (!b) return a || '';
    if (a.startsWith('blob:') && !b.startsWith('blob:')) return b;
    if (!a.startsWith('blob:') && b.startsWith('blob:')) return a;
    if (a.includes('.m3u8') && !b.includes('.m3u8')) return b;
    if (!a.includes('.m3u8') && b.includes('.m3u8')) return a;
    if (a.includes('name=orig')) return a;
    if (b.includes('name=orig')) return b;
    return a;
  }

  function mergeVariants(a, b) {
    const listA = Array.isArray(a) ? a : [];
    const listB = Array.isArray(b) ? b : [];
    const map = new Map();
    for (const v of [...listA, ...listB]) {
      if (!v || !v.url) continue;
      const vKey = v.key || v.preset || v.url;
      const prev = map.get(vKey);
      if (
        !prev ||
        (v.bitrate || 0) > (prev.bitrate || 0) ||
        (v.width || 0) > (prev.width || 0) ||
        (v.height || 0) > (prev.height || 0) ||
        ((v.filesizeApprox || 0) > (prev.filesizeApprox || 0))
      ) {
        map.set(vKey, v);
      }
    }
    return [...map.values()].sort((x, y) => {
      const audioDiff = (x.audioOnly ? 1 : 0) - (y.audioOnly ? 1 : 0);
      if (audioDiff !== 0) return audioDiff;
      const hDiff = (y.height || 0) - (x.height || 0);
      if (hDiff !== 0) return hDiff;
      const bitDiff = (y.bitrate || 0) - (x.bitrate || 0);
      if (bitDiff !== 0) return bitDiff;
      return ((y.width || 0) * (y.height || 0)) - ((x.width || 0) * (x.height || 0));
    });
  }

  function mergeMediaItems(existing, incoming) {
    if (!existing) return { ...incoming };
    if (!incoming) return { ...existing };

    const isResolvedItem = (it) =>
      !it.needsResolve &&
      (it.engine === 'yt-dlp' ||
        (Boolean(it.url) && !it.url.includes('amplify_video_thumb') && !it.url.includes('ext_tw_video_thumb') && !it.url.startsWith('blob:')));

    const existingResolved = isResolvedItem(existing);
    const incomingResolved = isResolvedItem(incoming);

    const isDirectVideoItem = (it) =>
      !it.needsResolve && it.engine !== 'yt-dlp' && it.kind === 'video' && isVideoUrlLike(it.url, it.mimeType);
    const hasProbedVariants = (it) => Array.isArray(it.variants) && it.variants.some((v) => v.probed);
    const isUnprobedYtDlp = (it) => it.engine === 'yt-dlp' && !hasProbedVariants(it);

    let winner = existing;
    let other = incoming;
    let bestUrl = existing.url;
    let needsResolve = existing.needsResolve;
    let resolvedEngine = incoming.engine || existing.engine || '';

    if (!existingResolved && incomingResolved) {
      winner = incoming;
      other = existing;
      bestUrl = incoming.url;
      needsResolve = false;
      resolvedEngine = incoming.engine || '';
    } else if (existingResolved && !incomingResolved) {
      // Never downgrade resolved video/photo to unresolved poster or blob
      winner = existing;
      other = incoming;
      bestUrl = existing.url;
      needsResolve = false;
      resolvedEngine = existing.engine || '';
    } else if (isDirectVideoItem(existing) && isUnprobedYtDlp(incoming)) {
      winner = existing;
      other = incoming;
      bestUrl = existing.url;
      needsResolve = false;
      resolvedEngine = '';
    } else if (isUnprobedYtDlp(existing) && isDirectVideoItem(incoming)) {
      winner = incoming;
      other = existing;
      bestUrl = incoming.url;
      needsResolve = false;
      resolvedEngine = '';
    } else if (existing.engine === 'yt-dlp' && incoming.engine === 'yt-dlp') {
      const hasProbed = (vList) => (vList || []).some((v) => v.probed);
      const hasDetected = (vList) => (vList || []).some((v) => v.detected);
      const rankVariants = (vList) => (hasProbed(vList) ? 3 : hasDetected(vList) ? 2 : 1);
      const rExist = rankVariants(existing.variants);
      const rIn = rankVariants(incoming.variants);
      if (rIn > rExist || (rIn === rExist && (incoming.variants?.length || 0) >= (existing.variants?.length || 0))) {
        winner = incoming;
        other = existing;
      } else {
        winner = existing;
        other = incoming;
      }
      bestUrl = winner.url || other.url;
      needsResolve = false;
      resolvedEngine = 'yt-dlp';
    } else {
      bestUrl = chooseBetterUrl(existing.url, incoming.url);
      winner = bestUrl === existing.url ? existing : incoming;
      other = winner === existing ? incoming : existing;
      needsResolve = Boolean(existing.needsResolve && incoming.needsResolve);
      resolvedEngine = winner.engine || '';
    }

    const bestExt = winner.ext || getExtensionFromUrlOrMime(bestUrl, winner.mimeType) || other.ext || '';
    const bestMime = winner.mimeType || other.mimeType || '';
    const isNonAvPreview = (prevUrl) =>
      Boolean(prevUrl) && !prevUrl.includes('.m3u8') && !isVideoUrlLike(prevUrl) && !isAudioUrlLike(prevUrl);
    const bestPreview =
      incoming.posterUrl ||
      existing.posterUrl ||
      (isNonAvPreview(winner.previewUrl) ? winner.previewUrl : '') ||
      (isNonAvPreview(other.previewUrl) ? other.previewUrl : '') ||
      ((winner.kind === 'video' || winner.kind === 'audio') ? '' : bestUrl);

    const site = (isXHostname(existing.site) || isInstagramHostname(existing.site) || isSunoHostname(existing.site))
      ? existing.site
      : (isXHostname(incoming.site) || isInstagramHostname(incoming.site) || isSunoHostname(incoming.site))
        ? incoming.site
        : (existing.site || incoming.site || '');

    const isGenericFn = (fn) => !fn || /^media_\d+\./i.test(fn) || /\.m3u8$/i.test(fn);
    const filename = !isGenericFn(winner.filename)
      ? winner.filename
      : !isGenericFn(other.filename)
        ? other.filename
        : (winner.filename || other.filename || '');

    // Priority for variants: probed (/probe) > detected (YT_PLAYER_DATA) > fallback DOM presets
    const hasProbed = (vList) => (vList || []).some((v) => v.probed);
    const hasDetected = (vList) => (vList || []).some((v) => v.detected);
    let variants;
    if (hasProbed(incoming.variants)) {
      variants = mergeVariants(incoming.variants, []);
    } else if (hasProbed(existing.variants)) {
      variants = mergeVariants(existing.variants, []);
    } else if (hasDetected(incoming.variants)) {
      variants = mergeVariants(incoming.variants, []);
    } else if (hasDetected(existing.variants)) {
      variants = mergeVariants(existing.variants, []);
    } else {
      variants = mergeVariants(existing.variants, incoming.variants);
    }

    const width = Math.max(existing.width || 0, incoming.width || 0);
    const height = Math.max(existing.height || 0, incoming.height || 0);
    const durationMs = Math.max(existing.durationMs || 0, incoming.durationMs || 0);

    // Prefer gif over video if one source identified animated_gif
    const kind = existing.kind === 'gif' || incoming.kind === 'gif'
      ? 'gif'
      : existingResolved ? existing.kind : (incoming.kind || existing.kind);

    return {
      ...existing,
      ...incoming,
      id: existing.id,
      kind,
      engine: resolvedEngine,
      isPrimaryVideo: Boolean(existing.isPrimaryVideo || incoming.isPrimaryVideo),
      site,
      url: bestUrl,
      previewUrl: (kind === 'video' || kind === 'audio') ? bestPreview : (bestPreview || bestUrl),
      posterUrl: incoming.posterUrl || existing.posterUrl || '',
      hlsUrl: existing.hlsUrl || incoming.hlsUrl || '',
      ext: bestExt,
      mimeType: bestMime,
      width,
      height,
      durationMs,
      variants,
      needsResolve,
      isAuxiliary: Boolean(existing.isAuxiliary && incoming.isAuxiliary),
      author: incoming.author || existing.author || '',
      authorName: incoming.authorName || existing.authorName || '',
      postId: incoming.postId || existing.postId || '',
      postUrl: incoming.postUrl || existing.postUrl || '',
      caption: incoming.caption || existing.caption || '',
      filename,
      orderIndex: existing.orderIndex !== undefined ? existing.orderIndex : incoming.orderIndex,
      discoveredAt: Math.min(existing.discoveredAt || Date.now(), incoming.discoveredAt || Date.now()),
    };
  }

  function getContextKey(urlString) {
    const u = safeParseUrl(urlString);
    if (!u) return String(urlString || '');
    const host = u.hostname.toLowerCase();
    if (isXHostname(host)) {
      const parts = u.pathname.split('/').filter(Boolean);
      const first = (parts[0] || '').toLowerCase();
      const reserved = new Set(['home', 'explore', 'notifications', 'messages', 'i', 'search', 'compose', 'settings', 'bookmarks', 'lists', 'communities', 'tos', 'privacy']);
      if (first && !reserved.has(first)) {
        // Profile context: keeps /AmiiraAyman/media and /AmiiraAyman/media?filter=video together!
        return `x:profile:${first}`;
      }
      if (first === 'search') {
        return `x:search:${u.searchParams.get('q') || ''}`;
      }
      return `x:route:${u.pathname}`;
    }
    if (isYouTubeHostname(host)) {
      const parts = u.pathname.split('/').filter(Boolean);
      const first = (parts[0] || '').toLowerCase();
      const vidId = extractYouTubeVideoId(u.href);
      if (vidId) {
        if (first === 'shorts') return `yt:shorts:${vidId}`;
        if (first === 'live') return `yt:live:${vidId}`;
        return `yt:watch:${vidId}`;
      }
      if (first === 'results') {
        return `yt:search:${u.searchParams.get('search_query') || ''}`;
      }
      return `yt:route:${u.pathname}`;
    }
    if (isXVideosHostname(host)) {
      const vidId = extractXVideosId(u.href);
      if (vidId) {
        return `xv:video:${vidId}`;
      }
      if (u.searchParams.has('k')) {
        const q = (u.searchParams.get('k') || '').trim().toLowerCase();
        return `xv:search:${q}:p=${u.searchParams.get('p') || '0'}`;
      }
      return `xv:route:${u.pathname}:p=${u.searchParams.get('p') || '0'}`;
    }
    if (isInstagramHostname(host)) {
      const parts = u.pathname.split('/').filter(Boolean);
      const first = (parts[0] || '').toLowerCase();
      if (!first) return 'ig:feed';
      if (first === 'reels') return 'ig:reels';
      const postInfo = extractInstagramPostInfo(u.href);
      if (postInfo) {
        if (postInfo.routeKind === 'story') return `ig:stories:${postInfo.author.toLowerCase()}`;
        return `ig:post:${postInfo.shortcode}`;
      }
      if (first === 'explore') return `ig:explore:${parts[1] || ''}`;
      if (!IG_RESERVED_PATH_SEGMENTS.has(first)) {
        return `ig:profile:${first}`;
      }
      return `ig:route:${u.pathname}`;
    }
    if (isSunoHostname(host)) {
      const parts = u.pathname.split('/').filter(Boolean);
      const first = (parts[0] || '').toLowerCase();
      if (first === 'song' && parts[1]) return `suno:song:${parts[1]}`;
      if (first === 'create') return `suno:workspace:${u.searchParams.get('wid') || 'default'}`;
      if (first === 'me') return 'suno:library';
      return `suno:route:${u.pathname}`;
    }

    const meaningfulKeys = ['clip', 'id', 'k', 'keyword', 'p', 'page', 'pg', 'q', 'query', 's', 'search', 'search_query', 'term', 'v', 'vid', 'video', 'viewkey'];
    const searchLowerKeys = new Set(['k', 'keyword', 'q', 'query', 's', 'search', 'search_query', 'term']);
    const keptParams = [];
    for (const key of meaningfulKeys) {
      if (!u.searchParams.has(key)) continue;
      let val = (u.searchParams.get(key) || '').trim();
      if (searchLowerKeys.has(key)) val = val.toLowerCase();
      keptParams.push(`${key}=${encodeURIComponent(val)}`);
    }
    if (keptParams.length > 0) {
      return `${u.origin}${u.pathname}?${keptParams.join('&')}`;
    }
    return `${u.origin}${u.pathname}`;
  }

  function formatDuration(ms) {
    const totalSec = Math.round((Number(ms) || 0) / 1000);
    if (totalSec <= 0) return '';
    return formatTimecode(totalSec, false);
  }

  function formatTimecode(seconds, forceHours = false) {
    const sRaw = Number(seconds);
    const totalSec = Number.isFinite(sRaw) && sRaw > 0 ? Math.floor(sRaw) : 0;
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    if (hrs > 0 || forceHours) return `${hrs}:${pad(mins)}:${pad(secs)}`;
    return `${pad(mins)}:${pad(secs)}`;
  }

  function parseTimecode(text) {
    if (typeof text === 'number') {
      return Number.isFinite(text) && text >= 0 ? text : NaN;
    }
    if (typeof text !== 'string') return NaN;
    const trimmed = text.trim();
    if (!trimmed) return NaN;
    const parts = trimmed.split(':');
    if (parts.length > 3) return NaN;
    const nums = parts.map((p) => Number(p.trim()));
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
    if (parts.length === 1) {
      return nums[0];
    }
    if (parts.length === 2) {
      if (nums[1] >= 60) return NaN;
      return nums[0] * 60 + nums[1];
    }
    if (nums[1] >= 60 || nums[2] >= 60) return NaN;
    return nums[0] * 3600 + nums[1] * 60 + nums[2];
  }

  function formatClipTag(startSec, endSec) {
    const fmt = (s) => {
      const total = Math.max(0, Math.floor(Number(s) || 0));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const sec = total % 60;
      const pad = (n) => String(n).padStart(2, '0');
      return h > 0 ? `${h}h${pad(m)}m${pad(sec)}s` : `${pad(m)}m${pad(sec)}s`;
    };
    return `${fmt(startSec)}-${fmt(endSec)}`;
  }

  function formatDimensions(w, h) {
    const width = Number(w) || 0;
    const height = Number(h) || 0;
    if (width <= 0 || height <= 0) return '';
    return `${width}×${height}`;
  }

  function formatBitrate(bps) {
    const n = Number(bps) || 0;
    if (n <= 0) return '';
    if (n >= 1000000) return `${(n / 1000000).toFixed(1)} Mbps`;
    return `${Math.round(n / 1000)} kbps`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  root.IBaixadorUtils = {
    safeParseUrl,
    isXHostname,
    isYouTubeHostname,
    isXVideosHostname,
    isInstagramHostname,
    isSunoHostname,
    extractSunoProtectedMedia,
    isMetaCdnHostname,
    decodeMetaEfgTag,
    isVideoUrlLike,
    isAudioUrlLike,
    extractInstagramPostInfo,
    isInstagramAuxiliaryImageUrl,
    extractInstagramImageStem,
    extractYouTubeVideoId,
    extractXVideosId,
    EXCLUDED_VIDEO_PATH_RE,
    parseHumanDurationMs,
    parseQualityBadgeHeight,
    matchVideoPageUrl,
    extractXMediaKey,
    upgradeXImageUrl,
    upgradeXAvatarUrl,
    isIgnoredMediaUrl,
    isXAuxiliaryImageUrl,
    isAuxiliaryAssetUrl,
    querySelectorAllDeep,
    getExtensionFromUrlOrMime,
    classifyMediaUrl,
    parseDimensionsFromUrl,
    parseSrcsetBest,
    normalizeUrlKey,
    sanitizeSegment,
    sanitizeFilename,
    buildDownloadSegments,
    buildDownloadPath,
    mergeVariants,
    mergeMediaItems,
    getContextKey,
    formatDuration,
    formatTimecode,
    parseTimecode,
    formatClipTag,
    formatDimensions,
    formatBitrate,
    formatBytes,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
