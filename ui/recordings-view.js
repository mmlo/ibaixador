import { getSavedDirHandle } from '../shared/favorites-db.js';
import { readFileFromCustomDir } from '../shared/folder-writer.js';
import {
  readRecordingAsBlob,
  appendRecordingChunk,
  deleteRecordingChunks,
  updateRecordingMeta,
  getAllRecordings,
  deleteRecording,
  clearAllRecordings,
} from '../shared/recording-store.js';

const MAX_POSTER_EXTRACT_BYTES = 120 * 1024 * 1024;

export function createRecordingsViewController(deps) {
  const {
    state,
    U,
    ext,
    dom,
    isRecordingActive,
    formatRecordingStats,
    stopRecordingStream,
    showToast,
    openConfirmModal,
    openLightbox,
    closeLightbox,
    switchView,
    attachImageWithFallback,
    buildFallbackNode,
    createSiteIconImg,
    buildPlayIcon,
    createTrashSvg,
  } = deps;

  const {
    viewRecDot,
    viewCountRecordings,
    recActiveBanner,
    recGrid,
    recEmptyState,
    recEmptyTitle,
    recEmptyDesc,
    recCountAllEl,
    recCountLiveEl,
    recCountClipEl,
    recStorageInfoEl,
    btnClearRecordings,
    recSearchInput,
    recTypeTabs,
    lightbox,
  } = dom;

  const posterExtractQueue = [];
  const posterExtractAttempted = new Set();
  let posterExtractRunning = false;

  function syncRecordingHeaderIndicator() {
    if (viewRecDot) {
      viewRecDot.hidden = !isRecordingActive(state.recording);
    }
    if (viewCountRecordings) {
      viewCountRecordings.textContent = String(state.recordings.length);
    }
  }

  function renderActiveRecordingBannerInRecordings() {
    if (!recActiveBanner) return;
    const rec = state.recording;
    if (!isRecordingActive(rec)) {
      recActiveBanner.hidden = true;
      recActiveBanner.replaceChildren();
      return;
    }
    recActiveBanner.replaceChildren();
    const meta = document.createElement('div');
    meta.className = 'live-record-meta';
    const dot = document.createElement('span');
    dot.className = 'live-dot is-pulsing';
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('strong');
    label.textContent =
      rec.status === 'stopping'
        ? (rec.isClip ? 'Salvando trecho...' : 'Finalizando gravação...')
        : (rec.isClip ? 'Gravando trecho agora' : 'Gravando live agora');
    const titleEl = document.createElement('span');
    titleEl.className = 'live-record-title';
    titleEl.textContent = rec.title || '';
    const stats = document.createElement('span');
    stats.id = 'rec-active-stats';
    stats.className = 'live-record-stats';
    stats.textContent = formatRecordingStats(rec);
    meta.append(dot, label, titleEl, stats);

    const actions = document.createElement('div');
    actions.className = 'banner-actions';
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'record-btn is-recording';
    stopBtn.disabled = rec.status === 'stopping';
    stopBtn.textContent = rec.status === 'stopping' ? 'Salvando...' : '■ Parar e salvar';
    stopBtn.addEventListener('click', () => stopRecordingStream());
    actions.appendChild(stopBtn);

    recActiveBanner.append(meta, actions);
    recActiveBanner.hidden = false;
  }

  function formatRecordingTimestamp(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return `Hoje, ${hhmm}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const isYesterday =
      d.getFullYear() === yesterday.getFullYear() &&
      d.getMonth() === yesterday.getMonth() &&
      d.getDate() === yesterday.getDate();
    if (isYesterday) return `Ontem, ${hhmm}`;
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${hhmm}`;
  }

  function getFilteredRecordings() {
    const q = state.recSearch.trim().toLowerCase();
    return state.recordings.filter((rec) => {
      if (state.recFilter === 'live' && rec.isClip) return false;
      if (state.recFilter === 'clip' && !rec.isClip) return false;
      if (q) {
        const hay = `${rec.title || ''} ${rec.author || ''} ${rec.siteName || ''} ${rec.siteDomain || ''} ${rec.filename || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  async function loadRecordings() {
    try {
      const list = await getAllRecordings();
      state.recordings = Array.isArray(list) ? list : [];
      state.recordingsById = new Map(state.recordings.map((r) => [r.id, r]));
    } catch {
      state.recordings = [];
      state.recordingsById = new Map();
    }
    syncRecordingHeaderIndicator();
  }

  async function resolveRecordingPlaybackBlob(rec, { requestPermission = true } = {}) {
    if (!rec) return null;

    if (rec.fileHandle && typeof rec.fileHandle.getFile === 'function') {
      try {
        let perm = 'granted';
        if (typeof rec.fileHandle.queryPermission === 'function') {
          perm = await rec.fileHandle.queryPermission({ mode: 'read' });
          if (perm === 'prompt' && requestPermission && typeof rec.fileHandle.requestPermission === 'function') {
            perm = await rec.fileHandle.requestPermission({ mode: 'read' });
          }
        }
        if (perm === 'granted') {
          const file = await rec.fileHandle.getFile();
          if (file && file.size > 0) return file;
        }
      } catch {
        // Fallback below
      }
    }

    if (rec.directDisk && rec.customDirSubpath) {
      try {
        const root = state.customDirHandle || (await getSavedDirHandle().catch(() => null));
        if (root) {
          let perm = 'granted';
          if (typeof root.queryPermission === 'function') {
            perm = await root.queryPermission({ mode: 'read' });
            if (perm === 'prompt' && requestPermission && typeof root.requestPermission === 'function') {
              perm = await root.requestPermission({ mode: 'read' });
            }
          }
          if (perm === 'granted') {
            const file = await readFileFromCustomDir(root, rec.customDirSubpath);
            if (file && file.size > 0) return file;
          }
        }
      } catch {
        // Fallback below
      }
    }

    if (rec.hasStoredMedia || !rec.directDisk) {
      try {
        const blob = await readRecordingAsBlob(rec.id, rec.mimeType || 'video/mp4');
        if (blob && blob.size > 0) return blob;
      } catch {
        // ignore
      }
    }

    return null;
  }

  async function extractVideoPosterFromBlob(blob, maxSize = 480) {
    if (!blob || blob.size === 0 || blob.size > MAX_POSTER_EXTRACT_BYTES || typeof document === 'undefined') {
      return null;
    }
    const objUrl = URL.createObjectURL(blob);
    const vid = document.createElement('video');
    vid.muted = true;
    vid.playsInline = true;
    vid.preload = 'auto';

    try {
      return await new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
          resolve(val);
        };
        const timer = setTimeout(() => done(null), 6000);

        const captureFrame = () => {
          try {
            const vw = vid.videoWidth || 0;
            const vh = vid.videoHeight || 0;
            if (!vw || !vh) {
              done(null);
              return;
            }
            const scale = Math.min(1, maxSize / Math.max(vw, vh));
            const w = Math.max(1, Math.round(vw * scale));
            const h = Math.max(1, Math.round(vh * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            canvas.getContext('2d').drawImage(vid, 0, 0, w, h);
            let thumbDataUrl = canvas.toDataURL('image/webp', 0.78);
            if (!thumbDataUrl.startsWith('data:image/')) {
              thumbDataUrl = canvas.toDataURL('image/jpeg', 0.8);
            }
            const durationMs =
              Number.isFinite(vid.duration) && vid.duration > 0
                ? Math.round(vid.duration * 1000)
                : 0;
            done({ thumbDataUrl, width: vw, height: vh, durationMs });
          } catch {
            done(null);
          }
        };

        vid.addEventListener('error', () => done(null), { once: true });
        vid.addEventListener(
          'loadeddata',
          () => {
            const target = Number.isFinite(vid.duration) && vid.duration > 0.6
              ? Math.min(1.0, vid.duration * 0.2)
              : 0;
            if (target > 0.05) {
              vid.addEventListener('seeked', captureFrame, { once: true });
              try {
                vid.currentTime = target;
              } catch {
                captureFrame();
              }
            } else {
              captureFrame();
            }
          },
          { once: true }
        );
        vid.src = objUrl;
      });
    } finally {
      try {
        URL.revokeObjectURL(objUrl);
      } catch {
        // ignore
      }
    }
  }

  async function processPosterExtractQueue() {
    if (posterExtractRunning) return;
    posterExtractRunning = true;
    try {
      while (posterExtractQueue.length > 0) {
        const recId = posterExtractQueue.shift();
        const rec = state.recordingsById.get(recId);
        if (!rec || rec.kind !== 'video' || rec.thumbDataUrl) continue;
        if ((Number(rec.storedBytes) || Number(rec.bytesWritten) || 0) > MAX_POSTER_EXTRACT_BYTES) continue;
        const blob = await resolveRecordingPlaybackBlob(rec, { requestPermission: false });
        if (!blob) {
          // Allow retry later if custom directory permission was simply 'prompt'
          if (rec.directDisk && rec.customDirSubpath) {
            try {
              const root = state.customDirHandle || (await getSavedDirHandle().catch(() => null));
              const perm = root && typeof root.queryPermission === 'function'
                ? await root.queryPermission({ mode: 'read' })
                : '';
              if (perm === 'prompt') {
                posterExtractAttempted.delete(rec.id);
              }
            } catch {
              // ignore
            }
          }
          continue;
        }
        if (blob.size > MAX_POSTER_EXTRACT_BYTES) continue;
        const extracted = await extractVideoPosterFromBlob(blob, 480);
        if (!extracted?.thumbDataUrl) continue;

        const patch = {
          thumbDataUrl: extracted.thumbDataUrl,
          width: extracted.width || rec.width || 0,
          height: extracted.height || rec.height || 0,
          durationMs: extracted.durationMs || rec.durationMs || 0,
        };
        Object.assign(rec, patch);
        await updateRecordingMeta(rec.id, patch).catch(() => {});

        const card = recGrid?.querySelector(`.media-card[data-rec-id="${CSS.escape(rec.id)}"]`);
        if (card) {
          const stage = card.querySelector('.card-stage');
          const fallback = stage?.querySelector('.card-fallback');
          if (stage && fallback) {
            const img = document.createElement('img');
            img.className = 'card-thumb';
            img.alt = rec.title || 'Gravação';
            img.src = extracted.thumbDataUrl;
            fallback.replaceWith(img);
          }
          const specsEl = card.querySelector('.card-specs');
          if (specsEl) {
            const parts = [];
            const dims = U.formatDimensions(rec.width, rec.height);
            if (dims) parts.push(dims);
            if (rec.bytesWritten > 0) parts.push(U.formatBytes(rec.bytesWritten));
            if (rec.ext) parts.push(rec.ext.toUpperCase());
            specsEl.textContent = parts.join(' · ');
          }
          if (rec.durationMs > 0 && stage && !stage.querySelector('.card-duration')) {
            const durText = U.formatDuration(rec.durationMs);
            if (durText) {
              const dur = document.createElement('span');
              dur.className = 'card-duration';
              dur.textContent = durText;
              stage.appendChild(dur);
            }
          }
        }
      }
    } finally {
      posterExtractRunning = false;
    }
  }

  function enqueueRecordingPosterExtraction(rec) {
    if (!rec || rec.kind !== 'video' || rec.thumbDataUrl || posterExtractAttempted.has(rec.id)) return;
    if ((Number(rec.storedBytes) || Number(rec.bytesWritten) || 0) > MAX_POSTER_EXTRACT_BYTES) return;
    posterExtractAttempted.add(rec.id);
    posterExtractQueue.push(rec.id);
    processPosterExtractQueue();
  }

  async function exportSavedRecording(rec, btnEl = null) {
    if (!rec) return false;
    const prevText = btnEl ? btnEl.textContent : '';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Preparando...';
    }
    let tmpId = '';
    try {
      // Delegate IndexedDB-backed recordings to Service Worker/Offscreen so closing popup never aborts download
      if (rec.hasStoredMedia && !rec.directDisk) {
        const expRes = await ext.runtime.sendMessage({
          type: 'EXPORT_RECORDING_DOWNLOAD',
          recordingId: rec.id,
          mimeType: rec.mimeType || 'video/mp4',
          item: {
            id: rec.id,
            kind: rec.kind,
            site: rec.siteDomain || rec.siteKey || 'site',
            author: rec.author || '',
            ext: rec.ext || 'mp4',
            filename: rec.filename || `gravacao_${rec.id}.${rec.ext || 'mp4'}`,
          },
          settings: state.settings,
          saveAs: true,
          skipRecord: true,
        });
        if (expRes?.ok) {
          showToast(`Salvando cópia: ${rec.filename || 'gravacao.mp4'}`, 'success');
          return true;
        }
        if (/cancel/i.test(String(expRes?.error || ''))) {
          return false;
        }
        throw new Error(expRes?.error || 'Falha ao exportar gravação.');
      }

      const blob = await resolveRecordingPlaybackBlob(rec, { requestPermission: state.mode !== 'popup' });
      if (!blob) {
        showToast('Arquivo original não encontrado na biblioteca ou no disco.', 'error');
        return false;
      }
      // Route via temporary IndexedDB storage + SW/Offscreen so popup close on Save As never revokes blob URL
      tmpId = `exp_copy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const CHUNK_BYTES = 4 * 1024 * 1024;
      let seq = 0;
      for (let off = 0; off < blob.size; off += CHUNK_BYTES) {
        const part = await blob.slice(off, Math.min(blob.size, off + CHUNK_BYTES)).arrayBuffer();
        await appendRecordingChunk(tmpId, seq++, new Uint8Array(part));
      }
      const dlRes = await ext.runtime.sendMessage({
        type: 'EXPORT_RECORDING_DOWNLOAD',
        recordingId: tmpId,
        mimeType: rec.mimeType || blob.type || 'video/mp4',
        item: {
          id: rec.id,
          kind: rec.kind,
          site: rec.siteDomain || rec.siteKey || 'site',
          author: rec.author || '',
          ext: rec.ext || 'mp4',
          filename: rec.filename || `gravacao_${rec.id}.${rec.ext || 'mp4'}`,
        },
        settings: state.settings,
        saveAs: true,
        deleteTmpAfter: true,
      });
      if (!dlRes?.ok) {
        await deleteRecordingChunks(tmpId).catch(() => {});
        tmpId = '';
        if (/cancel/i.test(String(dlRes?.error || ''))) return false;
        throw new Error(dlRes?.error || 'Falha ao salvar cópia da gravação.');
      }
      tmpId = '';
      showToast(`Salvando cópia: ${rec.filename || 'gravacao.mp4'}`, 'success');
      return true;
    } catch (err) {
      if (tmpId) {
        await deleteRecordingChunks(tmpId).catch(() => {});
      }
      showToast(String(err?.message || err), 'error');
      return false;
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = prevText || 'Baixar';
      }
    }
  }

  function confirmDeleteRecording(rec) {
    if (!rec) return;
    const freedText = rec.storedBytes > 0 ? ` e libera ${U.formatBytes(rec.storedBytes)} da extensão` : '';
    openConfirmModal({
      title: 'Excluir gravação da biblioteca?',
      message: `"${rec.title || rec.filename}" será removida da aba Gravações${freedText}. O arquivo já salvo na sua pasta Downloads/PC não será apagado.`,
      showClearHistory: false,
      okText: 'Excluir',
      onConfirm: async () => {
        await deleteRecording(rec.id).catch(() => {});
        ext.runtime?.sendMessage?.({ type: 'RECORDINGS_UPDATED' })?.catch?.(() => {});
        posterExtractAttempted.delete(rec.id);
        await loadRecordings();
        renderRecordings();
        if (!lightbox.hidden && state.lightboxSource === 'recordings' && state.lightboxItemId === rec.id) {
          closeLightbox();
        }
        showToast('Gravação removida da biblioteca.', 'success');
      },
    });
  }

  function confirmClearAllRecordings() {
    if (state.recordings.length === 0) return;
    const totalStored = state.recordings.reduce((acc, r) => acc + (Number(r.storedBytes) || 0), 0);
    const spacePart = totalStored > 0 ? ` e liberar ${U.formatBytes(totalStored)} de espaço interno` : '';
    openConfirmModal({
      title: `Limpar ${state.recordings.length} gravações da biblioteca?`,
      message: `Isso vai limpar toda a aba Gravações${spacePart}. Os arquivos já salvos na sua pasta Downloads ou na pasta personalizada do PC não serão apagados.`,
      showClearHistory: false,
      okText: 'Limpar biblioteca',
      onConfirm: async () => {
        await clearAllRecordings().catch(() => {});
        ext.runtime?.sendMessage?.({ type: 'RECORDINGS_UPDATED' })?.catch?.(() => {});
        posterExtractQueue.length = 0;
        posterExtractAttempted.clear();
        await loadRecordings();
        renderRecordings();
        if (!lightbox.hidden && state.lightboxSource === 'recordings') {
          closeLightbox();
        }
        showToast('Biblioteca de gravações limpa.', 'success');
      },
    });
  }

  async function openSavedRecordingById(recordingId, fallbackFilename = '') {
    await loadRecordings();
    state.recFilter = 'all';
    state.recSearch = '';
    if (recSearchInput) recSearchInput.value = '';
    recTypeTabs.forEach((b) => {
      const isAll = b.dataset.recFilter === 'all';
      b.classList.toggle('is-active', isAll);
      b.setAttribute('aria-selected', String(isAll));
    });
    switchView('recordings');
    const visible = getFilteredRecordings();
    let idx = recordingId ? visible.findIndex((r) => r.id === recordingId) : -1;
    if (idx === -1 && fallbackFilename) {
      idx = visible.findIndex((r) => r.filename === fallbackFilename);
    }
    if (idx === -1 && visible.length > 0) idx = 0;
    if (idx >= 0) {
      openLightbox(idx, 'recordings');
    } else {
      showToast('Gravação ainda não disponível na biblioteca.', 'info');
    }
  }

  function createRecordingCard(rec, visibleIndex) {
    const card = document.createElement('article');
    card.className = 'media-card';
    card.setAttribute('role', 'listitem');
    card.dataset.recId = rec.id;

    const stage = document.createElement('div');
    stage.className = 'card-stage';
    stage.tabIndex = 0;
    stage.setAttribute('role', 'button');
    stage.setAttribute('aria-label', `Reproduzir ${rec.title || rec.filename || 'gravação'}`);
    stage.addEventListener('click', () => openLightbox(visibleIndex, 'recordings'));
    stage.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openLightbox(visibleIndex, 'recordings');
      }
    });

    const previewSrc = rec.thumbDataUrl || rec.posterUrl || '';
    if (previewSrc && !previewSrc.startsWith('blob:')) {
      const img = document.createElement('img');
      img.className = 'card-thumb';
      img.loading = 'lazy';
      img.alt = rec.title || 'Gravação';
      attachImageWithFallback(img, previewSrc, rec.pageUrl || '', () => {
        img.replaceWith(buildFallbackNode(rec));
        enqueueRecordingPosterExtraction(rec);
      });
      stage.appendChild(img);
    } else {
      stage.appendChild(buildFallbackNode(rec));
      enqueueRecordingPosterExtraction(rec);
    }

    const originBadge = document.createElement('span');
    originBadge.className = 'card-site-origin';
    const siteIcon = createSiteIconImg(rec.iconUrl, rec.fallbackFaviconUrl, rec.siteName);
    if (siteIcon) originBadge.appendChild(siteIcon);
    const siteTxt = document.createElement('span');
    siteTxt.textContent = rec.siteName || rec.siteKey || 'Gravação';
    originBadge.appendChild(siteTxt);
    stage.appendChild(originBadge);

    const typeBadge = document.createElement('span');
    if (rec.isClip) {
      typeBadge.className = 'card-rec-badge is-clip';
      typeBadge.textContent = 'TRECHO';
    } else if (rec.isLive) {
      typeBadge.className = 'card-rec-badge is-live';
      typeBadge.textContent = 'LIVE';
    } else {
      typeBadge.className = 'card-rec-badge is-video';
      typeBadge.textContent = rec.kind === 'audio' ? 'ÁUDIO' : 'VÍDEO';
    }
    stage.appendChild(typeBadge);

    stage.appendChild(buildPlayIcon());

    const durText = U.formatDuration(rec.durationMs);
    if (durText) {
      const dur = document.createElement('span');
      dur.className = 'card-duration';
      dur.textContent = durText;
      stage.appendChild(dur);
    }

    const body = document.createElement('div');
    body.className = 'card-body';

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    const dateEl = document.createElement('span');
    dateEl.className = 'card-kind-label';
    dateEl.textContent = formatRecordingTimestamp(rec.createdAt) || (rec.isClip ? 'Trecho' : 'Gravação');

    const specsParts = [];
    const dims = U.formatDimensions(rec.width, rec.height);
    if (dims) specsParts.push(dims);
    if (rec.bytesWritten > 0) specsParts.push(U.formatBytes(rec.bytesWritten));
    if (rec.ext) specsParts.push(rec.ext.toUpperCase());
    const specsEl = document.createElement('span');
    specsEl.className = 'card-specs';
    specsEl.textContent = specsParts.join(' · ');
    meta.append(dateEl, specsEl);

    const subEl = document.createElement('div');
    subEl.className = 'card-sub';
    const cleanAuthor = rec.author ? rec.author.replace(/^@/, '') : '';
    subEl.textContent = cleanAuthor ? `@${cleanAuthor} — ${rec.title || rec.filename}` : (rec.title || rec.filename);
    subEl.title = rec.relativePath || rec.filename || rec.title || '';

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'card-download-btn';
    playBtn.textContent = '▶ Assistir';
    playBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openLightbox(visibleIndex, 'recordings');
    });
    actions.appendChild(playBtn);

    if (typeof rec.downloadId === 'number') {
      const folderBtn = document.createElement('button');
      folderBtn.type = 'button';
      folderBtn.className = 'card-mini-btn';
      folderBtn.textContent = 'Pasta';
      folderBtn.title = rec.relativePath || 'Mostrar arquivo na pasta';
      folderBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        ext.runtime.sendMessage({ type: 'SHOW_DOWNLOAD_IN_FOLDER', downloadId: rec.downloadId }).catch(() => {});
      });
      actions.appendChild(folderBtn);
    }

    const dlCopyBtn = document.createElement('button');
    dlCopyBtn.type = 'button';
    dlCopyBtn.className = 'card-mini-btn';
    dlCopyBtn.textContent = 'Baixar';
    dlCopyBtn.title = 'Salvar uma nova cópia deste vídeo';
    dlCopyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      exportSavedRecording(rec, dlCopyBtn);
    });
    actions.appendChild(dlCopyBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'card-icon-btn is-delete';
    delBtn.title = 'Excluir da biblioteca';
    delBtn.setAttribute('aria-label', 'Excluir gravação da biblioteca');
    delBtn.appendChild(createTrashSvg());
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      confirmDeleteRecording(rec);
    });
    actions.appendChild(delBtn);

    body.append(meta, subEl, actions);
    card.append(stage, body);
    return card;
  }

  function renderRecordings() {
    syncRecordingHeaderIndicator();
    renderActiveRecordingBannerInRecordings();

    let liveCount = 0;
    let clipCount = 0;
    let totalStoredBytes = 0;
    let hasAnyDirectDisk = false;
    for (const r of state.recordings) {
      if (r.isClip) clipCount++;
      else liveCount++;
      totalStoredBytes += Number(r.storedBytes) || 0;
      if (r.directDisk) hasAnyDirectDisk = true;
    }

    if (recCountAllEl) recCountAllEl.textContent = String(state.recordings.length);
    if (recCountLiveEl) recCountLiveEl.textContent = String(liveCount);
    if (recCountClipEl) recCountClipEl.textContent = String(clipCount);
    if (recStorageInfoEl) {
      recStorageInfoEl.textContent =
        totalStoredBytes > 0
          ? `Biblioteca: ${U.formatBytes(totalStoredBytes)}`
          : hasAnyDirectDisk
            ? 'Biblioteca: Pasta no PC'
            : 'Biblioteca: 0 B';
    }
    if (btnClearRecordings) {
      btnClearRecordings.disabled = state.recordings.length === 0;
    }

    if (!recGrid || !recEmptyState) return;
    const visible = getFilteredRecordings();
    recGrid.replaceChildren();

    if (visible.length === 0) {
      recEmptyState.hidden = false;
      if (recEmptyTitle && recEmptyDesc) {
        if (state.recordings.length > 0) {
          recEmptyTitle.textContent = 'Nenhuma gravação encontrada com esse filtro';
          recEmptyDesc.textContent = 'Limpe a busca ou alterne entre Todas, Lives e Trechos.';
        } else {
          recEmptyTitle.textContent = 'Nenhuma gravação salva ainda';
          recEmptyDesc.textContent = 'Use "● Gravar live" em transmissões ao vivo ou "● Gravar trecho" / "✂ Recortar" em vídeos para assistir suas gravações aqui a qualquer momento.';
        }
      }
      return;
    }

    recEmptyState.hidden = true;
    const frag = document.createDocumentFragment();
    visible.forEach((rec, idx) => frag.appendChild(createRecordingCard(rec, idx)));
    recGrid.appendChild(frag);
  }

  return {
    syncRecordingHeaderIndicator,
    renderActiveRecordingBannerInRecordings,
    formatRecordingTimestamp,
    getFilteredRecordings,
    loadRecordings,
    resolveRecordingPlaybackBlob,
    extractVideoPosterFromBlob,
    enqueueRecordingPosterExtraction,
    exportSavedRecording,
    confirmDeleteRecording,
    confirmClearAllRecordings,
    openSavedRecordingById,
    renderRecordings,
  };
}
