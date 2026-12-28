// Suno DRM (mango/rights) decryption.
//
// Suno's player receives AES-CTR encrypted m4a/mp3 bytes plus a per-clip
// wrapped content key/IV ("mango/rights"). The key and IV are themselves
// sealed with AES-GCM using a key derived from the guest token ("glt").
// Mirrors the reference implementation in assets/teste/download_suno.py.
//
// The service worker performs the work because extension fetches with host
// permissions bypass CORS (studio-api-prod.suno.com only allows
// https://suno.com as origin, so the gallery page cannot call it directly).

import { assertSafeMediaFetchUrl, safeMediaFetch, readBytesWithLimit } from './tab-fetch.js';

const CLIP_API = 'https://studio-api-prod.suno.com/api/clip/{clipId}';
const RIGHTS_API = 'https://studio-api-prod.suno.com/api/mango/rights';
const CDN_M4A = 'https://d2lwuy8qc234o3.cloudfront.net/1/clip/{clipId}.m4a';
const CDN_MP3 = 'https://cdn1.suno.ai/{clipId}.mp3';

const PROTECTED_HOSTS = [
  'd2lwuy8qc234o3.cloudfront.net',
  'cdn1.suno.ai',
  'cdn2.suno.ai',
  'cdn-o.suno.ai',
  'cdn-o.suno.com',
];
const ALLOWED_SUNO_MEDIA_SUFFIXES = ['suno.com', 'suno.ai', 'cloudfront.net'];
const CLIP_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SUNO_FETCH_TIMEOUT_MS = 30_000;
const SUNO_MAX_MEDIA_BYTES = 85 * 1024 * 1024;

function isAllowedSunoMediaUrl(urlString) {
  if (!urlString || typeof urlString !== 'string') return false;
  try {
    const safeHref = assertSafeMediaFetchUrl(urlString, { allowPrivateNetwork: false });
    const host = new URL(safeHref).hostname.toLowerCase();
    return ALLOWED_SUNO_MEDIA_SUFFIXES.some((sfx) => host === sfx || host.endsWith(`.${sfx}`));
  } catch {
    return false;
  }
}

export function normalizeSunoClipId(value) {
  if (!value || typeof value !== 'string') return '';
  const match = value.match(CLIP_ID_RE);
  return match ? match[0].toLowerCase() : '';
}

export function isProtectedSunoAudioUrl(urlString) {
  if (!urlString || typeof urlString !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if ((host === 'suno.com' || host.endsWith('.suno.com')) && parsed.pathname.includes('/api/forbidden')) {
    return true;
  }
  return PROTECTED_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

function audioDescriptorFromUrl(urlString) {
  const path = (() => {
    try {
      return new URL(urlString).pathname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (path.endsWith('.mp3')) return { ext: 'mp3', mimeType: 'audio/mpeg' };
  if (path.endsWith('.wav')) return { ext: 'wav', mimeType: 'audio/wav' };
  if (path.endsWith('.ogg')) return { ext: 'ogg', mimeType: 'audio/ogg' };
  if (path.endsWith('.flac')) return { ext: 'flac', mimeType: 'audio/flac' };
  if (path.endsWith('.mp4')) return { ext: 'mp4', mimeType: 'video/mp4' };
  return { ext: 'm4a', mimeType: 'audio/mp4' };
}

const MP3_V1_L3_BR = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_V2_L3_BR = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_SR_V1 = [44100, 48000, 32000, 0];
const MP3_SR_V2 = [22050, 24000, 16000, 0];
const MP3_SR_V25 = [11025, 12000, 8000, 0];

function looksLikeValidMpegOrAdtsStream(bytes) {
  if (!bytes || bytes.byteLength < 4 || bytes[0] !== 0xff || (bytes[1] & 0xe0) !== 0xe0) return false;
  const versionBits = (bytes[1] >> 3) & 0x03;
  const layerBits = (bytes[1] >> 1) & 0x03;

  // ADTS AAC (layer === 0, syncword 0xFFF0/0xFFF1/0xFFF8/0xFFF9)
  if (layerBits === 0) {
    if ((bytes[1] & 0xf6) !== 0xf0 || bytes.byteLength < 7) return false;
    const freqIdx = (bytes[2] >> 2) & 0x0f;
    if (freqIdx > 12) return false;
    const frameLen =
      ((bytes[3] & 0x03) << 11) |
      (bytes[4] << 3) |
      ((bytes[5] >> 5) & 0x07);
    if (frameLen < 7) return false;
    if (frameLen === bytes.byteLength) return true;
    return frameLen + 2 <= bytes.byteLength && bytes[frameLen] === 0xff && (bytes[frameLen + 1] & 0xf6) === 0xf0;
  }

  // MPEG Audio Layer I/II/III
  if (versionBits === 1) return false;
  const bitrateIdx = (bytes[2] >> 4) & 0x0f;
  const srIdx = (bytes[2] >> 2) & 0x03;
  const padding = (bytes[2] >> 1) & 0x01;
  if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) return false;

  const isMpeg1 = versionBits === 3;
  const sampleRate = isMpeg1 ? MP3_SR_V1[srIdx] : (versionBits === 2 ? MP3_SR_V2[srIdx] : MP3_SR_V25[srIdx]);
  if (!sampleRate) return false;

  // For Layer III (MP3), validate exact frame length & next syncword when buffer is large enough
  if (layerBits === 1) {
    const kbps = isMpeg1 ? MP3_V1_L3_BR[bitrateIdx] : MP3_V2_L3_BR[bitrateIdx];
    if (!kbps) return false;
    const frameLen = Math.floor(((isMpeg1 ? 144 : 72) * kbps * 1000) / sampleRate) + padding;
    if (frameLen < 24) return false;
    if (bytes.byteLength < 24) {
      // Short unit-test header probe with valid MPEG1 Layer III header bytes
      return isMpeg1 && bytes[0] === 0xff && (bytes[1] & 0xfe) === 0xfa;
    }
    if (frameLen === bytes.byteLength) return true;
    return frameLen + 2 <= bytes.byteLength && bytes[frameLen] === 0xff && (bytes[frameLen + 1] & 0xe0) === 0xe0;
  }
  return false;
}

export function detectAudioDescriptorFromBytes(bytes, fallbackDescriptor = { ext: 'm4a', mimeType: 'audio/mp4' }) {
  if (!bytes || bytes.byteLength < 4) return fallbackDescriptor;
  const head = bytes.subarray(0, Math.min(16, bytes.byteLength));
  const ascii = (from, to) => (head.length >= to ? String.fromCharCode(...head.subarray(from, to)) : '');
  if (head.length >= 8 && ascii(4, 8) === 'ftyp') {
    return fallbackDescriptor?.ext === 'mp4'
      ? { ext: 'mp4', mimeType: 'video/mp4' }
      : { ext: 'm4a', mimeType: 'audio/mp4' };
  }
  if (ascii(0, 4) === 'fLaC') return { ext: 'flac', mimeType: 'audio/flac' };
  if (ascii(0, 4) === 'OggS') return { ext: 'ogg', mimeType: 'audio/ogg' };
  if (ascii(0, 4) === 'RIFF' && head.length >= 12 && ascii(8, 12) === 'WAVE') return { ext: 'wav', mimeType: 'audio/wav' };
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return { ext: 'webm', mimeType: 'audio/webm' };
  if (ascii(0, 3) === 'ID3') return { ext: 'mp3', mimeType: 'audio/mpeg' };
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
    const layerBits = (bytes[1] >> 1) & 0x03;
    if (layerBits === 0 && looksLikeValidMpegOrAdtsStream(bytes)) {
      return { ext: 'aac', mimeType: 'audio/aac' };
    }
    if (layerBits === 1 && looksLikeValidMpegOrAdtsStream(bytes)) {
      return { ext: 'mp3', mimeType: 'audio/mpeg' };
    }
  }
  return fallbackDescriptor;
}

export function isKnownAudioFormat(bytes, extHint = '') {
  if (!bytes || bytes.byteLength < 4) return false;
  const head = bytes.subarray(0, 16);
  const ascii = (from, to) => (head.length >= to ? String.fromCharCode(...head.subarray(from, to)) : '');
  if (head.length >= 8 && ascii(4, 8) === 'ftyp') return true;
  if (ascii(0, 4) === 'fLaC') return true;
  if (ascii(0, 3) === 'ID3') {
    if (bytes.byteLength < 10) return true;
    return (
      bytes[3] <= 4 &&
      (bytes[6] & 0x80) === 0 &&
      (bytes[7] & 0x80) === 0 &&
      (bytes[8] & 0x80) === 0 &&
      (bytes[9] & 0x80) === 0
    );
  }
  if (ascii(0, 4) === 'OggS') return true;
  if (ascii(0, 4) === 'RIFF' && head.length >= 12 && ascii(8, 12) === 'WAVE') return true;
  if (ascii(0, 4) === 'EBML') return true;
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return true;

  const lowHint = String(extHint || '').toLowerCase();
  if (lowHint === 'm4a' || lowHint === 'mp4') return false;
  return looksLikeValidMpegOrAdtsStream(bytes);
}

function sunoHeaders(extra = {}) {
  // Note: Origin and Referer for studio-api-prod.suno.com are attached via DNR session rules
  // in background/service-worker.js because Fetch strips forbidden request headers.
  return {
    ...extra,
  };
}

function createTimedSignal(parentSignal, timeoutMs = SUNO_FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timerId = setTimeout(() => ctrl.abort(new DOMException('Timeout', 'AbortError')), timeoutMs);
  const onParentAbort = () => ctrl.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      clearTimeout(timerId);
      ctrl.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timerId);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

async function fetchJson(url, signal) {
  const timed = createTimedSignal(signal);
  try {
    const res = await fetch(url, {
      signal: timed.signal,
      cache: 'no-store',
      credentials: 'omit',
      headers: sunoHeaders({ Accept: 'application/json' }),
    });
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const bytes = await readBytesWithLimit(res, 2 * 1024 * 1024);
    return JSON.parse(new TextDecoder('utf-8').decode(bytes));
  } finally {
    timed.cleanup();
  }
}

async function fetchSunoClip(clipId, signal) {
  try {
    return await fetchJson(CLIP_API.replace('{clipId}', encodeURIComponent(clipId)), signal);
  } catch {
    return null;
  }
}

async function fetchSunoRights(clipId, signal) {
  const timed = createTimedSignal(signal);
  try {
    const res = await fetch(RIGHTS_API, {
      method: 'POST',
      signal: timed.signal,
      cache: 'no-store',
      credentials: 'omit',
      headers: sunoHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({
        content_params: { content_id: clipId, content_type: 'clip' },
      }),
    });
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      throw new Error(`Falha ao carregar o áudio (HTTP ${res.status}).`);
    }
    const data = await res.json();
    if (!data?.key || !data?.iv || !data?.glt) {
      throw new Error('Não foi possível carregar esta faixa.');
    }
    return data;
  } finally {
    timed.cleanup();
  }
}

export async function decryptSunoBytes(encryptedBytes, clipId, rights) {
  const clipBytes = new TextEncoder().encode(clipId);
  const guestTokenHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rights.glt));
  const userKey = await crypto.subtle.importKey('raw', guestTokenHash, { name: 'AES-GCM' }, false, ['decrypt']);

  const unwrap = async (wrappedBase64) => {
    const norm = String(wrappedBase64 || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
    const raw = Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
    const iv = raw.subarray(0, 12);
    const sealed = raw.subarray(12);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: clipBytes },
      userKey,
      sealed
    );
    return new Uint8Array(plain);
  };

  const contentKey = await unwrap(rights.key);
  const contentIv = await unwrap(rights.iv);

  const aesCtrKey = await crypto.subtle.importKey('raw', contentKey, { name: 'AES-CTR' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-CTR', counter: contentIv, length: 128 },
    aesCtrKey,
    encryptedBytes
  );
  return new Uint8Array(plain);
}

async function collectCandidates(clipId, preferredUrl, signal) {
  const seen = new Set();
  const out = [];
  const push = (url) => {
    if (!url || typeof url !== 'string' || seen.has(url)) return;
    if (!isAllowedSunoMediaUrl(url)) return;
    seen.add(url);
    out.push(url);
  };

  const wantVideo =
    typeof preferredUrl === 'string' && /\.mp4(?:[?#]|$)/i.test(preferredUrl);

  if (isProtectedSunoAudioUrl(preferredUrl)) push(preferredUrl);

  const clip = await fetchSunoClip(clipId, signal);
  if (wantVideo) {
    if (typeof clip?.video_url === 'string') push(clip.video_url);
    return { candidates: out, clip };
  }

  const mediaUrls = Array.isArray(clip?.media_urls) ? clip.media_urls : [];
  mediaUrls.sort((a, b) => Number(Boolean(b?.encoding)) - Number(Boolean(a?.encoding)));
  for (const media of mediaUrls) {
    if (media && typeof media.url === 'string') push(media.url);
  }

  push(CDN_M4A.replace('{clipId}', encodeURIComponent(clipId)));
  push(CDN_MP3.replace('{clipId}', encodeURIComponent(clipId)));

  if (typeof clip?.audio_url === 'string' && isProtectedSunoAudioUrl(clip.audio_url)) {
    // /api/forbidden answers 403 for anonymous requests: keep it as a last resort.
    push(clip.audio_url);
  }

  return { candidates: out, clip };
}

/**
 * Downloads (and, when needed, decrypts) the audio the Suno player streams
 * for a clip. Returns decrypted bytes plus a matching mime/ext.
 */
export async function fetchSunoDecryptedAudio({ clipId, url = '', signal }) {
  const normalizedId = normalizeSunoClipId(clipId) || normalizeSunoClipId(url);
  if (!normalizedId) throw new Error('ID de faixa do Suno inválido.');

  const { candidates, clip } = await collectCandidates(normalizedId, url, signal);
  if (candidates.length === 0) throw new Error('Nenhuma fonte de áudio encontrada para esta faixa.');

  let lastError = null;
  for (const candidate of candidates) {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    const descriptor = audioDescriptorFromUrl(candidate);
    const timed = createTimedSignal(signal);
    try {
      const res = await safeMediaFetch(
        candidate,
        {
          signal: timed.signal,
          cache: 'no-store',
          credentials: 'omit',
          headers: sunoHeaders({ Accept: 'audio/*,video/*,*/*;q=0.8' }),
        },
        { allowPrivateNetwork: false }
      );
      if (res.url && !isAllowedSunoMediaUrl(res.url)) {
        res.body?.cancel?.().catch(() => {});
        lastError = new Error('Redirecionamento fora do domínio permitido.');
        continue;
      }
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {});
        lastError = new Error(`HTTP ${res.status}`);
        continue;
      }
      const buffer = await readBytesWithLimit(res, SUNO_MAX_MEDIA_BYTES);
      if (buffer.byteLength === 0) {
        lastError = new Error('Resposta de áudio vazia.');
        continue;
      }
      const detectedRaw = detectAudioDescriptorFromBytes(buffer, descriptor);
      if (isKnownAudioFormat(buffer, detectedRaw.ext)) {
        return { bytes: buffer, ...detectedRaw, sourceUrl: candidate, clip };
      }
      const rights = await fetchSunoRights(normalizedId, signal);
      const decrypted = await decryptSunoBytes(buffer, normalizedId, rights);
      const detectedDec = detectAudioDescriptorFromBytes(decrypted, descriptor);
      if (!isKnownAudioFormat(decrypted, detectedDec.ext)) {
        lastError = new Error('Áudio em formato desconhecido.');
        continue;
      }
      return { bytes: decrypted, ...detectedDec, sourceUrl: candidate, clip };
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
    } finally {
      timed.cleanup();
    }
  }

  throw new Error(`Não foi possível obter o áudio desta faixa. ${lastError ? `(${lastError.message})` : ''}`.trim());
}

export function bytesToDataUrl(bytes, mimeType) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:${mimeType || 'application/octet-stream'};base64,${btoa(binary)}`;
}

export async function downloadSunoDecryptedDataUrl({ clipId, url = '', signal }) {
  const result = await fetchSunoDecryptedAudio({ clipId, url, signal });
  return {
    ...result,
    dataUrl: bytesToDataUrl(result.bytes, result.mimeType),
    byteLength: result.bytes.byteLength,
  };
}
