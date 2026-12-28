import { t } from './i18n.js';

export function createTrashSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const p1 = document.createElementNS(ns, 'polyline');
  p1.setAttribute('points', '3 6 5 6 21 6');
  const p2 = document.createElementNS(ns, 'path');
  p2.setAttribute('d', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6');
  const p3 = document.createElementNS(ns, 'path');
  p3.setAttribute('d', 'M10 11v6M14 11v6M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2');
  svg.append(p1, p2, p3);
  return svg;
}

export function buildPlayIcon() {
  const wrap = document.createElement('div');
  wrap.className = 'card-play-indicator';
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'currentColor');
  const poly = document.createElementNS(ns, 'polygon');
  poly.setAttribute('points', '6,4 20,12 6,20');
  svg.appendChild(poly);
  wrap.appendChild(svg);
  return wrap;
}

export function createStarSvg(filled) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', filled ? 'currentColor' : 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  const poly = document.createElementNS(ns, 'polygon');
  poly.setAttribute('points', '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2');
  svg.appendChild(poly);
  return svg;
}


export function isSafePreviewSrc(src, U = globalThis.IBaixadorUtils, ext = globalThis.IBaixadorBrowser?.getExtApi?.()) {
  if (!src || typeof src !== 'string') return false;
  const s = src.trim();
  if (!s) return false;
  if (s.startsWith('data:')) {
    return typeof U.isSafeRasterImageDataUrl === 'function'
      ? U.isSafeRasterImageDataUrl(s)
      : /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp|x-icon);/i.test(s);
  }
  if (s.startsWith('blob:')) {
    return typeof location !== 'undefined' && s.startsWith(`blob:${location.origin}/`);
  }
  if (/^icons\/[a-z0-9/_-]+\.(?:svg|png)$/i.test(s)) return true;
  const ownPrefix = ext?.runtime?.getURL?.('') || '';
  if (ownPrefix && s.startsWith(ownPrefix)) {
    try {
      const p = new URL(s).pathname || '';
      return p.startsWith('/icons/') || p.startsWith('/_favicon');
    } catch {
      return false;
    }
  }
  return U.isSafeHttpUrl(s);
}


export function createMediaCardsController(deps) {
  const {
    U, bindAndSyncDownloadButton, btnCaptureXTop, confirmAndRemoveItems, contextBanner, countSavedClipsForItem, downloadSingleItem, emptyDesc, emptyState, emptyTitle, ext, formatRecordingStats, getEffectiveVariantsForItem, getFilteredItems, getKindLabel, getRecordingElapsedSec, getRunningFullBgJobForItem, getSelectedAudioTrackIdForItem, getSelectedVariantForItem, getVariantKey, isEffectiveItemDownloaded, isFilteredByMinSize, isItemDownloaded, isLiveStreamItem, isMseOnlyItem, isRecordableStreamItem, isRecordingActive, isRecordingMatchingItem, loadMedia, mediaGrid, openLightbox, renderLiveRecordBar, selectAudioTrackForItem, showToast, startRecordingStream, state, stopRecordingStream, syncLightboxDownloadState, toggleFavoriteFromItem, toggleSelection, updateBatchBar, updateCounts,
  } = deps;

function renderContextBanner() {
  contextBanner.replaceChildren();
  contextBanner.hidden = true;

  if (state.missingHostPermission) {
    const textSpan = document.createElement('span');
    textSpan.className = 'banner-text';
    textSpan.textContent = t('uiCtxFirefoxPerm', 'No Firefox, autorize o acesso aos sites para detectar mídias automaticamente em todas as páginas.');
    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'banner-actions';
    const allowBtn = document.createElement('button');
    allowBtn.type = 'button';
    allowBtn.className = 'primary-btn';
    allowBtn.textContent = t('uiCtxFirefoxAllow', 'Permitir acesso aos sites');
    allowBtn.addEventListener('click', () => {
      if (!ext.permissions?.request) return;
      ext.permissions
        .request({ origins: ['<all_urls>'] })
        .then((granted) => {
          if (granted) {
            state.missingHostPermission = false;
            renderContextBanner();
            loadMedia('RESCAN_TAB');
          } else {
            showToast(t('uiCtxFirefoxDenied', 'Permissão não concedida. Autorize em about:addons para detecção automática.'), 'error');
          }
        })
        .catch((err) => {
          showToast(String(err?.message || err), 'error');
        });
    });
    actionsDiv.appendChild(allowBtn);
    contextBanner.append(textSpan, actionsDiv);
    contextBanner.hidden = false;
    return;
  }

  if (!state.supported) return;

  const hasUnresolved = state.items.some((i) => i.needsResolve && (state.showAuxiliary || !i.isAuxiliary));
  const parsedUrl = U.safeParseUrl(state.pageUrl);
  const isX = parsedUrl && U.isXHostname(parsedUrl.hostname);
  const isSuno = parsedUrl && U.isSunoHostname && U.isSunoHostname(parsedUrl.hostname);
  btnCaptureXTop.hidden = !isX;

  const isXProfileMedia = isX && /^\/[^/]+\/media\/?$/i.test(parsedUrl.pathname);
  const hasDirectAudio = state.items.some((i) => i.kind === 'audio' && (state.showAuxiliary || !i.isAuxiliary));
  const showSunoProtectedNotice = Boolean(isSuno && state.sunoProtectedCount > 0 && !hasDirectAudio);

  if (!hasUnresolved && !isXProfileMedia && !showSunoProtectedNotice) return;

  const textSpan = document.createElement('span');
  textSpan.className = 'banner-text';
  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'banner-actions';

  if (hasUnresolved) {
    textSpan.textContent = t('uiCtxUnresolved', 'Alguns vídeos ainda não expuseram o MP4 direto. Recarregue a aba de origem ou reproduza o vídeo para capturar.');
    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.className = 'ghost-btn';
    reloadBtn.textContent = t('uiCtxReloadTab', 'Recarregar aba');
    reloadBtn.addEventListener('click', () => {
      ext.runtime.sendMessage({ type: 'RELOAD_SOURCE_TAB', tabId: state.tabId });
      showToast(t('uiCtxReloadingToast', 'Recarregando aba para capturar streams...'));
    });
    actionsDiv.appendChild(reloadBtn);
  } else if (showSunoProtectedNotice) {
    textSpan.textContent = t('uiCtxSunoNotice', 'Algumas faixas do Suno não puderam ser carregadas. Dê play nas faixas ou reescaneie a página.');
    const rescanBtn = document.createElement('button');
    rescanBtn.type = 'button';
    rescanBtn.className = 'ghost-btn';
    rescanBtn.textContent = t('uiRescan', 'Reescanear');
    rescanBtn.addEventListener('click', () => loadMedia('RESCAN_TAB'));
    actionsDiv.appendChild(rescanBtn);
  } else if (isXProfileMedia) {
    const isVideoFilter = parsedUrl.searchParams.get('filter') === 'video';
    const username = parsedUrl.pathname.split('/').filter(Boolean)[0];
    textSpan.textContent = isVideoFilter
      ? t('uiCtxXVideosTab', 'Perfil @$1 na aba Vídeos. Fotos já vistas permanecem acumuladas aqui.', [username])
      : t('uiCtxXPhotosTab', 'Perfil @$1 na aba Fotos. Alterne para Vídeos para carregar os vídeos deste perfil.', [username]);

    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'ghost-btn';
    switchBtn.textContent = isVideoFilter
      ? t('uiCtxXOpenPhotos', 'Abrir aba Fotos no X')
      : t('uiCtxXOpenVideos', 'Abrir aba Vídeos no X');
    switchBtn.addEventListener('click', () => {
      const targetUrl = isVideoFilter
        ? `https://x.com/${username}/media`
        : `https://x.com/${username}/media?filter=video`;
      if (!U.isSafeHttpUrl(targetUrl)) return;
      ext.runtime.sendMessage({ type: 'NAVIGATE_SOURCE_TAB', tabId: state.tabId, url: targetUrl });
      showToast(isVideoFilter ? t('uiCtxXOpeningPhotos', 'Abrindo Fotos no X...') : t('uiCtxXOpeningVideos', 'Abrindo Vídeos no X...'));
    });
    actionsDiv.appendChild(switchBtn);
  }

  contextBanner.append(textSpan, actionsDiv);
  contextBanner.hidden = false;
}

function buildFallbackNode(item) {
  const box = document.createElement('div');
  box.className = `card-fallback${item.kind === 'audio' ? ' is-audio' : ''}`;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '26');
  svg.setAttribute('height', '26');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  if (item.kind === 'video') {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', '2');
    r.setAttribute('y', '4');
    r.setAttribute('width', '15');
    r.setAttribute('height', '16');
    r.setAttribute('rx', '2');
    const p = document.createElementNS(ns, 'polygon');
    p.setAttribute('points', '17 8 22 5 22 19 17 16');
    svg.append(r, p);
  } else if (item.kind === 'audio') {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M9 18V5l12-2v13');
    const c1 = document.createElementNS(ns, 'circle');
    c1.setAttribute('cx', '6');
    c1.setAttribute('cy', '18');
    c1.setAttribute('r', '3');
    const c2 = document.createElementNS(ns, 'circle');
    c2.setAttribute('cx', '18');
    c2.setAttribute('cy', '16');
    c2.setAttribute('r', '3');
    svg.append(p, c1, c2);
  } else {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', '3');
    r.setAttribute('y', '3');
    r.setAttribute('width', '18');
    r.setAttribute('height', '18');
    r.setAttribute('rx', '2');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'm3 16 5-5 4 4 3-3 6 6');
    svg.append(r, path);
  }
  const label = document.createElement('span');
  const isM3u8 = item.ext === 'm3u8' || (item.url && item.url.includes('.m3u8'));
  const isLiveItem = isLiveStreamItem(item);
  label.textContent =
    item.kind === 'video'
      ? (isLiveItem
          ? t('uiFallbackWatchLive', 'Assistir ao vivo')
          : isM3u8
            ? t('uiFallbackHls', 'Stream HLS (.m3u8)')
            : t('uiFallbackNoThumb', 'Sem miniatura'))
      : item.kind === 'audio'
        ? (item.ext ? item.ext.toUpperCase() : t('uiFallbackAudio', 'Áudio'))
        : t('uiFallbackNoPreview', 'Sem prévia');
  box.append(svg, label);
  return box;
}


const imageFallbackCache = new Map();
const IMAGE_FALLBACK_CACHE_MAX = 120;
const IMAGE_FALLBACK_CACHE_MAX_BYTES = 30 * 1024 * 1024;
let imageFallbackCacheBytes = 0;

function clearImageFallbackCache() {
  imageFallbackCache.clear();
  imageFallbackCacheBytes = 0;
}

function setImageFallbackCacheEntry(key, dataUrl) {
  const prev = imageFallbackCache.get(key);
  if (prev) {
    imageFallbackCacheBytes = Math.max(0, imageFallbackCacheBytes - prev.length);
    imageFallbackCache.delete(key);
  }
  const len = typeof dataUrl === 'string' ? dataUrl.length : 0;
  if (len === 0 || len > IMAGE_FALLBACK_CACHE_MAX_BYTES) return;
  imageFallbackCache.set(key, dataUrl);
  imageFallbackCacheBytes += len;
  while (
    imageFallbackCache.size > 1 &&
    (imageFallbackCache.size > IMAGE_FALLBACK_CACHE_MAX || imageFallbackCacheBytes > IMAGE_FALLBACK_CACHE_MAX_BYTES)
  ) {
    const oldest = imageFallbackCache.keys().next().value;
    if (oldest === undefined) break;
    const removed = imageFallbackCache.get(oldest);
    imageFallbackCacheBytes = Math.max(0, imageFallbackCacheBytes - (removed ? removed.length : 0));
    imageFallbackCache.delete(oldest);
  }
}


function attachImageWithFallback(imgEl, rawSrc, refererUrl, onFinalFailure, options = {}) {
  if (!rawSrc || !isSafePreviewSrc(rawSrc, U, ext)) {
    if (typeof onFinalFailure === 'function') onFinalFailure();
    return;
  }
  const fail = () => {
    if (typeof onFinalFailure === 'function') onFinalFailure();
  };
  const allowPageFallback = options?.allowPageFallback !== false;
  const effectiveReferer = refererUrl || (allowPageFallback ? (state.pageUrl || '') : '');

  if (imageFallbackCache.has(rawSrc)) {
    imgEl.addEventListener('error', fail, { once: true });
    imgEl.src = imageFallbackCache.get(rawSrc);
    return;
  }

  imgEl.addEventListener(
    'error',
    () => {
      if (!/^https?:\/\//i.test(rawSrc)) {
        fail();
        return;
      }
      ext.runtime
        .sendMessage({
          type: 'FETCH_IMAGE_WITH_REFERER',
          url: rawSrc,
          referer: effectiveReferer,
        })
        .then((res) => {
          if (res?.ok && res.dataUrl && isSafePreviewSrc(res.dataUrl, U, ext)) {
            setImageFallbackCacheEntry(rawSrc, res.dataUrl);
            if (!imgEl.isConnected) return;
            imgEl.addEventListener('error', fail, { once: true });
            imgEl.src = res.dataUrl;
          } else {
            fail();
          }
        })
        .catch(fail);
    },
    { once: true }
  );

  imgEl.src = rawSrc;
}

function createMediaCard(item, visibleIndex) {
  const card = document.createElement('article');
  card.className = `media-card${state.selectedIds.has(item.id) ? ' is-selected' : ''}`;
  card.setAttribute('role', 'listitem');
  card.dataset.id = item.id;

  const stage = document.createElement('div');
  stage.className = 'card-stage';
  stage.tabIndex = 0;
  stage.setAttribute('role', 'button');
  stage.setAttribute('aria-label', t('uiCardOpenLabel', 'Abrir $1', [item.caption || item.title || getKindLabel(item.kind)]));
  const openThisCard = () => {
    const liveIdx = getFilteredItems(false).findIndex((it) => it && it.id === item.id);
    openLightbox(liveIdx >= 0 ? liveIdx : visibleIndex, 'gallery');
  };
  stage.addEventListener('click', (e) => {
    if (e.target.closest('input')) return;
    if (state.selectMode) {
      toggleSelection(item.id, e.shiftKey);
      return;
    }
    openThisCard();
  });
  stage.addEventListener('keydown', (e) => {
    if (e.target !== stage) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (state.selectMode) {
        toggleSelection(item.id, e.shiftKey);
        return;
      }
      openThisCard();
    }
  });

  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'card-select-check';
  check.checked = state.selectedIds.has(item.id);
  check.setAttribute('aria-label', t('uiCardSelectLabel', 'Selecionar $1', [getKindLabel(item.kind)]));
  check.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSelection(item.id, e.shiftKey);
  });

  const rawPreviewCandidate = item.previewUrl || item.posterUrl || ((item.kind === 'video' || item.kind === 'audio') ? '' : item.url);
  const previewSrc = rawPreviewCandidate && !rawPreviewCandidate.startsWith('blob:') ? rawPreviewCandidate : '';
  const isAvFilePreview =
    (U.isVideoUrlLike ? U.isVideoUrlLike(previewSrc, '') : /\.(?:mp4|webm|mov|m4v|m3u8|mpd)(?:[?#]|$)/i.test(previewSrc)) ||
    (U.isAudioUrlLike ? U.isAudioUrlLike(previewSrc, '') : /\.(?:mp3|m4a|wav|ogg|opus|flac|aac|weba)(?:[?#]|$)/i.test(previewSrc));
  let hasVisualPreview = false;
  let playOverlay = null;

  if (item.kind === 'gif' && previewSrc && isSafePreviewSrc(previewSrc, U, ext) && (previewSrc.includes('.mp4') || previewSrc.includes('.webm'))) {
    hasVisualPreview = true;
    const vid = document.createElement('video');
    vid.className = 'card-thumb';
    vid.src = previewSrc;
    if (item.posterUrl && isSafePreviewSrc(item.posterUrl, U, ext)) vid.poster = item.posterUrl;
    vid.autoplay = true;
    vid.loop = true;
    vid.muted = true;
    vid.playsInline = true;
    vid.addEventListener('error', () => vid.replaceWith(buildFallbackNode(item)), { once: true });
    stage.appendChild(vid);
  } else if (previewSrc && !isAvFilePreview) {
    hasVisualPreview = true;
    const img = document.createElement('img');
    img.className = 'card-thumb';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = item.caption || getKindLabel(item.kind);
    attachImageWithFallback(img, previewSrc, item.postUrl || state.pageUrl, () => {
      img.replaceWith(buildFallbackNode(item));
      if (playOverlay) playOverlay.remove();
    });
    img.addEventListener('load', () => {
      if (!card.isConnected) return;
      const liveItem = state.items.find((it) => it && it.id === item.id);
      if (!liveItem) return;
      const nw = img.naturalWidth || 0;
      const nh = img.naturalHeight || 0;
      if (liveItem.kind !== 'video' && liveItem.kind !== 'audio' && nw > 0 && nh > 0 && (!liveItem.width || !liveItem.height)) {
        liveItem.width = nw;
        liveItem.height = nh;
        if (isFilteredByMinSize(liveItem)) {
          card.remove();
          updateCounts();
          if (mediaGrid.children.length === 0) renderGallery();
          return;
        }
        const parts = [U.formatDimensions(nw, nh)];
        if (liveItem.ext) parts.push(liveItem.ext.toUpperCase());
        const nextSpec = parts.filter(Boolean).join(' · ');
        if (specsEl && nextSpec) specsEl.textContent = nextSpec;
      }
    });
    stage.appendChild(img);
  } else {
    stage.appendChild(buildFallbackNode(item));
  }

  const isLive = isLiveStreamItem(item);
  const canRecord = isRecordableStreamItem(item);
  const isThisCardRecording = isRecordingMatchingItem(state.recording, item);
  if (isLive) {
    const liveBadge = document.createElement('span');
    liveBadge.className = `card-live-badge${isThisCardRecording ? ' is-recording' : ''}`;
    liveBadge.textContent = isThisCardRecording
      ? (state.recording.status === 'stopping'
          ? t('uiCardBadgeSaving', 'SALVANDO')
          : t('uiCardBadgeRecording', '● GRAVANDO'))
      : t('uiLiveBadge', 'AO VIVO');
    stage.appendChild(liveBadge);
  }

  if (item.kind === 'video' || item.kind === 'audio') {
    if (hasVisualPreview || isLive || item.kind === 'audio') {
      playOverlay = buildPlayIcon();
      stage.appendChild(playOverlay);
    }
    const durText = U.formatDuration(item.durationMs);
    if (durText) {
      const dur = document.createElement('span');
      dur.className = 'card-duration';
      dur.textContent = durText;
      stage.appendChild(dur);
    }
  }

  const body = document.createElement('div');
  body.className = 'card-body';

  const meta = document.createElement('div');
  meta.className = 'card-meta';
  const kindEl = document.createElement('span');
  kindEl.className = 'card-kind-label';
  kindEl.textContent = getKindLabel(item.kind);

  const specsParts = [];
  const dims = U.formatDimensions(item.width, item.height);
  if (dims) specsParts.push(dims);
  if (item.ext) specsParts.push(item.ext.toUpperCase());
  const specsEl = document.createElement('span');
  specsEl.className = 'card-specs';
  specsEl.textContent = specsParts.join(' · ');
  meta.append(kindEl);
  meta.append(specsEl);

  const subEl = document.createElement('div');
  subEl.className = 'card-sub';
  if (item.author) {
    subEl.textContent = `@${item.author}${item.caption ? ` — ${item.caption}` : ''}`;
  } else if (item.caption) {
    subEl.textContent = item.caption;
  } else {
    subEl.textContent = item.filename || item.site || '';
  }

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const effectiveVariants = getEffectiveVariantsForItem(item);
  if (!isLive && effectiveVariants.length > 1) {
    const sel = document.createElement('select');
    sel.className = 'card-variant-select';
    sel.setAttribute('aria-label', t('uiCardQualityAria', 'Qualidade do vídeo'));
    const selectedVariant = getSelectedVariantForItem(item);
    const selectedKey = getVariantKey(selectedVariant);
    for (const v of effectiveVariants) {
      const vKey = getVariantKey(v);
      const opt = document.createElement('option');
      opt.value = vKey;
      opt.textContent = v.label || 'MP4';
      if (vKey === selectedKey) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => {
      const chosen = effectiveVariants.find((v) => getVariantKey(v) === sel.value);
      const isDefaultSelected = effectiveVariants.length > 0 && getVariantKey(effectiveVariants[0]) === sel.value;
      state.selectedVariantKeyById.set(item.id, sel.value);
      if (chosen?.url) state.selectedVariantUrlById.set(item.id, chosen.url);
      else state.selectedVariantUrlById.delete(item.id);
      if (isItemDownloaded(item)) {
        const dlEntry = state.downloadedMap.get(item.id);
        const dlVars = Array.isArray(dlEntry?.downloadedVariants) ? dlEntry.downloadedVariants : [];
        const matchedDownloaded = dlVars.some(
          (dv) =>
            dv &&
            typeof dv === 'object' &&
            ((dv.variantKey && dv.variantKey === sel.value) || (Boolean(dv.isDefaultVariant) && isDefaultSelected))
        );
        if (isDefaultSelected && dlVars.length === 0) {
          state.reDownloadDirtyIds.delete(item.id);
        } else if (matchedDownloaded) {
          state.reDownloadDirtyIds.delete(item.id);
        } else {
          state.reDownloadDirtyIds.add(item.id);
        }
      }
      const cardDlBtn = actions.querySelector('.card-download-btn');
      if (cardDlBtn && !cardDlBtn.classList.contains('is-progress')) {
        bindAndSyncDownloadButton(cardDlBtn, {
          item,
          isDone: isEffectiveItemDownloaded(item),
          isLightbox: false,
        });
      }
      if (state.lightboxItemId === item.id) {
        syncLightboxDownloadState(item);
      }
    });
    actions.appendChild(sel);
  }

  if (!isLive && Array.isArray(item.audioTracks) && item.audioTracks.length > 1) {
    const audioSel = document.createElement('select');
    audioSel.className = 'card-variant-select card-audio-select';
    audioSel.setAttribute('aria-label', t('uiLbAudioTrackAria', 'Canal de áudio'));
    audioSel.title = t('uiLbAudioTrackAria', 'Canal de áudio');
    const activeAudioId = getSelectedAudioTrackIdForItem(item);
    for (const tr of item.audioTracks) {
      const opt = document.createElement('option');
      opt.value = tr.id;
      opt.textContent = `🔊 ${tr.label}`;
      if (tr.id === activeAudioId) opt.selected = true;
      audioSel.appendChild(opt);
    }
    audioSel.addEventListener('click', (e) => e.stopPropagation());
    audioSel.addEventListener('change', () => {
      selectAudioTrackForItem(item, audioSel.value);
    });
    actions.appendChild(audioSel);
  }

  const isFav = state.favoritesById.has(item.id);
  const favBtn = document.createElement('button');
  favBtn.type = 'button';
  favBtn.className = `card-icon-btn${isFav ? ' is-favorited' : ''}`;
  favBtn.title = isFav ? t('uiCardFavRemove', 'Remover dos Favoritos') : t('uiCardFavAdd', 'Salvar nos Favoritos');
  favBtn.setAttribute('aria-label', favBtn.title);
  favBtn.appendChild(createStarSvg(isFav));
  favBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleFavoriteFromItem(item);
  });
  actions.appendChild(favBtn);

  const delGalleryBtn = document.createElement('button');
  delGalleryBtn.type = 'button';
  delGalleryBtn.className = 'card-icon-btn is-delete';
  delGalleryBtn.title = t('uiCardRemoveGallery', 'Remover da galeria');
  delGalleryBtn.setAttribute('aria-label', t('uiCardRemoveGallery', 'Remover da galeria'));
  delGalleryBtn.appendChild(createTrashSvg());
  delGalleryBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    confirmAndRemoveItems([item], t('uiRemoveGalleryTitleOne', 'Remover item da galeria?'));
  });
  actions.appendChild(delGalleryBtn);

  const isThisRecording = isRecordingMatchingItem(state.recording, item);
  const isMseOnly = isMseOnlyItem(item);
  if (isLive || (isMseOnly && item.isPrimaryVideo)) {
    const recBtn = document.createElement('button');
    recBtn.type = 'button';
    recBtn.className = `card-record-btn${isThisRecording ? ' is-recording' : ''}`;
    recBtn.disabled = isThisRecording ? state.recording.status === 'stopping' : isRecordingActive(state.recording);
    recBtn.textContent = isThisRecording
      ? (state.recording.status === 'stopping'
          ? t('uiCardBtnFinalizing', 'Finalizando...')
          : t('uiCardBtnStopTime', '■ Parar $1', [U.formatTimecode(getRecordingElapsedSec(state.recording), false)]))
      : (isLive ? t('uiCardBtnRecordLive', '● Gravar live') : t('uiCardBtnRecord', '● Gravar'));
    recBtn.title = isThisRecording
      ? t('uiCardBtnStopTitle', 'Parar gravação ($1)', [formatRecordingStats(state.recording)])
      : isRecordingActive(state.recording)
        ? t('uiCardBtnActiveTitle', 'Já existe uma gravação ativa nesta aba')
        : isLive
          ? t('uiCardBtnRecordLiveTitle', 'Gravar transmissão ao vivo')
          : t('uiCardBtnRecordMseTitle', 'Gravar em tempo real enquanto o vídeo toca na aba (qualidade original)');
    recBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isThisRecording) stopRecordingStream();
      else startRecordingStream(item);
    });
    actions.appendChild(recBtn);
  } else if (isMseOnly) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'card-download-btn';
    openBtn.textContent = t('uiCardBtnOpenInTab', 'Abrir na aba');
    openBtn.title = t('uiCardBtnOpenInTabTitle', 'Abrir este vídeo na aba para reproduzir e gravar');
    openBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetUrl = item.postUrl || item.url || '';
      if (!targetUrl || !U.isSafeHttpUrl(targetUrl)) return;
      ext.runtime.sendMessage({ type: 'NAVIGATE_SOURCE_TAB', tabId: state.tabId, url: targetUrl });
      showToast(t('uiCardOpeningInTabToast', 'Abrindo vídeo na aba para poder gravar...'));
    });
    actions.appendChild(openBtn);
  } else {
    if (canRecord) {
      const savedClips = countSavedClipsForItem(item);
      const recBtn = document.createElement('button');
      recBtn.type = 'button';
      recBtn.className = `card-record-btn is-clip${isThisRecording ? ' is-recording' : ''}${!isThisRecording && savedClips > 0 ? ' has-saved-clips' : ''}`;
      recBtn.disabled = isThisRecording ? state.recording.status === 'stopping' : isRecordingActive(state.recording);
      recBtn.textContent = isThisRecording
        ? (state.recording.status === 'stopping'
            ? t('uiRecBtnSaving', 'Salvando...')
            : t('uiCardBtnStopTime', '■ Parar $1', [U.formatTimecode(getRecordingElapsedSec(state.recording), false)]))
        : (savedClips > 0 ? t('uiCardBtnClipCount', `● Trecho (${savedClips})`, [String(savedClips)]) : t('uiCardBtnClip', '● Trecho'));
      recBtn.title = isThisRecording
        ? t('uiCardBtnStopClipTitle', 'Parar gravação de trecho ($1)', [formatRecordingStats(state.recording)])
        : isRecordingActive(state.recording)
          ? t('uiCardBtnActiveTitle', 'Já existe uma gravação ativa nesta aba')
          : savedClips > 0
            ? (savedClips === 1
                ? t('uiCardBtnClipSavedTitleOne', '1 trecho salvo na aba Gravações — clique para gravar outro trecho')
                : t('uiCardBtnClipSavedTitleMany', '$1 trechos salvos na aba Gravações — clique para gravar outro trecho', [String(savedClips)]))
            : t('uiCardBtnClipTitle', 'Gravar apenas o trecho em reprodução');
      recBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isThisRecording) stopRecordingStream();
        else startRecordingStream(item);
      });
      actions.appendChild(recBtn);
    }

    const activeJob = getRunningFullBgJobForItem(item.id);
    const isDone = isEffectiveItemDownloaded(item);
    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'card-download-btn';
    bindAndSyncDownloadButton(dlBtn, {
      item,
      isDone,
      isLightbox: false,
      activeJob,
      waitingStream: Boolean(item.needsResolve && !item.hlsUrl),
    });
    dlBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      downloadSingleItem(item, dlBtn);
    });
    actions.appendChild(dlBtn);
  }

  body.append(meta, subEl, actions);
  card.append(check, stage, body);
  return card;
}

function releaseGridVideos(container) {
  if (!container) return;
  const vids = container.querySelectorAll('video');
  for (const v of vids) {
    try {
      v.pause();
      v.removeAttribute('src');
      v.load();
    } catch {
      // ignore
    }
  }
}

function renderGallery() {
  updateCounts();
  updateBatchBar();
  renderLiveRecordBar();
  renderContextBanner();

  if (!state.supported) {
    releaseGridVideos(mediaGrid);
    mediaGrid.replaceChildren();
    emptyTitle.textContent = t('uiEmptyUnsupportedTitle', 'Página não suportada');
    emptyDesc.textContent = state.error || t('uiEmptyUnsupportedDesc', 'Abra uma página HTTP/HTTPS comum para listar e baixar mídias.');
    emptyState.hidden = false;
    return;
  }

  const visible = getFilteredItems(false);
  releaseGridVideos(mediaGrid);
  mediaGrid.replaceChildren();

  if (visible.length === 0) {
    emptyTitle.textContent = state.items.length === 0
      ? t('uiEmptyNoMediaTitle', 'Nenhuma mídia encontrada ainda')
      : t('uiEmptyFilteredTitle', 'Nenhum item nesta categoria ou filtro');
    emptyDesc.textContent = state.items.length === 0
      ? t('uiEmptyNoMediaDesc', 'Role a página para carregar imagens ou vídeos e clique em Reescanear.')
      : t('uiEmptyFilteredDesc', 'Tente alternar para Todos, limpar a busca ou desmarcar "Ocultar baixados".');
    emptyState.hidden = false;
    return;
  }

  emptyState.hidden = true;
  const frag = document.createDocumentFragment();
  visible.forEach((item, idx) => frag.appendChild(createMediaCard(item, idx)));
  mediaGrid.appendChild(frag);
}


  return {
    renderContextBanner,
    buildFallbackNode,
    clearImageFallbackCache,
    setImageFallbackCacheEntry,
    attachImageWithFallback,
    createMediaCard,
    releaseGridVideos,
    renderGallery,
  };
}
