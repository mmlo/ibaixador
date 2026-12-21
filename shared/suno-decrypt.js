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

const SUNO_REFERER = 'https://suno.com/';
const SUNO_ORIGIN = 'https://suno.com';
const SUNO_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

const CLIP_API = 'https://studio-api-prod.suno.com/api/clip/{clipId}';
const RIGHTS_API = 'https://studio-api-prod.suno.com/api/mango/rights';
const CDN_M4A = 'https://d2lwuy8qc234o3.cloudfront.net/1/clip/{clipId}.m4a';
const CDN_MP3 = 'https://cdn1.suno.ai/{clipId}.mp3';

const PROTECTED_HOSTS = ['d2lwuy8qc234o3.cloudfront.net', 'cdn1.suno.ai', 'cdn2.suno.ai', 'cdn-o.suno.ai'];
const CLIP_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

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
  if (host.endsWith('suno.com') && parsed.pathname.includes('/api/forbidden')) return true;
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

export function isKnownAudioFormat(bytes) {
  if (!bytes || bytes.byteLength < 2) return false;
  const head = bytes.subarray(0, 16);
  const ascii = (from, to) => (head.length >= to ? String.fromCharCode(...head.subarray(from, to)) : '');
  if (ascii(4, 8) === 'ftyp') return true;
  if (ascii(0, 4) === 'fLaC') return true;
  if (ascii(0, 3) === 'ID3') return true;
  if (ascii(0, 4) === 'OggS') return true;
  if (ascii(0, 4) === 'RIFF') return true;
  if (ascii(0, 4) === 'EBML') return true;
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return true;
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return true;
  return false;
}

function sunoHeaders(extra = {}) {
  return {
    'User-Agent': SUNO_USER_AGENT,
    Referer: SUNO_REFERER,
    Origin: SUNO_ORIGIN,
    ...extra,
  };
}

async function fetchJson(url, signal) {
  const res = await fetch(url, {
    signal,
    cache: 'no-store',
    credentials: 'omit',
    headers: sunoHeaders({ Accept: 'application/json' }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchSunoClip(clipId, signal) {
  try {
    return await fetchJson(CLIP_API.replace('{clipId}', encodeURIComponent(clipId)), signal);
  } catch {
    return null;
  }
}

async function fetchSunoRights(clipId, signal) {
  const res = await fetch(RIGHTS_API, {
    method: 'POST',
    signal,
    cache: 'no-store',
    credentials: 'omit',
    headers: sunoHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({
      content_params: { content_id: clipId, content_type: 'clip' },
    }),
  });
  if (!res.ok) throw new Error(`Falha ao carregar o áudio (HTTP ${res.status}).`);
  const data = await res.json();
  if (!data?.key || !data?.iv || !data?.glt) {
    throw new Error('Não foi possível carregar esta faixa.');
  }
  return data;
}

export async function decryptSunoBytes(encryptedBytes, clipId, rights) {
  const clipBytes = new TextEncoder().encode(clipId);
  const guestTokenHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rights.glt));
  const userKey = await crypto.subtle.importKey('raw', guestTokenHash, { name: 'AES-GCM' }, false, ['decrypt']);

  const unwrap = async (wrappedBase64) => {
    const raw = Uint8Array.from(atob(wrappedBase64), (ch) => ch.charCodeAt(0));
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
    if (!/^https?:\/\//i.test(url)) return;
    seen.add(url);
    out.push(url);
  };

  if (isProtectedSunoAudioUrl(preferredUrl)) push(preferredUrl);

  const clip = await fetchSunoClip(clipId, signal);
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
    try {
      const res = await fetch(candidate, {
        signal,
        cache: 'no-store',
        credentials: 'omit',
        headers: sunoHeaders({ Accept: 'audio/*,*/*;q=0.8' }),
      });
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status}`);
        continue;
      }
      const buffer = new Uint8Array(await res.arrayBuffer());
      if (buffer.byteLength === 0) {
        lastError = new Error('Resposta de áudio vazia.');
        continue;
      }
      if (isKnownAudioFormat(buffer)) {
        return { bytes: buffer, ...descriptor, sourceUrl: candidate, clip };
      }
      const rights = await fetchSunoRights(normalizedId, signal);
      const decrypted = await decryptSunoBytes(buffer, normalizedId, rights);
      if (!isKnownAudioFormat(decrypted)) {
        lastError = new Error('Áudio em formato desconhecido.');
        continue;
      }
      return { bytes: decrypted, ...descriptor, sourceUrl: candidate, clip };
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastError = err;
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
