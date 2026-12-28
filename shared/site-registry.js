(function initIBaixadorSites(root) {
  'use strict';

  const DASHBOARD_ICONS_BASE = 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/';

  const BUNDLED_ICON_SLUGS = new Set([
    'x',
    'youtube',
    'reddit',
    'instagram',
    'tiktok',
    'pinterest',
    'twitch',
    'facebook',
    'suno',
    'vimeo',
    'kick',
    'generic',
  ]);

  const KNOWN_SITES = {
    'x.com': { siteKey: 'x', siteName: 'X', dashboardIcon: 'x', bundledIcon: 'x' },
    'twitter.com': { siteKey: 'x', siteName: 'X', dashboardIcon: 'x', bundledIcon: 'x' },
    'twimg.com': { siteKey: 'x', siteName: 'X', dashboardIcon: 'x', bundledIcon: 'x' },
    'youtube.com': { siteKey: 'youtube', siteName: 'YouTube', dashboardIcon: 'youtube', bundledIcon: 'youtube', isVideoPlatform: true },
    'youtu.be': { siteKey: 'youtube', siteName: 'YouTube', dashboardIcon: 'youtube', bundledIcon: 'youtube', isVideoPlatform: true },
    'youtube-nocookie.com': { siteKey: 'youtube', siteName: 'YouTube', dashboardIcon: 'youtube', bundledIcon: 'youtube', isVideoPlatform: true },
    'reddit.com': { siteKey: 'reddit', siteName: 'Reddit', dashboardIcon: 'reddit', bundledIcon: 'reddit', isVideoPlatform: true },
    'redd.it': { siteKey: 'reddit', siteName: 'Reddit', dashboardIcon: 'reddit', bundledIcon: 'reddit', isVideoPlatform: true },
    'instagram.com': { siteKey: 'instagram', siteName: 'Instagram', dashboardIcon: 'instagram', bundledIcon: 'instagram', isVideoPlatform: true },
    'instagr.am': { siteKey: 'instagram', siteName: 'Instagram', dashboardIcon: 'instagram', bundledIcon: 'instagram', isVideoPlatform: true },
    'tiktok.com': { siteKey: 'tiktok', siteName: 'TikTok', dashboardIcon: 'tiktok', bundledIcon: 'tiktok', isVideoPlatform: true },
    'pinterest.com': { siteKey: 'pinterest', siteName: 'Pinterest', dashboardIcon: 'pinterest', bundledIcon: 'pinterest' },
    'pin.it': { siteKey: 'pinterest', siteName: 'Pinterest', dashboardIcon: 'pinterest', bundledIcon: 'pinterest' },
    'twitch.tv': { siteKey: 'twitch', siteName: 'Twitch', dashboardIcon: 'twitch', bundledIcon: 'twitch', isVideoPlatform: true },
    'onlyfans.com': { siteKey: 'onlyfans', siteName: 'OnlyFans', dashboardIcon: 'onlyfans', bundledIcon: null },
    'xvideos.com': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIcon: 'xvideos', bundledIcon: null, isVideoPlatform: true },
    'xvideos.es': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIcon: 'xvideos', bundledIcon: null, isVideoPlatform: true },
    'xvideos2.com': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIcon: 'xvideos', bundledIcon: null, isVideoPlatform: true },
    'xvideos3.com': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIcon: 'xvideos', bundledIcon: null, isVideoPlatform: true },
    'xvideos.red': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIcon: 'xvideos', bundledIcon: null, isVideoPlatform: true },
    'pornhub.com': { siteKey: 'pornhub', siteName: 'Pornhub', dashboardIcon: 'pornhub', bundledIcon: null, isVideoPlatform: true },
    'pornhubpremium.com': { siteKey: 'pornhub', siteName: 'Pornhub', dashboardIcon: 'pornhub', bundledIcon: null, isVideoPlatform: true },
    'pornhub.org': { siteKey: 'pornhub', siteName: 'Pornhub', dashboardIcon: 'pornhub', bundledIcon: null, isVideoPlatform: true },
    'xnxx.com': { siteKey: 'xnxx', siteName: 'XNXX', dashboardIcon: 'xnxx', bundledIcon: null, isVideoPlatform: true },
    'xnxx.es': { siteKey: 'xnxx', siteName: 'XNXX', dashboardIcon: 'xnxx', bundledIcon: null, isVideoPlatform: true },
    'xnxx2.com': { siteKey: 'xnxx', siteName: 'XNXX', dashboardIcon: 'xnxx', bundledIcon: null, isVideoPlatform: true },
    'xnxx3.com': { siteKey: 'xnxx', siteName: 'XNXX', dashboardIcon: 'xnxx', bundledIcon: null, isVideoPlatform: true },
    'xhamster.com': { siteKey: 'xhamster', siteName: 'xHamster', dashboardIcon: 'xhamster', bundledIcon: null, isVideoPlatform: true },
    'xhamster2.com': { siteKey: 'xhamster', siteName: 'xHamster', dashboardIcon: 'xhamster', bundledIcon: null, isVideoPlatform: true },
    'xhamster3.com': { siteKey: 'xhamster', siteName: 'xHamster', dashboardIcon: 'xhamster', bundledIcon: null, isVideoPlatform: true },
    'xhamster.desi': { siteKey: 'xhamster', siteName: 'xHamster', dashboardIcon: 'xhamster', bundledIcon: null, isVideoPlatform: true },
    'redtube.com': { siteKey: 'redtube', siteName: 'RedTube', dashboardIcon: 'redtube', bundledIcon: null, isVideoPlatform: true },
    'redtube.com.br': { siteKey: 'redtube', siteName: 'RedTube', dashboardIcon: 'redtube', bundledIcon: null, isVideoPlatform: true },
    'youporn.com': { siteKey: 'youporn', siteName: 'YouPorn', dashboardIcon: 'youporn', bundledIcon: null, isVideoPlatform: true },
    'spankbang.com': { siteKey: 'spankbang', siteName: 'SpankBang', dashboardIcon: 'spankbang', bundledIcon: null, isVideoPlatform: true },
    'eporner.com': { siteKey: 'eporner', siteName: 'Eporner', dashboardIcon: 'eporner', bundledIcon: null, isVideoPlatform: true },
    'tnaflix.com': { siteKey: 'tnaflix', siteName: 'TNAFlix', dashboardIcon: 'tnaflix', bundledIcon: null, isVideoPlatform: true },
    'tube8.com': { siteKey: 'tube8', siteName: 'Tube8', dashboardIcon: 'tube8', bundledIcon: null, isVideoPlatform: true },
    'hqporner.com': { siteKey: 'hqporner', siteName: 'HQPorner', dashboardIcon: 'hqporner', bundledIcon: null, isVideoPlatform: true },
    'rule34video.com': { siteKey: 'rule34video', siteName: 'Rule34Video', dashboardIcon: 'rule34video', bundledIcon: null, isVideoPlatform: true },
    'odysee.com': { siteKey: 'odysee', siteName: 'Odysee', dashboardIcon: 'odysee', bundledIcon: null, isVideoPlatform: true },
    'streamable.com': { siteKey: 'streamable', siteName: 'Streamable', dashboardIcon: 'streamable', bundledIcon: null, isVideoPlatform: true },
    'vk.com': { siteKey: 'vk', siteName: 'VK', dashboardIcon: 'vk', bundledIcon: null, isVideoPlatform: true },
    'ok.ru': { siteKey: 'ok', siteName: 'OK.ru', dashboardIcon: 'ok', bundledIcon: null, isVideoPlatform: true },
    'imgur.com': { siteKey: 'imgur', siteName: 'Imgur', dashboardIcon: 'imgur', bundledIcon: null },
    'giphy.com': { siteKey: 'giphy', siteName: 'GIPHY', dashboardIcon: 'giphy', bundledIcon: null },
    'tenor.com': { siteKey: 'tenor', siteName: 'Tenor', dashboardIcon: 'tenor', bundledIcon: null },
    'vimeo.com': { siteKey: 'vimeo', siteName: 'Vimeo', dashboardIcon: 'vimeo', bundledIcon: 'vimeo', isVideoPlatform: true },
    'dailymotion.com': { siteKey: 'dailymotion', siteName: 'Dailymotion', dashboardIcon: 'dailymotion', bundledIcon: null, isVideoPlatform: true },
    'dai.ly': { siteKey: 'dailymotion', siteName: 'Dailymotion', dashboardIcon: 'dailymotion', bundledIcon: null, isVideoPlatform: true },
    'rumble.com': { siteKey: 'rumble', siteName: 'Rumble', dashboardIcon: 'rumble', bundledIcon: null, isVideoPlatform: true },
    'kick.com': { siteKey: 'kick', siteName: 'Kick', dashboardIcon: 'kick', bundledIcon: 'kick', isVideoPlatform: true },
    'stripchat.com': { siteKey: 'stripchat', siteName: 'Stripchat', dashboardIcon: 'stripchat', bundledIcon: null, isVideoPlatform: true },
    'chaturbate.com': { siteKey: 'chaturbate', siteName: 'Chaturbate', dashboardIcon: 'chaturbate', bundledIcon: null, isVideoPlatform: true },
    'bongacams.com': { siteKey: 'bongacams', siteName: 'BongaCams', dashboardIcon: 'bongacams', bundledIcon: null, isVideoPlatform: true },
    'cam4.com': { siteKey: 'cam4', siteName: 'CAM4', dashboardIcon: 'cam4', bundledIcon: null, isVideoPlatform: true },
    'myfreecams.com': { siteKey: 'myfreecams', siteName: 'MyFreeCams', dashboardIcon: 'myfreecams', bundledIcon: null, isVideoPlatform: true },
    'facebook.com': { siteKey: 'facebook', siteName: 'Facebook', dashboardIcon: 'facebook', bundledIcon: 'facebook', isVideoPlatform: true },
    'fb.watch': { siteKey: 'facebook', siteName: 'Facebook', dashboardIcon: 'facebook', bundledIcon: 'facebook', isVideoPlatform: true },
    'bilibili.com': { siteKey: 'bilibili', siteName: 'Bilibili', dashboardIcon: 'bilibili', bundledIcon: null, isVideoPlatform: true },
    'soundcloud.com': { siteKey: 'soundcloud', siteName: 'SoundCloud', dashboardIcon: 'soundcloud', bundledIcon: null },
    'tumblr.com': { siteKey: 'tumblr', siteName: 'Tumblr', dashboardIcon: 'tumblr', bundledIcon: null },
    'suno.com': { siteKey: 'suno', siteName: 'Suno', dashboardIcon: 'suno', bundledIcon: 'suno' },
    'suno.ai': { siteKey: 'suno', siteName: 'Suno', dashboardIcon: 'suno', bundledIcon: 'suno' },
  };

  const COMPOUND_CCTLD_SLDS = new Set([
    'com', 'co', 'org', 'net', 'gov', 'edu', 'ac', 'mil', 'nom',
    'adv', 'ind', 'inf', 'jus', 'leg', 'med', 'mus', 'pro', 'srv', 'tur', 'vet',
    'art', 'blog', 'eco', 'emp', 'eng', 'esp', 'etc', 'far', 'flog', 'fm', 'fnd',
    'fot', 'fst', 'g12', 'ggf', 'imb', 'jor', 'lel', 'mat', 'not', 'ntr', 'odo',
    'ppg', 'psi', 'qsl', 'radio', 'rec', 'slg', 'taxi', 'teo', 'tmp', 'trd',
    'vlog', 'wiki', 'zlg', 'or', 'ne', 'go', 'gr', 'ed', 'lg', 'ad', 'id', 'me',
    'plc', 'ltd', 'sch', 'nhs', 'mod',
  ]);

  function extractDomain(urlOrHost) {
    if (!urlOrHost || typeof urlOrHost !== 'string') return '';
    const trimmed = urlOrHost.trim();
    if (!trimmed) return '';
    if (trimmed.includes('://')) {
      try {
        return new URL(trimmed).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/^www\./, '');
      } catch {
        return '';
      }
    }
    const hostPart = trimmed.toLowerCase().split('/')[0];
    if (hostPart.startsWith('[')) {
      const endBracket = hostPart.indexOf(']');
      if (endBracket > 1) return hostPart.slice(1, endBracket);
    }
    // Raw unbracketed IPv6 literal (e.g. "::1" or "fe80::1")
    if ((hostPart.match(/:/g) || []).length >= 2) return hostPart;
    return hostPart.split(':')[0].replace(/^www\./, '');
  }

  function sanitizeKey(str) {
    return (str || 'site')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'site';
  }

  function isPrivateDomain(domain) {
    if (!domain) return true;
    if (root.IBaixadorUtils?.isPrivateOrLoopbackHost?.(domain)) return true;
    if (domain === 'localhost' || domain.endsWith('.localhost') || domain.endsWith('.local') || !domain.includes('.')) {
      return true;
    }
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(domain)) {
      const [a, b] = domain.split('.').map(Number);
      if (a === 10 || a === 127 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)) {
        return true;
      }
    }
    return false;
  }

  function getBundledIconUrl(slug) {
    const safeSlug = BUNDLED_ICON_SLUGS.has(slug) ? slug : 'generic';
    const relPath = `icons/sites/${safeSlug}.svg`;
    try {
      const ext = root.IBaixadorBrowser?.getExtApi?.();
      if (ext?.runtime && typeof ext.runtime.getURL === 'function') {
        return ext.runtime.getURL(relPath);
      }
    } catch {
      // ignore outside extension context
    }
    return relPath;
  }

  function buildDashboardIconUrl(slug) {
    const clean = String(slug || '')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!clean) return getBundledIconUrl('generic');
    return `${DASHBOARD_ICONS_BASE}${clean}.svg`;
  }

  function buildFallbackFaviconUrl(domain) {
    if (!domain || isPrivateDomain(domain)) return getBundledIconUrl('generic');
    try {
      const ext = root.IBaixadorBrowser?.getExtApi?.();
      const baseUrl = ext?.runtime?.getURL?.('');
      if (root.IBaixadorBrowser?.isFirefox?.() || (typeof baseUrl === 'string' && baseUrl.startsWith('moz-extension://'))) {
        return `https://${domain}/favicon.ico`;
      }
      if (ext?.runtime && typeof ext.runtime.getURL === 'function') {
        return ext.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(`https://${domain}`)}&size=64`);
      }
    } catch {
      // ignore outside extension context
    }
    return `https://${domain}/favicon.ico`;
  }

  function resolveSiteInfo(urlOrHost) {
    const domain = extractDomain(urlOrHost);
    if (!domain) {
      const generic = getBundledIconUrl('generic');
      return {
        siteKey: 'site',
        siteName: 'Site',
        siteDomain: '',
        iconUrl: generic,
        fallbackFaviconUrl: generic,
        bundledIconUrl: generic,
      };
    }

    let matched = KNOWN_SITES[domain] || null;
    let matchedDomain = domain;

    if (!matched) {
      const entries = Object.entries(KNOWN_SITES);
      for (const [k, v] of entries) {
        if (domain === k || domain.endsWith(`.${k}`)) {
          matched = v;
          matchedDomain = k === 'twimg.com' ? 'x.com' : k;
          break;
        }
      }
    } else if (domain === 'twimg.com' || domain.endsWith('.twimg.com')) {
      matchedDomain = 'x.com';
    }

    const privateHost = isPrivateDomain(matchedDomain);

    if (matched) {
      const bundledIconUrl = getBundledIconUrl(matched.bundledIcon || matched.siteKey);
      const iconUrl = privateHost
        ? bundledIconUrl
        : buildDashboardIconUrl(matched.dashboardIcon || matched.siteKey);
      return {
        siteKey: matched.siteKey,
        siteName: matched.siteName,
        siteDomain: matchedDomain,
        iconUrl,
        fallbackFaviconUrl: buildFallbackFaviconUrl(matchedDomain),
        bundledIconUrl,
        isVideoPlatform: Boolean(matched.isVideoPlatform),
      };
    }

    const parts = domain.split('.').filter(Boolean);
    const isCompoundCcTld =
      parts.length >= 3 &&
      parts[parts.length - 1].length === 2 &&
      COMPOUND_CCTLD_SLDS.has(parts[parts.length - 2]);
    const labelRaw = isCompoundCcTld
      ? parts[parts.length - 3]
      : (parts.length >= 2 ? parts[parts.length - 2] : parts[0]);
    const siteKey = sanitizeKey(labelRaw);
    const siteName = labelRaw ? labelRaw.charAt(0).toUpperCase() + labelRaw.slice(1) : domain;
    const bundledIconUrl = getBundledIconUrl(siteKey);
    const iconUrl = privateHost ? bundledIconUrl : buildDashboardIconUrl(siteKey);

    return {
      siteKey,
      siteName,
      siteDomain: domain,
      iconUrl,
      fallbackFaviconUrl: buildFallbackFaviconUrl(domain),
      bundledIconUrl,
      isVideoPlatform: false,
    };
  }

  function isKnownVideoSite(urlOrHost) {
    const info = resolveSiteInfo(urlOrHost);
    return Boolean(info.isVideoPlatform);
  }

  root.IBaixadorSites = {
    DASHBOARD_ICONS_BASE,
    BUNDLED_ICON_SLUGS,
    KNOWN_SITES,
    getBundledIconUrl,
    buildDashboardIconUrl,
    resolveSiteInfo,
    isKnownVideoSite,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
