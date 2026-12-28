import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function createMockVideoElement(overrides = {}) {
  const listeners = new Map();
  let currentTimeVal = overrides.currentTime ?? 0;

  const video = {
    readyState: 4,
    videoWidth: 1920,
    videoHeight: 1080,
    duration: 600,
    paused: false,
    ended: false,
    muted: false,
    volume: 1,
    playbackRate: 1,
    playCalls: 0,
    seekHistory: [],
    get currentTime() {
      return currentTimeVal;
    },
    set currentTime(val) {
      currentTimeVal = val;
      video.seekHistory.push(val);
      if (overrides.autoEmitSeeked !== false) {
        setTimeout(() => video.emit('seeked'), overrides.seekDelayMs ?? 15);
      }
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      const entry = { fn, once: Boolean(opts?.once) };
      listeners.get(type).add(entry);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.fn === fn) set.delete(entry);
      }
    },
    emit(type, ev = {}) {
      const set = listeners.get(type);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.once) set.delete(entry);
        entry.fn(ev);
      }
    },
    getBoundingClientRect() {
      return { width: video.videoWidth, height: video.videoHeight };
    },
    async play() {
      video.playCalls++;
      video.paused = false;
    },
    captureStream() {
      return overrides.stream || {
        getVideoTracks: () => [{ kind: 'video', id: 'v1' }],
        getAudioTracks: () => [{ kind: 'audio', id: 'a1' }],
      };
    },
    ...overrides,
  };
  if ('currentTime' in overrides) {
    currentTimeVal = overrides.currentTime;
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      enumerable: true,
      get: () => currentTimeVal,
      set: (val) => {
        currentTimeVal = val;
        video.seekHistory.push(val);
        if (overrides.autoEmitSeeked !== false) {
          setTimeout(() => video.emit('seeked'), overrides.seekDelayMs ?? 15);
        }
      },
    });
  }
  return video;
}

function loadMediaDetectorSandbox({ videoEl, supportedMimes = [], extraWindow = {}, locationOverrides = {}, customAdapters = {} } = {}) {
  const sentMessages = [];
  const recorderInstances = [];
  let messageListener = null;

  class MockMediaStream {
    constructor(tracks = []) {
      this._tracks = [...tracks];
    }
    getVideoTracks() {
      return this._tracks.filter((t) => t.kind === 'video');
    }
    getAudioTracks() {
      return this._tracks.filter((t) => t.kind === 'audio');
    }
    getTracks() {
      return [...this._tracks];
    }
  }

  class MockMediaRecorder {
    static isTypeSupported(mt) {
      return supportedMimes.includes(mt);
    }
    constructor(stream, opts = {}) {
      this.stream = stream;
      this.opts = opts;
      this.mimeType = opts.mimeType || supportedMimes[0] || 'video/webm';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      this.startedTimeslice = null;
      this.requestDataCalls = 0;
      recorderInstances.push(this);
    }
    start(timeslice) {
      this.state = 'recording';
      this.startedTimeslice = timeslice;
    }
    requestData() {
      this.requestDataCalls++;
      if (typeof this.ondataavailable === 'function') {
        const bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
        this.ondataavailable({
          data: {
            size: bytes.byteLength,
            arrayBuffer: async () => bytes.buffer.slice(0),
          },
        });
      }
    }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      if (typeof this.onstop === 'function') {
        this.onstop();
      }
    }
  }

  const windowListeners = new Map();
  const mockWindow = {
    addEventListener(type, fn, opts) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add({ fn, once: Boolean(opts?.once) });
    },
    removeEventListener(type, fn) {
      const set = windowListeners.get(type);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.fn === fn) set.delete(entry);
      }
    },
    emitWindow(type, ev = {}) {
      const set = windowListeners.get(type);
      if (!set) return;
      for (const entry of [...set]) {
        if (entry.once) set.delete(entry);
        entry.fn(ev);
      }
    },
    dispatchEvent() {
      return true;
    },
    ...extraWindow,
  };

  const mockDocument = {
    readyState: 'loading',
    title: 'Test Video - YouTube',
    defaultView: mockWindow,
    body: null,
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel.includes('video')) return videoEl || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'video' && videoEl) return [videoEl];
      return [];
    },
  };

  const mockChrome = {
    runtime: {
      id: 'test-ext-id',
      lastError: null,
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        },
      },
      sendMessage(msg, cb) {
        sentMessages.push(msg);
        if (typeof cb === 'function') {
          cb({ ok: true });
          return undefined;
        }
        return Promise.resolve({ ok: true });
      },
      connect() {
        return {
          onDisconnect: { addListener() {} },
          disconnect() {},
        };
      },
    },
  };

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const sandbox = {
    globalThis: null,
    self: null,
    window: mockWindow,
    document: mockDocument,
    location: {
      href: 'https://www.youtube.com/watch?v=T6OpSgmilsw',
      hostname: 'www.youtube.com',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      ...locationOverrides,
    },
    chrome: mockChrome,
    crypto: crypto.webcrypto,
    CustomEvent: MockCustomEvent,
    MediaRecorder: MockMediaRecorder,
    MediaStream: MockMediaStream,
    URL,
    Uint8Array,
    ArrayBuffer,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    atob: (str) => Buffer.from(str, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    ...(customAdapters.omitXAdapter
      ? {}
      : { IBaixadorXAdapter: customAdapters.IBaixadorXAdapter || { isXHost: () => false, scanDom: () => [] } }),
    IBaixadorGenericAdapter: customAdapters.IBaixadorGenericAdapter || { scanDom: () => [] },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const compatCode = fs.readFileSync(path.join(rootDir, 'shared/browser-compat.js'), 'utf8');
  const utilsCode = fs.readFileSync(path.join(rootDir, 'shared/media-utils.js'), 'utf8');
  const detectorCode = fs.readFileSync(path.join(rootDir, 'content/media-detector.js'), 'utf8');

  vm.runInNewContext(compatCode, sandbox);
  vm.runInNewContext(utilsCode, sandbox);
  vm.runInNewContext(detectorCode, sandbox);

  const sendRuntimeMessage = (msg, sender = { id: 'test-ext-id' }) =>
    new Promise((resolve) => {
      assert.ok(typeof messageListener === 'function', 'media-detector should register onMessage listener');
      const ret = messageListener(msg, sender, (resp) => resolve(resp));
      if (ret === false) resolve({ rejected: true });
    });

  return {
    sendRuntimeMessage,
    sentMessages,
    recorderInstances,
    emitWindow: (type, ev) => mockWindow.emitWindow(type, ev),
    sandbox,
  };
}

test('START_TAB_VIDEO_CAPTURE selects adaptive high bitrates for 1080p and 1440p MP4 capture', async () => {
  const video1080 = createMockVideoElement({ videoWidth: 1920, videoHeight: 1080 });
  const env1080 = loadMediaDetectorSandbox({
    videoEl: video1080,
    supportedMimes: ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/webm'],
  });

  const res1080 = await env1080.sendRuntimeMessage({
    type: 'START_TAB_VIDEO_CAPTURE',
    recordingId: 'cap_1080',
  });
  assert.equal(res1080.ok, true);
  assert.equal(res1080.ext, 'mp4');
  assert.equal(env1080.recorderInstances.length, 1);
  assert.equal(env1080.recorderInstances[0].opts.videoBitsPerSecond, 8_000_000);
  assert.equal(env1080.recorderInstances[0].opts.audioBitsPerSecond, 192_000);
  await env1080.sendRuntimeMessage({ type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: 'cap_1080' });

  const video1440 = createMockVideoElement({ videoWidth: 2560, videoHeight: 1440 });
  const env1440 = loadMediaDetectorSandbox({
    videoEl: video1440,
    supportedMimes: ['video/mp4;codecs=avc1.42E01E,mp4a.40.2'],
  });

  const res1440 = await env1440.sendRuntimeMessage({
    type: 'START_TAB_VIDEO_CAPTURE',
    recordingId: 'cap_1440',
  });
  assert.equal(res1440.ok, true);
  assert.equal(env1440.recorderInstances[0].opts.videoBitsPerSecond, 14_000_000);
  assert.equal(env1440.recorderInstances[0].opts.audioBitsPerSecond, 192_000);
  await env1440.sendRuntimeMessage({ type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: 'cap_1440' });
});

test('START_TAB_VIDEO_CAPTURE awaits backward seek before recording and auto-stops at autoStopAtSec', async () => {
  const video = createMockVideoElement({
    currentTime: 300,
    duration: 1200,
    paused: true,
    playbackRate: 2,
    seekDelayMs: 25,
  });
  const env = loadMediaDetectorSandbox({
    videoEl: video,
    supportedMimes: ['video/mp4;codecs=avc1.42E01E,mp4a.40.2'],
  });

  const startRes = await env.sendRuntimeMessage({
    type: 'START_TAB_VIDEO_CAPTURE',
    recordingId: 'cap_sync_clip',
    seekToSec: 60,
    autoStopAtSec: 75,
  });

  assert.equal(startRes.ok, true);
  assert.equal(video.playbackRate, 1, 'Synchronized clip capture should normalize playbackRate to 1x');
  assert.deepEqual(video.seekHistory, [60], 'Should seek video element to clip start');
  assert.equal(video.currentTime, 60);
  assert.equal(video.paused, false, 'Should start playback after seek');
  assert.equal(env.recorderInstances.length, 1);
  assert.equal(env.recorderInstances[0].state, 'recording', 'Must NOT stop prematurely after backward seek from 300s to 60s');

  // Advance elapsed past 350ms guard and simulate reaching autoStopAtSec
  await new Promise((r) => setTimeout(r, 400));
  video.currentTime = 75.1;
  video.emit('timeupdate');
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(env.recorderInstances[0].state, 'inactive', 'Recorder should auto-stop at autoStopAtSec');
  assert.ok(env.recorderInstances[0].requestDataCalls >= 1, 'Should flush trailing chunk via requestData before stopping');
  const doneMsg = env.sentMessages.find((m) => m.type === 'TAB_CAPTURE_DONE' && m.recordingId === 'cap_sync_clip');
  assert.ok(doneMsg, 'Should emit TAB_CAPTURE_DONE after auto-stop');
  assert.equal(doneMsg.ext, 'mp4');
  assert.ok(doneMsg.bytesWritten > 0);
});

test('START_TAB_VIDEO_CAPTURE supports audioOnly M4A capture and rejects muted video', async () => {
  const mutedVideo = createMockVideoElement({ muted: true, volume: 0 });
  const envMuted = loadMediaDetectorSandbox({
    videoEl: mutedVideo,
    supportedMimes: ['audio/mp4;codecs=mp4a.40.2'],
  });

  const mutedRes = await envMuted.sendRuntimeMessage({
    type: 'START_TAB_VIDEO_CAPTURE',
    recordingId: 'cap_audio_muted',
    audioOnly: true,
  });
  assert.equal(mutedRes.ok, false);
  assert.match(mutedRes.error, /ative o som/i);

  const audibleVideo = createMockVideoElement({ muted: false, volume: 1 });
  const envAudio = loadMediaDetectorSandbox({
    videoEl: audibleVideo,
    supportedMimes: ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus'],
  });

  const audioRes = await envAudio.sendRuntimeMessage({
    type: 'START_TAB_VIDEO_CAPTURE',
    recordingId: 'cap_audio_ok',
    audioOnly: true,
  });
  assert.equal(audioRes.ok, true);
  assert.equal(audioRes.ext, 'm4a');
  assert.equal(audioRes.mimeType, 'audio/mp4');
  assert.equal(audioRes.audioOnly, true);
  assert.equal(envAudio.recorderInstances.length, 1);
  assert.equal(envAudio.recorderInstances[0].stream.getVideoTracks().length, 0);
  assert.equal(envAudio.recorderInstances[0].stream.getAudioTracks().length, 1);
  assert.equal(envAudio.recorderInstances[0].opts.audioBitsPerSecond, 192_000);

  await envAudio.sendRuntimeMessage({ type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: 'cap_audio_ok' });
});

test('Firefox mozCaptureStream keeps AudioContext alive on stop, syncs GainNode volume, reuses stream, and closes on pagehide', async () => {
  const audioCtxInstances = [];
  class MockAudioContext {
    constructor() {
      this.state = 'running';
      this.destination = { kind: 'destination' };
      this.closed = false;
      this.gainNode = { gain: { value: 1 }, connectedTo: null, connect(dest) { this.connectedTo = dest; } };
      this.sourceNode = { connectedTo: null, connect(dest) { this.connectedTo = dest; } };
      audioCtxInstances.push(this);
    }
    createMediaStreamSource() {
      return this.sourceNode;
    }
    createGain() {
      return this.gainNode;
    }
    async resume() {
      this.state = 'running';
    }
    async close() {
      this.closed = true;
      this.state = 'closed';
    }
  }

  let mozCalls = 0;
  const mockStream = {
    getVideoTracks: () => [{ kind: 'video', id: 'v1', readyState: 'live' }],
    getAudioTracks: () => [{ kind: 'audio', id: 'a1', readyState: 'live' }],
    getTracks: () => [
      { kind: 'video', id: 'v1', readyState: 'live' },
      { kind: 'audio', id: 'a1', readyState: 'live' },
    ],
  };
  const fxVideo = createMockVideoElement({
    captureStream: undefined,
    mozCaptureStream() {
      mozCalls++;
      return mockStream;
    },
    volume: 0.75,
    muted: false,
  });

  const env = loadMediaDetectorSandbox({
    videoEl: fxVideo,
    supportedMimes: ['video/webm;codecs=vp9,opus'],
    extraWindow: { AudioContext: MockAudioContext },
  });

  const r1 = await env.sendRuntimeMessage({ type: 'START_TAB_VIDEO_CAPTURE', recordingId: 'fx_1' });
  assert.equal(r1.ok, true);
  assert.equal(mozCalls, 1);
  assert.equal(audioCtxInstances.length, 1);
  assert.equal(audioCtxInstances[0].gainNode.gain.value, 0.75);

  // Volume change and mute must sync GainNode
  fxVideo.muted = true;
  fxVideo.emit('volumechange');
  assert.equal(audioCtxInstances[0].gainNode.gain.value, 0);
  fxVideo.muted = false;
  fxVideo.volume = 0.4;
  fxVideo.emit('volumechange');
  assert.equal(audioCtxInstances[0].gainNode.gain.value, 0.4);

  // Stop recording must NOT close AudioContext so Firefox speakers remain audible
  await env.sendRuntimeMessage({ type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: 'fx_1' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(audioCtxInstances[0].closed, false, 'AudioContext must remain alive after stop on Firefox');

  // Second recording on the same video element must reuse persistent mozCaptureStream entry
  const r2 = await env.sendRuntimeMessage({ type: 'START_TAB_VIDEO_CAPTURE', recordingId: 'fx_2' });
  assert.equal(r2.ok, true);
  assert.equal(mozCalls, 1, 'Second recording should reuse existing mozCaptureStream');
  assert.equal(audioCtxInstances.length, 1, 'Second recording should reuse existing AudioContext');
  await env.sendRuntimeMessage({ type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: 'fx_2' });

  // pagehide closes AudioContext cleanly
  env.emitWindow('pagehide');
  assert.equal(audioCtxInstances[0].closed, true, 'pagehide must close persistent AudioContext');
});

test('START_TAB_VIDEO_CAPTURE startingTabCapture mutex rejects concurrent start during async seek', async () => {
  const slowVideo = createMockVideoElement({
    currentTime: 0,
    duration: 300,
    seekDelayMs: 60,
  });
  const env = loadMediaDetectorSandbox({
    videoEl: slowVideo,
    supportedMimes: ['video/mp4;codecs=avc1.42E01E,mp4a.40.2'],
  });

  const p1 = env.sendRuntimeMessage({
    type: 'START_TAB_VIDEO_CAPTURE',
    recordingId: 'cap_race_1',
    seekToSec: 30,
  });
  const p2 = env.sendRuntimeMessage({
    type: 'START_TAB_VIDEO_CAPTURE',
    recordingId: 'cap_race_2',
    seekToSec: 40,
  });
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, false);
  assert.match(res2.error, /captura ativa/i);
  await env.sendRuntimeMessage({ type: 'STOP_TAB_VIDEO_CAPTURE', recordingId: 'cap_race_1' });
});

test('X.com secondary DOM scan never emits bogus engine=mse item and page-hook caches pre-pushState YT player + scopes X Relay', async () => {
  // 1. Verify X.com never emits bogus engine: 'mse' via GenericAdapter.scanDom
  const fakeBlobVideo = {
    currentSrc: 'blob:https://x.com/1234-5678',
    src: 'blob:https://x.com/1234-5678',
    videoWidth: 1280,
    videoHeight: 720,
    duration: 30,
    controls: true,
    muted: false,
    loop: false,
    readyState: 4,
    getAttribute: () => '',
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
  };

  const sandbox = {
    globalThis: null,
    self: null,
    URL,
    location: { href: 'https://x.com/user/status/999', hostname: 'x.com', origin: 'https://x.com', pathname: '/user/status/999' },
    document: {
      title: 'Post on X',
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === 'video' ? [fakeBlobVideo] : []),
    },
    performance: { getEntriesByType: () => [] },
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'shared/media-utils.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'content/adapters/universal-video-adapter.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'content/adapters/generic-adapter.js'), 'utf8'), sandbox);

  const genericOnX = sandbox.IBaixadorGenericAdapter.scanDom(undefined, {
    skipImages: true,
    skipPerformance: true,
    skipUniversal: true,
    skipMse: true,
  });
  assert.equal(genericOnX.some((it) => it.engine === 'mse'), false, 'X.com secondary scan must never emit engine=mse');

  // 2. Verify page-hook pre-pushState YouTube player prefetch cache & X Relay Tweet root scoping
  const hookSrc = fs.readFileSync(path.join(rootDir, 'content/page-hook.js'), 'utf8');
  assert.ok(hookSrc.includes('ytPlayerCache'), 'page-hook.js must implement ytPlayerCache for SPA prefetch');
  assert.ok(hookSrc.includes('/youtubei/v1/reel/reel_item_watch'), 'page-hook.js must hook Shorts reel_item_watch');
  assert.ok(hookSrc.includes('isSuppressedXTimelineOnStatus'), 'page-hook.js must suppress HomeTimeline on /status/ routes');

  // Execute extractFromRelayStore directly in isolated VM to verify Quote-Tweet kept & standalone ApiMediaEntity blocked
  const startHelpers = hookSrc.indexOf('function extractTweetContext(');
  const endHelpers = hookSrc.indexOf('function isXApiUrl(', startHelpers);
  const startRelay = hookSrc.indexOf('function resolveRelayRecord(');
  const endRelay = hookSrc.indexOf('const RELAY_ENV_KEYS =', startRelay);
  assert.ok(startHelpers > 0 && endHelpers > startHelpers && startRelay > 0 && endRelay > startRelay);

  const relayCtx = {
    location: { pathname: '/alice/status/1001' },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    isIgnoredStreamOrSegment: () => false,
  };
  vm.runInNewContext(
    `${hookSrc.slice(startHelpers, endHelpers)}\n${hookSrc.slice(startRelay, endRelay)}\nthis.extractFromRelayStore = extractFromRelayStore;`,
    relayCtx
  );

  const records = new Map([
    ['tweet:1001', {
      __typename: 'Tweet',
      rest_id: '1001',
      quoted_status_result: { result: { __ref: 'tweet:2002' } },
      media_entities2: [{ id_str: 'm1', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/focal.jpg' }],
    }],
    ['tweet:2002', {
      __typename: 'Tweet',
      rest_id: '2002',
      media_entities2: [{ id_str: 'm2', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/quoted.jpg' }],
    }],
    ['tweet:9999', {
      __typename: 'Tweet',
      rest_id: '9999',
      media_entities2: [{ id_str: 'm3', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/unrelated.jpg' }],
    }],
    ['media:orphan', {
      __typename: 'ApiMediaEntity',
      id_str: 'm4',
      type: 'photo',
      media_url_https: 'https://pbs.twimg.com/media/orphan_timeline.jpg',
    }],
  ]);
  const fakeStore = {
    getRecordIDs: () => [...records.keys()],
    get: (k) => records.get(k),
  };
  const extracted = [];
  relayCtx.extractFromRelayStore(fakeStore, extracted);
  const urls = extracted.map((e) => e.mediaUrlHttps);
  assert.ok(urls.includes('https://pbs.twimg.com/media/focal.jpg'), 'Focal tweet media must be kept');
  assert.ok(urls.includes('https://pbs.twimg.com/media/quoted.jpg'), 'Nested Quote-Tweet media must be preserved');
  assert.equal(urls.includes('https://pbs.twimg.com/media/unrelated.jpg'), false, 'Unrelated tweet media must be excluded');
  assert.equal(urls.includes('https://pbs.twimg.com/media/orphan_timeline.jpg'), false, 'Standalone empty-postId ApiMediaEntity must be excluded');
});

test('media-detector initializes and handles PING/GET_MEDIA when IBaixadorXAdapter is undefined (non-X sites)', async () => {
  const genericItem = {
    id: 'generic:video:1',
    kind: 'video',
    url: 'https://cdn.example.com/clip.mp4',
    site: 'example.com',
  };
  const env = loadMediaDetectorSandbox({
    locationOverrides: {
      href: 'https://example.com/article',
      hostname: 'example.com',
      origin: 'https://example.com',
      pathname: '/article',
    },
    customAdapters: {
      omitXAdapter: true,
      IBaixadorGenericAdapter: { scanDom: () => [genericItem] },
    },
  });

  assert.equal(env.sandbox.IBaixadorXAdapter, undefined);
  assert.equal(env.sandbox.window.__IBX_DETECTOR_INSTALLED__, true);
  const ping = await env.sendRuntimeMessage({ type: 'PING' });
  assert.equal(ping?.ok, true);
  const media = await env.sendRuntimeMessage({ type: 'GET_MEDIA' });
  assert.ok(Array.isArray(media?.items), 'GET_MEDIA must return items array on non-X sites');
  assert.ok(media.items.some((it) => it.id === 'generic:video:1'), 'GenericAdapter item must be detected without XAdapter');
});
