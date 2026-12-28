// 100% Pure-JavaScript Media Audio Extractor & Clip Trimmer
// - Classic MP4 (moov/stbl) + Fragmented MP4 (mvex/moof/mdat) audio extraction (.m4a)
//   and keyframe-accurate video trimming (.mp4) with smart HTTP Range coalescing
// - Lossless MP3 frame-level trimming (.mp3)
// - Lossless WAV PCM trimming (.wav)
// - Lossless M4A/ADTS AAC trimming (.m4a)
// - Universal Web Audio decodeAudioData -> 16-bit PCM WAV fallback (.ogg/.opus/.flac/.webm)

import {
  parseBoxes,
  findBox,
  findAllBoxes,
  buildBox,
  concatBytes,
  createFmp4Muxer,
  createAudioOnlyFmp4Muxer,
  buildMfraBox,
  extractFragments,
  adjustMoofTrunDataOffsets,
  readFragmentTrackIds,
  readFragmentDecodeTimeForTrack,
  readFragmentDecodeTime,
  readFragmentDurationTicks,
  isVideoFragmentSyncStart,
  parseInitSegment,
} from './fmp4-muxer.js';
import { createTsToFmp4Transmuxer } from './ts-to-fmp4.js';
import { safeMediaFetch, readBytesWithLimit } from './tab-fetch.js';

const MAX_FULL_BUFFER_BYTES = 512 * 1024 * 1024;
const INITIAL_PROBE_BYTES = 256 * 1024;
const SMALL_FILE_THRESHOLD = 4 * 1024 * 1024;
const RANGE_COALESCE_GAP = 64 * 1024;
const RANGE_MAX_WINDOW = 2 * 1024 * 1024;

function toU8(buf) {
  if (!buf) return new Uint8Array(0);
  if (buf instanceof Uint8Array) return buf;
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  return new Uint8Array(buf);
}

function makeView(u8) {
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
}

function readAscii(u8, start, len) {
  let s = '';
  const end = Math.min(u8.byteLength, start + len);
  for (let i = start; i < end; i++) s += String.fromCharCode(u8[i]);
  return s;
}

function writeAscii(u8, offset, str) {
  for (let i = 0; i < str.length; i++) u8[offset + i] = str.charCodeAt(i) & 0xff;
}

function fullBox(type, version, flags, payloadParts) {
  const hdr = new Uint8Array(4);
  hdr[0] = version & 0xff;
  hdr[1] = (flags >>> 16) & 0xff;
  hdr[2] = (flags >>> 8) & 0xff;
  hdr[3] = flags & 0xff;
  const parts = Array.isArray(payloadParts) ? [hdr, ...payloadParts] : [hdr, payloadParts];
  return buildBox(type, parts);
}

function u32Bytes(val) {
  const b = new Uint8Array(4);
  makeView(b).setUint32(0, val >>> 0, false);
  return b;
}

function parseContentRangeTotal(headerVal) {
  if (!headerVal || typeof headerVal !== 'string') return 0;
  const m = headerVal.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readTopLevelBoxHeader(bytes, offset = 0) {
  if (offset + 8 > bytes.byteLength) return null;
  const view = makeView(bytes);
  let size = view.getUint32(offset, false);
  const type = readAscii(bytes, offset + 4, 4);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > bytes.byteLength) return null;
    size = Number(view.getBigUint64(offset + 8, false));
    headerSize = 16;
  } else if (size === 0) {
    size = 0; // extends to EOF
  }
  return { type, size, headerSize };
}

function createByteReader({ bytes = null, blob = null, url = '', fetchFn = null, allowPrivateNetwork = false, signal = null }) {
  const fullBytes = bytes ? toU8(bytes) : null;
  const sourceBlob = !fullBytes && blob && typeof blob.slice === 'function' ? blob : null;
  const doFetch =
    typeof fetchFn === 'function'
      ? fetchFn
      : (u, init) => safeMediaFetch(u, init, { allowPrivateNetwork });
  let cachedFull = fullBytes;
  let totalSize = fullBytes ? fullBytes.byteLength : (sourceBlob ? (Number(sourceBlob.size) || 0) : 0);
  let supportsRange = !fullBytes;

  async function readRange(start, endExclusive) {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    const safeStart = Math.max(0, Math.floor(Number(start) || 0));
    const safeEnd = Math.max(safeStart, Math.floor(Number(endExclusive) || safeStart));
    if (safeEnd <= safeStart) return new Uint8Array(0);

    if (cachedFull) {
      const s = Math.min(safeStart, cachedFull.byteLength);
      const e = Math.min(safeEnd, cachedFull.byteLength);
      return cachedFull.subarray(s, e);
    }

    if (sourceBlob) {
      const s = Math.min(safeStart, totalSize);
      const e = Math.min(safeEnd, totalSize);
      if (e <= s) return new Uint8Array(0);
      return toU8(await sourceBlob.slice(s, e).arrayBuffer());
    }

    const parts = [];
    let cursor = safeStart;
    let totalReceived = 0;

    for (let attempt = 0; attempt < 64 && cursor < safeEnd; attempt++) {
      if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
      const cappedEnd = totalSize > 0 ? Math.min(safeEnd, totalSize) : safeEnd;
      if (cursor >= cappedEnd) break;
      const reqEnd = Math.max(cursor, cappedEnd - 1);
      const res = await doFetch(url, {
        signal,
        responseType: 'arraybuffer',
        headers: { Range: `bytes=${cursor}-${reqEnd}` },
      });
      if (!res.ok && res.status !== 206) {
        res.body?.cancel?.().catch(() => {});
        throw new Error(`Falha ao ler faixa de mídia (HTTP ${res.status}).`);
      }
      const readLimit =
        res.status === 200
          ? MAX_FULL_BUFFER_BYTES
          : Math.min(MAX_FULL_BUFFER_BYTES, Math.max(safeEnd - cursor + 1024 * 1024, 64 * 1024 * 1024));
      const buf = toU8(await readBytesWithLimit(res, readLimit));
      const crTotal = parseContentRangeTotal(res.headers?.get?.('content-range') || '');
      if (crTotal > 0) totalSize = crTotal;

      if (res.status === 200) {
        supportsRange = false;
        totalSize = buf.byteLength;
        if (buf.byteLength <= MAX_FULL_BUFFER_BYTES) {
          cachedFull = buf;
        }
        const s = Math.min(safeStart, buf.byteLength);
        const e = Math.min(safeEnd, buf.byteLength);
        return buf.subarray(s, e);
      }

      if (buf.byteLength === 0) break;
      const remaining = (totalSize > 0 ? Math.min(safeEnd, totalSize) : safeEnd) - cursor;
      const piece = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
      parts.push(piece);
      cursor += piece.byteLength;
      totalReceived += piece.byteLength;
      if (totalSize > 0 && cursor >= totalSize) break;
    }

    if (parts.length === 0) return new Uint8Array(0);
    if (parts.length === 1) return parts[0];
    return concatBytes(parts);
  }

  async function readFull() {
    if (cachedFull) return cachedFull;
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    if (sourceBlob) {
      if (sourceBlob.size > MAX_FULL_BUFFER_BYTES) {
        throw new Error('Arquivo excede o limite de memória suportado no navegador.');
      }
      cachedFull = toU8(await sourceBlob.arrayBuffer());
      totalSize = cachedFull.byteLength;
      return cachedFull;
    }
    const res = await doFetch(url, { signal, responseType: 'arraybuffer' });
    if (!res.ok) throw new Error(`Falha ao baixar mídia (HTTP ${res.status}).`);
    const buf = toU8(await readBytesWithLimit(res, MAX_FULL_BUFFER_BYTES));
    if (buf.byteLength > MAX_FULL_BUFFER_BYTES) {
      throw new Error('Arquivo excede o limite de memória suportado no navegador.');
    }
    cachedFull = buf;
    totalSize = buf.byteLength;
    return buf;
  }

  return {
    getTotalSize: () => totalSize,
    getCachedFull: () => cachedFull,
    supportsRange: () => supportsRange,
    isBlobBacked: () => Boolean(sourceBlob),
    readRange,
    readFull,
  };
}

function parseEdtsElst(moovBytes, trakChildren, mvhdTimescale, trackTimescale) {
  const edts = findBox(trakChildren, 'edts');
  if (!edts) return { editDelaySec: 0, editMediaStartTicks: 0n };
  const elst = findBox(parseBoxes(moovBytes, edts.payloadStart, edts.end), 'elst');
  if (!elst || elst.payloadStart + 8 > elst.end) return { editDelaySec: 0, editMediaStartTicks: 0n };
  const view = makeView(moovBytes);
  const ver = moovBytes[elst.payloadStart];
  const count = view.getUint32(elst.payloadStart + 4, false);
  const entrySize = ver === 1 ? 20 : 12;
  let off = elst.payloadStart + 8;
  let editDelaySec = 0;
  let editMediaStartTicks = 0n;
  const mScale = mvhdTimescale > 0 ? mvhdTimescale : (trackTimescale || 1000);
  for (let i = 0; i < count && off + entrySize <= elst.end; i++, off += entrySize) {
    let segDur;
    let mediaTime;
    if (ver === 1) {
      segDur = Number(view.getBigUint64(off, false));
      mediaTime = view.getBigInt64(off + 8, false);
    } else {
      segDur = view.getUint32(off, false);
      mediaTime = BigInt(view.getInt32(off + 4, false));
    }
    if (mediaTime < 0n) {
      if (segDur > 0) editDelaySec += segDur / mScale;
    } else {
      editMediaStartTicks = mediaTime;
      break;
    }
  }
  return { editDelaySec, editMediaStartTicks };
}

function parseClassicTrak(moovBytes, trakBox, mvhdTimescale = 0) {
  const view = makeView(moovBytes);
  const children = parseBoxes(moovBytes, trakBox.payloadStart, trakBox.end);
  const tkhd = findBox(children, 'tkhd');
  const mdia = findBox(children, 'mdia');
  if (!mdia) return null;

  let trackId = 1;
  let width = 0;
  let height = 0;
  if (tkhd) {
    const ver = moovBytes[tkhd.payloadStart];
    if (ver === 1 && tkhd.payloadStart + 96 <= tkhd.end) {
      trackId = view.getUint32(tkhd.payloadStart + 20, false);
      width = view.getUint32(tkhd.payloadStart + 88, false) >>> 16;
      height = view.getUint32(tkhd.payloadStart + 92, false) >>> 16;
    } else if (ver === 0 && tkhd.payloadStart + 84 <= tkhd.end) {
      trackId = view.getUint32(tkhd.payloadStart + 12, false);
      width = view.getUint32(tkhd.payloadStart + 76, false) >>> 16;
      height = view.getUint32(tkhd.payloadStart + 80, false) >>> 16;
    }
  }

  const mdiaChildren = parseBoxes(moovBytes, mdia.payloadStart, mdia.end);
  const mdhd = findBox(mdiaChildren, 'mdhd');
  const hdlr = findBox(mdiaChildren, 'hdlr');
  const minf = findBox(mdiaChildren, 'minf');
  if (!mdhd || !hdlr || !minf) return null;

  let timescale = 0;
  let duration = 0n;
  const mdhdVer = moovBytes[mdhd.payloadStart];
  if (mdhdVer === 1 && mdhd.payloadStart + 32 <= mdhd.end) {
    timescale = view.getUint32(mdhd.payloadStart + 20, false);
    duration = view.getBigUint64(mdhd.payloadStart + 24, false);
  } else if (mdhdVer === 0 && mdhd.payloadStart + 20 <= mdhd.end) {
    timescale = view.getUint32(mdhd.payloadStart + 12, false);
    duration = BigInt(view.getUint32(mdhd.payloadStart + 16, false));
  }
  if (!timescale) return null;

  const handlerType = hdlr.payloadStart + 12 <= hdlr.end
    ? readAscii(moovBytes, hdlr.payloadStart + 8, 4)
    : '';
  if (handlerType !== 'vide' && handlerType !== 'soun') return null;

  const minfChildren = parseBoxes(moovBytes, minf.payloadStart, minf.end);
  const stbl = findBox(minfChildren, 'stbl');
  if (!stbl) return null;

  const stblChildren = parseBoxes(moovBytes, stbl.payloadStart, stbl.end);
  const stsdBox = findBox(stblChildren, 'stsd');
  const sttsBox = findBox(stblChildren, 'stts');
  const cttsBox = findBox(stblChildren, 'ctts');
  const stssBox = findBox(stblChildren, 'stss');
  const stscBox = findBox(stblChildren, 'stsc');
  const stszBox = findBox(stblChildren, 'stsz');
  const stcoBox = findBox(stblChildren, 'stco');
  const co64Box = findBox(stblChildren, 'co64');
  if (!stsdBox || !sttsBox || !stscBox || !stszBox || (!stcoBox && !co64Box)) {
    return {
      trackId,
      handlerType,
      timescale,
      duration,
      width,
      height,
      stsdBytes: stsdBox ? moovBytes.slice(stsdBox.start, stsdBox.end) : null,
      samples: [],
      hasCtts: false,
      cttsSigned: false,
    };
  }

  // 1. Sample sizes (stsz)
  if (stszBox.payloadStart + 12 > stszBox.end) return null;
  const constantSampleSize = view.getUint32(stszBox.payloadStart + 4, false);
  const rawSampleCount = view.getUint32(stszBox.payloadStart + 8, false);
  if (rawSampleCount > 3_000_000) {
    throw new Error('Arquivo MP4 possui amostras demais para recorte direto no navegador.');
  }
  const physicalMaxEntries =
    constantSampleSize === 0
      ? Math.max(0, Math.floor((stszBox.end - (stszBox.payloadStart + 12)) / 4))
      : rawSampleCount;
  const sampleCount = Math.min(rawSampleCount, physicalMaxEntries, 3_000_000);
  if (sampleCount === 0) {
    return {
      trackId,
      handlerType,
      timescale,
      duration,
      width,
      height,
      stsdBytes: moovBytes.slice(stsdBox.start, stsdBox.end),
      samples: [],
      hasCtts: false,
      cttsSigned: false,
    };
  }
  const sizes = new Uint32Array(sampleCount);
  if (constantSampleSize > 0) {
    sizes.fill(constantSampleSize);
  } else {
    let off = stszBox.payloadStart + 12;
    for (let i = 0; i < sampleCount && off + 4 <= stszBox.end; i++, off += 4) {
      sizes[i] = view.getUint32(off, false);
    }
  }

  // 2. Chunk offsets (stco / co64)
  const chunkOffsets = [];
  if (co64Box && co64Box.payloadStart + 8 <= co64Box.end) {
    const count = view.getUint32(co64Box.payloadStart + 4, false);
    let off = co64Box.payloadStart + 8;
    for (let i = 0; i < count && off + 8 <= co64Box.end; i++, off += 8) {
      chunkOffsets.push(Number(view.getBigUint64(off, false)));
    }
  } else if (stcoBox && stcoBox.payloadStart + 8 <= stcoBox.end) {
    const count = view.getUint32(stcoBox.payloadStart + 4, false);
    let off = stcoBox.payloadStart + 8;
    for (let i = 0; i < count && off + 4 <= stcoBox.end; i++, off += 4) {
      chunkOffsets.push(view.getUint32(off, false));
    }
  }

  // 3. Sample-to-chunk (stsc) -> per-sample byte offset
  const stscCount = stscBox.payloadStart + 8 <= stscBox.end ? view.getUint32(stscBox.payloadStart + 4, false) : 0;
  const stscEntries = [];
  let stscOff = stscBox.payloadStart + 8;
  for (let i = 0; i < stscCount && stscOff + 12 <= stscBox.end; i++, stscOff += 12) {
    stscEntries.push({
      firstChunk: view.getUint32(stscOff, false),
      samplesPerChunk: view.getUint32(stscOff + 4, false),
    });
  }

  const sampleOffsets = new Float64Array(sampleCount);
  let sIdx = 0;
  let stscIdx = 0;
  for (let c = 0; c < chunkOffsets.length && sIdx < sampleCount; c++) {
    const chunkNum1 = c + 1;
    while (stscIdx + 1 < stscEntries.length && stscEntries[stscIdx + 1].firstChunk <= chunkNum1) {
      stscIdx++;
    }
    const spc = stscEntries.length > 0 && stscEntries[0].firstChunk <= chunkNum1
      ? stscEntries[stscIdx].samplesPerChunk
      : 1;
    let byteCursor = chunkOffsets[c];
    if (spc <= 0) break;
    for (let k = 0; k < spc && sIdx < sampleCount; k++) {
      sampleOffsets[sIdx] = byteCursor;
      byteCursor += sizes[sIdx];
      sIdx++;
    }
  }
  if (sIdx < sampleCount) {
    throw new Error('Tabela stco/stsc do MP4 truncada.');
  }

  // 4. Time-to-sample (stts) -> per-sample dts & duration
  const durations = new Uint32Array(sampleCount);
  const sttsCount = sttsBox.payloadStart + 8 <= sttsBox.end ? view.getUint32(sttsBox.payloadStart + 4, false) : 0;
  let sttsOff = sttsBox.payloadStart + 8;
  let dIdx = 0;
  for (let i = 0; i < sttsCount && sttsOff + 8 <= sttsBox.end && dIdx < sampleCount; i++, sttsOff += 8) {
    const cnt = view.getUint32(sttsOff, false);
    const delta = view.getUint32(sttsOff + 4, false);
    const end = Math.min(sampleCount, dIdx + cnt);
    for (; dIdx < end; dIdx++) durations[dIdx] = delta;
  }

  // 5. Composition time offsets (ctts) — handle signed negative B-frame offsets even in v0
  let ctsOffsets = null;
  let cttsSigned = false;
  if (cttsBox && cttsBox.payloadStart + 8 <= cttsBox.end) {
    const cttsVer = moovBytes[cttsBox.payloadStart];
    cttsSigned = cttsVer === 1;
    const cttsCount = view.getUint32(cttsBox.payloadStart + 4, false);
    ctsOffsets = new Int32Array(sampleCount);
    let cOff = cttsBox.payloadStart + 8;
    let cIdx = 0;
    for (let i = 0; i < cttsCount && cOff + 8 <= cttsBox.end && cIdx < sampleCount; i++, cOff += 8) {
      const cnt = view.getUint32(cOff, false);
      const rawU32 = view.getUint32(cOff + 4, false);
      const val =
        cttsVer === 1 || rawU32 >= 0x80000000
          ? view.getInt32(cOff + 4, false)
          : rawU32;
      if (val < 0) cttsSigned = true;
      const end = Math.min(sampleCount, cIdx + cnt);
      for (; cIdx < end; cIdx++) ctsOffsets[cIdx] = val;
    }
  }

  // 6. Sync samples (stss)
  let syncSet = null;
  if (stssBox && stssBox.payloadStart + 8 <= stssBox.end) {
    const ssCount = view.getUint32(stssBox.payloadStart + 4, false);
    syncSet = new Set();
    let ssOff = stssBox.payloadStart + 8;
    for (let i = 0; i < ssCount && ssOff + 4 <= stssBox.end; i++, ssOff += 4) {
      syncSet.add(view.getUint32(ssOff, false) - 1); // 1-based -> 0-based
    }
  }

  const samples = new Array(sampleCount);
  let curDts = 0n;
  for (let i = 0; i < sampleCount; i++) {
    const dur = durations[i];
    samples[i] = {
      offset: sampleOffsets[i],
      size: sizes[i],
      dts: curDts,
      duration: dur,
      ctsOffset: ctsOffsets ? ctsOffsets[i] : 0,
      isSync: syncSet ? syncSet.has(i) : true,
    };
    curDts += BigInt(dur);
  }

  const { editDelaySec, editMediaStartTicks } = parseEdtsElst(moovBytes, children, mvhdTimescale, timescale);

  return {
    trackId,
    handlerType,
    timescale,
    duration: curDts > 0n ? curDts : duration,
    width,
    height,
    stsdBytes: moovBytes.slice(stsdBox.start, stsdBox.end),
    samples,
    hasCtts: Boolean(ctsOffsets),
    cttsSigned,
    editDelaySec,
    editMediaStartTicks,
  };
}

export function parseClassicMp4Moov(moovBytes) {
  const u8 = toU8(moovBytes);
  const [moovBox] = parseBoxes(u8);
  if (!moovBox || moovBox.type !== 'moov') return null;
  const children = parseBoxes(u8, moovBox.payloadStart, moovBox.end);
  const mvhd = findBox(children, 'mvhd');
  let mvhdTimescale = 0;
  if (mvhd && mvhd.payloadStart + 16 <= mvhd.end) {
    const mvVer = u8[mvhd.payloadStart];
    const mvView = makeView(u8);
    if (mvVer === 1 && mvhd.payloadStart + 24 <= mvhd.end) {
      mvhdTimescale = mvView.getUint32(mvhd.payloadStart + 20, false);
    } else if (mvVer === 0) {
      mvhdTimescale = mvView.getUint32(mvhd.payloadStart + 12, false);
    }
  }
  const mvex = findBox(children, 'mvex');
  const traks = findAllBoxes(children, 'trak');
  let videoTrak = null;
  let audioTrak = null;
  for (const tb of traks) {
    const parsed = parseClassicTrak(u8, tb, mvhdTimescale);
    if (!parsed) continue;
    if (parsed.handlerType === 'vide' && !videoTrak) videoTrak = parsed;
    else if (parsed.handlerType === 'soun' && !audioTrak) audioTrak = parsed;
  }
  const hasClassicSamples = Boolean(
    (videoTrak && videoTrak.samples.length > 0) ||
    (audioTrak && audioTrak.samples.length > 0)
  );
  return {
    isFragmented: Boolean(mvex && !hasClassicSamples),
    videoTrak,
    audioTrak,
  };
}

function buildFragmentedTrakBox(trakInfo, newTrackId, { editMediaTimeTicks = 0n } = {}) {
  const isVideo = trakInfo.handlerType === 'vide';
  const tkhdPayload = new Uint8Array(80);
  const tkhdView = makeView(tkhdPayload);
  tkhdView.setUint32(8, newTrackId >>> 0, false);
  // volume = 1.0 (0x0100) for audio
  if (!isVideo) tkhdView.setUint16(32, 0x0100, false);
  // identity matrix
  tkhdView.setUint32(36, 0x00010000, false);
  tkhdView.setUint32(52, 0x00010000, false);
  tkhdView.setUint32(68, 0x40000000, false);
  if (isVideo) {
    tkhdView.setUint32(72, ((trakInfo.width || 0) << 16) >>> 0, false);
    tkhdView.setUint32(76, ((trakInfo.height || 0) << 16) >>> 0, false);
  }
  const tkhd = fullBox('tkhd', 0, 0x000003, tkhdPayload);

  const mdhdPayload = new Uint8Array(20);
  const mdhdView = makeView(mdhdPayload);
  mdhdView.setUint32(8, trakInfo.timescale >>> 0, false);
  mdhdView.setUint32(12, 0, false); // duration = 0 for fragmented
  mdhdView.setUint16(16, 0x55c4, false); // 'und'
  const mdhd = fullBox('mdhd', 0, 0, mdhdPayload);

  const hdlrName = isVideo ? 'VideoHandler\0' : 'SoundHandler\0';
  const hdlrPayload = new Uint8Array(20 + hdlrName.length);
  writeAscii(hdlrPayload, 4, trakInfo.handlerType);
  writeAscii(hdlrPayload, 20, hdlrName);
  const hdlr = fullBox('hdlr', 0, 0, hdlrPayload);

  const mediaHeader = isVideo
    ? fullBox('vmhd', 0, 1, new Uint8Array(8))
    : fullBox('smhd', 0, 0, new Uint8Array(4));

  const urlBox = fullBox('url ', 0, 1, new Uint8Array(0));
  const dref = fullBox('dref', 0, 0, [u32Bytes(1), urlBox]);
  const dinf = buildBox('dinf', [dref]);

  const emptyStts = fullBox('stts', 0, 0, u32Bytes(0));
  const emptyStsc = fullBox('stsc', 0, 0, u32Bytes(0));
  const emptyStsz = fullBox('stsz', 0, 0, [u32Bytes(0), u32Bytes(0)]);
  const emptyStco = fullBox('stco', 0, 0, u32Bytes(0));
  const stbl = buildBox('stbl', [trakInfo.stsdBytes, emptyStts, emptyStsc, emptyStsz, emptyStco]);
  const minf = buildBox('minf', [mediaHeader, dinf, stbl]);
  const mdia = buildBox('mdia', [mdhd, hdlr, minf]);
  const trakChildren = [tkhd];
  if (isVideo && editMediaTimeTicks > 0n) {
    const elstPayload = new Uint8Array(24);
    const ev = makeView(elstPayload);
    ev.setUint32(0, 1, false); // entry_count = 1
    ev.setBigUint64(4, 0n, false); // segment_duration unspecified for fMP4
    ev.setBigInt64(12, editMediaTimeTicks, false); // media_time offset
    ev.setInt16(20, 1, false); // media_rate_integer
    ev.setInt16(22, 0, false); // media_rate_fraction
    trakChildren.push(buildBox('edts', [fullBox('elst', 1, 0, elstPayload)]));
  }
  trakChildren.push(mdia);
  return buildBox('trak', trakChildren);
}

function buildInitFromClassicTraks({ videoTrak, audioTrak, videoEditMediaTimeTicks = 0n }) {
  const audioOnly = Boolean(!videoTrak && audioTrak);
  const ftypPayload = new Uint8Array(24);
  if (audioOnly) {
    writeAscii(ftypPayload, 0, 'M4A ');
    writeAscii(ftypPayload, 8, 'M4A ');
    writeAscii(ftypPayload, 12, 'isom');
    writeAscii(ftypPayload, 16, 'iso6');
    writeAscii(ftypPayload, 20, 'mp42');
  } else {
    writeAscii(ftypPayload, 0, 'isom');
    makeView(ftypPayload).setUint32(4, 0x200, false);
    writeAscii(ftypPayload, 8, 'isom');
    writeAscii(ftypPayload, 12, 'iso6');
    writeAscii(ftypPayload, 16, 'mp41');
    writeAscii(ftypPayload, 20, 'avc1');
  }
  const ftyp = buildBox('ftyp', [ftypPayload]);

  const mvhdPayload = new Uint8Array(96);
  const mvhdView = makeView(mvhdPayload);
  mvhdView.setUint32(8, 1000, false); // timescale
  mvhdView.setUint32(12, 0, false); // duration = 0 for fMP4
  mvhdView.setUint32(16, 0x00010000, false); // rate 1.0
  mvhdView.setUint16(20, 0x0100, false); // volume 1.0
  mvhdView.setUint32(32, 0x00010000, false);
  mvhdView.setUint32(48, 0x00010000, false);
  mvhdView.setUint32(64, 0x40000000, false);
  const nextTrackId = videoTrak && audioTrak ? 3 : 2;
  mvhdView.setUint32(92, nextTrackId >>> 0, false);
  const mvhd = fullBox('mvhd', 0, 0, mvhdPayload);

  const buildTrex = (tid) => {
    const p = new Uint8Array(20);
    const pv = makeView(p);
    pv.setUint32(0, tid >>> 0, false);
    pv.setUint32(4, 1, false); // default_sample_description_index
    return fullBox('trex', 0, 0, p);
  };

  const moovParts = [mvhd];
  const trexParts = [];
  if (videoTrak) {
    moovParts.push(buildFragmentedTrakBox(videoTrak, 1, { editMediaTimeTicks: videoEditMediaTimeTicks }));
    trexParts.push(buildTrex(1));
  }
  if (audioTrak) {
    const aTid = videoTrak ? 2 : 1;
    moovParts.push(buildFragmentedTrakBox(audioTrak, aTid));
    trexParts.push(buildTrex(aTid));
  }
  moovParts.push(buildBox('mvex', trexParts));
  const moov = buildBox('moov', moovParts);
  return concatBytes([ftyp, moov]);
}

function buildFragmentFromClassicSamples(sampleSlice, samplePayloads, { trackId, seqNum, baseDts, isVideo, hasCtts, cttsSigned }) {
  const mfhd = fullBox('mfhd', 0, 0, u32Bytes(seqNum));
  const tfhd = fullBox('tfhd', 0, 0x020000, u32Bytes(trackId)); // default-base-is-moof
  const tfdtPayload = new Uint8Array(8);
  const firstDts = sampleSlice[0].dts >= baseDts ? sampleSlice[0].dts - baseDts : 0n;
  makeView(tfdtPayload).setBigUint64(0, firstDts, false);
  const tfdt = fullBox('tfdt', 1, 0, tfdtPayload);

  // trun flags: data_offset(0x01) + duration(0x100) + size(0x200) + flags(0x400 for video) + cto(0x800 if hasCtts)
  const useFlags = isVideo;
  const useCto = Boolean(isVideo && hasCtts);
  const trunFlags = 0x000001 | 0x000100 | 0x000200 | (useFlags ? 0x000400 : 0) | (useCto ? 0x000800 : 0);
  const trunVer = useCto && cttsSigned ? 1 : 0;
  const stride = 8 + (useFlags ? 4 : 0) + (useCto ? 4 : 0);
  const trunPayload = new Uint8Array(8 + sampleSlice.length * stride);
  const tv = makeView(trunPayload);
  tv.setUint32(0, sampleSlice.length >>> 0, false);
  // bytes 4..7 = data_offset (filled after moof length is known)
  let off = 8;
  for (let i = 0; i < sampleSlice.length; i++) {
    const s = sampleSlice[i];
    tv.setUint32(off, s.duration >>> 0, false);
    off += 4;
    tv.setUint32(off, s.size >>> 0, false);
    off += 4;
    if (useFlags) {
      // 0x02000000 = sample_depends_on=2 (does not depend on others / sync); 0x01010000 = non-sync
      tv.setUint32(off, s.isSync ? 0x02000000 : 0x01010000, false);
      off += 4;
    }
    if (useCto) {
      if (trunVer === 1) tv.setInt32(off, s.ctsOffset | 0, false);
      else tv.setUint32(off, Math.max(0, s.ctsOffset) >>> 0, false);
      off += 4;
    }
  }

  const dummyTrun = fullBox('trun', trunVer, trunFlags, trunPayload);
  const dummyMoof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, dummyTrun])]);
  tv.setInt32(4, dummyMoof.byteLength + 8, false);
  const trun = fullBox('trun', trunVer, trunFlags, trunPayload);
  const moof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, trun])]);
  const mdat = buildBox('mdat', samplePayloads);
  return {
    bytes: concatBytes([moof, mdat]),
    time: firstDts,
    isSync: Boolean(sampleSlice[0].isSync),
  };
}

async function locateMoovBox(reader) {
  const cached = reader.getCachedFull();
  if (cached) {
    const boxes = parseBoxes(cached);
    const moov = findBox(boxes, 'moov');
    return moov ? cached.subarray(moov.start, moov.end) : null;
  }

  const head = await reader.readRange(0, INITIAL_PROBE_BYTES);
  const total = reader.getTotalSize();
  if (reader.getCachedFull() || (total > 0 && total <= SMALL_FILE_THRESHOLD && head.byteLength < total)) {
    const full = await reader.readFull();
    const boxes = parseBoxes(full);
    const moov = findBox(boxes, 'moov');
    return moov ? full.subarray(moov.start, moov.end) : null;
  }

  // Walk top-level boxes using head buffer and 64-byte range probes if moov is after mdat
  let offset = 0;
  for (let steps = 0; steps < 64; steps++) {
    let hdrBuf;
    if (offset + 16 <= head.byteLength) {
      hdrBuf = head.subarray(offset, Math.min(head.byteLength, offset + 16));
    } else {
      if (total > 0 && offset >= total) break;
      hdrBuf = await reader.readRange(offset, offset + 64);
      if (hdrBuf.byteLength < 8) break;
    }
    const hdr = readTopLevelBoxHeader(hdrBuf, 0);
    if (!hdr) break;
    const boxSize = hdr.size === 0 ? (total > offset ? total - offset : 0) : hdr.size;
    if (boxSize < hdr.headerSize) break;
    if (hdr.type === 'moov') {
      if (boxSize > 64 * 1024 * 1024) {
        throw new Error('Cabeçalho MP4 (moov) excede o limite de memória permitido.');
      }
      if (offset + boxSize <= head.byteLength) {
        return head.subarray(offset, offset + boxSize);
      }
      return await reader.readRange(offset, offset + boxSize);
    }
    offset += boxSize;
    if (total > 0 && offset >= total) break;
  }
  return null;
}

function coalesceByteRanges(samples) {
  if (!samples || samples.length === 0) return [];
  const sorted = [...samples].sort((a, b) => a.offset - b.offset);
  const windows = [];
  let curStart = sorted[0].offset;
  let curEnd = sorted[0].offset + sorted[0].size;

  for (let i = 1; i < sorted.length; i++) {
    const s = sorted[i];
    const sStart = s.offset;
    const sEnd = s.offset + s.size;
    if (sStart <= curEnd + RANGE_COALESCE_GAP && (sEnd - curStart) <= RANGE_MAX_WINDOW) {
      if (sEnd > curEnd) curEnd = sEnd;
    } else {
      windows.push({ start: curStart, end: curEnd });
      curStart = sStart;
      curEnd = sEnd;
    }
  }
  windows.push({ start: curStart, end: curEnd });
  return windows;
}

function groupSamplesIntoChunks(samples, timescale, targetChunkSec = 1.5) {
  if (!samples || samples.length === 0) return [];
  const targetTicks = BigInt(Math.max(1, Math.round(targetChunkSec * timescale)));
  const groups = [];
  let cur = [];
  let curDur = 0n;

  for (const s of samples) {
    if (cur.length > 0 && curDur >= targetTicks && s.isSync) {
      groups.push(cur);
      cur = [];
      curDur = 0n;
    } else if (cur.length > 0 && curDur >= targetTicks * 2n) {
      groups.push(cur);
      cur = [];
      curDur = 0n;
    }
    cur.push(s);
    curDur += BigInt(s.duration || 0);
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

function createPrefetchRangeReader(baseReader, windowBytes = 2 * 1024 * 1024) {
  let bufStart = -1;
  let bufEnd = -1;
  let bufData = null;
  return {
    async readRange(start, end) {
      const reqLen = end - start;
      if (reqLen <= 0) return new Uint8Array(0);
      if (bufData && start >= bufStart && end <= bufEnd) {
        return bufData.subarray(start - bufStart, end - bufStart);
      }
      if (reqLen > windowBytes) {
        return await baseReader.readRange(start, end);
      }
      const total = baseReader.getTotalSize();
      const fetchEnd = total > 0 ? Math.min(total, start + windowBytes) : start + windowBytes;
      const fetched = await baseReader.readRange(start, Math.max(end, fetchEnd));
      bufStart = start;
      bufEnd = start + fetched.byteLength;
      bufData = fetched;
      return fetched.subarray(0, Math.min(reqLen, fetched.byteLength));
    },
  };
}

function parseSidxJumpOffset(sidxBytes, sidxEndFileOffset, targetSec, { requireSap = false } = {}) {
  if (!sidxBytes || sidxBytes.byteLength < 32) return null;
  const view = makeView(sidxBytes);
  const ver = sidxBytes[8];
  if (ver === 1 && sidxBytes.byteLength < 36) return null;
  const timescale = view.getUint32(16, false);
  if (!timescale) return null;
  const earliestPtsSec = (ver === 1 ? Number(view.getBigUint64(20, false)) : view.getUint32(20, false)) / timescale;
  let relTicks = 0;
  const firstOff = ver === 1 ? Number(view.getBigUint64(28, false)) : view.getUint32(24, false);
  let off = ver === 1 ? 36 : 28;
  if (off + 4 > sidxBytes.byteLength) return null;
  const refCount = view.getUint16(off + 2, false);
  off += 4;
  let curByte = sidxEndFileOffset + firstOff;
  let jumpByte = null;
  let lastSapByte = null;
  for (let i = 0; i < refCount && off + 12 <= sidxBytes.byteLength; i++) {
    const w0 = view.getUint32(off, false);
    const subDur = view.getUint32(off + 4, false);
    const w2 = view.getUint32(off + 8, false);
    off += 12;
    const refType = (w0 >>> 31) & 1;
    const refSize = w0 & 0x7fffffff;
    const startsWithSap = ((w2 >>> 31) & 1) === 1;
    const endSec = earliestPtsSec + (relTicks + subDur) / timescale;
    if (refType === 0 && refSize > 0) {
      if (startsWithSap) {
        lastSapByte = curByte;
      }
      if (endSec >= earliestPtsSec + targetSec) {
        jumpByte = !requireSap || startsWithSap ? curByte : lastSapByte;
        break;
      }
      curByte += refSize;
    } else if (refType === 1 && refSize > 0) {
      curByte += refSize;
    }
    relTicks += subDur;
  }
  return jumpByte !== null ? { jumpByte, earliestPtsSec } : null;
}

export async function extractOrTrimMp4({
  url = '',
  bytes = null,
  blob = null,
  fetchFn = null,
  audioOnly = false,
  startSec = null,
  endSec = null,
  allowPrivateNetwork = false,
  signal = null,
  onProgress = null,
  onChunk = null,
  onUpdateInitChunk = null,
} = {}) {
  const reader = createByteReader({ bytes, blob, url, fetchFn, allowPrivateNetwork, signal });
  const moovBytes = await locateMoovBox(reader);
  if (!moovBytes) {
    throw new Error('Cabeçalho MP4 (moov) não encontrado neste arquivo.');
  }

  const parsed = parseClassicMp4Moov(moovBytes);
  if (!parsed) {
    throw new Error('Estrutura MP4 inválida ou incompatível.');
  }

  const outChunks = [];
  let bytesWritten = 0;
  const emitOut = async (u8) => {
    if (!u8 || u8.byteLength === 0) return;
    if (typeof onChunk === 'function') {
      await onChunk(u8);
    } else {
      outChunks.push(u8);
    }
    bytesWritten += u8.byteLength;
  };
  const applyUpdatedInit = async (muxInstance) => {
    const updatedInit = muxInstance?.getUpdatedInitSegment?.();
    if (!updatedInit || updatedInit.byteLength === 0 || bytesWritten < updatedInit.byteLength) return;
    if (typeof onUpdateInitChunk === 'function') {
      await onUpdateInitChunk(updatedInit);
    } else if (outChunks.length > 0 && outChunks[0].byteLength === updatedInit.byteLength) {
      outChunks[0] = updatedInit;
    }
  };

  // Fallback path for already-fragmented MP4s (mvex present, empty stbl)
  if (parsed.isFragmented) {
    const canStreamFmp4 =
      !reader.getCachedFull() &&
      reader.supportsRange() &&
      (reader.isBlobBacked() || reader.getTotalSize() === 0 || reader.getTotalSize() > SMALL_FILE_THRESHOLD);

    if (canStreamFmp4) {
      const total = reader.getTotalSize();
      const hasRange = Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec;
      const scanReader = createPrefetchRangeReader(reader, 2 * 1024 * 1024);
      const MAX_STREAM_BOX_BYTES = 128 * 1024 * 1024;
      const initParts = [];
      let initEnd = 0;
      let cursor = 0;
      let moovFound = false;

      // 1. Read top-level ftyp/moov prefix
      for (let step = 0; step < 32; step++) {
        if (total > 0 && cursor >= total) break;
        const hdrBuf = await scanReader.readRange(cursor, cursor + 16);
        const hdr = readTopLevelBoxHeader(hdrBuf, 0);
        if (!hdr) break;
        const boxSize = hdr.size === 0 ? (total > cursor ? total - cursor : 0) : hdr.size;
        if (boxSize < hdr.headerSize) break;
        if (hdr.type === 'ftyp' || hdr.type === 'moov') {
          if (boxSize > MAX_STREAM_BOX_BYTES) {
            throw new Error('Cabeçalho MP4 excede o limite de memória permitido.');
          }
          initParts.push(await scanReader.readRange(cursor, cursor + boxSize));
          if (hdr.type === 'moov') {
            moovFound = true;
            initEnd = cursor + boxSize;
            cursor = initEnd;
            break;
          }
        }
        cursor += boxSize;
      }

      if (!moovFound || initParts.length === 0) {
        throw new Error('Init fMP4 não encontrado.');
      }
      const initSlice = concatBytes(initParts);

      if (audioOnly) {
        let aMux = null;
        let aScale = 48000;
        let aOrigTrackId = null;
        let sidxChecked = false;
        let sidxJumped = false;
        let sidxOriginSec = 0;
        const ensureAudioMux = (relToFirst) => {
          if (aMux) return aMux;
          aMux = createAudioOnlyFmp4Muxer({
            minSec: relToFirst ? startSec : (sidxOriginSec + startSec),
            maxSec: relToFirst ? endSec : (sidxOriginSec + endSec),
            relativeToFirstFragment: relToFirst,
          });
          if (!aMux.setAudioInit(initSlice)) {
            throw new Error('Este vídeo não possui faixa de áudio.');
          }
          aScale = aMux.getTimescale() || 48000;
          aOrigTrackId = aMux.getOrigAudioTrackId() || null;
          return aMux;
        };
        let firstAudioFragSec = null;
        let pendingMoof = null;
        let pendingMoofGap = 0;
        while (total === 0 || cursor < total) {
          if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
          const hdrBuf = await scanReader.readRange(cursor, cursor + 16);
          if (hdrBuf.byteLength < 8) break;
          const hdr = readTopLevelBoxHeader(hdrBuf, 0);
          if (!hdr) break;
          const boxSize = hdr.size === 0 ? (total > cursor ? total - cursor : 0) : hdr.size;
          if (boxSize < hdr.headerSize) break;
          if (!pendingMoof && !sidxChecked && hdr.type === 'sidx' && hasRange && startSec > 4 && boxSize <= 512 * 1024) {
            const sidxBytes = await scanReader.readRange(cursor, cursor + boxSize);
            const sidxRes = parseSidxJumpOffset(sidxBytes, cursor + boxSize, Math.max(0, startSec - 2));
            sidxChecked = true;
            if (sidxRes?.jumpByte && sidxRes.jumpByte > cursor + boxSize && (total === 0 || sidxRes.jumpByte < total)) {
              sidxJumped = true;
              sidxOriginSec = sidxRes.earliestPtsSec;
              cursor = sidxRes.jumpByte;
              continue;
            }
          }
          if (hdr.type === 'moof') {
            if (boxSize > MAX_STREAM_BOX_BYTES) {
              throw new Error('Fragmento MP4 (moof) excede o limite de memória permitido.');
            }
            ensureAudioMux(!sidxJumped);
            pendingMoof = await scanReader.readRange(cursor, cursor + boxSize);
            pendingMoofGap = 0;
            if (hasRange && endSec > 0) {
              const dt = readFragmentDecodeTimeForTrack(pendingMoof, aOrigTrackId);
              if (dt !== null) {
                const aSec = Number(dt) / aScale;
                if (firstAudioFragSec === null) firstAudioFragSec = aSec;
                if (!sidxJumped && aSec - firstAudioFragSec > endSec + 2.0) {
                  break;
                }
                if (sidxJumped && aSec > sidxOriginSec + endSec + 2.0) {
                  break;
                }
              }
            }
          } else if (hdr.type === 'mdat' && pendingMoof) {
            if (boxSize > MAX_STREAM_BOX_BYTES) {
              throw new Error('Bloco de mídia MP4 (mdat) excede o limite de memória permitido.');
            }
            const mdat = await scanReader.readRange(cursor, cursor + boxSize);
            const adjMoof = pendingMoofGap > 0 ? adjustMoofTrunDataOffsets(pendingMoof, -pendingMoofGap) : pendingMoof;
            const out = ensureAudioMux(!sidxJumped).pushAudioSegment(concatBytes([adjMoof, mdat]));
            pendingMoof = null;
            pendingMoofGap = 0;
            for (const c of out) await emitOut(c);
          } else if (pendingMoof && (hdr.type === 'prft' || hdr.type === 'emsg' || hdr.type === 'free' || hdr.type === 'skip' || hdr.type === 'sidx' || hdr.type === 'ssix' || hdr.type === 'meta' || hdr.type === 'uuid')) {
            pendingMoofGap += boxSize;
          } else {
            pendingMoof = null;
            pendingMoofGap = 0;
          }
          cursor += boxSize;
          if (typeof onProgress === 'function' && total > 0) {
            onProgress({ percent: Math.min(98, Math.round((cursor / total) * 98)), loadedBytes: cursor, totalBytes: total });
          }
        }
        if (aMux) {
          for (const c of aMux.flushPending()) await emitOut(c);
        }
        if (bytesWritten === 0) throw new Error('Nenhum frame de áudio encontrado no trecho selecionado.');
        const dur = hasRange ? Math.max(0.5, endSec - startSec) : 0;
        return {
          bytes: typeof onChunk === 'function' ? null : concatBytes(outChunks),
          bytesWritten,
          durationSec: dur,
          actualStartSec: startSec || 0,
          actualEndSec: endSec || dur,
          ext: 'm4a',
          mimeType: 'audio/mp4',
          hasAudioTrack: true,
        };
      }

      // Streaming video (or video+audio) fMP4 trim: scan moof headers via 2 MiB prefetch buffer, then stream kept fragments
      const parsedInit = parseInitSegment(initSlice);
      const vScale = parsedInit?.timescale || 90000;
      const vOrig = parsedInit?.origTrackId || 1;
      const aEmb = parsedInit?.embeddedAudio || null;
      const aOrig = aEmb?.origTrackId || 2;
      const aScale = aEmb?.timescale || 48000;
      const fragEntries = [];
      const midStreamMoovs = [];
      let scanPos = cursor;
      let pendingMoofInfo = null;
      let pendingMoofGap = 0;
      let videoPassedEnd = false;
      let audioPassedEnd = !aEmb;
      let sidxChecked = false;
      let sidxJumped = false;
      let sidxOriginSec = 0;
      let firstRawBaseSec = null;
      let firstAudioRawBaseSec = null;

      while (total === 0 || scanPos < total) {
        if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
        const hdrBuf = await scanReader.readRange(scanPos, scanPos + 16);
        if (hdrBuf.byteLength < 8) break;
        const hdr = readTopLevelBoxHeader(hdrBuf, 0);
        if (!hdr) break;
        const boxSize = hdr.size === 0 ? (total > scanPos ? total - scanPos : 0) : hdr.size;
        if (boxSize < hdr.headerSize) break;
        if (!pendingMoofInfo && !sidxChecked && hdr.type === 'sidx' && hasRange && startSec > 6 && boxSize <= 512 * 1024) {
          const sidxBytes = await scanReader.readRange(scanPos, scanPos + boxSize);
          const sidxRes = parseSidxJumpOffset(sidxBytes, scanPos + boxSize, Math.max(0, startSec - 4), {
            requireSap: true,
          });
          sidxChecked = true;
          if (sidxRes?.jumpByte && sidxRes.jumpByte > scanPos + boxSize && (total === 0 || sidxRes.jumpByte < total)) {
            sidxJumped = true;
            sidxOriginSec = sidxRes.earliestPtsSec;
            scanPos = sidxRes.jumpByte;
            continue;
          }
        }
        if (hdr.type === 'moov' && boxSize <= 2 * 1024 * 1024) {
          const nextMoov = await scanReader.readRange(scanPos, scanPos + boxSize);
          midStreamMoovs.push({ beforeFragIdx: fragEntries.length, moovBytes: nextMoov });
          pendingMoofInfo = null;
          pendingMoofGap = 0;
        } else if (hdr.type === 'moof') {
          if (boxSize > MAX_STREAM_BOX_BYTES) {
            throw new Error('Fragmento MP4 (moof) excede o limite de memória permitido.');
          }
          pendingMoofInfo = { start: scanPos, size: boxSize };
          pendingMoofGap = 0;
        } else if (hdr.type === 'mdat' && pendingMoofInfo) {
          if (boxSize > MAX_STREAM_BOX_BYTES) {
            throw new Error('Bloco de mídia MP4 (mdat) excede o limite de memória permitido.');
          }
          const moofBytes = await scanReader.readRange(pendingMoofInfo.start, pendingMoofInfo.start + pendingMoofInfo.size);
          const tids = readFragmentTrackIds(moofBytes);
          const isPureAudio = Boolean(aEmb && tids.length === 1 && tids[0] === aOrig);
          const trackScale = isPureAudio ? aScale : vScale;
          const dt = isPureAudio
            ? readFragmentDecodeTimeForTrack(moofBytes, aOrig)
            : (readFragmentDecodeTimeForTrack(moofBytes, vOrig) ?? readFragmentDecodeTime(moofBytes));
          const sec = dt !== null ? Number(dt) / trackScale : 0;
          const targetDurTid = isPureAudio ? aOrig : (tids.includes(vOrig) ? vOrig : null);
          const durTicks = readFragmentDurationTicks(
            moofBytes,
            isPureAudio ? (aEmb?.defaultSampleDuration || 1024) : (parsedInit?.defaultSampleDuration || 0),
            targetDurTid
          );
          const durSec = durTicks > 0n && trackScale > 0 ? Number(durTicks) / trackScale : 0;
          const isSync = isPureAudio
            ? false
            : isVideoFragmentSyncStart(moofBytes, {
                videoTrackId: tids.includes(vOrig) ? vOrig : null,
                defaultSampleFlags: parsedInit?.defaultSampleFlags || null,
              });
          if (firstRawBaseSec === null || sec < firstRawBaseSec) firstRawBaseSec = sec;
          if (isPureAudio) {
            if (firstAudioRawBaseSec === null || sec < firstAudioRawBaseSec) firstAudioRawBaseSec = sec;
          }
          fragEntries.push({
            moofStart: pendingMoofInfo.start,
            moofSize: pendingMoofInfo.size,
            mdatStart: scanPos,
            mdatSize: boxSize,
            gapBytes: pendingMoofGap,
            isPureAudio,
            sec,
            durSec,
            isSync,
          });
          pendingMoofInfo = null;
          pendingMoofGap = 0;
          const passedLimit = sidxJumped
            ? sec > sidxOriginSec + endSec + 2.5
            : sec - firstRawBaseSec > endSec + 2.5;
          if (hasRange) {
            if (passedLimit) {
              if (isPureAudio) audioPassedEnd = true;
              else videoPassedEnd = true;
            }
            if (!isPureAudio && aEmb && tids.includes(aOrig)) {
              const aDt = readFragmentDecodeTimeForTrack(moofBytes, aOrig);
              if (aDt !== null && aScale > 0) {
                const aSec = Number(aDt) / aScale;
                if (firstAudioRawBaseSec === null || aSec < firstAudioRawBaseSec) firstAudioRawBaseSec = aSec;
                const aPassed = sidxJumped
                  ? aSec > sidxOriginSec + endSec + 2.5
                  : aSec - firstAudioRawBaseSec > endSec + 2.5;
                if (aPassed) audioPassedEnd = true;
              } else if (passedLimit) {
                audioPassedEnd = true;
              }
            }
            if (videoPassedEnd && audioPassedEnd && fragEntries.length > 1) {
              break;
            }
          }
        } else if (pendingMoofInfo && (hdr.type === 'prft' || hdr.type === 'emsg' || hdr.type === 'free' || hdr.type === 'skip' || hdr.type === 'sidx' || hdr.type === 'ssix' || hdr.type === 'meta' || hdr.type === 'uuid')) {
          pendingMoofGap += boxSize;
        } else {
          pendingMoofInfo = null;
          pendingMoofGap = 0;
        }
        scanPos += boxSize;
      }

      const keptIndices = [];
      let rawBaseSec = sidxJumped ? sidxOriginSec : 0;
      if (!sidxJumped && fragEntries.length > 0) {
        rawBaseSec = fragEntries[0].sec;
        for (let i = 1; i < fragEntries.length; i++) {
          if (fragEntries[i].sec < rawBaseSec) rawBaseSec = fragEntries[i].sec;
        }
      }
      let actualStartAbs = rawBaseSec + (startSec || 0);
      let muxMaxEndAbs = hasRange ? rawBaseSec + endSec : null;
      if (hasRange && fragEntries.length > 0) {
        const nextAudioSecByIdx = new Array(fragEntries.length).fill(null);
        let nextAudioSec = null;
        for (let i = fragEntries.length - 1; i >= 0; i--) {
          nextAudioSecByIdx[i] = nextAudioSec;
          if (fragEntries[i].isPureAudio) nextAudioSec = fragEntries[i].sec;
        }

        let lastSyncVideoIdx = -1;
        let firstVideoIdx = -1;
        for (let i = 0; i < fragEntries.length; i++) {
          const fe = fragEntries[i];
          if (fe.isPureAudio) continue;
          const relSec = fe.sec - rawBaseSec;
          if (firstVideoIdx === -1) firstVideoIdx = i;
          if (relSec <= startSec + 0.05 && fe.isSync) lastSyncVideoIdx = i;
          if (relSec >= startSec) break;
        }
        const startVideoIdx = lastSyncVideoIdx >= 0 ? lastSyncVideoIdx : Math.max(0, firstVideoIdx);
        actualStartAbs = fragEntries[startVideoIdx]?.sec ?? (rawBaseSec + startSec);

        let lastKeptVideoIdx = -1;
        for (let i = 0; i < fragEntries.length; i++) {
          const fe = fragEntries[i];
          if (!fe.isPureAudio) {
            const relSec = fe.sec - rawBaseSec;
            if (i === startVideoIdx || (i > startVideoIdx && relSec < endSec - 0.001)) {
              keptIndices.push(i);
              lastKeptVideoIdx = i;
            }
          }
        }

        let lastVideoEndAbsSec = rawBaseSec + endSec;
        if (lastKeptVideoIdx >= 0) {
          let nextVideoFe = null;
          for (let j = lastKeptVideoIdx + 1; j < fragEntries.length; j++) {
            if (!fragEntries[j].isPureAudio) {
              nextVideoFe = fragEntries[j];
              break;
            }
          }
          const lastV = fragEntries[lastKeptVideoIdx];
          if (nextVideoFe && nextVideoFe.sec > lastV.sec) {
            lastVideoEndAbsSec = nextVideoFe.sec;
          } else if (lastV.durSec > 0) {
            lastVideoEndAbsSec = lastV.sec + lastV.durSec;
          }
        }
        muxMaxEndAbs = lastVideoEndAbsSec;

        for (let i = 0; i < fragEntries.length; i++) {
          const fe = fragEntries[i];
          if (!fe.isPureAudio) continue;
          const nextASec = nextAudioSecByIdx[i];
          const approxAudioEnd = nextASec !== null ? nextASec : fe.sec + (fe.durSec > 0 ? fe.durSec : 12);
          if (approxAudioEnd > actualStartAbs - 0.1 && fe.sec <= muxMaxEndAbs + 0.1) {
            keptIndices.push(i);
          }
        }
        keptIndices.sort((a, b) => a - b);
      } else {
        for (let i = 0; i < fragEntries.length; i++) keptIndices.push(i);
      }

      const mux = createFmp4Muxer({ hasAudio: false, maxEndSec: hasRange ? muxMaxEndAbs : null });
      mux.setVideoInit(initSlice);
      let nextMidMoov = 0;
      const span = Math.max(1, keptIndices.length);
      for (let k = 0; k < keptIndices.length; k++) {
        if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
        const origIdx = keptIndices[k];
        while (nextMidMoov < midStreamMoovs.length && midStreamMoovs[nextMidMoov].beforeFragIdx <= origIdx) {
          mux.setVideoInit(midStreamMoovs[nextMidMoov].moovBytes);
          nextMidMoov++;
        }
        const fe = fragEntries[origIdx];
        let moofBytes = await scanReader.readRange(fe.moofStart, fe.moofStart + fe.moofSize);
        if (fe.gapBytes > 0) {
          moofBytes = adjustMoofTrunDataOffsets(moofBytes, -fe.gapBytes);
        }
        const mdatBytes = await scanReader.readRange(fe.mdatStart, fe.mdatStart + fe.mdatSize);
        const out = mux.pushVideoSegment(concatBytes([moofBytes, mdatBytes]));
        for (const c of out) await emitOut(c);
        if (typeof onProgress === 'function') {
          onProgress({ percent: Math.round(((k + 1) / span) * 98), loadedBytes: bytesWritten, totalBytes: total || bytesWritten });
        }
      }
      for (const c of mux.flushPending()) await emitOut(c);
      await applyUpdatedInit(mux);
      const actualStart = Math.max(0, actualStartAbs - rawBaseSec);
      const actualEnd = hasRange ? Math.max(actualStart + 0.5, muxMaxEndAbs - rawBaseSec) : 0;
      const dur = hasRange ? Math.max(0.5, actualEnd - actualStart) : 0;
      return {
        bytes: typeof onChunk === 'function' ? null : concatBytes(outChunks),
        bytesWritten,
        durationSec: dur,
        actualStartSec: actualStart,
        actualEndSec: hasRange ? actualEnd : dur,
        ext: 'mp4',
        mimeType: 'video/mp4',
        hasAudioTrack: mux.hasAudioTrack(),
      };
    }

    const full = await reader.readFull();
    const top = parseBoxes(full);
    const moovBox = findBox(top, 'moov');
    if (!moovBox) throw new Error('Init fMP4 não encontrado.');
    const initSlice = full.subarray(0, moovBox.end);
    const frags = extractFragments(full);

    if (audioOnly) {
      const aMux = createAudioOnlyFmp4Muxer({
        minSec: startSec,
        maxSec: endSec,
        relativeToFirstFragment: true,
      });
      if (!aMux.setAudioInit(initSlice)) {
        throw new Error('Este vídeo não possui faixa de áudio.');
      }
      for (let i = 0; i < frags.length; i++) {
        if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
        const out = aMux.pushAudioSegment(concatBytes([frags[i].moof, frags[i].mdat]));
        for (const c of out) await emitOut(c);
        if (typeof onProgress === 'function') {
          onProgress({ percent: Math.round(((i + 1) / Math.max(1, frags.length)) * 98), loadedBytes: bytesWritten, totalBytes: full.byteLength });
        }
      }
      for (const c of aMux.flushPending()) await emitOut(c);
      if (bytesWritten === 0) throw new Error('Nenhum frame de áudio encontrado no trecho selecionado.');
      const dur = Number.isFinite(startSec) && Number.isFinite(endSec) ? Math.max(0.5, endSec - startSec) : 0;
      return {
        bytes: typeof onChunk === 'function' ? null : concatBytes(outChunks),
        bytesWritten,
        durationSec: dur,
        actualStartSec: startSec || 0,
        actualEndSec: endSec || dur,
        ext: 'm4a',
        mimeType: 'audio/mp4',
        hasAudioTrack: true,
      };
    }

    const parsedInit = parseInitSegment(initSlice);
    const vScale = parsedInit?.timescale || 90000;
    const vOrig = parsedInit?.origTrackId || 1;
    const aEmb = parsedInit?.embeddedAudio || null;
    const aOrig = aEmb?.origTrackId || 2;
    const aScale = aEmb?.timescale || 48000;
    const hasRange = Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec;
    const fragMeta = frags.map((f) => {
      const tids = readFragmentTrackIds(f.moof);
      const isPureAudio = Boolean(aEmb && tids.length === 1 && tids[0] === aOrig);
      const trackScale = isPureAudio ? aScale : vScale;
      const dt = isPureAudio
        ? readFragmentDecodeTimeForTrack(f.moof, aOrig)
        : (readFragmentDecodeTimeForTrack(f.moof, vOrig) ?? readFragmentDecodeTime(f.moof));
      const sec = dt !== null ? Number(dt) / trackScale : 0;
      const targetDurTid = isPureAudio ? aOrig : (tids.includes(vOrig) ? vOrig : null);
      const durTicks = readFragmentDurationTicks(
        f.moof,
        isPureAudio ? (aEmb?.defaultSampleDuration || 1024) : (parsedInit?.defaultSampleDuration || 0),
        targetDurTid
      );
      const durSec = durTicks > 0n && trackScale > 0 ? Number(durTicks) / trackScale : 0;
      const isSync = isPureAudio
        ? false
        : isVideoFragmentSyncStart(f.moof, {
            videoTrackId: tids.includes(vOrig) ? vOrig : null,
            defaultSampleFlags: parsedInit?.defaultSampleFlags || null,
          });
      return { isPureAudio, sec, durSec, isSync };
    });

    const keptIndices = [];
    let rawBaseSec = 0;
    if (fragMeta.length > 0) {
      rawBaseSec = fragMeta[0].sec;
      for (let i = 1; i < fragMeta.length; i++) {
        if (fragMeta[i].sec < rawBaseSec) rawBaseSec = fragMeta[i].sec;
      }
    }
    let actualStartAbs = rawBaseSec + (startSec || 0);
    let muxMaxEndAbs = hasRange ? rawBaseSec + endSec : null;
    if (hasRange && fragMeta.length > 0) {
      const nextAudioSecByIdx = new Array(fragMeta.length).fill(null);
      let nextAudioSec = null;
      for (let i = fragMeta.length - 1; i >= 0; i--) {
        nextAudioSecByIdx[i] = nextAudioSec;
        if (fragMeta[i].isPureAudio) nextAudioSec = fragMeta[i].sec;
      }

      let lastSyncVideoIdx = -1;
      let firstVideoIdx = -1;
      for (let i = 0; i < fragMeta.length; i++) {
        if (fragMeta[i].isPureAudio) continue;
        const relSec = fragMeta[i].sec - rawBaseSec;
        if (firstVideoIdx === -1) firstVideoIdx = i;
        if (relSec <= startSec + 0.05 && fragMeta[i].isSync) lastSyncVideoIdx = i;
        if (relSec >= startSec) break;
      }
      const startVideoIdx = lastSyncVideoIdx >= 0 ? lastSyncVideoIdx : Math.max(0, firstVideoIdx);
      actualStartAbs = fragMeta[startVideoIdx]?.sec ?? (rawBaseSec + startSec);

      let lastKeptVideoIdx = -1;
      for (let i = 0; i < fragMeta.length; i++) {
        const fm = fragMeta[i];
        if (!fm.isPureAudio) {
          const relSec = fm.sec - rawBaseSec;
          if (i === startVideoIdx || (i > startVideoIdx && relSec < endSec - 0.001)) {
            keptIndices.push(i);
            lastKeptVideoIdx = i;
          }
        }
      }

      let lastVideoEndAbsSec = rawBaseSec + endSec;
      if (lastKeptVideoIdx >= 0) {
        let nextVideoFm = null;
        for (let j = lastKeptVideoIdx + 1; j < fragMeta.length; j++) {
          if (!fragMeta[j].isPureAudio) {
            nextVideoFm = fragMeta[j];
            break;
          }
        }
        const lastV = fragMeta[lastKeptVideoIdx];
        if (nextVideoFm && nextVideoFm.sec > lastV.sec) {
          lastVideoEndAbsSec = nextVideoFm.sec;
        } else if (lastV.durSec > 0) {
          lastVideoEndAbsSec = lastV.sec + lastV.durSec;
        }
      }
      muxMaxEndAbs = lastVideoEndAbsSec;

      for (let i = 0; i < fragMeta.length; i++) {
        const fm = fragMeta[i];
        if (!fm.isPureAudio) continue;
        const nextASec = nextAudioSecByIdx[i];
        const approxAudioEnd = nextASec !== null ? nextASec : fm.sec + (fm.durSec > 0 ? fm.durSec : 12);
        if (approxAudioEnd > actualStartAbs - 0.1 && fm.sec <= muxMaxEndAbs + 0.1) {
          keptIndices.push(i);
        }
      }
      keptIndices.sort((a, b) => a - b);
    } else {
      for (let i = 0; i < frags.length; i++) keptIndices.push(i);
    }

    const mux = createFmp4Muxer({ hasAudio: false, maxEndSec: hasRange ? muxMaxEndAbs : null });
    mux.setVideoInit(initSlice);
    const span = Math.max(1, keptIndices.length);
    for (let k = 0; k < keptIndices.length; k++) {
      if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
      const idx = keptIndices[k];
      const out = mux.pushVideoSegment(concatBytes([frags[idx].moof, frags[idx].mdat]));
      for (const c of out) await emitOut(c);
      if (typeof onProgress === 'function') {
        onProgress({ percent: Math.round(((k + 1) / span) * 98), loadedBytes: bytesWritten, totalBytes: full.byteLength });
      }
    }
    for (const c of mux.flushPending()) await emitOut(c);
    await applyUpdatedInit(mux);
    const actualStart = Math.max(0, actualStartAbs - rawBaseSec);
    const actualEnd = hasRange ? Math.max(actualStart + 0.5, muxMaxEndAbs - rawBaseSec) : 0;
    const dur = hasRange ? Math.max(0.5, actualEnd - actualStart) : 0;
    return {
      bytes: typeof onChunk === 'function' ? null : concatBytes(outChunks),
      bytesWritten,
      durationSec: dur,
      actualStartSec: actualStart,
      actualEndSec: hasRange ? actualEnd : dur,
      ext: 'mp4',
      mimeType: 'video/mp4',
      hasAudioTrack: mux.hasAudioTrack(),
    };
  }

  // Classic MP4 (moov/stbl) path
  const { videoTrak, audioTrak } = parsed;
  if (audioOnly && (!audioTrak || audioTrak.samples.length === 0)) {
    throw new Error('Este vídeo não possui faixa de áudio.');
  }
  if (!audioOnly && (!videoTrak || videoTrak.samples.length === 0)) {
    throw new Error('Nenhuma faixa de vídeo válida encontrada neste MP4.');
  }

  const hasRange = Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec + 0.05;
  const reqStart = hasRange ? Math.max(0, startSec) : 0;
  const reqEnd = hasRange ? endSec : Infinity;

  let selectedVideoSamples = [];
  let selectedAudioSamples = [];
  let actualStartSec = reqStart;
  let actualEndSec = reqEnd;

  if (!audioOnly && videoTrak) {
    const vSamples = videoTrak.samples;
    const vScale = videoTrak.timescale;
    const vEditDelay = Number(videoTrak.editDelaySec) || 0;
    const vEditStart = videoTrak.editMediaStartTicks || 0n;
    let firstIdx = 0;
    if (hasRange) {
      const startTick = BigInt(Math.max(0, Math.floor((reqStart - vEditDelay) * vScale))) + vEditStart;
      let lastSyncIdx = 0;
      for (let i = 0; i < vSamples.length; i++) {
        if (vSamples[i].dts > startTick) break;
        if (vSamples[i].isSync) lastSyncIdx = i;
      }
      firstIdx = lastSyncIdx;
    }
    let lastIdx = vSamples.length - 1;
    if (hasRange && Number.isFinite(reqEnd)) {
      const endTick = BigInt(Math.max(0, Math.ceil((reqEnd - vEditDelay) * vScale))) + vEditStart;
      for (let i = firstIdx; i < vSamples.length; i++) {
        if (vSamples[i].dts >= endTick && i > firstIdx) {
          lastIdx = i - 1;
          break;
        }
      }
    }
    selectedVideoSamples = vSamples.slice(firstIdx, lastIdx + 1);
    if (selectedVideoSamples.length === 0) {
      throw new Error('Trecho selecionado fora da duração do vídeo.');
    }
    let minPresTicks =
      selectedVideoSamples[0].dts + BigInt(selectedVideoSamples[0].ctsOffset || 0) - vEditStart;
    const scanLimit = Math.min(16, selectedVideoSamples.length);
    for (let i = 1; i < scanLimit; i++) {
      const cand = selectedVideoSamples[i].dts + BigInt(selectedVideoSamples[i].ctsOffset || 0) - vEditStart;
      if (cand < minPresTicks) minPresTicks = cand;
    }
    actualStartSec = Math.max(0, vEditDelay + Number(minPresTicks) / vScale);
    const lastV = selectedVideoSamples[selectedVideoSamples.length - 1];
    actualEndSec = Math.max(actualStartSec + 0.05, vEditDelay + Number(lastV.dts + BigInt(lastV.duration) - vEditStart) / vScale);
  }

  if (audioTrak && audioTrak.samples.length > 0) {
    const aSamples = audioTrak.samples;
    const aScale = audioTrak.timescale;
    const aEditDelay = Number(audioTrak.editDelaySec) || 0;
    const aEditStart = audioTrak.editMediaStartTicks || 0n;
    const aStartSec = audioOnly ? reqStart : actualStartSec;
    const aEndSec = audioOnly ? reqEnd : actualEndSec;
    const aStartTick = BigInt(Math.max(0, Math.floor((aStartSec - aEditDelay) * aScale))) + aEditStart;
    const aEndTick = Number.isFinite(aEndSec)
      ? BigInt(Math.max(0, Math.ceil((aEndSec - aEditDelay) * aScale))) + aEditStart
      : null;

    for (let i = 0; i < aSamples.length; i++) {
      const s = aSamples[i];
      if (s.dts + BigInt(s.duration) <= aStartTick) continue;
      if (aEndTick !== null && s.dts >= aEndTick && selectedAudioSamples.length > 0) break;
      selectedAudioSamples.push(s);
    }
    if (audioOnly) {
      if (selectedAudioSamples.length === 0) {
        throw new Error('Trecho selecionado fora da duração do áudio.');
      }
      actualStartSec = Math.max(0, aEditDelay + Number(selectedAudioSamples[0].dts - aEditStart) / aScale);
      const lastA = selectedAudioSamples[selectedAudioSamples.length - 1];
      actualEndSec = Math.max(actualStartSec + 0.05, aEditDelay + Number(lastA.dts + BigInt(lastA.duration) - aEditStart) / aScale);
    }
  }

  const allSelectedSamples = audioOnly
    ? selectedAudioSamples
    : [...selectedVideoSamples, ...selectedAudioSamples];
  const totalFetchBytes = coalesceByteRanges(allSelectedSamples).reduce(
    (acc, w) => acc + (w.end - w.start),
    0
  );

  let vBaseDts = !audioOnly && selectedVideoSamples.length > 0 ? selectedVideoSamples[0].dts : 0n;
  let videoEditMediaTimeTicks = 0n;
  if (!audioOnly && selectedVideoSamples.length > 0 && videoTrak.hasCtts) {
    // Ensure leading open-GOP B-frames never produce negative presentation time (pts < 0),
    // and emit edts/elst when the first presentation timestamp sits above DTS (closed-GOP B-frames).
    let minPts = selectedVideoSamples[0].dts + BigInt(selectedVideoSamples[0].ctsOffset || 0);
    const checkCount = Math.min(selectedVideoSamples.length, 8);
    for (let i = 1; i < checkCount; i++) {
      const p = selectedVideoSamples[i].dts + BigInt(selectedVideoSamples[i].ctsOffset || 0);
      if (p < minPts) minPts = p;
    }
    if (minPts < vBaseDts) {
      vBaseDts = minPts;
    } else if (minPts > vBaseDts) {
      videoEditMediaTimeTicks = minPts - vBaseDts;
    }
  }

  // Emit fMP4 / M4A init segment
  const initBytes = buildInitFromClassicTraks({
    videoTrak: audioOnly ? null : videoTrak,
    audioTrak: selectedAudioSamples.length > 0 ? audioTrak : null,
    videoEditMediaTimeTicks,
  });
  await emitOut(initBytes);

  const videoGroups = audioOnly ? [] : groupSamplesIntoChunks(selectedVideoSamples, videoTrak.timescale, 1.5);
  const audioGroups = selectedAudioSamples.length > 0
    ? groupSamplesIntoChunks(selectedAudioSamples, audioTrak.timescale, 1.5)
    : [];
  let aBaseDts = selectedAudioSamples.length > 0 ? selectedAudioSamples[0].dts : 0n;
  if (!audioOnly && selectedAudioSamples.length > 0 && audioTrak) {
    // Rebase audio relative to common presentation origin (preserving intentional audio delay / elst offset)
    const aEditDelay = Number(audioTrak.editDelaySec) || 0;
    const aEditStart = audioTrak.editMediaStartTicks || 0n;
    const expectedOriginTick = BigInt(Math.round((actualStartSec - aEditDelay) * audioTrak.timescale)) + aEditStart;
    if (selectedAudioSamples[0].dts > expectedOriginTick) {
      aBaseDts = expectedOriginTick;
    }
  }
  const vIndexEntries = [];
  const aIndexEntries = [];
  let seqNum = 1;

  // Build time-ordered interleaved fragment schedule, then fetch & emit in ~8 MiB batches to bound RAM
  const scheduledOps = [];
  let vi = 0;
  let ai = 0;
  while (vi < videoGroups.length || ai < audioGroups.length) {
    const vSec = vi < videoGroups.length
      ? Number(videoGroups[vi][0].dts - vBaseDts) / videoTrak.timescale
      : Infinity;
    const aSec = ai < audioGroups.length
      ? Number(audioGroups[ai][0].dts - aBaseDts) / audioTrak.timescale
      : Infinity;
    if (vi < videoGroups.length && vSec <= aSec + 0.05) {
      scheduledOps.push({ isVideo: true, grp: videoGroups[vi++] });
    } else if (ai < audioGroups.length) {
      scheduledOps.push({ isVideo: false, grp: audioGroups[ai++] });
    }
  }

  const MAX_BATCH_BYTES = 8 * 1024 * 1024;
  let loadedBytes = 0;
  let opIdx = 0;

  while (opIdx < scheduledOps.length) {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    const batchOps = [];
    const batchSamples = [];
    let batchSampleBytes = 0;

    while (opIdx < scheduledOps.length) {
      const op = scheduledOps[opIdx];
      let opBytes = 0;
      for (const s of op.grp) opBytes += s.size;
      if (batchOps.length > 0 && batchSampleBytes + opBytes > MAX_BATCH_BYTES) break;
      batchOps.push(op);
      for (const s of op.grp) batchSamples.push(s);
      batchSampleBytes += opBytes;
      opIdx++;
    }

    const batchWindows = coalesceByteRanges(batchSamples);
    const fetchedWindows = [];
    for (let i = 0; i < batchWindows.length; i++) {
      if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
      const win = batchWindows[i];
      const data = await reader.readRange(win.start, win.end);
      fetchedWindows.push({ start: win.start, end: win.start + data.byteLength, data });
      loadedBytes += data.byteLength;
      if (typeof onProgress === 'function') {
        const pct = totalFetchBytes > 0 ? Math.min(95, Math.round((loadedBytes / totalFetchBytes) * 95)) : 50;
        onProgress({ percent: pct, loadedBytes, totalBytes: totalFetchBytes });
      }
    }

    const extractSampleBytes = (sample) => {
      for (let i = 0; i < fetchedWindows.length; i++) {
        const w = fetchedWindows[i];
        if (sample.offset >= w.start && sample.offset + sample.size <= w.end) {
          const rel = sample.offset - w.start;
          return w.data.subarray(rel, rel + sample.size);
        }
      }
      throw new Error('Faixa de bytes de mídia truncada ou indisponível no servidor.');
    };

    for (const op of batchOps) {
      if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
      const payloads = op.grp.map(extractSampleBytes);
      const moofOffset = BigInt(bytesWritten);
      if (op.isVideo) {
        const frag = buildFragmentFromClassicSamples(op.grp, payloads, {
          trackId: 1,
          seqNum: seqNum++,
          baseDts: vBaseDts,
          isVideo: true,
          hasCtts: videoTrak.hasCtts,
          cttsSigned: videoTrak.cttsSigned,
        });
        if (vIndexEntries.length === 0 || frag.isSync) {
          vIndexEntries.push({ time: frag.time, moofOffset });
        }
        await emitOut(frag.bytes);
      } else {
        const aTid = audioOnly ? 1 : 2;
        const frag = buildFragmentFromClassicSamples(op.grp, payloads, {
          trackId: aTid,
          seqNum: seqNum++,
          baseDts: aBaseDts,
          isVideo: false,
          hasCtts: false,
          cttsSigned: false,
        });
        if (audioOnly) {
          vIndexEntries.push({ time: frag.time, moofOffset }); // trackId=1 in buildMfraBox
        } else {
          aIndexEntries.push({ time: frag.time, moofOffset });
        }
        await emitOut(frag.bytes);
      }
    }
  }

  if (vIndexEntries.length > 0 || aIndexEntries.length > 0) {
    await emitOut(buildMfraBox(vIndexEntries, aIndexEntries));
  }

  if (typeof onProgress === 'function') {
    onProgress({ percent: 100, loadedBytes: totalFetchBytes, totalBytes: totalFetchBytes });
  }

  const durationSec = Math.max(0, actualEndSec - actualStartSec);
  return {
    bytes: typeof onChunk === 'function' ? null : concatBytes(outChunks),
    bytesWritten,
    durationSec,
    actualStartSec,
    actualEndSec,
    ext: audioOnly ? 'm4a' : 'mp4',
    mimeType: audioOnly ? 'audio/mp4' : 'video/mp4',
    hasAudioTrack: selectedAudioSamples.length > 0,
  };
}

// ============================================================================
// Pure-JS Lossless Audio Trimming (MP3, WAV, M4A/MP4, ADTS AAC) + Web Audio WAV
// ============================================================================

const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_SAMPLERATES_V1 = [44100, 48000, 32000, 0];
const MP3_SAMPLERATES_V2 = [22050, 24000, 16000, 0];
const MP3_SAMPLERATES_V25 = [11025, 12000, 8000, 0];

function parseMp3FrameHeader(bytes, pos) {
  if (pos + 4 > bytes.byteLength) return null;
  const b0 = bytes[pos];
  const b1 = bytes[pos + 1];
  const b2 = bytes[pos + 2];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  if (versionBits === 1 || layerBits !== 1) return null; // Layer III only

  const bitrateIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) return null;

  const isMpeg1 = versionBits === 3;
  const bitrateKbps = isMpeg1 ? MP3_BITRATES_V1_L3[bitrateIdx] : MP3_BITRATES_V2_L3[bitrateIdx];
  const sampleRate = isMpeg1
    ? MP3_SAMPLERATES_V1[srIdx]
    : versionBits === 2
      ? MP3_SAMPLERATES_V2[srIdx]
      : MP3_SAMPLERATES_V25[srIdx];
  if (!bitrateKbps || !sampleRate) return null;

  const samplesPerFrame = isMpeg1 ? 1152 : 576;
  const coeff = isMpeg1 ? 144 : 72;
  const frameLen = Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + padding;
  if (frameLen < 4 || pos + frameLen > bytes.byteLength) return null;

  return {
    frameLen,
    samplesPerFrame,
    sampleRate,
    versionBits,
    layerBits,
    durationSec: samplesPerFrame / sampleRate,
  };
}

function skipId3v2Offset(bytes) {
  let pos = 0;
  while (pos + 10 <= bytes.byteLength && bytes[pos] === 0x49 && bytes[pos + 1] === 0x44 && bytes[pos + 2] === 0x33) {
    const flags = bytes[pos + 5];
    const size =
      ((bytes[pos + 6] & 0x7f) << 21) |
      ((bytes[pos + 7] & 0x7f) << 14) |
      ((bytes[pos + 8] & 0x7f) << 7) |
      (bytes[pos + 9] & 0x7f);
    pos += 10 + size + ((flags & 0x10) ? 10 : 0);
  }
  return Math.min(pos, bytes.byteLength);
}

function isXingOrVbriFrame(bytes, frameStart, frameLen) {
  const sliceEnd = Math.min(bytes.byteLength, frameStart + frameLen);
  const check = (off, tag) =>
    off + 4 <= sliceEnd &&
    bytes[off] === tag.charCodeAt(0) &&
    bytes[off + 1] === tag.charCodeAt(1) &&
    bytes[off + 2] === tag.charCodeAt(2) &&
    bytes[off + 3] === tag.charCodeAt(3);
  for (const off of [frameStart + 13, frameStart + 21, frameStart + 36]) {
    if (check(off, 'Xing') || check(off, 'Info') || check(off, 'VBRI')) return true;
  }
  return false;
}

export function trimMp3Bytes(inputBytes, startSec, endSec) {
  const bytes = toU8(inputBytes);
  let pos = skipId3v2Offset(bytes);

  // Strip trailing ID3v1 tag if present
  let endLimit = bytes.byteLength;
  if (endLimit >= 128 && readAscii(bytes, endLimit - 128, 3) === 'TAG') {
    endLimit -= 128;
  }

  const slices = [];
  let curSec = 0;
  let keptDurationSec = 0;
  let seenFirstFrame = false;
  let lockedVersion = -1;
  let lockedSampleRate = 0;

  while (pos + 4 <= endLimit) {
    const hdr = parseMp3FrameHeader(bytes, pos);
    if (!hdr || pos + hdr.frameLen > endLimit) {
      pos++;
      continue;
    }
    if (lockedVersion >= 0) {
      if (hdr.versionBits !== lockedVersion || hdr.sampleRate !== lockedSampleRate) {
        pos++;
        continue;
      }
    } else if (pos + hdr.frameLen + 4 <= endLimit) {
      const nextHdr = parseMp3FrameHeader(bytes, pos + hdr.frameLen);
      if (!nextHdr || nextHdr.versionBits !== hdr.versionBits || nextHdr.sampleRate !== hdr.sampleRate) {
        pos++;
        continue;
      }
      lockedVersion = hdr.versionBits;
      lockedSampleRate = hdr.sampleRate;
    }
    if (!seenFirstFrame) {
      seenFirstFrame = true;
      if (isXingOrVbriFrame(bytes, pos, hdr.frameLen)) {
        pos += hdr.frameLen;
        continue;
      }
    }
    const frameStart = curSec;
    const frameEnd = curSec + hdr.durationSec;
    curSec = frameEnd;

    if (frameEnd > startSec && frameStart < endSec) {
      slices.push(bytes.subarray(pos, pos + hdr.frameLen));
      keptDurationSec += hdr.durationSec;
    }
    pos += hdr.frameLen;
    if (frameStart >= endSec && slices.length > 0) break;
  }

  if (slices.length === 0) {
    throw new Error('Não foram encontrados frames MP3 no trecho selecionado.');
  }

  return {
    bytes: concatBytes(slices),
    ext: 'mp3',
    mimeType: 'audio/mpeg',
    durationSec: keptDurationSec,
  };
}

export function trimWavBytes(inputBytes, startSec, endSec) {
  const bytes = toU8(inputBytes);
  if (bytes.byteLength < 44 || readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WAVE') {
    throw new Error('Cabeçalho WAV inválido.');
  }
  const view = makeView(bytes);
  let pos = 12;
  let fmt = null;
  let dataStart = -1;
  let dataSize = 0;

  while (pos + 8 <= bytes.byteLength) {
    const id = readAscii(bytes, pos, 4);
    const sz = view.getUint32(pos + 4, true);
    const payloadStart = pos + 8;
    if (sz > bytes.byteLength - payloadStart) break;
    if (id === 'fmt ' && sz >= 16) {
      fmt = {
        audioFormat: view.getUint16(payloadStart, true),
        numChannels: view.getUint16(payloadStart + 2, true),
        sampleRate: view.getUint32(payloadStart + 4, true),
        byteRate: view.getUint32(payloadStart + 8, true),
        blockAlign: view.getUint16(payloadStart + 12, true),
        bitsPerSample: view.getUint16(payloadStart + 14, true),
        rawChunk: bytes.subarray(pos, payloadStart + sz),
      };
    } else if (id === 'data' && dataStart < 0) {
      dataStart = payloadStart;
      dataSize = sz;
    }
    if (fmt && dataStart >= 0) break;
    pos = payloadStart + sz + (sz & 1);
  }

  if (!fmt || dataStart < 0 || !fmt.sampleRate || !fmt.blockAlign) {
    throw new Error('Estrutura WAV incompleta para recorte.');
  }
  if (fmt.audioFormat !== 1 && fmt.audioFormat !== 3 && fmt.audioFormat !== 0xfffe) {
    throw new Error(`Formato WAV comprimido não suportado para recorte direto (${fmt.audioFormat}).`);
  }
  if (fmt.audioFormat === 0xfffe) {
    // WAVE_FORMAT_EXTENSIBLE: verify SubFormat GUID is PCM (1) or IEEE Float (3) with standard Microsoft tail
    const rc = fmt.rawChunk;
    if (!rc || rc.byteLength < 48) {
      throw new Error('Cabeçalho WAVE_FORMAT_EXTENSIBLE incompleto.');
    }
    const rcv = makeView(rc);
    const subFmt = rcv.getUint16(8 + 24, true);
    const expectedTail = [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
    let tailOk = (subFmt === 1 || subFmt === 3);
    for (let i = 0; tailOk && i < expectedTail.length; i++) {
      if (rc[8 + 26 + i] !== expectedTail[i]) tailOk = false;
    }
    if (!tailOk) {
      throw new Error(`SubFormat WAV extensível não suportado (${subFmt}).`);
    }
  }

  const totalFrames = Math.floor(dataSize / fmt.blockAlign);
  const startFrame = Math.max(0, Math.min(totalFrames, Math.floor(startSec * fmt.sampleRate)));
  const endFrame = Math.max(startFrame, Math.min(totalFrames, Math.ceil(endSec * fmt.sampleRate)));
  if (endFrame <= startFrame) {
    throw new Error('Trecho selecionado fora da duração do áudio WAV.');
  }

  const pcmSlice = bytes.subarray(
    dataStart + startFrame * fmt.blockAlign,
    dataStart + endFrame * fmt.blockAlign
  );
  const outLen = 12 + fmt.rawChunk.byteLength + (fmt.rawChunk.byteLength & 1) + 8 + pcmSlice.byteLength;
  const out = new Uint8Array(outLen);
  const ov = makeView(out);
  writeAscii(out, 0, 'RIFF');
  ov.setUint32(4, outLen - 8, true);
  writeAscii(out, 8, 'WAVE');
  let cursor = 12;
  out.set(fmt.rawChunk, cursor);
  cursor += fmt.rawChunk.byteLength + (fmt.rawChunk.byteLength & 1);
  writeAscii(out, cursor, 'data');
  ov.setUint32(cursor + 4, pcmSlice.byteLength, true);
  out.set(pcmSlice, cursor + 8);

  return {
    bytes: out,
    ext: 'wav',
    mimeType: 'audio/wav',
    durationSec: (endFrame - startFrame) / fmt.sampleRate,
  };
}

export function encodeAudioBufferToWav(audioBuffer, startSec = 0, endSec = null) {
  const sampleRate = Number(audioBuffer.sampleRate) || 44100;
  const srcChannelCount = Math.max(1, Number(audioBuffer.numberOfChannels) || 1);
  const numChannels = srcChannelCount === 1 ? 1 : 2;
  const totalFrames = Number(audioBuffer.length) || 0;
  const startFrame = Math.max(0, Math.min(totalFrames, Math.floor((startSec || 0) * sampleRate)));
  const endFrame =
    endSec !== null && Number.isFinite(endSec)
      ? Math.max(startFrame, Math.min(totalFrames, Math.ceil(endSec * sampleRate)))
      : totalFrames;
  const frameCount = endFrame - startFrame;
  if (frameCount <= 0) {
    throw new Error('Trecho de áudio vazio após recorte.');
  }

  const srcChannels = [];
  for (let ch = 0; ch < srcChannelCount; ch++) {
    srcChannels.push(audioBuffer.getChannelData(ch));
  }

  let outChannels;
  if (srcChannelCount <= 2) {
    outChannels = srcChannels;
  } else {
    // ITU-R 5.1 / multi-channel stereo downmix preserving Center (FC) dialogue & surround channels
    const left = new Float32Array(frameCount);
    const right = new Float32Array(frameCount);
    const invSqrt2 = Math.SQRT1_2;
    let peak = 0;
    for (let i = 0; i < frameCount; i++) {
      const idx = startFrame + i;
      let l = srcChannels[0][idx] || 0;
      let r = srcChannels[1][idx] || 0;
      if (srcChannelCount >= 6) {
        const fc = srcChannels[2][idx] || 0;
        const sl = srcChannels[4][idx] || 0;
        const sr = srcChannels[5][idx] || 0;
        l += invSqrt2 * fc + invSqrt2 * sl;
        r += invSqrt2 * fc + invSqrt2 * sr;
        for (let c = 6; c < srcChannelCount; c++) {
          const extra = (srcChannels[c][idx] || 0) * 0.5;
          if (c % 2 === 0) l += extra;
          else r += extra;
        }
      } else {
        for (let c = 2; c < srcChannelCount; c++) {
          const extra = (srcChannels[c][idx] || 0) * invSqrt2;
          l += extra;
          r += extra;
        }
      }
      left[i] = l;
      right[i] = r;
      const aL = Math.abs(l);
      const aR = Math.abs(r);
      if (aL > peak) peak = aL;
      if (aR > peak) peak = aR;
    }
    if (peak > 1.0) {
      const gain = 1.0 / peak;
      for (let i = 0; i < frameCount; i++) {
        left[i] *= gain;
        right[i] *= gain;
      }
    }
    outChannels = [left, right];
  }

  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frameCount * blockAlign;
  if (!Number.isFinite(dataSize) || dataSize < 0 || dataSize > 256 * 1024 * 1024 || 36 + dataSize > 0xffffffff) {
    throw new Error('Trecho de áudio descomprimido excede o limite de memória permitido.');
  }
  const out = new Uint8Array(44 + dataSize);
  const view = makeView(out);

  writeAscii(out, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(out, 8, 'WAVE');
  writeAscii(out, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(out, 36, 'data');
  view.setUint32(40, dataSize, true);

  let off = 44;
  const baseIdx = srcChannelCount <= 2 ? startFrame : 0;
  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const s = Math.max(-1, Math.min(1, outChannels[ch][baseIdx + i] || 0));
      view.setInt16(off, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
      off += 2;
    }
  }

  return {
    bytes: out,
    ext: 'wav',
    mimeType: 'audio/wav',
    durationSec: frameCount / sampleRate,
  };
}

const MAX_WEBAUDIO_DECODE_BYTES = 48 * 1024 * 1024;

export async function trimAudioBytes(
  inputBytes,
  { startSec = 0, endSec = 0, extHint = '', mimeHint = '', decodeAudioFn = null } = {}
) {
  const bytes = toU8(inputBytes);
  if (bytes.byteLength < 16) {
    throw new Error('Arquivo de áudio vazio ou muito curto.');
  }
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec + 0.25) {
    throw new Error('Intervalo de recorte inválido (mínimo 0,25s).');
  }

  // 1. MP4 / M4A container (ftyp or moov at byte 4)
  const box4 = bytes.byteLength >= 8 ? readAscii(bytes, 4, 4) : '';
  if (box4 === 'ftyp' || box4 === 'moov') {
    const res = await extractOrTrimMp4({ bytes, audioOnly: true, startSec, endSec });
    return {
      bytes: res.bytes,
      ext: 'm4a',
      mimeType: 'audio/mp4',
      durationSec: res.durationSec,
    };
  }

  // 2. WAV RIFF PCM (lossless pure JS; compressed WAV falls back to Web Audio)
  if (readAscii(bytes, 0, 4) === 'RIFF' && bytes.byteLength >= 12 && readAscii(bytes, 8, 4) === 'WAVE') {
    try {
      return trimWavBytes(bytes, startSec, endSec);
    } catch {
      // Fall through to Web Audio decoder for ADPCM / compressed WAV
    }
  }

  // 3. Raw or ID3-prefixed ADTS AAC (0xFFF0 / 0xFFF1 / 0xFFF8 / 0xFFF9)
  const lowExt = String(extHint || '').toLowerCase();
  const lowMime = String(mimeHint || '').toLowerCase();
  const id3Off = skipId3v2Offset(bytes);
  const adtsOff = id3Off < bytes.byteLength - 7 ? id3Off : 0;
  const adtsB0 = bytes[adtsOff];
  const adtsB1 = bytes[adtsOff + 1];
  const adtsFreqIdx = adtsOff + 2 < bytes.byteLength ? ((bytes[adtsOff + 2] >> 2) & 0x0f) : 15;
  const looksAdts =
    adtsB0 === 0xff &&
    (adtsB1 & 0xf6) === 0xf0 &&
    adtsFreqIdx <= 12 &&
    (lowExt === 'aac' || lowMime.includes('aac') || adtsB1 === 0xf1 || adtsB1 === 0xf9);
  if (looksAdts) {
    const adtsSlice = adtsOff > 0 ? bytes.subarray(adtsOff) : bytes;
    const tx = createTsToFmp4Transmuxer().transmuxAudioSegment(adtsSlice);
    if (!tx.unsupported && tx.audioInit && tx.audioFragment) {
      const aMux = createAudioOnlyFmp4Muxer({ minSec: startSec, maxSec: endSec });
      aMux.setAudioInit(tx.audioInit);
      const chunks = [...aMux.pushAudioSegment(tx.audioFragment), ...aMux.flushPending()];
      if (chunks.length > 0) {
        return {
          bytes: concatBytes(chunks),
          ext: 'm4a',
          mimeType: 'audio/mp4',
          durationSec: Math.max(0.25, endSec - startSec),
        };
      }
    }
  }

  // 4. MP3 (ID3 tag or MPEG Layer III frame sync)
  const hasId3 = bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
  const hasMp3Sync = bytes[adtsOff] === 0xff && (bytes[adtsOff + 1] & 0xe0) === 0xe0 && ((bytes[adtsOff + 1] >> 1) & 0x03) === 1;
  if (hasId3 || hasMp3Sync || lowExt === 'mp3' || lowMime.includes('mpeg')) {
    try {
      return trimMp3Bytes(bytes, startSec, endSec);
    } catch {
      // Fall through to Web Audio decoder if malformed MP3 or non-MP3 with ID3 tag
    }
  }

  // 5. Universal Web Audio fallback (OGG, Opus, FLAC, WebM audio, etc.) -> PCM WAV
  if (bytes.byteLength > MAX_WEBAUDIO_DECODE_BYTES) {
    throw new Error('Arquivo de áudio grande demais para decodificação PCM no navegador (limite de 48 MB para OGG/FLAC/WebM).');
  }
  let decoded = null;
  if (typeof decodeAudioFn === 'function') {
    decoded = await decodeAudioFn(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  } else {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (typeof AudioCtx === 'function') {
      const ctx = new AudioCtx();
      try {
        decoded = await ctx.decodeAudioData(
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        );
      } finally {
        ctx.close?.().catch?.(() => {});
      }
    }
  }

  if (!decoded) {
    throw new Error('Formato de áudio não suportado para recorte neste contexto.');
  }

  return encodeAudioBufferToWav(decoded, startSec, endSec);
}
