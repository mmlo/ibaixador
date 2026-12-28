import { t } from './i18n.js';

export function resolveCurrentLightboxItem(state, getLightboxList) {
  const list = getLightboxList(state.lightboxSource);
  if (state.lightboxItemId) {
    const idx = list.findIndex((it) => it && it.id === state.lightboxItemId);
    if (idx >= 0) {
      state.lightboxIndex = idx;
      state.lightboxCurrentItem = list[idx];
      return list[idx];
    }
    if (state.lightboxCurrentItem && state.lightboxCurrentItem.id === state.lightboxItemId) {
      return state.lightboxCurrentItem;
    }
    return null;
  }
  return list[state.lightboxIndex] || null;
}

export function createLightboxController(deps) {
  const {
    U, applyPayload, attachImageWithFallback, btnRescan, btnSettings, buildFallbackNode, dataUrlToBlob, decryptSunoItem, ext, favGrid, getCachedTabBlobAudio, getFilteredFavorites, getFilteredItems, getFilteredRecordings, getKindLabel, getSelectedUrlForItem, getSunoClipId, isActiveSourceTabVideoItem, isLiveStreamItem, isMseOnlyItem, isRecordingMatchingItem, isSafePreviewSrc, isYouTubeVodItem, lbAudioTrack, lbCapturePost, lbClose, lbCopyUrl, lbDelete, lbDownload, lbFav, lbKind, lbMediaHost, lbNext, lbPostLink, lbPrev, lbQuality, lbSpecs, lbTitle, lightbox, mediaGrid, mode, mountCustomAudioPlayer, mountCustomVideoPlayer, needsDirectDiskPermission, populateLightboxAudioSelect, populateLightboxQualitySelect, recGrid, resolveRecordingPlaybackBlob, resolveTabBlobAudio, resolveYouTubeVodForItem, settingsPopover, showToast, startRecordingStream, startSynchronizedTabClipRecording, state, stopRecordingStream, sunoDecryptCache, syncLightboxDownloadState, syncLightboxRecordButton, viewTabFavorites, viewTabRecordings,
  } = deps;

function cleanupLightboxMedia() {
  if (typeof state.activeLightboxCleanup === 'function') {
    try {
      state.activeLightboxCleanup();
    } catch {
      // ignore cleanup error
    }
  }
  state.activeLightboxCleanup = null;
  state.activeLightboxVideoCtrl = null;
  state.activeLightboxMountedUrl = '';
  lbMediaHost.replaceChildren();
}

function updateLightboxSpecs(item) {
  const specs = [];
  const dims = U.formatDimensions(item.width, item.height);
  if (dims) specs.push(dims);
  const dur = U.formatDuration(item.durationMs);
  if (dur) specs.push(dur);
  if (item.ext) specs.push(item.ext.toUpperCase());
  lbSpecs.textContent = specs.join(' · ');
}

function buildPosterTabTrimDeck(item) {
  const deck = document.createElement('div');
  deck.className = 'lb-player-deck lb-poster-trim-deck';

  const trimBar = document.createElement('div');
  trimBar.className = 'lb-trim-bar';

  const startGroup = document.createElement('label');
  startGroup.className = 'lb-trim-group';
  const startLabel = document.createElement('span');
  startLabel.textContent = t('uiLbTrimStart', 'Início');
  const startInput = document.createElement('input');
  startInput.type = 'text';
  startInput.className = 'lb-trim-input';
  startInput.value = '00:00';
  startInput.title = t('uiLbTrimTimeTitle', 'Tempo (MM:SS ou HH:MM:SS)');
  const markStartBtn = document.createElement('button');
  markStartBtn.type = 'button';
  markStartBtn.className = 'lb-ctrl-btn';
  markStartBtn.textContent = t('uiLbTrimNowStart', '[ Agora');
  markStartBtn.title = t('uiLbTrimNowStartTitle', 'Usar tempo atual do vídeo na aba como início');
  startGroup.append(startLabel, startInput, markStartBtn);

  const endGroup = document.createElement('label');
  endGroup.className = 'lb-trim-group';
  const endLabel = document.createElement('span');
  endLabel.textContent = t('uiLbTrimEnd', 'Fim');
  const endInput = document.createElement('input');
  endInput.type = 'text';
  endInput.className = 'lb-trim-input';
  endInput.value = '00:30';
  endInput.title = t('uiLbTrimTimeTitle', 'Tempo (MM:SS ou HH:MM:SS)');
  const markEndBtn = document.createElement('button');
  markEndBtn.type = 'button';
  markEndBtn.className = 'lb-ctrl-btn';
  markEndBtn.textContent = t('uiLbTrimNowEnd', 'Agora ]');
  markEndBtn.title = t('uiLbTrimNowEndTitle', 'Usar tempo atual do vídeo na aba como fim');
  endGroup.append(endLabel, endInput, markEndBtn);

  const trimDurEl = document.createElement('span');
  trimDurEl.className = 'lb-trim-dur';

  const cutDlBtn = document.createElement('button');
  cutDlBtn.type = 'button';
  cutDlBtn.className = 'primary-btn lb-trim-cut-btn';
  cutDlBtn.textContent = t('uiLbTrimRecordFromTab', '✂ Gravar trecho pela aba');

  trimBar.append(startGroup, endGroup, trimDurEl, cutDlBtn);
  deck.appendChild(trimBar);

  let knownDur = item.durationMs > 0 ? item.durationMs / 1000 : 0;
  let clipStartSec = 0;
  let clipEndSec = knownDur > 0 ? Math.min(knownDur, 30) : 30;

  const updateTrimUi = () => {
    const forceHours = knownDur >= 3600 || clipEndSec >= 3600;
    if (document.activeElement !== startInput) {
      startInput.value = U.formatTimecode(clipStartSec, forceHours);
    }
    if (document.activeElement !== endInput) {
      endInput.value = U.formatTimecode(clipEndSec, forceHours);
    }
    const span = clipEndSec - clipStartSec;
    const valid = span >= 0.5 && clipStartSec >= 0 && (knownDur <= 0 || clipEndSec <= knownDur + 0.5);
    startInput.classList.toggle('is-invalid', !valid);
    endInput.classList.toggle('is-invalid', !valid);
    cutDlBtn.disabled = !valid || cutDlBtn.classList.contains('is-progress');
    if (isRecordingMatchingItem(state.recording, item)) {
      cutDlBtn.textContent = t('uiLbTrimStopRec', '■ Parar gravação');
    } else if (!cutDlBtn.classList.contains('is-progress')) {
      cutDlBtn.textContent = t('uiLbTrimRecordFromTab', '✂ Gravar trecho pela aba');
    }
    trimDurEl.textContent = valid
      ? t('uiLbTrimRange', 'Trecho: $1', [U.formatTimecode(span, span >= 3600)])
      : t('uiLbTrimInvalid', 'Trecho inválido');
  };

  const queryTabState = () =>
    ext.runtime
      .sendMessage({ type: 'GET_SOURCE_TAB_VIDEO_STATE', tabId: state.tabId })
      .catch(() => null);

  updateTrimUi();
  queryTabState().then((st) => {
    if (!deck.isConnected || state.lightboxItemId !== item.id || !st?.ok) return;
    const tabDur = Number(st.duration);
    if (Number.isFinite(tabDur) && tabDur > 0) knownDur = tabDur;
    const cur = Math.max(0, Math.floor(Number(st.currentTime) || 0));
    clipStartSec = knownDur > 0 ? Math.min(cur, Math.max(0, knownDur - 1)) : cur;
    clipEndSec = knownDur > 0 ? Math.min(knownDur, clipStartSec + 30) : clipStartSec + 30;
    if (knownDur > 0 && clipEndSec - clipStartSec < 0.5) {
      clipStartSec = Math.max(0, knownDur - 10);
      clipEndSec = knownDur;
    }
    updateTrimUi();
  });

  markStartBtn.addEventListener('click', async () => {
    const st = await queryTabState();
    const cur = Math.max(0, Math.floor(Number(st?.currentTime) || 0));
    if (Number.isFinite(Number(st?.duration)) && Number(st.duration) > 0) knownDur = Number(st.duration);
    clipStartSec = cur;
    if (clipEndSec <= clipStartSec + 0.5) {
      clipEndSec = knownDur > 0 ? Math.min(knownDur, clipStartSec + 30) : clipStartSec + 30;
    }
    updateTrimUi();
  });

  markEndBtn.addEventListener('click', async () => {
    const st = await queryTabState();
    const cur = Math.max(0, Math.ceil(Number(st?.currentTime) || 0));
    if (Number.isFinite(Number(st?.duration)) && Number(st.duration) > 0) knownDur = Number(st.duration);
    clipEndSec = knownDur > 0 ? Math.min(knownDur, cur) : cur;
    if (clipEndSec <= clipStartSec + 0.5) {
      clipStartSec = Math.max(0, clipEndSec - 10);
    }
    updateTrimUi();
  });

  const commitStart = () => {
    const parsed = U.parseTimecode(startInput.value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      clipStartSec = knownDur > 0 ? Math.min(parsed, Math.max(0, knownDur - 0.5)) : parsed;
      if (clipEndSec <= clipStartSec + 0.5) {
        clipEndSec = knownDur > 0 ? Math.min(knownDur, clipStartSec + 10) : clipStartSec + 10;
      }
    }
    updateTrimUi();
  };
  const commitEnd = () => {
    const parsed = U.parseTimecode(endInput.value);
    if (Number.isFinite(parsed) && parsed > 0) {
      clipEndSec = knownDur > 0 ? Math.min(parsed, knownDur) : parsed;
      if (clipEndSec <= clipStartSec + 0.5) {
        clipStartSec = Math.max(0, clipEndSec - 10);
      }
    }
    updateTrimUi();
  };
  startInput.addEventListener('change', commitStart);
  startInput.addEventListener('blur', commitStart);
  endInput.addEventListener('change', commitEnd);
  endInput.addEventListener('blur', commitEnd);

  cutDlBtn.addEventListener('click', async () => {
    if (isRecordingMatchingItem(state.recording, item)) {
      await stopRecordingStream();
      return;
    }
    const prevText = cutDlBtn.textContent;
    cutDlBtn.disabled = true;
    cutDlBtn.classList.add('is-progress');
    cutDlBtn.textContent = t('uiLbTrimStarting', 'Iniciando...');
    try {
      await startSynchronizedTabClipRecording(item, clipStartSec, clipEndSec);
      const endLabel = U.formatTimecode(clipEndSec, clipEndSec >= 3600);
      showToast(t('uiLbTrimStartedToast', 'Gravando trecho pelo player da aba (para automaticamente em $1).', [endLabel]), 'success');
    } catch (err) {
      showToast(String(err?.message || err || t('uiLbTrimStartFail', 'Falha ao iniciar gravação do trecho.')), 'error');
    } finally {
      cutDlBtn.classList.remove('is-progress');
      cutDlBtn.textContent = prevText;
      updateTrimUi();
    }
  });

  return deck;
}

function renderPosterWithOverlay(item, labelText, clickable, onClickHandler, hintText = '', extraDeckEl = null) {
  const stage = document.createElement('div');
  stage.className = 'lb-poster-stage';
  const isDirectImageOrGif =
    item.kind === 'image' ||
    item.kind === 'post-capture' ||
    (item.kind === 'gif' && !/\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(item.url || item.mediaUrl || ''));
  const rawPreview = isDirectImageOrGif
    ? (item.url || item.mediaUrl || item.previewUrl)
    : (item.posterUrl || (item.previewUrl && !item.previewUrl.includes('.m3u8') ? item.previewUrl : ''));
  const imgSrc = item.thumbDataUrl || rawPreview;
  const isVideoOverlayPreview =
    (U.isVideoUrlLike ? U.isVideoUrlLike(imgSrc, '') : imgSrc.includes('.m3u8')) ||
    (U.isAudioUrlLike ? U.isAudioUrlLike(imgSrc, '') : false);

  if (imgSrc && !isVideoOverlayPreview && !imgSrc.startsWith('blob:')) {
    const img = document.createElement('img');
    img.alt = item.caption || item.title || getKindLabel(item.kind);
    const isDetachedItem = Boolean(item.isFavorite || item.isSavedRecording);
    const favSafeRef = isDetachedItem ? (item.postUrl || item.pageUrl || '') : (item.postUrl || item.pageUrl || state.pageUrl || '');
    attachImageWithFallback(img, imgSrc, favSafeRef, () => img.replaceWith(buildFallbackNode(item)), { allowPageFallback: !isDetachedItem });
    stage.appendChild(img);
  } else {
    stage.appendChild(buildFallbackNode(item));
  }

  if (labelText) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lb-play-overlay';
    btn.textContent = labelText;
    btn.disabled = !clickable;
    if (clickable && typeof onClickHandler === 'function') {
      btn.addEventListener('click', onClickHandler);
    }
    if (hintText) {
      const group = document.createElement('div');
      group.className = 'lb-poster-overlay-group';
      const hint = document.createElement('div');
      hint.className = 'lb-poster-hint';
      hint.textContent = hintText;
      group.append(btn, hint);
      stage.appendChild(group);
    } else {
      stage.appendChild(btn);
    }
  }

  if (extraDeckEl) {
    const wrap = document.createElement('div');
    wrap.className = 'lb-poster-wrap';
    wrap.append(stage, extraDeckEl);
    lbMediaHost.appendChild(wrap);
  } else {
    lbMediaHost.appendChild(stage);
  }
}


async function reconnectLiveLightbox(item) {
  if (!item) return;
  let freshItem = null;
  try {
    const res = await ext.runtime.sendMessage({ type: 'GET_TAB_MEDIA', tabId: state.tabId });
    if (res && Array.isArray(res.items)) {
      applyPayload({ ...res, supported: res.supported !== false });
      freshItem =
        state.items.find((it) => it.id === item.id) ||
        state.items.find((it) => isLiveStreamItem(it) && it.hlsUrl) ||
        null;
    }
    const candidate = freshItem?.hlsUrl || '';
    if (!candidate || (U.isAudioOnlyHlsUrl && U.isAudioOnlyHlsUrl(candidate))) {
      const rescan = await ext.runtime.sendMessage({ type: 'RESCAN_TAB', tabId: state.tabId });
      if (rescan && Array.isArray(rescan.items)) {
        applyPayload({ ...rescan, supported: rescan.supported !== false });
        freshItem =
          state.items.find((it) => it.id === item.id) ||
          state.items.find((it) => isLiveStreamItem(it) && it.hlsUrl) ||
          freshItem;
      }
    }
  } catch {
    // Keep existing item
  }
  if (lightbox.hidden || state.lightboxItemId !== item.id) return;
  const target = freshItem || item;
  if (target.hlsUrl && U.cleanHlsPlaylistUrl) {
    target.hlsUrl = U.cleanHlsPlaylistUrl(target.hlsUrl);
  }
  renderLightboxMedia(target);
}


function renderLightboxMedia(item, opts = {}) {
  cleanupLightboxMedia();
  const renderSeq = (state.lightboxRenderSeq = (state.lightboxRenderSeq || 0) + 1);

  // Direct local playback for saved recordings & clips (IndexedDB or PC FileHandle)
  if (item?.isSavedRecording) {
    const itemId = item.id;
    renderPosterWithOverlay(item, t('uiLbLoadingRec', 'Carregando gravação...'), false);
    resolveRecordingPlaybackBlob(item, { requestPermission: mode !== 'popup' })
      .then(async (blob) => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        cleanupLightboxMedia();
        if (!blob) {
          const needsPerm =
            item.directDisk && typeof needsDirectDiskPermission === 'function'
              ? await needsDirectDiskPermission(item)
              : false;
          if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
          if (needsPerm) {
            if (mode === 'popup') {
              renderPosterWithOverlay(
                item,
                t('uiLbPermPopupBtn', 'Abrir em tela cheia para autorizar pasta'),
                true,
                () => {
                  ext.runtime
                    .sendMessage({ type: 'OPEN_GALLERY_TAB', tabId: state.tabId, view: 'recordings' })
                    .then(() => {
                      if (typeof window?.close === 'function') window.close();
                    })
                    .catch(() => {});
                },
                t('uiLbPermPopupHint', 'O navegador exige permissão de leitura após reiniciar — abra em tela cheia para autorizar.')
              );
            } else {
              renderPosterWithOverlay(
                item,
                t('uiLbPermRetryBtn', 'Autorizar acesso à pasta'),
                true,
                () => renderLightboxMedia(item),
                t('uiLbPermRetryHint', 'Clique para autorizar leitura da pasta no PC e reproduzir esta gravação.')
              );
            }
            return;
          }
          const canShowFolder = typeof item.downloadId === 'number';
          renderPosterWithOverlay(
            item,
            canShowFolder ? t('uiLbShowFolder', 'Mostrar na pasta') : t('uiLbFileMissing', 'Arquivo não encontrado no disco'),
            canShowFolder,
            canShowFolder
              ? () => ext.runtime.sendMessage({ type: 'SHOW_DOWNLOAD_IN_FOLDER', downloadId: item.downloadId }).catch(() => {})
              : null,
            item.relativePath || item.filename || t('uiLbFileMovedHint', 'O arquivo pode ter sido movido da pasta original.')
          );
          return;
        }
        const playbackUrl = URL.createObjectURL(blob);
        const isAudioRec = item.kind === 'audio' || item.ext === 'm4a' || item.ext === 'mp3';
        try {
          if (isAudioRec) {
            mountCustomAudioPlayer(item, playbackUrl);
          } else {
            mountCustomVideoPlayer(item, {
              videoSrc: playbackUrl,
              audioSrc: '',
              mode: 'direct',
              isLive: false,
            });
          }
        } catch (mountErr) {
          try { URL.revokeObjectURL(playbackUrl); } catch { /* ignore */ }
          throw mountErr;
        }
        const prevCleanup = state.activeLightboxCleanup;
        state.activeLightboxCleanup = () => {
          try {
            prevCleanup?.();
          } finally {
            try {
              URL.revokeObjectURL(playbackUrl);
            } catch {
              // ignore
            }
          }
        };
      })
      .catch(() => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        cleanupLightboxMedia();
        renderPosterWithOverlay(item, t('uiLbOpenRecFail', 'Não foi possível abrir esta gravação'), false);
      });
    return;
  }

  // Direct pure-browser playback for live streams (HLS or live MSE mirror from source tab)
  if (isLiveStreamItem(item)) {
    if (item.hlsUrl) {
      mountCustomVideoPlayer(item, {
        hlsUrl: item.hlsUrl,
        mode: 'hls',
        isLive: true,
      });
      return;
    }
    if (item.isPrimaryVideo && state.tabId) {
      mountCustomVideoPlayer(item, {
        mode: 'tab-mse-live',
        isLive: true,
      });
      return;
    }
  }

  if (isYouTubeVodItem(item)) {
    const stream = item.previewStream;
    if (stream && stream.videoUrl) {
      mountCustomVideoPlayer(item, {
        videoSrc: stream.videoUrl,
        audioSrc: stream.audioUrl || '',
        videoFormat: stream.videoFormat || null,
        audioFormat: stream.audioFormat || null,
        mode: stream.mode || (stream.videoFormat ? 'yt-dash-mse' : (stream.audioUrl ? 'av-sync' : 'direct')),
        startAtSec: Number(opts.startAtSec) || 0,
        autoPlay: opts.autoPlay !== false,
      });
      return;
    }

    const itemId = item.id;
    renderPosterWithOverlay(item, t('uiLbLoadingPlayer', 'Carregando player...'), false);
    resolveYouTubeVodForItem(item, Boolean(opts.forceRefresh))
      .then((res) => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        if (res?.isLive) {
          lbQuality.hidden = true;
          if (lbAudioTrack) lbAudioTrack.hidden = true;
          lbDownload.hidden = true;
          syncLightboxRecordButton(item);
          renderLightboxMedia(item);
          return;
        }
        if (res?.ok && res.item?.previewStream?.videoUrl) {
          const resolved = res.item;
          state.lightboxCurrentItem = resolved;
          updateLightboxSpecs(resolved);
          populateLightboxQualitySelect(resolved);
          populateLightboxAudioSelect(resolved);
          syncLightboxRecordButton(resolved);
          syncLightboxDownloadState(resolved);
          cleanupLightboxMedia();
          mountCustomVideoPlayer(resolved, {
            videoSrc: resolved.previewStream.videoUrl,
            audioSrc: resolved.previewStream.audioUrl || '',
            videoFormat: resolved.previewStream.videoFormat || null,
            audioFormat: resolved.previewStream.audioFormat || null,
            mode: resolved.previewStream.mode || (resolved.previewStream.videoFormat ? 'yt-dash-mse' : (resolved.previewStream.audioUrl ? 'av-sync' : 'direct')),
            startAtSec: Number(opts.startAtSec) || 0,
            autoPlay: opts.autoPlay !== false,
          });
          return;
        }
        cleanupLightboxMedia();
        if (isActiveSourceTabVideoItem(item)) {
          renderPosterWithOverlay(
            item,
            t('uiLbRecordClipNow', '● Gravar trecho agora'),
            true,
            () => startRecordingStream(item),
            t('uiLbRecordClipHint', 'Captura direta pelo player da aba — grave agora ou recorte Início/Fim abaixo'),
            buildPosterTabTrimDeck(item)
          );
        } else {
          renderPosterWithOverlay(
            item,
            t('uiLbRetryPlayer', '▶ Tentar carregar player'),
            true,
            () => {
              state.ytVodCacheById.delete(item.id);
              renderLightboxMedia(item, { forceRefresh: true });
            },
            res?.error || t('uiLbLoadVideoFail', 'Não foi possível carregar este vídeo')
          );
        }
      })
      .catch(() => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        cleanupLightboxMedia();
        renderPosterWithOverlay(item, t('uiLbRetryPlayer', '▶ Tentar carregar player'), true, () => {
          state.ytVodCacheById.delete(item.id);
          renderLightboxMedia(item, { forceRefresh: true });
        });
      });
    return;
  }

  const chosenUrl = getSelectedUrlForItem(item);
  if (isMseOnlyItem(item)) {
    if (item.isPrimaryVideo) {
      renderPosterWithOverlay(
        item,
        t('uiLbRecordThisVideo', '● Gravar este vídeo'),
        true,
        () => {
          startRecordingStream(item);
        },
        t('uiLbRecordMseHint', 'Grava enquanto o vídeo toca na aba — ou defina Início/Fim abaixo'),
        !isLiveStreamItem(item) ? buildPosterTabTrimDeck(item) : null
      );
    } else {
      renderPosterWithOverlay(item, t('uiLbOpenTabToRecord', 'Abrir na aba para gravar'), true, () => {
        const targetUrl = item.postUrl || item.pageUrl || item.url || '';
        if (!targetUrl) return;
        ext.runtime.sendMessage({ type: 'NAVIGATE_SOURCE_TAB', tabId: state.tabId, url: targetUrl });
        showToast(t('uiCardOpeningInTabToast', 'Abrindo vídeo na aba para poder gravar...'));
      });
    }
    return;
  }

  if (item.sunoEncrypted && (item.kind === 'audio' || item.kind === 'video')) {
    const itemId = item.id;
    const mountDecryptedSuno = (decrypted) => {
      const playbackUrl = URL.createObjectURL(decrypted.blob || dataUrlToBlob(decrypted.dataUrl));
      try {
        if (item.kind === 'audio') {
          mountCustomAudioPlayer(item, playbackUrl);
        } else {
          mountCustomVideoPlayer(item, { videoSrc: playbackUrl, audioSrc: '', mode: 'direct' });
        }
      } catch (mountErr) {
        try { URL.revokeObjectURL(playbackUrl); } catch { /* ignore */ }
        throw mountErr;
      }
      const prevCleanup = state.activeLightboxCleanup;
      state.activeLightboxCleanup = () => {
        try {
          prevCleanup?.();
        } finally {
          try {
            URL.revokeObjectURL(playbackUrl);
          } catch {
            // ignore
          }
        }
      };
    };

    const cached = sunoDecryptCache.get(getSunoClipId(item));
    if (cached) {
      mountDecryptedSuno(cached);
      return;
    }

    // Nothing on screen mentions the protection: just the cover until the
    // track is ready, then the player replaces it.
    renderPosterWithOverlay(item, '', false);
    decryptSunoItem(item)
      .then((decrypted) => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        cleanupLightboxMedia();
        mountDecryptedSuno(decrypted);
      })
      .catch((err) => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        cleanupLightboxMedia();
        renderPosterWithOverlay(item, t('uiLbAudioRetry', 'Falha ao carregar o áudio — clique para tentar de novo'), true, () => {
          renderLightboxMedia(item);
        });
        showToast(String(err?.message || err), 'error');
      });
    return;
  }

  if (item.kind === 'video' && chosenUrl) {
    if (chosenUrl.startsWith('blob:') && (typeof location === 'undefined' || !chosenUrl.startsWith(`blob:${location.origin}/`))) {
      renderPosterWithOverlay(
        item,
        isActiveSourceTabVideoItem(item)
          ? t('uiLbRecordThisVideo', '● Gravar este vídeo')
          : t('uiLbOpenOriginalTab', 'Abrir na aba original'),
        Boolean(isActiveSourceTabVideoItem(item) || item.postUrl),
        () => {
          if (isActiveSourceTabVideoItem(item)) startRecordingStream(item);
          else if (item.postUrl && U.isSafeHttpUrl(item.postUrl)) {
            ext.runtime.sendMessage({ type: 'NAVIGATE_SOURCE_TAB', tabId: state.tabId, url: item.postUrl });
          }
        },
        t('uiLbBlobOriginHint', 'Vídeos blob: pertencem à aba original e não podem ser reproduzidos diretamente no visualizador.')
      );
      return;
    }
    if (chosenUrl.includes('.m3u8')) {
      if (!isSafePreviewSrc(chosenUrl) || (U.isSafeHttpUrl && !U.isSafeHttpUrl(chosenUrl))) return;
      state.activeLightboxMountedUrl = chosenUrl;
      mountCustomVideoPlayer(item, {
        hlsUrl: chosenUrl,
        mode: 'hls',
      });
    } else if (isSafePreviewSrc(chosenUrl)) {
      state.activeLightboxMountedUrl = chosenUrl;
      mountCustomVideoPlayer(item, {
        videoSrc: chosenUrl,
        audioSrc: '',
        mode: 'direct',
      });
    }
    return;
  }

  if (item.kind === 'audio' && chosenUrl && chosenUrl.startsWith('blob:') && !isSafePreviewSrc(chosenUrl)) {
    const itemId = item.id;
    const pageOrigin = U.safeParseUrl(state.pageUrl)?.origin || '';
    const blobOrigin = U.safeParseUrl(chosenUrl.slice(5))?.origin || '';
    const originMismatch = Boolean(item.isFavorite && (!pageOrigin || !blobOrigin || pageOrigin !== blobOrigin));
    if (!state.tabId || originMismatch || typeof resolveTabBlobAudio !== 'function') {
      const targetPage = item.postUrl || item.pageUrl || '';
      renderPosterWithOverlay(
        item,
        t('uiLbOpenOriginalTab', 'Abrir na aba original'),
        Boolean(targetPage && U.isSafeHttpUrl(targetPage)),
        targetPage && U.isSafeHttpUrl(targetPage)
          ? () => ext.runtime.sendMessage({ type: 'NAVIGATE_SOURCE_TAB', tabId: state.tabId, url: targetPage })
          : null,
        t('uiLbAudioBlobExpiredHint', 'Áudio blob: pertence à aba original. Abra a página novamente para reproduzir ou baixar.')
      );
      return;
    }

    const mountLocalAudioBlob = (resolved) => {
      const playbackUrl = URL.createObjectURL(resolved.blob);
      try {
        mountCustomAudioPlayer(item, playbackUrl);
      } catch (mountErr) {
        try { URL.revokeObjectURL(playbackUrl); } catch { /* ignore */ }
        throw mountErr;
      }
      const prevCleanup = state.activeLightboxCleanup;
      state.activeLightboxCleanup = () => {
        try {
          prevCleanup?.();
        } finally {
          try {
            URL.revokeObjectURL(playbackUrl);
          } catch {
            // ignore
          }
        }
      };
    };

    const cached = typeof getCachedTabBlobAudio === 'function' ? getCachedTabBlobAudio(chosenUrl) : null;
    if (cached) {
      state.activeLightboxMountedUrl = chosenUrl;
      mountLocalAudioBlob(cached);
      return;
    }

    state.activeLightboxMountedUrl = chosenUrl;
    renderPosterWithOverlay(item, t('uiLbLoadingAudio', 'Carregando áudio...'), false);
    resolveTabBlobAudio(item, chosenUrl)
      .then((resolved) => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        cleanupLightboxMedia();
        updateLightboxSpecs(item);
        mountLocalAudioBlob(resolved);
      })
      .catch((err) => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        cleanupLightboxMedia();
        renderPosterWithOverlay(
          item,
          t('uiLbAudioRetry', 'Falha ao carregar o áudio — clique para tentar de novo'),
          true,
          () => renderLightboxMedia(item),
          String(err?.message || err || '')
        );
      });
    return;
  }

  if (item.kind === 'audio' && chosenUrl && isSafePreviewSrc(chosenUrl)) {
    state.activeLightboxMountedUrl = chosenUrl;
    if (/^https?:\/\//i.test(chosenUrl)) {
      const ref = item.isFavorite ? (item.postUrl || item.pageUrl || '') : (item.postUrl || item.pageUrl || state.pageUrl || '');
      const itemId = item.id;
      const p = ref
        ? ext.runtime.sendMessage({ type: 'ENSURE_REFERER_RULE', url: chosenUrl, referer: ref }).catch(() => {})
        : Promise.resolve();
      p.then(() => {
        if (lightbox.hidden || state.lightboxItemId !== itemId || state.lightboxRenderSeq !== renderSeq) return;
        mountCustomAudioPlayer(item, chosenUrl);
      });
    } else {
      mountCustomAudioPlayer(item, chosenUrl);
    }
    return;
  }

  if (item.kind === 'gif' && chosenUrl && !chosenUrl.includes('.m3u8')) {
    const isVideoBackedGif =
      /\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(chosenUrl) ||
      ['mp4', 'webm', 'mov'].includes((item.ext || '').toLowerCase());
    if (isVideoBackedGif && isSafePreviewSrc(chosenUrl)) {
      const vid = document.createElement('video');
      const gifPoster = item.posterUrl || item.thumbDataUrl || '';
      if (gifPoster && isSafePreviewSrc(gifPoster)) vid.poster = gifPoster;
      vid.autoplay = true;
      vid.loop = true;
      vid.muted = true;
      vid.playsInline = true;
      let gifDestroyed = false;
      const onGifErr = () => {
        if (gifDestroyed) return;
        lbMediaHost.replaceChildren();
        renderPosterWithOverlay(item, '', false);
      };
      vid.addEventListener('error', onGifErr, { once: true });
      state.activeLightboxCleanup = () => {
        gifDestroyed = true;
        vid.removeEventListener('error', onGifErr);
        try {
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
        } catch {
          // ignore
        }
      };
      lbMediaHost.appendChild(vid);
      const gifRef = item.isFavorite ? (item.postUrl || item.pageUrl || '') : (item.postUrl || item.pageUrl || state.pageUrl || '');
      if (/^https?:\/\//i.test(chosenUrl) && gifRef) {
        ext.runtime
          .sendMessage({ type: 'ENSURE_REFERER_RULE', url: chosenUrl, referer: gifRef })
          .catch(() => {})
          .then(() => {
            if (!gifDestroyed) vid.src = chosenUrl;
          });
      } else {
        vid.src = chosenUrl;
      }
      return;
    }
    renderPosterWithOverlay(item, '', false);
    return;
  }

  renderPosterWithOverlay(item, '', false);
}

function getLightboxList(source = state.lightboxSource) {
  if (source === 'recordings') return getFilteredRecordings();
  if (source === 'favorites') return getFilteredFavorites();
  return getFilteredItems(false);
}

function openLightbox(visibleIndex, source = 'gallery') {
  const list = getLightboxList(source);
  if (visibleIndex < 0 || visibleIndex >= list.length) return;
  const wasHidden = lightbox.hidden;
  if (wasHidden) {
    state.lastFocusedBeforeLightbox = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  if (settingsPopover && !settingsPopover.hidden) {
    settingsPopover.hidden = true;
    btnSettings?.setAttribute?.('aria-expanded', 'false');
  }
  const prevItemId = state.lightboxItemId;
  state.lightboxIndex = visibleIndex;
  state.lightboxSource = source;
  const item = list[visibleIndex];
  if (prevItemId && prevItemId !== item.id) {
    state.pendingLightboxSeekSec = 0;
  }
  state.lightboxItemId = item.id;
  state.lightboxCurrentItem = item;

  const isRecSource = source === 'recordings';
  lbKind.textContent = isRecSource
    ? (item.isClip
        ? t('uiRecKindClip', 'Trecho gravado')
        : item.kind === 'audio'
          ? t('uiRecKindAudio', 'Áudio gravado')
          : t('uiRecKindVideo', 'Gravação'))
    : getKindLabel(item.kind);
  lbTitle.textContent = isRecSource
    ? (item.author ? `@${item.author.replace(/^@/, '')} — ${item.title || item.filename}` : (item.title || item.filename || ''))
    : (item.author ? `@${item.author}` : (item.title || item.caption || item.filename || ''));
  updateLightboxSpecs(item);

  const linkUrl = item.postUrl || item.pageUrl || '';
  if (linkUrl && U.isSafeHttpUrl(linkUrl)) {
    lbPostLink.href = linkUrl;
    lbPostLink.hidden = false;
  } else {
    lbPostLink.removeAttribute('href');
    lbPostLink.hidden = true;
  }

  if (isRecSource) {
    lbQuality.hidden = true;
    if (lbAudioTrack) lbAudioTrack.hidden = true;
    lbCapturePost.hidden = true;
    lbFav.hidden = true;
    lbCopyUrl.hidden = !linkUrl;
    lbDelete.hidden = false;
    lbDelete.textContent = t('uiRecDeleteBtn', 'Excluir');
    lbDownload.hidden = false;
    lbDownload.textContent = t('uiRecSaveCopyShortcut', 'Salvar cópia (D)');
  } else {
    lbFav.hidden = false;
    lbCopyUrl.hidden = false;
    lbDelete.textContent = t('uiRemove', 'Remover');
    lbDownload.textContent = t('uiDownloadShortcut', 'Baixar (D)');
    const isLive = isLiveStreamItem(item);
    if (isLive || isMseOnlyItem(item)) {
      lbQuality.hidden = true;
      if (lbAudioTrack) lbAudioTrack.hidden = true;
      lbDownload.hidden = true;
    } else {
      lbDownload.hidden = false;
      populateLightboxQualitySelect(item);
      populateLightboxAudioSelect(item);
    }
    const parsedPage = U.safeParseUrl(state.pageUrl);
    lbCapturePost.hidden = !(source === 'gallery' && parsedPage && U.isXHostname(parsedPage.hostname) && item.postId);
    lbDelete.hidden = source !== 'gallery';
    lbFav.textContent = state.favoritesById.has(item.id)
      ? t('uiFavoritedBtn', '★ Nos Favoritos')
      : t('uiFavorite', '★ Favoritar');
  }
  syncLightboxRecordButton(item);

  lbPrev.disabled = visibleIndex <= 0;
  lbNext.disabled = visibleIndex >= list.length - 1;
  lightbox.hidden = false;
  syncLightboxDownloadState(item);

  renderLightboxMedia(item);
  if (wasHidden) {
    requestAnimationFrame(() => lbClose?.focus?.());
  }
}

function closeLightbox() {
  state.lightboxRenderSeq = (state.lightboxRenderSeq || 0) + 1;
  lightbox.hidden = true;
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch?.(() => {});
  }
  cleanupLightboxMedia();
  state.pendingLightboxSeekSec = 0;
  state.lightboxIndex = -1;
  state.lightboxItemId = null;
  state.lightboxCurrentItem = null;
  const prevFocus = state.lastFocusedBeforeLightbox;
  state.lastFocusedBeforeLightbox = null;
  if (prevFocus && prevFocus.isConnected) {
    try { prevFocus.focus(); } catch { /* ignore */ }
  } else {
    const fallbackEl =
      state.view === 'recordings'
        ? (recGrid?.querySelector?.('.media-card button, .media-card [tabindex]') || viewTabRecordings || null)
        : state.view === 'favorites'
          ? (favGrid?.querySelector?.('.media-card button, .media-card [tabindex]') || viewTabFavorites || null)
          : (mediaGrid?.querySelector?.('.media-card button, .media-card [tabindex]') || btnRescan || null);
    if (fallbackEl && fallbackEl.isConnected) {
      try { fallbackEl.focus(); } catch { /* ignore */ }
    }
  }
}

function getCurrentLightboxItem() {
  return resolveCurrentLightboxItem(state, getLightboxList);
}


  return {
    cleanupLightboxMedia,
    updateLightboxSpecs,
    buildPosterTabTrimDeck,
    renderPosterWithOverlay,
    reconnectLiveLightbox,
    renderLightboxMedia,
    getLightboxList,
    openLightbox,
    closeLightbox,
    getCurrentLightboxItem,
  };
}
