import { buildBox, concatBytes } from './fmp4-muxer.js';

const ASCII_ENC = new TextEncoder();
const PTS_WRAP = 8589934592n; // 2^33
const HALF_PTS_WRAP = 4294967296n; // 2^32
const VIDEO_TIMESCALE = 90000;
const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function toU8(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

function makeView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function u32(val) {
  const b = new Uint8Array(4);
  makeView(b).setUint32(0, val >>> 0, false);
  return b;
}

function fullBox(type, version, flags, payload) {
  const hdr = new Uint8Array(4);
  hdr[0] = version & 0xff;
  hdr[1] = (flags >> 16) & 0xff;
  hdr[2] = (flags >> 8) & 0xff;
  hdr[3] = flags & 0xff;
  const parts = Array.isArray(payload) ? [hdr, ...payload] : payload ? [hdr, payload] : [hdr];
  return buildBox(type, parts);
}

export function detectSegmentContainer(buffer) {
  const bytes = toU8(buffer);
  if (bytes.byteLength >= 8) {
    const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (boxType === 'ftyp' || boxType === 'moof' || boxType === 'styp' || boxType === 'sidx') {
      return 'fmp4';
    }
  }
  if (bytes.byteLength >= 188) {
    const limit = Math.min(187, bytes.byteLength - 188);
    for (let i = 0; i <= limit; i++) {
      if (bytes[i] !== 0x47) continue;
      if (bytes[i + 188] === 0x47) {
        if (i + 376 >= bytes.byteLength || bytes[i + 376] === 0x47) {
          return 'mpegts';
        }
      }
    }
  }
  if (bytes.byteLength >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return 'adts';
  }
  if (bytes.byteLength >= 7 && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) {
    return 'adts';
  }
  return 'unknown';
}

function readPesTimestamp(pes, off) {
  if (off + 5 > pes.byteLength) return null;
  const b0 = pes[off];
  const b1 = pes[off + 1];
  const b2 = pes[off + 2];
  const b3 = pes[off + 3];
  const b4 = pes[off + 4];
  const hi = BigInt((b0 >> 1) & 0x07);
  const mid = BigInt((b1 << 7) | (b2 >> 1));
  const lo = BigInt((b3 << 7) | (b4 >> 1));
  return (hi << 30n) | (mid << 15n) | lo;
}

function parsePesPacket(chunks) {
  const pes = chunks.length === 1 ? chunks[0] : concatBytes(chunks);
  if (pes.byteLength < 9) return null;
  if (pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) return null;
  if ((pes[6] & 0xc0) !== 0x80) return null; // MPEG-2 PES '10' marker bits
  const pesPacketLength = (pes[4] << 8) | pes[5];
  const packetEnd = pesPacketLength > 0 ? Math.min(pes.byteLength, 6 + pesPacketLength) : pes.byteLength;
  const flags = pes[7];
  const headerLen = pes[8];
  const payloadStart = 9 + headerLen;
  if (payloadStart >= packetEnd) return null;
  const ptsDtsFlags = (flags >> 6) & 0x03;
  let pts = null;
  let dts = null;
  if (ptsDtsFlags === 2 && payloadStart >= 14) {
    pts = readPesTimestamp(pes, 9);
    dts = pts;
  } else if (ptsDtsFlags === 3 && payloadStart >= 19) {
    pts = readPesTimestamp(pes, 9);
    dts = readPesTimestamp(pes, 14);
  }
  return {
    pts,
    dts,
    payload: pes.subarray(payloadStart, packetEnd),
  };
}

function findTsSyncOffset(bytes) {
  if (bytes.byteLength < 188) return -1;
  const limit = Math.min(187, bytes.byteLength - 188);
  for (let i = 0; i <= limit; i++) {
    if (bytes[i] !== 0x47) continue;
    if (bytes[i + 188] === 0x47) {
      if (i + 376 >= bytes.byteLength || bytes[i + 376] === 0x47) return i;
    }
  }
  return bytes[0] === 0x47 ? 0 : -1;
}

const UNSUPPORTED_AUDIO_STREAM_TYPES = new Set([0x03, 0x04, 0x06, 0x11, 0x81, 0x87]);

function payloadsEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function demuxMpegTs(bytes, state) {
  const sync = findTsSyncOffset(bytes);
  if (sync < 0) return { videoPes: [], audioPes: [], hasUnsupportedAudio: false };

  const videoPes = [];
  const audioPes = [];
  const pesAccum = new Map(); // pid -> Uint8Array[]
  const lastPktByPid = new Map(); // pid -> { cc, payload, dupSkipped }

  const flushPid = (pid) => {
    const chunks = pesAccum.get(pid);
    if (!chunks || chunks.length === 0) return;
    pesAccum.delete(pid);
    const parsed = parsePesPacket(chunks);
    if (!parsed) return;
    if (pid === state.videoPid) videoPes.push(parsed);
    else if (pid === state.audioPid) audioPes.push(parsed);
  };

  for (let pos = sync; pos + 188 <= bytes.byteLength; pos += 188) {
    if (bytes[pos] !== 0x47) continue;
    if ((bytes[pos + 1] & 0x80) !== 0) continue; // TEI (transport_error_indicator)
    if ((bytes[pos + 3] & 0xc0) !== 0) continue; // transport_scrambling_control
    const pusi = (bytes[pos + 1] & 0x40) !== 0;
    const pid = ((bytes[pos + 1] & 0x1f) << 8) | bytes[pos + 2];
    const afc = (bytes[pos + 3] >> 4) & 0x03;
    if (afc === 0 || afc === 2) continue;
    let payloadPos = pos + 4;
    let afLen = 0;
    if (afc === 3) {
      afLen = bytes[pos + 4];
      payloadPos = pos + 5 + afLen;
    }
    const pktEnd = pos + 188;
    if (payloadPos >= pktEnd) continue;
    const payload = bytes.subarray(payloadPos, pktEnd);

    if (pid === 0x0000) {
      if (!pusi) continue;
      let off = 1 + payload[0];
      if (off + 12 > payload.byteLength || payload[off] !== 0x00) continue;
      const sectionLen = ((payload[off + 1] & 0x0f) << 8) | payload[off + 2];
      const sectionEnd = Math.min(payload.byteLength, off + 3 + sectionLen - 4);
      for (let p = off + 8; p + 4 <= sectionEnd; p += 4) {
        const progNum = (payload[p] << 8) | payload[p + 1];
        const progPid = ((payload[p + 2] & 0x1f) << 8) | payload[p + 3];
        if (progNum !== 0) {
          state.pmtPid = progPid;
          break;
        }
      }
      continue;
    }

    if (state.pmtPid >= 0 && pid === state.pmtPid) {
      if (!pusi) continue;
      let off = 1 + payload[0];
      if (off + 12 > payload.byteLength || payload[off] !== 0x02) continue;
      const sectionLen = ((payload[off + 1] & 0x0f) << 8) | payload[off + 2];
      const sectionEnd = Math.min(payload.byteLength, off + 3 + sectionLen - 4);
      const progInfoLen = ((payload[off + 10] & 0x0f) << 8) | payload[off + 11];
      let p = off + 12 + progInfoLen;
      let foundVideoPid = -1;
      let foundHevcPid = -1;
      let foundAudioPid = -1;
      let foundUnsupportedAudio = 0;
      while (p + 5 <= sectionEnd) {
        const streamType = payload[p];
        const elemPid = ((payload[p + 1] & 0x1f) << 8) | payload[p + 2];
        const esInfoLen = ((payload[p + 3] & 0x0f) << 8) | payload[p + 4];
        if (streamType === 0x1b && foundVideoPid < 0) foundVideoPid = elemPid;
        else if (streamType === 0x24 && foundHevcPid < 0) foundHevcPid = elemPid;
        else if (streamType === 0x0f && foundAudioPid < 0) foundAudioPid = elemPid;
        else if (UNSUPPORTED_AUDIO_STREAM_TYPES.has(streamType) && !foundUnsupportedAudio) {
          foundUnsupportedAudio = streamType;
        }
        p += 5 + esInfoLen;
      }
      if (foundVideoPid >= 0 && foundVideoPid !== state.videoPid) {
        if (state.videoPid >= 0) flushPid(state.videoPid);
        state.videoPid = foundVideoPid;
        state.unsupportedVideoStreamType = 0;
      } else if (foundVideoPid < 0 && foundHevcPid >= 0 && state.videoPid < 0) {
        state.unsupportedVideoStreamType = 0x24;
      }
      if (foundAudioPid >= 0 && foundAudioPid !== state.audioPid) {
        if (state.audioPid >= 0) flushPid(state.audioPid);
        state.audioPid = foundAudioPid;
        state.unsupportedAudioStreamType = 0;
      } else if (foundAudioPid < 0 && foundUnsupportedAudio && state.audioPid < 0) {
        state.unsupportedAudioStreamType = foundUnsupportedAudio;
      }
      continue;
    }

    if (pid === state.videoPid || pid === state.audioPid) {
      const hasDiscIndicator = afc === 3 && afLen > 0 && (bytes[pos + 5] & 0x80) !== 0;
      if (hasDiscIndicator) {
        lastPktByPid.delete(pid);
      } else {
        const cc = bytes[pos + 3] & 0x0f;
        const prev = lastPktByPid.get(pid);
        if (prev && prev.cc === cc && !prev.dupSkipped && payloadsEqual(prev.payload, payload)) {
          prev.dupSkipped = true;
          continue;
        }
        lastPktByPid.set(pid, { cc, payload, dupSkipped: false });
      }
      if (pusi) {
        flushPid(pid);
        pesAccum.set(pid, [payload]);
      } else {
        const arr = pesAccum.get(pid);
        if (arr) arr.push(payload);
      }
    }
  }

  for (const pid of [...pesAccum.keys()]) {
    flushPid(pid);
  }

  return {
    videoPes,
    audioPes,
    hasUnsupportedAudio: Boolean(state.audioPid < 0 && state.unsupportedAudioStreamType > 0),
    unsupportedAudioStreamType: state.unsupportedAudioStreamType || 0,
    hasUnsupportedVideo: Boolean(state.videoPid < 0 && state.unsupportedVideoStreamType > 0),
  };
}

function splitAnnexBNals(bytes) {
  const nals = [];
  const len = bytes.byteLength;
  let i = 0;
  let nalStart = -1;

  while (i < len) {
    let scLen = 0;
    if (i + 2 < len && bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      scLen = 3;
    } else if (i + 3 < len && bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
      scLen = 4;
    }
    if (scLen > 0) {
      if (nalStart >= 0 && i > nalStart) {
        let end = i;
        while (end > nalStart && bytes[end - 1] === 0) end--;
        if (end > nalStart) nals.push(bytes.subarray(nalStart, end));
      }
      i += scLen;
      nalStart = i;
      continue;
    }
    i++;
  }
  if (nalStart >= 0 && nalStart < len) {
    let end = len;
    while (end > nalStart && bytes[end - 1] === 0) end--;
    if (end > nalStart) nals.push(bytes.subarray(nalStart, end));
  }
  return nals;
}

function stripEmulationPrevention(bytes) {
  const out = new Uint8Array(bytes.byteLength);
  let j = 0;
  let zeros = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    if (zeros === 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out[j++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, j);
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.bitPos = 0;
  }
  readBits(n) {
    if (n <= 0 || n > 32) return 0;
    let val = 0;
    const totalBits = this.bytes.byteLength * 8;
    for (let i = 0; i < n; i++) {
      if (this.bitPos >= totalBits) return val >>> 0;
      const byteIdx = this.bitPos >> 3;
      const bitIdx = 7 - (this.bitPos & 7);
      val = ((val << 1) | ((this.bytes[byteIdx] >> bitIdx) & 1)) >>> 0;
      this.bitPos++;
    }
    return val >>> 0;
  }
  readUE() {
    let zeros = 0;
    const totalBits = this.bytes.byteLength * 8;
    while (this.bitPos < totalBits && this.readBits(1) === 0) {
      zeros++;
      if (zeros >= 31) return 0;
    }
    if (zeros === 0 || this.bitPos > totalBits) return 0;
    return (((1 << zeros) >>> 0) - 1 + this.readBits(zeros)) >>> 0;
  }
  readSE() {
    const ue = this.readUE();
    return (ue & 1) === 1 ? (ue + 1) >> 1 : -(ue >> 1);
  }
}

function parseSpsDimensions(spsNal) {
  try {
    const rbsp = stripEmulationPrevention(spsNal.subarray(1));
    const r = new BitReader(rbsp);
    const profileIdc = r.readBits(8);
    r.readBits(8); // constraint flags
    r.readBits(8); // level_idc
    r.readUE(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    let separateColourPlaneFlag = 0;
    const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
    if (highProfiles.has(profileIdc)) {
      chromaFormatIdc = r.readUE();
      if (chromaFormatIdc === 3) separateColourPlaneFlag = r.readBits(1);
      r.readUE(); // bit_depth_luma_minus8
      r.readUE(); // bit_depth_chroma_minus8
      r.readBits(1); // qpprime_y_zero_transform_bypass_flag
      const scalingMatrixPresent = r.readBits(1);
      if (scalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (!r.readBits(1)) continue;
          const sizeOfList = i < 6 ? 16 : 64;
          let lastScale = 8;
          let nextScale = 8;
          for (let j = 0; j < sizeOfList; j++) {
            if (nextScale !== 0) {
              const deltaScale = r.readSE();
              nextScale = (lastScale + deltaScale + 256) % 256;
            }
            lastScale = nextScale === 0 ? lastScale : nextScale;
          }
        }
      }
    }

    r.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = r.readUE();
    if (picOrderCntType === 0) {
      r.readUE();
    } else if (picOrderCntType === 1) {
      r.readBits(1);
      r.readSE();
      r.readSE();
      const numRefFrames = Math.min(r.readUE(), 255);
      for (let i = 0; i < numRefFrames; i++) r.readSE();
    }

    r.readUE(); // max_num_ref_frames
    r.readBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = r.readUE();
    const picHeightInMapUnitsMinus1 = r.readUE();
    const frameMbsOnlyFlag = r.readBits(1);
    if (!frameMbsOnlyFlag) r.readBits(1);
    r.readBits(1); // direct_8x8_inference_flag
    const frameCroppingFlag = r.readBits(1);

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (frameCroppingFlag) {
      cropLeft = r.readUE();
      cropRight = r.readUE();
      cropTop = r.readUE();
      cropBottom = r.readUE();
    }

    const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc;
    const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
    const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC;
    const cropUnitY = (chromaArrayType === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
    const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * cropUnitY;
    if (width > 0 && height > 0 && width <= 16384 && height <= 16384) {
      return { width, height };
    }
  } catch {
    // Fallback below
  }
  return { width: 1920, height: 1080 };
}

function buildFtypBox() {
  const p = new Uint8Array(24);
  p.set(ASCII_ENC.encode('isom'), 0);
  makeView(p).setUint32(4, 0x200, false);
  p.set(ASCII_ENC.encode('isom'), 8);
  p.set(ASCII_ENC.encode('iso6'), 12);
  p.set(ASCII_ENC.encode('mp41'), 16);
  p.set(ASCII_ENC.encode('avc1'), 20);
  return buildBox('ftyp', [p]);
}

function buildMvhdBox(timescale, nextTrackId) {
  const p = new Uint8Array(96);
  const v = makeView(p);
  v.setUint32(8, timescale >>> 0, false);
  v.setUint32(12, 0, false); // duration
  v.setUint32(16, 0x00010000, false); // rate 1.0
  v.setUint16(20, 0x0100, false); // volume 1.0
  // Unity matrix at offset 32..67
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
  v.setUint32(16, 0, false); // duration
  if (isAudio) v.setUint16(32, 0x0100, false);
  // Unity matrix at offset 36..71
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
  v.setUint16(16, 0x55c4, false); // 'und'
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
  const urlBox = fullBox('url ', 0, 0x000001, new Uint8Array(0));
  const dref = fullBox('dref', 0, 0, [u32(1), urlBox]);
  return buildBox('dinf', [dref]);
}

function buildEmptyStbl(stsdBox) {
  return buildBox('stbl', [
    stsdBox,
    fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, new Uint8Array(8)),
    fullBox('stco', 0, 0, u32(0)),
  ]);
}

function buildTrexBox(trackId, defaultSampleFlags) {
  const p = new Uint8Array(20);
  const v = makeView(p);
  v.setUint32(0, trackId >>> 0, false);
  v.setUint32(4, 1, false); // default_sample_description_index
  v.setUint32(8, 0, false);
  v.setUint32(12, 0, false);
  v.setUint32(16, defaultSampleFlags >>> 0, false);
  return fullBox('trex', 0, 0, p);
}

function buildVideoInitSegment(sps, pps) {
  const { width, height } = parseSpsDimensions(sps);
  const avcc = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  if (sps.byteLength > 0xffff || pps.byteLength > 0xffff) {
    throw new Error('SPS/PPS excede o limite de 16 bits do container avcC.');
  }
  const av = makeView(avcc);
  avcc[0] = 1; // configurationVersion
  avcc[1] = sps[1] || 0x4d;
  avcc[2] = sps.byteLength > 2 ? sps[2] : 0x00;
  avcc[3] = sps[3] || 0x1f;
  avcc[4] = 0xff; // 4-byte NAL length
  avcc[5] = 0xe1; // 1 SPS
  av.setUint16(6, sps.byteLength, false);
  avcc.set(sps, 8);
  const ppsOff = 8 + sps.byteLength;
  avcc[ppsOff] = 1; // 1 PPS
  av.setUint16(ppsOff + 1, pps.byteLength, false);
  avcc.set(pps, ppsOff + 3);

  const avc1Hdr = new Uint8Array(78);
  const hv = makeView(avc1Hdr);
  hv.setUint16(6, 1, false); // data_reference_index
  hv.setUint16(24, width, false);
  hv.setUint16(26, height, false);
  hv.setUint32(28, 0x00480000, false); // 72 dpi
  hv.setUint32(32, 0x00480000, false);
  hv.setUint16(40, 1, false); // frame_count
  hv.setUint16(74, 0x0018, false); // depth 24
  hv.setInt16(76, -1, false); // pre_defined
  const avc1 = buildBox('avc1', [avc1Hdr, buildBox('avcC', [avcc])]);
  const stsd = fullBox('stsd', 0, 0, [u32(1), avc1]);

  const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
  const minf = buildBox('minf', [vmhd, buildDinfBox(), buildEmptyStbl(stsd)]);
  const mdia = buildBox('mdia', [buildMdhdBox(VIDEO_TIMESCALE), buildHdlrBox('vide', 'Video'), minf]);
  const trak = buildBox('trak', [buildTkhdBox(1, width, height, false), mdia]);
  const mvex = buildBox('mvex', [buildTrexBox(1, 0x01010000)]);
  const moov = buildBox('moov', [buildMvhdBox(VIDEO_TIMESCALE, 2), trak, mvex]);
  return concatBytes([buildFtypBox(), moov]);
}

function buildAudioInitSegment(audioConfig) {
  const { profile, freqIdx, channelConfig, sampleRate } = audioConfig;
  const asc0 = ((profile & 0x1f) << 3) | ((freqIdx >> 1) & 0x07);
  const asc1 = ((freqIdx & 0x01) << 7) | ((channelConfig & 0x0f) << 3);

  const esdsPayload = new Uint8Array([
    0x03, 25, 0x00, 0x01, 0x00, // ES_Descriptor
    0x04, 17, 0x40, 0x15, 0x00, 0x00, 0x00, // DecoderConfigDescriptor (AAC-LC, audio)
    0x00, 0x01, 0xf4, 0x00, // maxBitrate ~128kbps
    0x00, 0x01, 0xf4, 0x00, // avgBitrate ~128kbps
    0x05, 2, asc0, asc1, // DecoderSpecificInfo (AudioSpecificConfig)
    0x06, 1, 0x02, // SLConfigDescriptor
  ]);

  const mp4aHdr = new Uint8Array(28);
  const mv = makeView(mp4aHdr);
  mv.setUint16(6, 1, false); // data_reference_index
  mv.setUint16(16, channelConfig || 2, false);
  mv.setUint16(18, 16, false); // sampleSize
  const sr16 = Math.min(0xffff, Math.max(0, Math.round(sampleRate || 48000)));
  mv.setUint32(24, (sr16 << 16) >>> 0, false);

  const mp4a = buildBox('mp4a', [mp4aHdr, fullBox('esds', 0, 0, esdsPayload)]);
  const stsd = fullBox('stsd', 0, 0, [u32(1), mp4a]);
  const smhd = fullBox('smhd', 0, 0, new Uint8Array(4));
  const minf = buildBox('minf', [smhd, buildDinfBox(), buildEmptyStbl(stsd)]);
  const mdia = buildBox('mdia', [buildMdhdBox(sampleRate), buildHdlrBox('soun', 'Audio'), minf]);
  const trak = buildBox('trak', [buildTkhdBox(2, 0, 0, true), mdia]);
  const mvex = buildBox('mvex', [buildTrexBox(2, 0x02000000)]);
  const moov = buildBox('moov', [buildMvhdBox(sampleRate, 3), trak, mvex]);
  return concatBytes([buildFtypBox(), moov]);
}

function buildVideoFragment(samples, baseDts, seqNum) {
  const mdatPayloadParts = samples.map((s) => s.avccData);
  const mdat = buildBox('mdat', mdatPayloadParts);

  const mfhd = fullBox('mfhd', 0, 0, u32(seqNum));
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(1)); // default-base-is-moof
  const tfdtPayload = new Uint8Array(8);
  makeView(tfdtPayload).setBigUint64(0, baseDts >= 0n ? baseDts : 0n, false);
  const tfdt = fullBox('tfdt', 1, 0, tfdtPayload);

  // trun v1: data_offset(4) + count(4) + per-sample(duration, size, flags, signed cts)
  const trunPayload = new Uint8Array(8 + samples.length * 16);
  const tv = makeView(trunPayload);
  tv.setUint32(0, samples.length >>> 0, false);
  let off = 8;
  for (const s of samples) {
    tv.setUint32(off, s.duration >>> 0, false);
    tv.setUint32(off + 4, s.avccData.byteLength >>> 0, false);
    tv.setUint32(off + 8, s.isKeyframe ? 0x02000000 : 0x01010000, false);
    const ctsClamped = Math.max(-0x80000000, Math.min(0x7fffffff, Math.trunc(Number(s.cts) || 0)));
    tv.setInt32(off + 12, ctsClamped, false);
    off += 16;
  }
  // Measure moof size with placeholder data_offset=0, then write exact offset = moof.byteLength + 8
  const dummyTrun = fullBox('trun', 1, 0x000f01, trunPayload);
  const dummyMoof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, dummyTrun])]);
  tv.setInt32(4, dummyMoof.byteLength + 8, false);
  const trun = fullBox('trun', 1, 0x000f01, trunPayload);
  const moof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, trun])]);
  return concatBytes([moof, mdat]);
}

function buildAudioFragment(frames, baseDecodeTick, seqNum) {
  const mdat = buildBox('mdat', frames.map((f) => f.payload));
  const mfhd = fullBox('mfhd', 0, 0, u32(seqNum));
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(2));
  const tfdtPayload = new Uint8Array(8);
  makeView(tfdtPayload).setBigUint64(0, baseDecodeTick >= 0n ? baseDecodeTick : 0n, false);
  const tfdt = fullBox('tfdt', 1, 0, tfdtPayload);

  // trun v0: data_offset + sample_duration + sample_size
  const trunPayload = new Uint8Array(8 + frames.length * 8);
  const tv = makeView(trunPayload);
  tv.setUint32(0, frames.length >>> 0, false);
  let off = 8;
  for (const f of frames) {
    tv.setUint32(off, 1024, false);
    tv.setUint32(off + 4, f.payload.byteLength >>> 0, false);
    off += 8;
  }
  const dummyTrun = fullBox('trun', 0, 0x000301, trunPayload);
  const dummyMoof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, dummyTrun])]);
  tv.setInt32(4, dummyMoof.byteLength + 8, false);
  const trun = fullBox('trun', 0, 0x000301, trunPayload);
  const moof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, trun])]);
  return concatBytes([moof, mdat]);
}

function skipId3AndExtractPts(bytes) {
  let off = 0;
  let id3Pts = null;
  while (off + 10 <= bytes.byteLength && bytes[off] === 0x49 && bytes[off + 1] === 0x44 && bytes[off + 2] === 0x33) {
    const id3MajorVer = bytes[off + 3];
    const id3Flags = bytes[off + 5];
    const tagSize =
      ((bytes[off + 6] & 0x7f) << 21) |
      ((bytes[off + 7] & 0x7f) << 14) |
      ((bytes[off + 8] & 0x7f) << 7) |
      (bytes[off + 9] & 0x7f);
    const footerBytes = (id3Flags & 0x10) !== 0 ? 10 : 0;
    const tagEnd = Math.min(bytes.byteLength, off + 10 + tagSize);
    let fp = off + 10;
    // Skip ID3v2 Extended Header if flag bit 0x40 is set
    if ((id3Flags & 0x40) !== 0 && fp + 4 <= tagEnd) {
      const extHdrSize =
        id3MajorVer >= 4
          ? ((bytes[fp] & 0x7f) << 21) |
            ((bytes[fp + 1] & 0x7f) << 14) |
            ((bytes[fp + 2] & 0x7f) << 7) |
            (bytes[fp + 3] & 0x7f)
          : makeView(bytes).getUint32(fp, false) + 4;
      if (extHdrSize >= 4 && fp + extHdrSize <= tagEnd) {
        fp += extHdrSize;
      }
    }
    while (fp + 10 <= tagEnd) {
      const frameId = String.fromCharCode(bytes[fp], bytes[fp + 1], bytes[fp + 2], bytes[fp + 3]);
      if (bytes[fp] === 0) break;
      const frameSize =
        id3MajorVer >= 4
          ? ((bytes[fp + 4] & 0x7f) << 21) |
            ((bytes[fp + 5] & 0x7f) << 14) |
            ((bytes[fp + 6] & 0x7f) << 7) |
            (bytes[fp + 7] & 0x7f)
          : makeView(bytes).getUint32(fp + 4, false);
      if (!frameSize || fp + 10 + frameSize > tagEnd) break;
      if (frameId === 'PRIV') {
        const body = bytes.subarray(fp + 10, fp + 10 + frameSize);
        const nul = body.indexOf(0);
        if (nul === 44 && nul + 9 <= body.byteLength) {
          let owner = '';
          for (let k = 0; k < nul; k++) owner += String.fromCharCode(body[k]);
          if (owner === 'com.apple.streaming.transportStreamTimestamp') {
            id3Pts = makeView(body).getBigUint64(nul + 1, false) & 0x1ffffffffn;
          }
        }
      }
      fp += 10 + frameSize;
    }
    off = Math.min(bytes.byteLength, tagEnd + footerBytes);
  }
  return { offset: off, pts: id3Pts };
}

function parseAdtsFrames(bytes, startOffset = 0) {
  const frames = [];
  let config = null;
  let remainder = null;
  let pos = startOffset;

  while (pos + 7 <= bytes.byteLength) {
    if (bytes[pos] !== 0xff || (bytes[pos + 1] & 0xf6) !== 0xf0) {
      pos++;
      continue;
    }
    const protectionAbsent = bytes[pos + 1] & 0x01;
    const headerLen = protectionAbsent ? 7 : 9;
    const profile = ((bytes[pos + 2] >> 6) & 0x03) + 1;
    const freqIdx = (bytes[pos + 2] >> 2) & 0x0f;
    const channelConfig = ((bytes[pos + 2] & 0x01) << 2) | ((bytes[pos + 3] >> 6) & 0x03);
    const frameLength =
      ((bytes[pos + 3] & 0x03) << 11) |
      (bytes[pos + 4] << 3) |
      ((bytes[pos + 5] >> 5) & 0x07);
    const sampleRate = ADTS_SAMPLE_RATES[freqIdx];
    if (frameLength <= headerLen || !sampleRate) {
      pos++;
      continue;
    }
    if (pos + frameLength > bytes.byteLength) {
      if (frameLength <= 8192) {
        remainder = bytes.slice(pos);
        break;
      }
      if (frames.length === 0) {
        pos++;
        continue;
      }
      break;
    }
    if (!config) {
      config = { profile, freqIdx, channelConfig: channelConfig || 2, sampleRate };
    }
    frames.push({
      payload: bytes.subarray(pos + headerLen, pos + frameLength),
    });
    pos += frameLength;
  }

  if (!remainder && pos < bytes.byteLength && bytes[pos] === 0xff) {
    if (pos + 1 === bytes.byteLength || (bytes[pos + 1] & 0xf6) === 0xf0) {
      remainder = bytes.slice(pos);
    }
  }

  return { frames, config, remainder };
}

function buildAvccBuffer(nals) {
  let total = 0;
  for (const n of nals) total += 4 + n.byteLength;
  const out = new Uint8Array(total);
  const v = makeView(out);
  let off = 0;
  for (const n of nals) {
    v.setUint32(off, n.byteLength >>> 0, false);
    out.set(n, off + 4);
    off += 4 + n.byteLength;
  }
  return out;
}

export function createTsToFmp4Transmuxer() {
  const videoTsState = { pmtPid: -1, videoPid: -1, audioPid: -1, unsupportedAudioStreamType: 0, unsupportedVideoStreamType: 0 };
  const audioTsState = { pmtPid: -1, videoPid: -1, audioPid: -1, unsupportedAudioStreamType: 0, unsupportedVideoStreamType: 0 };
  let videoDiscontinuityOffset90k = 0n;
  let audioDiscontinuityOffset90k = 0n;
  let videoDiscontinuityPending = false;
  let audioDiscontinuityPending = false;
  let sps = null;
  let pps = null;
  let lastSpsPpsKey = '';
  let audioConfig = null;
  let videoInitSent = false;
  let audioInitSent = false;
  let videoAudioAdtsCarry = null;
  let separateAudioAdtsCarry = null;
  let videoSeq = 1;
  let audioSeq = 1;
  let lastVideoDts = null;
  let lastRawAudioPts90k = null;
  let lastAudioPts90k = null;
  let nextAudioSampleTick = null;
  let defaultVideoDur = 3000; // 30fps at 90kHz

  function toHexKey(a, b) {
    let out = '';
    for (let i = 0; i < a.byteLength; i++) out += a[i].toString(16).padStart(2, '0');
    out += ':';
    for (let i = 0; i < b.byteLength; i++) out += b[i].toString(16).padStart(2, '0');
    return out;
  }

  function unwrapTs(raw, prev, siblingRef = null) {
    if (raw === null || raw === undefined) return prev;
    let t = BigInt(raw);
    const ref = prev !== null ? prev : siblingRef;
    if (ref !== null && ref !== undefined) {
      while (t - ref < -HALF_PTS_WRAP) t += PTS_WRAP;
      while (t - ref > HALF_PTS_WRAP) t -= PTS_WRAP;
    }
    return t;
  }

  function processVideoPesList(videoPes) {
    let videoInit = null;
    const rawSamples = [];

    for (const pes of videoPes) {
      const nals = splitAnnexBNals(pes.payload);
      if (nals.length === 0) continue;

      const accessUnits = [];
      let curAu = [];
      for (const nal of nals) {
        const nalType = nal[0] & 0x1f;
        if (nalType === 7) {
          sps = nal.slice();
          continue;
        }
        if (nalType === 8) {
          pps = nal.slice();
          continue;
        }
        if (nalType === 9) {
          if (curAu.length > 0) {
            accessUnits.push(curAu);
            curAu = [];
          }
          continue;
        }
        if (nalType === 1 || nalType === 5 || nalType === 6) {
          curAu.push(nal);
        }
      }
      if (curAu.length > 0) accessUnits.push(curAu);
      if (accessUnits.length === 0) continue;

      const rawDts = pes.dts ?? pes.pts;
      const rawPts = pes.pts ?? pes.dts;
      let dtsBase;
      let ptsBase;
      if (videoDiscontinuityPending && rawDts !== null) {
        videoDiscontinuityPending = false;
        const targetStart = lastVideoDts !== null ? lastVideoDts + BigInt(defaultVideoDur) : rawDts;
        videoDiscontinuityOffset90k = targetStart - rawDts;
        dtsBase = targetStart;
        const unwrappedRawPts = rawPts !== null ? unwrapTs(rawPts, rawDts) : rawDts;
        ptsBase = unwrappedRawPts + videoDiscontinuityOffset90k;
      } else if (rawDts === null && lastVideoDts !== null) {
        dtsBase = lastVideoDts + BigInt(defaultVideoDur);
        ptsBase = rawPts !== null ? unwrapTs(rawPts + videoDiscontinuityOffset90k, dtsBase) : dtsBase;
      } else {
        const shiftedDts = rawDts !== null ? rawDts + videoDiscontinuityOffset90k : null;
        const shiftedPts = rawPts !== null ? rawPts + videoDiscontinuityOffset90k : null;
        dtsBase = unwrapTs(shiftedDts, lastVideoDts, lastAudioPts90k);
        ptsBase = unwrapTs(shiftedPts, dtsBase);
      }
      if (dtsBase === null) continue;

      for (let i = 0; i < accessUnits.length; i++) {
        const au = accessUnits[i];
        const hasVcl = au.some((n) => {
          const t = n[0] & 0x1f;
          return t === 1 || t === 5;
        });
        if (!hasVcl) continue;
        const isKeyframe = au.some((n) => (n[0] & 0x1f) === 5);
        const offsetTicks = BigInt(i * defaultVideoDur);
        const dts = dtsBase + offsetTicks;
        const pts = (ptsBase ?? dtsBase) + offsetTicks;
        lastVideoDts = dts;
        rawSamples.push({
          dts,
          pts,
          cts: Number(pts - dts),
          isKeyframe,
          avccData: buildAvccBuffer(au),
        });
      }
    }

    if (rawSamples.length === 0) return { videoInit: null, videoFragment: null };
    if (sps && pps) {
      const curKey = toHexKey(sps, pps);
      if (!videoInitSent || curKey !== lastSpsPpsKey) {
        videoInit = buildVideoInitSegment(sps, pps);
        videoInitSent = true;
        lastSpsPpsKey = curKey;
      }
    }
    if (!videoInitSent) return { videoInit: null, videoFragment: null };

    for (let i = 0; i < rawSamples.length - 1; i++) {
      const diff = Number(rawSamples[i + 1].dts - rawSamples[i].dts);
      if (diff > 0 && diff <= VIDEO_TIMESCALE * 10) {
        rawSamples[i].duration = diff;
        defaultVideoDur = diff;
      } else {
        rawSamples[i].duration = defaultVideoDur;
      }
    }
    rawSamples[rawSamples.length - 1].duration = defaultVideoDur;

    const videoFragment = buildVideoFragment(rawSamples, rawSamples[0].dts, videoSeq++);
    return { videoInit, videoFragment };
  }

  function processAudioChunks(audioChunks, carryKey = 'video') {
    let audioInit = null;
    const allFrames = [];
    let firstRawPts90k = null;
    let carry = carryKey === 'audio' ? separateAudioAdtsCarry : videoAudioAdtsCarry;

    for (const chunk of audioChunks) {
      const prevSampleRate = audioConfig ? audioConfig.sampleRate : 0;
      const rawSlice = (chunk.offset || 0) > 0 ? chunk.payload.subarray(chunk.offset) : chunk.payload;
      let parseInput = rawSlice;
      if (carry && carry.byteLength > 0 && carry.byteLength <= 8192) {
        parseInput = concatBytes([carry, rawSlice]);
      }
      const { frames, config, remainder } = parseAdtsFrames(parseInput, 0);
      carry = remainder && remainder.byteLength <= 8192 ? remainder : null;
      if (config && (!audioConfig || audioDiscontinuityPending)) {
        const changed =
          !audioConfig ||
          audioConfig.sampleRate !== config.sampleRate ||
          audioConfig.channelConfig !== config.channelConfig ||
          audioConfig.profile !== config.profile;
        if (prevSampleRate > 0 && config.sampleRate > 0 && prevSampleRate !== config.sampleRate && nextAudioSampleTick !== null) {
          nextAudioSampleTick = (nextAudioSampleTick * BigInt(config.sampleRate)) / BigInt(prevSampleRate);
        }
        audioConfig = config;
        if (changed && audioInitSent) {
          audioInit = buildAudioInitSegment(audioConfig);
        }
      }
      if (frames.length === 0) continue;
      if (firstRawPts90k === null && chunk.pts !== null && chunk.pts !== undefined) {
        firstRawPts90k = BigInt(chunk.pts);
      }
      for (const f of frames) allFrames.push(f);
    }
    if (carryKey === 'audio') separateAudioAdtsCarry = carry;
    else videoAudioAdtsCarry = carry;

    if (allFrames.length === 0 || !audioConfig) {
      return { audioInit: null, audioFragment: null };
    }
    if (!audioInitSent) {
      audioInit = buildAudioInitSegment(audioConfig);
      audioInitSent = true;
    }

    const sr = BigInt(audioConfig.sampleRate);
    let baseTick;
    if (audioDiscontinuityPending && nextAudioSampleTick !== null) {
      audioDiscontinuityPending = false;
      baseTick = nextAudioSampleTick;
      if (firstRawPts90k !== null) {
        const targetPts90k = (nextAudioSampleTick * 90000n) / sr;
        audioDiscontinuityOffset90k = targetPts90k - firstRawPts90k;
        lastRawAudioPts90k = firstRawPts90k;
        lastAudioPts90k = targetPts90k;
      }
    } else {
      if (audioDiscontinuityPending && nextAudioSampleTick === null) {
        audioDiscontinuityPending = false;
      }
      if (firstRawPts90k !== null) {
        const unwrappedRaw = unwrapTs(firstRawPts90k, lastRawAudioPts90k);
        lastRawAudioPts90k = unwrappedRaw;
        const shiftedPts90k = unwrapTs(unwrappedRaw + audioDiscontinuityOffset90k, lastAudioPts90k, lastVideoDts);
        lastAudioPts90k = shiftedPts90k;
        const ptsTick = (shiftedPts90k * sr) / 90000n;
        const driftLimit = sr / 4n; // 250ms
        if (nextAudioSampleTick === null || ptsTick - nextAudioSampleTick > driftLimit || nextAudioSampleTick - ptsTick > driftLimit) {
          baseTick = ptsTick;
        } else {
          baseTick = nextAudioSampleTick;
        }
      } else if (nextAudioSampleTick !== null) {
        baseTick = nextAudioSampleTick;
      } else {
        baseTick = 0n;
      }
    }

    nextAudioSampleTick = baseTick + BigInt(allFrames.length * 1024);
    const audioFragment = buildAudioFragment(allFrames, baseTick, audioSeq++);
    return { audioInit, audioFragment };
  }

  return {
    notifyDiscontinuity() {
      videoDiscontinuityPending = true;
      audioDiscontinuityPending = true;
      videoTsState.pmtPid = -1;
      videoTsState.videoPid = -1;
      videoTsState.audioPid = -1;
      videoTsState.unsupportedVideoStreamType = 0;
      videoTsState.unsupportedAudioStreamType = 0;
      audioTsState.pmtPid = -1;
      audioTsState.videoPid = -1;
      audioTsState.audioPid = -1;
      audioTsState.unsupportedVideoStreamType = 0;
      audioTsState.unsupportedAudioStreamType = 0;
      videoAudioAdtsCarry = null;
      separateAudioAdtsCarry = null;
    },
    transmuxVideoTs(buf, opts = {}) {
      const bytes = toU8(buf);
      if (detectSegmentContainer(bytes) !== 'mpegts') {
        return { unsupported: true, videoInit: null, audioInit: null, videoFragment: null, audioFragment: null };
      }
      const { videoPes, audioPes, hasUnsupportedAudio, hasUnsupportedVideo } = demuxMpegTs(bytes, videoTsState);
      if (hasUnsupportedVideo) {
        return {
          unsupported: true,
          reason: 'unsupported-video-codec',
          videoInit: null,
          audioInit: null,
          videoFragment: null,
          audioFragment: null,
        };
      }
      if (hasUnsupportedAudio && !opts?.ignoreEmbeddedAudio) {
        return {
          unsupported: true,
          reason: 'unsupported-audio-codec',
          videoInit: null,
          audioInit: null,
          videoFragment: null,
          audioFragment: null,
        };
      }
      if (videoPes.length === 0 && audioPes.length === 0) {
        return { unsupported: true, videoInit: null, audioInit: null, videoFragment: null, audioFragment: null };
      }
      const vRes = processVideoPesList(videoPes);
      const aRes = !opts?.ignoreEmbeddedAudio && audioPes.length > 0
        ? processAudioChunks(audioPes.map((p) => ({ payload: p.payload, pts: p.pts, offset: 0 })), 'video')
        : { audioInit: null, audioFragment: null };
      if (!vRes.videoFragment && !aRes.audioFragment && !sps) {
        return { unsupported: true, videoInit: null, audioInit: null, videoFragment: null, audioFragment: null };
      }
      return {
        unsupported: false,
        videoInit: vRes.videoInit,
        audioInit: aRes.audioInit,
        videoFragment: vRes.videoFragment,
        audioFragment: aRes.audioFragment,
      };
    },
    transmuxAudioSegment(buf) {
      const bytes = toU8(buf);
      const kind = detectSegmentContainer(bytes);
      if (kind === 'mpegts') {
        const { audioPes } = demuxMpegTs(bytes, audioTsState);
        if (audioPes.length === 0) {
          return { unsupported: true, audioInit: null, audioFragment: null };
        }
        const aRes = processAudioChunks(audioPes.map((p) => ({ payload: p.payload, pts: p.pts, offset: 0 })), 'audio');
        return { unsupported: !aRes.audioFragment, ...aRes };
      }
      if (kind === 'adts') {
        const { offset, pts } = skipId3AndExtractPts(bytes);
        const aRes = processAudioChunks([{ payload: bytes, pts, offset }], 'audio');
        return { unsupported: !aRes.audioFragment, ...aRes };
      }
      return { unsupported: true, audioInit: null, audioFragment: null };
    },
  };
}
