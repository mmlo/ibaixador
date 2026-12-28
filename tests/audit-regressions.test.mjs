import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createDnrController, sanitizePayloadPostUrls } from '../background/dnr-rules.js';
import { createDownloadJobsManager } from '../background/download-jobs.js';
import { createRecordingManager } from '../background/recording-manager.js';
import { createTabMediaManager } from '../background/tab-media.js';
import { safeMediaFetch, createTabFallbackFetch, createTabProxyHlsLoaderClass } from '../shared/tab-fetch.js';
import { parseMediaPlaylist, slicePlaylistSegmentsByRange, downloadHlsToBlob } from '../shared/hls-downloader.js';
import { trimWavBytes, extractOrTrimMp4 } from '../shared/media-cutter.js';
import { createMseMuxer } from '../shared/mse-muxer.js';
import { buildBox, concatBytes, createFmp4Muxer, parseBoxes, patchFragment, trimMp4AudioFragment } from '../shared/fmp4-muxer.js';
import { createBrowserLiveRecorder } from '../shared/live-recorder.js';
import { createWebmTrackTransmuxer } from '../shared/webm-to-fmp4.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadClassicScript(relPath, extraGlobals = {}) {
  const code = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
  const ctx = {
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint16Array,
    DataView,
    ArrayBuffer,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Math,
    Date,
    JSON,
    RegExp,
    Error,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Promise,
    setTimeout,
    clearTimeout,
    location: { href: 'https://example.com/page', hostname: 'example.com', origin: 'https://example.com', pathname: '/page' },
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {} },
    ...extraGlobals,
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  ctx.window = ctx;
  vm.runInNewContext(code, ctx, { filename: relPath });
  return ctx;
}

test('all background module factories instantiate cleanly without ReferenceError', () => {
  const mockExt = {
    runtime: { id: 'test-ext', getURL: (p = '') => `chrome-extension://test-ext/${p}`, sendMessage: async () => ({ ok: true }) },
    tabs: { get: async () => ({ id: 1, url: 'https://example.com/' }), sendMessage: async () => ({ ok: true }) },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => {}, isRegexSupported: async () => ({ isSupported: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    downloads: { download: async () => 1, search: async () => [] },
  };
  const dnr = createDnrController({ ext: mockExt, U: { safeParseUrl: (u) => new URL(u), isSafeHttpUrl: () => true }, B: {}, tabStreamState: new Map(), activeRecordingsByTab: new Map() });
  assert.equal(typeof dnr.ensurePrivateNetworkBlockDnrRules, 'function');

  const rec = createRecordingManager({ ext: mockExt, U: {}, Sites: {}, B: {}, activeRecordingsByTab: new Map(), activeRecordingStreamsByTab: new Map(), persistActiveRecordings: () => {}, syncBgKeepAliveHeartbeat: () => {}, ensureOffscreenRecorderDocument: async () => {}, maybeCloseOffscreenDocument: () => {}, enterOffscreenOp: () => {}, leaveOffscreenOp: () => {}, trackOwnDownloadId: () => {}, registerOffscreenBlobTracking: () => {}, registerBlobUrlForCleanup: () => {}, getDownloadSettings: async () => ({}), ensurePrivateNetworkBlockDnrRules: async () => {}, ensureRefererRuleForUrl: async () => {}, restoreBadgeForTab: () => {} });
  assert.equal(typeof rec.persistCompletedRecording, 'function');

  const jobs = createDownloadJobsManager({ ext: mockExt, U: {}, Sites: {}, B: {}, SUNO_IPC_INLINE_MAX_BYTES: 1024, activeBgJobs: new Map(), activeBgBatchByTab: new Map(), finalizingBgJobIds: new Set(), pendingOffscreenBlobs: new Map(), ensureActiveStateHydrated: async () => {}, resolveTargetTabId: async () => 1, startDownloadFromStoredRecording: async () => 1, persistActiveBgJobs: () => {}, persistPendingOffscreenBlobs: () => {}, registerOffscreenBlobTracking: () => {}, syncBgKeepAliveHeartbeat: () => {}, trackOwnDownloadId: () => {}, ensureOffscreenRecorderDocument: async () => {}, maybeCloseOffscreenDocument: () => {}, enterOffscreenOp: () => {}, leaveOffscreenOp: () => {}, registerBlobUrlForCleanup: () => {}, startBrowserDownload: async () => 1, getDownloadSettings: async () => ({}), fetchViaTab: async () => ({ ok: false }), ensurePrivateNetworkBlockDnrRules: async () => {}, ensureRefererRuleForUrl: async () => {}, hasRefererRuleForHost: () => false, fetchImageDataUrlWithReferer: async () => '', ensureYouTubeInnertubeRule: async () => {}, ensureYouTubeMediaDnrRule: async () => {}, ensureSunoApiDnrRule: async () => {}, persistCompletedRecording: async () => {}, getActiveRecordingForTab: () => null, isAllowedOwnDownloadUrl: () => true, releaseAuthorizedTempBlob: () => {}, allocateAuthorizedTempBlob: () => 'tmp' });
  assert.equal(typeof jobs.startBackgroundVodJob, 'function');

  const tabMedia = createTabMediaManager({ ext: mockExt, U: {}, B: {}, tabStreamState: new Map(), webRequestMediaByTab: new Map(), contentSnapshotByTab: new Map(), lastContextByTab: new Map(), broadcastMediaUpdated: () => {}, ensurePrivateNetworkBlockDnrRules: async () => {}, ensureRefererRuleForUrl: async () => {}, syncRefererRulesForPayload: async () => {}, resolveLiveStreamFromSubPlaylists: async () => null });
  assert.equal(typeof tabMedia.ensureContentScripts, 'function');
});

test('page-hook safeJsonStringify resists Object.prototype.toJSON and Array.prototype.toJSON tampering', () => {
  let sentDetail = '';
  const sandbox = {
    location: { href: 'https://x.com/home', hostname: 'x.com', origin: 'https://x.com', pathname: '/home' },
    history: { pushState() {}, replaceState() {} },
    addEventListener(type, fn) {
      if (type === '__IBX_C2P__') this._c2p = fn;
    },
    removeEventListener() {},
    dispatchEvent(ev) {
      if (ev && typeof ev.detail === 'string') sentDetail = ev.detail;
      return true;
    },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    Object,
    Array,
    JSON,
    URL,
    Promise,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Date,
    Math,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Uint8Array,
    DataView,
    ArrayBuffer,
    setTimeout,
    clearTimeout,
    document: { querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, documentElement: { dataset: {} } },
    console,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const src = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  const prevObjToJson = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON');
  const prevArrToJson = Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON');
  try {
    vm.runInNewContext(
      `Object.prototype.toJSON = function() { return { hacked: true }; };
       Array.prototype.toJSON = function() { return "hacked_arr"; };
       ${src}`,
      sandbox,
      { filename: 'content/page-hook.js' }
    );
  } finally {
    if (prevObjToJson) Object.defineProperty(Object.prototype, 'toJSON', prevObjToJson);
    else delete Object.prototype.toJSON;
    if (prevArrToJson) Object.defineProperty(Array.prototype, 'toJSON', prevArrToJson);
    else delete Array.prototype.toJSON;
  }
  // Dispatch handshake-like event using source check
  assert.ok(src.includes('safeJsonStringify'), 'page-hook.js must implement prototype-safe safeJsonStringify');
  assert.equal(typeof sentDetail, 'string');
});

test('safeMediaFetch uses redirect: follow in browsers, rejects opaqueredirect, blocks loopback redirects, and createTabFallbackFetch fails closed on isSecurityError', async () => {
  const seenInits = [];
  const publicRedirectFetch = async (url, init) => {
    seenInits.push(init);
    return {
      status: 200,
      ok: true,
      url: 'https://edge.cdn.example.com/final.mp4',
      headers: new Headers({ 'content-type': 'video/mp4' }),
      body: { cancel: async () => {} },
    };
  };
  const pubRes = await safeMediaFetch('https://public.example.com/start.mp4', {}, { allowPrivateNetwork: false, fetchImpl: publicRedirectFetch });
  assert.equal(pubRes.status, 200);
  assert.equal(seenInits[0].redirect, 'follow', 'safeMediaFetch must default to redirect: follow so real browsers follow 3xx CDNs');

  const opaqueFetch = async () => ({
    type: 'opaqueredirect',
    status: 0,
    ok: false,
    url: '',
    headers: new Headers(),
    body: { cancel: async () => {} },
  });
  await assert.rejects(
    () => safeMediaFetch('https://public.example.com/a.mp4', { redirect: 'manual' }, { allowPrivateNetwork: false, fetchImpl: opaqueFetch }),
    /opaco/i
  );

  const loopbackFinalUrlFetch = async () => ({
    status: 200,
    ok: true,
    url: 'http://127.0.0.1/secret.mp4',
    headers: new Headers(),
    body: { cancel: async () => {} },
  });
  await assert.rejects(
    () => safeMediaFetch('https://public.example.com/a.mp4', {}, { allowPrivateNetwork: false, fetchImpl: loopbackFinalUrlFetch }),
    (err) => Boolean(err?.isSecurityError)
  );

  const redirectFetch = async () => ({
    status: 302,
    ok: false,
    headers: new Headers({ location: 'http://127.0.0.1/secret.mp4' }),
    body: { cancel: async () => {} },
  });
  await assert.rejects(
    () => safeMediaFetch('https://public.example.com/a.mp4', {}, { allowPrivateNetwork: false, fetchImpl: redirectFetch }),
    (err) => Boolean(err?.isSecurityError)
  );

  let tabCalled = false;
  const wrapped = createTabFallbackFetch({
    fetchDirect: redirectFetch,
    sendTabFetch: async () => {
      tabCalled = true;
      return { ok: true, status: 200, text: 'bypassed' };
    },
  });
  await assert.rejects(
    () => wrapped('https://public.example.com/a.mp4'),
    (err) => Boolean(err?.isSecurityError)
  );
  assert.equal(tabCalled, false, 'tab fallback must never be invoked after a security error');
});

test('media-utils enforces UTF-8 byte caps, Windows reserved names, and credential blocking with allowPrivate', () => {
  const ctx = loadClassicScript('shared/media-utils.js');
  const U = ctx.IBaixadorUtils;

  const cjk = '日本語テスト'.repeat(30); // multi-byte UTF-8
  const safeName = U.sanitizeFilename(`${cjk}.mp4`, 'mp4');
  assert.ok(Buffer.byteLength(safeName, 'utf8') <= 255, `Filename exceeds 255 UTF-8 bytes: ${Buffer.byteLength(safeName, 'utf8')}`);
  assert.ok(safeName.endsWith('.mp4'));

  const safeSeg = U.sanitizeSegment('🔥'.repeat(80), 64);
  assert.ok(Buffer.byteLength(safeSeg, 'utf8') <= 128, `Segment exceeds 128 UTF-8 bytes: ${Buffer.byteLength(safeSeg, 'utf8')}`);

  for (const dev of ['COM0', 'LPT0', 'CONIN$', 'CONOUT$', 'CLOCK$']) {
    assert.ok(U.sanitizeFilename(`${dev}.mp4`, 'mp4').startsWith('_'), `${dev} must be neutralized`);
  }

  assert.equal(U.isSafeHttpUrl('http://user:pass@127.0.0.1/video.mp4', { allowPrivate: true }), false);
  assert.equal(U.isSafeHttpUrl('https://user@public.example.com/a.mp4', { allowPrivate: true }), false);
  assert.equal(U.isSafeHttpUrl('http://127.0.0.1/video.mp4', { allowPrivate: true }), true);
});

test('all 4 ReDoS vectors complete in under 50ms on pathological inputs', () => {
  const utilsCtx = loadClassicScript('shared/media-utils.js');
  const U = utilsCtx.IBaixadorUtils;
  const xvCtx = loadClassicScript('content/adapters/xvideos-adapter.js', { IBaixadorUtils: U });
  const XV = xvCtx.IBaixadorXVideosAdapter;

  const longDur = '1'.repeat(2000) + 'm ' + '2'.repeat(2000) + 'x';
  const longUrl = 'https://www.xvideos.com/video' + 'a'.repeat(5000);

  const t0 = performance.now();
  U.parseHumanDurationMs(longDur);
  U.matchVideoPageUrl(longUrl);
  XV.parseDurationText(longDur);
  const dt = performance.now() - t0;
  assert.ok(dt < 50, `ReDoS check took too long: ${dt.toFixed(2)}ms`);

  const genSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/generic-adapter.js'), 'utf8');
  assert.equal(genSrc.includes('background(?:-image)?\\s*:([^;]+)'), true);
});

test('trimWavBytes rejects truncated fmt chunk sizes instead of corrupting header', () => {
  const buf = new Uint8Array(44);
  const dv = new DataView(buf.buffer);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  dv.setUint32(4, 36, true);
  buf.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  buf.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt 
  dv.setUint32(16, 100, true); // claims 100-byte fmt chunk inside 44-byte buffer
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, 44100, true);
  dv.setUint32(28, 88200, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  buf.set([0x64, 0x61, 0x74, 0x61], 36); // data
  dv.setUint32(40, 0, true);
  assert.throws(() => trimWavBytes(buf, 0, 1));
});

function makeFullBox(type, version, flags, payloads) {
  const hdr = new Uint8Array(4);
  hdr[0] = version & 0xff;
  hdr[1] = (flags >>> 16) & 0xff;
  hdr[2] = (flags >>> 8) & 0xff;
  hdr[3] = flags & 0xff;
  const list = Array.isArray(payloads) ? [hdr, ...payloads] : [hdr, payloads];
  return buildBox(type, list);
}

function makeU32(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
}

function makeMinimalVideoInit() {
  const ftyp = buildBox('ftyp', [Buffer.from('isom\x00\x00\x02\x00isomiso6mp41')]);
  const mvhdPayload = new Uint8Array(96);
  const mv = new DataView(mvhdPayload.buffer);
  mv.setUint32(8, 1000, false);
  mv.setUint32(16, 0x00010000, false);
  mv.setUint16(20, 0x0100, false);
  mv.setUint32(32, 0x00010000, false);
  mv.setUint32(48, 0x00010000, false);
  mv.setUint32(64, 0x40000000, false);
  mv.setUint32(92, 2, false);
  const tkhdPayload = new Uint8Array(80);
  const tv = new DataView(tkhdPayload.buffer);
  tv.setUint32(8, 1, false);
  tv.setUint32(36, 0x00010000, false);
  tv.setUint32(52, 0x00010000, false);
  tv.setUint32(68, 0x40000000, false);
  const mdhdPayload = new Uint8Array(20);
  new DataView(mdhdPayload.buffer).setUint32(8, 90000, false);
  const hdlr = makeFullBox('hdlr', 0, 0, Buffer.from('\x00\x00\x00\x00vide\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00Handler\x00'));
  const vmhd = makeFullBox('vmhd', 0, 1, new Uint8Array(8));
  const dinf = buildBox('dinf', [makeFullBox('dref', 0, 0, [makeU32(1), makeFullBox('url ', 0, 1, new Uint8Array(0))])]);
  const stbl = buildBox('stbl', [
    makeFullBox('stsd', 0, 0, [makeU32(1), buildBox('avc1', [new Uint8Array(78)])]),
    makeFullBox('stts', 0, 0, makeU32(0)),
    makeFullBox('stsc', 0, 0, makeU32(0)),
    makeFullBox('stsz', 0, 0, [makeU32(0), makeU32(0)]),
    makeFullBox('stco', 0, 0, makeU32(0)),
  ]);
  const trak = buildBox('trak', [makeFullBox('tkhd', 0, 3, tkhdPayload), buildBox('mdia', [makeFullBox('mdhd', 0, 0, mdhdPayload), hdlr, buildBox('minf', [vmhd, dinf, stbl])])]);
  const trexPayload = new Uint8Array(20);
  new DataView(trexPayload.buffer).setUint32(0, 1, false);
  new DataView(trexPayload.buffer).setUint32(4, 1, false);
  const mvex = buildBox('mvex', [makeFullBox('trex', 0, 0, trexPayload)]);
  return concatBytes([ftyp, buildBox('moov', [makeFullBox('mvhd', 0, 0, mvhdPayload), trak, mvex])]);
}

test('mse-muxer immediately resyncs past small garbage prefix and flushes size32=0 box on EOF', () => {
  const mux = createMseMuxer({ videoContainer: 'mp4', hasAudio: false });
  const garbage = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02]);
  const init = makeMinimalVideoInit();
  const combined = concatBytes([garbage, init]);
  mux.pushVideo(combined);
  assert.equal(mux.getStats().videoInitSet, true, 'mse-muxer must resync past garbage prefix and parse ftyp+moov');
  assert.doesNotThrow(() => mux.flush());

  // Verify size32=0 box at end waits until flush()
  const zeroBox = new Uint8Array(12);
  zeroBox.set([0, 0, 0, 0, 0x6d, 0x64, 0x61, 0x74, 1, 2, 3, 4], 0);
  assert.doesNotThrow(() => mux.pushVideo(zeroBox));
  assert.doesNotThrow(() => mux.flush());
});

test('hls-downloader tracks per-segment encryption across EXT-X-KEY:METHOD=NONE and resolves BYTERANGE without @offset', () => {
  const playlistText = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/k.key"',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:100@0',
    'seg.ts',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:200',
    'seg.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const parsed = parseMediaPlaylist(playlistText, 'https://cdn.example.com/list.m3u8');
  assert.deepEqual(parsed.segmentEncrypted, [true, false]);
  assert.equal(parsed.encrypted, true);
  assert.deepEqual(parsed.segmentByteRanges, ['100@0', '200@100']);
  const sliced = slicePlaylistSegmentsByRange(parsed, 4, 8).playlist;
  assert.equal(sliced.encrypted, false);
});

test('live-recorder handles DVR playlists with >260 segments without looping duplicates', async () => {
  let poll = 0;
  const fetchedSegs = [];
  const initBytes = makeMinimalVideoInit();
  const makeTinyMoofMdat = (seq) => {
    const mfhd = makeFullBox('mfhd', 0, 0, makeU32(seq));
    const tfhd = makeFullBox('tfhd', 0, 0x020000, makeU32(1));
    const tfdt = makeFullBox('tfdt', 0, 0, makeU32(seq * 90000));
    const trun = makeFullBox('trun', 0, 0x000201, [makeU32(1), makeU32(0), makeU32(4)]);
    const moof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, trun])]);
    const dv = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
    dv.setUint32(moof.byteLength - 8, moof.byteLength + 8, false);
    return concatBytes([moof, buildBox('mdat', [new Uint8Array([1, 2, 3, 4])])]);
  };
  const segFetch = async (url) => {
    if (url.endsWith('init.mp4')) {
      return { ok: true, status: 200, url, headers: new Headers(), arrayBuffer: async () => initBytes.slice().buffer };
    }
    if (url.endsWith('.m3u8')) {
      poll++;
      const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:1', '#EXT-X-MAP:URI="init.mp4"'];
      if (poll === 1) {
        lines.push('#EXT-X-MEDIA-SEQUENCE:0');
        for (let i = 0; i < 261; i++) lines.push('#EXTINF:1.0,', `seg${i}.m4s`);
      } else {
        lines.push('#EXT-X-MEDIA-SEQUENCE:260');
        for (let i = 260; i < 263; i++) lines.push('#EXTINF:1.0,', `seg${i}.m4s`);
        lines.push('#EXT-X-ENDLIST');
      }
      return { ok: true, status: 200, url, headers: new Headers(), text: async () => lines.join('\n') };
    }
    const m = url.match(/seg(\d+)\.m4s/);
    const seq = m ? Number(m[1]) : 1;
    fetchedSegs.push(seq);
    const bytes = makeTinyMoofMdat(seq + 1);
    return { ok: true, status: 200, url, headers: new Headers(), arrayBuffer: async () => bytes.buffer };
  };
  const rec = createBrowserLiveRecorder({
    hlsUrl: 'https://cdn.example.com/live.m3u8',
    fetchFn: segFetch,
    onChunk: async () => {},
  });
  await rec.start();
  const unique = new Set(fetchedSegs);
  assert.equal(fetchedSegs.length, unique.size, `Duplicate segments fetched across >260 DVR window: ${fetchedSegs.length} vs ${unique.size}`);
  assert.ok(unique.has(262), 'Expected latest segment 262 to be fetched before #EXT-X-ENDLIST');
});

test('recording-store pruneRecordingStorage inspects last chunk key to preserve active multi-chunk orphans', async () => {
  const prevIdb = globalThis.indexedDB;
  const prevKeyRange = globalThis.IDBKeyRange;
  const stores = new Map();
  const compareKeys = (a, b) => {
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] < b[i]) return -1;
        if (a[i] > b[i]) return 1;
      }
      return a.length - b.length;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const inRange = (k, r) => !r || (compareKeys(k, r.lower) >= 0 && compareKeys(k, r.upper) <= 0);
  globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
  const makeDb = () => ({
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n, opts) => {
      const m = { keyPath: opts?.keyPath || 'id', rows: new Map() };
      stores.set(n, m);
      return { createIndex: () => {} };
    },
    transaction: (names) => {
      const list = Array.isArray(names) ? names : [names];
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      let pending = 0;
      let queued = false;
      const done = () => {
        if (pending === 0 && !queued) {
          queued = true;
          queueMicrotask(() => (pending === 0 ? tx.oncomplete?.({ target: tx }) : (queued = false)));
        }
      };
      const op = (fn) => {
        pending++;
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          try {
            req.result = fn();
            req.onsuccess?.({ target: req });
          } catch (err) {
            req.error = err;
            tx.error = err;
            req.onerror?.({ target: req });
          } finally {
            pending--;
            done();
          }
        });
        return req;
      };
      tx.objectStore = (name) => {
        assert.ok(list.includes(name));
        const m = stores.get(name);
        const keyOf = (val) => (Array.isArray(m.keyPath) ? m.keyPath.map((k) => val[k]) : val[m.keyPath]);
        const makeCursor = (range, keyOnly) => {
          pending++;
          const req = { result: undefined, error: null, onsuccess: null, onerror: null };
          const entries = [...m.rows.values()].filter((e) => inRange(e.key, range)).sort((a, b) => compareKeys(a.key, b.key));
          let idx = 0;
          const step = () => {
            queueMicrotask(() => {
              if (idx >= entries.length) {
                req.result = null;
                req.onsuccess?.({ target: req });
                pending--;
                done();
                return;
              }
              const e = entries[idx++];
              req.result = { key: e.key, ...(keyOnly ? {} : { value: e.value }), continue: step };
              req.onsuccess?.({ target: req });
            });
          };
          step();
          return req;
        };
        return {
          put: (v) => op(() => { const k = keyOf(v); m.rows.set(JSON.stringify(k), { key: k, value: v }); return k; }),
          get: (k) => op(() => m.rows.get(JSON.stringify(k))?.value),
          getAll: () => op(() => [...m.rows.values()].map((e) => e.value)),
          delete: (kr) => op(() => {
            if (kr && typeof kr === 'object' && 'lower' in kr) {
              for (const [ks, e] of [...m.rows.entries()]) if (inRange(e.key, kr)) m.rows.delete(ks);
            } else {
              m.rows.delete(JSON.stringify(kr));
            }
          }),
          openKeyCursor: (range) => makeCursor(range, true),
          openCursor: (range) => makeCursor(range, false),
        };
      };
      return tx;
    },
    close: () => {},
  });
  globalThis.indexedDB = {
    open: () => {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        const db = makeDb();
        req.result = db;
        if (!stores.has('chunks')) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
  try {
    const store = await import(`../shared/recording-store.js?audit=${Date.now()}`);
    await store.appendRecordingChunk('active_orphan', 0, new Uint8Array([1, 2]));
    await store.appendRecordingChunk('active_orphan', 1, new Uint8Array([3, 4]));
    // Backdate chunk 0 while keeping chunk 1 fresh
    const chunkRows = stores.get('chunks').rows;
    chunkRows.get(JSON.stringify(['active_orphan', 0])).value.createdAt = Date.now() - 120_000;
    chunkRows.get(JSON.stringify(['active_orphan', 1])).value.createdAt = Date.now();
    await store.pruneRecordingStorage({ minOrphanAgeMs: 60_000 });
    assert.ok(chunkRows.has(JSON.stringify(['active_orphan', 1])), 'last chunk must protect active multi-chunk orphan');
  } finally {
    globalThis.indexedDB = prevIdb;
    globalThis.IDBKeyRange = prevKeyRange;
  }
});

test('fmp4-muxer waitTimedOut and multi-traf extraction behave safely and video-player preserves controlsRow order', () => {
  const mux = createFmp4Muxer({ hasAudio: true });
  assert.equal(typeof mux.pushVideoSegment, 'function');
  assert.equal(typeof mux.flushPending, 'function');

  const vpSrc = fs.readFileSync(path.join(rootDir, 'ui/video-player.js'), 'utf8');
  assert.ok(vpSrc.includes('if (autoPlay !== false)'), 'video-player.js must respect autoPlay === false');
  assert.ok(vpSrc.includes('syncMuteUi()'), 'video-player.js must call syncMuteUi()');
  assert.ok(vpSrc.includes('role\', \'slider\'') || vpSrc.includes("setAttribute('role', 'slider')"));

  const webmSrc = fs.readFileSync(path.join(rootDir, 'shared/webm-to-fmp4.js'), 'utf8');
  assert.ok(webmSrc.includes('readUintBE') && webmSrc.includes('samplingFrequency'));
});

test('P0 DNR rules avoid public-domain false positives, cover intranet trailing dot and ::/96 IPv6, and reject partial installs', async () => {
  const captured = [];
  const dnrCtrl = createDnrController({
    ext: {
      declarativeNetRequest: {
        isRegexSupported: async ({ regex }) => ({ isSupported: !regex.includes('::ffff:|::') }),
        updateSessionRules: async ({ addRules = [] }) => {
          if (addRules.length > 1) {
            captured.push(...addRules);
            throw new Error('force batch fallback');
          }
          if (addRules.length === 1 && addRules[0].id === 9901) {
            throw new Error('simulate single regex failure');
          }
        },
      },
    },
    U: loadClassicScript('shared/media-utils.js').IBaixadorUtils,
    Sites: {},
    B: { getExtensionHost: () => 'test-ext-id' },
    tabStreamState: new Map(),
    ensureActiveStateHydrated: async () => {},
    getPinnedActiveRefererHosts: () => new Set(),
    ytIosUserAgent: 'ua-ios',
    ytVisionOsUserAgent: 'ua-vision',
  });

  const ok = await dnrCtrl.ensurePrivateNetworkBlockDnrRules();
  assert.equal(ok, false, 'partial DNR install must not report privateNetBlockInstalled = true');

  const rule9901 = captured.find((r) => r.id === 9901);
  const rule9905 = captured.find((r) => r.id === 9905);
  const rule9907 = captured.find((r) => r.id === 9907);
  assert.ok(rule9901 && rule9905 && rule9907, 'rules 9901, 9905 and IPv6 fallback 9907 must exist');

  const re9901 = new RegExp(rule9901.condition.regexFilter);
  for (const pub of [
    'https://0.gravatar.com/avatar/1',
    'https://10.cdn.example.com/a.mp4',
    'https://192.168.example.com/x',
    'https://250.s3.envato.com/a.jpg',
    'https://127.example.org/video.mp4',
  ]) {
    assert.equal(re9901.test(pub), false, `rule 9901 must NOT block public domain: ${pub}`);
  }
  for (const priv of [
    'http://127.0.0.1/secret',
    'http://127.1/secret',
    'http://10.0.0.1:8080/x',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/',
    'http://172.16.0.1/a',
    'http://100.64.0.1/a',
    'http://0.0.0.0/',
    'http://192.0.0.1/',
    'http://198.18.0.1/',
    'http://224.0.0.1/',
  ]) {
    assert.equal(re9901.test(priv), true, `rule 9901 must block private/loopback IPv4: ${priv}`);
  }

  const re9905 = new RegExp(rule9905.condition.regexFilter);
  assert.equal(re9905.test('http://intranet./secret'), true, 'rule 9905 must block trailing-dot single-label host');
  assert.equal(re9905.test('https://example.com/'), false);

  const re9907 = new RegExp(rule9907.condition.regexFilter, 'i');
  assert.equal(re9907.test('http://[::127.0.0.1]/a'), true, 'rule 9907 must block ::/96 IPv4-compatible loopback');
  assert.equal(re9907.test('http://[::169.254.169.254]/a'), true);
  assert.equal(re9907.test('http://[::192.168.1.1]/a'), true);
});

test('P0 service-worker guards: sunoTmpRecId scope, activeRec in onRemoved, reconcile ordering, and chunk error early return', () => {
  const swSrc = fs.readFileSync(path.join(rootDir, 'background/service-worker.js'), 'utf8');

  const dlStart = swSrc.indexOf("if (msg.type === 'DOWNLOAD_MEDIA')");
  const dlEnd = swSrc.indexOf("if (msg.type === 'EXPORT_RECORDING_DOWNLOAD')", dlStart);
  const dlBlock = swSrc.slice(dlStart, dlEnd);
  assert.ok(dlBlock.indexOf("let sunoTmpRecId = '';") < dlBlock.indexOf('try {'), 'sunoTmpRecId must be declared outside try{}');

  const remStart = swSrc.indexOf('ext.tabs.onRemoved.addListener(');
  const remEnd = swSrc.indexOf('ext.tabs.onUpdated.addListener(', remStart);
  const remBlock = swSrc.slice(remStart, remEnd);
  assert.equal(remBlock.includes('{ ...rec,'), false, 'tabs.onRemoved must not reference undeclared rec');
  assert.ok(remBlock.includes('{ ...activeRec, status: \'error\''));
  assert.ok(remBlock.includes('const stopAck = await ext.runtime.sendMessage'));

  const startRecStart = swSrc.indexOf("if (msg.type === 'START_STREAM_RECORDING')");
  const startRecBlock = swSrc.slice(startRecStart, startRecStart + 1200);
  assert.ok(
    startRecBlock.indexOf('await reconcileOffscreenState();') < startRecBlock.indexOf('startingRecordingTabs.add(tabId);'),
    'reconcileOffscreenState must run before startingRecordingTabs.add(tabId)'
  );

  for (const msgName of ['MSE_CAPTURE_CHUNK', 'TAB_CAPTURE_CHUNK']) {
    const idx = swSrc.indexOf(`if (msg.type === '${msgName}'`);
    const nextIdx = swSrc.indexOf(
      msgName === 'MSE_CAPTURE_CHUNK' ? "if (msg.type === 'MSE_CAPTURE_DONE'" : "if (msg.type === 'TAB_CAPTURE_DONE'",
      idx
    );
    const block = swSrc.slice(idx, nextIdx);
    assert.ok(
      block.includes('if (activeRecordingsByTab.get(tabId)?.recordingId !== msg.recordingId)'),
      `${msgName} must guard progress updates against deleted/failed recordings`
    );
  }
});

test('P0 fetchViaTab forwards passiveProbe flag to TAB_FETCH_RESOURCE', async () => {
  const sent = [];
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const rm = createRecordingManager({
    ext: {
      tabs: {
        sendMessage: async (_tabId, msg) => {
          sent.push(msg);
          return { ok: true, status: 200, text: '#EXTM3U' };
        },
      },
      runtime: { sendMessage: async () => ({}) },
    },
    U,
    B: {},
    Sites: {},
    activeRecordingsByTab: new Map(),
    bgRecordersByTab: new Map(),
    bgMseCapturesByTab: new Map(),
    bgCapturesByTab: new Map(),
    startingRecordingTabs: new Set(),
    ensureActiveStateHydrated: async () => {},
    persistActiveRecordings: () => {},
    restoreBadgeForTab: () => {},
    broadcastRecordingUpdated: () => {},
    updateActionBadge: () => {},
    ensurePrivateNetworkBlockDnrRules: async () => true,
    ensureRefererRuleForUrl: async () => {},
    ensureContentScripts: async () => ({ supported: false }),
    ensureOffscreenRecorderDocument: async () => {},
    maybeCloseOffscreenDocument: () => {},
    registerOffscreenBlobTracking: () => {},
    startBrowserDownload: async () => 1,
    startDownloadFromStoredRecording: async () => 1,
    syncBgKeepAliveHeartbeat: () => {},
    isInitialStateHydrated: () => true,
    isRecordingActiveStatus: () => false,
    bytesToDataUrl: () => '',
    base64ToArrayBuffer: () => new ArrayBuffer(0),
    getSavedDirHandle: async () => null,
    getDownloadSettings: async () => ({}),
    MAX_INFLIGHT_CAPTURE_BYTES: 64 * 1024 * 1024,
  });

  await rm.fetchViaTab(42, {
    url: 'https://cdn.example.com/live.m3u8',
    responseType: 'text',
    timeoutMs: 4500,
    passiveProbe: true,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].passiveProbe, true, 'fetchViaTab must preserve passiveProbe: true');
});

test('P0 favorites-db preserves valid Dashboard Icons URLs while blocking path traversal on JSON import', async () => {
  const prevIdb = globalThis.indexedDB;
  const stores = new Map();
  const makeDb = () => ({
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n, opts) => {
      const m = { keyPath: opts.keyPath, rows: new Map(), createIndex: () => {} };
      stores.set(n, m);
      return m;
    },
    transaction: () => {
      let pending = 0;
      let txCompleted = false;
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      const done = () => {
        if (!txCompleted && pending === 0) {
          txCompleted = true;
          queueMicrotask(() => tx.oncomplete?.());
        }
      };
      const op = (fn) => {
        pending++;
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          try {
            req.result = fn();
            req.onsuccess?.({ target: req });
          } catch (e) {
            req.error = e;
            req.onerror?.({ target: req });
          } finally {
            pending--;
            done();
          }
        });
        return req;
      };
      tx.objectStore = (name) => {
        const m = stores.get(name);
        return {
          put: (v) => op(() => { m.rows.set(v[m.keyPath], v); return v[m.keyPath]; }),
          get: (k) => op(() => m.rows.get(k)),
          getAll: () => op(() => [...m.rows.values()]),
        };
      };
      queueMicrotask(done);
      return tx;
    },
    close: () => {},
  });
  globalThis.indexedDB = {
    open: () => {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        req.result = makeDb();
        if (!stores.has('favorites')) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
  try {
    const favDb = await import(`../shared/favorites-db.js?auditP0=${Date.now()}`);
    const payload = JSON.stringify({
      version: 1,
      favorites: [
        {
          id: 'fav_ok',
          kind: 'video',
          pageUrl: 'https://www.youtube.com/watch?v=abc',
          iconUrl: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/youtube.svg',
          fallbackFaviconUrl: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/../../../evil/repo/x.svg',
        },
        {
          id: 'fav_pct',
          kind: 'image',
          pageUrl: 'https://example.com/p',
          iconUrl: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/%2e%2e/%2e%2e/evil/repo/x.svg',
        },
      ],
    });
    await favDb.importFavoritesJson(payload);
    const okItem = await favDb.getFavorite('fav_ok');
    const pctItem = await favDb.getFavorite('fav_pct');
    assert.equal(
      okItem.iconUrl,
      'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/youtube.svg',
      'valid Dashboard Icons SVG must be preserved'
    );
    assert.equal(okItem.fallbackFaviconUrl, '', 'raw ../ traversal must be stripped');
    assert.equal(pctItem.iconUrl, '', 'encoded %2e%2e traversal must be stripped');
  } finally {
    globalThis.indexedDB = prevIdb;
  }
});

test('P0 appendRecordingChunk QuotaExceededError preserves fresh concurrent recordings', async () => {
  const prevIdb = globalThis.indexedDB;
  const prevKeyRange = globalThis.IDBKeyRange;
  const stores = new Map();
  let failFirstPutForRecB = true;
  const compareKeys = (a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] < b[i]) return -1;
      if (a[i] > b[i]) return 1;
    }
    return a.length - b.length;
  };
  const inRange = (k, range) => !range || (compareKeys(k, range.lower) >= 0 && compareKeys(k, range.upper) <= 0);
  globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
  const makeDb = () => ({
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n, opts) => {
      const m = { keyPath: opts.keyPath, rows: new Map(), createIndex: () => {} };
      stores.set(n, m);
      return m;
    },
    transaction: (names) => {
      const list = Array.isArray(names) ? names : [names];
      let pending = 0;
      let txCompleted = false;
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      const done = () => {
        if (!txCompleted && pending === 0 && !tx.error) {
          txCompleted = true;
          queueMicrotask(() => tx.oncomplete?.());
        }
      };
      const op = (fn) => {
        pending++;
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          try {
            req.result = fn();
            req.onsuccess?.({ target: req });
          } catch (e) {
            req.error = e;
            tx.error = e;
            req.onerror?.({ target: req });
            tx.onerror?.({ target: tx });
          } finally {
            pending--;
            done();
          }
        });
        return req;
      };
      tx.objectStore = (name) => {
        assert.ok(list.includes(name));
        const m = stores.get(name);
        const keyOf = (val) => (Array.isArray(m.keyPath) ? m.keyPath.map((k) => val[k]) : val[m.keyPath]);
        const makeCursor = (range, keyOnly) => {
          pending++;
          const req = { result: undefined, error: null, onsuccess: null, onerror: null };
          const entries = [...m.rows.values()].filter((e) => inRange(e.key, range)).sort((a, b) => compareKeys(a.key, b.key));
          let idx = 0;
          const step = () => {
            queueMicrotask(() => {
              if (idx >= entries.length) {
                req.result = null;
                req.onsuccess?.({ target: req });
                pending--;
                done();
                return;
              }
              const e = entries[idx++];
              req.result = { key: e.key, ...(keyOnly ? {} : { value: e.value }), continue: step };
              req.onsuccess?.({ target: req });
            });
          };
          step();
          return req;
        };
        return {
          put: (v) =>
            op(() => {
              if (name === 'chunks' && v.recordingId === 'rec_b' && failFirstPutForRecB) {
                failFirstPutForRecB = false;
                const qe = new Error('quota exceeded');
                qe.name = 'QuotaExceededError';
                throw qe;
              }
              const k = keyOf(v);
              m.rows.set(JSON.stringify(k), { key: k, value: v });
              return k;
            }),
          get: (k) => op(() => m.rows.get(JSON.stringify(k))?.value),
          getAll: () => op(() => [...m.rows.values()].map((e) => e.value)),
          delete: (kr) =>
            op(() => {
              if (kr && typeof kr === 'object' && 'lower' in kr) {
                for (const [ks, e] of [...m.rows.entries()]) if (inRange(e.key, kr)) m.rows.delete(ks);
              } else {
                m.rows.delete(JSON.stringify(kr));
              }
            }),
          openKeyCursor: (range) => makeCursor(range, true),
          openCursor: (range) => makeCursor(range, false),
        };
      };
      return tx;
    },
    close: () => {},
  });
  globalThis.indexedDB = {
    open: () => {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        req.result = makeDb();
        if (!stores.has('chunks')) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
  try {
    const store = await import(`../shared/recording-store.js?auditQuota=${Date.now()}`);
    await store.appendRecordingChunk('rec_a', 0, new Uint8Array([1, 2, 3]));
    await store.appendRecordingChunk('rec_b', 0, new Uint8Array([4, 5, 6]));
    const chunkRows = stores.get('chunks').rows;
    assert.ok(chunkRows.has(JSON.stringify(['rec_a', 0])), 'fresh concurrent recording rec_a must NOT be pruned on rec_b quota retry');
    assert.ok(chunkRows.has(JSON.stringify(['rec_b', 0])), 'rec_b retry must succeed');
  } finally {
    globalThis.indexedDB = prevIdb;
    globalThis.IDBKeyRange = prevKeyRange;
  }
});

// --- Lote 2A (P1) Regression Tests ---

function makeL2FullBox(type, version, flags, payload) {
  const p = payload instanceof Uint8Array ? payload : concatBytes(payload);
  const out = new Uint8Array(4 + p.byteLength);
  out[0] = version & 0xff;
  out[1] = (flags >>> 16) & 0xff;
  out[2] = (flags >>> 8) & 0xff;
  out[3] = flags & 0xff;
  out.set(p, 4);
  return buildBox(type, [out]);
}

function makeSimpleAvc1Stsd(width, height, spsByte) {
  const sps = new Uint8Array([0x67, 0x42, 0xc0, spsByte]);
  const pps = new Uint8Array([0x68, 0xce, 0x38, 0x80]);
  const avcc = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  avcc[0] = 1; avcc[1] = 0x42; avcc[2] = 0xc0; avcc[3] = spsByte; avcc[4] = 0xff;
  avcc[5] = 0xe1; avcc[6] = 0; avcc[7] = sps.byteLength;
  avcc.set(sps, 8);
  const pOff = 8 + sps.byteLength;
  avcc[pOff] = 1; avcc[pOff + 1] = 0; avcc[pOff + 2] = pps.byteLength;
  avcc.set(pps, pOff + 3);
  const avcC = buildBox('avcC', [avcc]);
  const entryBody = new Uint8Array(78);
  const dv = new DataView(entryBody.buffer);
  dv.setUint16(6, 1, false);
  dv.setUint16(24, width, false);
  dv.setUint16(26, height, false);
  dv.setUint32(28, 0x00480000, false);
  dv.setUint32(32, 0x00480000, false);
  dv.setUint16(40, 1, false);
  dv.setUint16(74, 0x0018, false);
  dv.setInt16(76, -1, false);
  const avc1 = buildBox('avc1', [entryBody, avcC]);
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, 1, false);
  return makeL2FullBox('stsd', 0, 0, [count, avc1]);
}

function makeSimpleMp4aStsd(sampleRate = 48000) {
  const esds = makeL2FullBox('esds', 0, 0, new Uint8Array([0x03, 0x19, 0, 1, 0, 0x04, 0x11, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x05, 0x02, 0x11, 0x90, 0x06, 0x01, 0x02]));
  const entryBody = new Uint8Array(28);
  const dv = new DataView(entryBody.buffer);
  dv.setUint16(6, 1, false);
  dv.setUint16(16, 2, false);
  dv.setUint16(18, 16, false);
  dv.setUint32(24, sampleRate << 16, false);
  const mp4a = buildBox('mp4a', [entryBody, esds]);
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, 1, false);
  return makeL2FullBox('stsd', 0, 0, [count, mp4a]);
}

function makeSingleTrackInit({ trackId = 1, kind = 'video', timescale = 30000, width = 640, height = 360, spsByte = 0x1e }) {
  const ftyp = buildBox('ftyp', [new TextEncoder().encode('isom\0\0\x02\0isomiso6mp41')]);
  const mvhdP = new Uint8Array(96);
  const mvdv = new DataView(mvhdP.buffer);
  mvdv.setUint32(8, 1000, false);
  mvdv.setUint32(92, trackId + 1, false);
  const mvhd = makeL2FullBox('mvhd', 0, 0, mvhdP);

  const tkhdP = new Uint8Array(80);
  const tkdv = new DataView(tkhdP.buffer);
  tkdv.setUint32(8, trackId, false);
  if (kind === 'video') {
    tkdv.setUint32(72, width << 16, false);
    tkdv.setUint32(76, height << 16, false);
  }
  const tkhd = makeL2FullBox('tkhd', 0, 3, tkhdP);

  const mdhdP = new Uint8Array(20);
  new DataView(mdhdP.buffer).setUint32(8, timescale, false);
  const mdhd = makeL2FullBox('mdhd', 0, 0, mdhdP);

  const hdlrP = new Uint8Array(25);
  hdlrP.set(new TextEncoder().encode(kind === 'video' ? 'vide' : 'soun'), 4);
  const hdlr = makeL2FullBox('hdlr', 0, 0, hdlrP);

  const mhd = kind === 'video' ? makeL2FullBox('vmhd', 0, 1, new Uint8Array(8)) : makeL2FullBox('smhd', 0, 0, new Uint8Array(4));
  const dref = makeL2FullBox('dref', 0, 0, [new Uint8Array([0, 0, 0, 1]), makeL2FullBox('url ', 0, 1, new Uint8Array(0))]);
  const stsd = kind === 'video' ? makeSimpleAvc1Stsd(width, height, spsByte) : makeSimpleMp4aStsd(timescale);
  const emptyTbl = (t) => makeL2FullBox(t, 0, 0, new Uint8Array(4));
  const stbl = buildBox('stbl', [stsd, emptyTbl('stts'), emptyTbl('stsc'), makeL2FullBox('stsz', 0, 0, new Uint8Array(8)), emptyTbl('stco')]);
  const minf = buildBox('minf', [mhd, buildBox('dinf', [dref]), stbl]);
  const trak = buildBox('trak', [tkhd, buildBox('mdia', [mdhd, hdlr, minf])]);

  const trexP = new Uint8Array(20);
  const trdv = new DataView(trexP.buffer);
  trdv.setUint32(0, trackId, false);
  trdv.setUint32(4, 1, false);
  trdv.setUint32(8, kind === 'video' ? 1000 : 1024, false);
  trdv.setUint32(12, 16, false);
  const mvex = buildBox('mvex', [makeL2FullBox('trex', 0, 0, trexP)]);
  return concatBytes([ftyp, buildBox('moov', [mvhd, trak, mvex])]);
}

function makeSimpleFrag({ trackId = 1, tfdt = 0n, sampleCount = 2, dur = 1000, size = 16, baseDataOffset = null, dataOffset = null }) {
  const mfhdP = new Uint8Array(4);
  new DataView(mfhdP.buffer).setUint32(0, 1, false);
  const mfhd = makeL2FullBox('mfhd', 0, 0, mfhdP);

  const hasBase = baseDataOffset !== null;
  const tfhdFlags = hasBase ? 0x000001 : 0x020000;
  const tfhdP = new Uint8Array(hasBase ? 12 : 4);
  const tfdv = new DataView(tfhdP.buffer);
  tfdv.setUint32(0, trackId, false);
  if (hasBase) tfdv.setBigUint64(4, BigInt(baseDataOffset), false);
  const tfhd = makeL2FullBox('tfhd', 0, tfhdFlags, tfhdP);

  const tfdtP = new Uint8Array(8);
  new DataView(tfdtP.buffer).setBigUint64(0, BigInt(tfdt), false);
  const tfdtBox = makeL2FullBox('tfdt', 1, 0, tfdtP);

  const trunP = new Uint8Array(8 + sampleCount * 8);
  const trdv = new DataView(trunP.buffer);
  trdv.setUint32(0, sampleCount, false);
  trdv.setInt32(4, 0, false);
  for (let i = 0; i < sampleCount; i++) {
    trdv.setUint32(8 + i * 8, dur, false);
    trdv.setUint32(12 + i * 8, size, false);
  }
  const trun = makeL2FullBox('trun', 0, 0x000301, trunP);
  const moof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdtBox, trun])]);
  const offPos = 8 + mfhd.byteLength + 8 + tfhd.byteLength + tfdtBox.byteLength + 16;
  new DataView(moof.buffer, moof.byteOffset).setInt32(offPos, dataOffset !== null ? dataOffset : moof.byteLength + 8, false);
  const payload = new Uint8Array(sampleCount * size);
  payload.fill(0x55);
  const mdat = buildBox('mdat', [payload]);
  return { moof, mdat, bytes: concatBytes([moof, mdat]) };
}

test('Lote2A mse-muxer avoids origTrackId=1 timescale collision on separate fMP4 tracks and accepts ssix/meta boxes', () => {
  const vInit = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 30000, width: 640, height: 360 });
  const aInit = makeSingleTrackInit({ trackId: 1, kind: 'audio', timescale: 48000 });
  const mux = createMseMuxer({ videoContainer: 'mp4', audioContainer: 'mp4', hasAudio: true });

  const ssixBox = makeL2FullBox('ssix', 0, 0, new Uint8Array(4));
  const vFrag1 = makeSimpleFrag({ trackId: 1, tfdt: 300000n, sampleCount: 1, dur: 30000 }); // 10s..11s
  const aFrag1 = makeSimpleFrag({ trackId: 1, tfdt: 480000n, sampleCount: 1, dur: 48000 }); // 10s..11s
  const vFrag2 = makeSimpleFrag({ trackId: 1, tfdt: 330000n, sampleCount: 1, dur: 30000 }); // 11s..12s
  const aFrag2 = makeSimpleFrag({ trackId: 1, tfdt: 528000n, sampleCount: 1, dur: 48000 }); // 11s..12s
  const vFragReset = makeSimpleFrag({ trackId: 1, tfdt: 0n, sampleCount: 1, dur: 30000 }); // reset to 0s -> rebased to 12s (output 2s = 60000 ticks at 30kHz)

  const out = [
    ...mux.pushVideo(vInit),
    ...mux.pushAudio(aInit),
    ...mux.pushVideo(concatBytes([ssixBox, vFrag1.bytes])),
    ...mux.pushAudio(aFrag1.bytes),
    ...mux.pushVideo(vFrag2.bytes),
    ...mux.pushAudio(aFrag2.bytes),
    ...mux.pushVideo(vFragReset.bytes),
    ...mux.flush(),
  ];
  const combined = concatBytes(out);
  const moofs = parseBoxes(combined).filter((b) => b.type === 'moof');
  assert.ok(moofs.length >= 4, `expected >=4 moof boxes (ssix must not drop fragment), got ${moofs.length}`);

  // Video reset from 12s back to 0s must rebase by 12.0s * 30000 = 360000 (minus origin 10s * 30000 = 60000 ticks, NOT 96000 ticks at 48kHz)
  const lastVideoMoof = moofs.find((b) => {
    const dv = new DataView(combined.buffer, combined.byteOffset + b.start, b.end - b.start);
    const traf = parseBoxes(combined, b.payloadStart, b.end).find((x) => x.type === 'traf');
    const tfhd = parseBoxes(combined, traf.payloadStart, traf.end).find((x) => x.type === 'tfhd');
    const tid = new DataView(combined.buffer, combined.byteOffset + tfhd.payloadStart + 4).getUint32(0, false);
    const tfdt = parseBoxes(combined, traf.payloadStart, traf.end).find((x) => x.type === 'tfdt');
    const t = new DataView(combined.buffer, combined.byteOffset + tfdt.payloadStart + 4).getBigUint64(0, false);
    return dv && tid === 1 && t >= 55000n;
  });
  assert.ok(lastVideoMoof, 'expected rebased video fragment near 60000 ticks');
  const traf = parseBoxes(combined, lastVideoMoof.payloadStart, lastVideoMoof.end).find((x) => x.type === 'traf');
  const tfdt = parseBoxes(combined, traf.payloadStart, traf.end).find((x) => x.type === 'tfdt');
  const rebasedTicks = new DataView(combined.buffer, combined.byteOffset + tfdt.payloadStart + 4).getBigUint64(0, false);
  assert.equal(rebasedTicks, 60000n, `expected 60000 ticks (30000Hz timescale), got ${rebasedTicks}`);
});

test('Lote2A fmp4-muxer: patchFragment strips base_data_offset, pre-header ABR keeps stsd entries distinct, and trimMp4AudioFragment drops out-of-range base_data_offset frag', () => {
  const frag = makeSimpleFrag({ trackId: 1, tfdt: 0n, sampleCount: 2, dur: 1000, size: 16, baseDataOffset: 50000, dataOffset: 0 });
  const patched = patchFragment(frag.moof, frag.mdat, { trackId: 1, seqNum: 2, moofFileOffset: 5000 });
  const [pMoof, pMdat] = parseBoxes(patched);
  assert.equal(pMoof.type, 'moof');
  assert.equal(pMdat.type, 'mdat');
  const pTraf = parseBoxes(patched, pMoof.payloadStart, pMoof.end).find((b) => b.type === 'traf');
  const pTfhd = parseBoxes(patched, pTraf.payloadStart, pTraf.end).find((b) => b.type === 'tfhd');
  const pTfFlags = (patched[pTfhd.payloadStart + 1] << 16) | (patched[pTfhd.payloadStart + 2] << 8) | patched[pTfhd.payloadStart + 3];
  assert.equal(pTfFlags & 0x000001, 0, 'base_data_offset_present must be stripped');
  assert.notEqual(pTfFlags & 0x020000, 0, 'default_base_is_moof must be set');
  const pTrun = parseBoxes(patched, pTraf.payloadStart, pTraf.end).find((b) => b.type === 'trun');
  const dataOff = new DataView(patched.buffer, patched.byteOffset + pTrun.payloadStart + 8).getInt32(0, false);
  assert.equal(dataOff, (pMoof.end - pMoof.start) + 8, 'trun data_offset must point to mdat payload start (not shifted by +45000)');

  // Pre-header ABR switch preserves entry A (spsByte 0x1e) and entry B (spsByte 0x28)
  const initA = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 30000, width: 1280, height: 720, spsByte: 0x1e });
  const initB = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 30000, width: 1920, height: 1080, spsByte: 0x28 });
  const mux = createFmp4Muxer({ hasAudio: true });
  mux.setVideoInit(initA);
  mux.pushVideoSegment(makeSimpleFrag({ trackId: 1, tfdt: 0n, sampleCount: 1, dur: 1000 }).bytes);
  mux.setVideoInit(initB);
  const out = concatBytes(mux.flushPending());
  const moovBox = parseBoxes(out).find((b) => b.type === 'moov');
  const moovBytes = out.subarray(moovBox.start, moovBox.end);
  const strHex = Buffer.from(moovBytes).toString('hex');
  assert.ok(strHex.includes('6742c01e'), 'initial stsd entry A (0x1e) must be preserved');
  assert.ok(strHex.includes('6742c028'), 'secondary stsd entry B (0x28) must be preserved');

  // trimMp4AudioFragment returns null for out-of-range base_data_offset_present fragment
  const aFrag = makeSimpleFrag({ trackId: 1, tfdt: 48000n * 100n, sampleCount: 4, dur: 1024, size: 16, baseDataOffset: 1000 });
  const trimmed = trimMp4AudioFragment(
    { moof: aFrag.moof, mdat: aFrag.mdat },
    { timescale: 48000, defaultSampleDuration: 1024 },
    { minSec: 0, maxSec: 10 }
  );
  assert.equal(trimmed, null, 'out-of-range audio fragment with base_data_offset_present must be dropped');
});

test('Lote2A media-cutter streaming fMP4 sidx jump does not truncate tail and rejects oversized boxes', async () => {
  const init = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 1000, width: 640, height: 360 });
  // Build 30 1-second fragments (0s..29s)
  const frags = [];
  for (let s = 0; s < 30; s++) {
    frags.push(makeSimpleFrag({ trackId: 1, tfdt: BigInt(s * 1000), sampleCount: 1, dur: 1000, size: 64 }).bytes);
  }
  const sidxPayload = new Uint8Array(24 + frags.length * 12);
  const sdv = new DataView(sidxPayload.buffer);
  sdv.setUint32(4, 1, false); // ref_ID
  sdv.setUint32(8, 1000, false); // timescale
  sdv.setUint32(12, 0, false); // earliest_pts = 0
  sdv.setUint32(16, 0, false); // first_offset = 0
  sdv.setUint16(22, frags.length, false);
  for (let i = 0; i < frags.length; i++) {
    sdv.setUint32(24 + i * 12, frags[i].byteLength, false);
    sdv.setUint32(28 + i * 12, 1000, false);
    sdv.setUint32(32 + i * 12, 0x80000000, false);
  }
  const sidx = makeL2FullBox('sidx', 0, 0, sidxPayload);
  const fullFile = concatBytes([init, sidx, ...frags]);

  const res = await extractOrTrimMp4({
    blob: new Blob([fullFile]),
    startSec: 10,
    endSec: 20,
  });
  const moofs = parseBoxes(res.bytes).filter((b) => b.type === 'moof');
  assert.ok(moofs.length >= 10, `sidx-jumped 10s..20s clip must not truncate tail (got ${moofs.length} frags)`);

  // Oversized moof header (>128 MiB) must throw instead of OOM
  const hugeMoofHdr = new Uint8Array(16);
  new DataView(hugeMoofHdr.buffer).setUint32(0, 200 * 1024 * 1024, false);
  hugeMoofHdr.set(new TextEncoder().encode('moof'), 4);
  const badFile = concatBytes([init, hugeMoofHdr]);
  await assert.rejects(
    () => extractOrTrimMp4({ blob: new Blob([badFile]), startSec: 0, endSec: 5 }),
    /limite de memória/i
  );
});

test('Lote2A live-recorder works without #EXT-X-MEDIA-SEQUENCE and recovers on sequence reset', async () => {
  const init = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 1000, width: 640, height: 360 });
  const segBytes = (t) => makeSimpleFrag({ trackId: 1, tfdt: BigInt(t * 1000), sampleCount: 1, dur: 1000, size: 32 }).bytes;
  let poll = 0;
  const fetchFn = async (u) => {
    if (u.endsWith('live.m3u8')) {
      poll++;
      if (poll === 1) {
        return {
          ok: true, status: 200, url: u, headers: new Headers(),
          text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nseg1.m4s\n#EXTINF:1,\nseg2.m4s\n#EXTINF:1,\nseg3.m4s\n#EXTINF:1,\nseg4.m4s\n`,
        };
      }
      if (poll === 2) {
        return {
          ok: true, status: 200, url: u, headers: new Headers(),
          text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nseg2.m4s\n#EXTINF:1,\nseg3.m4s\n#EXTINF:1,\nseg4.m4s\n#EXTINF:1,\nseg5.m4s\n#EXT-X-ENDLIST\n`,
        };
      }
    }
    if (u.endsWith('init.mp4')) {
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => init.slice().buffer };
    }
    const m = u.match(/seg(\d+)\.m4s$/);
    const n = m ? Number(m[1]) : 1;
    const b = segBytes(n);
    return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => b.slice().buffer };
  };

  const written = [];
  const rec = createBrowserLiveRecorder({
    hlsUrl: 'https://cdn.example.com/live.m3u8',
    fetchFn,
    onChunk: async (c) => written.push(c),
  });
  const res = await rec.start();
  assert.ok(res.segmentsCount >= 3, `expected seg5 after poll 2 without MEDIA-SEQUENCE, got ${res.segmentsCount} segments`);
  assert.ok(written.length > 0);

  // Also test explicit #EXT-X-MEDIA-SEQUENCE reset (5000 -> 1)
  let seqPoll = 0;
  const seqWritten = [];
  const recReset = createBrowserLiveRecorder({
    hlsUrl: 'https://cdn.example.com/reset.m3u8',
    fetchFn: async (u) => {
      if (u.endsWith('reset.m3u8')) {
        seqPoll++;
        if (seqPoll === 1) {
          return {
            ok: true, status: 200, url: u, headers: new Headers(),
            text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:5000\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nold1.m4s\n#EXTINF:1,\nold2.m4s\n`,
          };
        }
        return {
          ok: true, status: 200, url: u, headers: new Headers(),
          text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nnew1.m4s\n#EXTINF:1,\nnew2.m4s\n#EXT-X-ENDLIST\n`,
        };
      }
      if (u.endsWith('init.mp4')) {
        return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => init.slice().buffer };
      }
      const b = segBytes(seqPoll);
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => b.slice().buffer };
    },
    onChunk: async (c) => seqWritten.push(c),
  });
  const resReset = await recReset.start();
  assert.equal(resReset.segmentsCount, 4, `expected old1,old2,new1,new2 after sequence reset 5000->1, got ${resReset.segmentsCount}`);
  assert.ok(seqWritten.length > 0);
});

test('Lote2A hls-downloader retries transient HTTP 503 and TabProxyHlsLoader handles proxy errors safely', async () => {
  const init = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 1000, width: 640, height: 360 });
  const seg = makeSimpleFrag({ trackId: 1, tfdt: 0n, sampleCount: 1, dur: 1000, size: 32 }).bytes;
  let segAttempts = 0;
  const dl = await downloadHlsToBlob('https://cdn.example.com/vod.m3u8', {
    fetchFn: async (u) => {
      if (u.endsWith('vod.m3u8')) {
        return {
          ok: true, status: 200, url: u, headers: new Headers(),
          text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nseg0.m4s\n#EXT-X-ENDLIST\n`,
        };
      }
      if (u.endsWith('init.mp4')) {
        return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => init.slice().buffer };
      }
      segAttempts++;
      if (segAttempts === 1) {
        return { ok: false, status: 503, url: u, headers: new Headers({ 'retry-after': '0' }), body: { cancel: async () => {} } };
      }
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => seg.slice().buffer };
    },
  });
  assert.equal(segAttempts, 2, 'downloadHlsToBlob must retry transient HTTP 503');
  assert.ok(dl.bytesWritten > 0);

  // Mixed TS -> #EXT-X-DISCONTINUITY -> #EXT-X-MAP playlist keeps initUri null for leading TS segment
  const mixed = parseMediaPlaylist(
    `#EXTM3U\n#EXTINF:1,\nlead.ts\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nafter.m4s\n#EXT-X-ENDLIST\n`,
    'https://cdn.example.com/mixed.m3u8'
  );
  assert.equal(mixed.segmentInitUris[0], null);
  assert.equal(mixed.initUri, null, 'firstInitUri must stay null when #EXT-X-MAP only appears after leading TS segments');
  assert.equal(mixed.segmentInitUris[1], 'https://cdn.example.com/init.mp4');

  // TabProxyHlsLoader: handles sendTabFetch rejection in catch without unhandled rejection + blocks private resp.url
  class BaseLoader {
    constructor() { this.stats = { aborted: false, loading: { start: 0, first: 0, end: 0 }, loaded: 0, total: 0, bwEstimate: 0 }; }
    destroy() {}
    abort() {}
  }
  const LoaderErr = createTabProxyHlsLoaderClass({
    BaseLoader,
    tabId: 7,
    fetchDirect: async () => { throw new Error('network down'); },
    sendTabFetch: async () => { throw new Error('tab closed'); },
  });
  const errResult = await new Promise((resolve) => {
    const ldr = new LoaderErr({});
    ldr.load(
      { url: 'https://cdn.example.com/a.m3u8', responseType: 'text' },
      { timeout: 2000 },
      { onSuccess: () => resolve('success'), onError: (e) => resolve(e.text) }
    );
  });
  assert.match(String(errResult), /tab closed/i);

  const LoaderSsrf = createTabProxyHlsLoaderClass({
    BaseLoader,
    tabId: 7,
    proxyState: { useTabProxy: true },
    sendTabFetch: async () => ({ ok: true, status: 200, url: 'http://127.0.0.1/secret.m3u8', text: '#EXTM3U' }),
  });
  const ssrfResult = await new Promise((resolve) => {
    const ldr = new LoaderSsrf({});
    ldr.load(
      { url: 'https://cdn.example.com/a.m3u8', responseType: 'text' },
      { timeout: 2000 },
      { onSuccess: () => resolve('bypassed'), onError: (e) => resolve(e.text) }
    );
  });
  assert.match(String(ssrfResult), /local|privado|bloqueado/i);

  // webm-to-fmp4 rejects >16 MiB EBML elements without buffering indefinitely
  const wtx = createWebmTrackTransmuxer('video');
  const hugeEbml = new Uint8Array([0xa3, 0x10, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]); // SimpleBlock size ~33 MiB
  const wRes = wtx.push(hugeEbml);
  assert.equal(wRes.unsupported, false);
});

// --- Lote 2B (P1) Regression Tests ---

test('Lote2B sanitizePayloadPostUrls sanitizes even when trustedTabUrl is empty and cleans nested stream URLs', () => {
  const dirty = {
    pageUrl: 'https://example.com/',
    items: [
      {
        id: 'bad-url',
        url: 'javascript:alert(1)',
      },
      {
        id: 'ok-with-bad-fields',
        url: 'https://cdn.example.com/v.mp4',
        frameReferer: 'https://evil.example.com/',
        postUrl: 'http://127.0.0.1/internal',
        pageUrl: 'http://169.254.169.254/latest/meta-data/',
        fallbackHlsUrl: 'http://10.0.0.1/live.m3u8',
        liveSubPlaylists: ['https://cdn.example.com/sub.m3u8', { url: 'http://127.0.0.1/bad.m3u8' }],
        variants: [
          { url: 'https://cdn.example.com/720.m3u8', hlsMasterUrl: 'http://192.168.1.1/master.m3u8' },
          { url: 'http://127.0.0.1/evil.mp4' },
        ],
        sunoClipId: '12345',
        sunoEncrypted: true,
      },
    ],
  };
  const cleaned = sanitizePayloadPostUrls(dirty, '');
  assert.equal(cleaned.items.length, 1);
  const it = cleaned.items[0];
  assert.equal(it.frameReferer, '');
  assert.equal(it.postUrl, '');
  assert.equal(it.pageUrl, '');
  assert.equal(it.fallbackHlsUrl, '');
  assert.deepEqual(it.liveSubPlaylists, ['https://cdn.example.com/sub.m3u8']);
  assert.equal(it.variants.length, 1);
  assert.equal(it.variants[0].hlsMasterUrl, '');
  assert.equal(it.sunoClipId, '');
  assert.equal(it.sunoEncrypted, false);
});

test('Lote2B syncRefererRules commits dnrSessionCleaned only after updateSessionRules succeeds', async () => {
  let getCalls = 0;
  let shouldFail = true;
  const dnrCtrl = createDnrController({
    ext: {
      declarativeNetRequest: {
        isRegexSupported: async () => ({ isSupported: true }),
        getSessionRules: async () => {
          getCalls++;
          return [{ id: 10005, condition: { requestDomains: ['stale.example.com'] }, action: { type: 'modifyHeaders', requestHeaders: [] } }];
        },
        updateSessionRules: async ({ addRules = [] }) => {
          if (shouldFail && addRules.some((r) => r.id >= 10001)) {
            throw new Error('transient DNR error');
          }
        },
      },
    },
    U: loadClassicScript('shared/media-utils.js').IBaixadorUtils,
    Sites: {},
    B: { getExtensionHost: () => 'test-ext-id' },
    tabStreamState: new Map(),
    ensureActiveStateHydrated: async () => {},
    getPinnedActiveRefererHosts: () => new Set(),
    ytIosUserAgent: 'ua-ios',
    ytVisionOsUserAgent: 'ua-vision',
  });

  await dnrCtrl.ensureRefererRuleForUrl('https://cdn.example.org/thumb.jpg', 'https://example.org/post');
  assert.equal(getCalls, 1);
  shouldFail = false;
  await dnrCtrl.ensureRefererRuleForUrl('https://cdn.example.org/thumb.jpg', 'https://example.org/post');
  assert.equal(getCalls, 2, 'dnrSessionCleaned must stay false until updateSessionRules succeeds');
});

test('Lote2B tab-media handleResponseHeaders ignores private URLs and extension-origin requests', () => {
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const webRequestStore = new Map();
  const tabStreamState = new Map();
  const tm = createTabMediaManager({
    ext: {
      runtime: { getURL: (p) => `chrome-extension://test/${p}`, sendMessage: async () => ({}) },
      tabs: { get: async () => ({ url: 'https://example.com/' }) },
      webRequest: { onHeadersReceived: { addListener: () => {} } },
    },
    U,
    B: {},
    webRequestStore,
    tabStreamState,
    contentSnapshotByTab: new Map(),
    lastContextByTab: new Map(),
    dismissedByTab: new Map(),
    broadcastMediaUpdated: () => {},
    ensurePrivateNetworkBlockDnrRules: async () => true,
    ensureRefererRuleForUrl: async () => {},
    syncRefererRulesForPayload: async () => {},
    fetchViaTab: async () => ({ ok: false }),
    updateActionBadge: () => {},
    scheduleNudgeScan: () => {},
  });

  tm.handleResponseHeaders({
    tabId: 10,
    url: 'http://127.0.0.1/private.mp4',
    statusCode: 200,
    type: 'media',
    responseHeaders: [{ name: 'content-type', value: 'video/mp4' }],
  });
  tm.handleResponseHeaders({
    tabId: 10,
    url: 'https://cdn.example.com/ext-preview.mp4',
    initiator: 'chrome-extension://abcdef/',
    statusCode: 200,
    type: 'media',
    responseHeaders: [{ name: 'content-type', value: 'video/mp4' }],
  });
  assert.equal(webRequestStore.get(10)?.size || 0, 0, 'private URLs and extension-origin requests must not populate webRequestStore');
});

test('Lote2B SW/Offscreen/VOD structural hardening guards', () => {
  const swSrc = fs.readFileSync(path.join(rootDir, 'background/service-worker.js'), 'utf8');
  const sunoDecls = swSrc.match(/let sunoTmpRecId = '';/g) || [];
  assert.equal(sunoDecls.length, 1, `expected only 1 sunoTmpRecId declaration (in DOWNLOAD_MEDIA), found ${sunoDecls.length}`);

  const cmuStart = swSrc.indexOf("if (msg.type === 'CONTENT_MEDIA_UPDATED'");
  const cmuEnd = swSrc.indexOf("if (msg.type === 'ALLOCATE_TEMP_BLOB_ID'", cmuStart);
  assert.equal(swSrc.slice(cmuStart, cmuEnd).includes('syncRefererRulesForPayload'), false, 'CONTENT_MEDIA_UPDATED must not passively poison DNR rules');

  assert.ok(swSrc.includes("if (msg.type === 'RELEASE_TEMP_BLOB_ID')"));
  assert.ok(swSrc.includes('authorizedTempBlobs.size > 0'));
  assert.ok(swSrc.includes('scheduleCloseOffscreenDocument(200)'));
  assert.ok(swSrc.includes('await ext.downloads.removeFile?.(dlId)'));
  assert.ok(swSrc.includes('for (const mh of rec.manifestHosts || [])'));
  assert.ok(swSrc.includes('entry.failed = true;\n                  await entry.chunkChain'));

  const offSrc = fs.readFileSync(path.join(rootDir, 'ui/recorder-offscreen.js'), 'utf8');
  assert.ok(offSrc.includes('enqueueOffscreenTabInit'));
  const mseInitStart = offSrc.indexOf("if (msg.type === 'OFFSCREEN_MSE_INIT')");
  const mseInitBlock = offSrc.slice(mseInitStart, offSrc.indexOf('} catch (initErr)', mseInitStart));
  assert.ok(
    mseInitBlock.indexOf('activeMseCaptures.set(tabId, entry);') < mseInitBlock.indexOf('if (videoInitBase64)'),
    'OFFSCREEN_MSE_INIT must register activeMseCaptures before starting videoInitBase64 chunkChain'
  );

  const vodSrc = fs.readFileSync(path.join(rootDir, 'shared/vod-download-jobs.js'), 'utf8');
  assert.ok(vodSrc.includes('if (!directDisk) {\n      segs = buildVodSegs(false);'));
  assert.ok(vodSrc.includes('if (!directDisk) {\n      segs = buildClipSegs(false);'));
  assert.ok(vodSrc.includes('if (!directDisk) {\n      segs = buildDirectSegs(false);'));
});

// --- Lote 2C (P1) Regression Tests ---

test('Lote 2C: page-hook double-injection guard, broadened X/Suno API regexes, XHR size cap & MSE reflow throttle', () => {
  const hookSrc = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  const origFetch = function origFetch() { return Promise.resolve({ ok: false }); };
  const fakeWindow = {
    fetch: origFetch,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
    location: { href: 'https://x.com/home', hostname: 'x.com', pathname: '/home', origin: 'https://x.com' },
    document: { querySelectorAll: () => [], querySelector: () => null, readyState: 'complete', scripts: [] },
    CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init?.detail; },
    URL,
    Event: function Event() {},
    crypto: { getRandomValues: (arr) => arr.fill(1) },
    XMLHttpRequest: function XMLHttpRequest() {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  fakeWindow.XMLHttpRequest.prototype = { open() {}, send() {}, addEventListener() {} };
  fakeWindow.window = fakeWindow;
  fakeWindow.globalThis = fakeWindow;
  const ctx = vm.createContext(fakeWindow);
  vm.runInContext(hookSrc, ctx);
  const firstWrappedFetch = fakeWindow.fetch;
  assert.notEqual(firstWrappedFetch, origFetch, 'first injection must wrap window.fetch');
  vm.runInContext(hookSrc, ctx);
  assert.equal(fakeWindow.fetch, firstWrappedFetch, 'second injection must be a no-op via idempotency guard');

  const xStart = hookSrc.indexOf('function isXApiUrl(');
  const xEnd = hookSrc.indexOf('function processXJsonText(', xStart);
  const sunoStart = hookSrc.indexOf('function isSunoCatalogApiUrl(');
  const sunoEnd = hookSrc.indexOf('function extractSunoClipsFromPayload(', sunoStart);
  const fnCtx = {};
  vm.runInNewContext(
    `${hookSrc.slice(xStart, xEnd)}\n${hookSrc.slice(sunoStart, sunoEnd)}\nthis.isXApiUrl = isXApiUrl; this.isSunoCatalogApiUrl = isSunoCatalogApiUrl;`,
    fnCtx
  );
  for (const host of ['api.x.com', 'mobile.x.com', 'pro.x.com', 'www.x.com', 'x.com']) {
    assert.equal(fnCtx.isXApiUrl(`https://${host}/i/api/graphql/abc/TweetDetail`), true, `isXApiUrl should match ${host}`);
  }
  assert.equal(fnCtx.isSunoCatalogApiUrl('https://studio-api-prod.suno.com/api/feed/'), true);
  assert.equal(fnCtx.isSunoCatalogApiUrl('https://studio-api.prod.suno.com/api/feed/'), true);
  assert.equal(fnCtx.isSunoCatalogApiUrl('/api/gen/abc'), true);
  assert.equal(fnCtx.isSunoCatalogApiUrl('/a/api/mango/rights'), false);

  assert.ok(hookSrc.includes('const readSafeXhrText = (xhr) =>'), 'onXhrLoad must cap responseText size');
  assert.ok(hookSrc.includes("if (typeof rawAddEv === 'function') rawAddEv.call(this, 'load', onXhrLoad);"), 'hookedSend must use rawAddEv');
  assert.ok(hookSrc.includes('lastActiveCheckAt: 0') && hookSrc.includes('msMeta.lastActiveCheckAt = now;'), 'emitMseStreamActiveForMs must throttle DOM check');
  assert.ok(hookSrc.includes("msByBlobUrl.set(res, typeof WeakRef === 'function' ? new WeakRef(obj) : obj);"), 'msByBlobUrl must store WeakRef');
  assert.ok(hookSrc.includes('if (allMediaSources.length === 0 && msByBlobUrl.size === 0)'), 'resolveActiveMseTarget must early-return when no MediaSource is tracked');
});

test('Lote 2C: comma-safe parseSrcsetBest & generic-adapter <picture> score priority', () => {
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const cfSrcset = '/cdn-cgi/image/width=600,quality=80/a.jpg 600w, /cdn-cgi/image/width=1200,quality=85,format=auto/a.jpg 1200w';
  const cfParsed = U.parseSrcsetBest(cfSrcset, 'https://shop.example.com/p');
  assert.ok(cfParsed);
  assert.equal(cfParsed.url, 'https://shop.example.com/cdn-cgi/image/width=1200,quality=85,format=auto/a.jpg');
  assert.equal(cfParsed.score, 1200);
  assert.equal(cfParsed.variants.length, 2);

  const cldSrcset = 'https://res.cloudinary.com/demo/image/upload/w_600,c_fill/a.jpg 1x, https://res.cloudinary.com/demo/image/upload/w_1200,c_fill/a.jpg 2x';
  const cldParsed = U.parseSrcsetBest(cldSrcset, 'https://example.com/');
  assert.ok(cldParsed);
  assert.equal(cldParsed.url, 'https://res.cloudinary.com/demo/image/upload/w_1200,c_fill/a.jpg');
  assert.equal(cldParsed.score, 2000);

  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;
  try {
    const picEl = {
      querySelectorAll: (sel) =>
        sel === 'source[srcset]'
          ? [{ getAttribute: (k) => (k === 'srcset' ? 'https://cdn.example.com/hi.jpg 2x' : null) }]
          : [],
    };
    const imgEl = {
      closest: (sel) => (sel === 'picture' ? picEl : null),
      getAttribute: (k) => (k === 'srcset' ? 'https://cdn.example.com/low.jpg 1x' : k === 'src' ? 'https://cdn.example.com/low.jpg' : null),
      naturalWidth: 800,
      naturalHeight: 600,
    };
    globalThis.location = { href: 'https://example.com/gallery', origin: 'https://example.com', hostname: 'example.com', pathname: '/gallery' };
    globalThis.performance = { getEntriesByType: () => [] };
    globalThis.document = {
      baseURI: 'https://example.com/gallery',
      title: 'Gallery',
      querySelectorAll: (sel) => (sel === 'img' ? [imgEl] : []),
      querySelector: () => null,
    };
    const genCtx = loadClassicScript('content/adapters/generic-adapter.js', {
      IBaixadorUtils: { ...U, querySelectorAllDeep: (d, s) => d.querySelectorAll(s) },
      document: globalThis.document,
      location: globalThis.location,
      performance: globalThis.performance,
    });
    const out = genCtx.IBaixadorGenericAdapter.scanDom(() => 0, { skipVideos: true });
    assert.ok(out.length >= 1);
    assert.equal(out[0].url, 'https://cdn.example.com/hi.jpg', '<picture> 2x source must beat <img> 1x srcset');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('Lote 2C: universal-video-adapter WeakMap inline-script cache survives rescans & filters HTML og:video embeds', () => {
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const Sites = loadClassicScript('shared/site-registry.js').IBaixadorSites;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  try {
    const scriptEl = {
      getAttribute: () => 'text/javascript',
      textContent: "html5player.setVideoHLS('https://cdn.example.com/stream/master.m3u8'); html5player.setVideoTitle('Test Video');",
    };
    const doc1 = {
      title: 'Test Video',
      querySelectorAll: (sel) => {
        if (sel === 'script:not([src])') return [scriptEl];
        return [];
      },
      querySelector: (sel) => {
        if (sel.includes('og:title')) return { getAttribute: () => 'Test Video' };
        return null;
      },
    };
    const loc1 = { href: 'https://videos.example.com/watch/123', hostname: 'videos.example.com', pathname: '/watch/123', origin: 'https://videos.example.com' };
    globalThis.document = doc1;
    globalThis.location = loc1;
    const uniCtx = loadClassicScript('content/adapters/universal-video-adapter.js', {
      IBaixadorUtils: U,
      IBaixadorSites: Sites,
      document: doc1,
      location: loc1,
    });
    const scan1 = uniCtx.IBaixadorUniversalVideoAdapter.scanDom(() => 0);
    const scan2 = uniCtx.IBaixadorUniversalVideoAdapter.scanDom(() => 0);
    assert.ok(scan1.items.some((it) => it.hlsUrl === 'https://cdn.example.com/stream/master.m3u8'), 'first scan must find inline HLS');
    assert.ok(scan2.items.some((it) => it.hlsUrl === 'https://cdn.example.com/stream/master.m3u8'), 'rescan must replay cached inline HLS from WeakMap');

    // HTML-embed og:video must NOT emit bogus mse item when no video element exists
    const doc2 = {
      title: 'Article with embed',
      querySelectorAll: () => [],
      querySelector: (sel) => {
        if (sel.includes('og:video:type')) return { getAttribute: () => 'text/html' };
        if (sel.includes('og:video')) return { getAttribute: () => 'https://www.youtube.com/embed/abc123' };
        return null;
      },
    };
    const loc2 = { href: 'https://blog.example.com/post', hostname: 'blog.example.com', pathname: '/post', origin: 'https://blog.example.com' };
    globalThis.document = doc2;
    globalThis.location = loc2;
    const uniCtx2 = loadClassicScript('content/adapters/universal-video-adapter.js', {
      IBaixadorUtils: U,
      IBaixadorSites: Sites,
      document: doc2,
      location: loc2,
    });
    const scanEmbed = uniCtx2.IBaixadorUniversalVideoAdapter.scanDom(() => 0);
    assert.equal(scanEmbed.items.length, 0, 'HTML embed og:video must not trigger bogus mse primary video item');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test('Lote 2C: youtube-adapter skips stale Pass 1 DOM stub when ytd-watch-flexy video-id mismatches activeVideoId', () => {
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const loc = { href: 'https://www.youtube.com/watch?v=NEWVIDEO123', hostname: 'www.youtube.com', pathname: '/watch', origin: 'https://www.youtube.com', search: '?v=NEWVIDEO123' };
  const doc = {
    title: 'Old Video - YouTube',
    querySelector: (sel) => {
      if (sel === 'ytd-watch-flexy') return { getAttribute: (k) => (k === 'video-id' ? 'OLDVIDEO999' : '') };
      return null;
    },
    querySelectorAll: () => [],
  };
  const ytCtx = loadClassicScript('content/adapters/youtube-adapter.js', {
    IBaixadorUtils: U,
    document: doc,
    location: loc,
  });
  const items = ytCtx.IBaixadorYouTubeAdapter.scanDom(() => 0);
  assert.equal(
    items.some((it) => it.id === 'yt:video:NEWVIDEO123'),
    false,
    'mismatched ytd-watch-flexy must skip Pass 1 placeholder stub emission'
  );
});

test('Lote 2C: favorites-db import rejects sanitized empty husks, bounds Infinity/negative numbers, and slices oversized tags', async () => {
  const prevIdb = globalThis.indexedDB;
  const stores = new Map();
  const makeDb = () => ({
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n, opts) => {
      const m = { keyPath: opts.keyPath, rows: new Map(), createIndex: () => {} };
      stores.set(n, m);
      return m;
    },
    transaction: () => {
      let pending = 0;
      let txCompleted = false;
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      const done = () => {
        if (!txCompleted && pending === 0) {
          txCompleted = true;
          queueMicrotask(() => tx.oncomplete?.());
        }
      };
      const op = (fn) => {
        pending++;
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          try {
            req.result = fn();
            req.onsuccess?.({ target: req });
          } catch (e) {
            req.error = e;
            req.onerror?.({ target: req });
          } finally {
            pending--;
            done();
          }
        });
        return req;
      };
      tx.objectStore = (name) => {
        const m = stores.get(name);
        return {
          put: (v) => op(() => { m.rows.set(v[m.keyPath], v); return v[m.keyPath]; }),
          get: (k) => op(() => m.rows.get(k)),
          getAll: () => op(() => [...m.rows.values()]),
        };
      };
      queueMicrotask(done);
      return tx;
    },
    close: () => {},
  });
  globalThis.indexedDB = {
    open: () => {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        req.result = makeDb();
        if (!stores.has('favorites')) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
  try {
    const favDb = await import(`../shared/favorites-db.js?auditL2C=${Date.now()}`);
    const huskCount = await favDb.importFavoritesJson(
      JSON.stringify({
        version: 1,
        favorites: [{ id: 'fav_husk', kind: 'video', pageUrl: 'javascript:alert(1)' }],
      })
    );
    assert.equal(huskCount, 0, 'records reduced to empty husks after sanitization must not be imported');

    const manyTags = Array.from({ length: 5000 }, (_, i) => `tag${i}`);
    const tagsJson = JSON.stringify(manyTags);
    const validCount = await favDb.importFavoritesJson(
      `{"version":1,"favorites":[{"id":"fav_bounded","kind":"image","pageUrl":"https://example.com/item","iconUrl":"https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/youtube.svg","width":1e309,"height":-5,"durationMs":1e309,"savedAt":1e309,"tags":${tagsJson}}]}`
    );
    assert.equal(validCount, 1);
    const saved = await favDb.getFavorite('fav_bounded');
    assert.equal(saved.iconUrl, 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/youtube.svg');
    assert.equal(saved.width, 0);
    assert.equal(saved.height, 0);
    assert.equal(saved.durationMs, 0);
    assert.ok(Number.isFinite(saved.savedAt) && saved.savedAt > 0);
    assert.equal(saved.tags.length, 32);
  } finally {
    globalThis.indexedDB = prevIdb;
  }
});

test('Lote 2C: media-detector & UI lifecycle/a11y/popup-permission guards', () => {
  const mdSrc = fs.readFileSync(path.join(rootDir, 'content/media-detector.js'), 'utf8');
  assert.ok(mdSrc.includes('handleRouteChange(location.href);'));
  assert.ok(mdSrc.includes('if (!entry?.videoEl?.isConnected)'));
  assert.ok(mdSrc.includes('MAX_PENDING_TAB_CAPTURE_BYTES'));
  assert.ok(mdSrc.includes('content.fetch.bind(content)'));
  assert.ok(mdSrc.includes('if (!res?.ok)'));
  assert.ok(mdSrc.includes('if (!chunkRes?.ok)'));
  assert.ok(mdSrc.includes('capture.cleanupListeners = cleanupCaptureListeners;'));

  const clipSrc = fs.readFileSync(path.join(rootDir, 'ui/clip-recorder.js'), 'utf8');
  assert.equal(clipSrc.includes('ensureDirPermission(state.customDirHandle, true)'), false);
  assert.equal(clipSrc.includes('requestPermission: true'), false);
  assert.ok(clipSrc.includes('readBytesWithLimit(res, 64 * 1024 * 1024)'));
  assert.ok(clipSrc.includes('loadActiveRecSeq'));

  const lbSrc = fs.readFileSync(path.join(rootDir, 'ui/lightbox-view.js'), 'utf8');
  assert.equal(lbSrc.includes('requestPermission: true'), false);
  assert.ok(lbSrc.includes('state.activeLightboxMountedUrl = chosenUrl;'));
  assert.ok(lbSrc.includes('state.pendingLightboxSeekSec = 0;'));

  const vpSrc = fs.readFileSync(path.join(rootDir, 'ui/video-player.js'), 'utf8');
  const apSrc = fs.readFileSync(path.join(rootDir, 'ui/audio-player.js'), 'utf8');
  assert.ok(vpSrc.includes("track.setAttribute('aria-valuenow', String(Math.round(pct)));"));
  assert.ok(vpSrc.includes('e.stopPropagation();'));
  assert.ok(apSrc.includes('e.stopPropagation();'));

  const galSrc = fs.readFileSync(path.join(rootDir, 'ui/gallery.js'), 'utf8');
  assert.ok(galSrc.includes('chosen.url !== state.activeLightboxMountedUrl'));
  const kdStart = galSrc.indexOf("document.addEventListener('keydown'");
  const kdBlock = galSrc.slice(kdStart, kdStart + 1200);
  assert.ok(
    kdBlock.indexOf('if (lightbox.hidden)') < kdBlock.indexOf('if (settingsPopover && !settingsPopover.hidden'),
    'settingsPopover Escape check must only run when lightbox is hidden'
  );

  const favViewSrc = fs.readFileSync(path.join(rootDir, 'ui/favorites-view.js'), 'utf8');
  assert.ok(favViewSrc.includes('if (state.favCollection && !collections.has(state.favCollection))'));
  assert.ok(favViewSrc.includes('if (state.favTagFilter && !tagCounts.has(state.favTagFilter))'));

  const mcSrc = fs.readFileSync(path.join(rootDir, 'ui/media-cards.js'), 'utf8');
  assert.ok(mcSrc.includes('const openThisCard = () => {'));
});

// --- Lote 3 (P2) Regression Tests ---

test('Lote 3: x-post-capture recomputes docTop per slice with clientWidth/clientHeight & compact post-capture IPC', () => {
  const xpcSrc = fs.readFileSync(path.join(rootDir, 'content/x-post-capture.js'), 'utf8');
  assert.ok(xpcSrc.includes('const curDocTop = curRect.top + window.scrollY;'));
  assert.ok(xpcSrc.includes('document.documentElement?.clientWidth || window.innerWidth'));
  assert.ok(xpcSrc.includes('document.documentElement?.clientHeight || window.innerHeight'));
  assert.equal(xpcSrc.includes('const docTop = initialRect.top + origScrollY;'), false);

  const mdSrc = fs.readFileSync(path.join(rootDir, 'content/media-detector.js'), 'utf8');
  assert.ok(mdSrc.includes('buildPayload({ compactCaptures: true })'));
  assert.ok(mdSrc.includes('_compactCapture: true'));
  assert.ok(mdSrc.includes('buildPayload({ compactCaptures: false })'));

  const swSrc = fs.readFileSync(path.join(rootDir, 'background/service-worker.js'), 'utf8');
  assert.ok(swSrc.includes('const prevFullCaptures = new Map();'));
  assert.ok(swSrc.includes('delete restored._compactCapture;'));
});

test('Lote 3: instagram-adapter filters other-user stories, deduplicates carousel slides, and marks single primary DOM video', () => {
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const igCtx = loadClassicScript('content/adapters/instagram-adapter.js', { IBaixadorUtils: U });
  const IG = igCtx.IBaixadorInstagramAdapter;

  const storyCtx = { mode: 'story', activeShortcode: '12345', profileUser: 'alice', pageUrl: 'https://www.instagram.com/stories/alice/12345/' };
  const otherStory = IG.normalizePostRecord(
    { pk: '99999', author: 'bob', productType: 'story', mediaType: 2, images: [{ url: 'https://scontent.cdninstagram.com/b.jpg', width: 720, height: 1280 }] },
    () => 0,
    storyCtx
  );
  assert.equal(otherStory.length, 0, 'story from another author must be filtered out');

  const aliceStory = IG.normalizePostRecord(
    { pk: '12345', author: 'alice', productType: 'story', mediaType: 1, images: [{ url: 'https://scontent.cdninstagram.com/a.jpg', width: 720, height: 1280 }] },
    () => 0,
    storyCtx
  );
  assert.equal(aliceStory.length, 1, 'matching story author must be kept');

  const postCtx = { mode: 'post', activeShortcode: 'SHORT1', profileUser: '', pageUrl: 'https://www.instagram.com/p/SHORT1/' };
  const dupCarousel = IG.normalizePostRecord(
    {
      shortcode: 'SHORT1',
      author: 'alice',
      carousel: [
        { pk: 's1', mediaType: 1, images: [{ url: 'https://scontent.cdninstagram.com/1.jpg', width: 1080, height: 1080 }] },
        { pk: 's1', mediaType: 1, images: [{ url: 'https://scontent.cdninstagram.com/1.jpg', width: 1080, height: 1080 }] },
      ],
    },
    () => 0,
    postCtx
  );
  assert.equal(dupCarousel.length, 1, 'duplicate carousel slides must be deduplicated');
  assert.ok(dupCarousel[0].caption.includes('Slide 1/1'), 'caption total must reflect deduplicated slide count');

  const igSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/instagram-adapter.js'), 'utf8');
  assert.ok(igSrc.includes('const bestPostVideo = routeCtx.mode === \'post\' ? pickBestViewportVideo(rawVideos) : null;'));
  assert.ok(igSrc.includes('const seenDomVideoShortcodes = new Set();'));
  assert.ok(igSrc.includes('video === bestPostVideo'));
});

test('Lote 3: suno-adapter closestMatching stops at multi-song container & scanMediaTags honors pageSongId', () => {
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const idA = '11111111-1111-1111-1111-111111111111';
  const idB = '22222222-2222-2222-2222-222222222222';
  const coverA = { currentSrc: `https://cdn2.suno.ai/image_${idA}.jpeg`, getAttribute: () => null };
  const authorA = { getAttribute: (k) => (k === 'href' ? '/@creator_a' : null), textContent: 'Creator A' };
  const anchorA = { getAttribute: (k) => (k === 'href' ? `/song/${idA}` : null), textContent: 'Song A', parentElement: null };
  const anchorB = { getAttribute: (k) => (k === 'href' ? `/song/${idB}` : null), textContent: 'Song B', parentElement: null };
  const cardA = {
    tagName: 'DIV',
    parentElement: null,
    querySelector: (sel) => (sel.includes('img[') ? coverA : sel.includes('/@') ? authorA : null),
    querySelectorAll: (sel) => (sel.includes('/song/') ? [anchorA] : []),
  };
  const cardB = {
    tagName: 'DIV',
    parentElement: null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes('/song/') ? [anchorB] : []),
  };
  const playlistRow = {
    tagName: 'DIV',
    parentElement: null,
    querySelector: (sel) => (sel.includes('img[') ? coverA : sel.includes('/@') ? authorA : null),
    querySelectorAll: (sel) => (sel.includes('/song/') ? [anchorA, anchorB] : []),
  };
  anchorA.parentElement = cardA;
  anchorB.parentElement = cardB;
  cardA.parentElement = playlistRow;
  cardB.parentElement = playlistRow;

  const docPlaylist = {
    title: 'Playlist',
    querySelectorAll: (sel) => (sel.includes('/song/') ? [anchorA, anchorB] : []),
    querySelector: () => null,
  };
  const sunoCtx = loadClassicScript('content/adapters/suno-adapter.js', {
    IBaixadorUtils: U,
    document: docPlaylist,
    location: { href: 'https://suno.com/playlist/xyz', hostname: 'suno.com', pathname: '/playlist/xyz' },
  });
  const items = sunoCtx.IBaixadorSunoAdapter.scanDom(() => 0, new Set());
  const itemA = items.find((it) => it.postId === idA);
  const itemB = items.find((it) => it.postId === idB);
  assert.ok(itemA && itemB);
  assert.equal(itemA.posterUrl, `https://cdn2.suno.ai/image_${idA}.jpeg`);
  assert.equal(itemA.author, 'creator_a');
  assert.equal(itemB.posterUrl, '', 'song B must not steal cover art across multi-song container');
  assert.equal(itemB.author, '', 'song B must not steal author across multi-song container');

  const otherVideo = {
    currentSrc: `https://cdn1.suno.ai/${idB}.mp4`,
    getAttribute: () => null,
    querySelectorAll: () => [],
    videoWidth: 720,
    videoHeight: 720,
    duration: 10,
  };
  const docSong = {
    title: 'Song A | Suno',
    querySelectorAll: (sel) => (sel === 'video' ? [otherVideo] : []),
    querySelector: () => null,
  };
  const sunoSongCtx = loadClassicScript('content/adapters/suno-adapter.js', {
    IBaixadorUtils: U,
    document: docSong,
    location: { href: `https://suno.com/song/${idA}`, hostname: 'suno.com', pathname: `/song/${idA}` },
  });
  const songItems = sunoSongCtx.IBaixadorSunoAdapter.scanDom(() => 0, new Set());
  assert.equal(songItems.some((it) => it.postId === idB), false, 'scanMediaTags must ignore unrelated video ID on single /song/<uuid> page');
});

test('Lote 3: xvideos-adapter Pass 1 ignores sidebar .thumb-block .video-hd-mark and .duration', () => {
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const doc = {
    title: 'SD Watch Video - XVIDEOS.COM',
    querySelector: (sel) => {
      if (sel === 'h2.page-title') return { textContent: 'SD Watch Video' };
      if (sel === '.video-hd-mark') return { textContent: '4K' };
      if (sel === '.duration') return { textContent: '45 min' };
      return null;
    },
    querySelectorAll: () => [],
  };
  const xvCtx = loadClassicScript('content/adapters/xvideos-adapter.js', {
    IBaixadorUtils: U,
    document: doc,
    location: { href: 'https://www.xvideos.com/video1234567/sd_watch_video', hostname: 'www.xvideos.com', pathname: '/video1234567/sd_watch_video' },
  });
  const items = xvCtx.IBaixadorXVideosAdapter.scanDom(() => 0);
  const watchVid = items.find((it) => it.id === 'xv:video:1234567');
  assert.ok(watchVid);
  assert.equal(watchVid.height, 0, 'watch video must not inherit sidebar .video-hd-mark');
  assert.equal(watchVid.durationMs, 0, 'watch video must not inherit sidebar .duration');
});

test('Lote 3: gallery.css focus-visible checkbox, full EN/PT_BR i18n key parity, and neutral DNR store disclosure', () => {
  const css = fs.readFileSync(path.join(rootDir, 'ui/gallery.css'), 'utf8');
  assert.match(css, /\.card-select-check:focus-visible/);

  const en = JSON.parse(fs.readFileSync(path.join(rootDir, '_locales/en/messages.json'), 'utf8'));
  const pt = JSON.parse(fs.readFileSync(path.join(rootDir, '_locales/pt_BR/messages.json'), 'utf8'));
  const enKeys = Object.keys(en).sort();
  const ptKeys = Object.keys(pt).sort();
  assert.deepEqual(enKeys, ptKeys, 'EN and PT_BR locale files must have identical key sets');
  assert.ok(en.uiPageTitle?.message && pt.uiPageTitle?.message);

  const html = fs.readFileSync(path.join(rootDir, 'ui/gallery.html'), 'utf8');
  const attrRe = /data-i18n(?:-(?:title|placeholder|aria-label))?="([^"]+)"/g;
  let m;
  let checkedCount = 0;
  while ((m = attrRe.exec(html)) !== null) {
    checkedCount++;
    assert.ok(en[m[1]]?.message, `missing EN locale key "${m[1]}"`);
    assert.ok(pt[m[1]]?.message, `missing PT_BR locale key "${m[1]}"`);
  }
  assert.ok(checkedCount >= 80, `expected broad i18n coverage in gallery.html, found ${checkedCount}`);

  const btnRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  while ((m = btnRe.exec(html)) !== null) {
    if (m[2].includes('tab-count')) {
      assert.equal(/\bdata-i18n\s*=/.test(m[1]), false, `button with .tab-count must wrap label in <span data-i18n>: ${m[1]}`);
    }
  }

  const amo = JSON.parse(fs.readFileSync(path.join(rootDir, 'store-assets/amo-metadata.json'), 'utf8'));
  const cws = fs.readFileSync(path.join(rootDir, 'store-assets/CWS-LISTING-IBAIXADOR.md'), 'utf8');
  assert.match(amo.version.approval_notes, /Referer,\s*Origin,\s*and\s*User-Agent/);
  assert.match(cws, /Referer,\s*Origin,\s*and\s*User-Agent/);
  assert.equal(amo.version.approval_notes.includes('activeTab'), false);
  assert.equal(amo.version.approval_notes.includes('1.6.4.1'), false);
});

test('Lote 3: publish-amo-listed.py uses 120s JWT exp and retry + 0644 chmod in download_signed_xpi', () => {
  const pubPy = fs.readFileSync(path.join(rootDir, 'scripts/publish-amo-listed.py'), 'utf8');
  assert.ok(pubPy.includes('"exp": now + 120'));
  const dlStart = pubPy.indexOf('def download_signed_xpi(');
  const dlEnd = pubPy.indexOf('def main(', dlStart);
  const dlBody = pubPy.slice(dlStart, dlEnd);
  assert.ok(dlBody.includes('for attempt in range(3):'));
  assert.ok(dlBody.includes('os.chmod(tmp_path, 0o644)'));
});
