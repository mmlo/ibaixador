function resolvePlaylistUrl(uri, baseUrl) {
  return new URL(uri, baseUrl).href;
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

export function parseMasterPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const streams = [];
  let hasSeparateAudio = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MEDIA:') && line.includes('TYPE=AUDIO')) {
      hasSeparateAudio = true;
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const nextLine = lines[i + 1];
      if (nextLine && !nextLine.startsWith('#')) {
        streams.push({
          url: resolvePlaylistUrl(nextLine, baseUrl),
          bandwidth: Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH']) || 0,
          resolution: attrs.RESOLUTION || '',
        });
      }
    }
  }

  streams.sort((a, b) => b.bandwidth - a.bandwidth);
  return { streams, hasSeparateAudio };
}

export function parseMediaPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const segments = [];
  let initUri = null;
  let encrypted = false;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      if (attrs.METHOD && attrs.METHOD !== 'NONE') {
        encrypted = true;
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) initUri = resolvePlaylistUrl(attrs.URI, baseUrl);
    } else if (!line.startsWith('#')) {
      segments.push(resolvePlaylistUrl(line, baseUrl));
    }
  }

  return { initUri, segments, encrypted };
}

export async function downloadHlsToBlob(m3u8Url, options = {}) {
  const { signal, onProgress } = options;

  const masterRes = await fetch(m3u8Url, { signal });
  if (!masterRes.ok) throw new Error(`Falha ao carregar playlist HLS (${masterRes.status})`);
  const masterText = await masterRes.text();

  let mediaUrl = m3u8Url;
  let mediaText = masterText;
  let hasSeparateAudio = false;

  if (masterText.includes('#EXT-X-STREAM-INF:')) {
    const parsedMaster = parseMasterPlaylist(masterText, m3u8Url);
    hasSeparateAudio = parsedMaster.hasSeparateAudio;
    if (!parsedMaster.streams.length) {
      throw new Error('Nenhuma variante de vídeo encontrada na playlist HLS.');
    }
    mediaUrl = parsedMaster.streams[0].url;
    const mediaRes = await fetch(mediaUrl, { signal });
    if (!mediaRes.ok) throw new Error(`Falha ao carregar stream HLS (${mediaRes.status})`);
    mediaText = await mediaRes.text();
  }

  const { initUri, segments, encrypted } = parseMediaPlaylist(mediaText, mediaUrl);
  if (encrypted) {
    throw new Error('Stream HLS criptografado (DRM/AES) não suportado para mesclagem direta.');
  }
  if (!segments.length) {
    throw new Error('Playlist HLS vazia (sem segmentos).');
  }

  const buffers = [];
  let done = 0;
  const total = segments.length + (initUri ? 1 : 0);

  if (initUri) {
    const initRes = await fetch(initUri, { signal });
    if (!initRes.ok) throw new Error(`Falha ao baixar segmento inicial (${initRes.status})`);
    buffers.push(await initRes.arrayBuffer());
    done++;
    if (onProgress) onProgress(done, total);
  }

  for (const segUrl of segments) {
    if (signal?.aborted) throw new DOMException('Cancelado', 'AbortError');
    const segRes = await fetch(segUrl, { signal });
    if (!segRes.ok) throw new Error(`Falha ao baixar segmento (${segRes.status})`);
    buffers.push(await segRes.arrayBuffer());
    done++;
    if (onProgress) onProgress(done, total);
  }

  const isFmp4 = Boolean(initUri) || segments[0].includes('.m4s') || segments[0].includes('.mp4');
  const mimeType = isFmp4 ? 'video/mp4' : 'video/mp2t';
  const ext = isFmp4 ? 'mp4' : 'ts';

  return {
    blob: new Blob(buffers, { type: mimeType }),
    mimeType,
    ext,
    hasSeparateAudio,
  };
}
