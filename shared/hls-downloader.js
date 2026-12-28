import { createFmp4Muxer, createAudioOnlyFmp4Muxer, shiftFragmentDecodeTime } from './fmp4-muxer.js';
import { detectSegmentContainer, createTsToFmp4Transmuxer } from './ts-to-fmp4.js';
import { assertSafeMediaFetchUrl, safeMediaFetch, readBytesWithLimit, readTextWithLimit } from './tab-fetch.js';

function resolvePlaylistUrl(uri, baseUrl) {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return '';
  }
}

export function isValidRawTsPayload(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf || 0);
  if (bytes.byteLength < 16) return false;
  // Reject HTML / XML / JSON error documents saved as .ts
  let firstNonWs = 0;
  while (firstNonWs < Math.min(bytes.byteLength, 32) && (bytes[firstNonWs] === 0x20 || bytes[firstNonWs] === 0x09 || bytes[firstNonWs] === 0x0a || bytes[firstNonWs] === 0x0d)) {
    firstNonWs++;
  }
  const ch = bytes[firstNonWs];
  if (ch === 0x3c /* '<' */ || ch === 0x7b /* '{' */) return false;
  // MPEG-TS 188-byte sync pattern (0x47), ID3 tag, or ADTS AAC sync
  if (bytes[0] === 0x47 && (bytes.byteLength < 189 || bytes[188] === 0x47)) return true;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true; // ID3
  if (bytes[0] === 0xff && (bytes[1] & 0xf0) === 0xf0) return true; // ADTS
  const scanLimit = Math.min(bytes.byteLength - 189, 512);
  for (let i = 1; i <= scanLimit; i++) {
    if (bytes[i] === 0x47 && bytes[i + 188] === 0x47) return true;
  }
  return false;
}

function parseAttributes(attrStr) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[2];
  }
  return attrs;
}

function buildRangeHeader(byteRange) {
  if (!byteRange || typeof byteRange !== 'string') return null;
  const [lenStr, offStr] = byteRange.split('@');
  const len = parseInt(lenStr, 10);
  const offset = offStr === undefined || offStr === '' ? 0 : parseInt(offStr, 10);
  if (!Number.isFinite(len) || len <= 0 || !Number.isFinite(offset) || offset < 0) {
    return null;
  }
  return `bytes=${offset}-${offset + len - 1}`;
}

function pickAudioTrack(audioTracks, audioGroup) {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return null;
  const inGroup = audioGroup
    ? audioTracks.filter((t) => t.groupId === audioGroup)
    : [];
  const pool = inGroup.length > 0 ? inGroup : audioTracks;
  return (
    pool.find((t) => t.isDefault) ||
    pool.find((t) => t.autoselect) ||
    pool[0]
  );
}

function addUrlHostAndPrefix(urlStr, hostsSet, prefixesSet) {
  if (!urlStr || typeof urlStr !== 'string') return;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    const host = u.hostname.toLowerCase();
    if (host) hostsSet.add(host);
    const slashIdx = u.pathname.lastIndexOf('/');
    const dirPath = slashIdx >= 0 ? u.pathname.slice(0, slashIdx + 1) : '/';
    prefixesSet.add(`${u.origin}${dirPath}`);
  } catch {
    // ignore malformed URLs
  }
}

export function bufferStartsWithMp4Init(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf || 0);
  if (bytes.byteLength < 8) return false;
  const b4 = bytes[4];
  const b5 = bytes[5];
  const b6 = bytes[6];
  const b7 = bytes[7];
  // 'ftyp' or 'moov'
  return (
    (b4 === 0x66 && b5 === 0x74 && b6 === 0x79 && b7 === 0x70) ||
    (b4 === 0x6d && b5 === 0x6f && b6 === 0x6f && b7 === 0x76)
  );
}

export function parseMasterPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const streams = [];
  const audioTracks = [];
  let hasSeparateAudio = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE === 'AUDIO') {
        hasSeparateAudio = true;
        if (attrs.URI) {
          audioTracks.push({
            groupId: attrs['GROUP-ID'] || '',
            name: attrs.NAME || '',
            language: attrs.LANGUAGE || '',
            url: resolvePlaylistUrl(attrs.URI, baseUrl),
            isDefault: attrs.DEFAULT === 'YES',
            autoselect: attrs.AUTOSELECT === 'YES',
          });
        }
      }
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      for (let j = i + 1; j < lines.length; j++) {
        const cand = lines[j];
        if (!cand) continue;
        if (cand.startsWith('#EXT-X-STREAM-INF:') || cand.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
          break;
        }
        if (cand.startsWith('#')) continue;
        streams.push({
          url: resolvePlaylistUrl(cand, baseUrl),
          bandwidth: Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH']) || 0,
          resolution: attrs.RESOLUTION || '',
          audioGroup: attrs.AUDIO || '',
        });
        i = j;
        break;
      }
    }
  }

  streams.sort((a, b) => b.bandwidth - a.bandwidth);
  return { streams, audioTracks, hasSeparateAudio };
}

export function parseMediaPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const segments = [];
  const segmentDurations = [];
  const segmentByteRanges = [];
  const segmentDiscontinuities = [];
  const segmentInitUris = [];
  const segmentInitByteRanges = [];
  const segmentEncrypted = [];
  let firstInitUri = null;
  let firstInitByteRange = '';
  let currentInitUri = null;
  let currentInitByteRange = '';
  let currentKeyEncrypted = false;
  let targetDuration = 0;
  let mediaSequence = 0;
  let hasMediaSequence = false;
  let discontinuitySeq = 0;
  let hasEndlist = false;
  let playlistType = '';
  let isLowLatency = false;
  let isMouflon = false;
  let totalDurationSec = 0;
  let pendingDuration = 0;
  let pendingByteRange = '';
  const lastOffsetByUri = new Map();

  for (const line of lines) {
    if (!line) continue;
    if (/#EXT-X-MOUFLON(?::|-ADVERT\b)/i.test(line)) {
      isMouflon = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = String(attrs.METHOD || '').toUpperCase();
      if (method === 'NONE') {
        currentKeyEncrypted = false;
      } else if (method) {
        currentKeyEncrypted = true;
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        currentInitUri = resolvePlaylistUrl(attrs.URI, baseUrl);
        currentInitByteRange = attrs.BYTERANGE || '';
        if (!firstInitUri && segments.length === 0) {
          firstInitUri = currentInitUri;
          firstInitByteRange = currentInitByteRange;
        }
      }
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const raw = Number(line.slice('#EXT-X-TARGETDURATION:'.length).trim());
      if (Number.isFinite(raw) && raw > 0) targetDuration = raw;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const raw = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim(), 10);
      if (Number.isFinite(raw) && raw >= 0) {
        mediaSequence = raw;
        hasMediaSequence = true;
      }
    } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      const raw = parseInt(line.slice('#EXT-X-DISCONTINUITY-SEQUENCE:'.length).trim(), 10);
      if (Number.isFinite(raw) && raw >= 0) discontinuitySeq = raw;
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuitySeq++;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase();
    } else if (
      line.startsWith('#EXT-X-SERVER-CONTROL:') ||
      line.startsWith('#EXT-X-PART-INF:') ||
      line.startsWith('#EXT-X-PART:')
    ) {
      isLowLatency = true;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      hasEndlist = true;
    } else if (line.startsWith('#EXTINF:')) {
      const val = line.slice('#EXTINF:'.length).split(',')[0].trim();
      const dur = Number(val);
      pendingDuration = Number.isFinite(dur) && dur > 0 ? dur : 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
    } else if (!line.startsWith('#')) {
      const resolvedUrl = resolvePlaylistUrl(line, baseUrl);
      if (!resolvedUrl) {
        pendingDuration = 0;
        pendingByteRange = '';
        continue;
      }
      segmentEncrypted.push(currentKeyEncrypted);
      let normalizedRange = '';
      if (pendingByteRange) {
        const [lenStr, offStr] = pendingByteRange.split('@');
        const len = parseInt(lenStr, 10);
        const offset = offStr !== undefined && offStr !== ''
          ? parseInt(offStr, 10)
          : (lastOffsetByUri.get(resolvedUrl) || 0);
        if (Number.isFinite(len) && len > 0 && Number.isFinite(offset) && offset >= 0) {
          normalizedRange = `${len}@${offset}`;
          lastOffsetByUri.set(resolvedUrl, offset + len);
        }
      }
      segments.push(resolvedUrl);
      segmentDurations.push(pendingDuration);
      segmentDiscontinuities.push(discontinuitySeq);
      segmentInitUris.push(currentInitUri);
      segmentInitByteRanges.push(currentInitByteRange);
      if (pendingDuration > 0) totalDurationSec += pendingDuration;
      segmentByteRanges.push(normalizedRange);
      pendingDuration = 0;
      pendingByteRange = '';
    }
  }

  let isDecoyRepeated = false;
  if (segments.length >= 2) {
    const distinctKeys = new Set();
    for (let i = 0; i < segments.length; i++) {
      distinctKeys.add(`${segments[i]}#${segmentByteRanges[i] || ''}`);
      if (distinctKeys.size > 1) break;
    }
    if (distinctKeys.size === 1) {
      isDecoyRepeated = true;
    }
  }

  const encrypted = segmentEncrypted.some(Boolean);
  return {
    initUri: firstInitUri,
    initByteRange: firstInitByteRange,
    segments,
    segmentDurations,
    segmentByteRanges,
    segmentDiscontinuities,
    segmentInitUris,
    segmentInitByteRanges,
    segmentEncrypted,
    targetDuration,
    mediaSequence,
    hasMediaSequence,
    hasEndlist,
    encrypted,
    playlistType,
    isLowLatency,
    isMouflon,
    totalDurationSec,
    isDecoyRepeated,
  };
}

export function slicePlaylistSegmentsByRange(playlist, clipStartSec, clipEndSec) {
  if (!playlist || !Array.isArray(playlist.segments) || playlist.segments.length === 0) {
    return { playlist, actualStartSec: 0, actualEndSec: playlist?.totalDurationSec || 0 };
  }
  const hasRange =
    Number.isFinite(clipStartSec) &&
    Number.isFinite(clipEndSec) &&
    clipEndSec > clipStartSec + 0.05 &&
    playlist.totalDurationSec > 0;
  if (!hasRange) {
    return { playlist, actualStartSec: 0, actualEndSec: playlist.totalDurationSec || 0 };
  }

  const start = Math.max(0, clipStartSec);
  const end = Math.min(playlist.totalDurationSec, clipEndSec);
  const keptIndices = [];
  let cursor = 0;
  let actualStartSec = start;
  let actualEndSec = end;

  for (let i = 0; i < playlist.segments.length; i++) {
    const dur = Number(playlist.segmentDurations?.[i]) || playlist.targetDuration || 0;
    const segStart = cursor;
    const segEnd = cursor + dur;
    cursor = segEnd;
    if (segEnd > start && segStart < end) {
      if (keptIndices.length === 0) actualStartSec = segStart;
      actualEndSec = segEnd;
      keptIndices.push(i);
    }
  }

  if (keptIndices.length === 0) {
    keptIndices.push(0);
    actualStartSec = 0;
    actualEndSec = Number(playlist.segmentDurations?.[0]) || playlist.targetDuration || 0;
  }

  const slicedInitUris = keptIndices.map((i) => playlist.segmentInitUris?.[i] ?? playlist.initUri ?? null);
  const slicedInitRanges = keptIndices.map((i) => playlist.segmentInitByteRanges?.[i] ?? playlist.initByteRange ?? '');
  const slicedEncrypted = keptIndices.map((i) => Boolean(playlist.segmentEncrypted?.[i]));
  const sliced = {
    ...playlist,
    initUri: slicedInitUris[0] ?? playlist.initUri ?? null,
    initByteRange: slicedInitRanges[0] ?? playlist.initByteRange ?? '',
    segments: keptIndices.map((i) => playlist.segments[i]),
    segmentDurations: keptIndices.map((i) => playlist.segmentDurations?.[i] || 0),
    segmentByteRanges: keptIndices.map((i) => playlist.segmentByteRanges?.[i] || ''),
    segmentDiscontinuities: keptIndices.map((i) => playlist.segmentDiscontinuities?.[i] || 0),
    segmentInitUris: slicedInitUris,
    segmentInitByteRanges: slicedInitRanges,
    segmentEncrypted: slicedEncrypted,
    encrypted: slicedEncrypted.some(Boolean),
    totalDurationSec: Math.max(0, actualEndSec - actualStartSec),
  };
  return { playlist: sliced, actualStartSec, actualEndSec };
}

export function inspectHlsManifest(text, baseUrl) {
  if (
    typeof text !== 'string' ||
    !/#EXTM3U|#EXT-X-(?:STREAM-INF|TARGETDURATION|VERSION|MEDIA-SEQUENCE|MAP|KEY)/i.test(text)
  ) {
    return {
      isHls: false,
      isMaster: false,
      isLive: false,
      isVod: false,
      isObfuscatedOrEncrypted: false,
      durationMs: 0,
      streams: [],
      audioTracks: [],
      hasSeparateAudio: false,
      segmentHosts: [],
      segmentPrefixes: [],
    };
  }

  const hosts = new Set();
  const prefixes = new Set();

  if (text.includes('#EXT-X-STREAM-INF:')) {
    const parsed = parseMasterPlaylist(text, baseUrl);
    const isMouflon = /#EXT-X-MOUFLON(?::|-ADVERT\b)/i.test(text);
    for (const s of parsed.streams) addUrlHostAndPrefix(s.url, hosts, prefixes);
    for (const a of parsed.audioTracks) addUrlHostAndPrefix(a.url, hosts, prefixes);
    return {
      isHls: true,
      isMaster: true,
      isLive: false,
      isVod: false,
      isObfuscatedOrEncrypted: isMouflon,
      durationMs: 0,
      streams: parsed.streams,
      audioTracks: parsed.audioTracks,
      hasSeparateAudio: parsed.hasSeparateAudio,
      segmentHosts: [...hosts],
      segmentPrefixes: [...prefixes],
    };
  }

  const parsed = parseMediaPlaylist(text, baseUrl);
  if (parsed.initUri) addUrlHostAndPrefix(parsed.initUri, hosts, prefixes);
  const sampleCount = Math.min(parsed.segments.length, 10);
  for (let i = 0; i < sampleCount; i++) {
    addUrlHostAndPrefix(parsed.segments[i], hosts, prefixes);
  }

  const hasMediaBody = parsed.segments.length > 0 || parsed.targetDuration > 0 || parsed.isLowLatency;
  const isObfuscatedOrEncrypted = Boolean(parsed.isMouflon || parsed.encrypted || parsed.isDecoyRepeated);
  const isVod = Boolean(hasMediaBody && (parsed.hasEndlist || parsed.playlistType === 'VOD'));
  const isLive = Boolean(hasMediaBody && !isVod);
  const durationMs = isVod && parsed.totalDurationSec > 0 ? Math.round(parsed.totalDurationSec * 1000) : 0;

  return {
    isHls: true,
    isMaster: false,
    isLive,
    isVod,
    isObfuscatedOrEncrypted,
    durationMs,
    streams: [],
    audioTracks: [],
    hasSeparateAudio: false,
    segmentHosts: [...hosts],
    segmentPrefixes: [...prefixes],
  };
}

export async function downloadHlsToBlob(m3u8Url, options = {}) {
  const {
    signal,
    onProgress,
    onChunk,
    onUpdateInitChunk,
    onFormatDecided,
    fetchFn,
    onHostDiscovered,
    variantUrl,
    allowPrivateNetwork = false,
    audioOnly = false,
    clipStartSec = null,
    clipEndSec = null,
  } = options;

  const doFetch =
    typeof fetchFn === 'function'
      ? fetchFn
      : (u, init) => safeMediaFetch(u, init, { allowPrivateNetwork });
  const discoveredHosts = new Set();

  const safeCheck = (url) => assertSafeMediaFetchUrl(url, { allowPrivateNetwork });

  const notifyHost = async (url) => {
    if (typeof onHostDiscovered !== 'function' || !url) return;
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (!host || discoveredHosts.has(host)) return;
      discoveredHosts.add(host);
      await onHostDiscovered(url);
    } catch {
      // ignore malformed URLs
    }
  };

  const MAX_HLS_PLAYLIST_BYTES = 4 * 1024 * 1024;
  const MAX_HLS_SEGMENT_BYTES = 64 * 1024 * 1024;
  const MAX_HLS_MEM_BYTES = 512 * 1024 * 1024;
  const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

  const sleepAbortable = (ms) =>
    new Promise((resolve) => {
      if (signal?.aborted || ms <= 0) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(tid);
        resolve();
      };
      const tid = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });

  const fetchWithRetry = async (url, opts = {}, maxAttempts = 3) => {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
      try {
        const res = await doFetch(url, opts);
        if (res && !res.ok && RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < maxAttempts) {
          res.body?.cancel?.().catch?.(() => {});
          const raRaw = res.headers?.get?.('retry-after') || '';
          const raSec = Number(raRaw);
          const delayMs = Number.isFinite(raSec) && raSec > 0 ? Math.min(5000, raSec * 1000) : 200 * attempt;
          await sleepAbortable(delayMs);
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (signal?.aborted || err?.name === 'AbortError' || err?.isSecurityError || attempt >= maxAttempts) {
          throw err;
        }
        await sleepAbortable(200 * attempt);
      }
    }
    throw lastErr || new Error('Falha ao baixar recurso HLS.');
  };

  const resolveSegmentInit = (pl, idx) => {
    if (!pl) return { uri: null, byteRange: '' };
    const hasArr = Array.isArray(pl.segmentInitUris) && idx < pl.segmentInitUris.length;
    const uri = hasArr ? pl.segmentInitUris[idx] : (pl.initUri || null);
    const byteRange = uri
      ? (hasArr ? (pl.segmentInitByteRanges?.[idx] || '') : (pl.initByteRange || ''))
      : '';
    return { uri, byteRange };
  };

  const fetchWithRange = async (url, byteRange, responseType = 'arraybuffer') => {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    const safeUrl = safeCheck(url);
    await notifyHost(safeUrl);
    const rangeHdr = buildRangeHeader(byteRange);
    const opts = { signal, responseType };
    if (rangeHdr) {
      opts.headers = { Range: rangeHdr };
    }
    return await fetchWithRetry(safeUrl, opts);
  };

  const safeMasterUrl = safeCheck(m3u8Url);
  await notifyHost(safeMasterUrl);
  const masterRes = await fetchWithRetry(safeMasterUrl, { signal, responseType: 'text' });
  if (!masterRes.ok) {
    masterRes.body?.cancel?.().catch(() => {});
    throw new Error(`Falha ao carregar playlist HLS (${masterRes.status})`);
  }
  const masterText = await readTextWithLimit(masterRes, MAX_HLS_PLAYLIST_BYTES);

  if (/#EXT-X-MOUFLON(?::|-ADVERT\b)/i.test(masterText)) {
    throw new Error('Este stream requer captura pelo player da página — use o botão "● Gravar".');
  }

  let mediaUrl = masterRes.url || safeMasterUrl;
  let mediaText = masterText;
  let hasSeparateAudio = false;
  let audioPlaylist = null;

  if (masterText.includes('#EXT-X-STREAM-INF:')) {
    const parsedMaster = parseMasterPlaylist(masterText, masterRes.url || safeMasterUrl);
    hasSeparateAudio = parsedMaster.hasSeparateAudio;
    if (!parsedMaster.streams.length) {
      throw new Error('Nenhuma variante de vídeo encontrada na playlist HLS.');
    }
    const chosenStream =
      (variantUrl && parsedMaster.streams.find((s) => s.url === variantUrl)) ||
      parsedMaster.streams[0];
    const requestedMediaUrl = safeCheck(chosenStream.url);
    await notifyHost(requestedMediaUrl);
    const mediaRes = await fetchWithRetry(requestedMediaUrl, { signal, responseType: 'text' });
    if (!mediaRes.ok) {
      mediaRes.body?.cancel?.().catch(() => {});
      throw new Error(`Falha ao carregar stream HLS (${mediaRes.status})`);
    }
    mediaUrl = mediaRes.url || requestedMediaUrl;
    mediaText = await readTextWithLimit(mediaRes, MAX_HLS_PLAYLIST_BYTES);

    const selectedAudio = pickAudioTrack(parsedMaster.audioTracks, chosenStream.audioGroup);
    if (selectedAudio?.url) {
      try {
        const safeAudioUrl = safeCheck(selectedAudio.url);
        await notifyHost(safeAudioUrl);
        const audioRes = await fetchWithRetry(safeAudioUrl, { signal, responseType: 'text' });
        if (audioRes.ok) {
          const audioText = await readTextWithLimit(audioRes, MAX_HLS_PLAYLIST_BYTES);
          const parsedAudio = parseMediaPlaylist(audioText, audioRes.url || safeAudioUrl);
          if (
            !parsedAudio.isMouflon &&
            !parsedAudio.isDecoyRepeated &&
            parsedAudio.segments.length > 0
          ) {
            audioPlaylist = parsedAudio;
          }
        }
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        audioPlaylist = null;
      }
    }
  }

  const rawVideoPlaylist = parseMediaPlaylist(mediaText, mediaUrl);
  if (rawVideoPlaylist.isMouflon || rawVideoPlaylist.isDecoyRepeated) {
    throw new Error('Este stream requer captura pelo player da página — use o botão "● Gravar".');
  }
  if (!rawVideoPlaylist.segments.length) {
    throw new Error('Playlist HLS vazia (sem segmentos).');
  }

  const slicedVideo = slicePlaylistSegmentsByRange(rawVideoPlaylist, clipStartSec, clipEndSec);
  const videoPlaylist = slicedVideo.playlist;
  if (videoPlaylist.encrypted) {
    throw new Error('Este stream requer captura pelo player da página — use o botão "● Gravar".');
  }
  const hasClipRange = Number.isFinite(clipStartSec) && Number.isFinite(clipEndSec) && clipEndSec > clipStartSec + 0.05;
  let slicedAudio = null;
  if (audioPlaylist) {
    const aStart = hasClipRange ? slicedVideo.actualStartSec : clipStartSec;
    const aEnd = hasClipRange ? slicedVideo.actualEndSec : clipEndSec;
    slicedAudio = slicePlaylistSegmentsByRange(audioPlaylist, aStart, aEnd);
    audioPlaylist = slicedAudio.playlist.encrypted ? null : slicedAudio.playlist;
  }

  const initMapCache = new Map();
  const fetchInitMapCached = async (uri, byteRange = '') => {
    if (!uri) return null;
    const key = `${uri}#${byteRange || ''}`;
    if (initMapCache.has(key)) return initMapCache.get(key);
    const res = await fetchWithRange(uri, byteRange);
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      throw new Error(`Falha ao baixar segmento inicial (${res.status})`);
    }
    const buf = (await readBytesWithLimit(res, MAX_HLS_SEGMENT_BYTES)).buffer;
    if (initMapCache.size >= 32) {
      const oldestKey = initMapCache.keys().next().value;
      if (oldestKey !== undefined) initMapCache.delete(oldestKey);
    }
    initMapCache.set(key, buf);
    return buf;
  };

  const outChunks = [];
  let bytesWritten = 0;
  const emitOut = async (chunkInput) => {
    const u8 = chunkInput instanceof Uint8Array ? chunkInput : new Uint8Array(chunkInput);
    if (u8.byteLength <= 0) return;
    if (typeof onChunk === 'function') {
      await onChunk(u8);
    } else {
      if (bytesWritten + u8.byteLength > MAX_HLS_MEM_BYTES) {
        throw new Error('Download HLS excede o limite máximo em memória (512 MB).');
      }
      outChunks.push(u8);
    }
    bytesWritten += u8.byteLength;
  };
  const emitOutList = async (list) => {
    for (const c of list) {
      await emitOut(c);
    }
  };

  // Pure-JS Audio-Only HLS extraction (.m4a)
  if (audioOnly) {
    if (typeof onFormatDecided === 'function') {
      await onFormatDecided('m4a', 'audio/mp4');
    }
    const srcSlice = slicedAudio || slicedVideo;
    const srcPlaylist = audioPlaylist || videoPlaylist;
    let doneA = 0;
    const totalA = (srcPlaylist.initUri ? 1 : 0) + srcPlaylist.segments.length;
    const reportA = () => {
      if (onProgress) onProgress(doneA, totalA);
    };

    const aMuxer = createAudioOnlyFmp4Muxer(
      hasClipRange
        ? {
            minSec: Math.max(0, clipStartSec - srcSlice.actualStartSec),
            maxSec: Math.max(0.5, clipEndSec - srcSlice.actualStartSec),
            relativeToFirstFragment: true,
          }
        : {}
    );
    let aTsTx = null;
    let aInitSet = false;
    let prevDisc = srcPlaylist.segmentDiscontinuities?.[0] ?? 0;
    let lastAudioMapKey = '';

    const initialAudioMapUri = srcPlaylist.segmentInitUris?.[0] ?? srcPlaylist.initUri;
    const initialAudioMapRange = srcPlaylist.segmentInitByteRanges?.[0] ?? srcPlaylist.initByteRange ?? '';
    if (initialAudioMapUri) {
      const initBuf = await fetchInitMapCached(initialAudioMapUri, initialAudioMapRange);
      aInitSet = aMuxer.setAudioInit(initBuf);
      lastAudioMapKey = `${initialAudioMapUri}#${initialAudioMapRange}`;
      doneA++;
      reportA();
    }

    for (let i = 0; i < srcPlaylist.segments.length; i++) {
      if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
      const curDisc = srcPlaylist.segmentDiscontinuities?.[i] ?? prevDisc;
      if (i > 0 && curDisc !== prevDisc) {
        if (aTsTx) aTsTx.notifyDiscontinuity();
        else aMuxer.notifyDiscontinuity?.();
        prevDisc = curDisc;
      }
      const { uri: segMapUri, byteRange: segMapRange } = resolveSegmentInit(srcPlaylist, i);
      const segMapKey = segMapUri ? `${segMapUri}#${segMapRange}` : '';
      if (segMapKey && segMapKey !== lastAudioMapKey) {
        const nextInitBuf = await fetchInitMapCached(segMapUri, segMapRange);
        aInitSet = aMuxer.setAudioInit(nextInitBuf);
        lastAudioMapKey = segMapKey;
      }
      const res = await fetchWithRange(srcPlaylist.segments[i], srcPlaylist.segmentByteRanges?.[i] || '');
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {});
        throw new Error(`Falha ao baixar segmento de áudio (${res.status})`);
      }
      const buf = (await readBytesWithLimit(res, MAX_HLS_SEGMENT_BYTES)).buffer;
      doneA++;
      reportA();

      const cont = segMapUri ? 'fmp4' : detectSegmentContainer(buf);
      if (cont === 'fmp4') {
        if (!aInitSet && bufferStartsWithMp4Init(buf)) {
          aInitSet = aMuxer.setAudioInit(buf);
        }
        await emitOutList(aMuxer.pushAudioSegment(buf));
      } else if (cont === 'mpegts' || cont === 'adts') {
        aTsTx = aTsTx || createTsToFmp4Transmuxer();
        const tx = aTsTx.transmuxAudioSegment(buf);
        if (tx.unsupported) continue;
        if (tx.audioInit && !aInitSet) {
          aInitSet = aMuxer.setAudioInit(tx.audioInit);
        }
        if (tx.audioFragment) {
          await emitOutList(aMuxer.pushAudioSegment(tx.audioFragment));
        }
      }
    }

    await emitOutList(aMuxer.flushPending());
    if (bytesWritten === 0) {
      throw new Error('Não foi possível extrair faixa de áudio AAC/M4A deste stream HLS.');
    }

    return {
      blob: typeof onChunk === 'function' ? null : new Blob(outChunks, { type: 'audio/mp4' }),
      mimeType: 'audio/mp4',
      ext: 'm4a',
      bytesWritten,
      segmentsCount: srcPlaylist.segments.length,
      hasSeparateAudio: Boolean(audioPlaylist),
      hasAudioTrack: true,
      actualStartSec: srcSlice.actualStartSec,
      actualEndSec: srcSlice.actualEndSec,
      durationSec: Math.max(0, srcSlice.actualEndSec - srcSlice.actualStartSec),
    };
  }

  let done = 0;
  let total =
    (videoPlaylist.initUri ? 1 : 0) +
    videoPlaylist.segments.length +
    (audioPlaylist ? (audioPlaylist.initUri ? 1 : 0) + audioPlaylist.segments.length : 0);

  const reportProgress = () => {
    if (onProgress) onProgress(done, total);
  };

  let videoInitBuf = null;
  let lastVideoMapKey = '';
  const { uri: initialVideoMapUri, byteRange: initialVideoMapRange } = resolveSegmentInit(videoPlaylist, 0);
  if (initialVideoMapUri) {
    videoInitBuf = await fetchInitMapCached(initialVideoMapUri, initialVideoMapRange);
    lastVideoMapKey = `${initialVideoMapUri}#${initialVideoMapRange}`;
    done++;
    reportProgress();
  }

  let audioInitBuf = null;
  let lastSepAudioMapKey = '';
  let audioInitSet = false;
  let audioFailed = false;
  let audioIsTs = false;
  let audioTsTx = null;

  const { uri: initialSepAudioMapUri, byteRange: initialSepAudioMapRange } = resolveSegmentInit(audioPlaylist, 0);
  if (initialSepAudioMapUri) {
    try {
      audioInitBuf = await fetchInitMapCached(initialSepAudioMapUri, initialSepAudioMapRange);
      lastSepAudioMapKey = `${initialSepAudioMapUri}#${initialSepAudioMapRange}`;
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw err;
      audioFailed = true;
    }
    done++;
    reportProgress();
  }

  // Fetch first video segment to determine container & muxing strategy
  const seg0Res = await fetchWithRange(videoPlaylist.segments[0], videoPlaylist.segmentByteRanges?.[0] || '');
  if (!seg0Res.ok) {
    seg0Res.body?.cancel?.().catch(() => {});
    throw new Error(`Falha ao baixar segmento (${seg0Res.status})`);
  }
  const seg0Buf = (await readBytesWithLimit(seg0Res, MAX_HLS_SEGMENT_BYTES)).buffer;
  done++;
  reportProgress();

  let muxer = null;
  let useTsTransmux = false;
  let tsTx = null;
  let tsHasMuxedAudio = false;
  let ext = 'mp4';
  let mimeType = 'video/mp4';

  const markAudioFailed = async () => {
    audioFailed = true;
    if (muxer && typeof muxer.disableAudio === 'function') {
      await emitOutList(muxer.disableAudio());
    }
  };

  const firstContainer = initialVideoMapUri ? 'fmp4' : detectSegmentContainer(seg0Buf);

  if (firstContainer === 'fmp4') {
    ext = 'mp4';
    mimeType = 'video/mp4';
    if (typeof onFormatDecided === 'function') {
      await onFormatDecided(ext, mimeType);
    }
    const useSeparateAudio = Boolean(audioPlaylist && !audioFailed);
    muxer = createFmp4Muxer({
      hasAudio: useSeparateAudio,
      maxDurationSec: hasClipRange && slicedVideo.actualEndSec > slicedVideo.actualStartSec
        ? Math.max(0.05, slicedVideo.actualEndSec - slicedVideo.actualStartSec)
        : null,
    });
    if (videoInitBuf) {
      muxer.setVideoInit(videoInitBuf);
    } else if (bufferStartsWithMp4Init(seg0Buf)) {
      muxer.setVideoInit(seg0Buf);
    }
    if (audioInitBuf && useSeparateAudio) {
      muxer.setAudioInit(audioInitBuf);
      audioInitSet = true;
    }
    await emitOutList(muxer.pushVideoSegment(seg0Buf));
  } else if (firstContainer === 'mpegts') {
    tsTx = createTsToFmp4Transmuxer();
    const tx0 = tsTx.transmuxVideoTs(seg0Buf, { ignoreEmbeddedAudio: Boolean(audioPlaylist) });
    if (!tx0.unsupported && tx0.videoInit && tx0.videoFragment) {
      ext = 'mp4';
      mimeType = 'video/mp4';
      if (typeof onFormatDecided === 'function') {
        await onFormatDecided(ext, mimeType);
      }
      useTsTransmux = true;
      tsHasMuxedAudio = Boolean(tx0.audioInit);
      const useSeparateAudio = Boolean(!tsHasMuxedAudio && audioPlaylist && !audioFailed);
      muxer = createFmp4Muxer({
        hasAudio: Boolean(tsHasMuxedAudio || useSeparateAudio),
        maxDurationSec: hasClipRange
          ? Math.max(0.05, slicedVideo.actualEndSec - slicedVideo.actualStartSec)
          : null,
      });
      muxer.setVideoInit(tx0.videoInit);
      if (tx0.audioInit) {
        muxer.setAudioInit(tx0.audioInit);
        audioInitSet = true;
      } else if (audioInitBuf && useSeparateAudio) {
        muxer.setAudioInit(audioInitBuf);
        audioInitSet = true;
      }
      await emitOutList(muxer.pushVideoSegment(tx0.videoFragment));
      if (tx0.audioFragment) {
        await emitOutList(muxer.pushAudioSegment(tx0.audioFragment));
      }
      if (tsHasMuxedAudio && audioPlaylist) {
        total = (videoPlaylist.initUri ? 1 : 0) + videoPlaylist.segments.length;
        audioPlaylist = null;
      }
    } else {
      tsTx = null;
      ext = 'ts';
      mimeType = 'video/mp2t';
      if (typeof onFormatDecided === 'function') {
        await onFormatDecided(ext, mimeType);
      }
      if (videoInitBuf) await emitOut(videoInitBuf);
      await emitOut(seg0Buf);
      if (audioPlaylist) {
        total = (videoPlaylist.initUri ? 1 : 0) + videoPlaylist.segments.length;
        audioPlaylist = null;
      }
    }
  } else {
    if (!videoPlaylist.initUri && !isValidRawTsPayload(seg0Buf)) {
      throw new Error('Segmento HLS inválido (resposta não é mídia MPEG-TS nem MP4).');
    }
    if (firstContainer === 'adts' && !videoPlaylist.initUri) {
      ext = 'aac';
      mimeType = 'audio/aac';
    } else {
      ext = videoPlaylist.initUri ? 'mp4' : 'ts';
      mimeType = ext === 'mp4' ? 'video/mp4' : 'video/mp2t';
    }
    if (typeof onFormatDecided === 'function') {
      await onFormatDecided(ext, mimeType);
    }
    if (videoInitBuf) await emitOut(videoInitBuf);
    await emitOut(seg0Buf);
    if (audioPlaylist) {
      total = (videoPlaylist.initUri ? 1 : 0) + videoPlaylist.segments.length;
      audioPlaylist = null;
    }
  }

  const pushSeparateAudioBuf = async (aBuf) => {
    if (!muxer || audioFailed) return;
    if (audioInitSet) {
      if (audioIsTs && audioTsTx) {
        const tx = audioTsTx.transmuxAudioSegment(aBuf);
        if (tx.unsupported) {
          await markAudioFailed();
          return;
        }
        if (tx.audioFragment) {
          await emitOutList(muxer.pushAudioSegment(tx.audioFragment));
        }
      } else {
        await emitOutList(muxer.pushAudioSegment(aBuf));
      }
      return;
    }
    const aCont = detectSegmentContainer(aBuf);
    if (aCont === 'fmp4') {
      if (bufferStartsWithMp4Init(aBuf)) {
        muxer.setAudioInit(aBuf);
        audioInitSet = true;
      }
      await emitOutList(muxer.pushAudioSegment(aBuf));
    } else if (aCont === 'mpegts' || aCont === 'adts') {
      audioTsTx = audioTsTx || createTsToFmp4Transmuxer();
      const tx = audioTsTx.transmuxAudioSegment(aBuf);
      if (tx.unsupported) {
        await markAudioFailed();
        return;
      }
      audioIsTs = true;
      if (tx.audioInit) {
        muxer.setAudioInit(tx.audioInit);
        audioInitSet = true;
      }
      if (tx.audioFragment) {
        await emitOutList(muxer.pushAudioSegment(tx.audioFragment));
      }
    } else {
      await markAudioFailed();
    }
  };

  const canInterleaveAudio = Boolean(muxer && audioPlaylist && !tsHasMuxedAudio && !audioFailed);
  const vLen = videoPlaylist.segments.length;
  const aLen = canInterleaveAudio ? audioPlaylist.segments.length : 0;
  let vIdx = 1;
  let aIdx = 0;
  let prevVideoDisc = videoPlaylist.segmentDiscontinuities?.[0] ?? 0;
  let prevAudioDisc = audioPlaylist?.segmentDiscontinuities?.[0] ?? 0;

  while (vIdx < vLen || (canInterleaveAudio && !audioFailed && aIdx < aLen)) {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    const shouldFetchAudio =
      canInterleaveAudio &&
      !audioFailed &&
      aIdx < aLen &&
      (vIdx >= vLen || ((aIdx + 1) / aLen) <= (vIdx / vLen + 0.001) || (aIdx === 0 && vIdx === 1));

    if (shouldFetchAudio) {
      try {
        const curAudioDisc = audioPlaylist.segmentDiscontinuities?.[aIdx] ?? prevAudioDisc;
        if (aIdx > 0 && curAudioDisc !== prevAudioDisc) {
          if (audioTsTx) audioTsTx.notifyDiscontinuity();
          if (muxer && !audioIsTs) muxer.notifyDiscontinuity?.('audio');
          prevAudioDisc = curAudioDisc;
        }
        const { uri: aMapUri, byteRange: aMapRange } = resolveSegmentInit(audioPlaylist, aIdx);
        const aMapKey = aMapUri ? `${aMapUri}#${aMapRange}` : '';
        if (aMapKey && aMapKey !== lastSepAudioMapKey && muxer) {
          const nextAMapBuf = await fetchInitMapCached(aMapUri, aMapRange);
          muxer.setAudioInit(nextAMapBuf);
          audioInitSet = true;
          lastSepAudioMapKey = aMapKey;
        }
        const aRes = await fetchWithRange(audioPlaylist.segments[aIdx], audioPlaylist.segmentByteRanges?.[aIdx] || '');
        aIdx++;
        done++;
        reportProgress();
        if (!aRes.ok) {
          aRes.body?.cancel?.().catch(() => {});
          await markAudioFailed();
          continue;
        }
        await pushSeparateAudioBuf((await readBytesWithLimit(aRes, MAX_HLS_SEGMENT_BYTES)).buffer);
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err;
        await markAudioFailed();
      }
    } else if (vIdx < vLen) {
      const curVideoDisc = videoPlaylist.segmentDiscontinuities?.[vIdx] ?? prevVideoDisc;
      if (curVideoDisc !== prevVideoDisc) {
        if (tsTx) tsTx.notifyDiscontinuity();
        if (muxer && !useTsTransmux) muxer.notifyDiscontinuity?.('video');
        prevVideoDisc = curVideoDisc;
      }
      const { uri: vMapUri, byteRange: vMapRange } = resolveSegmentInit(videoPlaylist, vIdx);
      const vMapKey = vMapUri ? `${vMapUri}#${vMapRange}` : '';
      if (vMapKey && vMapKey !== lastVideoMapKey && muxer && !useTsTransmux) {
        const nextVMapBuf = await fetchInitMapCached(vMapUri, vMapRange);
        muxer.setVideoInit(nextVMapBuf);
        lastVideoMapKey = vMapKey;
      }
      const segRes = await fetchWithRange(videoPlaylist.segments[vIdx], videoPlaylist.segmentByteRanges?.[vIdx] || '');
      if (!segRes.ok) {
        segRes.body?.cancel?.().catch(() => {});
        throw new Error(`Falha ao baixar segmento (${segRes.status})`);
      }
      const segBuf = (await readBytesWithLimit(segRes, MAX_HLS_SEGMENT_BYTES)).buffer;
      vIdx++;
      done++;
      reportProgress();

      if (useTsTransmux && tsTx && muxer) {
        const tx = tsTx.transmuxVideoTs(segBuf, { ignoreEmbeddedAudio: Boolean(audioPlaylist) });
        if (!tx.unsupported) {
          if (tx.videoInit) muxer.setVideoInit(tx.videoInit);
          if (tx.audioInit && !audioInitSet) {
            muxer.setAudioInit(tx.audioInit);
            audioInitSet = true;
          }
          if (tx.videoFragment) await emitOutList(muxer.pushVideoSegment(tx.videoFragment));
          if (tx.audioFragment) await emitOutList(muxer.pushAudioSegment(tx.audioFragment));
        }
      } else if (muxer) {
        await emitOutList(muxer.pushVideoSegment(segBuf));
      } else {
        await emitOut(segBuf);
      }
    }
  }

  if (muxer) {
    await emitOutList(muxer.flushPending());
    const updatedInit = muxer.getUpdatedInitSegment?.();
    if (updatedInit && updatedInit.byteLength > 0 && bytesWritten >= updatedInit.byteLength) {
      if (typeof onUpdateInitChunk === 'function') {
        await onUpdateInitChunk(updatedInit);
      } else if (outChunks.length > 0 && outChunks[0].byteLength === updatedInit.byteLength) {
        outChunks[0] = updatedInit;
      }
    }
  }

  const hasAudioTrack = muxer ? muxer.hasAudioTrack() : false;

  return {
    blob: typeof onChunk === 'function' ? null : new Blob(outChunks, { type: mimeType }),
    mimeType,
    ext,
    bytesWritten,
    segmentsCount: videoPlaylist.segments.length,
    hasSeparateAudio,
    hasAudioTrack,
    actualStartSec: slicedVideo.actualStartSec,
    actualEndSec: slicedVideo.actualEndSec,
    durationSec: Math.max(0, slicedVideo.actualEndSec - slicedVideo.actualStartSec),
  };
}
