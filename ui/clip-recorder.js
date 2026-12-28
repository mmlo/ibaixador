import { ensureDirPermission, openWritableFileInCustomDir } from '../shared/folder-writer.js';
import {
  appendRecordingChunk,
  readRecordingAsBlob,
  deleteRecordingChunks,
  putRecordingMeta,
  stashRecordingFileHandle,
} from '../shared/recording-store.js';
import { createTabFallbackFetch, safeMediaFetch, readBytesWithLimit } from '../shared/tab-fetch.js';
import { extractYouTubeVodId } from '../shared/youtube-vod.js';
import { extractOrTrimMp4, trimAudioBytes } from '../shared/media-cutter.js';
import { t } from './i18n.js';

export function createClipRecorderController(deps) {
  const {
    Sites, U, canRecordClipOrStream, countSavedClipsForItem, dataUrlToBlob, decryptSunoItem, exportBlobViaBackground, ext, getCachedTabBlobAudio, getCurrentLightboxItem, getSelectedAudioTrackIdForItem, getSelectedUrlForItem, getSelectedVariantForItem, isMseOnlyItem, isSingleVideoPage, isYouTubeVodItem, lbLiveBadge, lbRecord, lightbox, liveRecordBar, loadRecordings, mediaGrid, mode, openSavedRecordingById, recActiveBanner, renderActiveRecordingBannerInRecordings, renderGallery, renderRecordings, resolveRecordingPlaybackBlob, resolveYouTubeVodForItem, sendTabFetchFromGallery, showToast, state, syncRecordingHeaderIndicator, tryWriteToCustomFolder,
  } = deps;

function isRecordingActive(rec = state.recording) {
  return Boolean(rec && (rec.status === 'starting' || rec.status === 'recording' || rec.status === 'stopping'));
}

function isLiveStreamItem(item) {
  if (!item || item.isSavedRecording || item.kind !== 'video') return false;
  if (item.hlsKnownVod) return false;
  if (item.isLiveStream) return true;
  const hasHls = Boolean(item.hlsUrl || item.ext === 'm3u8' || (item.url && item.url.includes('.m3u8')));
  return hasHls && !item.durationMs;
}

function getPrimaryRecordableItem() {
  if (state.recording?.itemId) {
    const match = state.items.find((it) => it.id === state.recording.itemId);
    if (match) return match;
  }
  const livePrimary = state.items.find((it) => isLiveStreamItem(it) && it.isPrimaryVideo);
  if (livePrimary) return livePrimary;
  const anyLive = state.items.find((it) => isLiveStreamItem(it));
  if (anyLive) return anyLive;
  const primaryVod = state.items.find((it) => it.kind === 'video' && it.isPrimaryVideo && canRecordClipOrStream(it, 'bar'));
  if (primaryVod) return primaryVod;
  if (isSingleVideoPage()) {
    return state.items.find((it) => it.kind === 'video' && !it.isAuxiliary) || null;
  }
  return null;
}

function getRecordingElapsedSec(rec) {
  if (!rec) return 0;
  if (isRecordingActive(rec) && rec.startedAt) {
    return Math.max(Number(rec.durationSec) || 0, Math.floor((Date.now() - rec.startedAt) / 1000));
  }
  return Number(rec.durationSec) || 0;
}

function formatRecordingStats(rec) {
  if (!rec) return '';
  const parts = [U.formatTimecode(getRecordingElapsedSec(rec), false)];
  const bytes = Number(rec.bytesWritten) || 0;
  if (bytes > 0) parts.push(U.formatBytes(bytes));
  return parts.join(' • ');
}

function updateRecordingDomOnly() {
  const rec = state.recording;
  const active = isRecordingActive(rec);
  const stats = formatRecordingStats(rec);
  const timeStr = U.formatTimecode(getRecordingElapsedSec(rec), false);
  const statsEl = liveRecordBar?.querySelector('#live-rec-stats');
  if (statsEl && active) {
    statsEl.textContent = stats;
  }
  const recStatsEl = recActiveBanner?.querySelector('#rec-active-stats');
  if (recStatsEl && active) {
    recStatsEl.textContent = stats;
  }
  syncRecordingHeaderIndicator();

  const cards = mediaGrid?.querySelectorAll('.media-card') || [];
  for (const card of cards) {
    const cardId = card.dataset.id || '';
    const isThis = active && rec?.itemId === cardId;
    const recBtn = card.querySelector('.card-record-btn');
    if (recBtn) {
      recBtn.classList.toggle('is-recording', isThis);
      recBtn.disabled = isThis ? rec.status === 'stopping' : active;
      if (isThis) {
        recBtn.textContent = rec.status === 'stopping'
          ? t('uiCardBtnFinalizing', 'Finalizando...')
          : t('uiCardBtnStopTime', '■ Parar $1', [timeStr]);
        recBtn.title = stats
          ? t('uiCardBtnStopTitle', 'Parar gravação ($1)', [stats])
          : t('uiRecBtnStopSave', '■ Parar e salvar');
      } else {
        const cardItem = state.items.find((it) => it.id === cardId);
        const cardIsLive = isLiveStreamItem(cardItem);
        const cardIsClip = recBtn.classList.contains('is-clip');
        const savedClips = cardIsClip && cardItem ? countSavedClipsForItem(cardItem) : 0;
        recBtn.textContent = cardIsLive
          ? t('uiCardBtnRecordLive', '● Gravar live')
          : cardIsClip
            ? (savedClips > 0 ? t('uiCardBtnClipCount', `● Trecho (${savedClips})`, [String(savedClips)]) : t('uiCardBtnClip', '● Trecho'))
            : t('uiCardBtnRecord', '● Gravar');
        recBtn.title = active
          ? t('uiCardBtnActiveTitle', 'Já existe uma gravação ativa nesta aba')
          : cardIsLive
            ? t('uiCardBtnRecordLiveTitle', 'Gravar transmissão ao vivo')
            : cardIsClip
              ? t('uiCardBtnClipTitle', 'Gravar apenas o trecho em reprodução')
              : t('uiCardBtnRecordMseTitle', 'Gravar em tempo real enquanto o vídeo toca na aba (qualidade original)');
      }
    }
    const badge = card.querySelector('.card-live-badge');
    if (badge) {
      badge.classList.toggle('is-recording', isThis);
      badge.textContent = isThis
        ? (rec.status === 'stopping' ? t('uiCardBadgeSaving', 'SALVANDO') : t('uiCardBadgeRecording', '● GRAVANDO'))
        : t('uiLiveBadge', 'AO VIVO');
    }
  }

  if (!lightbox.hidden) {
    syncLightboxRecordButton(getCurrentLightboxItem());
  }
}

function syncRecordingTicker() {
  if (isRecordingActive(state.recording)) {
    if (!state.recordingTickTimer) {
      state.recordingTickTimer = setInterval(updateRecordingDomOnly, 1000);
    }
  } else if (state.recordingTickTimer) {
    clearInterval(state.recordingTickTimer);
    state.recordingTickTimer = null;
  }
}

function renderLiveRecordBar() {
  if (!liveRecordBar) return;
  syncRecordingTicker();
  syncRecordingHeaderIndicator();
  renderActiveRecordingBannerInRecordings();
  liveRecordBar.replaceChildren();
  liveRecordBar.classList.remove('is-recording', 'is-saved', 'is-vod');

  if (!state.supported) {
    liveRecordBar.hidden = true;
    return;
  }

  const rec = state.recording;
  const active = isRecordingActive(rec);
  const primaryStream = getPrimaryRecordableItem();

  if (active) {
    liveRecordBar.classList.add('is-recording');
    const meta = document.createElement('div');
    meta.className = 'live-record-meta';
    const dot = document.createElement('span');
    dot.className = 'live-dot is-pulsing';
    dot.setAttribute('aria-hidden', 'true');

    const label = document.createElement('strong');
    label.textContent = rec.status === 'stopping'
      ? (rec.isClip ? t('uiClipSavingShort', 'Salvando trecho...') : t('uiClipFinalizing', 'Finalizando gravação...'))
      : (rec.isClip ? t('uiClipRecordingShort', 'Gravando trecho') : t('uiClipRecordingLive', 'Gravando live'));

    const stats = document.createElement('span');
    stats.id = 'live-rec-stats';
    stats.className = 'live-record-stats';
    stats.textContent = formatRecordingStats(rec);

    const engineLabel = document.createElement('span');
    engineLabel.className = 'live-record-stats';
    const stopTargetSuffix =
      rec.mode === 'tab-capture' && Number.isFinite(Number(rec.clipEndSec)) && Number(rec.clipEndSec) > 0
        ? t('uiClipStopsAt', ' • Para em $1', [U.formatTimecode(Number(rec.clipEndSec), Number(rec.clipEndSec) >= 3600)])
        : '';
    engineLabel.textContent = rec.directDisk
      ? t('uiClipDirectDisk', '• Salvando direto no disco$1', [stopTargetSuffix])
      : rec.mode === 'yt-vod-clip'
        ? t('uiClipOriginalQual', '• Trecho em qualidade original')
        : rec.mode === 'mse-capture'
          ? (rec.hasAudioTrack ? t('uiClipOrigVideoAudio', '• Qualidade original (Vídeo + Áudio)') : t('uiClipOriginalQual', '• Qualidade original'))
          : rec.mode === 'browser-bg'
            ? (rec.hasAudioTrack ? t('uiClipVideoAudio', '• Vídeo + Áudio') : t('uiClipVideoOnly', '• Vídeo'))
            : `${rec.audioOnly ? t('uiClipTabAudio', '• Áudio da aba$1', [stopTargetSuffix]) : t('uiClipTabCapture', '• Captura da aba$1', [stopTargetSuffix])}`;

    meta.append(dot, label, stats, engineLabel);

    const actions = document.createElement('div');
    actions.className = 'banner-actions';
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'record-btn is-recording';
    stopBtn.disabled = rec.status === 'stopping';
    stopBtn.textContent = rec.status === 'stopping'
      ? t('uiRecBtnSaving', 'Salvando...')
      : t('uiRecBtnStopSave', '■ Parar e salvar');
    stopBtn.addEventListener('click', () => stopRecordingStream());
    actions.appendChild(stopBtn);

    liveRecordBar.append(meta, actions);
    liveRecordBar.hidden = false;
    return;
  }

  if (rec && rec.status === 'done') {
    liveRecordBar.classList.add('is-saved');
    const meta = document.createElement('div');
    meta.className = 'live-record-meta';
    const text = document.createElement('span');
    const name = rec.filename || rec.relativePath || 'stream.mp4';
    const sizeText = rec.bytesWritten ? ` (${U.formatBytes(rec.bytesWritten)})` : '';
    text.textContent = rec.isClip
      ? t('uiClipSavedLabel', 'Trecho salvo: $1', [`${name}${sizeText}`])
      : t('uiClipRecSavedLabel', 'Gravação salva: $1', [`${name}${sizeText}`]);
    meta.appendChild(text);

    const actions = document.createElement('div');
    actions.className = 'banner-actions';
    const watchBtn = document.createElement('button');
    watchBtn.type = 'button';
    watchBtn.className = 'primary-btn';
    watchBtn.textContent = t('uiClipWatchNow', '▶ Assistir agora');
    watchBtn.addEventListener('click', () => {
      openSavedRecordingById(rec.recordingId, rec.filename || '');
    });
    actions.appendChild(watchBtn);
    if (typeof rec.downloadId === 'number') {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'ghost-btn';
      openBtn.textContent = t('uiLbShowFolder', 'Mostrar na pasta');
      openBtn.addEventListener('click', () => {
        ext.runtime.sendMessage({ type: 'SHOW_DOWNLOAD_IN_FOLDER', downloadId: rec.downloadId }).catch(() => {});
      });
      actions.appendChild(openBtn);
    }
    if (primaryStream) {
      const againBtn = document.createElement('button');
      againBtn.type = 'button';
      againBtn.className = `record-btn${rec.isClip ? ' is-vod' : ''}`;
      againBtn.textContent = rec.isClip ? t('uiClipNewClip', '● Novo trecho') : t('uiClipRecordAgain', '● Gravar novamente');
      againBtn.addEventListener('click', () => startRecordingStream(primaryStream));
      actions.appendChild(againBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'ghost-btn';
    dismissBtn.textContent = t('uiClose', 'Fechar');
    dismissBtn.addEventListener('click', () => {
      state.recording = null;
      renderLiveRecordBar();
    });
    actions.appendChild(dismissBtn);

    liveRecordBar.append(meta, actions);
    liveRecordBar.hidden = false;
    return;
  }

  if (!primaryStream) {
    liveRecordBar.hidden = true;
    return;
  }

  const isLive = isLiveStreamItem(primaryStream);
  const meta = document.createElement('div');
  meta.className = 'live-record-meta';
  const actions = document.createElement('div');
  actions.className = 'banner-actions';
  const recBtn = document.createElement('button');
  recBtn.type = 'button';

  if (isLive) {
    const pill = document.createElement('span');
    pill.className = 'live-record-pill';
    const dot = document.createElement('span');
    dot.className = 'live-dot';
    dot.setAttribute('aria-hidden', 'true');
    pill.append(dot, document.createTextNode(t('uiLiveBadge', 'AO VIVO')));
    const title = document.createElement('span');
    title.className = 'live-record-title';
    title.textContent = primaryStream.caption || state.pageTitle || primaryStream.site || t('uiLiveBadge', 'AO VIVO');
    meta.append(pill, title);

    recBtn.className = 'record-btn';
    recBtn.textContent = t('uiCardBtnRecordLive', '● Gravar live');
  } else {
    liveRecordBar.classList.add('is-vod');
    const copy = document.createElement('div');
    copy.className = 'live-record-copy';
    const title = document.createElement('span');
    title.className = 'live-record-title';
    title.textContent = t('uiClipTabVideoLabel', 'Vídeo na aba: $1', [primaryStream.caption || state.pageTitle || primaryStream.site || t('uiKindVideo', 'Vídeo')]);
    const hint = document.createElement('span');
    hint.className = 'live-record-hint';
    const isMseOnlyVod = isMseOnlyItem(primaryStream);
    hint.textContent = isMseOnlyVod
      ? t('uiClipMseVodHint', 'Grava em tempo real enquanto o vídeo toca na aba.')
      : t('uiClipVodPartHint', 'Quer salvar só uma parte? Clique em Gravar trecho enquanto o momento toca.');
    copy.append(title, hint);
    meta.append(copy);

    recBtn.className = 'record-btn is-vod';
    recBtn.textContent = isMseOnlyVod ? t('uiClipRecordVideo', '● Gravar vídeo') : t('uiClipRecordClip', '● Gravar trecho');
  }

  recBtn.addEventListener('click', () => startRecordingStream(primaryStream));
  actions.appendChild(recBtn);

  liveRecordBar.append(meta, actions);
  liveRecordBar.hidden = false;
}

function isRecordingMatchingItem(rec, item) {
  if (!item || !isRecordingActive(rec)) return false;
  if (rec.itemId === item.id) return true;
  if (
    item.isPrimaryVideo &&
    rec.itemId &&
    (String(rec.itemId).startsWith('mse:page:') || String(item.id).startsWith('mse:page:'))
  ) {
    return true;
  }
  return false;
}

function syncLightboxRecordButton(item) {
  const rec = state.recording;
  const isThisRecording = isRecordingMatchingItem(rec, item);
  const isLive = Boolean(item && isLiveStreamItem(item));

  if (lbLiveBadge) {
    if (isLive || isThisRecording) {
      lbLiveBadge.hidden = false;
      lbLiveBadge.classList.toggle('is-recording', isThisRecording);
      lbLiveBadge.textContent = isThisRecording
        ? (rec.status === 'stopping'
            ? t('uiRecBtnSaving', 'Salvando...')
            : (rec.isClip
                ? t('uiClipLiveBadgeClipRecording', '● GRAVANDO TRECHO • $1', [formatRecordingStats(rec)])
                : t('uiClipLiveBadgeRecording', '● GRAVANDO • $1', [formatRecordingStats(rec)])))
        : t('uiLiveBadge', 'AO VIVO');
    } else {
      lbLiveBadge.hidden = true;
      lbLiveBadge.classList.remove('is-recording');
    }
  }

  if (!lbRecord) return;
  if (!item || !canRecordClipOrStream(item, 'lightbox')) {
    lbRecord.hidden = true;
    return;
  }
  lbRecord.hidden = false;
  lbRecord.classList.toggle('is-recording', isThisRecording);
  if (isThisRecording) {
    lbRecord.disabled = rec.status === 'stopping';
    lbRecord.textContent = rec.status === 'stopping'
      ? t('uiRecBtnSaving', 'Salvando...')
      : t('uiClipStopWithStats', '■ Parar ($1)', [formatRecordingStats(rec)]);
  } else {
    lbRecord.disabled = isRecordingActive(rec);
    if (isLive) {
      lbRecord.textContent = t('uiCardBtnRecordLive', '● Gravar live');
      lbRecord.title = '';
    } else {
      const savedClips = countSavedClipsForItem(item);
      lbRecord.textContent = savedClips > 0
        ? t('uiClipRecordClipCount', '● Gravar trecho ($1)', [String(savedClips)])
        : t('uiClipRecordClip', '● Gravar trecho');
      lbRecord.title = savedClips > 0
        ? (savedClips === 1
            ? t('uiClipRecordClipSavedTitleOne', '1 trecho salvo na aba Gravações — clique para gravar outro trecho')
            : t('uiClipRecordClipSavedTitleMany', '$1 trechos salvos na aba Gravações — clique para gravar outro trecho', [String(savedClips)]))
        : t('uiClipRecordClipTitle', 'Gravar apenas um trecho enquanto o vídeo toca');
    }
  }
}

async function saveYouTubeVodClip(item, startSec, endSec, btnEl = null, existingRecordingId = '') {
  const vodRes = await resolveYouTubeVodForItem(item);
  if (vodRes?.isLive) {
    throw new Error(t('uiClipLiveRecordNotice', 'Este vídeo é uma transmissão ao vivo — use Gravar live.'));
  }
  if (!vodRes?.ok || !vodRes.info) {
    throw new Error(vodRes?.error || t('uiClipPrepFail', 'Não foi possível preparar o recorte deste vídeo.'));
  }
  const recordingId =
    existingRecordingId || `ytclip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const selectedVariant = getSelectedVariantForItem(item);
  const presetKey = selectedVariant?.preset || selectedVariant?.key || 'best';
  const audioTrackId = getSelectedAudioTrackIdForItem(item);
  const prevBtnText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.classList.add('is-progress');
    btnEl.textContent = 'Recortando...';
  }

  try {
    if (state.customDirHandle) {
      await ensureDirPermission(state.customDirHandle, mode !== 'popup').catch(() => {});
    }
    const favTabId = item.isFavorite ? null : state.tabId;
    const favPageUrl = item.isFavorite ? (item.postUrl || item.pageUrl || '') : (item.postUrl || item.pageUrl || state.pageUrl || '');
    const res = await ext.runtime.sendMessage({
      type: 'START_BG_CLIP_DOWNLOAD',
      tabId: favTabId,
      isolated: Boolean(item.isFavorite),
      recordingId,
      videoId: item.postId || vodRes.info.videoId || '',
      presetKey,
      audioTrackId,
      startSec,
      endSec,
      vodInfo: vodRes.info,
      item: {
        id: item.id,
        kind: item.kind,
        url: item.url,
        postUrl: favPageUrl || item.url || '',
        pageUrl: favPageUrl,
        posterUrl: item.thumbDataUrl || item.posterUrl || item.previewUrl || '',
        previewUrl: item.previewUrl || item.posterUrl || '',
        site: item.site || 'youtube.com',
        author: item.author || '',
        caption: item.caption || (item.isFavorite ? '' : state.pageTitle) || '',
        width: Number(selectedVariant?.width || item.width) || 0,
        height: Number(selectedVariant?.height || item.height) || 0,
        filename: item.filename || '',
      },
      settings: state.settings,
      skipRecord: true,
      waitForCompletion: true,
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Falha ao salvar trecho.');
    }
    await loadRecordings();
    if (state.view === 'recordings') renderRecordings();
    else if (state.view === 'gallery') renderGallery();
    syncLightboxRecordButton(getCurrentLightboxItem());
    return res;
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.classList.remove('is-progress');
      btnEl.textContent = prevBtnText || '✂ Baixar trecho';
    }
  }
}

function isActiveSourceTabVideoItem(item) {
  if (!item || !state.tabId || item.isSavedRecording) return false;
  if (item.isPrimaryVideo) return true;
  if (isYouTubeVodItem(item)) {
    const pageVid = extractYouTubeVodId(state.pageUrl || '');
    const itemVid = item.postId || extractYouTubeVodId(item.postUrl || item.url || '');
    if (pageVid && itemVid && pageVid === itemVid) return true;
  }
  return false;
}

async function startSynchronizedTabClipRecording(item, startSec, endSec) {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec + 0.4) {
    throw new Error(t('uiClipInvalidRange', 'Intervalo de recorte inválido (mínimo 0,5s).'));
  }
  if (isRecordingActive(state.recording)) {
    throw new Error(t('uiClipActiveExists', 'Já existe uma gravação ativa nesta aba. Pare-a antes de iniciar outra.'));
  }
  if (!isActiveSourceTabVideoItem(item)) {
    throw new Error(t('uiClipOpenTabToClip', 'Abra este vídeo na aba e dê play para gravar o trecho pelo player.'));
  }

  const selectedVariant = getSelectedVariantForItem(item);
  const audioOnly = Boolean(selectedVariant?.audioOnly);
  const siteInfo = Sites.resolveSiteInfo(item.site || item.postUrl || state.pageUrl);
  const rawStem = U.sanitizeSegment(item.caption || state.pageTitle || item.author || siteInfo.siteKey || 'clip', 56) || 'clip';
  const streamUrl = item.postUrl || item.url || state.pageUrl || '';

  if (state.customDirHandle) {
    await ensureDirPermission(state.customDirHandle, mode !== 'popup').catch(() => {});
  }

  const res = await ext.runtime.sendMessage({
    type: 'START_STREAM_RECORDING',
    tabId: state.tabId,
    itemId: item.id,
    title: item.caption || state.pageTitle || rawStem,
    url: streamUrl,
    hlsUrl: '',
    pageUrl: state.pageUrl || item.postUrl || '',
    fallbackUrl: '',
    site: item.site || siteInfo.siteDomain || '',
    siteKey: siteInfo.siteKey || 'site',
    author: item.author || '',
    filenameStem: rawStem,
    isClip: true,
    isLive: false,
    preferTabCapture: true,
    clipStartSec: startSec,
    clipEndSec: endSec,
    audioOnly,
    posterUrl: item.posterUrl || item.previewUrl || item.thumbDataUrl || '',
    width: Number(selectedVariant?.width || item.width) || 0,
    height: Number(selectedVariant?.height || item.height) || 0,
    settings: state.settings,
    userAgent: navigator.userAgent || '',
  }).catch((err) => ({ ok: false, error: String(err?.message || err) }));

  if (!res?.ok || !res.recording) {
    throw new Error(res?.error || t('uiClipStartTabClipFail', 'Não foi possível iniciar a gravação do trecho na aba.'));
  }

  state.recording = res.recording;
  renderLiveRecordBar();
  renderGallery();
  syncLightboxRecordButton(getCurrentLightboxItem());
  return {
    ok: true,
    mode: 'tab-capture-scheduled',
    recording: res.recording,
    startSec,
    endSec,
  };
}

async function saveVodVideoClip(item, startSec, endSec, btnEl = null) {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec + 0.25) {
    throw new Error('Intervalo de recorte inválido.');
  }
  if (isYouTubeVodItem(item)) {
    try {
      return await saveYouTubeVodClip(item, startSec, endSec, btnEl);
    } catch (directErr) {
      if (isActiveSourceTabVideoItem(item) && !isLiveStreamItem(item)) {
        return await startSynchronizedTabClipRecording(item, startSec, endSec);
      }
      throw directErr;
    }
  }

  const prevBtnText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.classList.add('is-progress');
    btnEl.textContent = 'Recortando...';
  }

  try {
    if (state.customDirHandle && !state.settings.saveAs) {
      await ensureDirPermission(state.customDirHandle, mode !== 'popup').catch(() => {});
    }

    // Saved local MP4 recording -> cut locally in pure JS via streaming Blob slices (low RAM)
    if (item.isSavedRecording) {
      const srcBlob = await resolveRecordingPlaybackBlob(item, { requestPermission: mode !== 'popup' });
      if (!srcBlob) throw new Error('Arquivo da gravação não encontrado para recorte.');
      const clipTag = U.formatClipTag ? U.formatClipTag(startSec, endSec) : `${Math.floor(startSec)}s-${Math.floor(endSec)}s`;
      const baseStem = U.sanitizeSegment(item.title || item.caption || item.filename || 'clip', 48) || 'clip';
      const cleanFile = U.sanitizeFilename(`${baseStem}_clip_${clipTag}.mp4`, 'mp4');
      const recId = `clip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const segs = U.buildDownloadSegments(
        { ...item, url: item.url || item.pageUrl || '', ext: 'mp4', filename: cleanFile },
        {
          baseSubfolder: state.settings.baseSubfolder,
          organizeBySite: state.settings.organizeBySite,
          organizeByAuthor: state.settings.organizeByAuthor,
          useCustomRoot: Boolean(state.customDirHandle && !state.settings.saveAs),
        }
      );

      let directDisk = false;
      let writableInfo = null;
      if (state.customDirHandle && !state.settings.saveAs) {
        try {
          const perm = await ensureDirPermission(state.customDirHandle, false);
          if (perm === 'granted') {
            writableInfo = await openWritableFileInCustomDir(state.customDirHandle, segs.folders, segs.filename);
            directDisk = Boolean(writableInfo?.writable);
          }
        } catch {
          writableInfo = null;
          directDisk = false;
        }
      }

      let chunkSeq = 0;
      let cut;
      try {
        cut = await extractOrTrimMp4({
          blob: srcBlob,
          audioOnly: false,
          startSec,
          endSec,
          onChunk: async (chunk) => {
            if (directDisk && writableInfo?.writable) {
              await writableInfo.writable.write(chunk);
            } else {
              await appendRecordingChunk(recId, chunkSeq++, chunk);
            }
          },
          onUpdateInitChunk: async (updatedInit) => {
            if (!updatedInit || updatedInit.byteLength === 0) return;
            if (directDisk && writableInfo?.writable) {
              await writableInfo.writable.write({ type: 'write', position: 0, data: updatedInit });
            } else {
              await appendRecordingChunk(recId, 0, updatedInit);
            }
          },
        });
        if (directDisk && writableInfo?.writable) {
          await writableInfo.writable.close();
        }
      } catch (err) {
        if (writableInfo?.cleanupOnError) {
          await writableInfo.cleanupOnError().catch(() => {});
        }
        await deleteRecordingChunks(recId).catch(() => {});
        throw err;
      }

      let savedPath = segs.relativePath;
      let customDirSubpath = '';
      let downloadId = null;
      let clipMetaSaved = false;

      try {
        if (directDisk && writableInfo) {
          savedPath = `${state.customDirHandle.name}/${writableInfo.writtenPath}`;
          customDirSubpath = writableInfo.writtenPath || '';
          if (writableInfo.fileHandle) {
            await stashRecordingFileHandle(recId, writableInfo.fileHandle).catch(() => {});
          }
        } else {
          const dlRes = await ext.runtime.sendMessage({
            type: 'EXPORT_RECORDING_DOWNLOAD',
            recordingId: recId,
            mimeType: cut.mimeType || 'video/mp4',
            item: { ...item, ext: cut.ext, filename: segs.filename },
            settings: state.settings,
            saveAs: state.settings.saveAs,
            skipRecord: true,
          });
          if (dlRes?.ok) {
            downloadId = dlRes.downloadId ?? null;
            savedPath = dlRes.filename || savedPath;
          }
        }

        const siteInfo = Sites.resolveSiteInfo(item.pageUrl || item.site || '');
        await putRecordingMeta({
          id: recId,
          itemId: item.itemId || item.id,
          kind: 'video',
          mode: 'mp4-clip',
          isClip: true,
          isLive: false,
          title: item.title || item.caption || cleanFile,
          ...siteInfo,
          author: item.author || '',
          pageUrl: item.pageUrl || '',
          url: item.url || '',
          thumbDataUrl: item.thumbDataUrl || '',
          filename: writableInfo?.filename || segs.filename,
          relativePath: savedPath,
          customDirSubpath,
          downloadId,
          directDisk,
          hasStoredMedia: !directDisk,
          storedBytes: directDisk ? 0 : cut.bytesWritten,
          bytesWritten: cut.bytesWritten,
          durationMs: Math.round((cut.durationSec || (endSec - startSec)) * 1000),
          width: Number(item.width) || 0,
          height: Number(item.height) || 0,
          ext: cut.ext,
          mimeType: cut.mimeType,
          hasAudioTrack: Boolean(cut.hasAudioTrack),
          createdAt: Date.now(),
        });
        clipMetaSaved = true;
      } finally {
        if (!clipMetaSaved && !directDisk) {
          await deleteRecordingChunks(recId).catch(() => {});
        }
      }
      await loadRecordings();
      if (state.view === 'recordings') renderRecordings();
      else if (state.view === 'gallery') renderGallery();
      syncLightboxRecordButton(getCurrentLightboxItem());
      return { ok: true, filename: segs.filename, relativePath: savedPath, recordingId: recId };
    }

    const selectedVariant = getSelectedVariantForItem(item);
    const chosenUrl = getSelectedUrlForItem(item);
    const isHls = Boolean(item.hlsUrl || chosenUrl.includes('.m3u8'));
    const audioOnly = Boolean(selectedVariant?.audioOnly);

    const cutTabId = item.isFavorite ? null : state.tabId;
    const cutPageUrl = item.isFavorite ? (item.postUrl || item.pageUrl || '') : (item.postUrl || item.pageUrl || state.pageUrl || '');
    const cutCaption = item.caption || (item.isFavorite ? '' : state.pageTitle) || '';
    const payload = isHls
      ? {
          type: 'START_BG_MEDIA_CUT_JOB',
          jobType: 'hls-clip',
          tabId: cutTabId,
          isolated: Boolean(item.isFavorite),
          hlsUrl: selectedVariant?.hlsMasterUrl || item.hlsUrl || chosenUrl,
          variantUrl: chosenUrl !== (selectedVariant?.hlsMasterUrl || item.hlsUrl) ? chosenUrl : '',
          pageUrl: cutPageUrl,
          startSec,
          endSec,
          audioOnly,
          isClip: true,
          item: {
            id: item.id,
            kind: item.kind,
            url: chosenUrl,
            postUrl: cutPageUrl,
            posterUrl: item.thumbDataUrl || item.posterUrl || item.previewUrl || '',
            previewUrl: item.previewUrl || item.posterUrl || '',
            site: item.site || '',
            author: item.author || '',
            caption: cutCaption,
            width: Number(selectedVariant?.width || item.width) || 0,
            height: Number(selectedVariant?.height || item.height) || 0,
            filename: item.filename || '',
          },
          settings: state.settings,
          skipRecord: true,
          waitForCompletion: true,
        }
      : {
          type: 'START_BG_MEDIA_CUT_JOB',
          jobType: 'mp4-clip',
          tabId: cutTabId,
          isolated: Boolean(item.isFavorite),
          mediaUrl: chosenUrl,
          pageUrl: cutPageUrl,
          startSec,
          endSec,
          audioOnly,
          isClip: true,
          item: {
            id: item.id,
            kind: item.kind,
            url: chosenUrl,
            postUrl: cutPageUrl,
            posterUrl: item.thumbDataUrl || item.posterUrl || item.previewUrl || '',
            previewUrl: item.previewUrl || item.posterUrl || '',
            site: item.site || '',
            author: item.author || '',
            caption: cutCaption,
            width: Number(selectedVariant?.width || item.width) || 0,
            height: Number(selectedVariant?.height || item.height) || 0,
            filename: item.filename || '',
          },
          settings: state.settings,
          skipRecord: true,
          waitForCompletion: true,
        };

    const res = await ext.runtime.sendMessage(payload);
    if (!res?.ok) {
      if (isActiveSourceTabVideoItem(item) && !isLiveStreamItem(item)) {
        return await startSynchronizedTabClipRecording(item, startSec, endSec);
      }
      throw new Error(res?.error || 'Falha ao recortar trecho do vídeo.');
    }
    await loadRecordings();
    if (state.view === 'recordings') renderRecordings();
    else if (state.view === 'gallery') renderGallery();
    syncLightboxRecordButton(getCurrentLightboxItem());
    return res;
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.classList.remove('is-progress');
      btnEl.textContent = prevBtnText || '✂ Baixar trecho';
    }
  }
}

async function cutAndDownloadAudioClip(item, startSec, endSec, btnEl = null) {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec + 0.25) {
    throw new Error('Intervalo de recorte inválido (mínimo 0,5s).');
  }
  const prevText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.classList.add('is-progress');
    btnEl.textContent = 'Recortando...';
  }
  try {
    if (state.customDirHandle && !state.settings.saveAs) {
      await ensureDirPermission(state.customDirHandle, mode !== 'popup').catch(() => {});
    }

    let rawBytes = null;
    let extHint = item.ext || '';
    let mimeHint = item.mimeType || '';

    if (item.sunoEncrypted) {
      const decrypted = await decryptSunoItem(item);
      const blob = decrypted.blob || dataUrlToBlob(decrypted.dataUrl);
      rawBytes = new Uint8Array(await blob.arrayBuffer());
      extHint = decrypted.ext || extHint;
      mimeHint = decrypted.mimeType || mimeHint;
    } else if (item.isSavedRecording) {
      const blob = await resolveRecordingPlaybackBlob(item, { requestPermission: mode !== 'popup' });
      if (!blob) throw new Error(t('uiClipAudioMissing', 'Arquivo de áudio não encontrado.'));
      rawBytes = new Uint8Array(await blob.arrayBuffer());
      mimeHint = blob.type || mimeHint;
    } else {
      const targetUrl = getSelectedUrlForItem(item) || item.url || item.mediaUrl || '';
      if (!targetUrl) throw new Error(t('uiMediaUrlMissing', 'URL do áudio indisponível.'));
      if (targetUrl.startsWith('blob:')) {
        const cachedBlobAudio = typeof getCachedTabBlobAudio === 'function' ? getCachedTabBlobAudio(targetUrl) : null;
        if (cachedBlobAudio?.blob) {
          rawBytes = new Uint8Array(await cachedBlobAudio.blob.arrayBuffer());
          mimeHint = cachedBlobAudio.mimeType || cachedBlobAudio.blob.type || mimeHint;
          extHint = cachedBlobAudio.ext || extHint;
        } else {
          const alloc = await ext.runtime.sendMessage({
            type: 'ALLOCATE_TEMP_BLOB_ID',
            tabId: state.tabId,
          });
          const allocatedTmpId = alloc?.ok && alloc.tmpId ? alloc.tmpId : '';
          try {
            const resp = await ext.tabs.sendMessage(state.tabId, {
              type: 'FETCH_BLOB_DATA_URL',
              url: targetUrl,
              filename: item.filename || 'audio.mp3',
              tmpId: allocatedTmpId,
            });
            if (!resp?.ok || (!resp.dataUrl && !resp.tmpRecordingId)) {
              throw new Error(resp?.error || t('uiBlobReadFail', 'Não foi possível ler o áudio da página.'));
            }
            let blob = null;
            if (resp.tmpRecordingId) {
              if (!allocatedTmpId || resp.tmpRecordingId !== allocatedTmpId) {
                throw new Error(t('uiBlobInvalidId', 'Identificador de mídia temporária inválido.'));
              }
              blob = await readRecordingAsBlob(resp.tmpRecordingId, resp.mimeType || mimeHint || 'audio/mpeg');
              await deleteRecordingChunks(resp.tmpRecordingId).catch(() => {});
            } else {
              blob = dataUrlToBlob(resp.dataUrl);
            }
            if (!blob || blob.size === 0) throw new Error(t('uiClipAudioEmpty', 'Áudio da página vazio.'));
            rawBytes = new Uint8Array(await blob.arrayBuffer());
            mimeHint = resp.mimeType || mimeHint;
            if (resp.detectedExt) extHint = resp.detectedExt;
          } finally {
            if (allocatedTmpId) {
              ext.runtime
                .sendMessage({ type: 'RELEASE_TEMP_BLOB_ID', tmpId: allocatedTmpId, deleteChunks: true })
                .catch(() => {});
            }
          }
        }
      } else {
        const referer = item.isFavorite ? (item.postUrl || item.pageUrl || '') : (item.postUrl || item.pageUrl || state.pageUrl || '');
        if (referer) {
          await ext.runtime.sendMessage({ type: 'ENSURE_REFERER_RULE', url: targetUrl, referer }).catch(() => {});
        }
        const effectiveAudioTabId = item.isFavorite ? 0 : state.tabId;
        const tabFetch = effectiveAudioTabId
          ? createTabFallbackFetch({
              allowPrivateNetwork: false,
              sendTabFetch: (req) => sendTabFetchFromGallery(effectiveAudioTabId, req),
            })
          : (u, init) => safeMediaFetch(u, init, { allowPrivateNetwork: false });
        const res = await tabFetch(targetUrl, { responseType: 'arraybuffer' });
        if (!res.ok) throw new Error(t('uiClipAudioDownloadFail', 'Falha ao baixar áudio para recorte (HTTP $1).', [String(res.status)]));
        rawBytes = await readBytesWithLimit(res, 64 * 1024 * 1024);
        mimeHint = res.headers?.get?.('content-type') || mimeHint;
      }
    }

    const trimmed = await trimAudioBytes(rawBytes, {
      startSec,
      endSec,
      extHint,
      mimeHint,
    });
    const clipTag = U.formatClipTag ? U.formatClipTag(startSec, endSec) : `${Math.floor(startSec)}s-${Math.floor(endSec)}s`;
    const baseStem = U.sanitizeSegment(item.caption || item.title || item.filename || 'audio', 48) || 'audio';
    const cleanFile = U.sanitizeFilename(`${baseStem}_clip_${clipTag}.${trimmed.ext}`, trimmed.ext);
    const outBlob = new Blob([trimmed.bytes], { type: trimmed.mimeType });
    const segs = U.buildDownloadSegments(
      { ...item, url: item.url || item.postUrl || '', ext: trimmed.ext, filename: cleanFile },
      {
        baseSubfolder: state.settings.baseSubfolder,
        organizeBySite: state.settings.organizeBySite,
        organizeByAuthor: state.settings.organizeByAuthor,
        useCustomRoot: Boolean(state.customDirHandle),
      }
    );

    const customRes = await tryWriteToCustomFolder(segs, outBlob);
    if (customRes) {
      showToast(t('uiClipAudioSavedToast', 'Trecho de áudio salvo: $1', [customRes.filename || segs.filename]), 'success');
      return { ok: true, filename: customRes.filename || segs.filename };
    }

    const dlRes = await exportBlobViaBackground(outBlob, {
      item,
      ext: trimmed.ext,
      mimeType: trimmed.mimeType,
      filename: segs.filename,
      skipRecord: true,
    });
    showToast(t('uiClipAudioSavedToast', 'Trecho de áudio salvo: $1', [dlRes.filename || segs.filename]), 'success');
    return dlRes;
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.classList.remove('is-progress');
      btnEl.textContent = prevText || t('uiLbTrimCutDownload', '✂ Baixar trecho');
    }
  }
}

async function getPlaybackTimeForYouTubeClip(item) {
  if (!lightbox.hidden && state.lightboxItemId === item.id && state.activeLightboxVideoCtrl?.getCurrentTime) {
    return {
      source: 'lightbox',
      currentTime: Number(state.activeLightboxVideoCtrl.getCurrentTime()) || 0,
      paused: Boolean(state.activeLightboxVideoCtrl.isPaused?.()),
    };
  }
  const tabState = await ext.runtime
    .sendMessage({ type: 'GET_SOURCE_TAB_VIDEO_STATE', tabId: state.tabId })
    .catch(() => null);
  return {
    source: 'tab',
    currentTime: Number(tabState?.currentTime) || 0,
    paused: Boolean(tabState?.paused),
  };
}

let isStartingRecording = false;

async function startRecordingStream(item) {
  if (!item) return;
  if (item.isFavorite || item.isSavedRecording) {
    showToast(t('uiClipUseTrimHint', 'Use "Recortar" (✂) ou abra o vídeo na aba original para gravar.'), 'info');
    return;
  }
  if (isRecordingActive(state.recording)) {
    if (isRecordingMatchingItem(state.recording, item)) {
      await stopRecordingStream();
    } else {
      showToast(t('uiClipActiveExists', 'Já existe uma gravação ativa nesta aba. Pare-a antes de iniciar outra.'), 'error');
    }
    return;
  }
  if (isStartingRecording) return;
  isStartingRecording = true;

  try {
    // Request custom PC folder permission while user activation is active
    if (state.customDirHandle) {
      await ensureDirPermission(state.customDirHandle, mode !== 'popup').catch(() => {});
    }

    // Hybrid clip recording for YouTube VODs: validate direct VOD upfront, falling back to tab player capture on LOGIN_REQUIRED/errors
    if (isYouTubeVodItem(item)) {
      const vodRes = await Promise.race([
        resolveYouTubeVodForItem(item),
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true }), 3500)),
      ]);
      if (vodRes?.ok && vodRes.info) {
        const pos = await getPlaybackTimeForYouTubeClip(item);
        if (pos.source === 'lightbox' && pos.paused) {
          state.activeLightboxVideoCtrl?.play?.();
        }
        state.recording = {
          recordingId: `ytclip_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          itemId: item.id,
          mode: 'yt-vod-clip',
          isClip: true,
          status: 'recording',
          title: item.caption || state.pageTitle || 'Vídeo',
          posterUrl: item.posterUrl || item.previewUrl || item.thumbDataUrl || '',
          clipStartSec: pos.currentTime,
          clipSource: pos.source,
          startedAt: Date.now(),
          durationSec: 0,
          bytesWritten: 0,
          hasAudioTrack: true,
        };
        ext.runtime.sendMessage({
          type: 'BROWSER_RECORDING_STATE',
          tabId: state.tabId,
          recording: state.recording,
        }).catch(() => {});
        renderLiveRecordBar();
        renderGallery();
        syncLightboxRecordButton(getCurrentLightboxItem());
        showToast(
          pos.source === 'lightbox'
            ? t('uiClipStartingPlayerToast', 'Gravando trecho do player — clique em "Parar" quando terminar.')
            : t('uiClipStartingTabToast', 'Gravando trecho da aba — clique em "Parar e salvar" quando terminar.'),
          'success'
        );
        return;
      }
      if (!vodRes?.isLive && !isActiveSourceTabVideoItem(item)) {
        showToast(t('uiClipDirectUnavailable', 'Download direto indisponível neste vídeo. Abra-o na aba para gravar pelo player.'), 'error');
        return;
      }
    }

    const hlsTarget = (item.hlsUrl && /\.m3u8(?:[?#]|$)/i.test(item.hlsUrl))
      ? item.hlsUrl
      : ((item.url && /\.m3u8(?:[?#]|$)/i.test(item.url)) ? item.url : '');
    const streamUrl = hlsTarget || item.url || item.postUrl || state.pageUrl || '';
    if (!streamUrl) {
      showToast(t('uiClipStreamUrlMissing', 'URL do stream indisponível para gravação.'), 'error');
      return;
    }

    const isLive = isLiveStreamItem(item);
    const isClip = !isLive && !isMseOnlyItem(item);
    const selectedVariant = getSelectedVariantForItem(item);
    const audioOnly = Boolean(!isLive && selectedVariant?.audioOnly);
    const siteInfo = Sites.resolveSiteInfo(item.site || item.postUrl || state.pageUrl);
    const rawStem = U.sanitizeSegment(item.caption || state.pageTitle || item.author || siteInfo.siteKey || 'stream', 56) || 'stream';

    const res = await ext.runtime.sendMessage({
      type: 'START_STREAM_RECORDING',
      tabId: state.tabId,
      itemId: item.id,
      title: item.caption || state.pageTitle || rawStem,
      url: streamUrl,
      hlsUrl: hlsTarget,
      pageUrl: state.pageUrl || item.postUrl || '',
      fallbackUrl: item.fallbackHlsUrl || item.hlsUrl || '',
      site: item.site || siteInfo.siteDomain || '',
      siteKey: siteInfo.siteKey || 'site',
      author: item.author || '',
      filenameStem: rawStem,
      isClip,
      isLive: Boolean(isLive),
      audioOnly,
      posterUrl: item.posterUrl || item.previewUrl || item.thumbDataUrl || '',
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      preferTabCapture: isClip || audioOnly,
      settings: state.settings,
      userAgent: navigator.userAgent || '',
    }).catch((err) => ({ ok: false, error: String(err?.message || err) }));

    if (!res?.ok || !res.recording) {
      showToast(res?.error || t('uiClipStartFail', 'Não foi possível iniciar a gravação.'), 'error');
      return;
    }

    state.recording = res.recording;
    renderLiveRecordBar();
    renderGallery();
    syncLightboxRecordButton(getCurrentLightboxItem());
    showToast(
      res.recording.mode === 'mse-capture'
        ? t('uiClipStartedMseToast', 'Gravação iniciada em qualidade original (pode fechar o popup).')
        : res.recording.mode === 'browser-bg'
          ? t('uiClipStartedBgToast', 'Gravação iniciada em segundo plano (pode fechar o popup).')
          : res.recording.muted
            ? t('uiClipStartedMutedToast', 'Gravando pela aba. Dica: ative o som no player para gravar áudio.')
            : res.recording.audioOnly
              ? t('uiClipStartedAudioToast', 'Gravando áudio direto do player da aba — clique em "Parar e salvar" quando terminar.')
              : t('uiClipStartedTabToast', 'Gravando trecho direto do player da aba — clique em "Parar e salvar" quando terminar.'),
      'success'
    );
  } finally {
    isStartingRecording = false;
  }
}

async function stopRecordingStream() {
  const rec = state.recording;
  if (!rec || !isRecordingActive(rec)) return;

  if (rec.mode === 'yt-vod-clip') {
    const targetItem =
      state.items.find((it) => it.id === rec.itemId) ||
      state.favoritesById.get(rec.itemId) ||
      getCurrentLightboxItem();
    if (!targetItem) {
      state.recording = null;
      ext.runtime.sendMessage({ type: 'BROWSER_RECORDING_STATE', tabId: state.tabId, recording: null }).catch(() => {});
      renderLiveRecordBar();
      renderGallery();
      syncLightboxRecordButton(getCurrentLightboxItem());
      return;
    }
    const pos = await getPlaybackTimeForYouTubeClip(targetItem);
    const elapsed = getRecordingElapsedSec(rec);
    const startSec = Number(rec.clipStartSec) || 0;
    const endSec = pos.currentTime > startSec + 1.5
      ? pos.currentTime
      : startSec + Math.max(2, elapsed);

    state.recording = { ...rec, status: 'stopping', stageLabel: 'Salvando trecho...' };
    ext.runtime.sendMessage({ type: 'BROWSER_RECORDING_STATE', tabId: state.tabId, recording: state.recording }).catch(() => {});
    renderLiveRecordBar();
    renderGallery();
    syncLightboxRecordButton(getCurrentLightboxItem());
    try {
      const saved = await saveYouTubeVodClip(targetItem, startSec, endSec, null, rec.recordingId);
      const alreadyNotifiedDone =
        state.recording?.recordingId === (saved.recordingId || rec.recordingId) &&
        state.recording?.status === 'done';
      state.recording = {
        ...rec,
        recordingId: saved.recordingId || rec.recordingId,
        status: 'done',
        filename: saved.filename,
        relativePath: saved.relativePath,
        bytesWritten: saved.bytesWritten,
        downloadId: saved.downloadId,
      };
      if (!alreadyNotifiedDone) {
        ext.runtime.sendMessage({ type: 'BROWSER_RECORDING_STATE', tabId: state.tabId, recording: null }).catch(() => {});
      }
      renderLiveRecordBar();
      renderGallery();
      syncLightboxRecordButton(getCurrentLightboxItem());
      if (!alreadyNotifiedDone) {
        showToast(t('uiLbTrimDoneToast', 'Trecho salvo em Gravações: $1', [saved.filename]), 'success');
      }
    } catch (err) {
      const alreadyClearedBySw =
        !state.recording ||
        state.recording.recordingId !== rec.recordingId ||
        state.recording.status === 'error';
      state.recording = null;
      if (!alreadyClearedBySw) {
        ext.runtime.sendMessage({ type: 'BROWSER_RECORDING_STATE', tabId: state.tabId, recording: null }).catch(() => {});
      }
      renderLiveRecordBar();
      renderGallery();
      syncLightboxRecordButton(getCurrentLightboxItem());
      if (!alreadyClearedBySw) {
        showToast(String(err?.message || err || t('uiLbTrimCutFail', 'Falha ao salvar trecho.')), 'error');
      }
    }
    return;
  }

  state.recording = { ...rec, status: 'stopping', stageLabel: t('uiCardBtnFinalizing', 'Finalizando...') };
  renderLiveRecordBar();
  syncLightboxRecordButton(getCurrentLightboxItem());
  const res = await ext.runtime.sendMessage({
    type: 'STOP_STREAM_RECORDING',
    tabId: state.tabId,
  }).catch((err) => ({ ok: false, error: String(err?.message || err) }));
  if (!res?.ok) {
    if (state.recording?.recordingId === rec.recordingId) {
      state.recording = rec;
      renderLiveRecordBar();
      renderGallery();
      syncLightboxRecordButton(getCurrentLightboxItem());
    }
    showToast(res?.error || t('uiClipStopFail', 'Não foi possível parar a gravação.'), 'error');
    loadActiveRecording();
  }
}

let loadActiveRecSeq = 0;

async function loadActiveRecording() {
  if (!state.tabId) return;
  if (state.recording?.mode === 'yt-vod-clip' && isRecordingActive(state.recording)) return;
  const seq = ++loadActiveRecSeq;
  const reqTabId = state.tabId;
  const res = await ext.runtime.sendMessage({ type: 'GET_TAB_RECORDING', tabId: reqTabId }).catch(() => null);
  if (seq !== loadActiveRecSeq || state.tabId !== reqTabId) return;
  if (res?.ok) {
    state.recording = res.recording || null;
    renderLiveRecordBar();
    if (state.recording) {
      renderGallery();
    }
  }
}


  return {
    isRecordingActive,
    isLiveStreamItem,
    getPrimaryRecordableItem,
    getRecordingElapsedSec,
    formatRecordingStats,
    updateRecordingDomOnly,
    syncRecordingTicker,
    renderLiveRecordBar,
    isRecordingMatchingItem,
    syncLightboxRecordButton,
    saveYouTubeVodClip,
    isActiveSourceTabVideoItem,
    startSynchronizedTabClipRecording,
    saveVodVideoClip,
    cutAndDownloadAudioClip,
    getPlaybackTimeForYouTubeClip,
    startRecordingStream,
    stopRecordingStream,
    loadActiveRecording,
  };
}
