(function initIBaixadorSites(root) {
  'use strict';

  const DASHBOARD_ICONS_BASE = 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/';

  const KNOWN_SITES = {
    'x.com': { siteKey: 'x', siteName: 'X', dashboardIconSlug: 'x-light' },
    'twitter.com': { siteKey: 'x', siteName: 'X', dashboardIconSlug: 'x-light' },
    'twimg.com': { siteKey: 'x', siteName: 'X', dashboardIconSlug: 'x-light' },
    'youtube.com': { siteKey: 'youtube', siteName: 'YouTube', dashboardIconSlug: 'youtube', engineSupport: 'yt-dlp' },
    'youtu.be': { siteKey: 'youtube', siteName: 'YouTube', dashboardIconSlug: 'youtube', engineSupport: 'yt-dlp' },
    'youtube-nocookie.com': { siteKey: 'youtube', siteName: 'YouTube', dashboardIconSlug: 'youtube', engineSupport: 'yt-dlp' },
    'reddit.com': { siteKey: 'reddit', siteName: 'Reddit', dashboardIconSlug: 'reddit', engineSupport: 'yt-dlp' },
    'redd.it': { siteKey: 'reddit', siteName: 'Reddit', dashboardIconSlug: 'reddit', engineSupport: 'yt-dlp' },
    'instagram.com': { siteKey: 'instagram', siteName: 'Instagram', dashboardIconSlug: 'instagram', engineSupport: 'yt-dlp' },
    'tiktok.com': { siteKey: 'tiktok', siteName: 'TikTok', dashboardIconSlug: 'tiktok', engineSupport: 'yt-dlp' },
    'pinterest.com': { siteKey: 'pinterest', siteName: 'Pinterest', dashboardIconSlug: 'pinterest' },
    'pin.it': { siteKey: 'pinterest', siteName: 'Pinterest', dashboardIconSlug: 'pinterest' },
    'twitch.tv': { siteKey: 'twitch', siteName: 'Twitch', dashboardIconSlug: 'twitch', engineSupport: 'yt-dlp' },
    'onlyfans.com': { siteKey: 'onlyfans', siteName: 'OnlyFans', dashboardIconSlug: 'onlyfans' },
    'xvideos.com': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xvideos.es': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xvideos2.com': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xvideos3.com': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xvideos.red': { siteKey: 'xvideos', siteName: 'XVideos', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'pornhub.com': { siteKey: 'pornhub', siteName: 'Pornhub', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'pornhubpremium.com': { siteKey: 'pornhub', siteName: 'Pornhub', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'pornhub.org': { siteKey: 'pornhub', siteName: 'Pornhub', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xnxx.com': { siteKey: 'xnxx', siteName: 'XNXX', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xnxx.es': { siteKey: 'xnxx', siteName: 'XNXX', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xnxx2.com': { siteKey: 'xnxx', siteName: 'XNXX', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xnxx3.com': { siteKey: 'xnxx', siteName: 'XNXX', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xhamster.com': { siteKey: 'xhamster', siteName: 'xHamster', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xhamster2.com': { siteKey: 'xhamster', siteName: 'xHamster', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xhamster3.com': { siteKey: 'xhamster', siteName: 'xHamster', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'xhamster.desi': { siteKey: 'xhamster', siteName: 'xHamster', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'redtube.com': { siteKey: 'redtube', siteName: 'RedTube', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'redtube.com.br': { siteKey: 'redtube', siteName: 'RedTube', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'youporn.com': { siteKey: 'youporn', siteName: 'YouPorn', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'spankbang.com': { siteKey: 'spankbang', siteName: 'SpankBang', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'eporner.com': { siteKey: 'eporner', siteName: 'Eporner', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'tnaflix.com': { siteKey: 'tnaflix', siteName: 'TNAFlix', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'tube8.com': { siteKey: 'tube8', siteName: 'Tube8', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'hqporner.com': { siteKey: 'hqporner', siteName: 'HQPorner', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'rule34video.com': { siteKey: 'rule34video', siteName: 'Rule34Video', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'odysee.com': { siteKey: 'odysee', siteName: 'Odysee', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'streamable.com': { siteKey: 'streamable', siteName: 'Streamable', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'vk.com': { siteKey: 'vk', siteName: 'VK', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'ok.ru': { siteKey: 'ok', siteName: 'OK.ru', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'imgur.com': { siteKey: 'imgur', siteName: 'Imgur', dashboardIconSlug: null },
    'giphy.com': { siteKey: 'giphy', siteName: 'GIPHY', dashboardIconSlug: null },
    'tenor.com': { siteKey: 'tenor', siteName: 'Tenor', dashboardIconSlug: null },
    'vimeo.com': { siteKey: 'vimeo', siteName: 'Vimeo', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'dailymotion.com': { siteKey: 'dailymotion', siteName: 'Dailymotion', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'rumble.com': { siteKey: 'rumble', siteName: 'Rumble', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'kick.com': { siteKey: 'kick', siteName: 'Kick', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'facebook.com': { siteKey: 'facebook', siteName: 'Facebook', dashboardIconSlug: 'facebook', engineSupport: 'yt-dlp' },
    'fb.watch': { siteKey: 'facebook', siteName: 'Facebook', dashboardIconSlug: 'facebook', engineSupport: 'yt-dlp' },
    'bilibili.com': { siteKey: 'bilibili', siteName: 'Bilibili', dashboardIconSlug: null, engineSupport: 'yt-dlp' },
    'suno.com': { siteKey: 'suno', siteName: 'Suno', dashboardIconSlug: null },
    'suno.ai': { siteKey: 'suno', siteName: 'Suno', dashboardIconSlug: null },
  };

  function extractDomain(urlOrHost) {
    if (!urlOrHost || typeof urlOrHost !== 'string') return '';
    const trimmed = urlOrHost.trim();
    if (!trimmed) return '';
    if (trimmed.includes('://')) {
      try {
        return new URL(trimmed).hostname.toLowerCase().replace(/^www\./, '');
      } catch {
        return '';
      }
    }
    return trimmed.toLowerCase().split('/')[0].split(':')[0].replace(/^www\./, '');
  }

  function sanitizeKey(str) {
    return (str || 'site')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'site';
  }

  function buildFallbackFaviconUrl(domain) {
    if (!domain) return '';
    try {
      const ext = root.IBaixadorBrowser?.getExtApi?.() || (typeof browser !== 'undefined' ? browser : (typeof chrome !== 'undefined' ? chrome : null));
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
    return '';
  }

  function resolveSiteInfo(urlOrHost) {
    const domain = extractDomain(urlOrHost);
    if (!domain) {
      return {
        siteKey: 'site',
        siteName: 'Site',
        siteDomain: '',
        iconUrl: '',
        fallbackFaviconUrl: '',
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

    if (matched) {
      const iconUrl = matched.dashboardIconSlug
        ? `${DASHBOARD_ICONS_BASE}${matched.dashboardIconSlug}.svg`
        : '';
      return {
        siteKey: matched.siteKey,
        siteName: matched.siteName,
        siteDomain: matchedDomain,
        iconUrl,
        fallbackFaviconUrl: buildFallbackFaviconUrl(matchedDomain),
        engineSupport: matched.engineSupport || '',
      };
    }

    const parts = domain.split('.').filter(Boolean);
    const labelRaw = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
    const siteKey = sanitizeKey(labelRaw);
    const siteName = labelRaw ? labelRaw.charAt(0).toUpperCase() + labelRaw.slice(1) : domain;

    return {
      siteKey,
      siteName,
      siteDomain: domain,
      iconUrl: `${DASHBOARD_ICONS_BASE}${siteKey}.svg`,
      fallbackFaviconUrl: buildFallbackFaviconUrl(domain),
      engineSupport: '',
    };
  }

  function isYtDlpSupportedSite(urlOrHost) {
    const info = resolveSiteInfo(urlOrHost);
    return info.engineSupport === 'yt-dlp';
  }

  root.IBaixadorSites = {
    DASHBOARD_ICONS_BASE,
    KNOWN_SITES,
    resolveSiteInfo,
    isYtDlpSupportedSite,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
