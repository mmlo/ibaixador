import { buildBox, concatBytes } from './fmp4-muxer.js';

const ASCII_ENC = new TextEncoder();

function makeView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function toUint8Array(input) {
  if (!input) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

function fullBox(type, version, flags, payload) {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return buildBox(type, [header, toUint8Array(payload)]);
}

function readVintId(bytes, offset, end = bytes.byteLength) {
  if (offset >= end) return null;
  const first = bytes[offset];
  let mask = 0x80;
  let len = 1;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || offset + len > end) return null;
  let val = 0;
  for (let i = 0; i < len; i++) {
    val = val * 256 + bytes[offset + i];
  }
  return { id: val, length: len };
}

function readVintSize(bytes, offset, end = bytes.byteLength) {
  if (offset >= end) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || offset + len > end) return null;
  let val = BigInt(first & (mask - 1));
  let allOnes = (first & (mask - 1)) === (mask - 1);
  for (let i = 1; i < len; i++) {
    const b = bytes[offset + i];
    if (b !== 0xff) allOnes = false;
    val = (val << 8n) | BigInt(b);
  }
  return {
    size: allOnes ? -1 : Number(val),
    unknown: allOnes,
    length: len,
  };
}

function readEbmlSignedVint(bytes, offset, end = bytes.byteLength) {
  if (offset >= end) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || offset + len > end) return null;
  let val = BigInt(first & (mask - 1));
  for (let i = 1; i < len; i++) {
    val = (val << 8n) | BigInt(bytes[offset + i]);
  }
  const bias = (1n << BigInt(7 * len - 1)) - 1n;
  return {
    value: Number(val - bias),
    length: len,
  };
}

function readUintBE(bytes, start, end) {
  const safeEnd = Math.min(end, start + 8);
  let val = 0;
  for (let i = start; i < safeEnd; i++) {
    val = val * 256 + bytes[i];
  }
  return val;
}

function readFloatBE(bytes, start, end) {
  const len = end - start;
  const v = makeView(bytes);
  if (len === 4) return v.getFloat32(start, false);
  if (len === 8) return v.getFloat64(start, false);
  return 0;
}

function readAscii(bytes, start, end) {
  let s = '';
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    if (b === 0) break;
    s += String.fromCharCode(b);
  }
  return s;
}

function iterateEbmlChildren(bytes, start, end, onChild) {
  let pos = start;
  while (pos < end) {
    const idInfo = readVintId(bytes, pos, end);
    if (!idInfo) break;
    const sizeInfo = readVintSize(bytes, pos + idInfo.length, end);
    if (!sizeInfo) break;
    const bodyStart = pos + idInfo.length + sizeInfo.length;
    const bodyEnd = sizeInfo.unknown ? end : Math.min(end, bodyStart + sizeInfo.size);
    if (!sizeInfo.unknown && bodyStart + sizeInfo.size > end) break;
    onChild(idInfo.id, bodyStart, bodyEnd);
    if (bodyEnd <= pos) break;
    pos = bodyEnd;
  }
}

function parseColour(bytes, start, end) {
  const colour = {
    matrixCoefficients: 1,
    range: 0,
    transferCharacteristics: 1,
    primaries: 1,
  };
  iterateEbmlChildren(bytes, start, end, (id, s, e) => {
    const val = readUintBE(bytes, s, e);
    if (id === 0x55b1) colour.matrixCoefficients = val;
    else if (id === 0x55b9) colour.range = val === 2 ? 1 : 0;
    else if (id === 0x55ba) colour.transferCharacteristics = val;
    else if (id === 0x55bb) colour.primaries = val;
  });
  return colour;
}

function parseTrackEntry(bytes, start, end) {
  const track = {
    trackNumber: 0,
    trackType: 0,
    codecId: '',
    codecPrivate: null,
    defaultDurationNs: 0,
    width: 0,
    height: 0,
    colour: {
      matrixCoefficients: 1,
      range: 0,
      transferCharacteristics: 1,
      primaries: 1,
    },
    samplingFrequency: 48000,
    channels: 2,
    bitDepth: 16,
  };
  iterateEbmlChildren(bytes, start, end, (id, s, e) => {
    if (id === 0xd7) track.trackNumber = readUintBE(bytes, s, e);
    else if (id === 0x83) track.trackType = readUintBE(bytes, s, e);
    else if (id === 0x86) track.codecId = readAscii(bytes, s, e);
    else if (id === 0x63a2) track.codecPrivate = bytes.slice(s, e);
    else if (id === 0x23e383) track.defaultDurationNs = readUintBE(bytes, s, e);
    else if (id === 0xe0) {
      iterateEbmlChildren(bytes, s, e, (vid, vs, ve) => {
        if (vid === 0xb0) track.width = readUintBE(bytes, vs, ve);
        else if (vid === 0xba) track.height = readUintBE(bytes, vs, ve);
        else if (vid === 0x55b0) track.colour = parseColour(bytes, vs, ve);
      });
    } else if (id === 0xe1) {
      iterateEbmlChildren(bytes, s, e, (aid, as, ae) => {
        if (aid === 0xb5) {
          const sf = readFloatBE(bytes, as, ae);
          track.samplingFrequency = Number.isFinite(sf) && sf > 0 ? sf : 48000;
        }
        else if (aid === 0x9f) track.channels = readUintBE(bytes, as, ae) || 2;
        else if (aid === 0x6264) track.bitDepth = readUintBE(bytes, as, ae) || 16;
      });
    }
  });
  return track;
}

function parseVp9CodecFeatures(codecPrivate) {
  const out = { profile: 0, level: 41, bitDepth: 8, chromaSubsampling: 1 };
  if (!codecPrivate || codecPrivate.byteLength < 3) return out;
  let pos = 0;
  while (pos + 2 <= codecPrivate.byteLength) {
    const id = codecPrivate[pos++];
    const len = codecPrivate[pos++];
    if (pos + len > codecPrivate.byteLength) break;
    if (len >= 1) {
      if (id === 1) out.profile = codecPrivate[pos];
      else if (id === 2) out.level = codecPrivate[pos];
      else if (id === 3) out.bitDepth = codecPrivate[pos];
      else if (id === 4) out.chromaSubsampling = codecPrivate[pos];
    }
    pos += len;
  }
  return out;
}

function buildFtypBox(brand) {
  const p = new Uint8Array(24);
  p.set(ASCII_ENC.encode('isom'), 0);
  makeView(p).setUint32(4, 0x200, false);
  p.set(ASCII_ENC.encode('isom'), 8);
  p.set(ASCII_ENC.encode('iso6'), 12);
  p.set(ASCII_ENC.encode('mp41'), 16);
  p.set(ASCII_ENC.encode(brand.slice(0, 4).padEnd(4, ' ')), 20);
  return buildBox('ftyp', [p]);
}

function buildMvhdBox(timescale, nextTrackId) {
  const p = new Uint8Array(96);
  const v = makeView(p);
  v.setUint32(8, timescale >>> 0, false);
  v.setUint32(12, 0, false);
  v.setUint32(16, 0x00010000, false);
  v.setUint16(20, 0x0100, false);
  v.setUint32(32, 0x00010000, false);
  v.setUint32(48, 0x00010000, false);
  v.setUint32(64, 0x40000000, false);
  v.setUint32(92, nextTrackId >>> 0, false);
  return fullBox('mvhd', 0, 0, p);
}

function buildTkhdBox(trackId, width, height, isAudio) {
  const p = new Uint8Array(80);
  const v = makeView(p);
  v.setUint32(8, trackId >>> 0, false);
  v.setUint32(16, 0, false);
  if (isAudio) v.setUint16(32, 0x0100, false);
  v.setUint32(36, 0x00010000, false);
  v.setUint32(52, 0x00010000, false);
  v.setUint32(68, 0x40000000, false);
  v.setUint32(72, isAudio ? 0 : (width << 16) >>> 0, false);
  v.setUint32(76, isAudio ? 0 : (height << 16) >>> 0, false);
  return fullBox('tkhd', 0, 0x000003, p);
}

function buildMdhdBox(timescale) {
  const p = new Uint8Array(20);
  const v = makeView(p);
  v.setUint32(8, timescale >>> 0, false);
  v.setUint32(12, 0, false);
  v.setUint16(16, 0x55c4, false);
  return fullBox('mdhd', 0, 0, p);
}

function buildHdlrBox(handlerType, name) {
  const nameBytes = ASCII_ENC.encode(`${name}\0`);
  const p = new Uint8Array(20 + nameBytes.byteLength);
  p.set(ASCII_ENC.encode(handlerType), 4);
  p.set(nameBytes, 20);
  return fullBox('hdlr', 0, 0, p);
}

function buildDinfBox() {
  const url = fullBox('url ', 0, 0x000001, new Uint8Array(0));
  const drefPayload = new Uint8Array(4);
  makeView(drefPayload).setUint32(0, 1, false);
  return buildBox('dinf', [fullBox('dref', 0, 0, concatBytes([drefPayload, url]))]);
}

function buildEmptyStts() {
  return fullBox('stts', 0, 0, new Uint8Array(4));
}

function buildEmptyStsc() {
  return fullBox('stsc', 0, 0, new Uint8Array(4));
}

function buildEmptyStsz() {
  return fullBox('stsz', 0, 0, new Uint8Array(8));
}

function buildEmptyStco() {
  return fullBox('stco', 0, 0, new Uint8Array(4));
}

function buildTrexBox(trackId, defaultSampleDuration = 0) {
  const p = new Uint8Array(20);
  const v = makeView(p);
  v.setUint32(0, trackId >>> 0, false);
  v.setUint32(4, 1, false);
  v.setUint32(8, defaultSampleDuration >>> 0, false);
  return fullBox('trex', 0, 0, p);
}

function buildVpccBox(track) {
  const feat = parseVp9CodecFeatures(track.codecPrivate);
  const col = track.colour || {};
  const payload = new Uint8Array(8);
  payload[0] = feat.profile & 0xff;
  payload[1] = feat.level & 0xff;
  payload[2] =
    ((feat.bitDepth & 0x0f) << 4) |
    ((feat.chromaSubsampling & 0x07) << 1) |
    (col.range ? 1 : 0);
  payload[3] = (col.primaries ?? 1) & 0xff;
  payload[4] = (col.transferCharacteristics ?? 1) & 0xff;
  payload[5] = (col.matrixCoefficients ?? 1) & 0xff;
  payload[6] = 0; // codecInitializationDataSize hi
  payload[7] = 0; // codecInitializationDataSize lo
  return fullBox('vpcC', 1, 0, payload);
}

function buildAv1cBox(track) {
  if (track.codecPrivate && track.codecPrivate.byteLength >= 4) {
    return buildBox('av1C', [track.codecPrivate]);
  }
  const minimal = new Uint8Array([0x81, 0x08, 0x0c, 0x00]);
  return buildBox('av1C', [minimal]);
}

function buildVideoSampleEntry(type, width, height, codecBox) {
  const p = new Uint8Array(78);
  const v = makeView(p);
  v.setUint16(6, 1, false); // data_reference_index
  v.setUint16(24, width & 0xffff, false);
  v.setUint16(26, height & 0xffff, false);
  v.setUint32(28, 0x00480000, false); // 72 dpi
  v.setUint32(32, 0x00480000, false);
  v.setUint16(40, 1, false); // frame_count
  v.setUint16(74, 0x0018, false); // depth 24
  v.setInt16(76, -1, false); // pre_defined
  return buildBox(type, [p, codecBox]);
}

function buildDopsBox(track) {
  const cp = track.codecPrivate;
  const isOpusHead =
    cp &&
    cp.byteLength >= 19 &&
    readAscii(cp, 0, 8) === 'OpusHead';

  if (isOpusHead) {
    const view = makeView(cp);
    const channels = cp[9] || track.channels || 2;
    const preSkip = view.getUint16(10, true);
    const inputSampleRate = view.getUint32(12, true);
    const outputGain = view.getInt16(16, true);
    const mappingFamily = cp[18] || 0;
    const tail = mappingFamily !== 0 && cp.byteLength > 19 ? cp.subarray(19) : new Uint8Array(0);
    const payload = new Uint8Array(11 + tail.byteLength);
    const outView = makeView(payload);
    payload[0] = 0; // dOps version 0
    payload[1] = channels & 0xff;
    outView.setUint16(2, preSkip, false);
    outView.setUint32(4, inputSampleRate >>> 0, false);
    outView.setInt16(8, outputGain, false);
    payload[10] = mappingFamily & 0xff;
    if (tail.byteLength > 0) payload.set(tail, 11);
    return buildBox('dOps', [payload]);
  }

  const payload = new Uint8Array(11);
  const outView = makeView(payload);
  payload[0] = 0;
  payload[1] = (track.channels || 2) & 0xff;
  outView.setUint16(2, 312, false);
  outView.setUint32(4, Math.round(track.samplingFrequency || 48000) >>> 0, false);
  outView.setInt16(8, 0, false);
  payload[10] = 0;
  return buildBox('dOps', [payload]);
}

function buildAacAscFallback(sampleRate, channels) {
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  let idx = rates.indexOf(Math.round(sampleRate));
  if (idx === -1) idx = 3;
  const ch = Math.max(1, Math.min(8, channels || 2));
  const objType = 2; // AAC-LC
  return new Uint8Array([
    (objType << 3) | (idx >> 1),
    ((idx & 1) << 7) | (ch << 3),
  ]);
}

function encodeMp4DescriptorLength(len) {
  const n = Math.max(0, Number(len) | 0);
  if (n < 0x80) return new Uint8Array([n]);
  const bytes = [];
  let v = n;
  bytes.push(v & 0x7f);
  v >>>= 7;
  while (v > 0) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.reverse();
  return new Uint8Array(bytes);
}

export function buildEsdsBox(asc) {
  const ascBytes = toUint8Array(asc);
  const ascLenBytes = encodeMp4DescriptorLength(ascBytes.byteLength);
  const decSpecInfo = new Uint8Array(1 + ascLenBytes.byteLength + ascBytes.byteLength);
  decSpecInfo[0] = 0x05; // DecSpecificInfoTag
  decSpecInfo.set(ascLenBytes, 1);
  decSpecInfo.set(ascBytes, 1 + ascLenBytes.byteLength);

  const decConfigBodyLen = 13 + decSpecInfo.byteLength;
  const decConfigLenBytes = encodeMp4DescriptorLength(decConfigBodyLen);
  const decConfig = new Uint8Array(1 + decConfigLenBytes.byteLength + decConfigBodyLen);
  let di = 0;
  decConfig[di++] = 0x04; // DecoderConfigDescrTag
  decConfig.set(decConfigLenBytes, di);
  di += decConfigLenBytes.byteLength;
  decConfig[di++] = 0x40; // MPEG-4 audio
  decConfig[di++] = 0x15; // audio stream
  decConfig[di++] = 0x00;
  decConfig[di++] = 0x00;
  decConfig[di++] = 0x00; // bufferSizeDB
  decConfig[di++] = 0x00;
  decConfig[di++] = 0x01;
  decConfig[di++] = 0xf4;
  decConfig[di++] = 0x00; // maxBitrate
  decConfig[di++] = 0x00;
  decConfig[di++] = 0x01;
  decConfig[di++] = 0xf4;
  decConfig[di++] = 0x00; // avgBitrate
  decConfig.set(decSpecInfo, di);

  const slConfig = new Uint8Array([0x06, 0x01, 0x02]); // SLConfigDescrTag
  const esBodyLen = 3 + decConfig.byteLength + slConfig.byteLength;
  const esLenBytes = encodeMp4DescriptorLength(esBodyLen);
  const p = new Uint8Array(1 + esLenBytes.byteLength + esBodyLen);
  let i = 0;
  p[i++] = 0x03; // ES_DescrTag
  p.set(esLenBytes, i);
  i += esLenBytes.byteLength;
  p[i++] = 0x00;
  p[i++] = 0x01; // ES_ID
  p[i++] = 0x00; // flags
  p.set(decConfig, i);
  i += decConfig.byteLength;
  p.set(slConfig, i);
  return fullBox('esds', 0, 0, p);
}

function buildAudioSampleEntry(type, channels, sampleRate, extraBox) {
  const p = new Uint8Array(28);
  const v = makeView(p);
  v.setUint16(6, 1, false); // data_reference_index
  v.setUint16(16, (channels || 2) & 0xffff, false);
  v.setUint16(18, 16, false); // sample size
  const sr16 = Math.min(0xffff, Math.max(0, Math.round(sampleRate || 48000)));
  v.setUint32(24, (sr16 << 16) >>> 0, false);
  return buildBox(type, [p, extraBox]);
}

function buildTrackInitSegment(track) {
  const codecId = track.codecId || '';
  if (track.trackType === 1) {
    const timescale = 90000;
    const width = track.width || 1280;
    const height = track.height || 720;
    let sampleEntry;
    let brand = 'isom';
    if (codecId === 'V_VP9') {
      sampleEntry = buildVideoSampleEntry('vp09', width, height, buildVpccBox(track));
      brand = 'vp09';
    } else if (codecId === 'V_AV1') {
      sampleEntry = buildVideoSampleEntry('av01', width, height, buildAv1cBox(track));
      brand = 'av01';
    } else {
      return { init: null, timescale: 0, unsupported: true };
    }
    const stsdPayload = new Uint8Array(4);
    makeView(stsdPayload).setUint32(0, 1, false);
    const stbl = buildBox('stbl', [
      fullBox('stsd', 0, 0, concatBytes([stsdPayload, sampleEntry])),
      buildEmptyStts(),
      buildEmptyStsc(),
      buildEmptyStsz(),
      buildEmptyStco(),
    ]);
    const minf = buildBox('minf', [fullBox('vmhd', 0, 1, new Uint8Array(8)), buildDinfBox(), stbl]);
    const mdia = buildBox('mdia', [buildMdhdBox(timescale), buildHdlrBox('vide', 'VideoHandler'), minf]);
    const trak = buildBox('trak', [buildTkhdBox(1, width, height, false), mdia]);
    const defaultSampleDuration = track.defaultDurationNs > 0
      ? Math.max(1, Math.round((track.defaultDurationNs * timescale) / 1e9))
      : 0;
    const mvex = buildBox('mvex', [buildTrexBox(1, defaultSampleDuration)]);
    const moov = buildBox('moov', [buildMvhdBox(timescale, 2), trak, mvex]);
    return { init: concatBytes([buildFtypBox(brand), moov]), timescale, unsupported: false };
  }

  if (track.trackType === 2) {
    let sampleEntry;
    let timescale;
    let brand = 'isom';
    if (codecId === 'A_OPUS') {
      timescale = 48000;
      sampleEntry = buildAudioSampleEntry('Opus', track.channels || 2, 48000, buildDopsBox(track));
      brand = 'iso6';
    } else if (codecId === 'A_AAC') {
      timescale = Math.round(track.samplingFrequency || 48000) || 48000;
      const asc =
        track.codecPrivate && track.codecPrivate.byteLength >= 2
          ? track.codecPrivate
          : buildAacAscFallback(timescale, track.channels || 2);
      sampleEntry = buildAudioSampleEntry('mp4a', track.channels || 2, timescale, buildEsdsBox(asc));
    } else {
      return { init: null, timescale: 0, unsupported: true };
    }
    const stsdPayload = new Uint8Array(4);
    makeView(stsdPayload).setUint32(0, 1, false);
    const stbl = buildBox('stbl', [
      fullBox('stsd', 0, 0, concatBytes([stsdPayload, sampleEntry])),
      buildEmptyStts(),
      buildEmptyStsc(),
      buildEmptyStsz(),
      buildEmptyStco(),
    ]);
    const minf = buildBox('minf', [fullBox('smhd', 0, 0, new Uint8Array(4)), buildDinfBox(), stbl]);
    const mdia = buildBox('mdia', [buildMdhdBox(timescale), buildHdlrBox('soun', 'SoundHandler'), minf]);
    const trak = buildBox('trak', [buildTkhdBox(2, 0, 0, true), mdia]);
    const defaultSampleDuration = track.defaultDurationNs > 0
      ? Math.max(1, Math.round((track.defaultDurationNs * timescale) / 1e9))
      : (codecId === 'A_OPUS' ? 960 : 1024);
    const mvex = buildBox('mvex', [buildTrexBox(2, defaultSampleDuration)]);
    const moov = buildBox('moov', [buildMvhdBox(timescale, 3), trak, mvex]);
    return { init: concatBytes([buildFtypBox(brand), moov]), timescale, unsupported: false };
  }

  return { init: null, timescale: 0, unsupported: true };
}

export function getOpusPacketDuration48k(packet) {
  if (!packet || packet.byteLength < 1) return 0;
  const toc = packet[0];
  const config = (toc >> 3) & 0x1f;
  let frameSamples;
  if (config >= 16) {
    // CELT-only: 2.5, 5, 10, 20 ms
    frameSamples = [120, 240, 480, 960][config & 3];
  } else if (config >= 12) {
    // Hybrid: 10, 20 ms
    frameSamples = (config & 1) ? 960 : 480;
  } else {
    // SILK-only: 10, 20, 40, 60 ms
    frameSamples = [480, 960, 1920, 2880][config & 3];
  }
  const code = toc & 3;
  let frameCount = 1;
  if (code === 1 || code === 2) {
    frameCount = 2;
  } else if (code === 3) {
    if (packet.byteLength < 2) return 0;
    frameCount = packet[1] & 0x3f;
    if (frameCount < 1 || frameCount > 48) return 0;
  }
  return frameSamples * frameCount;
}

function parseBlockHeaderAndFrames(bytes, start, end, isSimpleBlock) {
  const trackVint = readVintSize(bytes, start, end);
  if (!trackVint || trackVint.unknown) return null;
  let pos = start + trackVint.length;
  if (pos + 3 > end) return null;
  const relTs = makeView(bytes).getInt16(pos, false);
  pos += 2;
  const flags = bytes[pos++];
  const keyframe = isSimpleBlock ? (flags & 0x80) !== 0 : null;
  const invisible = (flags & 0x08) !== 0;
  const lacing = (flags >> 1) & 0x03;

  const frames = [];
  if (lacing === 0) {
    if (pos < end) frames.push(bytes.slice(pos, end));
  } else {
    if (pos >= end) return null;
    const frameCount = bytes[pos++] + 1;
    const sizes = [];
    if (lacing === 1) {
      // Xiph lacing
      for (let i = 0; i < frameCount - 1; i++) {
        let size = 0;
        while (pos < end) {
          const b = bytes[pos++];
          size += b;
          if (b !== 255) break;
        }
        sizes.push(size);
      }
    } else if (lacing === 2) {
      // Fixed-size lacing
      const remain = end - pos;
      const each = Math.floor(remain / frameCount);
      for (let i = 0; i < frameCount - 1; i++) sizes.push(each);
    } else if (lacing === 3) {
      // EBML lacing: first size is unsigned VINT, subsequent deltas are signed VINTs (0xFF = +64, NOT unknown!)
      for (let i = 0; i < frameCount - 1; i++) {
        if (i === 0) {
          // In Matroska EBML lacing there is no "unknown size" sentinel (0xFF = 127 bytes, 0x7FFF = 16383 bytes)
          const v = readVintSize(bytes, pos, end);
          if (!v) return null;
          let rawVal = bytes[pos] & ((1 << (8 - v.length)) - 1);
          for (let j = 1; j < v.length; j++) rawVal = rawVal * 256 + bytes[pos + j];
          pos += v.length;
          sizes.push(rawVal);
        } else {
          const sv = readEbmlSignedVint(bytes, pos, end);
          if (!sv) return null;
          pos += sv.length;
          sizes.push(sizes[i - 1] + sv.value);
        }
      }
    }

    for (const s of sizes) {
      if (s < 0 || pos + s > end) return null;
      frames.push(bytes.slice(pos, pos + s));
      pos += s;
    }
    if (pos < end) frames.push(bytes.slice(pos, end));
  }

  return { trackNumber: trackVint.size, relTs, keyframe, invisible, frames };
}

function buildFragment(trackId, seqNum, baseDecodeTimeBig, samples, isVideo) {
  if (!samples || samples.length === 0) return null;
  const mfhdPayload = new Uint8Array(4);
  makeView(mfhdPayload).setUint32(0, seqNum >>> 0, false);
  const mfhd = fullBox('mfhd', 0, 0, mfhdPayload);

  // tfhd flags = default-base-is-moof (0x020000)
  const tfhdPayload = new Uint8Array(4);
  makeView(tfhdPayload).setUint32(0, trackId >>> 0, false);
  const tfhd = fullBox('tfhd', 0, 0x020000, tfhdPayload);

  // tfdt version 1 (64-bit baseMediaDecodeTime)
  const tfdtPayload = new Uint8Array(8);
  makeView(tfdtPayload).setBigUint64(0, baseDecodeTimeBig >= 0n ? baseDecodeTimeBig : 0n, false);
  const tfdt = fullBox('tfdt', 1, 0, tfdtPayload);

  // trun flags: data_offset (0x1) | sample_duration (0x100) | sample_size (0x200) | [sample_flags (0x400) for video]
  const trunFlags = isVideo ? 0x000701 : 0x000301;
  const perSampleBytes = isVideo ? 12 : 8;
  const trunPayload = new Uint8Array(8 + samples.length * perSampleBytes);
  const tv = makeView(trunPayload);
  tv.setUint32(0, samples.length >>> 0, false);
  // data_offset patched once moof size is known
  let off = 8;
  for (const s of samples) {
    const rawDur = Number(s.durationTicks);
    const durVal =
      s.invisible && rawDur === 0
        ? 0
        : Math.min(0xffffffff, Math.max(1, Number.isFinite(rawDur) ? Math.round(rawDur) : 1));
    tv.setUint32(off, durVal >>> 0, false);
    off += 4;
    tv.setUint32(off, s.data.byteLength >>> 0, false);
    off += 4;
    if (isVideo) {
      tv.setUint32(off, s.keyframe ? 0x02000000 : 0x01010000, false);
      off += 4;
    }
  }
  const trun = fullBox('trun', 0, trunFlags, trunPayload);

  const traf = buildBox('traf', [tfhd, tfdt, trun]);
  const moof = buildBox('moof', [mfhd, traf]);
  // Patch trun data_offset: 8 (moof hdr) + mfhd.len + 8 (traf hdr) + tfhd.len + tfdt.len + 12 (trun hdr) + 4 (sample_count)
  const dataOffsetPos = 8 + mfhd.byteLength + 8 + tfhd.byteLength + tfdt.byteLength + 16;
  makeView(moof).setInt32(dataOffsetPos, moof.byteLength + 8, false);

  const mdat = buildBox('mdat', samples.map((s) => s.data));
  return concatBytes([moof, mdat]);
}

const CONTAINER_IDS = new Set([0x18538067, 0x1f43b675]); // Segment, Cluster
const SKIPPABLE_IDS = new Set([0xec, 0x114d9b74, 0x1c53bb6b, 0x1254c367, 0x1043a770, 0x1941a469, 0xbf]);
const VIDEO_CFR_CANDIDATES = [
  { num: 60, den: 1 },
  { num: 60000, den: 1001 },
  { num: 50, den: 1 },
  { num: 30, den: 1 },
  { num: 30000, den: 1001 },
  { num: 25, den: 1 },
  { num: 24, den: 1 },
  { num: 24000, den: 1001 },
  { num: 15, den: 1 },
];

export function createWebmTrackTransmuxer(kind = 'video') {
  const wantTrackType = kind === 'audio' ? 2 : 1;
  const isVideo = wantTrackType === 1;
  const targetTrackId = isVideo ? 1 : 2;
  let timestampScaleNs = 1_000_000;
  let selectedTrack = null;
  let selectedTrackSig = '';
  let initBytes = null;
  let initEmitted = false;
  let unsupported = false;
  let timescale = isVideo ? 90000 : 48000;
  let defaultDurationTicks = isVideo ? 3000 : 960;
  let clusterTimecode = 0;
  let seqNum = 1;
  let leftover = new Uint8Array(0);
  let seenKeyframe = !isVideo;
  let lockedCfr = null;
  let lastEmittedEndTicks = null;
  const samples = [];

  function nsToTicks(ns) {
    return Math.round((Number(ns) * timescale) / 1e9);
  }

  function findMatchingCfrStep(batch, fragBaseTicks, nextPts, tol) {
    if (batch.length < 2) return null;
    const candidates = [];
    if (lockedCfr !== null) {
      candidates.push(lockedCfr);
    }
    if (isVideo) {
      if (selectedTrack.defaultDurationNs > 0) {
        const rawStep = (selectedTrack.defaultDurationNs * timescale) / 1e9;
        let bestClose = null;
        let bestRelDiff = 0.0005;
        for (const c of VIDEO_CFR_CANDIDATES) {
          const step = (timescale * c.den) / c.num;
          const relDiff = Math.abs(step - rawStep) / step;
          if (relDiff < bestRelDiff) {
            bestRelDiff = relDiff;
            bestClose = step;
          }
        }
        if (bestClose !== null) candidates.push(bestClose);
        candidates.push(rawStep);
      }
      for (const c of VIDEO_CFR_CANDIDATES) {
        candidates.push((timescale * c.den) / c.num);
      }
      const lastIdx = batch.length - 1;
      const endPts = nextPts !== null ? nextPts : batch[lastIdx].ptsTicks;
      const spanCount = nextPts !== null ? batch.length : lastIdx;
      if (spanCount > 0) {
        const avg = Number(endPts - fragBaseTicks) / spanCount;
        const roundedAvg = Math.round(avg);
        if (roundedAvg >= 600 && roundedAvg <= 90000) {
          candidates.push(roundedAvg);
        }
      }
    } else if (selectedTrack.codecId === 'A_AAC') {
      candidates.push(1024);
    } else if (selectedTrack.codecId === 'A_OPUS') {
      candidates.push(960, 480, 1920, 2880);
    }

    const seen = new Set();
    for (const step of candidates) {
      if (!Number.isFinite(step) || step <= 0 || seen.has(step)) continue;
      seen.add(step);
      let ok = true;
      for (let i = 0; i < batch.length; i++) {
        const expected = fragBaseTicks + BigInt(Math.round(i * step));
        if (Math.abs(Number(expected - batch[i].ptsTicks)) > tol) {
          ok = false;
          break;
        }
      }
      if (ok && nextPts !== null) {
        const expectedNext = fragBaseTicks + BigInt(Math.round(batch.length * step));
        if (Math.abs(Number(expectedNext - nextPts)) > tol) {
          ok = false;
        }
      }
      if (ok) return step;
    }
    return null;
  }

  function flushSamples(keepLast = false, nextPtsOverride = null) {
    const minCount = keepLast ? 2 : 1;
    if (!selectedTrack || !initBytes || samples.length < minCount) return [];
    const emitCount = keepLast ? samples.length - 1 : samples.length;
    const batch = samples.splice(0, emitCount);
    const nextPts = keepLast && samples.length > 0 ? samples[0].ptsTicks : nextPtsOverride;

    const quantTicks = Math.max(90, Math.ceil((timestampScaleNs * timescale) / 1e9));
    const tol = quantTicks + 2;
    let fragBaseTicks = batch[0].ptsTicks;
    if (
      lastEmittedEndTicks !== null &&
      Math.abs(Number(batch[0].ptsTicks - lastEmittedEndTicks)) <= tol
    ) {
      fragBaseTicks = lastEmittedEndTicks;
    }

    const matchedStep = findMatchingCfrStep(batch, fragBaseTicks, nextPts, tol);
    if (matchedStep !== null) {
      lockedCfr = matchedStep;
      defaultDurationTicks = Math.max(1, Math.round(matchedStep));
      for (let i = 0; i < batch.length; i++) {
        batch[i].durationTicks = Math.max(
          1,
          Math.round((i + 1) * matchedStep) - Math.round(i * matchedStep)
        );
      }
      lastEmittedEndTicks = fragBaseTicks + BigInt(Math.round(batch.length * matchedStep));
    } else {
      let sumDur = 0;
      for (let i = 0; i < batch.length; i++) {
        if (!isVideo && selectedTrack.codecId === 'A_OPUS' && batch[i].exactOpusDurationTicks > 0) {
          batch[i].durationTicks = batch[i].exactOpusDurationTicks;
          sumDur += batch[i].exactOpusDurationTicks;
          continue;
        }
        let dur = 0;
        if (i + 1 < batch.length) {
          dur = Number(batch[i + 1].ptsTicks - batch[i].ptsTicks);
        } else if (nextPts !== null) {
          dur = Number(nextPts - batch[i].ptsTicks);
        } else if (batch[i].blockDurationTicks > 0) {
          dur = batch[i].blockDurationTicks;
        }
        const finalDur = batch[i].invisible && dur <= 0 ? 0 : (dur > 0 ? dur : defaultDurationTicks);
        batch[i].durationTicks = finalDur;
        sumDur += finalDur;
      }
      lastEmittedEndTicks = fragBaseTicks + BigInt(sumDur);
    }

    const frag = buildFragment(targetTrackId, seqNum++, fragBaseTicks, batch, isVideo);
    return frag ? [frag] : [];
  }

  function handleInfo(bytes, start, end) {
    iterateEbmlChildren(bytes, start, end, (id, s, e) => {
      if (id === 0x2ad7b1) {
        const val = readUintBE(bytes, s, e);
        if (val > 0) timestampScaleNs = val;
      }
    });
  }

  function computeTrackSig(track) {
    if (!track) return '';
    let cpHex = '';
    if (track.codecPrivate) {
      for (let i = 0; i < track.codecPrivate.byteLength; i++) {
        cpHex += track.codecPrivate[i].toString(16).padStart(2, '0');
      }
    }
    return `${track.trackType}|${track.codecId}|${track.width}x${track.height}|${track.samplingFrequency}|${track.channels}|${cpHex}`;
  }

  let nextOpusPtsTicks = null;

  function applyTrackEntry(match, outFragments = null, outEvents = null) {
    if (!match || match.trackType !== wantTrackType) return;
    const nextSig = computeTrackSig(match);
    const configChanged = Boolean(selectedTrack && nextSig !== selectedTrackSig);
    if (configChanged && outFragments && samples.length > 0) {
      const flushed = flushSamples(false);
      outFragments.push(...flushed);
      if (outEvents) {
        for (const f of flushed) outEvents.push({ type: 'fragment', bytes: f });
      }
    }
    selectedTrack = match;
    selectedTrackSig = nextSig;
    const built = buildTrackInitSegment(match);
    if (built.unsupported || !built.init) {
      unsupported = true;
      return;
    }
    initBytes = built.init;
    timescale = built.timescale;
    if (configChanged || !initEmitted) {
      initEmitted = false;
      lockedCfr = null;
      if (outEvents && initBytes) {
        outEvents.push({ type: 'init', bytes: initBytes });
        initEmitted = true;
      }
    }
    if (match.defaultDurationNs > 0) {
      defaultDurationTicks = Math.max(1, nsToTicks(match.defaultDurationNs));
    } else if (isVideo) {
      defaultDurationTicks = Math.round(timescale / 30);
    } else if (match.codecId === 'A_OPUS') {
      defaultDurationTicks = 960;
    } else {
      defaultDurationTicks = 1024;
    }
  }

  function handleTracks(bytes, start, end, outFragments = null, outEvents = null) {
    const parsedTracks = [];
    iterateEbmlChildren(bytes, start, end, (id, s, e) => {
      if (id === 0xae) parsedTracks.push(parseTrackEntry(bytes, s, e));
    });
    const match = parsedTracks.find((t) => t.trackType === wantTrackType);
    if (!match) return;
    applyTrackEntry(match, outFragments, outEvents);
  }

  function queueParsedBlock(parsed, blockDurationTicks, outFragments, outEvents = null) {
    if (!parsed || !selectedTrack || parsed.trackNumber !== selectedTrack.trackNumber) return;
    const frameCount = parsed.frames.length;
    if (frameCount === 0) return;
    const isOpus = !isVideo && selectedTrack.codecId === 'A_OPUS';
    const sumTs = BigInt(clusterTimecode) + BigInt(parsed.relTs);
    const scaleNsBig = BigInt(timestampScaleNs);
    const tsScaleBig = BigInt(timescale);
    const baseNsBig = sumTs * scaleNsBig;
    const baseTicks = baseNsBig <= 0n ? 0n : (baseNsBig * tsScaleBig + 500_000_000n) / 1_000_000_000n;
    const perFrameDur = blockDurationTicks > 0
      ? Math.max(1, Math.round(blockDurationTicks / frameCount))
      : defaultDurationTicks;

    let opusCursor = nextOpusPtsTicks;
    if (isOpus) {
      if (opusCursor === null) {
        opusCursor = baseTicks;
      } else if (baseNsBig >= 0n) {
        const diff = baseTicks > opusCursor ? baseTicks - opusCursor : opusCursor - baseTicks;
        if (diff > 2400n) {
          opusCursor = baseTicks;
        }
      }
    }

    for (let i = 0; i < frameCount; i++) {
      const kf = Boolean(parsed.keyframe);
      if (isVideo && !seenKeyframe) {
        if (!kf) continue;
        seenKeyframe = true;
      }
      if (isVideo && i === 0 && kf && samples.length > 0) {
        const flushed = flushSamples(false, baseTicks);
        outFragments.push(...flushed);
        if (outEvents) {
          for (const f of flushed) outEvents.push({ type: 'fragment', bytes: f });
        }
      }
      const frameBytes = parsed.frames[i];
      if (isOpus) {
        const exactDur = getOpusPacketDuration48k(frameBytes) || perFrameDur || 960;
        samples.push({
          data: frameBytes,
          ptsTicks: opusCursor,
          keyframe: true,
          invisible: false,
          exactOpusDurationTicks: exactDur,
          blockDurationTicks: exactDur,
          durationTicks: exactDur,
        });
        opusCursor += BigInt(exactDur);
      } else {
        samples.push({
          data: frameBytes,
          ptsTicks: baseTicks + BigInt(i * perFrameDur),
          keyframe: isVideo ? (i === 0 && kf) : true,
          invisible: Boolean(parsed.invisible),
          exactOpusDurationTicks: 0,
          blockDurationTicks: perFrameDur,
          durationTicks: perFrameDur,
        });
      }
    }
    if (isOpus) nextOpusPtsTicks = opusCursor;

    if (isVideo && samples.length >= 360) {
      const flushed = flushSamples(true);
      outFragments.push(...flushed);
      if (outEvents) {
        for (const f of flushed) outEvents.push({ type: 'fragment', bytes: f });
      }
    } else if (!isVideo && samples.length >= 50) {
      const flushed = flushSamples(true);
      outFragments.push(...flushed);
      if (outEvents) {
        for (const f of flushed) outEvents.push({ type: 'fragment', bytes: f });
      }
    }
  }

  function handleBlockGroup(bytes, start, end, outFragments, outEvents = null) {
    let blockSlice = null;
    let blockDur = 0;
    let hasRef = false;
    iterateEbmlChildren(bytes, start, end, (id, s, e) => {
      if (id === 0xa1) blockSlice = { s, e };
      else if (id === 0x9b) blockDur = readUintBE(bytes, s, e);
      else if (id === 0xfb) hasRef = true;
    });
    if (!blockSlice) return;
    const parsed = parseBlockHeaderAndFrames(bytes, blockSlice.s, blockSlice.e, false);
    if (!parsed) return;
    parsed.keyframe = !hasRef;
    const durTicks = blockDur > 0 ? nsToTicks(blockDur * timestampScaleNs) : 0;
    queueParsedBlock(parsed, durTicks, outFragments, outEvents);
  }

  const MAX_LEFTOVER_BYTES = 16 * 1024 * 1024;

  function findNextEbmlSyncOffset(bytes, startOffset = 1) {
    const limit = bytes.byteLength - 4;
    for (let i = Math.max(1, startOffset); i <= limit; i++) {
      const b0 = bytes[i];
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      // Cluster (0x1F43B675), Segment (0x18538067), EBML (0x1A45DFA3)
      if (
        (b0 === 0x1f && b1 === 0x43 && b2 === 0xb6 && b3 === 0x75) ||
        (b0 === 0x18 && b1 === 0x53 && b2 === 0x80 && b3 === 0x67) ||
        (b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3)
      ) {
        return i;
      }
    }
    return -1;
  }

  function process(chunk) {
    const inBytes = toUint8Array(chunk);
    const outFragments = [];
    const outEvents = [];
    if (unsupported) {
      return { init: null, fragments: [], events: [], unsupported: true };
    }

    const buf = leftover.byteLength > 0 ? concatBytes([leftover, inBytes]) : inBytes;
    let pos = 0;

    while (pos < buf.byteLength) {
      const idInfo = readVintId(buf, pos, buf.byteLength);
      if (!idInfo) {
        const resync = findNextEbmlSyncOffset(buf, pos + 1);
        if (resync > pos) {
          pos = resync;
          continue;
        }
        break;
      }
      const sizeInfo = readVintSize(buf, pos + idInfo.length, buf.byteLength);
      if (!sizeInfo) {
        if (pos + idInfo.length < buf.byteLength && buf[pos + idInfo.length] === 0) {
          const resync = findNextEbmlSyncOffset(buf, pos + 1);
          if (resync > pos) {
            pos = resync;
            continue;
          }
        }
        break;
      }
      const bodyStart = pos + idInfo.length + sizeInfo.length;

      if (CONTAINER_IDS.has(idInfo.id)) {
        if (idInfo.id === 0x1f43b675) {
          clusterTimecode = 0;
        }
        pos = bodyStart;
        continue;
      }

      if (sizeInfo.unknown) {
        if (idInfo.id === 0x1a45dfa3 || idInfo.id === 0x1549a966 || idInfo.id === 0x1654ae6b) {
          pos = bodyStart;
          continue;
        }
        const resync = findNextEbmlSyncOffset(buf, bodyStart);
        if (resync > pos) {
          pos = resync;
          continue;
        }
        if (buf.byteLength - pos > MAX_LEFTOVER_BYTES) {
          pos = buf.byteLength;
        }
        break;
      }

      if (sizeInfo.size > MAX_LEFTOVER_BYTES) {
        const resync = findNextEbmlSyncOffset(buf, bodyStart);
        if (resync > pos) {
          pos = resync;
          continue;
        }
        pos = buf.byteLength;
        break;
      }

      const bodyEnd = bodyStart + sizeInfo.size;
      if (bodyEnd > buf.byteLength) break;

      if (idInfo.id === 0x1549a966) {
        handleInfo(buf, bodyStart, bodyEnd);
      } else if (idInfo.id === 0x2ad7b1) {
        // Child TimestampScale inside an unknown-size Info master element
        const val = readUintBE(buf, bodyStart, bodyEnd);
        if (val > 0) timestampScaleNs = val;
      } else if (idInfo.id === 0x1654ae6b) {
        handleTracks(buf, bodyStart, bodyEnd, outFragments, outEvents);
      } else if (idInfo.id === 0xae) {
        // Child TrackEntry inside an unknown-size Tracks master element
        applyTrackEntry(parseTrackEntry(buf, bodyStart, bodyEnd), outFragments, outEvents);
      } else if (idInfo.id === 0xe7) {
        clusterTimecode = readUintBE(buf, bodyStart, bodyEnd);
      } else if (idInfo.id === 0xa3) {
        const parsed = parseBlockHeaderAndFrames(buf, bodyStart, bodyEnd, true);
        queueParsedBlock(parsed, 0, outFragments, outEvents);
      } else if (idInfo.id === 0xa0) {
        handleBlockGroup(buf, bodyStart, bodyEnd, outFragments, outEvents);
      } else if (SKIPPABLE_IDS.has(idInfo.id) || idInfo.id === 0x1a45dfa3) {
        // Skip metadata/EBML header cleanly
      }
      pos = bodyEnd;
    }

    let rem = pos < buf.byteLength ? buf.slice(pos) : new Uint8Array(0);
    if (rem.byteLength > MAX_LEFTOVER_BYTES) {
      const resync = findNextEbmlSyncOffset(rem, Math.max(1, rem.byteLength - MAX_LEFTOVER_BYTES));
      rem = resync >= 0 ? rem.slice(resync) : new Uint8Array(0);
    }
    leftover = rem;
    let init = null;
    if (initBytes && !initEmitted) {
      init = initBytes;
      initEmitted = true;
    } else {
      const initEv = outEvents.find((e) => e.type === 'init');
      if (initEv) init = initEv.bytes;
    }
    return { init, fragments: outFragments, events: outEvents, unsupported };
  }

  return {
    push(chunk) {
      return process(chunk);
    },
    flush() {
      if (unsupported) return { init: null, fragments: [], unsupported: true };
      let init = null;
      if (initBytes && !initEmitted) {
        init = initBytes;
        initEmitted = true;
      }
      return { init, fragments: flushSamples(false), unsupported };
    },
    isSupported() {
      return !unsupported;
    },
    getInit() {
      return initBytes;
    },
  };
}
