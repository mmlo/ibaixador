import { recordDownload, getDownloadMap } from '../shared/favorites-db.js';
import { ensureDirPermission, downloadUrlToCustomDir, writeBlobToCustomDir } from '../shared/folder-writer.js';
import { readRecordingAsBlob, deleteRecordingChunks } from '../shared/recording-store.js';
import { t } from './i18n.js';

export function createDownloadsController(deps) {
  const {
    U, bindAndSyncDownloadButton, dataUrlToBlob, decryptSunoItem, exportBlobViaBackground, ext, getCachedTabBlobAudio, getDownloadSelectionMeta, getFilteredItems, getRunningFullBgJobForItem, getSelectedAudioTrackIdForItem, getSelectedUrlForItem, getSelectedVariantForItem, isActiveSourceTabVideoItem, isBatchDownloadableItem, isEffectiveItemDownloaded, isMseOnlyItem, isYouTubeVodItem, lbDownload, loadFavoritesAndDownloads, mode, progressFill, progressText, progressWrap, renderFavorites, renderGallery, resolveYouTubeVodForItem, showToast, state, syncLightboxDownloadState, updateClearDlHistoryBtn,
  } = deps;

function toggleSelection(id, isShift) {
  const visible = getFilteredItems(false);
  if (isShift && state.lastClickedId) {
    const idxA = visible.findIndex((x) => x.id === state.lastClickedId);
    const idxB = visible.findIndex((x) => x.id === id);
    if (idxA !== -1 && idxB !== -1) {
      const [start, end] = idxA < idxB ? [idxA, idxB] : [idxB, idxA];
      for (let i = start; i <= end; i++) state.selectedIds.add(visible[i].id);
      state.lastClickedId = id;
      renderGallery();
      return;
    }
  }
  if (state.selectedIds.has(id)) state.selectedIds.delete(id);
  else state.selectedIds.add(id);
  state.lastClickedId = id;
  renderGallery();
}

async function tryWriteToCustomFolder(segs, blobOrUrl, signal, refererUrl = '', { allowPageFallback = true } = {}) {
  if (!state.customDirHandle || state.settings.saveAs) return null;
  const perm = await ensureDirPermission(state.customDirHandle, mode !== 'popup');
  if (perm !== 'granted') return null;

  if (blobOrUrl instanceof Blob) {
    return await writeBlobToCustomDir(state.customDirHandle, segs.folders, segs.filename, blobOrUrl);
  }
  if (typeof blobOrUrl === 'string' && /^https?:\/\//i.test(blobOrUrl)) {
    // In popup mode with offscreen available, delegate direct HTTP downloads to DOWNLOAD_MEDIA so closing popup never aborts them
    if (mode === 'popup' && Boolean(ext.offscreen?.createDocument)) {
      return null;
    }
    const ref = refererUrl || (allowPageFallback ? (state.pageUrl || '') : '');
    if (ref) {
      await ext.runtime.sendMessage({ type: 'ENSURE_REFERER_RULE', url: blobOrUrl, referer: ref }).catch(() => {});
    }
  }
  const res = await downloadUrlToCustomDir(state.customDirHandle, segs.folders, segs.filename, blobOrUrl, signal);
  return res?.ok ? res : null;
}

async function downloadSingleItem(item, btnEl, signal) {
  if (isMseOnlyItem(item)) {
    showToast(t('uiMseOnlyDlHint', 'Use o botão "● Gravar" para salvar este vídeo enquanto ele toca na aba.'), 'info');
    return false;
  }
  if (getRunningFullBgJobForItem(item.id)) {
    syncLightboxDownloadState();
    showToast(t('uiAlreadyDownloadingToast', 'Este vídeo já está sendo baixado em segundo plano.'), 'info');
    return false;
  }
  const selMeta = getDownloadSelectionMeta(item);
  const selectedVariant = selMeta.selectedVariant;
  const chosenUrl = getSelectedUrlForItem(item);
  if (!chosenUrl) {
    showToast(t('uiMediaUrlMissing', 'URL da mídia indisponível.'), 'error');
    return false;
  }

  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = selectedVariant?.audioOnly
      ? t('uiExtractingAudio', 'Extraindo áudio...')
      : t('uiDownloading', 'Baixando...');
  }

  // Request custom folder permission immediately while user activation is active (never prompt inside popup)
  if (state.customDirHandle && !state.settings.saveAs) {
    await ensureDirPermission(state.customDirHandle, mode !== 'popup').catch(() => {});
  }

  let handledByBgJob = false;

  try {
    const extOverride = selectedVariant?.ext || item.ext;
    const adjustedFilename = selectedVariant?.ext && item.filename
      ? item.filename.replace(/\.[a-z0-9]{2,5}$/i, `.${selectedVariant.ext}`)
      : item.filename;

    let segs = U.buildDownloadSegments(
      { ...item, url: chosenUrl, ext: extOverride, filename: adjustedFilename },
      {
        baseSubfolder: state.settings.baseSubfolder,
        organizeBySite: state.settings.organizeBySite,
        organizeByAuthor: state.settings.organizeByAuthor,
        useCustomRoot: Boolean(state.customDirHandle),
      }
    );

    let recordedPath = segs.relativePath;
    let downloadId = null;

    if (item.sunoEncrypted) {
      const decrypted = await decryptSunoItem(item);
      const decryptedName = (segs.filename || 'audio').replace(/\.[a-z0-9]{2,5}$/i, `.${decrypted.ext}`);
      segs = U.buildDownloadSegments(
        { ...item, url: chosenUrl, ext: decrypted.ext, filename: decryptedName },
        {
          baseSubfolder: state.settings.baseSubfolder,
          organizeBySite: state.settings.organizeBySite,
          organizeByAuthor: state.settings.organizeByAuthor,
          useCustomRoot: Boolean(state.customDirHandle),
        }
      );
      recordedPath = segs.relativePath;
      const blob = decrypted.blob || dataUrlToBlob(decrypted.dataUrl);
      const customRes = await tryWriteToCustomFolder(segs, blob, signal);
      if (customRes) {
        recordedPath = `${state.customDirHandle.name}/${customRes.writtenPath}`;
      } else {
        const dlRes = await exportBlobViaBackground(blob, {
          item,
          ext: decrypted.ext,
          mimeType: decrypted.mimeType || 'audio/mp4',
          filename: segs.filename,
          skipRecord: false,
        });
        downloadId = dlRes.downloadId;
        recordedPath = dlRes.filename;
      }
    } else if (isYouTubeVodItem(item, selectedVariant)) {
      const vodRes = await resolveYouTubeVodForItem(item);
      if (vodRes?.isLive) {
        showToast(t('uiYtLiveNoticeToast', 'Este vídeo é uma transmissão ao vivo — use o botão ● Gravar.'), 'info');
        return false;
      }
      if (!vodRes?.ok || !vodRes.info) {
        const baseErr = vodRes?.error || t('uiYtLoadFail', 'Não foi possível obter os streams deste vídeo.');
        if (isActiveSourceTabVideoItem(item)) {
          throw new Error(t('uiYtTabClipHint', '$1 Use ● Trecho ou ✂ Recortar para gravar direto do player da aba.', [baseErr]));
        }
        throw new Error(baseErr);
      }
      const presetKey = selectedVariant?.preset || selectedVariant?.key || 'best';
      const audioTrackId = getSelectedAudioTrackIdForItem(item);
      const ytMeta = getDownloadSelectionMeta(item);
      if (state.customDirHandle && !state.settings.saveAs) {
        await ensureDirPermission(state.customDirHandle, mode !== 'popup').catch(() => {});
      }
      const bgRes = await ext.runtime.sendMessage({
        type: 'START_BG_VOD_DOWNLOAD',
        tabId: item.isFavorite ? null : state.tabId,
        isolated: Boolean(item.isFavorite),
        videoId: item.postId || vodRes.info.videoId || '',
        presetKey,
        variantKey: ytMeta.variantKey || presetKey,
        isDefaultVariant: ytMeta.isDefaultVariant,
        audioTrackId,
        isDefaultAudio: ytMeta.isDefaultAudio,
        audioOnly: Boolean(ytMeta.audioOnly),
        vodInfo: vodRes.info,
        item: {
          id: item.id,
          kind: item.kind,
          url: chosenUrl,
          postUrl: item.postUrl || item.pageUrl || (item.isFavorite ? chosenUrl : (state.pageUrl || chosenUrl)),
          site: item.site || 'youtube.com',
          author: item.author || '',
          caption: item.caption || (item.isFavorite ? '' : state.pageTitle) || '',
          ext: item.ext || 'mp4',
          filename: item.filename || '',
        },
        settings: state.settings,
        waitForCompletion: true,
      });
      if (!bgRes?.ok) {
        throw new Error(bgRes?.error || t('uiSaveVideoFail', 'Falha ao salvar o vídeo baixado.'));
      }
      handledByBgJob = true;
      downloadId = bgRes.downloadId ?? null;
      recordedPath = bgRes.relativePath || bgRes.filename || segs.relativePath;
    } else if (chosenUrl.startsWith('blob:')) {
      if (item.isFavorite) {
        const pageOrigin = U.safeParseUrl(state.pageUrl)?.origin || '';
        const blobOrigin = U.safeParseUrl(chosenUrl.slice(5))?.origin || '';
        if (!state.tabId || !pageOrigin || !blobOrigin || pageOrigin !== blobOrigin) {
          throw new Error(t('uiLbAudioBlobExpiredHint', 'Áudio blob: pertence à aba original. Abra a página novamente para reproduzir ou baixar.'));
        }
      }
      const cachedBlobAudio = typeof getCachedTabBlobAudio === 'function' ? getCachedTabBlobAudio(chosenUrl) : null;
      if (cachedBlobAudio?.blob) {
        const detectedExt = cachedBlobAudio.ext && U.ALLOWED_DOWNLOAD_EXTS?.has(cachedBlobAudio.ext.toLowerCase())
          ? cachedBlobAudio.ext.toLowerCase()
          : (extOverride || item.ext || 'mp3');
        const nextFn = (segs.filename || item.filename || 'audio').replace(/\.[a-z0-9]{2,5}$/i, `.${detectedExt}`);
        segs = U.buildDownloadSegments(
          { ...item, url: chosenUrl, ext: detectedExt, filename: nextFn },
          {
            baseSubfolder: state.settings.baseSubfolder,
            organizeBySite: state.settings.organizeBySite,
            organizeByAuthor: state.settings.organizeByAuthor,
            useCustomRoot: Boolean(state.customDirHandle),
          }
        );
        recordedPath = segs.relativePath;
        const customRes = await tryWriteToCustomFolder(segs, cachedBlobAudio.blob, signal);
        if (customRes) {
          recordedPath = `${state.customDirHandle.name}/${customRes.writtenPath}`;
        } else {
          const dlRes = await exportBlobViaBackground(cachedBlobAudio.blob, {
            item,
            ext: detectedExt,
            mimeType: cachedBlobAudio.mimeType || cachedBlobAudio.blob.type || 'audio/mpeg',
            filename: segs.filename,
            skipRecord: false,
          });
          downloadId = dlRes.downloadId;
          recordedPath = dlRes.filename;
        }
      } else {
        const alloc = await ext.runtime.sendMessage({
          type: 'ALLOCATE_TEMP_BLOB_ID',
          tabId: state.tabId,
        });
        const allocatedTmpId = alloc?.ok && alloc.tmpId ? alloc.tmpId : '';
        let handedOffToExport = false;
        try {
          const resp = await ext.tabs.sendMessage(state.tabId, {
            type: 'FETCH_BLOB_DATA_URL',
            url: chosenUrl,
            filename: segs.filename,
            tmpId: allocatedTmpId,
          });
          if (!resp?.ok) throw new Error(resp?.error || t('uiBlobReadFail', 'Não foi possível ler URL blob da página.'));
          const safeDetectedExt =
            resp.detectedExt && U.ALLOWED_DOWNLOAD_EXTS?.has(resp.detectedExt.toLowerCase())
              ? resp.detectedExt.toLowerCase()
              : '';
          const finalExt = safeDetectedExt || extOverride || item.ext || 'bin';
          if (safeDetectedExt && safeDetectedExt !== String(extOverride || item.ext || '').toLowerCase()) {
            const nextFn = (segs.filename || item.filename || 'media').replace(/\.[a-z0-9]{2,5}$/i, `.${safeDetectedExt}`);
            segs = U.buildDownloadSegments(
              { ...item, url: chosenUrl, ext: safeDetectedExt, filename: nextFn },
              {
                baseSubfolder: state.settings.baseSubfolder,
                organizeBySite: state.settings.organizeBySite,
                organizeByAuthor: state.settings.organizeByAuthor,
                useCustomRoot: Boolean(state.customDirHandle),
              }
            );
            recordedPath = segs.relativePath;
          }
          if (resp.tmpRecordingId) {
            if (!allocatedTmpId || resp.tmpRecordingId !== allocatedTmpId) {
              throw new Error(t('uiBlobInvalidId', 'Identificador de blob temporário inválido.'));
            }
            if (state.customDirHandle && !state.settings.saveAs) {
              const tmpBlob = await readRecordingAsBlob(resp.tmpRecordingId, resp.mimeType || item.mimeType || 'application/octet-stream');
              await deleteRecordingChunks(resp.tmpRecordingId).catch(() => {});
              if (!tmpBlob || tmpBlob.size === 0) throw new Error(t('uiBlobEmpty', 'Arquivo blob temporário vazio.'));
              const customRes = await tryWriteToCustomFolder(segs, tmpBlob, signal);
              if (customRes) {
                recordedPath = `${state.customDirHandle.name}/${customRes.writtenPath}`;
              } else {
                const dlRes = await exportBlobViaBackground(tmpBlob, {
                  item,
                  ext: finalExt,
                  mimeType: resp.mimeType || item.mimeType || 'application/octet-stream',
                  filename: segs.filename,
                  skipRecord: false,
                });
                downloadId = dlRes.downloadId;
                recordedPath = dlRes.filename;
              }
            } else {
              handedOffToExport = true;
              const dlRes = await ext.runtime.sendMessage({
                type: 'EXPORT_RECORDING_DOWNLOAD',
                recordingId: resp.tmpRecordingId,
                mimeType: resp.mimeType || item.mimeType || 'application/octet-stream',
                item: { ...item, ext: finalExt, filename: segs.filename },
                settings: state.settings,
                saveAs: state.settings.saveAs,
                deleteTmpAfter: true,
              });
              if (!dlRes?.ok) {
                handedOffToExport = false;
                await deleteRecordingChunks(resp.tmpRecordingId).catch(() => {});
                throw new Error(dlRes?.error || t('uiStartDlFail', 'Falha no download.'));
              }
              downloadId = dlRes.downloadId;
              recordedPath = dlRes.filename;
            }
          } else if (!resp.directTriggered && resp.dataUrl) {
            const customRes = await tryWriteToCustomFolder(segs, resp.dataUrl, signal);
            if (customRes) {
              recordedPath = `${state.customDirHandle.name}/${customRes.writtenPath}`;
            } else {
              const dlRes = await ext.runtime.sendMessage({
                type: 'DOWNLOAD_MEDIA',
                url: resp.dataUrl,
                item: safeDetectedExt ? { ...item, ext: safeDetectedExt, filename: segs.filename } : item,
                settings: state.settings,
                saveAs: state.settings.saveAs,
              });
              if (!dlRes?.ok) throw new Error(dlRes?.error || t('uiStartDlFail', 'Falha no download.'));
              downloadId = dlRes.downloadId;
              recordedPath = dlRes.filename;
            }
          }
        } finally {
          if (allocatedTmpId && !handedOffToExport) {
            ext.runtime
              .sendMessage({ type: 'RELEASE_TEMP_BLOB_ID', tmpId: allocatedTmpId, deleteChunks: true })
              .catch(() => {});
          }
        }
      }
    } else if (chosenUrl.includes('.m3u8')) {
      const masterUrl =
        selectedVariant?.hlsMasterUrl ||
        (item.hlsUrl && item.hlsUrl.includes('.m3u8') ? item.hlsUrl : chosenUrl);
      const variantUrl = chosenUrl !== masterUrl ? chosenUrl : '';
      const bgRes = await ext.runtime.sendMessage({
        type: 'START_BG_HLS_DOWNLOAD',
        tabId: item.isFavorite ? null : state.tabId,
        isolated: Boolean(item.isFavorite),
        hlsUrl: masterUrl,
        variantUrl,
        variantKey: selMeta.variantKey,
        isDefaultVariant: selMeta.isDefaultVariant,
        audioTrackId: selMeta.audioTrackId,
        isDefaultAudio: selMeta.isDefaultAudio,
        audioOnly: Boolean(selectedVariant?.audioOnly),
        pageUrl: item.postUrl || (item.isFavorite ? '' : state.pageUrl) || '',
        item: {
          id: item.id,
          kind: item.kind,
          url: chosenUrl,
          postUrl: item.postUrl || (item.isFavorite ? '' : state.pageUrl) || '',
          site: item.site || '',
          author: item.author || '',
          caption: item.caption || (item.isFavorite ? '' : state.pageTitle) || '',
          ext: selectedVariant?.audioOnly ? 'm4a' : (item.ext || 'mp4'),
          filename: item.filename || '',
        },
        settings: state.settings,
        waitForCompletion: true,
      });
      if (!bgRes?.ok) {
        throw new Error(bgRes?.error || t('uiHlsDlFail', 'Falha no download HLS.'));
      }
      handledByBgJob = true;
      downloadId = bgRes.downloadId ?? null;
      recordedPath = bgRes.relativePath || bgRes.filename || segs.relativePath;
    } else if (selectedVariant?.audioOnly) {
      const bgRes = await ext.runtime.sendMessage({
        type: 'START_BG_MEDIA_CUT_JOB',
        jobType: 'mp4-audio',
        tabId: item.isFavorite ? null : state.tabId,
        isolated: Boolean(item.isFavorite),
        mediaUrl: chosenUrl,
        audioOnly: true,
        pageUrl: item.postUrl || (item.isFavorite ? '' : state.pageUrl) || '',
        item: {
          id: item.id,
          kind: item.kind,
          url: chosenUrl,
          postUrl: item.postUrl || (item.isFavorite ? '' : state.pageUrl) || '',
          site: item.site || '',
          author: item.author || '',
          caption: item.caption || (item.isFavorite ? '' : state.pageTitle) || '',
          ext: 'm4a',
          filename: item.filename || '',
        },
        settings: state.settings,
        waitForCompletion: true,
      });
      if (!bgRes?.ok) {
        throw new Error(bgRes?.error || t('uiExtractAudioFail', 'Falha ao extrair áudio M4A deste vídeo.'));
      }
      handledByBgJob = true;
      downloadId = bgRes.downloadId ?? null;
      recordedPath = bgRes.relativePath || bgRes.filename || segs.relativePath;
    } else {
      const customRes = await tryWriteToCustomFolder(
        segs,
        chosenUrl,
        signal,
        item.postUrl || item.pageUrl || (item.isFavorite ? '' : (state.pageUrl || '')),
        { allowPageFallback: !item.isFavorite }
      );
      if (customRes) {
        recordedPath = `${state.customDirHandle.name}/${customRes.writtenPath}`;
      } else {
        const dlRes = await ext.runtime.sendMessage({
          type: 'DOWNLOAD_MEDIA',
          url: chosenUrl,
          item,
          settings: state.settings,
          saveAs: state.settings.saveAs,
        });
        if (!dlRes?.ok) throw new Error(dlRes?.error || t('uiStartDlFail', 'Falha ao iniciar download.'));
        downloadId = dlRes.downloadId;
        recordedPath = dlRes.filename;
      }
    }

    const isAudioOnlyExtract = item.kind === 'video' && Boolean(selMeta.audioOnly);
    if (handledByBgJob) {
      state.downloadedMap = await getDownloadMap();
    } else if (!isAudioOnlyExtract) {
      const dlEntry = await recordDownload({
        id: item.id,
        url: chosenUrl,
        siteKey: segs.siteKey,
        filename: segs.filename,
        localPath: recordedPath,
        downloadId,
        downloadedAt: Date.now(),
        variantKey: selMeta.variantKey,
        audioTrackId: selMeta.audioTrackId,
        isDefaultVariant: selMeta.isDefaultVariant,
        isDefaultAudio: selMeta.isDefaultAudio,
      });
      if (dlEntry) state.downloadedMap.set(item.id, dlEntry);
    }

    if (!isAudioOnlyExtract) {
      state.reDownloadDirtyIds.delete(item.id);
    } else {
      showToast(t('uiAudioExtractedToast', 'Áudio extraído e salvo com sucesso!'), 'success');
    }
    if (btnEl) {
      bindAndSyncDownloadButton(btnEl, {
        item,
        isDone: isEffectiveItemDownloaded(item),
        isLightbox: btnEl === lbDownload,
      });
    }
    updateClearDlHistoryBtn();
    if (!isAudioOnlyExtract) {
      renderGallery();
    }
    syncLightboxDownloadState();
    if (state.favoritesById.has(item.id)) {
      await loadFavoritesAndDownloads();
      if (state.view === 'favorites') renderFavorites();
    }
    return true;
  } catch (err) {
    if (btnEl) {
      bindAndSyncDownloadButton(btnEl, {
        item,
        isDone: isEffectiveItemDownloaded(item),
        isLightbox: btnEl === lbDownload,
      });
    }
    syncLightboxDownloadState();
    if (err?.name === 'AbortError') return false;
    showToast(String(err?.message || err), 'error');
    return false;
  }
}

async function runBatchDownload(items) {
  const downloadable = items.filter(isBatchDownloadableItem);
  if (downloadable.length === 0) {
    showToast(t('uiBatchNoMediaToast', 'Nenhuma mídia pronta para download.'), 'error');
    return;
  }

  // If using custom PC directory in tab/sidepanel, ensure permission synchronously on user gesture (never prompt in popup)
  if (state.customDirHandle && !state.settings.saveAs) {
    await ensureDirPermission(state.customDirHandle, mode !== 'popup').catch(() => {});
  }

  const serialized = downloadable.map((it) => {
    const selMeta = getDownloadSelectionMeta(it);
    const selectedVariant = selMeta.selectedVariant || getSelectedVariantForItem(it);
    const chosenUrl = getSelectedUrlForItem(it);
    const masterHls =
      selectedVariant?.hlsMasterUrl ||
      (it.hlsUrl && it.hlsUrl.includes('.m3u8') ? it.hlsUrl : (chosenUrl && chosenUrl.includes('.m3u8') ? chosenUrl : ''));
    const variantUrl = masterHls && chosenUrl && chosenUrl.includes('.m3u8') && chosenUrl !== masterHls ? chosenUrl : '';
    return {
      id: it.id,
      kind: it.kind,
      engine: it.engine || '',
      isLiveStream: Boolean(it.isLiveStream),
      url: chosenUrl || it.url || '',
      hlsUrl: masterHls || it.hlsUrl || '',
      variantUrl,
      variantKey: selMeta.variantKey || '',
      isDefaultVariant: Boolean(selMeta.isDefaultVariant),
      isDefaultAudio: Boolean(selMeta.isDefaultAudio),
      postUrl: it.postUrl || state.pageUrl || '',
      pageUrl: state.pageUrl || it.postUrl || '',
      site: it.site || '',
      author: it.author || '',
      postId: it.postId || '',
      caption: it.caption || '',
      ext: selectedVariant?.ext || it.ext || '',
      filename: it.filename || '',
      sunoClipId: it.sunoClipId || '',
      sunoEncrypted: Boolean(it.sunoEncrypted),
      presetKey: selectedVariant?.preset || selectedVariant?.key || 'best',
      audioTrackId: selMeta.audioTrackId || getSelectedAudioTrackIdForItem(it),
      audioOnly: Boolean(selMeta.audioOnly || selectedVariant?.audioOnly),
    };
  });

  const res = await ext.runtime
    .sendMessage({
      type: 'START_BG_BATCH_DOWNLOAD',
      tabId: state.tabId,
      items: serialized,
      settings: state.settings,
    })
    .catch((err) => ({ ok: false, error: String(err?.message || err) }));

  if (!res?.ok) {
    showToast(res?.error || t('uiBatchStartFailToast', 'Não foi possível iniciar o download em lote.'), 'error');
    return;
  }

  progressWrap.hidden = false;
  progressText.textContent = t('uiProgressDownloading', 'Baixando $1 de $2...', ['0', String(serialized.length)]);
  progressFill.style.width = '0%';
}


  return {
    toggleSelection,
    tryWriteToCustomFolder,
    downloadSingleItem,
    runBatchDownload,
  };
}
