import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import '../shared/media-utils.js';
import '../shared/site-registry.js';
import '../content/adapters/youtube-adapter.js';
import '../content/adapters/universal-video-adapter.js';
import '../content/adapters/generic-adapter.js';
import { readBytesWithLimit, readTextWithLimit } from '../shared/tab-fetch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const U = globalThis.IBaixadorUtils;
const Sites = globalThis.IBaixadorSites;
const GenericAdapter = globalThis.IBaixadorGenericAdapter;

test('WINDOWS_RESERVED_NAME_RE neutralizes multi-dot stems and superscript COM/LPT devices', () => {
  const cases = [
    ['CON.artist.mp3', 'mp3'],
    ['AUX.v1.mp4', 'mp4'],
    ['NUL.tar.gz', 'gz'],
    ['PRN.clip.wav', 'wav'],
    ['COM\u00b9.test.mp4', 'mp4'],
    ['LPT\u00b2.file.txt', 'txt'],
    ['LPT\u00b3.png', 'png'],
  ];
  for (const [input, ext] of cases) {
    const out = U.sanitizeFilename(input, ext);
    assert.equal(
      /^(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(out),
      false,
      `sanitizeFilename("${input}") produced unsafe reserved name "${out}"`
    );
  }
});

test('readBytesWithLimit and readTextWithLimit abort oversized chunked streams', async () => {
  let cancelled = false;
  const makeChunkedResponse = (chunks) => ({
    headers: new Headers(),
    body: new ReadableStream({
      pull(controller) {
        if (chunks.length === 0) {
          controller.close();
          return;
        }
        controller.enqueue(chunks.shift());
      },
      cancel() {
        cancelled = true;
      },
    }),
  });

  const okRes = makeChunkedResponse([new Uint8Array([65, 66]), new Uint8Array([67, 68])]);
  const text = await readTextWithLimit(okRes, 10);
  assert.equal(text, 'ABCD');

  cancelled = false;
  const bigRes = makeChunkedResponse([new Uint8Array(600), new Uint8Array(600), new Uint8Array(600)]);
  await assert.rejects(() => readBytesWithLimit(bigRes, 1000), /limite/i);
  assert.equal(cancelled, true, 'Oversized stream reader must cancel underlying ReadableStream');
});

test('getRegistrableDomainRough isolates multi-tenant hosting suffixes while grouping ordinary subdomains', async () => {
  const { getRegistrableDomainRough: fn } = await import('../background/dnr-rules.js');

  assert.equal(fn('a.github.io'), 'a.github.io');
  assert.equal(fn('b.github.io'), 'b.github.io');
  assert.notEqual(fn('a.github.io'), fn('b.github.io'));
  assert.notEqual(fn('app1.vercel.app'), fn('app2.vercel.app'));
  assert.notEqual(fn('site1.pages.dev'), fn('site2.pages.dev'));
  assert.notEqual(fn('tenant1.herokuapp.com'), fn('tenant2.herokuapp.com'));
  assert.notEqual(fn('a.s3.amazonaws.com'), fn('b.s3.amazonaws.com'));
  assert.notEqual(fn('a.s3.us-east-1.amazonaws.com'), fn('b.s3.us-east-1.amazonaws.com'));
  assert.notEqual(fn('a.run.app'), fn('b.run.app'));
  assert.equal(fn('cdn.example.com'), 'example.com');
  assert.equal(fn('www.example.com'), 'example.com');
});

test('sslip.io does not bypass sanitizePublicPageItemUrls and postUrl blocks private/javascript URLs', () => {
  const mdSrc = fs.readFileSync(path.join(rootDir, 'content/media-detector.js'), 'utf8');
  const start = mdSrc.indexOf('function sanitizePublicPageItemUrls');
  const end = mdSrc.indexOf('function evictMediaMapIfFull', start);
  assert.ok(start >= 0 && end > start);

  const ctx = {
    U,
    location: {
      hostname: '127.0.0.1.sslip.io',
      origin: 'https://127.0.0.1.sslip.io',
      href: 'https://127.0.0.1.sslip.io/watch',
    },
    URL,
  };
  vm.runInNewContext(`${mdSrc.slice(start, end)}; this.sanitizePublicPageItemUrls = sanitizePublicPageItemUrls;`, ctx);
  const sanitize = ctx.sanitizePublicPageItemUrls;

  assert.equal(sanitize({ id: '1', url: 'http://127.0.0.1/secret.mp4' }), null, 'sslip.io must not bypass private-IP filter');
  const cleaned = sanitize({
    id: '2',
    url: 'https://cdn.example.com/v.mp4',
    postUrl: 'javascript:alert(1)',
    posterUrl: 'http://169.254.169.254/latest/meta-data/',
  });
  assert.ok(cleaned);
  assert.equal(cleaned.postUrl, 'https://127.0.0.1.sslip.io/watch');
  assert.equal(cleaned.posterUrl, '');
});

test('GenericAdapter deduplicates canonical URLs with UniversalVideoAdapter and detects YouTube iframe embeds', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevUni = globalThis.IBaixadorUniversalVideoAdapter;
  const prevPerf = globalThis.performance;

  const videoUrl = 'https://cdn.example.com/movie.mp4?token=abc';
  const fakeVideo = {
    currentSrc: videoUrl,
    src: videoUrl,
    videoWidth: 1920,
    videoHeight: 1080,
    duration: 120,
    controls: true,
    muted: false,
    loop: false,
    readyState: 4,
    getAttribute: () => '',
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
  };
  const fakeIframes = [
    { getAttribute: (k) => (k === 'src' ? 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0' : k === 'title' ? 'Embedded Clip' : '') },
    { getAttribute: (k) => (k === 'src' ? 'https://www.youtube.com/v/abcDEF12345' : k === 'title' ? 'Legacy Embed' : '') },
    { getAttribute: (k) => (k === 'src' ? 'https://www.youtube.com/embed/videoseries?list=PL123&v=xyz98765432' : '') },
    { getAttribute: (k) => (k === 'src' ? 'https://www.youtube.com/embed/videoseries?list=PL123' : '') },
    { getAttribute: (k) => (k === 'src' ? 'https://www.youtube.com/embed/live_stream?channel=UC123' : '') },
  ];

  try {
    globalThis.location = { hostname: 'blog.example.com', href: 'https://blog.example.com/post' };
    globalThis.performance = { getEntriesByType: () => [] };
    globalThis.IBaixadorUniversalVideoAdapter = {
      scanDom: (getOrder) => ({
        items: [
          {
            id: 'uni:movie-1',
            kind: 'video',
            url: videoUrl,
            previewUrl: '',
            posterUrl: '',
            hlsUrl: '',
            width: 0,
            height: 0,
            durationMs: 0,
            variants: [{ url: videoUrl, label: 'MP4' }],
            orderIndex: getOrder(),
          },
        ],
        seenThumbUrlKeys: new Set(),
        seenVideoKeys: new Set(['movie-1']),
        hasPrimaryVideo: false,
        cardElements: [],
      }),
    };
    globalThis.document = {
      title: 'Blog Post',
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'video') return [fakeVideo];
        if (sel.includes('iframe')) return fakeIframes;
        return [];
      },
    };

    const items = GenericAdapter.scanDom(undefined, { skipImages: true, skipPerformance: true });
    const movieItems = items.filter((it) => it.url === videoUrl);
    assert.equal(movieItems.length, 1, 'Canonical URL must deduplicate UniversalVideoAdapter + DOM <video>');
    assert.equal(movieItems[0].width, 1920, 'Dimensions from <video> must merge onto existing canonical item');

    const ytEmbed = items.find((it) => it.id === 'yt:video:dQw4w9WgXcQ');
    assert.ok(ytEmbed, 'YouTube embed iframe must be detected');
    assert.equal(ytEmbed.engine, 'youtube-vod');
    assert.equal(ytEmbed.needsResolve, false);
    assert.ok(Array.isArray(ytEmbed.variants) && ytEmbed.variants.length > 0, 'YouTube embed must include downloadable presets');
    assert.equal(ytEmbed.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    assert.ok(items.find((it) => it.id === 'yt:video:abcDEF12345'), '/v/<id> YouTube embed must be detected');
    assert.ok(items.find((it) => it.id === 'yt:video:xyz98765432'), '?v=<id> on videoseries embed must be detected');
    assert.equal(items.find((it) => it.id === 'yt:video:videoseries'), undefined, 'videoseries literal must be rejected');
    assert.equal(items.find((it) => it.id === 'yt:video:live_stream'), undefined, 'live_stream literal must be rejected');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.IBaixadorUniversalVideoAdapter = prevUni;
    globalThis.performance = prevPerf;
  }
});

test('getCurrentLightboxItem stays pinned to lightboxCurrentItem when filtered list removes the item', async () => {
  const { resolveCurrentLightboxItem } = await import('../ui/lightbox-view.js');

  const itemA = { id: 'item-a', title: 'Video A' };
  const itemB = { id: 'item-b', title: 'Video B' };
  let visibleList = [itemA, itemB];

  const state = {
    lightboxSource: 'gallery',
    lightboxIndex: 0,
    lightboxItemId: 'item-a',
    lightboxCurrentItem: itemA,
  };

  // Item A disappears when "Ocultar baixados" is enabled; list[0] is now itemB
  visibleList = [itemB];
  const current = resolveCurrentLightboxItem(state, () => visibleList);
  assert.equal(current?.id, 'item-a', 'Lightbox must stay pinned to item-a instead of shifting to item-b');
});

test('isSafeRasterImageDataUrl and isSafeMediaDataUrl block WHATWG tab/newline SVG bypasses and enforce allowlists', () => {
  assert.equal(U.isSafeRasterImageDataUrl('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(U.isSafeRasterImageDataUrl('data:image/webp;base64,UklGRg=='), true);
  assert.equal(U.isSafeRasterImageDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(U.isSafeRasterImageDataUrl('data:image/\tsvg+xml;base64,PHN2Zz4='), false);
  assert.equal(U.isSafeRasterImageDataUrl('data:image/\nsvg+xml;base64,PHN2Zz4='), false);
  assert.equal(U.isSafeRasterImageDataUrl('data:text/html,<script>alert(1)</script>'), false);

  assert.equal(U.isSafeMediaDataUrl('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(U.isSafeMediaDataUrl('data:audio/mp4;base64,AAAA'), true);
  assert.equal(U.isSafeMediaDataUrl('data:video/mp4;base64,AAAA'), true);
  assert.equal(U.isSafeMediaDataUrl('data:image/\tsvg+xml;base64,PHN2Zz4='), false);
  assert.equal(U.isSafeMediaDataUrl('data:image/\nsvg+xml,<svg/>'), false);
  assert.equal(U.isSafeMediaDataUrl('data:application/javascript,alert(1)'), false);
});

test('compound ccTLDs (.com.br, .co.uk) resolve real brand siteKey in both media-utils and site-registry', () => {
  const uolSite = Sites.resolveSiteInfo('https://www.uol.com.br/video/123');
  assert.equal(uolSite.siteKey, 'uol');
  assert.equal(uolSite.siteName, 'Uol');

  const bbcSite = Sites.resolveSiteInfo('https://www.bbc.co.uk/news/av/1');
  assert.equal(bbcSite.siteKey, 'bbc');
  assert.equal(bbcSite.siteName, 'Bbc');

  const segUol = U.buildDownloadSegments(
    { url: 'https://www.uol.com.br/video.mp4', site: 'www.uol.com.br', filename: 'clip.mp4', ext: 'mp4' },
    { baseSubfolder: 'iBaixador', organizeBySite: true }
  );
  assert.equal(segUol.siteKey, 'uol');

  const segBbc = U.buildDownloadSegments(
    { url: 'https://www.bbc.co.uk/video.mp4', site: 'www.bbc.co.uk', filename: 'clip.mp4', ext: 'mp4' },
    { baseSubfolder: 'iBaixador', organizeBySite: true }
  );
  assert.equal(segBbc.siteKey, 'bbc');
});

test('P0: sanitizePublicPageItemUrls on localhost restricts private URLs to same-origin only', () => {
  const mdSrc = fs.readFileSync(path.join(rootDir, 'content/media-detector.js'), 'utf8');
  const start = mdSrc.indexOf('function sanitizePublicPageItemUrls');
  const end = mdSrc.indexOf('function evictMediaMapIfFull', start);
  assert.ok(start >= 0 && end > start);

  const ctx = {
    U,
    location: {
      hostname: 'localhost',
      origin: 'http://localhost:3000',
      href: 'http://localhost:3000/app',
    },
    URL,
  };
  vm.runInNewContext(`${mdSrc.slice(start, end)}; this.sanitizePublicPageItemUrls = sanitizePublicPageItemUrls;`, ctx);
  const sanitize = ctx.sanitizePublicPageItemUrls;

  const sameOriginOk = sanitize({ id: '1', url: 'http://localhost:3000/media/video.mp4' });
  assert.ok(sameOriginOk, 'Same-origin localhost media URL must be allowed');
  assert.equal(sanitize({ id: '2', url: 'http://127.0.0.1:9222/json' }), null, 'Cross-port loopback must be blocked');
  assert.equal(sanitize({ id: '3', url: 'http://localhost:8080/other.mp4' }), null, 'Different localhost port must be blocked');
  assert.equal(sanitize({ id: '4', url: 'http://192.168.1.1/admin.mp4' }), null, 'RFC1918 LAN IP must be blocked from localhost');
  assert.equal(sanitize({ id: '5', url: 'http://169.254.169.254/latest/meta-data/' }), null, 'Cloud metadata IP must be blocked');
});

test('P0: page-hook resists stopImmediatePropagation/Object.create tampering and skips failed appendBuffer retries', () => {
  const hookSrc = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  const listeners = new Map();
  let leakedViaStop = false;
  let leakedViaObjCreate = false;

  class TestCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
    stopImmediatePropagation() {}
  }

  let throwQuotaOnce = true;
  class FakeSourceBuffer {
    constructor(mt) {
      this.mimeType = mt;
    }
    appendBuffer() {
      if (throwQuotaOnce) {
        throwQuotaOnce = false;
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
    }
  }
  class FakeMediaSource {
    addSourceBuffer(mt) {
      return new FakeSourceBuffer(mt);
    }
  }

  const emitted = [];
  const p2cEvent = '__ibx_p2c_test0123456789abcdef0123456789ab';
  const c2pEvent = '__ibx_c2p_test0123456789abcdef0123456789ab';
  const token = 'a'.repeat(64);

  const addEventListener = (type, fn) => {
    const arr = listeners.get(type) || [];
    arr.push(fn);
    listeners.set(type, arr);
  };
  const removeEventListener = (type, fn) => {
    const arr = listeners.get(type) || [];
    listeners.set(type, arr.filter((f) => f !== fn));
  };
  const dispatchEvent = (ev) => {
    const arr = [...(listeners.get(ev.type) || [])];
    for (const fn of arr) fn(ev);
    return true;
  };

  addEventListener('__ibx_boot_req__', (ev) => {
    const req = JSON.parse(ev.detail);
    dispatchEvent(
      new TestCustomEvent(req.replyEvent, {
        detail: JSON.stringify({ p2cEvent, c2pEvent, token }),
      })
    );
  });
  addEventListener(p2cEvent, (ev) => {
    const parsed = JSON.parse(ev.detail);
    if (parsed.token === token) emitted.push(parsed);
  });

  const FakeURL = Object.assign(
    function (...args) { return new URL(...args); },
    { createObjectURL: () => 'blob:https://stream.example/ms-1' }
  );

  const sandbox = {
    window: null,
    document: { readyState: 'complete', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
    location: { hostname: 'stream.example', href: 'https://stream.example/watch', pathname: '/watch' },
    history: { pushState() {}, replaceState() {} },
    URL: FakeURL,
    CustomEvent: TestCustomEvent,
    Event: TestCustomEvent,
    MediaSource: FakeMediaSource,
    SourceBuffer: FakeSourceBuffer,
    crypto: globalThis.crypto,
    addEventListener,
    removeEventListener,
    dispatchEvent,
    setTimeout: () => 0,
    clearTimeout: () => {},
    WeakSet,
    WeakMap,
    Set,
    Map,
    Object,
    Array,
    JSON,
    String,
    Number,
    Boolean,
    Math,
    Uint8Array,
    DataView,
    ArrayBuffer,
    btoa,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  vm.runInNewContext(hookSrc, sandbox);

  // Host page tampers with Event.prototype.stopImmediatePropagation & Object.create AFTER document_start
  TestCustomEvent.prototype.stopImmediatePropagation = function () {
    leakedViaStop = true;
  };
  const origCreate = Object.create;
  sandbox.Object = Object.assign(Object.create(Object), {
    create(...args) {
      leakedViaObjCreate = true;
      return origCreate(...args);
    },
  });

  const ms = new FakeMediaSource();
  FakeURL.createObjectURL(ms);
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d601f"');
  const initSeg = new Uint8Array([
    0x00, 0x00, 0x00, 0x08, 0x66, 0x74, 0x79, 0x70,
    0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x76,
  ]);

  // First appendBuffer throws QuotaExceededError; retry succeeds
  assert.throws(() => sb.appendBuffer(initSeg), /QuotaExceededError/);
  sb.appendBuffer(initSeg);

  // Send authenticated START_MSE_CAPTURE command
  dispatchEvent(
    new TestCustomEvent(c2pEvent, {
      detail: JSON.stringify({ cmd: 'START_MSE_CAPTURE', recordingId: 'rec_p0_1', token }),
    })
  );
  assert.equal(leakedViaStop, false, 'Tampered stopImmediatePropagation must not be called');

  // Now throw QuotaExceededError on media chunk append, then retry cleanly
  const mediaChunk = new Uint8Array([0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x66]);
  throwQuotaOnce = true;
  assert.throws(() => sb.appendBuffer(mediaChunk), /QuotaExceededError/);
  sb.appendBuffer(mediaChunk);

  const chunkMsgs = emitted.filter((e) => e.type === 'MSE_CAPTURE_CHUNK');
  assert.equal(chunkMsgs.length, 1, 'Failed appendBuffer must not emit duplicate MSE_CAPTURE_CHUNK');
  assert.equal(leakedViaObjCreate, false, 'Tampered Object.create must not intercept authenticated messages');
});
