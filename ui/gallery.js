import { mountCustomVideoPlayer as mountVideoPlayerModule, sendTabFetchFromGallery } from './video-player.js';
import { createClipRecorderController } from './clip-recorder.js';
import {
  createTrashSvg,
  buildPlayIcon,
  createStarSvg,
  isSafePreviewSrc as isSafePreviewSrcPure,
  createMediaCardsController,
} from './media-cards.js';
import { createDownloadsController } from './downloads-controller.js';
import { createLightboxController } from './lightbox-view.js';

import '../shared/browser-compat.js';
import '../shared/site-registry.js';
import '../shared/media-utils.js';
import {
  getAllFavorites,
  putFavorite,
  updateFavoriteMeta,
  deleteFavorite,
  exportFavoritesJson,
  importFavoritesJson,
  getDownloadMap,
  deleteDownloadsByIds,
  clearDownloadHistory,
  getSavedDirHandle,
  clearSavedDirHandle,
  generateOfflineThumbnail,
} from '../shared/favorites-db.js';
import { pickCustomDirectory } from '../shared/folder-writer.js';
import {
  appendRecordingChunk,
  readRecordingAsBlob,
  deleteRecordingChunks,
  getAllRecordings,
} from '../shared/recording-store.js';
import {
  getYouTubePreviewForAudioTrack,
  extractYouTubeVodId,
} from '../shared/youtube-vod.js';
import { mountCustomAudioPlayer as mountAudioPlayerModule } from './audio-player.js';
import { createRecordingsViewController } from './recordings-view.js';
import { createFavoritesViewController } from './favorites-view.js';
import { t, applyStaticI18n, getYouTubeLocaleParams } from './i18n.js';

const B = globalThis.IBaixadorBrowser;
const ext = B.getExtApi();
const U = globalThis.IBaixadorUtils;
const Sites = globalThis.IBaixadorSites;

const params = new URLSearchParams(location.search);
const mode = ['popup', 'sidepanel', 'tab'].includes(params.get('mode')) ? params.get('mode') : 'popup';
document.documentElement.classList.remove('mode-popup', 'mode-sidepanel', 'mode-tab');
document.documentElement.classList.add(`mode-${mode}`);
document.body.classList.remove('mode-popup', 'mode-sidepanel', 'mode-tab');
document.body.classList.add(`mode-${mode}`);

const explicitTabId = params.get('tabId') ? Number(params.get('tabId')) : null;
const rawInitialView = params.get('view');
const initialView =
  rawInitialView === 'favorites'
    ? 'favorites'
    : rawInitialView === 'recordings'
      ? 'recordings'
      : 'gallery';
const initialAction = params.get('action') || '';

const state = {
  mode,
  view: initialView, // gallery | recordings | favorites
  tabId: explicitTabId,
  windowId: null,
  pageUrl: '',
  pageTitle: '',
  pageFaviconUrl: '',
  site: '',
  supported: true,
  missingHostPermission: false,
  error: '',
  sunoProtectedCount: 0,
  items: [],
  activeTab: 'all', // all | video | audio | gif | image
  search: '',
  sort: 'order',
  hideDownloaded: false,
  showAuxiliary: false,
  selectMode: false,
  selectedIds: new Set(),
  lastClickedId: null,
  selectedVariantUrlById: new Map(),
  selectedVariantKeyById: new Map(),
  selectedAudioTrackById: new Map(),
  pendingProactiveYtIds: new Set(),
  ytVodCacheById: new Map(),
  recording: null,
  recordingTickTimer: null,
  recordings: [],
  recordingsById: new Map(),
  recFilter: 'all', // all | live | clip
  recSearch: '',
  downloadedMap: new Map(), // id -> download record
  reDownloadDirtyIds: new Set(),
  bgJobs: [],
  allRunningBgJobs: [],
  bgBatch: null,
  favorites: [],
  favoritesById: new Map(),
  recentlyRemovedFavoritesById: new Map(),
  favSiteFilter: 'all',
  favKindFilter: 'all',
  favSearch: '',
  favCollection: '',
  favStatusFilter: 'all',
  favTagFilter: '',
  editingFavId: null,
  pendingConfirm: null,
  customDirHandle: null,
  lightboxIndex: -1,
  lightboxItemId: null,
  lightboxSource: 'gallery', // gallery | recordings | favorites
  activeLightboxCleanup: null,
  activeLightboxVideoCtrl: null,
  settings: {
    baseSubfolder: 'iBaixador',
    organizeBySite: true,
    organizeByAuthor: false,
    saveAs: false,
    seekStepSec: 10,
    minImageSize: 150,
    favoriteAutoDownload: 'demand',
    xCaptureButtonEnabled: true,
    xCaptureAutoDownload: false,
    xCaptureWatermark: true,
  },
};

// DOM Refs
const sourceLabelEl = document.getElementById('source-label');
const viewTabGallery = document.getElementById('view-tab-gallery');
const viewTabRecordings = document.getElementById('view-tab-recordings');
const viewTabFavorites = document.getElementById('view-tab-favorites');
const viewCountGallery = document.getElementById('view-count-gallery');
const viewCountRecordings = document.getElementById('view-count-recordings');
const viewRecDot = document.getElementById('view-rec-dot');
const viewCountFavorites = document.getElementById('view-count-favorites');
const galleryViewEl = document.getElementById('gallery-view');
const recordingsViewEl = document.getElementById('recordings-view');
const favoritesViewEl = document.getElementById('favorites-view');

// Recordings DOM Refs
const recTypeTabs = Array.from(document.querySelectorAll('.rec-type-tab'));
const recCountAllEl = document.getElementById('rec-count-all');
const recCountLiveEl = document.getElementById('rec-count-live');
const recCountClipEl = document.getElementById('rec-count-clip');
const recStorageInfoEl = document.getElementById('rec-storage-info');
const btnClearRecordings = document.getElementById('btn-clear-recordings');
const recSearchInput = document.getElementById('rec-search-input');
const recActiveBanner = document.getElementById('rec-active-banner');
const recGrid = document.getElementById('rec-grid');
const recEmptyState = document.getElementById('rec-empty-state');
const recEmptyTitle = document.getElementById('rec-empty-title');
const recEmptyDesc = document.getElementById('rec-empty-desc');

const btnRescan = document.getElementById('btn-rescan');
const btnSidepanel = document.getElementById('btn-sidepanel');
const btnFulltab = document.getElementById('btn-fulltab');
const btnSettings = document.getElementById('btn-settings');
const settingsPopover = document.getElementById('settings-popover');

const dirStatusEl = document.getElementById('dir-status');
const btnPickDir = document.getElementById('btn-pick-dir');
const btnResetDir = document.getElementById('btn-reset-dir');
const optBaseSubfolder = document.getElementById('opt-base-subfolder');
const optOrganizeSite = document.getElementById('opt-organize-site');
const optOrganizeAuthor = document.getElementById('opt-organize-author');
const optSaveAs = document.getElementById('opt-save-as');
const btnClearDlHistory = document.getElementById('btn-clear-dl-history');
const optFavAutoDl = document.getElementById('opt-fav-auto-dl');
const optMinImageSize = document.getElementById('opt-min-image-size');
const optXCaptureBtn = document.getElementById('opt-x-capture-btn');
const optXCaptureAutoDl = document.getElementById('opt-x-capture-autodl');
const optXCaptureWatermark = document.getElementById('opt-x-capture-watermark');

const tabButtons = Array.from(document.querySelectorAll('#gallery-view .seg-tab'));
const countAllEl = document.getElementById('count-all');
const countVideoEl = document.getElementById('count-video');
const countAudioEl = document.getElementById('count-audio');
const countGifEl = document.getElementById('count-gif');
const countImageEl = document.getElementById('count-image');

const btnFavPage = document.getElementById('btn-fav-page');
const btnCaptureXTop = document.getElementById('btn-capture-x-top');
const btnDownloadAll = document.getElementById('btn-download-all');
const searchInput = document.getElementById('search-input');
const sortSelect = document.getElementById('sort-select');
const optHideDownloaded = document.getElementById('opt-hide-downloaded');
const optAuxiliary = document.getElementById('opt-auxiliary');
const optSelectMode = document.getElementById('opt-select-mode');
const btnClearDownloaded = document.getElementById('btn-clear-downloaded');
const btnClearCaptures = document.getElementById('btn-clear-captures');

const batchBar = document.getElementById('batch-bar');
const selectionSummaryEl = document.getElementById('selection-summary');
const btnSelectTab = document.getElementById('btn-select-tab');
const btnClearSelection = document.getElementById('btn-clear-selection');
const btnFavSelected = document.getElementById('btn-fav-selected');
const btnDeleteSelected = document.getElementById('btn-delete-selected');
const btnDownloadSelected = document.getElementById('btn-download-selected');

const liveRecordBar = document.getElementById('live-record-bar');
const contextBanner = document.getElementById('context-banner');
const progressWrap = document.getElementById('progress-bar-wrap');
const progressText = document.getElementById('progress-text');
const progressFill = document.getElementById('progress-fill');
const btnCancelBatch = document.getElementById('btn-cancel-batch');

const mediaGrid = document.getElementById('media-grid');
const emptyState = document.getElementById('empty-state');
const emptyTitle = document.getElementById('empty-title');
const emptyDesc = document.getElementById('empty-desc');
const btnEmptyRescan = document.getElementById('btn-empty-rescan');

// Favorites DOM Refs
const favSiteBar = document.getElementById('fav-site-bar');
const favTypeTabs = Array.from(document.querySelectorAll('.fav-type-tab'));
const favCountAllEl = document.getElementById('fav-count-all');
const favCountVideoEl = document.getElementById('fav-count-video');
const favCountAudioEl = document.getElementById('fav-count-audio');
const favCountGifEl = document.getElementById('fav-count-gif');
const favCountImageEl = document.getElementById('fav-count-image');
const favCountCaptureEl = document.getElementById('fav-count-capture');
const favSearchInput = document.getElementById('fav-search-input');
const favCollectionSelect = document.getElementById('fav-collection-select');
const favStatusSelect = document.getElementById('fav-status-select');
const favTagsBar = document.getElementById('fav-tags-bar');
const favGrid = document.getElementById('fav-grid');
const favEmptyState = document.getElementById('fav-empty-state');
const btnExportFavs = document.getElementById('btn-export-favs');
const btnImportFavs = document.getElementById('btn-import-favs');
const inputImportFavs = document.getElementById('input-import-favs');

// Lightbox DOM Refs
const lightbox = document.getElementById('lightbox');
const lbClose = document.getElementById('lb-close');
const lbPrev = document.getElementById('lb-prev');
const lbNext = document.getElementById('lb-next');
const lbKind = document.getElementById('lb-kind');
const lbLiveBadge = document.getElementById('lb-live-badge');
const lbTitle = document.getElementById('lb-title');
const lbMediaHost = document.getElementById('lb-media-host');
const lbSpecs = document.getElementById('lb-specs');
const lbPostLink = document.getElementById('lb-post-link');
const lbQuality = document.getElementById('lb-quality');
const lbAudioTrack = document.getElementById('lb-audio-track');
const lbCapturePost = document.getElementById('lb-capture-post');
const lbDelete = document.getElementById('lb-delete');
const lbFav = document.getElementById('lb-fav');
const lbCopyUrl = document.getElementById('lb-copy-url');
const lbRecord = document.getElementById('lb-record');
const lbDownload = document.getElementById('lb-download');
const lbProgressWrap = document.getElementById('lb-progress-wrap');
const lbProgressText = document.getElementById('lb-progress-text');
const lbProgressFill = document.getElementById('lb-progress-fill');
const lbCancelJob = document.getElementById('lb-cancel-job');

// Favorite Edit Modal DOM Refs
const favModal = document.getElementById('fav-modal');
const favModalClose = document.getElementById('fav-modal-close');
const favModalCancel = document.getElementById('fav-modal-cancel');
const favModalForm = document.getElementById('fav-modal-form');
const favEditTitle = document.getElementById('fav-edit-title');
const favEditCollection = document.getElementById('fav-edit-collection');
const favCollectionsDatalist = document.getElementById('fav-collections-datalist');
const favEditTags = document.getElementById('fav-edit-tags');
const favTagSuggestions = document.getElementById('fav-tag-suggestions');
const favEditNote = document.getElementById('fav-edit-note');

// Confirm Modal DOM Refs
const confirmModal = document.getElementById('confirm-modal');
const confirmModalTitle = document.getElementById('confirm-modal-title');
const confirmModalDesc = document.getElementById('confirm-modal-desc');
const confirmClearDlWrap = document.getElementById('confirm-clear-dl-wrap');
const confirmClearDl = document.getElementById('confirm-clear-dl');
const confirmModalClose = document.getElementById('confirm-modal-close');
const confirmModalCancel = document.getElementById('confirm-modal-cancel');
const confirmModalOk = document.getElementById('confirm-modal-ok');

const toastRegion = document.getElementById('toast-region');

function showToast(text, tone = 'info') {
  const el = document.createElement('div');
  el.className = `toast${tone === 'error' ? ' is-error' : tone === 'success' ? ' is-success' : ''}`;
  el.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  el.textContent = text;
  toastRegion.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function getKindLabel(kind) {
  if (kind === 'video') return t('uiKindVideo', 'Vídeo');
  if (kind === 'audio') return t('uiKindAudio', 'Áudio');
  if (kind === 'gif') return t('uiKindGif', 'GIF');
  if (kind === 'post-capture') return t('uiKindPostCapture', 'Captura do Post');
  return t('uiKindImage', 'Imagem');
}

// --- Suno DRM (mango/rights) helpers ---
// The service worker owns the fetch/decrypt (CORS-free there); results are
// cached per clip so the player and the download button share one decryption.
const SUNO_DECRYPT_CACHE_MAX = 5;
const SUNO_DECRYPT_CACHE_MAX_BYTES = 60 * 1024 * 1024;
const sunoDecryptCache = new Map(); // clipId -> { blob, ext, mimeType, sourceUrl, bytes }
let sunoDecryptCacheBytes = 0;
const sunoDecryptPending = new Map(); // clipId -> Promise

function dataUrlToBlob(dataUrl) {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(String(dataUrl || ''));
  if (!match) throw new Error(t('uiInvalidMediaData', 'Dados de áudio inválidos.'));
  const mimeType = match[1] || 'application/octet-stream';
  const binary = match[2] ? atob(match[3]) : decodeURIComponent(match[3]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

function getSunoClipId(item) {
  if (!item) return '';
  return String(item.sunoClipId || (item.sunoEncrypted ? item.postId : '') || '');
}

function clearSunoDecryptCache() {
  sunoDecryptCache.clear();
  sunoDecryptCacheBytes = 0;
}

// --- Tab blob: audio cache (shared across lightbox player, trim, and download) ---
const TAB_BLOB_AUDIO_CACHE_MAX = 6;
const TAB_BLOB_AUDIO_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const tabBlobAudioCache = new Map(); // blobUrl -> { blob, mimeType, ext, bytes }
let tabBlobAudioCacheBytes = 0;
const tabBlobAudioPending = new Map(); // blobUrl -> Promise

function clearTabBlobAudioCache() {
  tabBlobAudioCache.clear();
  tabBlobAudioCacheBytes = 0;
  tabBlobAudioPending.clear();
}

function getCachedTabBlobAudio(blobUrl) {
  if (!blobUrl || typeof blobUrl !== 'string') return null;
  return tabBlobAudioCache.get(blobUrl) || null;
}

function rememberTabBlobAudio(blobUrl, value) {
  if (!blobUrl || !value?.blob) return;
  const prev = tabBlobAudioCache.get(blobUrl);
  if (prev) {
    tabBlobAudioCacheBytes = Math.max(0, tabBlobAudioCacheBytes - (prev.bytes || 0));
    tabBlobAudioCache.delete(blobUrl);
  }
  const entryBytes = Number(value.blob.size) || 0;
  if (entryBytes <= 0 || entryBytes > TAB_BLOB_AUDIO_CACHE_MAX_BYTES) return;
  tabBlobAudioCache.set(blobUrl, {
    blob: value.blob,
    mimeType: value.mimeType || value.blob.type || 'audio/mpeg',
    ext: value.ext || 'mp3',
    bytes: entryBytes,
  });
  tabBlobAudioCacheBytes += entryBytes;
  while (
    tabBlobAudioCache.size > 1 &&
    (tabBlobAudioCache.size > TAB_BLOB_AUDIO_CACHE_MAX || tabBlobAudioCacheBytes > TAB_BLOB_AUDIO_CACHE_MAX_BYTES)
  ) {
    const oldest = tabBlobAudioCache.keys().next().value;
    if (oldest === undefined) break;
    const removed = tabBlobAudioCache.get(oldest);
    tabBlobAudioCacheBytes = Math.max(0, tabBlobAudioCacheBytes - (removed?.bytes || 0));
    tabBlobAudioCache.delete(oldest);
  }
}

async function resolveTabBlobAudio(item, blobUrl) {
  const targetUrl = String(blobUrl || '').trim();
  if (!targetUrl || !targetUrl.startsWith('blob:')) {
    throw new Error(t('uiMediaUrlMissing', 'URL da mídia indisponível.'));
  }
  const cached = tabBlobAudioCache.get(targetUrl);
  if (cached) return cached;
  const pending = tabBlobAudioPending.get(targetUrl);
  if (pending) return pending;

  if (!state.tabId) {
    throw new Error(t('uiLbAudioBlobExpiredHint', 'Áudio blob: pertence à aba original. Abra a página novamente para reproduzir ou baixar.'));
  }
  if (item?.isFavorite) {
    const pageOrigin = U.safeParseUrl(state.pageUrl)?.origin || '';
    const blobOrigin = U.safeParseUrl(targetUrl.slice(5))?.origin || '';
    if (!pageOrigin || !blobOrigin || pageOrigin !== blobOrigin) {
      throw new Error(t('uiLbAudioBlobExpiredHint', 'Áudio blob: pertence à aba original. Abra a página novamente para reproduzir ou baixar.'));
    }
  }

  const task = (async () => {
    const alloc = await ext.runtime.sendMessage({
      type: 'ALLOCATE_TEMP_BLOB_ID',
      tabId: state.tabId,
    }).catch(() => null);
    const allocatedTmpId = alloc?.ok && alloc.tmpId ? alloc.tmpId : '';
    try {
      const resp = await ext.tabs.sendMessage(state.tabId, {
        type: 'FETCH_BLOB_DATA_URL',
        url: targetUrl,
        filename: item?.filename || 'audio.mp3',
        tmpId: allocatedTmpId,
      });
      if (!resp?.ok || (!resp.dataUrl && !resp.tmpRecordingId)) {
        throw new Error(resp?.error || t('uiBlobReadFail', 'Não foi possível ler URL blob da página.'));
      }
      let blob = null;
      if (resp.tmpRecordingId) {
        if (!allocatedTmpId || resp.tmpRecordingId !== allocatedTmpId) {
          throw new Error(t('uiBlobInvalidId', 'Identificador de blob temporário inválido.'));
        }
        blob = await readRecordingAsBlob(resp.tmpRecordingId, resp.mimeType || item?.mimeType || 'audio/mpeg');
        await deleteRecordingChunks(resp.tmpRecordingId).catch(() => {});
      } else {
        blob = dataUrlToBlob(resp.dataUrl);
      }
      if (!blob || blob.size === 0) {
        throw new Error(t('uiBlobEmpty', 'Arquivo blob temporário vazio.'));
      }
      const mimeType = resp.mimeType || blob.type || item?.mimeType || 'audio/mpeg';
      const detectedExt = resp.detectedExt && U.ALLOWED_DOWNLOAD_EXTS?.has(resp.detectedExt.toLowerCase())
        ? resp.detectedExt.toLowerCase()
        : '';
      const resolvedExt = detectedExt || U.getExtensionFromUrlOrMime('', mimeType) || item?.ext || 'mp3';
      if (item && detectedExt && detectedExt !== String(item.ext || '').toLowerCase()) {
        item.ext = detectedExt;
        item.mimeType = mimeType;
        if (item.filename) {
          item.filename = U.sanitizeFilename(
            String(item.filename).replace(/\.[a-z0-9]{2,5}$/i, '') + `.${detectedExt}`,
            detectedExt
          );
        }
      }
      const value = { blob, mimeType, ext: resolvedExt };
      rememberTabBlobAudio(targetUrl, value);
      return tabBlobAudioCache.get(targetUrl) || value;
    } finally {
      if (allocatedTmpId) {
        ext.runtime
          .sendMessage({ type: 'RELEASE_TEMP_BLOB_ID', tmpId: allocatedTmpId, deleteChunks: true })
          .catch(() => {});
      }
    }
  })();

  tabBlobAudioPending.set(targetUrl, task);
  try {
    return await task;
  } finally {
    tabBlobAudioPending.delete(targetUrl);
  }
}

function rememberSunoDecryption(clipId, value) {
  const prev = sunoDecryptCache.get(clipId);
  if (prev) {
    sunoDecryptCacheBytes = Math.max(0, sunoDecryptCacheBytes - (prev.bytes || 0));
    sunoDecryptCache.delete(clipId);
  }
  const entryBytes = Number(value?.blob?.size) || 0;
  const normalized = {
    blob: value.blob,
    ext: value.ext || 'm4a',
    mimeType: value.mimeType || 'audio/mp4',
    sourceUrl: value.sourceUrl || '',
    bytes: entryBytes,
  };
  sunoDecryptCache.set(clipId, normalized);
  sunoDecryptCacheBytes += entryBytes;
  while (
    sunoDecryptCache.size > 1 &&
    (sunoDecryptCache.size > SUNO_DECRYPT_CACHE_MAX || sunoDecryptCacheBytes > SUNO_DECRYPT_CACHE_MAX_BYTES)
  ) {
    const oldest = sunoDecryptCache.keys().next().value;
    if (oldest === undefined) break;
    const removed = sunoDecryptCache.get(oldest);
    sunoDecryptCacheBytes = Math.max(0, sunoDecryptCacheBytes - (removed?.bytes || 0));
    sunoDecryptCache.delete(oldest);
  }
}

async function exportBlobViaBackground(blob, { item, ext: outExt, mimeType, filename, skipRecord = false }) {
  const tmpId = `ui_exp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const CHUNK_SIZE = 4 * 1024 * 1024;
  try {
    let seq = 0;
    for (let offset = 0; offset < blob.size; offset += CHUNK_SIZE) {
      const sliceBuf = await blob.slice(offset, Math.min(blob.size, offset + CHUNK_SIZE)).arrayBuffer();
      await appendRecordingChunk(tmpId, seq++, new Uint8Array(sliceBuf));
    }
    const dlRes = await ext.runtime.sendMessage({
      type: 'EXPORT_RECORDING_DOWNLOAD',
      recordingId: tmpId,
      mimeType: mimeType || blob.type || 'application/octet-stream',
      item: { ...item, ext: outExt, filename, sunoClipId: '', sunoEncrypted: false },
      settings: state.settings,
      saveAs: state.settings.saveAs,
      skipRecord: Boolean(skipRecord),
      deleteTmpAfter: true,
    });
    if (!dlRes?.ok) {
      await deleteRecordingChunks(tmpId).catch(() => {});
      throw new Error(dlRes?.error || t('uiSaveFileFail', 'Falha ao salvar arquivo.'));
    }
    return dlRes;
  } catch (err) {
    await deleteRecordingChunks(tmpId).catch(() => {});
    throw err;
  }
}

async function decryptSunoItem(item, { force = false } = {}) {
  const clipId = getSunoClipId(item);
  if (!clipId) throw new Error(t('uiSunoNoId', 'Faixa do Suno sem identificador.'));
  if (!force && sunoDecryptCache.has(clipId)) return sunoDecryptCache.get(clipId);

  if (!force && sunoDecryptPending.has(clipId)) return sunoDecryptPending.get(clipId);

  const url = getSelectedUrlForItem(item);
  const task = (async () => {
    const resp = await ext.runtime.sendMessage({
      type: 'DECRYPT_SUNO_AUDIO',
      clipId,
      url: /^https?:\/\//i.test(url) ? url : '',
    });
    if (!resp?.ok || (!resp.dataUrl && !resp.tmpRecordingId)) {
      throw new Error(resp?.error || t('uiSunoLoadFail', 'Não foi possível carregar esta faixa do Suno.'));
    }
    const mimeType = resp.mimeType || 'audio/mp4';
    let blob = null;
    if (resp.tmpRecordingId) {
      blob = await readRecordingAsBlob(resp.tmpRecordingId, mimeType);
      await deleteRecordingChunks(resp.tmpRecordingId).catch(() => {});
      if (!blob || blob.size === 0) {
        throw new Error(t('uiSunoTmpFail', 'Falha ao ler faixa de áudio do armazenamento temporário.'));
      }
    } else if (resp.dataUrl) {
      blob = dataUrlToBlob(resp.dataUrl);
    }
    const value = {
      blob,
      ext: resp.ext || item.ext || 'm4a',
      mimeType,
      sourceUrl: /^https?:\/\//i.test(url) ? url : '',
    };
    rememberSunoDecryption(clipId, value);
    return sunoDecryptCache.get(clipId) || value;
  })();

  sunoDecryptPending.set(clipId, task);
  try {
    return await task;
  } finally {
    sunoDecryptPending.delete(clipId);
  }
}

function createSiteIconImg(iconUrl, fallbackUrl, altText, bundledUrl) {
  const genericBundled = Sites?.getBundledIconUrl
    ? Sites.getBundledIconUrl(String(altText || '').toLowerCase().replace(/[^a-z0-9]/g, ''))
    : '';
  const finalGeneric = Sites?.getBundledIconUrl ? Sites.getBundledIconUrl('generic') : '';
  const queue = [];
  const pushUnique = (u) => {
    const s = String(u || '').trim();
    if (s && isSafePreviewSrc(s, U, ext) && !queue.includes(s)) queue.push(s);
  };
  pushUnique(iconUrl);
  pushUnique(fallbackUrl);
  pushUnique(bundledUrl);
  pushUnique(genericBundled);
  pushUnique(finalGeneric);
  if (queue.length === 0) return null;

  const img = document.createElement('img');
  img.className = 'site-icon';
  img.alt = altText || '';
  img.referrerPolicy = 'no-referrer';
  let idx = 0;
  img.src = queue[idx];
  img.addEventListener('error', () => {
    idx++;
    if (idx < queue.length) {
      img.src = queue[idx];
    } else {
      img.style.display = 'none';
    }
  });
  return img;
}

function getVariantKey(v) {
  if (!v) return '';
  return v.key || v.preset || v.url || '';
}

function isMp4FamilyUrlOrExt(url, ext) {
  const lowExt = String(ext || '').toLowerCase();
  if (lowExt === 'mp4' || lowExt === 'm4v' || lowExt === 'mov') return true;
  return /\.(?:mp4|m4v|mov)(?:[?#]|$)/i.test(String(url || ''));
}

function getEffectiveVariantsForItem(item) {
  if (!item) return [];
  const raw = Array.isArray(item.variants) ? item.variants.filter(Boolean) : [];
  if (
    item.kind !== 'video' ||
    item.isSavedRecording ||
    isLiveStreamItem(item) ||
    isMseOnlyItem(item) ||
    isYouTubeVodItem(item)
  ) {
    return raw;
  }

  const primaryUrl = raw[0]?.url || item.hlsUrl || item.url || item.mediaUrl || '';
  if (!primaryUrl || primaryUrl.startsWith('blob:')) return raw;
  const isHls = Boolean(item.hlsUrl || primaryUrl.includes('.m3u8') || String(item.ext || '').toLowerCase() === 'm3u8');
  const isMp4 = isMp4FamilyUrlOrExt(primaryUrl, raw[0]?.ext || item.ext);
  if (!isHls && !isMp4) return raw;

  if (raw.some((v) => v.audioOnly)) return raw;

  const baseList =
    raw.length > 0
      ? [...raw]
      : [
          {
            key: 'video_default',
            label: item.height
              ? t('uiVideoHeightLabel', 'Vídeo ($1p)', [String(item.height)])
              : (isHls ? t('uiVideoHlsMp4Label', 'Vídeo MP4 (HLS)') : t('uiVideoMp4Label', 'Vídeo MP4')),
            url: primaryUrl,
            hlsMasterUrl: isHls ? (item.hlsUrl || primaryUrl) : '',
            ext: 'mp4',
            mimeType: 'video/mp4',
          },
        ];

  baseList.push({
    key: 'extract_audio_m4a',
    label: t('uiAudioOnlyM4aLabel', '🎵 Somente Áudio (M4A)'),
    url: primaryUrl,
    hlsMasterUrl: baseList[0]?.hlsMasterUrl || (isHls ? (item.hlsUrl || primaryUrl) : ''),
    ext: 'm4a',
    mimeType: 'audio/mp4',
    audioOnly: true,
  });
  return baseList;
}

function isTrimmableVideoItem(item) {
  if (!item || isLiveStreamItem(item) || isMseOnlyItem(item)) return false;
  if (isYouTubeVodItem(item)) return true;
  if (item.isSavedRecording) {
    const extLow = String(item.ext || '').toLowerCase();
    const mimeLow = String(item.mimeType || '').toLowerCase();
    return extLow === 'mp4' || mimeLow.includes('mp4');
  }
  const url = getSelectedUrlForItem(item) || item.hlsUrl || item.url || '';
  if (!url || url.startsWith('blob:')) return false;
  return url.includes('.m3u8') || isMp4FamilyUrlOrExt(url, item.ext);
}

function getSelectedVariantForItem(item) {
  if (!item) return null;
  const variants = getEffectiveVariantsForItem(item);
  if (variants.length === 0) return null;
  const chosenKey = state.selectedVariantKeyById.get(item.id);
  if (chosenKey) {
    const matched = variants.find((v) => getVariantKey(v) === chosenKey);
    if (matched) return matched;
  }
  const chosenUrl = state.selectedVariantUrlById.get(item.id);
  if (chosenUrl) {
    const matched = variants.find((v) => v.url === chosenUrl && !v.audioOnly);
    if (matched) return matched;
  }
  return variants[0];
}

function getSelectedUrlForItem(item) {
  const chosenVariant = getSelectedVariantForItem(item);
  if (chosenVariant && chosenVariant.url) return chosenVariant.url;
  const chosen = state.selectedVariantUrlById.get(item.id);
  if (chosen) return chosen;
  if (item && item.kind === 'video' && item.engine === 'mse' && !isYouTubeVodItem(item)) {
    const direct = findDirectPlayableVideoUrl(item);
    if (direct) return direct;
    if (item.hlsUrl) return item.hlsUrl;
  }
  return item.url || item.mediaUrl || (isYouTubeVodItem(item) ? (item.pageUrl || item.postUrl || '') : '');
}

function isYouTubeVodItem(item, chosenVariant = null) {
  if (!item || item.isSavedRecording || isLiveStreamItem(item)) return false;
  if (item.engine === 'youtube-vod' || chosenVariant?.engine === 'youtube-vod') return true;
  const hostCand = item.site || item.siteDomain || '';
  if (item.kind === 'video' && U.isYouTubeHostname?.(hostCand)) {
    const target = chosenVariant?.url || item.postUrl || item.pageUrl || item.url || item.mediaUrl || '';
    if (
      extractYouTubeVodId(target) &&
      !item.hlsUrl &&
      !target.includes('.m3u8') &&
      !/\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(target)
    ) {
      return true;
    }
  }
  return false;
}

function isMseOnlyItem(item) {
  if (!item || item.isSavedRecording || item.kind !== 'video') return false;
  if (isYouTubeVodItem(item)) return false;
  if (item.hlsUrl || item.ext === 'm3u8' || (item.url && item.url.includes('.m3u8'))) return false;
  if (findDirectPlayableVideoUrl(item)) return false;
  return item.engine === 'mse';
}

function applyYouTubeVodInfoToItem(cur, info) {
  if (!cur || !info?.ok) return cur;
  const enrichedVariants = (info.presets || []).map((p) => ({
    ...p,
    label: p.filesizeApprox > 0 ? `${p.label} (~${U.formatBytes(p.filesizeApprox)})` : p.label,
  }));
  const hasRealCaption = Boolean(
    cur.caption &&
    cur.caption.trim().length >= 3 &&
    !/^(YouTube|Video|Vídeo|Media)_/i.test(cur.caption) &&
    !cur.caption.includes('://')
  );
  const bestCaption = hasRealCaption ? cur.caption : (info.title || cur.caption);
  const safeTitle = U.sanitizeSegment(bestCaption || 'youtube', 56) || 'youtube';
  const vidId = info.videoId || cur.postId || '';
  const hasRealThumb = (u) => Boolean(u) && !/youtube\.com\/(?:img\/desktop\/yt_|yts\/img\/)/i.test(u);
  const bestThumb = info.thumbnail || (hasRealThumb(cur.posterUrl) ? cur.posterUrl : '') || (hasRealThumb(cur.previewUrl) ? cur.previewUrl : '');
  const audioTracks = Array.isArray(info.audioTracks)
    ? info.audioTracks.map((t) => ({
        id: t.id,
        lang: t.lang || '',
        label: t.label || t.displayName || t.id,
        isOriginal: Boolean(t.isOriginal),
        isAutoDubbed: Boolean(t.isAutoDubbed),
      }))
    : (cur.audioTracks || []);
  const defaultAudioTrackId = info.defaultAudioTrackId || cur.defaultAudioTrackId || audioTracks[0]?.id || '';
  const selectedTrackId = state.selectedAudioTrackById.get(cur.id) || defaultAudioTrackId;
  const previewStream =
    getYouTubePreviewForAudioTrack(info, selectedTrackId) ||
    info.preview ||
    cur.previewStream ||
    null;

  return {
    ...cur,
    engine: 'youtube-vod',
    caption: bestCaption,
    author: cur.author || info.author || '',
    authorName: cur.authorName || info.author || '',
    durationMs: info.durationMs || cur.durationMs || 0,
    width: info.width || cur.width || 0,
    height: info.height || cur.height || 0,
    posterUrl: bestThumb || cur.posterUrl || '',
    previewUrl: bestThumb || cur.previewUrl || '',
    variants: enrichedVariants.length > 0 ? enrichedVariants : cur.variants,
    audioTracks,
    defaultAudioTrackId,
    previewStream,
    filename: cur.filename || U.sanitizeFilename(`${safeTitle}_${vidId || Date.now()}.mp4`, 'mp4'),
    needsResolve: false,
  };
}

const YT_VOD_UI_CACHE_MAX = 60;
const YT_VOD_UI_FALLBACK_TTL_MS = 20 * 60 * 1000;
const YT_VOD_NEGATIVE_CACHE_TTL_MS = 90 * 1000;

async function resolveYouTubeVodForItem(item, force = false) {
  if (!item) return { ok: false, error: t('uiYtInvalidItem', 'Item inválido.') };
  const candidateUrl = item.postUrl || item.pageUrl || item.url || item.mediaUrl || '';
  const videoId = item.postId || extractYouTubeVodId(candidateUrl);
  if (!videoId) return { ok: false, error: t('uiYtNoId', 'ID de vídeo do YouTube não encontrado.') };

  const now = Date.now();
  if (!force) {
    const cached = state.ytVodCacheById.get(item.id);
    if (cached?.ok && cached.info) {
      const expiresAt = Number(cached.info.expiresAtMs) || ((cached.cachedAt || 0) + YT_VOD_UI_FALLBACK_TTL_MS);
      if (now < expiresAt - 60_000) {
        const updated = applyYouTubeVodInfoToItem(item, cached.info);
        Object.assign(item, updated);
        return { ok: true, info: cached.info, item };
      }
      state.ytVodCacheById.delete(item.id);
    } else if (cached && !cached.ok) {
      if (now - (cached.cachedAt || 0) < YT_VOD_NEGATIVE_CACHE_TTL_MS) {
        return {
          ok: false,
          status: cached.status || '',
          error: cached.error || t('uiYtLoadVideoFail', 'Não foi possível carregar este vídeo do YouTube.'),
        };
      }
      state.ytVodCacheById.delete(item.id);
    }
  }

  const ytLocale = getYouTubeLocaleParams(ext);
  const res = await ext.runtime
    .sendMessage({
      type: 'RESOLVE_YOUTUBE_VOD',
      videoId,
      url: candidateUrl,
      forceRefresh: Boolean(force),
      ...ytLocale,
    })
    .catch((err) => ({ ok: false, error: String(err?.message || err || t('uiYtCommFail', 'Falha de comunicação.')) }));

  if (res?.isLive) {
    item.isLiveStream = true;
    item.engine = 'mse';
    item.variants = [];
    item.audioTracks = [];
    const idx = state.items.findIndex((it) => it.id === item.id);
    if (idx !== -1) {
      state.items[idx] = { ...state.items[idx], isLiveStream: true, engine: 'mse', variants: [], audioTracks: [] };
    }
    renderLiveRecordBar();
    renderGallery();
    return { ok: false, isLive: true, error: res.error || t('uiYtLiveStream', 'Transmissão ao vivo.') };
  }

  if (!res?.ok) {
    if (state.ytVodCacheById.size >= YT_VOD_UI_CACHE_MAX) {
      const oldestKey = state.ytVodCacheById.keys().next().value;
      if (oldestKey !== undefined) state.ytVodCacheById.delete(oldestKey);
    }
    state.ytVodCacheById.set(item.id, {
      ok: false,
      status: res?.status || '',
      error: res?.error || t('uiYtLoadVideoFail', 'Não foi possível carregar este vídeo do YouTube.'),
      cachedAt: now,
    });
    return { ok: false, status: res?.status || '', error: res?.error || t('uiYtLoadVideoFail', 'Não foi possível carregar este vídeo do YouTube.') };
  }

  if (state.ytVodCacheById.size >= YT_VOD_UI_CACHE_MAX) {
    const oldestKey = state.ytVodCacheById.keys().next().value;
    if (oldestKey !== undefined) state.ytVodCacheById.delete(oldestKey);
  }
  state.ytVodCacheById.set(item.id, { ok: true, info: res, cachedAt: now });
  const updated = applyYouTubeVodInfoToItem(item, res);
  Object.assign(item, updated);

  const idx = state.items.findIndex((it) => it.id === item.id);
  if (idx !== -1) {
    state.items[idx] = applyYouTubeVodInfoToItem(state.items[idx], res);
    renderGallery();
  }
  const favObj = state.favoritesById.get(item.id);
  if (favObj) {
    Object.assign(favObj, applyYouTubeVodInfoToItem(favObj, res));
  }
  const finalItem = idx !== -1 ? state.items[idx] : item;
  if (!lightbox.hidden && state.lightboxItemId === item.id) {
    populateLightboxQualitySelect(finalItem);
    populateLightboxAudioSelect(finalItem);
  }
  return { ok: true, info: res, item: finalItem };
}

function getSelectedAudioTrackIdForItem(item) {
  if (!item) return '';
  const tracks = Array.isArray(item.audioTracks) ? item.audioTracks : [];
  const chosen = state.selectedAudioTrackById.get(item.id);
  if (chosen && (tracks.length === 0 || tracks.some((t) => t.id === chosen))) {
    return chosen;
  }
  return item.defaultAudioTrackId || tracks[0]?.id || '';
}

function populateLightboxAudioSelect(item) {
  if (!lbAudioTrack) return;
  lbAudioTrack.replaceChildren();
  const tracks = Array.isArray(item?.audioTracks) ? item.audioTracks : [];
  if (tracks.length > 1) {
    const activeId = getSelectedAudioTrackIdForItem(item);
    for (const tr of tracks) {
      const opt = document.createElement('option');
      opt.value = tr.id;
      opt.textContent = `🔊 ${tr.label}`;
      if (tr.id === activeId) opt.selected = true;
      lbAudioTrack.appendChild(opt);
    }
    lbAudioTrack.hidden = false;
  } else {
    lbAudioTrack.hidden = true;
  }
}

async function selectAudioTrackForItem(item, trackId) {
  if (!item || !trackId) return;
  const prevTrackId = getSelectedAudioTrackIdForItem(item);
  state.selectedAudioTrackById.set(item.id, trackId);
  if (prevTrackId !== trackId && isItemDownloaded(item)) {
    const selMeta = getDownloadSelectionMeta(item);
    const dlEntry = state.downloadedMap.get(item.id);
    const dlVars = Array.isArray(dlEntry?.downloadedVariants) ? dlEntry.downloadedVariants : [];
    const matchedDownloaded = dlVars.some((dv) => {
      if (!dv || typeof dv !== 'object') return false;
      const varOk =
        (dv.variantKey && selMeta.variantKey && dv.variantKey === selMeta.variantKey) ||
        (Boolean(dv.isDefaultVariant) && selMeta.isDefaultVariant);
      const audOk =
        (dv.audioTrackId && selMeta.audioTrackId && dv.audioTrackId === selMeta.audioTrackId) ||
        (Boolean(dv.isDefaultAudio) && selMeta.isDefaultAudio);
      return varOk && audOk;
    });
    if ((selMeta.isDefaultVariant && selMeta.isDefaultAudio && dlVars.length === 0) || matchedDownloaded) {
      state.reDownloadDirtyIds.delete(item.id);
    } else {
      state.reDownloadDirtyIds.add(item.id);
    }
    const cardDlBtn = mediaGrid?.querySelector(`.media-card[data-id="${CSS.escape(item.id)}"] .card-download-btn`);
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
  }

  const cached = state.ytVodCacheById.get(item.id);
  if (cached?.ok && cached.info) {
    const nextPreview = getYouTubePreviewForAudioTrack(cached.info, trackId);
    if (nextPreview) {
      item.previewStream = nextPreview;
      const listItem = state.items.find((it) => it.id === item.id);
      if (listItem) listItem.previewStream = nextPreview;
      const favItem = state.favoritesById.get(item.id);
      if (favItem) favItem.previewStream = nextPreview;
    }
  }

  if (lbAudioTrack && !lbAudioTrack.hidden && state.lightboxItemId === item.id) {
    lbAudioTrack.value = trackId;
  }
  const deckSel = lbMediaHost?.querySelector('.lb-audio-select');
  if (deckSel && state.lightboxItemId === item.id) {
    deckSel.value = trackId;
  }
  const cardSel = mediaGrid?.querySelector(`.media-card[data-id="${CSS.escape(item.id)}"] .card-audio-select`);
  if (cardSel) {
    cardSel.value = trackId;
  }

  const chosenTrack = (item.audioTracks || []).find((t) => t.id === trackId);
  if (!lightbox.hidden && state.lightboxItemId === item.id) {
    const ctrl = state.activeLightboxVideoCtrl;
    const switchedInPlace = await ctrl?.switchAudioTrack?.(item.previewStream);
    if (lightbox.hidden || state.lightboxItemId !== item.id) return;
    if (!switchedInPlace) {
      const resumeSec = Number(ctrl?.getCurrentTime?.()) || 0;
      const wasPaused = Boolean(ctrl?.isPaused?.());
      renderLightboxMedia(item, { startAtSec: resumeSec, autoPlay: !wasPaused });
    }
  }
  if (chosenTrack?.label) {
    showToast(t('uiAudioToast', 'Áudio: $1', [chosenTrack.label]), 'info');
  }
}

function proactivelyResolvePrimaryYouTubeVod() {
  const primaryYt = state.items.find(
    (it) =>
      it &&
      it.isPrimaryVideo &&
      isYouTubeVodItem(it) &&
      !state.ytVodCacheById.has(it.id) &&
      !state.pendingProactiveYtIds.has(it.id)
  );
  if (!primaryYt) return;
  state.pendingProactiveYtIds.add(primaryYt.id);
  resolveYouTubeVodForItem(primaryYt)
    .catch(() => {})
    .finally(() => {
      state.pendingProactiveYtIds.delete(primaryYt.id);
    });
}

function populateLightboxQualitySelect(item) {
  lbQuality.replaceChildren();
  const variants = getEffectiveVariantsForItem(item);
  if (variants.length > 1) {
    const selectedVariant = getSelectedVariantForItem(item);
    const selectedKey = getVariantKey(selectedVariant);
    for (const v of variants) {
      const vKey = getVariantKey(v);
      const opt = document.createElement('option');
      opt.value = vKey;
      opt.textContent = v.label || 'MP4';
      if (vKey === selectedKey) opt.selected = true;
      lbQuality.appendChild(opt);
    }
    lbQuality.hidden = false;
  } else {
    lbQuality.hidden = true;
  }
}

function findDirectPlayableVideoUrl(item) {
  if (!item) return '';
  const isDirectPlayable = (url, mime, engine, audioOnly) => {
    if (!url || audioOnly || engine === 'mse' || engine === 'youtube-vod') return false;
    if (url.startsWith('blob:') || url.includes('.m3u8')) return false;
    return U.isVideoUrlLike ? U.isVideoUrlLike(url, mime) : /\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(url);
  };
  for (const v of item.variants || []) {
    if (v && isDirectPlayable(v.url, v.mimeType, v.engine, v.audioOnly)) {
      return v.url;
    }
  }
  if (isDirectPlayable(item.url, item.mimeType, item.engine, false)) {
    return item.url;
  }
  return '';
}

function isSingleVideoPage() {
  let count = 0;
  for (const it of state.items) {
    if (it && it.kind === 'video' && !it.isAuxiliary) {
      count++;
      if (count > 1) return false;
    }
  }
  return count === 1;
}

function canRecordClipOrStream(item, context = 'card') {
  if (!item || item.isSavedRecording || item.isFavorite || item.kind !== 'video') return false;
  if (isLiveStreamItem(item)) return true;
  if (isMseOnlyItem(item)) return Boolean(item.isPrimaryVideo);
  if (context === 'lightbox') {
    return Boolean(isYouTubeVodItem(item) || item.isPrimaryVideo || isSingleVideoPage());
  }
  return Boolean(item.isPrimaryVideo || isSingleVideoPage());
}

function isRecordableStreamItem(item) {
  return canRecordClipOrStream(item, 'card');
}

function isItemDownloaded(item) {
  return state.downloadedMap.has(item.id) || Boolean(item.downloaded);
}

function getDownloadSelectionMeta(item) {
  const variants = getEffectiveVariantsForItem(item);
  const selectedVariant = getSelectedVariantForItem(item);
  const variantKey = getVariantKey(selectedVariant);
  const audioOnly = Boolean(selectedVariant?.audioOnly || variantKey === 'audio');
  const isDefaultVariant = !variants.length || selectedVariant === variants[0] || variantKey === 'best';
  const audioTrackId = getSelectedAudioTrackIdForItem(item);
  const defaultAudioId = item?.defaultAudioTrackId || item?.audioTracks?.[0]?.id || '';
  const isDefaultAudio = !audioTrackId || audioTrackId === defaultAudioId;
  return {
    selectedVariant,
    variantKey,
    audioOnly,
    isDefaultVariant,
    audioTrackId,
    isDefaultAudio,
  };
}

function isEffectiveItemDownloaded(item) {
  if (!item) return false;
  const meta = getDownloadSelectionMeta(item);
  if (item.kind === 'video' && meta.audioOnly) return false;
  const dlEntry = state.downloadedMap.get(item.id);
  if (!dlEntry && !item.downloaded) return false;
  if (Array.isArray(dlEntry?.downloadedVariants) && dlEntry.downloadedVariants.length > 0) {
    return dlEntry.downloadedVariants.some((dv) => {
      if (!dv || typeof dv !== 'object') return false;
      const varOk =
        (dv.variantKey && meta.variantKey && dv.variantKey === meta.variantKey) ||
        (Boolean(dv.isDefaultVariant) && meta.isDefaultVariant);
      const audOk =
        (dv.audioTrackId && meta.audioTrackId && dv.audioTrackId === meta.audioTrackId) ||
        (Boolean(dv.isDefaultAudio) && meta.isDefaultAudio);
      return varOk && audOk;
    });
  }
  return !state.reDownloadDirtyIds.has(item.id);
}

function countSavedClipsForItem(item) {
  if (!item || isLiveStreamItem(item) || !Array.isArray(state.recordings) || state.recordings.length === 0) {
    return 0;
  }
  const ytId = item.postId || extractYouTubeVodId(item.postUrl || item.url || '');
  const itemUrlKey = U.normalizeUrlKey(item.postUrl || item.url || '');
  let count = 0;
  for (const r of state.recordings) {
    if (!r || !r.isClip) continue;
    if (r.itemId) {
      if (r.itemId === item.id) count++;
      continue;
    }
    if (ytId && r.pageUrl && extractYouTubeVodId(r.pageUrl) === ytId) {
      count++;
    } else if (itemUrlKey && r.pageUrl && U.normalizeUrlKey(r.pageUrl) === itemUrlKey) {
      count++;
    }
  }
  return count;
}

function updateClearDlHistoryBtn() {
  if (!btnClearDlHistory) return;
  const n = state.downloadedMap.size;
  btnClearDlHistory.disabled = n === 0;
  btnClearDlHistory.textContent =
    n > 0
      ? t('uiClearDlMarksCount', 'Zerar marcações "Baixado ✓" ($1)', [String(n)])
      : t('uiClearDlMarks', 'Zerar marcações "Baixado ✓"');
}

function notifyFavoritesChanged() {
  ext.runtime?.sendMessage?.({ type: 'FAVORITES_UPDATED' })?.catch?.(() => {});
}

async function unmarkSingleDownloadedItem(itemId) {
  if (!itemId) return;
  await deleteDownloadsByIds([itemId]).catch(() => {});
  notifyFavoritesChanged();
  state.reDownloadDirtyIds.delete(itemId);
  await loadFavoritesAndDownloads();
  renderGallery();
  if (state.view === 'favorites') renderFavorites();
  syncLightboxDownloadState();
  showToast(t('uiUnmarkedToast', 'Marcação "Baixado ✓" removida deste item.'), 'info');
}

function bindAndSyncDownloadButton(
  btnEl,
  { item = null, isDone = false, isLightbox = false, activeJob = null, waitingStream = false } = {}
) {
  if (!btnEl) return;
  if (!btnEl.dataset.dlHoverBound) {
    btnEl.dataset.dlHoverBound = '1';
    const showHoverLabel = () => {
      if (btnEl.classList.contains('is-done') && !btnEl.disabled) {
        btnEl.textContent = btnEl.dataset.redownloadLabel || t('uiDownloadAgain', 'Baixar de novo ↻');
      }
    };
    const showRestLabel = () => {
      if (btnEl.classList.contains('is-done') && !btnEl.disabled) {
        btnEl.textContent = btnEl.dataset.doneLabel || t('uiDownloaded', 'Baixado ✓');
      }
    };
    btnEl.addEventListener('mouseenter', showHoverLabel);
    btnEl.addEventListener('focus', showHoverLabel);
    btnEl.addEventListener('mouseleave', showRestLabel);
    btnEl.addEventListener('blur', showRestLabel);
    btnEl.addEventListener('contextmenu', (e) => {
      if (btnEl.classList.contains('is-done') && !btnEl.disabled && btnEl.dataset.itemId) {
        e.preventDefault();
        e.stopPropagation();
        unmarkSingleDownloadedItem(btnEl.dataset.itemId);
      }
    });
  }

  const isAudioExtract = Boolean(item && item.kind === 'video' && getDownloadSelectionMeta(item).audioOnly);
  const doneLabel = isLightbox ? t('uiDownloadedShortcut', 'Baixado ✓ (D)') : t('uiDownloaded', 'Baixado ✓');
  const redownloadLabel = isLightbox ? t('uiDownloadAgainShortcut', 'Baixar de novo ↻ (D)') : t('uiDownloadAgain', 'Baixar de novo ↻');
  const defaultLabel = isAudioExtract
    ? (isLightbox ? t('uiDownloadAudioShortcut', 'Baixar áudio (D)') : t('uiDownloadAudio', 'Baixar áudio'))
    : (isLightbox ? t('uiDownloadShortcut', 'Baixar (D)') : t('uiDownload', 'Baixar'));

  btnEl.dataset.itemId = item?.id || '';
  btnEl.dataset.doneLabel = doneLabel;
  btnEl.dataset.redownloadLabel = redownloadLabel;

  if (activeJob) {
    btnEl.disabled = true;
    btnEl.classList.remove('is-done');
    btnEl.classList.add('is-progress');
    btnEl.textContent = formatBgJobButtonLabel(activeJob);
    btnEl.title = t('uiBtnRunningTitle', 'Download já está em andamento em segundo plano');
  } else if (waitingStream) {
    btnEl.disabled = true;
    btnEl.classList.remove('is-done', 'is-progress');
    btnEl.textContent = t('uiWaitingStream', 'Aguardando stream');
    btnEl.title = '';
  } else if (isDone) {
    btnEl.disabled = false;
    btnEl.classList.remove('is-progress');
    btnEl.classList.add('is-done');
    const hovered = typeof btnEl.matches === 'function' && btnEl.matches(':hover');
    btnEl.textContent = hovered ? redownloadLabel : doneLabel;
    btnEl.title = t('uiBtnDoneTitle', 'Vídeo completo já baixado — clique para baixar de novo (botão direito para desmarcar)');
  } else {
    btnEl.disabled = false;
    btnEl.classList.remove('is-done', 'is-progress');
    btnEl.textContent = defaultLabel;
    btnEl.title = '';
  }
}

function isClipBgJob(job) {
  return Boolean(job && ['youtube-clip', 'hls-clip', 'mp4-clip'].includes(job.jobType));
}

function getRunningBgJobsForItem(itemId) {
  if (!itemId) return [];
  const pool = state.allRunningBgJobs.length > 0 ? state.allRunningBgJobs : state.bgJobs;
  const seen = new Set();
  const out = [];
  for (const j of pool) {
    if (!j || j.status !== 'running' || j.itemId !== itemId) continue;
    const key = j.jobId || `${j.jobType}:${j.itemId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(j);
  }
  return out;
}

function getRunningFullBgJobForItem(itemId) {
  return getRunningBgJobsForItem(itemId).find((j) => !isClipBgJob(j)) || null;
}

function formatBgJobButtonLabel(job) {
  const pct = Number(job?.progress?.percent) || 0;
  if (job?.jobType === 'mp4-audio') {
    return pct > 0
      ? t('uiExtractingAudioPct', 'Extraindo $1%...', [String(pct)])
      : t('uiExtractingAudio', 'Extraindo áudio...');
  }
  return pct > 0
    ? t('uiDownloadingPct', 'Baixando $1%...', [String(pct)])
    : t('uiDownloading', 'Baixando...');
}

function formatBgJobBannerLabel(job) {
  const pct = Number(job?.progress?.percent) || 0;
  if (isClipBgJob(job)) {
    return pct > 0
      ? t('uiBgTrimmingPct', 'Recortando trecho ($1%)...', [String(pct)])
      : t('uiBgTrimming', 'Recortando trecho...');
  }
  if (job?.jobType === 'mp4-audio') {
    return pct > 0
      ? t('uiBgExtractingPct', 'Extraindo áudio ($1%)...', [String(pct)])
      : t('uiBgExtracting', 'Extraindo áudio...');
  }
  return pct > 0
    ? t('uiBgDownloadingPct', 'Baixando vídeo em segundo plano ($1%)...', [String(pct)])
    : t('uiBgDownloading', 'Baixando vídeo em segundo plano...');
}

function syncLightboxDownloadState(item = getCurrentLightboxItem()) {
  if (lightbox.hidden || !item) {
    if (lbProgressWrap) {
      lbProgressWrap.hidden = true;
      lbProgressWrap.dataset.jobId = '';
    }
    return;
  }

  if (state.lightboxSource === 'recordings') {
    if (lbProgressWrap) {
      lbProgressWrap.hidden = true;
      lbProgressWrap.dataset.jobId = '';
    }
    lbDownload.hidden = false;
    lbDownload.disabled = false;
    lbDownload.classList.remove('is-done', 'is-progress');
    lbDownload.textContent = t('uiRecSaveCopyShortcut', 'Salvar cópia (D)');
    lbDownload.title = '';
    return;
  }

  const itemJobs = getRunningBgJobsForItem(item.id);
  const fullJob = itemJobs.find((j) => !isClipBgJob(j)) || null;
  const activeBannerJob = fullJob || itemJobs[0] || null;

  if (lbProgressWrap) {
    if (activeBannerJob) {
      const pct = Math.max(0, Math.min(100, Number(activeBannerJob.progress?.percent) || 0));
      lbProgressWrap.hidden = false;
      lbProgressWrap.dataset.jobId = activeBannerJob.jobId || '';
      if (lbProgressText) lbProgressText.textContent = formatBgJobBannerLabel(activeBannerJob);
      if (lbProgressFill) lbProgressFill.style.width = `${pct}%`;
    } else {
      lbProgressWrap.hidden = true;
      lbProgressWrap.dataset.jobId = '';
    }
  }

  if (!lbDownload.hidden) {
    bindAndSyncDownloadButton(lbDownload, {
      item,
      isDone: isEffectiveItemDownloaded(item),
      isLightbox: true,
      activeJob: fullJob,
    });
  }
}

function isFilteredByMinSize(item) {
  if (state.showAuxiliary) return false;
  if (!item || item.kind !== 'image') return false;
  if (item.source === 'post-capture' || String(item.source || '').endsWith('-thumb')) return false;
  if (item.ext === 'svg' || item.ext === 'ico') return true;
  const minPx = Number(state.settings.minImageSize ?? 150);
  if (minPx <= 0) return false;
  const w = Number(item.width) || 0;
  const h = Number(item.height) || 0;
  if (w === 0 && h === 0) return false;
  const minSideFloor = Math.min(64, Math.floor(minPx * 0.45));
  return Math.max(w, h) < minPx || (w > 0 && h > 0 && Math.min(w, h) < minSideFloor);
}

function getFilteredItems(ignoreCategoryTab = false) {
  const q = state.search.trim().toLowerCase();
  const list = state.items.filter((item) => {
    if (!state.showAuxiliary && item.isAuxiliary) return false;
    if (isFilteredByMinSize(item)) return false;
    if (state.hideDownloaded && isItemDownloaded(item)) return false;
    if (!ignoreCategoryTab && state.activeTab !== 'all' && item.kind !== state.activeTab) return false;
    if (q) {
      const hay = `${item.author || ''} ${item.authorName || ''} ${item.caption || ''} ${item.filename || ''} ${item.site || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (state.sort === 'resolution') {
    list.sort((a, b) => (b.width * b.height) - (a.width * a.height) || (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
  } else if (state.sort === 'duration') {
    list.sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0) || (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
  } else {
    list.sort(
      (a, b) =>
        ((b.isPrimaryVideo ? 1 : 0) - (a.isPrimaryVideo ? 1 : 0)) ||
        ((a.orderIndex ?? 0) - (b.orderIndex ?? 0))
    );
  }

  return list;
}

function getFilteredFavorites() {
  const q = state.favSearch.trim().toLowerCase();
  return state.favorites.filter((fav) => {
    if (state.favSiteFilter !== 'all' && fav.siteKey !== state.favSiteFilter) return false;
    if (state.favKindFilter !== 'all' && fav.kind !== state.favKindFilter) return false;
    if (state.favCollection && fav.collection !== state.favCollection) return false;
    if (state.favStatusFilter === 'downloaded' && !isItemDownloaded(fav)) return false;
    if (state.favStatusFilter === 'link-only' && isItemDownloaded(fav)) return false;
    if (state.favTagFilter && !(fav.tags || []).includes(state.favTagFilter)) return false;
    if (q) {
      const hay = `${fav.title || ''} ${fav.author || ''} ${fav.siteName || ''} ${fav.siteDomain || ''} ${(fav.tags || []).join(' ')} ${fav.note || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function isBatchDownloadableItem(it) {
  if (!it) return false;
  if (isLiveStreamItem(it)) return false;
  if (it.needsResolve && !it.hlsUrl) return false;
  if (isMseOnlyItem(it)) return false;
  return true;
}

function updateCounts() {
  const base = state.items.filter(
    (it) => (state.showAuxiliary || !it.isAuxiliary) && !isFilteredByMinSize(it) && (!state.hideDownloaded || !isItemDownloaded(it))
  );
  let videos = 0;
  let audios = 0;
  let gifs = 0;
  let images = 0;
  for (const it of base) {
    if (it.kind === 'video') videos++;
    else if (it.kind === 'audio') audios++;
    else if (it.kind === 'gif') gifs++;
    else images++;
  }
  countAllEl.textContent = String(base.length);
  countVideoEl.textContent = String(videos);
  if (countAudioEl) countAudioEl.textContent = String(audios);
  countGifEl.textContent = String(gifs);
  countImageEl.textContent = String(images);
  viewCountGallery.textContent = String(
    state.items.filter((it) => !it.isAuxiliary && !isFilteredByMinSize(it)).length
  );
  if (viewCountRecordings) viewCountRecordings.textContent = String(state.recordings.length);
  viewCountFavorites.textContent = String(state.favorites.length);

  const visible = getFilteredItems(false);
  const batchDownloadable = visible.filter(isBatchDownloadableItem);
  btnDownloadAll.textContent = t('uiDownloadAllCount', 'Baixar todos ($1)', [String(batchDownloadable.length)]);
  btnDownloadAll.disabled = batchDownloadable.length === 0;

  const hasDownloadedInGallery = state.items.some((it) => (state.showAuxiliary || !it.isAuxiliary) && isItemDownloaded(it));
  const hasCapturesInGallery = state.items.some((it) => it.source === 'post-capture');
  btnClearDownloaded.hidden = !hasDownloadedInGallery;
  btnClearCaptures.hidden = !hasCapturesInGallery;
  updateClearDlHistoryBtn();
}

function getActiveSelectedItems() {
  return getFilteredItems(true).filter((it) => state.selectedIds.has(it.id));
}

function updateBatchBar() {
  const showBar = state.selectMode || state.selectedIds.size > 0;
  batchBar.hidden = !showBar;
  document.body.classList.toggle('select-mode-on', showBar);
  const selected = getActiveSelectedItems();
  const count = selected.length;
  const downloadableCount = selected.filter(isBatchDownloadableItem).length;
  selectionSummaryEl.textContent =
    count === 1
      ? t('uiSelectedCountOne', '1 item selecionado')
      : t('uiSelectedCountMany', '$1 itens selecionados', [String(count)]);
  btnDownloadSelected.textContent = t('uiDownloadSelectedCount', 'Baixar selecionados ($1)', [String(downloadableCount)]);
  btnDownloadSelected.disabled = downloadableCount === 0;
  btnDeleteSelected.textContent = t('uiRemoveSelectedCount', 'Remover selecionados ($1)', [String(count)]);
  btnDeleteSelected.disabled = count === 0;
  btnFavSelected.disabled = count === 0;
}

function renderDirStatus() {
  const segs = [];
  if (state.settings.baseSubfolder.trim()) segs.push(state.settings.baseSubfolder.trim());
  if (state.settings.organizeBySite) segs.push('<site>');
  if (state.settings.organizeByAuthor) segs.push('<autor>');
  const relPath = segs.length ? `${segs.join('/')}/` : '';

  if (!B.supportsDirectoryPicker()) {
    btnPickDir.hidden = true;
    btnResetDir.hidden = true;
    dirStatusEl.textContent = t(
      'uiDirStatusNoPicker',
      'Pasta $1: Downloads/$2 (personalize a subpasta abaixo ou ative "Perguntar onde salvar")',
      [B.getBrowserLabel(), relPath]
    );
    return;
  }

  btnPickDir.hidden = false;
  if (state.customDirHandle) {
    dirStatusEl.textContent = t('uiDirStatusCustom', 'Pasta no PC: $1/$2', [
      state.customDirHandle.name,
      state.settings.organizeBySite ? '<site>/' : '',
    ]);
    btnResetDir.hidden = false;
  } else {
    dirStatusEl.textContent = t('uiDirStatusDefaultBrowser', 'Padrão $1: Downloads/$2', [
      B.getBrowserLabel(),
      relPath,
    ]);
    btnResetDir.hidden = true;
  }
}


// --- Clip Recorder (delegated to ui/clip-recorder.js) ---
let _clipRecorderCtrl = null;
function get__clipRecorderCtrl() {
  if (!_clipRecorderCtrl) {
    _clipRecorderCtrl = createClipRecorderController({
        Sites,
        U,
        canRecordClipOrStream,
        countSavedClipsForItem,
        dataUrlToBlob,
        decryptSunoItem,
        exportBlobViaBackground,
        ext,
        getCachedTabBlobAudio,
        getCurrentLightboxItem,
        getSelectedAudioTrackIdForItem,
        getSelectedUrlForItem,
        getSelectedVariantForItem,
        isMseOnlyItem,
        isSingleVideoPage,
        isYouTubeVodItem,
        lbLiveBadge,
        lbRecord,
        lightbox,
        liveRecordBar,
        loadRecordings,
        mediaGrid,
        mode,
        openSavedRecordingById,
        recActiveBanner,
        renderActiveRecordingBannerInRecordings,
        renderGallery,
        renderRecordings,
        resolveRecordingPlaybackBlob,
        resolveYouTubeVodForItem,
        sendTabFetchFromGallery,
        showToast,
        state,
        syncRecordingHeaderIndicator,
        tryWriteToCustomFolder,
    });
  }
  return _clipRecorderCtrl;
}
function isRecordingActive(...args) { return get__clipRecorderCtrl().isRecordingActive(...args); }
function isLiveStreamItem(...args) { return get__clipRecorderCtrl().isLiveStreamItem(...args); }
function getPrimaryRecordableItem(...args) { return get__clipRecorderCtrl().getPrimaryRecordableItem(...args); }
function getRecordingElapsedSec(...args) { return get__clipRecorderCtrl().getRecordingElapsedSec(...args); }
function formatRecordingStats(...args) { return get__clipRecorderCtrl().formatRecordingStats(...args); }
function updateRecordingDomOnly(...args) { return get__clipRecorderCtrl().updateRecordingDomOnly(...args); }
function syncRecordingTicker(...args) { return get__clipRecorderCtrl().syncRecordingTicker(...args); }
function renderLiveRecordBar(...args) { return get__clipRecorderCtrl().renderLiveRecordBar(...args); }
function isRecordingMatchingItem(...args) { return get__clipRecorderCtrl().isRecordingMatchingItem(...args); }
function syncLightboxRecordButton(...args) { return get__clipRecorderCtrl().syncLightboxRecordButton(...args); }
function saveYouTubeVodClip(...args) { return get__clipRecorderCtrl().saveYouTubeVodClip(...args); }
function isActiveSourceTabVideoItem(...args) { return get__clipRecorderCtrl().isActiveSourceTabVideoItem(...args); }
function startSynchronizedTabClipRecording(...args) { return get__clipRecorderCtrl().startSynchronizedTabClipRecording(...args); }
function saveVodVideoClip(...args) { return get__clipRecorderCtrl().saveVodVideoClip(...args); }
function cutAndDownloadAudioClip(...args) { return get__clipRecorderCtrl().cutAndDownloadAudioClip(...args); }
function getPlaybackTimeForYouTubeClip(...args) { return get__clipRecorderCtrl().getPlaybackTimeForYouTubeClip(...args); }
function startRecordingStream(...args) { return get__clipRecorderCtrl().startRecordingStream(...args); }
function stopRecordingStream(...args) { return get__clipRecorderCtrl().stopRecordingStream(...args); }
function loadActiveRecording(...args) { return get__clipRecorderCtrl().loadActiveRecording(...args); }

// --- Media Cards & Gallery (delegated to ui/media-cards.js) ---
let _mediaCardsCtrl = null;
function get__mediaCardsCtrl() {
  if (!_mediaCardsCtrl) {
    _mediaCardsCtrl = createMediaCardsController({
        U,
        bindAndSyncDownloadButton,
        btnCaptureXTop,
        confirmAndRemoveItems,
        contextBanner,
        countSavedClipsForItem,
        downloadSingleItem,
        emptyDesc,
        emptyState,
        emptyTitle,
        ext,
        formatRecordingStats,
        getEffectiveVariantsForItem,
        getFilteredItems,
        getKindLabel,
        getRecordingElapsedSec,
        getRunningFullBgJobForItem,
        getSelectedAudioTrackIdForItem,
        getSelectedVariantForItem,
        getVariantKey,
        isEffectiveItemDownloaded,
        isFilteredByMinSize,
        isItemDownloaded,
        isLiveStreamItem,
        isMseOnlyItem,
        isRecordableStreamItem,
        isRecordingActive,
        isRecordingMatchingItem,
        loadMedia,
        mediaGrid,
        openLightbox,
        renderLiveRecordBar,
        selectAudioTrackForItem,
        showToast,
        startRecordingStream,
        state,
        stopRecordingStream,
        syncLightboxDownloadState,
        toggleFavoriteFromItem,
        toggleSelection,
        updateBatchBar,
        updateCounts,
    });
  }
  return _mediaCardsCtrl;
}
function renderContextBanner(...args) { return get__mediaCardsCtrl().renderContextBanner(...args); }
function buildFallbackNode(...args) { return get__mediaCardsCtrl().buildFallbackNode(...args); }
function clearImageFallbackCache(...args) { return get__mediaCardsCtrl().clearImageFallbackCache(...args); }
function setImageFallbackCacheEntry(...args) { return get__mediaCardsCtrl().setImageFallbackCacheEntry(...args); }
function attachImageWithFallback(...args) { return get__mediaCardsCtrl().attachImageWithFallback(...args); }
function createMediaCard(...args) { return get__mediaCardsCtrl().createMediaCard(...args); }
function releaseGridVideos(...args) { return get__mediaCardsCtrl().releaseGridVideos(...args); }
function renderGallery(...args) { return get__mediaCardsCtrl().renderGallery(...args); }
function isSafePreviewSrc(src) { return isSafePreviewSrcPure(src, U, ext); }

// --- Favorites Rendering (delegated to ui/favorites-view.js) ---

let _favoritesViewCtrl = null;
function getFavoritesViewCtrl() {
  if (!_favoritesViewCtrl) {
    _favoritesViewCtrl = createFavoritesViewController({
      state,
      U,
      ext,
      dom: {
        favSiteBar,
        favCountAllEl,
        favCountVideoEl,
        favCountAudioEl,
        favCountGifEl,
        favCountImageEl,
        favCountCaptureEl,
        favCollectionSelect,
        favTagsBar,
        viewCountFavorites,
        favGrid,
        favEmptyState,
      },
      getFilteredFavorites,
      getKindLabel,
      isItemDownloaded,
      isEffectiveItemDownloaded,
      getRunningFullBgJobForItem,
      formatBgJobButtonLabel,
      bindAndSyncDownloadButton,
      getEffectiveVariantsForItem,
      getSelectedVariantForItem,
      getVariantKey,
      syncLightboxDownloadState,
      createSiteIconImg,
      attachImageWithFallback,
      buildFallbackNode,
      buildPlayIcon,
      openLightbox,
      openFavoriteModal,
      openConfirmModal,
      downloadSingleItem,
      loadFavoritesAndDownloads,
      renderGallery,
      showToast,
    });
  }
  return _favoritesViewCtrl;
}

function renderFavorites() {
  return getFavoritesViewCtrl().renderFavorites();
}

// --- Favorite Creation & Editing ---

async function buildFavoriteRecordFromGalleryItem(item) {
  const isDetachedFav = Boolean(item?.isFavorite);
  const priorFav = state.favoritesById.get(item.id) || state.recentlyRemovedFavoritesById.get(item.id) || (isDetachedFav ? item : null);
  const siteInfo = Sites.resolveSiteInfo(item.postUrl || item.pageUrl || item.site || (isDetachedFav ? '' : state.pageUrl) || item.url);
  const pageSiteInfo = !isDetachedFav && state.pageUrl ? Sites.resolveSiteInfo(state.pageUrl) : null;
  const sameDomain = Boolean(
    !isDetachedFav &&
    state.pageFaviconUrl &&
    pageSiteInfo &&
    pageSiteInfo.siteDomain &&
    pageSiteInfo.siteDomain === siteInfo.siteDomain
  );
  const fallbackFaviconUrl = sameDomain
    ? state.pageFaviconUrl
    : (priorFav?.fallbackFaviconUrl || siteInfo.fallbackFaviconUrl);
  const previewSrc = item.previewUrl || item.posterUrl || (item.kind === 'image' ? item.url : '') || priorFav?.previewUrl || '';
  let thumbDataUrl = previewSrc && previewSrc.startsWith('data:image/')
    ? previewSrc
    : await generateOfflineThumbnail(previewSrc, 480);
  if (!thumbDataUrl && priorFav?.thumbDataUrl) {
    thumbDataUrl = priorFav.thumbDataUrl;
  }

  const dlRecord = state.downloadedMap.get(item.id);
  const rawSavedAt = Number(priorFav?.savedAt);
  return {
    id: item.id,
    kind: item.source === 'post-capture' ? 'post-capture' : item.kind,
    engine: item.engine || priorFav?.engine || '',
    ...siteInfo,
    fallbackFaviconUrl,
    pageUrl: item.postUrl || item.pageUrl || (isDetachedFav ? '' : state.pageUrl) || item.url,
    mediaUrl: getSelectedUrlForItem(item) || priorFav?.mediaUrl || '',
    previewUrl: previewSrc,
    thumbDataUrl,
    title: priorFav?.title || item.caption || item.title || item.filename || (isDetachedFav ? '' : state.pageTitle) || siteInfo.siteName,
    author: item.author || priorFav?.author || '',
    authorName: item.authorName || priorFav?.authorName || '',
    authorUrl: item.author
      ? (() => {
          const cleanHandle = String(item.author || '').trim().replace(/^@+/, '');
          if (!cleanHandle) return '';
          if (siteInfo.siteKey === 'x') return `https://x.com/${encodeURIComponent(cleanHandle)}`;
          if (siteInfo.siteKey === 'instagram') return `https://www.instagram.com/${encodeURIComponent(cleanHandle)}/`;
          return '';
        })()
      : (priorFav?.authorUrl || ''),
    postId: item.postId || priorFav?.postId || '',
    width: item.width || priorFav?.width || 0,
    height: item.height || priorFav?.height || 0,
    durationMs: item.durationMs || priorFav?.durationMs || 0,
    ext: item.ext || priorFav?.ext || '',
    filename: item.filename || priorFav?.filename || '',
    sunoClipId: getSunoClipId(item) || priorFav?.sunoClipId || '',
    sunoEncrypted: Boolean(item.sunoEncrypted || priorFav?.sunoEncrypted),
    tags: Array.isArray(priorFav?.tags) ? [...priorFav.tags] : [],
    collection: priorFav?.collection || t('uiDefaultCollection', 'Geral'),
    note: priorFav?.note || '',
    downloaded: Boolean(dlRecord || priorFav?.downloaded),
    downloadId: dlRecord?.downloadId ?? priorFav?.downloadId ?? null,
    localPath: dlRecord?.localPath || priorFav?.localPath || '',
    ...(Number.isFinite(rawSavedAt) && rawSavedAt > 0 ? { savedAt: rawSavedAt } : {}),
  };
}

function rememberRecentlyRemovedFavorite(fav) {
  if (!fav?.id) return;
  if (state.recentlyRemovedFavoritesById.has(fav.id)) {
    state.recentlyRemovedFavoritesById.delete(fav.id);
  }
  state.recentlyRemovedFavoritesById.set(fav.id, { ...fav });
  while (state.recentlyRemovedFavoritesById.size > 20) {
    const oldest = state.recentlyRemovedFavoritesById.keys().next().value;
    if (oldest === undefined) break;
    state.recentlyRemovedFavoritesById.delete(oldest);
  }
}

async function toggleFavoriteFromItem(item, openEditorOnNew = false) {
  if (state.favoritesById.has(item.id)) {
    rememberRecentlyRemovedFavorite(state.favoritesById.get(item.id));
    await deleteFavorite(item.id);
    notifyFavoritesChanged();
    await loadFavoritesAndDownloads();
    renderGallery();
    renderFavorites();
    showToast(t('uiFavRemovedToast', 'Removido dos Favoritos.'));
    return;
  }

  const record = await buildFavoriteRecordFromGalleryItem(item);
  const saved = await putFavorite(record);
  state.recentlyRemovedFavoritesById.delete(item.id);
  notifyFavoritesChanged();

  const autoMode = state.settings.favoriteAutoDownload || 'demand';
  const shouldAutoDl =
    autoMode === 'always' ||
    (autoMode === 'images-gifs' && saved.kind !== 'video');

  if (shouldAutoDl && saved.mediaUrl) {
    downloadSingleItem({ ...item, id: saved.id, url: saved.mediaUrl }, null).catch(() => {});
  }

  await loadFavoritesAndDownloads();
  renderGallery();
  renderFavorites();
  showToast(t('uiFavSavedToast', 'Salvo nos Favoritos ★'), 'success');
  if (openEditorOnNew) openFavoriteModal(saved.id);
}

async function favoriteCurrentPage() {
  if (!state.pageUrl) return;
  const siteInfo = Sites.resolveSiteInfo(state.pageUrl);
  const primaryCandidate = state.items.find((i) => !i.isAuxiliary && (i.previewUrl || i.posterUrl || i.url));
  const previewSrc = primaryCandidate ? (primaryCandidate.previewUrl || primaryCandidate.posterUrl || primaryCandidate.url) : '';
  const pageId = `page:${U.normalizeUrlKey(state.pageUrl)}`;
  const existing = state.favoritesById.get(pageId) || null;
  let thumbDataUrl = previewSrc ? await generateOfflineThumbnail(previewSrc, 480) : '';
  if (!thumbDataUrl && existing?.thumbDataUrl) {
    thumbDataUrl = existing.thumbDataUrl;
  }

  const dlRecord = state.downloadedMap.get(pageId);
  const saved = await putFavorite({
    id: pageId,
    kind: primaryCandidate?.kind || existing?.kind || 'video',
    engine: primaryCandidate?.engine || existing?.engine || '',
    ...siteInfo,
    fallbackFaviconUrl: state.pageFaviconUrl || existing?.fallbackFaviconUrl || siteInfo.fallbackFaviconUrl,
    pageUrl: state.pageUrl,
    mediaUrl: primaryCandidate ? getSelectedUrlForItem(primaryCandidate) : (existing?.mediaUrl || ''),
    previewUrl: previewSrc || existing?.previewUrl || '',
    thumbDataUrl,
    title: existing?.title || state.pageTitle || siteInfo.siteName,
    author: primaryCandidate?.author || existing?.author || '',
    postId: primaryCandidate?.postId || existing?.postId || '',
    width: primaryCandidate?.width || existing?.width || 0,
    height: primaryCandidate?.height || existing?.height || 0,
    durationMs: primaryCandidate?.durationMs || existing?.durationMs || 0,
    ext: primaryCandidate?.ext || existing?.ext || '',
    filename: primaryCandidate?.filename || existing?.filename || '',
    sunoClipId: getSunoClipId(primaryCandidate) || existing?.sunoClipId || '',
    sunoEncrypted: Boolean(primaryCandidate?.sunoEncrypted || existing?.sunoEncrypted),
    tags: Array.isArray(existing?.tags) && existing.tags.length > 0 ? existing.tags : [siteInfo.siteKey],
    collection: existing?.collection || t('uiDefaultCollection', 'Geral'),
    note: existing?.note || '',
    downloaded: Boolean(dlRecord || existing?.downloaded),
    downloadId: dlRecord?.downloadId ?? existing?.downloadId ?? null,
    localPath: dlRecord?.localPath || existing?.localPath || '',
    ...(existing?.savedAt ? { savedAt: existing.savedAt } : {}),
  });
  notifyFavoritesChanged();

  await loadFavoritesAndDownloads();
  renderFavorites();
  showToast(t('uiPageFavSavedToast', 'Página salva nos Favoritos ★'), 'success');
  openFavoriteModal(saved.id);
}

function openFavoriteModal(favId) {
  const fav = state.favoritesById.get(favId);
  if (!fav) return;
  state.editingFavId = favId;
  favEditTitle.value = fav.title || '';
  favEditCollection.value = fav.collection || 'Geral';
  favEditTags.value = (fav.tags || []).join(', ');
  favEditNote.value = fav.note || '';

  const collections = new Set(['Geral', 'Tech', 'Referências', 'Privado']);
  const tags = new Set();
  for (const f of state.favorites) {
    if (f.collection) collections.add(f.collection);
    for (const t of f.tags || []) tags.add(t);
  }

  favCollectionsDatalist.replaceChildren();
  for (const col of collections) {
    const opt = document.createElement('option');
    opt.value = col;
    favCollectionsDatalist.appendChild(opt);
  }

  favTagSuggestions.replaceChildren();
  for (const t of [...tags].slice(0, 15)) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-pill';
    chip.textContent = `+ #${t}`;
    chip.addEventListener('click', () => {
      const current = favEditTags.value.split(',').map((s) => s.trim()).filter(Boolean);
      if (!current.includes(t)) {
        current.push(t);
        favEditTags.value = current.join(', ');
      }
    });
    favTagSuggestions.appendChild(chip);
  }

  state.lastFocusedBeforeFavModal = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  favModal.hidden = false;
  requestAnimationFrame(() => favEditTitle?.focus?.());
}

function closeFavoriteModal() {
  favModal.hidden = true;
  state.editingFavId = null;
  const prevFocus = state.lastFocusedBeforeFavModal;
  state.lastFocusedBeforeFavModal = null;
  if (prevFocus && prevFocus.isConnected) {
    try { prevFocus.focus(); } catch { /* ignore */ }
  }
}


// --- Downloads (delegated to ui/downloads-controller.js) ---
let _downloadsCtrl = null;
function get__downloadsCtrl() {
  if (!_downloadsCtrl) {
    _downloadsCtrl = createDownloadsController({
        U,
        bindAndSyncDownloadButton,
        dataUrlToBlob,
        decryptSunoItem,
        exportBlobViaBackground,
        ext,
        getCachedTabBlobAudio,
        getDownloadSelectionMeta,
        getFilteredItems,
        getRunningFullBgJobForItem,
        getSelectedAudioTrackIdForItem,
        getSelectedUrlForItem,
        getSelectedVariantForItem,
        isActiveSourceTabVideoItem,
        isBatchDownloadableItem,
        isEffectiveItemDownloaded,
        isMseOnlyItem,
        isYouTubeVodItem,
        lbDownload,
        loadFavoritesAndDownloads,
        mode,
        progressFill,
        progressText,
        progressWrap,
        renderFavorites,
        renderGallery,
        resolveYouTubeVodForItem,
        settingsPopover,
        showToast,
        state,
        syncLightboxDownloadState,
        updateClearDlHistoryBtn,
    });
  }
  return _downloadsCtrl;
}
function toggleSelection(...args) { return get__downloadsCtrl().toggleSelection(...args); }
function tryWriteToCustomFolder(...args) { return get__downloadsCtrl().tryWriteToCustomFolder(...args); }
function downloadSingleItem(...args) { return get__downloadsCtrl().downloadSingleItem(...args); }
function runBatchDownload(...args) { return get__downloadsCtrl().runBatchDownload(...args); }

// --- Recordings Library (delegated to ui/recordings-view.js) ---

let _recordingsViewCtrl = null;
function getRecordingsViewCtrl() {
  if (!_recordingsViewCtrl) {
    _recordingsViewCtrl = createRecordingsViewController({
      state,
      U,
      ext,
      dom: {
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
      },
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
    });
  }
  return _recordingsViewCtrl;
}

function syncRecordingHeaderIndicator() {
  return getRecordingsViewCtrl().syncRecordingHeaderIndicator();
}
function renderActiveRecordingBannerInRecordings() {
  return getRecordingsViewCtrl().renderActiveRecordingBannerInRecordings();
}
function getFilteredRecordings() {
  return getRecordingsViewCtrl().getFilteredRecordings();
}
function loadRecordings() {
  return getRecordingsViewCtrl().loadRecordings();
}
function needsDirectDiskPermission(rec) {
  return getRecordingsViewCtrl().needsDirectDiskPermission(rec);
}
function resolveRecordingPlaybackBlob(rec, opts) {
  return getRecordingsViewCtrl().resolveRecordingPlaybackBlob(rec, opts);
}
function exportSavedRecording(rec, btnEl) {
  return getRecordingsViewCtrl().exportSavedRecording(rec, btnEl);
}
function confirmDeleteRecording(rec) {
  return getRecordingsViewCtrl().confirmDeleteRecording(rec);
}
function confirmClearAllRecordings() {
  return getRecordingsViewCtrl().confirmClearAllRecordings();
}
function openSavedRecordingById(recordingId, fallbackFilename) {
  return getRecordingsViewCtrl().openSavedRecordingById(recordingId, fallbackFilename);
}
function renderRecordings() {
  return getRecordingsViewCtrl().renderRecordings();
}


// --- Video Player (delegated to ui/video-player.js) ---
function mountCustomVideoPlayer(item, opts) {
  return mountVideoPlayerModule(item, opts, {
    U, cleanupLightboxMedia, ext, getSelectedAudioTrackIdForItem, isLiveStreamItem, isRecordingMatchingItem, isSafePreviewSrc, isTrimmableVideoItem, isYouTubeVodItem, lbAudioTrack, lbMediaHost, lightbox, reconnectLiveLightbox, renderLightboxMedia, renderPosterWithOverlay, resolveYouTubeVodForItem, saveVodVideoClip, selectAudioTrackForItem, showToast, startRecordingStream, state, stopRecordingStream, updateLightboxSpecs,
  });
}

function mountCustomAudioPlayer(item, audioSrc) {
  return mountAudioPlayerModule(item, audioSrc, {
    state,
    U,
    ext,
    lbMediaHost,
    attachImageWithFallback,
    buildFallbackNode,
    showToast,
    onCutAudioClip: cutAndDownloadAudioClip,
  });
}


// --- Lightbox (delegated to ui/lightbox-view.js) ---
let _lightboxCtrl = null;
function get__lightboxCtrl() {
  if (!_lightboxCtrl) {
    _lightboxCtrl = createLightboxController({
        U,
        applyPayload,
        attachImageWithFallback,
        btnRescan,
        btnSettings,
        buildFallbackNode,
        dataUrlToBlob,
        decryptSunoItem,
        ext,
        favGrid,
        getFilteredFavorites,
        getFilteredItems,
        getFilteredRecordings,
        getKindLabel,
        getCachedTabBlobAudio,
        getSelectedUrlForItem,
        getSunoClipId,
        isActiveSourceTabVideoItem,
        isLiveStreamItem,
        isMseOnlyItem,
        isRecordingMatchingItem,
        isSafePreviewSrc,
        isYouTubeVodItem,
        lbAudioTrack,
        lbCapturePost,
        lbClose,
        lbCopyUrl,
        lbDelete,
        lbDownload,
        lbFav,
        lbKind,
        lbMediaHost,
        lbNext,
        lbPostLink,
        lbPrev,
        lbQuality,
        lbSpecs,
        lbTitle,
        lightbox,
        mediaGrid,
        mode,
        mountCustomAudioPlayer,
        mountCustomVideoPlayer,
        needsDirectDiskPermission,
        populateLightboxAudioSelect,
        populateLightboxQualitySelect,
        recGrid,
        resolveRecordingPlaybackBlob,
        resolveTabBlobAudio,
        resolveYouTubeVodForItem,
        settingsPopover,
        showToast,
        startRecordingStream,
        startSynchronizedTabClipRecording,
        state,
        stopRecordingStream,
        sunoDecryptCache,
        syncLightboxDownloadState,
        syncLightboxRecordButton,
        viewTabFavorites,
        viewTabRecordings,
    });
  }
  return _lightboxCtrl;
}
function cleanupLightboxMedia(...args) { return get__lightboxCtrl().cleanupLightboxMedia(...args); }
function updateLightboxSpecs(...args) { return get__lightboxCtrl().updateLightboxSpecs(...args); }
function buildPosterTabTrimDeck(...args) { return get__lightboxCtrl().buildPosterTabTrimDeck(...args); }
function renderPosterWithOverlay(...args) { return get__lightboxCtrl().renderPosterWithOverlay(...args); }
function reconnectLiveLightbox(...args) { return get__lightboxCtrl().reconnectLiveLightbox(...args); }
function renderLightboxMedia(...args) { return get__lightboxCtrl().renderLightboxMedia(...args); }
function getLightboxList(...args) { return get__lightboxCtrl().getLightboxList(...args); }
function openLightbox(...args) { return get__lightboxCtrl().openLightbox(...args); }
function closeLightbox(...args) { return get__lightboxCtrl().closeLightbox(...args); }
function getCurrentLightboxItem(...args) { return get__lightboxCtrl().getCurrentLightboxItem(...args); }

// --- Data & View Sync ---

function syncTablistRoving(tabs, activeBtn) {
  if (!Array.isArray(tabs) || tabs.length === 0) return;
  for (const tab of tabs) {
    if (!tab) continue;
    const isActive = tab === activeBtn;
    tab.classList.toggle('is-active', isActive);
    tab.setAttribute('aria-selected', String(isActive));
    tab.setAttribute('tabindex', isActive ? '0' : '-1');
  }
}

function initTablistKeyboardNav() {
  for (const tablist of document.querySelectorAll('[role="tablist"]')) {
    tablist.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const tabs = Array.from(tablist.querySelectorAll('[role="tab"]:not([disabled]):not([hidden])'));
      if (tabs.length === 0) return;
      const curIdx = tabs.indexOf(e.target);
      if (curIdx === -1) return;
      e.preventDefault();
      let nextIdx = curIdx;
      if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabs.length - 1;
      const nextTab = tabs[nextIdx];
      if (!nextTab) return;
      syncTablistRoving(tabs, nextTab);
      nextTab.focus();
      nextTab.click();
    });
  }
}

function switchView(nextView) {
  state.view =
    nextView === 'favorites'
      ? 'favorites'
      : nextView === 'recordings'
        ? 'recordings'
        : 'gallery';
  const isGal = state.view === 'gallery';
  const isRec = state.view === 'recordings';
  const isFav = state.view === 'favorites';

  const activeViewTab = isFav ? viewTabFavorites : isRec ? (viewTabRecordings || viewTabGallery) : viewTabGallery;
  syncTablistRoving([viewTabGallery, viewTabRecordings, viewTabFavorites].filter(Boolean), activeViewTab);

  galleryViewEl.hidden = !isGal;
  if (recordingsViewEl) recordingsViewEl.hidden = !isRec;
  favoritesViewEl.hidden = !isFav;

  if (isFav) renderFavorites();
  else if (isRec) renderRecordings();
  else renderGallery();
}

let lastAppliedOrigin = '';
let loadMediaSeq = 0;

function applyPayload(payload) {
  if (!payload) return;
  if (payload.tabId) state.tabId = payload.tabId;
  const nextPageUrl = payload.pageUrl || '';
  const parsedNext = U.safeParseUrl(nextPageUrl);
  const nextOrigin = parsedNext ? parsedNext.origin : '';
  if (nextOrigin && lastAppliedOrigin && nextOrigin !== lastAppliedOrigin) {
    clearImageFallbackCache();
    clearSunoDecryptCache();
    clearTabBlobAudioCache();
  }
  if (nextOrigin) lastAppliedOrigin = nextOrigin;

  state.supported = payload.supported !== false;
  state.error = payload.error || '';
  state.sunoProtectedCount = Number(payload.sunoProtectedCount) || 0;
  state.pageUrl = nextPageUrl;
  state.pageTitle = payload.pageTitle || '';
  if (payload.pageFaviconUrl !== undefined) state.pageFaviconUrl = payload.pageFaviconUrl || '';
  state.site = payload.site || '';
  state.items = Array.isArray(payload.items)
    ? payload.items.map((it) => {
        if (!it || !isYouTubeVodItem(it)) return it;
        const cached = state.ytVodCacheById.get(it.id);
        return cached?.ok && cached.info ? applyYouTubeVodInfoToItem(it, cached.info) : it;
      })
    : [];

  if (state.selectedIds.size > 0) {
    const existingIds = new Set(state.items.map((it) => it?.id).filter(Boolean));
    for (const selId of [...state.selectedIds]) {
      if (!existingIds.has(selId)) state.selectedIds.delete(selId);
    }
  }

  sourceLabelEl.textContent = state.pageTitle || state.site || state.pageUrl || t('uiCurrentPageFallback', 'Página atual');
  sourceLabelEl.title = state.pageUrl;
  renderGallery();
  proactivelyResolvePrimaryYouTubeVod();
}

async function loadMedia(messageType = 'GET_TAB_MEDIA') {
  const seq = ++loadMediaSeq;
  const res = await ext.runtime.sendMessage({
    type: messageType,
    tabId: state.tabId,
  });
  if (seq !== loadMediaSeq) return;
  applyPayload(res);
}

const CLIP_OR_LIVE_DL_FILENAME_RE =
  /_(?:live|clip)_(?:\d{8}_\d{6}|\d{10,}|\d+h\d+m|\d+m\d+s|\d+s-\d+s)/i;

async function loadFavoritesAndDownloads() {
  const [favs, dlMap, recs] = await Promise.all([
    getAllFavorites(),
    getDownloadMap(),
    getAllRecordings().catch(() => []),
  ]);

  const recDownloadIds = new Set();
  const recFilenames = new Set();
  for (const r of recs || []) {
    if (r?.downloadId) recDownloadIds.add(Number(r.downloadId));
    if (r?.filename) recFilenames.add(String(r.filename));
  }

  const staleClipDownloadIds = [];
  for (const [id, entry] of dlMap.entries()) {
    const fn = String(entry?.filename || '');
    const dlId = entry?.downloadId ? Number(entry.downloadId) : 0;
    const isAudioExtractOnVideoEntry =
      String(id).includes(':video:') && /(?:\.m4a$|_audio\.webm$)/i.test(fn);
    const isClipOrLiveEntry =
      (dlId && recDownloadIds.has(dlId)) ||
      (fn && (recFilenames.has(fn) || CLIP_OR_LIVE_DL_FILENAME_RE.test(fn))) ||
      isAudioExtractOnVideoEntry;
    if (isClipOrLiveEntry) {
      dlMap.delete(id);
      staleClipDownloadIds.push(id);
    }
  }

  if (staleClipDownloadIds.length > 0) {
    deleteDownloadsByIds(staleClipDownloadIds).catch(() => {});
    const staleSet = new Set(staleClipDownloadIds);
    for (const f of favs) {
      if (f?.downloaded && staleSet.has(f.id)) {
        f.downloaded = false;
      }
    }
  }

  const enrichedFavs = favs.map((f) => ({
    ...f,
    isFavorite: true,
    url: f.mediaUrl || f.pageUrl || '',
    postUrl: f.pageUrl || '',
    caption: f.title || '',
    site: f.siteDomain || f.siteKey || '',
  }));
  state.favorites = enrichedFavs;
  state.favoritesById = new Map(enrichedFavs.map((f) => [f.id, f]));
  state.downloadedMap = dlMap;
  updateClearDlHistoryBtn();
}

async function loadSettings() {
  const stored = await ext.storage.local.get({
    baseSubfolder: 'iBaixador',
    organizeBySite: true,
    organizeByAuthor: false,
    saveAs: false,
    seekStepSec: 10,
    minImageSize: 150,
    favoriteAutoDownload: 'demand',
    xCaptureButtonEnabled: true,
    xCaptureAutoDownload: false,
    xCaptureWatermark: true,
  });
  state.settings = stored;
  optBaseSubfolder.value = stored.baseSubfolder ?? 'iBaixador';
  optOrganizeSite.checked = stored.organizeBySite !== false;
  optOrganizeAuthor.checked = Boolean(stored.organizeByAuthor);
  optSaveAs.checked = Boolean(stored.saveAs);
  if (optMinImageSize) optMinImageSize.value = String(stored.minImageSize ?? 150);
  optFavAutoDl.value = stored.favoriteAutoDownload || 'demand';
  optXCaptureBtn.checked = stored.xCaptureButtonEnabled !== false;
  optXCaptureAutoDl.checked = Boolean(stored.xCaptureAutoDownload);
  if (optXCaptureWatermark) optXCaptureWatermark.checked = stored.xCaptureWatermark !== false;

  state.customDirHandle = await getSavedDirHandle().catch(() => null);
  renderDirStatus();
}

async function removeGalleryItems(ids, alsoClearHistory = false) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const res = await ext.runtime.sendMessage({
    type: 'REMOVE_TAB_ITEMS',
    tabId: state.tabId,
    ids,
  });
  for (const id of ids) state.selectedIds.delete(id);
  if (alsoClearHistory) {
    await deleteDownloadsByIds(ids).catch(() => {});
    notifyFavoritesChanged();
    await loadFavoritesAndDownloads();
  }
  if (res && Array.isArray(res.items)) {
    applyPayload({ ...res, supported: true });
  } else {
    state.items = state.items.filter((it) => !ids.includes(it.id));
    renderGallery();
  }
  showToast(
    ids.length === 1
      ? t('uiRemovedGalleryOne', 'Item removido da galeria.')
      : t('uiRemovedGalleryMany', '$1 itens removidos da galeria.', [String(ids.length)]),
    'success'
  );
}

function openConfirmModal({
  title,
  message,
  showClearHistory = false,
  defaultClearHistory = false,
  okText = t('uiConfirmRemoveBtn', 'Confirmar remoção'),
  onConfirm,
}) {
  confirmModalTitle.textContent = title || t('uiConfirmRemoveTitle', 'Confirmar remoção');
  confirmModalDesc.textContent = message || '';
  confirmClearDlWrap.hidden = !showClearHistory;
  confirmClearDl.checked = Boolean(showClearHistory && defaultClearHistory);
  confirmModalOk.textContent = okText;
  state.pendingConfirm = onConfirm;
  state.lastFocusedBeforeConfirmModal = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  confirmModal.hidden = false;
  requestAnimationFrame(() => confirmModalOk?.focus?.());
}

function closeConfirmModal() {
  confirmModal.hidden = true;
  state.pendingConfirm = null;
  const prevFocus = state.lastFocusedBeforeConfirmModal;
  state.lastFocusedBeforeConfirmModal = null;
  if (prevFocus && prevFocus.isConnected) {
    try { prevFocus.focus(); } catch { /* ignore */ }
  }
}

function confirmAndRemoveItems(items, title, { defaultClearHistory = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) return;
  const ids = items.map((it) => it.id);
  const anyDownloaded = items.some((it) => isItemDownloaded(it));
  const msg = items.length === 1
    ? t('uiRemoveGalleryMsgOne', 'Este item será removido da galeria atual (seus favoritos e arquivos já salvos no disco não são apagados).')
    : t('uiRemoveGalleryMsgMany', '$1 itens serão removidos da galeria atual (favoritos e arquivos no disco não são apagados).', [String(items.length)]);

  openConfirmModal({
    title: title || (items.length === 1
      ? t('uiRemoveGalleryTitleOne', 'Remover item da galeria?')
      : t('uiRemoveGalleryTitleMany', 'Remover $1 itens da galeria?', [String(items.length)])),
    message: msg,
    showClearHistory: anyDownloaded,
    defaultClearHistory,
    okText: items.length === 1
      ? t('uiRemoveGalleryOkOne', 'Remover item')
      : t('uiRemoveGalleryOkMany', 'Remover ($1)', [String(items.length)]),
    onConfirm: async (clearHistory) => {
      await removeGalleryItems(ids, clearHistory);
      if (!lightbox.hidden) closeLightbox();
    },
  });
}

async function triggerXPostCapture(postId = '') {
  if (!state.tabId) return;
  showToast(t('uiCaptureStartToast', 'Capturando post do X.com...'));
  try {
    const res = await ext.runtime.sendMessage({
      type: 'CAPTURE_X_POST_FROM_GALLERY',
      tabId: state.tabId,
      postId,
    });
    if (!res?.ok || !res.capture) {
      showToast(res?.error || t('uiCaptureFailToast', 'Não foi possível capturar o post.'), 'error');
      return;
    }
    const cap = res.capture;
    await loadMedia('GET_TAB_MEDIA');
    if (state.settings.xCaptureAutoDownload) {
      await downloadSingleItem({
        id: cap.id,
        kind: 'post-capture',
        url: cap.pngDataUrl,
        site: 'x.com',
        author: cap.author,
        postId: cap.postId,
        ext: 'png',
        filename: cap.filename,
      });
    }
    showToast(t('uiCaptureDoneToast', 'Captura do post concluída e adicionada à galeria!'), 'success');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
}

// --- Event Listeners ---

viewTabGallery.addEventListener('click', () => switchView('gallery'));
let viewRecSeq = 0;
viewTabRecordings?.addEventListener('click', () => {
  const seq = ++viewRecSeq;
  loadRecordings().then(() => {
    if (seq !== viewRecSeq) return;
    switchView('recordings');
  });
});
viewTabFavorites.addEventListener('click', () => {
  viewRecSeq++;
  switchView('favorites');
});

recTypeTabs.forEach((btn) => {
  btn.addEventListener('click', () => {
    syncTablistRoving(recTypeTabs, btn);
    state.recFilter = btn.dataset.recFilter || 'all';
    renderRecordings();
  });
});

recSearchInput?.addEventListener('input', () => {
  state.recSearch = recSearchInput.value;
  renderRecordings();
});

btnClearRecordings?.addEventListener('click', () => {
  confirmClearAllRecordings();
});

tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    syncTablistRoving(tabButtons, btn);
    state.activeTab = btn.dataset.tab || 'all';
    renderGallery();
  });
});

searchInput.addEventListener('input', () => {
  state.search = searchInput.value;
  renderGallery();
});

sortSelect.addEventListener('change', () => {
  state.sort = sortSelect.value;
  renderGallery();
});

optHideDownloaded.addEventListener('change', () => {
  state.hideDownloaded = optHideDownloaded.checked;
  renderGallery();
});

optAuxiliary.addEventListener('change', () => {
  state.showAuxiliary = optAuxiliary.checked;
  renderGallery();
});

optSelectMode.addEventListener('change', () => {
  state.selectMode = optSelectMode.checked;
  if (!state.selectMode) state.selectedIds.clear();
  renderGallery();
});

btnSelectTab.addEventListener('click', () => {
  for (const it of getFilteredItems(false)) state.selectedIds.add(it.id);
  renderGallery();
});

btnClearSelection.addEventListener('click', () => {
  state.selectedIds.clear();
  renderGallery();
});

let favBatchInFlight = false;
btnFavSelected.addEventListener('click', async () => {
  if (favBatchInFlight) return;
  favBatchInFlight = true;
  btnFavSelected.disabled = true;
  try {
    const selected = getActiveSelectedItems();
    for (const it of selected) {
      if (!state.favoritesById.has(it.id)) {
        const rec = await buildFavoriteRecordFromGalleryItem(it);
        await putFavorite(rec);
      }
    }
    if (selected.length > 0) notifyFavoritesChanged();
    await loadFavoritesAndDownloads();
    renderGallery();
    renderFavorites();
    showToast(t('uiFavBatchSavedToast', '$1 itens salvos nos Favoritos ★', [String(selected.length)]), 'success');
  } catch (err) {
    showToast(String(err?.message || err || t('uiFavSaveErr', 'Falha ao favoritar itens.')), 'error');
  } finally {
    favBatchInFlight = false;
    updateBatchBar();
  }
});

btnDeleteSelected.addEventListener('click', () => {
  const selected = getActiveSelectedItems();
  confirmAndRemoveItems(selected, t('uiRemoveSelectedTitle', 'Remover $1 selecionados?', [String(selected.length)]));
});

btnClearDownloaded.addEventListener('click', () => {
  const downloaded = state.items.filter((it) => (state.showAuxiliary || !it.isAuxiliary) && isItemDownloaded(it));
  confirmAndRemoveItems(
    downloaded,
    t('uiRemoveDownloadedTitle', 'Remover $1 itens já baixados?', [String(downloaded.length)]),
    { defaultClearHistory: true }
  );
});

btnClearDlHistory?.addEventListener('click', () => {
  settingsPopover.hidden = true;
  btnSettings.setAttribute('aria-expanded', 'false');
  openConfirmModal({
    title: t('uiClearDlMarksModalTitle', 'Zerar marcações "Baixado ✓"?'),
    message: t(
      'uiClearDlMarksModalMsg',
      'Todos os botões verdes "Baixado ✓" voltarão para "Baixar". Nenhum arquivo salvo no seu computador ou na aba Gravações será apagado.'
    ),
    showClearHistory: false,
    okText: t('uiClearDlMarksModalOk', 'Zerar marcações'),
    onConfirm: async () => {
      await clearDownloadHistory();
      notifyFavoritesChanged();
      state.reDownloadDirtyIds.clear();
      await loadFavoritesAndDownloads();
      renderGallery();
      if (state.view === 'favorites') renderFavorites();
      syncLightboxDownloadState();
      showToast(t('uiClearDlMarksToast', 'Marcações de "Baixado ✓" zeradas.'), 'success');
    },
  });
});

btnClearCaptures.addEventListener('click', () => {
  const captures = state.items.filter((it) => it.source === 'post-capture');
  confirmAndRemoveItems(captures, t('uiRemoveCapturesTitle', 'Remover $1 capturas de post?', [String(captures.length)]));
});

btnDownloadSelected.addEventListener('click', () => {
  const selected = getActiveSelectedItems();
  runBatchDownload(selected);
});

btnDownloadAll.addEventListener('click', () => {
  runBatchDownload(getFilteredItems(false));
});

btnCancelBatch.addEventListener('click', () => {
  ext.runtime
    .sendMessage({ type: 'CANCEL_BG_JOB', tabId: state.tabId, cancelBatch: true })
    .catch(() => {});
});

btnFavPage.addEventListener('click', favoriteCurrentPage);
btnCaptureXTop.addEventListener('click', () => triggerXPostCapture(''));

btnRescan.addEventListener('click', async () => {
  btnRescan.disabled = true;
  try {
    await loadMedia('RESCAN_TAB');
    showToast(t('uiRescannedToast', 'Página reescaneada.'));
  } catch (err) {
    showToast(String(err?.message || err || t('uiRescanFailToast', 'Falha ao reescanear a página.')), 'error');
  } finally {
    btnRescan.disabled = false;
  }
});

btnEmptyRescan.addEventListener('click', () => btnRescan.click());

btnFulltab.addEventListener('click', async () => {
  await ext.runtime.sendMessage({ type: 'OPEN_GALLERY_TAB', tabId: state.tabId, view: state.view });
  if (mode === 'popup') window.close();
});

btnSidepanel.addEventListener('click', () => {
  if (!B.hasSidebarApi()) {
    showToast(t('uiSidepanelUnavailable', 'Painel lateral indisponível nesta versão do $1.', [B.getBrowserLabel()]), 'error');
    return;
  }
  try {
    B.openSidebar({ tabId: state.tabId, windowId: state.windowId })
      .then(() => {
        if (mode === 'popup') window.close();
      })
      .catch((err) => {
        showToast(String(err?.message || err || t('uiSidepanelOpenFail', 'Não foi possível abrir o painel lateral.')), 'error');
      });
  } catch (err) {
    showToast(String(err?.message || err || t('uiSidepanelOpenFail', 'Não foi possível abrir o painel lateral.')), 'error');
  }
});

btnSettings.addEventListener('click', (e) => {
  e.stopPropagation();
  const nextHidden = !settingsPopover.hidden;
  settingsPopover.hidden = nextHidden;
  btnSettings.setAttribute('aria-expanded', String(!nextHidden));
});

document.addEventListener('click', (e) => {
  if (!settingsPopover.hidden && !settingsPopover.contains(e.target) && e.target !== btnSettings) {
    settingsPopover.hidden = true;
    btnSettings.setAttribute('aria-expanded', 'false');
  }
});

// Settings Handlers
btnPickDir.addEventListener('click', async () => {
  if (mode === 'popup') {
    await ext.runtime.sendMessage({ type: 'OPEN_GALLERY_TAB', tabId: state.tabId, action: 'pick-dir' });
    window.close();
    return;
  }
  try {
    const res = await pickCustomDirectory();
    if (res?.ok) {
      state.customDirHandle = res.handle;
      renderDirStatus();
      showToast(t('uiDirConfiguredToast', 'Pasta configurada: $1', [res.name]), 'success');
    }
  } catch (err) {
    if (err?.name !== 'AbortError') showToast(String(err?.message || err), 'error');
  }
});

btnResetDir.addEventListener('click', async () => {
  await clearSavedDirHandle();
  state.customDirHandle = null;
  renderDirStatus();
  showToast(t('uiResetDirToast', 'Voltando para a pasta Downloads padrão do $1.', [B.getBrowserLabel()]));
});

optBaseSubfolder.addEventListener('input', () => {
  state.settings.baseSubfolder = optBaseSubfolder.value;
  ext.storage.local.set({ baseSubfolder: optBaseSubfolder.value });
  renderDirStatus();
});

optOrganizeSite.addEventListener('change', () => {
  state.settings.organizeBySite = optOrganizeSite.checked;
  ext.storage.local.set({ organizeBySite: optOrganizeSite.checked });
  renderDirStatus();
});

optOrganizeAuthor.addEventListener('change', () => {
  state.settings.organizeByAuthor = optOrganizeAuthor.checked;
  ext.storage.local.set({ organizeByAuthor: optOrganizeAuthor.checked });
  renderDirStatus();
});

optSaveAs.addEventListener('change', () => {
  state.settings.saveAs = optSaveAs.checked;
  ext.storage.local.set({ saveAs: optSaveAs.checked });
});

optFavAutoDl.addEventListener('change', () => {
  state.settings.favoriteAutoDownload = optFavAutoDl.value;
  ext.storage.local.set({ favoriteAutoDownload: optFavAutoDl.value });
});

optMinImageSize?.addEventListener('change', () => {
  const val = Number(optMinImageSize.value);
  state.settings.minImageSize = Number.isFinite(val) ? val : 150;
  ext.storage.local.set({ minImageSize: state.settings.minImageSize });
  renderGallery();
});

optXCaptureBtn.addEventListener('change', () => {
  state.settings.xCaptureButtonEnabled = optXCaptureBtn.checked;
  ext.storage.local.set({ xCaptureButtonEnabled: optXCaptureBtn.checked });
  if (state.tabId) {
    ext.tabs.sendMessage(state.tabId, { type: 'SET_X_CAPTURE_BUTTON', visible: optXCaptureBtn.checked }).catch(() => {});
  }
});

optXCaptureAutoDl.addEventListener('change', () => {
  state.settings.xCaptureAutoDownload = optXCaptureAutoDl.checked;
  ext.storage.local.set({ xCaptureAutoDownload: optXCaptureAutoDl.checked });
});

optXCaptureWatermark?.addEventListener('change', () => {
  state.settings.xCaptureWatermark = optXCaptureWatermark.checked;
  ext.storage.local.set({ xCaptureWatermark: optXCaptureWatermark.checked });
});

// Favorites Filter Listeners
favTypeTabs.forEach((btn) => {
  btn.addEventListener('click', () => {
    syncTablistRoving(favTypeTabs, btn);
    state.favKindFilter = btn.dataset.favKind || 'all';
    renderFavorites();
  });
});

favSearchInput.addEventListener('input', () => {
  state.favSearch = favSearchInput.value;
  renderFavorites();
});

favCollectionSelect.addEventListener('change', () => {
  state.favCollection = favCollectionSelect.value;
  renderFavorites();
});

favStatusSelect.addEventListener('change', () => {
  state.favStatusFilter = favStatusSelect.value;
  renderFavorites();
});

btnExportFavs.addEventListener('click', async () => {
  if (mode === 'popup') {
    await ext.runtime.sendMessage({
      type: 'OPEN_GALLERY_TAB',
      tabId: state.tabId,
      view: 'favorites',
      action: 'export-favs',
    });
    window.close();
    return;
  }
  try {
    const json = await exportFavoritesJson();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ibaixador_favoritos_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showToast(t('uiFavExportedToast', 'Favoritos exportados em JSON.'), 'success');
  } catch (err) {
    showToast(String(err?.message || err || t('uiFavExportFailToast', 'Falha ao exportar favoritos.')), 'error');
  }
});

btnImportFavs.addEventListener('click', async () => {
  if (mode === 'popup') {
    await ext.runtime.sendMessage({
      type: 'OPEN_GALLERY_TAB',
      tabId: state.tabId,
      view: 'favorites',
      action: 'import-favs',
    });
    window.close();
    return;
  }
  inputImportFavs.click();
});
inputImportFavs.addEventListener('change', async () => {
  const file = inputImportFavs.files?.[0];
  if (!file) return;
  try {
    if (file.size > 25 * 1024 * 1024) {
      throw new Error(t('uiFavImportTooBig', 'Arquivo JSON muito grande (máx. 25 MB).'));
    }
    const text = await file.text();
    const count = await importFavoritesJson(text);
    notifyFavoritesChanged();
    await loadFavoritesAndDownloads();
    renderFavorites();
    renderGallery();
    showToast(t('uiFavImportedToast', '$1 favoritos importados com sucesso.', [String(count)]), 'success');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
  inputImportFavs.value = '';
});

// Favorite Modal Events
favModalClose.addEventListener('click', closeFavoriteModal);
favModalCancel.addEventListener('click', closeFavoriteModal);
favModal.querySelector('.modal-backdrop').addEventListener('click', closeFavoriteModal);
let favModalSaving = false;
favModalForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (favModalSaving) return;
  const fav = state.favoritesById.get(state.editingFavId);
  if (!fav) return;
  favModalSaving = true;
  try {
    const tags = favEditTags.value
      .split(',')
      .map((t) => t.trim().replace(/^#/, '').toLowerCase())
      .filter(Boolean);
    await updateFavoriteMeta(fav.id, {
      title: favEditTitle.value.trim() || fav.title,
      collection: favEditCollection.value.trim() || t('uiDefaultCollection', 'Geral'),
      tags,
      note: favEditNote.value.trim(),
    });
    notifyFavoritesChanged();
    await loadFavoritesAndDownloads();
    closeFavoriteModal();
    renderFavorites();
    showToast(t('uiFavUpdatedToast', 'Favorito atualizado.'), 'success');
  } catch (err) {
    showToast(String(err?.message || err || t('uiFavUpdateErr', 'Falha ao atualizar favorito.')), 'error');
  } finally {
    favModalSaving = false;
  }
});

// Lightbox Events
lbClose.addEventListener('click', closeLightbox);
lightbox.querySelector('.lightbox-backdrop').addEventListener('click', closeLightbox);
lbPrev.addEventListener('click', () => {
  getCurrentLightboxItem();
  openLightbox(state.lightboxIndex - 1, state.lightboxSource);
});
lbNext.addEventListener('click', () => {
  getCurrentLightboxItem();
  openLightbox(state.lightboxIndex + 1, state.lightboxSource);
});

lbQuality.addEventListener('change', () => {
  const item = getCurrentLightboxItem();
  if (item) {
    const variants = getEffectiveVariantsForItem(item);
    const chosen = variants.find((v) => getVariantKey(v) === lbQuality.value);
    const isDefaultSelected = variants.length > 0 && getVariantKey(variants[0]) === lbQuality.value;
    state.selectedVariantKeyById.set(item.id, lbQuality.value);
    if (chosen?.url) state.selectedVariantUrlById.set(item.id, chosen.url);
    else state.selectedVariantUrlById.delete(item.id);
    const cardSel = mediaGrid.querySelector(`.media-card[data-id="${CSS.escape(item.id)}"] .card-variant-select`);
    if (cardSel) cardSel.value = lbQuality.value;
    if (isItemDownloaded(item)) {
      const selMeta = getDownloadSelectionMeta(item);
      const dlEntry = state.downloadedMap.get(item.id);
      const dlVars = Array.isArray(dlEntry?.downloadedVariants) ? dlEntry.downloadedVariants : [];
      const matchedDownloaded = dlVars.some((dv) => {
        if (!dv || typeof dv !== 'object') return false;
        const varOk =
          (dv.variantKey && selMeta.variantKey && dv.variantKey === selMeta.variantKey) ||
          (Boolean(dv.isDefaultVariant) && isDefaultSelected);
        const audOk =
          (dv.audioTrackId && selMeta.audioTrackId && dv.audioTrackId === selMeta.audioTrackId) ||
          (Boolean(dv.isDefaultAudio) && selMeta.isDefaultAudio);
        return varOk && audOk;
      });
      if ((isDefaultSelected && selMeta.isDefaultAudio && dlVars.length === 0) || matchedDownloaded) {
        state.reDownloadDirtyIds.delete(item.id);
      } else {
        state.reDownloadDirtyIds.add(item.id);
      }
    }
    const cardDlBtn = mediaGrid.querySelector(`.media-card[data-id="${CSS.escape(item.id)}"] .card-download-btn`);
    if (cardDlBtn && !cardDlBtn.classList.contains('is-progress')) {
      bindAndSyncDownloadButton(cardDlBtn, {
        item,
        isDone: isEffectiveItemDownloaded(item),
        isLightbox: false,
      });
    }
    if (!chosen?.audioOnly && !isYouTubeVodItem(item) && (!state.activeLightboxVideoCtrl || (chosen?.url && chosen.url !== state.activeLightboxMountedUrl))) {
      const curSec = Number(state.activeLightboxVideoCtrl?.getCurrentTime?.() || 0);
      if (curSec > 0.5) state.pendingLightboxSeekSec = curSec;
      state.lightboxCurrentItem = item;
      updateLightboxSpecs(item);
      syncLightboxDownloadState(item);
      renderLightboxMedia(item);
    } else {
      syncLightboxDownloadState(item);
    }
  }
});

lbAudioTrack?.addEventListener('change', () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  if (Array.isArray(item.audioTracks) && item.audioTracks.length > 1) {
    selectAudioTrackForItem(item, lbAudioTrack.value);
  } else if (state.activeLightboxVideoCtrl?.setHlsAudioTrack) {
    state.activeLightboxVideoCtrl.setHlsAudioTrack(Number(lbAudioTrack.value));
  }
});

lbCapturePost.addEventListener('click', () => {
  const item = getCurrentLightboxItem();
  if (item?.postId) {
    closeLightbox();
    triggerXPostCapture(item.postId);
  }
});

lbDelete.addEventListener('click', () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  if (state.lightboxSource === 'recordings') {
    confirmDeleteRecording(item);
    return;
  }
  confirmAndRemoveItems([item], t('uiRemoveGalleryTitleOne', 'Remover item da galeria?'));
});

confirmModalClose.addEventListener('click', closeConfirmModal);
confirmModalCancel.addEventListener('click', closeConfirmModal);
confirmModal.querySelector('.modal-backdrop').addEventListener('click', closeConfirmModal);
let confirmInFlight = false;
confirmModalOk.addEventListener('click', async () => {
  if (confirmInFlight) return;
  const cb = state.pendingConfirm;
  const clearHistory = confirmClearDl.checked;
  closeConfirmModal();
  if (typeof cb === 'function') {
    confirmInFlight = true;
    confirmModalOk.disabled = true;
    try {
      await cb(clearHistory);
    } catch (err) {
      showToast(String(err?.message || err || t('uiOpFailToast', 'Operação falhou.')), 'error');
    } finally {
      confirmInFlight = false;
      confirmModalOk.disabled = false;
    }
  }
});

lbFav.addEventListener('click', async () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  await toggleFavoriteFromItem(item);
  lbFav.textContent = state.favoritesById.has(item.id)
    ? t('uiFavoritedBtn', '★ Nos Favoritos')
    : t('uiFavorite', '★ Favoritar');
});

lbCopyUrl.addEventListener('click', async () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  const url = getSelectedUrlForItem(item) || item.pageUrl || item.postUrl || '';
  if (!url) {
    showToast(t('uiOpenUrlFallback', 'Sem URL disponível para copiar.'), 'info');
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    showToast(t('uiCopyUrlOk', 'URL copiada para a área de transferência.'), 'success');
  } catch {
    showToast(t('uiCopyUrlErr', 'Não foi possível copiar a URL.'), 'error');
  }
});

lbRecord?.addEventListener('click', () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  if (isRecordingMatchingItem(state.recording, item)) {
    stopRecordingStream();
  } else {
    startRecordingStream(item);
  }
});

lbDownload.addEventListener('click', () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  if (state.lightboxSource === 'recordings') {
    exportSavedRecording(item, lbDownload);
    return;
  }
  downloadSingleItem(item, lbDownload);
});

lbCancelJob?.addEventListener('click', () => {
  const jobId = lbProgressWrap?.dataset?.jobId || '';
  if (!jobId) return;
  ext.runtime
    .sendMessage({ type: 'CANCEL_BG_JOB', jobId, tabId: state.tabId })
    .catch(() => {});
});

function trapFocusInContainer(container, e) {
  if (!container || e.key !== 'Tab') return;
  const focusables = [...container.querySelectorAll(
    'button:not([disabled]):not([hidden]), [href]:not([hidden]), input:not([disabled]):not([hidden]), select:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([hidden])'
  )].filter((el) =>
    typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.getClientRects().length > 0
  );
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey) {
    if (document.activeElement === first || !container.contains(document.activeElement)) {
      e.preventDefault();
      last.focus();
    }
  } else if (document.activeElement === last || !container.contains(document.activeElement)) {
    e.preventDefault();
    first.focus();
  }
}

document.addEventListener('keydown', (e) => {
  if (!confirmModal.hidden) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeConfirmModal();
    } else if (e.key === 'Tab') {
      trapFocusInContainer(confirmModal, e);
    }
    return;
  }
  if (!favModal.hidden) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeFavoriteModal();
    } else if (e.key === 'Tab') {
      trapFocusInContainer(favModal, e);
    }
    return;
  }
  if (lightbox.hidden) {
    if (settingsPopover && !settingsPopover.hidden && e.key === 'Escape') {
      e.preventDefault();
      settingsPopover.hidden = true;
      btnSettings?.setAttribute?.('aria-expanded', 'false');
      btnSettings?.focus?.();
    }
    return;
  }

  if (e.key === 'Tab') {
    trapFocusInContainer(lightbox, e);
    return;
  }

  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if (e.target && e.target.closest('input, textarea, select')) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }

  const ctrl = state.activeLightboxVideoCtrl;
  const k = e.key.toLowerCase();

  if (e.key === 'Escape') {
    closeLightbox();
  } else if (e.shiftKey && e.key === 'ArrowLeft' && ctrl) {
    e.preventDefault();
    ctrl.seekBy(-Number(state.settings.seekStepSec || 10));
  } else if (e.shiftKey && e.key === 'ArrowRight' && ctrl) {
    e.preventDefault();
    ctrl.seekBy(Number(state.settings.seekStepSec || 10));
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    getCurrentLightboxItem();
    openLightbox(state.lightboxIndex - 1, state.lightboxSource);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    getCurrentLightboxItem();
    openLightbox(state.lightboxIndex + 1, state.lightboxSource);
  } else if ((e.key === ' ' || k === 'k') && ctrl) {
    if (e.key === ' ' && e.target && e.target.closest('button, a, select, input, textarea, [role="button"]')) {
      return;
    }
    e.preventDefault();
    ctrl.togglePlay();
  } else if (k === 'j' && ctrl) {
    e.preventDefault();
    ctrl.seekBy(-Number(state.settings.seekStepSec || 10));
  } else if (k === 'l' && ctrl) {
    e.preventDefault();
    ctrl.seekBy(Number(state.settings.seekStepSec || 10));
  } else if (k === 'm' && ctrl) {
    e.preventDefault();
    ctrl.toggleMute();
  } else if (k === 'f' && ctrl) {
    e.preventDefault();
    ctrl.toggleFullscreen();
  } else if (k === 'i' && ctrl && ctrl.isTrimOpen()) {
    e.preventDefault();
    ctrl.markIn();
  } else if (k === 'o' && ctrl && ctrl.isTrimOpen()) {
    e.preventDefault();
    ctrl.markOut();
  } else if (k === 'd') {
    const item = getCurrentLightboxItem();
    if (!item || lbDownload.hidden || lbDownload.disabled) return;
    if (state.lightboxSource === 'recordings') {
      exportSavedRecording(item, lbDownload);
    } else {
      downloadSingleItem(item, lbDownload);
    }
  }
});

function syncBgJobsUi({ jobs = [], allRunningJobs = null, batch = null, event = null, tabSpecific = true } = {}) {
  const runningJobs = (jobs || []).filter((j) => j && j.status === 'running');
  state.allRunningBgJobs = (Array.isArray(allRunningJobs) ? allRunningJobs : runningJobs).filter(
    (j) => j && j.status === 'running'
  );

  if (tabSpecific) {
    state.bgJobs = runningJobs;
    state.bgBatch = batch || null;
    if (batch && batch.active) {
      progressWrap.hidden = false;
      progressText.textContent = t('uiProgressDownloading', 'Baixando $1 de $2...', [String(batch.done), String(batch.total)]);
      progressFill.style.width = `${batch.total > 0 ? Math.round((batch.done / batch.total) * 100) : 0}%`;
    } else if (runningJobs.length > 0) {
      const first = runningJobs[0];
      const pct = Number(first.progress?.percent) || 0;
      progressWrap.hidden = false;
      const isClipType = isClipBgJob(first);
      const isAudioType = first.jobType === 'mp4-audio';
      progressText.textContent = isClipType
        ? (pct > 0 ? t('uiBgTrimmingPct', 'Recortando trecho ($1%)...', [String(pct)]) : t('uiBgTrimming', 'Recortando trecho...'))
        : isAudioType
          ? (pct > 0 ? t('uiBgExtractingPct', 'Extraindo áudio ($1%)...', [String(pct)]) : t('uiBgExtracting', 'Extraindo áudio...'))
          : (pct > 0 ? t('uiBgDownloadingShortPct', 'Baixando em segundo plano ($1%)...', [String(pct)]) : t('uiBgDownloadingShort', 'Baixando em segundo plano...'));
      progressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    } else {
      progressWrap.hidden = true;
    }
  }

  for (const job of state.allRunningBgJobs) {
    if (!job.itemId || isClipBgJob(job)) continue;
    const escapedId = CSS.escape(job.itemId);
    const label = formatBgJobButtonLabel(job);
    for (const container of [mediaGrid, favGrid]) {
      const cardBtn = container?.querySelector(`.media-card[data-id="${escapedId}"] .card-download-btn`);
      if (cardBtn) {
        cardBtn.disabled = true;
        cardBtn.classList.remove('is-done');
        cardBtn.classList.add('is-progress');
        cardBtn.textContent = label;
        cardBtn.title = t('uiBtnRunningTitle', 'Download já está em andamento em segundo plano');
      }
    }
  }

  syncLightboxDownloadState();

  if (event?.kind === 'done') {
    const isClipEv = ['youtube-clip', 'hls-clip', 'mp4-clip'].includes(event.jobType);
    if (!isClipEv && event.itemId) {
      state.reDownloadDirtyIds.delete(event.itemId);
    }
    Promise.all([loadFavoritesAndDownloads(), isClipEv ? loadRecordings() : Promise.resolve()]).then(() => {
      renderGallery();
      if (state.view === 'favorites') renderFavorites();
      if (isClipEv && state.view === 'recordings') renderRecordings();
      syncLightboxDownloadState();
    });
  } else if (event?.kind === 'error' || event?.kind === 'cancelled') {
    renderGallery();
    if (state.view === 'favorites') renderFavorites();
    syncLightboxDownloadState();
    if (event.kind === 'error' && event.error && tabSpecific) {
      showToast(event.error, 'error');
    }
  } else if (event?.kind === 'batch-done' || event?.kind === 'batch-cancelled') {
    loadFavoritesAndDownloads().then(() => {
      renderGallery();
      if (state.view === 'favorites') renderFavorites();
      syncLightboxDownloadState();
    });
    if (tabSpecific) {
      showToast(
        event.kind === 'batch-cancelled'
          ? t('uiBatchCancelledToast', 'Lote cancelado ($1 baixados).', [String(event.succeeded || 0)])
          : t('uiBatchDoneToast', 'Concluído: $1 de $2 baixados.', [String(event.succeeded || 0), String(event.total || 0)]),
        (event.succeeded || 0) > 0 ? 'success' : 'info'
      );
    }
  }
}

ext.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== 'object') return false;
  if (ext.runtime?.id && sender?.id !== ext.runtime.id) return false;
  if (sender?.tab) {
    const extBase = ext.runtime?.getURL?.('') || '';
    const senderUrl = String(sender.url || sender.tab.url || '');
    if (!extBase || !senderUrl.startsWith(extBase)) return false;
  }
  if (msg?.type === 'MEDIA_UPDATED' && msg.tabId === state.tabId && msg.payload) {
    applyPayload({ ...msg.payload, supported: true });
  } else if (msg?.type === 'BG_JOBS_UPDATED') {
    const tabSpecific = !msg.tabId || !state.tabId || msg.tabId === state.tabId;
    syncBgJobsUi({ ...msg, tabSpecific });
  } else if (msg?.type === 'RECORDINGS_UPDATED') {
    loadRecordings().then(() => {
      if (state.view === 'recordings') renderRecordings();
      else if (state.view === 'gallery') renderGallery();
      syncLightboxRecordButton(getCurrentLightboxItem());
    });
  } else if (msg?.type === 'RECORDING_UPDATED' && msg.tabId === state.tabId) {
    const prevStatus = state.recording?.status;
    state.recording = msg.recording || null;
    if (state.recording?.status === 'done' && prevStatus !== 'done') {
      Promise.all([loadFavoritesAndDownloads(), loadRecordings()]).then(() => {
        renderGallery();
        if (state.view === 'recordings') renderRecordings();
      });
      showToast(
        t('uiRecSavedToast', 'Gravação salva em Gravações: $1', [state.recording.filename || state.recording.relativePath || 'stream.mp4']),
        'success'
      );
    } else if (state.recording?.status === 'error' && prevStatus !== 'error') {
      showToast(state.recording.error || t('uiRecFailToast', 'Falha na gravação do stream.'), 'error');
      state.recording = null;
      renderLiveRecordBar();
      renderGallery();
    } else {
      renderLiveRecordBar();
      updateRecordingDomOnly();
      if (prevStatus !== state.recording?.status) renderGallery();
    }
    syncLightboxRecordButton(getCurrentLightboxItem());
  } else if (msg?.type === 'FAVORITES_UPDATED') {
    loadFavoritesAndDownloads().then(() => {
      renderGallery();
      if (state.view === 'favorites') renderFavorites();
    });
  }
});

ext.storage?.onChanged?.addListener?.((changes, area) => {
  if (area !== 'local' || !changes) return;
  let dirChanged = false;
  let filterChanged = false;
  const syncKeys = [
    'baseSubfolder',
    'organizeBySite',
    'organizeByAuthor',
    'saveAs',
    'seekStepSec',
    'minImageSize',
    'favoriteAutoDownload',
    'xCaptureButtonEnabled',
    'xCaptureAutoDownload',
    'xCaptureWatermark',
  ];
  for (const key of syncKeys) {
    if (!Object.prototype.hasOwnProperty.call(changes, key)) continue;
    state.settings[key] = changes[key].newValue;
    if (key === 'baseSubfolder' && optBaseSubfolder && optBaseSubfolder.value !== String(changes[key].newValue ?? '')) {
      optBaseSubfolder.value = String(changes[key].newValue ?? '');
      dirChanged = true;
    } else if (key === 'organizeBySite' && optOrganizeSite) {
      optOrganizeSite.checked = changes[key].newValue !== false;
      dirChanged = true;
    } else if (key === 'organizeByAuthor' && optOrganizeAuthor) {
      optOrganizeAuthor.checked = Boolean(changes[key].newValue);
      dirChanged = true;
    } else if (key === 'saveAs' && optSaveAs) {
      optSaveAs.checked = Boolean(changes[key].newValue);
    } else if (key === 'minImageSize') {
      if (optMinImageSize) optMinImageSize.value = String(changes[key].newValue ?? 150);
      filterChanged = true;
    } else if (key === 'favoriteAutoDownload' && optFavAutoDl) {
      optFavAutoDl.value = changes[key].newValue || 'demand';
    } else if (key === 'xCaptureButtonEnabled' && optXCaptureBtn) {
      optXCaptureBtn.checked = changes[key].newValue !== false;
    } else if (key === 'xCaptureAutoDownload' && optXCaptureAutoDl) {
      optXCaptureAutoDl.checked = Boolean(changes[key].newValue);
    } else if (key === 'xCaptureWatermark' && optXCaptureWatermark) {
      optXCaptureWatermark.checked = changes[key].newValue !== false;
    }
  }
  if (dirChanged) renderDirStatus();
  if (filterChanged && state.view === 'gallery') renderGallery();
});

let activeTabSwitchSeq = 0;

if (mode === 'sidepanel' && ext.tabs?.onActivated) {
  ext.tabs.onActivated.addListener((info) => {
    if (state.windowId && info.windowId && info.windowId !== state.windowId) return;
    if (!lightbox.hidden && state.lightboxSource === 'gallery') {
      closeLightbox();
    }
    const seq = ++activeTabSwitchSeq;
    state.tabId = info.tabId;
    state.selectedIds.clear();
    state.selectedVariantUrlById.clear();
    state.selectedVariantKeyById.clear();
    state.selectedAudioTrackById.clear();
    clearTabBlobAudioCache();
    state.recording = null;
    renderLiveRecordBar();
    Promise.resolve(loadActiveRecording()).catch(() => {});
    ext.runtime
      .sendMessage({ type: 'GET_BG_JOBS_STATE', tabId: state.tabId })
      .then((res) => {
        if (seq !== activeTabSwitchSeq) return;
        if (res?.ok) syncBgJobsUi(res);
      })
      .catch(() => {});
    loadMedia('GET_TAB_MEDIA');
  });
}

if (mode === 'sidepanel' && ext.tabs?.onUpdated) {
  ext.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (tabId === state.tabId && (changeInfo.status === 'complete' || changeInfo.url)) {
      if (changeInfo.url && !lightbox.hidden && state.lightboxSource === 'gallery') {
        closeLightbox();
      }
      loadMedia('GET_TAB_MEDIA');
    }
  });
}

if (mode === 'sidepanel' && btnSidepanel) {
  btnSidepanel.hidden = true;
}

// Ensure active MSE previews stop immediately when popup/sidepanel/tab closes
const cleanupUiMediaOnUnload = () => {
  try {
    cleanupLightboxMedia();
    clearTabBlobAudioCache();
  } catch {
    // ignore unload cleanup failures
  }
};
window.addEventListener('pagehide', cleanupUiMediaOnUnload);
window.addEventListener('beforeunload', cleanupUiMediaOnUnload);

// Init
applyStaticI18n(document, ext);
initTablistKeyboardNav();
try {
  await Promise.all([
    loadSettings(),
    loadFavoritesAndDownloads(),
    loadRecordings(),
    B.isFirefox() && ext.permissions?.contains
      ? ext.permissions
          .contains({ origins: ['http://*/*', 'https://*/*'] })
          .then((hasHost) => {
            state.missingHostPermission = !hasHost;
          })
          .catch(() => {})
      : Promise.resolve(),
    ext.windows?.getCurrent?.().then((win) => {
      if (win?.id) state.windowId = win.id;
    }).catch(() => {}),
    ext.tabs?.query?.({ active: true, currentWindow: true }).then(([tab]) => {
      if (!state.tabId && tab?.id) state.tabId = tab.id;
      if (!state.windowId && tab?.windowId) state.windowId = tab.windowId;
    }).catch(() => {}),
  ]);
  switchView(state.view);
  await Promise.all([
    loadMedia('GET_TAB_MEDIA'),
    loadActiveRecording(),
    ext.runtime
      .sendMessage({ type: 'GET_BG_JOBS_STATE', tabId: state.tabId })
      .then((res) => { if (res?.ok) syncBgJobsUi(res); })
      .catch(() => {}),
  ]);

  if (initialAction === 'pick-dir' && mode === 'tab') {
    settingsPopover.hidden = false;
    btnSettings.setAttribute('aria-expanded', 'true');
    showToast(t('uiPickDirHintToast', 'Clique em "Escolher pasta no PC" para selecionar o diretório.'), 'info');
  } else if (initialAction === 'import-favs' && mode === 'tab') {
    showToast(t('uiImportFavsHintToast', 'Clique em "Importar JSON" para selecionar o arquivo de backup.'), 'info');
  } else if (initialAction === 'export-favs' && mode === 'tab') {
    btnExportFavs?.click();
  }
} catch (err) {
  showToast(String(err?.message || err || t('uiInitFailToast', 'Falha ao inicializar a galeria.')), 'error');
}
