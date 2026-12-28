import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import {
  parseMasterPlaylist,
  parseMediaPlaylist,
  inspectHlsManifest,
  downloadHlsToBlob,
} from '../shared/hls-downloader.js';
import { createBrowserLiveRecorder } from '../shared/live-recorder.js';
import { createTabFallbackFetch } from '../shared/tab-fetch.js';

function hasBinary(name) {
  const res = spawnSync('which', [name], { stdio: 'ignore' });
  return res.status === 0;
}

function makeResp(body, ok = true, status = 200) {
  const enc = new TextEncoder();
  return {
    ok,
    status,
    text: async () => (typeof body === 'string' ? body : ''),
    arrayBuffer: async () => {
      const u8 = body instanceof Uint8Array ? body : enc.encode(String(body));
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    },
  };
}

test('parseMasterPlaylist extracts separate audio tracks and audioGroup bindings', () => {
  const master = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-hi",NAME="Default",LANGUAGE="pt",AUTOSELECT=YES,DEFAULT=YES,URI="audio_hi/playlist.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud-lo",NAME="Low",LANGUAGE="pt",AUTOSELECT=YES,DEFAULT=NO,URI="audio_lo/playlist.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,AUDIO="aud-lo"
video_360/playlist.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4800000,RESOLUTION=1920x1080,AUDIO="aud-hi"
video_1080/playlist.m3u8`;

  const parsed = parseMasterPlaylist(master, 'https://live.example.com/hls/master.m3u8');
  assert.equal(parsed.hasSeparateAudio, true);
  assert.equal(parsed.streams.length, 2);
  assert.equal(parsed.streams[0].url, 'https://live.example.com/hls/video_1080/playlist.m3u8');
  assert.equal(parsed.streams[0].audioGroup, 'aud-hi');
  assert.equal(parsed.audioTracks.length, 2);
  assert.equal(parsed.audioTracks[0].groupId, 'aud-hi');
  assert.equal(parsed.audioTracks[0].isDefault, true);
  assert.equal(parsed.audioTracks[0].url, 'https://live.example.com/hls/audio_hi/playlist.m3u8');
});

test('parseMediaPlaylist parses init BYTERANGE and explicit/implicit segment BYTERANGE offsets', () => {
  const media = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI="main.mp4",BYTERANGE="718@0"
#EXTINF:6.0,
#EXT-X-BYTERANGE:1000@718
main.mp4
#EXTINF:6.0,
#EXT-X-BYTERANGE:2000
main.mp4
#EXTINF:6.0,
#EXT-X-BYTERANGE:500@4000
main.mp4
#EXT-X-ENDLIST`;

  const parsed = parseMediaPlaylist(media, 'https://cdn.example.com/v1/prog_index.m3u8');
  assert.equal(parsed.initUri, 'https://cdn.example.com/v1/main.mp4');
  assert.equal(parsed.initByteRange, '718@0');
  assert.deepEqual(parsed.segmentByteRanges, ['1000@718', '2000@1718', '500@4000']);
  assert.equal(parsed.hasEndlist, true);
});

function assertValidMfraTrailer(filePath) {
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length >= 24, `Expected file >= 24 bytes for mfro/mfra, got ${buf.length}`);
  const mfroSize = buf.readUInt32BE(buf.length - 16);
  const mfroType = buf.subarray(buf.length - 12, buf.length - 8).toString('ascii');
  const mfraSize = buf.readUInt32BE(buf.length - 4);
  assert.equal(mfroType, 'mfro', `Expected trailing box 'mfro', got '${mfroType}'`);
  assert.equal(mfroSize, 16, `Expected mfro size 16, got ${mfroSize}`);
  assert.ok(mfraSize >= 24 && mfraSize <= buf.length, `Invalid mfra size ${mfraSize}`);
  const mfraStart = buf.length - mfraSize;
  const mfraDeclared = buf.readUInt32BE(mfraStart);
  const mfraType = buf.subarray(mfraStart + 4, mfraStart + 8).toString('ascii');
  assert.equal(mfraType, 'mfra', `Expected box 'mfra' at offset ${mfraStart}, got '${mfraType}'`);
  assert.equal(mfraDeclared, mfraSize, `mfra declared size ${mfraDeclared} != mfro size ${mfraSize}`);
}

test(
  'Pure-JS dual-track fMP4 live recorder aligns shifted A/V starts and writes valid mfra/mfro index',
  { skip: !hasBinary('ffmpeg') || !hasBinary('ffprobe') },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-fmp4-'));
    try {
      const videoDir = path.join(tmpDir, 'video');
      const audioDir = path.join(tmpDir, 'audio');
      fs.mkdirSync(videoDir);
      fs.mkdirSync(audioDir);

      // Generate demuxed H.264 fMP4 HLS starting at PTS +120s (simulating live edge)
      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=6:size=320x180:rate=15',
        '-vf', 'setpts=PTS+120/TB',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15', '-keyint_min', '15', '-sc_threshold', '0',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', 'init_v.mp4',
        '-hls_segment_filename', path.join(videoDir, 'v_%03d.m4s'),
        path.join(videoDir, 'index.m3u8'),
      ]);

      // Generate demuxed AAC fMP4 HLS starting at PTS +120s
      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
        '-af', 'asetpts=PTS+120/TB',
        '-c:a', 'aac', '-b:a', '64k',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', 'init_a.mp4',
        '-hls_segment_filename', path.join(audioDir, 'a_%03d.m4s'),
        path.join(audioDir, 'index.m3u8'),
      ]);

      const vInit = fs.readFileSync(path.join(videoDir, 'init_v.mp4'));
      const aInit = fs.readFileSync(path.join(audioDir, 'init_a.mp4'));
      const vSegs = fs.readdirSync(videoDir).filter((f) => f.endsWith('.m4s')).sort();
      const aSegs = fs.readdirSync(audioDir).filter((f) => f.endsWith('.m4s')).sort();
      assert.ok(vSegs.length >= 5, 'Expected at least 5 video .m4s segments');
      assert.ok(aSegs.length >= 5, 'Expected at least 5 audio .m4s segments');

      const masterPl = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud0",NAME="Original",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180,AUDIO="aud0"
video/index.m3u8`;

      const buildLiveSub = (initName, segList, count) => {
        const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:1', `#EXT-X-MAP:URI="${initName}"`];
        for (const s of segList.slice(0, count)) {
          lines.push('#EXTINF:1.0,', s);
        }
        return lines.join('\n') + '\n';
      };

      let vPolls = 0;
      let recorder;
      const updates = [];
      const mockFetch = async (url) => {
        const u = new URL(url);
        const p = u.pathname;
        if (p.endsWith('/master.m3u8')) return makeResp(masterPl);
        if (p.endsWith('/video/index.m3u8')) {
          vPolls++;
          // Video playlist lags 1 segment behind audio playlist (simulating Chaturbate drift)
          const count = vPolls === 1 ? 4 : Math.min(5, vSegs.length);
          return makeResp(buildLiveSub('init_v.mp4', vSegs, count));
        }
        if (p.endsWith('/audio/index.m3u8')) {
          const count = Math.min(6, aSegs.length);
          return makeResp(buildLiveSub('init_a.mp4', aSegs, count));
        }
        if (p.endsWith('/video/init_v.mp4')) return makeResp(new Uint8Array(vInit));
        if (p.endsWith('/audio/init_a.mp4')) return makeResp(new Uint8Array(aInit));
        if (p.includes('/video/v_')) {
          const f = path.basename(p);
          const buf = fs.readFileSync(path.join(videoDir, f));
          if (f === vSegs[4]) {
            setTimeout(() => recorder.stop(), 20);
          }
          return makeResp(new Uint8Array(buf));
        }
        if (p.includes('/audio/a_')) {
          const f = path.basename(p);
          return makeResp(new Uint8Array(fs.readFileSync(path.join(audioDir, f))));
        }
        return makeResp('', false, 404);
      };

      recorder = createBrowserLiveRecorder({
        hlsUrl: 'https://live.example.com/hls/master.m3u8',
        fetchFn: mockFetch,
        onUpdate: (u) => updates.push(u),
      });

      const res = await recorder.start();
      assert.equal(res.ok, true);
      assert.equal(res.ext, 'mp4');
      assert.equal(res.hasAudioTrack, true);
      assert.ok(res.blob instanceof Blob);
      assert.ok(res.segmentsCount >= 3);
      assert.ok(res.audioSegmentsCount >= 2);
      assert.ok(updates.length >= 2);

      const outFile = path.join(tmpDir, 'recorded_dual.mp4');
      fs.writeFileSync(outFile, Buffer.from(await res.blob.arrayBuffer()));
      assertValidMfraTrailer(outFile);

      const probeJson = execFileSync(
        'ffprobe',
        [
          '-v', 'error',
          '-show_entries', 'format=duration:stream=codec_type,codec_name,start_time',
          '-of', 'json',
          outFile,
        ],
        { encoding: 'utf8' }
      );
      const probe = JSON.parse(probeJson);
      const streams = probe.streams || [];
      const videoStream = streams.find((s) => s.codec_type === 'video');
      const audioStream = streams.find((s) => s.codec_type === 'audio');
      assert.equal(videoStream?.codec_name, 'h264');
      assert.equal(audioStream?.codec_name, 'aac');

      const duration = Number(probe.format?.duration || 0);
      assert.ok(duration >= 1.5, `Expected duration >= 1.5s, got ${duration}`);

      const vStart = Number(videoStream?.start_time || 0);
      const aStart = Number(audioStream?.start_time || 0);
      assert.ok(vStart < 1.5, `Expected video start_time rebased near 0, got ${vStart}`);
      assert.ok(aStart < 1.5, `Expected audio start_time rebased near 0, got ${aStart}`);
      assert.ok(
        Math.abs(vStart - aStart) < 0.35,
        `Expected tight A/V start alignment (<0.35s), got video=${vStart}, audio=${aStart}`
      );

      // Verify clean decode with zero errors/warnings
      const decodeRes = spawnSync('ffmpeg', ['-v', 'error', '-i', outFile, '-f', 'null', '-'], {
        encoding: 'utf8',
      });
      assert.equal(decodeRes.status, 0, `ffmpeg decode failed: ${decodeRes.stderr}`);
      assert.equal((decodeRes.stderr || '').trim(), '', `Expected empty ffmpeg stderr, got: ${decodeRes.stderr}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'Pure-JS fMP4 live recorder supports single-track video and falls back cleanly when audio fails',
  { skip: !hasBinary('ffmpeg') || !hasBinary('ffprobe') },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-fmp4-single-'));
    try {
      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x90:rate=15',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15', '-keyint_min', '15',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', 'init.mp4',
        '-hls_segment_filename', path.join(tmpDir, 's_%03d.m4s'),
        path.join(tmpDir, 'index.m3u8'),
      ]);
      const initBuf = fs.readFileSync(path.join(tmpDir, 'init.mp4'));
      const segs = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.m4s')).sort();
      const vodPl = [
        '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:1', '#EXT-X-MAP:URI="init.mp4"',
        ...segs.flatMap((s) => ['#EXTINF:1.0,', s]),
        '#EXT-X-ENDLIST',
      ].join('\n');

      // Single-track VOD
      const singleRec = createBrowserLiveRecorder({
        hlsUrl: 'https://single.example.com/index.m3u8',
        fetchFn: async (url) => {
          if (url.endsWith('index.m3u8')) return makeResp(vodPl);
          if (url.endsWith('init.mp4')) return makeResp(new Uint8Array(initBuf));
          const f = path.basename(new URL(url).pathname);
          return makeResp(new Uint8Array(fs.readFileSync(path.join(tmpDir, f))));
        },
      });
      const singleRes = await singleRec.start();
      assert.equal(singleRes.ok, true);
      assert.equal(singleRes.hasAudioTrack, false);
      assert.ok(singleRes.blob.size > 1000);

      // Master advertising audio playlist that returns 404 -> falls back to video-only on stop/end
      const fallbackMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud0",NAME="Audio",DEFAULT=YES,URI="broken_audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=500000,AUDIO="aud0"
index.m3u8`;
      const fbRec = createBrowserLiveRecorder({
        hlsUrl: 'https://fb.example.com/master.m3u8',
        fetchFn: async (url) => {
          if (url.endsWith('master.m3u8')) return makeResp(fallbackMaster);
          if (url.endsWith('broken_audio.m3u8')) return makeResp('', false, 404);
          if (url.endsWith('index.m3u8')) return makeResp(vodPl);
          if (url.endsWith('init.mp4')) return makeResp(new Uint8Array(initBuf));
          const f = path.basename(new URL(url).pathname);
          return makeResp(new Uint8Array(fs.readFileSync(path.join(tmpDir, f))));
        },
      });
      const fbRes = await fbRec.start();
      assert.equal(fbRes.ok, true);
      assert.equal(fbRes.hasAudioTrack, false);
      assert.ok(fbRes.blob.size > 1000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'Pure-JS TS->fMP4 transmuxer records YouTube-style demuxed MPEG-TS video + MPEG-TS audio (PTS +3735s) as valid MP4',
  { skip: !hasBinary('ffmpeg') || !hasBinary('ffprobe') },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-ts-demux-'));
    try {
      const videoDir = path.join(tmpDir, 'video');
      const audioDir = path.join(tmpDir, 'audio');
      fs.mkdirSync(videoDir);
      fs.mkdirSync(audioDir);

      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x180:rate=30',
        '-pix_fmt', 'yuv420p',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'main', '-g', '30', '-keyint_min', '30', '-sc_threshold', '0',
        '-output_ts_offset', '3735',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(videoDir, 'v_%03d.ts'),
        path.join(videoDir, 'index.m3u8'),
      ]);

      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4:sample_rate=48000',
        '-ac', '2', '-c:a', 'aac', '-b:a', '128k',
        '-output_ts_offset', '3735',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(audioDir, 'a_%03d.ts'),
        path.join(audioDir, 'index.m3u8'),
      ]);

      const vPl = fs.readFileSync(path.join(videoDir, 'index.m3u8'), 'utf8');
      const aPl = fs.readFileSync(path.join(audioDir, 'index.m3u8'), 'utf8');
      const masterPl = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="yt-aud",NAME="Default",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=320x180,AUDIO="yt-aud"
video/index.m3u8`;

      const rec = createBrowserLiveRecorder({
        hlsUrl: 'https://manifest.googlevideo.com/api/manifest/hls_variant/example/index.m3u8',
        fetchFn: async (url) => {
          const p = new URL(url).pathname;
          if (p.endsWith('/video/index.m3u8')) return makeResp(vPl);
          if (p.endsWith('/audio/index.m3u8')) return makeResp(aPl);
          if (p.endsWith('/hls_variant/example/index.m3u8')) return makeResp(masterPl);
          if (p.includes('/video/')) {
            return makeResp(new Uint8Array(fs.readFileSync(path.join(videoDir, path.basename(p)))));
          }
          if (p.includes('/audio/')) {
            return makeResp(new Uint8Array(fs.readFileSync(path.join(audioDir, path.basename(p)))));
          }
          return makeResp('', false, 404);
        },
      });

      const res = await rec.start();
      assert.equal(res.ok, true);
      assert.equal(res.ext, 'mp4');
      assert.equal(res.hasAudioTrack, true);

      const outFile = path.join(tmpDir, 'yt_demux.mp4');
      fs.writeFileSync(outFile, Buffer.from(await res.blob.arrayBuffer()));
      assertValidMfraTrailer(outFile);

      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,start_time', '-of', 'json', outFile],
          { encoding: 'utf8' }
        )
      );
      const videoStream = (probe.streams || []).find((s) => s.codec_type === 'video');
      const audioStream = (probe.streams || []).find((s) => s.codec_type === 'audio');
      assert.equal(videoStream?.codec_name, 'h264');
      assert.equal(audioStream?.codec_name, 'aac');
      assert.ok(Number(videoStream?.start_time || 0) < 0.5, `video start_time=${videoStream?.start_time}`);
      assert.ok(Number(audioStream?.start_time || 0) < 0.5, `audio start_time=${audioStream?.start_time}`);
      assert.ok(Number(probe.format?.duration || 0) >= 3.0, `duration=${probe.format?.duration}`);

      const decodeRes = spawnSync('ffmpeg', ['-v', 'error', '-i', outFile, '-f', 'null', '-'], { encoding: 'utf8' });
      assert.equal(decodeRes.status, 0, `ffmpeg decode failed: ${decodeRes.stderr}`);
      assert.equal((decodeRes.stderr || '').trim(), '', `Expected empty stderr, got: ${decodeRes.stderr}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'Pure-JS TS->fMP4 transmuxer records muxed MPEG-TS (H.264 + AAC) as valid MP4',
  { skip: !hasBinary('ffmpeg') || !hasBinary('ffprobe') },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-ts-muxed-'));
    try {
      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=48000',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-keyint_min', '30',
        '-ac', '2', '-c:a', 'aac', '-b:a', '96k',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(tmpDir, 'm_%03d.ts'),
        path.join(tmpDir, 'index.m3u8'),
      ]);

      const pl = fs.readFileSync(path.join(tmpDir, 'index.m3u8'), 'utf8');
      const rec = createBrowserLiveRecorder({
        hlsUrl: 'https://muxed.example.com/index.m3u8',
        fetchFn: async (url) => {
          const p = new URL(url).pathname;
          if (p.endsWith('/index.m3u8')) return makeResp(pl);
          return makeResp(new Uint8Array(fs.readFileSync(path.join(tmpDir, path.basename(p)))));
        },
      });

      const res = await rec.start();
      assert.equal(res.ok, true);
      assert.equal(res.ext, 'mp4');
      assert.equal(res.hasAudioTrack, true);

      const outFile = path.join(tmpDir, 'muxed.mp4');
      fs.writeFileSync(outFile, Buffer.from(await res.blob.arrayBuffer()));
      assertValidMfraTrailer(outFile);

      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', outFile],
          { encoding: 'utf8' }
        )
      );
      assert.equal((probe.streams || []).find((s) => s.codec_type === 'video')?.codec_name, 'h264');
      assert.equal((probe.streams || []).find((s) => s.codec_type === 'audio')?.codec_name, 'aac');

      const decodeRes = spawnSync('ffmpeg', ['-v', 'error', '-i', outFile, '-f', 'null', '-'], { encoding: 'utf8' });
      assert.equal(decodeRes.status, 0, `ffmpeg decode failed: ${decodeRes.stderr}`);
      assert.equal((decodeRes.stderr || '').trim(), '', `Expected empty stderr, got: ${decodeRes.stderr}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'Pure-JS TS->fMP4 transmuxer records demuxed MPEG-TS video + raw ADTS AAC audio as valid MP4',
  { skip: !hasBinary('ffmpeg') || !hasBinary('ffprobe') },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-ts-adts-'));
    try {
      const videoDir = path.join(tmpDir, 'video');
      const audioDir = path.join(tmpDir, 'audio');
      fs.mkdirSync(videoDir);
      fs.mkdirSync(audioDir);

      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=30',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-keyint_min', '30',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(videoDir, 'v_%03d.ts'),
        path.join(videoDir, 'index.m3u8'),
      ]);

      // Generate standalone ADTS .aac segments
      for (let i = 0; i < 3; i++) {
        execFileSync('ffmpeg', [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=48000',
          '-ac', '2', '-c:a', 'aac', '-b:a', '96k', '-f', 'adts',
          path.join(audioDir, `a_00${i}.aac`),
        ]);
      }
      const vPl = fs.readFileSync(path.join(videoDir, 'index.m3u8'), 'utf8');
      const aPl = [
        '#EXTM3U',
        '#EXT-X-TARGETDURATION:1',
        '#EXTINF:1.0,', 'a_000.aac',
        '#EXTINF:1.0,', 'a_001.aac',
        '#EXTINF:1.0,', 'a_002.aac',
        '#EXT-X-ENDLIST',
      ].join('\n');
      const masterPl = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="adts-aud",NAME="Default",DEFAULT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=320x180,AUDIO="adts-aud"
video/index.m3u8`;

      const rec = createBrowserLiveRecorder({
        hlsUrl: 'https://adts.example.com/master.m3u8',
        fetchFn: async (url) => {
          const p = new URL(url).pathname;
          if (p.endsWith('/master.m3u8')) return makeResp(masterPl);
          if (p.includes('/video/index.m3u8')) return makeResp(vPl);
          if (p.includes('/audio/index.m3u8')) return makeResp(aPl);
          if (p.includes('/video/')) {
            return makeResp(new Uint8Array(fs.readFileSync(path.join(videoDir, path.basename(p)))));
          }
          if (p.includes('/audio/')) {
            return makeResp(new Uint8Array(fs.readFileSync(path.join(audioDir, path.basename(p)))));
          }
          return makeResp('', false, 404);
        },
      });

      const res = await rec.start();
      assert.equal(res.ok, true);
      assert.equal(res.ext, 'mp4');
      assert.equal(res.hasAudioTrack, true);

      const outFile = path.join(tmpDir, 'ts_adts.mp4');
      fs.writeFileSync(outFile, Buffer.from(await res.blob.arrayBuffer()));
      assertValidMfraTrailer(outFile);

      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', outFile],
          { encoding: 'utf8' }
        )
      );
      assert.equal((probe.streams || []).find((s) => s.codec_type === 'video')?.codec_name, 'h264');
      assert.equal((probe.streams || []).find((s) => s.codec_type === 'audio')?.codec_name, 'aac');

      const decodeRes = spawnSync('ffmpeg', ['-v', 'error', '-i', outFile, '-f', 'null', '-'], { encoding: 'utf8' });
      assert.equal(decodeRes.status, 0, `ffmpeg decode failed: ${decodeRes.stderr}`);
      assert.equal((decodeRes.stderr || '').trim(), '', `Expected empty stderr, got: ${decodeRes.stderr}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test('inspectHlsManifest classifies neutral live vs VOD playlists, cross-CDN prefixes, and obfuscated manifests on any domain', () => {
  // 1. Neutral live URL (no "live" keyword in URL, no #EXT-X-ENDLIST) with cross-CDN segments
  const livePl = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MAP:URI="https://cdn-edge-99.randomhost.net/chunks/room42/init.mp4"',
    '#EXTINF:2.0,',
    'https://cdn-edge-99.randomhost.net/chunks/room42/seg_001.m4s',
    '#EXTINF:2.0,',
    'https://cdn-edge-99.randomhost.net/chunks/room42/seg_002.m4s',
  ].join('\n');
  const liveInfo = inspectHlsManifest(livePl, 'https://university.edu/aula/stream.m3u8');
  assert.equal(liveInfo.isHls, true);
  assert.equal(liveInfo.isMaster, false);
  assert.equal(liveInfo.isLive, true);
  assert.equal(liveInfo.isVod, false);
  assert.equal(liveInfo.isObfuscatedOrEncrypted, false);
  assert.equal(liveInfo.durationMs, 0);
  assert.ok(liveInfo.segmentHosts.includes('cdn-edge-99.randomhost.net'));
  assert.ok(liveInfo.segmentPrefixes.includes('https://cdn-edge-99.randomhost.net/chunks/room42/'));

  // 2. VOD playlist (#EXT-X-ENDLIST) calculates exact total durationMs
  const vodPl = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXTINF:4.0,',
    'part0.ts',
    '#EXTINF:3.5,',
    'part1.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');
  const vodInfo = inspectHlsManifest(vodPl, 'https://courses.example.org/mod1/index.m3u8');
  assert.equal(vodInfo.isHls, true);
  assert.equal(vodInfo.isVod, true);
  assert.equal(vodInfo.isLive, false);
  assert.equal(vodInfo.durationMs, 7500);
  assert.equal(vodInfo.isObfuscatedOrEncrypted, false);

  // 3. Obfuscated / encrypted / repeated decoy playlists on arbitrary unknown domains
  const encPl = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.unknown.tld/k"',
    '#EXTINF:2.0,',
    's1.ts',
  ].join('\n');
  assert.equal(inspectHlsManifest(encPl, 'https://unknown.tld/p.m3u8').isObfuscatedOrEncrypted, true);

  const decoyPl = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0,',
    'https://cdn.unknown.tld/media.mp4',
    '#EXTINF:2.0,',
    'https://cdn.unknown.tld/media.mp4',
  ].join('\n');
  assert.equal(inspectHlsManifest(decoyPl, 'https://unknown.tld/live.m3u8').isObfuscatedOrEncrypted, true);

  const mouflonMaster = [
    '#EXTM3U',
    '#EXT-X-MOUFLON:PSCH:v2:abc123',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000',
    'sub.m3u8',
  ].join('\n');
  const mInfo = inspectHlsManifest(mouflonMaster, 'https://any-new-cam.example/master.m3u8');
  assert.equal(mInfo.isMaster, true);
  assert.equal(mInfo.isObfuscatedOrEncrypted, true);
});

test(
  'downloadHlsToBlob merges separate fMP4 video + #EXT-X-MEDIA:TYPE=AUDIO into valid MP4',
  { skip: !hasBinary('ffmpeg') || !hasBinary('ffprobe') },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-vod-fmp4-'));
    try {
      const videoDir = path.join(tmpDir, 'video');
      const audioDir = path.join(tmpDir, 'audio');
      fs.mkdirSync(videoDir);
      fs.mkdirSync(audioDir);

      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=30',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-keyint_min', '30',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', 'v_init.mp4',
        '-hls_segment_filename', path.join(videoDir, 'v_%03d.m4s'),
        path.join(videoDir, 'index.m3u8'),
      ]);

      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=523:duration=3:sample_rate=48000',
        '-ac', '2', '-c:a', 'aac', '-b:a', '96k',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', 'a_init.mp4',
        '-hls_segment_filename', path.join(audioDir, 'a_%03d.m4s'),
        path.join(audioDir, 'index.m3u8'),
      ]);

      const vPl = fs.readFileSync(path.join(videoDir, 'index.m3u8'), 'utf8');
      const aPl = fs.readFileSync(path.join(audioDir, 'index.m3u8'), 'utf8');
      const masterPl = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud0",NAME="Original",DEFAULT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=320x180,AUDIO="aud0"
video/index.m3u8`;

      const res = await downloadHlsToBlob('https://vod.example.com/hls/master.m3u8', {
        fetchFn: async (url) => {
          const p = new URL(url).pathname;
          if (p.endsWith('/master.m3u8')) return makeResp(masterPl);
          if (p.endsWith('/video/index.m3u8')) return makeResp(vPl);
          if (p.endsWith('/audio/index.m3u8')) return makeResp(aPl);
          if (p.includes('/video/')) {
            return makeResp(new Uint8Array(fs.readFileSync(path.join(videoDir, path.basename(p)))));
          }
          if (p.includes('/audio/')) {
            return makeResp(new Uint8Array(fs.readFileSync(path.join(audioDir, path.basename(p)))));
          }
          return makeResp('', false, 404);
        },
      });

      assert.equal(res.ext, 'mp4');
      assert.equal(res.mimeType, 'video/mp4');
      assert.equal(res.hasSeparateAudio, true);
      assert.equal(res.hasAudioTrack, true);

      const outFile = path.join(tmpDir, 'vod_fmp4_muxed.mp4');
      fs.writeFileSync(outFile, Buffer.from(await res.blob.arrayBuffer()));
      assertValidMfraTrailer(outFile);

      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', outFile],
          { encoding: 'utf8' }
        )
      );
      assert.equal((probe.streams || []).find((s) => s.codec_type === 'video')?.codec_name, 'h264');
      assert.equal((probe.streams || []).find((s) => s.codec_type === 'audio')?.codec_name, 'aac');

      const decodeRes = spawnSync('ffmpeg', ['-v', 'error', '-i', outFile, '-f', 'null', '-'], { encoding: 'utf8' });
      assert.equal(decodeRes.status, 0, `ffmpeg decode failed: ${decodeRes.stderr}`);
      assert.equal((decodeRes.stderr || '').trim(), '', `Expected empty stderr, got: ${decodeRes.stderr}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'downloadHlsToBlob transmuxes MPEG-TS VOD to MP4 and recovers from HTTP 403 via createTabFallbackFetch',
  { skip: !hasBinary('ffmpeg') || !hasBinary('ffprobe') },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-vod-ts-'));
    try {
      execFileSync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3:sample_rate=48000',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-keyint_min', '30',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0',
        '-hls_segment_filename', path.join(tmpDir, 'seg_%03d.ts'),
        path.join(tmpDir, 'index.m3u8'),
      ]);

      const pl = fs.readFileSync(path.join(tmpDir, 'index.m3u8'), 'utf8');
      let tabFallbackCalls = 0;

      const wrappedFetch = createTabFallbackFetch({
        fetchDirect: async () => makeResp('', false, 403),
        sendTabFetch: async ({ url, responseType }) => {
          tabFallbackCalls++;
          const p = new URL(url).pathname;
          if (p.endsWith('/index.m3u8')) {
            return { ok: true, status: 200, url, text: pl };
          }
          const fp = path.join(tmpDir, path.basename(p));
          if (fs.existsSync(fp)) {
            const buf = fs.readFileSync(fp);
            return {
              ok: true,
              status: 200,
              url,
              base64: responseType === 'arraybuffer' ? buf.toString('base64') : undefined,
              text: responseType === 'text' ? buf.toString('utf8') : undefined,
            };
          }
          return { ok: false, status: 404, url, error: 'Not Found' };
        },
      });

      const res = await downloadHlsToBlob('https://protected-vod.example.com/hls/index.m3u8', {
        fetchFn: wrappedFetch,
      });

      assert.ok(tabFallbackCalls >= 4, 'Expected HTTP 403 direct fetch to recover via tab fetch proxy');
      assert.equal(res.ext, 'mp4');
      assert.equal(res.mimeType, 'video/mp4');
      assert.equal(res.hasAudioTrack, true);

      const outFile = path.join(tmpDir, 'vod_ts_transmuxed.mp4');
      fs.writeFileSync(outFile, Buffer.from(await res.blob.arrayBuffer()));
      assertValidMfraTrailer(outFile);

      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', outFile],
          { encoding: 'utf8' }
        )
      );
      assert.equal((probe.streams || []).find((s) => s.codec_type === 'video')?.codec_name, 'h264');
      assert.equal((probe.streams || []).find((s) => s.codec_type === 'audio')?.codec_name, 'aac');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test('live recorder and HLS downloader block SSRF private/loopback URLs by default', async () => {
  let fetchedPrivate = false;
  const recLoopback = createBrowserLiveRecorder({
    hlsUrl: 'http://127.0.0.1:8080/live.m3u8',
    fetchFn: async () => {
      fetchedPrivate = true;
      return makeResp('#EXTM3U\n#EXT-X-ENDLIST\n');
    },
  });
  await assert.rejects(() => recLoopback.start(), /bloqueado|segurança|privado/i);
  assert.equal(fetchedPrivate, false);

  let fetchedMetadata = false;
  const ssrfPlaylist = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nhttp://169.254.169.254/latest/meta-data/\n#EXT-X-ENDLIST\n';
  const recSsrf = createBrowserLiveRecorder({
    hlsUrl: 'https://public.example.com/live.m3u8',
    fetchFn: async (url) => {
      if (url.includes('169.254.169.254')) fetchedMetadata = true;
      return makeResp(ssrfPlaylist);
    },
  });
  await assert.rejects(() => recSsrf.start(), /bloqueado|segurança|privado/i);
  assert.equal(fetchedMetadata, false);
});

test('live recorder fails over to fallbackHlsUrl when primary playlist returns HTTP 403', async () => {
  // Build a minimal valid MPEG-TS packet (188 bytes starting with 0x47) repeated twice
  const validTs = new Uint8Array(376);
  validTs[0] = 0x47;
  validTs[188] = 0x47;
  const vodPl = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-ENDLIST\n';

  let fallbackUsed = false;
  const rec = createBrowserLiveRecorder({
    hlsUrl: 'https://primary.example.com/expired.m3u8',
    fallbackHlsUrl: 'https://backup.example.com/live.m3u8',
    fetchFn: async (url) => {
      if (url.includes('primary.example.com')) return makeResp('Forbidden', false, 403);
      if (url.includes('backup.example.com/live.m3u8')) {
        fallbackUsed = true;
        return makeResp(vodPl);
      }
      if (url.includes('backup.example.com/seg0.ts')) return makeResp(validTs);
      return makeResp('', false, 404);
    },
  });

  const res = await rec.start();
  assert.equal(fallbackUsed, true);
  assert.equal(res.ok, true);
  assert.equal(res.segmentsCount, 1);
});

test('downloadHlsToBlob rejects HTML error pages returned with HTTP 200 instead of saving corrupt .ts', async () => {
  const pl = '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-ENDLIST\n';
  await assert.rejects(
    () =>
      downloadHlsToBlob('https://cdn.example.com/vod/index.m3u8', {
        fetchFn: async (url) => {
          if (url.endsWith('.m3u8')) return makeResp(pl);
          return makeResp('<!DOCTYPE html><html><body>Access Denied</body></html>');
        },
      }),
    /inválido|MPEG-TS/i
  );
});

test('P0: live recorder retries transient 503 segment errors and preserves recording when live playlist ends with 404', async () => {
  const validTs = new Uint8Array(376);
  validTs[0] = 0x47;
  validTs[188] = 0x47;

  const livePl1 = '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:1.0,\nseg1.ts\n';
  let plCalls = 0;
  let seg1Calls = 0;

  const rec = createBrowserLiveRecorder({
    hlsUrl: 'https://live.example.com/stream.m3u8',
    fetchFn: async (url) => {
      if (url.endsWith('stream.m3u8')) {
        plCalls++;
        if (plCalls === 1) return makeResp(livePl1);
        // Simulate CDN immediately returning 404 when broadcast ends without #EXT-X-ENDLIST
        return makeResp('Not Found', false, 404);
      }
      if (url.endsWith('seg1.ts')) {
        seg1Calls++;
        if (seg1Calls === 1) return makeResp('Service Unavailable', false, 503);
        return makeResp(validTs);
      }
      return makeResp('', false, 404);
    },
  });

  const res = await rec.start();
  assert.equal(res.ok, true);
  assert.equal(res.segmentsCount, 1);
  assert.equal(seg1Calls, 2, 'Transient 503 on segment must be retried');
  assert.ok(plCalls >= 2, 'Playlist poll should attempt refresh before gracefully finalizing on 404');
  assert.ok(res.bytesWritten >= 376);
});
