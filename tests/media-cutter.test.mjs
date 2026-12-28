import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractOrTrimMp4,
  trimAudioBytes,
  encodeAudioBufferToWav,
} from '../shared/media-cutter.js';
import {
  buildBox,
  concatBytes,
  parseBoxes,
  findBox,
  findAllBoxes,
  readFragmentDecodeTime,
} from '../shared/fmp4-muxer.js';
import {
  parseMediaPlaylist,
  slicePlaylistSegmentsByRange,
} from '../shared/hls-downloader.js';

function u32(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function fullBox(type, ver, flags, parts) {
  const hdr = new Uint8Array(4);
  hdr[0] = ver & 0xff;
  hdr[1] = (flags >>> 16) & 0xff;
  hdr[2] = (flags >>> 8) & 0xff;
  hdr[3] = flags & 0xff;
  const list = Array.isArray(parts) ? [hdr, ...parts] : [hdr, parts];
  return buildBox(type, list);
}

function writeAscii(u8, offset, str) {
  for (let i = 0; i < str.length; i++) u8[offset + i] = str.charCodeAt(i) & 0xff;
}

function readAscii(u8, offset, len) {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(u8[offset + i]);
  return s;
}

/**
 * Build a synthetic classic (non-fragmented) MP4 where `mdat` precedes `moov`
 * (non-faststart layout) with both a video track (`vide`, 60 frames @ 30fps,
 * keyframes at samples 1 and 31, ctts present) and an audio track (`soun`,
 * 94 frames @ 48kHz / 1024 samples per frame).
 */
function buildSyntheticClassicMp4({ moovAtEnd = true } = {}) {
  const ftypPayload = new Uint8Array(16);
  writeAscii(ftypPayload, 0, 'isom');
  new DataView(ftypPayload.buffer).setUint32(4, 0x200, false);
  writeAscii(ftypPayload, 8, 'isom');
  writeAscii(ftypPayload, 12, 'mp41');
  const ftyp = buildBox('ftyp', [ftypPayload]);

  const videoSampleCount = 60;
  const videoSampleSize = 64;
  const audioSampleCount = 94;
  const audioSampleSize = 32;

  const videoData = new Uint8Array(videoSampleCount * videoSampleSize);
  for (let i = 0; i < videoSampleCount; i++) {
    videoData.fill((0x10 + i) & 0xff, i * videoSampleSize, (i + 1) * videoSampleSize);
  }
  const audioData = new Uint8Array(audioSampleCount * audioSampleSize);
  for (let i = 0; i < audioSampleCount; i++) {
    audioData.fill((0x80 + i) & 0xff, i * audioSampleSize, (i + 1) * audioSampleSize);
  }
  const mdat = buildBox('mdat', [videoData, audioData]);

  const buildTrak = ({ trackId, handlerType, timescale, sampleCount, sampleSize, sampleDelta, chunkOffset, syncIndices, hasCtts }) => {
    const tkhdPayload = new Uint8Array(80);
    const tv = new DataView(tkhdPayload.buffer);
    tv.setUint32(8, trackId, false);
    if (handlerType === 'vide') {
      tv.setUint32(72, (1280 << 16) >>> 0, false);
      tv.setUint32(76, (720 << 16) >>> 0, false);
    }
    const tkhd = fullBox('tkhd', 0, 3, tkhdPayload);

    const mdhdPayload = new Uint8Array(20);
    const mv = new DataView(mdhdPayload.buffer);
    mv.setUint32(8, timescale, false);
    mv.setUint32(12, sampleCount * sampleDelta, false);
    const mdhd = fullBox('mdhd', 0, 0, mdhdPayload);

    const hdlrPayload = new Uint8Array(24);
    writeAscii(hdlrPayload, 4, handlerType);
    const hdlr = fullBox('hdlr', 0, 0, hdlrPayload);

    const codecEntry = new Uint8Array(16);
    writeAscii(codecEntry, 4, handlerType === 'vide' ? 'avc1' : 'mp4a');
    new DataView(codecEntry.buffer).setUint32(0, 16, false);
    const stsd = fullBox('stsd', 0, 0, [u32(1), codecEntry]);
    const stts = fullBox('stts', 0, 0, [u32(1), u32(sampleCount), u32(sampleDelta)]);
    const stsc = fullBox('stsc', 0, 0, [u32(1), u32(1), u32(sampleCount), u32(1)]);
    const stsz = fullBox('stsz', 0, 0, [u32(sampleSize), u32(sampleCount)]);
    const stco = fullBox('stco', 0, 0, [u32(1), u32(chunkOffset)]);

    const stblParts = [stsd, stts, stsc, stsz, stco];
    if (syncIndices) {
      stblParts.push(fullBox('stss', 0, 0, [u32(syncIndices.length), ...syncIndices.map(u32)]));
    }
    if (hasCtts) {
      stblParts.push(fullBox('ctts', 0, 0, [u32(1), u32(sampleCount), u32(0)]));
    }
    const stbl = buildBox('stbl', stblParts);
    const minf = buildBox('minf', [stbl]);
    const mdia = buildBox('mdia', [mdhd, hdlr, minf]);
    return buildBox('trak', [tkhd, mdia]);
  };

  const mvhdPayload = new Uint8Array(96);
  new DataView(mvhdPayload.buffer).setUint32(8, 1000, false);
  new DataView(mvhdPayload.buffer).setUint32(12, 2000, false);
  new DataView(mvhdPayload.buffer).setUint32(92, 3, false);
  const mvhd = fullBox('mvhd', 0, 0, mvhdPayload);

  const mdatPayloadOffset = ftyp.byteLength + 8;
  const videoTrak = buildTrak({
    trackId: 1,
    handlerType: 'vide',
    timescale: 90000,
    sampleCount: videoSampleCount,
    sampleSize: videoSampleSize,
    sampleDelta: 3000, // 30fps -> 60 frames = 2.0s
    chunkOffset: mdatPayloadOffset,
    syncIndices: [1, 31], // keyframes at 0.0s and 1.0s
    hasCtts: true,
  });
  const audioTrak = buildTrak({
    trackId: 2,
    handlerType: 'soun',
    timescale: 48000,
    sampleCount: audioSampleCount,
    sampleSize: audioSampleSize,
    sampleDelta: 1024, // ~2.005s
    chunkOffset: mdatPayloadOffset + videoData.byteLength,
    syncIndices: null,
    hasCtts: false,
  });
  const moov = buildBox('moov', [mvhd, videoTrak, audioTrak]);
  return {
    mp4Bytes: moovAtEnd ? concatBytes([ftyp, mdat, moov]) : concatBytes([ftyp, moov, mdat]),
    videoData,
    audioData,
  };
}

function createRangeMockFetch(fileBytes) {
  const rangeRequests = [];
  const fetchFn = async (_url, init = {}) => {
    const rangeHdr = init?.headers?.Range || init?.headers?.range || '';
    const m = String(rangeHdr).match(/^bytes=(\d+)-(\d+)$/i);
    if (m) {
      const start = Number(m[1]);
      const end = Math.min(fileBytes.byteLength - 1, Number(m[2]));
      rangeRequests.push({ start, end });
      const slice = fileBytes.slice(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: {
          get: (k) =>
            k.toLowerCase() === 'content-range'
              ? `bytes ${start}-${end}/${fileBytes.byteLength}`
              : null,
        },
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(fileBytes.byteLength) },
      arrayBuffer: async () =>
        fileBytes.buffer.slice(fileBytes.byteOffset, fileBytes.byteOffset + fileBytes.byteLength),
    };
  };
  return { fetchFn, rangeRequests };
}

test('extractOrTrimMp4 extracts lossless M4A audio from classic non-faststart MP4 via HTTP Range', async () => {
  const { mp4Bytes, audioData } = buildSyntheticClassicMp4({ moovAtEnd: true });
  const { fetchFn, rangeRequests } = createRangeMockFetch(mp4Bytes);

  const res = await extractOrTrimMp4({
    url: 'https://cdn.example.com/non-faststart.mp4',
    fetchFn,
    audioOnly: true,
  });

  assert.equal(res.ext, 'm4a');
  assert.equal(res.mimeType, 'audio/mp4');
  assert.equal(res.hasAudioTrack, true);
  assert.ok(rangeRequests.length >= 1, 'Expected HTTP Range requests to be used');

  const top = parseBoxes(res.bytes);
  const ftyp = findBox(top, 'ftyp');
  const moov = findBox(top, 'moov');
  const mfra = findBox(top, 'mfra');
  assert.ok(ftyp, 'Expected ftyp box');
  assert.equal(readAscii(res.bytes, ftyp.payloadStart, 4), 'M4A ');
  assert.ok(moov, 'Expected moov box');
  assert.ok(mfra, 'Expected mfra seek index box');

  const traks = findAllBoxes(parseBoxes(res.bytes, moov.payloadStart, moov.end), 'trak');
  assert.equal(traks.length, 1, 'Audio-only M4A must contain exactly 1 track');

  // Verify extracted mdat payloads match the original audioData bytes verbatim
  const mdats = findAllBoxes(top, 'mdat');
  const extractedAudio = concatBytes(mdats.map((m) => res.bytes.subarray(m.payloadStart, m.end)));
  assert.equal(extractedAudio.byteLength, audioData.byteLength);
  assert.deepEqual(extractedAudio, audioData);
});

test('extractOrTrimMp4 trims classic MP4 aligned to preceding keyframe with zero-based tfdt', async () => {
  const { mp4Bytes } = buildSyntheticClassicMp4({ moovAtEnd: true });
  const { fetchFn } = createRangeMockFetch(mp4Bytes);

  // Request [1.1s, 1.8s] -> keyframe precedes at 1.0s (sample 31)
  const res = await extractOrTrimMp4({
    url: 'https://cdn.example.com/clip-source.mp4',
    fetchFn,
    audioOnly: false,
    startSec: 1.1,
    endSec: 1.8,
  });

  assert.equal(res.ext, 'mp4');
  assert.equal(res.mimeType, 'video/mp4');
  assert.equal(res.hasAudioTrack, true);
  assert.equal(res.actualStartSec, 1);
  assert.ok(res.durationSec >= 0.7 && res.durationSec <= 0.9, `Unexpected durationSec=${res.durationSec}`);

  const top = parseBoxes(res.bytes);
  const moov = findBox(top, 'moov');
  const traks = findAllBoxes(parseBoxes(res.bytes, moov.payloadStart, moov.end), 'trak');
  assert.equal(traks.length, 2, 'Trimmed MP4 must keep video + audio tracks');

  const firstMoof = findBox(top, 'moof');
  assert.ok(firstMoof, 'Expected moof fragment');
  const firstTfdt = readFragmentDecodeTime(res.bytes.subarray(firstMoof.start, firstMoof.end));
  assert.equal(firstTfdt, 0n, 'First trimmed fragment decode time must be rebased to 0');
  assert.ok(findBox(top, 'mfra'), 'Expected mfra box');
});

test('trimAudioBytes performs lossless MP3 frame-level cutting without re-encoding', async () => {
  // Build ID3v2 header (10 + 16 bytes) + 100 valid MPEG1 Layer III 128kbps 44100Hz frames (417 bytes each)
  const id3 = new Uint8Array(26);
  writeAscii(id3, 0, 'ID3');
  id3[3] = 3; // ID3v2.3
  id3[9] = 16; // tag size = 16

  const frameLen = 417; // floor((144 * 128000) / 44100) + 0 = 417
  const frameCount = 100; // ~2.612s
  const frames = [];
  for (let i = 0; i < frameCount; i++) {
    const f = new Uint8Array(frameLen);
    // MPEG1 (11), Layer III (01), no CRC (1) -> 0xFB; 128kbps (1001), 44100Hz (00), pad=0 -> 0x90
    f[0] = 0xff;
    f[1] = 0xfb;
    f[2] = 0x90;
    f[3] = 0x00;
    f.fill((i + 1) & 0xff, 4);
    frames.push(f);
  }
  const mp3Buf = concatBytes([id3, ...frames]);

  const cut = await trimAudioBytes(mp3Buf, { startSec: 0.5, endSec: 1.5, extHint: 'mp3' });
  assert.equal(cut.ext, 'mp3');
  assert.equal(cut.mimeType, 'audio/mpeg');
  assert.ok(cut.durationSec >= 0.95 && cut.durationSec <= 1.08, `Expected ~1.0s cut, got ${cut.durationSec}`);
  assert.equal(cut.bytes.byteLength % frameLen, 0);
  // First byte of first kept frame must be valid MP3 syncword
  assert.equal(cut.bytes[0], 0xff);
  assert.equal(cut.bytes[1], 0xfb);
});

test('trimAudioBytes performs lossless WAV PCM trimming with exact sample duration', async () => {
  const sampleRate = 44100;
  const length = sampleRate * 2; // 2.0s
  const channelData = new Float32Array(length);
  for (let i = 0; i < length; i++) channelData[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.5;
  const fakeAudioBuffer = {
    sampleRate,
    numberOfChannels: 1,
    length,
    getChannelData: () => channelData,
  };
  const encoded = encodeAudioBufferToWav(fakeAudioBuffer);
  assert.equal(encoded.ext, 'wav');
  assert.equal(readAscii(encoded.bytes, 0, 4), 'RIFF');
  assert.equal(readAscii(encoded.bytes, 8, 4), 'WAVE');

  const trimmed = await trimAudioBytes(encoded.bytes, { startSec: 0.5, endSec: 1.25, extHint: 'wav' });
  assert.equal(trimmed.ext, 'wav');
  assert.equal(trimmed.mimeType, 'audio/wav');
  assert.equal(trimmed.durationSec, 0.75);
  assert.equal(readAscii(trimmed.bytes, 0, 4), 'RIFF');
  assert.equal(readAscii(trimmed.bytes, 8, 4), 'WAVE');
  // 0.75s * 44100 * 2 bytes + 44 header = 66194 bytes
  assert.equal(trimmed.bytes.byteLength, 44 + Math.round(0.75 * sampleRate) * 2);
});

test('slicePlaylistSegmentsByRange keeps only HLS segments overlapping requested clip window', () => {
  const m3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXTINF:4.0,',
    'seg0.ts',
    '#EXTINF:4.0,',
    'seg1.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:4.0,',
    'seg2.ts',
    '#EXTINF:4.0,',
    'seg3.ts',
    '#EXTINF:4.0,',
    'seg4.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const parsed = parseMediaPlaylist(m3u8, 'https://cdn.example.com/vod/index.m3u8');
  assert.deepEqual(parsed.segmentDiscontinuities, [0, 0, 1, 1, 1]);

  const { playlist, actualStartSec, actualEndSec } = slicePlaylistSegmentsByRange(parsed, 5.0, 11.0);
  assert.equal(actualStartSec, 4);
  assert.equal(actualEndSec, 12);
  assert.deepEqual(playlist.segments, [
    'https://cdn.example.com/vod/seg1.ts',
    'https://cdn.example.com/vod/seg2.ts',
  ]);
  assert.deepEqual(playlist.segmentDiscontinuities, [0, 1]);
});

test('Phase 2: extractOrTrimMp4 reassembles short HTTP 206 responses across multiple range requests', async () => {
  const { mp4Bytes, audioData } = buildSyntheticClassicMp4({ moovAtEnd: true });
  const virtualTotal = 5 * 1024 * 1024;
  let multiCalls = 0;
  // Cap every HTTP 206 response to 256 bytes even when a larger window is requested
  const virtualFetch = async (_url, init = {}) => {
    const rangeHdr = init?.headers?.Range || init?.headers?.range || '';
    const m = String(rangeHdr).match(/^bytes=(\d+)-(\d+)$/i);
    assert.ok(m, 'Expected Range header');
    multiCalls++;
    const start = Number(m[1]);
    const reqEnd = Math.min(mp4Bytes.byteLength - 1, Number(m[2]));
    const cappedEnd = Math.min(reqEnd, start + 255);
    const slice = start < mp4Bytes.byteLength ? mp4Bytes.slice(start, cappedEnd + 1) : new Uint8Array(0);
    return {
      ok: true,
      status: 206,
      headers: {
        get: (k) =>
          k.toLowerCase() === 'content-range'
            ? `bytes ${start}-${start + Math.max(0, slice.byteLength - 1)}/${virtualTotal}`
            : null,
      },
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    };
  };

  const res = await extractOrTrimMp4({
    url: 'https://cdn.example.com/short-206.mp4',
    fetchFn: virtualFetch,
    audioOnly: true,
  });
  assert.ok(multiCalls > 10, `Expected multiple chained 206 requests, got ${multiCalls}`);
  const top = parseBoxes(res.bytes);
  const mdats = findAllBoxes(top, 'mdat');
  const extractedAudio = concatBytes(mdats.map((b) => res.bytes.subarray(b.payloadStart, b.end)));
  assert.deepEqual(extractedAudio, audioData);
});

test('Phase 2: extractOrTrimMp4 throws instead of zero-filling when server truncates mid-sample', async () => {
  const { mp4Bytes } = buildSyntheticClassicMp4({ moovAtEnd: true });
  const virtualTotal = 5 * 1024 * 1024;
  // Serve ftyp + moov intact, but truncate audio sample range inside mdat
  const topBoxes = parseBoxes(mp4Bytes);
  const mdatBox = findBox(topBoxes, 'mdat');
  const moovBox = findBox(topBoxes, 'moov');
  const truncFetch = async (_url, init = {}) => {
    const rangeHdr = init?.headers?.Range || init?.headers?.range || '';
    const m = String(rangeHdr).match(/^bytes=(\d+)-(\d+)$/i);
    const start = Number(m[1]);
    const reqEnd = Math.min(mp4Bytes.byteLength - 1, Number(m[2]));
    // Allow full moov probe, but return empty/truncated slice when reading mdat audio samples
    if (start >= mdatBox.payloadStart && start < moovBox.start) {
      const shortEnd = Math.min(reqEnd, start + 31);
      const slice = start === mdatBox.payloadStart + 60 * 64 ? mp4Bytes.slice(start, shortEnd + 1) : new Uint8Array(0);
      return {
        ok: true,
        status: 206,
        headers: {
          get: (k) =>
            k.toLowerCase() === 'content-range'
              ? `bytes ${start}-${start + Math.max(0, slice.byteLength - 1)}/${virtualTotal}`
              : null,
        },
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    }
    const slice = start < mp4Bytes.byteLength ? mp4Bytes.slice(start, reqEnd + 1) : new Uint8Array(0);
    return {
      ok: true,
      status: 206,
      headers: {
        get: (k) =>
          k.toLowerCase() === 'content-range'
            ? `bytes ${start}-${start + Math.max(0, slice.byteLength - 1)}/${virtualTotal}`
            : null,
      },
      arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
    };
  };

  await assert.rejects(
    () =>
      extractOrTrimMp4({
        url: 'https://cdn.example.com/truncated.mp4',
        fetchFn: truncFetch,
        audioOnly: true,
      }),
    /Faixa de bytes de mídia truncada/i
  );
});

test('Phase 2: extractOrTrimMp4 streams Blob-backed input via onChunk without full allocation', async () => {
  const { mp4Bytes } = buildSyntheticClassicMp4({ moovAtEnd: true });
  const chunks = [];
  const res = await extractOrTrimMp4({
    blob: new Blob([mp4Bytes], { type: 'video/mp4' }),
    audioOnly: false,
    startSec: 1.0,
    endSec: 1.8,
    onChunk: async (u8) => {
      chunks.push(u8.slice());
    },
  });
  assert.equal(res.bytes, null);
  assert.ok(res.bytesWritten > 0);
  const assembled = concatBytes(chunks);
  assert.equal(assembled.byteLength, res.bytesWritten);
  const top = parseBoxes(assembled);
  assert.ok(findBox(top, 'ftyp'));
  assert.ok(findBox(top, 'moov'));
  assert.ok(findBox(top, 'moof'));
  assert.ok(findBox(top, 'mfra'));
});

test('Phase 3: extractOrTrimMp4 preserves negative ctts v0 offsets and multi-track fMP4 audio when trimming', async () => {
  // 1. Convert synthetic classic MP4 to multi-track fMP4 (alternating video track 1 + audio track 2 moofs)
  const { mp4Bytes } = buildSyntheticClassicMp4({ moovAtEnd: true });
  const fmp4Full = await extractOrTrimMp4({ bytes: mp4Bytes, audioOnly: false });
  assert.equal(fmp4Full.hasAudioTrack, true);

  // 2. Trim that multi-track fMP4 (Blob-backed streaming path) and verify audio track is preserved
  const trimmedFmp4 = await extractOrTrimMp4({
    blob: new Blob([fmp4Full.bytes], { type: 'video/mp4' }),
    audioOnly: false,
    startSec: 0.5,
    endSec: 1.8,
  });
  assert.equal(trimmedFmp4.hasAudioTrack, true);
  const top = parseBoxes(trimmedFmp4.bytes);
  const moov = findBox(top, 'moov');
  const traks = findAllBoxes(parseBoxes(trimmedFmp4.bytes, moov.payloadStart, moov.end), 'trak');
  assert.equal(traks.length, 2, 'Trimmed multi-track fMP4 must retain both video and audio tracks');
  const moofs = findAllBoxes(top, 'moof');
  const seenTrackIds = new Set();
  const view = new DataView(trimmedFmp4.bytes.buffer, trimmedFmp4.bytes.byteOffset, trimmedFmp4.bytes.byteLength);
  for (const m of moofs) {
    for (const traf of findAllBoxes(parseBoxes(trimmedFmp4.bytes, m.payloadStart, m.end), 'traf')) {
      const tfhd = findBox(parseBoxes(trimmedFmp4.bytes, traf.payloadStart, traf.end), 'tfhd');
      if (tfhd) seenTrackIds.add(view.getUint32(tfhd.payloadStart + 4, false));
    }
  }
  assert.equal(seenTrackIds.has(1), true, 'Trimmed fMP4 must include video fragments (track 1)');
  assert.equal(seenTrackIds.has(2), true, 'Trimmed fMP4 must include audio fragments (track 2)');

  // 3. Classic MP4 with ctts v0 storing negative signed int32 (-3000 = 0xfffff448) produces signed trun v1
  const negCttsMp4 = mp4Bytes.slice();
  const negBoxes = parseBoxes(negCttsMp4);
  const negMoov = findBox(negBoxes, 'moov');
  const negTrak = findAllBoxes(parseBoxes(negCttsMp4, negMoov.payloadStart, negMoov.end), 'trak')[0];
  const mdia = findBox(parseBoxes(negCttsMp4, negTrak.payloadStart, negTrak.end), 'mdia');
  const minf = findBox(parseBoxes(negCttsMp4, mdia.payloadStart, mdia.end), 'minf');
  const stbl = findBox(parseBoxes(negCttsMp4, minf.payloadStart, minf.end), 'stbl');
  const ctts = findBox(parseBoxes(negCttsMp4, stbl.payloadStart, stbl.end), 'ctts');
  assert.ok(ctts, 'Expected ctts box in synthetic classic MP4');
  // Patch ctts v0 entry offset to -3000 (0xfffff448)
  new DataView(negCttsMp4.buffer, negCttsMp4.byteOffset, negCttsMp4.byteLength).setInt32(ctts.payloadStart + 12, -3000, false);

  const cutNeg = await extractOrTrimMp4({ bytes: negCttsMp4, audioOnly: false });
  const cutTop = parseBoxes(cutNeg.bytes);
  const firstMoof = findBox(cutTop, 'moof');
  const traf = findBox(parseBoxes(cutNeg.bytes, firstMoof.payloadStart, firstMoof.end), 'traf');
  const trun = findBox(parseBoxes(cutNeg.bytes, traf.payloadStart, traf.end), 'trun');
  assert.equal(cutNeg.bytes[trun.payloadStart], 1, 'Output trun must upgrade to version 1 for negative ctts v0 offsets');
  const firstCto = new DataView(cutNeg.bytes.buffer, cutNeg.bytes.byteOffset, cutNeg.bytes.byteLength).getInt32(trun.payloadStart + 24, false);
  assert.equal(firstCto, -3000);
});
