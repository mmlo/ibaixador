const ASCII_ENC = new TextEncoder();
const INIT_HEADER_RESERVE_BYTES = 4096;

function writeBoxType(buf, offset, str) {
  for (let i = 0; i < 4; i++) {
    buf[offset + i] = i < str.length ? (str.charCodeAt(i) & 0xff) : 0x20;
  }
}

function buildFreeBox(totalSize) {
  if (!Number.isFinite(totalSize) || totalSize < 8) {
    throw new Error(`Tamanho inválido para box free: ${totalSize}`);
  }
  const out = new Uint8Array(totalSize);
  makeView(out).setUint32(0, totalSize >>> 0, false);
  out.set(ASCII_ENC.encode('free'), 4);
  return out;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function stripEmulationPreventionBytes(bytes) {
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

class SpsBitReader {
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
    if (zeros === 0 || this.bitPos >= totalBits) return 0;
    return (((1 << zeros) >>> 0) - 1 + this.readBits(zeros)) >>> 0;
  }
  readSE() {
    const ue = this.readUE();
    return (ue & 1) === 1 ? (ue + 1) >> 1 : -(ue >> 1);
  }
}

function parseAvcSpsDimensions(spsNal) {
  try {
    if (!spsNal || spsNal.byteLength < 4) return null;
    const rbsp = stripEmulationPreventionBytes(spsNal.subarray(1));
    const r = new SpsBitReader(rbsp);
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
    // ignore malformed SPS
  }
  return null;
}

function buildAvc1SampleEntry(sps, pps, width, height, naluLengthSize = 4) {
  if (sps.byteLength > 0xffff || pps.byteLength > 0xffff) {
    throw new Error('SPS/PPS excede limite de 16 bits do container avcC.');
  }
  const lenSizeMinusOne = Math.max(0, Math.min(3, (naluLengthSize || 4) - 1));
  const avcCPayload = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  avcCPayload[0] = 1; // configurationVersion
  avcCPayload[1] = sps.byteLength > 1 ? sps[1] : 0x64;
  avcCPayload[2] = sps.byteLength > 2 ? sps[2] : 0x00;
  avcCPayload[3] = sps.byteLength > 3 ? sps[3] : 0x1f;
  avcCPayload[4] = 0xfc | lenSizeMinusOne;
  avcCPayload[5] = 0xe1; // 1 SPS
  avcCPayload[6] = (sps.byteLength >>> 8) & 0xff;
  avcCPayload[7] = sps.byteLength & 0xff;
  avcCPayload.set(sps, 8);
  const ppsOff = 8 + sps.byteLength;
  avcCPayload[ppsOff] = 1; // 1 PPS
  avcCPayload[ppsOff + 1] = (pps.byteLength >>> 8) & 0xff;
  avcCPayload[ppsOff + 2] = pps.byteLength & 0xff;
  avcCPayload.set(pps, ppsOff + 3);
  const avcCBox = buildBox('avcC', [avcCPayload]);

  const header = new Uint8Array(78);
  const hv = makeView(header);
  hv.setUint16(6, 1, false); // data_reference_index
  hv.setUint16(24, (width || 0) & 0xffff, false);
  hv.setUint16(26, (height || 0) & 0xffff, false);
  hv.setUint32(28, 0x00480000, false); // horizresolution 72 dpi
  hv.setUint32(32, 0x00480000, false); // vertresolution 72 dpi
  hv.setUint16(40, 1, false); // frame_count
  hv.setUint16(74, 0x0018, false); // depth
  hv.setUint16(76, 0xffff, false); // pre_defined = -1
  return buildBox('avc1', [header, avcCBox]);
}

function extractPrimarySampleEntryInfo(trakBytes) {
  if (!trakBytes || trakBytes.byteLength < 16) return null;
  const src = toUint8Array(trakBytes);
  const [trakBox] = parseBoxes(src);
  if (!trakBox) return null;
  const mdia = findBox(parseBoxes(src, trakBox.payloadStart, trakBox.end), 'mdia');
  if (!mdia) return null;
  const minf = findBox(parseBoxes(src, mdia.payloadStart, mdia.end), 'minf');
  if (!minf) return null;
  const stbl = findBox(parseBoxes(src, minf.payloadStart, minf.end), 'stbl');
  if (!stbl) return null;
  const stsd = findBox(parseBoxes(src, stbl.payloadStart, stbl.end), 'stsd');
  if (!stsd || stsd.payloadStart + 8 > stsd.end) return null;

  const view = makeView(src);
  const entryCount = view.getUint32(stsd.payloadStart + 4, false);
  if (entryCount < 1) return null;
  const entries = parseBoxes(src, stsd.payloadStart + 8, stsd.end);
  if (entries.length === 0) return null;
  const entry = entries[0];
  const entryBytes = src.slice(entry.start, entry.end);
  const width = entry.payloadStart + 28 <= entry.end ? view.getUint16(entry.payloadStart + 24, false) : 0;
  const height = entry.payloadStart + 28 <= entry.end ? view.getUint16(entry.payloadStart + 26, false) : 0;

  let isAvc = false;
  let naluLengthSize = 4;
  let key = `raw:${bytesToHex(entryBytes)}`;

  if ((entry.type === 'avc1' || entry.type === 'avc3') && entry.payloadStart + 78 < entry.end) {
    const childBoxes = parseBoxes(src, entry.payloadStart + 78, entry.end);
    const avcC = findBox(childBoxes, 'avcC');
    if (avcC && avcC.payloadStart + 7 <= avcC.end) {
      isAvc = true;
      naluLengthSize = (src[avcC.payloadStart + 4] & 0x03) + 1;
      let p = avcC.payloadStart + 5;
      const numSps = src[p++] & 0x1f;
      let sps = null;
      for (let i = 0; i < numSps && p + 2 <= avcC.end; i++) {
        const spsLen = view.getUint16(p, false);
        p += 2;
        if (p + spsLen > avcC.end) break;
        if (i === 0 && spsLen > 0) sps = src.subarray(p, p + spsLen);
        p += spsLen;
      }
      let pps = null;
      if (p < avcC.end) {
        const numPps = src[p++];
        for (let i = 0; i < numPps && p + 2 <= avcC.end; i++) {
          const ppsLen = view.getUint16(p, false);
          p += 2;
          if (p + ppsLen > avcC.end) break;
          if (i === 0 && ppsLen > 0) pps = src.subarray(p, p + ppsLen);
          p += ppsLen;
        }
      }
      if (sps && pps) {
        key = `avc:${bytesToHex(sps)}:${bytesToHex(pps)}`;
      }
    }
  }

  return { key, entryBytes, width, height, naluLengthSize, isAvc };
}

function scanInBandAvcSpsPps(moofBytes, mdatBytes, options = {}) {
  const { videoTrackId = null, defaultSampleSize = 0, naluLengthSize = 4 } = options;
  const results = [];
  if (!moofBytes || !mdatBytes || naluLengthSize < 1 || naluLengthSize > 4) return results;
  const moof = toUint8Array(moofBytes);
  const mdat = toUint8Array(mdatBytes);
  const [moofBox] = parseBoxes(moof);
  const [mdatBox] = parseBoxes(mdat);
  if (!moofBox || !mdatBox) return results;

  const moofView = makeView(moof);
  const moofChildren = parseBoxes(moof, moofBox.payloadStart, moofBox.end);
  const trafs = findAllBoxes(moofChildren, 'traf');
  let targetTraf = null;
  let targetTrafChildren = null;
  let targetTfhd = null;

  for (const traf of trafs) {
    const tc = parseBoxes(moof, traf.payloadStart, traf.end);
    const tfhd = findBox(tc, 'tfhd');
    if (!tfhd || tfhd.payloadStart + 8 > tfhd.end) continue;
    const tid = moofView.getUint32(tfhd.payloadStart + 4, false);
    if (videoTrackId === null || tid === videoTrackId) {
      targetTraf = traf;
      targetTrafChildren = tc;
      targetTfhd = tfhd;
      break;
    }
  }
  if (!targetTraf || !targetTfhd) return results;

  const tfFlags =
    (moof[targetTfhd.payloadStart + 1] << 16) |
    (moof[targetTfhd.payloadStart + 2] << 8) |
    moof[targetTfhd.payloadStart + 3];
  let tfCur = targetTfhd.payloadStart + 8;
  if ((tfFlags & 0x000001) !== 0) tfCur += 8;
  if ((tfFlags & 0x000002) !== 0) tfCur += 4;
  if ((tfFlags & 0x000008) !== 0) tfCur += 4;
  let tfhdDefaultSize = Number(defaultSampleSize) || 0;
  if ((tfFlags & 0x000010) !== 0 && tfCur + 4 <= targetTfhd.end) {
    tfhdDefaultSize = moofView.getUint32(tfCur, false);
  }

  const truns = findAllBoxes(targetTrafChildren, 'trun');
  let globalSampleIdx = 0;
  let mdatPos = mdatBox.payloadStart;

  for (const trun of truns) {
    if (trun.payloadStart + 8 > trun.end) continue;
    const trunFlags =
      (moof[trun.payloadStart + 1] << 16) |
      (moof[trun.payloadStart + 2] << 8) |
      moof[trun.payloadStart + 3];
    const sampleCount = moofView.getUint32(trun.payloadStart + 4, false);
    let cur = trun.payloadStart + 8;

    if ((trunFlags & 0x000001) !== 0) {
      if (cur + 4 > trun.end) continue;
      const dataOffset = moofView.getInt32(cur, false);
      cur += 4;
      const candidatePos = dataOffset - moof.byteLength;
      if (candidatePos >= mdatBox.payloadStart && candidatePos < mdatBox.end) {
        mdatPos = candidatePos;
      } else {
        return results;
      }
    }
    if ((trunFlags & 0x000004) !== 0) cur += 4;

    const hasDur = (trunFlags & 0x000100) !== 0;
    const hasSize = (trunFlags & 0x000200) !== 0;
    const hasFlags = (trunFlags & 0x000400) !== 0;
    const hasCto = (trunFlags & 0x000800) !== 0;
    const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
    const sizeOffsetInEntry = hasDur ? 4 : 0;
    const maxSamples = stride > 0
      ? Math.min(sampleCount, Math.floor((trun.end - cur) / stride), 1_000_000)
      : Math.min(sampleCount, 1_000_000);

    for (let i = 0; i < maxSamples; i++) {
      const entryPos = cur + i * stride;
      if (stride > 0 && entryPos + stride > trun.end) break;
      const sampleSize = hasSize ? moofView.getUint32(entryPos + sizeOffsetInEntry, false) : tfhdDefaultSize;
      if (sampleSize <= 0 || mdatPos + sampleSize > mdatBox.end) break;

      const sampleEnd = mdatPos + sampleSize;
      let p = mdatPos;
      let sampleSps = null;
      let samplePps = null;
      while (p + naluLengthSize < sampleEnd) {
        let nalLen = 0;
        for (let b = 0; b < naluLengthSize; b++) {
          nalLen = (nalLen * 256) + mdat[p + b];
        }
        p += naluLengthSize;
        if (nalLen <= 0 || p + nalLen > sampleEnd) break;
        const nalType = mdat[p] & 0x1f;
        if (nalType === 7 && !sampleSps) {
          sampleSps = mdat.slice(p, p + nalLen);
        } else if (nalType === 8 && !samplePps) {
          samplePps = mdat.slice(p, p + nalLen);
        }
        p += nalLen;
      }
      if (sampleSps && samplePps) {
        results.push({ sps: sampleSps, pps: samplePps, sampleIndex: globalSampleIdx });
      }
      mdatPos = sampleEnd;
      globalSampleIdx++;
    }
  }

  return results;
}

function readBoxType(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function makeView(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

export function concatBytes(arrays) {
  let total = 0;
  for (const arr of arrays) total += arr.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }
  return out;
}

export function parseBoxes(bytesInput, start = 0, end = null) {
  const bytes = toUint8Array(bytesInput);
  const limit = end === null ? bytes.byteLength : Math.min(end, bytes.byteLength);
  const view = makeView(bytes);
  const boxes = [];
  let pos = start;

  while (pos + 8 <= limit) {
    let size = view.getUint32(pos, false);
    const type = readBoxType(bytes, pos + 4);
    let headerSize = 8;

    if (size === 1) {
      if (pos + 16 > limit) break;
      const bigSize = view.getBigUint64(pos + 8, false);
      size = Number(bigSize);
      headerSize = 16;
    } else if (size === 0) {
      size = limit - pos;
    }

    if (!Number.isFinite(size) || size < headerSize || pos + size > limit) {
      break;
    }

    boxes.push({
      type,
      start: pos,
      end: pos + size,
      headerSize,
      payloadStart: pos + headerSize,
      size,
    });
    pos += size;
  }

  return boxes;
}

export function findBox(boxes, type) {
  return boxes.find((b) => b.type === type) || null;
}

export function findAllBoxes(boxes, type) {
  return boxes.filter((b) => b.type === type);
}

export function buildBox(type, payloads) {
  const parts = (Array.isArray(payloads) ? payloads : [payloads]).map(toUint8Array);
  let payloadSize = 0;
  for (const p of parts) payloadSize += p.byteLength;
  const totalSize = 8 + payloadSize;
  if (totalSize > 0xffffffff) {
    throw new Error(`Box MP4 '${type}' excede limite de 32 bits (${totalSize} bytes).`);
  }
  const out = new Uint8Array(totalSize);
  const view = makeView(out);
  view.setUint32(0, totalSize, false);
  const typeBytes = ASCII_ENC.encode(type.slice(0, 4).padEnd(4, ' '));
  out.set(typeBytes, 4);
  let offset = 8;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function buildDefaultFtyp() {
  const payload = new Uint8Array(24);
  const view = makeView(payload);
  payload.set(ASCII_ENC.encode('isom'), 0);
  view.setUint32(4, 0x200, false);
  payload.set(ASCII_ENC.encode('isom'), 8);
  payload.set(ASCII_ENC.encode('iso5'), 12);
  payload.set(ASCII_ENC.encode('mp41'), 16);
  payload.set(ASCII_ENC.encode('dash'), 20);
  return buildBox('ftyp', [payload]);
}

function readTimescaleFromTrak(bytes, trakBox) {
  const trakChildren = parseBoxes(bytes, trakBox.payloadStart, trakBox.end);
  const mdia = findBox(trakChildren, 'mdia');
  if (!mdia) return 0;
  const mdiaChildren = parseBoxes(bytes, mdia.payloadStart, mdia.end);
  const mdhd = findBox(mdiaChildren, 'mdhd');
  if (!mdhd) return 0;
  const view = makeView(bytes);
  const version = bytes[mdhd.payloadStart];
  if (version === 1) {
    if (mdhd.payloadStart + 24 > mdhd.end) return 0;
    return view.getUint32(mdhd.payloadStart + 20, false);
  }
  if (mdhd.payloadStart + 16 > mdhd.end) return 0;
  return view.getUint32(mdhd.payloadStart + 12, false);
}

function readTrackIdFromTrak(bytes, trakBox) {
  const trakChildren = parseBoxes(bytes, trakBox.payloadStart, trakBox.end);
  const tkhd = findBox(trakChildren, 'tkhd');
  if (!tkhd) return 0;
  const view = makeView(bytes);
  const version = bytes[tkhd.payloadStart];
  if (version === 1) {
    if (tkhd.payloadStart + 24 > tkhd.end) return 0;
    return view.getUint32(tkhd.payloadStart + 20, false);
  }
  if (tkhd.payloadStart + 16 > tkhd.end) return 0;
  return view.getUint32(tkhd.payloadStart + 12, false);
}

function readHandlerTypeFromTrak(bytes, trakBox) {
  const trakChildren = parseBoxes(bytes, trakBox.payloadStart, trakBox.end);
  const mdia = findBox(trakChildren, 'mdia');
  if (!mdia) return '';
  const mdiaChildren = parseBoxes(bytes, mdia.payloadStart, mdia.end);
  const hdlr = findBox(mdiaChildren, 'hdlr');
  if (!hdlr || hdlr.payloadStart + 12 > hdlr.end) return '';
  return readBoxType(bytes, hdlr.payloadStart + 8);
}

function findTrexForTrackId(bytes, mvexBox, targetTrackId) {
  if (!mvexBox) return null;
  const mvexChildren = parseBoxes(bytes, mvexBox.payloadStart, mvexBox.end);
  const trexes = findAllBoxes(mvexChildren, 'trex');
  if (trexes.length === 0) return null;
  const view = makeView(bytes);
  if (targetTrackId > 0) {
    const matched = trexes.find(
      (t) => t.payloadStart + 8 <= t.end && view.getUint32(t.payloadStart + 4, false) === targetTrackId
    );
    if (matched) return matched;
  }
  return trexes[0];
}

export function parseInitSegment(arrayBuffer) {
  const bytes = toUint8Array(arrayBuffer);
  const top = parseBoxes(bytes);
  const ftypBox = findBox(top, 'ftyp');
  const moovBox = findBox(top, 'moov');
  if (!moovBox) {
    throw new Error('Segmento de inicialização fMP4 inválido (box moov ausente).');
  }

  const moovChildren = parseBoxes(bytes, moovBox.payloadStart, moovBox.end);
  const mvhdBox = findBox(moovChildren, 'mvhd');
  const trakBoxes = findAllBoxes(moovChildren, 'trak');
  const mvexBox = findBox(moovChildren, 'mvex');
  if (!mvhdBox || trakBoxes.length === 0) {
    throw new Error('Segmento de inicialização fMP4 incompleto (mvhd/trak ausente).');
  }

  const trakMeta = trakBoxes.map((box) => ({
    box,
    origTrackId: readTrackIdFromTrak(bytes, box),
    handlerType: readHandlerTypeFromTrak(bytes, box),
    timescale: readTimescaleFromTrak(bytes, box),
  }));
  const videoTrakInfo = trakMeta.find((t) => t.handlerType === 'vide') || null;
  const audioTrakInfo = trakMeta.find((t) => t.handlerType === 'soun') || null;
  const primaryInfo = videoTrakInfo || trakMeta[0];
  const trakBox = primaryInfo.box;
  const origTrackId = primaryInfo.origTrackId || 1;

  const trexBox = findTrexForTrackId(bytes, mvexBox, origTrackId);
  let defaultSampleDescriptionIndex = 1;
  let defaultSampleDuration = 0;
  let defaultSampleSize = 0;
  let defaultSampleFlags = 0;
  if (trexBox && trexBox.payloadStart + 24 <= trexBox.end) {
    const view = makeView(bytes);
    defaultSampleDescriptionIndex = view.getUint32(trexBox.payloadStart + 8, false) || 1;
    defaultSampleDuration = view.getUint32(trexBox.payloadStart + 12, false) || 0;
    defaultSampleSize = view.getUint32(trexBox.payloadStart + 16, false) || 0;
    defaultSampleFlags = view.getUint32(trexBox.payloadStart + 20, false) || 0;
  }

  let embeddedAudio = null;
  if (videoTrakInfo && audioTrakInfo && audioTrakInfo.box !== primaryInfo.box) {
    const audioOrigId = audioTrakInfo.origTrackId || 2;
    const audioTrexBox = findTrexForTrackId(bytes, mvexBox, audioOrigId);
    let aDefDescIdx = 1;
    let aDefDur = 0;
    let aDefSize = 0;
    let aDefFlags = 0;
    if (audioTrexBox && audioTrexBox.payloadStart + 24 <= audioTrexBox.end) {
      const aView = makeView(bytes);
      aDefDescIdx = aView.getUint32(audioTrexBox.payloadStart + 8, false) || 1;
      aDefDur = aView.getUint32(audioTrexBox.payloadStart + 12, false) || 0;
      aDefSize = aView.getUint32(audioTrexBox.payloadStart + 16, false) || 0;
      aDefFlags = aView.getUint32(audioTrexBox.payloadStart + 20, false) || 0;
    }
    embeddedAudio = {
      origTrackId: audioOrigId,
      timescale: audioTrakInfo.timescale,
      trak: bytes.slice(audioTrakInfo.box.start, audioTrakInfo.box.end),
      trex: audioTrexBox ? bytes.slice(audioTrexBox.start, audioTrexBox.end) : null,
      defaultSampleDescriptionIndex: aDefDescIdx,
      defaultSampleDuration: aDefDur,
      defaultSampleSize: aDefSize,
      defaultSampleFlags: aDefFlags,
    };
  }

  return {
    ftyp: ftypBox ? bytes.slice(ftypBox.start, ftypBox.end) : null,
    mvhd: bytes.slice(mvhdBox.start, mvhdBox.end),
    trak: bytes.slice(trakBox.start, trakBox.end),
    mvex: mvexBox ? bytes.slice(mvexBox.start, mvexBox.end) : null,
    trex: trexBox ? bytes.slice(trexBox.start, trexBox.end) : null,
    origTrackId,
    handlerType: primaryInfo.handlerType,
    timescale: primaryInfo.timescale,
    embeddedAudio,
    defaultSampleDescriptionIndex,
    defaultSampleDuration,
    defaultSampleSize,
    defaultSampleFlags,
  };
}

function patchMvhd(mvhdBytes, nextTrackId) {
  const out = mvhdBytes.slice();
  const [box] = parseBoxes(out);
  if (!box) return out;
  const view = makeView(out);
  const version = out[box.payloadStart];
  if (version === 1) {
    if (box.payloadStart + 32 <= box.end) {
      view.setBigUint64(box.payloadStart + 24, 0n, false);
    }
  } else if (box.payloadStart + 20 <= box.end) {
    view.setUint32(box.payloadStart + 16, 0, false);
  }
  if (box.end - 4 >= box.payloadStart) {
    view.setUint32(box.end - 4, nextTrackId >>> 0, false);
  }
  return out;
}

function stripEmptyEditsFromEdts(bytes, edtsBox) {
  const edtsChildren = parseBoxes(bytes, edtsBox.payloadStart, edtsBox.end);
  const elst = findBox(edtsChildren, 'elst');
  if (!elst) return bytes.slice(edtsBox.start, edtsBox.end);

  const view = makeView(bytes);
  const version = bytes[elst.payloadStart];
  if (elst.payloadStart + 8 > elst.end) return bytes.slice(edtsBox.start, edtsBox.end);
  const entryCount = view.getUint32(elst.payloadStart + 4, false);
  const entrySize = version === 1 ? 20 : 12;
  const kept = [];
  let mutated = false;
  let cursor = elst.payloadStart + 8;

  for (let i = 0; i < entryCount && cursor + entrySize <= elst.end; i++, cursor += entrySize) {
    const mediaTime = version === 1
      ? view.getBigInt64(cursor + 8, false)
      : BigInt(view.getInt32(cursor + 4, false));
    if (mediaTime === -1n) {
      mutated = true;
      continue;
    }
    const entryCopy = bytes.slice(cursor, cursor + entrySize);
    const entryView = makeView(entryCopy);
    if (version === 1) {
      if (entryView.getBigUint64(0, false) !== 0n) {
        entryView.setBigUint64(0, 0n, false);
        mutated = true;
      }
    } else if (entryView.getUint32(0, false) !== 0) {
      entryView.setUint32(0, 0, false);
      mutated = true;
    }
    kept.push(entryCopy);
  }

  if (!mutated && kept.length === entryCount) {
    return bytes.slice(edtsBox.start, edtsBox.end);
  }
  if (kept.length === 0) {
    return null;
  }

  const elstHeader = new Uint8Array(8);
  elstHeader.set(bytes.slice(elst.payloadStart, elst.payloadStart + 4), 0);
  makeView(elstHeader).setUint32(4, kept.length, false);
  const newElst = buildBox('elst', [elstHeader, ...kept]);
  const otherChildren = edtsChildren
    .filter((b) => b.type !== 'elst')
    .map((b) => bytes.slice(b.start, b.end));
  return buildBox('edts', [newElst, ...otherChildren]);
}

function patchStsdWithExtraEntries(src, mdiaBox, extraSampleEntries) {
  const mdiaChildren = parseBoxes(src, mdiaBox.payloadStart, mdiaBox.end);
  let mdiaChanged = false;
  const newMdiaChildren = [];

  for (const mc of mdiaChildren) {
    if (mc.type !== 'minf') {
      newMdiaChildren.push(src.slice(mc.start, mc.end));
      continue;
    }
    const minfChildren = parseBoxes(src, mc.payloadStart, mc.end);
    let minfChanged = false;
    const newMinfChildren = [];

    for (const mfc of minfChildren) {
      if (mfc.type !== 'stbl') {
        newMinfChildren.push(src.slice(mfc.start, mfc.end));
        continue;
      }
      const stblChildren = parseBoxes(src, mfc.payloadStart, mfc.end);
      let stblChanged = false;
      const newStblChildren = [];

      for (const sc of stblChildren) {
        if (sc.type !== 'stsd' || sc.payloadStart + 8 > sc.end) {
          newStblChildren.push(src.slice(sc.start, sc.end));
          continue;
        }
        const stsdView = makeView(src);
        const existingCount = stsdView.getUint32(sc.payloadStart + 4, false);
        const stsdHeader = new Uint8Array(8);
        stsdHeader.set(src.subarray(sc.payloadStart, sc.payloadStart + 4), 0);
        makeView(stsdHeader).setUint32(4, (existingCount + extraSampleEntries.length) >>> 0, false);
        const existingEntries = src.slice(sc.payloadStart + 8, sc.end);
        newStblChildren.push(buildBox('stsd', [stsdHeader, existingEntries, ...extraSampleEntries]));
        stblChanged = true;
      }

      if (stblChanged) {
        newMinfChildren.push(buildBox('stbl', newStblChildren));
        minfChanged = true;
      } else {
        newMinfChildren.push(src.slice(mfc.start, mfc.end));
      }
    }

    if (minfChanged) {
      newMdiaChildren.push(buildBox('minf', newMinfChildren));
      mdiaChanged = true;
    } else {
      newMdiaChildren.push(src.slice(mc.start, mc.end));
    }
  }

  return mdiaChanged ? buildBox('mdia', newMdiaChildren) : null;
}

function patchTrakForId(trakBytes, newTrackId, options = {}) {
  const { extraSampleEntries = [], maxWidth = 0, maxHeight = 0 } = options;
  const src = trakBytes.slice();
  const [trakBox] = parseBoxes(src);
  if (!trakBox) return src;
  const view = makeView(src);
  const trakChildren = parseBoxes(src, trakBox.payloadStart, trakBox.end);

  const tkhd = findBox(trakChildren, 'tkhd');
  if (tkhd) {
    const version = src[tkhd.payloadStart];
    if (version === 1) {
      if (tkhd.payloadStart + 36 <= tkhd.end) {
        view.setUint32(tkhd.payloadStart + 20, newTrackId >>> 0, false);
        view.setBigUint64(tkhd.payloadStart + 28, 0n, false);
      }
    } else if (tkhd.payloadStart + 24 <= tkhd.end) {
      view.setUint32(tkhd.payloadStart + 12, newTrackId >>> 0, false);
      view.setUint32(tkhd.payloadStart + 20, 0, false);
    }
    if (maxWidth > 0 && maxHeight > 0 && tkhd.end - 8 >= tkhd.payloadStart) {
      const curW = view.getUint32(tkhd.end - 8, false) >>> 16;
      const curH = view.getUint32(tkhd.end - 4, false) >>> 16;
      if (maxWidth > curW || maxHeight > curH) {
        view.setUint32(tkhd.end - 8, ((Math.max(curW, maxWidth) & 0xffff) << 16) >>> 0, false);
        view.setUint32(tkhd.end - 4, ((Math.max(curH, maxHeight) & 0xffff) << 16) >>> 0, false);
      }
    }
  }

  const mdia = findBox(trakChildren, 'mdia');
  if (mdia) {
    const mdiaChildren = parseBoxes(src, mdia.payloadStart, mdia.end);
    const mdhd = findBox(mdiaChildren, 'mdhd');
    if (mdhd) {
      const version = src[mdhd.payloadStart];
      if (version === 1) {
        if (mdhd.payloadStart + 32 <= mdhd.end) {
          view.setBigUint64(mdhd.payloadStart + 24, 0n, false);
        }
      } else if (mdhd.payloadStart + 20 <= mdhd.end) {
        view.setUint32(mdhd.payloadStart + 16, 0, false);
      }
    }
  }

  let rebuilt = false;
  const newChildren = [];
  for (const child of trakChildren) {
    if (child.type === 'edts') {
      const patchedEdts = stripEmptyEditsFromEdts(src, child);
      if (patchedEdts === null) {
        rebuilt = true;
        continue;
      }
      rebuilt = true;
      newChildren.push(patchedEdts);
    } else if (child.type === 'mdia' && extraSampleEntries.length > 0) {
      const patchedMdia = patchStsdWithExtraEntries(src, child, extraSampleEntries);
      if (patchedMdia) {
        rebuilt = true;
        newChildren.push(patchedMdia);
      } else {
        newChildren.push(src.slice(child.start, child.end));
      }
    } else {
      newChildren.push(src.slice(child.start, child.end));
    }
  }

  return rebuilt ? buildBox('trak', newChildren) : src;
}

function buildTrex(sourceTrexBytes, newTrackId) {
  if (sourceTrexBytes && sourceTrexBytes.byteLength >= 16) {
    const out = sourceTrexBytes.slice();
    const [box] = parseBoxes(out);
    if (box && box.payloadStart + 8 <= box.end) {
      makeView(out).setUint32(box.payloadStart + 4, newTrackId >>> 0, false);
      return out;
    }
  }
  const payload = new Uint8Array(24);
  const view = makeView(payload);
  // version=0, flags=0
  view.setUint32(4, newTrackId >>> 0, false);
  view.setUint32(8, 1, false); // default_sample_description_index
  return buildBox('trex', [payload]);
}

function buildAudioOnlyFtyp() {
  const payload = new Uint8Array(24);
  writeBoxType(payload, 0, 'M4A ');
  makeView(payload).setUint32(4, 0, false);
  writeBoxType(payload, 8, 'M4A ');
  writeBoxType(payload, 12, 'isom');
  writeBoxType(payload, 16, 'iso6');
  writeBoxType(payload, 20, 'mp42');
  return buildBox('ftyp', [payload]);
}

export function buildAudioOnlyInit(audioInit) {
  const effectiveAudio = audioInit?.embeddedAudio || audioInit;
  if (!effectiveAudio || !effectiveAudio.trak) {
    throw new Error('Init de áudio ausente para gerar cabeçalho M4A.');
  }
  const ftyp = buildAudioOnlyFtyp();
  const mvhdSrc = audioInit?.mvhd || effectiveAudio.mvhd;
  const moov = buildBox('moov', [
    patchMvhd(mvhdSrc, 2),
    patchTrakForId(effectiveAudio.trak, 1),
    buildBox('mvex', [buildTrex(effectiveAudio.trex, 1)]),
  ]);
  return concatBytes([ftyp, moov]);
}

export function buildCombinedInit(videoInit, audioInit, options = {}) {
  if (!videoInit) {
    throw new Error('Init de vídeo ausente para gerar cabeçalho MP4.');
  }
  const videoTrakOpts = {
    extraSampleEntries: options.extraVideoSampleEntries || [],
    maxWidth: options.maxWidth || 0,
    maxHeight: options.maxHeight || 0,
  };
  const ftyp = videoInit.ftyp ? videoInit.ftyp.slice() : buildDefaultFtyp();
  const effectiveAudio = audioInit || videoInit.embeddedAudio || null;
  if (!effectiveAudio) {
    const moov = buildBox('moov', [
      patchMvhd(videoInit.mvhd, 2),
      patchTrakForId(videoInit.trak, 1, videoTrakOpts),
      buildBox('mvex', [buildTrex(videoInit.trex, 1)]),
    ]);
    return concatBytes([ftyp, moov]);
  }

  const moov = buildBox('moov', [
    patchMvhd(videoInit.mvhd, 3),
    patchTrakForId(videoInit.trak, 1, videoTrakOpts),
    patchTrakForId(effectiveAudio.trak, 2),
    buildBox('mvex', [
      buildTrex(videoInit.trex, 1),
      buildTrex(effectiveAudio.trex, 2),
    ]),
  ]);
  return concatBytes([ftyp, moov]);
}

const INTERVENING_MOOF_MDAT_BOXES = new Set(['prft', 'emsg', 'free', 'skip', 'sidx', 'ssix', 'meta', 'uuid']);

export function adjustMoofTrunDataOffsets(moofBytes, deltaBytes) {
  const delta = Math.trunc(Number(deltaBytes) || 0);
  const src = toUint8Array(moofBytes);
  if (delta === 0) return src;
  const out = src.slice();
  const [moofBox] = parseBoxes(out);
  if (!moofBox) return out;
  const view = makeView(out);
  const moofChildren = parseBoxes(out, moofBox.payloadStart, moofBox.end);
  const trafs = findAllBoxes(moofChildren, 'traf');
  for (let trafIdx = 0; trafIdx < trafs.length; trafIdx++) {
    const traf = trafs[trafIdx];
    const trafChildren = parseBoxes(out, traf.payloadStart, traf.end);
    const tfhd = findBox(trafChildren, 'tfhd');
    const tfFlags = tfhd && tfhd.payloadStart + 4 <= tfhd.end
      ? ((out[tfhd.payloadStart + 1] << 16) | (out[tfhd.payloadStart + 2] << 8) | out[tfhd.payloadStart + 3])
      : 0;
    const hasExplicitBase = (tfFlags & 0x000001) !== 0;
    if (!hasExplicitBase && trafIdx > 0 && (tfFlags & 0x020000) === 0) continue; // ISO 14496-12 §8.8.7.1: relative to previous traf data
    for (const trun of findAllBoxes(trafChildren, 'trun')) {
      if (trun.payloadStart + 12 > trun.end) continue;
      const trunFlags =
        (out[trun.payloadStart + 1] << 16) |
        (out[trun.payloadStart + 2] << 8) |
        out[trun.payloadStart + 3];
      if ((trunFlags & 0x000001) !== 0) {
        const curOffset = view.getInt32(trun.payloadStart + 8, false);
        if (hasExplicitBase && curOffset < src.byteLength + Math.abs(delta)) {
          continue;
        }
        view.setInt32(trun.payloadStart + 8, curOffset + delta, false);
      }
    }
  }
  return out;
}

export function extractFragments(arrayBuffer) {
  const bytes = toUint8Array(arrayBuffer);
  const top = parseBoxes(bytes);
  const fragments = [];

  for (let i = 0; i < top.length; i++) {
    const box = top[i];
    if (box.type !== 'moof') continue;
    let mdatIdx = -1;
    let gapBytes = 0;
    for (let j = i + 1; j < top.length && j <= i + 9; j++) {
      const cand = top[j];
      if (cand.type === 'mdat') {
        mdatIdx = j;
        break;
      }
      if (!INTERVENING_MOOF_MDAT_BOXES.has(cand.type)) break;
      gapBytes += cand.size;
    }
    if (mdatIdx > i) {
      const mdatBox = top[mdatIdx];
      let moofSlice = bytes.slice(box.start, box.end);
      if (gapBytes > 0) {
        moofSlice = adjustMoofTrunDataOffsets(moofSlice, -gapBytes);
      }
      fragments.push({
        moof: moofSlice,
        mdat: bytes.slice(mdatBox.start, mdatBox.end),
      });
      i = mdatIdx;
    }
  }

  return fragments;
}

export function readFragmentTrackIds(moofBytes) {
  const bytes = toUint8Array(moofBytes);
  const [moofBox] = parseBoxes(bytes);
  if (!moofBox) return [];
  const view = makeView(bytes);
  const moofChildren = parseBoxes(bytes, moofBox.payloadStart, moofBox.end);
  const trafs = findAllBoxes(moofChildren, 'traf');
  const ids = [];
  for (const traf of trafs) {
    const trafChildren = parseBoxes(bytes, traf.payloadStart, traf.end);
    const tfhd = findBox(trafChildren, 'tfhd');
    if (tfhd && tfhd.payloadStart + 8 <= tfhd.end) {
      ids.push(view.getUint32(tfhd.payloadStart + 4, false));
    }
  }
  return ids;
}

export function readFragmentDecodeTimeForTrack(moofBytes, targetTrackId = null) {
  const bytes = toUint8Array(moofBytes);
  const [moofBox] = parseBoxes(bytes);
  if (!moofBox) return null;
  const view = makeView(bytes);
  const moofChildren = parseBoxes(bytes, moofBox.payloadStart, moofBox.end);
  const trafs = findAllBoxes(moofChildren, 'traf');
  for (const traf of trafs) {
    const trafChildren = parseBoxes(bytes, traf.payloadStart, traf.end);
    if (targetTrackId !== null) {
      const tfhd = findBox(trafChildren, 'tfhd');
      if (!tfhd || tfhd.payloadStart + 8 > tfhd.end) continue;
      if (view.getUint32(tfhd.payloadStart + 4, false) !== targetTrackId) continue;
    }
    const tfdt = findBox(trafChildren, 'tfdt');
    if (!tfdt) return null;
    const version = bytes[tfdt.payloadStart];
    if (version === 1) {
      if (tfdt.payloadStart + 12 > tfdt.end) return null;
      return view.getBigUint64(tfdt.payloadStart + 4, false);
    }
    if (tfdt.payloadStart + 8 > tfdt.end) return null;
    return BigInt(view.getUint32(tfdt.payloadStart + 4, false));
  }
  return null;
}

export function readFragmentDecodeTime(moofBytes) {
  return readFragmentDecodeTimeForTrack(moofBytes, null);
}

export function isVideoFragmentSyncStart(moofBytes, options = {}) {
  const { videoTrackId = null, defaultSampleFlags = null } = options || {};
  const bytes = toUint8Array(moofBytes);
  const [moofBox] = parseBoxes(bytes);
  if (!moofBox) return true;
  const view = makeView(bytes);
  const moofChildren = parseBoxes(bytes, moofBox.payloadStart, moofBox.end);
  const trafs = findAllBoxes(moofChildren, 'traf');
  if (trafs.length === 0) return true;

  let traf = null;
  if (videoTrackId !== null) {
    for (const cand of trafs) {
      const candChildren = parseBoxes(bytes, cand.payloadStart, cand.end);
      const candTfhd = findBox(candChildren, 'tfhd');
      if (
        candTfhd &&
        candTfhd.payloadStart + 8 <= candTfhd.end &&
        view.getUint32(candTfhd.payloadStart + 4, false) === videoTrackId
      ) {
        traf = cand;
        break;
      }
    }
    if (!traf) return false;
  } else {
    traf = trafs[0];
  }

  const trafChildren = parseBoxes(bytes, traf.payloadStart, traf.end);
  const trun = findBox(trafChildren, 'trun');
  const tfhd = findBox(trafChildren, 'tfhd');

  let sampleFlags = null;
  if (trun && trun.payloadStart + 8 <= trun.end) {
    const trunFlags =
      (bytes[trun.payloadStart + 1] << 16) |
      (bytes[trun.payloadStart + 2] << 8) |
      bytes[trun.payloadStart + 3];
    const sampleCount = view.getUint32(trun.payloadStart + 4, false);
    let cursor = trun.payloadStart + 8;
    if ((trunFlags & 0x000001) !== 0) cursor += 4; // data_offset
    if ((trunFlags & 0x000004) !== 0 && cursor + 4 <= trun.end) {
      sampleFlags = view.getUint32(cursor, false); // first_sample_flags
    } else if ((trunFlags & 0x000400) !== 0 && sampleCount > 0) {
      if ((trunFlags & 0x000100) !== 0) cursor += 4; // sample_duration
      if ((trunFlags & 0x000200) !== 0) cursor += 4; // sample_size
      if (cursor + 4 <= trun.end) {
        sampleFlags = view.getUint32(cursor, false);
      }
    }
  }

  if (sampleFlags === null && tfhd && tfhd.payloadStart + 8 <= tfhd.end) {
    const tfhdFlags =
      (bytes[tfhd.payloadStart + 1] << 16) |
      (bytes[tfhd.payloadStart + 2] << 8) |
      bytes[tfhd.payloadStart + 3];
    if ((tfhdFlags & 0x000020) !== 0) {
      let cursor = tfhd.payloadStart + 8;
      if ((tfhdFlags & 0x000001) !== 0) cursor += 8; // base_data_offset
      if ((tfhdFlags & 0x000002) !== 0) cursor += 4; // sample_description_index
      if ((tfhdFlags & 0x000008) !== 0) cursor += 4; // default_sample_duration
      if ((tfhdFlags & 0x000010) !== 0) cursor += 4; // default_sample_size
      if (cursor + 4 <= tfhd.end) {
        sampleFlags = view.getUint32(cursor, false);
      }
    }
  }

  if (sampleFlags === null && typeof defaultSampleFlags === 'number' && defaultSampleFlags !== 0) {
    sampleFlags = defaultSampleFlags;
  }

  if (sampleFlags === null) return true;
  return ((sampleFlags & 0x00010000) === 0) && (((sampleFlags >>> 24) & 0x03) !== 1);
}

export function findFirstSyncSampleInMoof(moofBytes, options = {}) {
  const { videoTrackId = null, defaultSampleDuration = 0, defaultSampleFlags = null } = options || {};
  const bytes = toUint8Array(moofBytes);
  const [moofBox] = parseBoxes(bytes);
  if (!moofBox) {
    return { found: false, trafNumber: 1, trunNumber: 1, sampleNumber: 1, sampleTimeOffsetTicks: 0n };
  }
  const view = makeView(bytes);
  const moofChildren = parseBoxes(bytes, moofBox.payloadStart, moofBox.end);
  const trafs = findAllBoxes(moofChildren, 'traf');
  if (trafs.length === 0) {
    return { found: false, trafNumber: 1, trunNumber: 1, sampleNumber: 1, sampleTimeOffsetTicks: 0n };
  }

  let traf = null;
  let trafNumber = 1;
  if (videoTrackId !== null) {
    for (let idx = 0; idx < trafs.length; idx++) {
      const cand = trafs[idx];
      const candChildren = parseBoxes(bytes, cand.payloadStart, cand.end);
      const candTfhd = findBox(candChildren, 'tfhd');
      if (
        candTfhd &&
        candTfhd.payloadStart + 8 <= candTfhd.end &&
        view.getUint32(candTfhd.payloadStart + 4, false) === videoTrackId
      ) {
        traf = cand;
        trafNumber = idx + 1;
        break;
      }
    }
    if (!traf) {
      return { found: false, trafNumber: 1, trunNumber: 1, sampleNumber: 1, sampleTimeOffsetTicks: 0n };
    }
  } else {
    traf = trafs[0];
    trafNumber = 1;
  }

  const trafChildren = parseBoxes(bytes, traf.payloadStart, traf.end);
  const tfhd = findBox(trafChildren, 'tfhd');
  let tfhdDefaultDur = Number(defaultSampleDuration) || 0;
  let tfhdDefaultFlags =
    typeof defaultSampleFlags === 'number' && defaultSampleFlags !== 0 ? defaultSampleFlags : null;
  if (tfhd && tfhd.payloadStart + 8 <= tfhd.end) {
    const tfhdFlags =
      (bytes[tfhd.payloadStart + 1] << 16) |
      (bytes[tfhd.payloadStart + 2] << 8) |
      bytes[tfhd.payloadStart + 3];
    let cursor = tfhd.payloadStart + 8;
    if ((tfhdFlags & 0x000001) !== 0) cursor += 8; // base_data_offset
    if ((tfhdFlags & 0x000002) !== 0) cursor += 4; // sample_description_index
    if ((tfhdFlags & 0x000008) !== 0 && cursor + 4 <= tfhd.end) {
      tfhdDefaultDur = view.getUint32(cursor, false) || tfhdDefaultDur;
      cursor += 4;
    }
    if ((tfhdFlags & 0x000010) !== 0) cursor += 4; // default_sample_size
    if ((tfhdFlags & 0x000020) !== 0 && cursor + 4 <= tfhd.end) {
      tfhdDefaultFlags = view.getUint32(cursor, false);
    }
  }

  const truns = findAllBoxes(trafChildren, 'trun');
  let tickOffset = 0n;
  for (let tIdx = 0; tIdx < truns.length; tIdx++) {
    const trun = truns[tIdx];
    if (trun.payloadStart + 8 > trun.end) continue;
    const trunFlags =
      (bytes[trun.payloadStart + 1] << 16) |
      (bytes[trun.payloadStart + 2] << 8) |
      bytes[trun.payloadStart + 3];
    const sampleCount = view.getUint32(trun.payloadStart + 4, false);
    let cursor = trun.payloadStart + 8;
    let firstSampleFlags = null;
    if ((trunFlags & 0x000001) !== 0) cursor += 4; // data_offset
    if ((trunFlags & 0x000004) !== 0 && cursor + 4 <= trun.end) {
      firstSampleFlags = view.getUint32(cursor, false);
      cursor += 4;
    }
    const hasDur = (trunFlags & 0x000100) !== 0;
    const hasSize = (trunFlags & 0x000200) !== 0;
    const hasFlags = (trunFlags & 0x000400) !== 0;
    const hasCto = (trunFlags & 0x000800) !== 0;
    const stride =
      (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
    const flagsRelOffset = (hasDur ? 4 : 0) + (hasSize ? 4 : 0);
    const maxCount = stride > 0
      ? Math.min(sampleCount, Math.floor((trun.end - cursor) / stride), 1_000_000)
      : Math.min(sampleCount, 1_000_000);

    for (let sIdx = 0; sIdx < maxCount; sIdx++) {
      const eOff = cursor + sIdx * stride;
      if (stride > 0 && eOff + stride > trun.end) break;
      const sDur = hasDur ? view.getUint32(eOff, false) : tfhdDefaultDur;
      let sFlags = tfhdDefaultFlags;
      if (hasFlags) {
        sFlags = view.getUint32(eOff + flagsRelOffset, false);
      } else if (sIdx === 0 && firstSampleFlags !== null) {
        sFlags = firstSampleFlags;
      }
      const isSync =
        sFlags === null
          ? sIdx === 0
          : (sFlags & 0x00010000) === 0 && ((sFlags >>> 24) & 0x03) !== 1;
      if (isSync) {
        return {
          found: true,
          trafNumber,
          trunNumber: tIdx + 1,
          sampleNumber: sIdx + 1,
          sampleTimeOffsetTicks: tickOffset,
        };
      }
      if (stride === 0 && sIdx > 0) {
        // When stride === 0 and sIdx 0 (firstSampleFlags) & sIdx 1 (tfhdDefaultFlags) weren't sync,
        // no remaining sample can be sync either.
        tickOffset += BigInt(sDur > 0 ? sDur : 0) * BigInt(maxCount - sIdx);
        break;
      }
      tickOffset += BigInt(sDur > 0 ? sDur : 0);
    }
  }

  return { found: false, trafNumber, trunNumber: 1, sampleNumber: 1, sampleTimeOffsetTicks: 0n };
}

function smoothVideoTrafSampleDurationsInPlace(moof, trafBox, { timescale = 0 } = {}) {
  const trafChildren = parseBoxes(moof, trafBox.payloadStart, trafBox.end);
  if (trafChildren.some((b) => b.type === 'senc' || b.type === 'saiz' || b.type === 'saio')) {
    return;
  }
  const truns = findAllBoxes(trafChildren, 'trun');
  if (truns.length !== 1) return;
  const trun = truns[0];
  if (trun.payloadStart + 8 > trun.end) return;

  const view = makeView(moof);
  const trunVer = moof[trun.payloadStart];
  const trunFlags =
    (moof[trun.payloadStart + 1] << 16) |
    (moof[trun.payloadStart + 2] << 8) |
    moof[trun.payloadStart + 3];
  if ((trunFlags & 0x000100) === 0) return; // sample_duration_present required

  const sampleCount = view.getUint32(trun.payloadStart + 4, false);
  if (sampleCount < 2 || sampleCount > 4096) return;

  let cursor = trun.payloadStart + 8;
  if ((trunFlags & 0x000001) !== 0) cursor += 4; // data_offset
  if ((trunFlags & 0x000004) !== 0) cursor += 4; // first_sample_flags

  const hasSize = (trunFlags & 0x000200) !== 0;
  const hasFlags = (trunFlags & 0x000400) !== 0;
  const hasCto = (trunFlags & 0x000800) !== 0;
  const stride = 4 + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
  const ctoRelOffset = 4 + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0);
  if (cursor + sampleCount * stride > trun.end) return;

  const durs = new Array(sampleCount);
  let minDur = Infinity;
  let maxDur = 0;
  for (let i = 0; i < sampleCount; i++) {
    const eOff = cursor + i * stride;
    const d = view.getUint32(eOff, false);
    if (d === 0) return;
    if (hasCto) {
      const cto =
        trunVer === 0
          ? view.getUint32(eOff + ctoRelOffset, false)
          : view.getInt32(eOff + ctoRelOffset, false);
      if (cto !== 0) return; // Never alter B-frame composition offset timelines
    }
    durs[i] = d;
    if (d < minDur) minDur = d;
    if (d > maxDur) maxDur = d;
  }

  if (maxDur - minDur <= 2) return;
  const sorted = [...durs].sort((a, b) => a - b);
  const medianDur = sorted[sorted.length >> 1];
  if (medianDur <= 0) return;
  let nearMedianCount = 0;
  for (let i = 0; i < sampleCount; i++) {
    if (Math.abs(durs[i] - medianDur) <= 2) nearMedianCount++;
  }
  if (nearMedianCount >= Math.ceil(sampleCount * 0.7)) return;
  if ((maxDur - minDur) / medianDur < 0.015) return;
  if (timescale > 0) {
    const approxFps = timescale / medianDur;
    if (approxFps < 10 || approxFps > 125) return;
  }

  const lowBound = medianDur * 0.55;
  const highBound = medianDur * 1.45;
  let normalSum = 0;
  let normalCount = 0;
  for (let i = 0; i < sampleCount; i++) {
    if (durs[i] >= lowBound && durs[i] <= highBound) {
      normalSum += durs[i];
      normalCount++;
    }
  }
  if (normalCount < 2) return;

  const baseDur = Math.floor(normalSum / normalCount);
  if (baseDur <= 0) return;
  const rem = normalSum - baseDur * normalCount;
  let acc = 0;
  for (let i = 0; i < sampleCount; i++) {
    if (durs[i] >= lowBound && durs[i] <= highBound) {
      acc += rem;
      let extra = 0;
      if (acc >= normalCount) {
        extra = 1;
        acc -= normalCount;
      }
      view.setUint32(cursor + i * stride, (baseDur + extra) >>> 0, false);
    }
  }
}

function ensureTrunHasDataOffset(trunBytes) {
  if (trunBytes.byteLength < 16) return trunBytes;
  const tFlags = (trunBytes[9] << 16) | (trunBytes[10] << 8) | trunBytes[11];
  if ((tFlags & 0x000001) !== 0) return trunBytes;
  // Insert 4-byte data_offset right after sample_count (at payload byte 8 -> box byte 16)
  const newFlags = tFlags | 0x000001;
  const newPayload = new Uint8Array(trunBytes.byteLength - 8 + 4);
  newPayload[0] = trunBytes[8];
  newPayload[1] = (newFlags >>> 16) & 0xff;
  newPayload[2] = (newFlags >>> 8) & 0xff;
  newPayload[3] = newFlags & 0xff;
  newPayload.set(trunBytes.subarray(12, 16), 4); // sample_count
  // bytes 8..11 = data_offset placeholder (0)
  if (trunBytes.byteLength > 16) {
    newPayload.set(trunBytes.subarray(16), 12);
  }
  return buildBox('trun', [newPayload]);
}

function resolveMoofTrunMdatOffsets(moof, mdat, trafs, defaultSampleSizeByTrackId = null) {
  const view = makeView(moof);
  const mdatSize32 = mdat.byteLength >= 4 ? makeView(mdat).getUint32(0, false) : 0;
  const mdatHdrSize = mdatSize32 === 1 ? 16 : 8;
  const mdatPayloadLen = Math.max(0, mdat.byteLength - mdatHdrSize);
  let runningImplicitMdatCursor = 0;
  let firstBaseDataOffset = null;
  let firstBaseAnchorMode = null;
  const result = new Map();

  for (let trafIdx = 0; trafIdx < trafs.length; trafIdx++) {
    const traf = trafs[trafIdx];
    const tc = parseBoxes(moof, traf.payloadStart, traf.end);
    const tfhd = findBox(tc, 'tfhd');
    if (!tfhd || tfhd.payloadStart + 8 > tfhd.end) {
      result.set(traf, []);
      continue;
    }
    const tfFlags =
      (moof[tfhd.payloadStart + 1] << 16) |
      (moof[tfhd.payloadStart + 2] << 8) |
      moof[tfhd.payloadStart + 3];
    const trackId = view.getUint32(tfhd.payloadStart + 4, false);
    let tfCur = tfhd.payloadStart + 8;

    let baseDataOffset = null;
    let defSize = defaultSampleSizeByTrackId?.get(trackId) || 0;
    if ((tfFlags & 0x000001) !== 0) {
      if (tfCur + 8 > tfhd.end) return null;
      baseDataOffset = view.getBigUint64(tfCur, false);
      tfCur += 8;
    }
    if ((tfFlags & 0x000002) !== 0) {
      if (tfCur + 4 > tfhd.end) return null;
      tfCur += 4;
    }
    if ((tfFlags & 0x000008) !== 0) {
      if (tfCur + 4 > tfhd.end) return null;
      tfCur += 4;
    }
    if ((tfFlags & 0x000010) !== 0) {
      if (tfCur + 4 > tfhd.end) return null;
      defSize = view.getUint32(tfCur, false);
      tfCur += 4;
    }
    if ((tfFlags & 0x000020) !== 0) {
      if (tfCur + 4 > tfhd.end) return null;
      tfCur += 4;
    }

    const truns = findAllBoxes(tc, 'trun');
    const trunList = [];
    for (const trun of truns) {
      if (trun.payloadStart + 8 > trun.end) return null;
      const tFlags =
        (moof[trun.payloadStart + 1] << 16) |
        (moof[trun.payloadStart + 2] << 8) |
        moof[trun.payloadStart + 3];
      const rawCount = view.getUint32(trun.payloadStart + 4, false);
      let cur = trun.payloadStart + 8;
      let hasDataOffset = false;
      let dataOffset = 0;
      if ((tFlags & 0x000001) !== 0) {
        if (cur + 4 > trun.end) return null;
        hasDataOffset = true;
        dataOffset = view.getInt32(cur, false);
        cur += 4;
      }
      if ((tFlags & 0x000004) !== 0) {
        if (cur + 4 > trun.end) return null;
        cur += 4;
      }
      const hasDur = (tFlags & 0x000100) !== 0;
      const hasSize = (tFlags & 0x000200) !== 0;
      const hasFlags = (tFlags & 0x000400) !== 0;
      const hasCto = (tFlags & 0x000800) !== 0;
      const stride =
        (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
      const maxPossible = stride > 0 ? Math.floor((trun.end - cur) / stride) : Math.min(rawCount, 1_000_000);
      const count = Math.min(rawCount, maxPossible, 1_000_000);

      let trunBytes = 0;
      if (hasSize) {
        const sizeRel = hasDur ? 4 : 0;
        for (let i = 0; i < count && cur + stride <= trun.end; i++, cur += stride) {
          trunBytes += view.getUint32(cur + sizeRel, false);
        }
      } else {
        trunBytes = defSize * count;
      }
      trunList.push({ trun, hasDataOffset, dataOffset, trunBytes });
    }

    const trafBaseMdatRel = runningImplicitMdatCursor;
    const runs = [];
    if (baseDataOffset !== null) {
      let anchorMode;
      let baseMdatRel = 0;
      if (firstBaseDataOffset !== null && baseDataOffset === firstBaseDataOffset && firstBaseAnchorMode) {
        anchorMode = firstBaseAnchorMode;
        baseMdatRel = 0;
      } else if (!trunList[0]?.hasDataOffset || trunList[0].dataOffset < moof.byteLength + mdatHdrSize) {
        anchorMode = 'mdat';
        if (trafIdx === 0) {
          baseMdatRel = 0;
        } else if (firstBaseDataOffset !== null) {
          const diff = Number(baseDataOffset - firstBaseDataOffset);
          if (firstBaseAnchorMode === 'mdat' && diff >= 0 && diff <= mdatPayloadLen) {
            baseMdatRel = diff;
          } else if (
            firstBaseAnchorMode === 'moof' &&
            diff >= moof.byteLength + mdatHdrSize &&
            diff <= moof.byteLength + mdat.byteLength
          ) {
            baseMdatRel = diff - moof.byteLength - mdatHdrSize;
          } else {
            baseMdatRel = trafBaseMdatRel;
          }
        } else {
          baseMdatRel = trafBaseMdatRel;
        }
      } else {
        anchorMode = 'moof';
        baseMdatRel = 0;
      }
      if (firstBaseDataOffset === null) {
        firstBaseDataOffset = baseDataOffset;
        firstBaseAnchorMode = anchorMode;
      }
      for (const entry of trunList) {
        const mdatRelStart = entry.hasDataOffset
          ? (anchorMode === 'moof'
              ? entry.dataOffset - moof.byteLength - mdatHdrSize
              : baseMdatRel + entry.dataOffset)
          : runningImplicitMdatCursor;
        runningImplicitMdatCursor = Math.max(runningImplicitMdatCursor, mdatRelStart + entry.trunBytes);
        runs.push({ ...entry, mdatRelStart });
      }
    } else {
      for (const entry of trunList) {
        let mdatRelStart;
        if (entry.hasDataOffset) {
          if (trafIdx > 0 && (tfFlags & 0x020000) === 0) {
            mdatRelStart = trafBaseMdatRel + entry.dataOffset;
          } else {
            mdatRelStart = entry.dataOffset - moof.byteLength - mdatHdrSize;
          }
        } else {
          mdatRelStart = runningImplicitMdatCursor;
        }
        runningImplicitMdatCursor = Math.max(runningImplicitMdatCursor, mdatRelStart + entry.trunBytes);
        runs.push({ ...entry, mdatRelStart });
      }
    }
    result.set(traf, runs);
  }
  return result;
}

export function patchFragment(moofBytes, mdatBytes, options = {}) {
  const {
    trackId = 1,
    seqNum = 1,
    rebaseTicks = 0n,
    shiftTicks = 0n,
    expectedOrigTrackId = null,
    moofFileOffset = 0,
    trackMap = null,
    smoothVideoDurations = false,
    videoTimescale = 0,
    videoSampleDescIndex = 1,
  } = options;
  const moof = toUint8Array(moofBytes).slice();
  const mdat = toUint8Array(mdatBytes);
  const [moofBox] = parseBoxes(moof);
  if (!moofBox) {
    return concatBytes([moof, mdat]);
  }
  const view = makeView(moof);
  const moofChildren = parseBoxes(moof, moofBox.payloadStart, moofBox.end);

  const mfhd = findBox(moofChildren, 'mfhd');
  if (mfhd && mfhd.payloadStart + 8 <= mfhd.end) {
    view.setUint32(mfhd.payloadStart + 4, seqNum >>> 0, false);
  }

  const trafs = findAllBoxes(moofChildren, 'traf');
  const trafsNeedingSdiInsert = new Set();
  const trafsNeedingTfdtUpgrade = new Map();
  const trafsNeedingStripBaseOffset = new Set();
  const droppedTrafSet = new Set();
  const mdatSize32 = mdat.byteLength >= 4 ? makeView(mdat).getUint32(0, false) : 0;
  const mdatHdrSize = mdatSize32 === 1 ? 16 : 8;
  const hasExplicitTrackMap = Boolean(trackMap && trackMap.size > 0);
  const expectedOrigTid =
    expectedOrigTrackId !== null && expectedOrigTrackId !== undefined ? Number(expectedOrigTrackId) : null;

  for (const traf of trafs) {
    const trafChildren = parseBoxes(moof, traf.payloadStart, traf.end);
    const tfhd = findBox(trafChildren, 'tfhd');
    let targetTrackId = trackId;
    let targetRebase = rebaseTicks;
    let targetShift = shiftTicks;
    if (tfhd && tfhd.payloadStart + 8 <= tfhd.end) {
      const origTid = view.getUint32(tfhd.payloadStart + 4, false);
      if (hasExplicitTrackMap) {
        if (!trackMap.has(origTid)) {
          droppedTrafSet.add(traf);
          continue;
        }
        const mapped = trackMap.get(origTid);
        targetTrackId = mapped.trackId;
        targetRebase = mapped.rebaseTicks ?? 0n;
        targetShift = mapped.shiftTicks ?? 0n;
      } else if (trafs.length > 1 && expectedOrigTid !== null && origTid !== expectedOrigTid) {
        droppedTrafSet.add(traf);
        continue;
      }
      const tfFlags =
        (moof[tfhd.payloadStart + 1] << 16) |
        (moof[tfhd.payloadStart + 2] << 8) |
        moof[tfhd.payloadStart + 3];
      view.setUint32(tfhd.payloadStart + 4, targetTrackId >>> 0, false);
      if ((tfFlags & 0x000001) !== 0 && tfhd.payloadStart + 16 <= tfhd.end) {
        trafsNeedingStripBaseOffset.add(traf);
      }
      if (targetTrackId === 1) {
        if ((tfFlags & 0x000002) !== 0) {
          const sdiOff = tfhd.payloadStart + 8 + ((tfFlags & 0x000001) !== 0 ? 8 : 0);
          if (sdiOff + 4 <= tfhd.end) {
            view.setUint32(sdiOff, (videoSampleDescIndex || 1) >>> 0, false);
          }
        } else if (videoSampleDescIndex > 1) {
          const insertRel = 8 + ((tfFlags & 0x000001) !== 0 ? 8 : 0);
          if (tfhd.payloadStart + insertRel <= tfhd.end) {
            trafsNeedingSdiInsert.add(traf);
          }
        }
      }
    }

    const tfdt = findBox(trafChildren, 'tfdt');
    if (tfdt && (targetRebase > 0n || targetShift !== 0n)) {
      const version = moof[tfdt.payloadStart];
      if (version === 1) {
        if (tfdt.payloadStart + 12 <= tfdt.end) {
          const raw = view.getBigUint64(tfdt.payloadStart + 4, false);
          const shifted = raw + targetShift;
          const adjusted = shifted >= targetRebase ? shifted - targetRebase : 0n;
          view.setBigUint64(tfdt.payloadStart + 4, adjusted, false);
        }
      } else if (tfdt.payloadStart + 8 <= tfdt.end) {
        const raw = BigInt(view.getUint32(tfdt.payloadStart + 4, false));
        const shifted = raw + targetShift;
        const adjusted = shifted >= targetRebase ? shifted - targetRebase : 0n;
        if (adjusted <= 0xffffffffn) {
          view.setUint32(tfdt.payloadStart + 4, Number(adjusted), false);
        } else {
          trafsNeedingTfdtUpgrade.set(traf, adjusted);
        }
      }
    }

    if (smoothVideoDurations && targetTrackId === 1) {
      smoothVideoTrafSampleDurationsInPlace(moof, traf, { timescale: videoTimescale });
    }
  }

  if (
    trafsNeedingSdiInsert.size > 0 ||
    trafsNeedingTfdtUpgrade.size > 0 ||
    trafsNeedingStripBaseOffset.size > 0 ||
    droppedTrafSet.size > 0
  ) {
    const resolvedRunsByTraf =
      trafsNeedingStripBaseOffset.size > 0
        ? resolveMoofTrunMdatOffsets(moof, mdat, trafs)
        : null;
    const rebuiltMoofChildren = [];
    const keptTrafMeta = [];
    let keptTrafIdx = 0;
    for (const child of moofChildren) {
      if (child.type !== 'traf') {
        rebuiltMoofChildren.push(moof.slice(child.start, child.end));
        continue;
      }
      if (droppedTrafSet.has(child)) continue;
      const thisTrafIdx = keptTrafIdx++;
      const trafChildren = parseBoxes(moof, child.payloadStart, child.end);
      const tfhdChild = findBox(trafChildren, 'tfhd');
      const trafTfFlags = tfhdChild && tfhdChild.payloadStart + 4 <= tfhdChild.end
        ? ((moof[tfhdChild.payloadStart + 1] << 16) | (moof[tfhdChild.payloadStart + 2] << 8) | moof[tfhdChild.payloadStart + 3])
        : 0;
      const stripBaseOffset = trafsNeedingStripBaseOffset.has(child);
      const shouldAdjustDataOffset =
        stripBaseOffset ||
        (trafTfFlags & 0x000001) !== 0 ||
        ((trafTfFlags & 0x000001) === 0 && (thisTrafIdx === 0 || (trafTfFlags & 0x020000) !== 0));
      const expandThisTraf = trafsNeedingSdiInsert.has(child);
      const upgradedTfdt = trafsNeedingTfdtUpgrade.has(child) ? trafsNeedingTfdtUpgrade.get(child) : null;
      const rebuiltTrafChildren = [];

      for (const tc of trafChildren) {
        if (tc.type === 'tfhd' && (stripBaseOffset || expandThisTraf)) {
          const oldFlags =
            (moof[tc.payloadStart + 1] << 16) |
            (moof[tc.payloadStart + 2] << 8) |
            moof[tc.payloadStart + 3];
          const hadBaseOff = (oldFlags & 0x000001) !== 0;
          let newFlags = oldFlags;
          if (stripBaseOffset) newFlags = (newFlags & ~0x000001) | 0x020000;
          if (expandThisTraf) newFlags |= 0x000002;
          const keepBaseOffBytes = hadBaseOff && !stripBaseOffset ? 8 : 0;
          const origAfterBaseRel = 8 + (hadBaseOff ? 8 : 0);
          const tailLen = Math.max(0, tc.end - (tc.payloadStart + origAfterBaseRel));
          const newPayload = new Uint8Array(8 + keepBaseOffBytes + (expandThisTraf ? 4 : 0) + tailLen);
          newPayload[0] = moof[tc.payloadStart];
          newPayload[1] = (newFlags >>> 16) & 0xff;
          newPayload[2] = (newFlags >>> 8) & 0xff;
          newPayload[3] = newFlags & 0xff;
          newPayload.set(moof.subarray(tc.payloadStart + 4, tc.payloadStart + 8), 4);
          let wOff = 8;
          if (keepBaseOffBytes > 0) {
            newPayload.set(moof.subarray(tc.payloadStart + 8, tc.payloadStart + 16), wOff);
            wOff += 8;
          }
          if (expandThisTraf) {
            makeView(newPayload).setUint32(wOff, videoSampleDescIndex >>> 0, false);
            wOff += 4;
          }
          if (tailLen > 0) {
            newPayload.set(moof.subarray(tc.payloadStart + origAfterBaseRel, tc.end), wOff);
          }
          rebuiltTrafChildren.push(buildBox('tfhd', [newPayload]));
        } else if (tc.type === 'tfdt' && upgradedTfdt !== null) {
          const payload = new Uint8Array(12);
          payload[0] = 1;
          makeView(payload).setBigUint64(4, upgradedTfdt, false);
          rebuiltTrafChildren.push(buildBox('tfdt', [payload]));
        } else if (tc.type === 'trun') {
          const trunSlice = moof.slice(tc.start, tc.end);
          rebuiltTrafChildren.push(stripBaseOffset ? ensureTrunHasDataOffset(trunSlice) : trunSlice);
        } else {
          rebuiltTrafChildren.push(moof.slice(tc.start, tc.end));
        }
      }
      keptTrafMeta.push({
        stripBaseOffset,
        shouldAdjustDataOffset,
        runs: resolvedRunsByTraf?.get(child) || null,
      });
      rebuiltMoofChildren.push(buildBox('traf', rebuiltTrafChildren));
    }
    const newMoof = buildBox('moof', rebuiltMoofChildren);
    const actualMoofDelta = newMoof.byteLength - moof.byteLength;
    const newView = makeView(newMoof);
    const [newMoofBox] = parseBoxes(newMoof);
    if (newMoofBox) {
      const newTrafBoxes = findAllBoxes(parseBoxes(newMoof, newMoofBox.payloadStart, newMoofBox.end), 'traf');
      for (let tIdx = 0; tIdx < Math.min(newTrafBoxes.length, keptTrafMeta.length); tIdx++) {
        const meta = keptTrafMeta[tIdx];
        const newTraf = newTrafBoxes[tIdx];
        const newTruns = findAllBoxes(parseBoxes(newMoof, newTraf.payloadStart, newTraf.end), 'trun');
        for (let rIdx = 0; rIdx < newTruns.length; rIdx++) {
          const newTrun = newTruns[rIdx];
          if (newTrun.payloadStart + 12 > newTrun.end) continue;
          const newTrunFlags =
            (newMoof[newTrun.payloadStart + 1] << 16) |
            (newMoof[newTrun.payloadStart + 2] << 8) |
            newMoof[newTrun.payloadStart + 3];
          if ((newTrunFlags & 0x000001) === 0) continue;
          if (meta.stripBaseOffset) {
            const runInfo = meta.runs?.[rIdx];
            const maxRel = Math.max(0, mdat.byteLength - mdatHdrSize);
            const safeMdatRel =
              runInfo && Number.isFinite(runInfo.mdatRelStart) && runInfo.mdatRelStart >= 0 && runInfo.mdatRelStart <= maxRel
                ? runInfo.mdatRelStart
                : 0;
            newView.setInt32(newTrun.payloadStart + 8, newMoof.byteLength + mdatHdrSize + safeMdatRel, false);
          } else if (meta.shouldAdjustDataOffset) {
            const oldOff = newView.getInt32(newTrun.payloadStart + 8, false);
            newView.setInt32(newTrun.payloadStart + 8, oldOff + actualMoofDelta, false);
          }
        }
      }
    }
    return concatBytes([newMoof, mdat]);
  }

  return concatBytes([moof, mdat]);
}

export function readTimescaleFromInitBytes(initBytes) {
  try {
    const parsed = parseInitSegment(initBytes);
    return Number(parsed?.timescale) || 0;
  } catch {
    return 0;
  }
}

export function readFragmentDurationTicks(moofBytes, defaultSampleDuration = 0, targetTrackId = null) {
  if (targetTrackId !== null && targetTrackId !== undefined) {
    return readFragmentDurationForTrack(moofBytes, targetTrackId, defaultSampleDuration);
  }
  const bytes = toUint8Array(moofBytes);
  const [moofBox] = parseBoxes(bytes);
  if (!moofBox) return 0n;
  const view = makeView(bytes);
  const moofChildren = parseBoxes(bytes, moofBox.payloadStart, moofBox.end);
  const trafs = findAllBoxes(moofChildren, 'traf');
  let maxDuration = 0n;

  for (const traf of trafs) {
    const trafChildren = parseBoxes(bytes, traf.payloadStart, traf.end);
    const tfhd = findBox(trafChildren, 'tfhd');
    let tfhdDefaultDur = Number(defaultSampleDuration) || 0;
    if (tfhd && tfhd.payloadStart + 8 <= tfhd.end) {
      const tfFlags =
        (bytes[tfhd.payloadStart + 1] << 16) |
        (bytes[tfhd.payloadStart + 2] << 8) |
        bytes[tfhd.payloadStart + 3];
      let cursor = tfhd.payloadStart + 8;
      if ((tfFlags & 0x000001) !== 0) cursor += 8;
      if ((tfFlags & 0x000002) !== 0) cursor += 4;
      if ((tfFlags & 0x000008) !== 0 && cursor + 4 <= tfhd.end) {
        tfhdDefaultDur = view.getUint32(cursor, false) || tfhdDefaultDur;
      }
    }

    let trafDur = 0n;
    const truns = findAllBoxes(trafChildren, 'trun');
    for (const trun of truns) {
      if (trun.payloadStart + 8 > trun.end) continue;
      const trunFlags =
        (bytes[trun.payloadStart + 1] << 16) |
        (bytes[trun.payloadStart + 2] << 8) |
        bytes[trun.payloadStart + 3];
      const sampleCount = view.getUint32(trun.payloadStart + 4, false);
      const hasDur = (trunFlags & 0x000100) !== 0;
      if (!hasDur) {
        if (tfhdDefaultDur > 0 && sampleCount > 0) {
          trafDur += BigInt(tfhdDefaultDur) * BigInt(sampleCount);
        }
        continue;
      }
      let cursor = trun.payloadStart + 8;
      if ((trunFlags & 0x000001) !== 0) cursor += 4; // data_offset
      if ((trunFlags & 0x000004) !== 0) cursor += 4; // first_sample_flags
      const entryStride =
        4 +
        ((trunFlags & 0x000200) !== 0 ? 4 : 0) +
        ((trunFlags & 0x000400) !== 0 ? 4 : 0) +
        ((trunFlags & 0x000800) !== 0 ? 4 : 0);
      for (let i = 0; i < sampleCount && cursor + 4 <= trun.end; i++, cursor += entryStride) {
        trafDur += BigInt(view.getUint32(cursor, false));
      }
    }
    if (trafDur > maxDuration) maxDuration = trafDur;
  }

  return maxDuration;
}

export function rescaleFragmentTimescale(
  frag,
  srcScale,
  dstScale,
  { targetTrackId = null, defaultSampleDuration = 0 } = {}
) {
  const sScale = Number(srcScale) || 0;
  const dScale = Number(dstScale) || 0;
  if (!frag?.moof || sScale <= 0 || dScale <= 0 || sScale === dScale) return frag;

  const moof = toUint8Array(frag.moof);
  const [moofBox] = parseBoxes(moof);
  if (!moofBox) return frag;
  const view = makeView(moof);
  const sBig = BigInt(Math.round(sScale));
  const dBig = BigInt(Math.round(dScale));
  if (sBig <= 0n || dBig <= 0n || sBig === dBig) return frag;
  const half = sBig / 2n;
  const scaleBigInt = (val) => {
    const v = BigInt(val);
    if (v >= 0n) return (v * dBig + half) / sBig;
    return -(((-v) * dBig + half) / sBig);
  };

  const moofChildren = parseBoxes(moof, moofBox.payloadStart, moofBox.end);
  const newChildren = [];
  const dataOffsetAdjustTargets = []; // { childIdx, relOff }
  let cumSrc = 0n;
  let prevDst = 0n;

  for (const child of moofChildren) {
    if (child.type !== 'traf') {
      newChildren.push(moof.slice(child.start, child.end));
      continue;
    }
    const trafChildren = parseBoxes(moof, child.payloadStart, child.end);
    const tfhd = findBox(trafChildren, 'tfhd');
    if (!tfhd || tfhd.payloadStart + 8 > tfhd.end) {
      newChildren.push(moof.slice(child.start, child.end));
      continue;
    }
    const origTrackId = view.getUint32(tfhd.payloadStart + 4, false);
    if (targetTrackId !== null && targetTrackId !== undefined && origTrackId !== targetTrackId) {
      newChildren.push(moof.slice(child.start, child.end));
      continue;
    }
    const tfFlags =
      (moof[tfhd.payloadStart + 1] << 16) |
      (moof[tfhd.payloadStart + 2] << 8) |
      moof[tfhd.payloadStart + 3];
    const hasBaseDataOffset = (tfFlags & 0x000001) !== 0;
    const hasSampleDescIdx = (tfFlags & 0x000002) !== 0;
    const hasDefDur = (tfFlags & 0x000008) !== 0;
    const truns = findAllBoxes(trafChildren, 'trun');
    const anyTrunMissingDur = truns.some((trun) => {
      if (trun.payloadStart + 8 > trun.end) return false;
      const trFlags =
        (moof[trun.payloadStart + 1] << 16) |
        (moof[trun.payloadStart + 2] << 8) |
        moof[trun.payloadStart + 3];
      return (trFlags & 0x000100) === 0;
    });

    const newTrafChildren = [];
    const trafRelAdjusts = [];
    cumSrc = 0n;
    prevDst = 0n;
    let trafByteCursor = 8; // traf box header

    for (const tc of trafChildren) {
      if (tc.type === 'tfhd') {
        const defDurInsertPos =
          tc.payloadStart + 8 + (hasBaseDataOffset ? 8 : 0) + (hasSampleDescIdx ? 4 : 0);
        let boxBytes;
        if (hasDefDur && defDurInsertPos + 4 <= tc.end) {
          boxBytes = moof.slice(tc.start, tc.end);
          const oldDef = view.getUint32(defDurInsertPos, false);
          const scaledDef = Math.max(1, Math.min(0xffffffff, Number(scaleBigInt(oldDef))));
          makeView(boxBytes).setUint32(defDurInsertPos - tc.start, scaledDef, false);
        } else if (!hasDefDur && anyTrunMissingDur && defaultSampleDuration > 0 && defDurInsertPos <= tc.end) {
          const prefix = moof.slice(tc.payloadStart, defDurInsertPos);
          prefix[1] = (prefix[1] | 0x00) & 0xff;
          prefix[3] = (prefix[3] | 0x08) & 0xff;
          const durField = new Uint8Array(4);
          const scaledDef = Math.max(1, Math.min(0xffffffff, Number(scaleBigInt(defaultSampleDuration))));
          makeView(durField).setUint32(0, scaledDef, false);
          const suffix = moof.slice(defDurInsertPos, tc.end);
          boxBytes = buildBox('tfhd', [prefix, durField, suffix]);
        } else {
          boxBytes = moof.slice(tc.start, tc.end);
        }
        newTrafChildren.push(boxBytes);
        trafByteCursor += boxBytes.byteLength;
      } else if (tc.type === 'tfdt' && tc.payloadStart + 8 <= tc.end) {
        const ver = moof[tc.payloadStart];
        let oldTime = 0n;
        if (ver === 1 && tc.payloadStart + 12 <= tc.end) {
          oldTime = view.getBigUint64(tc.payloadStart + 4, false);
        } else {
          oldTime = BigInt(view.getUint32(tc.payloadStart + 4, false));
        }
        const scaledTime = scaleBigInt(oldTime);
        const safeTime = scaledTime >= 0n ? scaledTime : 0n;
        let boxBytes;
        if (ver === 1 || safeTime > 0xffffffffn) {
          const payload = new Uint8Array(12);
          payload[0] = 1;
          makeView(payload).setBigUint64(4, safeTime, false);
          boxBytes = buildBox('tfdt', [payload]);
        } else {
          const payload = new Uint8Array(8);
          makeView(payload).setUint32(4, Number(safeTime), false);
          boxBytes = buildBox('tfdt', [payload]);
        }
        newTrafChildren.push(boxBytes);
        trafByteCursor += boxBytes.byteLength;
      } else if (tc.type === 'trun' && tc.payloadStart + 8 <= tc.end) {
        const boxBytes = moof.slice(tc.start, tc.end);
        const tv = makeView(boxBytes);
        const baseOff = tc.payloadStart - tc.start;
        const ver = boxBytes[baseOff];
        const trFlags =
          (boxBytes[baseOff + 1] << 16) |
          (boxBytes[baseOff + 2] << 8) |
          boxBytes[baseOff + 3];
        const sampleCount = tv.getUint32(baseOff + 4, false);
        let cur = baseOff + 8;
        if ((trFlags & 0x000001) !== 0 && cur + 4 <= boxBytes.byteLength) {
          if (!hasBaseDataOffset) {
            trafRelAdjusts.push(trafByteCursor + cur);
          }
          cur += 4;
        }
        if ((trFlags & 0x000004) !== 0) cur += 4;
        const hasDur = (trFlags & 0x000100) !== 0;
        const hasSize = (trFlags & 0x000200) !== 0;
        const hasFlags = (trFlags & 0x000400) !== 0;
        const hasCto = (trFlags & 0x000800) !== 0;
        const stride =
          (hasDur ? 4 : 0) +
          (hasSize ? 4 : 0) +
          (hasFlags ? 4 : 0) +
          (hasCto ? 4 : 0);
        if (stride > 0) {
          for (let i = 0; i < sampleCount && cur + stride <= boxBytes.byteLength; i++, cur += stride) {
            let fieldOff = cur;
            if (hasDur) {
              const oldD = tv.getUint32(fieldOff, false);
              cumSrc += BigInt(oldD);
              const nextDst = scaleBigInt(cumSrc);
              const newD = Math.max(1, Math.min(0xffffffff, Number(nextDst - prevDst)));
              prevDst = nextDst;
              tv.setUint32(fieldOff, newD, false);
              fieldOff += 4;
            }
            if (hasSize) fieldOff += 4;
            if (hasFlags) fieldOff += 4;
            if (hasCto) {
              if (ver === 1) {
                const oldCto = tv.getInt32(fieldOff, false);
                const scaledCto = Number(scaleBigInt(oldCto));
                tv.setInt32(fieldOff, Math.max(-0x80000000, Math.min(0x7fffffff, scaledCto)), false);
              } else {
                const oldCto = tv.getUint32(fieldOff, false);
                const scaledCto = Number(scaleBigInt(oldCto));
                tv.setUint32(fieldOff, Math.max(0, Math.min(0xffffffff, scaledCto)), false);
              }
            }
          }
        }
        newTrafChildren.push(boxBytes);
        trafByteCursor += boxBytes.byteLength;
      } else {
        const boxBytes = moof.slice(tc.start, tc.end);
        newTrafChildren.push(boxBytes);
        trafByteCursor += boxBytes.byteLength;
      }
    }

    const newTraf = buildBox('traf', newTrafChildren);
    const childIdx = newChildren.length;
    newChildren.push(newTraf);
    for (const relOff of trafRelAdjusts) {
      dataOffsetAdjustTargets.push({ childIdx, relOff });
    }
  }

  const newMoof = buildBox('moof', newChildren);
  const moofDelta = newMoof.byteLength - moof.byteLength;
  if (moofDelta !== 0 && dataOffsetAdjustTargets.length > 0) {
    const childStarts = [];
    let off = 8;
    for (const c of newChildren) {
      childStarts.push(off);
      off += c.byteLength;
    }
    const nmv = makeView(newMoof);
    for (const t of dataOffsetAdjustTargets) {
      const pos = childStarts[t.childIdx] + t.relOff;
      if (pos + 4 <= newMoof.byteLength) {
        nmv.setInt32(pos, nmv.getInt32(pos, false) + moofDelta, false);
      }
    }
  }
  return { moof: newMoof, mdat: frag.mdat };
}

export function shiftFragmentDecodeTime(fragBytes, deltaTicks, opts = {}) {
  const trackTimescales = opts?.trackTimescales instanceof Map ? opts.trackTimescales : null;
  const deltaSec = Number.isFinite(opts?.deltaSec) ? Number(opts.deltaSec) : null;
  const defaultDelta = BigInt(deltaTicks || 0n);
  const src = toUint8Array(fragBytes);
  if (defaultDelta === 0n && (!trackTimescales || !deltaSec)) return src;

  const top = parseBoxes(src);
  const moofBox = findBox(top, 'moof');
  if (!moofBox) return src;
  const mdatBox = findBox(top, 'mdat');
  const moof = src.slice(moofBox.start, moofBox.end);
  const view = makeView(moof);
  const moofChildren = parseBoxes(moof, moofBox.headerSize, moof.byteLength);

  let needsRebuild = false;
  let totalMoofExpandedBy = 0;
  const builtEntries = [];

  for (const child of moofChildren) {
    if (child.type !== 'traf') {
      builtEntries.push({ type: child.type, bytes: moof.slice(child.start, child.end) });
      continue;
    }
    const trafChildren = parseBoxes(moof, child.payloadStart, child.end);
    let trafTrackId = null;
    const tfhdBox = findBox(trafChildren, 'tfhd');
    if (tfhdBox && tfhdBox.payloadStart + 8 <= tfhdBox.end) {
      trafTrackId = view.getUint32(tfhdBox.payloadStart + 4, false);
    }
    let delta = defaultDelta;
    if (trackTimescales && deltaSec !== null && trafTrackId !== null && trackTimescales.has(trafTrackId)) {
      const ts = Number(trackTimescales.get(trafTrackId)) || 0;
      if (ts > 0) delta = BigInt(Math.round(deltaSec * ts));
    }

    const rebuiltTrafChildren = [];
    for (const tc of trafChildren) {
      if (tc.type === 'tfdt' && delta !== 0n) {
        const version = moof[tc.payloadStart];
        if (version === 1 && tc.payloadStart + 12 <= tc.end) {
          const raw = view.getBigUint64(tc.payloadStart + 4, false);
          const adjusted = raw + delta >= 0n ? raw + delta : 0n;
          view.setBigUint64(tc.payloadStart + 4, adjusted, false);
          rebuiltTrafChildren.push(moof.slice(tc.start, tc.end));
          continue;
        }
        if (version === 0 && tc.payloadStart + 8 <= tc.end) {
          const raw = BigInt(view.getUint32(tc.payloadStart + 4, false));
          const adjusted = raw + delta >= 0n ? raw + delta : 0n;
          if (adjusted <= 0xffffffffn) {
            view.setUint32(tc.payloadStart + 4, Number(adjusted), false);
            rebuiltTrafChildren.push(moof.slice(tc.start, tc.end));
          } else {
            // Upgrade 32-bit tfdt v0 -> 64-bit tfdt v1 (+4 bytes)
            const payload = new Uint8Array(12);
            payload[0] = 1;
            makeView(payload).setBigUint64(4, adjusted, false);
            rebuiltTrafChildren.push(buildBox('tfdt', [payload]));
            totalMoofExpandedBy += 4;
            needsRebuild = true;
          }
          continue;
        }
      }
      rebuiltTrafChildren.push(moof.slice(tc.start, tc.end));
    }

    builtEntries.push({ type: 'traf', trafChildren: rebuiltTrafChildren });
  }

  let finalMoof;
  if (needsRebuild) {
    const finalMoofChildren = [];
    let trafIdx = 0;
    for (const entry of builtEntries) {
      if (entry.type !== 'traf') {
        finalMoofChildren.push(entry.bytes);
        continue;
      }
      const thisTrafIdx = trafIdx++;
      let trafTfFlags = 0;
      for (const boxBytes of entry.trafChildren) {
        if (boxBytes.byteLength >= 12 && readBoxType(boxBytes, 4) === 'tfhd') {
          trafTfFlags = (boxBytes[9] << 16) | (boxBytes[10] << 8) | boxBytes[11];
          break;
        }
      }
      const shouldAdj =
        (trafTfFlags & 0x000001) !== 0 ||
        ((trafTfFlags & 0x000001) === 0 && (thisTrafIdx === 0 || (trafTfFlags & 0x020000) !== 0));
      if (totalMoofExpandedBy > 0 && shouldAdj) {
        for (const boxBytes of entry.trafChildren) {
          if (boxBytes.byteLength >= 16 && readBoxType(boxBytes, 4) === 'trun') {
            const trunFlags = (boxBytes[9] << 16) | (boxBytes[10] << 8) | boxBytes[11];
            if ((trunFlags & 0x000001) !== 0 && boxBytes.byteLength >= 20) {
              const tv = makeView(boxBytes);
              tv.setInt32(16, tv.getInt32(16, false) + totalMoofExpandedBy, false);
            }
          }
        }
      }
      finalMoofChildren.push(buildBox('traf', entry.trafChildren));
    }
    finalMoof = buildBox('moof', finalMoofChildren);
  } else {
    finalMoof = moof;
  }

  if (!mdatBox) return finalMoof;
  return concatBytes([finalMoof, src.subarray(mdatBox.start, mdatBox.end)]);
}

export function trimMp4AudioFragment(frag, audioInit, { minSec = null, maxSec = null } = {}) {
  if (!frag?.moof || !frag?.mdat) return frag;
  const timescale = Number(audioInit?.timescale) || 0;
  if (timescale <= 0 || (minSec === null && maxSec === null)) return frag;

  const minTick =
    minSec !== null && Number.isFinite(minSec)
      ? BigInt(Math.max(0, Math.round(minSec * timescale)))
      : null;
  const maxTick =
    maxSec !== null && Number.isFinite(maxSec)
      ? BigInt(Math.max(0, Math.round(maxSec * timescale)))
      : null;
  if (minTick === null && maxTick === null) return frag;

  const moof = toUint8Array(frag.moof);
  const mdat = toUint8Array(frag.mdat);
  const [moofBox] = parseBoxes(moof);
  const [mdatBox] = parseBoxes(mdat);
  if (!moofBox || !mdatBox) return frag;

  const view = makeView(moof);
  const moofChildren = parseBoxes(moof, moofBox.payloadStart, moofBox.end);
  const mfhd = findBox(moofChildren, 'mfhd');
  const trafs = findAllBoxes(moofChildren, 'traf');
  if (!mfhd || trafs.length !== 1) return frag;

  const traf = trafs[0];
  const trafChildren = parseBoxes(moof, traf.payloadStart, traf.end);
  if (trafChildren.some((b) => b.type === 'senc' || b.type === 'saiz' || b.type === 'saio')) {
    return frag;
  }
  const tfhd = findBox(trafChildren, 'tfhd');
  const tfdt = findBox(trafChildren, 'tfdt');
  const truns = findAllBoxes(trafChildren, 'trun');
  if (!tfhd || !tfdt || truns.length === 0) return frag;

  if (tfhd.payloadStart + 8 > tfhd.end) return frag;
  const tfhdFlags =
    (moof[tfhd.payloadStart + 1] << 16) |
    (moof[tfhd.payloadStart + 2] << 8) |
    moof[tfhd.payloadStart + 3];
  const trackId = view.getUint32(tfhd.payloadStart + 4, false);
  let fCur = tfhd.payloadStart + 8;

  let hasSampleDescIdx = false;
  let sampleDescIdx = audioInit?.defaultSampleDescriptionIndex || 1;
  let hasDefDur = false;
  let defSampleDur = audioInit?.defaultSampleDuration || 0;
  let hasDefSize = false;
  let defSampleSize = audioInit?.defaultSampleSize || 0;
  let hasDefFlags = false;
  let defSampleFlags = audioInit?.defaultSampleFlags || 0;

  if ((tfhdFlags & 0x000001) !== 0) {
    if (fCur + 8 > tfhd.end) return frag;
    fCur += 8;
  }
  if ((tfhdFlags & 0x000002) !== 0) {
    if (fCur + 4 > tfhd.end) return frag;
    hasSampleDescIdx = true;
    sampleDescIdx = view.getUint32(fCur, false);
    fCur += 4;
  }
  if ((tfhdFlags & 0x000008) !== 0) {
    if (fCur + 4 > tfhd.end) return frag;
    hasDefDur = true;
    defSampleDur = view.getUint32(fCur, false);
    fCur += 4;
  }
  if ((tfhdFlags & 0x000010) !== 0) {
    if (fCur + 4 > tfhd.end) return frag;
    hasDefSize = true;
    defSampleSize = view.getUint32(fCur, false);
    fCur += 4;
  }
  if ((tfhdFlags & 0x000020) !== 0) {
    if (fCur + 4 > tfhd.end) return frag;
    hasDefFlags = true;
    defSampleFlags = view.getUint32(fCur, false);
    fCur += 4;
  }

  const baseTick = readFragmentDecodeTime(moof);
  if (baseTick === null) return frag;

  const mdatLimit = Math.min(mdat.byteLength, mdatBox.end);

  // Multi-trun support: collect samples across all truns in this traf so out-of-range fragments are dropped (never fail open)
  if (truns.length > 1) {
    const keptParts = [];
    let tickAcc = baseTick;
    let firstKeptStart = null;
    let mdatCursor = mdatBox.payloadStart;
    let badOffset = false;
    const keptSampleMeta = [];

    for (const tr of truns) {
      if (tr.payloadStart + 8 > tr.end) return null;
      const trFlags = (moof[tr.payloadStart + 1] << 16) | (moof[tr.payloadStart + 2] << 8) | moof[tr.payloadStart + 3];
      const sc = view.getUint32(tr.payloadStart + 4, false);
      if (sc > 1_000_000) return null;
      let tc = tr.payloadStart + 8;
      let trDataOff = null;
      if ((trFlags & 0x000001) !== 0) {
        if (tc + 4 > tr.end) return null;
        trDataOff = view.getInt32(tc, false);
        tc += 4;
      }
      if ((trFlags & 0x000004) !== 0) {
        if (tc + 4 > tr.end) return null;
        tc += 4;
      }
      const hDur = (trFlags & 0x000100) !== 0;
      const hSz = (trFlags & 0x000200) !== 0;
      const hFlg = (trFlags & 0x000400) !== 0;
      const hCto = (trFlags & 0x000800) !== 0;
      const st = (hDur ? 4 : 0) + (hSz ? 4 : 0) + (hFlg ? 4 : 0) + (hCto ? 4 : 0);
      if (st > 0 && (sc > Math.floor((tr.end - tc) / st) || tc + sc * st > tr.end)) return null;

      if (trDataOff !== null) {
        const cand = trDataOff - moof.byteLength;
        if (cand < mdatBox.payloadStart || cand > mdatLimit) {
          badOffset = true;
        } else {
          mdatCursor = cand;
        }
      }
      for (let i = 0; i < sc; i++) {
        let eOff = tc + i * st;
        let dur = defSampleDur;
        let sz = defSampleSize;
        if (hDur) { dur = view.getUint32(eOff, false); eOff += 4; }
        if (hSz) { sz = view.getUint32(eOff, false); eOff += 4; }
        if (dur <= 0) dur = defSampleDur || 1024;
        if (sz <= 0 || mdatCursor + sz > mdatLimit) {
          badOffset = true;
        }
        const durBig = BigInt(dur);
        const mid = tickAcc + (durBig >> 1n);
        if ((minTick === null || mid >= minTick) && (maxTick === null || mid < maxTick)) {
          if (firstKeptStart === null) firstKeptStart = tickAcc;
          if (!badOffset) {
            keptParts.push(mdat.subarray(mdatCursor, mdatCursor + sz));
          }
          keptSampleMeta.push({ dur, sz });
        }
        tickAcc += durBig;
        if (!badOffset) mdatCursor += sz;
      }
    }

    if (keptSampleMeta.length === 0 || firstKeptStart === null) return null;
    if (badOffset) return frag;
    const newTfhdPayload = new Uint8Array(8 + (hasSampleDescIdx ? 4 : 0));
    const nfv = makeView(newTfhdPayload);
    const nff = 0x020000 | (hasSampleDescIdx ? 0x000002 : 0);
    newTfhdPayload[0] = 0;
    newTfhdPayload[1] = (nff >>> 16) & 0xff;
    newTfhdPayload[2] = (nff >>> 8) & 0xff;
    newTfhdPayload[3] = nff & 0xff;
    nfv.setUint32(4, trackId >>> 0, false);
    if (hasSampleDescIdx) nfv.setUint32(8, sampleDescIdx >>> 0, false);
    const newTfhdBox = buildBox('tfhd', [newTfhdPayload]);

    const tfdtP = new Uint8Array(12);
    tfdtP[0] = 1;
    makeView(tfdtP).setBigUint64(4, firstKeptStart, false);
    const newTfdtBox = buildBox('tfdt', [tfdtP]);

    const trunP = new Uint8Array(12 + keptSampleMeta.length * 8);
    const trv = makeView(trunP);
    trunP[0] = 0;
    trunP[1] = 0x00;
    trunP[2] = 0x03;
    trunP[3] = 0x01; // data_offset | sample_duration | sample_size
    trv.setUint32(4, keptSampleMeta.length >>> 0, false);
    let w = 12;
    for (const s of keptSampleMeta) {
      trv.setUint32(w, s.dur >>> 0, false);
      trv.setUint32(w + 4, s.sz >>> 0, false);
      w += 8;
    }
    const newTrunBox = buildBox('trun', [trunP]);
    const mfhdSlice = moof.slice(mfhd.start, mfhd.end);
    const newMoof = buildBox('moof', [mfhdSlice, buildBox('traf', [newTfhdBox, newTfdtBox, newTrunBox])]);
    const dataOffPos = 8 + mfhdSlice.byteLength + 8 + newTfhdBox.byteLength + newTfdtBox.byteLength + 16;
    makeView(newMoof).setInt32(dataOffPos, newMoof.byteLength + 8, false);
    return { moof: newMoof, mdat: buildBox('mdat', keptParts) };
  }

  const trun = truns[0];
  if (trun.payloadStart + 8 > trun.end) return frag;

  const trunVer = moof[trun.payloadStart];
  const trunFlags =
    (moof[trun.payloadStart + 1] << 16) |
    (moof[trun.payloadStart + 2] << 8) |
    moof[trun.payloadStart + 3];
  const sampleCount = view.getUint32(trun.payloadStart + 4, false);
  if (sampleCount === 0) return null;

  let tCur = trun.payloadStart + 8;
  let origDataOffset = null;
  let firstSampleFlags = null;
  if ((trunFlags & 0x000001) !== 0) {
    if (tCur + 4 > trun.end) return frag;
    origDataOffset = view.getInt32(tCur, false);
    tCur += 4;
  }
  if ((trunFlags & 0x000004) !== 0) {
    if (tCur + 4 > trun.end) return frag;
    firstSampleFlags = view.getUint32(tCur, false);
    tCur += 4;
  }

  const entriesStart = tCur;
  const hasDur = (trunFlags & 0x000100) !== 0;
  const hasSize = (trunFlags & 0x000200) !== 0;
  const hasFlags = (trunFlags & 0x000400) !== 0;
  const hasCto = (trunFlags & 0x000800) !== 0;
  const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
  if (sampleCount > 1_000_000) return frag;
  if (stride > 0 && entriesStart + sampleCount * stride > trun.end) return frag;

  const samples = new Array(sampleCount);
  let tickAcc = baseTick;
  let byteAcc = 0;
  for (let i = 0; i < sampleCount; i++) {
    let eOff = entriesStart + i * stride;
    let dur = defSampleDur;
    let sz = defSampleSize;
    if (hasDur) {
      dur = view.getUint32(eOff, false);
      eOff += 4;
    }
    if (hasSize) {
      sz = view.getUint32(eOff, false);
      eOff += 4;
    }
    if (dur <= 0 || sz <= 0) return frag;
    const durBig = BigInt(dur);
    samples[i] = {
      sStart: tickAcc,
      sEnd: tickAcc + durBig,
      dur: durBig,
      bStart: byteAcc,
      bEnd: byteAcc + sz,
    };
    tickAcc += durBig;
    byteAcc += sz;
  }

  let firstKeep = -1;
  let lastKeep = -1;
  for (let i = 0; i < sampleCount; i++) {
    const s = samples[i];
    const mid = s.sStart + (s.dur >> 1n);
    if (minTick !== null && mid < minTick) continue;
    if (maxTick !== null && mid >= maxTick) break;
    if (firstKeep === -1) firstKeep = i;
    lastKeep = i;
  }

  if (firstKeep === -1) return null;
  if (firstKeep === 0 && lastKeep === sampleCount - 1) return frag;

  let mdatBase = mdatBox.payloadStart;
  if (origDataOffset !== null) {
    const cand = origDataOffset - moof.byteLength;
    if (cand < mdatBox.payloadStart || cand + byteAcc > mdatLimit) {
      return frag;
    }
    mdatBase = cand;
  }
  if (mdatBase + byteAcc > mdatLimit) return frag;

  // Rebuild tfhd with default-base-is-moof (0x020000) and without base_data_offset (0x000001)
  let newTfhdFlags = 0x020000;
  let tfhdPayloadLen = 8;
  if (hasSampleDescIdx) { newTfhdFlags |= 0x000002; tfhdPayloadLen += 4; }
  if (hasDefDur) { newTfhdFlags |= 0x000008; tfhdPayloadLen += 4; }
  if (hasDefSize) { newTfhdFlags |= 0x000010; tfhdPayloadLen += 4; }
  if (hasDefFlags) { newTfhdFlags |= 0x000020; tfhdPayloadLen += 4; }
  const tfhdPayload = new Uint8Array(tfhdPayloadLen);
  const tfhdView = makeView(tfhdPayload);
  tfhdPayload[0] = 0;
  tfhdPayload[1] = (newTfhdFlags >>> 16) & 0xff;
  tfhdPayload[2] = (newTfhdFlags >>> 8) & 0xff;
  tfhdPayload[3] = newTfhdFlags & 0xff;
  tfhdView.setUint32(4, trackId >>> 0, false);
  let wOff = 8;
  if (hasSampleDescIdx) { tfhdView.setUint32(wOff, sampleDescIdx >>> 0, false); wOff += 4; }
  if (hasDefDur) { tfhdView.setUint32(wOff, defSampleDur >>> 0, false); wOff += 4; }
  if (hasDefSize) { tfhdView.setUint32(wOff, defSampleSize >>> 0, false); wOff += 4; }
  if (hasDefFlags) { tfhdView.setUint32(wOff, defSampleFlags >>> 0, false); wOff += 4; }
  const newTfhd = buildBox('tfhd', [tfhdPayload]);

  // Rebuild tfdt (version 1, 64-bit) at the first kept sample's exact decode time
  const tfdtPayload = new Uint8Array(12);
  tfdtPayload[0] = 1;
  makeView(tfdtPayload).setBigUint64(4, samples[firstKeep].sStart, false);
  const newTfdt = buildBox('tfdt', [tfdtPayload]);

  // Rebuild trun for kept samples with data_offset enabled
  const keptCount = lastKeep - firstKeep + 1;
  const keepFirstSampleFlags = firstSampleFlags !== null && firstKeep === 0;
  const newTrunFlags = keepFirstSampleFlags ? (trunFlags | 0x000001) : ((trunFlags & ~0x000004) | 0x000001);
  const trunPayloadLen = 8 + 4 + (keepFirstSampleFlags ? 4 : 0) + keptCount * stride;
  const trunPayload = new Uint8Array(trunPayloadLen);
  const trunView = makeView(trunPayload);
  trunPayload[0] = trunVer;
  trunPayload[1] = (newTrunFlags >>> 16) & 0xff;
  trunPayload[2] = (newTrunFlags >>> 8) & 0xff;
  trunPayload[3] = newTrunFlags & 0xff;
  trunView.setUint32(4, keptCount >>> 0, false);
  let twOff = 12; // bytes 8..11 reserved for data_offset
  if (keepFirstSampleFlags) {
    trunView.setUint32(twOff, firstSampleFlags >>> 0, false);
    twOff += 4;
  }
  if (stride > 0) {
    trunPayload.set(
      moof.subarray(entriesStart + firstKeep * stride, entriesStart + (lastKeep + 1) * stride),
      twOff
    );
  }
  const newTrun = buildBox('trun', [trunPayload]);

  const mfhdSlice = moof.slice(mfhd.start, mfhd.end);
  const newTraf = buildBox('traf', [newTfhd, newTfdt, newTrun]);
  const newMoof = buildBox('moof', [mfhdSlice, newTraf]);
  const dataOffsetPos =
    8 + mfhdSlice.byteLength + 8 + newTfhd.byteLength + newTfdt.byteLength + 16;
  makeView(newMoof).setInt32(dataOffsetPos, newMoof.byteLength + 8, false);

  const slicedMedia = mdat.subarray(mdatBase + samples[firstKeep].bStart, mdatBase + samples[lastKeep].bEnd);
  const newMdat = buildBox('mdat', [slicedMedia]);
  return { moof: newMoof, mdat: newMdat };
}

function shiftMuxerFragmentDecodeTime(frag, shiftsByTrackId, fallbackShift = 0n) {
  if (!frag?.moof) return frag;
  let hasAnyShift = fallbackShift !== 0n;
  if (!hasAnyShift && shiftsByTrackId) {
    for (const v of shiftsByTrackId.values()) {
      if (v !== 0n) {
        hasAnyShift = true;
        break;
      }
    }
  }
  if (!hasAnyShift) return frag;
  const moof = toUint8Array(frag.moof).slice();
  const [moofBox] = parseBoxes(moof);
  if (!moofBox) return frag;
  const view = makeView(moof);
  const moofChildren = parseBoxes(moof, moofBox.payloadStart, moofBox.end);
  const trafsNeedingTfdtUpgrade = new Map();
  for (const traf of findAllBoxes(moofChildren, 'traf')) {
    const trafChildren = parseBoxes(moof, traf.payloadStart, traf.end);
    const tfhd = findBox(trafChildren, 'tfhd');
    const tfdt = findBox(trafChildren, 'tfdt');
    if (!tfdt) continue;
    const origId = tfhd && tfhd.payloadStart + 8 <= tfhd.end ? view.getUint32(tfhd.payloadStart + 4, false) : null;
    const shift =
      shiftsByTrackId && origId !== null && shiftsByTrackId.has(origId)
        ? shiftsByTrackId.get(origId)
        : fallbackShift;
    if (!shift) continue;
    const ver = moof[tfdt.payloadStart];
    if (ver === 1 && tfdt.payloadStart + 12 <= tfdt.end) {
      const raw = view.getBigUint64(tfdt.payloadStart + 4, false);
      const next = raw + shift;
      view.setBigUint64(tfdt.payloadStart + 4, next >= 0n ? next : 0n, false);
    } else if (ver === 0 && tfdt.payloadStart + 8 <= tfdt.end) {
      const raw = BigInt(view.getUint32(tfdt.payloadStart + 4, false));
      const next = raw + shift >= 0n ? raw + shift : 0n;
      if (next <= 0xffffffffn) {
        view.setUint32(tfdt.payloadStart + 4, Number(next), false);
      } else {
        trafsNeedingTfdtUpgrade.set(traf, next);
      }
    }
  }
  if (trafsNeedingTfdtUpgrade.size > 0) {
    const totalMoofExpandedBy = trafsNeedingTfdtUpgrade.size * 4;
    const finalMoofChildren = [];
    let trafIdx = 0;
    for (const child of moofChildren) {
      if (child.type !== 'traf') {
        finalMoofChildren.push(moof.slice(child.start, child.end));
        continue;
      }
      const thisTrafIdx = trafIdx++;
      const trafChildren = parseBoxes(moof, child.payloadStart, child.end);
      const tfhdChild = findBox(trafChildren, 'tfhd');
      const trafTfFlags = tfhdChild && tfhdChild.payloadStart + 4 <= tfhdChild.end
        ? ((moof[tfhdChild.payloadStart + 1] << 16) | (moof[tfhdChild.payloadStart + 2] << 8) | moof[tfhdChild.payloadStart + 3])
        : 0;
      const shouldAdj =
        (trafTfFlags & 0x000001) !== 0 ||
        ((trafTfFlags & 0x000001) === 0 && (thisTrafIdx === 0 || (trafTfFlags & 0x020000) !== 0));
      const upgradedTfdt = trafsNeedingTfdtUpgrade.has(child) ? trafsNeedingTfdtUpgrade.get(child) : null;
      const rebuiltTrafChildren = [];
      for (const tc of trafChildren) {
        if (tc.type === 'tfdt' && upgradedTfdt !== null) {
          const payload = new Uint8Array(12);
          payload[0] = 1;
          makeView(payload).setBigUint64(4, upgradedTfdt, false);
          rebuiltTrafChildren.push(buildBox('tfdt', [payload]));
        } else if (tc.type === 'trun') {
          const trunSlice = moof.slice(tc.start, tc.end);
          const trunFlags =
            (trunSlice[tc.headerSize + 1] << 16) |
            (trunSlice[tc.headerSize + 2] << 8) |
            (trunSlice[tc.headerSize + 3]);
          if (shouldAdj && (trunFlags & 0x000001) !== 0 && tc.headerSize + 12 <= trunSlice.byteLength) {
            const tv = makeView(trunSlice);
            tv.setInt32(tc.headerSize + 8, tv.getInt32(tc.headerSize + 8, false) + totalMoofExpandedBy, false);
          }
          rebuiltTrafChildren.push(trunSlice);
        } else {
          rebuiltTrafChildren.push(moof.slice(tc.start, tc.end));
        }
      }
      finalMoofChildren.push(buildBox('traf', rebuiltTrafChildren));
    }
    return { moof: buildBox('moof', finalMoofChildren), mdat: frag.mdat };
  }
  return { moof, mdat: frag.mdat };
}

function readFragmentDurationForTrack(moofBytes, targetTrackId, defaultSampleDuration = 0) {
  const bytes = toUint8Array(moofBytes);
  const [moofBox] = parseBoxes(bytes);
  if (!moofBox) return 0n;
  const view = makeView(bytes);
  const moofChildren = parseBoxes(bytes, moofBox.payloadStart, moofBox.end);
  for (const traf of findAllBoxes(moofChildren, 'traf')) {
    const trafChildren = parseBoxes(bytes, traf.payloadStart, traf.end);
    const tfhd = findBox(trafChildren, 'tfhd');
    if (!tfhd || tfhd.payloadStart + 8 > tfhd.end) continue;
    const origId = view.getUint32(tfhd.payloadStart + 4, false);
    if (targetTrackId !== null && origId !== targetTrackId) continue;
    const tfFlags =
      (bytes[tfhd.payloadStart + 1] << 16) |
      (bytes[tfhd.payloadStart + 2] << 8) |
      bytes[tfhd.payloadStart + 3];
    let cursor = tfhd.payloadStart + 8;
    if ((tfFlags & 0x000001) !== 0) cursor += 8;
    if ((tfFlags & 0x000002) !== 0) cursor += 4;
    let tfhdDefaultDur = Number(defaultSampleDuration) || 0;
    if ((tfFlags & 0x000008) !== 0 && cursor + 4 <= tfhd.end) {
      tfhdDefaultDur = view.getUint32(cursor, false) || tfhdDefaultDur;
    }
    let trafDur = 0n;
    for (const trun of findAllBoxes(trafChildren, 'trun')) {
      if (trun.payloadStart + 8 > trun.end) continue;
      const trFlags =
        (bytes[trun.payloadStart + 1] << 16) |
        (bytes[trun.payloadStart + 2] << 8) |
        bytes[trun.payloadStart + 3];
      const sc = view.getUint32(trun.payloadStart + 4, false);
      const hasDur = (trFlags & 0x000100) !== 0;
      if (!hasDur) {
        if (tfhdDefaultDur > 0 && sc > 0) trafDur += BigInt(tfhdDefaultDur) * BigInt(sc);
        continue;
      }
      let off = trun.payloadStart + 8;
      if ((trFlags & 0x000001) !== 0) off += 4;
      if ((trFlags & 0x000004) !== 0) off += 4;
      const stride =
        4 +
        ((trFlags & 0x000200) !== 0 ? 4 : 0) +
        ((trFlags & 0x000400) !== 0 ? 4 : 0) +
        ((trFlags & 0x000800) !== 0 ? 4 : 0);
      const maxC = Math.min(sc, Math.floor((trun.end - off) / stride), 1_000_000);
      for (let i = 0; i < maxC; i++) {
        trafDur += BigInt(view.getUint32(off + i * stride, false));
      }
    }
    return trafDur;
  }
  return 0n;
}

export function createFmp4Muxer({ hasAudio = false, maxEndSec = null, maxDurationSec = null } = {}) {
  const hasMaxDuration = maxDurationSec !== null && maxDurationSec !== undefined && Number.isFinite(Number(maxDurationSec));
  const effMaxDurationSec = hasMaxDuration ? Math.max(0.05, Number(maxDurationSec)) : null;
  function resolveEffectiveMaxEndSec(baseOriginSec) {
    let limit = maxEndSec !== null && maxEndSec !== undefined && Number.isFinite(Number(maxEndSec))
      ? Number(maxEndSec)
      : null;
    if (effMaxDurationSec !== null && baseOriginSec !== null && Number.isFinite(baseOriginSec)) {
      const relLimit = baseOriginSec + effMaxDurationSec;
      limit = limit !== null ? Math.min(limit, relLimit) : relLimit;
    }
    return limit;
  }
  let videoInit = null;
  let initialVideoInit = null;
  let audioInit = null;
  let initialAudioInit = null;
  let incomingVideoTimescale = 0;
  let incomingVideoDefaultDur = 0;
  let incomingEmbeddedAudioTimescale = 0;
  let incomingEmbeddedAudioDefaultDur = 0;
  let incomingAudioTimescale = 0;
  let incomingAudioDefaultDur = 0;
  let effectiveAudioUsedInHeader = null;
  let headerEmitted = false;
  let initialHeaderTotalSize = 0;
  let mfraEmitted = false;
  let seenVideoKeyframe = false;
  let originSec = 0;
  let hasOrigin = false;
  let seqNum = 1;
  let outputByteOffset = 0;
  let videoSampleEntries = [];
  let activeVideoSampleDescIdx = 1;
  let stsdDirty = false;
  let maxVideoWidth = 0;
  let maxVideoHeight = 0;
  const fragSdiMap = new WeakMap();
  let videoDiscontinuityPending = false;
  let audioDiscontinuityPending = false;
  let videoDiscontinuityShiftTicks = 0n;
  let audioDiscontinuityShiftTicks = 0n;
  let lastVideoInEndTicks = null;
  let lastAudioInEndTicks = null;
  const pendingVideo = [];
  let pendingVideoBytes = 0;
  const pendingAudio = [];
  const preKeyframeBackup = [];
  const interleaveVideo = [];
  const interleaveAudio = [];
  const videoIndexEntries = [];
  const audioIndexEntries = [];
  const MAX_INDEX_ENTRIES = 100000;
  const MAX_PRE_KEYFRAME_WAIT = 24;
  const MAX_PREHEADER_VIDEO_FRAGS = 60;
  const MAX_PREHEADER_VIDEO_BYTES = 32 * 1024 * 1024;

  function registerVideoSampleEntry(entryInfo) {
    if (!entryInfo || !entryInfo.key) return activeVideoSampleDescIdx;
    const existingIdx = videoSampleEntries.findIndex((e) => e.key === entryInfo.key);
    if (existingIdx >= 0) {
      return existingIdx + 1;
    }
    const prevMaxW = maxVideoWidth;
    const prevMaxH = maxVideoHeight;
    videoSampleEntries.push(entryInfo);
    maxVideoWidth = Math.max(maxVideoWidth, entryInfo.width || 0);
    maxVideoHeight = Math.max(maxVideoHeight, entryInfo.height || 0);

    if (headerEmitted && videoSampleEntries.length > 1) {
      const candidateBase = buildCombinedInit(initialVideoInit, effectiveAudioUsedInHeader, {
        extraVideoSampleEntries: videoSampleEntries.slice(1).map((e) => e.entryBytes),
        maxWidth: maxVideoWidth,
        maxHeight: maxVideoHeight,
      });
      const rem = initialHeaderTotalSize - candidateBase.byteLength;
      if (rem === 0 || rem >= 8) {
        stsdDirty = true;
        return videoSampleEntries.length;
      }
      // Reserve exhausted — never emit a sample_description_index past stsd.entry_count
      videoSampleEntries.pop();
      maxVideoWidth = prevMaxW;
      maxVideoHeight = prevMaxH;
      return activeVideoSampleDescIdx;
    }

    return videoSampleEntries.length;
  }

  function detectInBandVideoSampleSwitch(frag, isMuxed) {
    if (!videoSampleEntries[0]?.isAvc) return null;
    const inBandPairs = scanInBandAvcSpsPps(frag.moof, frag.mdat, {
      videoTrackId: isMuxed ? (videoInit?.origTrackId || 1) : null,
      defaultSampleSize: videoInit?.defaultSampleSize || 0,
      naluLengthSize: videoSampleEntries[0].naluLengthSize || 4,
    });
    if (inBandPairs.length === 0) return null;

    let deferredIdx = null;
    for (const pair of inBandPairs) {
      const key = `avc:${bytesToHex(pair.sps)}:${bytesToHex(pair.pps)}`;
      const existingIdx = videoSampleEntries.findIndex((e) => e.key === key);
      let idx = existingIdx >= 0 ? existingIdx + 1 : 0;
      if (!idx) {
        const dims = parseAvcSpsDimensions(pair.sps);
        if (!dims) continue;
        const naluLen = videoSampleEntries[0].naluLengthSize || 4;
        const entryBytes = buildAvc1SampleEntry(pair.sps, pair.pps, dims.width, dims.height, naluLen);
        idx = registerVideoSampleEntry({
          key,
          entryBytes,
          width: dims.width,
          height: dims.height,
          naluLengthSize: naluLen,
          isAvc: true,
        });
      }
      if (idx && idx !== activeVideoSampleDescIdx) {
        if (pair.sampleIndex === 0) {
          activeVideoSampleDescIdx = idx;
          deferredIdx = null;
        } else {
          deferredIdx = idx;
        }
      }
    }
    return deferredIdx;
  }

  function isSyncVideoFrag(frag) {
    if (!frag?.moof) return false;
    const vTrackId = isMuxedSingleStream() ? (videoInit.origTrackId || 1) : null;
    const defFlags = videoInit?.defaultSampleFlags || null;
    return isVideoFragmentSyncStart(frag.moof, {
      videoTrackId: vTrackId,
      defaultSampleFlags: defFlags,
    });
  }

  function emitChunk(chunk, outList) {
    outList.push(chunk);
    outputByteOffset += chunk.byteLength;
  }

  function computeSec(frag, timescale, targetTrackId = null) {
    if (!timescale || timescale <= 0) return null;
    const t =
      targetTrackId !== null
        ? readFragmentDecodeTimeForTrack(frag.moof, targetTrackId)
        : readFragmentDecodeTime(frag.moof);
    if (t === null) return null;
    return Number(t) / timescale;
  }

  function computeRebaseTicks(timescale) {
    if (!hasOrigin || originSec <= 0 || !timescale || timescale <= 0) return 0n;
    return BigInt(Math.max(0, Math.round(originSec * timescale)));
  }

  function isMuxedSingleStream() {
    return Boolean(!audioInit && videoInit?.embeddedAudio);
  }

  function computeMuxedFragSec(frag) {
    if (!videoInit || !frag?.moof) return null;
    const vOrig = videoInit.origTrackId || 1;
    const vSec = computeSec(frag, videoInit.timescale, vOrig);
    if (vSec !== null) return vSec;
    if (videoInit.embeddedAudio) {
      const aOrig = videoInit.embeddedAudio.origTrackId || 2;
      const aSec = computeSec(frag, videoInit.embeddedAudio.timescale, aOrig);
      if (aSec !== null) return aSec;
    }
    return computeSec(frag, videoInit.timescale, null);
  }

  function isPureEmbeddedAudioFrag(frag) {
    if (!isMuxedSingleStream() || !frag?.moof) return false;
    const aOrig = videoInit.embeddedAudio.origTrackId || 2;
    const tids = readFragmentTrackIds(frag.moof);
    return tids.length === 1 && tids[0] === aOrig;
  }

  function buildEmbeddedTrackMap() {
    if (!isMuxedSingleStream()) return null;
    const vOrig = videoInit.origTrackId || 1;
    const aOrig = videoInit.embeddedAudio.origTrackId || 2;
    return new Map([
      [vOrig, { trackId: 1, rebaseTicks: computeRebaseTicks(videoInit.timescale) }],
      [aOrig, { trackId: 2, rebaseTicks: computeRebaseTicks(videoInit.embeddedAudio.timescale) }],
    ]);
  }

  function emitFragment(frag, trackId, timescale, outList, queuedSdi = null) {
    const moofOffset = BigInt(outputByteOffset);
    const fragBaseSdi = queuedSdi !== null ? queuedSdi : (fragSdiMap.get(frag) || activeVideoSampleDescIdx);
    if (trackId === 1 && isMuxedSingleStream()) {
      let effectiveFrag = frag;
      if (isPureEmbeddedAudioFrag(frag) && (hasOrigin || maxEndSec !== null)) {
        const trimmed = trimMp4AudioFragment(frag, videoInit.embeddedAudio, {
          minSec: hasOrigin ? originSec : null,
          maxSec: resolveEffectiveMaxEndSec(hasOrigin ? originSec : null),
        });
        if (!trimmed) return;
        effectiveFrag = trimmed;
      }
      const prevSdiBeforeInBand = activeVideoSampleDescIdx;
      const deferredIdx = isPureEmbeddedAudioFrag(effectiveFrag)
        ? null
        : detectInBandVideoSampleSwitch(effectiveFrag, true);
      const effectiveSdi = activeVideoSampleDescIdx !== prevSdiBeforeInBand ? activeVideoSampleDescIdx : fragBaseSdi;
      const trackMap = buildEmbeddedTrackMap();
      const chunk = patchFragment(effectiveFrag.moof, effectiveFrag.mdat, {
        trackId: 1,
        seqNum: seqNum++,
        rebaseTicks: computeRebaseTicks(videoInit.timescale),
        moofFileOffset: outputByteOffset,
        trackMap,
        smoothVideoDurations: true,
        videoTimescale: videoInit.timescale || 0,
        videoSampleDescIndex: effectiveSdi,
      });
      if (deferredIdx !== null) {
        activeVideoSampleDescIdx = deferredIdx;
      }
      const [patchedMoofBox] = parseBoxes(chunk);
      const patchedMoof = patchedMoofBox
        ? chunk.subarray(patchedMoofBox.start, patchedMoofBox.end)
        : frag.moof;
      const tids = readFragmentTrackIds(patchedMoof);
      const hasV = tids.includes(1) || tids.length === 0;
      const aTrafIdx = tids.indexOf(2);
      const hasA = aTrafIdx >= 0;
      let syncInfo = null;

      if (hasV) {
        const rebasedV = readFragmentDecodeTimeForTrack(patchedMoof, 1) ?? 0n;
        syncInfo = findFirstSyncSampleInMoof(patchedMoof, {
          videoTrackId: 1,
          defaultSampleDuration: videoInit?.defaultSampleDuration || 0,
          defaultSampleFlags: videoInit?.defaultSampleFlags || null,
        });
        if (
          videoIndexEntries.length < MAX_INDEX_ENTRIES &&
          (videoIndexEntries.length === 0 || syncInfo.found)
        ) {
          const vTrafIdx = tids.indexOf(1);
          videoIndexEntries.push({
            time: rebasedV + (syncInfo.found ? syncInfo.sampleTimeOffsetTicks : 0n),
            moofOffset,
            trafNumber: syncInfo.found ? syncInfo.trafNumber : (vTrafIdx >= 0 ? vTrafIdx + 1 : 1),
            trunNumber: syncInfo.found ? syncInfo.trunNumber : 1,
            sampleNumber: syncInfo.found ? syncInfo.sampleNumber : 1,
          });
        }
      }

      if (
        hasA &&
        audioIndexEntries.length < MAX_INDEX_ENTRIES &&
        (audioIndexEntries.length === 0 || !hasV || Boolean(syncInfo?.found))
      ) {
        const rebasedA = readFragmentDecodeTimeForTrack(patchedMoof, 2) ?? 0n;
        audioIndexEntries.push({
          time: rebasedA,
          moofOffset,
          trafNumber: aTrafIdx + 1,
          trunNumber: 1,
          sampleNumber: 1,
        });
      }

      emitChunk(chunk, outList);
      return;
    }

    const prevSdiBeforeInBand = activeVideoSampleDescIdx;
    const deferredIdx = trackId === 1 ? detectInBandVideoSampleSwitch(frag, false) : null;
    const effectiveSdi =
      trackId === 1
        ? (activeVideoSampleDescIdx !== prevSdiBeforeInBand ? activeVideoSampleDescIdx : fragBaseSdi)
        : 1;
    const rebaseTicks = computeRebaseTicks(timescale);
    const chunk = patchFragment(frag.moof, frag.mdat, {
      trackId,
      seqNum: seqNum++,
      rebaseTicks,
      expectedOrigTrackId: trackId === 1 ? (videoInit?.origTrackId || null) : (audioInit?.origTrackId || null),
      moofFileOffset: outputByteOffset,
      smoothVideoDurations: trackId === 1,
      videoTimescale: trackId === 1 ? (videoInit?.timescale || timescale || 0) : 0,
      videoSampleDescIndex: effectiveSdi,
    });
    if (deferredIdx !== null) {
      activeVideoSampleDescIdx = deferredIdx;
    }
    const [patchedMoofBox] = parseBoxes(chunk);
    const patchedMoof = patchedMoofBox
      ? chunk.subarray(patchedMoofBox.start, patchedMoofBox.end)
      : frag.moof;

    if (trackId === 1) {
      const rebasedTime = readFragmentDecodeTimeForTrack(patchedMoof, 1) ?? 0n;
      const syncInfo = findFirstSyncSampleInMoof(patchedMoof, {
        videoTrackId: 1,
        defaultSampleDuration: videoInit?.defaultSampleDuration || 0,
        defaultSampleFlags: videoInit?.defaultSampleFlags || null,
      });
      if (
        videoIndexEntries.length < MAX_INDEX_ENTRIES &&
        (videoIndexEntries.length === 0 || syncInfo.found)
      ) {
        videoIndexEntries.push({
          time: rebasedTime + (syncInfo.found ? syncInfo.sampleTimeOffsetTicks : 0n),
          moofOffset,
          trafNumber: syncInfo.found ? syncInfo.trafNumber : 1,
          trunNumber: syncInfo.found ? syncInfo.trunNumber : 1,
          sampleNumber: syncInfo.found ? syncInfo.sampleNumber : 1,
        });
      }
    } else {
      const rebasedTime = readFragmentDecodeTimeForTrack(patchedMoof, trackId) ?? 0n;
      if (audioIndexEntries.length < MAX_INDEX_ENTRIES) {
        audioIndexEntries.push({
          time: rebasedTime,
          moofOffset,
          trafNumber: 1,
          trunNumber: 1,
          sampleNumber: 1,
        });
      }
    }
    emitChunk(chunk, outList);
  }

  function drainInterleaved(out, forceAll = false) {
    if (!videoInit) return;
    const vScale = videoInit.timescale || 0;
    const aScale = audioInit?.timescale || 0;

    while (interleaveVideo.length > 0 && interleaveAudio.length > 0) {
      const vHead = interleaveVideo[0];
      const aHead = interleaveAudio[0];
      if (vHead.ts <= aHead.ts + 0.05) {
        interleaveVideo.shift();
        emitFragment(vHead.frag, 1, vScale, out, vHead.sdi ?? null);
      } else {
        interleaveAudio.shift();
        emitFragment(aHead.frag, 2, aScale, out);
      }
    }

    if (!forceAll) {
      while (interleaveVideo.length > 6 && interleaveAudio.length === 0) {
        const v = interleaveVideo.shift();
        emitFragment(v.frag, 1, vScale, out, v.sdi ?? null);
      }
      while (interleaveAudio.length > 12 && interleaveVideo.length === 0) {
        const a = interleaveAudio.shift();
        emitFragment(a.frag, 2, aScale, out);
      }
      return;
    }

    while (interleaveVideo.length > 0) {
      const v = interleaveVideo.shift();
      emitFragment(v.frag, 1, vScale, out, v.sdi ?? null);
    }
    while (interleaveAudio.length > 0) {
      const a = interleaveAudio.shift();
      emitFragment(a.frag, 2, aScale, out);
    }
  }

  function tryEmitHeaderAndPending(allowVideoOnly = false) {
    const out = [];
    if (headerEmitted || !videoInit) return out;

    if (!seenVideoKeyframe) {
      const muxedSingle = isMuxedSingleStream();
      if (pendingVideo.length > 0) {
        if (muxedSingle) {
          const videoBearing = [];
          const pureAudio = [];
          for (const f of pendingVideo) {
            if (isPureEmbeddedAudioFrag(f)) pureAudio.push(f);
            else videoBearing.push(f);
          }
          videoBearing.sort((a, b) => (computeMuxedFragSec(a) ?? 0) - (computeMuxedFragSec(b) ?? 0));
          const kfIdx = videoBearing.findIndex((f) => isSyncVideoFrag(f));
          if (kfIdx >= 0) {
            seenVideoKeyframe = true;
            const keptVideo = videoBearing.slice(kfIdx);
            const firstVSec = computeMuxedFragSec(keptVideo[0]);
            const keptAudio = [];
            for (const af of pureAudio) {
              const trimmed =
                firstVSec !== null && videoInit.embeddedAudio?.timescale > 0
                  ? trimMp4AudioFragment(af, videoInit.embeddedAudio, {
                      minSec: firstVSec,
                      maxSec: resolveEffectiveMaxEndSec(firstVSec),
                    })
                  : af;
              if (trimmed) keptAudio.push(trimmed);
            }
            pendingVideo.length = 0;
            pendingVideo.push(...keptVideo, ...keptAudio);
            pendingVideo.sort((a, b) => (computeMuxedFragSec(a) ?? 0) - (computeMuxedFragSec(b) ?? 0));
            pendingVideoBytes = pendingVideo.reduce((sum, f) => sum + (f.moof?.byteLength || 0) + (f.mdat?.byteLength || 0), 0);
            preKeyframeBackup.length = 0;
          } else {
            preKeyframeBackup.push(...pendingVideo);
            pendingVideo.length = 0;
            pendingVideoBytes = 0;
          }
        } else {
          pendingVideo.sort(
            (a, b) =>
              (computeSec(a, videoInit.timescale, null) ?? 0) -
              (computeSec(b, videoInit.timescale, null) ?? 0)
          );
          const kfIdx = pendingVideo.findIndex((f) => isSyncVideoFrag(f));
          if (kfIdx >= 0) {
            seenVideoKeyframe = true;
            if (kfIdx > 0) pendingVideo.splice(0, kfIdx);
            pendingVideoBytes = pendingVideo.reduce((sum, f) => sum + (f.moof?.byteLength || 0) + (f.mdat?.byteLength || 0), 0);
            preKeyframeBackup.length = 0;
          } else {
            preKeyframeBackup.push(...pendingVideo);
            pendingVideo.length = 0;
            pendingVideoBytes = 0;
          }
        }
      }

      if (!seenVideoKeyframe) {
        if ((allowVideoOnly && preKeyframeBackup.length > 0) || preKeyframeBackup.length >= MAX_PRE_KEYFRAME_WAIT) {
          seenVideoKeyframe = true;
          pendingVideo.push(...preKeyframeBackup);
          preKeyframeBackup.length = 0;
        } else {
          if (preKeyframeBackup.length > 0 && pendingAudio.length > 64) {
            pendingAudio.splice(0, pendingAudio.length - 32);
          }
          return out;
        }
      }
    }

    if (pendingVideo.length === 0) return out;

    const muxedSingleNow = isMuxedSingleStream();
    const useAudio = Boolean(hasAudio && audioInit && pendingAudio.length > 0);
    if (hasAudio && !useAudio && !muxedSingleNow && !allowVideoOnly) {
      return out;
    }
    if (muxedSingleNow) {
      pendingVideo.sort((a, b) => (computeMuxedFragSec(a) ?? 0) - (computeMuxedFragSec(b) ?? 0));
    } else {
      pendingVideo.sort(
        (a, b) =>
          (computeSec(a, videoInit.timescale, null) ?? 0) -
          (computeSec(b, videoInit.timescale, null) ?? 0)
      );
    }
    const firstVideoFrag = muxedSingleNow
      ? (pendingVideo.find((f) => !isPureEmbeddedAudioFrag(f)) || pendingVideo[0])
      : pendingVideo[0];
    const firstVideoSec = muxedSingleNow
      ? computeMuxedFragSec(firstVideoFrag)
      : computeSec(firstVideoFrag, videoInit.timescale, null);

    if (useAudio) {
      pendingAudio.sort((a, b) => (computeSec(a, audioInit.timescale) ?? 0) - (computeSec(b, audioInit.timescale) ?? 0));
      if (firstVideoSec !== null && audioInit.timescale > 0) {
        const effMaxEnd = resolveEffectiveMaxEndSec(firstVideoSec);
        const trimmedAudio = [];
        for (const aFrag of pendingAudio) {
          const trimmed = trimMp4AudioFragment(aFrag, audioInit, {
            minSec: firstVideoSec,
            maxSec: effMaxEnd,
          });
          if (trimmed) trimmedAudio.push(trimmed);
        }
        pendingAudio.length = 0;
        pendingAudio.push(...trimmedAudio);
        if (pendingAudio.length === 0 && !allowVideoOnly) {
          return out;
        }
      }
    }

    const effectiveUseAudio = Boolean(hasAudio && audioInit && pendingAudio.length > 0);
    if (!effectiveUseAudio && isMuxedSingleStream()) {
      const vOrig = videoInit.origTrackId || 1;
      const aOrig = videoInit.embeddedAudio.origTrackId || 2;
      const firstMuxVideoSec = computeSec(firstVideoFrag, videoInit.timescale, vOrig);
      const firstEmbAudioSec = computeSec(firstVideoFrag, videoInit.embeddedAudio.timescale, aOrig);
      if (firstMuxVideoSec !== null && firstEmbAudioSec !== null) {
        originSec = Math.min(firstMuxVideoSec, firstEmbAudioSec);
        hasOrigin = true;
      } else if (firstMuxVideoSec !== null || firstEmbAudioSec !== null) {
        originSec = firstMuxVideoSec !== null ? firstMuxVideoSec : firstEmbAudioSec;
        hasOrigin = true;
      } else if (firstVideoSec !== null) {
        originSec = firstVideoSec;
        hasOrigin = true;
      } else {
        originSec = 0;
        hasOrigin = false;
      }
    } else if (firstVideoSec !== null) {
      originSec = firstVideoSec;
      hasOrigin = true;
    } else if (effectiveUseAudio) {
      const firstAudioSec = computeSec(pendingAudio[0], audioInit.timescale);
      originSec = firstAudioSec !== null ? firstAudioSec : 0;
      hasOrigin = firstAudioSec !== null;
    } else {
      originSec = 0;
      hasOrigin = false;
    }

    if (!initialVideoInit) initialVideoInit = videoInit;
    effectiveAudioUsedInHeader = effectiveUseAudio ? audioInit : null;
    if (videoSampleEntries.length === 0) {
      const primaryInfo = extractPrimarySampleEntryInfo(initialVideoInit.trak);
      if (primaryInfo) {
        registerVideoSampleEntry(primaryInfo);
      }
    }
    const preHeaderExtraEntries = videoSampleEntries.slice(1).map((e) => e.entryBytes);
    const baseInit = buildCombinedInit(initialVideoInit, effectiveAudioUsedInHeader, {
      extraVideoSampleEntries: preHeaderExtraEntries,
      maxWidth: maxVideoWidth,
      maxHeight: maxVideoHeight,
    });
    const initChunk = concatBytes([baseInit, buildFreeBox(INIT_HEADER_RESERVE_BYTES)]);
    initialHeaderTotalSize = initChunk.byteLength;
    emitChunk(initChunk, out);
    headerEmitted = true;

    let vi = 0;
    let ai = 0;
    while (vi < pendingVideo.length && (!effectiveUseAudio || ai < pendingAudio.length)) {
      if (!effectiveUseAudio) {
        emitFragment(pendingVideo[vi++], 1, videoInit.timescale, out);
        continue;
      }
      const vTs = computeSec(pendingVideo[vi], videoInit.timescale) ?? 0;
      const aTs = computeSec(pendingAudio[ai], audioInit.timescale) ?? 0;
      if (vTs <= aTs + 0.05) {
        emitFragment(pendingVideo[vi++], 1, videoInit.timescale, out);
      } else {
        emitFragment(pendingAudio[ai++], 2, audioInit.timescale, out);
      }
    }
    while (vi < pendingVideo.length) {
      emitFragment(pendingVideo[vi++], 1, videoInit.timescale, out);
    }
    if (effectiveUseAudio) {
      while (ai < pendingAudio.length) {
        emitFragment(pendingAudio[ai++], 2, audioInit.timescale, out);
      }
    }

    pendingVideo.length = 0;
    pendingVideoBytes = 0;
    pendingAudio.length = 0;
    return out;
  }

  return {
    notifyDiscontinuity(track = 'both') {
      if (track === 'both' || track === 'video') videoDiscontinuityPending = true;
      if (track === 'both' || track === 'audio') audioDiscontinuityPending = true;
    },
    setVideoInit(buf) {
      const parsed = parseInitSegment(buf);
      incomingVideoTimescale = Number(parsed?.timescale) || 0;
      incomingVideoDefaultDur = Number(parsed?.defaultSampleDuration) || 0;
      incomingEmbeddedAudioTimescale = Number(parsed?.embeddedAudio?.timescale) || 0;
      incomingEmbeddedAudioDefaultDur = Number(parsed?.embeddedAudio?.defaultSampleDuration) || 0;
      if (!headerEmitted) {
        if (pendingVideo.length === 0 && preKeyframeBackup.length === 0) {
          videoInit = parsed;
          initialVideoInit = parsed;
          videoSampleEntries = [];
          activeVideoSampleDescIdx = 1;
          maxVideoWidth = 0;
          maxVideoHeight = 0;
          const primaryInfo = extractPrimarySampleEntryInfo(parsed.trak);
          if (primaryInfo) {
            registerVideoSampleEntry(primaryInfo);
          }
        } else {
          if (!initialVideoInit) initialVideoInit = videoInit || parsed;
          const lockedVScale = (initialVideoInit || videoInit)?.timescale || parsed.timescale;
          const lockedEmbAudioScale =
            (initialVideoInit || videoInit)?.embeddedAudio?.timescale || parsed.embeddedAudio?.timescale || 0;
          videoInit = {
            ...parsed,
            timescale: lockedVScale,
            embeddedAudio: parsed.embeddedAudio
              ? { ...parsed.embeddedAudio, timescale: lockedEmbAudioScale || parsed.embeddedAudio.timescale }
              : parsed.embeddedAudio,
          };
          const entryInfo = extractPrimarySampleEntryInfo(parsed.trak);
          if (entryInfo) {
            activeVideoSampleDescIdx = registerVideoSampleEntry(entryInfo);
          }
        }
        return;
      }
      const lockedVScale = (initialVideoInit || videoInit)?.timescale || parsed.timescale;
      const lockedEmbAudioScale =
        (initialVideoInit || videoInit)?.embeddedAudio?.timescale || parsed.embeddedAudio?.timescale || 0;
      videoInit = {
        ...parsed,
        timescale: lockedVScale,
        embeddedAudio: parsed.embeddedAudio
          ? { ...parsed.embeddedAudio, timescale: lockedEmbAudioScale || parsed.embeddedAudio.timescale }
          : parsed.embeddedAudio,
      };
      const entryInfo = extractPrimarySampleEntryInfo(parsed.trak);
      if (entryInfo) {
        activeVideoSampleDescIdx = registerVideoSampleEntry(entryInfo);
      }
    },
    setAudioInit(buf) {
      const parsed = parseInitSegment(buf);
      incomingAudioTimescale = Number(parsed?.timescale) || 0;
      incomingAudioDefaultDur = Number(parsed?.defaultSampleDuration) || 0;
      if (!headerEmitted && pendingAudio.length === 0) {
        initialAudioInit = parsed;
        audioInit = parsed;
        return;
      }
      const lockedAScale = (initialAudioInit || audioInit)?.timescale || parsed?.timescale || 0;
      audioInit = parsed ? { ...parsed, timescale: lockedAScale || parsed.timescale } : parsed;
    },
    getUpdatedInitSegment() {
      if (!headerEmitted || !stsdDirty || !initialVideoInit || videoSampleEntries.length <= 1) {
        return null;
      }
      const extraVideoSampleEntries = videoSampleEntries.slice(1).map((e) => e.entryBytes);
      const updatedBase = buildCombinedInit(initialVideoInit, effectiveAudioUsedInHeader, {
        extraVideoSampleEntries,
        maxWidth: maxVideoWidth,
        maxHeight: maxVideoHeight,
      });
      const rem = initialHeaderTotalSize - updatedBase.byteLength;
      if (rem === 0) return updatedBase;
      if (rem >= 8) return concatBytes([updatedBase, buildFreeBox(rem)]);
      return null;
    },
    disableAudio() {
      hasAudio = false;
      audioInit = null;
      initialAudioInit = null;
      incomingAudioTimescale = 0;
      incomingAudioDefaultDur = 0;
      pendingAudio.length = 0;
      interleaveAudio.length = 0;
      if (!headerEmitted && videoInit && pendingVideo.length > 0) {
        return tryEmitHeaderAndPending(true);
      }
      return [];
    },
    hasAudioTrack() {
      return Boolean((hasAudio && audioInit) || (!audioInit && videoInit?.embeddedAudio));
    },
    pushVideoSegment(buf) {
      const rawFrags = extractFragments(buf);
      if (rawFrags.length === 0) return [];
      const sdiAtArrival = activeVideoSampleDescIdx;
      const muxedSingle = isMuxedSingleStream();
      const vScale = videoInit?.timescale || 90000;
      const vDefDur = BigInt(videoInit?.defaultSampleDuration || 3000);
      const aEmb = muxedSingle ? videoInit.embeddedAudio : null;
      const vOrig = videoInit?.origTrackId || 1;
      const aOrig = aEmb?.origTrackId || 2;
      const aScale = aEmb?.timescale || 48000;
      const aDefDur = BigInt(aEmb?.defaultSampleDuration || 1024);

      const frags = [];
      for (const rawFrag of rawFrags) {
        let frag = rawFrag;
        if (incomingVideoTimescale > 0 && vScale > 0 && incomingVideoTimescale !== vScale) {
          frag = rescaleFragmentTimescale(frag, incomingVideoTimescale, vScale, {
            targetTrackId: muxedSingle ? vOrig : null,
            defaultSampleDuration: incomingVideoDefaultDur,
          });
        }
        if (
          muxedSingle &&
          aEmb &&
          incomingEmbeddedAudioTimescale > 0 &&
          aScale > 0 &&
          incomingEmbeddedAudioTimescale !== aScale
        ) {
          frag = rescaleFragmentTimescale(frag, incomingEmbeddedAudioTimescale, aScale, {
            targetTrackId: aOrig,
            defaultSampleDuration: incomingEmbeddedAudioDefaultDur,
          });
        }
        if (muxedSingle) {
          const shifts = new Map();
          const rawVTfdt = readFragmentDecodeTimeForTrack(frag.moof, vOrig);
          if (rawVTfdt !== null) {
            const vDur = readFragmentDurationForTrack(frag.moof, vOrig, Number(vDefDur));
            const candV = rawVTfdt + videoDiscontinuityShiftTicks;
            if (
              videoDiscontinuityPending ||
              (lastVideoInEndTicks !== null && candV + BigInt(Math.max(1, vScale)) < lastVideoInEndTicks)
            ) {
              if (lastVideoInEndTicks !== null) {
                videoDiscontinuityShiftTicks = lastVideoInEndTicks - rawVTfdt;
              }
              videoDiscontinuityPending = false;
            }
            const effV = rawVTfdt + videoDiscontinuityShiftTicks;
            const endV = effV + (vDur > 0n ? vDur : vDefDur);
            if (lastVideoInEndTicks === null || endV > lastVideoInEndTicks) lastVideoInEndTicks = endV;
            if (videoDiscontinuityShiftTicks !== 0n) shifts.set(vOrig, videoDiscontinuityShiftTicks);
          }
          const rawATfdt = readFragmentDecodeTimeForTrack(frag.moof, aOrig);
          if (rawATfdt !== null) {
            const aDur = readFragmentDurationForTrack(frag.moof, aOrig, Number(aDefDur));
            const candA = rawATfdt + audioDiscontinuityShiftTicks;
            if (
              audioDiscontinuityPending ||
              (lastAudioInEndTicks !== null && candA + BigInt(Math.max(1, aScale)) < lastAudioInEndTicks)
            ) {
              if (lastAudioInEndTicks !== null) {
                audioDiscontinuityShiftTicks = lastAudioInEndTicks - rawATfdt;
              }
              audioDiscontinuityPending = false;
            }
            const effA = rawATfdt + audioDiscontinuityShiftTicks;
            const endA = effA + (aDur > 0n ? aDur : aDefDur);
            if (lastAudioInEndTicks === null || endA > lastAudioInEndTicks) lastAudioInEndTicks = endA;
            if (audioDiscontinuityShiftTicks !== 0n) shifts.set(aOrig, audioDiscontinuityShiftTicks);
          }
          if (shifts.size > 0) {
            frag = shiftMuxerFragmentDecodeTime(frag, shifts, 0n);
          }
        } else {
          const rawVTfdt = readFragmentDecodeTime(frag.moof);
          if (rawVTfdt !== null) {
            const vDur = readFragmentDurationTicks(frag.moof, Number(vDefDur));
            const candV = rawVTfdt + videoDiscontinuityShiftTicks;
            if (
              videoDiscontinuityPending ||
              (lastVideoInEndTicks !== null && candV + BigInt(Math.max(1, vScale)) < lastVideoInEndTicks)
            ) {
              if (lastVideoInEndTicks !== null) {
                videoDiscontinuityShiftTicks = lastVideoInEndTicks - rawVTfdt;
              }
              videoDiscontinuityPending = false;
            }
            const effV = rawVTfdt + videoDiscontinuityShiftTicks;
            const endV = effV + (vDur > 0n ? vDur : vDefDur);
            if (lastVideoInEndTicks === null || endV > lastVideoInEndTicks) lastVideoInEndTicks = endV;
            if (videoDiscontinuityShiftTicks !== 0n) {
              frag = shiftMuxerFragmentDecodeTime(frag, null, videoDiscontinuityShiftTicks);
            }
          }
        }
        fragSdiMap.set(frag, sdiAtArrival);
        frags.push(frag);
      }

      if (!headerEmitted) {
        pendingVideo.push(...frags);
        for (const f of frags) {
          pendingVideoBytes += (f.moof?.byteLength || 0) + (f.mdat?.byteLength || 0);
        }
        const waitTimedOut =
          hasAudio &&
          pendingAudio.length === 0 &&
          (pendingVideo.length >= MAX_PREHEADER_VIDEO_FRAGS || pendingVideoBytes >= MAX_PREHEADER_VIDEO_BYTES);
        if (waitTimedOut) {
          const out = tryEmitHeaderAndPending(true);
          if (headerEmitted) {
            hasAudio = false;
            pendingVideoBytes = 0;
          }
          return out;
        }
        return tryEmitHeaderAndPending(false);
      }
      const out = [];
      if (hasAudio && audioInit) {
        for (const frag of frags) {
          interleaveVideo.push({
            frag,
            ts: computeSec(frag, videoInit?.timescale || 0) ?? 0,
            sdi: sdiAtArrival,
          });
        }
        drainInterleaved(out, false);
        return out;
      }
      for (const frag of frags) {
        emitFragment(frag, 1, videoInit?.timescale || 0, out, sdiAtArrival);
      }
      return out;
    },
    pushAudioSegment(buf) {
      if (!hasAudio) return [];
      const rawFrags = extractFragments(buf);
      if (rawFrags.length === 0) return [];
      const aScale = audioInit?.timescale || 48000;
      const aDefDur = BigInt(audioInit?.defaultSampleDuration || 1024);
      const frags = [];
      for (const rawFrag of rawFrags) {
        let frag = rawFrag;
        if (incomingAudioTimescale > 0 && aScale > 0 && incomingAudioTimescale !== aScale) {
          frag = rescaleFragmentTimescale(frag, incomingAudioTimescale, aScale, {
            defaultSampleDuration: incomingAudioDefaultDur,
          });
        }
        const rawATfdt = readFragmentDecodeTime(frag.moof);
        if (rawATfdt !== null) {
          const aDur = readFragmentDurationTicks(frag.moof, Number(aDefDur));
          const candA = rawATfdt + audioDiscontinuityShiftTicks;
          if (
            audioDiscontinuityPending ||
            (lastAudioInEndTicks !== null && candA + BigInt(Math.max(1, aScale)) < lastAudioInEndTicks)
          ) {
            if (lastAudioInEndTicks !== null) {
              audioDiscontinuityShiftTicks = lastAudioInEndTicks - rawATfdt;
            }
            audioDiscontinuityPending = false;
          }
          const effA = rawATfdt + audioDiscontinuityShiftTicks;
          const endA = effA + (aDur > 0n ? aDur : aDefDur);
          if (lastAudioInEndTicks === null || endA > lastAudioInEndTicks) lastAudioInEndTicks = endA;
          if (audioDiscontinuityShiftTicks !== 0n) {
            frag = shiftMuxerFragmentDecodeTime(frag, null, audioDiscontinuityShiftTicks);
          }
        }
        frags.push(frag);
      }
      if (!headerEmitted) {
        if (pendingAudio.length < 180) {
          pendingAudio.push(...frags);
        }
        return tryEmitHeaderAndPending(false);
      }
      const out = [];
      if (!audioInit) return out;
      const effMaxEnd = resolveEffectiveMaxEndSec(hasOrigin ? originSec : null);
      for (const shiftedFrag of frags) {
        const frag =
          audioInit.timescale > 0 && (hasOrigin || effMaxEnd !== null)
            ? trimMp4AudioFragment(shiftedFrag, audioInit, {
                minSec: hasOrigin ? originSec : null,
                maxSec: effMaxEnd,
              })
            : shiftedFrag;
        if (!frag) continue;
        interleaveAudio.push({ frag, ts: computeSec(frag, audioInit.timescale || 0) ?? 0 });
      }
      drainInterleaved(out, false);
      return out;
    },
    flushPending() {
      const out = [];
      if (!headerEmitted) {
        out.push(...tryEmitHeaderAndPending(true));
      }
      if (headerEmitted) {
        drainInterleaved(out, true);
        if (!mfraEmitted && (videoIndexEntries.length > 0 || audioIndexEntries.length > 0)) {
          mfraEmitted = true;
          emitChunk(buildMfraBox(videoIndexEntries, audioIndexEntries), out);
        }
      }
      return out;
    },
  };
}

export function createAudioOnlyFmp4Muxer({ minSec = null, maxSec = null, relativeToFirstFragment = false } = {}) {
  let audioInit = null;
  let origAudioTrackId = null;
  let incomingAudioTimescale = 0;
  let incomingAudioDefaultDur = 0;
  let headerEmitted = false;
  let mfraEmitted = false;
  let originTicks = 0n;
  let hasOrigin = false;
  let rawOriginSec = null;
  let audioDiscontinuityPending = false;
  let audioDiscontinuityShiftTicks = 0n;
  let lastAudioInEndTicks = null;
  let seqNum = 1;
  let outputByteOffset = 0;
  const indexEntries = [];
  const MAX_INDEX_ENTRIES = 100000;

  function emitChunk(chunk, outList) {
    outList.push(chunk);
    outputByteOffset += chunk.byteLength;
  }

  function buildCleanTfhdBox({
    trackId,
    hasSampleDescIdx = false,
    sampleDescIdx = 1,
    hasDefDur = false,
    defDur = 0,
    hasDefSize = false,
    defSize = 0,
    hasDefFlags = false,
    defFlags = 0,
  }) {
    let flags = 0x020000; // default-base-is-moof (never base-data-offset-present)
    let bodyLen = 8;
    if (hasSampleDescIdx) {
      flags |= 0x000002;
      bodyLen += 4;
    }
    if (hasDefDur) {
      flags |= 0x000008;
      bodyLen += 4;
    }
    if (hasDefSize) {
      flags |= 0x000010;
      bodyLen += 4;
    }
    if (hasDefFlags) {
      flags |= 0x000020;
      bodyLen += 4;
    }
    const payload = new Uint8Array(bodyLen);
    const pv = makeView(payload);
    payload[0] = 0;
    payload[1] = (flags >>> 16) & 0xff;
    payload[2] = (flags >>> 8) & 0xff;
    payload[3] = flags & 0xff;
    pv.setUint32(4, trackId >>> 0, false);
    let pOff = 8;
    if (hasSampleDescIdx) {
      pv.setUint32(pOff, sampleDescIdx >>> 0, false);
      pOff += 4;
    }
    if (hasDefDur) {
      pv.setUint32(pOff, defDur >>> 0, false);
      pOff += 4;
    }
    if (hasDefSize) {
      pv.setUint32(pOff, defSize >>> 0, false);
      pOff += 4;
    }
    if (hasDefFlags) {
      pv.setUint32(pOff, defFlags >>> 0, false);
      pOff += 4;
    }
    return buildBox('tfhd', [payload]);
  }

  function extractSingleAudioTrackFrag(frag) {
    if (!origAudioTrackId || !frag?.moof || !frag?.mdat) return frag;
    const moof = toUint8Array(frag.moof);
    const mdat = toUint8Array(frag.mdat);
    const [moofBox] = parseBoxes(moof);
    const [mdatBox] = parseBoxes(mdat);
    if (!moofBox || !mdatBox) return null;

    const view = makeView(moof);
    const moofChildren = parseBoxes(moof, moofBox.payloadStart, moofBox.end);
    const mfhd = findBox(moofChildren, 'mfhd');
    const trafs = findAllBoxes(moofChildren, 'traf');
    if (!mfhd || trafs.length === 0) return null;

    if (trafs.length === 1) {
      const tc = parseBoxes(moof, trafs[0].payloadStart, trafs[0].end);
      const tfhd = findBox(tc, 'tfhd');
      if (!tfhd || tfhd.payloadStart + 8 > tfhd.end) return null;
      const tid = view.getUint32(tfhd.payloadStart + 4, false);
      if (tid !== origAudioTrackId) return null;
      const tfFlags =
        (moof[tfhd.payloadStart + 1] << 16) |
        (moof[tfhd.payloadStart + 2] << 8) |
        moof[tfhd.payloadStart + 3];
      if ((tfFlags & 0x000001) === 0) {
        return frag;
      }
      // Fall through to rebuild tfhd cleanly when base-data-offset-present (0x000001) is set
    }

    const mdatPayloadLen = Math.max(0, mdatBox.end - mdatBox.payloadStart);
    const resolvedRunsByTraf = resolveMoofTrunMdatOffsets(
      moof,
      mdat,
      trafs,
      new Map([[origAudioTrackId, audioInit?.defaultSampleSize || 0]])
    );
    if (!resolvedRunsByTraf) return null;
    let matchedAudio = null;

    for (const traf of trafs) {
      const tc = parseBoxes(moof, traf.payloadStart, traf.end);
      const tfhd = findBox(tc, 'tfhd');
      if (!tfhd || tfhd.payloadStart + 8 > tfhd.end) continue;

      const tfFlags =
        (moof[tfhd.payloadStart + 1] << 16) |
        (moof[tfhd.payloadStart + 2] << 8) |
        moof[tfhd.payloadStart + 3];
      const trackId = view.getUint32(tfhd.payloadStart + 4, false);
      let tfCur = tfhd.payloadStart + 8;

      let hasSampleDescIdx = false;
      let sampleDescIdx = 1;
      let hasDefDur = false;
      let defDur = 0;
      let hasDefSize = false;
      let defSize = trackId === origAudioTrackId ? (audioInit?.defaultSampleSize || 0) : 0;
      let hasDefFlags = false;
      let defFlags = 0;

      if ((tfFlags & 0x000001) !== 0) {
        if (tfCur + 8 > tfhd.end) return null;
        tfCur += 8;
      }
      if ((tfFlags & 0x000002) !== 0) {
        if (tfCur + 4 > tfhd.end) return null;
        hasSampleDescIdx = true;
        sampleDescIdx = view.getUint32(tfCur, false);
        tfCur += 4;
      }
      if ((tfFlags & 0x000008) !== 0) {
        if (tfCur + 4 > tfhd.end) return null;
        hasDefDur = true;
        defDur = view.getUint32(tfCur, false);
        tfCur += 4;
      }
      if ((tfFlags & 0x000010) !== 0) {
        if (tfCur + 4 > tfhd.end) return null;
        hasDefSize = true;
        defSize = view.getUint32(tfCur, false);
        tfCur += 4;
      }
      if ((tfFlags & 0x000020) !== 0) {
        if (tfCur + 4 > tfhd.end) return null;
        hasDefFlags = true;
        defFlags = view.getUint32(tfCur, false);
        tfCur += 4;
      }

      if (trackId === origAudioTrackId && !matchedAudio) {
        matchedAudio = {
          children: tc,
          tfhdInfo: {
            trackId,
            hasSampleDescIdx,
            sampleDescIdx,
            hasDefDur,
            defDur,
            hasDefSize,
            defSize,
            hasDefFlags,
            defFlags,
          },
          runs: resolvedRunsByTraf.get(traf) || [],
        };
      }
    }

    if (!matchedAudio || matchedAudio.runs.length === 0) return null;

    const mdatSlices = [];
    const sliceOffsets = [];
    let outCursor = 0;
    for (const run of matchedAudio.runs) {
      if (
        run.mdatRelStart < 0 ||
        run.trunBytes < 0 ||
        run.mdatRelStart + run.trunBytes > mdatPayloadLen
      ) {
        return null;
      }
      mdatSlices.push(
        mdat.subarray(
          mdatBox.payloadStart + run.mdatRelStart,
          mdatBox.payloadStart + run.mdatRelStart + run.trunBytes
        )
      );
      sliceOffsets.push(outCursor);
      outCursor += run.trunBytes;
    }

    const newTrafChildren = [];
    for (const tc of matchedAudio.children) {
      if (tc.type === 'tfhd') {
        newTrafChildren.push(buildCleanTfhdBox(matchedAudio.tfhdInfo));
      } else if (tc.type === 'trun') {
        newTrafChildren.push(ensureTrunHasDataOffset(moof.slice(tc.start, tc.end)));
      } else {
        newTrafChildren.push(moof.slice(tc.start, tc.end));
      }
    }

    const newTraf = buildBox('traf', newTrafChildren);
    const newMoof = buildBox('moof', [moof.slice(mfhd.start, mfhd.end), newTraf]);
    const finalMoofView = makeView(newMoof);
    const finalChildren = parseBoxes(newMoof, 8, newMoof.byteLength);
    const finalTraf = findBox(finalChildren, 'traf');
    if (finalTraf) {
      const finalTruns = findAllBoxes(parseBoxes(newMoof, finalTraf.payloadStart, finalTraf.end), 'trun');
      for (let i = 0; i < Math.min(finalTruns.length, sliceOffsets.length); i++) {
        if (finalTruns[i].payloadStart + 12 <= finalTruns[i].end) {
          finalMoofView.setInt32(
            finalTruns[i].payloadStart + 8,
            newMoof.byteLength + 8 + sliceOffsets[i],
            false
          );
        }
      }
    }
    const newMdat = buildBox('mdat', mdatSlices);
    return { moof: newMoof, mdat: newMdat };
  }

  return {
    notifyDiscontinuity() {
      audioDiscontinuityPending = true;
    },
    setAudioInit(buf) {
      const parsed = parseInitSegment(buf);
      if (!parsed) return false;
      const nextTrackId = parsed.embeddedAudio
        ? (parsed.embeddedAudio.origTrackId || 2)
        : (parsed.origTrackId || 1);
      if (!parsed.embeddedAudio && parsed.handlerType && parsed.handlerType !== 'soun') {
        return false;
      }
      if (headerEmitted && audioInit) {
        // Keep the emitted header's timescale/codec intact mid-stream; track incoming timescale for rescaling.
        origAudioTrackId = nextTrackId;
        incomingAudioTimescale = Number(parsed.embeddedAudio?.timescale || parsed.timescale) || 0;
        incomingAudioDefaultDur =
          Number(parsed.embeddedAudio?.defaultSampleDuration || parsed.defaultSampleDuration) || 0;
        return true;
      }
      if (parsed.embeddedAudio) {
        audioInit = { ...parsed.embeddedAudio, mvhd: parsed.mvhd };
      } else {
        audioInit = parsed;
      }
      origAudioTrackId = nextTrackId;
      incomingAudioTimescale = Number(audioInit?.timescale) || 0;
      incomingAudioDefaultDur = Number(audioInit?.defaultSampleDuration) || 0;
      return true;
    },
    hasAudioTrack() {
      return Boolean(audioInit);
    },
    getTimescale() {
      return Number(audioInit?.timescale) || 0;
    },
    getOrigAudioTrackId() {
      return origAudioTrackId;
    },
    pushAudioSegment(buf) {
      if (!audioInit) return [];
      const frags = extractFragments(buf);
      if (frags.length === 0) return [];
      const aScale = audioInit.timescale || 48000;
      const aDefDur = BigInt(audioInit.defaultSampleDuration || 1024);
      const out = [];
      for (const rawFrag of frags) {
        let extracted = extractSingleAudioTrackFrag(rawFrag);
        if (!extracted) continue;
        if (incomingAudioTimescale > 0 && aScale > 0 && incomingAudioTimescale !== aScale) {
          extracted = rescaleFragmentTimescale(extracted, incomingAudioTimescale, aScale, {
            defaultSampleDuration: incomingAudioDefaultDur,
          });
        }
        const rawTfdt = readFragmentDecodeTime(extracted.moof);
        if (rawTfdt !== null) {
          const aDur = readFragmentDurationTicks(extracted.moof, Number(aDefDur));
          const candA = rawTfdt + audioDiscontinuityShiftTicks;
          if (
            audioDiscontinuityPending ||
            (lastAudioInEndTicks !== null && candA + BigInt(Math.max(1, aScale)) < lastAudioInEndTicks)
          ) {
            if (lastAudioInEndTicks !== null) {
              audioDiscontinuityShiftTicks = lastAudioInEndTicks - rawTfdt;
            }
            audioDiscontinuityPending = false;
          }
          const effA = rawTfdt + audioDiscontinuityShiftTicks;
          const endA = effA + (aDur > 0n ? aDur : aDefDur);
          if (lastAudioInEndTicks === null || endA > lastAudioInEndTicks) lastAudioInEndTicks = endA;
          if (audioDiscontinuityShiftTicks !== 0n) {
            extracted = shiftMuxerFragmentDecodeTime(extracted, null, audioDiscontinuityShiftTicks);
          }
          if (relativeToFirstFragment && rawOriginSec === null && audioInit.timescale > 0) {
            rawOriginSec = Number(effA) / audioInit.timescale;
          }
        }
        const effMinSec =
          minSec !== null ? (relativeToFirstFragment && rawOriginSec !== null ? rawOriginSec + minSec : minSec) : null;
        const effMaxSec =
          maxSec !== null ? (relativeToFirstFragment && rawOriginSec !== null ? rawOriginSec + maxSec : maxSec) : null;
        const trimmed =
          audioInit.timescale > 0 && (effMinSec !== null || effMaxSec !== null)
            ? trimMp4AudioFragment(extracted, audioInit, { minSec: effMinSec, maxSec: effMaxSec })
            : extracted;
        if (!trimmed) continue;

        if (!headerEmitted) {
          emitChunk(buildAudioOnlyInit(audioInit), out);
          headerEmitted = true;
        }

        const rawTime = readFragmentDecodeTime(trimmed.moof);
        if (!hasOrigin && rawTime !== null) {
          originTicks = rawTime;
          hasOrigin = true;
        }
        const rebasedTime = rawTime !== null ? (rawTime >= originTicks ? rawTime - originTicks : 0n) : 0n;
        const moofOffset = BigInt(outputByteOffset);
        if (indexEntries.length < MAX_INDEX_ENTRIES) {
          indexEntries.push({ time: rebasedTime, moofOffset });
        }
        const chunk = patchFragment(trimmed.moof, trimmed.mdat, {
          trackId: 1,
          seqNum: seqNum++,
          rebaseTicks: hasOrigin ? originTicks : 0n,
          moofFileOffset: outputByteOffset,
        });
        emitChunk(chunk, out);
      }
      return out;
    },
    flushPending() {
      const out = [];
      if (headerEmitted && !mfraEmitted && indexEntries.length > 0) {
        mfraEmitted = true;
        emitChunk(buildMfraBox(indexEntries, []), out);
      }
      return out;
    },
  };
}

function buildTfraBox(trackId, entries) {
  // ISO/IEC 14496-12 §8.8.10 version=1 (64-bit time & moof_offset)
  const sampleBytes = entries.some((e) => (e.sampleNumber || 1) > 255) ? 2 : 1;
  const entryStride = 18 + sampleBytes;
  const payload = new Uint8Array(16 + entries.length * entryStride);
  const view = makeView(payload);
  payload[0] = 1; // version 1
  // flags = 0 (bytes 1..3)
  view.setUint32(4, trackId >>> 0, false);
  // length_size_of_traf_num = 0 (1B), trun_num = 0 (1B), sample_num = sampleBytes - 1 (1B or 2B)
  view.setUint32(8, sampleBytes === 2 ? 1 : 0, false);
  view.setUint32(12, entries.length >>> 0, false);
  let off = 16;
  for (const e of entries) {
    view.setBigUint64(off, BigInt(e.time || 0n), false);
    view.setBigUint64(off + 8, BigInt(e.moofOffset || 0n), false);
    payload[off + 16] = Math.max(1, Number(e.trafNumber) || 1) & 0xff;
    payload[off + 17] = Math.max(1, Number(e.trunNumber) || 1) & 0xff;
    const sn = Math.max(1, Number(e.sampleNumber) || 1);
    if (sampleBytes === 2) {
      view.setUint16(off + 18, sn & 0xffff, false);
    } else {
      payload[off + 18] = sn & 0xff;
    }
    off += entryStride;
  }
  return buildBox('tfra', [payload]);
}

export function buildMfraBox(videoEntries = [], audioEntries = []) {
  const children = [];
  if (Array.isArray(videoEntries) && videoEntries.length > 0) {
    children.push(buildTfraBox(1, videoEntries));
  }
  if (Array.isArray(audioEntries) && audioEntries.length > 0) {
    children.push(buildTfraBox(2, audioEntries));
  }
  let tfraBytes = 0;
  for (const c of children) tfraBytes += c.byteLength;
  const totalMfraSize = 8 + tfraBytes + 16;
  const mfroPayload = new Uint8Array(8);
  makeView(mfroPayload).setUint32(4, totalMfraSize >>> 0, false);
  children.push(buildBox('mfro', [mfroPayload]));
  return buildBox('mfra', children);
}
