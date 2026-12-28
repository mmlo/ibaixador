import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import '../shared/site-registry.js';
import '../shared/media-utils.js';
import '../content/adapters/x-adapter.js';
import '../content/adapters/youtube-adapter.js';
import '../content/adapters/xvideos-adapter.js';
import '../content/adapters/instagram-adapter.js';
import '../content/adapters/suno-adapter.js';
import '../content/adapters/universal-video-adapter.js';
import '../content/adapters/generic-adapter.js';
import { parseMasterPlaylist, parseMediaPlaylist } from '../shared/hls-downloader.js';
import { createBrowserLiveRecorder } from '../shared/live-recorder.js';
import {
  isLocalLoopbackUrl,
  createTabFallbackFetch,
  createTabProxyHlsLoaderClass,
  classifyMediaPlaylistText,
  buildSyntheticMasterPlaylist,
  resolveLiveStreamFromSubPlaylists,
  uint8ToBase64,
  base64ToArrayBuffer,
} from '../shared/tab-fetch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const Sites = globalThis.IBaixadorSites;
const U = globalThis.IBaixadorUtils;
const XAdapter = globalThis.IBaixadorXAdapter;
const YTAdapter = globalThis.IBaixadorYouTubeAdapter;
const XVAdapter = globalThis.IBaixadorXVideosAdapter;
const IGAdapter = globalThis.IBaixadorInstagramAdapter;
const SunoAdapter = globalThis.IBaixadorSunoAdapter;
const UniAdapter = globalThis.IBaixadorUniversalVideoAdapter;
const GenericAdapter = globalThis.IBaixadorGenericAdapter;

class FakeCustomEvent {
  constructor(type, init) {
    this.type = type;
    this.detail = init?.detail;
    this._stopped = false;
  }
  stopImmediatePropagation() {
    this._stopped = true;
  }
}

function attachPageHookTestBridge(winTarget) {
  const listeners = new Map(); // type -> Set<fn>
  const emitted = [];
  const p2cEvent = '__ibx_p2c_test_00112233445566778899aabbccddeeff';
  const c2pEvent = '__ibx_c2p_test_ffeeddccbbaa99887766554433221100';
  const token = 'test_bridge_token_0123456789abcdef';
  let handshakeDone = false;

  const addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  const removeEventListener = (type, fn) => {
    listeners.get(type)?.delete(fn);
  };
  const dispatchEvent = (ev) => {
    if (ev.type === '__ibx_boot_req__' && !handshakeDone) {
      const req = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
      if (req?.replyEvent) {
        handshakeDone = true;
        dispatchEvent(
          new FakeCustomEvent(req.replyEvent, {
            detail: JSON.stringify({ p2cEvent, c2pEvent, token }),
          })
        );
      }
      return true;
    }
    if (ev.type === p2cEvent) {
      const parsed = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
      if (parsed && parsed.token === token) {
        emitted.push({ type: parsed.type, payload: parsed.payload });
      }
      return true;
    }
    const set = listeners.get(ev.type);
    if (set) {
      for (const fn of [...set]) {
        fn(ev);
        if (ev._stopped) break;
      }
    }
    return true;
  };

  winTarget.addEventListener = addEventListener;
  winTarget.removeEventListener = removeEventListener;
  winTarget.dispatchEvent = dispatchEvent;

  const sendCmd = (cmdPayload) => {
    dispatchEvent(
      new FakeCustomEvent(c2pEvent, {
        detail: JSON.stringify({ ...cmdPayload, token }),
      })
    );
  };

  return { emitted, sendCmd, p2cEvent, c2pEvent, token };
}

function loadPageHookWithCapture(host = 'x.com', scripts = [], relayEnv = null, customQuery = null, pageUrl = null, extraGlobals = null) {
  const docListeners = {};
  const fakeScriptEls = scripts.map((txt) => ({ textContent: txt }));

  const fakeDoc = {
    readyState: 'complete',
    dispatchEvent(ev) {
      const handlers = docListeners[ev.type] || [];
      for (const h of handlers) h(ev);
    },
    addEventListener(type, fn) {
      docListeners[type] = docListeners[type] || [];
      docListeners[type].push(fn);
    },
    getElementById(id) {
      if (extraGlobals && typeof extraGlobals.getElementById === 'function') {
        return extraGlobals.getElementById(id);
      }
      return null;
    },
    querySelector(sel) {
      if (extraGlobals && typeof extraGlobals.querySelector === 'function') {
        return extraGlobals.querySelector(sel);
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'script:not([src])') return fakeScriptEls;
      if (typeof customQuery === 'function') {
        const custom = customQuery(sel);
        if (custom) return custom;
      }
      if (relayEnv && sel === '#root') {
        return [{
          __reactFiber$test: {
            memoizedProps: { relayEnvironment: relayEnv },
            pendingProps: null,
            stateNode: null,
            memoizedState: null,
            child: null,
            sibling: null,
            return: null,
          },
        }];
      }
      return [];
    },
    body: { firstElementChild: null },
    documentElement: null,
  };

  const sandbox = {
    window: null,
    document: fakeDoc,
    location: {
      hostname: host,
      href: pageUrl || `https://${host}/AmiiraAyman/media`,
      pathname: pageUrl ? new URL(pageUrl).pathname : '/AmiiraAyman/media',
    },
    history: { pushState() {}, replaceState() {} },
    URL,
    CustomEvent: FakeCustomEvent,
    crypto: globalThis.crypto,
    fetch: async () => ({ ok: false }),
    XMLHttpRequest: function XMLHttpRequest() {},
    setTimeout(fn) {
      // Execute immediately in unit test sandbox
      fn();
      return 0;
    },
    clearTimeout() {},
    WeakSet,
    Set,
    Map,
    Object,
    Array,
    JSON,
    String,
    Number,
    Boolean,
    Math,
    ...(extraGlobals?.winProps || {}),
  };
  sandbox.XMLHttpRequest.prototype = { open() {}, send() {} };
  sandbox.window = sandbox;
  const { emitted, sendCmd } = attachPageHookTestBridge(sandbox);

  const code = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  vm.runInNewContext(code, sandbox);
  return { emitted, fakeDoc, sendCmd };
}

test('X.com UserPhotoTimeline JSON (media_entities2 + TweetWithVisibilityResults) upgrades to orig', () => {
  const { emitted } = loadPageHookWithCapture('x.com');
  assert.equal(emitted.length, 0);

  // Test normalizing directly as produced from UserPhotoTimeline structure
  const rawPhoto = {
    mediaId: '2134279263251566592',
    xType: 'photo',
    mediaUrlHttps: 'https://pbs.twimg.com/media/HZ57rpmXkAA8v4o.jpg',
    width: 1080,
    height: 1430,
    variants: [],
    postId: '2134279270436327711',
    author: 'AmiiraAyman',
    authorName: 'م',
    caption: 'Foto teste',
    source: 'fetch',
  };

  const item = XAdapter.normalizeRawRecord(rawPhoto, 0);
  assert.equal(item.id, 'x:photo:HZ57rpmXkAA8v4o');
  assert.equal(item.kind, 'image');
  assert.equal(item.url, 'https://pbs.twimg.com/media/HZ57rpmXkAA8v4o?format=jpg&name=orig');
  assert.equal(item.previewUrl, 'https://pbs.twimg.com/media/HZ57rpmXkAA8v4o?format=jpg&name=medium');
  assert.equal(item.width, 1080);
  assert.equal(item.height, 1430);
  assert.equal(item.postUrl, 'https://x.com/AmiiraAyman/status/2134279270436327711');
});

test('X.com UserVideoTimeline picks highest bitrate MP4 over lower bitrates and m3u8', () => {
  const rawVideo = {
    mediaId: '2134439789784952833',
    xType: 'video',
    mediaUrlHttps: 'https://pbs.twimg.com/amplify_video_thumb/2134439789784952833/img/kaHHoQ-fMWC7oOlN.jpg',
    expandedUrl: 'https://x.com/AmiiraAyman/status/2134439818520125589/video/1',
    width: 720,
    height: 1280,
    durationMs: 17715,
    variants: [
      { contentType: 'application/x-mpegURL', url: 'https://video.twimg.com/amplify_video/2134439789784952833/pl/EtLqgZChBH6R0_f0.m3u8?tag=29' },
      { bitrate: 632000, contentType: 'video/mp4', url: 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/320x568/ehyxRfQMtQ1ttWdt.mp4?tag=29' },
      { bitrate: 950000, contentType: 'video/mp4', url: 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/480x852/KIpoO97QJd1q3BRV.mp4?tag=29' },
      { bitrate: 2176000, contentType: 'video/mp4', url: 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29' },
    ],
    postId: '2134439818520125589',
    author: 'AmiiraAyman',
    source: 'graphql',
  };

  const item = XAdapter.normalizeRawRecord(rawVideo, 0);
  assert.equal(item.id, 'x:video:2134439789784952833');
  assert.equal(item.kind, 'video');
  assert.equal(item.url, 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29');
  assert.equal(item.hlsUrl, 'https://video.twimg.com/amplify_video/2134439789784952833/pl/EtLqgZChBH6R0_f0.m3u8?tag=29');
  assert.equal(item.posterUrl, 'https://pbs.twimg.com/amplify_video_thumb/2134439789784952833/img/kaHHoQ-fMWC7oOlN.jpg');
  assert.equal(item.durationMs, 17715);
  assert.equal(item.variants.length, 3);
  assert.equal(item.variants[0].bitrate, 2176000);
  assert.equal(item.needsResolve, false);
});

test('X.com animated_gif classifies strictly as gif with tweet_video MP4', () => {
  const rawGif = {
    mediaId: '99887766',
    xType: 'animated_gif',
    mediaUrlHttps: 'https://pbs.twimg.com/tweet_video_thumb/GbCdEfG.jpg',
    width: 480,
    height: 360,
    variants: [
      { bitrate: 0, contentType: 'video/mp4', url: 'https://video.twimg.com/tweet_video/GbCdEfG.mp4' },
    ],
    postId: '12345',
    author: 'AmiiraAyman',
  };
  const item = XAdapter.normalizeRawRecord(rawGif, 1);
  assert.equal(item.kind, 'gif');
  assert.equal(item.url, 'https://video.twimg.com/tweet_video/GbCdEfG.mp4');
  assert.equal(item.ext, 'mp4');
});

test('page-hook extracts SSR escaped JSON and Relay __ref/__refs records', () => {
  const ssrPayload = JSON.stringify({
    __typename: 'TweetWithVisibilityResults',
    tweet: {
      rest_id: '2134279270436327711',
      core: { user_results: { result: { core: { screen_name: 'AmiiraAyman', name: 'م' } } } },
      media_entities2: [
        {
          id_str: '2134279263251566592',
          media_url_https: 'https://pbs.twimg.com/media/HZ57rpmXkAA8v4o.jpg',
          original_info: { height: 1430, width: 1080 },
          type: 'photo',
        },
      ],
    },
  });
  const escapedScript = `self.__next_f.push([1,${JSON.stringify(ssrPayload)}])`;

  const relayRecords = {
    'tweet:1': {
      __typename: 'Tweet',
      rest_id: '2134439818520125589',
      core: { __ref: 'core:1' },
      'media_entities2({})': { __refs: ['media:1'] },
    },
    'core:1': {
      user_results: { __ref: 'ur:1' },
    },
    'ur:1': {
      result: { __ref: 'user:1' },
    },
    'user:1': {
      core: { __ref: 'ucore:1' },
    },
    'ucore:1': {
      screen_name: 'AmiiraAyman',
      name: 'م',
    },
    'media:1': {
      __typename: 'ApiMediaEntity',
      id_str: '2134439789784952833',
      type: 'video',
      media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/2134439789784952833/img/kaHHoQ-fMWC7oOlN.jpg',
      original_info: { width: 720, height: 1280 },
      video_info: {
        duration_millis: 17715,
        variants: [
          { bitrate: 2176000, content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29' },
        ],
      },
    },
  };

  const fakeRelayEnv = {
    getStore() {
      return {
        getSource() {
          return {
            getRecordIDs: () => Object.keys(relayRecords),
            get: (id) => relayRecords[id],
          };
        },
      };
    },
  };

  const { emitted } = loadPageHookWithCapture('x.com', [escapedScript], fakeRelayEnv);
  assert.ok(emitted.length >= 1);
  const allRecords = emitted.flatMap((e) => e.payload);
  assert.ok(allRecords.some((r) => r.xType === 'photo' && r.mediaId === '2134279263251566592'));
  assert.ok(allRecords.some((r) => r.xType === 'video' && r.mediaId === '2134439789784952833' && r.variants.length === 1));
});

test('DOM amplify_video_thumb merges cleanly into resolved GraphQL video without duplicating', () => {
  const domPosterItem = {
    id: 'x:video:2134439789784952833',
    kind: 'video',
    url: 'https://pbs.twimg.com/amplify_video_thumb/2134439789784952833/img/kaHHoQ-fMWC7oOlN?format=webp&name=medium',
    previewUrl: 'https://pbs.twimg.com/amplify_video_thumb/2134439789784952833/img/kaHHoQ-fMWC7oOlN?format=webp&name=medium',
    posterUrl: 'https://pbs.twimg.com/amplify_video_thumb/2134439789784952833/img/kaHHoQ-fMWC7oOlN?format=webp&name=medium',
    variants: [],
    needsResolve: true,
    isAuxiliary: false,
    orderIndex: 0,
  };

  const resolvedItem = XAdapter.normalizeRawRecord({
    mediaId: '2134439789784952833',
    xType: 'video',
    mediaUrlHttps: 'https://pbs.twimg.com/amplify_video_thumb/2134439789784952833/img/kaHHoQ-fMWC7oOlN.jpg',
    width: 720,
    height: 1280,
    durationMs: 17715,
    variants: [
      { bitrate: 2176000, contentType: 'video/mp4', url: 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29' },
    ],
    postId: '2134439818520125589',
    author: 'AmiiraAyman',
  }, 5);

  const mergedForward = U.mergeMediaItems(domPosterItem, resolvedItem);
  assert.equal(mergedForward.needsResolve, false);
  assert.equal(mergedForward.url, 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29');
  assert.equal(mergedForward.orderIndex, 0);

  // Also ensure reverse merge never downgrades resolved video back to poster
  const mergedReverse = U.mergeMediaItems(resolvedItem, domPosterItem);
  assert.equal(mergedReverse.needsResolve, false);
  assert.equal(mergedReverse.url, 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29');
});

test('MSE init segments, .m4s chunks, and audio tracks are strictly ignored', () => {
  assert.equal(U.isIgnoredMediaUrl('https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/0/0/720x1280/sV683_C4UvcoFdCq.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://video.twimg.com/amplify_video/2134439789784952833/aud/mp4a/0/0/128000/Up7myxqssgQMgqah.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/0/3000/720x1280/KFGctLcrsJ6aP7oA.m4s'), true);
  assert.equal(U.isIgnoredMediaUrl('https://abs.twimg.com/x-web/x-web/assets/styles.css'), true);
  assert.equal(U.isIgnoredMediaUrl('https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29'), false);
});

test('Auxiliary images (avatars/banners) vs main media and profile context key grouping', () => {
  assert.equal(U.isXAuxiliaryImageUrl('https://pbs.twimg.com/profile_images/2133279797396545536/dR1oFewz_normal.jpg'), true);
  assert.equal(U.isXAuxiliaryImageUrl('https://pbs.twimg.com/profile_banners/1723825243/1797448578/1080x360'), true);
  assert.equal(U.isXAuxiliaryImageUrl('https://pbs.twimg.com/media/HZ57rpmXkAA8v4o.jpg'), false);
  assert.equal(U.upgradeXAvatarUrl('https://pbs.twimg.com/profile_images/123/abc_normal.jpg'), 'https://pbs.twimg.com/profile_images/123/abc_400x400.jpg');

  // Same profile Fotos & Videos share contextKey so they accumulate
  assert.equal(
    U.getContextKey('https://x.com/AmiiraAyman/media'),
    U.getContextKey('https://x.com/AmiiraAyman/media?filter=video')
  );
  assert.notEqual(
    U.getContextKey('https://x.com/AmiiraAyman/media'),
    U.getContextKey('https://x.com/OtherUser/media')
  );
});

test('Generic classification, srcset best resolution, and filename sanitization', () => {
  assert.equal(U.classifyMediaUrl('https://cdn.example.com/clip.mp4'), 'video');
  assert.equal(U.classifyMediaUrl('https://cdn.example.com/anim.gif'), 'gif');
  assert.equal(U.classifyMediaUrl('https://media.tenor.com/abc/funny.mp4'), 'gif');
  assert.equal(U.classifyMediaUrl('https://cdn.example.com/loop.mp4', { isLoopingMutedVideo: true }), 'gif');
  assert.equal(U.classifyMediaUrl('https://cdn.example.com/photo.webp'), 'image');

  const best = U.parseSrcsetBest('/img-400.jpg 400w, /img-1600.jpg 1600w, /img-800.jpg 800w', 'https://example.com/gallery');
  assert.equal(best.url, 'https://example.com/img-1600.jpg');
  assert.equal(best.width, 1600);

  const safePath = U.buildDownloadPath({
    site: 'x.com',
    author: '../evil/user',
    postId: '123',
    filename: '../../etc/passwd?a=1.jpg',
    url: 'https://pbs.twimg.com/media/abc?format=jpg&name=orig',
    ext: 'jpg',
    kind: 'image',
  }, { baseSubfolder: 'iBaixador', organizeBySite: true, organizeByAuthor: true });
  assert.ok(!safePath.includes('..'));
  assert.ok(safePath.startsWith('iBaixador/x/evil_user/'));
  assert.ok(safePath.endsWith('.jpg'));
});

test('HLS master and media playlist parsing', () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-128000",URI="/aud/128.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=243129,RESOLUTION=320x568
/vid/320.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=848725,RESOLUTION=720x1280,AUDIO="audio-128000"
/vid/720.m3u8`;

  const parsedMaster = parseMasterPlaylist(master, 'https://cdn.example.com/pl/master.m3u8');
  assert.equal(parsedMaster.hasSeparateAudio, true);
  assert.equal(parsedMaster.streams[0].url, 'https://cdn.example.com/vid/720.m3u8');

  const media = `#EXTM3U
#EXT-X-MAP:URI="/vid/init.mp4"
#EXTINF:3.0,
/vid/seg1.m4s
#EXTINF:3.0,
/vid/seg2.m4s`;

  const parsedMedia = parseMediaPlaylist(media, 'https://cdn.example.com/vid/720.m3u8');
  assert.equal(parsedMedia.initUri, 'https://cdn.example.com/vid/init.mp4');
  assert.deepEqual(parsedMedia.segments, [
    'https://cdn.example.com/vid/seg1.m4s',
    'https://cdn.example.com/vid/seg2.m4s',
  ]);
  assert.equal(parsedMedia.encrypted, false);
});

test('Demuxed X.com HLS sub-playlists are ignored and master .m3u8 merge never overwrites MP4 metadata', () => {
  assert.equal(U.isIgnoredMediaUrl('https://video.twimg.com/amplify_video/2134439789784952833/pl/avc1/720x1280/iwItBYSrpD4SRmdd.m3u8'), true);
  assert.equal(U.isIgnoredMediaUrl('https://video.twimg.com/amplify_video/2134439789784952833/pl/mp4a/128000/DTgDg0h4oN507rwV.m3u8'), true);
  assert.equal(U.isIgnoredMediaUrl('https://video.twimg.com/amplify_video/2134439789784952833/pl/EtLqgZChBH6R0_f0.m3u8?tag=29'), false);

  const mp4Item = XAdapter.normalizeRawRecord({
    mediaId: '2134439789784952833',
    xType: 'video',
    mediaUrlHttps: 'https://pbs.twimg.com/amplify_video_thumb/2134439789784952833/img/kaHHoQ-fMWC7oOlN.jpg',
    width: 720,
    height: 1280,
    durationMs: 17715,
    variants: [
      { bitrate: 2176000, contentType: 'video/mp4', url: 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29' },
    ],
    postId: '2134439818520125589',
    author: 'AmiiraAyman',
  }, 0);

  const hlsSniffedItem = {
    id: 'x:video:2134439789784952833',
    kind: 'video',
    url: 'https://video.twimg.com/amplify_video/2134439789784952833/pl/EtLqgZChBH6R0_f0.m3u8?tag=29',
    previewUrl: '',
    posterUrl: '',
    hlsUrl: 'https://video.twimg.com/amplify_video/2134439789784952833/pl/EtLqgZChBH6R0_f0.m3u8?tag=29',
    mimeType: 'application/x-mpegURL',
    ext: 'm3u8',
    variants: [],
    site: 'video.twimg.com',
    filename: 'media_2134439789784952833.m3u8',
    needsResolve: false,
    isAuxiliary: false,
    orderIndex: 100,
  };

  const merged = U.mergeMediaItems(mp4Item, hlsSniffedItem);
  assert.equal(merged.url, 'https://video.twimg.com/amplify_video/2134439789784952833/vid/avc1/720x1280/l0hbPVquulhc-KGL.mp4?tag=29');
  assert.equal(merged.ext, 'mp4');
  assert.equal(merged.mimeType, 'video/mp4');
  assert.equal(merged.site, 'x.com');
  assert.equal(merged.filename, 'AmiiraAyman_2134439818520125589_720x1280.mp4');
  assert.equal(merged.hlsUrl, 'https://video.twimg.com/amplify_video/2134439789784952833/pl/EtLqgZChBH6R0_f0.m3u8?tag=29');
  assert.equal(merged.variants.length, 1);

  const dlPath = U.buildDownloadPath(merged, true);
  assert.equal(dlPath, 'iBaixador/x/AmiiraAyman_2134439818520125589_720x1280.mp4');
});

test('Site registry resolves dashboard-icons SVG with local bundled fallback', () => {
  const x = Sites.resolveSiteInfo('https://x.com/AmiiraAyman/media');
  assert.equal(x.siteKey, 'x');
  assert.equal(x.siteName, 'X');
  assert.equal(x.iconUrl, 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/x.svg');
  assert.equal(x.bundledIconUrl, 'icons/sites/x.svg');

  const yt = Sites.resolveSiteInfo('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(yt.siteKey, 'youtube');
  assert.equal(yt.iconUrl, 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/youtube.svg');
  assert.equal(yt.bundledIconUrl, 'icons/sites/youtube.svg');

  const rd = Sites.resolveSiteInfo('https://old.reddit.com/r/esp32');
  assert.equal(rd.siteKey, 'reddit');
  assert.equal(rd.iconUrl, 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/reddit.svg');
  assert.equal(rd.bundledIconUrl, 'icons/sites/reddit.svg');

  const ph = Sites.resolveSiteInfo('https://www.pornhub.com/view_video.php?viewkey=1');
  assert.equal(ph.siteKey, 'pornhub');
  assert.equal(ph.iconUrl, 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/pornhub.svg');
  assert.equal(ph.bundledIconUrl, 'icons/sites/generic.svg');

  const xv = Sites.resolveSiteInfo('https://www.xvideos.com/video123/test');
  assert.equal(xv.siteKey, 'xvideos');
  assert.equal(xv.iconUrl, 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/xvideos.svg');
  assert.equal(xv.bundledIconUrl, 'icons/sites/generic.svg');

  const custom = Sites.resolveSiteInfo('https://sub.example-site.org/gallery');
  assert.equal(custom.siteKey, 'example-site');
  assert.equal(custom.iconUrl, 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/example-site.svg');
  assert.equal(custom.bundledIconUrl, 'icons/sites/generic.svg');

  const lan = Sites.resolveSiteInfo('http://192.168.1.10/video.mp4');
  assert.equal(lan.iconUrl, 'icons/sites/generic.svg');
  const loopback = Sites.resolveSiteInfo('http://127.0.0.1:8080/test.mp4');
  assert.equal(loopback.iconUrl, 'icons/sites/generic.svg');
});

test('buildDownloadSegments separates folders cleanly by site, author, and custom root', () => {
  const xItem = { site: 'x.com', author: 'AmiiraAyman', filename: 'AmiiraAyman_123.mp4', ext: 'mp4', kind: 'video' };
  assert.equal(
    U.buildDownloadSegments(xItem, { baseSubfolder: 'iBaixador', organizeBySite: true }).relativePath,
    'iBaixador/x/AmiiraAyman_123.mp4'
  );
  assert.equal(
    U.buildDownloadSegments(xItem, { baseSubfolder: '', organizeBySite: true }).relativePath,
    'x/AmiiraAyman_123.mp4'
  );
  assert.equal(
    U.buildDownloadSegments(xItem, { baseSubfolder: '', organizeBySite: true, organizeByAuthor: true }).relativePath,
    'x/AmiiraAyman/AmiiraAyman_123.mp4'
  );
  assert.deepEqual(
    U.buildDownloadSegments(xItem, { baseSubfolder: 'iBaixador', organizeBySite: true, useCustomRoot: true }).folders,
    ['x']
  );

  const ytItem = { site: 'youtube.com', filename: 'video_abc.mp4', ext: 'mp4', kind: 'video' };
  assert.equal(
    U.buildDownloadSegments(ytItem, { baseSubfolder: '', organizeBySite: true }).relativePath,
    'youtube/video_abc.mp4'
  );
});

test('scanReactFibersAndRelay climbs .return ancestors for Context.Provider value and TanStack Router context', () => {
  const makeEnv = (mediaId, tweetId) => ({
    getStore() {
      return {
        getSource() {
          const map = new Map([
            [
              `tweet:${tweetId}`,
              {
                __typename: 'Tweet',
                rest_id: tweetId,
                'media_entities2({})': { __refs: [`media:${mediaId}`] },
              },
            ],
            [
              `media:${mediaId}`,
              {
                __typename: 'ApiMediaEntity',
                id_str: mediaId,
                type: 'video',
                media_url_https: `https://pbs.twimg.com/amplify_video_thumb/${mediaId}/img/thumb.jpg`,
                original_info: { width: 720, height: 1280 },
                video_info: {
                  duration_millis: 9000,
                  variants: [
                    { bitrate: 2176000, content_type: 'video/mp4', url: `https://video.twimg.com/amplify_video/${mediaId}/vid/avc1/720x1280/high.mp4` },
                  ],
                },
              },
            ],
          ]);
          return { _records: map };
        },
      };
    },
  });

  // Case 1: React 19 Context.Provider where memoizedProps.value IS the Relay Environment
  const env1 = makeEnv('111111', '222222');
  const rootProvider = { memoizedProps: { value: env1 }, return: null };
  let deepFiber = rootProvider;
  for (let i = 0; i < 8; i++) {
    deepFiber = { memoizedProps: {}, return: deepFiber };
  }
  const { emitted: em1 } = loadPageHookWithCapture('x.com', [], null, (sel) => {
    if (sel === 'main [role="article"]') return [{ __reactFiber$deep: deepFiber }];
    return [];
  });
  const recs1 = em1.flatMap((e) => e.payload);
  assert.ok(recs1.some((r) => r.mediaId === '111111' && r.variants[0]?.url.includes('high.mp4')));

  // Case 2: TanStack Router root where memoizedProps.router.options.context.relayEnvironment holds Relay Env
  const env2 = makeEnv('333333', '444444');
  const routerRoot = {
    memoizedProps: { router: { options: { context: { relayEnvironment: env2 } } } },
    return: null,
  };
  let deepFiber2 = routerRoot;
  for (let i = 0; i < 8; i++) {
    deepFiber2 = { memoizedProps: {}, return: deepFiber2 };
  }
  const { emitted: em2 } = loadPageHookWithCapture('x.com', [], null, (sel) => {
    if (sel === 'main [role="article"]') return [{ __reactFiber$deep2: deepFiber2 }];
    return [];
  });
  const recs2 = em2.flatMap((e) => e.payload);
  assert.ok(recs2.some((r) => r.mediaId === '333333' && r.variants[0]?.url.includes('high.mp4')));
});

test('Relay store resolves deeply nested TweetWithVisibilityResults -> tweet -> media_entities2 -> video_info -> variants (> 6 levels)', () => {
  const deepRecords = new Map([
    ['wrapper:1', { __typename: 'TweetWithVisibilityResults', tweet: { __ref: 'tweet:999' } }],
    ['tweet:999', { __typename: 'Tweet', rest_id: '999', 'media_entities2({})': { __refs: ['media:777'] } }],
    ['media:777', {
      __typename: 'ApiMediaEntity',
      id_str: '777',
      type: 'video',
      media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/777/img/poster.jpg',
      video_info: { __ref: 'vinfo:777' },
    }],
    ['vinfo:777', {
      duration_millis: 12000,
      variants: { __refs: ['var:1', 'var:2'] },
    }],
    ['var:1', { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/amplify_video/777/pl/master.m3u8' }],
    ['var:2', { bitrate: 2176000, content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/777/vid/avc1/720x1280/deep.mp4' }],
  ]);

  const deepEnv = {
    getStore() {
      return {
        getSource() {
          return { _records: deepRecords };
        },
      };
    },
  };

  const { emitted } = loadPageHookWithCapture('x.com', [], deepEnv);
  const recs = emitted.flatMap((e) => e.payload);
  const vid = recs.find((r) => r.mediaId === '777');
  assert.ok(vid);
  assert.equal(vid.mediaUrlHttps, 'https://pbs.twimg.com/amplify_video_thumb/777/img/poster.jpg');
  assert.ok(vid.variants.some((v) => v.url.includes('deep.mp4') && v.bitrate === 2176000));
});

test('YouTube URL extraction, context keys, storyboard/googlevideo filtering, and variant preservation', () => {
  assert.equal(U.isYouTubeHostname('www.youtube.com'), true);
  assert.equal(U.isYouTubeHostname('youtu.be'), true);
  assert.equal(U.extractYouTubeVideoId('https://www.youtube.com/watch?v=szT16dmdmfI'), 'szT16dmdmfI');
  assert.equal(U.extractYouTubeVideoId('https://youtu.be/szT16dmdmfI?t=12'), 'szT16dmdmfI');
  assert.equal(U.extractYouTubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');

  assert.equal(U.getContextKey('https://www.youtube.com/watch?v=szT16dmdmfI&t=5s'), 'yt:watch:szT16dmdmfI');
  assert.equal(U.getContextKey('https://youtu.be/szT16dmdmfI'), 'yt:watch:szT16dmdmfI');
  assert.notEqual(
    U.getContextKey('https://www.youtube.com/watch?v=szT16dmdmfI'),
    U.getContextKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  );

  // Storyboard 3x3 sprites & googlevideo chunks must be ignored
  assert.equal(U.isIgnoredMediaUrl('https://i.ytimg.com/sb/szT16dmdmfI/storyboard3_L2/M0.jpg?sqp=-oaymwEN'), true);
  assert.equal(U.isIgnoredMediaUrl('https://rr1---sn-gpv7kn76.googlevideo.com/videoplayback?expire=179&itag=137'), true);
  assert.equal(U.isIgnoredMediaUrl('https://i.ytimg.com/vi/szT16dmdmfI/maxresdefault.jpg'), false);

  // Presets sharing the same watch URL must NOT collapse when merged
  const mergedVariants = U.mergeVariants(
    [
      { key: 'h1080', preset: 'h1080', url: 'https://www.youtube.com/watch?v=szT16dmdmfI', height: 1080, engine: 'mse', label: '1080p MP4 (Melhor)' },
      { key: 'h720', preset: 'h720', url: 'https://www.youtube.com/watch?v=szT16dmdmfI', height: 720, engine: 'mse', label: '720p MP4' },
    ],
    [
      { key: 'audio-mp3', preset: 'audio-mp3', url: 'https://www.youtube.com/watch?v=szT16dmdmfI', height: 0, audioOnly: true, engine: 'mse', label: 'Áudio MP3' },
    ]
  );
  assert.equal(mergedVariants.length, 3);
  assert.equal(mergedVariants[0].key, 'h1080');
  assert.equal(mergedVariants[2].key, 'audio-mp3');
});

test('YouTubeAdapter builds youtube-vod video + cover image items (and mse for live) and SiteRegistry marks known video hosts', () => {
  let seq = 0;
  const items = YTAdapter.buildItemsFromPlayerData(
    {
      videoId: 'szT16dmdmfI',
      title: '(175) NUNCA MAIS VOLTO NO MAGIA DE BUTECO - YouTube',
      author: 'Cortes do Fora da Caverna [OFICIAL]',
      durationMs: 512000,
      maxWidth: 1920,
      maxHeight: 1080,
      availableHeights: [1080, 720, 480, 360, 240],
      thumbnails: [
        { url: 'https://i.ytimg.com/vi/szT16dmdmfI/hqdefault.jpg', width: 480, height: 360 },
        { url: 'https://i.ytimg.com/vi/szT16dmdmfI/maxresdefault.jpg', width: 1280, height: 720 },
      ],
      source: 'movie_player',
    },
    () => seq++
  );

  assert.equal(items.length, 2);
  const video = items[0];
  const thumb = items[1];
  assert.equal(video.id, 'yt:video:szT16dmdmfI');
  assert.equal(video.kind, 'video');
  assert.equal(video.engine, 'youtube-vod');
  assert.equal(video.isLiveStream, false);
  assert.equal(video.needsResolve, false);
  assert.equal(video.caption, 'NUNCA MAIS VOLTO NO MAGIA DE BUTECO');
  assert.equal(video.durationMs, 512000);
  assert.equal(video.posterUrl, 'https://i.ytimg.com/vi/szT16dmdmfI/maxresdefault.jpg');
  assert.deepEqual(
    video.variants.map((v) => v.key),
    ['h1080', 'h720', 'h480', 'h360', 'audio-m4a']
  );
  assert.equal(video.variants[0].engine, 'youtube-vod');

  const [liveVideo] = YTAdapter.buildItemsFromPlayerData({
    videoId: 'live1234567',
    isLive: true,
    title: 'Live Teste',
    author: 'Canal Live',
    durationMs: 0,
    availableHeights: [1080, 720],
  });
  assert.equal(liveVideo.engine, 'mse');
  assert.equal(liveVideo.isLiveStream, true);
  assert.deepEqual(liveVideo.variants, []);

  assert.equal(thumb.id, 'yt:thumb:szT16dmdmfI');
  assert.equal(thumb.kind, 'image');
  assert.equal(thumb.isAuxiliary, false);

  assert.equal(Sites.isKnownVideoSite('https://www.youtube.com/watch?v=szT16dmdmfI'), true);
  assert.equal(Sites.isKnownVideoSite('https://www.reddit.com/r/videos/comments/123'), true);
  assert.equal(Sites.isKnownVideoSite('https://www.xvideos.com/video123/test'), true);
  assert.equal(Sites.isKnownVideoSite('https://www.pornhub.com/view_video.php?viewkey=1'), true);
  assert.equal(Sites.isKnownVideoSite('https://www.vimeo.com/123456'), true);
  assert.equal(Sites.isKnownVideoSite('https://x.com/AmiiraAyman/media'), false);
});

test('page-hook extracts matching YouTube player data and ignores stale SPA ytInitialPlayerResponse', () => {
  const { emitted } = loadPageHookWithCapture(
    'www.youtube.com',
    [],
    null,
    null,
    'https://www.youtube.com/watch?v=szT16dmdmfI',
    {
      winProps: {
        ytInitialPlayerResponse: {
          videoDetails: {
            videoId: 'OTHER_STALE',
            title: 'Stale video',
            author: 'Old',
            lengthSeconds: '100',
          },
        },
      },
      getElementById(id) {
        if (id === 'movie_player') {
          return {
            getPlayerResponse() {
              return {
                videoDetails: {
                  videoId: 'szT16dmdmfI',
                  title: 'NUNCA MAIS VOLTO NO MAGIA DE BUTECO',
                  author: 'Cortes',
                  lengthSeconds: '512',
                  thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/szT16dmdmfI/maxresdefault.jpg', width: 1280, height: 720 }] },
                },
                streamingData: {
                  adaptiveFormats: [
                    { mimeType: 'video/mp4; codecs="avc1"', width: 1920, height: 1080 },
                    { mimeType: 'video/mp4; codecs="avc1"', width: 1280, height: 720 },
                  ],
                },
              };
            },
          };
        }
        return null;
      },
    }
  );

  const ytEvents = emitted.filter((e) => e.type === 'YT_PLAYER_DATA');
  assert.ok(ytEvents.length >= 1);
  assert.equal(ytEvents[0].payload.videoId, 'szT16dmdmfI');
  assert.deepEqual(ytEvents[0].payload.availableHeights, [1080, 720]);
  assert.ok(ytEvents.every((e) => e.payload.videoId !== 'OTHER_STALE'));
});

test('YouTubeAdapter.parseDurationText parses mm:ss and hh:mm:ss badges cleanly', () => {
  assert.equal(YTAdapter.parseDurationText('10:38'), 638000);
  assert.equal(YTAdapter.parseDurationText(' 1:04:55 '), 3895000);
  assert.equal(YTAdapter.parseDurationText('AO VIVO'), 0);
  assert.equal(YTAdapter.parseDurationText('Novo'), 0);
  assert.equal(YTAdapter.parseDurationText(''), 0);
});

test('YouTubeAdapter.scanDom emits video + image per Home/Shorts card, ignores /sb/, marks avatars auxiliary, and merges detected presets', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;

  const makeEl = ({
    attrs = {},
    textContent = '',
    children = [],
    qsMap = {},
    qsaMap = {},
    closestMap = {},
    parentElement = null,
    naturalWidth = 0,
    naturalHeight = 0,
    href = '',
  } = {}) => ({
    href,
    currentSrc: attrs.src || '',
    textContent,
    children,
    parentElement,
    naturalWidth,
    naturalHeight,
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    querySelector(sel) {
      return qsMap[sel] || null;
    },
    querySelectorAll(sel) {
      return qsaMap[sel] || [];
    },
    closest(sel) {
      for (const key of Object.keys(closestMap)) {
        if (sel.includes(key)) return closestMap[key];
      }
      return null;
    },
    getBoundingClientRect() {
      return { width: naturalWidth, height: naturalHeight };
    },
  });

  // Card 1: Standard Home video
  const vidThumb = makeEl({
    attrs: { src: 'https://i.ytimg.com/vi/abcDEF12345/hq720.jpg', alt: 'Video Home' },
    naturalWidth: 1280,
    naturalHeight: 720,
  });
  const avatarImg = makeEl({
    attrs: { src: 'https://yt3.ggpht.com/ytc/avatar_channel=s68-c-k-c0x00ffffff-no-rj' },
    naturalWidth: 68,
    naturalHeight: 68,
  });
  const badgeOverlay = makeEl({ textContent: '10:38' });
  const titleEl = makeEl({ textContent: 'Video Home Teste' });
  const authorEl = makeEl({ textContent: 'Canal Teste' });
  const card1 = makeEl({
    qsMap: {
      '#video-title': titleEl,
      'ytd-channel-name a': authorEl,
      'img': vidThumb,
      'ytd-thumbnail-overlay-time-status-renderer #text, ytd-thumbnail-overlay-time-status-renderer span, .yt-badge-shape__text, .badge-shape-wiz__text, badge-shape': badgeOverlay,
    },
    qsaMap: {
      img: [avatarImg, vidThumb],
    },
  });
  const anchor1 = makeEl({
    attrs: { href: '/watch?v=abcDEF12345' },
    closestMap: { 'ytd-rich-item-renderer': card1 },
    parentElement: card1,
  });
  const anchor1Dup = makeEl({
    attrs: { href: '/watch?v=abcDEF12345&pp=ugMICgJwdBABGAE%3D' },
    closestMap: { 'ytd-rich-item-renderer': card1 },
    parentElement: card1,
  });

  // Card 2: Shorts lockup
  const shortThumb = makeEl({
    attrs: { src: 'https://i.ytimg.com/vi/xyz98765432/oardefault.jpg', alt: 'Short Teste' },
    naturalWidth: 720,
    naturalHeight: 1280,
  });
  const shortTitle = makeEl({ textContent: 'Short Viral' });
  const card2 = makeEl({
    qsMap: {
      '.shortsLockupViewModelHostMetadataTitle': shortTitle,
      img: shortThumb,
    },
    qsaMap: {
      img: [shortThumb],
    },
  });
  const anchor2 = makeEl({
    attrs: { href: '/shorts/xyz98765432' },
    closestMap: { 'ytm-shorts-lockup-view-model': card2 },
    parentElement: card2,
  });

  const storyboardImg = makeEl({
    attrs: { src: 'https://i.ytimg.com/sb/abcDEF12345/storyboard3_L2/M0.jpg' },
    naturalWidth: 480,
    naturalHeight: 270,
  });

  try {
    globalThis.location = { hostname: 'www.youtube.com', href: 'https://www.youtube.com/', pathname: '/' };
    globalThis.document = {
      title: 'YouTube',
      querySelector(sel) {
        if (sel === 'meta[property="og:image"]') return null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel.includes('a[href*="/watch?v="]')) return [anchor1, anchor1Dup, anchor2];
        if (sel === 'img') return [vidThumb, avatarImg, shortThumb, storyboardImg];
        return [];
      },
    };

    let seq = 0;
    const items = YTAdapter.scanDom(() => seq++);

    // Video 1 + Thumb 1 + Video 2 + Thumb 2 + Avatar (auxiliary) = 5 items; storyboard ignored; duplicate anchor deduped
    const videos = items.filter((it) => it.kind === 'video');
    const primaryImages = items.filter((it) => it.kind === 'image' && !it.isAuxiliary);
    const auxImages = items.filter((it) => it.kind === 'image' && it.isAuxiliary);

    assert.equal(videos.length, 2);
    assert.equal(primaryImages.length, 2);
    assert.equal(auxImages.length, 1);

    const v1 = videos.find((v) => v.id === 'yt:video:abcDEF12345');
    const t1 = primaryImages.find((im) => im.id === 'yt:thumb:abcDEF12345');
    assert.ok(v1 && t1);
    assert.equal(v1.engine, 'youtube-vod');
    assert.equal(v1.needsResolve, false);
    assert.equal(v1.isAuxiliary, false);
    assert.equal(v1.isPrimaryVideo, false);
    assert.equal(v1.url, 'https://www.youtube.com/watch?v=abcDEF12345');
    assert.equal(v1.caption, 'Video Home Teste');
    assert.equal(v1.author, 'Canal Teste');
    assert.equal(v1.durationMs, 638000);
    assert.equal(t1.isAuxiliary, false);
    assert.equal(t1.previewUrl, 'https://i.ytimg.com/vi/abcDEF12345/hq720.jpg');

    const v2 = videos.find((v) => v.id === 'yt:video:xyz98765432');
    assert.ok(v2);
    assert.equal(v2.url, 'https://www.youtube.com/shorts/xyz98765432');
    assert.equal(v2.caption, 'Short Viral');

    // Merge fallback DOM item with YT_PLAYER_DATA detected presets -> replaces fallback presets and keeps audio-m4a
    const [detectedV1] = YTAdapter.buildItemsFromPlayerData({
      videoId: 'abcDEF12345',
      isPrimaryVideo: true,
      title: 'Video Home Teste',
      author: 'Canal Teste',
      durationMs: 638000,
      maxWidth: 1920,
      maxHeight: 1080,
      availableHeights: [1080, 720, 480, 360],
    });
    const merged = U.mergeMediaItems(v1, detectedV1);
    assert.equal(merged.isPrimaryVideo, true);
    assert.equal(merged.engine, 'youtube-vod');
    assert.deepEqual(
      merged.variants.map((v) => v.key),
      ['h1080', 'h720', 'h480', 'h360', 'audio-m4a']
    );

    // Merging a live YT_PLAYER_DATA over initial DOM VOD item clears VOD presets and switches engine to mse
    const [liveDetected] = YTAdapter.buildItemsFromPlayerData({
      videoId: 'abcDEF12345',
      isPrimaryVideo: true,
      isLive: true,
      title: 'Video Home Teste',
      author: 'Canal Teste',
      durationMs: 0,
    });
    const mergedLive = U.mergeMediaItems(v1, liveDetected);
    assert.equal(mergedLive.isLiveStream, true);
    assert.equal(mergedLive.engine, 'mse');
    assert.deepEqual(mergedLive.variants, []);

    // Stale YouTube desktop brand logo og:image must be ignored in favor of real ytimg thumbnail
    assert.equal(U.isIgnoredMediaUrl('https://www.youtube.com/img/desktop/yt_1200.png'), true);
    const [brandCheck] = YTAdapter.buildItemsFromPlayerData({
      videoId: 'abcDEF12345',
      title: 'Logo Check',
      thumbSrc: 'https://www.youtube.com/img/desktop/yt_1200.png',
      thumbnails: [{ url: 'https://www.youtube.com/img/desktop/yt_1200.png', width: 1200, height: 630 }],
    });
    assert.equal(brandCheck.posterUrl, 'https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('Timecode formatting, parsing, and clip tag generation work cleanly', () => {
  assert.equal(U.formatTimecode(0), '00:00');
  assert.equal(U.formatTimecode(65), '01:05');
  assert.equal(U.formatTimecode(65, true), '0:01:05');
  assert.equal(U.formatTimecode(3914), '1:05:14');

  assert.equal(U.parseTimecode('45'), 45);
  assert.equal(U.parseTimecode('10:38'), 638);
  assert.equal(U.parseTimecode('1:05:14'), 3914);
  assert.equal(U.parseTimecode('01:12.5'), 72.5);
  assert.ok(Number.isNaN(U.parseTimecode('')));
  assert.ok(Number.isNaN(U.parseTimecode('10:75')));
  assert.ok(Number.isNaN(U.parseTimecode('-5')));

  assert.equal(U.formatClipTag(30, 75), '00m30s-01m15s');
  assert.equal(U.formatClipTag(3730, 3765), '1h02m10s-1h02m45s');
});

test('XVideos hostname, ID extraction, search context keys, and CDN noise filtering', () => {
  assert.equal(U.isXVideosHostname('www.xvideos.com'), true);
  assert.equal(U.isXVideosHostname('xvideos.es'), true);
  assert.equal(U.isXVideosHostname('xvideos2.com'), true);
  assert.equal(U.isXVideosHostname('xvideos.red'), true);
  assert.equal(U.isXVideosHostname('youtube.com'), false);

  assert.equal(
    U.extractXVideosId('https://www.xvideos.com/video.ubckhddbc35/teste_de_atores'),
    'ubckhddbc35'
  );
  assert.equal(
    U.extractXVideosId('https://www.xvideos.com/video79442397/legacy_video'),
    '79442397'
  );
  assert.equal(U.extractXVideosId('https://www.xvideos.com/videos-i-like'), '');
  assert.equal(U.extractXVideosId('https://www.xvideos.com/videos'), '');

  assert.notEqual(
    U.getContextKey('https://www.xvideos.com/?k=dany+rio'),
    U.getContextKey('https://www.xvideos.com/?k=outro+termo')
  );
  assert.notEqual(
    U.getContextKey('https://www.xvideos.com/?k=dany+rio&p=0'),
    U.getContextKey('https://www.xvideos.com/?k=dany+rio&p=1')
  );
  assert.equal(
    U.getContextKey('https://www.xvideos.com/video.ubckhddbc35/teste'),
    'xv:video:ubckhddbc35'
  );

  // Ignored noise vs valid thumbnails
  assert.equal(U.isIgnoredMediaUrl('https://assets-cdn77.xvideos-cdn.com/img/lightbox/lightbox-blank.gif'), true);
  assert.equal(U.isIgnoredMediaUrl('https://thumb-cdn77.xvideos-cdn.com/341c86f2/0/mozaique_listing.jpg'), true);
  assert.equal(U.isIgnoredMediaUrl('https://thumb-cdn77.xvideos-cdn.com/341c86f2/0/preview.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://hls-cdn77.xvideos-cdn.com/sig/hls-720p.m3u8'), true);
  assert.equal(U.isIgnoredMediaUrl('https://thumb-cdn77.xvideos-cdn.com/341c86f2/0/xv_21_t.jpg'), false);
});

test('XVideosAdapter parses human durations and HD marks cleanly', () => {
  assert.equal(XVAdapter.parseDurationText('57 segundos'), 57000);
  assert.equal(XVAdapter.parseDurationText('12 minutos'), 720000);
  assert.equal(XVAdapter.parseDurationText('1 hora 5 minutos'), 3900000);
  assert.equal(XVAdapter.parseDurationText('1 h 12 min'), 4320000);
  assert.equal(XVAdapter.parseDurationText('10:38'), 638000);
  assert.equal(XVAdapter.parseDurationText(''), 0);

  assert.equal(XVAdapter.parseHdMark('1080p'), 1080);
  assert.equal(XVAdapter.parseHdMark('1440p'), 1440);
  assert.equal(XVAdapter.parseHdMark('720p'), 720);
  assert.equal(XVAdapter.parseHdMark('4K'), 2160);
  assert.equal(XVAdapter.parseHdMark(''), 0);
});

test('XVideosAdapter.scanDom emits video + cover image per search card, skips profile blocks & lightbox-blank.gif', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;

  const makeEl = ({
    attrs = {},
    className = '',
    textContent = '',
    qsMap = {},
    qsaMap = {},
    naturalWidth = 0,
    naturalHeight = 0,
    href = '',
  } = {}) => ({
    href,
    className,
    currentSrc: attrs.src || '',
    textContent,
    naturalWidth,
    naturalHeight,
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    querySelector(sel) {
      return qsMap[sel] || null;
    },
    querySelectorAll(sel) {
      return qsaMap[sel] || [];
    },
    closest() {
      return null;
    },
    getBoundingClientRect() {
      return { width: naturalWidth, height: naturalHeight };
    },
  });

  const thumbImg1 = makeEl({
    attrs: {
      src: 'https://assets-cdn77.xvideos-cdn.com/img/lightbox/lightbox-blank.gif',
      'data-src': 'https://thumb-cdn77.xvideos-cdn.com/341c86f2/0/xv_21_t.jpg',
    },
    naturalWidth: 320,
    naturalHeight: 180,
  });
  const cardLink1 = makeEl({
    attrs: {
      href: '/video.ubckhddbc35/teste_de_atores_banho',
      title: 'Teste de atores - Dany Rio',
    },
    textContent: 'Teste de atores - Dany Rio 57 segundos',
  });
  const cardBlock1 = makeEl({
    className: 'frame-block thumb-block',
    qsMap: {
      '.thumb img': thumbImg1,
      img: thumbImg1,
      'p.title a': cardLink1,
      '.metadata .name': makeEl({ textContent: 'Mattosmovies' }),
      '.metadata .duration': makeEl({ textContent: '57 segundos' }),
      '.video-hd-mark': makeEl({ textContent: '1080p' }),
    },
    qsaMap: {
      'a[href]': [cardLink1],
    },
  });

  const profileBlock = makeEl({
    className: 'thumb-block thumb-block-profile',
    qsaMap: {
      'a[href]': [makeEl({ attrs: { href: '/danyriooficial' } })],
    },
  });

  const navLink = makeEl({
    attrs: { href: '/videos-i-like', title: 'Vídeos que gostei' },
    textContent: 'Vídeos que gostei',
  });

  try {
    globalThis.location = { hostname: 'www.xvideos.com', href: 'https://www.xvideos.com/?k=dany+rio', pathname: '/' };
    globalThis.document = {
      title: 'dany rio vídeos - XVIDEOS.COM',
      querySelector() {
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '.thumb-block') return [cardBlock1, profileBlock];
        if (sel === 'a[href*="/video"]') return [cardLink1, navLink];
        if (sel === 'img') return [thumbImg1];
        return [];
      },
    };

    let seq = 0;
    const items = XVAdapter.scanDom(() => seq++);
    const videos = items.filter((it) => it.kind === 'video');
    const images = items.filter((it) => it.kind === 'image' && !it.isAuxiliary);

    assert.equal(videos.length, 1);
    assert.equal(images.length, 1);
    assert.equal(items.length, 2);

    const v = videos[0];
    assert.equal(v.id, 'xv:video:ubckhddbc35');
    assert.equal(v.engine, 'mse');
    assert.equal(v.url, 'https://www.xvideos.com/video.ubckhddbc35/teste_de_atores_banho');
    assert.equal(v.posterUrl, 'https://thumb-cdn77.xvideos-cdn.com/341c86f2/0/xv_21_t.jpg');
    assert.equal(v.caption, 'Teste de atores - Dany Rio');
    assert.equal(v.author, 'Mattosmovies');
    assert.equal(v.durationMs, 57000);
    assert.equal(v.height, 1080);
    assert.deepEqual(v.variants, []);

    const im = images[0];
    assert.equal(im.id, 'xv:thumb:ubckhddbc35');
    assert.equal(im.url, 'https://thumb-cdn77.xvideos-cdn.com/341c86f2/0/xv_21_t.jpg');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('Universal matchVideoPageUrl detects major platforms + generic watch URLs and rejects search/nav paths', () => {
  const cases = [
    ['https://pt.pornhub.com/view_video.php?viewkey=6b0058ca46bf7&pkey=123', 'pornhub', '6b0058ca46bf7', 'known'],
    ['https://www.xnxx.com/video-1a2b3c/titulo_teste', 'xnxx', '1a2b3c', 'known'],
    ['https://xhamster.com/videos/my-video-xh9Ab12', 'xhamster', 'xh9Ab12', 'known'],
    ['https://www.redtube.com/1234567', 'redtube', '1234567', 'known'],
    ['https://www.youporn.com/watch/9876543/title-slug', 'youporn', '9876543', 'known'],
    ['https://spankbang.com/8abc9/video/sample', 'spankbang', '8abc9', 'known'],
    ['https://www.eporner.com/video-AbCdEf123/test', 'eporner', 'AbCdEf123', 'known'],
    ['https://vimeo.com/765432109', 'vimeo', '765432109', 'known'],
    ['https://www.dailymotion.com/video/x8abcde', 'dailymotion', 'x8abcde', 'known'],
    ['https://rumble.com/v5abcd1-sample-title.html', 'rumble', 'v5abcd1', 'known'],
    ['https://www.twitch.tv/videos/2123456789', 'twitch', '2123456789', 'known'],
    ['https://www.tiktok.com/@creator/video/7312345678901234567', 'tiktok', '7312345678901234567', 'known'],
    ['https://www.instagram.com/reel/C5AbCdEfG12/', 'instagram', 'C5AbCdEfG12', 'known'],
    ['https://www.bilibili.com/video/BV1xx411c7mD', 'bilibili', 'BV1xx411c7mD', 'known'],
    ['https://randomtube.example/watch/998877', 'randomtube', '998877', 'generic'],
  ];
  for (const [url, expectedSite, expectedId, expectedConf] of cases) {
    const m = U.matchVideoPageUrl(url);
    assert.ok(m, `Expected match for ${url}`);
    assert.equal(m.siteKey, expectedSite);
    assert.equal(m.videoId, expectedId);
    assert.equal(m.confidence, expectedConf);
  }

  for (const bad of [
    'https://pt.pornhub.com/video/search?search=juju+ferrari',
    'https://www.xvideos.com/videos-i-like',
    'https://www.pornhub.com/categories',
    'https://www.pornhub.com/category/amateur',
    'https://www.pornhub.com/model/allan-dellon',
    'https://www.pornhub.com/pornstar/juju-ferrari',
    'https://www.pornhub.com/channel/brazzers',
    'https://www.pornhub.com/user/demo',
    'https://shop.example.com/product/123',
  ]) {
    assert.equal(U.matchVideoPageUrl(bad), null, `Expected null for ${bad}`);
  }
});

test('Universal parseHumanDurationMs, Pornhub context keys, and Pornhub CDN noise filtering', () => {
  assert.equal(U.parseHumanDurationMs('11:24'), 684000);
  assert.equal(U.parseHumanDurationMs('1:05:14'), 3914000);
  assert.equal(U.parseHumanDurationMs('57 segundos'), 57000);
  assert.equal(U.parseHumanDurationMs('12 minutos'), 720000);
  assert.equal(U.parseHumanDurationMs('1 h 12 min'), 4320000);
  assert.equal(U.parseHumanDurationMs('PT15M28S'), 928000);
  assert.equal(U.parseHumanDurationMs('PT1H2M3S'), 3723000);
  assert.equal(U.parseHumanDurationMs('R$ 99,90'), 0);
  assert.equal(U.parseHumanDurationMs('25:75'), 0);

  // Pornhub search / watch context separation while ignoring tracking query noise
  assert.notEqual(
    U.getContextKey('https://pt.pornhub.com/video/search?search=juju+ferrari'),
    U.getContextKey('https://pt.pornhub.com/video/search?search=outro')
  );
  assert.notEqual(
    U.getContextKey('https://pt.pornhub.com/video/search?search=juju+ferrari&page=1'),
    U.getContextKey('https://pt.pornhub.com/video/search?search=juju+ferrari&page=2')
  );
  assert.equal(
    U.getContextKey('https://pt.pornhub.com/view_video.php?viewkey=6466b3ad31033&utm_source=x'),
    U.getContextKey('https://pt.pornhub.com/view_video.php?viewkey=6466b3ad31033')
  );

  // Pornhub CDN noise vs valid thumbnails
  assert.equal(U.isIgnoredMediaUrl('https://kw.phncdn.com/c6541/videos/202611/20/69926705/180P_225K_69926705.webm'), true);
  assert.equal(U.isIgnoredMediaUrl('https://ev.phncdn.com/videos/202305/18/431828971/720P_4000K_431828971.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://ev-h.phncdn.com/hls/videos/202305/18/431828971/720P_4000K.mp4/index-v1-a1.m3u8'), true);
  assert.equal(U.isIgnoredMediaUrl('https://pix-cdn77.phncdn.com/c6531/videos/202612/04/71620825/original_71620825.mp4/plain/ex:1:no/rs:fit:320:180/vts:471'), false);
  assert.equal(U.isIgnoredMediaUrl('https://ei.phncdn.com/videos/202305/18/431828971/original/0.jpg'), false);
});

test('UniversalVideoAdapter + GenericAdapter scan Pornhub search, Pornhub watch, unknown tube site, and reject non-video catalog', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;

  const makeEl = ({
    tagName = 'DIV',
    attrs = {},
    className = '',
    textContent = '',
    children = [],
    qsMap = {},
    qsaMap = {},
    closestMap = {},
    parentElement = null,
    naturalWidth = 0,
    naturalHeight = 0,
    href = '',
  } = {}) => ({
    tagName,
    href,
    className,
    currentSrc: attrs.src || '',
    textContent,
    children,
    parentElement,
    naturalWidth,
    naturalHeight,
    style: {},
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    querySelector(sel) {
      if (qsMap[sel] !== undefined) return qsMap[sel];
      for (const k of Object.keys(qsMap)) {
        if (sel.includes(k) || k.includes(sel)) return qsMap[k];
      }
      return null;
    },
    querySelectorAll(sel) {
      if (qsaMap[sel] !== undefined) return qsaMap[sel];
      for (const k of Object.keys(qsaMap)) {
        if (sel.includes(k) || k.includes(sel)) return qsaMap[k];
      }
      return [];
    },
    closest(sel) {
      for (const key of Object.keys(closestMap)) {
        if (sel.includes(key)) return closestMap[key];
      }
      return null;
    },
    contains() {
      return false;
    },
    getBoundingClientRect() {
      return { width: naturalWidth, height: naturalHeight };
    },
  });

  try {
    globalThis.performance = { getEntriesByType: () => [] };

    // 1. Pornhub Search Page
    const phThumbUrl = 'https://pix-cdn77.phncdn.com/c6531/videos/202612/01/71208655/original_71208655.mp4/plain/ex:1:no/rs:fit:258:145/vts:961?hash=abc';
    const phImg = makeEl({
      tagName: 'IMG',
      attrs: { src: phThumbUrl, 'data-image': phThumbUrl, alt: 'Juju Ferrari Teste' },
      naturalWidth: 320,
      naturalHeight: 180,
    });
    const phDur = makeEl({ tagName: 'VAR', textContent: '11:24' });
    const phAuthor = makeEl({ tagName: 'A', attrs: { href: '/model/allan-dellon' }, textContent: 'Allan Dellon' });
    const phThumbAnchor = makeEl({
      tagName: 'A',
      attrs: { href: '/view_video.php?viewkey=6b0058ca46bf7&pkey=12', title: 'Juju Ferrari Teste' },
      qsaMap: { img: [phImg], 'var, span, div': [] },
    });
    const phTitleAnchor = makeEl({
      tagName: 'A',
      attrs: { href: '/view_video.php?viewkey=6b0058ca46bf7', title: 'Juju Ferrari Teste' },
      textContent: 'Juju Ferrari Teste',
      qsaMap: { img: [], 'var, span, div': [] },
    });
    const phCard = makeEl({
      tagName: 'LI',
      className: 'pcVideoListItem js-pop videoblock videoBox',
      attrs: { 'data-video-vkey': '6b0058ca46bf7' },
      qsMap: {
        '.title a, p.title a, span.title a, h2 a, h3 a, h4 a': phTitleAnchor,
        'var.duration': phDur,
        '.usernameWrap a': phAuthor,
      },
      qsaMap: {
        img: [phImg],
        'a[href]': [phThumbAnchor, phTitleAnchor],
        'var, span, div': [phDur],
      },
    });
    // Wire closest back to phCard (including phAuthor inside the card — must NOT produce duplicate video!)
    phThumbAnchor.closest = (s) => (s.includes('pcVideoListItem') ? phCard : null);
    phTitleAnchor.closest = (s) => (s.includes('pcVideoListItem') ? phCard : null);
    phAuthor.closest = (s) => (s.includes('pcVideoListItem') || s.includes('usernameWrap') ? phCard : null);

    // Card 2 using data-mediumthumb with lightbox-blank placeholder src
    const phMediumUrl = 'https://pix-cdn77.phncdn.com/c6371/videos/202509/21/23462685/original_23462685.mp4/plain/ex:1:no/rs:fit:258:145';
    const phImg2 = makeEl({
      tagName: 'IMG',
      attrs: { src: 'https://assets-cdn.phncdn.com/blank.gif', 'data-mediumthumb': phMediumUrl, alt: 'Video MediumThumb' },
      naturalWidth: 320,
      naturalHeight: 180,
    });
    const phDur2 = makeEl({ tagName: 'VAR', textContent: '09:26' });
    const phThumbAnchor2 = makeEl({
      tagName: 'A',
      attrs: { href: '/view_video.php?viewkey=abc999888', title: 'Video MediumThumb' },
      qsaMap: { img: [phImg2], 'var, span, div': [] },
    });
    const phCard2 = makeEl({
      tagName: 'LI',
      className: 'pcVideoListItem videoblock',
      attrs: { 'data-video-vkey': 'abc999888' },
      qsMap: { 'var.duration': phDur2 },
      qsaMap: { img: [phImg2], 'a[href]': [phThumbAnchor2], 'var, span, div': [phDur2] },
    });
    phThumbAnchor2.closest = (s) => (s.includes('pcVideoListItem') ? phCard2 : null);

    globalThis.location = { hostname: 'pt.pornhub.com', href: 'https://pt.pornhub.com/video/search?search=juju+ferrari', pathname: '/video/search' };
    globalThis.document = {
      title: 'juju ferrari Vídeos Pornô | Pornhub.com',
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === 'a[href]') return [phAuthor, phThumbAnchor, phTitleAnchor, phThumbAnchor2];
        if (sel === 'img') return [phImg, phImg2];
        return [];
      },
    };

    const phItems = GenericAdapter.scanDom();
    const phVideos = phItems.filter((it) => it.kind === 'video');
    const phImages = phItems.filter((it) => it.kind === 'image' && !it.isAuxiliary);
    assert.equal(phVideos.length, 2);
    assert.equal(phImages.length, 2);
    assert.equal(phVideos[0].id, 'pornhub:video:6b0058ca46bf7');
    assert.equal(phVideos[0].engine, 'mse');
    assert.equal(phVideos[0].url, 'https://pt.pornhub.com/view_video.php?viewkey=6b0058ca46bf7');
    assert.equal(phVideos[0].caption, 'Juju Ferrari Teste');
    assert.equal(phVideos[0].author, 'Allan Dellon');
    assert.equal(phVideos[0].durationMs, 684000);
    assert.equal(phImages[0].id, 'pornhub:thumb:6b0058ca46bf7');
    assert.equal(phVideos[1].id, 'pornhub:video:abc999888');
    assert.equal(phVideos[1].posterUrl, phMediumUrl);
    assert.equal(phVideos[1].durationMs, 566000);

    // 2. Pornhub Watch Page via UniversalVideoAdapter
    const watchImg = 'https://ei.phncdn.com/videos/202305/18/431828971/original/0.jpg';
    globalThis.location = { hostname: 'pt.pornhub.com', href: 'https://pt.pornhub.com/view_video.php?viewkey=6466b3ad31033', pathname: '/view_video.php' };
    globalThis.document = {
      title: 'Modelo em Pornhub',
      querySelector(sel) {
        if (sel === 'meta[property="og:type"]') return makeEl({ attrs: { content: 'video.movie' } });
        if (sel === 'meta[property="og:title"]') return makeEl({ attrs: { content: 'Video Watch Teste' } });
        if (sel === 'meta[property="og:image"]') return makeEl({ attrs: { content: watchImg } });
        if (sel === 'h1.title') return makeEl({ textContent: 'Video Watch Teste' });
        return null;
      },
      querySelectorAll: () => [],
    };
    const watchRes = UniAdapter.scanDom();
    assert.equal(watchRes.hasPrimaryVideo, true);
    assert.equal(watchRes.items[0].id, 'pornhub:video:6466b3ad31033');
    assert.equal(watchRes.items[0].isPrimaryVideo, true);
    assert.equal(watchRes.items[1].url, watchImg);

    // 3. Unknown Video Site (not in KNOWN_SITES) with generic /watch/998877 + duration 08:15
    const unkImg = makeEl({
      tagName: 'IMG',
      attrs: { src: 'https://cdn.randomtube.example/thumbs/998877.jpg', alt: 'Track Day Cars' },
      naturalWidth: 400,
      naturalHeight: 225,
    });
    const unkDur = makeEl({ tagName: 'SPAN', textContent: '08:15' });
    const unkAnchor = makeEl({
      tagName: 'A',
      attrs: { href: '/watch/998877', title: 'Track Day Cars' },
      qsaMap: { img: [unkImg], 'var, span, div': [] },
    });
    const unkCard = makeEl({
      tagName: 'DIV',
      className: 'video-card',
      qsMap: { '.duration': unkDur },
      qsaMap: { img: [unkImg], 'a[href]': [unkAnchor], 'var, span, div': [unkDur] },
    });
    unkAnchor.closest = (s) => (s.includes('.video-card') ? unkCard : null);

    globalThis.location = { hostname: 'randomtube.example', href: 'https://randomtube.example/search?q=cars', pathname: '/search' };
    globalThis.document = {
      title: 'RandomTube Search',
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === 'a[href]') return [unkAnchor];
        if (sel === 'img') return [unkImg];
        return [];
      },
    };
    const unkItems = GenericAdapter.scanDom();
    const unkVideos = unkItems.filter((it) => it.kind === 'video');
    assert.equal(unkVideos.length, 1);
    assert.equal(unkVideos[0].engine, 'mse');
    assert.equal(unkVideos[0].durationMs, 495000);
    assert.equal(unkVideos[0].caption, 'Track Day Cars');

    // 4. Non-video E-Commerce Catalog must produce ZERO false video items
    const prodImg = makeEl({
      tagName: 'IMG',
      attrs: { src: 'https://shop.example.com/imgs/shoe.jpg', alt: 'Tênis Esportivo' },
      naturalWidth: 300,
      naturalHeight: 300,
    });
    const priceTag = makeEl({ tagName: 'SPAN', textContent: 'R$ 99,90' });
    const prodAnchor = makeEl({
      tagName: 'A',
      attrs: { href: '/product/123', title: 'Tênis Esportivo' },
      qsaMap: { img: [prodImg], 'var, span, div': [] },
    });
    const prodCard = makeEl({
      tagName: 'ARTICLE',
      className: 'product-card',
      qsaMap: { img: [prodImg], 'a[href]': [prodAnchor], 'var, span, div': [priceTag] },
    });
    prodAnchor.closest = (s) => (s.includes('article') ? prodCard : null);

    globalThis.location = { hostname: 'shop.example.com', href: 'https://shop.example.com/catalog', pathname: '/catalog' };
    globalThis.document = {
      title: 'Loja Exemplo',
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === 'a[href]') return [prodAnchor];
        if (sel === 'img') return [prodImg];
        return [];
      },
    };
    const shopItems = GenericAdapter.scanDom();
    assert.equal(shopItems.filter((it) => it.kind === 'video').length, 0);
    assert.equal(shopItems.filter((it) => it.kind === 'image').length, 1);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('Reddit/asset URLs and icon patterns are filtered out or marked auxiliary', () => {
  assert.equal(U.isIgnoredMediaUrl('https://www.redditstatic.com/gold/awards/icon/diamonds_forever_40.png'), true);
  assert.equal(U.isIgnoredMediaUrl('https://emoji.redditmedia.com/abc123_emoji'), true);

  assert.equal(U.isAuxiliaryAssetUrl('https://styles.redditmedia.com/t5_2qh13/styles/communityIcon_sp8hkyzgfavc1.png'), true);
  assert.equal(U.isAuxiliaryAssetUrl('https://i.redd.it/snoovatar/avatars/abc123.png'), true);
  assert.equal(U.isAuxiliaryAssetUrl('https://example.com/assets/diamonds_forever_40.png'), true);
  assert.equal(U.isAuxiliaryAssetUrl('https://example.com/assets/badge_40x40.png'), true);
  assert.equal(U.isAuxiliaryAssetUrl('https://example.com/logo.svg'), true);

  assert.equal(U.isAuxiliaryAssetUrl('https://i.redd.it/realphoto12345.jpg'), false);
  assert.equal(U.isAuxiliaryAssetUrl('https://preview.redd.it/realmeme98765.png?width=1080&format=png'), false);
});

test('GenericAdapter on Reddit comment thread keeps real post media (incl. Shadow DOM) and excludes avatars/badges/resource imgs', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;

  const makeEl = ({
    attrs = {},
    className = '',
    naturalWidth = 0,
    naturalHeight = 0,
    rectWidth = naturalWidth,
    rectHeight = naturalHeight,
    shadowRoot = null,
    closestFn = () => null,
  } = {}) => ({
    className,
    currentSrc: attrs.src || '',
    naturalWidth,
    naturalHeight,
    shadowRoot,
    style: {},
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    closest: closestFn,
    getBoundingClientRect() {
      return { width: rectWidth, height: rectHeight };
    },
  });

  // Real post photo inside an open shadowRoot (like shreddit-post)
  const postPhoto = makeEl({
    attrs: { src: 'https://i.redd.it/realphoto12345.jpg', alt: 'PC Build' },
    naturalWidth: 1080,
    naturalHeight: 1350,
  });
  const shadowHost = {
    shadowRoot: {
      querySelectorAll(sel) {
        if (sel === 'img') return [postPhoto];
        return [];
      },
    },
  };

  // Retina comment avatar: 256x256 backing PNG rendered at 32x32 CSS px
  const retinaAvatar = makeEl({
    attrs: { src: 'https://i.redd.it/snoovatar/avatars/nftv2_bmZ0X2VpcDE1_rare_abc.png', alt: 'avatar' },
    naturalWidth: 256,
    naturalHeight: 256,
    rectWidth: 32,
    rectHeight: 32,
  });
  // Generic user avatar with clean filename (rendered 32x32 CSS px, 200x200 natural)
  const cleanUrlAvatar = makeEl({
    attrs: { src: 'https://cdn.example.com/u/998877.png' },
    naturalWidth: 200,
    naturalHeight: 200,
    rectWidth: 32,
    rectHeight: 32,
  });
  // Small 64x64 badge
  const smallBadge = makeEl({
    attrs: { src: 'https://cdn.example.com/thing_64.png' },
    naturalWidth: 64,
    naturalHeight: 64,
    rectWidth: 64,
    rectHeight: 64,
  });
  // Subreddit icon
  const subIcon = makeEl({
    attrs: { src: 'https://styles.redditmedia.com/t5_2qh13/styles/communityIcon_sp8hkyzgfavc1.png' },
    naturalWidth: 256,
    naturalHeight: 256,
    rectWidth: 48,
    rectHeight: 48,
  });

  try {
    globalThis.location = {
      hostname: 'www.reddit.com',
      href: 'https://www.reddit.com/r/pcmasterrace/comments/1yohv4e/this_is_crazy/',
      pathname: '/r/pcmasterrace/comments/1yohv4e/this_is_crazy/',
    };
    globalThis.performance = {
      getEntriesByType(type) {
        if (type !== 'resource') return [];
        return [
          // Should be skipped (img entries no longer leaked from resource timing)
          { name: 'https://www.redditstatic.com/gold/awards/icon/diamonds_forever_40.png', initiatorType: 'img', encodedBodySize: 0 },
          { name: 'https://cdn.example.com/comment_user_icon.png', initiatorType: 'img', encodedBodySize: 0 },
          // Direct mp4 stream should still be kept
          { name: 'https://cdn.example.com/clip.mp4', initiatorType: 'video', encodedBodySize: 0 },
        ];
      },
    };
    globalThis.document = {
      title: 'this is crazy : pcmasterrace',
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === '*') return [shadowHost];
        if (sel === 'img') return [retinaAvatar, cleanUrlAvatar, smallBadge, subIcon];
        return [];
      },
    };

    const items = GenericAdapter.scanDom();
    const mainImages = items.filter((it) => it.kind === 'image' && !it.isAuxiliary);
    const auxImages = items.filter((it) => it.kind === 'image' && it.isAuxiliary);
    const mainVideos = items.filter((it) => it.kind === 'video' && !it.isAuxiliary);

    assert.equal(mainImages.length, 1);
    assert.equal(mainImages[0].url, 'https://i.redd.it/realphoto12345.jpg');
    assert.equal(auxImages.length, 4);
    assert.equal(mainVideos.length, 1);
    assert.equal(mainVideos[0].url, 'https://cdn.example.com/clip.mp4');
    assert.ok(!items.some((it) => it.url.includes('diamonds_forever_40.png')));
    assert.ok(!items.some((it) => it.url.includes('comment_user_icon.png')));
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('v.redd.it sub-playlists and DASH chunks are ignored while master HLSPlaylist.m3u8 is preserved', () => {
  assert.equal(U.isIgnoredMediaUrl('https://v.redd.it/abc123/HLS_720.m3u8'), true);
  assert.equal(U.isIgnoredMediaUrl('https://v.redd.it/abc123/HLS_Audio_128.m3u8'), true);
  assert.equal(U.isIgnoredMediaUrl('https://v.redd.it/abc123/CMAF_720.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://v.redd.it/abc123/DASH_720.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://v.redd.it/abc123/DASHPlaylist.mpd'), true);
  assert.equal(U.isIgnoredMediaUrl('https://v.redd.it/abc123/HLSPlaylist.m3u8?f=hd'), false);
  assert.equal(U.isIgnoredMediaUrl('https://preview.redd.it/abc.jpg?width=64&blur=40'), true);
});

test('UniversalVideoAdapter detects Reddit shreddit-player HLSPlaylist.m3u8 and excludes sidebar/ad posts', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;

  const makeEl = ({ tagName = 'DIV', attrs = {}, className = '', textContent = '', qsMap = {}, qsaMap = {}, closestFn = () => null } = {}) => ({
    tagName,
    className,
    textContent,
    style: {},
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    querySelector(sel) {
      return qsMap[sel] || null;
    },
    querySelectorAll(sel) {
      return qsaMap[sel] || [];
    },
    closest: closestFn,
    getBoundingClientRect() {
      return { width: 600, height: 800 };
    },
  });

  const mainPlayer = makeEl({
    tagName: 'SHREDDIT-PLAYER',
    attrs: {
      src: 'https://v.redd.it/xyz789/HLSPlaylist.m3u8',
      poster: 'https://external-preview.redd.it/post_poster.jpg?width=1080',
    },
  });
  const adPlayer = makeEl({
    tagName: 'SHREDDIT-PLAYER',
    attrs: { src: 'https://v.redd.it/ad999/HLSPlaylist.m3u8', poster: 'https://i.redd.it/ad_poster.jpg' },
    closestFn: (sel) => (sel.includes('shreddit-ad-post') ? {} : null),
  });
  const sidebarLink = makeEl({
    tagName: 'A',
    attrs: { href: '/r/gaming/comments/side123/related/', title: 'Sidebar Video' },
    closestFn: (sel) => (sel.includes('aside') ? {} : null),
  });

  try {
    globalThis.performance = { getEntriesByType: () => [] };
    globalThis.location = {
      hostname: 'www.reddit.com',
      href: 'https://www.reddit.com/r/pcmasterrace/comments/1yohv4e/this_is_crazy/',
      pathname: '/r/pcmasterrace/comments/1yohv4e/this_is_crazy/',
    };
    globalThis.document = {
      title: 'this is crazy : r/pcmasterrace',
      querySelector(sel) {
        if (sel === 'meta[property="og:title"]') return makeEl({ attrs: { content: 'this is crazy' } });
        return null;
      },
      querySelectorAll(sel) {
        if (sel.includes('shreddit-player')) return [adPlayer, mainPlayer];
        if (sel === 'a[href]') return [sidebarLink];
        return [];
      },
    };

    const res = UniAdapter.scanDom();
    const videos = res.items.filter((it) => it.kind === 'video');
    const thumbs = res.items.filter((it) => it.kind === 'image');

    assert.equal(res.hasPrimaryVideo, true);
    assert.equal(videos.length, 1);
    assert.equal(thumbs.length, 1);
    assert.equal(videos[0].id, 'reddit:video:1yohv4e');
    assert.equal(videos[0].isPrimaryVideo, true);
    assert.equal(videos[0].hlsUrl, 'https://v.redd.it/xyz789/HLSPlaylist.m3u8');
    assert.equal(thumbs[0].url, 'https://external-preview.redd.it/post_poster.jpg?width=1080');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('page-hook does NOT wrap window.fetch on Reddit/generic hosts, while hooking X.com', () => {
  const runHookOnHost = (host) => {
    const origFetch = async () => ({ ok: false });
    const sandbox = {
      window: null,
      document: {
        readyState: 'complete',
        dispatchEvent() {},
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      location: { hostname: host, href: `https://${host}/`, pathname: '/' },
      history: { pushState() {}, replaceState() {} },
      URL,
      CustomEvent: class CustomEvent {},
      addEventListener() {},
      fetch: origFetch,
      XMLHttpRequest: function XMLHttpRequest() {},
      setTimeout() { return 0; },
      clearTimeout() {},
      WeakSet, Set, Map, Object, Array, JSON, String, Number, Boolean, Math,
    };
    sandbox.XMLHttpRequest.prototype = { open() {}, send() {} };
    sandbox.window = sandbox;
    const code = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
    vm.runInNewContext(code, sandbox);
    return { unchanged: sandbox.fetch === origFetch };
  };

  assert.equal(runHookOnHost('www.reddit.com').unchanged, true);
  assert.equal(runHookOnHost('x.com').unchanged, false);
  assert.equal(runHookOnHost('www.instagram.com').unchanged, false);
});

test('Instagram URL routing, contextKey, and matchVideoPageUrl support /p/, /reel/, /<user>/reel/, /<user>/p/, and /stories/', () => {
  const reelUser = U.extractInstagramPostInfo('https://www.instagram.com/cazetv/reel/DhMdeJDFX4Q/');
  assert.deepEqual(reelUser, {
    routeKind: 'reel',
    shortcode: 'DhMdeJDFX4Q',
    author: 'cazetv',
    canonicalUrl: 'https://www.instagram.com/reel/DhMdeJDFX4Q/',
  });

  const postUser = U.extractInstagramPostInfo('https://www.instagram.com/erichshibata/p/DgrvTlllhKi/?img_index=2');
  assert.deepEqual(postUser, {
    routeKind: 'post',
    shortcode: 'DgrvTlllhKi',
    author: 'erichshibata',
    canonicalUrl: 'https://www.instagram.com/p/DgrvTlllhKi/',
  });

  const storyInfo = U.extractInstagramPostInfo('https://www.instagram.com/stories/cazetv/3599999999/');
  assert.equal(storyInfo.routeKind, 'story');
  assert.equal(storyInfo.author, 'cazetv');
  assert.equal(storyInfo.shortcode, '3599999999');

  const mv = U.matchVideoPageUrl('https://www.instagram.com/cazetv/reel/DhMdeJDFX4Q/');
  assert.equal(mv.siteKey, 'instagram');
  assert.equal(mv.videoId, 'DhMdeJDFX4Q');
  assert.equal(mv.confidence, 'known');

  assert.equal(U.getContextKey('https://www.instagram.com/'), 'ig:feed');
  assert.equal(U.getContextKey('https://www.instagram.com/reels/DerlVFhR5XD/'), 'ig:reels');
  assert.equal(U.getContextKey('https://www.instagram.com/reels/DbjdTbzxIg3/'), 'ig:reels');
  assert.equal(U.getContextKey('https://www.instagram.com/p/DgrvTlllhKi/'), 'ig:post:DgrvTlllhKi');
  assert.equal(U.getContextKey('https://www.instagram.com/cazetv/reels/'), 'ig:profile:cazetv');
  assert.equal(U.getContextKey('https://www.instagram.com/cazetv/'), 'ig:profile:cazetv');
});

test('Meta/Instagram DASH chunks, bytestart/byteend, m78/m367 tracks, and -19 avatars are filtered while xpv_progressive MP4 is kept', () => {
  const dash540Efg = Buffer.from(JSON.stringify({
    vencode_tag: 'ig-xpvds.clips.c2-C3.dash_vp9-basic-gen2_540p',
    xpv_asset_id: 30199250552992886,
    duration_s: 64,
  })).toString('base64');
  const prog720Efg = Buffer.from(JSON.stringify({
    vencode_tag: 'xpv_progressive.INSTAGRAM.CLIPS.C3.720.dash_baseline_1_v1',
    xpv_asset_id: 30199250552992886,
    duration_s: 64,
  })).toString('base64');

  assert.equal(
    U.isIgnoredMediaUrl('https://instagram.fsod2-1.fna.fbcdn.net/o1/v/t2/f2/m367/AQN7Ao.mp4?bytestart=0&byteend=817'),
    true
  );
  assert.equal(
    U.isIgnoredMediaUrl(`https://instagram.fsod2-1.fna.fbcdn.net/o1/v/t2/f2/m999/AQTrack.mp4?efg=${encodeURIComponent(dash540Efg)}`),
    true
  );
  assert.equal(
    U.isIgnoredMediaUrl('https://instagram.fsod2-1.fna.fbcdn.net/o1/v/t2/f2/m78/AQO1eM.mp4'),
    true
  );
  assert.equal(
    U.isIgnoredMediaUrl(`https://instagram.fsod2-1.fna.fbcdn.net/o1/v/t2/f2/m86/AQMuxed.mp4?efg=${encodeURIComponent(prog720Efg)}`),
    false
  );

  assert.equal(
    U.isInstagramAuxiliaryImageUrl('https://instagram.fsod2-1.fna.fbcdn.net/v/t51.82787-19/555_n.jpg?stp=dst-jpg_s150x150_tt6'),
    true
  );
  assert.equal(
    U.isInstagramAuxiliaryImageUrl('https://instagram.fsod2-1.fna.fbcdn.net/v/t51.82787-15/958218111_18070878077835544_7440185584993541026_n.jpg?stp=dst-jpegr_e35_p1080x1080_tt6'),
    false
  );
  assert.equal(
    U.extractInstagramImageStem('https://instagram.fsod2-1.fna.fbcdn.net/v/t51.82787-15/958218111_18070878077835544_7440185584993541026_n.jpg?stp=dst-jpg_s640x640'),
    '958218111_18070878077835544_7440185584993541026_n'
  );
});

test('mergeMediaItems never sets previewUrl to .mp4 on videos and upgrades mse placeholder to direct GraphQL MP4', () => {
  const placeholder = {
    id: 'ig:video:DhMdeJDFX4Q',
    kind: 'video',
    engine: 'mse',
    url: 'https://www.instagram.com/reel/DhMdeJDFX4Q/',
    previewUrl: '',
    posterUrl: '',
    ext: 'mp4',
    site: 'instagram.com',
    variants: [],
  };
  const direct = {
    id: 'ig:video:DhMdeJDFX4Q',
    kind: 'video',
    engine: '',
    url: 'https://instagram.fsod2-1.fna.fbcdn.net/o1/v/t2/f2/m86/AQMuxed.mp4',
    previewUrl: 'https://instagram.fsod2-1.fna.fbcdn.net/v/t51.82787-15/cover_n.jpg',
    posterUrl: 'https://instagram.fsod2-1.fna.fbcdn.net/v/t51.82787-15/cover_n.jpg',
    ext: 'mp4',
    site: 'instagram.com',
    author: 'cazetv',
    variants: [{ url: 'https://instagram.fsod2-1.fna.fbcdn.net/o1/v/t2/f2/m86/AQMuxed.mp4', label: '720×1280 · MP4 (Direto)', width: 720, height: 1280 }],
  };
  const merged = U.mergeMediaItems(placeholder, direct);
  assert.equal(merged.engine, '');
  assert.equal(merged.url, direct.url);
  assert.equal(merged.posterUrl, direct.posterUrl);
  assert.equal(merged.previewUrl, direct.previewUrl);

  const posterlessMerge = U.mergeMediaItems(
    { id: 'v1', kind: 'video', url: 'https://cdn.example.com/clip.mp4', previewUrl: '', posterUrl: '', ext: 'mp4' },
    { id: 'v1', kind: 'video', url: 'https://cdn.example.com/clip.mp4', previewUrl: 'https://cdn.example.com/clip.mp4', posterUrl: '', ext: 'mp4' }
  );
  assert.equal(posterlessMerge.previewUrl, '');
});

test('page-hook extracts Instagram GraphQL Reels/Profile/Post payloads and filters injected ads', async () => {
  const graphqlReelsResponse = 'for (;;);' + JSON.stringify({
    data: {
      xdt_api__v1__clips__home__connection_v2: {
        edges: [
          {
            node: {
              media: {
                __typename: 'XDTMediaDict',
                code: 'DerlVFhR5XD',
                pk: '405001',
                media_type: 2,
                product_type: 'clips',
                original_width: 1080,
                original_height: 1920,
                user: { username: 'brendhiinha_', full_name: 'Brenda' },
                caption: { text: 'kkkk faz o randandan' },
                image_versions2: {
                  candidates: [{ url: 'https://scontent.cdninstagram.com/v/t51.82787-15/reel_cover_n.jpg', width: 1080, height: 1920 }],
                },
                video_versions: [
                  { url: 'https://instagram.fsod2-1.fna.fbcdn.net/o1/v/t2/f2/m86/AQReel.mp4', width: 720, height: 1280, type: 101 },
                ],
                video_dash_manifest: '<MPD mediaPresentationDuration="PT32.5S"><Period></Period></MPD>',
              },
            },
          },
        ],
      },
      xdt_injected_reels_units: {
        ad_media_items: [
          {
            code: 'AdFake12345',
            pk: '999999',
            is_ad: true,
            image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/v/t51.82787-15/ad_n.jpg', width: 1080, height: 1920 }] },
          },
        ],
      },
    },
  });

  const ssrCarouselScript = JSON.stringify({
    data: {
      xdt_api__v1__media__shortcode__web_info: {
        items: [
          {
            code: 'DgrvTlllhKi',
            pk: '500100',
            media_type: 8,
            user: { username: 'erichshibata', full_name: 'Erich Shibata' },
            caption: { text: 'Toyota GR Corolla' },
            carousel_media: [
              {
                pk: '500101',
                media_type: 1,
                image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/v/t51.82787-15/slide1_n.jpg', width: 1080, height: 1350 }] },
              },
              {
                pk: '500102',
                media_type: 2,
                image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/v/t51.82787-15/slide2_cover_n.jpg', width: 1080, height: 1350 }] },
                video_versions: [{ url: 'https://instagram.fsod2-1.fna.fbcdn.net/o1/v/t2/f2/m86/AQSlide2.mp4', width: 720, height: 900 }],
              },
              {
                pk: '500103',
                media_type: 1,
                image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/v/t51.82787-15/slide3_n.jpg', width: 1080, height: 1350 }] },
              },
            ],
          },
        ],
      },
    },
  });

  const { emitted } = loadPageHookWithCapture(
    'www.instagram.com',
    [ssrCarouselScript],
    null,
    (sel) => (sel.includes('data-sjs') ? [{ textContent: ssrCarouselScript }] : null),
    'https://www.instagram.com/reels/DerlVFhR5XD/',
    {
      winProps: {
        fetch: async () => ({
          ok: true,
          url: 'https://www.instagram.com/graphql/query',
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/javascript; charset=utf-8' : '') },
          clone() {
            return { text: async () => graphqlReelsResponse };
          },
        }),
      },
    }
  );

  // Trigger a fetch on Instagram endpoint as well
  const allSsr = emitted.flatMap((e) => (e.type === 'IG_MEDIA_BATCH' ? e.payload : []));
  assert.ok(allSsr.some((p) => p.shortcode === 'DgrvTlllhKi' && p.carousel.length === 3));

  // Verify InstagramAdapter normalizes both Carousel (filtering unrelated posts on /p/<id>/) and Reels with real posters
  let order = 0;
  const postRoute = IGAdapter.getActiveRouteContext('https://www.instagram.com/p/DgrvTlllhKi/');
  const carouselRecord = allSsr.find((p) => p.shortcode === 'DgrvTlllhKi');
  const slideItems = IGAdapter.normalizePostRecord(carouselRecord, () => order++, postRoute);
  assert.equal(slideItems.length, 3);
  assert.equal(slideItems[0].kind, 'image');
  assert.equal(slideItems[0].postUrl, 'https://www.instagram.com/p/DgrvTlllhKi/?img_index=1');
  assert.equal(slideItems[1].kind, 'video');
  assert.equal(slideItems[1].posterUrl, 'https://scontent.cdninstagram.com/v/t51.82787-15/slide2_cover_n.jpg');
  assert.equal(slideItems[2].url, 'https://scontent.cdninstagram.com/v/t51.82787-15/slide3_n.jpg');

  // Unrelated reel must NOT leak onto /p/DgrvTlllhKi/
  const leaked = IGAdapter.normalizePostRecord({
    shortcode: 'Other999',
    mediaType: 1,
    images: [{ url: 'https://scontent.cdninstagram.com/v/t51.82787-15/other_n.jpg', width: 1080, height: 1080 }],
  }, () => order++, postRoute);
  assert.equal(leaked.length, 0);

  // Pure-browser mode returns no synthetic presets for Instagram reels
  const presets = IGAdapter.buildIgMsePresets();
  assert.deepEqual(presets, []);

  // Check ad filtering directly on extractIgMediaFromPayload via sandbox script
  const adScript = JSON.stringify({
    xdt_injected_reels_units: {
      ad_media_items: [{ code: 'AdLeak999', pk: '99', is_ad: true, image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/v/t51.82787-15/ad_n.jpg', width: 500, height: 500 }] } }],
    },
  });
  const adCheck = loadPageHookWithCapture(
    'www.instagram.com',
    [adScript],
    null,
    (sel) => (sel.includes('data-sjs') ? [{ textContent: adScript }] : null),
    'https://www.instagram.com/'
  );
  assert.equal(adCheck.emitted.length, 0);
});

test('InstagramAdapter.scanDom pairs video with cover img without duplicating cover and extracts profile grid links', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;

  const makeEl = ({ tagName = 'DIV', attrs = {}, qsMap = {}, qsaMap = {}, closestMap = {}, parentElement = null } = {}) => ({
    tagName,
    style: {},
    parentElement,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    querySelector(sel) { return qsMap[sel] || null; },
    querySelectorAll(sel) { return qsaMap[sel] || []; },
    closest(sel) {
      for (const [k, v] of Object.entries(closestMap)) {
        if (sel.includes(k)) return v;
      }
      return null;
    },
    getBoundingClientRect() { return { width: 640, height: 800 }; },
  });

  try {
    // Case 1: Feed article with blob <video> + sibling cover <img> + avatar <img>
    const coverImg = makeEl({
      tagName: 'IMG',
      attrs: { src: 'https://scontent.cdninstagram.com/v/t51.82787-15/vid_cover_n.jpg', alt: 'Gol do jogo' },
      closestMap: {},
    });
    const avatarImg = makeEl({
      tagName: 'IMG',
      attrs: { src: 'https://scontent.cdninstagram.com/v/t51.82787-19/cazetv_avatar_n.jpg?stp=dst-jpg_s150x150' },
    });
    const postLink = makeEl({ tagName: 'A', attrs: { href: '/cazetv/reel/DhLqFjtD4Tc/' } });
    const article = makeEl({
      tagName: 'ARTICLE',
      qsaMap: { 'a[href]': [postLink], img: [coverImg, avatarImg] },
    });
    const mediaWrapper = makeEl({
      tagName: 'DIV',
      parentElement: article,
      qsaMap: { img: [coverImg], video: [{}] },
      closestMap: { article },
    });
    const blobVideo = makeEl({
      tagName: 'VIDEO',
      attrs: { src: 'blob:https://www.instagram.com/1111-2222' },
      parentElement: mediaWrapper,
      closestMap: { article },
    });
    coverImg.closest = (sel) => (sel.includes('article') ? article : null);

    globalThis.location = { hostname: 'www.instagram.com', href: 'https://www.instagram.com/', pathname: '/' };
    globalThis.document = {
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'video') return [blobVideo];
        if (sel === 'img') return [coverImg, avatarImg];
        return [];
      },
    };

    const feedItems = IGAdapter.scanDom();
    assert.equal(feedItems.length, 1);
    assert.equal(feedItems[0].id, 'ig:video:DhLqFjtD4Tc');
    assert.equal(feedItems[0].kind, 'video');
    assert.equal(feedItems[0].author, 'cazetv');
    assert.equal(feedItems[0].postUrl, 'https://www.instagram.com/reel/DhLqFjtD4Tc/');
    assert.equal(feedItems[0].posterUrl, 'https://scontent.cdninstagram.com/v/t51.82787-15/vid_cover_n.jpg');

    // Case 2: Profile grid (/cazetv/) with /cazetv/reel/ and /cazetv/p/ cards
    const reelThumb = makeEl({
      tagName: 'IMG',
      attrs: { src: 'https://scontent.cdninstagram.com/v/t51.82787-15/grid_reel_n.jpg', alt: 'Reel grid' },
    });
    const photoThumb = makeEl({
      tagName: 'IMG',
      attrs: { src: 'https://scontent.cdninstagram.com/v/t51.82787-15/grid_post_n.jpg', alt: 'Post grid' },
    });
    const reelAnchor = makeEl({ tagName: 'A', attrs: { href: '/cazetv/reel/DhMdeJDFX4Q/' }, qsaMap: { img: [reelThumb] } });
    const photoAnchor = makeEl({ tagName: 'A', attrs: { href: '/cazetv/p/DhMTpR9lpAh/' }, qsaMap: { img: [photoThumb] } });

    globalThis.location = { hostname: 'www.instagram.com', href: 'https://www.instagram.com/cazetv/', pathname: '/cazetv/' };
    globalThis.document = {
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'a[href]') return [reelAnchor, photoAnchor];
        if (sel === 'img') return [reelThumb, photoThumb];
        return [];
      },
    };

    const gridItems = IGAdapter.scanDom();
    assert.equal(gridItems.length, 2);
    assert.equal(gridItems[0].id, 'ig:video:DhMdeJDFX4Q');
    assert.equal(gridItems[0].kind, 'video');
    assert.equal(gridItems[0].author, 'cazetv');
    assert.equal(gridItems[1].id, 'ig:img:DhMTpR9lpAh');
    assert.equal(gridItems[1].kind, 'image');
    assert.equal(gridItems[1].author, 'cazetv');

    // Case 3: /reels/DhGH0K1hQN1/ rejects /reels/audio/..., ignores Audio image 150x150, picks viewport video, and skips loose covers
    assert.equal(U.extractInstagramPostInfo('https://www.instagram.com/reels/audio/27992407793766278/'), null);
    assert.equal(U.matchVideoPageUrl('https://www.instagram.com/reels/audio/27992407793766278/'), null);

    const prevWin = globalThis.window;
    globalThis.window = { innerHeight: 900 };
    try {
      const audioImg = makeEl({
        tagName: 'IMG',
        attrs: { src: 'https://scontent.cdninstagram.com/v/t51.82787-15/audio_thumb_n.jpg', alt: 'Audio image' },
        closestMap: { '/audio/': {} },
      });
      const reelCover1 = makeEl({
        tagName: 'IMG',
        attrs: { src: 'https://scontent.cdninstagram.com/v/t51.82787-15/reel1_cover_n.jpg', alt: 'Reel 1 cover' },
      });
      const reelCover2 = makeEl({
        tagName: 'IMG',
        attrs: { src: 'https://scontent.cdninstagram.com/v/t51.82787-15/reel2_cover_n.jpg', alt: 'Reel 2 offscreen cover' },
      });
      const slide1Wrap = makeEl({ tagName: 'DIV', qsaMap: { img: [audioImg, reelCover1], video: [{}] } });
      const slide2Wrap = makeEl({ tagName: 'DIV', qsaMap: { img: [reelCover2], video: [{}] } });
      const vid1 = makeEl({
        tagName: 'VIDEO',
        attrs: { src: 'blob:https://www.instagram.com/active-reel' },
        parentElement: slide1Wrap,
      });
      vid1.getBoundingClientRect = () => ({ top: 40, bottom: 860, height: 820 });
      const vid2 = makeEl({
        tagName: 'VIDEO',
        attrs: { src: 'blob:https://www.instagram.com/next-reel' },
        parentElement: slide2Wrap,
      });
      vid2.getBoundingClientRect = () => ({ top: 1050, bottom: 1870, height: 820 });

      globalThis.location = {
        hostname: 'www.instagram.com',
        href: 'https://www.instagram.com/reels/DhGH0K1hQN1/',
        pathname: '/reels/DhGH0K1hQN1/',
      };
      globalThis.document = {
        querySelector: () => null,
        querySelectorAll: (sel) => {
          if (sel === 'video') return [vid1, vid2];
          if (sel === 'img') return [audioImg, reelCover1, reelCover2];
          return [];
        },
      };

      const reelsItems = IGAdapter.scanDom();
      assert.equal(reelsItems.length, 1);
      assert.equal(reelsItems[0].id, 'ig:video:DhGH0K1hQN1');
      assert.equal(reelsItems[0].kind, 'video');
      assert.equal(reelsItems[0].posterUrl, 'https://scontent.cdninstagram.com/v/t51.82787-15/reel1_cover_n.jpg');
    } finally {
      globalThis.window = prevWin;
    }
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('Audio classification, Suno context keys, and encrypted stream filtering work cleanly', () => {
  assert.equal(U.isAudioUrlLike('https://cdn1.suno.ai/song.mp3'), true);
  assert.equal(U.isAudioUrlLike('https://cdn.example.com/track', 'audio/mp4'), true);
  assert.equal(U.isAudioUrlLike('https://cdn.example.com/clip.mp4', 'video/mp4'), false);
  assert.equal(U.classifyMediaUrl('https://cdn1.suno.ai/abc.mp3'), 'audio');
  assert.equal(U.classifyMediaUrl('https://cdn.example.com/stream', { mimeType: 'audio/ogg' }), 'audio');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example.com/x', 'audio/mpeg'), 'mp3');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example.com/x', 'audio/mp4'), 'm4a');

  // Protected Suno URLs are ignored
  assert.equal(U.isIgnoredMediaUrl('https://studio-api.prod.suno.com/api/forbidden'), true);
  assert.equal(U.isIgnoredMediaUrl('https://d2lwuy8qc234o3.cloudfront.net/1/clip/ca64bb85-1111.m4a'), true);
  assert.equal(U.isIgnoredMediaUrl('https://cdn1.suno.ai/ca64bb85-1111.mp3'), false);

  assert.equal(U.getContextKey('https://suno.com/create?wid=default'), 'suno:workspace:default');
  assert.equal(U.getContextKey('https://suno.com/song/ca64bb85-1111'), 'suno:song:ca64bb85-1111');

  const seg = U.buildDownloadSegments({
    kind: 'audio',
    url: 'https://cdn1.suno.ai/track.mp3',
    site: 'suno.com',
    author: 'artist',
    filename: 'Minha Musica.mp3',
  }, { baseSubfolder: 'iBaixador', organizeBySite: true });
  assert.equal(seg.relativePath, 'iBaixador/suno/Minha_Musica.mp3');
});

test('SunoAdapter handles unencrypted audio tracks and flags mango-protected streams without emitting blobs', () => {
  let order = 0;
  const openRes = SunoAdapter.normalizeClipRecord({
    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    title: 'Neon Sunrise',
    author: 'djtest',
    authorName: 'DJ Test',
    tags: 'synthwave, upbeat',
    durationMs: 142000,
    audioUrl: 'https://cdn1.suno.ai/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.mp3',
    imageLargeUrl: 'https://cdn2.suno.ai/image_large_aaaaaaaa.jpeg',
    mediaUrls: [],
  }, () => order++);
  assert.equal(openRes.protectedDetected, false);
  assert.equal(openRes.items.length, 1);
  assert.equal(openRes.items[0].kind, 'audio');
  assert.equal(openRes.items[0].posterUrl, 'https://cdn2.suno.ai/image_large_aaaaaaaa.jpeg');
  assert.equal(openRes.items[0].durationMs, 142000);
  assert.equal(openRes.items[0].filename, 'Neon_Sunrise_aaaaaaaa-bbb.mp3');

  const protectedRes = SunoAdapter.normalizeClipRecord({
    id: 'ca64bb85-1111-2222-3333-444455556666',
    title: 'Protected Song',
    audioUrl: 'https://studio-api.prod.suno.com/api/forbidden',
    mediaUrls: [
      {
        url: 'https://d2lwuy8qc234o3.cloudfront.net/1/clip/ca64bb85-1111-2222-3333-444455556666.m4a',
        contentType: 'm4a-opus',
        encoding: '1.0.0',
      },
    ],
    imageUrl: 'https://cdn2.suno.ai/image_ca64bb85.jpeg',
  }, () => order++);
  assert.equal(protectedRes.protectedDetected, false);
  assert.equal(protectedRes.items.length, 1);
  assert.equal(protectedRes.items[0].kind, 'audio');
  assert.equal(protectedRes.items[0].sunoEncrypted, true);
  assert.equal(protectedRes.items[0].sunoClipId, 'ca64bb85-1111-2222-3333-444455556666');
  assert.match(protectedRes.items[0].url, /d2lwuy8qc234o3\.cloudfront\.net\/1\/clip\//);
  assert.deepEqual(protectedRes.items[0].variants.map((v) => v.label), ['M4A', 'MP3']);

  const emptyProtectedRes = SunoAdapter.normalizeClipRecord({
    id: 'ca64bb85-1111-2222-3333-444455556666',
    title: 'Protected Song',
  }, () => order++);
  assert.equal(emptyProtectedRes.protectedDetected, false);
  assert.equal(emptyProtectedRes.items.length, 0);
});

test('GenericAdapter scans HTML5 <audio> and direct .mp3 links cleanly', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;
  try {
    const audioEl = {
      currentSrc: 'https://cdn.example.com/podcast-ep1.mp3',
      duration: 95,
      getAttribute: (k) => (k === 'title' ? 'Episódio 1' : ''),
      querySelectorAll: () => [],
    };
    const linkEl = {
      getAttribute: (k) => (k === 'href' ? 'https://cdn.example.com/bonus.m4a' : ''),
      textContent: 'Bônus Track',
    };
    globalThis.performance = { getEntriesByType: () => [] };
    globalThis.location = { hostname: 'example.com', href: 'https://example.com/music' };
    globalThis.document = {
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'audio') return [audioEl];
        if (sel === 'a[href]') return [linkEl];
        return [];
      },
    };
    const items = GenericAdapter.scanDom();
    const audios = items.filter((i) => i.kind === 'audio');
    assert.equal(audios.length, 2);
    assert.equal(audios[0].url, 'https://cdn.example.com/podcast-ep1.mp3');
    assert.equal(audios[0].durationMs, 95000);
    assert.equal(audios[0].caption, 'Episódio 1');
    assert.equal(audios[1].url, 'https://cdn.example.com/bonus.m4a');
    assert.equal(audios[1].ext, 'm4a');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('U.extractSunoProtectedMedia parses clip ids from player CDN URLs only', () => {
  const clip = 'ca64bb85-1111-2222-3333-444455556666';
  assert.deepEqual(U.extractSunoProtectedMedia(`https://d2lwuy8qc234o3.cloudfront.net/1/clip/${clip}.m4a`), {
    clipId: clip,
    ext: 'm4a',
    isVideo: false,
  });
  assert.deepEqual(U.extractSunoProtectedMedia(`https://d2lwuy8qc234o3.cloudfront.net/1/clip/${clip}.mp4`), {
    clipId: clip,
    ext: 'mp4',
    isVideo: true,
  });
  assert.deepEqual(U.extractSunoProtectedMedia('https://studio-api.prod.suno.com/api/forbidden'), {
    clipId: '',
    ext: 'm4a',
    isVideo: false,
  });
  assert.equal(U.extractSunoProtectedMedia('https://cdn1.suno.ai/abc.mp3'), null);
  assert.equal(U.extractSunoProtectedMedia('https://example.com/x.m4a'), null);
  assert.equal(U.extractSunoProtectedMedia(''), null);
});

test('SunoAdapter scanDom lists every song card on grid/feed pages', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const clipA = 'aaaaaaaa-1111-2222-3333-444444444444';
  const clipB = 'bbbbbbbb-1111-2222-3333-444444444444';

  const el = (attrs = {}, extra = {}) => ({
    textContent: attrs.text || '',
    currentSrc: attrs.currentSrc || '',
    parentElement: extra.parent || null,
    getAttribute: (k) => attrs[k] || '',
    querySelector: (sel) => {
      const children = extra.children || {};
      if (children[sel]) return children[sel];
      for (const part of String(sel).split(',')) {
        const hit = children[part.trim()];
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll: (sel) => (extra.lists || {})[sel] || [],
  });

  const cover = el({ src: `https://cdn2.suno.ai/image_${clipA}.jpeg?width=360`, alt: 'Gimme that' });
  const author = el({ href: '/@mossy', text: 'mossy' });
  const anchorA = el({ href: `/song/${clipA}`, text: 'Gimme that' });
  const cardA = el({}, { children: { 'img[src*="cdn2.suno.ai/"], img[src*="cdn1.suno.ai/"], img[data-src*="cdn2.suno.ai/"]': cover, 'a[href^="/@"]': author } });
  anchorA.parentElement = cardA;

  const anchorB = el({ href: `/song/${clipB}`, text: 'FIELD TRIP' });
  anchorB.parentElement = el({}, { children: { 'img[src*="cdn2.suno.ai/"], img[src*="cdn1.suno.ai/"], img[data-src*="cdn2.suno.ai/"]': null, 'a[href^="/@"]': null } });

  const profileLink = el({ href: '/@someone' });

  try {
    globalThis.location = { hostname: 'suno.com', href: 'https://suno.com/explore', pathname: '/explore' };
    globalThis.document = {
      title: 'Explore | Suno',
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'a[href*="/song/"]') return [anchorA, anchorB, profileLink];
        return [];
      },
    };

    const items = SunoAdapter.scanDom(() => 0).filter((i) => i.kind === 'audio');
    assert.equal(items.length, 2);
    const first = items.find((i) => i.sunoClipId === clipA);
    assert.equal(first.caption, 'Gimme that');
    assert.equal(first.author, 'mossy');
    assert.equal(first.posterUrl, `https://cdn2.suno.ai/image_${clipA}.jpeg`);
    assert.equal(first.sunoEncrypted, true);
    assert.equal(first.postUrl, `https://suno.com/song/${clipA}`);
    assert.equal(items.find((i) => i.sunoClipId === clipB).caption, 'FIELD TRIP');

    const alreadyKnown = new Map([[`suno:audio:${clipA}`, {}]]);
    const second = SunoAdapter.scanDom(() => 0, alreadyKnown).filter((i) => i.kind === 'audio');
    assert.deepEqual(second.map((i) => i.sunoClipId), [clipB]);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('SunoAdapter scanDom strips "Title by author" card headers', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const clipId = 'cccccccc-1111-2222-3333-444444444444';
  const el2 = (attrs = {}, extra = {}) => ({
    textContent: attrs.text || '',
    currentSrc: '',
    parentElement: extra.parent || null,
    getAttribute: (k) => attrs[k] || '',
    querySelector: (sel) => {
      const children = extra.children || {};
      if (children[sel]) return children[sel];
      for (const part of String(sel).split(',')) {
        const hit = children[part.trim()];
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll: () => [],
  });
  const author = el2({ href: '/@mml0', text: 'mmlo' });
  const anchor = el2({ href: `/song/${clipId}`, text: 'RadioGram by mmlo' });
  const card = el2({}, { children: { 'a[href^="/@"]': author } });
  anchor.parentElement = card;

  try {
    globalThis.location = { hostname: 'suno.com', href: `https://suno.com/song/${clipId}`, pathname: `/song/${clipId}` };
    globalThis.document = {
      title: 'RadioGram by mmlo | Suno',
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === 'a[href*="/song/"]' ? [anchor] : []),
    };
    const items = SunoAdapter.scanDom(() => 0).filter((i) => i.kind === 'audio');
    assert.equal(items.length, 1);
    assert.equal(items[0].caption, 'RadioGram');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('SunoAdapter scanDom falls back to a DRM audio item on protected song pages', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const clipId = 'ca64bb85-1111-2222-3333-444455556666';
  try {
    globalThis.location = { hostname: 'suno.com', href: `https://suno.com/song/${clipId}`, pathname: `/song/${clipId}` };
    globalThis.document = {
      title: 'Protected Song | Suno',
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === 'audio' ? [{ currentSrc: 'blob:https://suno.com/abc', querySelectorAll: () => [] }] : []),
    };

    const items = SunoAdapter.scanDom(() => 0);
    const audio = items.filter((i) => i.kind === 'audio');
    assert.equal(audio.length, 1);
    assert.equal(audio[0].sunoEncrypted, true);
    assert.equal(audio[0].sunoClipId, clipId);
    assert.match(audio[0].url, /d2lwuy8qc234o3\.cloudfront\.net\/1\/clip\//);

    // Already captured from the catalog API: no duplicate fallback item.
    const skipped = SunoAdapter.scanDom(() => 0, new Map([[`suno:audio:${clipId}`, {}]]));
    assert.equal(skipped.filter((i) => i.kind === 'audio').length, 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('page-hook extracts Suno catalog API metadata while ignoring /a/api/mango/rights', async () => {
  const emitted = [];
  let fetchWrapped = false;
  const sunoFeedResp = JSON.stringify({
    clips: [
      {
        id: '11223344-5566-7788-99aa-bbccddeeff00',
        entity_type: 'song_schema',
        title: 'Midnight Groove',
        handle: 'creator',
        display_name: 'Creator',
        audio_url: 'https://cdn1.suno.ai/11223344-5566-7788-99aa-bbccddeeff00.mp3',
        image_large_url: 'https://cdn2.suno.ai/image_large_11223344.jpeg',
        metadata: { duration: 185.4, tags: 'funk, jazz' },
      },
    ],
  });
  const mangoResp = JSON.stringify({ key: 'SECRET_KEY', iv: 'SECRET_IV' });

  const origFetch = async (url) => {
    if (String(url).includes('/mango/rights')) {
      return {
        ok: true,
        url,
        headers: { get: () => 'application/json' },
        clone() { return { text: async () => mangoResp }; },
      };
    }
    return {
      ok: true,
      url,
      headers: { get: () => 'application/json' },
      clone() { return { text: async () => sunoFeedResp }; },
    };
  };

  const sandbox = {
    window: null,
    document: {
      readyState: 'complete',
      dispatchEvent() {},
      addEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    location: { hostname: 'suno.com', href: 'https://suno.com/create?wid=default', pathname: '/create' },
    history: { pushState() {}, replaceState() {} },
    URL,
    CustomEvent: FakeCustomEvent,
    crypto: globalThis.crypto,
    fetch: origFetch,
    XMLHttpRequest: function XMLHttpRequest() {},
    setTimeout() { return 0; },
    clearTimeout() {},
    WeakSet, Set, Map, Object, Array, JSON, String, Number, Boolean, Math,
  };
  sandbox.XMLHttpRequest.prototype = { open() {}, send() {} };
  sandbox.window = sandbox;
  const bridge = attachPageHookTestBridge(sandbox);

  const code = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  vm.runInNewContext(code, sandbox);
  fetchWrapped = sandbox.fetch !== origFetch;
  assert.equal(fetchWrapped, true);

  await sandbox.fetch('https://suno.com/a/api/mango/rights');
  await sandbox.fetch('https://suno.com/a/api/feed/v3');
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(bridge.emitted.length, 1);
  assert.equal(bridge.emitted[0].type, 'SUNO_MEDIA_BATCH');
  assert.equal(bridge.emitted[0].payload[0].title, 'Midnight Groove');
  assert.equal(bridge.emitted[0].payload[0].durationMs, 185400);
});

test('LL-HLS / CMAF / DASH streaming segments and sub-playlists are ignored without blocking real media', () => {
  // Mux LL-HLS .m4s parts & init
  assert.equal(U.isStreamingSegmentUrl('https://chunk-oci-us-ashburn-1-vop1.fastly.mux.com/v1/chunk/4n5lA/8036.0.m4s?skid=default&zone=0'), true);
  assert.equal(U.isIgnoredMediaUrl('https://chunk-oci-us-ashburn-1-vop1.fastly.mux.com/v1/chunk/OmoHm/18446744073709551615.m4s?skid=default'), true);

  // HighWebMedia / Chaturbate chunks & sub-playlists ignored; master playlist and thumbnails preserved
  assert.equal(U.isIgnoredMediaUrl('https://edge12.stream.highwebmedia.com/live-hls/amlst:room/llhls_video_12345.m4s'), true);
  assert.equal(U.isIgnoredMediaUrl('https://edge12.stream.highwebmedia.com/live-hls/amlst:room/llhls_video_12345.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://edge12.stream.highwebmedia.com/live-hls/amlst:room/llhls_audio_12345.m4a'), true);
  assert.equal(U.isIgnoredMediaUrl('https://edge12.stream.highwebmedia.com/live-hls/amlst:room/chunklist_w1234.m3u8'), true);
  assert.equal(U.isIgnoredMediaUrl('https://edge12.stream.highwebmedia.com/live-hls/amlst:room/llhls_main_audio.m3u8'), true);
  assert.equal(U.isIgnoredMediaUrl('https://edge12.stream.highwebmedia.com/live-hls/amlst:room/playlist.m3u8'), false);
  assert.equal(U.isIgnoredMediaUrl('https://roomimg.stream.highwebmedia.com/ri/mia_dynasty.jpg'), false);

  // LL-HLS blocking playlist reloads
  assert.equal(U.isIgnoredMediaUrl('https://manifest.example.com/rendition.m3u8?_HLS_msn=8037&_HLS_part=1'), true);
  assert.equal(U.isSubPlaylistHlsUrl('https://manifest.example.com/rendition.m3u8?_HLS_msn=8037&_HLS_part=1'), true);

  // Generic CMAF / fMP4 / Shaka init & segment filenames
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/stream/init.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/stream/init_audio.m4a'), true);
  assert.equal(U.isIgnoredMediaUrl('https://storage.googleapis.com/shaka-demo-assets/angel-one-hls/v-0360p-0750k-libx264-init.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://storage.googleapis.com/shaka-demo-assets/angel-one-hls/v-0360p-0750k-libx264-s1.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://storage.googleapis.com/shaka-demo-assets/angel-one-hls/a-eng-0128k-aac-2c-s2.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/live/seg-12.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/live/chunk_8036.m4a'), true);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/live/part_8036_0.mp4'), true);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/live/llhls_audio_123.m4a'), true);

  // Real standalone videos, audios, images, and master playlists remain untouched
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/clip.mp4'), false);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/my_song.m4a'), false);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/media_1234.mp4'), false);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/initial_demo.mp4'), false);
  assert.equal(U.isIgnoredMediaUrl('https://cdn.example.com/photo.jpg'), false);
  assert.equal(U.isIgnoredMediaUrl('https://stream.mux.com/v69RSHh.m3u8'), false);
});

test('getStreamSegmentTemplate, HLS master/sub helpers, and mergeMediaItems preserve master HLS & live flag', () => {
  assert.equal(
    U.getStreamSegmentTemplate('https://cdn.example.com/live/8036.0.mp4?sig=abc'),
    'https://cdn.example.com/live/#.#.mp4'
  );
  assert.equal(
    U.getStreamSegmentTemplate('https://cdn.example.com/live/v-0360p-s12.mp4'),
    'https://cdn.example.com/live/v-#p-s#.mp4'
  );
  assert.equal(U.getStreamSegmentTemplate('https://cdn.example.com/live/video.mp4'), '');

  const master = 'https://cdn.example.com/live/playlist.m3u8';
  const sub = 'https://cdn.example.com/live/chunklist_w123.m3u8';
  assert.equal(U.isMasterHlsUrl(master), true);
  assert.equal(U.isSubPlaylistHlsUrl(master), false);
  assert.equal(U.isMasterHlsUrl(sub), false);
  assert.equal(U.isSubPlaylistHlsUrl(sub), true);

  const merged = U.mergeMediaItems(
    { id: 'v1', kind: 'video', url: sub, hlsUrl: sub, isLiveStream: false },
    { id: 'v1', kind: 'video', url: master, hlsUrl: master, isLiveStream: true }
  );
  assert.equal(merged.hlsUrl, master);
  assert.equal(merged.isLiveStream, true);
});

test('GenericAdapter Pass 6 filters repeated XHR .mp4 segments while keeping direct video and master .m3u8', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;

  globalThis.location = { href: 'https://live.example.com/watch', hostname: 'live.example.com' };
  globalThis.document = {
    title: 'Live Test',
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.performance = {
    getEntriesByType: (type) => {
      if (type !== 'resource') return [];
      return [
        { name: 'https://cdn-hls.example.com/stream/master.m3u8', initiatorType: 'xmlhttprequest' },
        { name: 'https://cdn-hls.example.com/stream/block_101.mp4', initiatorType: 'xmlhttprequest' },
        { name: 'https://cdn-hls.example.com/stream/block_102.mp4', initiatorType: 'xmlhttprequest' },
        { name: 'https://cdn-other.example.com/feed/item_1.mp4', initiatorType: 'fetch' },
        { name: 'https://cdn-other.example.com/feed/item_2.mp4', initiatorType: 'fetch' },
        { name: 'https://direct.example.com/trailer.mp4', initiatorType: 'video' },
      ];
    },
  };

  try {
    let seq = 0;
    const items = GenericAdapter.scanDom(() => seq++);
    const urls = items.map((it) => it.url);
    assert.ok(urls.includes('https://cdn-hls.example.com/stream/master.m3u8'));
    assert.ok(urls.includes('https://direct.example.com/trailer.mp4'));
    assert.ok(!urls.some((u) => u.includes('block_101.mp4') || u.includes('block_102.mp4')));
    assert.ok(!urls.some((u) => u.includes('item_1.mp4') || u.includes('item_2.mp4')));
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('parseMediaPlaylist extracts live metadata and createBrowserLiveRecorder records TS streams in disk and blob modes', async () => {
  const fmp4Pl = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:1
#EXT-X-MAP:URI="init.mp4"
#EXTINF:1.0,
seg1.m4s
#EXTINF:1.0,
seg2.m4s
#EXTINF:1.0,
seg3.m4s`;

  const parsed = parseMediaPlaylist(fmp4Pl, 'https://live.example.com/pl/video.m3u8');
  assert.equal(parsed.targetDuration, 1);
  assert.equal(parsed.hasEndlist, false);
  assert.deepEqual(parsed.segmentDurations, [1, 1, 1]);
  assert.equal(parsed.initUri, 'https://live.example.com/pl/init.mp4');

  const liveTsPl = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:1
#EXTINF:1.0,
seg1.ts
#EXTINF:1.0,
seg2.ts
#EXTINF:1.0,
seg3.ts`;

  const encoder = new TextEncoder();
  const makeResp = (body, ok = true, status = 200) => ({
    ok,
    status,
    text: async () => (typeof body === 'string' ? body : ''),
    arrayBuffer: async () => {
      const u8 = body instanceof Uint8Array ? body : encoder.encode(String(body));
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    },
  });

  const makeMockTs = (tagByte) => {
    const pkt = new Uint8Array(188);
    pkt[0] = 0x47;
    pkt[1] = tagByte & 0xff;
    return pkt;
  };

  // 1. Direct writable disk mode (with live edge + incremental poll + stop)
  let pollCount = 0;
  let diskRecorder;
  const writtenChunks = [];
  let closed = false;
  const updates = [];
  const mockFetchDisk = async (url) => {
    if (url.endsWith('master.m3u8')) {
      return makeResp(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nvideo.m3u8\n`);
    }
    if (url.endsWith('video.m3u8')) {
      pollCount++;
      if (pollCount === 1) {
        return makeResp(liveTsPl);
      }
      return makeResp(`${liveTsPl}\n#EXTINF:1.0,\nseg4.ts\n`);
    }
    if (url.endsWith('seg2.ts')) return makeResp(makeMockTs(2));
    if (url.endsWith('seg3.ts')) return makeResp(makeMockTs(3));
    if (url.endsWith('seg4.ts')) {
      setTimeout(() => diskRecorder.stop(), 10);
      return makeResp(makeMockTs(4));
    }
    return makeResp('', false, 404);
  };

  diskRecorder = createBrowserLiveRecorder({
    hlsUrl: 'https://live.example.com/pl/master.m3u8',
    fetchFn: mockFetchDisk,
    openWritable: async (ext) => ({
      filename: `rec.${ext}`,
      writtenPath: `iBaixador/rec.${ext}`,
      writable: {
        write: async (buf) => writtenChunks.push(new Uint8Array(buf)),
        close: async () => { closed = true; },
        abort: async () => {},
      },
    }),
    onUpdate: (u) => updates.push(u),
  });

  const diskRes = await diskRecorder.start();
  assert.equal(diskRes.ok, true);
  assert.equal(diskRes.directDisk, true);
  assert.equal(diskRes.ext, 'ts');
  assert.equal(closed, true);
  assert.equal(diskRes.blob, null);
  assert.equal(diskRes.segmentsCount, 3); // seg2, seg3 (live edge), seg4
  assert.equal(diskRes.bytesWritten, 188 * 3);
  assert.equal(diskRes.durationSec, 3);
  assert.equal(writtenChunks.length, 3);
  assert.ok(updates.length >= 3);

  // 2. Buffered Blob mode (VOD playlist with ENDLIST)
  const vodPl = `${liveTsPl}\n#EXT-X-ENDLIST\n`;
  const mockFetchBlob = async (url) => {
    if (url.endsWith('vod.m3u8')) return makeResp(vodPl);
    if (url.endsWith('seg1.ts')) return makeResp(makeMockTs(1));
    if (url.endsWith('seg2.ts')) return makeResp(makeMockTs(2));
    if (url.endsWith('seg3.ts')) return makeResp(makeMockTs(3));
    return makeResp('', false, 404);
  };
  const blobRecorder = createBrowserLiveRecorder({
    hlsUrl: 'https://live.example.com/pl/vod.m3u8',
    fetchFn: mockFetchBlob,
  });
  const blobRes = await blobRecorder.start();
  assert.equal(blobRes.ok, true);
  assert.equal(blobRes.directDisk, false);
  assert.equal(blobRes.ext, 'ts');
  assert.equal(blobRes.segmentsCount, 3);
  assert.ok(blobRes.blob instanceof Blob);
  assert.equal(blobRes.blob.size, 188 * 3);
});

test('isAudioOnlyHlsUrl, cleanHlsPlaylistUrl, and mergeMediaItems prevent audio-only or _HLS_* regressions', () => {
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/chunklist_w1_ao.m3u8'), true);
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/chunklist_w1_ao_sfm4s.m3u8'), true);
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/llhls_w1_audio.m3u8'), true);
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/index-a1.m3u8'), true);
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/tracks-a1/mono.m3u8'), true);
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/mp4a/index.m3u8'), true);
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/playlist.m3u8'), false);
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/chunklist_w1_b2500000_t64MTA4MHA=_sfm4s.m3u8'), false);
  assert.equal(U.isAudioOnlyHlsUrl('https://edge.example.com/live/llhls_w1_video.m3u8'), false);

  const dirty = 'https://edge.example.com/live/playlist.m3u8?token=abc123&_HLS_msn=42&_HLS_part=1&_HLS_skip=YES';
  assert.equal(
    U.cleanHlsPlaylistUrl(dirty),
    'https://edge.example.com/live/playlist.m3u8?token=abc123'
  );
  assert.equal(
    U.cleanHlsPlaylistUrl('https://edge.example.com/video.mp4?_HLS_msn=1'),
    'https://edge.example.com/video.mp4?_HLS_msn=1'
  );

  assert.equal(U.isSubPlaylistHlsUrl('https://edge.example.com/live/chunklist_w1_ao_sfm4s.m3u8'), true);
  assert.equal(U.isSubPlaylistHlsUrl('https://edge.example.com/live/chunklist_w1_b2500000_sfm4s.m3u8'), true);
  assert.equal(U.isSubPlaylistHlsUrl('https://edge.example.com/live/tracks-v1/index.m3u8'), true);
  assert.equal(U.isMasterHlsUrl('https://edge.example.com/live/playlist.m3u8?token=xyz'), true);
  assert.equal(U.isMasterHlsUrl('https://edge.example.com/live/chunklist_w1_ao.m3u8'), false);
  assert.equal(U.isMasterHlsUrl('https://edge.example.com/live/chunklist_w1_b2500000_sfm4s.m3u8'), false);
  assert.equal(U.isMasterHlsUrl(dirty), false);

  const mergedFromAudio = U.mergeMediaItems(
    {
      id: 'live:1',
      kind: 'video',
      url: 'https://site.example.com/room',
      hlsUrl: 'https://edge.example.com/live/chunklist_w1_ao_sfm4s.m3u8?_HLS_msn=10',
      isLiveStream: true,
    },
    {
      id: 'live:1',
      kind: 'video',
      url: 'https://site.example.com/room',
      hlsUrl: 'https://edge.example.com/live/playlist.m3u8?token=keep&_HLS_part=2',
      isLiveStream: true,
    }
  );
  assert.equal(mergedFromAudio.hlsUrl, 'https://edge.example.com/live/playlist.m3u8?token=keep');

  const mergedNoDowngrade = U.mergeMediaItems(
    {
      id: 'live:2',
      kind: 'video',
      url: 'https://site.example.com/room',
      hlsUrl: 'https://edge.example.com/live/playlist.m3u8?token=keep',
      isLiveStream: true,
    },
    {
      id: 'live:2',
      kind: 'video',
      url: 'https://site.example.com/room',
      hlsUrl: 'https://edge.example.com/live/chunklist_w1_ao.m3u8',
      isLiveStream: true,
    }
  );
  assert.equal(mergedNoDowngrade.hlsUrl, 'https://edge.example.com/live/playlist.m3u8?token=keep');
});

test('GenericAdapter Pass 6 skips audio-only .m3u8 and cleans _HLS_* params on master playlists', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;

  globalThis.location = { href: 'https://live.example.com/watch', hostname: 'live.example.com' };
  globalThis.document = {
    title: 'Live Audio Skip',
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.performance = {
    getEntriesByType: (type) => {
      if (type !== 'resource') return [];
      return [
        { name: 'https://cdn-hls.example.com/stream/llhls_w1_audio.m3u8', initiatorType: 'xmlhttprequest' },
        { name: 'https://cdn-hls.example.com/stream/chunklist_w1_ao_sfm4s.m3u8', initiatorType: 'xmlhttprequest' },
        { name: 'https://cdn-hls.example.com/stream/playlist.m3u8?sig=1&_HLS_msn=5&_HLS_part=1', initiatorType: 'xmlhttprequest' },
      ];
    },
  };

  try {
    let seq = 0;
    const items = GenericAdapter.scanDom(() => seq++);
    const hlsUrls = items.map((it) => it.hlsUrl).filter(Boolean);
    assert.deepEqual(hlsUrls, ['https://cdn-hls.example.com/stream/playlist.m3u8?sig=1']);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('createBrowserLiveRecorder upgrades chunklist sub-playlist to sibling playlist.m3u8 and falls back on 404', async () => {
  const encoder = new TextEncoder();
  const makeResp = (body, ok = true, status = 200) => ({
    ok,
    status,
    text: async () => (typeof body === 'string' ? body : ''),
    arrayBuffer: async () => {
      const u8 = body instanceof Uint8Array ? body : encoder.encode(String(body));
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    },
  });

  const masterPl = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2000000
video_hi.m3u8
`;
  const mediaPl = `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXTINF:1.0,
seg1.ts
#EXT-X-ENDLIST
`;

  const tsPkt1 = new Uint8Array(188);
  tsPkt1[0] = 0x47;
  tsPkt1[1] = 0x01;
  const tsPkt2 = new Uint8Array(188);
  tsPkt2[0] = 0x47;
  tsPkt2[1] = 0x02;

  // Case 1: sibling playlist.m3u8 exists and upgrades sub-playlist
  const requested1 = [];
  const rec1 = createBrowserLiveRecorder({
    hlsUrl: 'https://live.example.com/room/chunklist_w1_b500.m3u8',
    fetchFn: async (url) => {
      requested1.push(url);
      if (url.endsWith('/playlist.m3u8')) return makeResp(masterPl);
      if (url.endsWith('/video_hi.m3u8')) return makeResp(mediaPl);
      if (url.endsWith('/seg1.ts')) return makeResp(tsPkt1);
      return makeResp('', false, 404);
    },
  });
  const res1 = await rec1.start();
  assert.equal(res1.ok, true);
  assert.ok(requested1.includes('https://live.example.com/room/playlist.m3u8'));
  assert.ok(requested1.includes('https://live.example.com/room/video_hi.m3u8'));
  assert.equal(res1.segmentsCount, 1);

  // Case 2: sibling playlist.m3u8 returns 404 -> falls back cleanly to original sub-playlist
  const requested2 = [];
  const rec2 = createBrowserLiveRecorder({
    hlsUrl: 'https://live.example.com/room/chunklist_w1_b500.m3u8',
    fetchFn: async (url) => {
      requested2.push(url);
      if (url.endsWith('/playlist.m3u8')) return makeResp('', false, 404);
      if (url.endsWith('/chunklist_w1_b500.m3u8')) return makeResp(mediaPl);
      if (url.endsWith('/seg1.ts')) return makeResp(tsPkt2);
      return makeResp('', false, 404);
    },
  });
  const res2 = await rec2.start();
  assert.equal(res2.ok, true);
  assert.ok(requested2.includes('https://live.example.com/room/playlist.m3u8'));
  assert.ok(requested2.includes('https://live.example.com/room/chunklist_w1_b500.m3u8'));
  assert.equal(res2.segmentsCount, 1);
});

test('uint8ToBase64 and base64ToArrayBuffer round-trip binary bytes accurately', () => {
  const input = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x47, 0x1a]);
  const b64 = uint8ToBase64(input);
  const out = new Uint8Array(base64ToArrayBuffer(b64));
  assert.deepEqual(Array.from(out), Array.from(input));
  assert.equal(base64ToArrayBuffer('').byteLength, 0);
});

test('createTabFallbackFetch flips sticky to tab proxy on HTTP 403 and falls back when tabGone', async () => {
  const directCalls = [];
  const tabCalls = [];
  const segBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  let tabIsGone = false;

  const fetchFn = createTabFallbackFetch({
    fetchDirect: async (url) => {
      directCalls.push(url);
      if (url.includes('ok-direct.m3u8')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          url,
          text: async () => '#EXTM3U\n',
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return {
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        url,
        text: async () => '',
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    },
    sendTabFetch: async (req) => {
      tabCalls.push(req);
      if (tabIsGone) return { ok: false, status: 0, tabGone: true, error: 'tab closed' };
      if (req.responseType === 'arraybuffer') {
        return { ok: true, status: 206, url: req.url, base64: uint8ToBase64(segBytes) };
      }
      return { ok: true, status: 200, url: req.url, text: '#EXTM3U\n#EXTINF:1,\nseg1.mp4\n' };
    },
  });

  // 1. Direct 200 stays direct
  const r1 = await fetchFn('https://cdn.example.com/ok-direct.m3u8');
  assert.equal(r1.status, 200);
  assert.equal(fetchFn.isUsingTabProxy(), false);
  assert.equal(tabCalls.length, 0);

  // 2. Direct 403 flips sticky to tab proxy and succeeds transparently
  const r2 = await fetchFn('https://cdn.example.com/live/playlist.m3u8');
  assert.equal(r2.ok, true);
  assert.equal(await r2.text(), '#EXTM3U\n#EXTINF:1,\nseg1.mp4\n');
  assert.equal(fetchFn.isUsingTabProxy(), true);
  assert.equal(tabCalls[0].responseType, 'text');

  // 3. Subsequent binary request with Range skips direct fetch entirely
  const directCountBefore = directCalls.length;
  const r3 = await fetchFn('https://cdn.example.com/live/seg1.mp4', {
    headers: { Range: 'bytes=10-13' },
  });
  assert.equal(directCalls.length, directCountBefore);
  assert.equal(tabCalls[1].responseType, 'arraybuffer');
  assert.equal(tabCalls[1].range, 'bytes=10-13');
  assert.deepEqual(Array.from(new Uint8Array(await r3.arrayBuffer())), Array.from(segBytes));

  // 4. tabGone resets sticky preferTab and falls back to direct fetch
  tabIsGone = true;
  const r4 = await fetchFn('https://cdn.example.com/ok-direct.m3u8');
  assert.equal(r4.status, 200);
  assert.equal(fetchFn.isUsingTabProxy(), false);
});

test('createTabProxyHlsLoaderClass recovers from HTTP 403 via tab proxy with valid hls.js stats and Range forwarding', async () => {
  class MockBaseLoader {
    constructor(config) {
      this.config = config;
      this.stats = {
        aborted: false,
        loaded: 0,
        retry: 0,
        total: 0,
        chunkCount: 0,
        bwEstimate: 0,
        loading: { start: 0, first: 0, end: 0 },
        parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 },
      };
    }
  }

  const directUrls = [];
  const tabReqs = [];
  const fragBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  const proxyState = { useTabProxy: false };

  const LoaderCls = createTabProxyHlsLoaderClass({
    BaseLoader: MockBaseLoader,
    tabId: 7,
    proxyState,
    ensureHostReferer: async () => {},
    fetchDirect: async (url) => {
      directUrls.push(url);
      return {
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        url,
        text: async () => '',
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    },
    sendTabFetch: async (req) => {
      tabReqs.push(req);
      if (req.responseType === 'arraybuffer') {
        return { ok: true, status: 206, url: req.url, base64: uint8ToBase64(fragBytes) };
      }
      return { ok: true, status: 200, url: req.url, text: '#EXTM3U\n#EXT-X-VERSION:7\n' };
    },
  });

  // 1. Manifest load hits 403 directly -> seamlessly recovers via tab proxy without calling onError
  const loader1 = new LoaderCls({});
  const res1 = await new Promise((resolve, reject) => {
    loader1.load(
      { url: 'https://edge.example.com/live/playlist.m3u8', responseType: 'text', headers: {} },
      { loadPolicy: { maxLoadTimeMs: 5000 } },
      {
        onSuccess: (response, stats) => resolve({ response, stats }),
        onError: (err) => reject(new Error(`Unexpected onError: ${err.code} ${err.text}`)),
        onTimeout: () => reject(new Error('Unexpected timeout')),
      }
    );
  });
  assert.equal(proxyState.useTabProxy, true);
  assert.equal(directUrls.length, 1);
  assert.equal(tabReqs.length, 1);
  assert.equal(res1.response.code, 200);
  assert.equal(res1.response.data, '#EXTM3U\n#EXT-X-VERSION:7\n');
  assert.equal(res1.stats.loaded, res1.response.data.length);
  assert.equal(res1.stats.total, res1.response.data.length);
  assert.ok(res1.stats.loading.first >= res1.stats.loading.start);
  assert.ok(res1.stats.loading.end >= res1.stats.loading.first);
  assert.ok(res1.stats.bwEstimate > 0);

  // 2. Fragment load skips direct fetch (sticky) and forwards Range header
  const loader2 = new LoaderCls({});
  const res2 = await new Promise((resolve, reject) => {
    loader2.load(
      {
        url: 'https://edge.example.com/live/seg1.mp4',
        responseType: 'arraybuffer',
        headers: {},
        rangeStart: 100,
        rangeEnd: 108,
      },
      { loadPolicy: { maxLoadTimeMs: 5000 } },
      {
        onSuccess: (response, stats) => resolve({ response, stats }),
        onError: (err) => reject(new Error(`Unexpected onError: ${err.code} ${err.text}`)),
        onTimeout: () => reject(new Error('Unexpected timeout')),
      }
    );
  });
  assert.equal(directUrls.length, 1);
  assert.equal(tabReqs[1].range, 'bytes=100-107');
  assert.equal(tabReqs[1].responseType, 'arraybuffer');
  assert.deepEqual(Array.from(new Uint8Array(res2.response.data)), Array.from(fragBytes));
  assert.equal(res2.stats.loaded, fragBytes.byteLength);
  assert.equal(res2.stats.total, fragBytes.byteLength);
});

test('classifyMediaPlaylistText detects master, video, and audio playlists even with opaque URLs', () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nr1.m3u8\n';
  assert.equal(classifyMediaPlaylistText('https://edge.example.com/a.m3u8', master), 'master');

  const videoPl = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init_v.mp4"',
    '#EXT-X-PART:DURATION=0.5,URI="p1.mp4"',
    '#EXTINF:1.0,',
    's1.mp4',
  ].join('\n');
  assert.equal(classifyMediaPlaylistText('https://edge.example.com/r1.m3u8', videoPl), 'video');

  const audioPl = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init_a.m4a"',
    '#EXT-X-PART:DURATION=0.5,URI="p1.m4a"',
    '#EXTINF:1.0,',
    's1.m4a',
  ].join('\n');
  assert.equal(classifyMediaPlaylistText('https://edge.example.com/r2.m3u8', audioPl), 'audio');

  assert.equal(classifyMediaPlaylistText('https://edge.example.com/tracks-a1/mono.m3u8', '#EXTM3U\n#EXTINF:1,\nseg1\n'), 'audio');
  assert.equal(classifyMediaPlaylistText('https://edge.example.com/tracks-v1/mono.m3u8', '#EXTM3U\n#EXTINF:1,\nseg1\n'), 'video');
});

test('resolveLiveStreamFromSubPlaylists synthesizes valid master playlist and TabProxyHlsLoader serves virtualManifests', async () => {
  const vUrl = 'https://edge.example.com/room/llhls_vid.m3u8';
  const aUrl = 'https://edge.example.com/room/llhls_aud.m3u8';
  const vText = '#EXTM3U\n#EXT-X-MAP:URI="iv.mp4"\n#EXTINF:1,\nsv1.mp4\n';
  const aText = '#EXTM3U\n#EXT-X-MAP:URI="ia.m4a"\n#EXTINF:1,\nsa1.m4a\n';

  const resolved = await resolveLiveStreamFromSubPlaylists(
    [{ url: aUrl, isAudio: true }, { url: vUrl, isAudio: false }],
    async (url) => {
      if (url === vUrl) return { ok: true, status: 200, url, text: async () => vText };
      if (url === aUrl) return { ok: true, status: 200, url, text: async () => aText };
      return { ok: false, status: 404, url, text: async () => '' };
    }
  );
  assert.equal(resolved.mode, 'synthetic-master');
  assert.equal(resolved.videoUrl, vUrl);
  assert.equal(resolved.audioUrl, aUrl);

  const parsed = parseMasterPlaylist(resolved.masterText, 'https://ibx-live-master.local/master.m3u8');
  assert.equal(parsed.streams.length, 1);
  assert.equal(parsed.streams[0].url, vUrl);
  assert.equal(parsed.audioTracks.length, 1);
  assert.equal(parsed.audioTracks[0].url, aUrl);

  const synthetic = buildSyntheticMasterPlaylist(vUrl, aUrl);
  assert.equal(synthetic, resolved.masterText);

  class MockBaseLoader {
    constructor(config) {
      this.config = config;
      this.stats = {
        aborted: false,
        loaded: 0,
        retry: 0,
        total: 0,
        chunkCount: 0,
        bwEstimate: 0,
        loading: { start: 0, first: 0, end: 0 },
        parsing: { start: 0, end: 0 },
        buffering: { start: 0, first: 0, end: 0 },
      };
    }
  }

  const virtualUrl = 'https://ibx-live-master.local/master.m3u8';
  const virtualManifests = new Map([[virtualUrl, resolved.masterText]]);
  let networkCalls = 0;
  const LoaderCls = createTabProxyHlsLoaderClass({
    BaseLoader: MockBaseLoader,
    tabId: 1,
    proxyState: { useTabProxy: false, virtualManifests },
    fetchDirect: async () => {
      networkCalls++;
      throw new Error('should not hit network for virtual manifest');
    },
    sendTabFetch: async () => {
      networkCalls++;
      throw new Error('should not hit tab proxy for virtual manifest');
    },
  });

  const loader = new LoaderCls({});
  const result = await new Promise((resolve, reject) => {
    loader.load(
      { url: virtualUrl, responseType: 'text', headers: {} },
      { loadPolicy: { maxLoadTimeMs: 5000 } },
      {
        onSuccess: (response, stats) => resolve({ response, stats }),
        onError: (err) => reject(new Error(`Unexpected error: ${err.code} ${err.text}`)),
      }
    );
  });
  assert.equal(networkCalls, 0);
  assert.equal(result.response.code, 200);
  assert.equal(result.response.data, resolved.masterText);
});

test('createBrowserLiveRecorder recovers via getLiveSubPlaylists on 403 and does not probe playlist.m3u8 for bare llhls.m3u8', async () => {
  const encoder = new TextEncoder();
  const makeResp = (body, ok = true, status = 200) => ({
    ok,
    status,
    url: '',
    text: async () => (typeof body === 'string' ? body : ''),
    arrayBuffer: async () => {
      const u8 = body instanceof Uint8Array ? body : encoder.encode(String(body));
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    },
  });

  const requested = [];
  const masterTokenUrl = 'https://edge.example.com/v1/edge/streams/room1/llhls.m3u8?token=expired-jwe';
  const vidSubUrl = 'https://edge.example.com/v1/edge/streams/room1/chunklist_v.m3u8';
  const audSubUrl = 'https://edge.example.com/v1/edge/streams/room1/chunklist_a.m3u8';

  const rec = createBrowserLiveRecorder({
    hlsUrl: masterTokenUrl,
    getLiveSubPlaylists: async () => [
      { url: vidSubUrl, isAudio: false },
      { url: audSubUrl, isAudio: true },
    ],
    fetchFn: async (url) => {
      requested.push(url);
      if (url === masterTokenUrl) return makeResp('', false, 403);
      if (url.endsWith('/playlist.m3u8')) {
        throw new Error(`Must not probe tokenless sibling playlist.m3u8 for bare llhls.m3u8 (got ${url})`);
      }
      if (url === vidSubUrl) {
        return makeResp('#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nseg1.ts\n#EXT-X-ENDLIST\n');
      }
      if (url === audSubUrl) {
        return makeResp('#EXTM3U\n#EXT-X-MAP:URI="init_a.m4a"\n#EXTINF:1.0,\na1.m4a\n#EXT-X-ENDLIST\n');
      }
      if (url.endsWith('/seg1.ts')) {
        const ts = new Uint8Array(188);
        ts[0] = 0x47;
        return makeResp(ts);
      }
      return makeResp('', false, 404);
    },
  });

  const res = await rec.start();
  assert.equal(res.ok, true);
  assert.equal(res.segmentsCount, 1);
  assert.equal(res.hasSeparateAudio, true);
  assert.ok(!requested.some((u) => u.endsWith('/playlist.m3u8')));
  assert.ok(requested.includes(vidSubUrl));
  assert.ok(requested.includes(audSubUrl));
});

test('YouTube live hlsManifestUrl extraction, googlevideo HLS classification, and direct-fetch reset on failover', async () => {
  // 1. YouTubeAdapter maps hlsManifestUrl and isLive onto video item
  let seq = 0;
  const ytLiveUrl = 'https://manifest.googlevideo.com/api/manifest/hls_variant/expire/999/file/index.m3u8';
  const items = YTAdapter.buildItemsFromPlayerData(
    {
      videoId: 'v8nObp3_0O8',
      isPrimaryVideo: true,
      title: 'Live Test',
      author: 'Canal',
      durationMs: 0,
      thumbnails: [{ url: 'https://i.ytimg.com/vi/v8nObp3_0O8/hqdefault.jpg', width: 480, height: 360 }],
      availableHeights: [1080, 720],
      maxWidth: 1920,
      maxHeight: 1080,
      hlsManifestUrl: ytLiveUrl,
      isLive: true,
      source: 'fetch-player',
    },
    () => seq++
  );
  const video = items.find((i) => i.kind === 'video');
  assert.equal(video.hlsUrl, '');
  assert.equal(video.isLiveStream, true);

  // 2. googlevideo hls_playlist & audio itags are classified accurately
  const ytAudPl = 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/140/file/index.m3u8';
  const ytVidPl = 'https://manifest.googlevideo.com/api/manifest/hls_playlist/itag/95/file/index.m3u8';
  assert.equal(U.isAudioOnlyHlsUrl(ytAudPl), true);
  assert.equal(U.isAudioOnlyHlsUrl(ytVidPl), false);
  assert.equal(U.isSubPlaylistHlsUrl(ytVidPl), true);
  assert.equal(U.isMasterHlsUrl(ytLiveUrl), true);

  // 3. createBrowserLiveRecorder resets preferTab back to false after 403 master failover
  const encoder = new TextEncoder();
  const makeResp = (body, ok = true, status = 200) => ({
    ok,
    status,
    url: '',
    text: async () => (typeof body === 'string' ? body : ''),
    arrayBuffer: async () => {
      const u8 = body instanceof Uint8Array ? body : encoder.encode(String(body));
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    },
  });
  let directSegCalls = 0;
  let tabSegCalls = 0;
  const masterUrl = 'https://edge.example.com/room/llhls.m3u8?token=one-time';
  const subUrl = 'https://edge.example.com/room/chunklist_v.m3u8';
  const mockTs188 = new Uint8Array(188);
  mockTs188[0] = 0x47;
  const fetchWithProxy = createTabFallbackFetch({
    fetchDirect: async (url) => {
      if (url === masterUrl) return makeResp('', false, 403);
      if (url.endsWith('/seg1.ts')) {
        directSegCalls++;
        return makeResp(mockTs188);
      }
      return makeResp('#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nseg1.ts\n#EXT-X-ENDLIST\n');
    },
    sendTabFetch: async (req) => {
      if (req.url === masterUrl) {
        return { ok: false, status: 403, url: req.url, error: 'Forbidden' };
      }
      if (req.url.endsWith('/seg1.ts')) {
        tabSegCalls++;
        return { ok: true, status: 200, url: req.url, base64: uint8ToBase64(mockTs188) };
      }
      return {
        ok: true,
        status: 200,
        url: req.url,
        text: '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nseg1.ts\n#EXT-X-ENDLIST\n',
      };
    },
  });
  const rec = createBrowserLiveRecorder({
    hlsUrl: masterUrl,
    fetchFn: fetchWithProxy,
    getLiveSubPlaylists: async () => [{ url: subUrl, isAudio: false }],
  });
  const res2 = await rec.start();
  assert.equal(res2.ok, true);
  assert.equal(directSegCalls, 1, 'Expected segment fetch to go direct after failover reset');
  assert.equal(tabSegCalls, 0, 'Expected zero tab-proxy IPC calls for open segments');
});

test('tab-fetch and TabProxyHlsLoader block loopback/private URLs by default to prevent SSRF', async () => {
  assert.equal(isLocalLoopbackUrl('http://127.0.0.1:8080/hls/abc/master.m3u8'), true);
  assert.equal(isLocalLoopbackUrl('http://localhost:8080/hls/abc/video.m3u8'), true);
  assert.equal(isLocalLoopbackUrl('http://[::1]:8080/hls/abc/video.m3u8'), true);
  assert.equal(isLocalLoopbackUrl('https://edge8.live.mmcdn.com/playlist.m3u8'), false);

  let directCalls = 0;
  let tabCalls = 0;
  let refererCalls = 0;
  const loopbackUrl = 'http://127.0.0.1:8080/hls/tok/video.m3u8';
  const localhostUrl = 'http://localhost:8080/hls/tok/audio.m3u8';

  const wrapped = createTabFallbackFetch({
    initialPreferTab: true,
    fetchDirect: async () => {
      directCalls++;
      return { ok: true, status: 200, statusText: 'OK', url: loopbackUrl, text: async () => '' };
    },
    sendTabFetch: async () => {
      tabCalls++;
      return { ok: true, status: 200, url: '', text: '#EXTM3U' };
    },
  });

  await assert.rejects(() => wrapped(loopbackUrl, { responseType: 'text' }), /bloqueado|privado|segurança/i);
  await assert.rejects(() => wrapped(localhostUrl, { responseType: 'text' }), /bloqueado|privado|segurança/i);
  assert.equal(directCalls, 0, 'createTabFallbackFetch must block loopback URLs before fetchDirect');
  assert.equal(tabCalls, 0, 'createTabFallbackFetch must never call sendTabFetch for loopback URLs');

  class DummyBaseLoader {
    constructor(config) {
      this.config = config;
      this.stats = { loading: { start: 0, first: 0, end: 0 }, loaded: 0, total: 0, aborted: false };
    }
  }
  const LoaderCls = createTabProxyHlsLoaderClass({
    BaseLoader: DummyBaseLoader,
    tabId: 42,
    proxyState: { useTabProxy: true, virtualManifests: new Map() },
    ensureHostReferer: async () => {
      refererCalls++;
    },
    sendTabFetch: async () => {
      tabCalls++;
      return { ok: true, status: 200, url: '', text: '#EXTM3U' };
    },
    fetchDirect: async () => {
      directCalls++;
      return { ok: true, status: 200, statusText: 'OK', url: loopbackUrl, text: async () => '' };
    },
  });

  const loadOnce = (url) =>
    new Promise((resolve) => {
      const loader = new LoaderCls({});
      loader.load(
        { url, responseType: 'text' },
        { loadPolicy: { maxLoadTimeMs: 5000 } },
        {
          onSuccess: (res) => resolve({ ok: true, res }),
          onError: (err) => resolve({ ok: false, err }),
          onTimeout: () => resolve({ ok: false, timeout: true }),
        }
      );
    });

  const l1 = await loadOnce(loopbackUrl);
  assert.equal(l1.ok, false);
  assert.equal(l1.err.code, 0);
  const l2 = await loadOnce(localhostUrl);
  assert.equal(l2.ok, false);
  assert.equal(l2.err.code, 0);
  assert.equal(directCalls, 0, 'TabProxyHlsLoader must block loopback URLs before fetchDirect');
  assert.equal(tabCalls, 0, 'TabProxyHlsLoader must never call sendTabFetch for loopback URLs');
  assert.equal(refererCalls, 0, 'TabProxyHlsLoader must skip ensureHostReferer for loopback URLs');
});

test('sanitizeSegment respects maxLen and truncates at word boundaries', () => {
  const raw = 'Clube 459 | 21 Dias de Princípios com Pablo Marçal AO VIVO | 26/12 às 4h59';
  const trimmed = U.sanitizeSegment(raw, 56);
  assert.ok(trimmed.length <= 56, `Expected length <= 56, got ${trimmed.length}: ${trimmed}`);
  assert.equal(trimmed, 'Clube_459_21_Dias_de_Princípios_com_Pablo_Marçal_AO_VIVO');
  assert.equal(trimmed.endsWith('_à'), false);

  const singleLong = 'a'.repeat(80);
  assert.equal(U.sanitizeSegment(singleLong, 56), 'a'.repeat(56));
  assert.equal(U.sanitizeSegment('hello world', 20), 'hello_world');
});

test('XVideosAdapter watch page extracts direct setVideoUrlHigh/Low/HLS streams', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  try {
    globalThis.location = {
      hostname: 'www.xvideos.com',
      href: 'https://www.xvideos.com/video.abc12345/sample',
      pathname: '/video.abc12345/sample',
    };
    const inlineScript = {
      textContent: `
        html5player.setVideoUrlHigh('https://cdn.xvideos-cdn.com/high.mp4');
        html5player.setVideoUrlLow('https://cdn.xvideos-cdn.com/low.mp4');
        html5player.setVideoHLS('https://hls.xvideos-cdn.com/master.m3u8');
      `,
    };
    globalThis.document = {
      title: 'Sample Video - XVIDEOS.COM',
      querySelector(sel) {
        if (sel === 'meta[property="og:title"]') return { getAttribute: () => 'Sample Video' };
        if (sel === 'meta[property="og:image"]') return { getAttribute: () => 'https://img.xvideos-cdn.com/thumb.jpg' };
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'script:not([src])') return [inlineScript];
        return [];
      },
    };
    let seq = 0;
    const items = XVAdapter.scanDom(() => seq++);
    const video = items.find((i) => i.kind === 'video');
    assert.ok(video);
    assert.equal(video.engine, 'mse');
    assert.equal(video.url, 'https://cdn.xvideos-cdn.com/high.mp4');
    assert.equal(video.hlsUrl, 'https://hls.xvideos-cdn.com/master.m3u8');
    assert.equal(video.variants.length, 2);
    assert.equal(video.variants[0].label, '480p MP4');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('page-hook MSE hook survives revokeObjectURL, captures init segments, and streams chunks on demand', () => {
  const emitted = [];
  const docListeners = {};
  const winListeners = {};

  class FakeSourceBuffer {
    constructor(mime) {
      this.mime = mime;
      this.appended = [];
    }
    appendBuffer(buf) {
      this.appended.push(buf);
    }
  }
  class FakeMediaSource {
    constructor() {
      this.sbs = [];
    }
    addSourceBuffer(mime) {
      const sb = new FakeSourceBuffer(mime);
      this.sbs.push(sb);
      return sb;
    }
  }
  let urlCounter = 0;
  function FakeURL(raw) {
    return new URL(raw);
  }
  FakeURL.createObjectURL = () => `blob:https://www.youtube.com/ms-${++urlCounter}`;
  FakeURL.revokeObjectURL = () => {};

  const fakeVideo = {
    readyState: 3,
    paused: false,
    ended: false,
    currentSrc: 'blob:https://www.youtube.com/ms-1',
    src: 'blob:https://www.youtube.com/ms-1',
    videoWidth: 1280,
    videoHeight: 720,
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    play: async () => {},
  };

  const sandbox = {
    console,
    URL: FakeURL,
    MediaSource: FakeMediaSource,
    SourceBuffer: FakeSourceBuffer,
    Uint8Array,
    ArrayBuffer,
    DataView,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Date,
    Math,
    JSON,
    btoa,
    atob,
    crypto: globalThis.crypto,
    setTimeout: () => 0,
    clearTimeout: () => {},
    CustomEvent: FakeCustomEvent,
    location: {
      hostname: 'www.youtube.com',
      href: 'https://www.youtube.com/watch?v=v8nObp3_0O8',
      pathname: '/watch',
      search: '?v=v8nObp3_0O8',
    },
    document: {
      readyState: 'loading',
      addEventListener(type, fn) {
        (docListeners[type] ||= []).push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of docListeners[ev.type] || []) fn(ev);
      },
      querySelector(sel) {
        if (sel === 'video.html5-main-video') return fakeVideo;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'video') return [fakeVideo];
        return [];
      },
      getElementById: () => null,
    },
    window: null,
  };
  sandbox.window = {
    location: sandbox.location,
    document: sandbox.document,
    fetch: async () => ({}),
  };
  const bridge = attachPageHookTestBridge(sandbox.window);
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const code = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  vm.runInNewContext(code, sandbox);

  // Create MediaSource, generate blob URL, immediately revoke it (like YouTube does!)
  const ms = new FakeMediaSource();
  const blobUrl = FakeURL.createObjectURL(ms);
  assert.equal(blobUrl, fakeVideo.currentSrc);
  FakeURL.revokeObjectURL(blobUrl);

  const vSb = ms.addSourceBuffer('video/webm; codecs="vp9"');
  const aSb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');

  // WebM init bytes + first Cluster marker (0x1F 0x43 0xB6 0x75)
  const webmAppend = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x1f, 0x43, 0xb6, 0x75, 0xaa]);
  vSb.appendBuffer(webmAppend);

  // MP4 init bytes (ftyp 8 bytes + moov 8 bytes)
  const mp4Init = new Uint8Array([
    0x00, 0x00, 0x00, 0x08, 0x66, 0x74, 0x79, 0x70,
    0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x76,
  ]);
  aSb.appendBuffer(mp4Init);

  // Trigger START_MSE_CAPTURE
  bridge.sendCmd({ cmd: 'START_MSE_CAPTURE', recordingId: 'mse_t1' });

  const startRes = bridge.emitted.find((e) => e.type === 'MSE_CAPTURE_START_RES');
  assert.ok(startRes, 'Expected MSE_CAPTURE_START_RES');
  assert.equal(startRes.payload.ok, true);
  assert.equal(startRes.payload.videoContainer, 'webm');
  assert.equal(startRes.payload.audioContainer, 'mp4');
  assert.equal(startRes.payload.hasAudio, true);
  assert.equal(new Uint8Array(base64ToArrayBuffer(startRes.payload.videoInitBase64)).byteLength, 6);
  assert.equal(new Uint8Array(base64ToArrayBuffer(startRes.payload.audioInitBase64)).byteLength, 16);

  // Emit live video + audio chunks
  vSb.appendBuffer(new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x11, 0x22, 0x33]));
  aSb.appendBuffer(new Uint8Array([0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x66]));

  const chunks = bridge.emitted.filter((e) => e.type === 'MSE_CAPTURE_CHUNK');
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].payload.track, 'video');
  assert.equal(chunks[1].payload.track, 'audio');

  // Stop capture
  bridge.sendCmd({ cmd: 'STOP_MSE_CAPTURE', recordingId: 'mse_t1' });
  const doneEv = bridge.emitted.find((e) => e.type === 'MSE_CAPTURE_DONE');
  assert.ok(doneEv);
  assert.equal(doneEv.payload.recordingId, 'mse_t1');
});

test('DoppioCDN/Mouflon URL classification, compliance badge filtering, and fast fallback in createBrowserLiveRecorder', async () => {
  // 1. Mouflon manifests & DoppioCDN stream chunks are ignored while live JPEG thumbnails are preserved
  const masterM3u8 = 'https://edge-hls.doppiocdn.media/hls/272571626/master/272571626_auto.m3u8';
  const subM3u8 = 'https://media-hls.doppiocdn.media/b-hls-04/272571626/272571626_720p.m3u8?playlistType=standard&psch=v2&pkey=abc';
  const pingM3u8 = 'https://edge-hls.doppiocdn.media/ping.m3u8';
  const liveChunk = 'https://media-hls.doppiocdn.media/b-hls-04/272571626/272571626_720p_h264_73_xyz_1798328876.mp4';
  const liveThumb = 'https://img.doppiocdn.media/thumbs/1798328670/272571626';

  assert.equal(U.isMouflonHlsUrl(masterM3u8), true);
  assert.equal(U.isMouflonHlsUrl(subM3u8), true);
  assert.equal(U.isMouflonHlsUrl(pingM3u8), false);
  assert.equal(U.isIgnoredMediaUrl(masterM3u8), true);
  assert.equal(U.isIgnoredMediaUrl(subM3u8), true);
  assert.equal(U.isIgnoredMediaUrl(pingM3u8), true);
  assert.equal(U.isIgnoredMediaUrl(liveChunk), true);
  assert.equal(U.isIgnoredMediaUrl(liveThumb), false);

  // 2. Footer compliance logos (ASACP / SafeLabeling) are classified as auxiliary
  assert.equal(U.isAuxiliaryAssetUrl('https://static-proxy.strpst.com/assets/asacp.png'), true);
  assert.equal(U.isAuxiliaryAssetUrl('https://static-proxy.strpst.com/assets/safe-labeling.png'), true);

  // 3. Site registry recognizes live cam sites as known video platforms
  assert.equal(globalThis.IBaixadorSites.isKnownVideoSite('https://stripchat.com/nic_nicole'), true);
  assert.equal(globalThis.IBaixadorSites.isKnownVideoSite('https://chaturbate.com/mia_dynasty/'), true);

  // 4. createBrowserLiveRecorder rejects immediately with requiresTabCapture=true on #EXT-X-MOUFLON
  const mouflonMaster = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-MOUFLON:PSCH:v2:1Dzcc6OjP73LKbtI',
    '#EXT-X-STREAM-INF:BANDWIDTH=2700000',
    'https://media-hls.doppiocdn.media/b-hls-04/272571626/272571626_720p.m3u8',
  ].join('\n');
  const recMouflon = createBrowserLiveRecorder({
    hlsUrl: 'https://edge.example.com/stream/master.m3u8',
    fetchFn: async () => ({ ok: true, status: 200, text: async () => mouflonMaster }),
  });
  await assert.rejects(
    () => recMouflon.start(),
    (err) => Boolean(err && err.requiresTabCapture === true)
  );

  // 5. createBrowserLiveRecorder rejects immediately with requiresTabCapture=true on repeated decoy segment URIs
  const decoyPl = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0',
    'https://media.example.com/media.mp4',
    '#EXTINF:2.0',
    'https://media.example.com/media.mp4',
    '#EXTINF:2.0',
    'https://media.example.com/media.mp4',
  ].join('\n');
  const recDecoy = createBrowserLiveRecorder({
    hlsUrl: 'https://media.example.com/live.m3u8',
    fetchFn: async () => ({ ok: true, status: 200, text: async () => decoyPl }),
  });
  await assert.rejects(
    () => recDecoy.start(),
    (err) => Boolean(err && err.requiresTabCapture === true)
  );
});

test('page-hook MSE preview streams muxed A/V chunks independently of capture and detects embedded audio codec', () => {
  const emitted = [];
  const docListeners = {};
  const winListeners = {};

  class FakeSourceBuffer {
    constructor(mime) {
      this.mime = mime;
    }
    appendBuffer() {}
  }
  class FakeMediaSource {
    addSourceBuffer(mime) {
      return new FakeSourceBuffer(mime);
    }
  }
  function FakeURL(raw) {
    return new URL(raw);
  }
  FakeURL.createObjectURL = () => 'blob:https://stripchat.com/ms-live-1';
  FakeURL.revokeObjectURL = () => {};

  const fakeVideo = {
    readyState: 3,
    paused: false,
    ended: false,
    currentSrc: 'blob:https://stripchat.com/ms-live-1',
    src: 'blob:https://stripchat.com/ms-live-1',
    videoWidth: 1280,
    videoHeight: 720,
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    play: async () => {},
  };

  const sandbox = {
    console,
    URL: FakeURL,
    MediaSource: FakeMediaSource,
    SourceBuffer: FakeSourceBuffer,
    Uint8Array,
    ArrayBuffer,
    DataView,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Date,
    Math,
    JSON,
    btoa,
    atob,
    crypto: globalThis.crypto,
    setTimeout: () => 0,
    clearTimeout: () => {},
    CustomEvent: FakeCustomEvent,
    location: {
      hostname: 'stripchat.com',
      href: 'https://stripchat.com/nic_nicole',
      pathname: '/nic_nicole',
      search: '',
    },
    document: {
      readyState: 'complete',
      addEventListener(type, fn) {
        (docListeners[type] ||= []).push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of docListeners[ev.type] || []) fn(ev);
      },
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === 'video') return [fakeVideo];
        return [];
      },
      getElementById: () => null,
    },
    window: null,
  };
  sandbox.window = {
    location: sandbox.location,
    document: sandbox.document,
    fetch: async () => ({}),
  };
  const bridge = attachPageHookTestBridge(sandbox.window);
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const code = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  vm.runInNewContext(code, sandbox);

  const ms = new FakeMediaSource();
  FakeURL.createObjectURL(ms);
  const muxedSb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d601f,mp4a.40.2"');
  const mp4Init = new Uint8Array([
    0x00, 0x00, 0x00, 0x08, 0x66, 0x74, 0x79, 0x70,
    0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x76,
  ]);
  muxedSb.appendBuffer(mp4Init);

  // Start BOTH capture and preview simultaneously
  bridge.sendCmd({ cmd: 'START_MSE_CAPTURE', recordingId: 'rec_sc1' });
  bridge.sendCmd({ cmd: 'START_MSE_PREVIEW', previewId: 'prev_sc1' });

  const capStart = bridge.emitted.find((e) => e.type === 'MSE_CAPTURE_START_RES');
  const prevStart = bridge.emitted.find((e) => e.type === 'MSE_PREVIEW_START_RES');
  assert.equal(capStart?.payload?.ok, true);
  assert.equal(capStart?.payload?.hasAudio, true, 'Expected embedded mp4a codec to report hasAudio=true');
  assert.equal(capStart?.payload?.hasSeparateAudio, false);
  assert.equal(prevStart?.payload?.ok, true);
  assert.equal(prevStart?.payload?.videoMimeType, 'video/mp4; codecs="avc1.4d601f,mp4a.40.2"');

  // Append a live chunk -> delivered to BOTH capture and preview
  muxedSb.appendBuffer(new Uint8Array([0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x66]));
  assert.equal(bridge.emitted.filter((e) => e.type === 'MSE_CAPTURE_CHUNK').length, 1);
  assert.equal(bridge.emitted.filter((e) => e.type === 'MSE_PREVIEW_CHUNK').length, 1);

  // Stop preview -> capture MUST continue receiving chunks uninterrupted!
  bridge.sendCmd({ cmd: 'STOP_MSE_PREVIEW', previewId: 'prev_sc1' });
  muxedSb.appendBuffer(new Uint8Array([0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x66]));
  assert.equal(bridge.emitted.filter((e) => e.type === 'MSE_CAPTURE_CHUNK').length, 2);
  assert.equal(bridge.emitted.filter((e) => e.type === 'MSE_PREVIEW_CHUNK').length, 1);
});

test('Universal MSE_STREAM_ACTIVE, GENERIC_PLAYER_DATA, protocol-driven filters, and JSON-LD/inline extractors work on unknown domains', () => {
  // 1. Protocol-driven Mouflon query params and streaming query/path filters work on arbitrary domains
  assert.equal(
    U.isMouflonHlsUrl('https://cdn.brand-new-cam.xyz/hls/room1/720p.m3u8?psch=v2&pkey=abc123'),
    true
  );
  assert.equal(
    U.isStreamingSegmentUrl('https://cdn.any-site.tld/stream/clip.mp4?part=14'),
    true
  );
  assert.equal(
    U.isStreamingSegmentUrl('https://cdn.any-site.tld/b-hls-07/stream/720p_h264_42_1798328876.mp4'),
    true
  );
  assert.equal(
    U.isStreamingSegmentUrl('https://cdn.any-site.tld/videos/my_vacation_2026.mp4'),
    false
  );

  // 2. mergeMediaItems honors hlsKnownVod overriding stale isLiveStream=true
  const vodMerged = U.mergeMediaItems(
    { id: 'v1', kind: 'video', url: 'https://courses.example/a', hlsUrl: 'https://cdn.example/m.m3u8', isLiveStream: true },
    { id: 'v1', kind: 'video', url: 'https://courses.example/a', hlsUrl: 'https://cdn.example/m.m3u8', isLiveStream: false, hlsKnownVod: true, durationMs: 120000 }
  );
  assert.equal(vodMerged.hlsKnownVod, true);
  assert.equal(vodMerged.isLiveStream, false);
  assert.equal(vodMerged.durationMs, 120000);

  // 3. page-hook.js emits MSE_STREAM_ACTIVE (with segmentPrefixes) and GENERIC_PLAYER_DATA on unknown domains
  const emitted = [];
  const docListeners = {};
  const winListeners = {};

  class FakeSourceBuffer {
    constructor(mt) {
      this.mimeType = mt;
    }
    appendBuffer() {}
  }
  class FakeMediaSource {
    constructor() {
      this.duration = Infinity;
      this.readyState = 'open';
    }
    addSourceBuffer(mt) {
      return new FakeSourceBuffer(mt);
    }
  }
  class FakeURL extends URL {
    static createObjectURL() {
      return 'blob:https://custom-tv.example/live-ms-1';
    }
  }
  const fakeVideo = {
    src: 'blob:https://custom-tv.example/live-ms-1',
    currentSrc: 'blob:https://custom-tv.example/live-ms-1',
    readyState: 2,
    paused: false,
    ended: false,
    duration: Infinity,
    videoWidth: 1280,
    videoHeight: 720,
    poster: 'https://custom-tv.example/poster.jpg',
    getBoundingClientRect: () => ({ width: 800, height: 450 }),
    play: async () => {},
  };

  const sandbox = {
    URL: FakeURL,
    MediaSource: FakeMediaSource,
    SourceBuffer: FakeSourceBuffer,
    Uint8Array,
    DataView,
    ArrayBuffer,
    TextDecoder,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    setTimeout: () => 0,
    clearTimeout: () => {},
    performance: {
      getEntriesByType: (t) =>
        t === 'resource'
          ? [
              {
                initiatorType: 'fetch',
                name: 'https://edge-any.unknowncdn.net/live/ch1/part_001.mp4',
              },
            ]
          : [],
    },
    crypto: globalThis.crypto,
    CustomEvent: FakeCustomEvent,
    location: {
      href: 'https://custom-tv.example/canal-1',
      hostname: 'custom-tv.example',
      pathname: '/canal-1',
    },
    document: {
      readyState: 'complete',
      addEventListener(type, fn) {
        (docListeners[type] ||= []).push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of docListeners[ev.type] || []) fn(ev);
      },
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === 'video') return [fakeVideo];
        return [];
      },
      getElementById: () => null,
    },
    window: null,
  };
  sandbox.window = {
    location: sandbox.location,
    document: sandbox.document,
    fetch: async () => ({}),
    jwplayer: () => ({
      getPlaylistItem: () => ({
        title: 'Canal 1 Ao Vivo',
        image: 'https://custom-tv.example/poster.jpg',
        duration: -1,
        sources: [{ file: 'https://edge-any.unknowncdn.net/live/ch1/master.m3u8', type: 'hls' }],
      }),
    }),
  };
  const bridge = attachPageHookTestBridge(sandbox.window);
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const hookCode = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  vm.runInNewContext(hookCode, sandbox);

  const ms = new FakeMediaSource();
  FakeURL.createObjectURL(ms);
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d601f,mp4a.40.2"');
  sb.appendBuffer(
    new Uint8Array([
      0x00, 0x00, 0x00, 0x08, 0x66, 0x74, 0x79, 0x70,
      0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x76,
    ])
  );

  const mseActiveEv = bridge.emitted.find((e) => e.type === 'MSE_STREAM_ACTIVE');
  assert.ok(mseActiveEv, 'Expected MSE_STREAM_ACTIVE event on unknown domain');
  assert.equal(mseActiveEv.payload.isLive, true);
  assert.equal(mseActiveEv.payload.width, 1280);
  assert.equal(mseActiveEv.payload.height, 720);
  assert.ok(mseActiveEv.payload.segmentHosts.includes('edge-any.unknowncdn.net'));
  assert.ok(mseActiveEv.payload.segmentPrefixes.includes('https://edge-any.unknowncdn.net/live/ch1/'));

  // Trigger SCAN_PAGE_DATA -> should emit GENERIC_PLAYER_DATA from window.jwplayer
  bridge.sendCmd({ cmd: 'SCAN_PAGE_DATA' });
  const playerEv = bridge.emitted.find((e) => e.type === 'GENERIC_PLAYER_DATA');
  assert.ok(playerEv, 'Expected GENERIC_PLAYER_DATA from jwplayer on unknown domain');
  assert.equal(playerEv.payload.hlsUrl, 'https://edge-any.unknowncdn.net/live/ch1/master.m3u8');
  assert.equal(playerEv.payload.isLive, true);

  // 4. universal-video-adapter extracts nested JSON-LD VideoObject + BroadcastEvent + inline player configs on unknown domains
  const ldJsonEl = {
    textContent: JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'NewsArticle',
      headline: 'Reportagem Especial',
      video: {
        '@type': 'VideoObject',
        name: 'Jornal ao Vivo',
        contentUrl: 'https://media.news-portal.example/streams/jornal_1080p.mp4',
        thumbnailUrl: 'https://media.news-portal.example/thumbs/jornal.jpg',
        duration: 'PT2M30S',
        publication: {
          '@type': 'BroadcastEvent',
          isLiveBroadcast: true,
        },
      },
    }),
  };
  const inlineScriptEl = {
    getAttribute: () => '',
    textContent: `jwplayer("player").setup({ sources: [{ file: "https://media.news-portal.example/streams/jornal_master.m3u8", label: "Auto" }, { file: "https://media.news-portal.example/streams/jornal_720p.mp4", label: "720p" }] });`,
  };
  const fakeDoc = {
    title: 'Jornal ao Vivo - Portal',
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === 'script[type="application/ld+json"]') return [ldJsonEl];
      if (sel === 'script:not([src])') return [inlineScriptEl];
      return [];
    },
  };
  const uniCtx = {
    IBaixadorUtils: U,
    IBaixadorSites: globalThis.IBaixadorSites,
    URL,
    document: fakeDoc,
    location: {
      href: 'https://news-portal.example/reportagem-especial',
      hostname: 'news-portal.example',
    },
  };
  uniCtx.globalThis = uniCtx;
  uniCtx.self = uniCtx;
  vm.runInNewContext(
    fs.readFileSync(path.join(rootDir, 'content/adapters/universal-video-adapter.js'), 'utf8'),
    uniCtx
  );
  const scanRes = uniCtx.IBaixadorUniversalVideoAdapter.scanDom();
  const primaryVid = scanRes.items.find((it) => it.kind === 'video' && it.isPrimaryVideo);
  assert.ok(primaryVid, 'Expected primary video from nested JSON-LD + inline player config on unknown domain');
  assert.equal(primaryVid.isLiveStream, true);
  assert.equal(primaryVid.hlsUrl, 'https://media.news-portal.example/streams/jornal_master.m3u8');
  assert.equal(primaryVid.durationMs, 150000);
});

test('URL & domain security helpers block private/loopback/dangerous URLs and enforce domain boundaries', () => {
  assert.equal(U.matchesDomain('x.com', 'x.com'), true);
  assert.equal(U.matchesDomain('pbs.twimg.com', 'twimg.com'), true);
  assert.equal(U.matchesDomain('studio-api-prod.suno.com', 'suno.com'), true);
  assert.equal(U.matchesDomain('evilsuno.com', 'suno.com'), false);
  assert.equal(U.matchesDomain('not-twimg.com', 'twimg.com'), false);
  assert.equal(U.matchesDomain('x.com.attacker.net', 'x.com'), false);

  const blockedHosts = [
    'localhost',
    'foo.localhost',
    'nas.local',
    'router',
    '127.0.0.1',
    '127.1',
    '0177.0.0.1',
    '10.10.25.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '169.254.169.254',
    '[::1]',
    '[::ffff:127.0.0.1]',
    '[fe80::1]',
    '[fd00::1]',
  ];
  for (const h of blockedHosts) {
    assert.equal(U.isPrivateOrLoopbackHost(h), true, `Expected ${h} to be blocked as private/loopback`);
  }

  const unsafeUrls = [
    'http://127.0.0.1:8080/a.m3u8',
    'http://localhost/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:127.0.0.1]/test.mp4',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'https://user:pass@example.com/a.mp4',
  ];
  for (const u of unsafeUrls) {
    assert.equal(U.isSafeHttpUrl(u), false, `Expected ${u} to be rejected by isSafeHttpUrl`);
  }

  assert.equal(U.isSafeHttpUrl('https://pbs.twimg.com/media/abc.jpg'), true);
  assert.equal(U.isSafeHttpUrl('https://cdn.example.com/live/master.m3u8'), true);
  assert.equal(U.isSafeHttpUrl('http://127.0.0.1:8080/test.m3u8', { allowPrivate: true }), true);

  // Additional IPv4/IPv6 bypass edge cases (ports, SIIT, NAT64, 6to4, IPv4-compatible, benchmark/IETF ranges)
  const extraBlocked = [
    '127.0.0.1:8080',
    '[::7f00:1]',
    '[::127.0.0.1]',
    '[::ffff:0:127.0.0.1]',
    '[64:ff9b::7f00:1]',
    '[2002:7f00:0001::1]',
    '198.18.0.1',
    '192.0.0.1',
  ];
  for (const h of extraBlocked) {
    assert.equal(U.isPrivateOrLoopbackHost(h), true, `Expected ${h} to be blocked`);
  }
  assert.equal(U.isPrivateOrLoopbackHost('8.8.8.8'), false);
  assert.equal(U.isPrivateOrLoopbackHost('[2606:4700:4700::1111]'), false);
  assert.equal(U.isPrivateOrLoopbackHost('cdn.example.com'), false);
});

test('safeMediaFetch blocks HTTP 30x redirect to loopback/private host', async () => {
  const { safeMediaFetch } = await import('../shared/tab-fetch.js');
  let bodyCanceled = false;
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    url: 'http://127.0.0.1:9222/json',
    body: {
      cancel: async () => {
        bodyCanceled = true;
      },
    },
  });
  await assert.rejects(
    () => safeMediaFetch('https://cdn.example.com/redirect-to-local', {}, { fetchImpl: fakeFetch }),
    /bloqueado por segurança/i
  );
  assert.equal(bodyCanceled, true);
});

test('universal-video-adapter inline script regexes resist ReDoS on pathological inputs', () => {
  const pathological = `jwplayer("p").setup({ file: "https://cdn.example.com/${'a'.repeat(45000)}?foo=bar", fallback: "https://cdn.example.com/ok.mp4" });`;
  const fakeDoc = {
    title: 'ReDoS Test',
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === 'script:not([src])') return [{ getAttribute: () => '', textContent: pathological }];
      return [];
    },
  };
  const uniCtx = {
    IBaixadorUtils: U,
    IBaixadorSites: globalThis.IBaixadorSites,
    URL,
    document: fakeDoc,
    location: { href: 'https://video.example.com/watch/1', hostname: 'video.example.com' },
  };
  uniCtx.globalThis = uniCtx;
  uniCtx.self = uniCtx;
  vm.runInNewContext(
    fs.readFileSync(path.join(rootDir, 'content/adapters/universal-video-adapter.js'), 'utf8'),
    uniCtx
  );
  const t0 = Date.now();
  uniCtx.IBaixadorUniversalVideoAdapter.scanDom();
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 200, `Expected ReDoS-safe scan in <200ms, took ${elapsedMs}ms`);
});

test('UniversalVideoAdapter preserves portrait dimensions and mergeMediaItems prefers real over estimated width', () => {
  let order = 0;
  const nextOrder = () => order++;

  // 1. Primary portrait live video with real videoWidth=720 & maxHeight=960 must never be stretched to 1707x960
  const portraitItems = UniAdapter.buildItemsForVideo(
    {
      videoId: '12345',
      canonicalUrl: 'https://stripchat.com/Model1',
      siteKey: 'stripchat',
      title: 'Model1 Live',
      isPrimaryVideo: true,
      isLiveStream: true,
      videoWidth: 720,
      maxHeight: 960,
      author: 'Model1',
    },
    nextOrder
  );
  assert.equal(portraitItems.length, 1);
  assert.equal(portraitItems[0].width, 720);
  assert.equal(portraitItems[0].height, 960);
  assert.ok(!portraitItems[0].widthEstimated);

  // 2. Primary video with only height known must not invent a 16:9 width
  const partialPrimary = UniAdapter.buildItemsForVideo(
    {
      videoId: '12346',
      canonicalUrl: 'https://stripchat.com/Model2',
      siteKey: 'stripchat',
      title: 'Model2 Live',
      isPrimaryVideo: true,
      isLiveStream: true,
      videoWidth: 0,
      maxHeight: 960,
      author: 'Model2',
    },
    nextOrder
  );
  assert.equal(partialPrimary.length, 1);
  assert.equal(partialPrimary[0].width, 0);
  assert.equal(partialPrimary[0].height, 960);
  assert.ok(!partialPrimary[0].widthEstimated);

  // 3. Non-primary item with only height may estimate 16:9 width, tagged widthEstimated: true
  const estimatedItem = UniAdapter.buildItemsForVideo(
    {
      videoId: '12347',
      canonicalUrl: 'https://video.example.com/watch/12347',
      siteKey: 'example',
      title: 'Clip 12347',
      isPrimaryVideo: false,
      videoWidth: 0,
      maxHeight: 960,
      author: 'Model1',
    },
    nextOrder
  );
  assert.equal(estimatedItem.length, 1);
  assert.equal(estimatedItem[0].width, 1707);
  assert.equal(estimatedItem[0].height, 960);
  assert.equal(estimatedItem[0].widthEstimated, true);

  // 4. mergeMediaItems selects (width, height) atomically and prefers real dimensions over estimated ones
  const realMse = {
    id: 'mse:page:https://stripchat.com/Model1',
    kind: 'video',
    url: 'https://stripchat.com/Model1',
    width: 720,
    height: 960,
    widthEstimated: false,
    isPrimaryVideo: true,
    isLive: true,
  };
  const fakeWideDom = {
    id: 'stripchat:video:12345',
    kind: 'video',
    url: 'https://edge.example.com/live/12345.m3u8',
    width: 1707,
    height: 960,
    widthEstimated: true,
    isPrimaryVideo: true,
    isLive: true,
  };

  const mergedA = U.mergeMediaItems(realMse, fakeWideDom);
  assert.equal(mergedA.width, 720);
  assert.equal(mergedA.height, 960);
  assert.equal(mergedA.widthEstimated, false);

  const mergedB = U.mergeMediaItems(fakeWideDom, realMse);
  assert.equal(mergedB.width, 720);
  assert.equal(mergedB.height, 960);
  assert.equal(mergedB.widthEstimated, false);
});

test('Phase 1 security: sanitizeFilename blocks dangerous extensions, Windows reserved names, RTLO, and preserves dotted numeric titles', () => {
  assert.equal(U.sanitizeFilename('payload.hta', 'jpg'), 'payload_hta.jpg');
  assert.equal(U.sanitizeFilename('dropper.exe', 'mp4'), 'dropper_exe.mp4');
  assert.equal(U.sanitizeFilename('evil.svg', 'png'), 'evil_svg.png');
  assert.equal(U.sanitizeFilename('script.html', ''), 'script_html.bin');
  assert.equal(U.sanitizeFilename('script.js', 'svg'), 'script_js.bin');
  assert.equal(U.sanitizeFilename('release_2.04', 'jpg'), 'release_2.04.jpg');
  assert.equal(U.sanitizeFilename('CON.png', 'png'), '_CON.png');
  assert.equal(U.sanitizeFilename('aux.mp4', 'mp4'), '_aux.mp4');
  assert.equal(U.sanitizeFilename('NUL', 'jpg'), '_NUL.jpg');
  assert.equal(U.sanitizeSegment('COM1'), '_COM1');
  assert.equal(U.sanitizeFilename('photo_\u202egnp.exe', 'png'), 'photo_gnp_exe.png');
  assert.equal(U.sanitizeFilename('clean\x7fname.mp4', 'mp4'), 'cleanname.mp4');
});

test('Phase 1 security: isPrivateOrLoopbackHost blocks canonical IPv6 variants and wildcard DNS-rebind domains', () => {
  const blocked = [
    '0::1',
    '0:0:0:0:0:0:0:1',
    '::0001',
    '::',
    '0:0::0',
    'fec0::1',
    'ff02::1',
    '100::1',
    '2001:0000:4136:e378::1',
    '2001:db8::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::10.0.0.1',
    '64:ff9b:1::1',
    '2002:c0a8:0101::1',
    '127.0.0.1.nip.io',
    '169-254-169-254.sslip.io',
    'localtest.me',
    'sub.lvh.me',
    'app.vcap.me',
  ];
  for (const h of blocked) {
    assert.equal(U.isPrivateOrLoopbackHost(h), true, `Expected ${h} to be blocked`);
  }
  const allowed = ['2606:4700:4700::1111', '2001:4860:4860::8888', 'cdn.example.com', 'video.twimg.com'];
  for (const h of allowed) {
    assert.equal(U.isPrivateOrLoopbackHost(h), false, `Expected ${h} to be allowed`);
  }
});

test('Phase 3: getContextKey isolates X status routes and mergeMediaItems preserves rich API metadata', () => {
  assert.equal(U.getContextKey('https://x.com/alice/status/1899999999999999999'), 'x:status:1899999999999999999');
  assert.notEqual(
    U.getContextKey('https://x.com/alice/status/1899999999999999999'),
    U.getContextKey('https://x.com/alice/media')
  );

  const merged = U.mergeMediaItems(
    {
      id: 'suno:clip:abc',
      kind: 'audio',
      url: 'https://cdn1.suno.ai/abc.mp3',
      postUrl: 'https://suno.com/song/11111111-2222-3333-4444-555555555555',
      caption: 'Rich API Song Title',
      sunoClipId: '11111111-2222-3333-4444-555555555555',
      sunoEncrypted: true,
    },
    {
      id: 'suno:clip:abc',
      kind: 'audio',
      url: 'https://cdn1.suno.ai/abc.mp3',
      postUrl: 'https://suno.com/create',
      caption: '',
      sunoClipId: '',
      sunoEncrypted: false,
    }
  );
  assert.equal(merged.postUrl, 'https://suno.com/song/11111111-2222-3333-4444-555555555555');
  assert.equal(merged.caption, 'Rich API Song Title');
  assert.equal(merged.sunoClipId, '11111111-2222-3333-4444-555555555555');
  assert.equal(merged.sunoEncrypted, true);
});
