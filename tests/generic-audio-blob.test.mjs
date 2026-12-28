import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import '../shared/browser-compat.js';
import '../shared/site-registry.js';
import '../shared/media-utils.js';
import '../content/adapters/youtube-adapter.js';
import '../content/adapters/universal-video-adapter.js';
import '../content/adapters/generic-adapter.js';
import { createTabMediaManager } from '../background/tab-media.js';
import { createLightboxController } from '../ui/lightbox-view.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const U = globalThis.IBaixadorUtils;
const Sites = globalThis.IBaixadorSites;
const B = globalThis.IBaixadorBrowser;
const GenericAdapter = globalThis.IBaixadorGenericAdapter;

function makeId3Bytes(size = 4096) {
  const b = new Uint8Array(size);
  b[0] = 0x49; // I
  b[1] = 0x44; // D
  b[2] = 0x33; // 3
  b[3] = 0x04;
  return b;
}

test('detectAudioSignature identifies common audio formats and rejects non-audio payloads', () => {
  assert.deepEqual(U.detectAudioSignature(makeId3Bytes(16)), { ext: 'mp3', mimeType: 'audio/mpeg' });
  // Raw MPEG Layer III frame sync (MPEG1, Layer III, bitrate idx != 15, sample rate idx != 3)
  assert.deepEqual(U.detectAudioSignature(Uint8Array.from([0xff, 0xfb, 0x90, 0x64])), { ext: 'mp3', mimeType: 'audio/mpeg' });
  // OggS
  assert.deepEqual(U.detectAudioSignature(Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00])), { ext: 'ogg', mimeType: 'audio/ogg' });
  // fLaC
  assert.deepEqual(U.detectAudioSignature(Uint8Array.from([0x66, 0x4c, 0x61, 0x43, 0x00])), { ext: 'flac', mimeType: 'audio/flac' });
  // RIFF WAVE
  assert.deepEqual(
    U.detectAudioSignature(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])),
    { ext: 'wav', mimeType: 'audio/wav' }
  );
  // ftyp M4A
  assert.deepEqual(
    U.detectAudioSignature(Uint8Array.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20])),
    { ext: 'm4a', mimeType: 'audio/mp4' }
  );
  // Generic ftyp requires assumeAudio
  const isom = Uint8Array.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  assert.equal(U.detectAudioSignature(isom), null);
  assert.deepEqual(U.detectAudioSignature(isom, { assumeAudio: true }), { ext: 'm4a', mimeType: 'audio/mp4' });
  // ADTS AAC
  assert.deepEqual(U.detectAudioSignature(Uint8Array.from([0xff, 0xf1, 0x50, 0x80])), { ext: 'aac', mimeType: 'audio/aac' });
  // EBML WebM audio requires assumeAudio
  const ebml = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00]);
  assert.equal(U.detectAudioSignature(ebml), null);
  assert.deepEqual(U.detectAudioSignature(ebml, { assumeAudio: true }), { ext: 'weba', mimeType: 'audio/webm' });

  // Non-audio payloads rejected
  assert.equal(U.detectAudioSignature(new TextEncoder().encode('<!DOCTYPE html>')), null);
  assert.equal(U.detectAudioSignature(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), null);
  assert.equal(U.detectAudioSignature(Uint8Array.from([0x01, 0x02])), null);
});

test('parseContentDispositionFilename supports quoted, RFC 5987 UTF-8, and strips directory traversal', () => {
  assert.equal(U.parseContentDispositionFilename('attachment; filename="song.mp3"'), 'song.mp3');
  assert.equal(
    U.parseContentDispositionFilename("attachment; filename*=UTF-8''m%C3%BAsica%201.ogg"),
    'música 1.ogg'
  );
  assert.equal(
    U.parseContentDispositionFilename('attachment; filename="../../evil/track.mp3"'),
    'track.mp3'
  );
  assert.equal(U.parseContentDispositionFilename('inline'), '');
});

test('mergeMediaItems upgrades blob audio extension from MIME and prefers real title filename over generic audio_ts', () => {
  const blobUrl = 'blob:https://music.example/11111111-2222-3333-4444-555555555555';
  const domItem = {
    id: blobUrl,
    kind: 'audio',
    url: blobUrl,
    mimeType: '',
    ext: 'mp3',
    filename: 'audio_1700000000.mp3',
    caption: '',
    durationMs: 42000,
    sizeBytes: 0,
    variants: [{ url: blobUrl, label: 'MP3', mimeType: '' }],
    needsResolve: false,
  };
  const hookItem = {
    id: blobUrl,
    kind: 'audio',
    url: blobUrl,
    mimeType: 'audio/ogg',
    ext: 'ogg',
    filename: 'Night_Drive.ogg',
    caption: 'Night Drive',
    durationMs: 0,
    sizeBytes: 123456,
    variants: [{ url: blobUrl, label: 'OGG', mimeType: 'audio/ogg' }],
    needsResolve: false,
  };

  const merged = U.mergeMediaItems(domItem, hookItem);
  assert.equal(merged.ext, 'ogg');
  assert.equal(merged.mimeType, 'audio/ogg');
  assert.equal(merged.filename, 'Night_Drive.ogg');
  assert.equal(merged.caption, 'Night Drive');
  assert.equal(merged.durationMs, 42000);
  assert.equal(merged.sizeBytes, 123456);

  // Even when domItem arrives second with generic fallback ext=mp3, real mimeType=audio/ogg wins
  const mergedRev = U.mergeMediaItems(hookItem, domItem);
  assert.equal(mergedRev.ext, 'ogg');
  assert.equal(mergedRev.filename, 'Night_Drive.ogg');
});

test('getExtensionFromUrlOrMime supports audio MIME aliases and data:audio URLs', () => {
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example/x', 'audio/x-mpeg'), 'mp3');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example/x', 'audio/vorbis'), 'ogg');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example/x', 'audio/x-aac'), 'aac');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example/x', 'audio/x-mp4'), 'm4a');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example/x', 'audio/vnd.wave'), 'wav');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example/x', 'audio/x-opus'), 'opus');
  assert.equal(U.getExtensionFromUrlOrMime('data:audio/mpeg;base64,' + 'A'.repeat(300)), 'mp3');
  assert.equal(U.isAudioUrlLike('https://cdn.example/stream', 'application/ogg'), true);
  assert.equal(U.classifyMediaUrl('https://cdn.example/stream', { mimeType: 'application/ogg' }), 'audio');
});

test('GenericAdapter scanDom captures same-origin blob audio, safe data:audio, skips MSE blobs, and scans audio performance entries', () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;
  const prevNav = globalThis.navigator;

  const blobAudioUrl = 'blob:https://music.example/aaaabbbb-cccc-dddd-eeee-ffffffffffff';
  const mseBlobUrl = 'blob:https://music.example/mse-only-stream';
  const crossOriginBlob = 'blob:https://other.example/should-be-ignored';
  const dataAudioUrl = `data:audio/mpeg;base64,${'A'.repeat(320)}`;

  const coverImg = {
    currentSrc: 'https://cdn.music.example/covers/album_420.png',
    naturalWidth: 420,
    width: 420,
    getAttribute: (k) => (k === 'src' ? 'https://cdn.music.example/covers/album_420.png' : ''),
    getBoundingClientRect: () => ({ width: 420, height: 420 }),
  };
  const playerBox = {
    tagName: 'DIV',
    textContent: 'Midnight Synth Artist Name',
    parentElement: null,
    querySelector: (sel) => (sel.includes('h2') ? { textContent: 'Midnight Synth' } : null),
    querySelectorAll: (sel) => (sel === 'img' ? [coverImg] : []),
  };
  const blobAudioEl = {
    currentSrc: blobAudioUrl,
    duration: 106,
    paused: false,
    ended: false,
    parentElement: playerBox,
    getAttribute: () => '',
    querySelectorAll: () => [],
  };
  const mseAudioEl = {
    currentSrc: mseBlobUrl,
    duration: 60,
    parentElement: null,
    getAttribute: () => '',
    querySelectorAll: () => [],
  };
  const xOriginAudioEl = {
    currentSrc: crossOriginBlob,
    duration: 30,
    parentElement: null,
    getAttribute: () => '',
    querySelectorAll: () => [],
  };
  const dataAudioEl = {
    currentSrc: dataAudioUrl,
    duration: 12,
    parentElement: null,
    getAttribute: (k) => (k === 'title' ? 'Short Chime' : ''),
    querySelectorAll: () => [],
  };

  try {
    globalThis.location = { hostname: 'music.example', href: 'https://music.example/track/123' };
    globalThis.performance = {
      getEntriesByType: (type) =>
        type === 'resource'
          ? [
              { name: 'https://cdn.music.example/files/theme.ogg', initiatorType: 'audio' },
              { name: 'https://cdn.music.example/hls/playlist.m3u8', initiatorType: 'xmlhttprequest' },
              { name: 'https://cdn.music.example/hls/seg1.m4a', initiatorType: 'fetch' },
              { name: 'https://cdn.music.example/hls/seg2.m4a', initiatorType: 'fetch' },
            ]
          : [],
    };
    globalThis.document = {
      title: 'Track Page | Music',
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'audio') return [blobAudioEl, mseAudioEl, xOriginAudioEl, dataAudioEl];
        return [];
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaSession: { metadata: { artist: 'Synth Artist' } } },
      configurable: true,
    });

    const items = GenericAdapter.scanDom(undefined, {
      skipImages: true,
      skipUniversal: true,
      mseBlobUrls: new Set([mseBlobUrl]),
    });

    const foundBlob = items.find((i) => i.url === blobAudioUrl);
    assert.ok(foundBlob, 'Same-origin blob audio element must be detected');
    assert.equal(foundBlob.kind, 'audio');
    assert.equal(foundBlob.needsResolve, false);
    assert.equal(foundBlob.caption, 'Midnight Synth');
    assert.equal(foundBlob.posterUrl, 'https://cdn.music.example/covers/album_420.png');
    assert.equal(foundBlob.filename, 'Midnight_Synth.mp3');
    assert.equal(foundBlob.durationMs, 106000);
    assert.equal(foundBlob.mimeType, '', 'Blob audio without explicit <source type> must leave mimeType blank so page-hook MIME wins');

    assert.equal(items.find((i) => i.url === mseBlobUrl), undefined, 'MSE blob URLs must be excluded');
    assert.equal(items.find((i) => i.url === crossOriginBlob), undefined, 'Cross-origin blob URLs must be excluded');

    const foundData = items.find((i) => i.url === dataAudioUrl);
    assert.ok(foundData, 'Safe data:audio URL must be detected');
    assert.equal(foundData.caption, 'Short Chime');
    assert.deepEqual(foundData.variants, [], 'data:audio items must keep empty variants');

    const foundPerf = items.find((i) => i.url === 'https://cdn.music.example/files/theme.ogg');
    assert.ok(foundPerf, 'Performance resource with initiatorType=audio must be detected');
    assert.equal(foundPerf.kind, 'audio');
    assert.equal(items.find((i) => i.url.includes('seg1.m4a')), undefined, 'HLS audio segments must stay filtered');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
    Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true });
  }
});

function createPageHookAudioSandbox(hostname = 'music.example', href = 'https://music.example/song/1') {
  const listeners = new Map();
  const docListeners = new Map();
  const emitted = [];
  const p2cEvent = '__ibx_p2c_audio_test';
  const c2pEvent = '__ibx_c2p_audio_test';
  const token = 'b'.repeat(64);
  const blobRegistry = new Map();
  let seq = 0;

  class TestCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
    stopImmediatePropagation() {}
  }

  class FakeHTMLMediaElement {
    play() {
      return Promise.resolve();
    }
    addEventListener() {}
  }

  class FakeHTMLAudioElement extends FakeHTMLMediaElement {
    constructor(src = '') {
      super();
      this.tagName = 'AUDIO';
      this.src = src;
      this.currentSrc = src;
      this.duration = 45;
    }
    getAttribute(k) {
      return k === 'src' ? this.src : '';
    }
  }

  class FakeMediaSource {
    addSourceBuffer() {
      return { appendBuffer() {} };
    }
  }

  const FakeURL = Object.assign(
    function (...args) {
      return new URL(...args);
    },
    {
      createObjectURL(obj) {
        const url = `blob:https://${hostname}/obj-${++seq}`;
        blobRegistry.set(url, obj);
        return url;
      },
      revokeObjectURL(url) {
        blobRegistry.delete(url);
      },
    }
  );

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

  const sandbox = {
    window: null,
    document: {
      readyState: 'complete',
      addEventListener(type, fn) {
        const arr = docListeners.get(type) || [];
        arr.push(fn);
        docListeners.set(type, arr);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    location: { hostname, href, pathname: new URL(href).pathname },
    history: { pushState() {}, replaceState() {} },
    URL: FakeURL,
    Blob,
    CustomEvent: TestCustomEvent,
    Event: TestCustomEvent,
    MediaSource: FakeMediaSource,
    SourceBuffer: function SourceBuffer() {},
    HTMLMediaElement: FakeHTMLMediaElement,
    HTMLAudioElement: FakeHTMLAudioElement,
    Audio: FakeHTMLAudioElement,
    crypto: globalThis.crypto,
    addEventListener,
    removeEventListener,
    dispatchEvent,
    setTimeout: () => 0,
    clearTimeout: () => {},
    WeakSet,
    WeakMap,
    WeakRef,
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
    Promise,
    btoa,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const hookSrc = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  vm.runInNewContext(hookSrc, sandbox, { filename: 'content/page-hook.js' });

  return {
    sandbox,
    emitted,
    blobRegistry,
    FakeURL,
    FakeHTMLAudioElement,
    FakeMediaSource,
    sendCmd(payload) {
      dispatchEvent(new TestCustomEvent(c2pEvent, { detail: JSON.stringify({ ...payload, token }) }));
    },
  };
}

test('page-hook captures audio Blobs, survives revokeObjectURL via READ_CAPTURED_BLOB, wraps new Audio(), and ignores dedicated hosts', async () => {
  const env = createPageHookAudioSandbox('music.example', 'https://music.example/song/1');

  // 1. MediaSource emits MSE_BLOB_URL and NOT PAGE_AUDIO_MEDIA
  const msUrl = env.FakeURL.createObjectURL(new env.FakeMediaSource());
  assert.ok(env.emitted.some((e) => e.type === 'MSE_BLOB_URL' && e.payload.url === msUrl));
  assert.equal(env.emitted.some((e) => e.type === 'PAGE_AUDIO_MEDIA' && e.payload.url === msUrl), false);

  // 2. Audio Blob emits PAGE_AUDIO_MEDIA and survives revokeObjectURL
  const mp3Bytes = makeId3Bytes(4096);
  const blobUrl = env.FakeURL.createObjectURL(new Blob([mp3Bytes], { type: 'audio/mpeg' }));
  env.FakeURL.revokeObjectURL(blobUrl);
  assert.equal(env.blobRegistry.has(blobUrl), false);
  const blobEvt = env.emitted.find((e) => e.type === 'PAGE_AUDIO_MEDIA' && e.payload.url === blobUrl);
  assert.ok(blobEvt, 'Audio Blob must emit PAGE_AUDIO_MEDIA');
  assert.equal(blobEvt.payload.mimeType, 'audio/mpeg');
  assert.equal(blobEvt.payload.sizeBytes, 4096);

  env.sendCmd({ cmd: 'READ_CAPTURED_BLOB', reqId: 'req_1', url: blobUrl });
  await new Promise((r) => setTimeout(r, 20));
  const readRes = env.emitted.find((e) => e.type === 'CAPTURED_BLOB_RES' && e.payload.reqId === 'req_1');
  assert.ok(readRes?.payload?.ok, 'READ_CAPTURED_BLOB must succeed after URL.revokeObjectURL');
  assert.equal(readRes.payload.mimeType, 'audio/mpeg');
  assert.equal(readRes.payload.size, 4096);

  // 3. Detached new Audio(...) preserves instanceof and emits on play()
  const inst = new env.sandbox.Audio('https://cdn.music.example/track.ogg');
  assert.equal(inst instanceof env.sandbox.Audio, true);
  assert.equal(inst instanceof env.FakeHTMLAudioElement, true);
  await inst.play();
  assert.ok(
    env.emitted.some((e) => e.type === 'PAGE_AUDIO_MEDIA' && e.payload.url === 'https://cdn.music.example/track.ogg'),
    'Detached new Audio() must emit PAGE_AUDIO_MEDIA'
  );

  // 4. Dedicated hosts do NOT emit PAGE_AUDIO_MEDIA
  const sunoEnv = createPageHookAudioSandbox('suno.com', 'https://suno.com/song/1234');
  sunoEnv.FakeURL.createObjectURL(new Blob([mp3Bytes], { type: 'audio/mpeg' }));
  assert.equal(sunoEnv.emitted.some((e) => e.type === 'PAGE_AUDIO_MEDIA'), false);
});

test('tab-media handleResponseHeaders captures audio/vorbis, Content-Disposition octet-stream, media .ogg octet-stream, and skips plain XHR octet-stream', () => {
  const webRequestStore = new Map();
  const tabStreamState = new Map();
  const contentSnapshotByTab = new Map();
  const dismissedByTab = new Map();
  const lastContextByTab = new Map();
  const nudgeTimers = new Map();
  const injectedMainHookByTab = new Map();
  const activeRecordingsByTab = new Map();

  const mgr = createTabMediaManager({
    ext: {
      tabs: { get: async () => null, sendMessage: async () => null },
      action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {} },
      runtime: { sendMessage: async () => {} },
    },
    U,
    Sites,
    B,
    webRequestStore,
    tabStreamState,
    lastContextByTab,
    contentSnapshotByTab,
    dismissedByTab,
    nudgeTimers,
    injectedMainHookByTab,
    activeRecordingsByTab,
    isExtensionOriginUrl: () => false,
    syncRefererRulesForPayload: async () => {},
    ensurePrivateNetworkBlockDnrRules: async () => true,
    fetchViaTab: async () => ({ ok: false }),
  });

  const tabId = 42;
  mgr.handleResponseHeaders({
    tabId,
    url: 'https://cdn.example.com/audio/stream-1',
    statusCode: 200,
    type: 'xmlhttprequest',
    responseHeaders: [
      { name: 'Content-Type', value: 'audio/vorbis' },
      { name: 'Content-Length', value: '50000' },
    ],
  });
  mgr.handleResponseHeaders({
    tabId,
    url: 'https://cdn.example.com/opaque/blob123',
    statusCode: 200,
    type: 'xmlhttprequest',
    responseHeaders: [
      { name: 'Content-Type', value: 'application/octet-stream' },
      { name: 'Content-Disposition', value: 'attachment; filename="song_title.mp3"' },
      { name: 'Content-Length', value: '60000' },
    ],
  });
  mgr.handleResponseHeaders({
    tabId,
    url: 'https://cdn.example.com/sound/effect.ogg',
    statusCode: 200,
    type: 'media',
    responseHeaders: [
      { name: 'Content-Type', value: 'application/octet-stream' },
      { name: 'Content-Length', value: '40000' },
    ],
  });
  mgr.handleResponseHeaders({
    tabId,
    url: 'https://cdn.example.com/opaque/no-hints',
    statusCode: 200,
    type: 'xmlhttprequest',
    responseHeaders: [
      { name: 'Content-Type', value: 'application/octet-stream' },
      { name: 'Content-Length', value: '90000' },
    ],
  });

  const stored = [...(webRequestStore.get(tabId)?.values() || [])];
  assert.ok(stored.some((it) => it.url.endsWith('/stream-1') && it.kind === 'audio' && it.ext === 'ogg'));
  const cdItem = stored.find((it) => it.url.endsWith('/blob123'));
  assert.ok(cdItem && cdItem.kind === 'audio' && cdItem.ext === 'mp3' && cdItem.filename === 'song_title.mp3');
  assert.ok(stored.some((it) => it.url.endsWith('/effect.ogg') && it.kind === 'audio' && it.ext === 'ogg'));
  assert.equal(stored.find((it) => it.url.endsWith('/no-hints')), undefined, 'Plain XHR octet-stream without hints must stay ignored');
});

test('lightbox-view resolves cross-origin tab blob audio to local objectURL and revokes it on cleanup', async () => {
  const prevUrlCreate = URL.createObjectURL;
  const prevUrlRevoke = URL.revokeObjectURL;
  const prevDoc = globalThis.document;
  const createdUrls = [];
  const revokedUrls = [];
  const mountedPlayers = [];
  let resolveCalls = 0;

  const makeEl = () => ({
    hidden: false,
    disabled: false,
    textContent: '',
    href: '',
    className: '',
    style: {},
    dataset: {},
    children: [],
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    focus() {},
  });

  try {
    URL.createObjectURL = () => {
      const u = `blob:chrome-extension://test-ext/local-${createdUrls.length + 1}`;
      createdUrls.push(u);
      return u;
    };
    URL.revokeObjectURL = (u) => {
      revokedUrls.push(u);
    };
    globalThis.document = {
      fullscreenElement: null,
      activeElement: null,
      createElement: () => makeEl(),
    };

    const blobUrl = 'blob:https://music.example/remote-audio-1';
    const item = {
      id: blobUrl,
      kind: 'audio',
      url: blobUrl,
      postUrl: 'https://music.example/track/1',
      ext: 'mp3',
      mimeType: 'audio/mpeg',
      caption: 'Test Track',
    };
    const state = {
      tabId: 7,
      pageUrl: 'https://music.example/track/1',
      lightboxSource: 'gallery',
      lightboxItemId: item.id,
      lightboxIndex: 0,
      lightboxCurrentItem: item,
      lightboxRenderSeq: 0,
      activeLightboxCleanup: null,
      activeLightboxVideoCtrl: null,
      activeLightboxMountedUrl: '',
      favoritesById: new Map(),
      settings: {},
    };
    const lightbox = makeEl();
    const ctrl = createLightboxController({
      U,
      state,
      lightbox,
      lbMediaHost: makeEl(),
      lbSpecs: makeEl(),
      lbKind: makeEl(),
      lbTitle: makeEl(),
      lbPostLink: makeEl(),
      lbQuality: makeEl(),
      lbAudioTrack: makeEl(),
      lbCapturePost: makeEl(),
      lbFav: makeEl(),
      lbCopyUrl: makeEl(),
      lbDelete: makeEl(),
      lbDownload: makeEl(),
      lbPrev: makeEl(),
      lbNext: makeEl(),
      lbClose: makeEl(),
      mode: 'tab',
      ext: { runtime: { sendMessage: async () => ({}) } },
      isSafePreviewSrc: (src) => src.startsWith('blob:chrome-extension://test-ext/'),
      isLiveStreamItem: () => false,
      isMseOnlyItem: () => false,
      isYouTubeVodItem: () => false,
      getSelectedUrlForItem: (it) => it.url,
      getKindLabel: () => 'Áudio',
      buildFallbackNode: () => makeEl(),
      attachImageWithFallback: () => {},
      getFilteredItems: () => [item],
      getFilteredFavorites: () => [],
      getFilteredRecordings: () => [],
      getCachedTabBlobAudio: () => null,
      resolveTabBlobAudio: async (it, u) => {
        resolveCalls++;
        assert.equal(u, blobUrl);
        return { blob: new Blob([makeId3Bytes(2048)], { type: 'audio/mpeg' }), mimeType: 'audio/mpeg', ext: 'mp3' };
      },
      mountCustomAudioPlayer: (it, src) => {
        mountedPlayers.push({ id: it.id, src });
        state.activeLightboxCleanup = () => {};
      },
      syncLightboxDownloadState: () => {},
      syncLightboxRecordButton: () => {},
      populateLightboxQualitySelect: () => {},
      populateLightboxAudioSelect: () => {},
      showToast: () => {},
    });

    ctrl.renderLightboxMedia(item);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(resolveCalls, 1);
    assert.equal(createdUrls.length, 1);
    assert.deepEqual(mountedPlayers, [{ id: item.id, src: createdUrls[0] }]);

    ctrl.cleanupLightboxMedia();
    assert.deepEqual(revokedUrls, createdUrls);
  } finally {
    URL.createObjectURL = prevUrlCreate;
    URL.revokeObjectURL = prevUrlRevoke;
    globalThis.document = prevDoc;
  }
});
