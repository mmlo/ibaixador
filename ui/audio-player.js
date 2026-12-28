import { t } from './i18n.js';

export function mountCustomAudioPlayer(item, audioSrc, deps) {
  const {
    state,
    U,
    ext,
    lbMediaHost,
    attachImageWithFallback,
    buildFallbackNode,
    showToast,
    onCutAudioClip,
  } = deps;

  const wrap = document.createElement('div');
  wrap.className = 'lb-player-wrap lb-music-player';

  const audioEl = document.createElement('audio');
  audioEl.src = audioSrc;
  audioEl.preload = 'auto';
  audioEl.autoplay = true;

  const hero = document.createElement('div');
  hero.className = 'lb-music-hero';

  const coverWrap = document.createElement('div');
  coverWrap.className = 'lb-music-cover';
  const coverSrc = item.thumbDataUrl || item.posterUrl || item.previewUrl || '';
  if (coverSrc && !(U.isVideoUrlLike?.(coverSrc)) && !(U.isAudioUrlLike?.(coverSrc))) {
    const img = document.createElement('img');
    img.alt = item.caption || item.title || t('uiPlayerCoverAlt', 'Capa da música');
    const isDetachedItem = Boolean(item.isFavorite || item.isSavedRecording);
    const coverRef = isDetachedItem ? (item.postUrl || item.pageUrl || '') : (item.postUrl || item.pageUrl || state.pageUrl || '');
    attachImageWithFallback(img, coverSrc, coverRef, () => {
      img.replaceWith(buildFallbackNode({ ...item, kind: 'audio' }));
    }, { allowPageFallback: !isDetachedItem });
    coverWrap.appendChild(img);
  } else {
    coverWrap.appendChild(buildFallbackNode({ ...item, kind: 'audio' }));
  }

  const info = document.createElement('div');
  info.className = 'lb-music-info';

  const titleEl = document.createElement('h3');
  titleEl.className = 'lb-music-title';
  titleEl.textContent = item.caption || item.title || item.filename || t('uiPlayerUntitledAudio', 'Faixa de áudio');

  const artistEl = document.createElement('div');
  artistEl.className = 'lb-music-artist';
  const cleanAuthor = String(item.author || '').replace(/^@+/, '').trim();
  if (item.authorName && cleanAuthor) {
    artistEl.textContent = `${item.authorName} (@${cleanAuthor})`;
  } else if (cleanAuthor) {
    artistEl.textContent = `@${cleanAuthor}`;
  } else if (item.authorName) {
    artistEl.textContent = String(item.authorName).trim();
  } else {
    artistEl.textContent = item.site || 'Áudio';
  }

  const eq = document.createElement('div');
  eq.className = 'lb-music-eq';
  for (let i = 0; i < 4; i++) {
    const bar = document.createElement('span');
    bar.style.setProperty('--i', String(i));
    eq.appendChild(bar);
  }

  const metaLine = document.createElement('div');
  metaLine.className = 'lb-music-tags';
  const tagsText = Array.isArray(item.tags)
    ? item.tags.map((t) => String(t || '').trim()).filter(Boolean).join(', ')
    : String(item.tags || '').trim();
  metaLine.textContent = tagsText || (item.ext ? item.ext.toUpperCase() : 'ÁUDIO');

  info.append(titleEl, artistEl, eq, metaLine);
  hero.append(coverWrap, info);
  wrap.append(hero, audioEl);

  const listeners = [];
  const on = (el, ev, fn, opts) => {
    el.addEventListener(ev, fn, opts);
    listeners.push(() => el.removeEventListener(ev, fn, opts));
  };

  const deck = document.createElement('div');
  deck.className = 'lb-player-deck';

  const timelineWrap = document.createElement('div');
  timelineWrap.className = 'lb-timeline-wrap';
  const track = document.createElement('div');
  track.className = 'lb-timeline-track';
  track.setAttribute('role', 'slider');
  track.tabIndex = 0;
  track.setAttribute('aria-label', t('uiPlayerProgressAudioAria', 'Progresso do áudio'));
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.setAttribute('aria-valuenow', '0');
  const bufferedEl = document.createElement('div');
  bufferedEl.className = 'lb-timeline-buffered';
  const clipRangeEl = document.createElement('div');
  clipRangeEl.className = 'lb-timeline-clip-range';
  clipRangeEl.hidden = true;
  const progressEl = document.createElement('div');
  progressEl.className = 'lb-timeline-progress';
  const thumbEl = document.createElement('div');
  thumbEl.className = 'lb-timeline-thumb';
  const handleStart = document.createElement('div');
  handleStart.className = 'lb-trim-handle is-start';
  handleStart.title = t('uiLbTrimHandleStartTitle', 'Arrastar início do recorte');
  handleStart.hidden = true;
  const handleEnd = document.createElement('div');
  handleEnd.className = 'lb-trim-handle is-end';
  handleEnd.title = t('uiLbTrimHandleEndTitle', 'Arrastar fim do recorte');
  handleEnd.hidden = true;
  const hoverTooltip = document.createElement('div');
  hoverTooltip.className = 'lb-timeline-tooltip';
  hoverTooltip.hidden = true;
  track.append(bufferedEl, clipRangeEl, progressEl, thumbEl, handleStart, handleEnd);
  timelineWrap.append(track, hoverTooltip);

  const controlsRow = document.createElement('div');
  controlsRow.className = 'lb-controls-row';

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'lb-ctrl-btn is-primary';
  playBtn.title = t('uiPlayerPlayPauseTitle', 'Play / Pause (Espaço ou K)');
  playBtn.setAttribute('aria-label', t('uiPlayerPlayPauseAria', 'Reproduzir ou pausar'));
  playBtn.textContent = '⏸';

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'lb-ctrl-btn';
  stopBtn.title = t('uiPlayerStopAudioTitle', 'Parar');
  stopBtn.setAttribute('aria-label', t('uiPlayerStopAria', 'Parar reprodução'));
  stopBtn.textContent = '⏹';

  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'lb-ctrl-btn';
  backBtn.title = t('uiPlayerBackAudioTitle', 'Voltar segundos (J)');

  const stepSelect = document.createElement('select');
  stepSelect.className = 'lb-step-select';
  stepSelect.setAttribute('aria-label', t('uiPlayerStepAria', 'Salto em segundos'));
  for (const sec of [5, 10, 15, 30, 60]) {
    const opt = document.createElement('option');
    opt.value = String(sec);
    opt.textContent = `${sec}s`;
    if (Number(state.settings.seekStepSec || 10) === sec) opt.selected = true;
    stepSelect.appendChild(opt);
  }

  const fwdBtn = document.createElement('button');
  fwdBtn.type = 'button';
  fwdBtn.className = 'lb-ctrl-btn';
  fwdBtn.title = t('uiPlayerFwdAudioTitle', 'Avançar segundos (L)');

  const updateStepButtons = () => {
    const s = Number(state.settings.seekStepSec || 10);
    backBtn.textContent = `⏪ -${s}s`;
    backBtn.setAttribute('aria-label', t('uiPlayerBackAria', 'Voltar $1 segundos', [String(s)]));
    fwdBtn.textContent = `+${s}s ⏩`;
    fwdBtn.setAttribute('aria-label', t('uiPlayerFwdAria', 'Avançar $1 segundos', [String(s)]));
  };
  updateStepButtons();

  const timeReadout = document.createElement('span');
  timeReadout.className = 'lb-time-readout';

  const speedBtn = document.createElement('button');
  speedBtn.type = 'button';
  speedBtn.className = 'lb-ctrl-btn';
  speedBtn.title = t('uiPlayerSpeedTitle', 'Velocidade de reprodução');
  speedBtn.setAttribute('aria-label', t('uiPlayerSpeedTitle', 'Velocidade de reprodução'));
  speedBtn.textContent = '1×';

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'lb-ctrl-btn';
  muteBtn.title = t('uiPlayerMuteTitle', 'Mudo / Som (M)');
  muteBtn.setAttribute('aria-label', t('uiPlayerMuteAria', 'Silenciar ou ativar som'));
  muteBtn.textContent = '🔊';

  const volSlider = document.createElement('input');
  volSlider.type = 'range';
  volSlider.className = 'lb-vol-slider';
  volSlider.min = '0';
  volSlider.max = '1';
  volSlider.step = '0.05';
  volSlider.value = '1';
  volSlider.setAttribute('aria-label', t('uiPlayerVolumeAria', 'Volume'));
  volSlider.setAttribute('aria-valuetext', '100%');

  const trimToggleBtn = document.createElement('button');
  trimToggleBtn.type = 'button';
  trimToggleBtn.className = 'lb-ctrl-btn lb-trim-toggle-btn';
  trimToggleBtn.title = t('uiLbTrimToggleAudioTitle', 'Recortar e baixar apenas um trecho do áudio');
  trimToggleBtn.setAttribute('aria-label', t('uiLbTrimToggleAudioAria', 'Recortar trecho do áudio'));
  trimToggleBtn.textContent = t('uiLbTrimToggleLabel', '✂ Recortar');
  trimToggleBtn.hidden = typeof onCutAudioClip !== 'function';

  controlsRow.append(
    playBtn,
    stopBtn,
    backBtn,
    stepSelect,
    fwdBtn,
    timeReadout,
    trimToggleBtn,
    speedBtn,
    muteBtn,
    volSlider
  );

  // Audio Trim Bar
  const trimBar = document.createElement('div');
  trimBar.className = 'lb-trim-bar';
  trimBar.hidden = true;

  const startGroup = document.createElement('label');
  startGroup.className = 'lb-trim-group';
  const startLabel = document.createElement('span');
  startLabel.textContent = t('uiLbTrimStart', 'Início');
  const startInput = document.createElement('input');
  startInput.type = 'text';
  startInput.className = 'lb-trim-input';
  startInput.value = '00:00';
  startInput.title = t('uiLbTrimTimeTitle', 'Tempo inicial (MM:SS ou HH:MM:SS)');
  const markStartBtn = document.createElement('button');
  markStartBtn.type = 'button';
  markStartBtn.className = 'lb-ctrl-btn';
  markStartBtn.textContent = t('uiLbTrimNowStart', '[ Agora');
  markStartBtn.title = t('uiLbTrimMarkStartKeyTitle', 'Marcar tempo atual como início (I)');
  startGroup.append(startLabel, startInput, markStartBtn);

  const endGroup = document.createElement('label');
  endGroup.className = 'lb-trim-group';
  const endLabel = document.createElement('span');
  endLabel.textContent = t('uiLbTrimEnd', 'Fim');
  const endInput = document.createElement('input');
  endInput.type = 'text';
  endInput.className = 'lb-trim-input';
  endInput.value = '00:30';
  endInput.title = t('uiLbTrimTimeTitle', 'Tempo final (MM:SS ou HH:MM:SS)');
  const markEndBtn = document.createElement('button');
  markEndBtn.type = 'button';
  markEndBtn.className = 'lb-ctrl-btn';
  markEndBtn.textContent = t('uiLbTrimNowEnd', 'Agora ]');
  markEndBtn.title = t('uiLbTrimMarkEndKeyTitle', 'Marcar tempo atual como fim (O)');
  endGroup.append(endLabel, endInput, markEndBtn);

  const trimDurEl = document.createElement('span');
  trimDurEl.className = 'lb-trim-dur';

  const previewClipBtn = document.createElement('button');
  previewClipBtn.type = 'button';
  previewClipBtn.className = 'lb-ctrl-btn';
  previewClipBtn.textContent = t('uiLbTrimPreview', '▶ Ver trecho');
  previewClipBtn.title = t('uiLbTrimPreviewTitle', 'Reproduzir somente do início ao fim marcados');

  const resetTrimBtn = document.createElement('button');
  resetTrimBtn.type = 'button';
  resetTrimBtn.className = 'lb-ctrl-btn';
  resetTrimBtn.textContent = t('uiClear', 'Limpar');

  const cutDlBtn = document.createElement('button');
  cutDlBtn.type = 'button';
  cutDlBtn.className = 'primary-btn lb-trim-cut-btn';
  cutDlBtn.textContent = t('uiLbTrimCutDownload', '✂ Baixar trecho');

  trimBar.append(startGroup, endGroup, trimDurEl, previewClipBtn, resetTrimBtn, cutDlBtn);
  deck.append(timelineWrap, controlsRow, trimBar);
  wrap.appendChild(deck);

  let trimOpen = false;
  let trimInitialized = false;
  let previewingClip = false;
  let clipStartSec = 0;
  let clipEndSec = 30;
  const speeds = [1, 1.25, 1.5, 2, 0.75];
  let speedIdx = 0;

  const getKnownDuration = () => {
    if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) return audioEl.duration;
    if (item.durationMs > 0) return item.durationMs / 1000;
    return 0;
  };

  const updateTrimUi = () => {
    const dur = getKnownDuration();
    const forceHours = dur >= 3600;
    if (document.activeElement !== startInput) {
      startInput.value = U.formatTimecode(clipStartSec, forceHours);
    }
    if (document.activeElement !== endInput) {
      endInput.value = U.formatTimecode(clipEndSec, forceHours);
    }

    const span = clipEndSec - clipStartSec;
    const valid = span >= 0.5 && clipStartSec >= 0 && (dur <= 0 || clipEndSec <= dur + 0.5);
    startInput.classList.toggle('is-invalid', !valid);
    endInput.classList.toggle('is-invalid', !valid);
    cutDlBtn.disabled = !valid || cutDlBtn.classList.contains('is-progress');
    trimDurEl.textContent = valid
      ? t('uiLbTrimRange', 'Trecho: $1', [U.formatTimecode(span, span >= 3600)])
      : t('uiLbTrimInvalid', 'Trecho inválido');

    if (trimOpen && dur > 0) {
      const leftPct = Math.max(0, Math.min(100, (clipStartSec / dur) * 100));
      const rightPct = Math.max(leftPct, Math.min(100, (clipEndSec / dur) * 100));
      clipRangeEl.hidden = false;
      clipRangeEl.style.left = `${leftPct}%`;
      clipRangeEl.style.width = `${Math.max(0.5, rightPct - leftPct)}%`;
      handleStart.hidden = false;
      handleStart.style.left = `${leftPct}%`;
      handleEnd.hidden = false;
      handleEnd.style.left = `${rightPct}%`;
    } else {
      clipRangeEl.hidden = true;
      handleStart.hidden = true;
      handleEnd.hidden = true;
    }
  };

  const updateProgressUi = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
    const forceHours = dur >= 3600;
    const curStr = U.formatTimecode(cur, forceHours);
    const durStr = dur > 0 ? U.formatTimecode(dur, forceHours) : '--:--';
    timeReadout.textContent = `${curStr} / ${durStr}`;
    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    progressEl.style.width = `${pct}%`;
    thumbEl.style.left = `${pct}%`;
    track.setAttribute('aria-valuenow', String(Math.round(pct)));
    track.setAttribute('aria-valuetext', dur > 0 ? `${curStr} / ${durStr}` : curStr);

    if (dur > 0 && audioEl.buffered && audioEl.buffered.length > 0) {
      try {
        const bufEnd = audioEl.buffered.end(audioEl.buffered.length - 1);
        bufferedEl.style.width = `${Math.max(0, Math.min(100, (bufEnd / dur) * 100))}%`;
      } catch {
        // ignore
      }
    }
  };

  const seekTo = (sec) => {
    const dur = getKnownDuration();
    try { audioEl.currentTime = Math.max(0, dur > 0 ? Math.min(dur, sec) : sec); } catch { /* ignore */ }
    updateProgressUi();
  };
  const seekBy = (deltaSec) => {
    previewingClip = false;
    seekTo((Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0) + deltaSec);
  };
  const togglePlay = () => {
    previewingClip = false;
    if (audioEl.paused) audioEl.play().catch(() => {});
    else audioEl.pause();
  };
  const stopPlayback = () => {
    previewingClip = false;
    audioEl.pause();
    seekTo(trimOpen && clipStartSec > 0 ? clipStartSec : 0);
    syncPlayState();
  };
  let lastAudibleVolume = 1;
  const syncMuteUi = () => {
    const isMuted = Boolean(audioEl.muted || audioEl.volume === 0);
    muteBtn.textContent = isMuted ? '🔇' : '🔊';
    volSlider.value = String(isMuted ? 0 : audioEl.volume);
    volSlider.setAttribute(
      'aria-valuetext',
      isMuted ? t('uiPlayerMutedText', 'Sem som') : `${Math.round(audioEl.volume * 100)}%`
    );
  };
  const toggleMute = () => {
    if (audioEl.muted || audioEl.volume === 0) {
      if (audioEl.volume === 0) {
        audioEl.volume = lastAudibleVolume > 0 ? lastAudibleVolume : 1;
      }
      audioEl.muted = false;
    } else {
      if (audioEl.volume > 0) lastAudibleVolume = audioEl.volume;
      audioEl.muted = true;
    }
    syncMuteUi();
  };
  const syncPlayState = () => {
    const playing = !audioEl.paused;
    playBtn.textContent = playing ? '⏸' : '▶';
    eq.classList.toggle('is-playing', playing);
  };

  const markIn = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
    clipStartSec = Math.max(0, cur);
    if (clipEndSec <= clipStartSec + 0.5) {
      clipEndSec = dur > 0 ? Math.min(dur, clipStartSec + 30) : clipStartSec + 30;
    }
    updateTrimUi();
  };

  const markOut = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
    clipEndSec = dur > 0 ? Math.min(dur, cur) : cur;
    if (clipEndSec <= clipStartSec + 0.5) {
      clipStartSec = Math.max(0, clipEndSec - 10);
    }
    updateTrimUi();
  };

  let dragMode = null; // 'seek' | 'start' | 'end'
  const secFromPointer = (clientX) => {
    const rect = track.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
    return ratio * getKnownDuration();
  };

  let dragSeekTimer = null;
  let pendingDragSeekSec = null;
  const scheduleDragSeek = (targetSec) => {
    pendingDragSeekSec = targetSec;
    if (dragSeekTimer) return;
    dragSeekTimer = setTimeout(() => {
      dragSeekTimer = null;
      if (pendingDragSeekSec !== null) {
        const s = pendingDragSeekSec;
        pendingDragSeekSec = null;
        seekTo(s);
      }
    }, 80);
  };
  const flushDragSeek = () => {
    if (dragSeekTimer) {
      clearTimeout(dragSeekTimer);
      dragSeekTimer = null;
    }
    if (pendingDragSeekSec !== null) {
      const s = pendingDragSeekSec;
      pendingDragSeekSec = null;
      seekTo(s);
    }
  };
  listeners.push(() => {
    if (dragSeekTimer) {
      clearTimeout(dragSeekTimer);
      dragSeekTimer = null;
    }
    pendingDragSeekSec = null;
  });

  on(handleStart, 'pointerdown', (e) => {
    e.stopPropagation();
    dragMode = 'start';
    timelineWrap.setPointerCapture?.(e.pointerId);
  });
  on(handleEnd, 'pointerdown', (e) => {
    e.stopPropagation();
    dragMode = 'end';
    timelineWrap.setPointerCapture?.(e.pointerId);
  });
  on(timelineWrap, 'pointerdown', (e) => {
    const dur = getKnownDuration();
    if (dur <= 0) return;
    if (!dragMode) dragMode = 'seek';
    previewingClip = false;
    timelineWrap.setPointerCapture?.(e.pointerId);
    const t = secFromPointer(e.clientX);
    if (dragMode === 'seek') seekTo(t);
  });
  on(timelineWrap, 'pointermove', (e) => {
    const dur = getKnownDuration();
    if (dur <= 0) return;
    const rect = track.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0;
    const t = ratio * dur;
    hoverTooltip.hidden = false;
    hoverTooltip.style.left = `${ratio * 100}%`;
    hoverTooltip.textContent = U.formatTimecode(t, dur >= 3600);
    if (!dragMode) return;
    if (dragMode === 'seek') {
      progressEl.style.width = `${ratio * 100}%`;
      thumbEl.style.left = `${ratio * 100}%`;
      scheduleDragSeek(t);
    } else if (dragMode === 'start') {
      clipStartSec = Math.max(0, Math.min(t, clipEndSec - 0.5));
      scheduleDragSeek(clipStartSec);
      updateTrimUi();
    } else if (dragMode === 'end') {
      clipEndSec = Math.min(dur, Math.max(t, clipStartSec + 0.5));
      scheduleDragSeek(clipEndSec);
      updateTrimUi();
    }
  });
  on(timelineWrap, 'pointerup', () => {
    dragMode = null;
    flushDragSeek();
  });
  on(timelineWrap, 'pointercancel', () => {
    dragMode = null;
    flushDragSeek();
  });
  on(timelineWrap, 'pointerleave', () => {
    if (!dragMode) hoverTooltip.hidden = true;
  });
  on(track, 'keydown', (e) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      seekBy(-Number(state.settings.seekStepSec || 5));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      seekBy(Number(state.settings.seekStepSec || 5));
    }
  });

  on(playBtn, 'click', togglePlay);
  on(stopBtn, 'click', stopPlayback);
  on(backBtn, 'click', () => seekBy(-Number(state.settings.seekStepSec || 10)));
  on(fwdBtn, 'click', () => seekBy(Number(state.settings.seekStepSec || 10)));
  on(stepSelect, 'change', () => {
    const s = Number(stepSelect.value) || 10;
    state.settings.seekStepSec = s;
    ext.storage.local.set({ seekStepSec: s });
    updateStepButtons();
  });
  on(speedBtn, 'click', () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    audioEl.playbackRate = speeds[speedIdx];
    speedBtn.textContent = `${speeds[speedIdx]}×`;
  });
  on(muteBtn, 'click', toggleMute);
  on(volSlider, 'input', () => {
    const raw = parseFloat(volSlider.value);
    const val = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 1;
    audioEl.volume = val;
    if (val > 0) {
      lastAudibleVolume = val;
      if (audioEl.muted) audioEl.muted = false;
    }
    syncMuteUi();
  });

  on(trimToggleBtn, 'click', () => {
    trimOpen = !trimOpen;
    trimBar.hidden = !trimOpen;
    trimToggleBtn.classList.toggle('is-active', trimOpen);
    wrap.classList.toggle('is-trim-open', trimOpen);
    if (trimOpen && !trimInitialized) {
      trimInitialized = true;
      const dur = getKnownDuration();
      const cur = Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
      clipStartSec = Math.max(0, Math.floor(cur));
      clipEndSec = dur > 0 ? Math.min(dur, clipStartSec + 30) : clipStartSec + 30;
      if (dur > 0 && clipEndSec - clipStartSec < 0.5) {
        clipStartSec = Math.max(0, dur - 10);
        clipEndSec = dur;
      }
    }
    updateTrimUi();
  });

  on(markStartBtn, 'click', markIn);
  on(markEndBtn, 'click', markOut);

  const commitStartInput = () => {
    const parsed = U.parseTimecode(startInput.value);
    const dur = getKnownDuration();
    if (Number.isFinite(parsed) && parsed >= 0) {
      clipStartSec = dur > 0 ? Math.min(parsed, Math.max(0, dur - 0.5)) : parsed;
      if (clipEndSec <= clipStartSec + 0.5) {
        clipEndSec = dur > 0 ? Math.min(dur, clipStartSec + 10) : clipStartSec + 10;
      }
      seekTo(clipStartSec);
    }
    updateTrimUi();
  };
  const commitEndInput = () => {
    const parsed = U.parseTimecode(endInput.value);
    const dur = getKnownDuration();
    if (Number.isFinite(parsed) && parsed > 0) {
      clipEndSec = dur > 0 ? Math.min(parsed, dur) : parsed;
      if (clipEndSec <= clipStartSec + 0.5) {
        clipStartSec = Math.max(0, clipEndSec - 10);
      }
      seekTo(Math.max(0, clipEndSec - 2));
    }
    updateTrimUi();
  };
  on(startInput, 'change', commitStartInput);
  on(startInput, 'blur', commitStartInput);
  on(endInput, 'change', commitEndInput);
  on(endInput, 'blur', commitEndInput);

  on(previewClipBtn, 'click', () => {
    if (clipEndSec - clipStartSec < 0.5) return;
    seekTo(clipStartSec);
    previewingClip = true;
    audioEl.play().catch(() => {});
  });

  on(resetTrimBtn, 'click', () => {
    previewingClip = false;
    const dur = getKnownDuration();
    clipStartSec = 0;
    clipEndSec = dur > 0 ? dur : 30;
    updateTrimUi();
  });

  on(cutDlBtn, 'click', async () => {
    if (typeof onCutAudioClip !== 'function') return;
    try {
      await onCutAudioClip(item, clipStartSec, clipEndSec, cutDlBtn);
    } catch (err) {
      showToast(String(err?.message || err || t('uiLbTrimAudioCutFail', 'Falha ao recortar áudio.')), 'error');
    }
  });

  on(audioEl, 'loadedmetadata', () => {
    updateProgressUi();
    updateTrimUi();
  });
  on(audioEl, 'progress', updateProgressUi);
  on(audioEl, 'play', syncPlayState);
  on(audioEl, 'playing', syncPlayState);
  on(audioEl, 'pause', syncPlayState);
  on(audioEl, 'ended', () => {
    previewingClip = false;
    syncPlayState();
  });
  on(audioEl, 'timeupdate', () => {
    updateProgressUi();
    if (previewingClip && audioEl.currentTime >= clipEndSec) {
      previewingClip = false;
      audioEl.pause();
    }
  });
  on(audioEl, 'error', () => showToast(t('uiPlayerAudioDirectFail', 'Não foi possível reproduzir esta faixa de áudio diretamente.'), 'error'));

  updateProgressUi();
  updateTrimUi();
  syncPlayState();
  syncMuteUi();

  state.activeLightboxVideoCtrl = {
    togglePlay,
    stop: stopPlayback,
    seekBy,
    toggleMute,
    toggleFullscreen: () => {},
    markIn,
    markOut,
    isTrimOpen: () => trimOpen,
    getCurrentTime: () => (Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0),
    isPaused: () => Boolean(audioEl.paused),
  };
  state.activeLightboxCleanup = () => {
    for (const unsub of listeners) unsub();
    try {
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();
    } catch {
      // ignore
    }
  };

  lbMediaHost.appendChild(wrap);
}
