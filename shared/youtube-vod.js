import { createMseMuxer } from './mse-muxer.js';
import { createWebmTrackTransmuxer } from './webm-to-fmp4.js';
import { safeMediaFetch, readBytesWithLimit } from './tab-fetch.js';
import {
  buildAudioOnlyInit,
  buildCombinedInit,
  buildMfraBox,
  concatBytes,
  createAudioOnlyFmp4Muxer,
  extractFragments,
  findBox,
  parseBoxes,
  parseInitSegment,
  patchFragment,
  readFragmentDecodeTime,
  trimMp4AudioFragment,
} from './fmp4-muxer.js';

export const YT_IOS_USER_AGENT =
  'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
export const YT_IOS_INNERTUBE_ENDPOINT =
  'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&ibx_client=ios';
export const YT_VISIONOS_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
export const YT_VISIONOS_INNERTUBE_ENDPOINT =
  'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&ibx_client=visionos';
export const YT_SW_JS_DATA_URL = 'https://www.youtube.com/sw.js_data';
const YT_EMBED_FALLBACK_URL = 'https://www.youtube.com/embed/?hl=en';

const STANDARD_VOD_HEIGHTS = [2160, 1440, 1080, 720, 480, 360, 240];
const VIDEO_CHUNK_BYTES = 2 * 1024 * 1024;
const AUDIO_CHUNK_BYTES = 512 * 1024;
const VOD_CACHE_TTL_MS = 8 * 60 * 1000;
const VOD_CACHE_MAX = 60;
const VISITOR_DATA_TTL_MS = 25 * 60 * 1000;

const vodInfoCache = new Map(); // videoId -> { info, fetchedAt, expiresAtMs }
let cachedVisitorData = null; // { value, fetchedAt }
let visitorDataInFlight = null;

export function resetYouTubeVodCachesForTests() {
  vodInfoCache.clear();
  cachedVisitorData = null;
  visitorDataInFlight = null;
}

export async function fetchYouTubeVisitorData({ fetchFn = fetch, forceRefresh = false, signal = null } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedVisitorData?.value && now - cachedVisitorData.fetchedAt < VISITOR_DATA_TTL_MS) {
    return cachedVisitorData.value;
  }
  if (!forceRefresh && visitorDataInFlight) {
    return await visitorDataInFlight;
  }

  const run = (async () => {
    let token = '';
    try {
      const res = await fetchFn(YT_SW_JS_DATA_URL, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        signal,
      });
      if (res && res.ok) {
        const text = await res.text();
        const m = String(text || '').match(/"(Cg[A-Za-z0-9_%=-]{10,})"/);
        if (m && m[1]) token = m[1];
      } else {
        res?.body?.cancel?.().catch(() => {});
      }
    } catch {
      // ignore and try fallback
    }

    if (!token && !signal?.aborted) {
      try {
        const res = await fetchFn(YT_EMBED_FALLBACK_URL, {
          method: 'GET',
          credentials: 'omit',
          cache: 'no-store',
          signal,
        });
        if (res && res.ok) {
          const text = await res.text();
          const m = String(text || '').match(/"VISITOR_DATA"\s*:\s*"([^"]+)"/);
          if (m && m[1]) token = m[1];
        }
      } catch {
        // ignore
      }
    }

    if (token) {
      cachedVisitorData = { value: token, fetchedAt: Date.now() };
    }
    return token;
  })();

  visitorDataInFlight = run;
  try {
    return await run;
  } finally {
    if (visitorDataInFlight === run) visitorDataInFlight = null;
  }
}

const YT_INVALID_VIDEO_IDS = new Set(['videoseries', 'live_stream']);

function isValidYouTubeVodId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id) && !YT_INVALID_VIDEO_IDS.has(id.toLowerCase());
}

export function extractYouTubeVodId(input) {
  if (!input || typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (isValidYouTubeVodId(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be' || host === 'www.youtu.be') {
      const seg = u.pathname.split('/').filter(Boolean)[0] || '';
      return isValidYouTubeVodId(seg) ? seg : '';
    }
    if (
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    ) {
      const v = u.searchParams.get('v');
      if (v && isValidYouTubeVodId(v)) return v;
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'live', 'embed', 'v'].includes(parts[0].toLowerCase())) {
        return isValidYouTubeVodId(parts[1]) ? parts[1] : '';
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function parseUrlExpireMs(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return 0;
  try {
    const u = new URL(urlStr);
    const exp = Number(u.searchParams.get('expire') || 0);
    if (Number.isFinite(exp) && exp > 1_000_000_000) return exp * 1000;
  } catch {
    // ignore
  }
  return 0;
}

function parseMimeAndCodec(mimeType) {
  const raw = String(mimeType || '').toLowerCase();
  const base = raw.split(';')[0].trim();
  const codecsMatch = raw.match(/codecs="([^"]+)"/);
  const codecs = codecsMatch ? codecsMatch[1] : '';

  const isVideo = base.startsWith('video/');
  const isAudio = base.startsWith('audio/');
  const container = base.includes('webm') ? 'webm' : base.includes('mp4') ? 'mp4' : '';

  let codec = '';
  if (codecs.includes('avc1')) codec = 'h264';
  else if (codecs.includes('vp09') || codecs.includes('vp9')) codec = 'vp9';
  else if (codecs.includes('av01')) codec = 'av1';
  else if (codecs.includes('vp8')) codec = 'vp8';
  else if (codecs.includes('mp4a')) codec = 'aac';
  else if (codecs.includes('opus')) codec = 'opus';

  const hasAudioCodec = codecs.includes('mp4a') || codecs.includes('opus') || codecs.includes('vorbis');
  return { base, codecs, isVideo, isAudio, container, codec, hasAudioCodec };
}

function pickBestThumbnail(vd, videoId) {
  const rawThumbs = Array.isArray(vd?.thumbnail?.thumbnails) ? vd.thumbnail.thumbnails : [];
  const valid = rawThumbs
    .filter((t) => t && t.url && !String(t.url).includes('/sb/') && !/\/img\/desktop\/yt_/i.test(String(t.url)))
    .sort((a, b) => ((Number(b.width) || 0) * (Number(b.height) || 0)) - ((Number(a.width) || 0) * (Number(a.height) || 0)));
  if (valid[0]?.url) return String(valid[0].url);
  return videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : '';
}

function formatVodPresetLabel(height, fps, isBest) {
  const fpsTag = fps > 35 ? String(Math.round(fps)) : '';
  let base;
  if (height >= 2160) base = `${height}p${fpsTag} 4K MP4`;
  else if (height >= 1440) base = `${height}p${fpsTag} 2K MP4`;
  else base = `${height}p${fpsTag} MP4`;
  return isBest ? `${base} (Melhor)` : base;
}

function scoreVideoFormat(fmt) {
  const h = fmt.height || 0;
  let codecRank = 0;
  if (h <= 1080) {
    if (fmt.codec === 'h264' && fmt.container === 'mp4') codecRank = 4;
    else if (fmt.codec === 'vp9') codecRank = 3;
    else if (fmt.codec === 'av1' && fmt.container === 'mp4') codecRank = 2;
    else if (fmt.container === 'mp4') codecRank = 1;
  } else {
    if (fmt.codec === 'vp9' || fmt.codec === 'av1') codecRank = 3;
    else if (fmt.container === 'mp4') codecRank = 2;
  }
  const fpsScore = (fmt.fps || 30) > 35 ? 1 : 0;
  return codecRank * 1e12 + fpsScore * 1e10 + (fmt.bitrate || 0);
}

function scoreAudioFormat(fmt) {
  const cRank = fmt.container === 'mp4' ? 2 : 1;
  const br = Number(fmt.bitrate) || 0;
  const brTier = Math.round(br / 16000);
  const cleanRank = fmt.isDrc ? 0 : 1;
  return cRank * 1e9 + brTier * 1e5 + cleanRank * 1e4 + (br % 10000);
}

function formatAudioTrackLabel(displayName, trackId, { isOriginal = false, isAutoDubbed = false } = {}) {
  const raw = String(displayName || '').trim();
  const base = raw || (trackId && trackId !== 'default' ? trackId.split('.')[0] : 'Áudio padrão');
  if (isAutoDubbed && !/dubl|auto/i.test(base)) {
    return `${base} (Dublado)`;
  }
  if (isOriginal && !/\boriginal\b/i.test(base)) {
    return `${base} (Original)`;
  }
  return base;
}

function rankAudioTrackForDefault(track) {
  if (!track) return -1;
  if (track.isDescriptive) return 0;
  if (track.isOriginal) return 5;
  if (track.isDefault && !track.isAutoDubbed) return 4;
  if (!track.isAutoDubbed) return 3;
  if (track.isDefault) return 2;
  return 1;
}

export function parseYouTubeVodPlayerResponse(resp, fallbackVideoId = '') {
  if (!resp || typeof resp !== 'object') {
    return { ok: false, status: 'INVALID', error: 'Resposta inválida do YouTube.' };
  }
  const playability = resp.playabilityStatus || {};
  const status = String(playability.status || '');
  if (status && status !== 'OK') {
    return {
      ok: false,
      status,
      error: String(playability.reason || `Vídeo indisponível (${status}).`),
    };
  }

  const vd = resp.videoDetails || {};
  const sd = resp.streamingData || {};
  const videoId = String(vd.videoId || fallbackVideoId || '');
  const lengthSec = Number(vd.lengthSeconds) || 0;
  const isLive = Boolean(
    vd.isLive ||
      (vd.isLiveContent && lengthSec === 0) ||
      (typeof sd.hlsManifestUrl === 'string' && sd.hlsManifestUrl.length > 0 && lengthSec === 0)
  );
  if (isLive) {
    return { ok: false, isLive: true, status: 'LIVE', error: 'Transmissão ao vivo.' };
  }

  const adaptive = Array.isArray(sd.adaptiveFormats) ? sd.adaptiveFormats : [];
  const muxedRaw = Array.isArray(sd.formats) ? sd.formats : [];

  const audioCandidates = [];
  const videoCandidates = [];
  const muxedCandidates = [];

  for (const f of adaptive) {
    if (!f || typeof f.url !== 'string' || !/^https?:\/\//i.test(f.url)) continue;
    const info = parseMimeAndCodec(f.mimeType);
    if (!info.container) continue;
    const rawTrack = f.audioTrack && typeof f.audioTrack === 'object' ? f.audioTrack : null;
    const audioTrackId = rawTrack?.id ? String(rawTrack.id) : 'default';
    const audioDisplayName = rawTrack?.displayName ? String(rawTrack.displayName).trim() : '';
    const isAutoDubbed = Boolean(rawTrack?.isAutoDubbed || /\.10$/.test(audioTrackId));
    const isOriginalAudio = Boolean(
      !isAutoDubbed && (/\boriginal\b/i.test(audioDisplayName) || /\.4$/.test(audioTrackId))
    );
    const isDescriptiveAudio = /\b(?:descriptive|descri[cç][aã]o|audiodescri[cç][aã]o)\b/i.test(audioDisplayName);
    const entry = {
      itag: Number(f.itag) || 0,
      url: f.url,
      mimeType: info.base,
      fullMimeType: String(f.mimeType || ''),
      container: info.container,
      codec: info.codec,
      width: Number(f.width) || 0,
      height: Number(f.height) || 0,
      fps: Number(f.fps) || 0,
      bitrate: Number(f.bitrate) || Number(f.averageBitrate) || 0,
      contentLength: Number(f.contentLength) || 0,
      approxDurationMs: Number(f.approxDurationMs) || 0,
      initRange: f.initRange
        ? { start: Number(f.initRange.start) || 0, end: Number(f.initRange.end) || 0 }
        : null,
      indexRange: f.indexRange
        ? { start: Number(f.indexRange.start) || 0, end: Number(f.indexRange.end) || 0 }
        : null,
      audioTrackId,
      audioDisplayName,
      audioIsDefault: Boolean(rawTrack?.audioIsDefault),
      isAutoDubbed,
      isOriginalAudio,
      isDescriptiveAudio,
      isDrc: Boolean(f.isDrc),
      hasAudioTrackMeta: Boolean(rawTrack),
      muxed: false,
    };
    if (info.isAudio) {
      if (info.container === 'mp4' || (info.container === 'webm' && (info.codec === 'opus' || info.codec === 'aac'))) {
        audioCandidates.push(entry);
      }
    } else if (info.isVideo && entry.height > 0) {
      if (info.container === 'webm' && info.codec === 'vp8') continue;
      videoCandidates.push(entry);
    }
  }

  for (const f of muxedRaw) {
    if (!f || typeof f.url !== 'string' || !/^https?:\/\//i.test(f.url)) continue;
    const info = parseMimeAndCodec(f.mimeType);
    if (!info.isVideo || !info.container) continue;
    const h = Number(f.height) || 0;
    if (h <= 0) continue;
    muxedCandidates.push({
      itag: Number(f.itag) || 0,
      url: f.url,
      mimeType: info.base,
      container: info.container,
      codec: info.codec || 'h264',
      width: Number(f.width) || 0,
      height: h,
      fps: Number(f.fps) || 30,
      bitrate: Number(f.bitrate) || 0,
      contentLength: Number(f.contentLength) || 0,
      muxed: true,
    });
  }

  // Group audio formats by track ID (e.g. "pt-BR.4", "en-US.10", "es-US.10") and prefer original non-DRC audio by default
  const audioTracks = [];
  let defaultAudioTrackId = '';
  let bestAudio = null;
  let mp4Audio = null;
  if (audioCandidates.length > 0) {
    const groupsByTrackId = new Map();
    for (const a of audioCandidates) {
      const tid = a.audioTrackId || 'default';
      if (!groupsByTrackId.has(tid)) groupsByTrackId.set(tid, []);
      groupsByTrackId.get(tid).push(a);
    }

    for (const [trackId, group] of groupsByTrackId.entries()) {
      const sorted = [...group].sort((a, b) => scoreAudioFormat(b) - scoreAudioFormat(a));
      const displayName = sorted.find((a) => a.audioDisplayName)?.audioDisplayName || '';
      const isAutoDubbed = sorted.some((a) => a.isAutoDubbed);
      const isOriginal = !isAutoDubbed && sorted.some((a) => a.isOriginalAudio);
      const isDefault = sorted.some((a) => a.audioIsDefault);
      const isDescriptive = sorted.some((a) => a.isDescriptiveAudio);
      const lang = trackId !== 'default' ? trackId.split('.')[0] : '';
      audioTracks.push({
        id: trackId,
        lang,
        displayName: displayName || lang || 'Áudio padrão',
        label: formatAudioTrackLabel(displayName, trackId, { isOriginal, isAutoDubbed }),
        isOriginal,
        isDefault,
        isAutoDubbed,
        isDescriptive,
        bestAudio: sorted[0],
        mp4Audio: sorted.find((a) => a.container === 'mp4') || null,
      });
    }

    audioTracks.sort((a, b) => {
      const rDiff = rankAudioTrackForDefault(b) - rankAudioTrackForDefault(a);
      if (rDiff !== 0) return rDiff;
      const dDiff = (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0);
      if (dDiff !== 0) return dDiff;
      return a.label.localeCompare(b.label);
    });

    const defaultTrack = audioTracks[0] || null;
    defaultAudioTrackId = defaultTrack?.id || '';
    bestAudio = defaultTrack?.bestAudio || null;
    mp4Audio = defaultTrack?.mp4Audio || audioCandidates.find((a) => a.container === 'mp4') || null;
  }

  // Group best video candidate per height (and best MP4 candidate per height for sidx MSE playback/clipping)
  const videosByHeight = {};
  const mp4VideosByHeight = {};
  for (const v of videoCandidates) {
    const h = v.height;
    const cur = videosByHeight[h];
    if (!cur || scoreVideoFormat(v) > scoreVideoFormat(cur)) {
      videosByHeight[h] = v;
    }
    if (v.container === 'mp4') {
      const curMp4 = mp4VideosByHeight[h];
      if (!curMp4 || scoreVideoFormat(v) > scoreVideoFormat(curMp4)) {
        mp4VideosByHeight[h] = v;
      }
    }
  }
  for (const m of muxedCandidates) {
    const h = m.height;
    if (!videosByHeight[h] || (!bestAudio && !videosByHeight[h].muxed)) {
      videosByHeight[h] = m;
    }
  }

  const allHeights = Object.keys(videosByHeight)
    .map((k) => Number(k))
    .filter((h) => Number.isFinite(h) && h > 0)
    .sort((a, b) => b - a);

  if (allHeights.length === 0 && !bestAudio) {
    return { ok: false, status: 'NO_FORMATS', error: 'Nenhum formato direto encontrado para este vídeo.' };
  }

  const canonicalUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : '';
  let chosenHeights = STANDARD_VOD_HEIGHTS.filter((h) => Boolean(videosByHeight[h]));
  if (chosenHeights.length === 0) {
    chosenHeights = allHeights.slice(0, 6);
  }

  const presets = [];
  chosenHeights.forEach((h, idx) => {
    const v = videosByHeight[h];
    const audioLen = v.muxed ? 0 : (bestAudio?.contentLength || 0);
    const filesizeApprox = (v.contentLength || 0) + audioLen;
    presets.push({
      key: `h${h}`,
      preset: `h${h}`,
      url: canonicalUrl,
      engine: 'youtube-vod',
      probed: true,
      detected: true,
      height: h,
      width: v.width || Math.round((h * 16) / 9),
      fps: v.fps || 30,
      audioOnly: false,
      ext: 'mp4',
      filesizeApprox,
      label: formatVodPresetLabel(h, v.fps || 30, idx === 0),
    });
  });

  if (bestAudio) {
    const audioExt = bestAudio.container === 'mp4' ? 'm4a' : 'webm';
    presets.push({
      key: 'audio-m4a',
      preset: 'audio-m4a',
      url: canonicalUrl,
      engine: 'youtube-vod',
      probed: true,
      detected: true,
      height: 0,
      width: 0,
      audioOnly: true,
      ext: audioExt,
      filesizeApprox: bestAudio.contentLength || 0,
      label: audioExt === 'm4a' ? 'Áudio M4A' : 'Áudio WebM',
    });
  }

  // Pick preview stream for Lightbox playback (prefer H.264 MP4 <= 1080p for DASH sidx MSE playback)
  const mp4Heights = Object.keys(mp4VideosByHeight)
    .map(Number)
    .filter((h) => Number.isFinite(h) && h > 0)
    .sort((a, b) => b - a);
  const mp4PreviewCandidates = mp4Heights.map((h) => mp4VideosByHeight[h]);
  const previewCandidates = allHeights.map((h) => videosByHeight[h]);
  const previewVideo =
    mp4PreviewCandidates.find((v) => v.height <= 1080 && v.codec === 'h264') ||
    mp4PreviewCandidates.find((v) => v.height <= 1080) ||
    previewCandidates.find((v) => v.height <= 1080) ||
    mp4PreviewCandidates[0] ||
    previewCandidates[0] ||
    null;

  const previewAudio = previewVideo && !previewVideo.muxed ? (mp4Audio || bestAudio) : null;
  const canUseDashMse = Boolean(
    previewVideo &&
      !previewVideo.muxed &&
      previewVideo.container === 'mp4' &&
      (!previewAudio || previewAudio.container === 'mp4')
  );

  const preview = previewVideo
    ? {
        videoUrl: previewVideo.url,
        audioUrl: previewAudio?.url || '',
        mode: previewVideo.muxed
          ? 'direct'
          : canUseDashMse
            ? 'yt-dash-mse'
            : (previewAudio?.url ? 'av-sync' : 'direct'),
        videoFormat: previewVideo,
        audioFormat: previewAudio,
        audioTrackId: defaultAudioTrackId,
        width: previewVideo.width || 0,
        height: previewVideo.height || 0,
      }
    : null;

  const topVideo = allHeights.length > 0 ? videosByHeight[allHeights[0]] : null;

  return {
    ok: true,
    videoId,
    title: String(vd.title || ''),
    author: String(vd.author || ''),
    durationMs: lengthSec > 0 ? Math.round(lengthSec * 1000) : 0,
    width: topVideo?.width || 0,
    height: topVideo?.height || 0,
    thumbnail: pickBestThumbnail(vd, videoId),
    presets,
    preview,
    audioTracks,
    defaultAudioTrackId,
    bestAudio,
    mp4Audio,
    videosByHeight,
    mp4VideosByHeight,
    availableHeights: allHeights,
  };
}

export function resolveYouTubeAudioTrack(info, audioTrackId = '') {
  if (!info || !info.ok) return null;
  const tracks = Array.isArray(info.audioTracks) ? info.audioTracks : [];
  if (tracks.length > 0) {
    if (audioTrackId) {
      const matched = tracks.find((t) => t && t.id === audioTrackId);
      if (matched) return matched;
    }
    return tracks[0];
  }
  if (info.bestAudio) {
    return {
      id: info.defaultAudioTrackId || 'default',
      lang: '',
      displayName: 'Áudio padrão',
      label: 'Áudio padrão',
      isOriginal: true,
      isDefault: true,
      isAutoDubbed: false,
      isDescriptive: false,
      bestAudio: info.bestAudio,
      mp4Audio: info.mp4Audio || null,
    };
  }
  return null;
}

export function getYouTubePreviewForAudioTrack(info, audioTrackId = '') {
  if (!info || !info.ok) return null;
  const basePreview = info.preview;
  const previewVideo = basePreview?.videoFormat || null;
  if (!previewVideo) return basePreview || null;

  const track = resolveYouTubeAudioTrack(info, audioTrackId);
  // Never substitute a different language's mp4Audio when a specific audio track was resolved
  const previewAudio = previewVideo.muxed
    ? null
    : (track ? (track.mp4Audio || track.bestAudio || null) : (info.mp4Audio || info.bestAudio || null));
  const canUseDashMse = Boolean(
    !previewVideo.muxed &&
      previewVideo.container === 'mp4' &&
      (!previewAudio || previewAudio.container === 'mp4')
  );
  return {
    videoUrl: previewVideo.url,
    audioUrl: previewAudio?.url || '',
    mode: previewVideo.muxed
      ? 'direct'
      : canUseDashMse
        ? 'yt-dash-mse'
        : (previewAudio?.url ? 'av-sync' : 'direct'),
    videoFormat: previewVideo,
    audioFormat: previewAudio,
    audioTrackId: track?.id || info.defaultAudioTrackId || '',
    width: previewVideo.width || basePreview?.width || 0,
    height: previewVideo.height || basePreview?.height || 0,
  };
}

export function pickYouTubeVodStream(info, presetKey = 'best', audioTrackId = '') {
  if (!info || !info.ok) return null;
  const key = String(presetKey || 'best').toLowerCase();
  const track = resolveYouTubeAudioTrack(info, audioTrackId);
  const chosenAudio = track?.bestAudio || info.bestAudio || null;
  const trackMeta = track
    ? {
        id: track.id,
        lang: track.lang || '',
        label: track.label || '',
        isOriginal: Boolean(track.isOriginal),
      }
    : null;

  if (key === 'audio-m4a' || key === 'audio-mp3' || key === 'audio') {
    if (!chosenAudio) return null;
    const isMp4 = chosenAudio.container === 'mp4';
    return {
      audioOnly: true,
      video: null,
      audio: chosenAudio,
      audioTrack: trackMeta,
      muxed: false,
      ext: isMp4 ? 'm4a' : 'webm',
      mimeType: isMp4 ? 'audio/mp4' : 'audio/webm',
    };
  }

  const heights = Array.isArray(info.availableHeights) && info.availableHeights.length > 0
    ? info.availableHeights
    : Object.keys(info.videosByHeight || {}).map(Number).filter(Boolean).sort((a, b) => b - a);
  if (heights.length === 0) return null;

  let chosenHeight = heights[0];
  const m = key.match(/^h(\d{3,4})$/);
  if (m) {
    const target = Number(m[1]);
    const matchOrLower = heights.find((h) => h <= target);
    chosenHeight = matchOrLower || heights[heights.length - 1];
  }

  const video = info.videosByHeight[chosenHeight];
  if (!video) return null;
  const muxed = Boolean(video.muxed || !chosenAudio);
  return {
    audioOnly: false,
    video,
    audio: muxed ? null : chosenAudio,
    audioTrack: muxed ? null : trackMeta,
    muxed,
    ext: video.container === 'webm' && muxed ? 'webm' : 'mp4',
    mimeType: video.container === 'webm' && muxed ? 'video/webm' : 'video/mp4',
  };
}

export async function fetchYouTubeVodInfo(
  videoIdOrUrl,
  { fetchFn = fetch, ensureDnrRule = null, forceRefresh = false, hl = 'pt-BR', gl = 'BR', signal = null } = {}
) {
  const videoId = extractYouTubeVodId(videoIdOrUrl);
  if (!videoId) {
    return { ok: false, status: 'INVALID_ID', error: 'ID de vídeo do YouTube inválido.' };
  }

  const cleanHl = String(hl || 'pt-BR').trim() || 'pt-BR';
  const cleanGl = String(gl || 'BR').trim() || 'BR';
  const cacheKey = `${videoId}:${cleanHl}`;

  const now = Date.now();
  if (!forceRefresh) {
    const cached = vodInfoCache.get(cacheKey);
    if (
      cached &&
      now - cached.fetchedAt < VOD_CACHE_TTL_MS &&
      (!cached.expiresAtMs || cached.expiresAtMs - now > 120_000)
    ) {
      return cached.info;
    }
  }

  if (typeof ensureDnrRule === 'function') {
    await ensureDnrRule();
  }

  const requestInnertubePlayer = async (clientMode, vdToken) => {
    const isVisionOs = clientMode === 'visionos';
    const endpoint = isVisionOs ? YT_VISIONOS_INNERTUBE_ENDPOINT : YT_IOS_INNERTUBE_ENDPOINT;
    const client = isVisionOs
      ? {
          clientName: 'VISIONOS',
          clientVersion: '1.02',
          deviceMake: 'Apple',
          deviceModel: 'RealityDevice17,1',
          osName: 'visionOS',
          osVersion: '26.5.23O471',
          hl: cleanHl,
          gl: cleanGl,
          ...(vdToken ? { visitorData: vdToken } : {}),
        }
      : {
          clientName: 'IOS',
          clientVersion: '20.10.4',
          deviceMake: 'Apple',
          deviceModel: 'iPhone16,2',
          osName: 'iPhone',
          osVersion: '18.3.2.22D82',
          hl: cleanHl,
          gl: cleanGl,
          ...(vdToken ? { visitorData: vdToken } : {}),
        };

    const headers = isVisionOs
      ? {
          'Content-Type': 'application/json',
          'X-YouTube-Client-Name': '101',
          'X-YouTube-Client-Version': '1.02',
        }
      : {
          'Content-Type': 'application/json',
          'X-YouTube-Client-Name': '5',
          'X-YouTube-Client-Version': '20.10.4',
        };

    let resp;
    try {
      resp = await fetchFn(endpoint, {
        method: 'POST',
        credentials: 'omit',
        headers,
        signal,
        body: JSON.stringify({
          videoId,
          context: { client },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      });
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        return { ok: false, status: 'ABORTED', error: 'Operação cancelada.' };
      }
      return { ok: false, status: 'NETWORK_ERROR', error: String(err?.message || err || 'Erro de rede.') };
    }

    if (!resp.ok) {
      resp.body?.cancel?.().catch(() => {});
      return { ok: false, status: `HTTP_${resp.status}`, error: `YouTube retornou HTTP ${resp.status}.` };
    }

    let data;
    try {
      data = await resp.json();
    } catch {
      return { ok: false, status: 'PARSE_ERROR', error: 'Falha ao ler resposta do YouTube.' };
    }

    return parseYouTubeVodPlayerResponse(data, videoId);
  };

  const prevVdFetchedAt = cachedVisitorData?.fetchedAt || 0;
  let visitorData = await fetchYouTubeVisitorData({ fetchFn, forceRefresh, signal });
  const usedStaleVdCache = Boolean(!forceRefresh && visitorData && prevVdFetchedAt > 0 && now - prevVdFetchedAt > 30_000);

  let usedClient = 'visionos';
  let parsed = await requestInnertubePlayer('visionos', visitorData);

  if (!parsed.ok && !parsed.isLive && usedStaleVdCache && !signal?.aborted) {
    const freshVd = await fetchYouTubeVisitorData({ fetchFn, forceRefresh: true, signal });
    if (freshVd && freshVd !== visitorData) {
      visitorData = freshVd;
      parsed = await requestInnertubePlayer('visionos', visitorData);
    }
  }

  if (!parsed.ok && !parsed.isLive) {
    const iosParsed = await requestInnertubePlayer('ios', visitorData);
    if (iosParsed.ok || iosParsed.isLive) {
      parsed = iosParsed;
      usedClient = 'ios';
    }
  }

  if (parsed.ok) {
    const sampleUrl = parsed.preview?.videoUrl || parsed.bestAudio?.url || '';
    const parsedExpire = parseUrlExpireMs(sampleUrl);
    const expiresAtMs = parsedExpire || (now + 4 * 3600 * 1000);
    parsed = {
      ...parsed,
      clientUsed: usedClient,
      expiresAtMs,
      fetchedAt: now,
    };
    if (vodInfoCache.size >= VOD_CACHE_MAX) {
      const oldestKey = vodInfoCache.keys().next().value;
      if (oldestKey) vodInfoCache.delete(oldestKey);
    }
    vodInfoCache.set(cacheKey, { info: parsed, fetchedAt: now, expiresAtMs });
  }
  return parsed;
}

function parseContentRangeTotal(headerValue) {
  if (!headerValue) return 0;
  const m = String(headerValue).match(/\/(\d+)\s*$/);
  return m ? Number(m[1]) || 0 : 0;
}

async function sleepMs(ms, signal) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  await new Promise((resolve, reject) => {
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchRangeChunk(url, start, end, { fetchFn = fetch, signal } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const res = await safeMediaFetch(
        url,
        {
          method: 'GET',
          credentials: 'omit',
          headers: { Range: `bytes=${start}-${end}` },
          signal,
        },
        { allowPrivateNetwork: false, fetchImpl: fetchFn }
      );
      if (res.status === 416) {
        return { bytes: new Uint8Array(0), totalBytes: start, done: true };
      }
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {});
        lastErr = new Error(`HTTP ${res.status}`);
        lastErr.status = res.status;
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          lastErr.noRetry = true;
          throw lastErr;
        }
        await sleepMs(300 * (attempt + 1), signal);
        continue;
      }
      const expectedLen = Math.max(0, end - start + 1);
      const maxBytes = Math.max(expectedLen + 1024 * 1024, 32 * 1024 * 1024);
      const bytes = await readBytesWithLimit(res, maxBytes);
      if (res.status === 200) {
        const sliceStart = Math.max(0, Math.min(start, bytes.byteLength));
        return {
          bytes: bytes.subarray(sliceStart),
          totalBytes: bytes.byteLength,
          done: true,
        };
      }
      const crTotal = parseContentRangeTotal(res.headers?.get?.('content-range'));
      const totalBytes = crTotal || 0;
      const done = bytes.byteLength === 0 || (totalBytes > 0 && start + bytes.byteLength >= totalBytes);
      return { bytes, totalBytes, done };
    } catch (err) {
      if (err?.noRetry || err?.name === 'AbortError' || signal?.aborted) throw err;
      lastErr = err;
      if (attempt < 2) {
        await sleepMs(300 * (attempt + 1), signal);
      }
    }
  }
  throw lastErr || new Error('Falha ao baixar bloco do vídeo.');
}

function isExpiredStreamError(err) {
  const st = Number(err?.status) || 0;
  if (st === 401 || st === 403 || st === 410) return true;
  return /\bHTTP (?:401|403|410)\b/i.test(String(err?.message || err || ''));
}

export async function downloadYouTubeVodStream(
  streamChoice,
  { fetchFn = fetch, signal, onProgress, onChunk, onUpdateInitChunk = null, onRefreshChoice = null } = {}
) {
  if (!streamChoice || typeof onChunk !== 'function') {
    throw new Error('Configuração de download YouTube inválida.');
  }

  let curChoice = streamChoice;
  let refreshAttempted = false;
  const fetchWithRefresh = async (getUrl, start, end) => {
    try {
      return await fetchRangeChunk(getUrl(), start, end, { fetchFn, signal });
    } catch (err) {
      if (!refreshAttempted && typeof onRefreshChoice === 'function' && isExpiredStreamError(err)) {
        refreshAttempted = true;
        const fresh = await onRefreshChoice().catch(() => null);
        const videoCompatible =
          !curChoice.video ||
          (fresh?.video &&
            (fresh.video.itag === curChoice.video.itag ||
              (fresh.video.container === curChoice.video.container &&
                fresh.video.contentLength === curChoice.video.contentLength)));
        const audioCompatible =
          !curChoice.audio ||
          (fresh?.audio &&
            (fresh.audio.itag === curChoice.audio.itag ||
              (fresh.audio.container === curChoice.audio.container &&
                fresh.audio.contentLength === curChoice.audio.contentLength)));
        if (fresh && videoCompatible && audioCompatible) {
          curChoice = fresh;
          return await fetchRangeChunk(getUrl(), start, end, { fetchFn, signal });
        }
      }
      throw err;
    }
  };

  let writtenBytes = 0;
  const emitOut = async (chunk) => {
    if (!chunk || chunk.byteLength === 0) return;
    writtenBytes += chunk.byteLength;
    await onChunk(chunk);
  };

  if (curChoice.audioOnly || curChoice.muxed) {
    const getSrc = () => (curChoice.audioOnly ? curChoice.audio : curChoice.video);
    const src0 = getSrc();
    if (!src0?.url) throw new Error('URL do stream indisponível.');
    const chunkSize = curChoice.audioOnly ? AUDIO_CHUNK_BYTES : VIDEO_CHUNK_BYTES;
    let offset = 0;
    let total = src0.contentLength || 0;
    let done = false;

    while (!done) {
      const end = total > 0 ? Math.min(total - 1, offset + chunkSize - 1) : offset + chunkSize - 1;
      const res = await fetchWithRefresh(() => getSrc()?.url || '', offset, end);
      if (res.totalBytes > 0) total = res.totalBytes;
      if (res.bytes.byteLength > 0) {
        offset += res.bytes.byteLength;
        await emitOut(res.bytes);
      }
      done = res.done || (total > 0 && offset >= total) || res.bytes.byteLength === 0;
      if (typeof onProgress === 'function') {
        const pct = total > 0 ? Math.min(100, Math.round((offset / total) * 100)) : 0;
        onProgress({ loadedBytes: offset, totalBytes: total, percent: pct });
      }
    }
    if (writtenBytes === 0) throw new Error('Nenhum dado recebido do YouTube.');
    return { writtenBytes, ext: curChoice.ext, mimeType: curChoice.mimeType };
  }

  if (!curChoice.video?.url || !curChoice.audio?.url) {
    throw new Error('Streams de vídeo ou áudio indisponíveis.');
  }

  const muxer = createMseMuxer({
    videoContainer: curChoice.video.container || 'mp4',
    audioContainer: curChoice.audio.container || 'mp4',
    hasAudio: true,
  });

  let vOffset = 0;
  let aOffset = 0;
  let vTotal = curChoice.video.contentLength || 0;
  let aTotal = curChoice.audio.contentLength || 0;
  let vDone = false;
  let aDone = false;

  const reportProgress = () => {
    if (typeof onProgress !== 'function') return;
    const loaded = vOffset + aOffset;
    const total = vTotal + aTotal;
    const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
    onProgress({ loadedBytes: loaded, totalBytes: total, percent: pct });
  };

  while (!vDone || !aDone) {
    const vRatio = vDone ? 1 : (vTotal > 0 ? vOffset / vTotal : 0);
    const aRatio = aDone ? 1 : (aTotal > 0 ? aOffset / aTotal : 0);
    const fetchAudioNext = !aDone && (vDone || (vOffset > 0 && aRatio <= vRatio + 0.05));

    if (fetchAudioNext) {
      const end = aTotal > 0 ? Math.min(aTotal - 1, aOffset + AUDIO_CHUNK_BYTES - 1) : aOffset + AUDIO_CHUNK_BYTES - 1;
      const res = await fetchWithRefresh(() => curChoice.audio?.url || '', aOffset, end);
      if (res.totalBytes > 0) aTotal = res.totalBytes;
      if (res.bytes.byteLength > 0) {
        aOffset += res.bytes.byteLength;
        for (const out of muxer.pushAudio(res.bytes)) {
          await emitOut(out);
        }
      }
      aDone = res.done || (aTotal > 0 && aOffset >= aTotal) || res.bytes.byteLength === 0;
    } else {
      const end = vTotal > 0 ? Math.min(vTotal - 1, vOffset + VIDEO_CHUNK_BYTES - 1) : vOffset + VIDEO_CHUNK_BYTES - 1;
      const res = await fetchWithRefresh(() => curChoice.video?.url || '', vOffset, end);
      if (res.totalBytes > 0) vTotal = res.totalBytes;
      if (res.bytes.byteLength > 0) {
        vOffset += res.bytes.byteLength;
        for (const out of muxer.pushVideo(res.bytes)) {
          await emitOut(out);
        }
      }
      vDone = res.done || (vTotal > 0 && vOffset >= vTotal) || res.bytes.byteLength === 0;
    }

    if (muxer.getStats().unsupported) {
      throw new Error('Formato de vídeo não suportado pelo muxer nativo.');
    }
    reportProgress();
  }

  for (const out of muxer.flush()) {
    await emitOut(out);
  }
  const updatedInit = muxer.getUpdatedInitSegment?.();
  if (updatedInit && updatedInit.byteLength > 0 && typeof onUpdateInitChunk === 'function') {
    await onUpdateInitChunk(updatedInit);
  }
  if (typeof onProgress === 'function') {
    onProgress({ loadedBytes: vOffset + aOffset, totalBytes: vTotal + aTotal, percent: 100 });
  }
  if (writtenBytes === 0) {
    throw new Error('Não foi possível montar o arquivo MP4 deste vídeo.');
  }
  return { writtenBytes, ext: 'mp4', mimeType: 'video/mp4' };
}

export function parseSidxBox(bytesInput, sidxStart = 0, sidxEnd = null) {
  const bytes = bytesInput instanceof Uint8Array ? bytesInput : new Uint8Array(bytesInput || 0);
  const limit = sidxEnd === null ? bytes.byteLength : Math.min(sidxEnd, bytes.byteLength);
  if (sidxStart + 28 > limit) {
    return { timescale: 0, durationSec: 0, segments: [] };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxSize = view.getUint32(sidxStart, false);
  const endOffset = boxSize >= 28 && sidxStart + boxSize <= limit ? sidxStart + boxSize : limit;
  const version = bytes[sidxStart + 8];
  const timescale = view.getUint32(sidxStart + 16, false);
  if (!timescale) {
    return { timescale: 0, durationSec: 0, segments: [] };
  }

  let earliestPts = 0;
  let firstOffset = 0;
  let off = sidxStart + 28;
  if (version === 0) {
    earliestPts = view.getUint32(sidxStart + 20, false);
    firstOffset = view.getUint32(sidxStart + 24, false);
  } else {
    if (sidxStart + 36 > endOffset) {
      return { timescale, durationSec: 0, segments: [] };
    }
    earliestPts = Number(view.getBigUint64(sidxStart + 20, false));
    firstOffset = Number(view.getBigUint64(sidxStart + 28, false));
    off = sidxStart + 36;
  }

  if (off + 4 > endOffset) {
    return { timescale, durationSec: 0, segments: [] };
  }
  const refCount = view.getUint16(off + 2, false);
  off += 4;

  let curByte = endOffset + firstOffset;
  let curTicks = earliestPts;
  const segments = [];

  for (let i = 0; i < refCount && off + 12 <= endOffset; i++) {
    const w0 = view.getUint32(off, false);
    const subDur = view.getUint32(off + 4, false);
    off += 12;
    const refType = (w0 >>> 31) & 1;
    const refSize = w0 & 0x7fffffff;
    if (refType === 0 && refSize > 0) {
      segments.push({
        index: segments.length,
        startSec: curTicks / timescale,
        endSec: (curTicks + subDur) / timescale,
        byteStart: curByte,
        byteEnd: curByte + refSize - 1,
        size: refSize,
      });
    }
    curByte += refSize;
    curTicks += subDur;
  }

  return {
    timescale,
    durationSec: curTicks / timescale,
    segments,
  };
}

async function fetchExactByteRange(url, start, end, { fetchFn = fetch, signal, maxStep = 1024 * 1024 } = {}) {
  const parts = [];
  let cursor = start;
  while (cursor <= end) {
    const stepEnd = Math.min(end, cursor + maxStep - 1);
    const res = await fetchRangeChunk(url, cursor, stepEnd, { fetchFn, signal });
    const wantLen = end - cursor + 1;
    const chunk = res.bytes.byteLength > wantLen ? res.bytes.slice(0, wantLen) : res.bytes;
    if (chunk.byteLength > 0) {
      parts.push(chunk);
      cursor += chunk.byteLength;
    }
    if (res.done || chunk.byteLength === 0 || cursor > end) break;
  }
  return concatBytes(parts);
}

function readEbmlVintIdLocal(bytes, pos, end) {
  if (pos >= end) return null;
  const first = bytes[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 4 || pos + len > end) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = (id * 256) + bytes[pos + i];
  return { id, length: len };
}

function readEbmlVintSizeLocal(bytes, pos, end) {
  if (pos >= end) return null;
  const first = bytes[pos];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len++;
  }
  if (len > 8 || pos + len > end) return null;
  let val = first & (mask - 1);
  let allOnes = val === (mask - 1);
  for (let i = 1; i < len; i++) {
    const b = bytes[pos + i];
    if (b !== 0xff) allOnes = false;
    val = val * 256 + b;
  }
  return { size: val, length: len, unknown: allOnes };
}

function readEbmlUintLocal(bytes, start, end) {
  let v = 0;
  const lim = Math.min(end, start + 8);
  for (let i = start; i < lim; i++) v = v * 256 + bytes[i];
  return v;
}

function parseWebmCuesIndex({ segmentDataOffset, timestampScaleNs, cuesBuf, cuesStart, cuesEnd, totalContentLength, fallbackDurationSec = 0 }) {
  const scaleSec = (timestampScaleNs || 1_000_000) / 1e9;
  const points = [];
  let pos = cuesStart;
  while (pos < cuesEnd) {
    const idInfo = readEbmlVintIdLocal(cuesBuf, pos, cuesEnd);
    if (!idInfo) break;
    const szInfo = readEbmlVintSizeLocal(cuesBuf, pos + idInfo.length, cuesEnd);
    if (!szInfo || szInfo.unknown) break;
    const bodyStart = pos + idInfo.length + szInfo.length;
    const bodyEnd = Math.min(cuesEnd, bodyStart + szInfo.size);
    if (idInfo.id === 0xbb) {
      let cueTime = null;
      let clusterPos = null;
      let cp = bodyStart;
      while (cp < bodyEnd) {
        const cid = readEbmlVintIdLocal(cuesBuf, cp, bodyEnd);
        if (!cid) break;
        const csz = readEbmlVintSizeLocal(cuesBuf, cp + cid.length, bodyEnd);
        if (!csz || csz.unknown) break;
        const cbS = cp + cid.length + csz.length;
        const cbE = Math.min(bodyEnd, cbS + csz.size);
        if (cid.id === 0xb3) {
          cueTime = readEbmlUintLocal(cuesBuf, cbS, cbE);
        } else if (cid.id === 0xb7) {
          let tp = cbS;
          while (tp < cbE) {
            const tid = readEbmlVintIdLocal(cuesBuf, tp, cbE);
            if (!tid) break;
            const tsz = readEbmlVintSizeLocal(cuesBuf, tp + tid.length, cbE);
            if (!tsz || tsz.unknown) break;
            const tbS = tp + tid.length + tsz.length;
            const tbE = Math.min(cbE, tbS + tsz.size);
            if (tid.id === 0xf1 && clusterPos === null) {
              clusterPos = readEbmlUintLocal(cuesBuf, tbS, tbE);
            }
            tp = tbE;
          }
        }
        cp = cbE;
      }
      if (cueTime !== null && clusterPos !== null) {
        points.push({ startSec: cueTime * scaleSec, byteStart: segmentDataOffset + clusterPos });
      }
    }
    pos = bodyEnd;
  }

  points.sort((a, b) => a.startSec - b.startSec);
  const segments = [];
  for (let i = 0; i < points.length; i++) {
    const byteStart = points[i].byteStart;
    const byteEnd =
      i + 1 < points.length
        ? Math.max(byteStart, points[i + 1].byteStart - 1)
        : (totalContentLength > byteStart ? totalContentLength - 1 : byteStart + 256 * 1024 - 1);
    const startSec = points[i].startSec;
    const endSec =
      i + 1 < points.length
        ? Math.max(startSec + 0.05, points[i + 1].startSec)
        : Math.max(startSec + 1, fallbackDurationSec || startSec + 10);
    segments.push({
      index: i,
      startSec,
      endSec,
      byteStart,
      byteEnd,
      size: Math.max(0, byteEnd - byteStart + 1),
    });
  }
  const durationSec = segments.length > 0 ? segments[segments.length - 1].endSec : fallbackDurationSec;
  return { segments, durationSec, timescale: Math.round(1 / scaleSec) || 1000 };
}

async function fetchWebmDashTrackIndex(format, { fetchFn = fetch, signal } = {}) {
  const declaredInitEnd = Number(format.initRange?.end) || 0;
  const declaredIdxStart = Number(format.indexRange?.start) || 0;
  const declaredIdxEnd = Number(format.indexRange?.end) || 0;
  const probeEnd = Math.min(
    format.contentLength > 0 ? format.contentLength - 1 : 65535,
    Math.max(declaredInitEnd, declaredIdxEnd > 0 && declaredIdxEnd < 256 * 1024 ? declaredIdxEnd : 0, 16383)
  );
  const headBuf = await fetchExactByteRange(format.url, 0, probeEnd, { fetchFn, signal });
  if (headBuf.byteLength < 16 || headBuf[0] !== 0x1a || headBuf[1] !== 0x45 || headBuf[2] !== 0xdf || headBuf[3] !== 0xa3) {
    throw new Error('Cabeçalho WebM (EBML) inválido.');
  }

  let segmentDataOffset = 0;
  let timestampScaleNs = 1_000_000;
  let ebmlDurationTicks = 0;
  let initEnd = declaredInitEnd > 0 && declaredInitEnd + 1 <= headBuf.byteLength ? declaredInitEnd + 1 : 0;
  let pos = 0;
  while (pos < headBuf.byteLength) {
    const idInfo = readEbmlVintIdLocal(headBuf, pos, headBuf.byteLength);
    if (!idInfo) break;
    const szInfo = readEbmlVintSizeLocal(headBuf, pos + idInfo.length, headBuf.byteLength);
    if (!szInfo) break;
    const bodyStart = pos + idInfo.length + szInfo.length;
    if (idInfo.id === 0x18538067) {
      segmentDataOffset = bodyStart;
      pos = bodyStart;
      continue;
    }
    if (szInfo.unknown) {
      if (idInfo.id === 0x1a45dfa3 || idInfo.id === 0x1549a966) {
        pos = bodyStart;
        continue;
      }
      break;
    }
    const bodyEnd = bodyStart + szInfo.size;
    if (idInfo.id === 0x1549a966 && bodyEnd <= headBuf.byteLength) {
      let ip = bodyStart;
      while (ip < bodyEnd) {
        const iid = readEbmlVintIdLocal(headBuf, ip, bodyEnd);
        if (!iid) break;
        const isz = readEbmlVintSizeLocal(headBuf, ip + iid.length, bodyEnd);
        if (!isz || isz.unknown) break;
        const ibS = ip + iid.length + isz.length;
        const ibE = Math.min(bodyEnd, ibS + isz.size);
        if (iid.id === 0x2ad7b1) {
          const val = readEbmlUintLocal(headBuf, ibS, ibE);
          if (val > 0) timestampScaleNs = val;
        } else if (iid.id === 0x4489) {
          const len = ibE - ibS;
          const dv = new DataView(headBuf.buffer, headBuf.byteOffset + ibS, len);
          if (len === 4) {
            const f32 = dv.getFloat32(0, false);
            if (Number.isFinite(f32) && f32 > 0) ebmlDurationTicks = f32;
          } else if (len === 8) {
            const f64 = dv.getFloat64(0, false);
            if (Number.isFinite(f64) && f64 > 0) ebmlDurationTicks = f64;
          }
        }
        ip = ibE;
      }
    } else if (idInfo.id === 0x1654ae6b && bodyEnd <= headBuf.byteLength) {
      if (!initEnd) initEnd = bodyEnd;
    } else if (idInfo.id === 0x1f43b675) {
      if (!initEnd) initEnd = pos;
      break;
    }
    if (bodyEnd > headBuf.byteLength) break;
    pos = bodyEnd;
  }

  if (!initEnd) initEnd = Math.min(headBuf.byteLength, declaredInitEnd > 0 ? declaredInitEnd + 1 : 4096);
  const initBytes = headBuf.slice(0, initEnd);
  const ebmlDurSec = ebmlDurationTicks > 0 ? ebmlDurationTicks * (timestampScaleNs / 1e9) : 0;
  const fallbackDurSec =
    Number(format.approxDurationMs) > 0
      ? Number(format.approxDurationMs) / 1000
      : ebmlDurSec;

  let cuesBuf = null;
  let cuesStart = 0;
  let cuesEnd = 0;
  if (declaredIdxEnd > declaredIdxStart) {
    if (declaredIdxEnd + 1 <= headBuf.byteLength) {
      cuesBuf = headBuf;
      cuesStart = declaredIdxStart;
      cuesEnd = declaredIdxEnd + 1;
    } else {
      cuesBuf = await fetchExactByteRange(format.url, declaredIdxStart, declaredIdxEnd, { fetchFn, signal });
      cuesStart = 0;
      cuesEnd = cuesBuf.byteLength;
    }
    const cid = readEbmlVintIdLocal(cuesBuf, cuesStart, cuesEnd);
    if (cid && cid.id === 0x1c53bb6b) {
      const csz = readEbmlVintSizeLocal(cuesBuf, cuesStart + cid.length, cuesEnd);
      if (csz) cuesStart += cid.length + csz.length;
    }
  }

  let parsed = { segments: [], durationSec: fallbackDurSec, timescale: 1000 };
  if (cuesBuf && cuesEnd > cuesStart) {
    parsed = parseWebmCuesIndex({
      segmentDataOffset,
      timestampScaleNs,
      cuesBuf,
      cuesStart,
      cuesEnd,
      totalContentLength: Number(format.contentLength) || 0,
      fallbackDurationSec: fallbackDurSec,
    });
  }

  if (parsed.segments.length === 0 && Number(format.contentLength) > initEnd) {
    parsed.segments = [
      {
        index: 0,
        startSec: 0,
        endSec: fallbackDurSec || 3600,
        byteStart: initEnd,
        byteEnd: Number(format.contentLength) - 1,
        size: Number(format.contentLength) - initEnd,
      },
    ];
  }

  return {
    container: 'webm',
    initBytes,
    segments: parsed.segments,
    durationSec: parsed.durationSec,
    timescale: parsed.timescale,
  };
}

export async function fetchDashTrackIndex(format, { fetchFn = fetch, signal } = {}) {
  if (!format?.url) throw new Error('Formato DASH sem URL.');
  if (format.container === 'webm') {
    return await fetchWebmDashTrackIndex(format, { fetchFn, signal });
  }
  const declaredIndexEnd = Number(format.indexRange?.end) || 0;
  const declaredInitEnd = Number(format.initRange?.end) || 0;
  let targetEnd = Math.max(declaredIndexEnd, declaredInitEnd > 0 ? declaredInitEnd + 4096 : 0, 32767);
  if (format.contentLength > 0) {
    targetEnd = Math.min(targetEnd, format.contentLength - 1);
  }

  let buf = await fetchExactByteRange(format.url, 0, targetEnd, { fetchFn, signal });
  let boxes = parseBoxes(buf);
  let moov = findBox(boxes, 'moov');
  let sidx = findBox(boxes, 'sidx');

  // If moov or sidx extends beyond the initial 32 KB probe (e.g. large moov > 32 KB), extend probe up to 512 KB
  if ((!moov || !sidx) && buf.byteLength >= 16) {
    const MAX_INDEX_PROBE = 512 * 1024;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let pos = 0;
    while (pos + 8 <= buf.byteLength) {
      const sz = view.getUint32(pos, false);
      const typ = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
      if ((typ === 'moov' || typ === 'sidx') && sz >= 8 && pos + sz > buf.byteLength) {
        const wantEnd = Math.min(
          format.contentLength > 0 ? format.contentLength - 1 : MAX_INDEX_PROBE - 1,
          MAX_INDEX_PROBE - 1,
          typ === 'moov' ? pos + sz + 16383 : pos + sz - 1
        );
        if (wantEnd >= buf.byteLength) {
          const extra = await fetchExactByteRange(format.url, buf.byteLength, wantEnd, { fetchFn, signal });
          if (extra.byteLength > 0) {
            buf = concatBytes([buf, extra]);
            boxes = parseBoxes(buf);
            moov = findBox(boxes, 'moov');
            sidx = findBox(boxes, 'sidx');
          }
        }
        break;
      }
      if (!sz || sz < 8 || pos + sz > buf.byteLength) break;
      pos += sz;
    }
  }

  const initEnd =
    declaredInitEnd > 0 && declaredInitEnd + 1 <= buf.byteLength
      ? declaredInitEnd + 1
      : moov
        ? moov.end
        : 0;
  if (initEnd <= 0) {
    throw new Error('Cabeçalho de inicialização MP4 (moov) não encontrado.');
  }
  const initBytes = buf.slice(0, initEnd);
  const sidxStart = sidx ? sidx.start : (Number(format.indexRange?.start) || 0);
  const sidxEnd = sidx ? sidx.end : (declaredIndexEnd > sidxStart ? Math.min(buf.byteLength, declaredIndexEnd + 1) : 0);
  const parsed = sidxEnd > sidxStart ? parseSidxBox(buf, sidxStart, sidxEnd) : { timescale: 0, durationSec: 0, segments: [] };

  return {
    initBytes,
    segments: parsed.segments,
    durationSec: parsed.durationSec,
    timescale: parsed.timescale,
  };
}

function isSegmentBuffered(sb, seg, mustCoverTime = null) {
  if (!sb || !seg) return false;
  try {
    const mid = (seg.startSec + seg.endSec) / 2;
    const needCover =
      mustCoverTime !== null &&
      Number.isFinite(mustCoverTime) &&
      mustCoverTime >= seg.startSec &&
      mustCoverTime < seg.endSec;
    const ranges = sb.buffered;
    for (let i = 0; i < ranges.length; i++) {
      const rStart = ranges.start(i);
      const rEnd = ranges.end(i);
      if (mid >= rStart - 0.15 && mid <= rEnd + 0.15) {
        if (!needCover || (mustCoverTime >= rStart - 0.15 && mustCoverTime <= rEnd + 0.15)) {
          return true;
        }
      }
    }
  } catch {
    // ignore
  }
  return false;
}

function isTimeInBuffered(ranges, t) {
  if (!ranges) return false;
  try {
    for (let i = 0; i < ranges.length; i++) {
      if (t >= ranges.start(i) - 0.1 && t <= ranges.end(i) + 0.1) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function attachYouTubeDashMse(
  videoEl,
  { videoFormat, audioFormat = null, fetchFn = fetch, onRefreshFormats = null, onError } = {}
) {
  if (typeof MediaSource !== 'function' || !videoEl || !videoFormat?.url) {
    onError?.(new Error('MediaSource indisponível neste navegador.'));
    return () => {};
  }

  let curVideoFormat = videoFormat;
  let curAudioFormat = audioFormat;
  const ms = new MediaSource();
  const objectUrl = URL.createObjectURL(ms);
  let destroyed = false;
  let seekEpoch = 0;
  let activeAbort = null;
  let seekDebounceTimer = null;
  let refreshAttempted = false;
  let pumping = false;
  let pumpAgain = false;
  let switchingAudio = false;
  let vTrack = null;
  let aTrack = null;
  const listeners = [];

  const listen = (target, ev, fn) => {
    target.addEventListener(ev, fn);
    listeners.push(() => target.removeEventListener(ev, fn));
  };

  const fail = (err) => {
    if (destroyed) return;
    onError?.(err);
  };

  const isAbortLike = (err, signal = null, epoch = null) =>
    Boolean(
      destroyed ||
        signal?.aborted ||
        err?.name === 'AbortError' ||
        (typeof epoch === 'number' && epoch !== seekEpoch)
    );

  const isHttpAuthOrExpiredError = (err) =>
    /\bHTTP (?:401|403|410)\b/i.test(String(err?.message || err || ''));

  const tryRefreshFormatsOnce = async () => {
    if (refreshAttempted || typeof onRefreshFormats !== 'function' || destroyed) return false;
    refreshAttempted = true;
    try {
      const refreshed = await onRefreshFormats();
      if (destroyed || !refreshed?.videoFormat?.url) return false;
      curVideoFormat = refreshed.videoFormat;
      if (vTrack) vTrack.format = refreshed.videoFormat;
      if (refreshed.audioFormat?.url) {
        curAudioFormat = refreshed.audioFormat;
        if (aTrack) aTrack.format = refreshed.audioFormat;
      }
      return true;
    } catch {
      return false;
    }
  };

  const waitUpdateEnd = (sb) => {
    if (!sb || !sb.updating) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        sb.removeEventListener('updateend', done);
        sb.removeEventListener('error', done);
        resolve();
      };
      sb.addEventListener('updateend', done, { once: true });
      sb.addEventListener('error', done, { once: true });
    });
  };

  const removeRangeSafe = async (sb, startSec, endSec) => {
    if (!sb || destroyed || ms.readyState === 'closed' || endSec <= startSec + 0.5) return;
    await waitUpdateEnd(sb);
    if (destroyed || ms.readyState === 'closed') return;
    try {
      sb.remove(startSec, endSec);
      await waitUpdateEnd(sb);
    } catch {
      // ignore
    }
  };

  const appendSafe = async (sb, bytes) => {
    if (!sb || !bytes || bytes.byteLength === 0 || destroyed || ms.readyState === 'closed') return;
    await waitUpdateEnd(sb);
    if (destroyed || ms.readyState === 'closed') return;
    try {
      sb.appendBuffer(bytes);
      await waitUpdateEnd(sb);
    } catch (err) {
      if (err?.name === 'QuotaExceededError') {
        const cur = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
        if (cur > 15) {
          await removeRangeSafe(sb, 0, cur - 10);
          if (destroyed || ms.readyState === 'closed') return;
          sb.appendBuffer(bytes);
          await waitUpdateEnd(sb);
          return;
        }
        try {
          if (sb.buffered.length > 0) {
            const bufEnd = sb.buffered.end(sb.buffered.length - 1);
            if (bufEnd > cur + 30) {
              await removeRangeSafe(sb, cur + 25, bufEnd + 1);
              if (destroyed || ms.readyState === 'closed') return;
              sb.appendBuffer(bytes);
              await waitUpdateEnd(sb);
              return;
            }
          }
        } catch {
          // rethrow original error
        }
      }
      throw err;
    }
  };

  const findNextBatch = (track, fromTime, horizon) => {
    if (!track || !track.sb || !track.segments.length) return null;
    const segs = track.segments;
    let firstIdx = -1;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.endSec <= fromTime) continue;
      if (seg.startSec > horizon) break;
      const buffered = isSegmentBuffered(track.sb, seg, fromTime);
      if (track.appended.has(i) && buffered) continue;
      if (buffered) {
        track.appended.add(i);
        continue;
      }
      firstIdx = i;
      break;
    }
    if (firstIdx === -1) return null;

    const batch = [segs[firstIdx]];
    let totalBytes = segs[firstIdx].size;
    const maxBatchBytes = 1500 * 1024;
    for (let j = firstIdx + 1; j < segs.length && batch.length < 3; j++) {
      const prev = batch[batch.length - 1];
      const next = segs[j];
      if (next.startSec > horizon) break;
      if (next.byteStart !== prev.byteEnd + 1) break;
      if (totalBytes + next.size > maxBatchBytes) break;
      if (isSegmentBuffered(track.sb, next)) break;
      batch.push(next);
      totalBytes += next.size;
    }
    return {
      indices: batch.map((s) => s.index),
      byteStart: batch[0].byteStart,
      byteEnd: batch[batch.length - 1].byteEnd,
      startSec: batch[0].startSec,
    };
  };

  const isTrackFinished = (track) => {
    if (!track || !track.segments.length) return true;
    const last = track.segments[track.segments.length - 1];
    return track.appended.has(last.index) || isSegmentBuffered(track.sb, last);
  };

  const pruneBackBuffer = async (track, curTime) => {
    if (!track?.sb || videoEl.seeking || curTime < 90 || destroyed || ms.readyState !== 'open') return;
    const pruneTo = curTime - 60;
    try {
      if (track.sb.buffered.length > 0 && track.sb.buffered.start(0) < pruneTo - 10) {
        await removeRangeSafe(track.sb, 0, pruneTo);
        for (const seg of track.segments) {
          if (seg.startSec < pruneTo) track.appended.delete(seg.index);
        }
      }
    } catch {
      // ignore
    }
  };

  const pump = async () => {
    if (destroyed || switchingAudio || ms.readyState === 'closed' || !vTrack) return;
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        const myEpoch = seekEpoch;
        const cur = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
        const horizon = cur + 22;

        if (!videoEl.seeking) {
          await pruneBackBuffer(vTrack, cur);
          if (aTrack) await pruneBackBuffer(aTrack, cur);
          if (destroyed || myEpoch !== seekEpoch) {
            pumpAgain = !destroyed;
            continue;
          }
        }

        const vBatch = findNextBatch(vTrack, cur, horizon);
        const aBatch = aTrack ? findNextBatch(aTrack, cur, horizon) : null;

        if (!vBatch && !aBatch) {
          const allRemainingBuffered =
            !findNextBatch(vTrack, cur, Infinity) &&
            (!aTrack || !findNextBatch(aTrack, cur, Infinity));
          if (
            !videoEl.seeking &&
            allRemainingBuffered &&
            isTrackFinished(vTrack) &&
            isTrackFinished(aTrack) &&
            ms.readyState === 'open'
          ) {
            await waitUpdateEnd(vTrack.sb);
            if (aTrack?.sb) await waitUpdateEnd(aTrack.sb);
            if (!destroyed && ms.readyState === 'open') {
              try {
                ms.endOfStream();
              } catch {
                // ignore
              }
            }
          }
          break;
        }

        // Load whichever track is behind in timeline first (or audio first at equal start)
        const loadAudio = Boolean(aBatch && (!vBatch || aBatch.startSec <= vBatch.startSec));
        const targetTrack = loadAudio ? aTrack : vTrack;
        const batch = loadAudio ? aBatch : vBatch;

        const ac = new AbortController();
        activeAbort = ac;
        let bytes;
        try {
          bytes = await fetchExactByteRange(targetTrack.format.url, batch.byteStart, batch.byteEnd, {
            fetchFn,
            signal: ac.signal,
          });
        } catch (err) {
          if (isAbortLike(err, ac.signal, myEpoch)) {
            pumpAgain = !destroyed;
            continue;
          }
          if (isHttpAuthOrExpiredError(err) && (await tryRefreshFormatsOnce())) {
            pumpAgain = !destroyed;
            continue;
          }
          throw err;
        } finally {
          if (activeAbort === ac) activeAbort = null;
        }

        if (destroyed || myEpoch !== seekEpoch || ms.readyState === 'closed') {
          pumpAgain = !destroyed;
          continue;
        }

        await appendSafe(targetTrack.sb, bytes);
        for (const idx of batch.indices) targetTrack.appended.add(idx);
        pumpAgain = true;
      } while (pumpAgain && !destroyed && ms.readyState !== 'closed');
    } catch (err) {
      if (!destroyed && err?.name !== 'AbortError') {
        fail(err);
      }
    } finally {
      pumping = false;
      if (pumpAgain && !destroyed && ms.readyState !== 'closed') {
        pump();
      }
    }
  };

  listen(ms, 'sourceopen', async () => {
    if (destroyed) return;
    const ac = new AbortController();
    activeAbort = ac;
    try {
      const fetchIndexes = () =>
        Promise.all([
          fetchDashTrackIndex(curVideoFormat, { fetchFn, signal: ac.signal }),
          curAudioFormat?.url
            ? fetchDashTrackIndex(curAudioFormat, { fetchFn, signal: ac.signal })
            : Promise.resolve(null),
        ]);

      let vIdx;
      let aIdx;
      try {
        [vIdx, aIdx] = await fetchIndexes();
      } catch (err) {
        if (isAbortLike(err, ac.signal)) return;
        if (isHttpAuthOrExpiredError(err) && (await tryRefreshFormatsOnce())) {
          [vIdx, aIdx] = await fetchIndexes();
        } else {
          throw err;
        }
      }
      if (activeAbort === ac) activeAbort = null;
      if (destroyed || ms.readyState !== 'open') return;
      if (!vIdx.segments.length) {
        throw new Error('Índice de segmentos (sidx) indisponível para reprodução.');
      }

      const dur = Math.max(vIdx.durationSec || 0, aIdx?.durationSec || 0);
      if (dur > 0 && Number.isFinite(dur)) {
        try {
          ms.duration = dur;
        } catch {
          // ignore
        }
      }

      const vMime = curVideoFormat.fullMimeType || 'video/mp4; codecs="avc1.640028"';
      if (!MediaSource.isTypeSupported(vMime)) {
        throw new Error(`Codec não suportado no player: ${vMime}`);
      }
      const vSb = ms.addSourceBuffer(vMime);
      let aSb = null;
      if (aIdx && aIdx.segments.length > 0) {
        const aMime = curAudioFormat.fullMimeType || 'audio/mp4; codecs="mp4a.40.2"';
        if (MediaSource.isTypeSupported(aMime)) {
          aSb = ms.addSourceBuffer(aMime);
        }
      }

      await appendSafe(vSb, vIdx.initBytes);
      if (aSb && aIdx) await appendSafe(aSb, aIdx.initBytes);
      if (destroyed) return;

      vTrack = { format: curVideoFormat, sb: vSb, segments: vIdx.segments, appended: new Set() };
      aTrack = aSb && aIdx ? { format: curAudioFormat, sb: aSb, segments: aIdx.segments, appended: new Set() } : null;

      pump();
    } catch (err) {
      if (!isAbortLike(err, ac.signal)) {
        fail(err);
      }
    } finally {
      if (activeAbort === ac) activeAbort = null;
    }
  });

  listen(videoEl, 'timeupdate', () => {
    if (!destroyed) pump();
  });
  listen(videoEl, 'waiting', () => {
    if (!destroyed) pump();
  });
  listen(videoEl, 'play', () => {
    if (!destroyed) pump();
  });
  listen(videoEl, 'seeking', () => {
    if (destroyed) return;
    const t = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
    if (!isTimeInBuffered(videoEl.buffered, t)) {
      seekEpoch++;
      try {
        activeAbort?.abort();
      } catch {
        // ignore
      }
      if (seekDebounceTimer) clearTimeout(seekDebounceTimer);
      seekDebounceTimer = setTimeout(() => {
        seekDebounceTimer = null;
        if (!destroyed) pump();
      }, 35);
      return;
    }
    pump();
  });

  videoEl.src = objectUrl;

  const cleanup = () => {
    destroyed = true;
    seekEpoch++;
    if (seekDebounceTimer) {
      clearTimeout(seekDebounceTimer);
      seekDebounceTimer = null;
    }
    try {
      activeAbort?.abort();
    } catch {
      // ignore
    }
    activeAbort = null;
    for (const unsub of listeners) unsub();
    try {
      if (ms.readyState === 'open') ms.endOfStream();
    } catch {
      // ignore
    }
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // ignore
    }
  };

  cleanup.setAudioFormat = async (nextAudioFormat) => {
    if (destroyed || !nextAudioFormat?.url || !aTrack?.sb || ms.readyState === 'closed') {
      return false;
    }
    if (aTrack.format?.url === nextAudioFormat.url) return true;
    const nextMime = nextAudioFormat.fullMimeType || 'audio/mp4; codecs="mp4a.40.2"';
    if (typeof MediaSource.isTypeSupported === 'function' && !MediaSource.isTypeSupported(nextMime)) {
      return false;
    }
    seekEpoch++;
    const switchEpoch = seekEpoch;
    switchingAudio = true;
    try {
      activeAbort?.abort();
    } catch {
      // ignore
    }
    const switchAc = new AbortController();
    activeAbort = switchAc;
    const prevAudioTrack = aTrack;
    let clearedPrevBuffer = false;
    try {
      const nextAIdx = await fetchDashTrackIndex(nextAudioFormat, { fetchFn, signal: switchAc.signal });
      if (destroyed || switchEpoch !== seekEpoch || ms.readyState === 'closed' || !nextAIdx?.segments?.length) {
        return false;
      }
      await waitUpdateEnd(aTrack.sb);
      const ranges = aTrack.sb.buffered;
      const toRemove = [];
      for (let i = 0; i < ranges.length; i++) {
        toRemove.push([ranges.start(i), ranges.end(i)]);
      }
      for (const [s, e] of toRemove) {
        clearedPrevBuffer = true;
        await removeRangeSafe(aTrack.sb, Math.max(0, s), e + 0.5);
      }
      if (destroyed || switchEpoch !== seekEpoch || ms.readyState === 'closed') return false;
      if (typeof aTrack.sb.changeType === 'function') {
        try {
          aTrack.sb.changeType(nextMime);
        } catch {
          // Same codec/container works without changeType
        }
      }
      await appendSafe(aTrack.sb, nextAIdx.initBytes);
      if (destroyed || switchEpoch !== seekEpoch || ms.readyState === 'closed') return false;
      aTrack = {
        format: nextAudioFormat,
        sb: aTrack.sb,
        segments: nextAIdx.segments,
        appended: new Set(),
      };
      switchingAudio = false;
      await pump();
      return true;
    } catch {
      if (clearedPrevBuffer && !destroyed && switchEpoch === seekEpoch && ms.readyState !== 'closed' && prevAudioTrack) {
        try {
          prevAudioTrack.appended.clear();
          const prevMime = prevAudioTrack.format?.mimeType || '';
          if (prevMime && typeof prevAudioTrack.sb.changeType === 'function') {
            try { prevAudioTrack.sb.changeType(prevMime); } catch { /* ignore */ }
          }
          aTrack = prevAudioTrack;
          switchingAudio = false;
          const prevIdx = await fetchDashTrackIndex(prevAudioTrack.format, { fetchFn });
          if (!destroyed && switchEpoch === seekEpoch && ms.readyState !== 'closed' && prevIdx?.initBytes) {
            await appendSafe(prevAudioTrack.sb, prevIdx.initBytes);
            await pump();
          }
        } catch {
          // best-effort recovery
        }
      }
      return false;
    } finally {
      if (activeAbort === switchAc) activeAbort = null;
      if (switchEpoch === seekEpoch) switchingAudio = false;
    }
  };

  return cleanup;
}

function selectOverlappingSegments(segments, startSec, endSec, { dropTinyTail = false } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const chosen = segments.filter((s) => s.endSec > startSec && s.startSec < endSec);
  if (
    dropTinyTail &&
    chosen.length > 1 &&
    (endSec - chosen[chosen.length - 1].startSec) < 0.45 &&
    (chosen[chosen.length - 1].startSec - startSec) >= 1.5
  ) {
    chosen.pop();
  }
  if (chosen.length > 0) return chosen;
  // Fallback to closest single segment
  let best = segments[0];
  let bestDist = Infinity;
  for (const s of segments) {
    const d = Math.abs(s.startSec - startSec);
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return best ? [best] : [];
}

export async function downloadYouTubeVodClipRange(
  info,
  presetKey = 'best',
  {
    startSec = 0,
    endSec = 0,
    audioTrackId = '',
    fetchFn = fetch,
    ensureMediaDnrRule = null,
    onRefreshInfo = null,
    signal,
    onProgress,
    onChunk,
    onUpdateInitChunk = null,
  } = {}
) {
  if (!info?.ok || typeof onChunk !== 'function') {
    throw new Error('Dados do vídeo indisponíveis para recortar trecho.');
  }

  let curInfo = info;
  let infoRefreshed = false;
  const runWithInfoRefresh = async (fn) => {
    try {
      return await fn(curInfo);
    } catch (err) {
      if (!infoRefreshed && typeof onRefreshInfo === 'function' && isExpiredStreamError(err)) {
        infoRefreshed = true;
        const fresh = await onRefreshInfo().catch(() => null);
        if (fresh?.ok) {
          curInfo = fresh;
          if (typeof ensureMediaDnrRule === 'function') {
            await ensureMediaDnrRule(curInfo.clientUsed || 'visionos');
          }
          return await fn(curInfo);
        }
      }
      throw err;
    }
  };

  if (typeof ensureMediaDnrRule === 'function') {
    await ensureMediaDnrRule(curInfo.clientUsed || 'visionos');
  }

  const clipStart = Math.max(0, Number(startSec) || 0);
  const clipEnd = Math.max(clipStart + 1, Number(endSec) || clipStart + 5);
  const pickFormats = (vodInfo) => {
    const c = pickYouTubeVodStream(vodInfo, presetKey, audioTrackId);
    if (!c) throw new Error('Qualidade selecionada indisponível para recorte.');
    const selTrack = resolveYouTubeAudioTrack(vodInfo, audioTrackId);
    const preferredAudio = selTrack
      ? (selTrack.mp4Audio || selTrack.bestAudio || null)
      : (vodInfo.mp4Audio || vodInfo.bestAudio || null);
    return { choice: c, preferredAudio };
  };
  const { choice, preferredAudio } = pickFormats(curInfo);

  let writtenBytes = 0;
  const emitOut = async (chunk) => {
    if (!chunk || chunk.byteLength === 0) return;
    writtenBytes += chunk.byteLength;
    await onChunk(chunk);
  };

  if (choice.audioOnly) {
    let audioFmt = preferredAudio || choice.audio;
    if (!audioFmt?.url || (audioFmt.container !== 'mp4' && audioFmt.container !== 'webm')) {
      throw new Error('Recorte de áudio requer faixa MP4/M4A ou WebM/Opus com índice.');
    }
    const expectedAudioItag = audioFmt.itag;
    const expectedAudioContainer = audioFmt.container;
    const expectedAudioLength = Number(audioFmt.contentLength) || 0;
    const verifyAudioFmtStable = (cand) => {
      if (!cand?.url) throw new Error('Faixa de áudio indisponível após atualização de URL.');
      if (cand.container !== expectedAudioContainer) {
        throw new Error('Contêiner de áudio mudou após atualização de URL.');
      }
      if (expectedAudioItag !== undefined && expectedAudioItag !== null && cand.itag !== expectedAudioItag) {
        throw new Error('Qualidade de áudio mudou após atualização de URL.');
      }
      const candLen = Number(cand.contentLength) || 0;
      if (expectedAudioLength > 0 && candLen > 0 && candLen !== expectedAudioLength) {
        throw new Error('Tamanho da faixa de áudio mudou após atualização de URL.');
      }
    };
    const aIdx = await runWithInfoRefresh((inf) => {
      const p = pickFormats(inf);
      const cand = p.preferredAudio || p.choice.audio;
      verifyAudioFmtStable(cand);
      audioFmt = cand;
      return fetchDashTrackIndex(audioFmt, { fetchFn, signal });
    });
    const aSegs = selectOverlappingSegments(aIdx.segments, clipStart, clipEnd);
    if (aSegs.length === 0) throw new Error('Nenhum segmento de áudio encontrado para este trecho.');

    const totalBytes = aSegs.reduce((sum, s) => sum + Math.max(0, s.byteEnd - s.byteStart + 1), 0);
    if (audioFmt.container === 'webm') {
      const webmTx = createWebmTrackTransmuxer('audio');
      const aMux = createAudioOnlyFmp4Muxer({ minSec: clipStart, maxSec: clipEnd });
      const initRes = webmTx.push(aIdx.initBytes);
      if (initRes.unsupported || !initRes.init || !aMux.setAudioInit(initRes.init)) {
        throw new Error('Codec de áudio WebM não suportado para recorte.');
      }
      let loadedBytes = 0;
      const MAX_AUDIO_BATCH_BYTES = 4 * 1024 * 1024;
      let idx = 0;
      while (idx < aSegs.length) {
        const batchStart = aSegs[idx].byteStart;
        let batchEnd = aSegs[idx].byteEnd;
        idx++;
        while (
          idx < aSegs.length &&
          aSegs[idx].byteStart === batchEnd + 1 &&
          (aSegs[idx].byteEnd - batchStart + 1) <= MAX_AUDIO_BATCH_BYTES
        ) {
          batchEnd = aSegs[idx].byteEnd;
          idx++;
        }
        const rawBatch = await runWithInfoRefresh((inf) => {
          const p = pickFormats(inf);
          const cand = p.preferredAudio || p.choice.audio;
          verifyAudioFmtStable(cand);
          audioFmt = cand;
          return fetchExactByteRange(audioFmt.url, batchStart, batchEnd, {
            fetchFn,
            signal,
            maxStep: AUDIO_CHUNK_BYTES,
          });
        });
        loadedBytes += rawBatch.byteLength;
        const txRes = webmTx.push(rawBatch);
        for (const frag of txRes.fragments || []) {
          for (const out of aMux.pushAudioSegment(frag)) await emitOut(out);
        }
        if (typeof onProgress === 'function') {
          const pct = totalBytes > 0 ? Math.min(98, Math.round((loadedBytes / totalBytes) * 98)) : 50;
          onProgress({ loadedBytes, totalBytes, percent: pct });
        }
      }
      const flushed = webmTx.flush();
      for (const frag of flushed.fragments || []) {
        for (const out of aMux.pushAudioSegment(frag)) await emitOut(out);
      }
      for (const out of aMux.flushPending()) await emitOut(out);
      if (writtenBytes === 0) {
        throw new Error('Fragmentos de áudio WebM inválidos neste trecho.');
      }
      if (typeof onProgress === 'function') {
        onProgress({ loadedBytes: totalBytes, totalBytes, percent: 100 });
      }
      return {
        writtenBytes,
        ext: 'm4a',
        mimeType: 'audio/mp4',
        actualStartSec: clipStart,
        actualEndSec: clipEnd,
        hasAudioTrack: true,
      };
    }

    const parsedInit = parseInitSegment(aIdx.initBytes);
    const header = buildAudioOnlyInit(parsedInit);
    let offset = header.byteLength;
    let headerEmitted = false;
    let firstTfdt = null;
    const indexEntries = [];
    let seq = 1;
    let loadedBytes = 0;

    // Stream segments in bounded batches (<= 4 MB) to avoid buffering long audio clips in RAM
    const MAX_AUDIO_BATCH_BYTES = 4 * 1024 * 1024;
    let idx = 0;
    while (idx < aSegs.length) {
      const batchStart = aSegs[idx].byteStart;
      let batchEnd = aSegs[idx].byteEnd;
      idx++;
      while (
        idx < aSegs.length &&
        aSegs[idx].byteStart === batchEnd + 1 &&
        (aSegs[idx].byteEnd - batchStart + 1) <= MAX_AUDIO_BATCH_BYTES
      ) {
        batchEnd = aSegs[idx].byteEnd;
        idx++;
      }

      const rawBatch = await runWithInfoRefresh((inf) => {
        const p = pickFormats(inf);
        const cand = p.preferredAudio || p.choice.audio;
        verifyAudioFmtStable(cand);
        audioFmt = cand;
        return fetchExactByteRange(audioFmt.url, batchStart, batchEnd, {
          fetchFn,
          signal,
          maxStep: AUDIO_CHUNK_BYTES,
        });
      });
      loadedBytes += rawBatch.byteLength;

      const rawFrags = extractFragments(rawBatch);
      for (const rawFrag of rawFrags) {
        const trimmed = trimMp4AudioFragment(rawFrag, parsedInit, {
          minSec: clipStart,
          maxSec: clipEnd,
        });
        if (!trimmed) continue;
        if (!headerEmitted) {
          await emitOut(header);
          headerEmitted = true;
          firstTfdt = readFragmentDecodeTime(trimmed.moof) || 0n;
        }
        const rawT = readFragmentDecodeTime(trimmed.moof);
        const rebased = rawT !== null ? (rawT >= firstTfdt ? rawT - firstTfdt : 0n) : 0n;
        indexEntries.push({ time: rebased, moofOffset: BigInt(offset) });
        const patched = patchFragment(trimmed.moof, trimmed.mdat, {
          trackId: 1,
          seqNum: seq++,
          rebaseTicks: firstTfdt,
          moofFileOffset: offset,
        });
        offset += patched.byteLength;
        await emitOut(patched);
      }

      if (typeof onProgress === 'function') {
        const pct = totalBytes > 0 ? Math.min(98, Math.round((loadedBytes / totalBytes) * 98)) : 50;
        onProgress({ loadedBytes, totalBytes, percent: pct });
      }
    }

    if (!headerEmitted || indexEntries.length === 0) {
      throw new Error('Fragmentos de áudio inválidos neste trecho.');
    }
    await emitOut(buildMfraBox(indexEntries, []));
    if (typeof onProgress === 'function') {
      onProgress({ loadedBytes: totalBytes, totalBytes, percent: 100 });
    }
    return {
      writtenBytes,
      ext: 'm4a',
      mimeType: 'audio/mp4',
      actualStartSec: parsedInit.timescale > 0 ? Number(firstTfdt || 0n) / parsedInit.timescale : aSegs[0].startSec,
      actualEndSec: clipEnd,
      hasAudioTrack: true,
    };
  }

  // Video + Audio clip: prefer MP4 format with sidx at requested height (or nearest <= height)
  const resolveClipVideoAndAudio = (vodInfo) => {
    const p = pickFormats(vodInfo);
    let vf = p.choice.video;
    if (vf.container !== 'mp4' && vodInfo.mp4VideosByHeight) {
      const mp4H = Object.keys(vodInfo.mp4VideosByHeight)
        .map(Number)
        .filter((h) => Number.isFinite(h) && h > 0)
        .sort((a, b) => b - a);
      const fallbackH = mp4H.find((h) => h <= vf.height) || mp4H[mp4H.length - 1];
      if (fallbackH && vodInfo.mp4VideosByHeight[fallbackH]) {
        vf = vodInfo.mp4VideosByHeight[fallbackH];
      }
    }
    const af = vf.muxed ? null : (p.preferredAudio || p.choice.audio);
    return { videoFmt: vf, audioFmt: af };
  };

  let { videoFmt, audioFmt } = resolveClipVideoAndAudio(curInfo);
  if (!videoFmt?.url || videoFmt.container !== 'mp4') {
    throw new Error('Formato MP4 com índice (sidx) indisponível para recorte deste vídeo.');
  }

  const [vIdx, aIdx] = await runWithInfoRefresh((inf) => {
    const resolved = resolveClipVideoAndAudio(inf);
    videoFmt = resolved.videoFmt;
    audioFmt = resolved.audioFmt;
    return Promise.all([
      fetchDashTrackIndex(videoFmt, { fetchFn, signal }),
      audioFmt?.url && (audioFmt.container === 'mp4' || audioFmt.container === 'webm')
        ? fetchDashTrackIndex(audioFmt, { fetchFn, signal }).catch(() => null)
        : Promise.resolve(null),
    ]);
  });

  const vSegs = selectOverlappingSegments(vIdx.segments, clipStart, clipEnd, { dropTinyTail: true });
  if (vSegs.length === 0) throw new Error('Nenhum segmento de vídeo encontrado para este trecho.');

  const actualStartSec = vSegs[0].startSec;
  const actualEndSec = vSegs[vSegs.length - 1].endSec;
  const aSegs = aIdx ? selectOverlappingSegments(aIdx.segments, actualStartSec, actualEndSec) : [];

  const hasAudio = Boolean(aIdx && aSegs.length > 0);
  const audioContainer = hasAudio ? (audioFmt?.container === 'webm' ? 'webm' : 'mp4') : '';
  const muxer = createMseMuxer({
    videoContainer: 'mp4',
    audioContainer,
    hasAudio,
    maxEndSec: actualEndSec,
  });

  for (const out of muxer.pushVideo(vIdx.initBytes)) await emitOut(out);
  if (hasAudio) {
    for (const out of muxer.pushAudio(aIdx.initBytes)) await emitOut(out);
  }

  const vStartByte = vSegs[0].byteStart;
  const vEndByte = vSegs[vSegs.length - 1].byteEnd;
  const vSpan = vEndByte - vStartByte + 1;
  const aStartByte = hasAudio ? aSegs[0].byteStart : 0;
  const aEndByte = hasAudio ? aSegs[aSegs.length - 1].byteEnd : -1;
  const aSpan = hasAudio ? aEndByte - aStartByte + 1 : 0;
  const totalBytes = vSpan + aSpan;

  let vCursor = vStartByte;
  let aCursor = aStartByte;
  let vDone = false;
  let aDone = !hasAudio;

  const origVideoItag = Number(videoFmt?.itag) || 0;
  const origVideoLen = Number(videoFmt?.contentLength) || 0;
  const origAudioItag = Number(audioFmt?.itag) || 0;
  const origAudioLen = Number(audioFmt?.contentLength) || 0;

  while (!vDone || !aDone) {
    const vRatio = vDone ? 1 : (vCursor - vStartByte) / Math.max(1, vSpan);
    const aRatio = aDone ? 1 : (aCursor - aStartByte) / Math.max(1, aSpan);
    const fetchAudioNext = !aDone && (vDone || (vCursor > vStartByte && aRatio <= vRatio + 0.05));

    if (fetchAudioNext) {
      const stepEnd = Math.min(aEndByte, aCursor + AUDIO_CHUNK_BYTES - 1);
      const res = await runWithInfoRefresh((inf) => {
        const resolved = resolveClipVideoAndAudio(inf);
        if (resolved.audioFmt?.url) {
          if (
            (origAudioItag > 0 && Number(resolved.audioFmt.itag) !== origAudioItag) ||
            (origAudioLen > 0 && Number(resolved.audioFmt.contentLength) > 0 && Number(resolved.audioFmt.contentLength) !== origAudioLen)
          ) {
            throw new Error('Faixa de áudio alterada durante a renovação da URL do YouTube.');
          }
          audioFmt = resolved.audioFmt;
        }
        return fetchRangeChunk(audioFmt.url, aCursor, stepEnd, { fetchFn, signal });
      });
      const wantAudioLen = aEndByte - aCursor + 1;
      const audioChunk = res.bytes.byteLength > wantAudioLen ? res.bytes.subarray(0, wantAudioLen) : res.bytes;
      if (audioChunk.byteLength > 0) {
        aCursor += audioChunk.byteLength;
        for (const out of muxer.pushAudio(audioChunk)) await emitOut(out);
      }
      aDone = res.done || aCursor > aEndByte || audioChunk.byteLength === 0;
    } else {
      const stepEnd = Math.min(vEndByte, vCursor + VIDEO_CHUNK_BYTES - 1);
      const res = await runWithInfoRefresh((inf) => {
        const resolved = resolveClipVideoAndAudio(inf);
        if (resolved.videoFmt?.url) {
          if (
            (origVideoItag > 0 && Number(resolved.videoFmt.itag) !== origVideoItag) ||
            (origVideoLen > 0 && Number(resolved.videoFmt.contentLength) > 0 && Number(resolved.videoFmt.contentLength) !== origVideoLen)
          ) {
            throw new Error('Faixa de vídeo alterada durante a renovação da URL do YouTube.');
          }
          videoFmt = resolved.videoFmt;
        }
        return fetchRangeChunk(videoFmt.url, vCursor, stepEnd, { fetchFn, signal });
      });
      const wantVideoLen = vEndByte - vCursor + 1;
      const videoChunk = res.bytes.byteLength > wantVideoLen ? res.bytes.subarray(0, wantVideoLen) : res.bytes;
      if (videoChunk.byteLength > 0) {
        vCursor += videoChunk.byteLength;
        for (const out of muxer.pushVideo(videoChunk)) await emitOut(out);
      }
      vDone = res.done || vCursor > vEndByte || videoChunk.byteLength === 0;
    }

    if (typeof onProgress === 'function') {
      const loaded = (vCursor - vStartByte) + (hasAudio ? aCursor - aStartByte : 0);
      onProgress({ loadedBytes: loaded, totalBytes, percent: Math.min(99, Math.round((loaded / Math.max(1, totalBytes)) * 100)) });
    }
  }

  for (const out of muxer.flush()) await emitOut(out);
  const updatedInit = muxer.getUpdatedInitSegment?.();
  if (updatedInit && updatedInit.byteLength > 0 && typeof onUpdateInitChunk === 'function') {
    await onUpdateInitChunk(updatedInit);
  }
  if (typeof onProgress === 'function') {
    onProgress({ loadedBytes: totalBytes, totalBytes, percent: 100 });
  }
  if (writtenBytes === 0) {
    throw new Error('Não foi possível montar o trecho MP4.');
  }
  return {
    writtenBytes,
    ext: 'mp4',
    mimeType: 'video/mp4',
    actualStartSec,
    actualEndSec,
    hasAudioTrack: Boolean(muxer.hasAudioTrack()),
  };
}
