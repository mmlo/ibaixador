import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { createMseMuxer } from '../shared/mse-muxer.js';
import { buildEsdsBox } from '../shared/webm-to-fmp4.js';
import {
  YT_IOS_INNERTUBE_ENDPOINT,
  YT_SW_JS_DATA_URL,
  YT_VISIONOS_INNERTUBE_ENDPOINT,
  attachYouTubeDashMse,
  downloadYouTubeVodClipRange,
  downloadYouTubeVodStream,
  extractYouTubeVodId,
  fetchDashTrackIndex,
  fetchYouTubeVodInfo,
  getYouTubePreviewForAudioTrack,
  parseSidxBox,
  parseYouTubeVodPlayerResponse,
  pickYouTubeVodStream,
  resetYouTubeVodCachesForTests,
  resolveYouTubeAudioTrack,
} from '../shared/youtube-vod.js';
import {
  buildBox,
  concatBytes,
  createAudioOnlyFmp4Muxer,
  createFmp4Muxer,
  extractFragments,
  findBox,
  isVideoFragmentSyncStart,
  parseBoxes,
  parseInitSegment,
  readFragmentDecodeTime,
  shiftFragmentDecodeTime,
} from '../shared/fmp4-muxer.js';

function hasBinary(bin) {
  try {
    execFileSync(bin, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_FFMPEG = hasBinary('ffmpeg') && hasBinary('ffprobe');

function feedInChunks(bytes, chunkSize, pushFn) {
  const out = [];
  for (let off = 0; off < bytes.byteLength; off += chunkSize) {
    const slice = bytes.subarray(off, Math.min(bytes.byteLength, off + chunkSize));
    out.push(...pushFn(slice));
  }
  return out;
}

function probeAndDecode(filePath) {
  const probeRaw = execFileSync(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries', 'format=start_time,duration:stream=codec_type,codec_name,start_time',
      '-of', 'json',
      filePath,
    ],
    { encoding: 'utf8' }
  );
  const probe = JSON.parse(probeRaw);
  const decodeRes = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-i', filePath, '-f', 'null', '-'],
    { encoding: 'utf8' }
  );
  assert.equal(decodeRes.status, 0, `ffmpeg decode failed (${decodeRes.status}): ${decodeRes.stderr}`);
  assert.equal((decodeRes.stderr || '').trim(), '', `Expected clean ffmpeg decode, got stderr: ${decodeRes.stderr}`);
  return probe;
}

test('MSE muxer combines YouTube-style VP9 WebM video + AAC fMP4 audio across arbitrary chunk splits into valid MP4', { skip: !HAS_FFMPEG }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-mse-vp9-aac-'));
  try {
    const vp9Path = path.join(tmp, 'video.webm');
    const aacPath = path.join(tmp, 'audio.mp4');
    const outPath = path.join(tmp, 'out.mp4');

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=30',
      '-c:v', 'libvpx-vp9', '-b:v', '250k', '-g', '30', '-keyint_min', '30',
      '-pix_fmt', 'yuv420p', '-row-mt', '1', '-an',
      '-f', 'webm', vp9Path,
    ]);

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '96k', '-vn',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', aacPath,
    ]);

    const vp9Bytes = new Uint8Array(fs.readFileSync(vp9Path));
    const aacBytes = new Uint8Array(fs.readFileSync(aacPath));

    const muxer = createMseMuxer({ videoContainer: 'webm', audioContainer: 'mp4', hasAudio: true });
    const chunks = [];
    // Feed video and audio interleaved in deliberately awkward prime chunk sizes
    chunks.push(...feedInChunks(vp9Bytes, 777, (s) => muxer.pushVideo(s)));
    chunks.push(...feedInChunks(aacBytes, 513, (s) => muxer.pushAudio(s)));
    // Re-feed audio again to confirm duplicate tfdt suppression
    chunks.push(...feedInChunks(aacBytes, 1024, (s) => muxer.pushAudio(s)));
    chunks.push(...muxer.flush());

    const combined = concatBytes(chunks);
    assert.ok(combined.byteLength > 2048);
    assert.equal(muxer.hasAudioTrack(), true);
    assert.ok(combined.includes(0x6d) && Buffer.from(combined).includes('mfra'), 'Expected mfra seek index');

    fs.writeFileSync(outPath, combined);
    const probe = probeAndDecode(outPath);
    const codecs = new Set((probe.streams || []).map((s) => `${s.codec_type}:${s.codec_name}`));
    assert.equal(codecs.has('video:vp9'), true, `Missing video:vp9 in ${[...codecs]}`);
    assert.equal(codecs.has('audio:aac'), true, `Missing audio:aac in ${[...codecs]}`);
    const startTime = Number(probe.format?.start_time || 0);
    assert.ok(Math.abs(startTime) < 0.5, `Expected near-zero start_time, got ${startTime}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MSE muxer combines YouTube-style VP9 WebM video + Opus WebM audio into valid MP4', { skip: !HAS_FFMPEG }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-mse-vp9-opus-'));
  try {
    const vp9Path = path.join(tmp, 'video.webm');
    const opusPath = path.join(tmp, 'audio.webm');
    const outPath = path.join(tmp, 'out.mp4');

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=30',
      '-c:v', 'libvpx-vp9', '-b:v', '250k', '-g', '30', '-keyint_min', '30',
      '-pix_fmt', 'yuv420p', '-row-mt', '1', '-an',
      '-f', 'webm', vp9Path,
    ]);

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=660:duration=3',
      '-c:a', 'libopus', '-ar', '48000', '-ac', '2', '-b:a', '64k', '-vn',
      '-f', 'webm', opusPath,
    ]);

    const vp9Bytes = new Uint8Array(fs.readFileSync(vp9Path));
    const opusBytes = new Uint8Array(fs.readFileSync(opusPath));

    const muxer = createMseMuxer({ videoContainer: 'webm', audioContainer: 'webm', hasAudio: true });
    const chunks = [];
    chunks.push(...feedInChunks(vp9Bytes, 997, (s) => muxer.pushVideo(s)));
    chunks.push(...feedInChunks(opusBytes, 619, (s) => muxer.pushAudio(s)));
    chunks.push(...muxer.flush());

    const combined = concatBytes(chunks);
    assert.ok(combined.byteLength > 2048);
    assert.equal(muxer.hasAudioTrack(), true);
    fs.writeFileSync(outPath, combined);

    const probe = probeAndDecode(outPath);
    const codecs = new Set((probe.streams || []).map((s) => `${s.codec_type}:${s.codec_name}`));
    assert.equal(codecs.has('video:vp9'), true, `Missing video:vp9 in ${[...codecs]}`);
    assert.equal(codecs.has('audio:opus'), true, `Missing audio:opus in ${[...codecs]}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MSE muxer combines fragmented H.264 MP4 video + AAC MP4 audio with chunk splits and duplicate tfdt', { skip: !HAS_FFMPEG }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-mse-h264-aac-'));
  try {
    const vidPath = path.join(tmp, 'video.mp4');
    const audPath = path.join(tmp, 'audio.mp4');
    const outPath = path.join(tmp, 'out.mp4');

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-an',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', vidPath,
    ]);

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=520:duration=3',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '96k', '-vn',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', audPath,
    ]);

    const vidBytes = new Uint8Array(fs.readFileSync(vidPath));
    const audBytes = new Uint8Array(fs.readFileSync(audPath));

    const muxer = createMseMuxer({ videoContainer: 'mp4', audioContainer: 'mp4', hasAudio: true });
    const chunks = [];
    chunks.push(...feedInChunks(vidBytes, 701, (s) => muxer.pushVideo(s)));
    chunks.push(...feedInChunks(vidBytes, 1500, (s) => muxer.pushVideo(s))); // duplicate replay
    chunks.push(...feedInChunks(audBytes, 409, (s) => muxer.pushAudio(s)));
    chunks.push(...muxer.flush());

    const combined = concatBytes(chunks);
    assert.ok(combined.byteLength > 2048);
    assert.equal(muxer.hasAudioTrack(), true);
    fs.writeFileSync(outPath, combined);

    const probe = probeAndDecode(outPath);
    const codecs = new Set((probe.streams || []).map((s) => `${s.codec_type}:${s.codec_name}`));
    assert.equal(codecs.has('video:h264'), true, `Missing video:h264 in ${[...codecs]}`);
    assert.equal(codecs.has('audio:aac'), true, `Missing audio:aac in ${[...codecs]}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function inspectMp4MoofsAndTfra(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = parseBoxes(bytes);
  const moofs = [];
  let track1TfraCount = 0;

  for (const box of top) {
    if (box.type === 'moof') {
      const moofSlice = bytes.subarray(box.start, box.end);
      const traf = findBox(parseBoxes(bytes, box.payloadStart, box.end), 'traf');
      const trafChildren = traf ? parseBoxes(bytes, traf.payloadStart, traf.end) : [];
      const tfhd = findBox(trafChildren, 'tfhd');
      const trun = findBox(trafChildren, 'trun');
      const trackId = tfhd ? view.getUint32(tfhd.payloadStart + 4, false) : 0;
      const durations = [];
      if (trun && trun.payloadStart + 8 <= trun.end) {
        const flags =
          (bytes[trun.payloadStart + 1] << 16) |
          (bytes[trun.payloadStart + 2] << 8) |
          bytes[trun.payloadStart + 3];
        const count = view.getUint32(trun.payloadStart + 4, false);
        let off = trun.payloadStart + 8;
        if (flags & 0x000001) off += 4;
        if (flags & 0x000004) off += 4;
        for (let i = 0; i < count; i++) {
          if (flags & 0x000100) {
            durations.push(view.getUint32(off, false));
            off += 4;
          }
          if (flags & 0x000200) off += 4;
          if (flags & 0x000400) off += 4;
          if (flags & 0x000800) off += 4;
        }
      }
      moofs.push({
        trackId,
        isSync: isVideoFragmentSyncStart(moofSlice),
        durations,
      });
    } else if (box.type === 'mfra') {
      for (const child of parseBoxes(bytes, box.payloadStart, box.end)) {
        if (child.type !== 'tfra') continue;
        const tid = view.getUint32(child.payloadStart + 4, false);
        const count = view.getUint32(child.payloadStart + 12, false);
        if (tid === 1) track1TfraCount = count;
      }
    }
  }

  return { moofs, track1TfraCount };
}

test('MSE muxer emits GOP-aligned CFR VP9 moofs interleaved with 5s AAC fragments and keyframe-only tfra', { skip: !HAS_FFMPEG }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-mse-yt-cfr-'));
  try {
    const vp9Path = path.join(tmp, 'video15.webm');
    const aacPath = path.join(tmp, 'audio15.mp4');
    const outPath = path.join(tmp, 'out15.mp4');

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=15:size=320x180:rate=30',
      '-c:v', 'libvpx-vp9', '-b:v', '250k', '-g', '150', '-keyint_min', '150',
      '-pix_fmt', 'yuv420p', '-row-mt', '1', '-an',
      '-f', 'webm', vp9Path,
    ]);

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=15',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '96k', '-vn',
      '-movflags', 'empty_moov+default_base_moof',
      '-frag_duration', '5000000',
      '-f', 'mp4', aacPath,
    ]);

    const vp9Bytes = new Uint8Array(fs.readFileSync(vp9Path));
    const aacBytes = new Uint8Array(fs.readFileSync(aacPath));

    const muxer = createMseMuxer({ videoContainer: 'webm', audioContainer: 'mp4', hasAudio: true });
    const chunks = [];
    chunks.push(...feedInChunks(vp9Bytes, 4096, (s) => muxer.pushVideo(s)));
    chunks.push(...feedInChunks(aacBytes, 4096, (s) => muxer.pushAudio(s)));
    chunks.push(...muxer.flush());

    const combined = concatBytes(chunks);
    fs.writeFileSync(outPath, combined);
    probeAndDecode(outPath);

    const { moofs, track1TfraCount } = inspectMp4MoofsAndTfra(combined);
    const videoMoofs = moofs.filter((m) => m.trackId === 1);
    assert.equal(videoMoofs.length, 3, `Expected 3 GOP-aligned video moofs, got ${videoMoofs.length}`);
    for (const vm of videoMoofs) {
      assert.equal(vm.isSync, true, 'Expected every video moof to start on a keyframe');
      assert.ok(vm.durations.length > 0 && vm.durations.every((d) => d === 3000), `Expected exact 3000-tick CFR durations, got ${vm.durations.slice(0, 10)}`);
    }
    assert.deepEqual(
      moofs.map((m) => m.trackId),
      [1, 2, 1, 2, 1, 2],
      `Expected GOP-paired interleaving [1,2,1,2,1,2], got ${JSON.stringify(moofs.map((m) => m.trackId))}`
    );
    assert.equal(track1TfraCount, 3, `Expected 3 keyframe entries in track 1 tfra, got ${track1TfraCount}`);

    const pktJson = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts,duration', '-of', 'json', outPath],
      { encoding: 'utf8' }
    );
    const pkts = JSON.parse(pktJson).packets || [];
    assert.equal(pkts.length, 450, `Expected 450 video packets, got ${pkts.length}`);
    for (let i = 1; i < pkts.length; i++) {
      const delta = Number(pkts[i].pts) - Number(pkts[i - 1].pts);
      assert.equal(delta, 3000, `Expected constant 3000-tick PTS delta at packet ${i}, got ${delta}`);
    }
    const definedDurPkts = pkts.filter((p) => p.duration !== undefined);
    assert.ok(definedDurPkts.length > 0, 'Expected ffprobe to report duration on video packets');
    assert.ok(
      definedDurPkts.every((p) => Number(p.duration) === 3000),
      `Expected all reported video packet durations to equal 3000, found ${definedDurPkts.filter((p) => Number(p.duration) !== 3000).length} anomalies`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function buildSyntheticInit(timescale = 90000) {
  const mvhd = new Uint8Array(100);
  const mdhd = new Uint8Array(24);
  new DataView(mdhd.buffer).setUint32(16, timescale, false);
  const tkhd = new Uint8Array(84);
  new DataView(tkhd.buffer).setUint32(12, 1, false);
  const trak = buildBox('trak', [buildBox('tkhd', tkhd), buildBox('mdia', [buildBox('mdhd', mdhd)])]);
  const mvex = buildBox('mvex', [buildBox('trex', new Uint8Array(24))]);
  return concatBytes([buildBox('ftyp', new Uint8Array(16)), buildBox('moov', [buildBox('mvhd', mvhd), trak, mvex])]);
}

function buildSyntheticMoof({ trackId = 1, tfdt = 0n, tfhdFlags = 0x020000, defaultSampleFlags = null, trunFlags = 0x000001, firstSampleFlags = null, sampleFlags = null }) {
  const mfhd = buildBox('mfhd', new Uint8Array(8));
  const tfhdLen = 8 + (defaultSampleFlags !== null ? 4 : 0);
  const tfhdBody = new Uint8Array(tfhdLen);
  const tfhdView = new DataView(tfhdBody.buffer);
  const finalTfhdFlags = tfhdFlags | (defaultSampleFlags !== null ? 0x000020 : 0);
  tfhdView.setUint32(0, finalTfhdFlags >>> 0, false);
  tfhdView.setUint32(4, trackId >>> 0, false);
  if (defaultSampleFlags !== null) tfhdView.setUint32(8, defaultSampleFlags >>> 0, false);

  const tfdtBody = new Uint8Array(12);
  tfdtBody[0] = 1;
  new DataView(tfdtBody.buffer).setBigUint64(4, BigInt(tfdt), false);

  let trunLen = 8;
  let finalTrunFlags = trunFlags;
  if (finalTrunFlags & 0x000001) trunLen += 4;
  if (firstSampleFlags !== null) {
    finalTrunFlags |= 0x000004;
    trunLen += 4;
  }
  if (sampleFlags !== null) {
    finalTrunFlags |= 0x000400;
    trunLen += 4;
  }
  const trunBody = new Uint8Array(trunLen);
  const trunView = new DataView(trunBody.buffer);
  trunView.setUint32(0, finalTrunFlags >>> 0, false);
  trunView.setUint32(4, 1, false);
  let off = 8;
  if (finalTrunFlags & 0x000001) off += 4;
  if (firstSampleFlags !== null) {
    trunView.setUint32(off, firstSampleFlags >>> 0, false);
    off += 4;
  }
  if (sampleFlags !== null) {
    trunView.setUint32(off, sampleFlags >>> 0, false);
  }

  return buildBox('moof', [mfhd, buildBox('traf', [buildBox('tfhd', tfhdBody), buildBox('tfdt', tfdtBody), buildBox('trun', trunBody)])]);
}

test('isVideoFragmentSyncStart checks trun/tfhd flags and createFmp4Muxer omits non-keyframe video moofs from tfra', () => {
  const kfFirst = buildSyntheticMoof({ firstSampleFlags: 0x02000000 });
  const nonKfFirst = buildSyntheticMoof({ firstSampleFlags: 0x01010000 });
  const dependsOnRef = buildSyntheticMoof({ sampleFlags: 0x01000000 });
  const kfSample = buildSyntheticMoof({ sampleFlags: 0x02000000 });
  const nonKfTfhd = buildSyntheticMoof({ defaultSampleFlags: 0x01010000 });
  const kfTfhd = buildSyntheticMoof({ defaultSampleFlags: 0x02000000 });
  const noFlags = buildSyntheticMoof({});

  assert.equal(isVideoFragmentSyncStart(kfFirst), true);
  assert.equal(isVideoFragmentSyncStart(nonKfFirst), false);
  assert.equal(isVideoFragmentSyncStart(dependsOnRef), false);
  assert.equal(isVideoFragmentSyncStart(kfSample), true);
  assert.equal(isVideoFragmentSyncStart(nonKfTfhd), false);
  assert.equal(isVideoFragmentSyncStart(kfTfhd), true);
  assert.equal(isVideoFragmentSyncStart(noFlags), true);

  const muxer = createFmp4Muxer({ hasAudio: false });
  muxer.setVideoInit(buildSyntheticInit(90000));
  const dummyMdat = buildBox('mdat', new Uint8Array(8));
  const out = [];
  out.push(...muxer.pushVideoSegment(concatBytes([buildSyntheticMoof({ tfdt: 0n, sampleFlags: 0x02000000 }), dummyMdat])));
  out.push(...muxer.pushVideoSegment(concatBytes([buildSyntheticMoof({ tfdt: 90000n, sampleFlags: 0x01010000 }), dummyMdat])));
  out.push(...muxer.pushVideoSegment(concatBytes([buildSyntheticMoof({ tfdt: 180000n, sampleFlags: 0x02000000 }), dummyMdat])));
  out.push(...muxer.flushPending());

  const combined = concatBytes(out);
  const view = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
  const mfra = findBox(parseBoxes(combined), 'mfra');
  assert.ok(mfra, 'Expected mfra box');
  const tfra = findBox(parseBoxes(combined, mfra.payloadStart, mfra.end), 'tfra');
  assert.ok(tfra, 'Expected tfra box');
  const count = view.getUint32(tfra.payloadStart + 12, false);
  assert.equal(count, 2, `Expected 2 sync entries in tfra, got ${count}`);
  const t0 = view.getBigUint64(tfra.payloadStart + 16, false);
  const t1 = view.getBigUint64(tfra.payloadStart + 16 + 19, false);
  assert.equal(t0, 0n);
  assert.equal(t1, 180000n);
});

test('parseYouTubeVodPlayerResponse and pickYouTubeVodStream prefer default audio track, handle height fallback, and reject live', () => {
  assert.equal(extractYouTubeVodId('https://www.youtube.com/watch?v=cbOrdvpyMFQ&t=12'), 'cbOrdvpyMFQ');
  assert.equal(extractYouTubeVodId('https://youtu.be/szT16dmdmfI'), 'szT16dmdmfI');
  assert.equal(extractYouTubeVodId('https://www.youtube.com/shorts/abcDEF12345'), 'abcDEF12345');

  const liveRes = parseYouTubeVodPlayerResponse({
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'live1234567', isLive: true, lengthSeconds: '0' },
    streamingData: {},
  });
  assert.equal(liveRes.ok, false);
  assert.equal(liveRes.isLive, true);

  const parsed = parseYouTubeVodPlayerResponse({
    playabilityStatus: { status: 'OK' },
    videoDetails: {
      videoId: 'cbOrdvpyMFQ',
      title: 'Teste VOD',
      author: 'Canal Teste',
      lengthSeconds: '467',
      thumbnail: {
        thumbnails: [
          { url: 'https://www.youtube.com/img/desktop/yt_1200.png', width: 1200, height: 630 },
          { url: 'https://i.ytimg.com/vi/cbOrdvpyMFQ/hqdefault.jpg', width: 480, height: 360 },
          { url: 'https://i.ytimg.com/vi/cbOrdvpyMFQ/maxresdefault.jpg', width: 1280, height: 720 },
        ],
      },
    },
    streamingData: {
      adaptiveFormats: [
        {
          itag: 136,
          url: 'https://rr1.googlevideo.com/v720_h264',
          mimeType: 'video/mp4; codecs="avc1.4d401f"',
          width: 1280,
          height: 720,
          fps: 30,
          bitrate: 1500000,
          contentLength: '20000000',
        },
        {
          itag: 247,
          url: 'https://rr1.googlevideo.com/v720_vp9',
          mimeType: 'video/webm; codecs="vp9"',
          width: 1280,
          height: 720,
          fps: 30,
          bitrate: 1800000,
          contentLength: '18000000',
        },
        {
          itag: 135,
          url: 'https://rr1.googlevideo.com/v480_h264',
          mimeType: 'video/mp4; codecs="avc1.4d401e"',
          width: 854,
          height: 480,
          fps: 30,
          bitrate: 900000,
          contentLength: '10000000',
        },
        {
          itag: 140,
          url: 'https://rr1.googlevideo.com/a_dub_es',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 130000,
          contentLength: '5000000',
          audioTrack: { id: 'es.10', audioIsDefault: false },
        },
        {
          itag: 140,
          url: 'https://rr1.googlevideo.com/a_orig_pt',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 128000,
          contentLength: '4900000',
          audioTrack: { id: 'pt.4', audioIsDefault: true },
        },
      ],
    },
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.thumbnail, 'https://i.ytimg.com/vi/cbOrdvpyMFQ/maxresdefault.jpg');
  assert.equal(parsed.bestAudio.url, 'https://rr1.googlevideo.com/a_orig_pt');
  assert.equal(parsed.preview.videoUrl, 'https://rr1.googlevideo.com/v720_h264');
  assert.equal(parsed.preview.audioUrl, 'https://rr1.googlevideo.com/a_orig_pt');
  assert.equal(parsed.preview.mode, 'yt-dash-mse');
  assert.equal(parsed.preview.videoFormat.url, 'https://rr1.googlevideo.com/v720_h264');
  assert.equal(parsed.preview.audioFormat.url, 'https://rr1.googlevideo.com/a_orig_pt');
  assert.deepEqual(
    parsed.presets.map((p) => p.key),
    ['h720', 'h480', 'audio-m4a']
  );

  // Requesting h1080 on a 720p-max video falls back cleanly to 720p H.264
  const stream1080 = pickYouTubeVodStream(parsed, 'h1080');
  assert.equal(stream1080.video.url, 'https://rr1.googlevideo.com/v720_h264');
  assert.equal(stream1080.audio.url, 'https://rr1.googlevideo.com/a_orig_pt');

  const streamAudio = pickYouTubeVodStream(parsed, 'audio-m4a');
  assert.equal(streamAudio.audioOnly, true);
  assert.equal(streamAudio.ext, 'm4a');
  assert.equal(streamAudio.audio.url, 'https://rr1.googlevideo.com/a_orig_pt');
});

test('parseYouTubeVodPlayerResponse prefers original non-DRC audio over auto-dubbed default and supports track switching', () => {
  const parsed = parseYouTubeVodPlayerResponse({
    playabilityStatus: { status: 'OK' },
    videoDetails: {
      videoId: 'HvjkyjobKWw',
      title: 'Caravan Brasileira nos EUA',
      author: 'New York Treta',
      lengthSeconds: '812',
    },
    streamingData: {
      adaptiveFormats: [
        {
          itag: 137,
          url: 'https://rr1.googlevideo.com/v1080_h264',
          mimeType: 'video/mp4; codecs="avc1.640028"',
          width: 1920,
          height: 1080,
          fps: 30,
          bitrate: 2400000,
          contentLength: '180000000',
        },
        {
          itag: 140,
          url: 'https://rr1.googlevideo.com/a_en_dub',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 131217,
          contentLength: '13000000',
          audioTrack: { displayName: 'Inglês (US)', id: 'en-US.10', audioIsDefault: true, isAutoDubbed: true },
        },
        {
          itag: 140,
          url: 'https://rr1.googlevideo.com/a_es_dub',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 131083,
          contentLength: '13000000',
          audioTrack: { displayName: 'Espanhol (US)', id: 'es-US.10', audioIsDefault: false, isAutoDubbed: true },
        },
        {
          itag: 140,
          url: 'https://rr1.googlevideo.com/a_pt_orig_drc',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 131194,
          contentLength: '13000000',
          audioTrack: { displayName: 'Português (BR) original', id: 'pt-BR.4', audioIsDefault: false },
          isDrc: true,
        },
        {
          itag: 140,
          url: 'https://rr1.googlevideo.com/a_pt_orig_clean',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 131191,
          contentLength: '13000000',
          audioTrack: { displayName: 'Português (BR) original', id: 'pt-BR.4', audioIsDefault: false },
          isDrc: null,
        },
      ],
    },
  });

  assert.equal(parsed.ok, true);
  assert.equal(parsed.defaultAudioTrackId, 'pt-BR.4');
  assert.equal(parsed.bestAudio.url, 'https://rr1.googlevideo.com/a_pt_orig_clean');
  assert.equal(parsed.bestAudio.isDrc, false);
  assert.equal(parsed.preview.audioUrl, 'https://rr1.googlevideo.com/a_pt_orig_clean');
  assert.equal(parsed.preview.audioTrackId, 'pt-BR.4');
  assert.deepEqual(
    parsed.audioTracks.map((t) => t.id),
    ['pt-BR.4', 'en-US.10', 'es-US.10']
  );
  assert.equal(parsed.audioTracks[0].label, 'Português (BR) original');
  assert.equal(parsed.audioTracks[1].label, 'Inglês (US) (Dublado)');
  assert.equal(parsed.audioTracks[2].label, 'Espanhol (US) (Dublado)');

  const resolvedEn = resolveYouTubeAudioTrack(parsed, 'en-US.10');
  assert.equal(resolvedEn.bestAudio.url, 'https://rr1.googlevideo.com/a_en_dub');

  const enVideoStream = pickYouTubeVodStream(parsed, 'h1080', 'en-US.10');
  assert.equal(enVideoStream.audio.url, 'https://rr1.googlevideo.com/a_en_dub');
  assert.equal(enVideoStream.audioTrack.lang, 'en-US');
  assert.equal(enVideoStream.audioTrack.isOriginal, false);

  const esAudioOnly = pickYouTubeVodStream(parsed, 'audio-m4a', 'es-US.10');
  assert.equal(esAudioOnly.audioOnly, true);
  assert.equal(esAudioOnly.audio.url, 'https://rr1.googlevideo.com/a_es_dub');

  const enPreview = getYouTubePreviewForAudioTrack(parsed, 'en-US.10');
  assert.equal(enPreview.audioUrl, 'https://rr1.googlevideo.com/a_en_dub');
  assert.equal(enPreview.audioFormat.url, 'https://rr1.googlevideo.com/a_en_dub');
  assert.equal(enPreview.audioTrackId, 'en-US.10');
});

test('downloadYouTubeVodStream fetches HTTP 206 Range chunks and muxes H.264 + AAC fMP4 into a valid MP4', { skip: !HAS_FFMPEG }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-yt-vod-range-'));
  try {
    const vidPath = path.join(tmp, 'v.mp4');
    const audPath = path.join(tmp, 'a.mp4');
    const outPath = path.join(tmp, 'muxed.mp4');

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x180:rate=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-an',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', vidPath,
    ]);
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '96k', '-vn',
      '-movflags', 'empty_moov+default_base_moof',
      '-frag_duration', '1000000',
      '-f', 'mp4', audPath,
    ]);

    const files = new Map([
      ['https://cdn.test/video.mp4', new Uint8Array(fs.readFileSync(vidPath))],
      ['https://cdn.test/audio.mp4', new Uint8Array(fs.readFileSync(audPath))],
    ]);

    const fakeFetch = async (url, init = {}) => {
      const buf = files.get(url);
      assert.ok(buf, `Unexpected URL: ${url}`);
      const range = init.headers?.Range || '';
      const m = range.match(/bytes=(\d+)-(\d+)/);
      if (!m) {
        return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
      }
      const start = Number(m[1]);
      if (start >= buf.byteLength) {
        return { ok: false, status: 416, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      // Deliberately cap each Range response to 32 KB to exercise multi-chunk streaming
      const end = Math.min(buf.byteLength - 1, Number(m[2]), start + 32767);
      const slice = buf.slice(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'content-range': `bytes ${start}-${end}/${buf.byteLength}` }),
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    };

    const outChunks = [];
    let lastPercent = 0;
    const res = await downloadYouTubeVodStream(
      {
        audioOnly: false,
        muxed: false,
        ext: 'mp4',
        mimeType: 'video/mp4',
        video: { url: 'https://cdn.test/video.mp4', container: 'mp4', contentLength: files.get('https://cdn.test/video.mp4').byteLength },
        audio: { url: 'https://cdn.test/audio.mp4', container: 'mp4', contentLength: files.get('https://cdn.test/audio.mp4').byteLength },
      },
      {
        fetchFn: fakeFetch,
        onProgress: ({ percent }) => {
          lastPercent = Math.max(lastPercent, percent);
        },
        onChunk: async (chunk) => {
          outChunks.push(chunk);
        },
      }
    );

    assert.equal(res.ext, 'mp4');
    assert.equal(lastPercent, 100);
    const combined = concatBytes(outChunks);
    fs.writeFileSync(outPath, combined);
    const probe = probeAndDecode(outPath);
    const codecs = new Set((probe.streams || []).map((s) => `${s.codec_type}:${s.codec_name}`));
    assert.equal(codecs.has('video:h264'), true);
    assert.equal(codecs.has('audio:aac'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseSidxBox, fetchDashTrackIndex, and downloadYouTubeVodClipRange extract lossless [4s..8s] clip from 12s sidx fMP4', { skip: !HAS_FFMPEG }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-yt-vod-clip-'));
  try {
    const vidPath = path.join(tmp, 'v12.mp4');
    const audPath = path.join(tmp, 'a12.mp4');
    const outPath = path.join(tmp, 'clip4_8.mp4');

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=12:size=320x180:rate=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-an',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof+global_sidx',
      '-f', 'mp4', vidPath,
    ]);
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '96k', '-vn',
      '-movflags', 'empty_moov+default_base_moof+global_sidx',
      '-frag_duration', '1000000',
      '-f', 'mp4', audPath,
    ]);

    const vBytes = new Uint8Array(fs.readFileSync(vidPath));
    const aBytes = new Uint8Array(fs.readFileSync(audPath));
    const vSidx = findBox(parseBoxes(vBytes), 'sidx');
    assert.ok(vSidx, 'Expected global sidx box in generated video fMP4');
    const parsedSidx = parseSidxBox(vBytes, vSidx.start, vSidx.end);
    assert.ok(parsedSidx.segments.length >= 10, `Expected >=10 1s segments in 12s sidx, got ${parsedSidx.segments.length}`);

    const files = new Map([
      ['https://cdn.test/v12.mp4', vBytes],
      ['https://cdn.test/a12.mp4', aBytes],
    ]);
    const fakeFetch = async (url, init = {}) => {
      const buf = files.get(url);
      assert.ok(buf, `Unexpected URL: ${url}`);
      const m = (init.headers?.Range || '').match(/bytes=(\d+)-(\d+)/);
      assert.ok(m, 'Expected bounded HTTP Range header on every request');
      const start = Number(m[1]);
      if (start >= buf.byteLength) {
        return { ok: false, status: 416, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      const end = Math.min(buf.byteLength - 1, Number(m[2]));
      const slice = buf.slice(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'content-range': `bytes ${start}-${end}/${buf.byteLength}` }),
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    };

    const videoFmt = { url: 'https://cdn.test/v12.mp4', container: 'mp4', height: 180, contentLength: vBytes.byteLength };
    const audioFmt = { url: 'https://cdn.test/a12.mp4', container: 'mp4', contentLength: aBytes.byteLength };
    const idx = await fetchDashTrackIndex(videoFmt, { fetchFn: fakeFetch });
    assert.ok(idx.initBytes.byteLength > 0);
    assert.equal(idx.segments.length, parsedSidx.segments.length);

    const mockInfo = {
      ok: true,
      availableHeights: [180],
      videosByHeight: { 180: videoFmt },
      mp4VideosByHeight: { 180: videoFmt },
      bestAudio: audioFmt,
      mp4Audio: audioFmt,
    };

    const outChunks = [];
    const res = await downloadYouTubeVodClipRange(mockInfo, 'h180', {
      startSec: 4.0,
      endSec: 8.0,
      fetchFn: fakeFetch,
      onChunk: async (chunk) => outChunks.push(chunk),
    });

    assert.equal(res.ext, 'mp4');
    fs.writeFileSync(outPath, concatBytes(outChunks));
    const probe = probeAndDecode(outPath);
    const codecs = new Set((probe.streams || []).map((s) => `${s.codec_type}:${s.codec_name}`));
    assert.equal(codecs.has('video:h264'), true);
    assert.equal(codecs.has('audio:aac'), true);
    const startTime = Number(probe.format?.start_time || 0);
    const dur = Number(probe.format?.duration || 0);
    assert.ok(Math.abs(startTime) < 0.25, `Expected rebased start_time near 0, got ${startTime}`);
    assert.ok(dur >= 3.5 && dur <= 5.5, `Expected ~4s clip duration (not 12s), got ${dur}s`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('downloadYouTubeVodClipRange trims 10s AAC audio fragments to match 4s video GOP boundaries without initial freeze or ffmpeg probe warning', { skip: !HAS_FFMPEG }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-yt-vod-10s-audio-'));
  try {
    const vidPath = path.join(tmp, 'v32.mp4');
    const audPath = path.join(tmp, 'a32.mp4');
    const outClipPath = path.join(tmp, 'clip_5_20.mp4');
    const outAudioOnlyPath = path.join(tmp, 'clip_5_12.m4a');

    // Simulate YouTube DASH: 4s video GOPs with B-frames (creating an elst edit list) + 10s AAC audio fragments
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=32:size=320x180:rate=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-g', '120', '-keyint_min', '120', '-sc_threshold', '0', '-bf', '2', '-an',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof+global_sidx',
      '-f', 'mp4', vidPath,
    ]);
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=32',
      '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '128k', '-vn',
      '-movflags', 'empty_moov+default_base_moof+global_sidx',
      '-frag_duration', '10000000',
      '-f', 'mp4', audPath,
    ]);

    const vBytes = new Uint8Array(fs.readFileSync(vidPath));
    const aBytes = new Uint8Array(fs.readFileSync(audPath));
    const files = new Map([
      ['https://cdn.test/v32.mp4', vBytes],
      ['https://cdn.test/a32.mp4', aBytes],
    ]);
    const fakeFetch = async (url, init = {}) => {
      const buf = files.get(url);
      assert.ok(buf, `Unexpected URL: ${url}`);
      const m = (init.headers?.Range || '').match(/bytes=(\d+)-(\d+)/);
      assert.ok(m, 'Expected bounded HTTP Range header');
      const start = Number(m[1]);
      if (start >= buf.byteLength) {
        return { ok: false, status: 416, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      const end = Math.min(buf.byteLength - 1, Number(m[2]));
      const slice = buf.slice(start, end + 1);
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'content-range': `bytes ${start}-${end}/${buf.byteLength}` }),
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    };

    const videoFmt = { url: 'https://cdn.test/v32.mp4', container: 'mp4', height: 180, contentLength: vBytes.byteLength };
    const audioFmt = { url: 'https://cdn.test/a32.mp4', container: 'mp4', contentLength: aBytes.byteLength };
    const mockInfo = {
      ok: true,
      availableHeights: [180],
      videosByHeight: { 180: videoFmt },
      mp4VideosByHeight: { 180: videoFmt },
      bestAudio: audioFmt,
      mp4Audio: audioFmt,
    };

    // Clip [5.0s..20.1s]: video GOPs are [4..20s] (tiny 0.1s tail into 20..24s GOP dropped),
    // while raw 10s audio chunks spanned [0..30s] and MUST be sample-trimmed to [4..20s]!
    const outChunks = [];
    const res = await downloadYouTubeVodClipRange(mockInfo, 'h180', {
      startSec: 5.0,
      endSec: 20.1,
      fetchFn: fakeFetch,
      onChunk: async (chunk) => outChunks.push(chunk),
    });
    assert.equal(res.ext, 'mp4');
    fs.writeFileSync(outClipPath, concatBytes(outChunks));

    // Must decode cleanly with default probesize/analyzeduration and ZERO warnings
    const warnCheck = spawnSync('ffmpeg', ['-v', 'warning', '-i', outClipPath, '-f', 'null', '-'], {
      encoding: 'utf8',
    });
    assert.equal(warnCheck.status, 0, `ffmpeg decode failed: ${warnCheck.stderr}`);
    assert.equal(
      (warnCheck.stderr || '').trim(),
      '',
      `Expected zero ffmpeg probe/decode warnings, got: ${warnCheck.stderr}`
    );

    const probeJson = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,pix_fmt,start_time,duration',
        '-of', 'json',
        outClipPath,
      ],
      { encoding: 'utf8' }
    );
    const probe = JSON.parse(probeJson);
    const vStream = (probe.streams || []).find((s) => s.codec_type === 'video');
    const aStream = (probe.streams || []).find((s) => s.codec_type === 'audio');
    assert.equal(vStream?.codec_name, 'h264');
    assert.equal(vStream?.pix_fmt, 'yuv420p');
    assert.equal(aStream?.codec_name, 'aac');
    assert.ok(Math.abs(Number(vStream.start_time || 0)) < 0.08, `Expected video start ~0s, got ${vStream.start_time}`);
    assert.ok(Math.abs(Number(aStream.start_time || 0)) < 0.08, `Expected audio start ~0s, got ${aStream.start_time}`);

    const totalDur = Number(probe.format?.duration || 0);
    assert.ok(
      totalDur >= 15.5 && totalDur <= 17.0,
      `Expected ~16s trimmed clip duration (not 30s audio overhang), got ${totalDur}s`
    );

    // Also verify audio-only M4A clip [5.0s..12.0s] trims 10s AAC chunks accurately to ~7s
    const audioChunks = [];
    const resAudio = await downloadYouTubeVodClipRange(mockInfo, 'audio-m4a', {
      startSec: 5.0,
      endSec: 12.0,
      fetchFn: fakeFetch,
      onChunk: async (chunk) => audioChunks.push(chunk),
    });
    assert.equal(resAudio.ext, 'm4a');
    fs.writeFileSync(outAudioOnlyPath, concatBytes(audioChunks));
    const aProbe = probeAndDecode(outAudioOnlyPath);
    const aDur = Number(aProbe.format?.duration || 0);
    assert.ok(aDur >= 6.8 && aDur <= 7.3, `Expected ~7s trimmed M4A duration (not 20s), got ${aDur}s`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fetchYouTubeVodInfo uses VISIONOS 1.02 with sw.js_data visitorData and falls back to IOS on non-OK', async () => {
  resetYouTubeVodCachesForTests();
  const calls = [];
  const samplePayload = {
    playabilityStatus: { status: 'OK' },
    videoDetails: {
      videoId: 'HvjkyjobKWw',
      title: 'Teste VISIONOS',
      author: 'Canal Teste',
      lengthSeconds: '812',
    },
    streamingData: {
      adaptiveFormats: [
        {
          itag: 137,
          url: 'https://rr1.googlevideo.com/v1080_vis',
          mimeType: 'video/mp4; codecs="avc1.640028"',
          width: 1920,
          height: 1080,
          fps: 30,
          bitrate: 2400000,
          contentLength: '220000000',
        },
        {
          itag: 140,
          url: 'https://rr1.googlevideo.com/a_en_vis',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 130000,
          contentLength: '13000000',
          audioTrack: { displayName: 'Inglês (US)', id: 'en-US.10', audioIsDefault: true, isAutoDubbed: true },
        },
        {
          itag: 140,
          url: 'https://rr1.googlevideo.com/a_pt_vis',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 130000,
          contentLength: '13000000',
          audioTrack: { displayName: 'Português (BR) original', id: 'pt-BR.4', audioIsDefault: false },
        },
      ],
    },
  };

  let dnrCalled = 0;
  const fakeFetchPrimary = async (url, init = {}) => {
    calls.push({ url, init });
    if (url === YT_SW_JS_DATA_URL) {
      return {
        ok: true,
        status: 200,
        text: async () => ')]}\'\n[["CgxWSVNJT05PU19URVNU_123456"]]',
      };
    }
    if (url === YT_VISIONOS_INNERTUBE_ENDPOINT) {
      assert.equal(init.headers['X-YouTube-Client-Name'], '101');
      assert.equal(init.headers['X-YouTube-Client-Version'], '1.02');
      const body = JSON.parse(init.body);
      assert.equal(body.context.client.clientName, 'VISIONOS');
      assert.equal(body.context.client.clientVersion, '1.02');
      assert.equal(body.context.client.visitorData, 'CgxWSVNJT05PU19URVNU_123456');
      return { ok: true, status: 200, json: async () => samplePayload };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const info = await fetchYouTubeVodInfo('HvjkyjobKWw', {
    fetchFn: fakeFetchPrimary,
    ensureDnrRule: async () => {
      dnrCalled++;
    },
  });
  assert.equal(dnrCalled, 1);
  assert.equal(info.ok, true);
  assert.equal(info.defaultAudioTrackId, 'pt-BR.4');
  assert.equal(info.preview.videoUrl, 'https://rr1.googlevideo.com/v1080_vis');
  assert.equal(info.preview.audioUrl, 'https://rr1.googlevideo.com/a_pt_vis');
  assert.deepEqual(
    info.audioTracks.map((t) => t.id),
    ['pt-BR.4', 'en-US.10']
  );

  // Fallback path: VISIONOS returns LOGIN_REQUIRED -> automatically falls back to IOS
  resetYouTubeVodCachesForTests();
  const fallbackUrls = [];
  const fakeFetchFallback = async (url, init = {}) => {
    fallbackUrls.push(url);
    if (url === YT_SW_JS_DATA_URL) {
      return { ok: true, status: 200, text: async () => '["CgxGQUxMQkFDS19WRF85OTk5"]' };
    }
    if (url === YT_VISIONOS_INNERTUBE_ENDPOINT) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in' } }),
      };
    }
    if (url === YT_IOS_INNERTUBE_ENDPOINT) {
      assert.equal(init.headers['X-YouTube-Client-Name'], '5');
      const body = JSON.parse(init.body);
      assert.equal(body.context.client.clientName, 'IOS');
      assert.equal(body.context.client.visitorData, 'CgxGQUxMQkFDS19WRF85OTk5');
      return { ok: true, status: 200, json: async () => samplePayload };
    }
    throw new Error(`Unexpected fallback URL: ${url}`);
  };

  const fallbackInfo = await fetchYouTubeVodInfo('HvjkyjobKWw', {
    fetchFn: fakeFetchFallback,
    forceRefresh: true,
  });
  assert.equal(fallbackInfo.ok, true);
  assert.equal(fallbackUrls.includes(YT_VISIONOS_INNERTUBE_ENDPOINT), true);
  assert.equal(fallbackUrls.includes(YT_IOS_INNERTUBE_ENDPOINT), true);
  resetYouTubeVodCachesForTests();
});

test('attachYouTubeDashMse tolerates mid-fetch TypeError abort on seek, recovers from HTTP 403 via onRefreshFormats, and avoids premature endOfStream', { skip: !HAS_FFMPEG }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-yt-dash-seek-'));
  const origMediaSource = globalThis.MediaSource;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  try {
    const vidPath = path.join(tmp, 'v60.mp4');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=60:size=160x90:rate=15',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-g', '30', '-keyint_min', '30', '-sc_threshold', '0', '-an',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof+global_sidx',
      '-f', 'mp4', vidPath,
    ]);
    const vBytes = new Uint8Array(fs.readFileSync(vidPath));

    function makeTimeRanges(intervals) {
      const merged = [];
      for (const [s, e] of [...intervals].sort((a, b) => a[0] - b[0])) {
        if (!merged.length || s > merged[merged.length - 1][1] + 0.05) {
          merged.push([s, e]);
        } else {
          merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
        }
      }
      return {
        length: merged.length,
        start: (i) => merged[i][0],
        end: (i) => merged[i][1],
      };
    }

    class FakeSourceBuffer extends EventTarget {
      constructor() {
        super();
        this.updating = false;
        this.timescale = 0;
        this.intervals = [];
      }
      get buffered() {
        return makeTimeRanges(this.intervals);
      }
      appendBuffer(bytes) {
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (!this.timescale) {
          const parsedInit = parseInitSegment(u8);
          if (parsedInit?.timescale > 0) this.timescale = parsedInit.timescale;
        }
        const frags = extractFragments(u8);
        for (const frag of frags) {
          const tfdt = readFragmentDecodeTime(frag.moof);
          if (tfdt !== null && this.timescale > 0) {
            const startSec = Number(tfdt) / this.timescale;
            this.intervals.push([startSec, startSec + 2.0]);
          }
        }
        this.updating = true;
        queueMicrotask(() => {
          this.updating = false;
          this.dispatchEvent(new Event('updateend'));
        });
      }
      remove(startSec, endSec) {
        this.intervals = this.intervals.filter(([s, e]) => e <= startSec || s >= endSec);
        this.updating = true;
        queueMicrotask(() => {
          this.updating = false;
          this.dispatchEvent(new Event('updateend'));
        });
      }
    }

    let lastMediaSource = null;
    class FakeMediaSource extends EventTarget {
      static isTypeSupported() {
        return true;
      }
      constructor() {
        super();
        this.readyState = 'closed';
        this.duration = NaN;
        this.sourceBuffers = [];
        this.endOfStreamCalls = 0;
        lastMediaSource = this;
      }
      addSourceBuffer() {
        const sb = new FakeSourceBuffer();
        this.sourceBuffers.push(sb);
        return sb;
      }
      endOfStream() {
        this.endOfStreamCalls++;
        this.readyState = 'ended';
      }
    }

    globalThis.MediaSource = FakeMediaSource;
    URL.createObjectURL = () => 'blob:fake-ms';
    URL.revokeObjectURL = () => {};

    class FakeVideoEl extends EventTarget {
      constructor() {
        super();
        this.currentTime = 0;
        this.seeking = false;
        this._src = '';
      }
      get buffered() {
        const sb = lastMediaSource?.sourceBuffers?.[0];
        return sb ? sb.buffered : makeTimeRanges([]);
      }
      set src(val) {
        this._src = val;
        if (lastMediaSource) {
          queueMicrotask(() => {
            lastMediaSource.readyState = 'open';
            lastMediaSource.dispatchEvent(new Event('sourceopen'));
          });
        }
      }
    }

    const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitUntil = async (pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return true;
        await waitMs(15);
      }
      return false;
    };

    const videoEl = new FakeVideoEl();
    const errors = [];
    let refreshCount = 0;
    let firstMediaBatchBlocked = false;
    let stalledAbortTriggered = false;
    let simulated403Once = false;
    const requestedUrls = [];

    const fakeFetch = (url, init = {}) => {
      requestedUrls.push(url);
      const m = (init.headers?.Range || '').match(/bytes=(\d+)-(\d+)/);
      assert.ok(m, 'Expected bounded HTTP Range');
      const start = Number(m[1]);
      const end = Math.min(vBytes.byteLength - 1, Number(m[2]));
      const slice = vBytes.slice(start, end + 1);

      // On the first media batch after init/sidx, stall until aborted and reject with Chromium-like TypeError
      if (start > 2000 && !firstMediaBatchBlocked) {
        firstMediaBatchBlocked = true;
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            stalledAbortTriggered = true;
            reject(new TypeError('Failed to fetch'));
          };
          if (init.signal?.aborted) onAbort();
          else init.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }

      // Expired old URL returns HTTP 403 on post-abort seeks until onRefreshFormats swaps to v60_fresh.mp4
      if (url === 'https://cdn.test/v60_old.mp4' && start > 2000 && stalledAbortTriggered) {
        simulated403Once = true;
        return Promise.resolve({
          ok: false,
          status: 403,
          headers: new Headers(),
          arrayBuffer: async () => new ArrayBuffer(0),
        });
      }

      return Promise.resolve({
        ok: true,
        status: 206,
        headers: new Headers({ 'content-range': `bytes ${start}-${end}/${vBytes.byteLength}` }),
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      });
    };

    const cleanup = attachYouTubeDashMse(videoEl, {
      videoFormat: {
        url: 'https://cdn.test/v60_old.mp4',
        fullMimeType: 'video/mp4; codecs="avc1.42e01e"',
        container: 'mp4',
        contentLength: vBytes.byteLength,
      },
      fetchFn: fakeFetch,
      onRefreshFormats: async () => {
        refreshCount++;
        return {
          videoFormat: {
            url: 'https://cdn.test/v60_fresh.mp4',
            fullMimeType: 'video/mp4; codecs="avc1.42e01e"',
            container: 'mp4',
            contentLength: vBytes.byteLength,
          },
          audioFormat: null,
        };
      },
      onError: (err) => errors.push(err),
    });

    // 1. Wait until first media batch is in-flight & stalled, then seek to 55s (near end)
    assert.equal(await waitUntil(() => firstMediaBatchBlocked), true, 'Expected first media fetch to start');
    videoEl.currentTime = 55;
    videoEl.seeking = true;
    videoEl.dispatchEvent(new Event('seeking'));

    // Wait for abort (TypeError), HTTP 403 -> onRefreshFormats -> fresh URL load covering 55..60s
    const bufferedEndOk = await waitUntil(() => {
      const b = videoEl.buffered;
      for (let i = 0; i < b.length; i++) {
        if (55 >= b.start(i) - 0.2 && 59 <= b.end(i) + 0.2) return true;
      }
      return false;
    });
    assert.equal(stalledAbortTriggered, true, 'Expected in-flight fetch to be aborted by seek');
    assert.equal(refreshCount, 1, 'Expected onRefreshFormats to run once after HTTP 403');
    assert.equal(bufferedEndOk, true, 'Expected seek target near 55..60s to buffer after refresh');
    assert.equal(errors.length, 0, `Expected zero onError calls, got: ${errors.map((e) => e.message).join('; ')}`);

    // 2. Now seek back to 10s (unbuffered middle) while 55..60s (last segment!) is ALREADY buffered.
    // Pumping [10..32s] must NOT call endOfStream() because [32..55s] is still an unbuffered gap!
    videoEl.currentTime = 10;
    videoEl.seeking = true;
    videoEl.dispatchEvent(new Event('seeking'));
    videoEl.seeking = false;

    const bufferedMidOk = await waitUntil(() => {
      const b = videoEl.buffered;
      for (let i = 0; i < b.length; i++) {
        if (10 >= b.start(i) - 0.2 && 30 <= b.end(i) + 0.2) return true;
      }
      return false;
    });
    assert.equal(bufferedMidOk, true, 'Expected [10..30s] horizon to buffer');
    await waitMs(80);
    assert.equal(
      lastMediaSource.endOfStreamCalls,
      0,
      'Must NOT call endOfStream() while an unbuffered gap remains between currentTime and EOF'
    );
    assert.equal(errors.length, 0);

    cleanup();
  } finally {
    globalThis.MediaSource = origMediaSource;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MSE muxer preserves both H.264 video and AAC audio from a single muxed multi-traf fMP4 SourceBuffer with live tfdt offset', { skip: !HAS_FFMPEG }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-mse-muxed-av-'));
  try {
    const srcPath = path.join(tmp, 'muxed_live.mp4');
    const outPath = path.join(tmp, 'recorded_muxed.mp4');

    // Generate Stripchat/DoppioCDN-style single-stream muxed fMP4 (2 traks in moov, 2 trafs per moof, live offset +3600s)
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x180:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '128k',
      '-output_ts_offset', '3600',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', srcPath,
    ]);

    const srcBytes = new Uint8Array(fs.readFileSync(srcPath));
    // Note: hasAudio=false & audioContainer='' simulates a single video/* SourceBuffer with embedded audio track!
    const muxer = createMseMuxer({
      videoContainer: 'mp4',
      audioContainer: '',
      hasAudio: false,
    });

    const outChunks = [];
    // Feed in arbitrary 16 KB chunks to exercise stream parser + multi-traf patching
    for (let off = 0; off < srcBytes.byteLength; off += 16384) {
      outChunks.push(...muxer.pushVideo(srcBytes.subarray(off, Math.min(srcBytes.byteLength, off + 16384))));
    }
    outChunks.push(...muxer.flush());

    assert.equal(muxer.hasAudioTrack(), true, 'Expected muxer to detect embedded audio trak in muxed fMP4 init');

    fs.writeFileSync(outPath, concatBytes(outChunks));
    const warnCheck = spawnSync('ffmpeg', ['-v', 'warning', '-i', outPath, '-f', 'null', '-'], {
      encoding: 'utf8',
    });
    assert.equal(warnCheck.status, 0, `ffmpeg decode failed: ${warnCheck.stderr}`);
    assert.equal((warnCheck.stderr || '').trim(), '', `Expected zero ffmpeg warnings, got: ${warnCheck.stderr}`);

    const probeJson = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,start_time',
        '-of', 'json',
        outPath,
      ],
      { encoding: 'utf8' }
    );
    const probe = JSON.parse(probeJson);
    const vStream = (probe.streams || []).find((s) => s.codec_type === 'video');
    const aStream = (probe.streams || []).find((s) => s.codec_type === 'audio');
    assert.equal(vStream?.codec_name, 'h264');
    assert.equal(aStream?.codec_name, 'aac');
    assert.ok(Math.abs(Number(vStream.start_time || 0)) < 0.25, `Expected video start ~0s, got ${vStream.start_time}`);
    assert.ok(Math.abs(Number(aStream.start_time || 0)) < 0.25, `Expected audio start ~0s, got ${aStream.start_time}`);
    const dur = Number(probe.format?.duration || 0);
    assert.ok(dur >= 5.5 && dur <= 6.5, `Expected ~6s duration, got ${dur}s`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MSE muxer drops leading non-keyframe LL-HLS sub-fragments and starts cleanly at first keyframe with synced audio', { skip: !HAS_FFMPEG }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-mse-llhls-midgop-'));
  try {
    const srcPath = path.join(tmp, 'llhls_live.mp4');
    const outPath = path.join(tmp, 'recorded_clean.mp4');

    // Generate 6s 60fps muxed fMP4 with 2s GOPs (120 frames) split into 0.5s LL-HLS sub-fragments (4 parts/GOP)
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x180:rate=60',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-g', '120', '-keyint_min', '120', '-sc_threshold', '0',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '128k',
      '-output_ts_offset', '3600',
      '-frag_duration', '500000',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', srcPath,
    ]);

    const srcBytes = new Uint8Array(fs.readFileSync(srcPath));
    const topBoxes = parseBoxes(srcBytes);
    const moovBox = findBox(topBoxes, 'moov');
    assert.ok(moovBox, 'Expected moov box');
    const initBytes = srcBytes.slice(0, moovBox.end);
    const allFrags = extractFragments(srcBytes);
    assert.ok(allFrags.length >= 8, `Expected >= 8 0.5s sub-fragments, got ${allFrags.length}`);
    assert.equal(isVideoFragmentSyncStart(allFrags[0].moof, { videoTrackId: 1 }), true, 'Part 0 should be keyframe');
    assert.equal(isVideoFragmentSyncStart(allFrags[1].moof, { videoTrackId: 1 }), false, 'Part 1 should be non-keyframe');

    // Simulate clicking Record mid-GOP right before Part 1 (3 non-keyframe parts = 1.5s before next keyframe!)
    const muxer = createMseMuxer({
      videoContainer: 'mp4',
      audioContainer: '',
      hasAudio: false,
    });
    const outChunks = [];
    outChunks.push(...muxer.pushVideo(initBytes));
    for (const frag of allFrags.slice(1)) {
      outChunks.push(...muxer.pushVideo(concatBytes([frag.moof, frag.mdat])));
    }
    outChunks.push(...muxer.flush());

    fs.writeFileSync(outPath, concatBytes(outChunks));

    const warnCheck = spawnSync('ffmpeg', ['-v', 'warning', '-i', outPath, '-f', 'null', '-'], {
      encoding: 'utf8',
    });
    assert.equal(warnCheck.status, 0, `ffmpeg decode failed: ${warnCheck.stderr}`);
    assert.equal((warnCheck.stderr || '').trim(), '', `Expected zero ffmpeg warnings, got: ${warnCheck.stderr}`);

    const pktJson = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'packet=pts_time,flags',
        '-read_intervals', '%+#5',
        '-of', 'json',
        outPath,
      ],
      { encoding: 'utf8' }
    );
    const pkts = JSON.parse(pktJson).packets || [];
    assert.ok(pkts.length > 0, 'Expected decoded video packets');
    assert.ok(
      String(pkts[0].flags || '').includes('K'),
      `Expected packet 0 to be a keyframe (K__), got flags=${pkts[0].flags} pts=${pkts[0].pts_time}`
    );
    assert.ok(Math.abs(Number(pkts[0].pts_time || 0)) < 0.08, `Expected packet 0 pts near 0s, got ${pkts[0].pts_time}`);

    const probeJson = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,start_time',
        '-of', 'json',
        outPath,
      ],
      { encoding: 'utf8' }
    );
    const probe = JSON.parse(probeJson);
    const aStream = (probe.streams || []).find((s) => s.codec_type === 'audio');
    assert.equal(aStream?.codec_name, 'aac');
    assert.ok(Math.abs(Number(aStream.start_time || 0)) < 0.08, `Expected audio start near 0s, got ${aStream.start_time}`);
    const dur = Number(probe.format?.duration || 0);
    assert.ok(dur >= 3.7 && dur <= 4.3, `Expected ~4.0s duration after dropping 1.5s pre-keyframe prefix, got ${dur}s`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildEsdsBox encodes ISO/IEC 14496-1 multi-byte 7-bit varint lengths for large AudioSpecificConfig payloads', () => {
  const largeAsc = new Uint8Array(140).fill(0x2a);
  const esds = buildEsdsBox(largeAsc);
  assert.equal(String.fromCharCode(esds[4], esds[5], esds[6], esds[7]), 'esds');
  const declaredSize = new DataView(esds.buffer, esds.byteOffset, esds.byteLength).getUint32(0, false);
  assert.equal(declaredSize, esds.byteLength);
  // FullBox header = 12 bytes, then tag 0x03 followed by 2-byte varint (>= 0x80)
  assert.equal(esds[12], 0x03);
  assert.ok((esds[13] & 0x80) !== 0, 'Expected multi-byte 7-bit varint length on ES_Descriptor');
});

test('MSE muxer preserves continuous A/V timeline across live timestamp reset/discontinuity', { skip: !HAS_FFMPEG }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-mse-reset-'));
  try {
    const v1 = path.join(tmp, 'v1.mp4');
    const a1 = path.join(tmp, 'a1.mp4');
    const v2 = path.join(tmp, 'v2.mp4');
    const a2 = path.join(tmp, 'a2.mp4');
    const outPath = path.join(tmp, 'discontinuity.mp4');

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-an',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', v1,
    ]);
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '96k', '-vn',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', a1,
    ]);
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'smptebars=duration=2:size=320x180:rate=30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-an',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', v2,
    ]);
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '96k', '-vn',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', a2,
    ]);

    const muxer = createMseMuxer({ videoContainer: 'mp4', audioContainer: 'mp4', hasAudio: true });
    const out = [];
    out.push(...muxer.pushVideo(new Uint8Array(fs.readFileSync(v1))));
    out.push(...muxer.pushAudio(new Uint8Array(fs.readFileSync(a1))));
    // Discontinuity: new content starting again at PTS 0
    out.push(...muxer.pushVideo(new Uint8Array(fs.readFileSync(v2))));
    out.push(...muxer.pushAudio(new Uint8Array(fs.readFileSync(a2))));
    out.push(...muxer.flush());
    const updatedInit = muxer.getUpdatedInitSegment();
    if (updatedInit && out.length > 0 && out[0].byteLength === updatedInit.byteLength) {
      out[0] = updatedInit;
    }

    fs.writeFileSync(outPath, concatBytes(out));
    const probe = probeAndDecode(outPath);
    const dur = Number(probe.format?.duration || 0);
    assert.ok(dur >= 3.7 && dur <= 4.4, `Expected ~4.0s continuous duration across timestamp reset, got ${dur}s`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MSE muxer caps leftover buffer safely on unaligned garbage input', () => {
  const muxer = createMseMuxer({ videoContainer: 'mp4', hasAudio: false });
  const garbageChunk = new Uint8Array(1024 * 1024).fill(0x55);
  for (let i = 0; i < 20; i++) {
    const out = muxer.pushVideo(garbageChunk);
    assert.equal(Array.isArray(out), true);
  }
  assert.equal(Array.isArray(muxer.flush()), true);
});

test('shiftFragmentDecodeTime updates trun data_offset by total moof expansion across multiple traf boxes', () => {
  const makeFullBox = (type, ver, flags, payload) => {
    const hdr = new Uint8Array(4);
    hdr[0] = ver;
    hdr[1] = (flags >>> 16) & 0xff;
    hdr[2] = (flags >>> 8) & 0xff;
    hdr[3] = flags & 0xff;
    return buildBox(type, [hdr, payload]);
  };
  const u32 = (n) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, false);
    return b;
  };

  const buildTraf = (trackId, dataOffset) => {
    const tfhd = makeFullBox('tfhd', 0, 0x020000, u32(trackId));
    const tfdt = makeFullBox('tfdt', 0, 0, u32(1000)); // v0 (32-bit)
    const trunPayload = new Uint8Array(12);
    const tv = new DataView(trunPayload.buffer);
    tv.setUint32(0, 1, false); // sample_count
    tv.setInt32(4, dataOffset, false); // data_offset
    tv.setUint32(8, 16, false); // sample_size
    const trun = makeFullBox('trun', 0, 0x000201, trunPayload);
    return buildBox('traf', [tfhd, tfdt, trun]);
  };

  const mfhd = makeFullBox('mfhd', 0, 0, u32(1));
  const dummyMoof = buildBox('moof', [mfhd, buildTraf(1, 0), buildTraf(2, 0)]);
  const origMoofLen = dummyMoof.byteLength;
  const origOff1 = origMoofLen + 8;
  const origOff2 = origMoofLen + 8 + 16;
  const moof = buildBox('moof', [mfhd, buildTraf(1, origOff1), buildTraf(2, origOff2)]);
  const mdatPayload = new Uint8Array(32);
  mdatPayload.fill(0xaa, 0, 16);
  mdatPayload.fill(0xbb, 16, 32);
  const frag = concatBytes([moof, buildBox('mdat', [mdatPayload])]);

  // Delta > 0xffffffff forces BOTH tfdt boxes to upgrade from v0 -> v1 (+4 bytes each = +8 total)
  const shifted = shiftFragmentDecodeTime(frag, 0x100000000n);
  const top = parseBoxes(shifted);
  const newMoofBox = findBox(top, 'moof');
  const newMdatBox = findBox(top, 'mdat');
  assert.equal(newMoofBox.size, origMoofLen + 8);

  const trafs = parseBoxes(shifted, newMoofBox.payloadStart, newMoofBox.end).filter((b) => b.type === 'traf');
  assert.equal(trafs.length, 2);

  const offsets = trafs.map((t) => {
    const trun = findBox(parseBoxes(shifted, t.payloadStart, t.end), 'trun');
    return new DataView(shifted.buffer, shifted.byteOffset, shifted.byteLength).getInt32(trun.payloadStart + 8, false);
  });
  assert.equal(offsets[0], newMoofBox.size + 8);
  assert.equal(offsets[1], newMoofBox.size + 8 + 16);
  // Verify pointers land on the exact sample bytes inside mdat
  assert.equal(shifted[offsets[0]], 0xaa);
  assert.equal(shifted[offsets[1]], 0xbb);
  assert.equal(newMdatBox.start, newMoofBox.size);
});

test('createFmp4Muxer smooths WebRTC VFR trun duration jitter while preserving dropped-frame gaps and B-frame CTO streams', () => {
  const makeFullBox = (type, ver, flags, payload) => {
    const hdr = new Uint8Array(4);
    hdr[0] = ver;
    hdr[1] = (flags >>> 16) & 0xff;
    hdr[2] = (flags >>> 8) & 0xff;
    hdr[3] = flags & 0xff;
    return buildBox(type, [hdr, payload]);
  };
  const u32 = (n) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, false);
    return b;
  };
  const u64 = (n) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
    return b;
  };

  const buildVideoFrag = ({ tfdt, durs, ctos = null, seq = 1 }) => {
    const hasCto = Array.isArray(ctos);
    const trunFlags = hasCto ? 0x000b05 : 0x000305; // data_offset + first_sample_flags + dur + size (+ cto)
    const stride = hasCto ? 12 : 8;
    const trunPayload = new Uint8Array(12 + durs.length * stride);
    const tv = new DataView(trunPayload.buffer);
    tv.setUint32(0, durs.length, false);
    tv.setInt32(4, 0, false); // data_offset placeholder
    tv.setUint32(8, 0x02000000, false); // first_sample_flags = keyframe
    for (let i = 0; i < durs.length; i++) {
      const off = 12 + i * stride;
      tv.setUint32(off, durs[i], false);
      tv.setUint32(off + 4, 8, false);
      if (hasCto) tv.setInt32(off + 8, ctos[i], false);
    }
    const mfhd = makeFullBox('mfhd', 0, 0, u32(seq));
    const tfhd = makeFullBox('tfhd', 0, 0x020000, u32(1));
    const tfdtBox = makeFullBox('tfdt', 1, 0, u64(tfdt));
    const trun = makeFullBox('trun', hasCto ? 1 : 0, trunFlags, trunPayload);
    const moof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdtBox, trun])]);
    const mdat = buildBox('mdat', [new Uint8Array(durs.length * 8)]);
    return concatBytes([moof, mdat]);
  };

  const readTrunDurs = (moofBytes) => {
    const view = new DataView(moofBytes.buffer, moofBytes.byteOffset, moofBytes.byteLength);
    const [moofBox] = parseBoxes(moofBytes);
    const traf = findBox(parseBoxes(moofBytes, moofBox.payloadStart, moofBox.end), 'traf');
    const trun = findBox(parseBoxes(moofBytes, traf.payloadStart, traf.end), 'trun');
    const flags = (moofBytes[trun.payloadStart + 1] << 16) | (moofBytes[trun.payloadStart + 2] << 8) | moofBytes[trun.payloadStart + 3];
    const count = view.getUint32(trun.payloadStart + 4, false);
    let cur = trun.payloadStart + 8;
    if (flags & 0x01) cur += 4;
    if (flags & 0x04) cur += 4;
    const stride = 4 + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
    const out = [];
    for (let i = 0; i < count; i++) out.push(view.getUint32(cur + i * stride, false));
    return out;
  };

  const muxer = createFmp4Muxer({ hasAudio: false });
  muxer.setVideoInit(buildSyntheticInit(90000));

  // Frag 1: 15 jittery WebRTC durations summing to exactly 45000 ticks (500ms @ 30fps)
  const jitterDurs = [2880, 3330, 2700, 3150, 2880, 3060, 2970, 2970, 3150, 2880, 3060, 3240, 2880, 3510, 2340];
  assert.equal(jitterDurs.reduce((a, b) => a + b, 0), 45000);

  // Frag 2: 14 jittery ~3000-tick frames + 1 genuine dropped-frame gap (6390 ticks = 71ms)
  const dropDurs = [2880, 3150, 2970, 3060, 2790, 3240, 2880, 3150, 2970, 3060, 2880, 3150, 2790, 3030, 6390];
  const dropSum = dropDurs.reduce((a, b) => a + b, 0);

  // Frag 3: B-frame stream with non-zero composition offsets (must NOT be modified)
  const bFrameDurs = [2880, 3330, 2700, 3150, 2940];
  const bFrameCtos = [3000, 6000, -3000, 0, 3000];

  const out = [];
  out.push(...muxer.pushVideoSegment(buildVideoFrag({ tfdt: 0n, durs: jitterDurs, seq: 1 })));
  out.push(...muxer.pushVideoSegment(buildVideoFrag({ tfdt: 45000n, durs: dropDurs, seq: 2 })));
  out.push(...muxer.pushVideoSegment(buildVideoFrag({ tfdt: BigInt(45000 + dropSum), durs: bFrameDurs, ctos: bFrameCtos, seq: 3 })));
  out.push(...muxer.flushPending());

  const combined = concatBytes(out);
  const frags = extractFragments(combined);
  assert.equal(frags.length, 3);

  const out1 = readTrunDurs(frags[0].moof);
  assert.deepEqual(out1, new Array(15).fill(3000), 'Jittery 45000-tick 15-frame fragment should smooth to exact 3000 ticks/frame');

  const out2 = readTrunDurs(frags[1].moof);
  assert.equal(out2.reduce((a, b) => a + b, 0), dropSum, 'Exact total tick sum must be conserved');
  assert.equal(out2[14], 6390, 'Genuine dropped-frame outlier (>1.65x median) must be preserved');
  assert.ok(Math.max(...out2.slice(0, 14)) - Math.min(...out2.slice(0, 14)) <= 1, 'Normal frames around outlier must be smoothed');

  const out3 = readTrunDurs(frags[2].moof);
  assert.deepEqual(out3, bFrameDurs, 'B-frame fragment with non-zero CTO must remain untouched');
});

test('createFmp4Muxer indexes mid-moof video keyframes and muxed audio traf in mfra', () => {
  const makeFullBox = (type, ver, flags, payload) => {
    const hdr = new Uint8Array(4);
    hdr[0] = ver;
    hdr[1] = (flags >>> 16) & 0xff;
    hdr[2] = (flags >>> 8) & 0xff;
    hdr[3] = flags & 0xff;
    return buildBox(type, [hdr, payload]);
  };
  const u32 = (n) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, false);
    return b;
  };
  const u64 = (n) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
    return b;
  };
  const buildTrak = (trackId, handler, timescale) => {
    const tkhd = new Uint8Array(84);
    new DataView(tkhd.buffer).setUint32(12, trackId, false);
    const mdhd = new Uint8Array(24);
    new DataView(mdhd.buffer).setUint32(12, timescale, false);
    const hdlr = new Uint8Array(24);
    for (let i = 0; i < 4; i++) hdlr[8 + i] = handler.charCodeAt(i);
    return buildBox('trak', [
      buildBox('tkhd', [tkhd]),
      buildBox('mdia', [buildBox('mdhd', [mdhd]), buildBox('hdlr', [hdlr])]),
    ]);
  };
  const buildTrex = (trackId, defFlags) => {
    const p = new Uint8Array(24);
    const v = new DataView(p.buffer);
    v.setUint32(4, trackId, false);
    v.setUint32(8, 1, false);
    v.setUint32(20, defFlags, false);
    return buildBox('trex', [p]);
  };

  const mvhd = new Uint8Array(100);
  new DataView(mvhd.buffer).setUint32(12, 90000, false);
  const ftyp = buildBox('ftyp', [new Uint8Array(16)]);
  const moov = buildBox('moov', [
    buildBox('mvhd', [mvhd]),
    buildTrak(1, 'vide', 90000),
    buildTrak(2, 'soun', 48000),
    buildBox('mvex', [buildTrex(1, 0x01010000), buildTrex(2, 0x02000000)]),
  ]);
  const dualInit = concatBytes([ftyp, moov]);

  const buildMuxedFrag = ({ vTfdt, aTfdt, vFlagsList, seq }) => {
    const mfhd = makeFullBox('mfhd', 0, 0, u32(seq));
    const vTfhd = makeFullBox('tfhd', 0, 0x020000, u32(1));
    const vTfdtBox = makeFullBox('tfdt', 1, 0, u64(vTfdt));
    const vTrunPayload = new Uint8Array(8 + vFlagsList.length * 12);
    const vv = new DataView(vTrunPayload.buffer);
    vv.setUint32(0, vFlagsList.length, false);
    vv.setInt32(4, 0, false);
    for (let i = 0; i < vFlagsList.length; i++) {
      vv.setUint32(8 + i * 12, 3000, false);
      vv.setUint32(12 + i * 12, 4, false);
      vv.setUint32(16 + i * 12, vFlagsList[i], false);
    }
    const vTrun = makeFullBox('trun', 0, 0x000701, vTrunPayload);
    const vTraf = buildBox('traf', [vTfhd, vTfdtBox, vTrun]);

    const aTfhd = makeFullBox('tfhd', 0, 0x020000, u32(2));
    const aTfdtBox = makeFullBox('tfdt', 1, 0, u64(aTfdt));
    const aTrunPayload = new Uint8Array(8 + 2 * 8);
    const av = new DataView(aTrunPayload.buffer);
    av.setUint32(0, 2, false);
    av.setInt32(4, 0, false);
    for (let i = 0; i < 2; i++) {
      av.setUint32(8 + i * 8, 1024, false);
      av.setUint32(12 + i * 8, 4, false);
    }
    const aTrun = makeFullBox('trun', 0, 0x000301, aTrunPayload);
    const aTraf = buildBox('traf', [aTfhd, aTfdtBox, aTrun]);

    const moof = buildBox('moof', [mfhd, vTraf, aTraf]);
    const mdat = buildBox('mdat', [new Uint8Array(vFlagsList.length * 4 + 8)]);
    return concatBytes([moof, mdat]);
  };

  const muxer = createFmp4Muxer({ hasAudio: false });
  muxer.setVideoInit(dualInit);
  const out = [];
  // Frag 1: keyframe at sample #1 (t=0)
  out.push(...muxer.pushVideoSegment(buildMuxedFrag({ vTfdt: 90000n, aTfdt: 48000n, vFlagsList: [0x02000000, 0x01010000, 0x01010000], seq: 1 })));
  // Frag 2: no keyframes
  out.push(...muxer.pushVideoSegment(buildMuxedFrag({ vTfdt: 99000n, aTfdt: 50048n, vFlagsList: [0x01010000, 0x01010000, 0x01010000], seq: 2 })));
  // Frag 3: mid-moof keyframe at sample #5 (index 4 -> +12000 ticks from frag start)
  out.push(...muxer.pushVideoSegment(buildMuxedFrag({
    vTfdt: 108000n,
    aTfdt: 52096n,
    vFlagsList: [0x01010000, 0x01010000, 0x01010000, 0x01010000, 0x02000000, 0x01010000],
    seq: 3,
  })));
  out.push(...muxer.flushPending());

  const combined = concatBytes(out);
  const view = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
  const mfra = findBox(parseBoxes(combined), 'mfra');
  assert.ok(mfra, 'Expected mfra box');
  const tfras = parseBoxes(combined, mfra.payloadStart, mfra.end).filter((b) => b.type === 'tfra');
  assert.equal(tfras.length, 2, 'Expected tfra boxes for both video (track 1) and muxed audio (track 2)');

  const vTfra = tfras[0];
  assert.equal(view.getUint32(vTfra.payloadStart + 4, false), 1);
  assert.equal(view.getUint32(vTfra.payloadStart + 12, false), 2, 'Video tfra should index both sample#1 and mid-moof sample#5 keyframes');
  // Entry #1 (mid-moof keyframe at sample #5 of Frag 3: rebased tfdt = 18000 + 4*3000 = 30000)
  const e1Off = vTfra.payloadStart + 16 + 19;
  assert.equal(view.getBigUint64(e1Off, false), 30000n);
  assert.equal(combined[e1Off + 16], 1, 'Video traf_number should be 1');
  assert.equal(combined[e1Off + 18], 5, 'Mid-moof keyframe sample_number should be 5');

  const aTfra = tfras[1];
  assert.equal(view.getUint32(aTfra.payloadStart + 4, false), 2);
  assert.equal(view.getUint32(aTfra.payloadStart + 12, false), 2, 'Audio tfra should index keyframe-aligned muxed moofs');
  assert.equal(combined[aTfra.payloadStart + 16 + 16], 2, 'Audio traf_number inside muxed moof should be 2');
});

test('createMseMuxer handles mid-stream ABR resolution/profile switch (720x960 High -> 360x480 Main) with multi-entry stsd and exact mfra offsets', { skip: !HAS_FFMPEG }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibaixador-abr-stsd-'));
  try {
    const seg1Path = path.join(dir, 'seg1_720x960.mp4');
    const seg2Path = path.join(dir, 'seg2_360x480.mp4');
    const outPath = path.join(dir, 'combined_abr.mp4');

    execFileSync('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=720x960:rate=30:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
      '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '15', '-bf', '0',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      seg1Path,
    ]);

    execFileSync('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=360x480:rate=30:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=1',
      '-c:v', 'libx264', '-profile:v', 'main', '-coder', '0', '-pix_fmt', 'yuv420p', '-g', '15', '-bf', '0',
      '-c:a', 'aac', '-b:a', '128k',
      '-output_ts_offset', '1',
      '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      seg2Path,
    ]);

    const seg1Bytes = new Uint8Array(fs.readFileSync(seg1Path));
    const seg2Bytes = new Uint8Array(fs.readFileSync(seg2Path));

    const muxer = createMseMuxer({ videoContainer: 'mp4', audioContainer: '', hasAudio: false });
    const chunks = [];
    chunks.push(...feedInChunks(seg1Bytes, 16384, (c) => muxer.pushVideo(c)));
    chunks.push(...feedInChunks(seg2Bytes, 16384, (c) => muxer.pushVideo(c)));
    chunks.push(...muxer.flush());

    assert.ok(chunks.length >= 3, 'Expected init + fragments + mfra');
    const initialHeaderLen = chunks[0].byteLength;
    const updatedInit = muxer.getUpdatedInitSegment();
    assert.ok(updatedInit, 'Expected getUpdatedInitSegment() to return updated multi-entry stsd header');
    assert.equal(updatedInit.byteLength, initialHeaderLen, 'Updated header byteLength must match initial reserved header');

    chunks[0] = updatedInit;
    const combined = concatBytes(chunks);
    fs.writeFileSync(outPath, combined);

    // 1. Verify stsd has 2 entries: 720x960 and 360x480
    const topBoxes = parseBoxes(combined);
    const moov = findBox(topBoxes, 'moov');
    assert.ok(moov, 'Expected moov box');
    const view = new DataView(combined.buffer, combined.byteOffset, combined.byteLength);
    const traks = parseBoxes(combined, moov.payloadStart, moov.end).filter((b) => b.type === 'trak');
    const mdia = findBox(parseBoxes(combined, traks[0].payloadStart, traks[0].end), 'mdia');
    const minf = findBox(parseBoxes(combined, mdia.payloadStart, mdia.end), 'minf');
    const stbl = findBox(parseBoxes(combined, minf.payloadStart, minf.end), 'stbl');
    const stsd = findBox(parseBoxes(combined, stbl.payloadStart, stbl.end), 'stsd');
    assert.ok(stsd, 'Expected stsd box');
    assert.equal(view.getUint32(stsd.payloadStart + 4, false), 2, 'Expected stsd entry_count === 2');
    const stsdEntries = parseBoxes(combined, stsd.payloadStart + 8, stsd.end);
    assert.equal(stsdEntries.length, 2);
    assert.equal(view.getUint16(stsdEntries[0].payloadStart + 24, false), 720);
    assert.equal(view.getUint16(stsdEntries[0].payloadStart + 26, false), 960);
    assert.equal(view.getUint16(stsdEntries[1].payloadStart + 24, false), 360);
    assert.equal(view.getUint16(stsdEntries[1].payloadStart + 26, false), 480);

    // 2. Verify switched moofs carry tfhd.sample_description_index === 2
    const moofs = topBoxes.filter((b) => b.type === 'moof');
    assert.ok(moofs.length >= 4, 'Expected at least 4 moofs across 2 segments');
    const sdiValues = moofs.map((m) => {
      const traf = findBox(parseBoxes(combined, m.payloadStart, m.end), 'traf');
      const tfhd = findBox(parseBoxes(combined, traf.payloadStart, traf.end), 'tfhd');
      const flags =
        (combined[tfhd.payloadStart + 1] << 16) |
        (combined[tfhd.payloadStart + 2] << 8) |
        combined[tfhd.payloadStart + 3];
      if ((flags & 0x000002) === 0) return 1;
      const off = tfhd.payloadStart + 8 + ((flags & 0x000001) !== 0 ? 8 : 0);
      return view.getUint32(off, false);
    });
    assert.equal(sdiValues[0], 1, 'First moof should use stsd entry #1 (720x960)');
    assert.ok(sdiValues.includes(2), `Expected switched moofs to reference stsd entry #2, got ${JSON.stringify(sdiValues)}`);

    // 3. Verify mfra tfra offsets still land strictly on 'moof' boxes
    const mfra = findBox(topBoxes, 'mfra');
    assert.ok(mfra, 'Expected mfra box');
    const tfras = parseBoxes(combined, mfra.payloadStart, mfra.end).filter((b) => b.type === 'tfra');
    assert.ok(tfras.length >= 1);
    const vTfra = tfras[0];
    const entryCount = view.getUint32(vTfra.payloadStart + 12, false);
    assert.ok(entryCount >= 2);
    for (let i = 0; i < entryCount; i++) {
      const eOff = vTfra.payloadStart + 16 + i * 19;
      const moofOff = Number(view.getBigUint64(eOff + 8, false));
      const boxType = String.fromCharCode(
        combined[moofOff + 4],
        combined[moofOff + 5],
        combined[moofOff + 6],
        combined[moofOff + 7]
      );
      assert.equal(boxType, 'moof', `mfra entry #${i} offset ${moofOff} must land on moof, got ${boxType}`);
    }

    // 4. Verify full FFmpeg decode succeeds cleanly
    const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', outPath, '-f', 'null', '-'], { encoding: 'utf8' });
    assert.equal(dec.status, 0, `FFmpeg decode failed: ${dec.stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createAudioOnlyFmp4Muxer extracts audio cleanly from multi-traf fMP4 with base-data-offset & defaultSampleSize', () => {
  const makeFullBox = (type, ver, flags, payload) => {
    const hdr = new Uint8Array(4);
    hdr[0] = ver;
    hdr[1] = (flags >>> 16) & 0xff;
    hdr[2] = (flags >>> 8) & 0xff;
    hdr[3] = flags & 0xff;
    return buildBox(type, [hdr, payload]);
  };
  const u32 = (n) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, false);
    return b;
  };
  const u64 = (n) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
    return b;
  };
  const buildTrak = (trackId, handler, timescale) => {
    const tkhd = new Uint8Array(84);
    new DataView(tkhd.buffer).setUint32(12, trackId, false);
    const mdhd = new Uint8Array(24);
    new DataView(mdhd.buffer).setUint32(12, timescale, false);
    const hdlr = new Uint8Array(24);
    for (let i = 0; i < 4; i++) hdlr[8 + i] = handler.charCodeAt(i);
    return buildBox('trak', [
      buildBox('tkhd', [tkhd]),
      buildBox('mdia', [buildBox('mdhd', [mdhd]), buildBox('hdlr', [hdlr])]),
    ]);
  };
  const buildTrex = (trackId, defSize = 0) => {
    const p = new Uint8Array(24);
    const v = new DataView(p.buffer);
    v.setUint32(4, trackId, false);
    v.setUint32(8, 1, false);
    v.setUint32(12, 1024, false);
    v.setUint32(16, defSize, false);
    return buildBox('trex', [p]);
  };

  // Init with video (track 1) + audio (track 2, defaultSampleSize=12 in trex)
  const mvhd = new Uint8Array(100);
  new DataView(mvhd.buffer).setUint32(12, 48000, false);
  const combinedInit = concatBytes([
    buildBox('ftyp', [new Uint8Array(16)]),
    buildBox('moov', [
      buildBox('mvhd', [mvhd]),
      buildTrak(1, 'vide', 90000),
      buildTrak(2, 'soun', 48000),
      buildBox('mvex', [buildTrex(1, 16), buildTrex(2, 12)]),
    ]),
  ]);

  // Multi-traf fragment:
  // - traf 1 (video): 1 sample of 16 bytes (0x11)
  // - traf 2 (audio): tfhd with base-data-offset (0x000001) + default-sample-duration (0x000008), NO per-sample size in trun (relies on trex defaultSampleSize=12), NO trun data_offset (implicit cursor after traf 1!)
  const mfhd = makeFullBox('mfhd', 0, 0, u32(1));
  const vTfhd = makeFullBox('tfhd', 0, 0x020000, u32(1));
  const vTfdt = makeFullBox('tfdt', 1, 0, u64(0n));
  const vTrunPayload = new Uint8Array(12);
  new DataView(vTrunPayload.buffer).setUint32(0, 1, false);
  new DataView(vTrunPayload.buffer).setUint32(8, 16, false);
  const vTrun = makeFullBox('trun', 0, 0x000300, vTrunPayload); // dur+size, no data_offset

  const aTfhdPayload = new Uint8Array(16); // trackId(4) + base_data_offset(8) + default_sample_duration(4)
  const aTfhdView = new DataView(aTfhdPayload.buffer);
  aTfhdView.setUint32(0, 2, false);
  aTfhdView.setBigUint64(4, 123456n, false);
  aTfhdView.setUint32(12, 1024, false);
  const aTfhd = makeFullBox('tfhd', 0, 0x000009, aTfhdPayload); // 0x01 | 0x08
  const aTfdt = makeFullBox('tfdt', 1, 0, u64(48000n));
  const aTrun = makeFullBox('trun', 0, 0x000000, u32(2)); // 2 samples * 12 bytes = 24 bytes

  const moof = buildBox('moof', [mfhd, buildBox('traf', [vTfhd, vTfdt, vTrun]), buildBox('traf', [aTfhd, aTfdt, aTrun])]);
  const mdatBody = new Uint8Array(16 + 24);
  mdatBody.fill(0x11, 0, 16);
  mdatBody.fill(0x7a, 16, 40);
  const seg = concatBytes([moof, buildBox('mdat', [mdatBody])]);

  const audioMux = createAudioOnlyFmp4Muxer();
  assert.equal(audioMux.setAudioInit(combinedInit), true);
  const out = [...audioMux.pushAudioSegment(seg), ...audioMux.flushPending()];
  const finalM4a = concatBytes(out);
  const boxes = parseBoxes(finalM4a);
  const ftyp = findBox(boxes, 'ftyp');
  assert.ok(ftyp, 'Expected M4A ftyp box');
  assert.equal(String.fromCharCode(...finalM4a.subarray(ftyp.payloadStart, ftyp.payloadStart + 4)), 'M4A ');

  const outMoof = findBox(boxes, 'moof');
  const outMdat = findBox(boxes, 'mdat');
  assert.ok(outMoof && outMdat, 'Expected output moof and mdat');
  assert.equal(outMdat.end - outMdat.payloadStart, 24, 'Expected exact 24 audio bytes');
  assert.equal(finalM4a[outMdat.payloadStart], 0x7a);
  assert.equal(finalM4a[outMdat.end - 1], 0x7a);

  const outTraf = findBox(parseBoxes(finalM4a, outMoof.payloadStart, outMoof.end), 'traf');
  const outTfhd = findBox(parseBoxes(finalM4a, outTraf.payloadStart, outTraf.end), 'tfhd');
  const outTfFlags =
    (finalM4a[outTfhd.payloadStart + 1] << 16) |
    (finalM4a[outTfhd.payloadStart + 2] << 8) |
    finalM4a[outTfhd.payloadStart + 3];
  assert.equal(outTfFlags & 0x000001, 0, 'base-data-offset flag must be stripped cleanly');
  assert.notEqual(outTfFlags & 0x020000, 0, 'default-base-is-moof must be set');
  assert.equal(outTfhd.end - outTfhd.payloadStart, 12, 'Rebuilt tfhd must be 12 bytes (flags+trackId+defaultDur), no leftover 8-byte base_data_offset');
  const outTrun = findBox(parseBoxes(finalM4a, outTraf.payloadStart, outTraf.end), 'trun');
  const outTrunFlags =
    (finalM4a[outTrun.payloadStart + 1] << 16) |
    (finalM4a[outTrun.payloadStart + 2] << 8) |
    finalM4a[outTrun.payloadStart + 3];
  assert.notEqual(outTrunFlags & 0x000001, 0, 'Rebuilt trun must include data_offset flag');
  const dataOff = new DataView(finalM4a.buffer, finalM4a.byteOffset, finalM4a.byteLength).getInt32(outTrun.payloadStart + 8, false);
  assert.equal(dataOff, outMoof.size + 8, 'trun data_offset must point to mdat payload');
});

test('Phase 3: extractFragments handles intervening prft box between moof and mdat and adjusts trun data_offset', () => {
  const makeFullBox = (type, ver, flags, payload) => {
    const hdr = new Uint8Array(4);
    hdr[0] = ver;
    hdr[1] = (flags >>> 16) & 0xff;
    hdr[2] = (flags >>> 8) & 0xff;
    hdr[3] = flags & 0xff;
    return buildBox(type, [hdr, payload]);
  };
  const u32 = (n) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, false);
    return b;
  };

  const prft = buildBox('prft', [new Uint8Array(24)]); // 32 bytes intervening box
  const mfhd = makeFullBox('mfhd', 0, 0, u32(1));
  const tfhd = makeFullBox('tfhd', 0, 0x020000, u32(1));
  const tfdt = makeFullBox('tfdt', 0, 0, u32(0));
  const trunPayload = new Uint8Array(12);
  const tv = new DataView(trunPayload.buffer);
  tv.setUint32(0, 1, false);
  tv.setUint32(8, 16, false);
  const dummyMoof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, makeFullBox('trun', 0, 0x000201, trunPayload)])]);
  // Original data_offset spans moof + prft + mdat header (8)
  tv.setInt32(4, dummyMoof.byteLength + prft.byteLength + 8, false);
  const moof = buildBox('moof', [mfhd, buildBox('traf', [tfhd, tfdt, makeFullBox('trun', 0, 0x000201, trunPayload)])]);
  const mdat = buildBox('mdat', [new Uint8Array(16).fill(0x5c)]);

  const frags = extractFragments(concatBytes([moof, prft, mdat]));
  assert.equal(frags.length, 1);
  const [mBox] = parseBoxes(frags[0].moof);
  const traf = findBox(parseBoxes(frags[0].moof, mBox.payloadStart, mBox.end), 'traf');
  const trun = findBox(parseBoxes(frags[0].moof, traf.payloadStart, traf.end), 'trun');
  const adjustedOff = new DataView(frags[0].moof.buffer, frags[0].moof.byteOffset, frags[0].moof.byteLength).getInt32(trun.payloadStart + 8, false);
  assert.equal(adjustedOff, moof.byteLength + 8);
});

test('Phase 3: WebM EBML lacing parses 0xFF (+64 byte delta) without failing as unknown VINT', async () => {
  const { createWebmTrackTransmuxer } = await import('../shared/webm-to-fmp4.js');
  // Minimal EBML + Segment + Info + Tracks (A_OPUS track #1) + Cluster + SimpleBlock with EBML lacing (3 frames: 10, 74 (+64 via 0xFF), 12)
  const vintLen = (n) => {
    if (n < 127) return new Uint8Array([0x80 | n]);
    return new Uint8Array([0x40 | (n >> 8), n & 0xff]);
  };
  const el = (idBytes, body) => concatBytes([new Uint8Array(idBytes), vintLen(body.byteLength), body]);

  const ebml = el([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(0));
  const info = el([0x15, 0x49, 0xa9, 0x66], el([0x2a, 0xd7, 0xb1], new Uint8Array([0x0f, 0x42, 0x40]))); // 1,000,000 ns
  const codecId = new TextEncoder().encode('A_OPUS');
  const trackEntry = el([0xae], concatBytes([
    el([0xd7], new Uint8Array([1])), // TrackNumber = 1
    el([0x83], new Uint8Array([2])), // TrackType = audio
    el([0x86], codecId),
  ]));
  const tracks = el([0x16, 0x54, 0xae, 0x6b], trackEntry);

  // SimpleBlock: track=1 (0x81), relTs=0 (0x00 0x00), flags=0x86 (keyframe + lacing=3 EBML),
  // frameCount-1 = 2 (3 frames), frame0 size = 10 (0x8A), delta1 = +64 (0xFF -> 127 - 63 = +64 -> frame1 size = 74), frame2 = 12 bytes
  const f0 = new Uint8Array(10).fill(0x11);
  const f1 = new Uint8Array(74).fill(0x22);
  const f2 = new Uint8Array(12).fill(0x33);
  const sbBody = concatBytes([
    new Uint8Array([0x81, 0x00, 0x00, 0x86, 0x02, 0x8a, 0xff]),
    f0,
    f1,
    f2,
  ]);
  const cluster = el([0x1f, 0x43, 0xb6, 0x75], concatBytes([
    el([0xe7], new Uint8Array([0])),
    el([0xa3], sbBody),
  ]));
  const seg = concatBytes([new Uint8Array([0x18, 0x53, 0x80, 0x67, 0xff]), info, tracks, cluster]);

  const tx = createWebmTrackTransmuxer('audio');
  const r1 = tx.push(concatBytes([ebml, seg]));
  const r2 = tx.flush();
  const frags = [...r1.fragments, ...r2.fragments];
  assert.ok(r1.init || r2.init, 'Expected audio init segment');
  assert.equal(frags.length, 1, 'Expected 1 audio fragment containing all 3 laced frames');
  const mdat = findBox(parseBoxes(frags[0]), 'mdat');
  assert.equal(mdat.end - mdat.payloadStart, 10 + 74 + 12);
});
