import test from 'node:test';
import assert from 'node:assert/strict';

import { createTsToFmp4Transmuxer } from '../shared/ts-to-fmp4.js';
import {
  buildBox,
  concatBytes,
  createAudioOnlyFmp4Muxer,
  createFmp4Muxer,
  extractFragments,
  findAllBoxes,
  findBox,
  parseBoxes,
  readFragmentDecodeTime,
  trimMp4AudioFragment,
} from '../shared/fmp4-muxer.js';
import { createMseMuxer } from '../shared/mse-muxer.js';
import { createWebmTrackTransmuxer, getOpusPacketDuration48k } from '../shared/webm-to-fmp4.js';
import { encodeAudioBufferToWav, extractOrTrimMp4, parseClassicMp4Moov, trimAudioBytes } from '../shared/media-cutter.js';
import { parseMediaPlaylist } from '../shared/hls-downloader.js';
import {
  downloadYouTubeVodClipRange,
  getYouTubePreviewForAudioTrack,
  resetYouTubeVodCachesForTests,
} from '../shared/youtube-vod.js';
import { detectAudioDescriptorFromBytes } from '../shared/suno-decrypt.js';

function u32(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function u64(val) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(val), false);
  return b;
}

function fullBox(type, ver, flags, parts) {
  const hdr = new Uint8Array(4);
  hdr[0] = ver & 0xff;
  hdr[1] = (flags >>> 16) & 0xff;
  hdr[2] = (flags >>> 8) & 0xff;
  hdr[3] = flags & 0xff;
  return buildBox(type, [hdr, ...(Array.isArray(parts) ? parts : [parts])]);
}

function writeAscii(u8, off, s) {
  for (let i = 0; i < s.length; i++) u8[off + i] = s.charCodeAt(i) & 0xff;
}

function buildMinimalInit(tracks) {
  const ftypPayload = new Uint8Array(16);
  writeAscii(ftypPayload, 0, 'isom');
  new DataView(ftypPayload.buffer).setUint32(4, 0x200, false);
  writeAscii(ftypPayload, 8, 'isom');
  writeAscii(ftypPayload, 12, 'iso6');
  const ftyp = buildBox('ftyp', [ftypPayload]);

  const mvhdPayload = new Uint8Array(96);
  new DataView(mvhdPayload.buffer).setUint32(8, 1000, false);
  const mvhd = fullBox('mvhd', 0, 0, mvhdPayload);

  const traks = [];
  const trexs = [];
  for (const t of tracks) {
    const tkhdPayload = new Uint8Array(80);
    const tv = new DataView(tkhdPayload.buffer);
    tv.setUint32(8, t.trackId, false);
    if (t.handlerType === 'vide') {
      tv.setUint32(72, ((t.width || 1280) << 16) >>> 0, false);
      tv.setUint32(76, ((t.height || 720) << 16) >>> 0, false);
    }
    const tkhd = fullBox('tkhd', 0, 3, tkhdPayload);

    const mdhdPayload = new Uint8Array(20);
    new DataView(mdhdPayload.buffer).setUint32(8, t.timescale, false);
    const mdhd = fullBox('mdhd', 0, 0, mdhdPayload);

    const hdlrPayload = new Uint8Array(24);
    writeAscii(hdlrPayload, 4, t.handlerType);
    const hdlr = fullBox('hdlr', 0, 0, hdlrPayload);

    const entryBytes = new Uint8Array(24);
    new DataView(entryBytes.buffer).setUint32(0, 24, false);
    writeAscii(entryBytes, 4, t.codecFourcc || (t.handlerType === 'vide' ? 'avc1' : 'mp4a'));
    entryBytes[15] = t.variantTag || 1;
    const stsd = fullBox('stsd', 0, 0, [u32(1), entryBytes]);
    const stbl = buildBox('stbl', [stsd]);
    const minf = buildBox('minf', [stbl]);
    const mdia = buildBox('mdia', [mdhd, hdlr, minf]);
    traks.push(buildBox('trak', [tkhd, mdia]));

    const trexPayload = new Uint8Array(20);
    const xv = new DataView(trexPayload.buffer);
    xv.setUint32(0, t.trackId, false);
    xv.setUint32(4, 1, false);
    xv.setUint32(8, t.defaultDuration || 1024, false);
    xv.setUint32(12, t.defaultSize || 16, false);
    trexs.push(fullBox('trex', 0, 0, trexPayload));
  }

  const mvex = buildBox('mvex', trexs);
  const moov = buildBox('moov', [mvhd, ...traks, mvex]);
  return concatBytes([ftyp, moov]);
}

function buildMinimalFragment({ seq = 1, trafs }) {
  const mfhd = fullBox('mfhd', 0, 0, u32(seq));
  const mdatParts = [];
  const trafMeta = [];

  for (const tr of trafs) {
    const sampleCount = tr.samples.length;
    const trunFlags = 0x000301; // data-offset + sample-duration + sample-size
    const trunHeader = new Uint8Array(8);
    new DataView(trunHeader.buffer).setUint32(0, sampleCount, false);
    // placeholder dataOffset at +4
    const entries = new Uint8Array(sampleCount * 8);
    const ev = new DataView(entries.buffer);
    let dataSize = 0;
    for (let i = 0; i < sampleCount; i++) {
      ev.setUint32(i * 8, tr.samples[i].dur >>> 0, false);
      ev.setUint32(i * 8 + 4, tr.samples[i].data.byteLength >>> 0, false);
      mdatParts.push(tr.samples[i].data);
      dataSize += tr.samples[i].data.byteLength;
    }
    const trun = fullBox('trun', 0, trunFlags, [trunHeader, entries]);
    const tfhdFlags = 0x020000 | (tr.defaultFlags !== undefined ? 0x000020 : 0);
    const tfhdParts = [u32(tr.trackId)];
    if (tr.defaultFlags !== undefined) tfhdParts.push(u32(tr.defaultFlags));
    const tfhd = fullBox('tfhd', 0, tfhdFlags, tfhdParts);
    const tfdt = fullBox('tfdt', 1, 0, u64(tr.tfdt));
    trafMeta.push({ tfhd, tfdt, trun, dataSize });
  }

  // First pass to know moof size
  const draftTrafBoxes = trafMeta.map((m) => buildBox('traf', [m.tfhd, m.tfdt, m.trun]));
  const draftMoof = buildBox('moof', [mfhd, ...draftTrafBoxes]);
  const moofSize = draftMoof.byteLength;

  // Patch each trun dataOffset relative to start of moof (after moof + 8-byte mdat header)
  let mdatRel = moofSize + 8;
  const finalTrafBoxes = trafMeta.map((m) => {
    const trunCopy = new Uint8Array(m.trun);
    new DataView(trunCopy.buffer, trunCopy.byteOffset, trunCopy.byteLength).setInt32(16, mdatRel, false);
    mdatRel += m.dataSize;
    return buildBox('traf', [m.tfhd, m.tfdt, trunCopy]);
  });

  const moof = buildBox('moof', [mfhd, ...finalTrafBoxes]);
  const mdat = buildBox('mdat', mdatParts);
  return concatBytes([moof, mdat]);
}

function makeTsPacket(pid, payload, { pusi = false, cc = 0 } = {}) {
  const pkt = new Uint8Array(188);
  pkt.fill(0xff);
  pkt[0] = 0x47;
  pkt[1] = (pusi ? 0x40 : 0x00) | ((pid >>> 8) & 0x1f);
  pkt[2] = pid & 0xff;
  const maxPayload = 184;
  if (payload.byteLength >= maxPayload) {
    pkt[3] = 0x10 | (cc & 0x0f);
    pkt.set(payload.subarray(0, maxPayload), 4);
  } else {
    const adaptLen = maxPayload - payload.byteLength - 1;
    pkt[3] = 0x30 | (cc & 0x0f);
    pkt[4] = adaptLen;
    if (adaptLen > 0) pkt[5] = 0x00;
    pkt.set(payload, 5 + adaptLen);
  }
  return pkt;
}

function encodePtsBytes(pts90k) {
  const p = Math.floor(pts90k);
  const out = new Uint8Array(5);
  out[0] = 0x21 | (((p / 0x40000000) & 0x07) << 1);
  out[1] = (p >>> 22) & 0xff;
  out[2] = 0x01 | (((p >>> 15) & 0x7f) << 1);
  out[3] = (p >>> 7) & 0xff;
  out[4] = 0x01 | ((p & 0x7f) << 1);
  return out;
}

function makePesPacket(streamId, pts90k, esPayload) {
  const ptsBytes = encodePtsBytes(pts90k);
  const pesHeaderLen = 3 + ptsBytes.byteLength;
  const totalLen = pesHeaderLen + esPayload.byteLength;
  const pes = new Uint8Array(6 + totalLen);
  pes[0] = 0x00;
  pes[1] = 0x00;
  pes[2] = 0x01;
  pes[3] = streamId;
  pes[4] = totalLen <= 0xffff ? (totalLen >>> 8) & 0xff : 0;
  pes[5] = totalLen <= 0xffff ? totalLen & 0xff : 0;
  pes[6] = 0x80; // MPEG-2 marker '10'
  pes[7] = 0x80; // PTS present
  pes[8] = ptsBytes.byteLength;
  pes.set(ptsBytes, 9);
  pes.set(esPayload, 9 + ptsBytes.byteLength);
  return pes;
}

function makeAdtsFrame(payloadSize = 16) {
  const totalLen = 7 + payloadSize;
  const out = new Uint8Array(totalLen);
  // 48kHz (idx 3), AAC-LC (profile 1 -> field 1), stereo (ch=2)
  out[0] = 0xff;
  out[1] = 0xf1;
  out[2] = (1 << 6) | (3 << 2) | 0;
  out[3] = (2 << 6) | ((totalLen >>> 11) & 0x03);
  out[4] = (totalLen >>> 3) & 0xff;
  out[5] = ((totalLen & 0x07) << 5) | 0x1f;
  out[6] = 0xfc;
  out.fill(0x21, 7);
  return out;
}

function makeH264KeyframeAu() {
  // Minimal valid Annex-B SPS (Baseline 320x180-ish) + PPS + IDR slice
  return new Uint8Array([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e, 0x8d, 0x68, 0x14, 0x05, 0xff, 0x2e, 0x02, 0x20, 0x00, 0x00, 0x03, 0x00, 0x20, 0x00, 0x00, 0x07, 0x81, 0xe3, 0x06, 0x54,
    0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80,
    0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00, 0x33, 0xff,
  ]);
}

function buildMinimalTsSegment({ videoPtsList, audioPtsList, videoStreamType = 0x1b, withId3ExtHeader = false }) {
  // PAT (PID 0) -> PMT PID 0x100
  const pat = new Uint8Array([
    0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  // PMT (PID 0x100) -> video PID 0x101, audio PID 0x102 (ADTS 0x0f)
  const pmt = new Uint8Array([
    0x00, 0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x01, 0xf0, 0x00,
    videoStreamType, 0xe1, 0x01, 0xf0, 0x00,
    0x0f, 0xe1, 0x02, 0xf0, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);

  const pkts = [
    makeTsPacket(0x0000, pat, { pusi: true, cc: 0 }),
    makeTsPacket(0x0100, pmt, { pusi: true, cc: 0 }),
  ];

  let vCc = 0;
  for (const pts of videoPtsList) {
    const pes = makePesPacket(0xe0, pts, makeH264KeyframeAu());
    pkts.push(makeTsPacket(0x0101, pes, { pusi: true, cc: vCc++ }));
  }

  let aCc = 0;
  for (let i = 0; i < audioPtsList.length; i++) {
    const adts = makeAdtsFrame(12);
    let payload = adts;
    if (withId3ExtHeader && i === 0) {
      // ID3v2.4 header with extended header flag 0x40 + 6-byte extended header + 4 bytes body
      const id3 = new Uint8Array([
        0x49, 0x44, 0x33, 0x04, 0x00, 0x40, 0x00, 0x00, 0x00, 0x0a,
        0x00, 0x00, 0x00, 0x06, 0x00, 0x00,
        0x01, 0x02, 0x03, 0x04,
      ]);
      payload = concatBytes([id3, adts]);
    }
    const pes = makePesPacket(0xc0, audioPtsList[i], payload);
    pkts.push(makeTsPacket(0x0102, pes, { pusi: true, cc: aCc++ }));
  }
  return concatBytes(pkts);
}

test('ts-to-fmp4 keeps A/V monotonic across N -> discontinuity N+1 -> N+2, skips ID3 extended header, and detects HEVC', () => {
  const tx = createTsToFmp4Transmuxer();

  const segN = buildMinimalTsSegment({
    videoPtsList: [90000, 93000],
    audioPtsList: [90000, 91920],
    withId3ExtHeader: true,
  });
  const segN1 = buildMinimalTsSegment({
    videoPtsList: [0, 3000],
    audioPtsList: [0, 1920],
  });
  const segN2 = buildMinimalTsSegment({
    videoPtsList: [6000, 9000],
    audioPtsList: [3840, 5760],
  });

  const outN = tx.transmuxVideoTs(segN);
  tx.notifyDiscontinuity();
  const outN1 = tx.transmuxVideoTs(segN1);
  const outN2 = tx.transmuxVideoTs(segN2);
  assert.equal(outN.unsupported, false);
  assert.equal(outN1.unsupported, false);
  assert.equal(outN2.unsupported, false);
  assert.ok(outN.videoFragment && outN.audioFragment);
  assert.ok(outN1.videoFragment && outN1.audioFragment);
  assert.ok(outN2.videoFragment && outN2.audioFragment);

  const readSingleTfdt = (fragBytes) => {
    const frags = extractFragments(fragBytes);
    assert.ok(frags.length >= 1);
    return Number(readFragmentDecodeTime(frags[0].moof));
  };

  const vN = readSingleTfdt(outN.videoFragment);
  const vN1 = readSingleTfdt(outN1.videoFragment);
  const vN2 = readSingleTfdt(outN2.videoFragment);
  const aN = readSingleTfdt(outN.audioFragment);
  const aN1 = readSingleTfdt(outN1.audioFragment);
  const aN2 = readSingleTfdt(outN2.audioFragment);

  assert.ok(vN1 > vN, `Video tfdt must advance across discontinuity (${vN} -> ${vN1})`);
  assert.ok(vN2 > vN1, `Video tfdt must stay ahead on N+2 (${vN1} -> ${vN2})`);
  assert.ok(aN1 > aN, `Audio tfdt must advance across discontinuity (${aN} -> ${aN1})`);
  assert.ok(aN2 > aN1, `Audio tfdt must persist offset on N+2 (${aN1} -> ${aN2})`);

  // HEVC detection
  const hevcTx = createTsToFmp4Transmuxer();
  const hevcSeg = buildMinimalTsSegment({
    videoPtsList: [90000],
    audioPtsList: [90000],
    videoStreamType: 0x24,
  });
  const hevcOut = hevcTx.transmuxVideoTs(hevcSeg);
  assert.equal(hevcOut.unsupported, true);
  assert.equal(hevcOut.reason, 'unsupported-video-codec');
});

test('fmp4-muxer preserves per-fragment ABR sdi, strips unmapped trafs, trims multi-trun audio, and enforces discontinuity', () => {
  const muxer = createFmp4Muxer({ hasAudio: true });
  const initA = buildMinimalInit([{ trackId: 1, handlerType: 'vide', timescale: 90000, width: 640, height: 360, variantTag: 1 }]);
  const initB = buildMinimalInit([{ trackId: 1, handlerType: 'vide', timescale: 90000, width: 1280, height: 720, variantTag: 2 }]);
  const audioInit = buildMinimalInit([{ trackId: 1, handlerType: 'soun', timescale: 48000 }]);

  // Pre-header ABR switch: queue fragA under initA, then switch to initB before header is emitted
  muxer.setVideoInit(initA);
  const fragA = buildMinimalFragment({
    seq: 1,
    trafs: [
      { trackId: 1, tfdt: 0, defaultFlags: 0x02000000, samples: [{ dur: 3000, data: new Uint8Array(12).fill(0xaa) }] },
      { trackId: 3, tfdt: 0, samples: [{ dur: 3000, data: new Uint8Array(8).fill(0xcc) }] }, // unmapped 3rd traf!
    ],
  });
  const emitted = [];
  emitted.push(...muxer.pushVideoSegment(fragA));

  muxer.setVideoInit(initB);
  muxer.notifyDiscontinuity();
  const fragB = buildMinimalFragment({
    seq: 2,
    trafs: [
      { trackId: 1, tfdt: 0, defaultFlags: 0x02000000, samples: [{ dur: 3000, data: new Uint8Array(12).fill(0xbb) }] },
    ],
  });
  emitted.push(...muxer.pushVideoSegment(fragB));

  muxer.setAudioInit(audioInit);
  emitted.push(...muxer.flushPending());
  const out = concatBytes(emitted);

  const top = parseBoxes(out);
  const moovBox = findBox(top, 'moov');
  assert.ok(moovBox);
  const moovChildren = parseBoxes(out, moovBox.payloadStart, moovBox.end);
  const videoTrakBox = findAllBoxes(moovChildren, 'trak')[0];
  const mdiaBox = findBox(parseBoxes(out, videoTrakBox.payloadStart, videoTrakBox.end), 'mdia');
  const minfBox = findBox(parseBoxes(out, mdiaBox.payloadStart, mdiaBox.end), 'minf');
  const stblBox = findBox(parseBoxes(out, minfBox.payloadStart, minfBox.end), 'stbl');
  const stsdBox = findBox(parseBoxes(out, stblBox.payloadStart, stblBox.end), 'stsd');
  assert.ok(stsdBox);
  const stsdCount = new DataView(out.buffer, out.byteOffset + stsdBox.start + 12, 4).getUint32(0, false);
  assert.equal(stsdCount, 2, 'Pre-header ABR switch must preserve both stsd entries');

  const frags = extractFragments(out);
  assert.equal(frags.length, 2);
  for (const f of frags) {
    const moofBox = parseBoxes(f.moof)[0];
    const trafs = findAllBoxes(parseBoxes(f.moof, moofBox.payloadStart, moofBox.end), 'traf');
    assert.equal(trafs.length, 1, 'Unmapped 3rd traf must be stripped from moof');
  }
  const readSdi = (moof) => {
    const moofBox = parseBoxes(moof)[0];
    const trafBox = findBox(parseBoxes(moof, moofBox.payloadStart, moofBox.end), 'traf');
    const tfhdBox = findBox(parseBoxes(moof, trafBox.payloadStart, trafBox.end), 'tfhd');
    const tfhd = moof.subarray(tfhdBox.start, tfhdBox.end);
    const flags = (tfhd[9] << 16) | (tfhd[10] << 8) | tfhd[11];
    if ((flags & 0x000002) === 0) return 1;
    let off = 16;
    if (flags & 0x000001) off += 8;
    return new DataView(tfhd.buffer, tfhd.byteOffset + off, 4).getUint32(0, false);
  };
  assert.equal(readSdi(frags[0].moof), 1, 'First queued fragment must keep sdi=1');
  assert.equal(readSdi(frags[1].moof), 2, 'Second fragment after ABR switch must use sdi=2');
  assert.ok(readFragmentDecodeTime(frags[1].moof) > readFragmentDecodeTime(frags[0].moof), 'Discontinuity must advance tfdt');

  // Multi-trun trimMp4AudioFragment must not fail open when out of window
  const trun1Hdr = new Uint8Array(8);
  new DataView(trun1Hdr.buffer).setUint32(0, 2, false);
  const trun1Entries = new Uint8Array(16);
  const e1v = new DataView(trun1Entries.buffer);
  e1v.setUint32(0, 1024, false); e1v.setUint32(4, 8, false);
  e1v.setUint32(8, 1024, false); e1v.setUint32(12, 8, false);
  const trun1 = fullBox('trun', 0, 0x000301, [trun1Hdr, trun1Entries]);
  const trun2 = new Uint8Array(trun1);
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(1));
  const tfdt = fullBox('tfdt', 1, 0, u64(0));
  const mfhd = fullBox('mfhd', 0, 0, u32(1));
  const draftTraf = buildBox('traf', [tfhd, tfdt, trun1, trun2]);
  const draftMoof = buildBox('moof', [mfhd, draftTraf]);
  const mSize = draftMoof.byteLength;
  new DataView(trun1.buffer, trun1.byteOffset, trun1.byteLength).setInt32(16, mSize + 8, false);
  new DataView(trun2.buffer, trun2.byteOffset, trun2.byteLength).setInt32(16, mSize + 8 + 16, false);
  const multiTrunFrag = {
    moof: buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, trun1, trun2])]),
    mdat: buildBox('mdat', [new Uint8Array(32).fill(0x55)]),
  };
  const outOfRange = trimMp4AudioFragment(multiTrunFrag, { timescale: 48000 }, { minSec: 10.0, maxSec: 20.0 });
  assert.equal(outOfRange, null, 'Out-of-range multi-trun fragment must return null, never fail-open');

  // createAudioOnlyFmp4Muxer rejects video-only init and defers header until valid audio init
  const audioMux = createAudioOnlyFmp4Muxer();
  assert.equal(audioMux.setAudioInit(initA), false);
  assert.equal(audioMux.setAudioInit(audioInit), true);
});

test('mse-muxer scales muxed 90k/48k timescales independently on rebase and coalesces 8s dual-track backward seek', () => {
  // 1. Muxed single-stream 90k video + 48k audio backward reset
  const muxer = createMseMuxer({ videoContainer: 'mp4', hasAudio: true });
  const muxedInit = buildMinimalInit([
    { trackId: 1, handlerType: 'vide', timescale: 90000 },
    { trackId: 2, handlerType: 'soun', timescale: 48000 },
  ]);

  const f0 = buildMinimalFragment({
    seq: 1,
    trafs: [
      { trackId: 1, tfdt: 900000, defaultFlags: 0x02000000, samples: [{ dur: 90000, data: new Uint8Array(16).fill(1) }] },
      { trackId: 2, tfdt: 480000, samples: [{ dur: 48000, data: new Uint8Array(16).fill(2) }] },
    ],
  });
  // Reset back to 2s -> should rebase video by +9s*90000 and audio by +9s*48000 (not 9s*90000!)
  const fBack = buildMinimalFragment({
    seq: 2,
    trafs: [
      { trackId: 1, tfdt: 180000, defaultFlags: 0x02000000, samples: [{ dur: 90000, data: new Uint8Array(16).fill(3) }] },
      { trackId: 2, tfdt: 96000, samples: [{ dur: 48000, data: new Uint8Array(16).fill(4) }] },
    ],
  });

  const chunks = [
    ...muxer.pushVideo(muxedInit),
    ...muxer.pushVideo(f0),
    ...muxer.pushVideo(fBack),
    ...muxer.flush(),
  ];
  const out = concatBytes(chunks);
  const frags = extractFragments(out);
  assert.equal(frags.length, 2);
  assert.equal(muxer.hasAudioTrack(), true);

  const readTrafTfdts = (moof) => {
    const map = new Map();
    const moofBox = parseBoxes(moof)[0];
    for (const trafBox of findAllBoxes(parseBoxes(moof, moofBox.payloadStart, moofBox.end), 'traf')) {
      const children = parseBoxes(moof, trafBox.payloadStart, trafBox.end);
      const tfhdBox = findBox(children, 'tfhd');
      const tfdtBox = findBox(children, 'tfdt');
      const tfhd = moof.subarray(tfhdBox.start, tfhdBox.end);
      const tfdt = moof.subarray(tfdtBox.start, tfdtBox.end);
      const tid = new DataView(tfhd.buffer, tfhd.byteOffset + 12, 4).getUint32(0, false);
      const dv = new DataView(tfdt.buffer, tfdt.byteOffset, tfdt.byteLength);
      const val = tfdt[8] === 1 ? Number(dv.getBigUint64(12, false)) : dv.getUint32(12, false);
      map.set(tid, val);
    }
    return map;
  };

  const t0 = readTrafTfdts(frags[0].moof);
  const t1 = readTrafTfdts(frags[1].moof);
  const videoSecDelta = (t1.get(1) - t0.get(1)) / 90000;
  const audioSecDelta = (t1.get(2) - t0.get(2)) / 48000;
  assert.ok(Math.abs(videoSecDelta - audioSecDelta) < 0.05, `Video (${videoSecDelta}s) and audio (${audioSecDelta}s) deltas must match`);

  // 2. Dual-track backward seek with 8s staggered video/audio target (within 12s coalescing window)
  const dualMux = createMseMuxer({ videoContainer: 'mp4', audioContainer: 'mp4', hasAudio: true });
  const vInit = buildMinimalInit([{ trackId: 1, handlerType: 'vide', timescale: 90000 }]);
  const aInit = buildMinimalInit([{ trackId: 1, handlerType: 'soun', timescale: 48000 }]);
  const dualOut = concatBytes([
    ...dualMux.pushVideo(vInit),
    ...dualMux.pushAudio(aInit),
    ...dualMux.pushVideo(buildMinimalFragment({ seq: 1, trafs: [{ trackId: 1, tfdt: 20 * 90000, defaultFlags: 0x02000000, samples: [{ dur: 90000, data: new Uint8Array(12).fill(1) }] }] })),
    ...dualMux.pushAudio(buildMinimalFragment({ seq: 1, trafs: [{ trackId: 1, tfdt: 20 * 48000, samples: [{ dur: 48000, data: new Uint8Array(12).fill(2) }] }] })),
    // Video jumps back to 10s, audio jumps back to 2s (8s apart <= 12s -> coalesced single rebase!)
    ...dualMux.pushVideo(buildMinimalFragment({ seq: 2, trafs: [{ trackId: 1, tfdt: 10 * 90000, defaultFlags: 0x02000000, samples: [{ dur: 90000, data: new Uint8Array(12).fill(3) }] }] })),
    ...dualMux.pushAudio(buildMinimalFragment({ seq: 2, trafs: [{ trackId: 1, tfdt: 2 * 48000, samples: [{ dur: 48000, data: new Uint8Array(12).fill(4) }] }] })),
    ...dualMux.flush(),
  ]);
  assert.ok(extractFragments(dualOut).length === 4);
});

test('webm-to-fmp4 getOpusPacketDuration48k obeys RFC 6716 TOC and handles negative startup relTs', () => {
  // Config 0 (SILK 10ms = 480), code 0 (1 frame) -> 480
  assert.equal(getOpusPacketDuration48k(new Uint8Array([(0 << 3) | 0])), 480);
  // Config 1 (SILK 20ms = 960), code 1 (2 equal frames) -> 1920
  assert.equal(getOpusPacketDuration48k(new Uint8Array([(1 << 3) | 1])), 1920);
  // Config 16 (CELT 2.5ms = 120), code 0 -> 120
  assert.equal(getOpusPacketDuration48k(new Uint8Array([(16 << 3) | 0])), 120);
  // Config 19 (CELT 20ms = 960), code 3 (arbitrary count M=3) -> 2880
  assert.equal(getOpusPacketDuration48k(new Uint8Array([(19 << 3) | 3, 0x03])), 2880);
  // Config 3 (SILK 60ms = 2880), code 0 -> 2880
  assert.equal(getOpusPacketDuration48k(new Uint8Array([(3 << 3) | 0])), 2880);

  // Build minimal WebM with Opus track and a cluster containing a SimpleBlock with relTs = -7
  const vint = (val) => {
    if (val < 0x7f) return new Uint8Array([0x80 | val]);
    return new Uint8Array([0x40 | ((val >>> 8) & 0x3f), val & 0xff]);
  };
  const elem = (idBytes, payload) => concatBytes([new Uint8Array(idBytes), vint(payload.byteLength), payload]);
  const opusHead = new Uint8Array(19);
  writeAscii(opusHead, 0, 'OpusHead');
  opusHead[8] = 1; // ver
  opusHead[9] = 2; // ch
  new DataView(opusHead.buffer).setUint32(12, 48000, true);

  const trackEntry = elem([0xae], concatBytes([
    elem([0xd7], new Uint8Array([1])),
    elem([0x83], new Uint8Array([2])), // audio
    elem([0x86], new TextEncoder().encode('A_OPUS')),
    elem([0x63, 0xa2], opusHead),
    elem([0xe1], concatBytes([
      elem([0x9f], new Uint8Array([2])),
    ])),
  ]));
  const tracks = elem([0x16, 0x54, 0xae, 0x6b], trackEntry);
  const info = elem([0x15, 0x49, 0xa9, 0x66], elem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])));

  // SimpleBlock: track=1 (0x81), relTs=-7 (0xfff9), flags=0x80, 20ms Opus packet
  const sb = new Uint8Array([0x81, 0xff, 0xf9, 0x80, (19 << 3) | 0, 0x11, 0x22]);
  const cluster = elem([0x1f, 0x43, 0xb6, 0x75], concatBytes([
    elem([0xe7], new Uint8Array([0])), // cluster timecode 0
    elem([0xa3], sb),
  ]));
  const ebml = elem([0x1a, 0x45, 0xdf, 0xa3], elem([0x42, 0x82], new TextEncoder().encode('webm')));
  const segment = concatBytes([new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), info, tracks, cluster]);

  const tx = createWebmTrackTransmuxer('audio');
  const pushed = tx.push(concatBytes([ebml, segment]));
  const flushed = tx.flush();
  assert.equal(pushed.unsupported, false);
  const parts = [pushed.init || flushed.init, ...(pushed.fragments || []), ...(flushed.fragments || [])].filter(Boolean);
  const mp4 = concatBytes(parts);
  const frags = extractFragments(mp4);
  assert.equal(frags.length, 1);
  assert.ok(readFragmentDecodeTime(frags[0].moof) >= 0n, 'Opus fragment tfdt must be non-negative despite relTs=-7');
});

test('media-cutter trims ID3-prefixed ADTS, preserves center channel in 5.1 downmix, and stops audioOnly fMP4 early', async () => {
  // 1. ID3v2-prefixed ADTS frames
  const id3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 1, 2, 3, 4]);
  const frames = [];
  for (let i = 0; i < 150; i++) frames.push(makeAdtsFrame(16)); // ~3.2s
  const adtsWithId3 = concatBytes([id3, ...frames]);
  const trimmed = await trimAudioBytes(adtsWithId3, { startSec: 0.5, endSec: 2.0, extHint: 'aac' });
  assert.ok(['aac', 'm4a'].includes(trimmed.ext), `Expected aac/m4a, got ${trimmed.ext}`);
  assert.ok(trimmed.bytes.byteLength > 100 && trimmed.bytes.byteLength < adtsWithId3.byteLength);

  // 2. 5.1 downmix preserving FC (channel index 2)
  const len = 100;
  const zero = new Float32Array(len);
  const center = new Float32Array(len).fill(0.8);
  const channels = [zero, zero, center, zero, zero, zero];
  const fakeBuf = {
    numberOfChannels: 6,
    sampleRate: 48000,
    length: len,
    getChannelData: (c) => channels[c],
  };
  const wav = encodeAudioBufferToWav(fakeBuf);
  const dv = new DataView(wav.bytes.buffer, wav.bytes.byteOffset, wav.bytes.byteLength);
  // PCM data starts at byte 44; stereo 16-bit LE -> first L & R samples must be non-zero
  const sampleL = dv.getInt16(44, true);
  const sampleR = dv.getInt16(46, true);
  assert.ok(sampleL > 10000 && sampleR > 10000, `Expected strong FC downmix in L/R, got L=${sampleL}, R=${sampleR}`);

  // 3. audioOnly fMP4 loop stops early after endSec
  const audioInit = buildMinimalInit([{ trackId: 1, handlerType: 'soun', timescale: 48000 }]);
  const frags = [];
  for (let s = 0; s < 10; s++) {
    frags.push(
      buildMinimalFragment({
        seq: s + 1,
        trafs: [
          {
            trackId: 1,
            tfdt: s * 48000,
            samples: [{ dur: 48000, data: new Uint8Array(64).fill(s + 1) }],
          },
        ],
      })
    );
  }
  const fullMp4 = concatBytes([audioInit, ...frags]);
  let maxByteRead = 0;
  const mockFetch = async (_url, opts) => {
    const rangeHdr = opts?.headers?.Range || '';
    const m = /bytes=(\d+)-(\d+)/.exec(rangeHdr);
    const start = m ? Number(m[1]) : 0;
    const end = m ? Math.min(fullMp4.byteLength - 1, Number(m[2])) : fullMp4.byteLength - 1;
    if (end > maxByteRead) maxByteRead = end;
    const slice = fullMp4.subarray(start, end + 1);
    return {
      ok: true,
      status: 206,
      headers: new Headers({
        'content-range': `bytes ${start}-${end}/${fullMp4.byteLength}`,
        'content-length': String(slice.byteLength),
      }),
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    };
  };

  const outChunks = [];
  const res = await extractOrTrimMp4({
    url: 'https://cdn.example.com/audio.mp4',
    startSec: 1.0,
    endSec: 2.5,
    audioOnly: true,
    fetchFn: mockFetch,
    onChunk: (c) => outChunks.push(c),
  });
  assert.ok(res.bytesWritten > 0);
  const outFrags = extractFragments(concatBytes(outChunks));
  assert.ok(outFrags.length >= 1 && outFrags.length <= 3, `Expected only window fragments (1..3), got ${outFrags.length}`);
});

test('hls-downloader parses per-segment #EXT-X-MAP transitions across discontinuities', () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MAP:URI="init1.mp4"',
    '#EXTINF:4.0,',
    'seg1.m4s',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-MAP:URI="init2.mp4",BYTERANGE="512@0"',
    '#EXTINF:4.0,',
    'seg2.m4s',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const parsed = parseMediaPlaylist(m3u8, 'https://cdn.example.com/live/media.m3u8');
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segmentInitUris[0], 'https://cdn.example.com/live/init1.mp4');
  assert.equal(parsed.segmentInitUris[1], 'https://cdn.example.com/live/init2.mp4');
  assert.equal(parsed.segmentInitByteRanges[1], '512@0');
  assert.equal(parsed.segmentDiscontinuities[0], 0);
  assert.equal(parsed.segmentDiscontinuities[1], 1);
});

test('youtube-vod refuses wrong-language MP4 audio substitution and transmuxes WebM Opus clip to M4A', async () => {
  resetYouTubeVodCachesForTests();
  const mockInfo = {
    ok: true,
    videoId: 'abc12345678',
    title: 'Multi Lang Video',
    author: 'Tester',
    durationSec: 60,
    mp4Audio: { itag: 140, url: 'https://rr1.googlevideo.com/en-aac', mimeType: 'audio/mp4; codecs="mp4a.40.2"', container: 'mp4', audioTrackId: 'en.4' },
    bestAudio: { itag: 251, url: 'https://rr1.googlevideo.com/es-opus', mimeType: 'audio/webm; codecs="opus"', container: 'webm', audioTrackId: 'es.4' },
    audioTracks: [
      {
        id: 'en.4',
        label: 'English',
        isDefault: true,
        mp4Audio: { itag: 140, url: 'https://rr1.googlevideo.com/en-aac', mimeType: 'audio/mp4; codecs="mp4a.40.2"', container: 'mp4', audioTrackId: 'en.4' },
        bestAudio: { itag: 140, url: 'https://rr1.googlevideo.com/en-aac', mimeType: 'audio/mp4; codecs="mp4a.40.2"', container: 'mp4', audioTrackId: 'en.4' },
      },
      {
        id: 'es.4',
        label: 'Español',
        isDefault: false,
        mp4Audio: null,
        bestAudio: { itag: 251, url: 'https://rr1.googlevideo.com/es-opus', mimeType: 'audio/webm; codecs="opus"', container: 'webm', audioTrackId: 'es.4' },
      },
    ],
    mp4VideoFormats: [
      { itag: 137, url: 'https://rr1.googlevideo.com/v1080', mimeType: 'video/mp4; codecs="avc1.640028"', container: 'mp4', height: 1080, width: 1920 },
    ],
    webmVideoFormats: [],
    muxedFormats: [],
    preview: {
      mode: 'yt-dash-mse',
      videoUrl: 'https://rr1.googlevideo.com/v1080',
      audioUrl: 'https://rr1.googlevideo.com/en-aac',
      videoFormat: { itag: 137, url: 'https://rr1.googlevideo.com/v1080', mimeType: 'video/mp4; codecs="avc1.640028"' },
      audioFormat: { itag: 140, url: 'https://rr1.googlevideo.com/en-aac', mimeType: 'audio/mp4; codecs="mp4a.40.2"' },
    },
  };

  const prevEs = getYouTubePreviewForAudioTrack(mockInfo, 'es.4');
  assert.equal(prevEs.audioUrl, 'https://rr1.googlevideo.com/es-opus', 'Must NOT silently substitute English mp4Audio');

  // Build synthetic WebM Opus stream for audioOnly clip download
  const vint = (val) => (val < 0x7f ? new Uint8Array([0x80 | val]) : new Uint8Array([0x40 | ((val >>> 8) & 0x3f), val & 0xff]));
  const elem = (idBytes, payload) => concatBytes([new Uint8Array(idBytes), vint(payload.byteLength), payload]);
  const opusHead = new Uint8Array(19);
  writeAscii(opusHead, 0, 'OpusHead');
  opusHead[8] = 1; opusHead[9] = 2;
  new DataView(opusHead.buffer).setUint32(12, 48000, true);
  const trackEntry = elem([0xae], concatBytes([
    elem([0xd7], new Uint8Array([1])),
    elem([0x83], new Uint8Array([2])),
    elem([0x86], new TextEncoder().encode('A_OPUS')),
    elem([0x63, 0xa2], opusHead),
    elem([0xe1], elem([0x9f], new Uint8Array([2]))),
  ]));
  const tracks = elem([0x16, 0x54, 0xae, 0x6b], trackEntry);
  const infoElem = elem([0x15, 0x49, 0xa9, 0x66], elem([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40])));
  const sb1 = new Uint8Array([0x81, 0x00, 0x00, 0x80, (19 << 3) | 0, 0xaa, 0xbb]);
  const sb2 = new Uint8Array([0x81, 0x00, 0x14, 0x80, (19 << 3) | 0, 0xcc, 0xdd]);
  const cluster = elem([0x1f, 0x43, 0xb6, 0x75], concatBytes([
    elem([0xe7], new Uint8Array([0])),
    elem([0xa3], sb1),
    elem([0xa3], sb2),
  ]));
  const ebml = elem([0x1a, 0x45, 0xdf, 0xa3], elem([0x42, 0x82], new TextEncoder().encode('webm')));
  const webmAudioBytes = concatBytes([
    ebml,
    new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    infoElem,
    tracks,
    cluster,
  ]);
  const initEnd = webmAudioBytes.byteLength - cluster.byteLength - 1;
  mockInfo.audioTracks[1].bestAudio.initRange = { start: 0, end: initEnd };
  mockInfo.audioTracks[1].bestAudio.contentLength = webmAudioBytes.byteLength;

  const mockFetch = async (_url, opts) => {
    const rangeHdr = opts?.headers?.Range || '';
    const m = /bytes=(\d+)-(\d+)/.exec(rangeHdr);
    const start = m ? Number(m[1]) : 0;
    const end = m ? Math.min(webmAudioBytes.byteLength - 1, Number(m[2])) : webmAudioBytes.byteLength - 1;
    const slice = webmAudioBytes.subarray(start, end + 1);
    return {
      ok: true,
      status: 206,
      headers: new Headers({ 'content-range': `bytes ${start}-${end}/${webmAudioBytes.byteLength}` }),
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    };
  };

  const outChunks = [];
  const res = await downloadYouTubeVodClipRange(mockInfo, 'audio', {
    audioTrackId: 'es.4',
    startSec: 0,
    endSec: 5,
    fetchFn: mockFetch,
    onChunk: (c) => outChunks.push(c),
  });
  assert.equal(res.ext, 'm4a');
  assert.equal(res.hasAudioTrack, true);
  const mp4Out = concatBytes(outChunks);
  const outBoxes = parseBoxes(mp4Out);
  assert.ok(findBox(outBoxes, 'ftyp') && findBox(outBoxes, 'moov') && findBox(outBoxes, 'moof'));
});

test('suno-decrypt detects post-decrypt audio container from magic bytes', () => {
  assert.equal(detectAudioDescriptorFromBytes(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00])).ext, 'mp3');
  assert.equal(detectAudioDescriptorFromBytes(new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00, 0x00, 0x00])).ext, 'mp3');
  assert.equal(detectAudioDescriptorFromBytes(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])).ext, 'm4a');
  assert.equal(detectAudioDescriptorFromBytes(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00])).ext, 'ogg');
  assert.equal(detectAudioDescriptorFromBytes(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81])).ext, 'webm');
  assert.equal(detectAudioDescriptorFromBytes(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45])).ext, 'wav');
});

test('createFmp4Muxer retains 0.0s audio start when 60+ audio fragments arrive before video chunk 0', () => {
  const vInit = buildMinimalInit([{ trackId: 1, handlerType: 'vide', timescale: 90000, defaultDuration: 3000 }]);
  const aInit = buildMinimalInit([{ trackId: 1, handlerType: 'soun', timescale: 48000, defaultDuration: 1024, codecFourcc: 'Opus' }]);
  const muxer = createFmp4Muxer({ hasAudio: true });
  muxer.setVideoInit(vInit);
  muxer.setAudioInit(aInit);

  const out = [];
  // Push 65 audio fragments (each 20ms = 960 ticks) before any video arrives
  for (let i = 0; i < 65; i++) {
    const aFrag = buildMinimalFragment({
      seq: i + 1,
      trafs: [{ trackId: 1, tfdt: BigInt(i * 960), samples: [{ dur: 960, data: new Uint8Array(16).fill(i & 0xff) }] }],
    });
    out.push(...muxer.pushAudioSegment(aFrag));
  }
  assert.equal(out.length, 0, 'Header must not emit before first video keyframe');

  // Now push video keyframe at t = 0.0s
  const vFrag = buildMinimalFragment({
    seq: 1,
    trafs: [{ trackId: 1, tfdt: 0n, defaultFlags: 0x02000000, samples: [{ dur: 3000, data: new Uint8Array(64).fill(0x55) }] }],
  });
  out.push(...muxer.pushVideoSegment(vFrag));
  out.push(...muxer.flushPending());

  const merged = concatBytes(out);
  const frags = extractFragments(merged);
  const audioTfdts = [];
  for (const f of frags) {
    const [mb] = parseBoxes(f.moof);
    const traf = findBox(parseBoxes(f.moof, mb.payloadStart, mb.end), 'traf');
    const tfhd = traf ? findBox(parseBoxes(f.moof, traf.payloadStart, traf.end), 'tfhd') : null;
    const tid = tfhd ? new DataView(f.moof.buffer, f.moof.byteOffset + tfhd.payloadStart + 4, 4).getUint32(0, false) : 0;
    if (tid === 2) audioTfdts.push(readFragmentDecodeTime(f.moof));
  }
  assert.equal(audioTfdts.length, 65, 'All 65 pre-buffered audio fragments must be preserved without eviction');
  assert.equal(audioTfdts[0], 0n, 'Audio must still start at 0.0s');
});

test('createAudioOnlyFmp4Muxer trims relativeToFirstFragment at tfdt=120s..140s and handles discontinuity reset', () => {
  const aInit = buildMinimalInit([{ trackId: 1, handlerType: 'soun', timescale: 48000, defaultDuration: 48000 }]);
  const aMux = createAudioOnlyFmp4Muxer({ minSec: 5, maxSec: 15, relativeToFirstFragment: true });
  assert.equal(aMux.setAudioInit(aInit), true);

  const out = [];
  // 10 fragments at tfdt = 120s..129s (1s each)
  for (let s = 0; s < 10; s++) {
    const frag = buildMinimalFragment({
      seq: s + 1,
      trafs: [{ trackId: 1, tfdt: BigInt((120 + s) * 48000), samples: [{ dur: 48000, data: new Uint8Array(32).fill(s) }] }],
    });
    out.push(...aMux.pushAudioSegment(frag));
  }
  // Discontinuity resets tfdt to 0s for another 10s (maps to 130s..139s -> relative 10s..19s)
  aMux.notifyDiscontinuity();
  for (let s = 0; s < 10; s++) {
    const frag = buildMinimalFragment({
      seq: 11 + s,
      trafs: [{ trackId: 1, tfdt: BigInt(s * 48000), samples: [{ dur: 48000, data: new Uint8Array(32).fill(0x80 + s) }] }],
    });
    out.push(...aMux.pushAudioSegment(frag));
  }
  out.push(...aMux.flushPending());

  const merged = concatBytes(out);
  const frags = extractFragments(merged);
  // Relative 5..15s => 10 one-second fragments (relative 5..9 pre-disc + 10..14 post-disc)
  assert.equal(frags.length, 10, `Expected 10 kept 1s fragments in [5s, 15s), got ${frags.length}`);
  assert.equal(readFragmentDecodeTime(frags[0].moof), 0n, 'Rebased first kept audio fragment must start at 0');
  assert.equal(readFragmentDecodeTime(frags[9].moof), BigInt(9 * 48000), 'Post-discontinuity fragments must continue monotonically');
});

test('createFmp4Muxer preserves post-discontinuity audio when originSec > 0', () => {
  const vInit = buildMinimalInit([{ trackId: 1, handlerType: 'vide', timescale: 90000, defaultDuration: 90000 }]);
  const aInit = buildMinimalInit([{ trackId: 1, handlerType: 'soun', timescale: 48000, defaultDuration: 48000 }]);
  const muxer = createFmp4Muxer({ hasAudio: true });
  muxer.setVideoInit(vInit);
  muxer.setAudioInit(aInit);

  const out = [];
  // Pre-discontinuity: t = 10s..13s (originSec = 10s)
  for (let s = 0; s < 4; s++) {
    const vFrag = buildMinimalFragment({
      seq: s + 1,
      trafs: [{ trackId: 1, tfdt: BigInt((10 + s) * 90000), defaultFlags: 0x02000000, samples: [{ dur: 90000, data: new Uint8Array(32).fill(1) }] }],
    });
    const aFrag = buildMinimalFragment({
      seq: s + 1,
      trafs: [{ trackId: 1, tfdt: BigInt((10 + s) * 48000), samples: [{ dur: 48000, data: new Uint8Array(24).fill(2) }] }],
    });
    out.push(...muxer.pushVideoSegment(vFrag));
    out.push(...muxer.pushAudioSegment(aFrag));
  }

  // Discontinuity resets both tracks to tfdt = 0s..3s
  muxer.notifyDiscontinuity('both');
  for (let s = 0; s < 4; s++) {
    const vFrag = buildMinimalFragment({
      seq: 5 + s,
      trafs: [{ trackId: 1, tfdt: BigInt(s * 90000), defaultFlags: 0x02000000, samples: [{ dur: 90000, data: new Uint8Array(32).fill(3) }] }],
    });
    const aFrag = buildMinimalFragment({
      seq: 5 + s,
      trafs: [{ trackId: 1, tfdt: BigInt(s * 48000), samples: [{ dur: 48000, data: new Uint8Array(24).fill(4) }] }],
    });
    out.push(...muxer.pushVideoSegment(vFrag));
    out.push(...muxer.pushAudioSegment(aFrag));
  }
  out.push(...muxer.flushPending());

  const merged = concatBytes(out);
  const frags = extractFragments(merged);
  const audioTfdts = [];
  for (const f of frags) {
    const [mb] = parseBoxes(f.moof);
    const traf = findBox(parseBoxes(f.moof, mb.payloadStart, mb.end), 'traf');
    const tfhd = traf ? findBox(parseBoxes(f.moof, traf.payloadStart, traf.end), 'tfhd') : null;
    const tid = tfhd ? new DataView(f.moof.buffer, f.moof.byteOffset + tfhd.payloadStart + 4, 4).getUint32(0, false) : 0;
    if (tid === 2) audioTfdts.push(readFragmentDecodeTime(f.moof));
  }
  assert.equal(audioTfdts.length, 8, `Expected all 8 audio fragments (4 pre + 4 post discontinuity), got ${audioTfdts.length}`);
  assert.equal(audioTfdts[0], 0n);
  assert.equal(audioTfdts[4], BigInt(4 * 48000), 'Post-discontinuity audio must continue at 4s instead of being dropped');
});

test('parseClassicMp4Moov rejects 50M-sample stsz OOM and extractOrTrimMp4 omits exact endSec boundary GOP', async () => {
  // Craft a classic MP4 moov claiming 50,000,000 samples in stsz (constantSampleSize=2)
  const mvhdPayload = new Uint8Array(96);
  new DataView(mvhdPayload.buffer).setUint32(8, 1000, false);
  const tkhdPayload = new Uint8Array(80);
  new DataView(tkhdPayload.buffer).setUint32(8, 1, false);
  const mdhdPayload = new Uint8Array(20);
  new DataView(mdhdPayload.buffer).setUint32(8, 48000, false);
  const hdlrPayload = new Uint8Array(24);
  writeAscii(hdlrPayload, 4, 'soun');
  const stsd = fullBox('stsd', 0, 0, [u32(1), new Uint8Array(24)]);
  const stts = fullBox('stts', 0, 0, [u32(1), u32(50_000_000), u32(1)]);
  const stsc = fullBox('stsc', 0, 0, [u32(1), u32(1), u32(1), u32(1)]);
  const stsz = fullBox('stsz', 0, 0, [u32(2), u32(50_000_000)]);
  const stco = fullBox('stco', 0, 0, [u32(1), u32(1024)]);
  const moov = buildBox('moov', [
    fullBox('mvhd', 0, 0, mvhdPayload),
    buildBox('trak', [
      fullBox('tkhd', 0, 3, tkhdPayload),
      buildBox('mdia', [
        fullBox('mdhd', 0, 0, mdhdPayload),
        fullBox('hdlr', 0, 0, hdlrPayload),
        buildBox('minf', [buildBox('stbl', [stsd, stts, stsc, stsz, stco])]),
      ]),
    ]),
  ]);
  assert.throws(() => parseClassicMp4Moov(moov), /amostras demais/i);

  // Verify extractOrTrimMp4 excludes trailing boundary GOP at exact endSec (tfdt = 4.000s for range 0..4s)
  const init = buildMinimalInit([{ trackId: 1, handlerType: 'vide', timescale: 90000, defaultDuration: 90000 }]);
  const f0 = buildMinimalFragment({
    seq: 1,
    trafs: [{ trackId: 1, tfdt: 0n, defaultFlags: 0x02000000, samples: [{ dur: 180000, data: new Uint8Array(32).fill(1) }] }],
  });
  const f2 = buildMinimalFragment({
    seq: 2,
    trafs: [{ trackId: 1, tfdt: 180000n, defaultFlags: 0x02000000, samples: [{ dur: 180000, data: new Uint8Array(32).fill(2) }] }],
  });
  const f4 = buildMinimalFragment({
    seq: 3,
    trafs: [{ trackId: 1, tfdt: 360000n, defaultFlags: 0x02000000, samples: [{ dur: 180000, data: new Uint8Array(32).fill(3) }] }],
  });
  const fullMp4 = concatBytes([init, f0, f2, f4]);
  const cut = await extractOrTrimMp4({ bytes: fullMp4, audioOnly: false, startSec: 0, endSec: 4 });
  const outFrags = extractFragments(cut.bytes);
  assert.equal(outFrags.length, 2, 'Boundary GOP starting at exact endSec (4.000s) must be omitted');
});
