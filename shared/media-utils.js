(function initIBaixadorUtils(root) {
  'use strict';

  const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'bmp', 'ico', 'svg']);
  const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv', 'avi']);
  const AUDIO_EXTS = new Set(['mp3', 'm4a', 'wav', 'ogg', 'opus', 'flac', 'aac', 'weba']);
  const GIF_EXTS = new Set(['gif']);
  const STREAM_EXTS = new Set(['m3u8', 'mpd']);
  const ALLOWED_DOWNLOAD_EXTS = new Set([
    'mp4', 'm4v', 'webm', 'mov', 'mkv', 'ts',
    'm4a', 'mp3', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'weba',
    'jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp',
    'json', 'bin',
  ]);
  const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])(?:\..*)?$/i;
  const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

  function truncateUtf8Bytes(str, maxBytes) {
    if (!str || maxBytes <= 0) return '';
    let used = 0;
    let out = '';
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      const bytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (used + bytes > maxBytes) break;
      out += ch;
      used += bytes;
    }
    return out;
  }
  const LOOPBACK_REBIND_DOMAINS = [
    'nip.io',
    'sslip.io',
    'localtest.me',
    'lvh.me',
    'vcap.me',
    'traefik.me',
  ];

  function safeParseUrl(urlString, baseUrl) {
    if (!urlString || typeof urlString !== 'string') return null;
    try {
      return baseUrl ? new URL(urlString, baseUrl) : new URL(urlString);
    } catch {
      return null;
    }
  }

  function normalizeHostnameInput(hostOrUrl) {
    if (!hostOrUrl || typeof hostOrUrl !== 'string') return '';
    let raw = hostOrUrl.trim();
    if (!raw) return '';
    if (raw.includes('://')) {
      const u = safeParseUrl(raw);
      raw = u ? u.hostname : '';
    }
    raw = raw.toLowerCase();
    // Strip optional [ipv6]:port or host:port
    if (raw.startsWith('[')) {
      const closeIdx = raw.indexOf(']');
      if (closeIdx > 0) raw = raw.slice(1, closeIdx);
      else raw = raw.slice(1);
    } else {
      const firstColon = raw.indexOf(':');
      if (firstColon > 0 && raw.indexOf(':', firstColon + 1) === -1 && /:\d+$/.test(raw)) {
        raw = raw.slice(0, firstColon);
      }
    }
    raw = raw.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    return raw;
  }

  function matchesDomain(hostOrUrl, domain) {
    const h = normalizeHostnameInput(hostOrUrl);
    const d = normalizeHostnameInput(domain);
    if (!h || !d) return false;
    return h === d || h.endsWith(`.${d}`);
  }

  function isPrivateIpv4Octets(a, b, c = 0) {
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true;
    return false;
  }

  function ipv4FromTwoHexWords(hiHex, loHex) {
    const hi = parseInt(hiHex, 16);
    const lo = parseInt(loHex, 16);
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) return '';
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  function parseIpv4Part(part) {
    if (!part) return NaN;
    if (/^0x[0-9a-f]+$/i.test(part)) return parseInt(part, 16);
    if (/^0[0-7]+$/.test(part)) return parseInt(part, 8);
    if (/^\d+$/.test(part)) return parseInt(part, 10);
    return NaN;
  }

  function parseIpv6ToWords(v6Raw) {
    let v6 = String(v6Raw || '').trim().toLowerCase().split('%')[0];
    if (!v6) return null;
    // Handle trailing IPv4 dotted quad (e.g. ::ffff:127.0.0.1)
    const lastColon = v6.lastIndexOf(':');
    let tailWords = [];
    if (lastColon >= 0 && v6.slice(lastColon + 1).includes('.')) {
      const ipv4Str = v6.slice(lastColon + 1);
      const octs = ipv4Str.split('.');
      if (octs.length !== 4 || !octs.every((p) => /^\d+$/.test(p))) return null;
      const nums = octs.map((p) => parseInt(p, 10));
      if (nums.some((n) => n < 0 || n > 255)) return null;
      tailWords = [(nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3]];
      v6 = v6.slice(0, lastColon);
      if (v6 === '' || v6 === ':') v6 = '::';
    }

    const halves = v6.split('::');
    if (halves.length > 2) return null;
    const leftParts = halves[0] ? halves[0].split(':').filter((p) => p.length > 0) : [];
    const rightParts = halves.length === 2 && halves[1] ? halves[1].split(':').filter((p) => p.length > 0) : [];
    const parseWord = (s) => (/^[0-9a-f]{1,4}$/i.test(s) ? parseInt(s, 16) : NaN);
    const leftWords = leftParts.map(parseWord);
    const rightWords = rightParts.map(parseWord);
    if (leftWords.some(Number.isNaN) || rightWords.some(Number.isNaN)) return null;

    const totalProvided = leftWords.length + rightWords.length + tailWords.length;
    if (halves.length === 1) {
      if (totalProvided !== 8) return null;
      return Uint16Array.from([...leftWords, ...tailWords]);
    }
    if (totalProvided > 8) return null;
    const zeros = new Array(8 - totalProvided).fill(0);
    return Uint16Array.from([...leftWords, ...zeros, ...rightWords, ...tailWords]);
  }

  function isPrivateIpv6Words(w) {
    if (!w || w.length !== 8) return true;
    const allZero0to5 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0;
    const allZero0to4 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
    // :: (unspecified) and ::1 (loopback)
    if (allZero0to5 && w[6] === 0 && (w[7] === 0 || w[7] === 1)) return true;
    // IPv4-compatible ::/96
    if (allZero0to5) {
      return isPrivateIpv4Octets((w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff);
    }
    // IPv4-mapped ::ffff:0:0/96
    if (allZero0to4 && w[5] === 0xffff) {
      return isPrivateIpv4Octets((w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff);
    }
    // IPv4-translated / SIIT ::ffff:0:0:0/96
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
      return isPrivateIpv4Octets((w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff);
    }
    // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
    if (w[0] === 0x0064 && w[1] === 0xff9b) {
      if (w[2] === 0x0001) return true;
      if (w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
        return isPrivateIpv4Octets((w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff);
      }
    }
    // Discard-Only 100::/64
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;
    // 6to4 2002::/16
    if (w[0] === 0x2002) {
      return isPrivateIpv4Octets((w[1] >> 8) & 0xff, w[1] & 0xff, (w[2] >> 8) & 0xff);
    }
    // Teredo 2001:0000::/32 (can embed private IPv4 XOR 0xffffffff) & Documentation 2001:db8::/32
    if (w[0] === 0x2001 && (w[1] === 0x0000 || w[1] === 0x0db8)) return true;
    // Unique local fc00::/7
    if ((w[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((w[0] & 0xffc0) === 0xfe80) return true;
    // Deprecated site-local fec0::/10
    if ((w[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((w[0] & 0xff00) === 0xff00) return true;
    return false;
  }

  function isPrivateOrLoopbackHost(hostInput) {
    const h = normalizeHostnameInput(hostInput);
    if (!h) return true;

    if (
      h === 'localhost' ||
      h.endsWith('.localhost') ||
      h.endsWith('.local') ||
      h.endsWith('.internal') ||
      h === 'home.arpa' ||
      h.endsWith('.home.arpa') ||
      h.endsWith('.lan') ||
      h === 'ip6-localhost' ||
      h === 'ip6-loopback' ||
      LOOPBACK_REBIND_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`))
    ) {
      return true;
    }

    // IPv6 literal
    if (h.includes(':')) {
      const words = parseIpv6ToWords(h);
      if (!words) return true;
      return isPrivateIpv6Words(words);
    }

    // Single-label intranet hostnames or numeric/hex integer IPv4 encodings
    if (!h.includes('.')) return true;
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;

    // Dotted IPv4 (including shorthand/octal/hex forms such as 127.1 or 0177.0.0.1)
    const parts = h.split('.');
    if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p))) {
      const nums = parts.map(parseIpv4Part);
      if (nums.some((n) => !Number.isFinite(n) || n < 0)) return true;
      if (nums.length === 4) {
        if (nums.some((n) => n > 255)) return true;
        return isPrivateIpv4Octets(nums[0], nums[1], nums[2]);
      }
      // Shorthand IPv4 (a.b or a.b.c): validate ranges and reconstruct 32-bit address
      const last = nums[nums.length - 1];
      let ipv4 = 0;
      if (nums.length === 2) {
        if (nums[0] > 255 || last > 0xffffff) return true;
        ipv4 = ((nums[0] & 0xff) << 24) | (last & 0xffffff);
      } else {
        if (nums[0] > 255 || nums[1] > 255 || last > 0xffff) return true;
        ipv4 = ((nums[0] & 0xff) << 24) | ((nums[1] & 0xff) << 16) | (last & 0xffff);
      }
      const a = (ipv4 >>> 24) & 0xff;
      const b = (ipv4 >>> 16) & 0xff;
      const c = (ipv4 >>> 8) & 0xff;
      return isPrivateIpv4Octets(a, b, c);
    }

    return false;
  }

  function isSafeHttpUrl(urlStr, { allowPrivate = false } = {}) {
    if (!urlStr || typeof urlStr !== 'string') return false;
    const u = safeParseUrl(urlStr.trim());
    if (!u) return false;
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    if (!allowPrivate) {
      if (isPrivateOrLoopbackHost(u.hostname)) return false;
    }
    return true;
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
      if (m.startsWith('audio/') || m === 'application/ogg') return true;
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

    const isValidId = (s) =>
      typeof s === 'string' &&
      /^[A-Za-z0-9_-]{11}$/.test(s) &&
      !/^(?:videoseries|live_stream)$/i.test(s);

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
    if (!raw || raw.length > 256) return 0;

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
    const re = /\b(\d{1,6})\s*(horas?|hrs?|h|minutos?|mins?|m|segundos?|segs?|secs?|s)\b/gi;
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
    if (siteInfo.isVideoPlatform) {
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
    if (p.length <= 2048) {
      const genPatterns = [
        /^\/watch\/([A-Za-z0-9_-]{4,})(?:\/|$)/i,
        /^\/video[./_-]([A-Za-z0-9_-]{4,})(?:\/|$)/i,
        /^\/videos?\/([A-Za-z0-9_-]{4,})(?:\/|$)/i,
        /^\/clip\/([A-Za-z0-9_-]{4,})(?:\/|$)/i,
        /^\/embed\/([A-Za-z0-9_-]{4,})(?:\/|$)/i,
      ];
      for (let i = 0; i < genPatterns.length; i++) {
        const m = p.match(genPatterns[i]);
        if (m) {
          if (i === 2 && !/\d/.test(m[1])) continue;
          return { siteKey, videoId: m[1], canonicalUrl: `${u.origin}${p}`, confidence: 'generic' };
        }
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

  function isDoppioMediaHost(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    return /(?:^|\.)doppio(?:cdn|streams)\.[a-z0-9-]+$/i.test(hostname.toLowerCase());
  }

  function isMouflonHlsUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return false;
    const u = safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false;
    const path = u.pathname.toLowerCase();
    if (!path.endsWith('.m3u8')) return false;
    if (/(?:^|\/)ping\.m3u8$/i.test(path)) return false;
    if (u.searchParams.has('psch') && u.searchParams.has('pkey')) return true;
    return isDoppioMediaHost(u.hostname);
  }

  function isStreamingSegmentUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return false;
    const u = safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false;

    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();

    // Global fragmented MSE/CMAF/HLS/DASH segment extensions
    if (/\.(?:m4s|cmfv|cmfa|cmft|m4f|ts)$/i.test(path)) return true;

    // Healthcheck / ping HLS manifests
    if (/(?:^|\/)ping\.m3u8$/i.test(path)) return true;

    // DoppioCDN / Stripchat streaming fMP4 segments & init chunks (preserve extensionless img.doppiocdn.*/thumbs/...)
    if (isDoppioMediaHost(host) && /\.(?:m4s|mp4|m4a|m4v|aac|ts|webm)$/i.test(path)) {
      return true;
    }

    // LL-HLS blocking playlist reload requests
    if (
      path.endsWith('.m3u8') &&
      (u.searchParams.has('_HLS_msn') || u.searchParams.has('_HLS_part') || u.searchParams.has('_HLS_skip'))
    ) {
      return true;
    }

    // Live HLS / HighWebMedia edge CDN chunks & sub-playlists (preserve thumbnails/images and master playlist.m3u8)
    if (
      host === 'stream.highwebmedia.com' ||
      host.endsWith('.stream.highwebmedia.com') ||
      path.includes('/live-hls/') ||
      path.includes('/live-fhls/') ||
      path.includes('/amlst:')
    ) {
      if (/\.(?:m4s|mp4|m4a|m4v|aac|ts|webm)$/i.test(path)) return true;
      if (path.endsWith('.m3u8') && /(?:^|\/)(?:chunklist[^/]*|llhls[_-][^/]*_(?:video|audio)[^/]*|audio[^/]*)\.m3u8$/i.test(path)) {
        return true;
      }
    }

    // Generic fMP4 / CMAF / LL-HLS / DASH segment & init filename patterns
    if (/\.(?:mp4|m4a|m4v|webm|aac)$/i.test(path)) {
      if (/\/(?:llhls|cmaf|fmp4|hls-segments|dash-segments)\//i.test(path)) return true;
      // Init segment filename (matches init.mp4, init_audio.m4a, v-0360p-0750k-libx264-init.mp4; not initial.mp4)
      if (/(?:^|\/)(?:[^/]*[-_.])?init(?:[_-]?(?:video|audio|v|a|stream|track)?\d*)?\.(?:mp4|m4a|m4v|webm)$/i.test(path)) {
        return true;
      }
      // Explicit indexed segment/chunk/frag/part filenames
      if (/(?:^|\/)(?:llhls|cmaf|fmp4|dash|hls)[_-](?:[a-z0-9_-]*[_-])?\d+(?:[._-]\d+)?\.(?:mp4|m4a|m4v|webm|aac)$/i.test(path)) {
        return true;
      }
      if (/(?:^|\/)(?:seg|segment|chunk|frag|fragment)[-_]?\d+(?:[._-]\d+)?\.(?:mp4|m4a|m4v|webm|aac)$/i.test(path)) {
        return true;
      }
      if (/(?:^|\/)part[_-](?:[a-z0-9_-]*[_-])?\d+(?:[._-]\d+)?\.(?:mp4|m4a|m4v|webm|aac)$/i.test(path)) {
        return true;
      }
      // Shaka / dash.js codec-tagged segment (e.g. v-0360p-0750k-libx264-s1.mp4, a-eng-0128k-aac-2c-s2.mp4)
      if (/(?:^|\/)(?:v|a|video|audio)[-_][^/]+[-_]s\d+\.(?:mp4|m4a|m4v|webm)$/i.test(path)) {
        return true;
      }
      // Generic HLS/DASH/CMAF segment query parameters (numeric part/segment/chunk/frag/msn/byterange)
      for (const param of ['part', 'segment', 'chunk', 'frag', 'msn', 'byterange']) {
        const val = u.searchParams.get(param);
        if (val !== null && /^\d+(?:[@-]\d+)?$/.test(val.trim())) {
          return true;
        }
      }
      // Generic HLS/DASH/CMAF directory + codec-tagged sequence filename
      if (
        /\/(?:hls|b-hls-[^/]+|dash|cmaf|llhls|fmp4)\//i.test(path) &&
        /(?:h264|h265|hevc|avc1|av01|av1|vp9|aac|mp4a)[_-]\d+/i.test(path)
      ) {
        return true;
      }
    }

    return false;
  }

  function getStreamSegmentTemplate(urlString) {
    const u = safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return '';
    const lastSlash = u.pathname.lastIndexOf('/');
    const dirPath = lastSlash >= 0 ? u.pathname.slice(0, lastSlash) : '';
    const filename = lastSlash >= 0 ? u.pathname.slice(lastSlash + 1) : u.pathname;
    if (!filename) return '';
    const dotIdx = filename.lastIndexOf('.');
    const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
    const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';
    if (!stem || !/\d/.test(stem)) return '';
    const normalizedStem = stem.replace(/\d+/g, '#');
    return `${u.origin}${dirPath}/${normalizedStem}${ext}`;
  }

  function isAudioOnlyHlsUrl(urlString) {
    const u = safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false;
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (host.endsWith('.googlevideo.com') && /\/itag\/(?:139|140|141|233|234|249|250|251)\//.test(path)) {
      return true;
    }
    if (!path.endsWith('.m3u8')) return false;
    if (/(?:^|\/)(?:audio[^/]*|hls_audio[^/]*|index-a\d+[^/]*|[^/]*[_-]audio(?:[_.-][^/]*)?|[^/]*[_-]ao(?:[_.-][^/]*)?)\.m3u8$/i.test(path)) {
      return true;
    }
    if (/\/(?:audio|aud|mp4a|aac|tracks-a\d+)\//i.test(path)) {
      return true;
    }
    return false;
  }

  function cleanHlsPlaylistUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return urlString;
    const u = safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return urlString;
    if (!u.pathname.toLowerCase().endsWith('.m3u8')) return urlString;
    let changed = false;
    for (const key of ['_HLS_msn', '_HLS_part', '_HLS_skip']) {
      if (u.searchParams.has(key)) {
        u.searchParams.delete(key);
        changed = true;
      }
    }
    return changed ? u.href : urlString;
  }

  function isSubPlaylistHlsUrl(urlString) {
    const u = safeParseUrl(urlString);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return false;
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (host.endsWith('.googlevideo.com') && path.includes('/api/manifest/hls_playlist/')) {
      return true;
    }
    if (!path.endsWith('.m3u8')) return false;
    if (isAudioOnlyHlsUrl(urlString)) return true;
    if (u.searchParams.has('_HLS_msn') || u.searchParams.has('_HLS_part') || u.searchParams.has('_HLS_skip')) {
      return true;
    }
    if (/\/tracks-[va]\d+\//i.test(path)) return true;
    return /(?:^|\/)(?:chunklist[^/]*|rendition[^/]*|index-a\d+[^/]*|audio[^/]*|hls_audio[^/]*|hls_\d+[^/]*|llhls[_-][^/]*_(?:video|audio)[^/]*|[^/]*_sfm4s[^/]*)\.m3u8$/i.test(path);
  }

  function isMasterHlsUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return false;
    if (!/\.m3u8(?:[?#]|$)/i.test(urlString)) return false;
    if (isAudioOnlyHlsUrl(urlString)) return false;
    return !isSubPlaylistHlsUrl(urlString);
  }

  function isIgnoredMediaUrl(urlString) {
    if (!urlString || typeof urlString !== 'string') return true;
    const trimmed = urlString.trim();
    if (!trimmed) return true;
    if (trimmed.startsWith('chrome-extension://') || trimmed.startsWith('moz-extension://') || trimmed.startsWith('about:')) {
      return true;
    }
    if (/youtube\.com\/(?:img\/desktop\/yt_|yts\/img\/)/i.test(trimmed)) {
      return true;
    }

    if (trimmed.startsWith('data:')) {
      if (trimmed.startsWith('data:image/')) {
        // Ignore tiny inline SVG/1x1 data placeholders
        return trimmed.length < 180;
      }
      if (trimmed.startsWith('data:audio/')) {
        return trimmed.length < 256 || !isSafeMediaDataUrl(trimmed);
      }
      return true;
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

    // Generic streaming segments/parts/init files & LL-HLS sub-playlists
    if (isStreamingSegmentUrl(trimmed)) {
      return true;
    }

    // Custom Mouflon HLS manifests (e.g. DoppioCDN) use non-standard segment tags; captured via MSE instead
    if (isMouflonHlsUrl(trimmed)) {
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
    if (matchesDomain(host, 'twimg.com')) {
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

    if (matchesDomain(host, 'suno.com') && path.includes('/api/forbidden')) {
      return true;
    }
    if (host === 'd2lwuy8qc234o3.cloudfront.net' && path.startsWith('/1/clip/')) {
      return true;
    }
    // Suno keeps a looping silence track attached to its player
    if (matchesDomain(host, 'suno.com') && /\/sil-\d+\.mp3$/i.test(path)) return true;

    // Common trackers, beacons, favicons
    if (path.endsWith('/favicon.ico') || path === '/favicon.ico') return true;
    if (host.includes('doubleclick.') || host.includes('google-analytics.') || host.includes('googletagmanager.')) return true;
    if (/(\/pixel\b|\/1x1\b|\/spacer\b|\/beacon\b|\/analytics\b)/.test(full)) return true;

    return false;
  }

  const AUXILIARY_URL_TOKEN_RE = /(?:^|[/._-])(avatar|avatars|snoovatar|userpic|profile[_-]?pic|profile[_-]?img|pfp|favicon|logo|logos|icon|icons|badge|badges|award|awards|emoji|emojis|emote|emotes|flair|flairs|sprite|sprites|achievement|trophy|trophies|medal|asacp|safe[_-]?labeling|rta[_-]?label|dmca[_-]?badge)(?:[/._-]|$)/i;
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
      let visited = 0;
      const docRef = scope.ownerDocument || (scope.nodeType === 9 ? scope : (typeof document !== 'undefined' ? document : null));
      if (docRef && typeof docRef.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
        try {
          const walker = docRef.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
          let cur = walker.nextNode();
          while (cur) {
            if (++visited > maxNodes) break;
            const sr = cur.shadowRoot;
            if (sr && typeof sr.querySelectorAll === 'function') {
              addMatches(sr);
              walkShadow(sr, depth + 1);
            }
            cur = walker.nextNode();
          }
          return;
        } catch {
          // fallback below
        }
      }
      let all = [];
      try {
        all = scope.querySelectorAll('*') || [];
      } catch {
        return;
      }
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
    if (!matchesDomain(host, 'twimg.com')) return false;
    const p = u.pathname.toLowerCase();
    return (
      p.startsWith('/profile_images/') ||
      p.startsWith('/profile_banners/') ||
      p.startsWith('/semantic_core_img/') ||
      p.startsWith('/card_img/') ||
      p.startsWith('/ad_img/')
    );
  }

  function detectAudioSignature(input, { assumeAudio = false } = {}) {
    if (!input) return null;
    const bytes = input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : null;
    if (!bytes || bytes.byteLength < 4) return null;

    const b0 = bytes[0];
    const b1 = bytes[1];
    const b2 = bytes[2];
    const b3 = bytes[3];

    // ID3v2 MP3 tag
    if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) {
      return { ext: 'mp3', mimeType: 'audio/mpeg' };
    }
    // Ogg container
    if (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) {
      return { ext: 'ogg', mimeType: 'audio/ogg' };
    }
    // FLAC
    if (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) {
      return { ext: 'flac', mimeType: 'audio/flac' };
    }
    // RIFF WAVE
    if (
      bytes.byteLength >= 12 &&
      b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45
    ) {
      return { ext: 'wav', mimeType: 'audio/wav' };
    }
    // ISO BMFF ftyp (M4A/M4B or generic ftyp when assumeAudio)
    if (
      bytes.byteLength >= 12 &&
      bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
    ) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (brand === 'M4A ' || brand === 'M4B ' || assumeAudio) {
        return { ext: 'm4a', mimeType: 'audio/mp4' };
      }
    }
    // EBML (WebM/Matroska) when assumeAudio
    if (assumeAudio && b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) {
      return { ext: 'weba', mimeType: 'audio/webm' };
    }
    // ADTS AAC sync
    if (b0 === 0xff && (b1 === 0xf1 || b1 === 0xf9)) {
      return { ext: 'aac', mimeType: 'audio/aac' };
    }
    // Raw MPEG Layer III frame sync (without ID3)
    if (
      b0 === 0xff &&
      (b1 & 0xe0) === 0xe0 &&
      (b1 & 0x18) !== 0x08 &&
      (b1 & 0x06) === 0x02 &&
      (b2 & 0xf0) !== 0xf0 &&
      (b2 & 0x0c) !== 0x0c
    ) {
      return { ext: 'mp3', mimeType: 'audio/mpeg' };
    }
    return null;
  }

  function parseContentDispositionFilename(headerValue) {
    if (!headerValue || typeof headerValue !== 'string') return '';
    const raw = headerValue.slice(0, 1024);
    let candidate = '';
    const extMatch = raw.match(/filename\*\s*=\s*(?:UTF-8|utf-8|iso-8859-1)?'[^']*'([^;\r\n]+)/i);
    if (extMatch && extMatch[1]) {
      const encoded = extMatch[1].trim().replace(/^["']|["']$/g, '');
      try {
        candidate = decodeURIComponent(encoded);
      } catch {
        candidate = encoded;
      }
    } else {
      const quoted = raw.match(/filename\s*=\s*"([^"\r\n]+)"/i);
      if (quoted && quoted[1]) {
        candidate = quoted[1].trim();
      } else {
        const bare = raw.match(/filename\s*=\s*([^;\r\n]+)/i);
        if (bare && bare[1]) {
          candidate = bare[1].trim().replace(/^['"]|['"]$/g, '');
        }
      }
    }
    if (!candidate) return '';
    candidate = candidate.slice(0, 512).replace(CONTROL_AND_BIDI_RE, '');
    const parts = candidate.split(/[/\\]+/).filter(Boolean);
    const leaf = (parts[parts.length - 1] || '').trim();
    return leaf.slice(0, 512);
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
      if (m === 'audio/mpeg' || m === 'audio/mp3' || m === 'audio/x-mpeg' || m === 'audio/mpeg3' || m === 'audio/x-mpeg-3') return 'mp3';
      if (m === 'audio/mp4' || m === 'audio/x-m4a' || m === 'audio/m4a' || m === 'audio/x-mp4') return 'm4a';
      if (m === 'audio/wav' || m === 'audio/x-wav' || m === 'audio/wave' || m === 'audio/vnd.wave' || m === 'audio/l16') return 'wav';
      if (m === 'audio/ogg' || m === 'application/ogg' || m === 'audio/vorbis' || m === 'audio/x-ogg' || m === 'audio/oga') return 'ogg';
      if (m === 'audio/opus' || m === 'audio/x-opus') return 'opus';
      if (m === 'audio/flac' || m === 'audio/x-flac') return 'flac';
      if (m === 'audio/aac' || m === 'audio/aacp' || m === 'audio/x-aac' || m === 'audio/mp4a-latm') return 'aac';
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
      if (urlString.startsWith('data:audio/')) {
        const dm = urlString.match(/^data:(audio\/[a-z0-9+.-]+)[;,]/i);
        if (dm) {
          return getExtensionFromUrlOrMime('', dm[1]);
        }
      }
      const u = safeParseUrl(urlString);
      if (u) {
        const KNOWN_QUERY_MEDIA_EXTS = new Set([
          'jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp', 'svg', 'ico',
          'mp4', 'm4v', 'mov', 'webm', 'mkv', 'm3u8', 'mpd', 'ts',
          'mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav', 'flac', 'weba',
        ]);
        const fmt = u.searchParams.get('format') || u.searchParams.get('fm') || u.searchParams.get('ext');
        if (fmt) {
          const clean = fmt.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (KNOWN_QUERY_MEDIA_EXTS.has(clean)) {
            return clean === 'jpeg' ? 'jpg' : clean;
          }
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
    if (
      matchesDomain(host, 'giphy.com') ||
      matchesDomain(host, 'tenor.com') ||
      matchesDomain(host, 'redgifs.com')
    ) {
      if (ext === 'mp4' || ext === 'webm' || ext === 'gif' || path.includes('gif')) return 'gif';
    }
    if (matchesDomain(host, 'imgur.com') && path.endsWith('.gifv')) return 'gif';

    if (GIF_EXTS.has(ext)) return 'gif';
    if (AUDIO_EXTS.has(ext)) return 'audio';
    if (h.mimeType) {
      const mt = h.mimeType.toLowerCase().split(';')[0].trim();
      if (mt.startsWith('audio/') || mt === 'application/ogg') return 'audio';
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
    const rawEntries = [];
    let pos = 0;
    const len = srcset.length;
    while (pos < len) {
      while (pos < len && (srcset[pos] === ',' || /\s/.test(srcset[pos]))) pos++;
      if (pos >= len) break;
      const urlStart = pos;
      while (pos < len && !/\s/.test(srcset[pos])) pos++;
      let rawUrl = srcset.slice(urlStart, pos);
      if (rawUrl.endsWith(',')) {
        rawUrl = rawUrl.replace(/,+$/, '');
        if (rawUrl) {
          for (const part of rawUrl.split(/,(?=(?:https?:\/\/|\/\/|\/))/i)) {
            if (part) rawEntries.push({ rawUrl: part, desc: '' });
          }
        }
        continue;
      }
      while (pos < len && /\s/.test(srcset[pos])) pos++;
      let desc = '';
      let parenDepth = 0;
      const descStart = pos;
      while (pos < len) {
        const ch = srcset[pos];
        if (ch === '(') parenDepth++;
        else if (ch === ')' && parenDepth > 0) parenDepth--;
        else if (ch === ',' && parenDepth === 0) break;
        pos++;
      }
      desc = srcset.slice(descStart, pos).trim().split(/\s+/)[0] || '';
      if (pos < len && srcset[pos] === ',') pos++;
      if (rawUrl) {
        const parts = rawUrl.split(/,(?=(?:https?:\/\/|\/\/|\/))/i).filter(Boolean);
        if (parts.length > 1) {
          for (let i = 0; i < parts.length - 1; i++) {
            rawEntries.push({ rawUrl: parts[i], desc: '' });
          }
          rawEntries.push({ rawUrl: parts[parts.length - 1], desc });
        } else {
          rawEntries.push({ rawUrl, desc });
        }
      }
    }

    const candidates = [];
    for (const { rawUrl, desc } of rawEntries) {
      if (!rawUrl) continue;
      const resolved = safeParseUrl(rawUrl, baseUrl);
      if (!resolved) continue;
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
      score: candidates[0].score,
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

  function stripEdgeChars(str, charSet) {
    let start = 0;
    let end = str.length;
    while (start < end && charSet.includes(str[start])) start++;
    while (end > start && charSet.includes(str[end - 1])) end--;
    return str.slice(start, end);
  }

  function sanitizeSegment(str, maxLen = 64) {
    if (!str || typeof str !== 'string') return '';
    const limit = Math.max(8, Number.isFinite(Number(maxLen)) ? Math.floor(Number(maxLen)) : 64);
    const bounded = str.length > 2048 ? str.slice(0, 2048) : str;
    let cleaned = stripEdgeChars(
      bounded
        .replace(CONTROL_AND_BIDI_RE, '')
        .replace(/\.\./g, '')
        .replace(/[<>:"/\\|?*]/g, '_')
        .replace(/\s+/g, '_')
        .replace(/_+/g, '_'),
      '._'
    );
    const cps = Array.from(cleaned);
    if (cps.length > limit) {
      let head = cps.slice(0, limit).join('');
      if (cps[limit] !== '_') {
        const cut = head.lastIndexOf('_');
        if (cut >= Math.max(8, Math.floor(limit / 2))) {
          head = head.slice(0, cut);
        }
      }
      cleaned = stripEdgeChars(head, '._');
    }
    cleaned = stripEdgeChars(truncateUtf8Bytes(cleaned, 128), '._');
    if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
      cleaned = `_${cleaned}`;
    }
    return cleaned;
  }

  function normalizeAllowedExt(rawExt, defaultExt = 'bin') {
    const clean = String(rawExt || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (clean && ALLOWED_DOWNLOAD_EXTS.has(clean)) return clean;
    const def = String(defaultExt || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '');
    return ALLOWED_DOWNLOAD_EXTS.has(def) ? def : 'bin';
  }

  function sanitizeFilename(name, fallbackExt) {
    const extClean = normalizeAllowedExt(fallbackExt, 'bin');
    if (!name || typeof name !== 'string') {
      return `media_${Date.now()}.${extClean}`;
    }
    const bounded = name.length > 2048 ? `${name.slice(0, 1980)}${name.slice(-64)}` : name;
    let cleaned = bounded
      .replace(CONTROL_AND_BIDI_RE, '')
      .replace(/\.\./g, '')
      .replace(/[<>:"/\\|?*]/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_');

    // Strip leading/trailing dots and underscores linearly before checking extension
    cleaned = stripEdgeChars(cleaned, '._');
    const dotIdx = cleaned.lastIndexOf('.');
    let base = cleaned;
    let ext = extClean;

    if (dotIdx > 0) {
      const candidateExt = cleaned.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (candidateExt && candidateExt.length <= 5 && ALLOWED_DOWNLOAD_EXTS.has(candidateExt)) {
        base = cleaned.slice(0, dotIdx);
        ext = candidateExt;
      } else if (candidateExt && candidateExt.length <= 6 && !/^\d+$/.test(candidateExt)) {
        // Non-allowlisted / potentially dangerous extension (e.g. .hta, .exe, .svg, .html): neutralize dot
        base = `${cleaned.slice(0, dotIdx)}_${candidateExt}`;
        ext = extClean;
      } else {
        // Dotted title like "release_2.04" -> keep full base and append safe fallback ext
        base = cleaned;
        ext = extClean;
      }
    }

    base = stripEdgeChars(base, '._');
    if (!base) base = 'media';
    const maxBase = Math.max(8, 100 - ext.length - 1);
    const cps = Array.from(base);
    if (cps.length > maxBase) {
      base = stripEdgeChars(cps.slice(0, maxBase).join(''), '._ \t\r\n-') || 'media';
    }
    base = stripEdgeChars(truncateUtf8Bytes(base, 200), '._ \t\r\n-') || 'media';
    if (WINDOWS_RESERVED_NAME_RE.test(base)) {
      base = `_${base}`;
    }
    return `${base}.${ext}`;
  }

  const SAFE_RASTER_IMAGE_DATA_URL_RE =
    /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:;(?:base64|charset=[a-z0-9_-]+))*?,/i;
  const SAFE_MEDIA_DATA_URL_RE =
    /^data:(?:image\/(?:png|jpe?g|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon)|audio\/(?:mpeg|mp3|mp4|x-m4a|m4a|aac|aacp|ogg|opus|wav|x-wav|wave|flac|x-flac|webm)|video\/(?:mp4|webm|quicktime|ogg|x-m4v))(?:;(?:base64|charset=[a-z0-9_-]+))*?,/i;
  const ASCII_CTRL_RE = /[\u0000-\u001f\u007f]/;

  function isSafeRasterImageDataUrl(str, maxBytes = 15 * 1024 * 1024) {
    if (typeof str !== 'string') return false;
    const s = str.trim();
    if (!s) return false;
    const maxLen = Math.floor((Number(maxBytes) || 15 * 1024 * 1024) * 1.38) + 256;
    if (s.length > maxLen) return false;
    if (!SAFE_RASTER_IMAGE_DATA_URL_RE.test(s)) return false;
    return !ASCII_CTRL_RE.test(s);
  }

  function isSafeMediaDataUrl(str, maxBytes = 64 * 1024 * 1024) {
    if (typeof str !== 'string') return false;
    const s = str.trim();
    if (!s) return false;
    const maxLen = Math.floor((Number(maxBytes) || 64 * 1024 * 1024) * 1.38) + 256;
    if (s.length > maxLen) return false;
    if (!SAFE_MEDIA_DATA_URL_RE.test(s)) return false;
    return !ASCII_CTRL_RE.test(s);
  }

  const COMPOUND_CCTLD_SLDS = new Set(['com', 'co', 'org', 'net', 'gov', 'edu', 'mil', 'ac', 'jus', 'ne', 'or']);

  function fallbackSiteKey(sourceStr) {
    if (!sourceStr || typeof sourceStr !== 'string') return 'site';
    const u = safeParseUrl(sourceStr.includes('://') ? sourceStr : `https://${sourceStr}`);
    const host = (u ? u.hostname : sourceStr).toLowerCase().replace(/^www\./, '');
    if (isXHostname(host)) return 'x';
    const parts = host.split('.').filter(Boolean);
    const idx =
      parts.length >= 3 &&
      parts[parts.length - 1].length === 2 &&
      COMPOUND_CCTLD_SLDS.has(parts[parts.length - 2])
        ? parts.length - 3
        : parts.length - 2;
    const seg = parts.length >= 2 ? parts[Math.max(0, idx)] : parts[0];
    return sanitizeSegment(seg || 'site').toLowerCase() || 'site';
  }

  function buildDownloadSegments(item, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const baseSubfolder = opts.baseSubfolder !== undefined ? String(opts.baseSubfolder) : 'iBaixador';
    const organizeBySite = opts.organizeBySite !== false;
    const organizeByAuthor = Boolean(opts.organizeByAuthor);
    const useCustomRoot = Boolean(opts.useCustomRoot);

    const rawExt =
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
    const ext = normalizeAllowedExt(rawExt, 'bin');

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

    const isVirtualEngine = (e) => e === 'mse' || e === 'youtube-vod';
    const isResolvedItem = (it) =>
      !it.needsResolve &&
      (isVirtualEngine(it.engine) ||
        (Boolean(it.url) && !it.url.includes('amplify_video_thumb') && !it.url.includes('ext_tw_video_thumb') && !it.url.startsWith('blob:')));

    const existingResolved = isResolvedItem(existing);
    const incomingResolved = isResolvedItem(incoming);

    const isDirectVideoItem = (it) =>
      !it.needsResolve && !isVirtualEngine(it.engine) && it.kind === 'video' && isVideoUrlLike(it.url, it.mimeType);
    const hasProbedVariants = (it) => Array.isArray(it.variants) && it.variants.some((v) => v.probed);
    const isUnprobedMse = (it) => isVirtualEngine(it.engine) && !hasProbedVariants(it);

    const mergedHlsKnownVod = Boolean(existing.hlsKnownVod || incoming.hlsKnownVod);
    const mergedIsLive = mergedHlsKnownVod ? false : Boolean(existing.isLiveStream || incoming.isLiveStream);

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
    } else if (isDirectVideoItem(existing) && isUnprobedMse(incoming)) {
      winner = existing;
      other = incoming;
      bestUrl = existing.url;
      needsResolve = false;
      resolvedEngine = '';
    } else if (isUnprobedMse(existing) && isDirectVideoItem(incoming)) {
      winner = incoming;
      other = existing;
      bestUrl = incoming.url;
      needsResolve = false;
      resolvedEngine = '';
    } else if (isVirtualEngine(existing.engine) && isVirtualEngine(incoming.engine)) {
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
      resolvedEngine = mergedIsLive
        ? 'mse'
        : (existing.engine === 'youtube-vod' || incoming.engine === 'youtube-vod')
          ? 'youtube-vod'
          : 'mse';
    } else {
      bestUrl = chooseBetterUrl(existing.url, incoming.url);
      winner = bestUrl === existing.url ? existing : incoming;
      other = winner === existing ? incoming : existing;
      needsResolve = Boolean(existing.needsResolve && incoming.needsResolve);
      resolvedEngine = winner.engine || '';
    }

    if (mergedIsLive && isVirtualEngine(resolvedEngine)) {
      resolvedEngine = 'mse';
    }

    const bestMime = winner.mimeType || other.mimeType || '';
    const mimeExt = bestMime ? getExtensionFromUrlOrMime('', bestMime) : '';
    const urlHasExt = (() => {
      if (!bestUrl || bestUrl.startsWith('blob:') || bestUrl.startsWith('data:')) return false;
      const p = safeParseUrl(bestUrl);
      return Boolean(p && /\.[a-z0-9]{2,5}$/i.test(p.pathname));
    })();
    const bestExt =
      ((!urlHasExt && mimeExt) ? mimeExt : '') ||
      winner.ext ||
      getExtensionFromUrlOrMime(bestUrl, winner.mimeType) ||
      other.ext ||
      '';
    const isGenericBrandLogo = (u) => /youtube\.com\/(?:img\/desktop\/yt_|yts\/img\/)/i.test(String(u || ''));
    const isNonAvPreview = (prevUrl) =>
      Boolean(prevUrl) &&
      !isGenericBrandLogo(prevUrl) &&
      !prevUrl.includes('.m3u8') &&
      !isVideoUrlLike(prevUrl) &&
      !isAudioUrlLike(prevUrl);
    const validIncomingPoster = incoming.posterUrl && !isGenericBrandLogo(incoming.posterUrl) ? incoming.posterUrl : '';
    const validExistingPoster = existing.posterUrl && !isGenericBrandLogo(existing.posterUrl) ? existing.posterUrl : '';
    const bestPoster = validIncomingPoster || validExistingPoster || '';
    const bestPreview =
      bestPoster ||
      (isNonAvPreview(winner.previewUrl) ? winner.previewUrl : '') ||
      (isNonAvPreview(other.previewUrl) ? other.previewUrl : '') ||
      ((winner.kind === 'video' || winner.kind === 'audio') ? '' : bestUrl);

    const site = (isXHostname(existing.site) || isInstagramHostname(existing.site) || isSunoHostname(existing.site))
      ? existing.site
      : (isXHostname(incoming.site) || isInstagramHostname(incoming.site) || isSunoHostname(incoming.site))
        ? incoming.site
        : (existing.site || incoming.site || '');

    const isGenericFn = (fn) => !fn || /^(?:media|audio)_\d+\./i.test(fn) || /\.m3u8$/i.test(fn);
    let filename = !isGenericFn(winner.filename)
      ? winner.filename
      : !isGenericFn(other.filename)
        ? other.filename
        : (winner.filename || other.filename || '');
    if (filename && !urlHasExt && mimeExt && (winner.kind === 'audio' || other.kind === 'audio')) {
      const fnDot = filename.lastIndexOf('.');
      const fnExt = fnDot > 0 ? filename.slice(fnDot + 1).toLowerCase() : '';
      if (fnExt && fnExt !== mimeExt && ALLOWED_DOWNLOAD_EXTS.has(mimeExt)) {
        filename = sanitizeFilename(`${filename.slice(0, fnDot)}.${mimeExt}`, mimeExt);
      }
    }

    // Priority for variants: live -> [] ; else probed (/probe) > detected (YT_PLAYER_DATA, preserving richer list) > fallback DOM presets
    const hasProbed = (vList) => (vList || []).some((v) => v.probed);
    const hasDetected = (vList) => (vList || []).some((v) => v.detected);
    const pickRicherVariantList = (existingList, incomingList, flagKey) => {
      const countVideo = (list) => (list || []).filter((v) => v && v[flagKey] && !v.audioOnly).length;
      const maxHeight = (list) =>
        (list || []).reduce((m, v) => (v && v[flagKey] && !v.audioOnly ? Math.max(m, Number(v.height) || 0) : m), 0);
      const eCount = countVideo(existingList);
      const iCount = countVideo(incomingList);
      if (eCount > iCount) return mergeVariants(existingList, []);
      if (eCount === iCount && maxHeight(existingList) > maxHeight(incomingList)) {
        return mergeVariants(existingList, []);
      }
      return mergeVariants(incomingList, []);
    };
    let variants;
    if (mergedIsLive && isVirtualEngine(resolvedEngine)) {
      variants = [];
    } else if (hasProbed(incoming.variants) && hasProbed(existing.variants)) {
      variants = pickRicherVariantList(existing.variants, incoming.variants, 'probed');
    } else if (hasProbed(incoming.variants)) {
      variants = mergeVariants(incoming.variants, []);
    } else if (hasProbed(existing.variants)) {
      variants = mergeVariants(existing.variants, []);
    } else if (hasDetected(incoming.variants) && hasDetected(existing.variants)) {
      variants = pickRicherVariantList(existing.variants, incoming.variants, 'detected');
    } else if (hasDetected(incoming.variants)) {
      variants = mergeVariants(incoming.variants, []);
    } else if (hasDetected(existing.variants)) {
      variants = mergeVariants(existing.variants, []);
    } else {
      variants = mergeVariants(existing.variants, incoming.variants);
    }

    const ew = Number(existing.width) || 0;
    const eh = Number(existing.height) || 0;
    const iw = Number(incoming.width) || 0;
    const ih = Number(incoming.height) || 0;
    const eReal = ew > 0 && eh > 0 && !existing.widthEstimated;
    const iReal = iw > 0 && ih > 0 && !incoming.widthEstimated;
    let width = 0;
    let height = 0;
    let widthEstimated = false;
    if (iReal && !eReal) {
      width = iw;
      height = ih;
    } else if (eReal && !iReal) {
      width = ew;
      height = eh;
    } else if (iReal && eReal) {
      if (iw * ih >= ew * eh) {
        width = iw;
        height = ih;
      } else {
        width = ew;
        height = eh;
      }
    } else if (iw * ih > 0 || ew * eh > 0) {
      if (iw * ih >= ew * eh) {
        width = iw;
        height = ih;
        widthEstimated = Boolean(incoming.widthEstimated);
      } else {
        width = ew;
        height = eh;
        widthEstimated = Boolean(existing.widthEstimated);
      }
    } else {
      width = Math.max(ew, iw);
      height = Math.max(eh, ih);
      widthEstimated = Boolean(width > 0 && (existing.widthEstimated || incoming.widthEstimated));
    }
    const durationMs = Math.max(existing.durationMs || 0, incoming.durationMs || 0);

    // Prefer gif over video if one source identified animated_gif
    const kind = existing.kind === 'gif' || incoming.kind === 'gif'
      ? 'gif'
      : existingResolved ? existing.kind : (incoming.kind || existing.kind);

    const hlsCandidates = [existing.hlsUrl, incoming.hlsUrl]
      .filter(Boolean)
      .map((u) => cleanHlsPlaylistUrl(u));
    const nonAudioHls = hlsCandidates.filter((u) => !isAudioOnlyHlsUrl(u));
    const mergedHlsUrl =
      nonAudioHls.find((u) => isMasterHlsUrl(u)) ||
      nonAudioHls[0] ||
      hlsCandidates[0] ||
      '';

    const isRichPostUrl = (u) => /\/(?:status\/\d+|p\/[^/]+|reel\/[^/]+|tv\/[^/]+|stories\/[^/]+|song\/[0-9a-f-]+|watch\?v=)/i.test(String(u || ''));
    const bestPostUrl =
      (isRichPostUrl(incoming.postUrl) ? incoming.postUrl : '') ||
      (isRichPostUrl(existing.postUrl) ? existing.postUrl : '') ||
      incoming.postUrl ||
      existing.postUrl ||
      '';
    const isPlaceholderCaption = (s) =>
      /^(?:YouTube_[A-Za-z0-9_-]{6,}|XVideos_\d+|Suno\s+[0-9a-f]{6,})$/i.test(String(s || '').trim());
    const inCap = incoming.caption ? incoming.caption.trim() : '';
    const exCap = existing.caption ? existing.caption.trim() : '';
    const bestCaption =
      (inCap && !isPlaceholderCaption(inCap) ? inCap : '') ||
      (exCap && !isPlaceholderCaption(exCap) ? exCap : '') ||
      inCap ||
      exCap ||
      '';

    return {
      ...existing,
      ...incoming,
      id: existing.id,
      kind,
      engine: resolvedEngine,
      isPrimaryVideo: Boolean(existing.isPrimaryVideo || incoming.isPrimaryVideo),
      isLiveStream: mergedIsLive,
      hlsKnownVod: mergedHlsKnownVod,
      site,
      url: bestUrl,
      previewUrl: (kind === 'video' || kind === 'audio') ? bestPreview : (bestPreview || bestUrl),
      posterUrl: bestPoster,
      hlsUrl: mergedHlsUrl,
      ext: bestExt,
      mimeType: bestMime,
      width,
      height,
      widthEstimated: Boolean(widthEstimated),
      durationMs,
      variants,
      needsResolve,
      isAuxiliary: Boolean(existing.isAuxiliary && incoming.isAuxiliary),
      author: incoming.author || existing.author || '',
      authorName: incoming.authorName || existing.authorName || '',
      postId: incoming.postId || existing.postId || '',
      postUrl: bestPostUrl,
      caption: bestCaption,
      sunoClipId: incoming.sunoClipId || existing.sunoClipId || '',
      sunoEncrypted: Boolean(existing.sunoEncrypted || incoming.sunoEncrypted),
      sizeBytes: Math.max(Number(existing.sizeBytes) || 0, Number(incoming.sizeBytes) || 0),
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
      const statusMatch = u.pathname.match(/\/status\/(\d+)/i);
      if (statusMatch) {
        return `x:status:${statusMatch[1]}`;
      }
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
    matchesDomain,
    isPrivateOrLoopbackHost,
    isSafeHttpUrl,
    isSafeRasterImageDataUrl,
    isSafeMediaDataUrl,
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
    isStreamingSegmentUrl,
    isMouflonHlsUrl,
    getStreamSegmentTemplate,
    isAudioOnlyHlsUrl,
    cleanHlsPlaylistUrl,
    isSubPlaylistHlsUrl,
    isMasterHlsUrl,
    isIgnoredMediaUrl,
    isXAuxiliaryImageUrl,
    isAuxiliaryAssetUrl,
    querySelectorAllDeep,
    detectAudioSignature,
    parseContentDispositionFilename,
    getExtensionFromUrlOrMime,
    classifyMediaUrl,
    parseDimensionsFromUrl,
    parseSrcsetBest,
    normalizeUrlKey,
    sanitizeSegment,
    sanitizeFilename,
    ALLOWED_DOWNLOAD_EXTS,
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
