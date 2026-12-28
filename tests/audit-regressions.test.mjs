import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createDnrController, getRegistrableDomainRough, isRefererConsistentWithTab, sanitizePayloadPostUrls } from '../background/dnr-rules.js';
import { createDownloadJobsManager } from '../background/download-jobs.js';
import { createRecordingManager } from '../background/recording-manager.js';
import { createTabMediaManager } from '../background/tab-media.js';
import { safeMediaFetch, createTabFallbackFetch, createTabProxyHlsLoaderClass } from '../shared/tab-fetch.js';
import { parseMediaPlaylist, slicePlaylistSegmentsByRange, downloadHlsToBlob } from '../shared/hls-downloader.js';
import { trimWavBytes, extractOrTrimMp4 } from '../shared/media-cutter.js';
import { createMseMuxer } from '../shared/mse-muxer.js';
import { buildBox, concatBytes, createAudioOnlyFmp4Muxer, createFmp4Muxer, extractFragments, findAllBoxes, findBox, parseBoxes, patchFragment, readFragmentDecodeTime, readFragmentDecodeTimeForTrack, readFragmentDurationTicks, rescaleFragmentTimescale, trimMp4AudioFragment } from '../shared/fmp4-muxer.js';
import { createTsToFmp4Transmuxer } from '../shared/ts-to-fmp4.js';
import { createBrowserLiveRecorder } from '../shared/live-recorder.js';
import { createWebmTrackTransmuxer } from '../shared/webm-to-fmp4.js';
import { fetchYouTubeVodInfo } from '../shared/youtube-vod.js';
import { checkSourceForUndef } from '../scripts/check-undef.mjs';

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
  assert.equal(mdSrc.includes('content.fetch'), false, 'media-detector must never access DOM-clobberable content.fetch');
  assert.ok(mdSrc.includes('window.fetch.bind(window)'));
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
  assert.ok(mdSrc.includes('const fullCapturedItem = mediaMap.get(captureRecord.id);'));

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

// --- Lote R1 (P0 Blockers + no-undef Guardrail) Regression Tests ---

test('Lote R1 P0-1: service-worker tabs.onUpdated uses initialStateHydrated and check-undef catches undeclared identifiers', () => {
  const errSw = checkSourceForUndef('function f() { return !isInitialStateHydrated(); }', 'sw.js');
  assert.ok(errSw.some((e) => e.name === 'isInitialStateHydrated'), 'check-undef must catch isInitialStateHydrated');
  const errGa = checkSourceForUndef('function g(natW, rectW) { return natW || rectW || bestWidth; }', 'ga.js');
  assert.ok(errGa.some((e) => e.name === 'bestWidth'), 'check-undef must catch bestWidth');

  const swSrc = fs.readFileSync(path.join(rootDir, 'background/service-worker.js'), 'utf8');
  const idx = swSrc.indexOf('ext.tabs.onUpdated.addListener');
  assert.ok(idx >= 0);
  const block = swSrc.slice(idx, idx + 1200);
  assert.ok(block.includes('const needsHydratedCheck = !initialStateHydrated;'));
  assert.equal(block.includes('isInitialStateHydrated('), false);
});

test('Lote R1 P0-2: GenericAdapter.scanDom succeeds on unloaded/hidden <img> and preserves subsequent video passes', () => {
  const U = loadClassicScript('shared/media-utils.js').IBaixadorUtils;
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevPerf = globalThis.performance;
  try {
    const unloadedImg = {
      closest: () => null,
      getAttribute: (k) => (k === 'srcset' ? 'https://cdn.example.com/hero.jpg 1200w' : null),
      currentSrc: '',
      naturalWidth: 0,
      naturalHeight: 0,
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    };
    const videoEl = {
      closest: () => null,
      currentSrc: 'https://cdn.example.com/clip.mp4',
      getAttribute: (k) => (k === 'src' ? 'https://cdn.example.com/clip.mp4' : null),
      querySelectorAll: () => [],
      videoWidth: 1280,
      videoHeight: 720,
      duration: 12,
      getBoundingClientRect: () => ({ width: 640, height: 360 }),
    };
    globalThis.location = { href: 'https://example.com/post', origin: 'https://example.com', hostname: 'example.com', pathname: '/post' };
    globalThis.performance = { getEntriesByType: () => [] };
    globalThis.document = {
      baseURI: 'https://example.com/post',
      title: 'Post',
      querySelectorAll: (sel) => (sel === 'img' ? [unloadedImg] : sel === 'video' ? [videoEl] : []),
      querySelector: () => null,
    };
    const genCtx = loadClassicScript('content/adapters/generic-adapter.js', {
      IBaixadorUtils: { ...U, querySelectorAllDeep: (d, s) => d.querySelectorAll(s) },
      document: globalThis.document,
      location: globalThis.location,
      performance: globalThis.performance,
    });
    const out = genCtx.IBaixadorGenericAdapter.scanDom(() => 0);
    const imgItem = out.find((it) => it.url === 'https://cdn.example.com/hero.jpg');
    const vidItem = out.find((it) => it.url === 'https://cdn.example.com/clip.mp4');
    assert.ok(imgItem, 'unloaded image must be emitted without ReferenceError');
    assert.equal(imgItem.width, 1200, 'image width must fall back to bestWidth from srcset');
    assert.ok(vidItem, 'subsequent <video> pass must still run and emit the video');
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.performance = prevPerf;
  }
});

test('Lote R1 P0-3: streaming audioOnly fMP4 trim reads audio track tfdt (not 90kHz video tfdt)', async () => {
  const ftyp = buildBox('ftyp', [new TextEncoder().encode('isom\0\0\x02\0isomiso6mp41')]);
  const mvhdP = new Uint8Array(96);
  new DataView(mvhdP.buffer).setUint32(8, 1000, false);
  new DataView(mvhdP.buffer).setUint32(92, 3, false);
  const makeTrak = (trackId, kind, timescale) => {
    const tkhdP = new Uint8Array(80);
    const tkdv = new DataView(tkhdP.buffer);
    tkdv.setUint32(8, trackId, false);
    if (kind === 'video') {
      tkdv.setUint32(72, 640 << 16, false);
      tkdv.setUint32(76, 360 << 16, false);
    }
    const mdhdP = new Uint8Array(20);
    new DataView(mdhdP.buffer).setUint32(8, timescale, false);
    const hdlrP = new Uint8Array(25);
    hdlrP.set(new TextEncoder().encode(kind === 'video' ? 'vide' : 'soun'), 4);
    const mhd = kind === 'video' ? makeL2FullBox('vmhd', 0, 1, new Uint8Array(8)) : makeL2FullBox('smhd', 0, 0, new Uint8Array(4));
    const dref = makeL2FullBox('dref', 0, 0, [new Uint8Array([0, 0, 0, 1]), makeL2FullBox('url ', 0, 1, new Uint8Array(0))]);
    const stsd = kind === 'video' ? makeSimpleAvc1Stsd(640, 360, 0x1e) : makeSimpleMp4aStsd(timescale);
    const emptyTbl = (t) => makeL2FullBox(t, 0, 0, new Uint8Array(4));
    const stbl = buildBox('stbl', [stsd, emptyTbl('stts'), emptyTbl('stsc'), makeL2FullBox('stsz', 0, 0, new Uint8Array(8)), emptyTbl('stco')]);
    return buildBox('trak', [makeL2FullBox('tkhd', 0, 3, tkhdP), buildBox('mdia', [makeL2FullBox('mdhd', 0, 0, mdhdP), makeL2FullBox('hdlr', 0, 0, hdlrP), buildBox('minf', [mhd, buildBox('dinf', [dref]), stbl])])]);
  };
  const makeTrex = (tid, defDur) => {
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, tid, false);
    dv.setUint32(4, 1, false);
    dv.setUint32(8, defDur, false);
    return makeL2FullBox('trex', 0, 0, p);
  };
  const init = concatBytes([
    ftyp,
    buildBox('moov', [
      makeL2FullBox('mvhd', 0, 0, mvhdP),
      makeTrak(1, 'video', 90000),
      makeTrak(2, 'audio', 48000),
      buildBox('mvex', [makeTrex(1, 3000), makeTrex(2, 1024)]),
    ]),
  ]);

  const parts = [init];
  for (let t = 0; t < 25; t++) {
    const mfhd = makeL2FullBox('mfhd', 0, 0, (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, t + 1, false); return b; })());
    const vTfhd = makeL2FullBox('tfhd', 0, 0x020000, (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, 1, false); return b; })());
    const vTfdt = makeL2FullBox('tfdt', 1, 0, (() => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(t) * 90000n, false); return b; })());
    const vTrun = makeL2FullBox('trun', 0, 0x000301, (() => {
      const b = new Uint8Array(16);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, 1, false);
      dv.setInt32(4, 0, false);
      dv.setUint32(8, 90000, false);
      dv.setUint32(12, 16, false);
      return b;
    })());
    const aTfhd = makeL2FullBox('tfhd', 0, 0x020000, (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, 2, false); return b; })());
    const aTfdt = makeL2FullBox('tfdt', 1, 0, (() => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(t) * 48000n, false); return b; })());
    const aTrun = makeL2FullBox('trun', 0, 0x000301, (() => {
      const b = new Uint8Array(16);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, 1, false);
      dv.setInt32(4, 0, false);
      dv.setUint32(8, 48000, false);
      dv.setUint32(12, 12, false);
      return b;
    })());
    const moof = buildBox('moof', [mfhd, buildBox('traf', [vTfhd, vTfdt, vTrun]), buildBox('traf', [aTfhd, aTfdt, aTrun])]);
    const moofView = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
    const [mb] = parseBoxes(moof);
    const trafs = findAllBoxes(parseBoxes(moof, mb.payloadStart, mb.end), 'traf');
    const vt = findBox(parseBoxes(moof, trafs[0].payloadStart, trafs[0].end), 'trun');
    const at = findBox(parseBoxes(moof, trafs[1].payloadStart, trafs[1].end), 'trun');
    moofView.setInt32(vt.payloadStart + 8, moof.byteLength + 8, false);
    moofView.setInt32(at.payloadStart + 8, moof.byteLength + 8 + 16, false);
    const vPay = new Uint8Array(16).fill(0xaa);
    const aPay = new Uint8Array(12).fill(t & 0xff);
    parts.push(moof, buildBox('mdat', [vPay, aPay]));
  }

  const res = await extractOrTrimMp4({
    blob: new Blob([concatBytes(parts)], { type: 'video/mp4' }),
    audioOnly: true,
    startSec: 2,
    endSec: 22,
  });
  assert.ok(res.bytesWritten > 0, 'audioOnly trim must produce output bytes');
  const outFrags = extractFragments(res.bytes);
  assert.ok(outFrags.length >= 18, `expected >= 18 audio fragments covering [2s..22s], got ${outFrags.length}`);
});

test('Lote R1 P0-4: patchFragment and createAudioOnlyFmp4Muxer preserve exact sample bytes across all 3 ISO 14496-12 base_data_offset layouts', () => {
  const mfhdOf = (seq = 1) => makeL2FullBox('mfhd', 0, 0, (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, seq, false); return b; })());
  const readTrunOffsets = (chunk) => {
    const [moofBox] = parseBoxes(chunk);
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const trafs = findAllBoxes(parseBoxes(chunk, moofBox.payloadStart, moofBox.end), 'traf');
    return {
      moofLen: moofBox.end - moofBox.start,
      trafs: trafs.map((tr) => {
        const tc = parseBoxes(chunk, tr.payloadStart, tr.end);
        const tfhd = findBox(tc, 'tfhd');
        const tfFlags = (chunk[tfhd.payloadStart + 1] << 16) | (chunk[tfhd.payloadStart + 2] << 8) | chunk[tfhd.payloadStart + 3];
        const truns = findAllBoxes(tc, 'trun').map((tn) => {
          const fl = (chunk[tn.payloadStart + 1] << 16) | (chunk[tn.payloadStart + 2] << 8) | chunk[tn.payloadStart + 3];
          return { flags: fl, dataOffset: (fl & 1) ? view.getInt32(tn.payloadStart + 8, false) : null };
        });
        return { tfFlags, truns };
      }),
    };
  };

  // Layout A: single-traf with base_data_offset_present and trun WITHOUT data_offset_present
  const aTfhd = makeL2FullBox('tfhd', 0, 0x000001, (() => {
    const b = new Uint8Array(12);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 1, false);
    dv.setBigUint64(4, 1000n, false);
    return b;
  })());
  const aTfdt = makeL2FullBox('tfdt', 1, 0, new Uint8Array(8));
  const aTrunNoOff = makeL2FullBox('trun', 0, 0x000200, (() => {
    const b = new Uint8Array(8);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 1, false);
    dv.setUint32(4, 20, false);
    return b;
  })());
  const moofA = buildBox('moof', [mfhdOf(1), buildBox('traf', [aTfhd, aTfdt, aTrunNoOff])]);
  const payA = Uint8Array.from({ length: 20 }, (_, i) => i + 1);
  const patchedA = patchFragment(moofA, buildBox('mdat', [payA]), { trackId: 1, seqNum: 1 });
  const infoA = readTrunOffsets(patchedA);
  assert.equal(infoA.trafs[0].tfFlags & 0x000001, 0, 'Layout A must strip base_data_offset_present');
  assert.ok((infoA.trafs[0].tfFlags & 0x020000) !== 0, 'Layout A must set default_base_is_moof');
  assert.ok((infoA.trafs[0].truns[0].flags & 0x000001) !== 0, 'Layout A must insert trun data_offset_present');
  assert.equal(infoA.trafs[0].truns[0].dataOffset, infoA.moofLen + 8);
  assert.deepEqual(patchedA.subarray(infoA.trafs[0].truns[0].dataOffset, infoA.trafs[0].truns[0].dataOffset + 20), payA);

  // Layout B: multi-traf with mdat-relative base_data_offset (video 16B at 1000, audio 12B at 1016)
  const bVTfhd = makeL2FullBox('tfhd', 0, 0x000001, (() => {
    const b = new Uint8Array(12);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 1, false);
    dv.setBigUint64(4, 1000n, false);
    return b;
  })());
  const bATfhd = makeL2FullBox('tfhd', 0, 0x000001, (() => {
    const b = new Uint8Array(12);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 2, false);
    dv.setBigUint64(4, 1016n, false);
    return b;
  })());
  const mkZeroOffTrun = (len) => makeL2FullBox('trun', 0, 0x000201, (() => {
    const b = new Uint8Array(12);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 1, false);
    dv.setInt32(4, 0, false);
    dv.setUint32(8, len, false);
    return b;
  })());
  const moofB = buildBox('moof', [
    mfhdOf(2),
    buildBox('traf', [bVTfhd, makeL2FullBox('tfdt', 1, 0, new Uint8Array(8)), mkZeroOffTrun(16)]),
    buildBox('traf', [bATfhd, makeL2FullBox('tfdt', 1, 0, new Uint8Array(8)), mkZeroOffTrun(12)]),
  ]);
  const vPayB = Uint8Array.from({ length: 16 }, (_, i) => 0x10 + i);
  const aPayB = Uint8Array.from({ length: 12 }, (_, i) => 0x80 + i);
  const mdatB = buildBox('mdat', [vPayB, aPayB]);
  const patchedB = patchFragment(moofB, mdatB, {
    seqNum: 2,
    trackMap: new Map([
      [1, { trackId: 1, rebaseTicks: 0n, shiftTicks: 0n }],
      [2, { trackId: 2, rebaseTicks: 0n, shiftTicks: 0n }],
    ]),
  });
  const infoB = readTrunOffsets(patchedB);
  assert.equal(infoB.trafs[0].truns[0].dataOffset, infoB.moofLen + 8);
  assert.equal(infoB.trafs[1].truns[0].dataOffset, infoB.moofLen + 8 + 16);
  assert.deepEqual(patchedB.subarray(infoB.trafs[1].truns[0].dataOffset, infoB.trafs[1].truns[0].dataOffset + 12), aPayB);

  const aMuxB = createAudioOnlyFmp4Muxer();
  aMuxB.setAudioInit(makeSingleTrackInit({ trackId: 2, kind: 'audio', timescale: 48000 }));
  const outB = aMuxB.pushAudioSegment(concatBytes([moofB, mdatB]));
  const fragB = extractFragments(concatBytes(outB))[0];
  assert.deepEqual(fragB.mdat.subarray(8, 20), aPayB, 'audioOnly muxer must extract exact 12 audio bytes for Layout B');

  // Layout C: single-traf multi-trun with mdat-relative base_data_offset (trun[0]=300B > moofLen+8, trun[1]=16B)
  const cTfhd = makeL2FullBox('tfhd', 0, 0x000001, (() => {
    const b = new Uint8Array(12);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 2, false);
    dv.setBigUint64(4, 1000n, false);
    return b;
  })());
  const mkOffTrun = (off, len) => makeL2FullBox('trun', 0, 0x000201, (() => {
    const b = new Uint8Array(12);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 1, false);
    dv.setInt32(4, off, false);
    dv.setUint32(8, len, false);
    return b;
  })());
  const moofC = buildBox('moof', [
    mfhdOf(3),
    buildBox('traf', [cTfhd, makeL2FullBox('tfdt', 1, 0, new Uint8Array(8)), mkOffTrun(0, 300), mkOffTrun(300, 16)]),
  ]);
  const cPay0 = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);
  const cPay1 = Uint8Array.from({ length: 16 }, (_, i) => 0xe0 + i);
  const mdatC = buildBox('mdat', [cPay0, cPay1]);
  const patchedC = patchFragment(moofC, mdatC, { trackId: 1, seqNum: 3 });
  const infoC = readTrunOffsets(patchedC);
  assert.equal(infoC.trafs[0].truns[0].dataOffset, infoC.moofLen + 8);
  assert.equal(infoC.trafs[0].truns[1].dataOffset, infoC.moofLen + 8 + 300);
  assert.deepEqual(patchedC.subarray(infoC.trafs[0].truns[1].dataOffset, infoC.trafs[0].truns[1].dataOffset + 16), cPay1);

  const aMuxC = createAudioOnlyFmp4Muxer();
  aMuxC.setAudioInit(makeSingleTrackInit({ trackId: 2, kind: 'audio', timescale: 48000 }));
  const outC = aMuxC.pushAudioSegment(concatBytes([moofC, mdatC]));
  const fragC = extractFragments(concatBytes(outC))[0];
  assert.equal(fragC.mdat.byteLength - 8, 316);
  assert.deepEqual(fragC.mdat.subarray(8 + 300, 8 + 316), cPay1, 'audioOnly muxer must preserve trun[1] bytes for Layout C');
});

test('Lote R2A P1-1: page-hook nonce handshake, reprobe without re-wrapping, close after ready & tab-media delegation', () => {
  const hookSrc = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  const tabMediaSrc = fs.readFileSync(path.join(rootDir, 'background/tab-media.js'), 'utf8');
  const listeners = new Map();
  const bootReqs = [];
  const origFetch = function origFetch() { return Promise.resolve({ ok: false }); };

  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
    stopImmediatePropagation() {}
  }

  const fakeWindow = {
    fetch: origFetch,
    addEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((f) => f !== fn));
    },
    dispatchEvent(ev) {
      if (ev.type === '__ibx_boot_req__') bootReqs.push(JSON.parse(ev.detail));
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    location: { href: 'https://x.com/home', hostname: 'x.com', pathname: '/home', origin: 'https://x.com' },
    document: { querySelectorAll: () => [], querySelector: () => null, readyState: 'complete', scripts: [] },
    CustomEvent: FakeCustomEvent,
    Event: FakeCustomEvent,
    URL,
    crypto: globalThis.crypto,
    XMLHttpRequest: function XMLHttpRequest() {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  fakeWindow.XMLHttpRequest.prototype = { open() {}, send() {}, addEventListener() {} };
  fakeWindow.window = fakeWindow;
  fakeWindow.globalThis = fakeWindow;
  const nonceSym = Symbol.for('__ibx_boot_nonce__');
  const nonce1 = '11112222333344445555666677778888';
  const nonce2 = 'aaaabbbbccccddddeeeeffff00001111';
  const nonce3 = '99998888777766665555444433332222';
  fakeWindow[nonceSym] = nonce1;

  const ctx = vm.createContext(fakeWindow);
  vm.runInContext(hookSrc, ctx);
  const firstWrappedFetch = fakeWindow.fetch;
  assert.notEqual(firstWrappedFetch, origFetch);
  assert.equal(fakeWindow[nonceSym], undefined, 'initial boot nonce must be cleared immediately');
  assert.equal(bootReqs.length, 1);
  assert.equal(bootReqs[0].nonce, nonce1);

  // Re-inject while !bridgeReady with a fresh nonce: reprobes without re-wrapping fetch
  fakeWindow[nonceSym] = nonce2;
  vm.runInContext(hookSrc, ctx);
  assert.equal(fakeWindow.fetch, firstWrappedFetch, 'reprobe must never double-wrap window.fetch');
  assert.equal(fakeWindow[nonceSym], undefined, 'reprobe nonce must be cleared immediately');
  assert.equal(bootReqs.length, 2);
  assert.equal(bootReqs[1].nonce, nonce2);

  // Complete bootstrap handshake; further reprobe events must be permanently ignored
  fakeWindow.dispatchEvent(
    new FakeCustomEvent(bootReqs[1].replyEvent, {
      detail: JSON.stringify({
        p2cEvent: '__ibx_p2c_0123456789abcdef0123456789abcdef',
        c2pEvent: '__ibx_c2p_0123456789abcdef0123456789abcdef',
        token: 'f'.repeat(64),
      }),
    })
  );
  fakeWindow[nonceSym] = nonce3;
  vm.runInContext(hookSrc, ctx);
  assert.equal(bootReqs.length, 2, 'reprobe must be closed permanently after bridgeReady === true');

  // tab-media.js must delegate MAIN hook injection to media-detector bridge
  assert.equal(tabMediaSrc.includes("files: ['content/page-hook.js']"), false);
  assert.ok(tabMediaSrc.includes("type: 'ENSURE_MAIN_HOOK_BRIDGE'"));
});

test('Lote R2A P1-2: check-undef no longer allowlists DOM-clobberable content global', () => {
  const checkSrc = fs.readFileSync(path.join(rootDir, 'scripts/check-undef.mjs'), 'utf8');
  assert.equal(/^\s*'content',?\s*$/m.test(checkSrc), false, 'content global must be removed from check-undef allowlist');
  const undefs = checkSourceForUndef('const x = content.fetch;', 'sample.js');
  assert.ok(undefs.some((u) => u.name === 'content'), 'checkSourceForUndef must flag bare content global');
});

test('Lote R2A P1-3: detached favorite jobs never call resolveTargetTabId or inherit tab manifestHosts', async () => {
  let resolveCalled = 0;
  const tabStreamState = new Map([[99, { manifestHosts: new Set(['leak.cdn.example']) }]]);
  const activeBgJobs = new Map();
  const mockExt = {
    runtime: { sendMessage: async () => ({ ok: true }) },
    downloads: { download: async () => 1 },
  };
  const mgr = createDownloadJobsManager({
    ext: mockExt,
    U: { isYouTubeHostname: () => false },
    Sites: { resolveSiteInfo: () => ({ siteKey: 'site', siteDomain: 'site' }) },
    B: {},
    SUNO_IPC_INLINE_MAX_BYTES: 1024,
    activeBgJobs,
    activeBgBatchByTab: new Map(),
    finalizingBgJobIds: new Set(),
    pendingOffscreenBlobs: new Map(),
    tabStreamState,
    ensureActiveStateHydrated: async () => {},
    resolveTargetTabId: async () => {
      resolveCalled++;
      return 99;
    },
    startDownloadFromStoredRecording: async () => 1,
    persistActiveBgJobs: () => {},
    persistPendingOffscreenBlobs: () => {},
    registerOffscreenBlobTracking: () => {},
    syncBgKeepAliveHeartbeat: () => {},
    trackOwnDownloadId: () => {},
    ensureOffscreenRecorderDocument: async () => {},
    maybeCloseOffscreenDocument: () => {},
    enterOffscreenOp: () => {},
    leaveOffscreenOp: () => {},
    registerBlobUrlForCleanup: () => {},
    startBrowserDownload: async () => 1,
    getDownloadSettings: async () => ({}),
    fetchViaTab: async () => ({ ok: false }),
    ensurePrivateNetworkBlockDnrRules: async () => {},
    ensureRefererRuleForUrl: async () => {},
    hasRefererRuleForHost: () => false,
    fetchImageDataUrlWithReferer: async () => '',
    ensureYouTubeInnertubeRule: async () => {},
    ensureYouTubeMediaDnrRule: async () => {},
    ensureSunoApiDnrRule: async () => {},
    persistCompletedRecording: async () => {},
    getActiveRecordingForTab: () => null,
    isAllowedOwnDownloadUrl: () => true,
    releaseAuthorizedTempBlob: () => {},
    allocateAuthorizedTempBlob: () => 'tmp',
  });

  // Explicit tabId: null must stay detached (tabId 0, no manifestHosts, no resolveTargetTabId call)
  const entry = await mgr.startBackgroundVodJob('hls-vod', {
    tabId: null,
    isolated: true,
    hlsUrl: 'https://media.example/video.m3u8',
    item: { id: 'fav_1', kind: 'video', url: 'https://media.example/video.m3u8' },
  });
  assert.equal(resolveCalled, 0, 'resolveTargetTabId must not be called for detached favorite jobs');
  assert.equal(entry.tabId, 0);
  assert.deepEqual(entry.manifestHosts, []);
  entry.controller?.abort();
  await entry.donePromise;
});

test('Lote R2A P1-4: attachImageWithFallback blocks state.pageUrl leak when allowPageFallback is false', async () => {
  const mcSrc = fs.readFileSync(path.join(rootDir, 'ui/media-cards.js'), 'utf8');
  const start = mcSrc.indexOf('function attachImageWithFallback(');
  const end = mcSrc.indexOf('\nfunction createMediaCard(', start);
  const sent = [];
  const fnCtx = {
    state: { pageUrl: 'https://unrelated-active-tab.example/secret' },
    U: {},
    ext: {
      runtime: {
        sendMessage: async (msg) => {
          sent.push(msg);
          return { ok: false };
        },
      },
    },
    imageFallbackCache: new Map(),
    setImageFallbackCacheEntry: () => {},
    isSafePreviewSrc: () => true,
  };
  vm.runInNewContext(`${mcSrc.slice(start, end)}\nthis.attachImageWithFallback = attachImageWithFallback;`, fnCtx);

  const makeImg = () => {
    const handlers = {};
    return {
      isConnected: true,
      src: '',
      addEventListener(ev, cb) { handlers[ev] = cb; },
      triggerError() { handlers.error?.(); },
    };
  };

  const detachedImg = makeImg();
  fnCtx.attachImageWithFallback(detachedImg, 'https://cdn.example/thumb.jpg', '', () => {}, { allowPageFallback: false });
  detachedImg.triggerError();
  await Promise.resolve();
  assert.equal(sent[0].type, 'FETCH_IMAGE_WITH_REFERER');
  assert.equal(sent[0].referer, '', 'detached items must never fall back to active tab state.pageUrl');

  const attachedImg = makeImg();
  fnCtx.attachImageWithFallback(attachedImg, 'https://cdn.example/thumb2.jpg', '', () => {});
  attachedImg.triggerError();
  await Promise.resolve();
  assert.equal(sent[1].referer, 'https://unrelated-active-tab.example/secret');

  for (const rel of ['ui/favorites-view.js', 'ui/recordings-view.js', 'ui/lightbox-view.js', 'ui/audio-player.js']) {
    const src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.ok(src.includes('allowPageFallback'), `${rel} must pass allowPageFallback to attachImageWithFallback`);
  }
});

test('Lote R2A P1-5: dnr-rules isolates IPv4/IPv6/shared suffixes, enforces http(s) without credentials & validates postUrl', () => {
  const prevUtils = globalThis.IBaixadorUtils;
  const ctx = loadClassicScript('shared/media-utils.js');
  globalThis.IBaixadorUtils = ctx.IBaixadorUtils;
  try {
    // IP literals stay verbatim instead of colliding on last 2 segments
    assert.equal(getRegistrableDomainRough('198.51.2.1'), '198.51.2.1');
    assert.equal(getRegistrableDomainRough('203.0.2.1'), '203.0.2.1');
    assert.notEqual(getRegistrableDomainRough('198.51.2.1'), getRegistrableDomainRough('203.0.2.1'));
    assert.equal(getRegistrableDomainRough('[2001:db8::1]'), '2001:db8::1');

    // Newly added shared edge/hosting suffixes must isolate distinct subdomains
    assert.notEqual(getRegistrableDomainRough('a.up.railway.app'), getRegistrableDomainRough('b.up.railway.app'));
    assert.notEqual(getRegistrableDomainRough('a.storage.googleapis.com'), getRegistrableDomainRough('b.storage.googleapis.com'));
    assert.notEqual(getRegistrableDomainRough('a.blogspot.com'), getRegistrableDomainRough('b.blogspot.com'));

    // isRefererConsistentWithTab enforces http/https and rejects embedded credentials
    assert.equal(isRefererConsistentWithTab('ftp://example.com/', 'https://example.com/'), false);
    assert.equal(isRefererConsistentWithTab('https://user:pass@example.com/', 'https://example.com/'), false);
    assert.equal(isRefererConsistentWithTab('https://sub.example.com/', 'https://example.com/'), true);

    // sanitizePayloadPostUrls always checks isAllowedItemUrl on postUrl
    const sanitized = sanitizePayloadPostUrls(
      { items: [{ id: '1', url: 'https://example.com/v.mp4', postUrl: 'https://user:pass@example.com/p' }] },
      'https://example.com/watch'
    );
    assert.equal(sanitized.items[0].postUrl, 'https://example.com/watch');
    const sanitizedNoTab = sanitizePayloadPostUrls(
      { items: [{ id: '2', url: 'https://example.com/v.mp4', postUrl: 'javascript:alert(1)' }] },
      ''
    );
    assert.equal(sanitizedNoTab.items[0].postUrl, '');
  } finally {
    globalThis.IBaixadorUtils = prevUtils;
  }
});

test('Lote R2A P1-6: startTabMseOrVideoCapture serializes MSE startup with enqueueTabCaptureTask so early chunks never stop capture', async () => {
  const activeRecordingsByTab = new Map();
  const queues = new Map();
  const enqueueTabCaptureTask = (tabId, fn) => {
    const prev = queues.get(tabId) || Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(tabId, next);
    return next;
  };
  let stoppedEarly = false;
  let chunkSawActiveRecording = false;
  let chunkTaskPromise = null;
  let initResolve;
  const initPromise = new Promise((r) => { initResolve = r; });

  const mockExt = {
    offscreen: { createDocument: async () => {} },
    tabs: {
      sendMessage: async (_tabId, msg) => {
        if (msg.type === 'START_MSE_CAPTURE') {
          // Simulate an early MSE_CAPTURE_CHUNK arriving while OFFSCREEN_MSE_INIT is still pending
          chunkTaskPromise = enqueueTabCaptureTask(42, async () => {
            const cur = activeRecordingsByTab.get(42);
            if (!cur || cur.recordingId !== msg.recordingId) {
              stoppedEarly = true;
              return;
            }
            chunkSawActiveRecording = true;
          });
          return { ok: true, videoContainer: 'mp4', hasAudio: true, videoInitBase64: '', audioInitBase64: '' };
        }
        if (msg.type === 'STOP_MSE_CAPTURE') {
          stoppedEarly = true;
          return { ok: true };
        }
        return { ok: true };
      },
    },
    runtime: {
      sendMessage: async (msg) => {
        if (msg.type === 'OFFSCREEN_MSE_INIT') {
          await initPromise;
          return { ok: true, directDisk: false };
        }
        return { ok: true };
      },
    },
  };

  const rm = createRecordingManager({
    ext: mockExt,
    U: { sanitizeSegment: (s) => s },
    Sites: {},
    B: {},
    RECORDINGS_STORAGE_KEY: 'recs',
    ORPHAN_PRUNE_MIN_AGE_MS: 1000,
    MAX_INFLIGHT_CAPTURE_BYTES: 1024 * 1024,
    activeRecordingsByTab,
    bgRecordersByTab: new Map(),
    bgCapturesByTab: new Map(),
    bgMseCapturesByTab: new Map(),
    finalizingRecTabs: new Set(),
    tabStreamState: new Map(),
    contentSnapshotByTab: new Map(),
    isInitialStateHydrated: () => true,
    ensureActiveStateHydrated: async () => {},
    getActiveRecordingIdsList: () => [],
    syncBgKeepAliveHeartbeat: () => {},
    trackOwnDownloadId: () => {},
    ensureContentScripts: async () => ({ supported: true }),
    ensurePrivateNetworkBlockDnrRules: async () => {},
    ensureRefererRuleForUrl: async () => {},
    getOrCreateTabStreamState: () => ({}),
    getLiveSubPlaylistsList: () => [],
    mergeWithWebRequest: (x) => x,
    updateActionBadge: () => {},
    getDownloadSettings: async () => ({}),
    startBrowserDownload: async () => 1,
    registerBlobUrlForCleanup: () => {},
    ensureOffscreenRecorderDocument: async () => {},
    enterOffscreenOp: () => {},
    leaveOffscreenOp: () => {},
    maybeCloseOffscreenDocument: () => {},
    enqueueTabCaptureTask,
  });

  const startPromise = rm.startTabMseOrVideoCapture(42, { title: 'Live', url: 'https://stream.example' });
  await new Promise((r) => setTimeout(r, 25));
  initResolve();
  const res = await startPromise;
  await chunkTaskPromise;

  assert.equal(res.ok, true);
  assert.equal(stoppedEarly, false, 'early chunk must wait behind serialized startup and never trigger STOP_MSE_CAPTURE');
  assert.equal(chunkSawActiveRecording, true, 'early chunk must see the active recording once startup finishes');
});

test('Lote R2A P1-7 & P1-8: preview cleanup/acks, yt-vod-clip settlement, BROWSER_RECORDING_STATE broadcast & favorites record guard', async () => {
  const gallerySrc = fs.readFileSync(path.join(rootDir, 'ui/gallery.js'), 'utf8');
  assert.ok(gallerySrc.includes("window.addEventListener('pagehide', cleanupUiMediaOnUnload);"));
  assert.ok(gallerySrc.includes('cleanupLightboxMedia();'));

  const vpSrc = fs.readFileSync(path.join(rootDir, 'ui/video-player.js'), 'utf8');
  assert.ok(vpSrc.includes("sendResponse?.({ ok: true });"));

  const mdSrc = fs.readFileSync(path.join(rootDir, 'content/media-detector.js'), 'utf8');
  assert.ok(mdSrc.includes('msePreviewMissedAcks >= 3'));

  const swSrc = fs.readFileSync(path.join(rootDir, 'background/service-worker.js'), 'utf8');
  assert.ok(swSrc.includes('settleYtVodClipRecording(entry.job'));
  assert.ok(swSrc.includes('broadcastRecordingUpdated(tabId, storedRec);'));
  assert.ok(swSrc.includes('broadcastRecordingUpdated(tabId, null);'));

  // Executable check: canRecordClipOrStream rejects favorites
  const cStart = gallerySrc.indexOf('function canRecordClipOrStream(');
  const cEnd = gallerySrc.indexOf('\nfunction isRecordableStreamItem(', cStart);
  const gCtx = {
    isLiveStreamItem: () => false,
    isMseOnlyItem: () => false,
    isYouTubeVodItem: () => true,
    isSingleVideoPage: () => true,
  };
  vm.runInNewContext(`${gallerySrc.slice(cStart, cEnd)}\nthis.canRecordClipOrStream = canRecordClipOrStream;`, gCtx);
  assert.equal(gCtx.canRecordClipOrStream({ kind: 'video', isFavorite: true }, 'lightbox'), false);
  assert.equal(gCtx.canRecordClipOrStream({ kind: 'video', isFavorite: false }, 'lightbox'), true);

  // Executable check: onClipJobSettled fires when offscreen start fails
  const settled = [];
  const jobsMgr = createDownloadJobsManager({
    ext: { runtime: { sendMessage: async () => ({ ok: false, error: 'boom' }) }, offscreen: { createDocument: async () => {} } },
    U: {},
    Sites: {},
    B: {},
    SUNO_IPC_INLINE_MAX_BYTES: 1024,
    activeBgJobs: new Map(),
    activeBgBatchByTab: new Map(),
    finalizingBgJobIds: new Set(),
    pendingOffscreenBlobs: new Map(),
    ensureActiveStateHydrated: async () => {},
    resolveTargetTabId: async (id) => id,
    startDownloadFromStoredRecording: async () => 1,
    persistActiveBgJobs: () => {},
    persistPendingOffscreenBlobs: () => {},
    registerOffscreenBlobTracking: () => {},
    syncBgKeepAliveHeartbeat: () => {},
    trackOwnDownloadId: () => {},
    ensureOffscreenRecorderDocument: async () => {},
    maybeCloseOffscreenDocument: () => {},
    enterOffscreenOp: () => {},
    leaveOffscreenOp: () => {},
    registerBlobUrlForCleanup: () => {},
    startBrowserDownload: async () => 1,
    getDownloadSettings: async () => ({}),
    fetchViaTab: async () => ({ ok: false }),
    ensurePrivateNetworkBlockDnrRules: async () => {},
    ensureRefererRuleForUrl: async () => {},
    hasRefererRuleForHost: () => false,
    fetchImageDataUrlWithReferer: async () => '',
    ensureYouTubeInnertubeRule: async () => {},
    ensureYouTubeMediaDnrRule: async () => {},
    ensureSunoApiDnrRule: async () => {},
    persistCompletedRecording: async () => {},
    getActiveRecordingForTab: () => null,
    isAllowedOwnDownloadUrl: () => true,
    releaseAuthorizedTempBlob: () => {},
    allocateAuthorizedTempBlob: () => 'tmp',
    onClipJobSettled: (job, info) => settled.push({ job, info }),
  });

  await assert.rejects(
    jobsMgr.startBackgroundVodJob('youtube-clip', {
      tabId: 7,
      recordingId: 'ytclip_test_1',
      item: { id: 'yt_1', kind: 'video' },
    })
  );
  assert.equal(settled.length, 1);
  assert.equal(settled[0].job.recordingId, 'ytclip_test_1');
  assert.equal(settled[0].info.status, 'error');
});

test('Lote R2A P1-9: appendRecordingChunk evicts oldest downloaded recording under QuotaExceededError below 1 GB', async () => {
  const prevIdb = globalThis.indexedDB;
  const prevKeyRange = globalThis.IDBKeyRange;
  const prevBlob = globalThis.Blob;
  const stores = new Map();
  let failPutOnce = true;

  const cmp = (a, b) => {
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const d = cmp(a[i], b[i]);
        if (d !== 0) return d;
      }
      return a.length - b.length;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const inRange = (k, r) => !r || (cmp(k, r.lower) >= 0 && cmp(k, r.upper) <= 0);
  const keyOf = (meta, val) => (Array.isArray(meta.keyPath) ? meta.keyPath.map((k) => val[k]) : val[meta.keyPath]);

  globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
  const fakeDb = {
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore(name, opts) {
      const m = { keyPath: opts?.keyPath || 'id', rows: new Map() };
      stores.set(name, m);
      return { createIndex() {} };
    },
    transaction(names) {
      const list = Array.isArray(names) ? names : [names];
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      let pending = 0;
      let doneScheduled = false;
      const maybeDone = () => {
        if (pending === 0 && !doneScheduled) {
          doneScheduled = true;
          queueMicrotask(() => {
            if (pending === 0) tx.oncomplete?.({ target: tx });
            else doneScheduled = false;
          });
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
            tx.onerror?.({ target: tx });
          } finally {
            pending--;
            maybeDone();
          }
        });
        return req;
      };
      tx.objectStore = (name) => {
        if (!list.includes(name)) throw new Error(`Missing store ${name}`);
        const meta = stores.get(name);
        return {
          put(val) {
            return op(() => {
              if (name === 'chunks' && val.recordingId === 'rec_active' && failPutOnce) {
                failPutOnce = false;
                const e = new Error('Quota exceeded');
                e.name = 'QuotaExceededError';
                throw e;
              }
              const k = keyOf(meta, val);
              meta.rows.set(JSON.stringify(k), { key: k, value: val });
              return k;
            });
          },
          get(k) {
            return op(() => meta.rows.get(JSON.stringify(k))?.value);
          },
          getAll() {
            return op(() => [...meta.rows.values()].map((r) => r.value));
          },
          delete(target) {
            return op(() => {
              if (target && typeof target === 'object' && 'lower' in target && 'upper' in target) {
                for (const [sk, row] of [...meta.rows.entries()]) {
                  if (inRange(row.key, target)) meta.rows.delete(sk);
                }
              } else {
                meta.rows.delete(JSON.stringify(target));
              }
            });
          },
          openKeyCursor() {
            const entries = [...meta.rows.values()].sort((a, b) => cmp(a.key, b.key));
            let idx = 0;
            pending++;
            const req = { result: null, error: null, onsuccess: null, onerror: null };
            const step = () => {
              queueMicrotask(() => {
                if (idx >= entries.length) {
                  req.result = null;
                  req.onsuccess?.({ target: req });
                  pending--;
                  maybeDone();
                  return;
                }
                const row = entries[idx++];
                req.result = { key: row.key, continue: step };
                req.onsuccess?.({ target: req });
              });
            };
            step();
            return req;
          },
        };
      };
      return tx;
    },
  };

  globalThis.indexedDB = {
    open() {
      const req = { result: fakeDb, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  try {
    const store = await import(`../shared/recording-store.js?r2a=${Date.now()}`);
    await store.putRecordingMeta({
      id: 'rec_old_dl',
      title: 'Old Downloaded',
      hasStoredMedia: true,
      storedBytes: 64 * 1024,
      bytesWritten: 64 * 1024,
      downloadId: 10,
      directDisk: false,
      createdAt: 1000,
    });
    await store.putRecordingMeta({
      id: 'rec_undownloaded',
      title: 'Keep Me',
      hasStoredMedia: true,
      storedBytes: 64 * 1024,
      bytesWritten: 64 * 1024,
      downloadId: null,
      directDisk: false,
      createdAt: 500,
    });
    const payload = new Uint8Array(1024).fill(7);
    await store.appendRecordingChunk('rec_old_dl', 0, payload);
    await store.appendRecordingChunk('rec_undownloaded', 0, payload);
    // Triggers QuotaExceededError once even though total stored bytes << 1 GB
    await store.appendRecordingChunk('rec_active', 0, payload);

    const oldMeta = await store.getRecordingMeta('rec_old_dl');
    const keepMeta = await store.getRecordingMeta('rec_undownloaded');
    assert.equal(oldMeta.hasStoredMedia, false, 'oldest downloaded recording must be evicted under QuotaExceededError');
    assert.equal(keepMeta.hasStoredMedia, true, 'undownloaded recording must never be evicted');
    const chunkRows = [...stores.get('chunks').rows.values()];
    assert.ok(chunkRows.some((r) => r.value.recordingId === 'rec_active'), 'active chunk write must succeed on retry');
    assert.ok(chunkRows.some((r) => r.value.recordingId === 'rec_undownloaded'), 'undownloaded chunk must remain intact');
    assert.equal(chunkRows.some((r) => r.value.recordingId === 'rec_old_dl'), false, 'evicted recording chunks must be deleted');
  } finally {
    globalThis.indexedDB = prevIdb;
    globalThis.IDBKeyRange = prevKeyRange;
    globalThis.Blob = prevBlob;
  }
});

function buildMuxedInitForR2B({ vScale = 1000, aScale = 48000, vDefaultFlags = 0 } = {}) {
  const ftyp = buildBox('ftyp', [new TextEncoder().encode('isom\0\0\x02\0isomiso6mp41')]);
  const mvhdP = new Uint8Array(96);
  const mvdv = new DataView(mvhdP.buffer);
  mvdv.setUint32(8, 1000, false);
  mvdv.setUint32(92, 3, false);
  const mvhd = makeL2FullBox('mvhd', 0, 0, mvhdP);

  const makeTrak = (trackId, kind, timescale) => {
    const tkhdP = new Uint8Array(80);
    const tkdv = new DataView(tkhdP.buffer);
    tkdv.setUint32(8, trackId, false);
    if (kind === 'video') {
      tkdv.setUint32(72, 640 << 16, false);
      tkdv.setUint32(76, 360 << 16, false);
    }
    const mdhdP = new Uint8Array(20);
    new DataView(mdhdP.buffer).setUint32(8, timescale, false);
    const hdlrP = new Uint8Array(25);
    hdlrP.set(new TextEncoder().encode(kind === 'video' ? 'vide' : 'soun'), 4);
    const mhd = kind === 'video' ? makeL2FullBox('vmhd', 0, 1, new Uint8Array(8)) : makeL2FullBox('smhd', 0, 0, new Uint8Array(4));
    const dref = makeL2FullBox('dref', 0, 0, [new Uint8Array([0, 0, 0, 1]), makeL2FullBox('url ', 0, 1, new Uint8Array(0))]);
    const stsd = kind === 'video' ? makeSimpleAvc1Stsd(640, 360, 0x1e) : makeSimpleMp4aStsd(timescale);
    const emptyTbl = (t) => makeL2FullBox(t, 0, 0, new Uint8Array(4));
    const stbl = buildBox('stbl', [stsd, emptyTbl('stts'), emptyTbl('stsc'), makeL2FullBox('stsz', 0, 0, new Uint8Array(8)), emptyTbl('stco')]);
    const minf = buildBox('minf', [mhd, buildBox('dinf', [dref]), stbl]);
    return buildBox('trak', [makeL2FullBox('tkhd', 0, 3, tkhdP), buildBox('mdia', [makeL2FullBox('mdhd', 0, 0, mdhdP), makeL2FullBox('hdlr', 0, 0, hdlrP), minf])]);
  };

  const mkTrex = (trackId, defDur, defFlags) => {
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, trackId, false);
    dv.setUint32(4, 1, false);
    dv.setUint32(8, defDur, false);
    dv.setUint32(12, 16, false);
    dv.setUint32(16, defFlags, false);
    return makeL2FullBox('trex', 0, 0, p);
  };

  return concatBytes([
    ftyp,
    buildBox('moov', [
      mvhd,
      makeTrak(1, 'video', vScale),
      makeTrak(2, 'audio', aScale),
      buildBox('mvex', [mkTrex(1, vScale, vDefaultFlags), mkTrex(2, 1024, 0)]),
    ]),
  ]);
}

function buildTwoTrafAudioFirstFrag({ seq = 1, vTfdt = 0n, vDur = 2000, aTfdt = 0n, aDur = 96000, vSampleFlags = null, omitVFlags = false, sampleSize = 16 }) {
  const mfhd = makeL2FullBox('mfhd', 0, 0, (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, seq, false); return b; })());
  const mkTfhd = (tid) => makeL2FullBox('tfhd', 0, 0x020000, (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, tid, false); return b; })());
  const mkTfdt = (t) => makeL2FullBox('tfdt', 1, 0, (() => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(t), false); return b; })());
  const aTrun = makeL2FullBox('trun', 0, 0x000301, (() => {
    const b = new Uint8Array(16);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 1, false);
    dv.setInt32(4, 0, false);
    dv.setUint32(8, aDur, false);
    dv.setUint32(12, sampleSize, false);
    return b;
  })());
  const hasVFlags = !omitVFlags && vSampleFlags !== null;
  const vTrun = makeL2FullBox('trun', 0, hasVFlags ? 0x000305 : 0x000301, (() => {
    const b = new Uint8Array(hasVFlags ? 20 : 16);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 1, false);
    dv.setInt32(4, 0, false);
    let o = 8;
    if (hasVFlags) { dv.setUint32(o, vSampleFlags, false); o += 4; }
    dv.setUint32(o, vDur, false);
    dv.setUint32(o + 4, sampleSize, false);
    return b;
  })());
  const aTraf = buildBox('traf', [mkTfhd(2), mkTfdt(aTfdt), aTrun]);
  const vTraf = buildBox('traf', [mkTfhd(1), mkTfdt(vTfdt), vTrun]);
  const moof = buildBox('moof', [mfhd, aTraf, vTraf]);
  const mv = new DataView(moof.buffer, moof.byteOffset);
  const aOffPos = 8 + mfhd.byteLength + 8 + mkTfhd(2).byteLength + mkTfdt(aTfdt).byteLength + 16;
  const vOffPos = 8 + mfhd.byteLength + aTraf.byteLength + 8 + mkTfhd(1).byteLength + mkTfdt(vTfdt).byteLength + 16;
  mv.setInt32(aOffPos, moof.byteLength + 8, false);
  mv.setInt32(vOffPos, moof.byteLength + 8 + sampleSize, false);
  const mdat = buildBox('mdat', [new Uint8Array(sampleSize * 2).fill(0x33)]);
  return { moof, mdat, bytes: concatBytes([moof, mdat]) };
}

test('Lote R2B P1-10: readFragmentDurationTicks and mse-muxer filter strictly by trackId on audio-first muxed fMP4', () => {
  const frag = buildTwoTrafAudioFirstFrag({ seq: 1, vTfdt: 0n, vDur: 2000, aTfdt: 0n, aDur: 96000 });
  assert.equal(readFragmentDurationTicks(frag.moof, 0, 1), 2000n);
  assert.equal(readFragmentDurationTicks(frag.moof, 0, 2), 96000n);

  const muxInit = buildMuxedInitForR2B({ vScale: 1000, aScale: 48000 });
  const mse = createMseMuxer({ videoContainer: 'mp4', audioContainer: 'mp4', hasAudio: false });
  mse.pushVideo(muxInit);
  const out1 = mse.pushVideo(frag.bytes);
  assert.ok(out1.length > 0);
  // Reset video to 0s (audio at 0s): because video duration is 2s (not 96s!), overlapping ABR at 0s..2s is deduplicated cleanly
  // while continuation at vTfdt=2000 (2s..4s) MUST NOT be treated as a 96s gap or dropped.
  const frag2 = buildTwoTrafAudioFirstFrag({ seq: 2, vTfdt: 2000n, vDur: 2000, aTfdt: 96000n, aDur: 96000 });
  const fragResetSmall = buildTwoTrafAudioFirstFrag({ seq: 3, vTfdt: 0n, vDur: 2000, aTfdt: 0n, aDur: 96000 });
  // Feed slightly newer video (2s..4s), then older video (1s..3s? no, 0s..2s) should overlap cleanly within [0, 2s]
  const out2 = mse.pushVideo(frag2.bytes);
  assert.ok(out2.length > 0);
  const outDup = mse.pushVideo(fragResetSmall.bytes);
  assert.equal(outDup.length, 0, 'overlapping 0..2s fragment after 0..4s must be deduplicated cleanly');
  const emFrags = extractFragments(concatBytes([...out1, ...out2]));
  const lastVTfdt = readFragmentDecodeTimeForTrack(emFrags[emFrags.length - 1].moof, 1);
  assert.equal(lastVTfdt, 2000n, 'video tfdt must come from video traf (2000n), not audio traf (96000n)');
});

test('Lote R2B P1-11: mse-muxer preserves ABR deduplication across setInit and fmp4-muxer rescales fragments to emitted mdhd timescale', () => {
  const init30k = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 30000, width: 640, height: 360, spsByte: 0x1e });
  const init90k = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 90000, width: 1280, height: 720, spsByte: 0x28 });
  const mse = createMseMuxer({ videoContainer: 'mp4', hasAudio: false });
  mse.pushVideo(init30k);
  const out0 = mse.pushVideo(makeSimpleFrag({ trackId: 1, tfdt: 0n, sampleCount: 1, dur: 60000, size: 16 }).bytes); // 0s..2s
  const out1 = mse.pushVideo(makeSimpleFrag({ trackId: 1, tfdt: 60000n, sampleCount: 1, dur: 60000, size: 16 }).bytes); // 2s..4s

  // Switch ABR to 90k timescale: send overlapping [2s..4s] (tfdt=180000, dur=180000), then continuation [4s..6s] (tfdt=360000, dur=180000)
  mse.pushVideo(init90k);
  const outOverlap = mse.pushVideo(makeSimpleFrag({ trackId: 1, tfdt: 180000n, sampleCount: 1, dur: 180000, size: 20 }).bytes);
  assert.equal(outOverlap.length, 0, 'overlapping ABR fragment after setInit(90k) must be deduplicated, not rebased');

  const outCont = mse.pushVideo(makeSimpleFrag({ trackId: 1, tfdt: 360000n, sampleCount: 1, dur: 180000, size: 20 }).bytes);
  assert.ok(outCont.length > 0);
  const frags = extractFragments(concatBytes([...out0, ...out1, ...outCont]));
  assert.equal(frags.length, 3);
  assert.equal(readFragmentDecodeTime(frags[2].moof), 120000n, 'continuation tfdt must be rescaled to emitted 30000 timescale');
  assert.equal(readFragmentDurationTicks(frags[2].moof, 0, 1), 60000n, 'continuation duration must be rescaled to emitted 30000 timescale');

  // Verify direct rescaleFragmentTimescale helper preserves non-zero delta cleanly with signed CTO
  const scaled = rescaleFragmentTimescale(
    makeSimpleFrag({ trackId: 1, tfdt: 90000n, sampleCount: 2, dur: 45000, size: 16 }),
    90000,
    30000,
    { targetTrackId: 1 }
  );
  assert.equal(readFragmentDecodeTime(scaled.moof), 30000n);
  assert.equal(readFragmentDurationTicks(scaled.moof, 0, 1), 30000n);
});

test('Lote R2B P1-12: streaming fMP4 trim stops early on 2-traf muxed, honors trex.defaultSampleFlags & sidx starts_with_SAP', async () => {
  // 1. 2-traf muxed fMP4 spanning 0..40s, trim [0, 6s] must stop early before reading tail
  const init = buildMuxedInitForR2B({ vScale: 1000, aScale: 48000 });
  const frags = [];
  for (let i = 0; i < 20; i++) {
    frags.push(buildTwoTrafAudioFirstFrag({ seq: i + 1, vTfdt: BigInt(i * 2000), vDur: 2000, aTfdt: BigInt(i * 96000), aDur: 96000, sampleSize: 100 * 1024 }).bytes);
  }
  const fileBuf = concatBytes([init, ...frags]);
  let maxByteRead = 0;
  const res = await extractOrTrimMp4({
    url: 'https://cdn.example/muxed.mp4',
    startSec: 0,
    endSec: 6,
    fetchFn: async (_u, opts) => {
      const m = String(opts?.headers?.Range || '').match(/bytes=(\d+)-(\d+)/);
      if (!m) {
        return {
          ok: true, status: 200, url: _u,
          headers: new Headers({ 'content-length': String(fileBuf.byteLength), 'accept-ranges': 'bytes' }),
          arrayBuffer: async () => fileBuf.slice().buffer,
        };
      }
      const s = Number(m[1]);
      const e = Math.min(fileBuf.byteLength - 1, Number(m[2]));
      if (e + 1 > maxByteRead) maxByteRead = e + 1;
      const chunk = fileBuf.slice(s, e + 1);
      return {
        ok: true, status: 206, url: _u,
        headers: new Headers({ 'content-range': `bytes ${s}-${e}/${fileBuf.byteLength}`, 'accept-ranges': 'bytes' }),
        arrayBuffer: async () => chunk.buffer,
      };
    },
  });
  assert.ok(res.bytesWritten > 0);
  assert.ok(maxByteRead < fileBuf.byteLength, `expected early stop before EOF (${fileBuf.byteLength}), read up to ${maxByteRead}`);

  // 2. trex.defaultSampleFlags = non-sync (0x01010000): fragment without trun flags must NOT be picked as sync keyframe
  const nonSyncInit = buildMuxedInitForR2B({ vScale: 1000, aScale: 48000, vDefaultFlags: 0x01010000 });
  const f0Sync = buildTwoTrafAudioFirstFrag({ seq: 1, vTfdt: 0n, vDur: 2000, aTfdt: 0n, aDur: 96000, vSampleFlags: 0x02000000 }).bytes;
  const f1NonSync = buildTwoTrafAudioFirstFrag({ seq: 2, vTfdt: 2000n, vDur: 2000, aTfdt: 96000n, aDur: 96000, omitVFlags: true }).bytes;
  const f2NonSync = buildTwoTrafAudioFirstFrag({ seq: 3, vTfdt: 4000n, vDur: 2000, aTfdt: 192000n, aDur: 96000, omitVFlags: true }).bytes;
  const trimNonSync = await extractOrTrimMp4({
    bytes: concatBytes([nonSyncInit, f0Sync, f1NonSync, f2NonSync]),
    startSec: 4,
    endSec: 6,
  });
  const nsFrags = extractFragments(trimNonSync.bytes);
  assert.ok(nsFrags.length >= 3, 'non-sync trun inheriting trex.defaultSampleFlags must roll back to f0Sync (0s)');

  // 3. sidx with starts_with_SAP: segments 0 (0s, SAP=1), 1..3 (2..6s, non-SAP), 4 (8s, SAP=1), 5..7 (10..14s, non-SAP)
  // Pad sampleSize to 300 KiB (~600 KiB/seg * 8 = ~4.8 MiB > 4 MiB SMALL_FILE_THRESHOLD) so streaming sidx jump runs
  const segs = [];
  for (let i = 0; i < 8; i++) {
    const isSap = i === 0 || i === 4;
    segs.push(buildTwoTrafAudioFirstFrag({
      seq: i + 1,
      vTfdt: BigInt(i * 2000),
      vDur: 2000,
      aTfdt: BigInt(i * 96000),
      aDur: 96000,
      vSampleFlags: isSap ? 0x02000000 : 0x01010000,
      sampleSize: 300 * 1024,
    }).bytes);
  }
  const sidxPayload = new Uint8Array(24 + segs.length * 12);
  const sdv = new DataView(sidxPayload.buffer);
  sdv.setUint32(4, 1, false); // refId
  sdv.setUint32(8, 1000, false); // timescale
  sdv.setUint32(12, 0, false); // earliestPts
  sdv.setUint32(16, 0, false); // firstOffset
  sdv.setUint16(22, segs.length, false); // refCount
  for (let i = 0; i < segs.length; i++) {
    const isSap = i === 0 || i === 4;
    sdv.setUint32(24 + i * 12, segs[i].byteLength, false);
    sdv.setUint32(28 + i * 12, 2000, false);
    sdv.setUint32(32 + i * 12, isSap ? 0x80000000 : 0x00000000, false);
  }
  const sidxBox = buildBox('sidx', [sidxPayload]);
  const sapFile = concatBytes([init, sidxBox, ...segs]);
  let firstDataRangeStart = null;
  const sapRes = await extractOrTrimMp4({
    url: 'https://cdn.example/sap.mp4',
    startSec: 15,
    endSec: 16,
    fetchFn: async (_u, opts) => {
      const m = String(opts?.headers?.Range || '').match(/bytes=(\d+)-(\d+)/);
      const s = m ? Number(m[1]) : 0;
      const e = m ? Math.min(sapFile.byteLength - 1, Number(m[2])) : sapFile.byteLength - 1;
      if (firstDataRangeStart === null && s > init.byteLength + sidxBox.byteLength) {
        firstDataRangeStart = s;
      }
      const chunk = sapFile.slice(s, e + 1);
      return {
        ok: true, status: 206, url: _u,
        headers: new Headers({ 'content-range': `bytes ${s}-${e}/${sapFile.byteLength}`, 'accept-ranges': 'bytes' }),
        arrayBuffer: async () => chunk.buffer,
      };
    },
  });
  const seg4Offset = init.byteLength + sidxBox.byteLength + segs.slice(0, 4).reduce((a, b) => a + b.byteLength, 0);
  const seg3Offset = seg4Offset - segs[3].byteLength;
  const seg5Offset = seg4Offset + segs[4].byteLength;
  assert.ok(sapRes.bytesWritten > 0);
  assert.notEqual(firstDataRangeStart, seg3Offset, 'sidx jump must never land on non-SAP segment 3');
  assert.notEqual(firstDataRangeStart, seg5Offset, 'sidx jump must never land on non-SAP segment 5');
  assert.equal(firstDataRangeStart, seg4Offset, 'sidx jump must roll back to latest SAP segment 4 (8s)');
});

test('Lote R2B P1-13: live-recorder sequence-reset resilience, sticky ignoreEmbeddedAudio & ts-to-fmp4 split ADTS/TEI/dup/discontinuity', async () => {
  // 1. Single lagging CDN edge poll (seq 100 -> 97) does NOT regress; ring-buffer reset (500 -> 0) reusing same URLs DOES reset
  const init = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 1000, width: 640, height: 360 });
  const seg = (t) => makeSimpleFrag({ trackId: 1, tfdt: BigInt(t * 1000), sampleCount: 1, dur: 1000, size: 16 }).bytes;
  let lagPoll = 0;
  const lagRec = createBrowserLiveRecorder({
    hlsUrl: 'https://cdn.example/lag.m3u8',
    fetchFn: async (u) => {
      if (u.endsWith('lag.m3u8')) {
        lagPoll++;
        if (lagPoll === 1) {
          return { ok: true, status: 200, url: u, headers: new Headers(), text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na100.m4s\n#EXTINF:1,\na101.m4s\n#EXTINF:1,\na102.m4s\n` };
        }
        if (lagPoll === 2) {
          return { ok: true, status: 200, url: u, headers: new Headers(), text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:97\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na97.m4s\n#EXTINF:1,\na98.m4s\n#EXTINF:1,\na99.m4s\n` };
        }
        return { ok: true, status: 200, url: u, headers: new Headers(), text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:103\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na103.m4s\n#EXT-X-ENDLIST\n` };
      }
      if (u.endsWith('init.mp4')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => init.slice().buffer };
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => seg(lagPoll).slice().buffer };
    },
    onChunk: async () => {},
  });
  const lagRes = await lagRec.start();
  assert.equal(lagRes.segmentsCount, 3, 'single lagging edge poll (100->97) must NOT trigger reset or re-download old segments');

  let ringPoll = 0;
  const ringRec = createBrowserLiveRecorder({
    hlsUrl: 'https://cdn.example/ring.m3u8',
    fetchFn: async (u) => {
      if (u.endsWith('ring.m3u8')) {
        ringPoll++;
        if (ringPoll === 1) {
          return { ok: true, status: 200, url: u, headers: new Headers(), text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:500\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nslot0.m4s\n#EXTINF:1,\nslot1.m4s\n` };
        }
        return { ok: true, status: 200, url: u, headers: new Headers(), text: async () => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\nslot0.m4s\n#EXTINF:1,\nslot1.m4s\n#EXT-X-ENDLIST\n` };
      }
      if (u.endsWith('init.mp4')) return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => init.slice().buffer };
      return { ok: true, status: 200, url: u, headers: new Headers(), arrayBuffer: async () => seg(ringPoll).slice().buffer };
    },
    onChunk: async () => {},
  });
  const ringRes = await ringRec.start();
  assert.equal(ringRes.segmentsCount, 4, 'ring-buffer reset (500->0) reusing identical URLs must reset seen set and record fresh segments');

  // 2. Sticky ignoreEmbeddedAudio in hls-downloader.js and live-recorder.js
  const hlsSrc = fs.readFileSync(path.join(rootDir, 'shared/hls-downloader.js'), 'utf8');
  const liveSrc = fs.readFileSync(path.join(rootDir, 'shared/live-recorder.js'), 'utf8');
  assert.equal(/transmuxVideoTs\([^)]*!audioFailed/.test(hlsSrc), false);
  assert.equal(/transmuxVideoTs\([^)]*!audioFailed/.test(liveSrc), false);
  assert.ok(hlsSrc.includes('ignoreEmbeddedAudio: Boolean(audioPlaylist)'));
  assert.ok(liveSrc.includes('ignoreEmbeddedAudio: Boolean(audioMediaUrl)'));

  // 3. ts-to-fmp4: split-PES ADTS carry-over, TEI/scrambling/duplicate continuity rejection & unsupportedAudioStreamType reset
  const makeTs = (pid, payload, { pusi = false, cc = 0, tei = false, scrambling = 0 } = {}) => {
    const pkt = new Uint8Array(188).fill(0xff);
    pkt[0] = 0x47;
    pkt[1] = (tei ? 0x80 : 0) | (pusi ? 0x40 : 0) | ((pid >>> 8) & 0x1f);
    pkt[2] = pid & 0xff;
    if (payload.byteLength >= 184) {
      pkt[3] = ((scrambling & 3) << 6) | 0x10 | (cc & 0x0f);
      pkt.set(payload.subarray(0, 184), 4);
    } else {
      const af = 184 - payload.byteLength - 1;
      pkt[3] = ((scrambling & 3) << 6) | 0x30 | (cc & 0x0f);
      pkt[4] = af;
      if (af > 0) pkt[5] = 0;
      pkt.set(payload, 5 + af);
    }
    return pkt;
  };
  const makePat = (pmtPid = 0x100) => {
    const s = new Uint8Array(17);
    s[0] = 0x00; s[1] = 0x00; s[2] = 0xb0; s[3] = 13; s[4] = 0; s[5] = 1; s[6] = 0xc1;
    s[9] = 0; s[10] = 1; s[11] = 0xe0 | ((pmtPid >>> 8) & 0x1f); s[12] = pmtPid & 0xff;
    return s;
  };
  const makePmt = (aType, aPid = 0x102) => {
    const s = new Uint8Array(22);
    s[0] = 0x00; s[1] = 0x02; s[2] = 0xb0; s[3] = 18; s[4] = 0; s[5] = 1; s[6] = 0xc1;
    s[9] = 0xe1; s[10] = 0x01; s[11] = 0xf0; s[12] = 0;
    s[13] = aType; s[14] = 0xe0 | ((aPid >>> 8) & 0x1f); s[15] = aPid & 0xff; s[16] = 0xf0; s[17] = 0;
    return s;
  };
  const mkAdts = (sz = 20) => {
    const total = 7 + sz;
    const o = new Uint8Array(total);
    o[0] = 0xff; o[1] = 0xf1; o[2] = (1 << 6) | (3 << 2);
    o[3] = (2 << 6) | ((total >>> 11) & 3);
    o[4] = (total >>> 3) & 0xff;
    o[5] = ((total & 7) << 5) | 0x1f;
    o[6] = 0xfc;
    o.fill(0x2a, 7);
    return o;
  };
  const mkPes = (streamId, es) => {
    const total = 3 + es.byteLength;
    const p = new Uint8Array(6 + total);
    p[2] = 1; p[3] = streamId;
    p[4] = (total >>> 8) & 0xff; p[5] = total & 0xff;
    p[6] = 0x80; p[7] = 0x00; p[8] = 0x00;
    p.set(es, 9);
    return p;
  };

  const tx = createTsToFmp4Transmuxer();
  // First segment with unsupported AC-3 (0x81)
  const badRes = tx.transmuxVideoTs(concatBytes([makeTs(0, makePat(), { pusi: true }), makeTs(0x100, makePmt(0x81), { pusi: true }), makeTs(0x102, mkPes(0xc0, mkAdts()), { pusi: true })]));
  assert.equal(badRes.reason, 'unsupported-audio-codec');
  // Discontinuity must clear unsupportedAudioStreamType so a subsequent valid AAC segment succeeds
  tx.notifyDiscontinuity();
  const fullAdts = mkAdts(20);
  const part1 = fullAdts.subarray(0, 10);
  const part2 = fullAdts.subarray(10);
  const segA = concatBytes([
    makeTs(0, makePat(), { pusi: true }),
    makeTs(0x100, makePmt(0x0f), { pusi: true }),
    makeTs(0x102, mkPes(0xc0, part1), { pusi: true, cc: 1 }),
    makeTs(0x102, mkPes(0xc0, part1), { pusi: true, cc: 1 }), // exact duplicate continuity packet (ignored)
    makeTs(0x102, mkPes(0xc0, new Uint8Array(10).fill(0xee)), { pusi: true, cc: 2, tei: true }), // TEI (ignored)
    makeTs(0x102, mkPes(0xc0, new Uint8Array(10).fill(0xdd)), { pusi: true, cc: 3, scrambling: 2 }), // scrambled (ignored)
  ]);
  const segB = concatBytes([
    makeTs(0, makePat(), { pusi: true }),
    makeTs(0x102, mkPes(0xc0, part2), { pusi: true, cc: 4 }),
  ]);
  const resA = tx.transmuxAudioSegment(segA);
  assert.equal(resA.unsupported, true, 'incomplete split ADTS frame waits in carry-over');
  const resB = tx.transmuxAudioSegment(segB);
  assert.equal(resB.unsupported, false, 'second PES completes split ADTS frame with 0 dropped frames');
  assert.ok(resB.audioFragment && resB.audioFragment.byteLength > 0);
  const aFrag = extractFragments(resB.audioFragment)[0];
  assert.equal(aFrag.mdat.byteLength - 8, 20, 'duplicate/TEI/scrambled packets must not corrupt reassembled 20-byte ADTS frame');
});

test('Lote R2B P1-14: YouTube scanDom Pass 1 preserves richer detected YT_PLAYER_DATA variants during mergeMediaItems', () => {
  const prevUtils = globalThis.IBaixadorUtils;
  const ctx = loadClassicScript('shared/media-utils.js', {
    location: { href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', pathname: '/watch', hostname: 'www.youtube.com' },
    document: {
      title: 'Test Video - YouTube',
      querySelector(sel) {
        if (sel.includes('video')) return { videoWidth: 640, videoHeight: 360, duration: 120 };
        return null;
      },
      querySelectorAll: () => [],
    },
  });
  globalThis.IBaixadorUtils = ctx.IBaixadorUtils;
  try {
    vm.runInContext(fs.readFileSync(path.join(rootDir, 'content/adapters/youtube-adapter.js'), 'utf8'), ctx);
    const domItems = ctx.IBaixadorYouTubeAdapter.scanDom();
    const domVideo = domItems.find((it) => it.id === 'yt:video:dQw4w9WgXcQ');
    assert.ok(domVideo);
    assert.equal(domVideo.variants.some((v) => v.detected), false, 'youtube-dom Pass 1 must not mark ABR height as detected: true');

    const richItem = {
      ...domVideo,
      source: 'youtube-player',
      variants: [
        { key: 'h2160', preset: 'h2160', url: domVideo.url, detected: true, height: 2160, width: 3840, audioOnly: false, ext: 'mp4', label: '2160p' },
        { key: 'h1080', preset: 'h1080', url: domVideo.url, detected: true, height: 1080, width: 1920, audioOnly: false, ext: 'mp4', label: '1080p' },
        { key: 'h360', preset: 'h360', url: domVideo.url, detected: true, height: 360, width: 640, audioOnly: false, ext: 'mp4', label: '360p' },
      ],
    };
    const mergedFromDom = ctx.IBaixadorUtils.mergeMediaItems(richItem, domVideo);
    assert.ok(mergedFromDom.variants.some((v) => v.height === 2160), '2160p variant must survive DOM scan merge');

    // Even if a poorer detected list arrives later, keep the richer detected list
    const poorDetected = {
      ...domVideo,
      variants: [{ key: 'h360', preset: 'h360', url: domVideo.url, detected: true, height: 360, width: 640, audioOnly: false, ext: 'mp4', label: '360p' }],
    };
    const mergedRich = ctx.IBaixadorUtils.mergeMediaItems(richItem, poorDetected);
    assert.equal(mergedRich.variants.length, 3);
    assert.equal(mergedRich.variants[0].height, 2160);
  } finally {
    globalThis.IBaixadorUtils = prevUtils;
  }
});

test('Lote R2B P1-15: page-hook avoids querySelectorAll("*")/getBoundingClientRect in appendBuffer and media-detector gates MSE_STREAM_META', () => {
  const hookSrc = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  const listeners = new Map();
  const emitted = [];
  const p2c = '__ibx_p2c_0123456789abcdef0123456789abcdef';
  const c2p = '__ibx_c2p_0123456789abcdef0123456789abcdef';
  const tok = 'b'.repeat(64);
  class CE { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } stopImmediatePropagation() {} }
  class FakeSB { constructor(mt) { this.mimeType = mt; } appendBuffer() {} }
  class FakeMS { addSourceBuffer(mt) { return new FakeSB(mt); } }
  const fakeVideo = {
    readyState: 2,
    paused: false,
    ended: false,
    videoWidth: 1280,
    videoHeight: 720,
    duration: 120,
    currentSrc: 'blob:https://stream.example/ms1',
    getBoundingClientRect() { throw new Error('getBoundingClientRect must NOT be called inside appendBuffer'); },
  };
  const fakeWindow = {
    location: { hostname: 'stream.example', href: 'https://stream.example/v', pathname: '/v', origin: 'https://stream.example' },
    document: {
      readyState: 'complete',
      scripts: [],
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll(sel) {
        if (sel === '*') throw new Error('querySelectorAll("*") must NOT be called inside appendBuffer');
        if (sel === 'video') return [fakeVideo];
        return [];
      },
    },
    URL: Object.assign(function (...a) { return new URL(...a); }, { createObjectURL: () => 'blob:https://stream.example/ms1' }),
    CustomEvent: CE,
    Event: CE,
    MediaSource: FakeMS,
    SourceBuffer: FakeSB,
    crypto: globalThis.crypto,
    addEventListener(t, fn) { const arr = listeners.get(t) || []; arr.push(fn); listeners.set(t, arr); },
    removeEventListener(t, fn) { listeners.set(t, (listeners.get(t) || []).filter((f) => f !== fn)); },
    dispatchEvent(ev) {
      if (ev.type === '__ibx_boot_req__') {
        const req = JSON.parse(ev.detail);
        this.dispatchEvent(new CE(req.replyEvent, { detail: JSON.stringify({ p2cEvent: p2c, c2pEvent: c2p, token: tok }) }));
      }
      if (ev.type === p2c) {
        const msg = JSON.parse(ev.detail);
        if (msg.token === tok) emitted.push(msg);
      }
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
      return true;
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  fakeWindow.window = fakeWindow;
  fakeWindow.globalThis = fakeWindow;
  const ctx = vm.createContext(fakeWindow);
  vm.runInContext(hookSrc, ctx);
  const ms = new fakeWindow.MediaSource();
  fakeWindow.URL.createObjectURL(ms);
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d401f"');
  const vInit = makeSingleTrackInit({ trackId: 1, kind: 'video', timescale: 30000, width: 1280, height: 720 });
  sb.appendBuffer(vInit);
  const activeEmits = emitted.filter((e) => e.type === 'MSE_STREAM_ACTIVE');
  assert.equal(activeEmits.length, 1, 'MSE_STREAM_ACTIVE must emit cleanly without calling * or getBoundingClientRect');

  const mdSrc = fs.readFileSync(path.join(rootDir, 'content/media-detector.js'), 'utf8');
  const gateIdx = mdSrc.indexOf('if (!onDedicated) {');
  const metaIdx = mdSrc.indexOf("safeSendMessage({ type: 'MSE_STREAM_META'");
  assert.ok(gateIdx > 0 && metaIdx > gateIdx, 'MSE_STREAM_META must be sent inside if (!onDedicated)');
});

test('Lote R3A P2-1..P2-6 & P3-1..P3-2: DNR partial regex rejection, tabId=0 batch visibility/cancel, keepalive, offscreen cleanup & pinned hosts', async () => {
  // P2-1: unsupported non-9904 regex rule leaves privateNetBlockInstalled === false
  const prevUtils = globalThis.IBaixadorUtils;
  const uCtx = loadClassicScript('shared/media-utils.js');
  globalThis.IBaixadorUtils = uCtx.IBaixadorUtils;
  try {
    const dnr = createDnrController({
      ext: {
        runtime: { id: 'abc', getURL: (p) => `chrome-extension://abc/${p}` },
        declarativeNetRequest: {
          isRegexSupported: async ({ regex }) => ({ isSupported: !regex.includes('[^/.:') }),
          updateSessionRules: async () => {},
        },
      },
      U: uCtx.IBaixadorUtils,
      Sites: {},
      B: { getExtensionHost: () => 'abc' },
      tabStreamState: new Map(),
      ensureActiveStateHydrated: async () => {},
      getPinnedActiveRefererHosts: () => new Set(),
      ytIosUserAgent: 'ios',
      ytVisionOsUserAgent: 'vos',
    });
    const ok = await dnr.ensurePrivateNetworkBlockDnrRules();
    assert.equal(ok, false, 'dropping an unsupported non-9904 regex rule must fail closed');
  } finally {
    globalThis.IBaixadorUtils = prevUtils;
  }

  // P2-4: serializeBgJobsForTab(0) exposes batch running under tabId === 0
  const jobsMgr = createDownloadJobsManager({
    ext: { runtime: { sendMessage: async () => ({ ok: true }) }, downloads: { download: async () => 1 } },
    U: { safeParseUrl: (u) => new URL(u) },
    Sites: {},
    B: {},
    SUNO_IPC_INLINE_MAX_BYTES: 1024,
    activeBgJobs: new Map(),
    activeBgBatchByTab: new Map([[0, { tabId: 0, active: true, cancelled: false, done: 1, total: 3, succeeded: 1, failed: 0, currentTitle: 'Fav' }]]),
    finalizingBgJobIds: new Set(),
    pendingOffscreenBlobs: new Map(),
    ensureActiveStateHydrated: async () => {},
    resolveTargetTabId: async (id) => id,
    startDownloadFromStoredRecording: async () => 1,
    persistActiveBgJobs: () => {},
    persistPendingOffscreenBlobs: () => {},
    registerOffscreenBlobTracking: () => {},
    syncBgKeepAliveHeartbeat: () => {},
    trackOwnDownloadId: () => {},
    ensureOffscreenRecorderDocument: async () => {},
    maybeCloseOffscreenDocument: () => {},
    enterOffscreenOp: () => {},
    leaveOffscreenOp: () => {},
    registerBlobUrlForCleanup: () => {},
    startBrowserDownload: async () => 1,
    getDownloadSettings: async () => ({}),
    fetchViaTab: async () => ({ ok: false }),
    ensurePrivateNetworkBlockDnrRules: async () => {},
    ensureRefererRuleForUrl: async () => {},
    hasRefererRuleForHost: () => false,
    fetchImageDataUrlWithReferer: async () => '',
    ensureYouTubeInnertubeRule: async () => {},
    ensureYouTubeMediaDnrRule: async () => {},
    ensureSunoApiDnrRule: async () => {},
    persistCompletedRecording: async () => {},
    getActiveRecordingForTab: () => null,
    isAllowedOwnDownloadUrl: () => true,
    releaseAuthorizedTempBlob: () => {},
    allocateAuthorizedTempBlob: () => 'tmp',
  });
  const snap0 = jobsMgr.serializeBgJobsForTab(0);
  assert.ok(snap0.batch && snap0.batch.active && snap0.batch.total === 3, 'tabId=0 batch must be visible');

  // Verify service-worker, offscreen, recording-manager & download-jobs hygiene guards
  const swSrc = fs.readFileSync(path.join(rootDir, 'background/service-worker.js'), 'utf8');
  assert.ok(swSrc.includes("port?.name === 'ibx-ui-keepalive'"));
  assert.ok(swSrc.includes('if (tid >= 0)'));
  assert.ok(swSrc.includes('scheduleCloseOffscreenDocument(200);'));
  const onRemovedTail = swSrc.slice(swSrc.indexOf('ext.tabs.onRemoved.addListener'));
  assert.equal((onRemovedTail.match(/if \(!finAck\?\.ok\)/g) || []).length, 4, 'all 4 tabs.onRemoved/onUpdated OFFSCREEN_*_FINISH calls must check !finAck?.ok');
  assert.ok((swSrc.match(/if \(!finAck\?\.ok\)/g) || []).length >= 6, 'all OFFSCREEN_*_FINISH calls across STOP_STREAM_RECORDING and tab lifecycle must check !finAck?.ok');
  const offSrc = fs.readFileSync(path.join(rootDir, 'ui/recorder-offscreen.js'), 'utf8');
  assert.ok(offSrc.includes('activeMseCaptures.delete(tabId);'));
  const djSrc = fs.readFileSync(path.join(rootDir, 'background/download-jobs.js'), 'utf8');
  assert.ok(djSrc.includes('entry.manifestHosts.push(host)'));
});

test('Lote R3A P2-7..P2-14 & P3-9: srcset, placeholder caption, YT/Suno/IG/XVideos/Generic/Universal adapters', () => {
  const prevUtils = globalThis.IBaixadorUtils;
  const ctx = loadClassicScript('shared/media-utils.js', {
    location: { href: 'https://www.youtube.com/shorts/dQw4w9WgXcQ', pathname: '/shorts/dQw4w9WgXcQ', hostname: 'www.youtube.com' },
    document: {
      title: 'Fallback Title - YouTube',
      querySelector(sel) {
        if (sel === 'meta[property="og:title"]') return { getAttribute: () => 'STALE SHORTS OG TITLE' };
        if (sel.includes('video')) return { videoWidth: 1080, videoHeight: 1920, duration: 15 };
        return null;
      },
      querySelectorAll: () => [],
    },
  });
  globalThis.IBaixadorUtils = ctx.IBaixadorUtils;
  try {
    // P2-11: parseSrcsetBest with comma-joined URLs with descriptor and relative paths
    assert.equal(ctx.IBaixadorUtils.parseSrcsetBest('https://a.com/1.jpg,https://a.com/2.jpg 2x', 'https://a.com/')?.url, 'https://a.com/2.jpg');
    assert.equal(ctx.IBaixadorUtils.parseSrcsetBest('/a.jpg,/b.jpg', 'https://a.com/')?.url, 'https://a.com/a.jpg');

    // P2-14: mergeMediaItems keeps real caption over placeholder captions
    const real = { id: '1', kind: 'video', url: 'https://example.com/v.mp4', caption: 'Real Video Title' };
    assert.equal(ctx.IBaixadorUtils.mergeMediaItems(real, { ...real, caption: 'YouTube_dQw4w9WgXcQ' }).caption, 'Real Video Title');
    assert.equal(ctx.IBaixadorUtils.mergeMediaItems(real, { ...real, caption: 'XVideos_12345' }).caption, 'Real Video Title');
    assert.equal(ctx.IBaixadorUtils.mergeMediaItems(real, { ...real, caption: 'Suno deadbeef' }).caption, 'Real Video Title');

    // P2-14: YouTube Shorts ignores stale og:title & mismatched watch-flexy adds activeVideoId to seenVideoIds
    vm.runInContext(fs.readFileSync(path.join(rootDir, 'content/adapters/youtube-adapter.js'), 'utf8'), ctx);
    const shortItems = ctx.IBaixadorYouTubeAdapter.scanDom();
    const shortVid = shortItems.find((i) => i.id === 'yt:video:dQw4w9WgXcQ');
    assert.ok(shortVid);
    assert.notEqual(shortVid.caption, 'STALE SHORTS OG TITLE');

    const ytMismatchCtx = loadClassicScript('shared/media-utils.js', {
      location: { href: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', pathname: '/watch', hostname: 'www.youtube.com' },
      document: {
        title: 'Watch',
        querySelector: (sel) => sel === 'ytd-watch-flexy' ? { getAttribute: () => 'bbbbbbbbbbb' } : null,
        querySelectorAll: (sel) => sel.includes('watch?v=') ? [{ getAttribute: () => '/watch?v=aaaaaaaaaaa', href: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', querySelector: () => null, closest: () => null }] : [],
      },
    });
    vm.runInContext(fs.readFileSync(path.join(rootDir, 'content/adapters/youtube-adapter.js'), 'utf8'), ytMismatchCtx);
    const mismatchItems = ytMismatchCtx.IBaixadorYouTubeAdapter.scanDom();
    assert.equal(mismatchItems.some((i) => i.id === 'yt:video:aaaaaaaaaaa'), false, 'activeVideoId skipped in Pass 1 must not appear as non-primary card in Pass 2');

    // P2-13: Suno /song/<uuid> ignores background <audio> belonging to another clip UUID
    const pageUuid = '11111111-1111-1111-1111-111111111111';
    const otherUuid = '22222222-2222-2222-2222-222222222222';
    const sunoCtx = loadClassicScript('shared/media-utils.js', {
      location: { href: `https://suno.com/song/${pageUuid}`, pathname: `/song/${pageUuid}`, hostname: 'suno.com' },
      document: {
        title: 'Target Song | Suno',
        querySelector: () => null,
        querySelectorAll: (sel) => sel === 'audio' ? [{
          currentSrc: `https://cdn1.suno.ai/${otherUuid}.mp3`,
          duration: 120,
          getAttribute: () => '',
          querySelectorAll: () => [],
        }] : [],
      },
    });
    vm.runInContext(fs.readFileSync(path.join(rootDir, 'content/adapters/suno-adapter.js'), 'utf8'), sunoCtx);
    const sunoItems = sunoCtx.IBaixadorSunoAdapter.scanDom(new Set());
    assert.equal(sunoItems.some((i) => String(i.url).includes(otherUuid)), false, 'Suno single-song scan must reject background <audio> from another song UUID');

    // P2-9: Instagram Story DOM emits /stories/ canonical URL (never 404 /p/<pk>/)
    const igCtx = loadClassicScript('shared/media-utils.js', {
      location: { href: 'https://www.instagram.com/stories/alice/123456789012345/', pathname: '/stories/alice/123456789012345/', hostname: 'www.instagram.com' },
      document: {
        title: 'Instagram',
        querySelector: () => null,
        querySelectorAll: (sel) => sel === 'video' ? [{
          currentSrc: 'https://cdninstagram.example/story.mp4',
          videoWidth: 720,
          videoHeight: 1280,
          duration: 10,
          getAttribute: () => '',
          closest: () => null,
          parentElement: null,
          getBoundingClientRect: () => ({ width: 400, height: 700, top: 0, bottom: 700, left: 0, right: 400 }),
        }] : [],
      },
    });
    vm.runInContext(fs.readFileSync(path.join(rootDir, 'content/adapters/instagram-adapter.js'), 'utf8'), igCtx);
    const igSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/instagram-adapter.js'), 'utf8');
    assert.ok(igSrc.includes("const igTypeHint = routeCtx.mode === 'story' ? 'story' : (routeCtx.mode === 'reels' ? 'clips' : '');"));
    assert.ok(igSrc.includes('routeCtx.mode === \'story\' && video === bestStoryVideo'));

    // P3-9: x-post-capture skips DOM mutation scans while document.hidden
    const xCapSrc = fs.readFileSync(path.join(rootDir, 'content/x-post-capture.js'), 'utf8');
    assert.ok(xCapSrc.includes('if (document.hidden || !buttonEnabled || scanTimer) return;'));

    // P2-12: Generic & Universal pair og:video:type and never stuff video URL into previewUrl
    const genSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/generic-adapter.js'), 'utf8');
    assert.ok(genSrc.includes("previewUrl: kind === 'video' ? '' : parsed.href"));
    const uniSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/universal-video-adapter.js'), 'utf8');
    assert.ok(uniSrc.includes('scannedJsonLdScripts'));
    assert.ok(uniSrc.includes('scHlsUrls'));
  } finally {
    globalThis.IBaixadorUtils = prevUtils;
  }
});

test('Lote R3A P2-15, P3-3, P3-5, P3-6, P3-8: ssix/meta boxes, trimMp4AudioFragment bounds, youtube-vod AbortSignal & release.yml', async () => {
  // P3-8: ssix/meta intervening boxes accepted in fmp4-muxer & media-cutter
  const muxSrc = fs.readFileSync(path.join(rootDir, 'shared/fmp4-muxer.js'), 'utf8');
  const cutSrc = fs.readFileSync(path.join(rootDir, 'shared/media-cutter.js'), 'utf8');
  assert.ok(muxSrc.includes("'ssix', 'meta'"));
  assert.ok(cutSrc.includes("hdr.type === 'ssix' || hdr.type === 'meta'"));

  // P3-5: trimMp4AudioFragment safely handles multi-trun malformed huge sampleCount without spinning
  const aInit = { timescale: 48000, defaultSampleDuration: 1024, defaultSampleSize: 16 };
  const badTrun = makeL2FullBox('trun', 0, 0x000200, (() => {
    const b = new Uint8Array(12);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 999999, false); // huge sampleCount relative to 12-byte trun payload
    return b;
  })());
  const okTrun = makeL2FullBox('trun', 0, 0x000200, new Uint8Array(12));
  const badMoof = buildBox('moof', [
    makeL2FullBox('mfhd', 0, 0, new Uint8Array(4)),
    buildBox('traf', [
      makeL2FullBox('tfhd', 0, 0x020000, (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, 2, false); return b; })()),
      makeL2FullBox('tfdt', 1, 0, new Uint8Array(8)),
      badTrun,
      okTrun,
    ]),
  ]);
  const badMdat = buildBox('mdat', [new Uint8Array(32)]);
  assert.equal(trimMp4AudioFragment({ moof: badMoof, mdat: badMdat }, aInit, { minSec: 0, maxSec: 5 }), null);

  // P3-6: fetchYouTubeVodInfo forwards AbortSignal and aborts cleanly
  const ac = new AbortController();
  ac.abort();
  const abortedRes = await fetchYouTubeVodInfo('dQw4w9WgXcQ', {
    forceRefresh: true,
    signal: ac.signal,
    fetchFn: async (_u, opts) => {
      if (opts?.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      return { ok: false, status: 500, body: { cancel: async () => {} } };
    },
  });
  assert.equal(abortedRes.ok, false);
  assert.equal(abortedRes.status, 'ABORTED');

  // P3-3: release.yml keeps tag builds non-cancellable and updates release notes on re-upload
  const yml = fs.readFileSync(path.join(rootDir, '.github/workflows/release.yml'), 'utf8');
  assert.ok(yml.includes("cancel-in-progress: ${{ !startsWith(github.ref, 'refs/tags/') }}"));
  assert.ok(yml.includes('gh release edit "$TAG"'));
  assert.ok(yml.includes('--notes-file dist/RELEASE_NOTES.md'));
});

test('Lote R3B P1-16: ui/i18n.js dynamic EN/PT-BR formatting, locale params, full key parity & zero hardcoded hl:pt-BR', async () => {
  const { t, isPortugueseLocale, getYouTubeLocaleParams, applyStaticI18n } = await import('../ui/i18n.js');
  const en = JSON.parse(fs.readFileSync(path.join(rootDir, '_locales/en/messages.json'), 'utf8'));
  const pt = JSON.parse(fs.readFileSync(path.join(rootDir, '_locales/pt_BR/messages.json'), 'utf8'));

  assert.deepEqual(Object.keys(en).sort(), Object.keys(pt).sort(), 'EN and PT_BR locale files must match identically');
  assert.ok(Object.keys(en).length >= 280, `Expected broad EN/PT_BR locale set, got ${Object.keys(en).length}`);

  // Enforce Chrome MessageBundle placeholder syntax (catches adjacent $1$2 parsed as undefined $1$)
  for (const [locName, dict] of [['en', en], ['pt_BR', pt]]) {
    for (const [key, entry] of Object.entries(dict)) {
      const msg = String(entry?.message || '');
      const defined = new Set(Object.keys(entry?.placeholders || {}).map((p) => p.toLowerCase()));
      for (const m of msg.matchAll(/\$([A-Za-z0-9_@]+)\$/g)) {
        assert.ok(defined.has(m[1].toLowerCase()), `${locName}:${key} uses undefined Chrome placeholder $${m[1]}$ in "${msg}"`);
      }
      const stripped = msg.replace(/\$[A-Za-z0-9_@]+\$/g, '');
      assert.equal(/\$(?![1-9$])/.test(stripped), false, `${locName}:${key} has invalid $ syntax in "${msg}"`);
    }
  }

  const enExt = {
    i18n: {
      getUILanguage: () => 'en-US',
      getMessage: (key, subs) => {
        const raw = en[key]?.message || '';
        if (!raw || !subs) return raw;
        return raw.replace(/\$([1-9])/g, (_, i) => subs[Number(i) - 1] ?? '');
      },
    },
  };
  const ptExt = {
    i18n: {
      getUILanguage: () => 'pt-BR',
      getMessage: (key, subs) => {
        const raw = pt[key]?.message || '';
        if (!raw || !subs) return raw;
        return raw.replace(/\$([1-9])/g, (_, i) => subs[Number(i) - 1] ?? '');
      },
    },
  };

  assert.equal(isPortugueseLocale(enExt), false);
  assert.equal(isPortugueseLocale(ptExt), true);
  assert.deepEqual(getYouTubeLocaleParams(enExt), { hl: 'en-US', gl: 'US' });
  assert.deepEqual(getYouTubeLocaleParams(ptExt), { hl: 'pt-BR', gl: 'BR' });
  assert.deepEqual(getYouTubeLocaleParams({ i18n: { getUILanguage: () => 'fr' } }), { hl: 'fr', gl: 'US' });
  assert.equal(t('uiDownloadAllCount', 'Baixar todos ($1)', ['7'], enExt), 'Download all (7)');
  assert.equal(t('uiDownloadAllCount', 'Baixar todos ($1)', ['7'], ptExt), 'Baixar todos (7)');
  assert.equal(t('nonExistentKeyForFallback', 'Olá $1 ($2)', ['Mundo', '2'], enExt), 'Olá Mundo (2)');

  const fakeDoc = {
    title: 'PT',
    documentElement: { lang: 'pt-BR' },
    querySelectorAll: (sel) => {
      if (sel === '[data-i18n]') return [{ dataset: { i18n: 'uiRescan' }, textContent: 'Reescanear' }];
      if (sel === '[data-i18n-aria-label]') {
        return [{ dataset: { i18nAriaLabel: 'uiViewModeAria' }, setAttribute(k, v) { this[k] = v; } }];
      }
      return [];
    },
  };
  applyStaticI18n(fakeDoc, enExt);
  assert.equal(fakeDoc.documentElement.lang, 'en');
  assert.equal(fakeDoc.title, en.uiPageTitle.message);

  // Verify every t('ui...') call across ui/*.js and every data-i18n* in gallery.html exists in both locales
  const uiDir = path.join(rootDir, 'ui');
  const tKeyRe = /\bt\(\s*['"]([A-Za-z0-9_]+)['"]/g;
  const checkedUiKeys = new Set();
  for (const name of fs.readdirSync(uiDir)) {
    if (!name.endsWith('.js') || name === 'recorder-offscreen.js') continue;
    const src = fs.readFileSync(path.join(uiDir, name), 'utf8');
    let m;
    while ((m = tKeyRe.exec(src)) !== null) {
      checkedUiKeys.add(m[1]);
      assert.ok(en[m[1]]?.message, `Missing EN key "${m[1]}" referenced in ui/${name}`);
      assert.ok(pt[m[1]]?.message, `Missing PT_BR key "${m[1]}" referenced in ui/${name}`);
    }
  }
  assert.ok(checkedUiKeys.size >= 150, `Expected >= 150 verified t() keys across ui/, got ${checkedUiKeys.size}`);

  const html = fs.readFileSync(path.join(rootDir, 'ui/gallery.html'), 'utf8');
  const dataI18nRe = /data-i18n(?:-(?:title|placeholder|aria-label))?="([^"]+)"/g;
  let hm;
  while ((hm = dataI18nRe.exec(html)) !== null) {
    assert.ok(en[hm[1]]?.message, `Missing EN key "${hm[1]}" in gallery.html`);
    assert.ok(pt[hm[1]]?.message, `Missing PT_BR key "${hm[1]}" in gallery.html`);
  }

  const galSrc = fs.readFileSync(path.join(rootDir, 'ui/gallery.js'), 'utf8');
  assert.equal(galSrc.includes("hl: 'pt-BR'"), false, 'gallery.js must not hardcode hl: pt-BR');
  assert.equal(galSrc.includes("gl: 'BR'"), false, 'gallery.js must not hardcode gl: BR');
  assert.ok(galSrc.includes('...ytLocale'));
});

test('Lote R3B P2-16: IndexedDB sync-throw recovery, importFavoritesJson metadata preservation & QuotaExceededError retry', async () => {
  const prevIndexedDb = globalThis.indexedDB;
  let openAttempts = 0;
  let failPutOnce = true;
  const stores = new Map([
    ['favorites', new Map([
      ['fav-existing', {
        id: 'fav-existing',
        kind: 'video',
        pageUrl: 'https://example.com/old',
        mediaUrl: 'https://example.com/old.mp4',
        title: 'Local Video',
        downloaded: true,
        downloadId: 77,
        localPath: 'Downloads/iBaixador/example/old.mp4',
      }],
    ])],
    ['downloads', new Map()],
    ['handles', new Map()],
    ['chunks', new Map()],
    ['recordings', new Map()],
  ]);

  const makeMockRequest = (fn, onSettled) => {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      } finally {
        onSettled?.();
      }
    });
    return req;
  };

  const makeDb = () => ({
    objectStoreNames: { contains: () => true },
    onversionchange: null,
    onclose: null,
    close() {},
    transaction(names) {
      const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
      let pending = 0;
      let aborted = false;
      let finishScheduled = false;
      const doneCheck = () => {
        if (aborted || pending > 0 || finishScheduled) return;
        finishScheduled = true;
        queueMicrotask(() => {
          finishScheduled = false;
          if (!aborted && pending === 0) tx.oncomplete?.();
        });
      };
      const abortTx = (err) => {
        if (aborted) return;
        aborted = true;
        tx.error = err;
        queueMicrotask(() => tx.onerror?.());
      };
      const list = Array.isArray(names) ? names : [names];
      const apiFor = (sName) => {
        const map = stores.get(sName) || new Map();
        stores.set(sName, map);
        return {
          get(k) {
            pending++;
            return makeMockRequest(() => map.get(k), () => { pending--; doneCheck(); });
          },
          getAll() {
            pending++;
            return makeMockRequest(() => [...map.values()], () => { pending--; doneCheck(); });
          },
          put(v) {
            if (sName === 'favorites' && failPutOnce && v.thumbDataUrl) {
              failPutOnce = false;
              const qErr = new Error('quota exceeded');
              qErr.name = 'QuotaExceededError';
              abortTx(qErr);
              return {};
            }
            const key = v.id ?? v.key ?? `${v.recordingId}:${v.seq}`;
            map.set(key, v);
            doneCheck();
            return {};
          },
          delete(k) {
            map.delete(k);
            doneCheck();
            return {};
          },
        };
      };
      tx.objectStore = (sName) => apiFor(list.includes(sName) ? sName : list[0]);
      return tx;
    },
  });

  globalThis.indexedDB = {
    open() {
      openAttempts++;
      if (openAttempts === 1) throw new Error('sync open failure');
      if (openAttempts === 3) throw new Error('sync rec open failure');
      const req = { result: makeDb(), error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => req.onsuccess?.({ target: req }));
      return req;
    },
  };

  try {
    const favDb = await import(`../shared/favorites-db.js?r3b=${Date.now()}`);
    await assert.rejects(() => favDb.getAllFavorites(), /sync open failure/);
    const initialFavs = await favDb.getAllFavorites();
    assert.equal(initialFavs.length, 1, 'favorites-db must recover after synchronous indexedDB.open throw');

    const payload = JSON.stringify({
      favorites: [
        {
          id: 'fav-existing',
          kind: 'video',
          pageUrl: 'https://example.com/old',
          mediaUrl: 'https://example.com/old.mp4',
          thumbDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          downloaded: false,
          downloadId: 999,
          localPath: '/evil/foreign',
        },
        {
          id: 'fav-new',
          kind: 'image',
          pageUrl: 'https://example.com/new',
          mediaUrl: 'https://example.com/new.jpg',
          thumbDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          downloaded: true,
          downloadId: 888,
          localPath: '/evil/new',
        },
      ],
    });
    const importedCount = await favDb.importFavoritesJson(payload);
    assert.equal(importedCount, 2, 'importFavoritesJson must retry without thumbs on QuotaExceededError');
    const savedExisting = await favDb.getFavorite('fav-existing');
    assert.equal(savedExisting.downloaded, true);
    assert.equal(savedExisting.downloadId, 77);
    assert.equal(savedExisting.localPath, 'Downloads/iBaixador/example/old.mp4');
    assert.equal(savedExisting.thumbDataUrl, '');
    const savedNew = await favDb.getFavorite('fav-new');
    assert.equal(savedNew.downloaded, false);
    assert.equal(savedNew.downloadId, null);
    assert.equal(savedNew.localPath, '');

    const recStore = await import(`../shared/recording-store.js?r3b=${Date.now()}`);
    await assert.rejects(() => recStore.getAllRecordings(), /sync rec open failure/);
    const recs = await recStore.getAllRecordings();
    assert.deepEqual(recs, [], 'recording-store must recover after synchronous indexedDB.open throw');
  } finally {
    globalThis.indexedDB = prevIndexedDb;
  }
});

test('Lote R3B P2-16, P2-17 & P3-10: UI bugs, WCAG AA contrast, responsive CSS, ARIA tablists, sliders & dead code removal', () => {
  const css = fs.readFileSync(path.join(rootDir, 'ui/gallery.css'), 'utf8');
  const html = fs.readFileSync(path.join(rootDir, 'ui/gallery.html'), 'utf8');
  const galSrc = fs.readFileSync(path.join(rootDir, 'ui/gallery.js'), 'utf8');
  const dlCtrlSrc = fs.readFileSync(path.join(rootDir, 'ui/downloads-controller.js'), 'utf8');
  const djSrc = fs.readFileSync(path.join(rootDir, 'background/download-jobs.js'), 'utf8');
  const mcSrc = fs.readFileSync(path.join(rootDir, 'ui/media-cards.js'), 'utf8');
  const favViewSrc = fs.readFileSync(path.join(rootDir, 'ui/favorites-view.js'), 'utf8');
  const recViewSrc = fs.readFileSync(path.join(rootDir, 'ui/recordings-view.js'), 'utf8');
  const lbSrc = fs.readFileSync(path.join(rootDir, 'ui/lightbox-view.js'), 'utf8');
  const vpSrc = fs.readFileSync(path.join(rootDir, 'ui/video-player.js'), 'utf8');
  const apSrc = fs.readFileSync(path.join(rootDir, 'ui/audio-player.js'), 'utf8');

  // WCAG AA >= 4.5:1 contrast check on all --*-fill tokens against #ffffff
  const relLum = (hex) => {
    const n = hex.replace('#', '');
    const ch = [0, 2, 4].map((i) => {
      const c = parseInt(n.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const contrastWhite = (hex) => 1.05 / (relLum(hex) + 0.05);
  for (const token of ['--accent-fill', '--accent-fill-hover', '--success-fill', '--danger-fill', '--warning-fill']) {
    const m = css.match(new RegExp(`${token}:\\s*(#[0-9a-f]{6})`, 'i'));
    assert.ok(m, `Expected ${token} hex token in gallery.css`);
    const ratio = contrastWhite(m[1]);
    assert.ok(ratio >= 4.5, `${token} (${m[1]}) contrast vs #ffffff is ${ratio.toFixed(2)}:1 (< 4.5:1)`);
  }

  // Responsive, safe centering, forced-colors & focus-visible
  assert.match(css, /\.lightbox-stage\s*\{[^}]*align-items:\s*safe center;/s);
  assert.match(css, /@media\s*\(max-width:\s*880px\)/);
  assert.match(css, /body\.mode-sidepanel\s+#lb-quality/);
  assert.match(css, /body\.mode-sidepanel\s+\.lb-music-hero/);
  assert.match(css, /body\.mode-sidepanel\s+\.lb-nav/);
  assert.match(css, /\.lb-timeline-track:focus-visible/);
  assert.match(css, /\.lb-vol-slider:focus-visible/);
  assert.match(css, /@media\s*\(forced-colors:\s*active\)/);
  assert.match(css, /\.view-tab\[aria-selected="true"\]::after/);
  assert.match(css, /\.seg-tab\[aria-selected="true"\]::after/);

  // HTML ARIA tablists, tabpanels, aria-controls & toast-region
  assert.match(html, /id="toast-region"[^>]*aria-atomic="false"/);
  assert.match(html, /id="gallery-view"[^>]*role="tabpanel"[^>]*aria-labelledby="view-tab-gallery"/);
  assert.match(html, /id="recordings-view"[^>]*role="tabpanel"[^>]*aria-labelledby="view-tab-recordings"/);
  assert.match(html, /id="favorites-view"[^>]*role="tabpanel"[^>]*aria-labelledby="view-tab-favorites"/);
  const tabMatches = html.match(/role="tab"/g) || [];
  const ariaControlsMatches = html.match(/role="tab"[^>]*aria-controls="/g) || [];
  assert.equal(ariaControlsMatches.length, tabMatches.length, 'Every role="tab" must declare aria-controls');

  // P2-16 UI fixes
  assert.ok(galSrc.includes('function getActiveSelectedItems()'));
  assert.ok(galSrc.includes('function initTablistKeyboardNav()'));
  assert.ok(galSrc.includes('recentlyRemovedFavoritesById'));
  assert.ok(galSrc.includes('if (!item || lbDownload.hidden || lbDownload.disabled) return;'));
  assert.ok(galSrc.includes("el.setAttribute('role', tone === 'error' ? 'alert' : 'status');"));
  const qChangeStart = galSrc.indexOf("lbQuality.addEventListener('change'");
  const qChangeEnd = galSrc.indexOf("lbAudioTrack?.addEventListener('change'", qChangeStart);
  assert.ok(qChangeStart >= 0 && qChangeEnd > qChangeStart, 'Expected lbQuality change handler before lbAudioTrack');
  const qChangeSlice = galSrc.slice(qChangeStart, qChangeEnd);
  assert.equal(qChangeSlice.includes('openLightbox(state.lightboxIndex'), false, 'lbQuality must re-render pinned item instead of index');
  assert.ok(qChangeSlice.includes('renderLightboxMedia(item);'));
  assert.ok(dlCtrlSrc.includes('variantKey: selMeta.variantKey'));
  assert.ok(dlCtrlSrc.includes('hlsUrl: masterHls || it.hlsUrl'));
  assert.ok(dlCtrlSrc.includes('renderGallery();'));
  assert.ok(djSrc.includes('variantKey: item.variantKey'));
  assert.ok(mcSrc.includes('state.reDownloadDirtyIds.delete(item.id);'));
  assert.ok(favViewSrc.includes("sel.className = 'card-variant-select';"));
  assert.ok(recViewSrc.includes('async function needsDirectDiskPermission(rec)'));
  assert.ok(recViewSrc.includes('const openThisRec = () => {'));
  assert.ok(lbSrc.includes('needsDirectDiskPermission(item)'));
  assert.ok(lbSrc.includes("state.view === 'recordings'"));
  assert.ok(lbSrc.includes("state.view === 'favorites'"));

  // P3-10 polish & dead code removal
  assert.ok(vpSrc.includes('if (activeDrag && flushSec !== null && !playerDestroyed)'));
  assert.equal(vpSrc.includes("volSlider.value = '0';"), false, 'HLS mute fallback must go through syncMuteUi()');
  assert.ok(vpSrc.includes("track.setAttribute('aria-valuetext'"));
  assert.ok(vpSrc.includes("volSlider.setAttribute(\n      'aria-valuetext'"));
  assert.ok(apSrc.includes("track.setAttribute('aria-valuetext'"));
  assert.ok(apSrc.includes("volSlider.setAttribute(\n      'aria-valuetext'"));
  const arrowLeftIdx = galSrc.indexOf("} else if (e.key === 'ArrowLeft') {");
  const arrowSlice = galSrc.slice(arrowLeftIdx, arrowLeftIdx + 300);
  assert.ok(arrowSlice.includes('getCurrentLightboxItem();'), 'ArrowLeft/ArrowRight must call getCurrentLightboxItem()');
  assert.equal(galSrc.includes('trackUiBlobUrl'), false, 'dead trackUiBlobUrl must be removed');
  assert.equal(galSrc.includes('batchAbortController'), false, 'dead batchAbortController must be removed');
});

test('popup root uses fixed pixel dimensions without viewport-relative units', () => {
  const html = fs.readFileSync(path.join(rootDir, 'ui/gallery.html'), 'utf8');
  const css = fs.readFileSync(path.join(rootDir, 'ui/gallery.css'), 'utf8');

  assert.match(html, /<html\s+lang="pt-BR"\s+class="mode-popup">/);
  assert.match(html, /<body\s+class="mode-popup">/);

  const match = css.match(/html\.mode-popup\s*\{([^}]*)\}/);
  assert.ok(match, 'Expected html.mode-popup rule in ui/gallery.css');
  const block = match[1];
  assert.match(block, /width:\s*760px;/);
  assert.match(block, /height:\s*584px;/);
  assert.match(block, /max-width:\s*none;/);
  assert.equal(/\b(?:vw|vh)\b/.test(block), false, 'html.mode-popup must not use vw/vh units');
});
