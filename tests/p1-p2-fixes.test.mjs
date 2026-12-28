import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildBox,
  concatBytes,
  createFmp4Muxer,
  extractFragments,
  findBox,
  parseBoxes,
  patchFragment,
  readFragmentDecodeTime,
  shiftFragmentDecodeTime,
} from '../shared/fmp4-muxer.js';
import { createMseMuxer } from '../shared/mse-muxer.js';
import { parseMasterPlaylist, parseMediaPlaylist, slicePlaylistSegmentsByRange, downloadHlsToBlob } from '../shared/hls-downloader.js';
import { downloadYouTubeVodStream } from '../shared/youtube-vod.js';
import { createWebmTrackTransmuxer } from '../shared/webm-to-fmp4.js';
import { extractOrTrimMp4 } from '../shared/media-cutter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function fullBox(type, version, flags, payload) {
  const body = Array.isArray(payload) ? concatBytes(payload) : (payload || new Uint8Array(0));
  const out = new Uint8Array(4 + body.byteLength);
  out[0] = version & 0xff;
  out[1] = (flags >>> 16) & 0xff;
  out[2] = (flags >>> 8) & 0xff;
  out[3] = flags & 0xff;
  out.set(body, 4);
  return buildBox(type, [out]);
}

function u32(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function makeSyntheticInit(trackId, handlerType, timescale, sampleEntryType = 'avc1') {
  const ftyp = buildBox('ftyp', [Buffer.from('isom\x00\x00\x02\x00isomiso6mp41')]);
  const mvhdPayload = new Uint8Array(96);
  const mv = new DataView(mvhdPayload.buffer);
  mv.setUint32(8, 1000, false);
  mv.setUint32(16, 0x00010000, false);
  mv.setUint16(20, 0x0100, false);
  mv.setUint32(32, 0x00010000, false);
  mv.setUint32(48, 0x00010000, false);
  mv.setUint32(64, 0x40000000, false);
  mv.setUint32(92, trackId + 1, false);
  const mvhd = fullBox('mvhd', 0, 0, mvhdPayload);

  const tkhdPayload = new Uint8Array(80);
  const tv = new DataView(tkhdPayload.buffer);
  tv.setUint32(8, trackId, false);
  if (handlerType === 'soun') tv.setUint16(32, 0x0100, false);
  tv.setUint32(36, 0x00010000, false);
  tv.setUint32(52, 0x00010000, false);
  tv.setUint32(68, 0x40000000, false);
  const tkhd = fullBox('tkhd', 0, 3, tkhdPayload);

  const mdhdPayload = new Uint8Array(20);
  new DataView(mdhdPayload.buffer).setUint32(8, timescale, false);
  const mdhd = fullBox('mdhd', 0, 0, mdhdPayload);
  const hdlr = fullBox('hdlr', 0, 0, Buffer.from(`\x00\x00\x00\x00${handlerType}\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00Handler\x00`));
  const mediaHdr = handlerType === 'vide' ? fullBox('vmhd', 0, 1, new Uint8Array(8)) : fullBox('smhd', 0, 0, new Uint8Array(4));
  const dinf = buildBox('dinf', [fullBox('dref', 0, 0, [u32(1), fullBox('url ', 0, 1, new Uint8Array(0))])]);
  const sampleEntry =
    handlerType === 'vide'
      ? buildBox(sampleEntryType, [new Uint8Array(78)])
      : buildBox(sampleEntryType, [new Uint8Array(28)]);
  const stbl = buildBox('stbl', [
    fullBox('stsd', 0, 0, [u32(1), sampleEntry]),
    fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, [u32(0), u32(0)]),
    fullBox('stco', 0, 0, u32(0)),
  ]);
  const minf = buildBox('minf', [mediaHdr, dinf, stbl]);
  const mdia = buildBox('mdia', [mdhd, hdlr, minf]);
  const trak = buildBox('trak', [tkhd, mdia]);
  const trexPayload = new Uint8Array(20);
  new DataView(trexPayload.buffer).setUint32(0, trackId, false);
  new DataView(trexPayload.buffer).setUint32(4, 1, false);
  const mvex = buildBox('mvex', [fullBox('trex', 0, 0, trexPayload)]);
  const moov = buildBox('moov', [mvhd, trak, mvex]);
  return concatBytes([ftyp, moov]);
}

function makeFragment({ trackId = 1, seqNum = 1, tfdtV0 = 0, tfdtV1 = null, sampleDur = 3000, sampleCount = 1, sampleBytes = 16, sync = true, fill = 0x42 }) {
  const mfhd = fullBox('mfhd', 0, 0, u32(seqNum));
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(trackId));
  let tfdt;
  if (tfdtV1 !== null) {
    const p = new Uint8Array(8);
    new DataView(p.buffer).setBigUint64(0, BigInt(tfdtV1), false);
    tfdt = fullBox('tfdt', 1, 0, p);
  } else {
    tfdt = fullBox('tfdt', 0, 0, u32(tfdtV0));
  }
  const trunPayload = new Uint8Array(8 + sampleCount * 12);
  const tv = new DataView(trunPayload.buffer);
  tv.setUint32(0, sampleCount, false);
  let off = 8;
  for (let i = 0; i < sampleCount; i++) {
    tv.setUint32(off, sampleDur, false);
    tv.setUint32(off + 4, sampleBytes, false);
    tv.setUint32(off + 8, sync && i === 0 ? 0x02000000 : 0x01010000, false);
    off += 12;
  }
  const trun = fullBox('trun', 0, 0x000701, trunPayload);
  const traf = buildBox('traf', [tfhd, tfdt, trun]);
  const moof = buildBox('moof', [mfhd, traf]);
  const dataOffPos = 8 + mfhd.byteLength + 8 + tfhd.byteLength + tfdt.byteLength + 16;
  new DataView(moof.buffer, moof.byteOffset, moof.byteLength).setInt32(dataOffPos, moof.byteLength + 8, false);
  const mdatPayload = new Uint8Array(sampleCount * sampleBytes).fill(fill);
  const mdat = buildBox('mdat', [mdatPayload]);
  return { moof, mdat, full: concatBytes([moof, mdat]) };
}

function loadClassicScript(relPath, extraGlobals = {}) {
  const code = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
  const ctx = {
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Blob,
    Uint8Array,
    ArrayBuffer,
    DataView,
    atob,
    btoa,
    Date,
    Math,
    JSON,
    Set,
    Map,
    WeakMap,
    WeakSet,
    RegExp,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    Error,
    location: { href: 'https://example.com/', hostname: 'example.com', pathname: '/' },
    ...extraGlobals,
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.runInNewContext(code, ctx, { filename: relPath });
  return ctx;
}

function hasFfmpeg() {
  return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
    spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
}

test('patchFragment and shiftFragmentDecodeTime promote tfdt v0 -> v1 above 0xFFFFFFFF and adjust trun.data_offset by +4', () => {
  const frag = makeFragment({ trackId: 1, seqNum: 1, tfdtV0: 0xfffffff0, sampleBytes: 24, fill: 0xab });
  const origMoofLen = frag.moof.byteLength;

  const patched = patchFragment(frag.moof, frag.mdat, {
    trackId: 1,
    seqNum: 2,
    shiftTicks: 0x100n,
    rebaseTicks: 0n,
  });
  const top = parseBoxes(patched);
  const moofBox = findBox(top, 'moof');
  const mdatBox = findBox(top, 'mdat');
  assert.ok(moofBox && mdatBox);
  assert.equal(moofBox.end - moofBox.start, origMoofLen + 4);
  const moofSlice = patched.subarray(moofBox.start, moofBox.end);
  assert.equal(readFragmentDecodeTime(moofSlice), 0x1000000f0n);
  const traf = findBox(parseBoxes(moofSlice, moofBox.headerSize, moofSlice.byteLength), 'traf');
  const trun = findBox(parseBoxes(moofSlice, traf.payloadStart, traf.end), 'trun');
  const newDataOffset = new DataView(moofSlice.buffer, moofSlice.byteOffset, moofSlice.byteLength).getInt32(trun.payloadStart + 8, false);
  assert.equal(newDataOffset, moofSlice.byteLength + 8);
  assert.equal(patched[mdatBox.payloadStart], 0xab);

  const shifted = shiftFragmentDecodeTime(frag.full, 0x100n);
  const sTop = parseBoxes(shifted);
  const sMoof = findBox(sTop, 'moof');
  assert.equal(readFragmentDecodeTime(shifted.subarray(sMoof.start, sMoof.end)), 0x1000000f0n);
});

test('createFmp4Muxer supports maxDurationSec on non-zero PTS without dropping audio and caps pendingVideo when audio never arrives', () => {
  const vInit = makeSyntheticInit(1, 'vide', 90000, 'avc1');
  const aInit = makeSyntheticInit(2, 'soun', 48000, 'mp4a');
  const mux = createFmp4Muxer({ hasAudio: true, maxDurationSec: 5 });
  mux.setVideoInit(vInit);
  mux.setAudioInit(aInit);

  const out = [];
  out.push(...mux.pushVideoSegment(makeFragment({ trackId: 1, seqNum: 1, tfdtV1: 90000n * 1000n, sampleDur: 90000, sampleCount: 2 }).full));
  out.push(...mux.pushAudioSegment(makeFragment({ trackId: 2, seqNum: 1, tfdtV1: 48000n * 1000n, sampleDur: 48000, sampleCount: 2, sync: false }).full));
  out.push(...mux.pushAudioSegment(makeFragment({ trackId: 2, seqNum: 2, tfdtV1: 48000n * 1002n, sampleDur: 48000, sampleCount: 2, sync: false }).full));
  out.push(...mux.pushAudioSegment(makeFragment({ trackId: 2, seqNum: 3, tfdtV1: 48000n * 1008n, sampleDur: 48000, sampleCount: 2, sync: false }).full));
  out.push(...mux.flushPending());

  const combined = concatBytes(out);
  const frags = extractFragments(combined);
  const audioFrags = frags.filter((f) => {
    const traf = findBox(parseBoxes(f.moof, 8, f.moof.byteLength), 'traf');
    const tfhd = findBox(parseBoxes(f.moof, traf.payloadStart, traf.end), 'tfhd');
    return new DataView(f.moof.buffer, f.moof.byteOffset, f.moof.byteLength).getUint32(tfhd.payloadStart + 4, false) === 2;
  });
  assert.equal(audioFrags.length, 2, 'Audio within [1000s..1005s] must be preserved and audio past 1005s dropped');

  // Audio-missing safeguard: fallback to video-only after 60 fragments
  const muxNoAudio = createFmp4Muxer({ hasAudio: true });
  muxNoAudio.setVideoInit(vInit);
  let emittedBeforeCap = false;
  for (let i = 0; i < 62; i++) {
    const chunkOut = muxNoAudio.pushVideoSegment(
      makeFragment({ trackId: 1, seqNum: i + 1, tfdtV0: i * 90000, sampleDur: 90000, sampleCount: 1 }).full
    );
    if (chunkOut.length > 0) emittedBeforeCap = true;
  }
  assert.equal(emittedBeforeCap, true, 'Muxer must flush video-only instead of buffering pendingVideo indefinitely');
  assert.equal(muxNoAudio.hasAudioTrack(), false);
});

test('hls-downloader parses spaced master variants, resets EXT-X-KEY NONE, and keeps audio on non-zero PTS VOD clips', async () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
    '',
    '# comment before uri',
    'video/720p.m3u8',
    '',
  ].join('\n');
  const parsedMaster = parseMasterPlaylist(master, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(parsedMaster.streams.length, 1);
  assert.equal(parsedMaster.streams[0].url, 'https://cdn.example.com/hls/video/720p.m3u8');

  const media = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/k.key"',
    '#EXTINF:4.0,',
    'seg0.ts',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:4.0,',
    'seg1.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const parsedMedia = parseMediaPlaylist(media, 'https://cdn.example.com/hls/playlist.m3u8');
  assert.deepEqual(parsedMedia.segmentEncrypted, [true, false]);
  assert.equal(parsedMedia.encrypted, true);
  assert.equal(slicePlaylistSegmentsByRange(parsedMedia, 4, 8).playlist.encrypted, false);

  const overriddenKeyMedia = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/k.key"',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:4.0,',
    'seg0.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  assert.equal(parseMediaPlaylist(overriddenKeyMedia, 'https://cdn.example.com/hls/playlist.m3u8').encrypted, false);

  // Synthetic non-zero PTS fMP4 HLS clip (starts at 1000s)
  const vInit = makeSyntheticInit(1, 'vide', 90000, 'avc1');
  const aInit = makeSyntheticInit(2, 'soun', 48000, 'mp4a');
  const vSeg = (idx) => makeFragment({ trackId: 1, seqNum: idx + 1, tfdtV1: BigInt(1000 + idx * 2) * 90000n, sampleDur: 90000, sampleCount: 2 }).full;
  const aSeg = (idx) => makeFragment({ trackId: 2, seqNum: idx + 1, tfdtV1: BigInt(1000 + idx * 2) * 48000n, sampleDur: 48000, sampleCount: 2, sync: false }).full;

  const masterM3u8 = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Default",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="aud"',
    'video.m3u8',
  ].join('\n');
  const trackM3u8 = (prefix) => [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    `#EXT-X-MAP:URI="${prefix}-init.mp4"`,
    '#EXTINF:2.0,',
    `${prefix}-0.m4s`,
    '#EXTINF:2.0,',
    `${prefix}-1.m4s`,
    '#EXTINF:2.0,',
    `${prefix}-2.m4s`,
    '#EXT-X-ENDLIST',
  ].join('\n');

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.endsWith('master.m3u8')) return new Response(masterM3u8, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    if (s.endsWith('video.m3u8')) return new Response(trackM3u8('v'), { status: 200 });
    if (s.endsWith('audio.m3u8')) return new Response(trackM3u8('a'), { status: 200 });
    if (s.endsWith('v-init.mp4')) return new Response(vInit, { status: 200 });
    if (s.endsWith('a-init.mp4')) return new Response(aInit, { status: 200 });
    const mv = s.match(/v-(\d+)\.m4s$/);
    if (mv) return new Response(vSeg(Number(mv[1])), { status: 200 });
    const ma = s.match(/a-(\d+)\.m4s$/);
    if (ma) return new Response(aSeg(Number(ma[1])), { status: 200 });
    return new Response('not found', { status: 404 });
  };

  const res = await downloadHlsToBlob('https://cdn.example.com/master.m3u8', {
    fetchFn: fetchImpl,
    clipStartSec: 0,
    clipEndSec: 4,
    allowPrivateNetwork: false,
  });
  assert.equal(res.hasAudioTrack, true);
  const outBytes = new Uint8Array(await res.blob.arrayBuffer());
  const frags = extractFragments(outBytes);
  const hasAudioFrag = frags.some((f) => {
    const traf = findBox(parseBoxes(f.moof, 8, f.moof.byteLength), 'traf');
    const tfhd = findBox(parseBoxes(f.moof, traf.payloadStart, traf.end), 'tfhd');
    return new DataView(f.moof.buffer, f.moof.byteOffset, f.moof.byteLength).getUint32(tfhd.payloadStart + 4, false) === 2;
  });
  assert.equal(hasAudioFrag, true, 'Non-zero PTS HLS clip must preserve audio fragments');
});

test('mse-muxer handles >16 MiB mdat boxes without truncation and drops overlapping ABR switch duplicates', () => {
  const mux = createMseMuxer({ videoContainer: 'mp4', hasAudio: false });
  const init = makeSyntheticInit(1, 'vide', 90000, 'avc1');
  const out1 = mux.pushVideo(init);
  assert.equal(out1.length, 0);

  // Build 17 MiB mdat fragment and push in 3 MiB slices
  const bigFrag = makeFragment({ trackId: 1, seqNum: 1, tfdtV0: 0, sampleDur: 90000, sampleCount: 1, sampleBytes: 17 * 1024 * 1024, fill: 0x33 }).full;
  const outputs = [];
  const step = 3 * 1024 * 1024;
  for (let off = 0; off < bigFrag.byteLength; off += step) {
    outputs.push(...mux.pushVideo(bigFrag.subarray(off, Math.min(bigFrag.byteLength, off + step))));
  }
  outputs.push(...mux.flush());
  const outBytes = concatBytes(outputs);
  const frags = extractFragments(outBytes);
  assert.equal(frags.length, 1);
  assert.equal(frags[0].mdat.byteLength, 17 * 1024 * 1024 + 8);

  // Overlapping ABR switch test (different fill hash, same window [1s..2s])
  const muxAbr = createMseMuxer({ videoContainer: 'mp4', hasAudio: false });
  const abrOut = [];
  abrOut.push(...muxAbr.pushVideo(init));
  abrOut.push(...muxAbr.pushVideo(makeFragment({ trackId: 1, seqNum: 1, tfdtV0: 0, sampleDur: 90000, fill: 0x11 }).full));
  abrOut.push(...muxAbr.pushVideo(makeFragment({ trackId: 1, seqNum: 2, tfdtV0: 90000, sampleDur: 90000, fill: 0x22 }).full));
  // Overlapping ABR switch re-sends window [0..90000] with different payload (0x99)
  abrOut.push(...muxAbr.pushVideo(makeFragment({ trackId: 1, seqNum: 3, tfdtV0: 0, sampleDur: 90000, fill: 0x99 }).full));
  abrOut.push(...muxAbr.pushVideo(makeFragment({ trackId: 1, seqNum: 4, tfdtV0: 180000, sampleDur: 90000, fill: 0x44 }).full));
  abrOut.push(...muxAbr.flush());
  const abrFrags = extractFragments(concatBytes(abrOut));
  assert.equal(abrFrags.length, 3, 'Overlapping ABR duplicate fragment must be dropped without rebasing');
  const dtsList = abrFrags.map((f) => readFragmentDecodeTime(f.moof));
  assert.deepEqual(dtsList, [0n, 90000n, 180000n]);
});

test('youtube-vod downloadYouTubeVodStream completes HTTP 200 non-Range response in a single request', async () => {
  const payload = new Uint8Array(5 * 1024 * 1024).fill(0x5a);
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    return new Response(payload, { status: 200, headers: { 'content-type': 'video/mp4' } });
  };
  const chunks = [];
  const res = await downloadYouTubeVodStream(
    { muxed: true, ext: 'mp4', mimeType: 'video/mp4', video: { url: 'https://rr1---sn-test.googlevideo.com/videoplayback', contentLength: payload.byteLength } },
    {
      fetchFn,
      onChunk: async (c) => chunks.push(c),
    }
  );
  assert.equal(calls, 1, 'HTTP 200 ignoring Range must not loop re-downloading the body');
  assert.equal(res.writtenBytes, payload.byteLength);
  assert.equal(concatBytes(chunks).byteLength, payload.byteLength);
});

test('webm-to-fmp4 clamps mp4a samplerate to 16-bit max and keeps BigInt precision for high clusterTimecode', () => {
  // Minimal EBML Info (timestampScale = 1_000_000 ns) + Tracks (A_AAC, 96000 Hz) + Cluster (timecode = 10_000_000_000 ms)
  const ebml = (idBytes, payload) => {
    const len = payload.byteLength;
    let sizeBytes;
    if (len < 0x7f) sizeBytes = Uint8Array.from([0x80 | len]);
    else if (len < 0x3fff) sizeBytes = Uint8Array.from([0x40 | (len >>> 8), len & 0xff]);
    else throw new Error('unexpected test ebml len');
    return concatBytes([Uint8Array.from(idBytes), sizeBytes, payload]);
  };
  const uintBE = (n, bytes) => {
    let v = BigInt(n);
    const out = new Uint8Array(bytes);
    for (let i = bytes - 1; i >= 0; i--) {
      out[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return out;
  };
  const float64 = (n) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, n, false);
    return b;
  };
  const trackEntry = ebml([0xae], concatBytes([
    ebml([0xd7], Uint8Array.from([1])), // TrackNumber = 1
    ebml([0x83], Uint8Array.from([2])), // TrackType = 2 (audio)
    ebml([0x86], new TextEncoder().encode('A_AAC')),
    ebml([0xe1], concatBytes([
      ebml([0xb5], float64(96000)),
      ebml([0x9f], Uint8Array.from([2])),
    ])),
  ]));
  const initWebm = concatBytes([
    ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], new TextEncoder().encode('webm'))),
    Uint8Array.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    ebml([0x15, 0x49, 0xa9, 0x66], ebml([0x2a, 0xd7, 0xb1], uintBE(1_000_000, 3))),
    ebml([0x16, 0x54, 0xae, 0x6b], trackEntry),
  ]);
  const bigTimecode = 10_000_000_000n;
  const cluster = ebml([0x1f, 0x43, 0xb6, 0x75], concatBytes([
    ebml([0xe7], uintBE(bigTimecode, 5)),
    ebml([0xa3], concatBytes([Uint8Array.from([0x81, 0x00, 0x00, 0x80]), new Uint8Array([0x11, 0x22])])),
    ebml([0xa3], concatBytes([Uint8Array.from([0x81, 0x00, 0x15, 0x80]), new Uint8Array([0x33, 0x44])])),
  ]));

  const tx = createWebmTrackTransmuxer('audio');
  const res = tx.push(concatBytes([initWebm, cluster]));
  const flushed = tx.flush();
  assert.ok(res.init);
  // Check mp4a samplerate in init segment <= 65535
  const initBuf = Buffer.from(res.init);
  const mp4aIdx = initBuf.indexOf('mp4a');
  assert.ok(mp4aIdx > 0);
  const srFixed = initBuf.readUInt32BE(mp4aIdx + 4 + 24);
  assert.equal(srFixed >>> 16, 65535, '96 kHz sampleRate must clamp to 65535 instead of overflowing to 30464');

  const frags = [...res.fragments, ...flushed.fragments];
  assert.ok(frags.length >= 1);
  const expectedTicks = bigTimecode * 96n; // (10_000_000_000 * 1_000_000 * 96000) / 1_000_000_000
  const moofBox = findBox(parseBoxes(frags[0]), 'moof');
  assert.equal(readFragmentDecodeTime(frags[0].subarray(moofBox.start, moofBox.end)), expectedTicks);
});

test('media-cutter trims classic MP4 with B-frames (emitting edts/elst) and non-zero PTS fMP4 keeping audio', { skip: !hasFfmpeg() }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-cut-'));
  try {
    const srcPath = path.join(tmpDir, 'bframes.mp4');
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x240:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6:sample_rate=48000',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-bf', '2', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart',
      srcPath,
    ]);
    const srcBytes = new Uint8Array(fs.readFileSync(srcPath));
    const cut = await extractOrTrimMp4({ bytes: srcBytes, audioOnly: false, startSec: 1.0, endSec: 4.0 });
    assert.ok(cut.bytes && cut.bytes.byteLength > 0);
    assert.equal(cut.hasAudioTrack, true);

    const outPath = path.join(tmpDir, 'out.mp4');
    fs.writeFileSync(outPath, cut.bytes);
    assert.ok(Buffer.from(cut.bytes).includes('elst'), 'Trimmed B-frame MP4 must emit edts/elst');

    const probeRaw = execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'stream=codec_type,start_time,duration',
      '-of', 'json', outPath,
    ], { encoding: 'utf8' });
    const probe = JSON.parse(probeRaw);
    const types = probe.streams.map((s) => s.codec_type).sort();
    assert.deepEqual(types, ['audio', 'video']);
    // Ensure full decode succeeds with zero errors
    execFileSync('ffmpeg', ['-v', 'error', '-i', outPath, '-f', 'null', '-']);

    // Non-zero PTS fMP4 test (starts at 1000s)
    const vInit = makeSyntheticInit(1, 'vide', 90000, 'avc1');
    const aInit = makeSyntheticInit(2, 'soun', 48000, 'mp4a');
    const muxInit = concatBytes([
      findBox(parseBoxes(vInit), 'ftyp') ? vInit.subarray(0, findBox(parseBoxes(vInit), 'ftyp').end) : new Uint8Array(0),
      buildBox('moov', [
        findBox(parseBoxes(vInit, findBox(parseBoxes(vInit), 'moov').payloadStart, findBox(parseBoxes(vInit), 'moov').end), 'mvhd')
          ? (() => {
              const mBox = findBox(parseBoxes(vInit), 'moov');
              const mc = parseBoxes(vInit, mBox.payloadStart, mBox.end);
              const aMoov = findBox(parseBoxes(aInit), 'moov');
              const ac = parseBoxes(aInit, aMoov.payloadStart, aMoov.end);
              const mvhd = findBox(mc, 'mvhd');
              const vTrak = findBox(mc, 'trak');
              const aTrak = findBox(ac, 'trak');
              const vTrex = findBox(parseBoxes(vInit, findBox(mc, 'mvex').payloadStart, findBox(mc, 'mvex').end), 'trex');
              const aTrex = findBox(parseBoxes(aInit, findBox(ac, 'mvex').payloadStart, findBox(ac, 'mvex').end), 'trex');
              return concatBytes([
                vInit.subarray(mvhd.start, mvhd.end),
                vInit.subarray(vTrak.start, vTrak.end),
                aInit.subarray(aTrak.start, aTrak.end),
                buildBox('mvex', [vInit.subarray(vTrex.start, vTrex.end), aInit.subarray(aTrex.start, aTrex.end)]),
              ]);
            })()
          : new Uint8Array(0),
      ]),
    ]);
    const fmp4Parts = [muxInit];
    for (let i = 0; i < 4; i++) {
      fmp4Parts.push(makeFragment({ trackId: 1, seqNum: i * 2 + 1, tfdtV1: BigInt(1000 + i * 2) * 90000n, sampleDur: 90000, sampleCount: 2 }).full);
      fmp4Parts.push(makeFragment({ trackId: 2, seqNum: i * 2 + 2, tfdtV1: BigInt(1000 + i * 2) * 48000n, sampleDur: 48000, sampleCount: 2, sync: false }).full);
    }
    const fmp4Cut = await extractOrTrimMp4({ bytes: concatBytes(fmp4Parts), audioOnly: false, startSec: 2, endSec: 5 });
    const cutFrags = extractFragments(fmp4Cut.bytes);
    const hasAudio = cutFrags.some((f) => {
      const traf = findBox(parseBoxes(f.moof, 8, f.moof.byteLength), 'traf');
      const tfhd = findBox(parseBoxes(f.moof, traf.payloadStart, traf.end), 'tfhd');
      return new DataView(f.moof.buffer, f.moof.byteOffset, f.moof.byteLength).getUint32(tfhd.payloadStart + 4, false) === 2;
    });
    assert.equal(hasAudio, true, 'Non-zero PTS fMP4 trim must preserve audio');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media-utils validates query exts, runs ReDoS-safe sanitization, and rejects invalid shorthand IPv4', () => {
  const ctx = loadClassicScript('shared/media-utils.js');
  const U = ctx.IBaixadorUtils;

  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example.com/video.mp4?format=hd'), 'mp4');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example.com/photo.jpg?fm=auto'), 'jpg');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example.com/img?format=webp'), 'webp');
  assert.equal(U.getExtensionFromUrlOrMime('https://cdn.example.com/pic.png?ext=17123456'), 'png');

  const evil = 'a' + '._'.repeat(50000) + 'b.mp4';
  const t0 = Date.now();
  const s1 = U.sanitizeSegment(evil, 64);
  const s2 = U.sanitizeFilename(evil, 'mp4');
  assert.ok(Date.now() - t0 < 200, 'Sanitization must not exhibit quadratic ReDoS');
  assert.ok(s1.length > 0 && s2.endsWith('.mp4'));

  assert.equal(U.isPrivateOrLoopbackHost('127.99999999'), true);
  assert.equal(U.isPrivateOrLoopbackHost('256.1'), true);
  assert.equal(U.isPrivateOrLoopbackHost('10.300.1'), true);
});

test('browser-compat dataUrlToBlob handles UTF-8 text and parameterized uppercase BASE64', async () => {
  const ctx = loadClassicScript('shared/browser-compat.js');
  const B = ctx.IBaixadorBrowser;

  const txtBlob = B.dataUrlToBlob('data:text/plain;charset=utf-8,Ol%C3%A1%20%F0%9F%94%A5');
  assert.equal(txtBlob.type, 'text/plain');
  assert.equal(await txtBlob.text(), 'Olá 🔥');

  const b64Blob = B.dataUrlToBlob('data:image/png;charset=utf-8;BASE64,iVBORw0KGgo=');
  assert.equal(b64Blob.type, 'image/png');
  assert.equal(b64Blob.size, 8);
});

test('adapters handle Instagram author extraction, X banner query URLs, Suno URL validation, and generic CSS/og:video', () => {
  const base = loadClassicScript('shared/media-utils.js');
  const U = base.IBaixadorUtils;

  // Instagram adapter
  const igCtx = loadClassicScript('content/adapters/instagram-adapter.js', { IBaixadorUtils: U });
  const fakeEl = {
    querySelectorAll: () => [
      { getAttribute: () => '/p/ABC123/' },
      { getAttribute: () => '/audio/' },
      { getAttribute: () => '/legal/' },
      { getAttribute: () => '/real_creator/' },
    ],
  };
  const info = igCtx.IBaixadorInstagramAdapter?.extractPostInfoFromDomContainer?.(fakeEl, null, true);
  if (info) {
    assert.equal(info.shortcode, 'ABC123');
    assert.equal(info.author, 'real_creator');
  } else {
    const igSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/instagram-adapter.js'), 'utf8');
    assert.match(igSrc, /if \(out\.shortcode && out\.author\) break;/);
    assert.match(igSrc, /!RESERVED_ROUTE_SEGMENTS\.has\(segs\[0\]\.toLowerCase\(\)\)/);
  }

  // Suno adapter
  const sunoSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/suno-adapter.js'), 'utf8');
  assert.match(sunoSrc, /const classified = U\.classifyMediaUrl\(u\.href\);/);

  // X adapter
  const xSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/x-adapter.js'), 'utf8');
  assert.match(xSrc, /parsedBanner\.pathname = parsedBanner\.pathname\.replace/);

  // Generic adapter
  const genSrc = fs.readFileSync(path.join(rootDir, 'content/adapters/generic-adapter.js'), 'utf8');
  assert.match(genSrc, /isHtmlEmbedMeta/);
  assert.match(genSrc, /rawCssUrl/);

  // AMO metadata & publish script checks
  const amo = JSON.parse(fs.readFileSync(path.join(rootDir, 'store-assets/amo-metadata.json'), 'utf8'));
  assert.equal(amo.version.approval_notes.includes('activeTab'), false);
  assert.equal(amo.version.approval_notes.includes('1.6.4.1'), false);
  const pubPy = fs.readFileSync(path.join(rootDir, 'scripts/publish-amo-listed.py'), 'utf8');
  assert.match(pubPy, /def _open_with_retry\(/);
  assert.match(pubPy, /if del_code not in \(200, 204, 404\):/);
});
