import '../shared/browser-compat.js';
import '../shared/site-registry.js';
import '../shared/media-utils.js';
import { downloadHlsToBlob } from '../shared/hls-downloader.js';
import {
  getAllFavorites,
  putFavorite,
  deleteFavorite,
  exportFavoritesJson,
  importFavoritesJson,
  getDownloadMap,
  recordDownload,
  deleteDownloadsByIds,
  getSavedDirHandle,
  clearSavedDirHandle,
  generateOfflineThumbnail,
} from '../shared/favorites-db.js';
import {
  pickCustomDirectory,
  ensureDirPermission,
  downloadUrlToCustomDir,
  writeBlobToCustomDir,
} from '../shared/folder-writer.js';

const B = globalThis.IBaixadorBrowser;
const ext = B.getExtApi();
const U = globalThis.IBaixadorUtils;
const Sites = globalThis.IBaixadorSites;

const pendingUiBlobUrlsByDownloadId = new Map();

function revokeUiBlobUrl(downloadId) {
  const entry = pendingUiBlobUrlsByDownloadId.get(downloadId);
  if (!entry) return;
  pendingUiBlobUrlsByDownloadId.delete(downloadId);
  if (entry.timerId) clearTimeout(entry.timerId);
  try {
    URL.revokeObjectURL(entry.blobUrl);
  } catch {
    // ignore
  }
}

function trackUiBlobUrl(downloadId, blobUrl) {
  if (typeof downloadId !== 'number') {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // ignore
      }
    }, 5 * 60 * 1000);
    return;
  }
  const timerId = setTimeout(() => revokeUiBlobUrl(downloadId), 5 * 60 * 1000);
  pendingUiBlobUrlsByDownloadId.set(downloadId, { blobUrl, timerId });
}

ext?.downloads?.onChanged?.addListener?.((delta) => {
  if (!delta || typeof delta.id !== 'number') return;
  const st = delta.state?.current;
  if (st === 'complete' || st === 'interrupted') {
    revokeUiBlobUrl(delta.id);
  }
});

const params = new URLSearchParams(location.search);
const mode = ['popup', 'sidepanel', 'tab'].includes(params.get('mode')) ? params.get('mode') : 'popup';
document.documentElement.classList.remove('mode-popup', 'mode-sidepanel', 'mode-tab');
document.documentElement.classList.add(`mode-${mode}`);
document.body.classList.remove('mode-popup', 'mode-sidepanel', 'mode-tab');
document.body.classList.add(`mode-${mode}`);

const explicitTabId = params.get('tabId') ? Number(params.get('tabId')) : null;
const initialView = params.get('view') === 'favorites' ? 'favorites' : 'gallery';
const initialAction = params.get('action') || '';

const state = {
  view: initialView, // gallery | favorites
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
  probedUrls: new Set(),
  probeCacheByUrl: new Map(),
  helper: {
    checked: false,
    online: false,
    ytdlp: '',
    ffmpeg: false,
  },
  downloadedMap: new Map(), // id -> download record
  favorites: [],
  favoritesById: new Map(),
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
  lightboxSource: 'gallery', // gallery | favorites
  activeLightboxCleanup: null,
  activeLightboxVideoCtrl: null,
  batchAbortController: null,
  settings: {
    baseSubfolder: 'iBaixador',
    organizeBySite: true,
    organizeByAuthor: false,
    saveAs: false,
    useBrowserCookies: false,
    seekStepSec: 10,
    minImageSize: 150,
    favoriteAutoDownload: 'demand',
    xCaptureButtonEnabled: true,
    xCaptureAutoDownload: false,
  },
};

// DOM Refs
const sourceLabelEl = document.getElementById('source-label');
const viewTabGallery = document.getElementById('view-tab-gallery');
const viewTabFavorites = document.getElementById('view-tab-favorites');
const viewCountGallery = document.getElementById('view-count-gallery');
const viewCountFavorites = document.getElementById('view-count-favorites');
const galleryViewEl = document.getElementById('gallery-view');
const favoritesViewEl = document.getElementById('favorites-view');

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
const helperStatusDot = document.getElementById('helper-status-dot');
const helperStatusText = document.getElementById('helper-status-text');
const btnCheckHelper = document.getElementById('btn-check-helper');
const optUseBrowserCookies = document.getElementById('opt-use-browser-cookies');
const optUseBrowserCookiesLabel = document.getElementById('opt-use-browser-cookies-label');
const optFavAutoDl = document.getElementById('opt-fav-auto-dl');
const optMinImageSize = document.getElementById('opt-min-image-size');
const optXCaptureBtn = document.getElementById('opt-x-capture-btn');
const optXCaptureAutoDl = document.getElementById('opt-x-capture-autodl');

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
const lbTitle = document.getElementById('lb-title');
const lbMediaHost = document.getElementById('lb-media-host');
const lbSpecs = document.getElementById('lb-specs');
const lbPostLink = document.getElementById('lb-post-link');
const lbQuality = document.getElementById('lb-quality');
const lbCapturePost = document.getElementById('lb-capture-post');
const lbDelete = document.getElementById('lb-delete');
const lbFav = document.getElementById('lb-fav');
const lbCopyUrl = document.getElementById('lb-copy-url');
const lbDownload = document.getElementById('lb-download');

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
  el.textContent = text;
  toastRegion.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function getKindLabel(kind) {
  if (kind === 'video') return 'Vídeo';
  if (kind === 'audio') return 'Áudio';
  if (kind === 'gif') return 'GIF';
  if (kind === 'post-capture') return 'Captura do Post';
  return 'Imagem';
}

// --- Suno DRM (mango/rights) helpers ---
// The service worker owns the fetch/decrypt (CORS-free there); results are
// cached per clip so the player and the download button share one decryption.
const SUNO_DECRYPT_CACHE_MAX = 6;
const sunoDecryptCache = new Map(); // clipId -> { dataUrl, ext, mimeType }
const sunoDecryptPending = new Map(); // clipId -> Promise

function dataUrlToBlob(dataUrl) {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(String(dataUrl || ''));
  if (!match) throw new Error('Dados de áudio inválidos.');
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

function rememberSunoDecryption(clipId, value) {
  sunoDecryptCache.set(clipId, value);
  while (sunoDecryptCache.size > SUNO_DECRYPT_CACHE_MAX) {
    const oldest = sunoDecryptCache.keys().next().value;
    if (oldest === undefined) break;
    sunoDecryptCache.delete(oldest);
  }
}

async function decryptSunoItem(item, { force = false } = {}) {
  const clipId = getSunoClipId(item);
  if (!clipId) throw new Error('Faixa do Suno sem identificador.');
  if (!force && sunoDecryptCache.has(clipId)) return sunoDecryptCache.get(clipId);

  if (!force && sunoDecryptPending.has(clipId)) return sunoDecryptPending.get(clipId);

  const url = getSelectedUrlForItem(item);
  const task = (async () => {
    const resp = await ext.runtime.sendMessage({
      type: 'DECRYPT_SUNO_AUDIO',
      clipId,
      url: /^https?:\/\//i.test(url) ? url : '',
    });
    if (!resp?.ok || !resp.dataUrl) {
      throw new Error(resp?.error || 'Não foi possível carregar esta faixa do Suno.');
    }
    const value = { dataUrl: resp.dataUrl, ext: resp.ext || item.ext || 'm4a', mimeType: resp.mimeType || 'audio/mp4' };
    rememberSunoDecryption(clipId, value);
    return value;
  })();

  sunoDecryptPending.set(clipId, task);
  try {
    return await task;
  } finally {
    sunoDecryptPending.delete(clipId);
  }
}

function createSiteIconImg(iconUrl, fallbackUrl, altText) {
  const src = iconUrl || fallbackUrl || '';
  if (!src) return null;
  const img = document.createElement('img');
  img.className = 'site-icon';
  img.alt = altText || '';
  img.src = src;
  let triedFallback = false;
  img.addEventListener('error', () => {
    if (!triedFallback && fallbackUrl && img.src !== fallbackUrl) {
      triedFallback = true;
      img.src = fallbackUrl;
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

function getSelectedVariantForItem(item) {
  if (!item) return null;
  const variants = Array.isArray(item.variants) ? item.variants : [];
  if (variants.length === 0) return null;
  const chosenKey = state.selectedVariantKeyById.get(item.id);
  if (chosenKey) {
    const matched = variants.find((v) => getVariantKey(v) === chosenKey);
    if (matched) return matched;
  }
  const chosenUrl = state.selectedVariantUrlById.get(item.id);
  if (chosenUrl) {
    const matched = variants.find((v) => v.url === chosenUrl);
    if (matched) return matched;
  }
  return variants[0];
}

function getSelectedUrlForItem(item) {
  const chosenVariant = getSelectedVariantForItem(item);
  if (chosenVariant && chosenVariant.url) return chosenVariant.url;
  const chosen = state.selectedVariantUrlById.get(item.id);
  if (chosen) return chosen;
  return item.url || item.mediaUrl || '';
}

function isYtDlpItem(item, chosenVariant) {
  if (!item) return false;
  if (item.engine === 'yt-dlp' || chosenVariant?.engine === 'yt-dlp') return true;
  if (item.kind === 'video' && Sites && typeof Sites.isYtDlpSupportedSite === 'function') {
    const targetUrl = chosenVariant?.url || item.mediaUrl || item.url || item.pageUrl || '';
    if (Sites.isYtDlpSupportedSite(targetUrl) && !/\.(mp4|webm|mov|m3u8)(\?|$)/i.test(targetUrl)) {
      return true;
    }
  }
  return false;
}

function renderHelperStatus() {
  if (!helperStatusDot || !helperStatusText) return;
  if (!state.helper.checked) {
    helperStatusDot.className = 'status-dot is-offline';
    helperStatusText.textContent = 'Verificando motor local...';
    return;
  }
  if (state.helper.online) {
    helperStatusDot.className = 'status-dot is-online';
    const ffText = state.helper.ffmpeg ? 'ffmpeg OK' : 'sem ffmpeg';
    helperStatusText.textContent = `Ativo · yt-dlp ${state.helper.ytdlp || 'OK'} (${ffText})`;
  } else {
    helperStatusDot.className = 'status-dot is-offline';
    helperStatusText.textContent = 'Offline — execute helper/install-service.sh para ativar';
  }
}

async function checkHelperHealth(silent = true) {
  const res = await ext.runtime.sendMessage({ type: 'HELPER_HEALTH' }).catch(() => null);
  state.helper = {
    checked: true,
    online: Boolean(res?.ok),
    ytdlp: res?.ytdlp || '',
    ffmpeg: Boolean(res?.ffmpeg),
  };
  renderHelperStatus();
  if (!silent) {
    showToast(
      state.helper.online
        ? `Motor local ativo (yt-dlp ${state.helper.ytdlp})`
        : 'Motor local offline na porta 47891.',
      state.helper.online ? 'success' : 'error'
    );
  }
  return state.helper.online;
}

function populateLightboxQualitySelect(item) {
  lbQuality.replaceChildren();
  if (item.variants && item.variants.length > 1) {
    const selectedVariant = getSelectedVariantForItem(item);
    const selectedKey = getVariantKey(selectedVariant);
    for (const v of item.variants) {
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
    if (!url || audioOnly || engine === 'yt-dlp') return false;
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

function applyProbeResultToItem(cur, res, targetUrl) {
  const enrichedVariants = (res.presets || []).map((p) => ({
    ...p,
    url: p.url || res.webpageUrl || targetUrl,
    probed: true,
    label: p.filesizeApprox > 0 ? `${p.label} (~${U.formatBytes(p.filesizeApprox)})` : p.label,
  }));
  const directVariants = (cur.variants || []).filter(
    (v) => v && !v.engine && !v.audioOnly && v.url && !v.url.includes('.m3u8') && !v.url.startsWith('blob:')
  );
  const combinedVariants = directVariants.length > 0
    ? [...enrichedVariants, ...directVariants.filter((dv) => !enrichedVariants.some((ev) => ev.url === dv.url))]
    : enrichedVariants;
  const hasRealCaption = Boolean(
    cur.caption &&
    cur.caption.trim().length >= 3 &&
    !/^(YouTube|XVideos|Video|Vídeo|Media)_/i.test(cur.caption) &&
    !cur.caption.includes('://')
  );
  const bestCaption = hasRealCaption ? cur.caption : (res.title || cur.caption);
  const safeTitle = U.sanitizeSegment(bestCaption || 'video', 64) || 'video';
  return {
    ...cur,
    engine: cur.engine === '' && findDirectPlayableVideoUrl(cur) ? '' : 'yt-dlp',
    caption: bestCaption,
    author: res.author || cur.author,
    durationMs: res.durationMs || cur.durationMs,
    width: res.width || cur.width,
    height: res.height || cur.height,
    posterUrl: res.thumbnail || cur.posterUrl,
    previewUrl: res.thumbnail || cur.previewUrl,
    variants: combinedVariants.length ? combinedVariants : cur.variants,
    previewStream: res.preview || cur.previewStream || null,
    filename: U.sanitizeFilename(`${safeTitle}_${res.id || cur.postId || Date.now()}.mp4`, 'mp4'),
    needsResolve: false,
  };
}

async function probeYtDlpItem(item, force = false) {
  if (!item || !state.helper.online) return false;
  const chosenVariant = getSelectedVariantForItem(item);
  const targetUrl =
    (chosenVariant?.engine === 'yt-dlp' && chosenVariant.url) ||
    item.postUrl ||
    item.url ||
    item.pageUrl ||
    state.pageUrl;
  if (!targetUrl || !targetUrl.startsWith('http')) return false;
  if (force) {
    state.probeCacheByUrl.delete(targetUrl);
  } else if (state.probedUrls.has(targetUrl)) {
    return false;
  }
  state.probedUrls.add(targetUrl);

  const res = await ext.runtime.sendMessage({
    type: 'HELPER_PROBE',
    url: targetUrl,
    fallbackUrl: item.hlsUrl || '',
    useCookies: state.settings.useBrowserCookies,
    forceRefresh: Boolean(force),
  }).catch(() => null);

  if (!res?.ok || !Array.isArray(res.presets) || res.presets.length === 0) {
    state.probedUrls.delete(targetUrl);
    if (!lightbox.hidden && state.lightboxItemId === item.id) {
      if (item.hlsUrl) {
        renderLightboxMedia(item, { probeFailed: true });
      } else {
        if (force) {
          const errStr = String(res?.error || '');
          if (/auth|cookie|sign in|login/i.test(errStr)) {
            showToast(`Este site exige sessão autenticada. Ative "Usar cookies do ${B.getBrowserLabel()}" em Configurações e tente novamente.`, 'error');
          } else {
            showToast(errStr || 'Não foi possível carregar o player deste vídeo.', 'error');
          }
        }
        renderLightboxMedia(item, { probeFailed: true });
      }
    }
    return false;
  }

  state.probeCacheByUrl.set(targetUrl, res);

  let updatedItem = applyProbeResultToItem(item, res, targetUrl);
  const idx = state.items.findIndex((it) => it.id === item.id);
  if (idx !== -1) {
    updatedItem = applyProbeResultToItem(state.items[idx], res, targetUrl);
    state.items[idx] = updatedItem;
    renderGallery();
  }

  const favObj = state.favoritesById.get(item.id);
  if (favObj) {
    Object.assign(favObj, {
      engine: 'yt-dlp',
      width: res.width || favObj.width,
      height: res.height || favObj.height,
      durationMs: res.durationMs || favObj.durationMs,
      variants: updatedItem.variants,
      previewStream: res.preview || favObj.previewStream || null,
    });
    if (idx === -1) updatedItem = favObj;
  }

  if (!lightbox.hidden && state.lightboxItemId === item.id) {
    populateLightboxQualitySelect(updatedItem);
    updateLightboxSpecs(updatedItem);
    const hasStream = Boolean(updatedItem.previewStream && (updatedItem.previewStream.hlsUrl || updatedItem.previewStream.videoUrl));
    renderLightboxMedia(updatedItem, { probeFailed: !hasStream });
  }
  return true;
}

async function probePageViaLocalEngine() {
  if (!state.pageUrl) return;
  const online = state.helper.online || (await checkHelperHealth(true));
  if (!online) {
    showToast('Motor local offline. Inicie helper/ibaixador_helper.py.', 'error');
    return;
  }
  showToast('Analisando vídeo da página via motor local...');
  const res = await ext.runtime.sendMessage({
    type: 'HELPER_PROBE',
    url: state.pageUrl,
    useCookies: state.settings.useBrowserCookies,
  }).catch(() => null);

  if (!res?.ok || !Array.isArray(res.presets) || res.presets.length === 0) {
    showToast(res?.error || 'Nenhum vídeo extraível encontrado pelo motor local nesta URL.', 'error');
    return;
  }

  const pageUrl = res.webpageUrl || state.pageUrl;
  const siteInfo = Sites.resolveSiteInfo(pageUrl);
  const id = res.id ? `${siteInfo.siteKey}:video:${res.id}` : `ytdlp:page:${U.normalizeUrlKey(pageUrl)}`;
  const safeTitle = U.sanitizeSegment(res.title || 'video', 64) || 'video';
  const enrichedVariants = res.presets.map((p) => ({
    ...p,
    url: p.url || pageUrl,
    probed: true,
    label: p.filesizeApprox > 0 ? `${p.label} (~${U.formatBytes(p.filesizeApprox)})` : p.label,
  }));

  state.probeCacheByUrl.set(pageUrl, res);
  const probedItem = {
    id,
    kind: 'video',
    engine: 'yt-dlp',
    url: pageUrl,
    previewUrl: res.thumbnail || '',
    posterUrl: res.thumbnail || '',
    previewStream: res.preview || null,
    hlsUrl: '',
    mimeType: 'video/mp4',
    ext: 'mp4',
    width: res.width || 0,
    height: res.height || 0,
    durationMs: res.durationMs || 0,
    variants: enrichedVariants,
    source: 'helper-probe',
    site: siteInfo.siteDomain || state.site,
    author: res.author || '',
    authorName: res.author || '',
    postId: res.id || '',
    postUrl: pageUrl,
    caption: res.title || state.pageTitle || '',
    filename: U.sanitizeFilename(`${safeTitle}_${res.id || Date.now()}.mp4`, 'mp4'),
    needsResolve: false,
    isAuxiliary: false,
    orderIndex: -1,
    discoveredAt: Date.now(),
  };

  const existingIdx = state.items.findIndex((it) => it.id === id || (it.engine === 'yt-dlp' && it.postUrl === pageUrl));
  if (existingIdx !== -1) {
    state.items[existingIdx] = U.mergeMediaItems(state.items[existingIdx], probedItem);
  } else {
    state.items.unshift(probedItem);
  }
  state.probedUrls.add(pageUrl);
  renderGallery();
  showToast('Vídeo pronto para download!', 'success');
}

function isItemDownloaded(item) {
  return state.downloadedMap.has(item.id) || Boolean(item.downloaded);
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
    list.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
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
  viewCountFavorites.textContent = String(state.favorites.length);

  const visible = getFilteredItems(false);
  btnDownloadAll.textContent = `Baixar todos (${visible.length})`;
  btnDownloadAll.disabled = visible.length === 0;

  const hasDownloadedInGallery = state.items.some((it) => (state.showAuxiliary || !it.isAuxiliary) && isItemDownloaded(it));
  const hasCapturesInGallery = state.items.some((it) => it.source === 'post-capture');
  btnClearDownloaded.hidden = !hasDownloadedInGallery;
  btnClearCaptures.hidden = !hasCapturesInGallery;
}

function updateBatchBar() {
  const showBar = state.selectMode || state.selectedIds.size > 0;
  batchBar.hidden = !showBar;
  document.body.classList.toggle('select-mode-on', showBar);
  const count = state.selectedIds.size;
  selectionSummaryEl.textContent = count === 1 ? '1 item selecionado' : `${count} itens selecionados`;
  btnDownloadSelected.textContent = `Baixar selecionados (${count})`;
  btnDownloadSelected.disabled = count === 0;
  btnDeleteSelected.textContent = `Remover selecionados (${count})`;
  btnDeleteSelected.disabled = count === 0;
  btnFavSelected.disabled = count === 0;
}

function renderDirStatus() {
  const segs = [];
  if (state.settings.baseSubfolder.trim()) segs.push(state.settings.baseSubfolder.trim());
  if (state.settings.organizeBySite) segs.push('<site>');
  if (state.settings.organizeByAuthor) segs.push('<autor>');

  if (!B.supportsDirectoryPicker()) {
    btnPickDir.hidden = true;
    btnResetDir.hidden = true;
    dirStatusEl.textContent = `Pasta ${B.getBrowserLabel()}: Downloads/${segs.length ? `${segs.join('/')}/` : ''} (personalize a subpasta abaixo ou ative "Perguntar onde salvar")`;
    return;
  }

  btnPickDir.hidden = false;
  if (state.customDirHandle) {
    dirStatusEl.textContent = `Pasta no PC: ${state.customDirHandle.name}/${state.settings.organizeBySite ? '<site>/' : ''}`;
    btnResetDir.hidden = false;
  } else {
    dirStatusEl.textContent = `Padrão ${B.getBrowserLabel()}: Downloads/${segs.length ? `${segs.join('/')}/` : ''}`;
    btnResetDir.hidden = true;
  }
}

function renderContextBanner() {
  contextBanner.replaceChildren();
  contextBanner.hidden = true;

  if (state.missingHostPermission) {
    const textSpan = document.createElement('span');
    textSpan.className = 'banner-text';
    textSpan.textContent = 'No Firefox, autorize o acesso aos sites para detectar mídias automaticamente em todas as páginas.';
    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'banner-actions';
    const allowBtn = document.createElement('button');
    allowBtn.type = 'button';
    allowBtn.className = 'primary-btn';
    allowBtn.textContent = 'Permitir acesso aos sites';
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
            showToast('Permissão não concedida. Autorize em about:addons para detecção automática.', 'error');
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

  const hasUnresolved = state.items.some((i) => i.needsResolve && (!state.showAuxiliary && !i.isAuxiliary));
  const hasYtDlpItem = state.items.some((i) => i.engine === 'yt-dlp' && (!state.showAuxiliary || !i.isAuxiliary));
  const parsedUrl = U.safeParseUrl(state.pageUrl);
  const isX = parsedUrl && U.isXHostname(parsedUrl.hostname);
  const isSuno = parsedUrl && U.isSunoHostname && U.isSunoHostname(parsedUrl.hostname);
  btnCaptureXTop.hidden = !isX;

  const isXProfileMedia = isX && /^\/[^/]+\/media\/?$/i.test(parsedUrl.pathname);
  const hasDirectAudio = state.items.some((i) => i.kind === 'audio' && (!state.showAuxiliary && !i.isAuxiliary));
  const showSunoProtectedNotice = Boolean(isSuno && state.sunoProtectedCount > 0 && !hasDirectAudio);
  const canProbeSite = Boolean(
    state.pageUrl &&
    Sites &&
    typeof Sites.isYtDlpSupportedSite === 'function' &&
    Sites.isYtDlpSupportedSite(state.pageUrl) &&
    !hasYtDlpItem
  );
  const needOfflineNotice = hasYtDlpItem && state.helper.checked && !state.helper.online;

  if (!hasUnresolved && !isXProfileMedia && !needOfflineNotice && !canProbeSite && !showSunoProtectedNotice) return;

  const textSpan = document.createElement('span');
  textSpan.className = 'banner-text';
  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'banner-actions';

  if (needOfflineNotice) {
    textSpan.textContent = 'Motor local iBaixador (yt-dlp + ffmpeg) offline. Inicie helper/install-service.sh para baixar em 1080p/720p/MP3.';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'ghost-btn';
    retryBtn.textContent = 'Testar conexão';
    retryBtn.addEventListener('click', async () => {
      const ok = await checkHelperHealth(false);
      if (ok) {
        for (const it of state.items) {
          if (it.engine === 'yt-dlp') probeYtDlpItem(it, true);
        }
        renderContextBanner();
      }
    });
    actionsDiv.appendChild(retryBtn);
  } else if (hasUnresolved) {
    textSpan.textContent = 'Alguns vídeos ainda não expuseram o MP4 direto. Recarregue a aba de origem ou reproduza o vídeo para capturar.';
    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.className = 'ghost-btn';
    reloadBtn.textContent = 'Recarregar aba';
    reloadBtn.addEventListener('click', () => {
      ext.runtime.sendMessage({ type: 'RELOAD_SOURCE_TAB', tabId: state.tabId });
      showToast('Recarregando aba para capturar streams...');
    });
    actionsDiv.appendChild(reloadBtn);
  } else if (canProbeSite) {
    textSpan.textContent = state.helper.online
      ? 'Este site é suportado pelo Motor Local (yt-dlp). Você pode detectar o vídeo principal da página em MP4/MP3.'
      : 'Site compatível com Motor Local (yt-dlp). Ative o serviço local para extrair vídeos da página.';
    const probeBtn = document.createElement('button');
    probeBtn.type = 'button';
    probeBtn.className = 'ghost-btn';
    probeBtn.textContent = 'Detectar vídeo da página (Motor Local)';
    probeBtn.addEventListener('click', probePageViaLocalEngine);
    actionsDiv.appendChild(probeBtn);
  } else if (showSunoProtectedNotice) {
    textSpan.textContent = 'Algumas faixas do Suno não puderam ser carregadas. Dê play nas faixas ou reescaneie a página.';
    const rescanBtn = document.createElement('button');
    rescanBtn.type = 'button';
    rescanBtn.className = 'ghost-btn';
    rescanBtn.textContent = 'Reescanear';
    rescanBtn.addEventListener('click', () => loadMedia('RESCAN_TAB'));
    actionsDiv.appendChild(rescanBtn);
  } else if (isXProfileMedia) {
    const isVideoFilter = parsedUrl.searchParams.get('filter') === 'video';
    const username = parsedUrl.pathname.split('/').filter(Boolean)[0];
    textSpan.textContent = isVideoFilter
      ? `Perfil @${username} na aba Vídeos. Fotos já vistas permanecem acumuladas aqui.`
      : `Perfil @${username} na aba Fotos. Alterne para Vídeos para carregar os vídeos deste perfil.`;

    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'ghost-btn';
    switchBtn.textContent = isVideoFilter ? 'Abrir aba Fotos no X' : 'Abrir aba Vídeos no X';
    switchBtn.addEventListener('click', () => {
      const targetUrl = isVideoFilter
        ? `https://x.com/${username}/media`
        : `https://x.com/${username}/media?filter=video`;
      ext.runtime.sendMessage({ type: 'NAVIGATE_SOURCE_TAB', tabId: state.tabId, url: targetUrl });
      showToast(isVideoFilter ? 'Abrindo Fotos no X...' : 'Abrindo Vídeos no X...');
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
  label.textContent =
    item.kind === 'video'
      ? (isM3u8 ? 'Stream HLS (.m3u8)' : 'Sem miniatura')
      : item.kind === 'audio'
        ? (item.ext ? item.ext.toUpperCase() : 'Áudio')
        : 'Sem prévia';
  box.append(svg, label);
  return box;
}

function createTrashSvg() {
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

function buildPlayIcon() {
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

function createStarSvg(filled) {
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

const imageFallbackCache = new Map();
const IMAGE_FALLBACK_CACHE_MAX = 120;

function attachImageWithFallback(imgEl, rawSrc, refererUrl, onFinalFailure) {
  if (!rawSrc) {
    if (typeof onFinalFailure === 'function') onFinalFailure();
    return;
  }
  const fail = () => {
    if (typeof onFinalFailure === 'function') onFinalFailure();
  };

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
          referer: refererUrl || state.pageUrl || '',
        })
        .then((res) => {
          if (res?.ok && res.dataUrl) {
            if (imageFallbackCache.size >= IMAGE_FALLBACK_CACHE_MAX) {
              const oldest = imageFallbackCache.keys().next().value;
              if (oldest !== undefined) imageFallbackCache.delete(oldest);
            }
            imageFallbackCache.set(rawSrc, res.dataUrl);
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
  stage.addEventListener('click', (e) => {
    if (e.target.closest('input')) return;
    if (state.selectMode) {
      toggleSelection(item.id, e.shiftKey);
      return;
    }
    openLightbox(visibleIndex, 'gallery');
  });

  const check = document.createElement('input');
  check.type = 'checkbox';
  check.className = 'card-select-check';
  check.checked = state.selectedIds.has(item.id);
  check.setAttribute('aria-label', `Selecionar ${getKindLabel(item.kind)}`);
  check.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSelection(item.id, e.shiftKey);
  });
  stage.appendChild(check);

  const rawPreviewCandidate = item.previewUrl || item.posterUrl || ((item.kind === 'video' || item.kind === 'audio') ? '' : item.url);
  const previewSrc = rawPreviewCandidate && !rawPreviewCandidate.startsWith('blob:') ? rawPreviewCandidate : '';
  const isAvFilePreview =
    (U.isVideoUrlLike ? U.isVideoUrlLike(previewSrc, '') : /\.(?:mp4|webm|mov|m4v|m3u8|mpd)(?:[?#]|$)/i.test(previewSrc)) ||
    (U.isAudioUrlLike ? U.isAudioUrlLike(previewSrc, '') : /\.(?:mp3|m4a|wav|ogg|opus|flac|aac|weba)(?:[?#]|$)/i.test(previewSrc));
  let hasVisualPreview = false;
  let playOverlay = null;

  if (item.kind === 'gif' && previewSrc && (previewSrc.includes('.mp4') || previewSrc.includes('.webm'))) {
    hasVisualPreview = true;
    const vid = document.createElement('video');
    vid.className = 'card-thumb';
    vid.src = previewSrc;
    if (item.posterUrl) vid.poster = item.posterUrl;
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
      const nw = img.naturalWidth || 0;
      const nh = img.naturalHeight || 0;
      if (nw > 0 && nh > 0 && (!item.width || !item.height)) {
        item.width = nw;
        item.height = nh;
        if (isFilteredByMinSize(item)) {
          item.isAuxiliary = true;
          card.remove();
          updateCounts();
          if (mediaGrid.children.length === 0) renderGallery();
          return;
        }
        const parts = [U.formatDimensions(nw, nh)];
        if (item.ext) parts.push(item.ext.toUpperCase());
        const nextSpec = parts.filter(Boolean).join(' · ');
        if (specsEl && nextSpec) specsEl.textContent = nextSpec;
      }
    });
    stage.appendChild(img);
  } else {
    stage.appendChild(buildFallbackNode(item));
  }

  if (item.kind === 'video' || item.kind === 'audio') {
    if (hasVisualPreview || item.kind === 'audio') {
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

  if (item.variants && item.variants.length > 1) {
    const sel = document.createElement('select');
    sel.className = 'card-variant-select';
    sel.setAttribute('aria-label', 'Qualidade do vídeo');
    const selectedVariant = getSelectedVariantForItem(item);
    const selectedKey = getVariantKey(selectedVariant);
    for (const v of item.variants) {
      const vKey = getVariantKey(v);
      const opt = document.createElement('option');
      opt.value = vKey;
      opt.textContent = v.label || 'MP4';
      if (vKey === selectedKey) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => {
      const chosen = item.variants.find((v) => getVariantKey(v) === sel.value);
      state.selectedVariantKeyById.set(item.id, sel.value);
      if (chosen?.url) state.selectedVariantUrlById.set(item.id, chosen.url);
    });
    actions.appendChild(sel);
  }

  const isFav = state.favoritesById.has(item.id);
  const favBtn = document.createElement('button');
  favBtn.type = 'button';
  favBtn.className = `card-icon-btn${isFav ? ' is-favorited' : ''}`;
  favBtn.title = isFav ? 'Remover dos Favoritos' : 'Salvar nos Favoritos';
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
  delGalleryBtn.title = 'Remover da galeria';
  delGalleryBtn.setAttribute('aria-label', 'Remover da galeria');
  delGalleryBtn.appendChild(createTrashSvg());
  delGalleryBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    confirmAndRemoveItems([item], 'Remover item da galeria?');
  });
  actions.appendChild(delGalleryBtn);

  const isDone = isItemDownloaded(item);
  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = `card-download-btn${isDone ? ' is-done' : ''}`;
  if (item.needsResolve && !item.hlsUrl) {
    dlBtn.textContent = 'Aguardando stream';
    dlBtn.disabled = true;
  } else {
    dlBtn.textContent = isDone ? 'Baixado ✓' : 'Baixar';
  }
  dlBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    downloadSingleItem(item, dlBtn);
  });
  actions.appendChild(dlBtn);

  body.append(meta, subEl, actions);
  card.append(stage, body);
  return card;
}

function renderGallery() {
  updateCounts();
  updateBatchBar();
  renderContextBanner();

  if (!state.supported) {
    mediaGrid.replaceChildren();
    emptyTitle.textContent = 'Página não suportada';
    emptyDesc.textContent = state.error || 'Abra uma página HTTP/HTTPS comum para listar e baixar mídias.';
    emptyState.hidden = false;
    return;
  }

  const visible = getFilteredItems(false);
  mediaGrid.replaceChildren();

  if (visible.length === 0) {
    emptyTitle.textContent = state.items.length === 0
      ? 'Nenhuma mídia encontrada ainda'
      : 'Nenhum item nesta categoria ou filtro';
    emptyDesc.textContent = state.items.length === 0
      ? 'Role a página para carregar imagens ou vídeos e clique em Reescanear.'
      : 'Tente alternar para Todos, limpar a busca ou desmarcar "Ocultar baixados".';
    emptyState.hidden = false;
    return;
  }

  emptyState.hidden = true;
  const frag = document.createDocumentFragment();
  visible.forEach((item, idx) => frag.appendChild(createMediaCard(item, idx)));
  mediaGrid.appendChild(frag);
}

// --- Favorites Rendering ---

function renderFavoritesSiteBar() {
  const siteCounts = new Map();
  const siteMeta = new Map();
  for (const fav of state.favorites) {
    siteCounts.set(fav.siteKey, (siteCounts.get(fav.siteKey) || 0) + 1);
    if (!siteMeta.has(fav.siteKey)) {
      siteMeta.set(fav.siteKey, {
        siteName: fav.siteName || fav.siteKey,
        iconUrl: fav.iconUrl || '',
        fallbackFaviconUrl: fav.fallbackFaviconUrl || '',
      });
    }
  }

  if (state.favSiteFilter !== 'all' && !siteCounts.has(state.favSiteFilter)) {
    state.favSiteFilter = 'all';
  }

  favSiteBar.replaceChildren();
  const allPill = document.createElement('button');
  allPill.type = 'button';
  allPill.className = `site-pill${state.favSiteFilter === 'all' ? ' is-active' : ''}`;
  allPill.textContent = `Todos os sites (${state.favorites.length})`;
  allPill.addEventListener('click', () => {
    state.favSiteFilter = 'all';
    renderFavorites();
  });
  favSiteBar.appendChild(allPill);

  for (const [key, count] of siteCounts.entries()) {
    const meta = siteMeta.get(key);
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = `site-pill${state.favSiteFilter === key ? ' is-active' : ''}`;
    const iconEl = createSiteIconImg(meta.iconUrl, meta.fallbackFaviconUrl, meta.siteName);
    if (iconEl) pill.appendChild(iconEl);
    const txt = document.createElement('span');
    txt.textContent = `${meta.siteName} (${count})`;
    pill.appendChild(txt);
    pill.addEventListener('click', () => {
      state.favSiteFilter = key;
      renderFavorites();
    });
    favSiteBar.appendChild(pill);
  }
}

function renderFavoritesControls() {
  const bySite = state.favSiteFilter === 'all'
    ? state.favorites
    : state.favorites.filter((f) => f.siteKey === state.favSiteFilter);

  let videos = 0;
  let audios = 0;
  let gifs = 0;
  let images = 0;
  let captures = 0;
  const collections = new Set();
  const tagCounts = new Map();

  for (const f of bySite) {
    if (f.kind === 'video') videos++;
    else if (f.kind === 'audio') audios++;
    else if (f.kind === 'gif') gifs++;
    else if (f.kind === 'post-capture') captures++;
    else images++;
    if (f.collection) collections.add(f.collection);
    for (const t of f.tags || []) {
      tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    }
  }

  favCountAllEl.textContent = String(bySite.length);
  favCountVideoEl.textContent = String(videos);
  if (favCountAudioEl) favCountAudioEl.textContent = String(audios);
  favCountGifEl.textContent = String(gifs);
  favCountImageEl.textContent = String(images);
  favCountCaptureEl.textContent = String(captures);

  const prevCol = state.favCollection;
  favCollectionSelect.replaceChildren();
  const optAll = document.createElement('option');
  optAll.value = '';
  optAll.textContent = 'Todas as coleções';
  favCollectionSelect.appendChild(optAll);
  for (const col of [...collections].sort()) {
    const opt = document.createElement('option');
    opt.value = col;
    opt.textContent = col;
    if (col === prevCol) opt.selected = true;
    favCollectionSelect.appendChild(opt);
  }

  favTagsBar.replaceChildren();
  if (tagCounts.size > 0) {
    favTagsBar.hidden = false;
    for (const [tag, count] of [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `tag-pill${state.favTagFilter === tag ? ' is-active' : ''}`;
      btn.textContent = `#${tag} (${count})`;
      btn.addEventListener('click', () => {
        state.favTagFilter = state.favTagFilter === tag ? '' : tag;
        renderFavorites();
      });
      favTagsBar.appendChild(btn);
    }
  } else {
    favTagsBar.hidden = true;
  }
}

function createFavoriteCard(fav, visibleIndex) {
  const card = document.createElement('article');
  card.className = 'media-card';
  card.setAttribute('role', 'listitem');

  const stage = document.createElement('div');
  stage.className = 'card-stage';
  stage.addEventListener('click', () => openLightbox(visibleIndex, 'favorites'));

  const previewSrc = fav.thumbDataUrl || fav.previewUrl || (fav.kind === 'image' || fav.kind === 'post-capture' ? fav.mediaUrl : '');
  const isAvFavPreview =
    (U.isVideoUrlLike ? U.isVideoUrlLike(previewSrc, '') : (previewSrc.includes('.m3u8') || previewSrc.endsWith('.mp4'))) ||
    (U.isAudioUrlLike ? U.isAudioUrlLike(previewSrc, '') : false);
  if (previewSrc && !isAvFavPreview && !previewSrc.startsWith('blob:')) {
    const img = document.createElement('img');
    img.className = 'card-thumb';
    img.loading = 'lazy';
    img.alt = fav.title;
    attachImageWithFallback(img, previewSrc, fav.pageUrl || '', () => img.replaceWith(buildFallbackNode(fav)));
    stage.appendChild(img);
  } else {
    stage.appendChild(buildFallbackNode(fav));
  }

  const originBadge = document.createElement('span');
  originBadge.className = 'card-site-origin';
  const siteIcon = createSiteIconImg(fav.iconUrl, fav.fallbackFaviconUrl, fav.siteName);
  if (siteIcon) originBadge.appendChild(siteIcon);
  const siteTxt = document.createElement('span');
  siteTxt.textContent = fav.siteName || fav.siteKey;
  originBadge.appendChild(siteTxt);
  stage.appendChild(originBadge);

  if (fav.kind === 'video' || fav.kind === 'audio') {
    stage.appendChild(buildPlayIcon());
    const durText = U.formatDuration(fav.durationMs);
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
  kindEl.textContent = getKindLabel(fav.kind);

  const specsParts = [];
  const dims = U.formatDimensions(fav.width, fav.height);
  if (dims) specsParts.push(dims);
  if (fav.collection) specsParts.push(fav.collection);
  const specsEl = document.createElement('span');
  specsEl.className = 'card-specs';
  specsEl.textContent = specsParts.join(' · ');
  meta.append(kindEl);
  meta.append(specsEl);

  const subEl = document.createElement('div');
  subEl.className = 'card-sub';

  subEl.textContent = fav.author ? `@${fav.author} — ${fav.title}` : fav.title;

  body.append(meta, subEl);

  if (fav.tags && fav.tags.length > 0) {
    const tagsEl = document.createElement('div');
    tagsEl.className = 'fav-card-tags';
    tagsEl.textContent = fav.tags.map((t) => `#${t}`).join(' ');
    body.appendChild(tagsEl);
  }

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  if (fav.pageUrl) {
    const openLink = document.createElement('a');
    openLink.className = 'card-mini-btn';
    openLink.href = fav.pageUrl;
    openLink.target = '_blank';
    openLink.rel = 'noopener noreferrer';
    openLink.textContent = 'Abrir ↗';
    openLink.title = fav.pageUrl;
    actions.appendChild(openLink);
  }

  const dlRecord = state.downloadedMap.get(fav.id);
  const isDone = isItemDownloaded(fav);
  const localAbsPath = (dlRecord?.localPath || fav.localPath || '').startsWith('/')
    ? (dlRecord?.localPath || fav.localPath)
    : '';
  const chromeDlId = dlRecord?.downloadId || fav.downloadId;

  if (chromeDlId || localAbsPath) {
    const showBtn = document.createElement('button');
    showBtn.type = 'button';
    showBtn.className = 'card-mini-btn';
    showBtn.textContent = 'Pasta';
    showBtn.title = fav.localPath || dlRecord?.localPath || 'Mostrar arquivo na pasta';
    showBtn.addEventListener('click', () => {
      if (localAbsPath) {
        ext.runtime.sendMessage({ type: 'HELPER_OPEN_FILE', path: localAbsPath });
      } else {
        ext.runtime.sendMessage({
          type: 'SHOW_DOWNLOAD_IN_FOLDER',
          downloadId: chromeDlId,
        });
      }
    });
    actions.appendChild(showBtn);
  }

  if (fav.mediaUrl || fav.pageUrl) {
    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = `card-download-btn${isDone ? ' is-done' : ''}`;
    dlBtn.textContent = isDone ? 'Baixado ✓' : 'Baixar';
    dlBtn.addEventListener('click', () => {
      downloadSingleItem(
        {
          id: fav.id,
          kind: fav.kind,
          engine: fav.engine || '',
          url: fav.mediaUrl || fav.pageUrl,
          postUrl: fav.pageUrl,
          pageUrl: fav.pageUrl,
          site: fav.siteDomain || fav.siteKey,
          author: fav.author,
          postId: fav.postId,
          ext: fav.ext,
          filename: fav.filename,
          sunoClipId: fav.sunoClipId || '',
          sunoEncrypted: Boolean(fav.sunoEncrypted),
        },
        dlBtn
      );
    });
    actions.appendChild(dlBtn);
  }

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'card-mini-btn';
  editBtn.textContent = 'Editar';
  editBtn.addEventListener('click', () => openFavoriteModal(fav.id));
  actions.appendChild(editBtn);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'card-mini-btn';
  delBtn.textContent = 'Remover';
  delBtn.addEventListener('click', async () => {
    await deleteFavorite(fav.id);
    await loadFavoritesAndDownloads();
    renderGallery();
    renderFavorites();
    showToast('Removido dos Favoritos.');
  });
  actions.appendChild(delBtn);

  body.appendChild(actions);
  card.append(stage, body);
  return card;
}

function renderFavorites() {
  renderFavoritesSiteBar();
  renderFavoritesControls();
  viewCountFavorites.textContent = String(state.favorites.length);

  const visible = getFilteredFavorites();
  favGrid.replaceChildren();

  if (visible.length === 0) {
    favEmptyState.hidden = false;
    return;
  }

  favEmptyState.hidden = true;
  const frag = document.createDocumentFragment();
  visible.forEach((fav, idx) => frag.appendChild(createFavoriteCard(fav, idx)));
  favGrid.appendChild(frag);
}

// --- Favorite Creation & Editing ---

async function buildFavoriteRecordFromGalleryItem(item) {
  const siteInfo = Sites.resolveSiteInfo(item.postUrl || item.site || state.pageUrl || item.url);
  const pageSiteInfo = state.pageUrl ? Sites.resolveSiteInfo(state.pageUrl) : null;
  const sameDomain = Boolean(
    state.pageFaviconUrl &&
    pageSiteInfo &&
    pageSiteInfo.siteDomain &&
    pageSiteInfo.siteDomain === siteInfo.siteDomain
  );
  const fallbackFaviconUrl = sameDomain
    ? state.pageFaviconUrl
    : siteInfo.fallbackFaviconUrl;
  const previewSrc = item.previewUrl || item.posterUrl || (item.kind === 'image' ? item.url : '');
  const thumbDataUrl = previewSrc && previewSrc.startsWith('data:image/')
    ? previewSrc
    : await generateOfflineThumbnail(previewSrc, 480);

  const dlRecord = state.downloadedMap.get(item.id);
  return {
    id: item.id,
    kind: item.source === 'post-capture' ? 'post-capture' : item.kind,
    engine: item.engine || '',
    ...siteInfo,
    fallbackFaviconUrl,
    pageUrl: item.postUrl || state.pageUrl || item.url,
    mediaUrl: getSelectedUrlForItem(item),
    previewUrl: previewSrc,
    thumbDataUrl,
    title: item.caption || item.filename || state.pageTitle || siteInfo.siteName,
    author: item.author || '',
    authorName: item.authorName || '',
    authorUrl: item.author
      ? (siteInfo.siteKey === 'x'
          ? `https://x.com/${item.author}`
          : siteInfo.siteKey === 'instagram'
            ? `https://www.instagram.com/${item.author}/`
            : '')
      : '',
    postId: item.postId || '',
    width: item.width || 0,
    height: item.height || 0,
    durationMs: item.durationMs || 0,
    ext: item.ext || '',
    filename: item.filename || '',
    sunoClipId: getSunoClipId(item),
    sunoEncrypted: Boolean(item.sunoEncrypted),
    tags: [],
    collection: 'Geral',
    downloaded: Boolean(dlRecord),
    downloadId: dlRecord?.downloadId || null,
    localPath: dlRecord?.localPath || '',
  };
}

async function toggleFavoriteFromItem(item, openEditorOnNew = false) {
  if (state.favoritesById.has(item.id)) {
    await deleteFavorite(item.id);
    await loadFavoritesAndDownloads();
    renderGallery();
    renderFavorites();
    showToast('Removido dos Favoritos.');
    return;
  }

  const record = await buildFavoriteRecordFromGalleryItem(item);
  const saved = await putFavorite(record);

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
  showToast('Salvo nos Favoritos ★', 'success');
  if (openEditorOnNew) openFavoriteModal(saved.id);
}

async function favoriteCurrentPage() {
  if (!state.pageUrl) return;
  const siteInfo = Sites.resolveSiteInfo(state.pageUrl);
  const primaryCandidate = state.items.find((i) => !i.isAuxiliary && (i.previewUrl || i.posterUrl || i.url));
  const previewSrc = primaryCandidate ? (primaryCandidate.previewUrl || primaryCandidate.posterUrl || primaryCandidate.url) : '';
  const thumbDataUrl = previewSrc ? await generateOfflineThumbnail(previewSrc, 480) : '';
  const pageId = `page:${U.normalizeUrlKey(state.pageUrl)}`;

  const saved = await putFavorite({
    id: pageId,
    kind: primaryCandidate?.kind || 'video',
    ...siteInfo,
    fallbackFaviconUrl: state.pageFaviconUrl || siteInfo.fallbackFaviconUrl,
    pageUrl: state.pageUrl,
    mediaUrl: primaryCandidate ? getSelectedUrlForItem(primaryCandidate) : '',
    previewUrl: previewSrc,
    thumbDataUrl,
    title: state.pageTitle || siteInfo.siteName,
    author: primaryCandidate?.author || '',
    width: primaryCandidate?.width || 0,
    height: primaryCandidate?.height || 0,
    durationMs: primaryCandidate?.durationMs || 0,
    ext: primaryCandidate?.ext || '',
    filename: primaryCandidate?.filename || '',
    tags: [siteInfo.siteKey],
    collection: 'Geral',
  });

  await loadFavoritesAndDownloads();
  renderFavorites();
  showToast('Página salva nos Favoritos ★', 'success');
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

  favModal.hidden = false;
}

function closeFavoriteModal() {
  favModal.hidden = true;
  state.editingFavId = null;
}

// --- Downloads (Custom PC Folder + Browser Downloads Fallback) ---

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

async function tryWriteToCustomFolder(segs, blobOrUrl, signal) {
  if (!state.customDirHandle) return null;
  const perm = await ensureDirPermission(state.customDirHandle, true);
  if (perm !== 'granted') return null;

  if (blobOrUrl instanceof Blob) {
    return await writeBlobToCustomDir(state.customDirHandle, segs.folders, segs.filename, blobOrUrl);
  }
  const res = await downloadUrlToCustomDir(state.customDirHandle, segs.folders, segs.filename, blobOrUrl, signal);
  return res?.ok ? res : null;
}

async function downloadViaLocalEngine(item, selectedVariant, chosenUrl, segs, btnEl, signal, extraOpts = {}) {
  const online = state.helper.online || (await checkHelperHealth(true));
  if (!online) {
    throw new Error('Motor local offline. Execute helper/install-service.sh para baixar ou recortar vídeos.');
  }

  const preset = selectedVariant?.preset || 'best';
  const height = Number(selectedVariant?.height) || 0;
  const audioOnly = Boolean(selectedVariant?.audioOnly) || preset === 'audio-mp3' || item?.kind === 'audio';
  const stem = (segs.filename || 'video').replace(/\.[a-z0-9]{2,5}$/i, '');

  const dlPayload = {
    type: 'HELPER_DOWNLOAD',
    url: chosenUrl,
    fallbackUrl: item.hlsUrl || '',
    preset,
    height,
    audioOnly,
    siteKey: segs.siteKey,
    author: item.author || '',
    filenameStem: stem,
    useCookies: state.settings.useBrowserCookies,
    settings: state.settings,
  };
  if (extraOpts.clipStart !== undefined && extraOpts.clipEnd !== undefined) {
    dlPayload.clipStart = extraOpts.clipStart;
    dlPayload.clipEnd = extraOpts.clipEnd;
    if (extraOpts.directClip) dlPayload.directClip = true;
  }

  const startRes = await ext.runtime.sendMessage(dlPayload);

  if (!startRes?.ok || !startRes.jobId) {
    throw new Error(startRes?.error || 'Falha ao iniciar download no motor local.');
  }

  const jobId = startRes.jobId;
  if (btnEl) btnEl.classList.add('is-progress');

  while (true) {
    if (signal?.aborted) {
      await ext.runtime.sendMessage({ type: 'HELPER_CANCEL_JOB', jobId }).catch(() => {});
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    await new Promise((r) => setTimeout(r, 550));
    const poll = await ext.runtime.sendMessage({
      type: 'HELPER_JOB_STATUS',
      jobId,
      itemId: item.id,
      url: chosenUrl,
      siteKey: segs.siteKey,
      skipRecord: Boolean(extraOpts.skipRecord),
    }).catch(() => null);

    if (!poll?.ok || !poll.job) {
      throw new Error(poll?.error || 'Erro ao consultar progresso no motor local.');
    }

    const job = poll.job;
    if (job.status === 'downloading') {
      if (btnEl) btnEl.textContent = job.stageLabel || `${Math.round(job.percent || 0)}%`;
    } else if (job.status === 'merging') {
      if (btnEl) btnEl.textContent = 'Mesclando...';
    } else if (job.status === 'done') {
      return job;
    } else if (job.status === 'cancelled') {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    } else if (job.status === 'error') {
      throw new Error(job.error || 'yt-dlp falhou ao processar este vídeo.');
    }
  }
}

async function downloadClipItem(item, clipStart, clipEnd, cutBtn) {
  const selectedVariant = getSelectedVariantForItem(item);
  const chosenUrl = getSelectedUrlForItem(item);
  if (!chosenUrl || chosenUrl.startsWith('blob:') || chosenUrl.includes('.m3u8')) {
    showToast('Recorte requer uma URL MP4 direta ou um site compatível com o Motor Local.', 'error');
    return false;
  }

  const startNum = Number(clipStart);
  const endNum = Number(clipEnd);
  if (!Number.isFinite(startNum) || !Number.isFinite(endNum) || endNum - startNum < 0.5) {
    showToast('Defina um trecho válido (mínimo 0,5 segundo entre início e fim).', 'error');
    return false;
  }

  const origText = cutBtn ? cutBtn.textContent : '✂ Baixar trecho';
  if (cutBtn) {
    cutBtn.disabled = true;
    cutBtn.textContent = 'Recortando...';
  }

  if (item.sunoEncrypted) {
    // Local engine can only read plain URLs, so hand the trimming to the full
    // download instead of shipping the raw protected bytes to ffmpeg.
    showToast('Recorte indisponível para esta faixa: baixando o áudio completo.', 'info');
    const ok = await downloadSingleItem(item, cutBtn, null);
    if (cutBtn && !ok) {
      cutBtn.disabled = false;
      cutBtn.classList.remove('is-progress');
      cutBtn.textContent = origText;
    }
    return ok;
  }

  try {
    const extOverride = selectedVariant?.ext || item.ext || 'mp4';
    const adjustedFilename = selectedVariant?.ext && item.filename
      ? item.filename.replace(/\.[a-z0-9]{2,5}$/i, `.${selectedVariant.ext}`)
      : item.filename;
    const isYtDlp = isYtDlpItem(item, selectedVariant);
    const segs = U.buildDownloadSegments(
      { ...item, url: chosenUrl, ext: extOverride, filename: adjustedFilename },
      {
        baseSubfolder: state.settings.baseSubfolder,
        organizeBySite: state.settings.organizeBySite,
        organizeByAuthor: state.settings.organizeByAuthor,
        useCustomRoot: false,
      }
    );

    const job = await downloadViaLocalEngine(
      item,
      selectedVariant,
      chosenUrl,
      segs,
      cutBtn,
      null,
      {
        clipStart: startNum,
        clipEnd: endNum,
        directClip: !isYtDlp,
        skipRecord: true,
      }
    );

    if (cutBtn) {
      cutBtn.disabled = false;
      cutBtn.classList.remove('is-progress');
      cutBtn.textContent = 'Trecho salvo ✓';
      setTimeout(() => {
        if (cutBtn.isConnected) cutBtn.textContent = origText;
      }, 2600);
    }
    showToast(`Trecho salvo em Downloads/${job.relativePath || job.filename}`, 'success');
    return true;
  } catch (err) {
    if (cutBtn) {
      cutBtn.disabled = false;
      cutBtn.classList.remove('is-progress');
      cutBtn.textContent = origText;
    }
    showToast(String(err?.message || err), 'error');
    return false;
  }
}

async function downloadSingleItem(item, btnEl, signal) {
  const selectedVariant = getSelectedVariantForItem(item);
  const chosenUrl = getSelectedUrlForItem(item);
  if (!chosenUrl) {
    showToast('URL da mídia indisponível.', 'error');
    return false;
  }

  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = 'Baixando...';
  }

  try {
    const extOverride = selectedVariant?.ext || item.ext;
    const adjustedFilename = selectedVariant?.ext && item.filename
      ? item.filename.replace(/\.[a-z0-9]{2,5}$/i, `.${selectedVariant.ext}`)
      : item.filename;

    const useYtDlp = isYtDlpItem(item, selectedVariant);
    let segs = U.buildDownloadSegments(
      { ...item, url: chosenUrl, ext: extOverride, filename: adjustedFilename },
      {
        baseSubfolder: state.settings.baseSubfolder,
        organizeBySite: state.settings.organizeBySite,
        organizeByAuthor: state.settings.organizeByAuthor,
        useCustomRoot: !useYtDlp && Boolean(state.customDirHandle),
      }
    );

    let recordedPath = segs.relativePath;
    let downloadId = null;

    if (useYtDlp) {
      const job = await downloadViaLocalEngine(item, selectedVariant, chosenUrl, segs, btnEl, signal);
      recordedPath = job.outputPath || job.relativePath || segs.relativePath;
      if (btnEl) btnEl.classList.remove('is-progress');
      showToast(`Salvo em Downloads/${job.relativePath || recordedPath}`, 'success');
    } else if (item.sunoEncrypted) {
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
      const blob = dataUrlToBlob(decrypted.dataUrl);
      const customRes = await tryWriteToCustomFolder(segs, blob, signal);
      if (customRes) {
        recordedPath = `${state.customDirHandle.name}/${customRes.writtenPath}`;
      } else if (B.isFirefox()) {
        const dlRes = await ext.runtime.sendMessage({
          type: 'DOWNLOAD_MEDIA',
          url: decrypted.dataUrl,
          item: { ...item, ext: decrypted.ext, filename: segs.filename, sunoClipId: '', sunoEncrypted: false },
          settings: state.settings,
          saveAs: state.settings.saveAs,
        });
        if (!dlRes?.ok) throw new Error(dlRes?.error || 'Falha no download.');
        downloadId = dlRes.downloadId;
        recordedPath = dlRes.filename;
      } else {
        const objUrl = URL.createObjectURL(blob);
        const dlRes = await ext.runtime.sendMessage({
          type: 'DOWNLOAD_MEDIA',
          url: objUrl,
          item: { ...item, ext: decrypted.ext, filename: segs.filename, sunoClipId: '', sunoEncrypted: false },
          settings: state.settings,
          saveAs: state.settings.saveAs,
        });
        if (!dlRes?.ok) {
          try { URL.revokeObjectURL(objUrl); } catch { /* ignore */ }
          throw new Error(dlRes?.error || 'Falha no download.');
        }
        trackUiBlobUrl(dlRes.downloadId, objUrl);
        downloadId = dlRes.downloadId;
        recordedPath = dlRes.filename;
      }
    } else if (chosenUrl.startsWith('blob:')) {
      const resp = await ext.tabs.sendMessage(state.tabId, {
        type: 'FETCH_BLOB_DATA_URL',
        url: chosenUrl,
        filename: segs.filename,
      });
      if (!resp?.ok) throw new Error(resp?.error || 'Não foi possível ler URL blob da página.');
      if (!resp.directTriggered && resp.dataUrl) {
        const customRes = await tryWriteToCustomFolder(segs, resp.dataUrl, signal);
        if (customRes) {
          recordedPath = `${state.customDirHandle.name}/${customRes.writtenPath}`;
        } else {
          const dlRes = await ext.runtime.sendMessage({
            type: 'DOWNLOAD_MEDIA',
            url: resp.dataUrl,
            item,
            settings: state.settings,
            saveAs: state.settings.saveAs,
          });
          if (!dlRes?.ok) throw new Error(dlRes?.error || 'Falha no download.');
          downloadId = dlRes.downloadId;
          recordedPath = dlRes.filename;
        }
      }
    } else if (chosenUrl.includes('.m3u8')) {
      const hls = await downloadHlsToBlob(chosenUrl, {
        signal,
        onProgress: (done, total) => {
          if (btnEl) btnEl.textContent = `${done}/${total}`;
        },
      });
      if (hls.hasSeparateAudio) {
        showToast('Aviso: este stream HLS tem faixa de áudio separada; baixando trilha de vídeo.', 'info');
      }
      const patchedSegs = U.buildDownloadSegments(
        { ...item, ext: hls.ext, filename: (item.filename || 'video').replace(/\.[a-z0-9]+$/i, `.${hls.ext}`) },
        {
          baseSubfolder: state.settings.baseSubfolder,
          organizeBySite: state.settings.organizeBySite,
          organizeByAuthor: state.settings.organizeByAuthor,
          useCustomRoot: Boolean(state.customDirHandle),
        }
      );
      const customRes = await tryWriteToCustomFolder(patchedSegs, hls.blob, signal);
      if (customRes) {
        recordedPath = `${state.customDirHandle.name}/${customRes.writtenPath}`;
      } else {
        const objUrl = URL.createObjectURL(hls.blob);
        const dlRes = await ext.runtime.sendMessage({
          type: 'DOWNLOAD_MEDIA',
          url: objUrl,
          item: { ...item, ext: hls.ext, filename: patchedSegs.filename },
          settings: state.settings,
          saveAs: state.settings.saveAs,
        });
        if (!dlRes?.ok) {
          try { URL.revokeObjectURL(objUrl); } catch { /* ignore */ }
          throw new Error(dlRes?.error || 'Falha no download HLS.');
        }
        trackUiBlobUrl(dlRes.downloadId, objUrl);
        downloadId = dlRes.downloadId;
        recordedPath = dlRes.filename;
      }
    } else {
      const customRes = await tryWriteToCustomFolder(segs, chosenUrl, signal);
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
        if (!dlRes?.ok) throw new Error(dlRes?.error || 'Falha ao iniciar download.');
        downloadId = dlRes.downloadId;
        recordedPath = dlRes.filename;
      }
    }

    const dlEntry = await recordDownload({
      id: item.id,
      url: chosenUrl,
      siteKey: segs.siteKey,
      filename: segs.filename,
      localPath: recordedPath,
      downloadId,
      downloadedAt: Date.now(),
    });
    if (dlEntry) state.downloadedMap.set(item.id, dlEntry);

    if (btnEl) {
      btnEl.disabled = false;
      btnEl.classList.remove('is-progress');
      btnEl.textContent = 'Baixado ✓';
      btnEl.classList.add('is-done');
    }
    if (state.favoritesById.has(item.id)) {
      await loadFavoritesAndDownloads();
      if (state.view === 'favorites') renderFavorites();
    }
    return true;
  } catch (err) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.classList.remove('is-progress');
      btnEl.textContent = 'Baixar';
    }
    if (err?.name === 'AbortError') return false;
    showToast(String(err?.message || err), 'error');
    return false;
  }
}

async function runBatchDownload(items) {
  const downloadable = items.filter((it) => !(it.needsResolve && !it.hlsUrl));
  if (downloadable.length === 0) {
    showToast('Nenhuma mídia pronta para download.', 'error');
    return;
  }

  if (state.batchAbortController) state.batchAbortController.abort();
  const controller = new AbortController();
  state.batchAbortController = controller;

  progressWrap.hidden = false;
  let completed = 0;
  let succeeded = 0;

  for (const item of downloadable) {
    if (controller.signal.aborted) break;
    progressText.textContent = `Baixando ${completed + 1} de ${downloadable.length}...`;
    progressFill.style.width = `${Math.round((completed / downloadable.length) * 100)}%`;

    const cardBtn = mediaGrid.querySelector(`.media-card[data-id="${CSS.escape(item.id)}"] .card-download-btn`);
    const ok = await downloadSingleItem(item, cardBtn, controller.signal);
    if (ok) succeeded++;
    completed++;
    progressFill.style.width = `${Math.round((completed / downloadable.length) * 100)}%`;

    if (!controller.signal.aborted && completed < downloadable.length) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  state.batchAbortController = null;
  progressWrap.hidden = true;
  showToast(
    controller.signal.aborted
      ? `Lote cancelado (${succeeded} baixados).`
      : `Concluído: ${succeeded} de ${downloadable.length} baixados.`,
    succeeded > 0 ? 'success' : 'info'
  );
}

// --- Lightbox ---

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

function renderPosterWithOverlay(item, labelText, clickable, onClickHandler) {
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
  const isVideoOverlayPreview = U.isVideoUrlLike
    ? U.isVideoUrlLike(imgSrc, '')
    : imgSrc.includes('.m3u8');

  if (imgSrc && !isVideoOverlayPreview && !imgSrc.startsWith('blob:')) {
    const img = document.createElement('img');
    img.alt = item.caption || item.title || getKindLabel(item.kind);
    attachImageWithFallback(img, imgSrc, item.postUrl || item.pageUrl || state.pageUrl, () => img.replaceWith(buildFallbackNode(item)));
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
    stage.appendChild(btn);
  }

  lbMediaHost.appendChild(stage);
}

function mountCustomVideoPlayer(item, { videoSrc = '', audioSrc = '', hlsUrl = '', mode = 'direct' }) {
  const wrap = document.createElement('div');
  wrap.className = 'lb-player-wrap';

  const vid = document.createElement('video');
  if (item.posterUrl || item.previewUrl || item.thumbDataUrl) {
    vid.poster = item.posterUrl || item.previewUrl || item.thumbDataUrl;
  }
  vid.autoplay = true;
  vid.playsInline = true;
  vid.preload = 'auto';
  wrap.appendChild(vid);

  let hlsInstance = null;
  let audio = null;
  if (mode === 'hls' && hlsUrl && typeof window.Hls === 'function' && window.Hls.isSupported()) {
    hlsInstance = new window.Hls({
      enableWorker: false,
      lowLatencyMode: false,
      backBufferLength: 30,
      maxBufferLength: 20,
    });
    hlsInstance.loadSource(hlsUrl);
    hlsInstance.attachMedia(vid);
  } else {
    vid.src = hlsUrl || videoSrc;
  }

  if (mode === 'av-sync' && audioSrc) {
    audio = document.createElement('audio');
    audio.src = audioSrc;
    audio.preload = 'auto';
    audio.volume = 1;
  }

  const audioTarget = audio || vid;
  const listeners = [];
  const on = (el, ev, fn, opts) => {
    el.addEventListener(ev, fn, opts);
    listeners.push(() => el.removeEventListener(ev, fn, opts));
  };

  // --- Player Control Deck ---
  const deck = document.createElement('div');
  deck.className = 'lb-player-deck';

  // Timeline
  const timelineWrap = document.createElement('div');
  timelineWrap.className = 'lb-timeline-wrap';

  const track = document.createElement('div');
  track.className = 'lb-timeline-track';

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
  handleStart.title = 'Arrastar início do recorte';
  handleStart.hidden = true;

  const handleEnd = document.createElement('div');
  handleEnd.className = 'lb-trim-handle is-end';
  handleEnd.title = 'Arrastar fim do recorte';
  handleEnd.hidden = true;

  const hoverTooltip = document.createElement('div');
  hoverTooltip.className = 'lb-timeline-tooltip';
  hoverTooltip.hidden = true;

  track.append(bufferedEl, clipRangeEl, progressEl, thumbEl, handleStart, handleEnd);
  timelineWrap.append(track, hoverTooltip);

  // Controls Row
  const controlsRow = document.createElement('div');
  controlsRow.className = 'lb-controls-row';

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'lb-ctrl-btn is-primary';
  playBtn.title = 'Play / Pause (Espaço ou K)';
  playBtn.textContent = '⏸';

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'lb-ctrl-btn';
  stopBtn.title = 'Stop (parar e voltar ao início)';
  stopBtn.textContent = '⏹';

  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'lb-ctrl-btn';
  backBtn.title = 'Voltar segundos (J ou Shift+←)';

  const stepSelect = document.createElement('select');
  stepSelect.className = 'lb-step-select';
  stepSelect.setAttribute('aria-label', 'Salto em segundos');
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
  fwdBtn.title = 'Avançar segundos (L ou Shift+→)';

  const updateStepButtons = () => {
    const s = Number(state.settings.seekStepSec || 10);
    backBtn.textContent = `⏪ -${s}s`;
    fwdBtn.textContent = `+${s}s ⏩`;
  };
  updateStepButtons();

  const timeReadout = document.createElement('span');
  timeReadout.className = 'lb-time-readout';

  const speedBtn = document.createElement('button');
  speedBtn.type = 'button';
  speedBtn.className = 'lb-ctrl-btn';
  speedBtn.title = 'Velocidade de reprodução';
  speedBtn.textContent = '1×';

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'lb-ctrl-btn';
  muteBtn.title = 'Mudo / Som (M)';
  muteBtn.textContent = '🔊';

  const volSlider = document.createElement('input');
  volSlider.type = 'range';
  volSlider.className = 'lb-vol-slider';
  volSlider.min = '0';
  volSlider.max = '1';
  volSlider.step = '0.05';
  volSlider.value = '1';
  volSlider.setAttribute('aria-label', 'Volume');

  const fsBtn = document.createElement('button');
  fsBtn.type = 'button';
  fsBtn.className = 'lb-ctrl-btn';
  fsBtn.title = 'Tela cheia (F)';
  fsBtn.textContent = '⛶';

  const trimToggleBtn = document.createElement('button');
  trimToggleBtn.type = 'button';
  trimToggleBtn.className = 'lb-ctrl-btn';
  trimToggleBtn.title = 'Recortar e baixar apenas um trecho do vídeo';
  trimToggleBtn.textContent = '✂ Recortar';

  controlsRow.append(
    playBtn,
    stopBtn,
    backBtn,
    stepSelect,
    fwdBtn,
    timeReadout,
    speedBtn,
    muteBtn,
    volSlider,
    fsBtn,
    trimToggleBtn
  );

  // Trim Editor Bar
  const trimBar = document.createElement('div');
  trimBar.className = 'lb-trim-bar';
  trimBar.hidden = true;

  const startGroup = document.createElement('label');
  startGroup.className = 'lb-trim-group';
  const startLabel = document.createElement('span');
  startLabel.textContent = 'Início';
  const startInput = document.createElement('input');
  startInput.type = 'text';
  startInput.className = 'lb-trim-input';
  startInput.value = '00:00';
  startInput.title = 'Tempo inicial (MM:SS ou HH:MM:SS)';
  const markStartBtn = document.createElement('button');
  markStartBtn.type = 'button';
  markStartBtn.className = 'lb-ctrl-btn';
  markStartBtn.textContent = '[ Agora';
  markStartBtn.title = 'Marcar tempo atual como início (I)';
  startGroup.append(startLabel, startInput, markStartBtn);

  const endGroup = document.createElement('label');
  endGroup.className = 'lb-trim-group';
  const endLabel = document.createElement('span');
  endLabel.textContent = 'Fim';
  const endInput = document.createElement('input');
  endInput.type = 'text';
  endInput.className = 'lb-trim-input';
  endInput.value = '00:30';
  endInput.title = 'Tempo final (MM:SS ou HH:MM:SS)';
  const markEndBtn = document.createElement('button');
  markEndBtn.type = 'button';
  markEndBtn.className = 'lb-ctrl-btn';
  markEndBtn.textContent = 'Agora ]';
  markEndBtn.title = 'Marcar tempo atual como fim (O)';
  endGroup.append(endLabel, endInput, markEndBtn);

  const trimDurEl = document.createElement('span');
  trimDurEl.className = 'lb-trim-dur';

  const previewClipBtn = document.createElement('button');
  previewClipBtn.type = 'button';
  previewClipBtn.className = 'lb-ctrl-btn';
  previewClipBtn.textContent = '▶ Ver trecho';
  previewClipBtn.title = 'Reproduzir somente do início ao fim marcados';

  const resetTrimBtn = document.createElement('button');
  resetTrimBtn.type = 'button';
  resetTrimBtn.className = 'lb-ctrl-btn';
  resetTrimBtn.textContent = 'Limpar';

  const cutDlBtn = document.createElement('button');
  cutDlBtn.type = 'button';
  cutDlBtn.className = 'primary-btn lb-trim-cut-btn';
  cutDlBtn.textContent = '✂ Baixar trecho';

  trimBar.append(startGroup, endGroup, trimDurEl, previewClipBtn, resetTrimBtn, cutDlBtn);
  deck.append(timelineWrap, controlsRow, trimBar);
  wrap.appendChild(deck);

  // --- Player & Trim State ---
  let trimOpen = false;
  let trimInitialized = false;
  let previewingClip = false;
  let clipStartSec = 0;
  let clipEndSec = 30;
  const speeds = [1, 1.25, 1.5, 2, 0.75];
  let speedIdx = 0;

  const getKnownDuration = () => {
    if (Number.isFinite(vid.duration) && vid.duration > 0) return vid.duration;
    if (item.durationMs > 0) return item.durationMs / 1000;
    return 0;
  };

  const seekTo = (targetSec) => {
    const dur = getKnownDuration();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, targetSec) : targetSec);
    try {
      vid.currentTime = clamped;
    } catch {
      // ignore before metadata
    }
    if (audio) {
      try {
        audio.currentTime = clamped;
      } catch {
        // ignore before metadata
      }
    }
    updateProgressUi();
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
    trimDurEl.textContent = valid ? `Trecho: ${U.formatTimecode(span, span >= 3600)}` : 'Trecho inválido';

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
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    const forceHours = dur >= 3600;
    const curStr = U.formatTimecode(cur, forceHours);
    const durStr = dur > 0 ? U.formatTimecode(dur, forceHours) : '--:--';
    timeReadout.textContent = `${curStr} / ${durStr}`;

    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    progressEl.style.width = `${pct}%`;
    thumbEl.style.left = `${pct}%`;

    if (dur > 0 && vid.buffered && vid.buffered.length > 0) {
      try {
        const bufEnd = vid.buffered.end(vid.buffered.length - 1);
        bufferedEl.style.width = `${Math.max(0, Math.min(100, (bufEnd / dur) * 100))}%`;
      } catch {
        // ignore
      }
    }
  };

  const syncPlayBtn = () => {
    playBtn.textContent = vid.paused ? '▶' : '⏸';
  };

  const syncMuteUi = () => {
    muteBtn.textContent = audioTarget.muted || audioTarget.volume === 0 ? '🔇' : '🔊';
  };

  const togglePlay = () => {
    previewingClip = false;
    if (vid.paused) vid.play().catch(() => {});
    else vid.pause();
  };

  const stopPlayback = () => {
    previewingClip = false;
    vid.pause();
    if (audio) audio.pause();
    seekTo(trimOpen && clipStartSec > 0 ? clipStartSec : 0);
    syncPlayBtn();
  };

  const seekBy = (deltaSec) => {
    previewingClip = false;
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    seekTo(cur + deltaSec);
  };

  const toggleMute = () => {
    audioTarget.muted = !audioTarget.muted;
    syncMuteUi();
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    } else if (wrap.requestFullscreen) {
      wrap.requestFullscreen().catch(() => vid.requestFullscreen?.());
    } else {
      vid.requestFullscreen?.();
    }
  };

  const markIn = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    clipStartSec = Math.max(0, cur);
    if (clipEndSec <= clipStartSec + 0.5) {
      clipEndSec = dur > 0 ? Math.min(dur, clipStartSec + 30) : clipStartSec + 30;
    }
    updateTrimUi();
  };

  const markOut = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    clipEndSec = dur > 0 ? Math.min(dur, cur) : cur;
    if (clipEndSec <= clipStartSec + 0.5) {
      clipStartSec = Math.max(0, clipEndSec - 10);
    }
    updateTrimUi();
  };

  // --- Timeline & Trim Pointer Drag ---
  let dragMode = null; // 'seek' | 'start' | 'end'
  const secFromPointer = (clientX) => {
    const rect = track.getBoundingClientRect();
    const ratio = rect.width > 0 ? Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) : 0;
    return ratio * getKnownDuration();
  };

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
    if (getKnownDuration() <= 0) return;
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
      seekTo(t);
    } else if (dragMode === 'start') {
      clipStartSec = Math.max(0, Math.min(t, clipEndSec - 0.5));
      seekTo(clipStartSec);
      updateTrimUi();
    } else if (dragMode === 'end') {
      clipEndSec = Math.min(dur, Math.max(t, clipStartSec + 0.5));
      seekTo(clipEndSec);
      updateTrimUi();
    }
  });
  on(timelineWrap, 'pointerup', () => {
    dragMode = null;
  });
  on(timelineWrap, 'pointerleave', () => {
    if (!dragMode) hoverTooltip.hidden = true;
  });

  // --- Wire UI Control Handlers ---
  on(vid, 'click', togglePlay);
  on(vid, 'dblclick', toggleFullscreen);
  on(playBtn, 'click', togglePlay);
  on(stopBtn, 'click', stopPlayback);
  on(backBtn, 'click', () => seekBy(-Number(state.settings.seekStepSec || 10)));
  on(fwdBtn, 'click', () => seekBy(Number(state.settings.seekStepSec || 10)));
  on(stepSelect, 'change', () => {
    const nextStep = Number(stepSelect.value) || 10;
    state.settings.seekStepSec = nextStep;
    ext.storage.local.set({ seekStepSec: nextStep });
    updateStepButtons();
  });
  on(speedBtn, 'click', () => {
    speedIdx = (speedIdx + 1) % speeds.length;
    const rate = speeds[speedIdx];
    vid.playbackRate = rate;
    if (audio) audio.playbackRate = rate;
    speedBtn.textContent = `${rate}×`;
  });
  on(muteBtn, 'click', toggleMute);
  on(volSlider, 'input', () => {
    const val = parseFloat(volSlider.value);
    audioTarget.volume = Number.isFinite(val) ? val : 1;
    if (audioTarget.volume > 0 && audioTarget.muted) audioTarget.muted = false;
    syncMuteUi();
  });
  on(fsBtn, 'click', toggleFullscreen);

  on(trimToggleBtn, 'click', () => {
    trimOpen = !trimOpen;
    trimBar.hidden = !trimOpen;
    trimToggleBtn.classList.toggle('is-active', trimOpen);
    wrap.classList.toggle('is-trim-open', trimOpen);
    if (trimOpen && !trimInitialized) {
      trimInitialized = true;
      const dur = getKnownDuration();
      const cur = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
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
    vid.play().catch(() => {});
  });

  on(resetTrimBtn, 'click', () => {
    previewingClip = false;
    const dur = getKnownDuration();
    clipStartSec = 0;
    clipEndSec = dur > 0 ? dur : 30;
    updateTrimUi();
  });

  on(cutDlBtn, 'click', () => {
    downloadClipItem(item, clipStartSec, clipEndSec, cutDlBtn);
  });

  // --- Video & Audio Sync Events ---
  const syncAudioAndPlay = () => {
    if (!audio) return;
    if (Math.abs((audio.currentTime || 0) - (vid.currentTime || 0)) > 0.25) {
      try {
        audio.currentTime = vid.currentTime || 0;
      } catch {
        // ignore before metadata
      }
    }
    if (!vid.paused && audio.paused) {
      audio.play().catch(() => {});
    }
  };

  on(vid, 'loadedmetadata', () => {
    updateProgressUi();
    updateTrimUi();
  });
  on(vid, 'progress', updateProgressUi);
  on(vid, 'play', () => {
    syncPlayBtn();
    syncAudioAndPlay();
  });
  on(vid, 'playing', () => {
    syncPlayBtn();
    syncAudioAndPlay();
  });
  on(vid, 'pause', () => {
    syncPlayBtn();
    if (audio && !audio.paused) audio.pause();
  });
  on(vid, 'waiting', () => {
    if (audio && !audio.paused) audio.pause();
  });
  on(vid, 'seeking', () => {
    if (!audio) return;
    try {
      audio.currentTime = vid.currentTime || 0;
    } catch {
      // ignore
    }
  });
  on(vid, 'seeked', () => {
    if (audio) {
      try {
        audio.currentTime = vid.currentTime || 0;
      } catch {
        // ignore
      }
      if (!vid.paused) audio.play().catch(() => {});
    }
    updateProgressUi();
  });
  on(vid, 'ratechange', () => {
    if (audio) audio.playbackRate = vid.playbackRate || 1;
  });
  on(vid, 'ended', () => {
    previewingClip = false;
    syncPlayBtn();
    if (audio) audio.pause();
  });
  on(vid, 'timeupdate', () => {
    updateProgressUi();
    if (previewingClip && vid.currentTime >= clipEndSec) {
      previewingClip = false;
      vid.pause();
      if (audio) audio.pause();
      return;
    }
    if (audio && !vid.paused) {
      const diff = Math.abs((audio.currentTime || 0) - (vid.currentTime || 0));
      if (diff > 0.35) {
        try {
          audio.currentTime = vid.currentTime || 0;
        } catch {
          // ignore
        }
      }
    }
  });

  if (audio) {
    on(audio, 'error', () => {
      showToast('Faixa de áudio temporariamente indisponível para prévia.', 'error');
    });
  }

  const triggerStreamReloadOverlay = () => {
    if (!lightbox.hidden && state.lightboxItemId === item.id) {
      cleanupLightboxMedia();
      if (mode !== 'direct') {
        renderPosterWithOverlay(item, 'Stream expirado — recarregar player', true, () => {
          item.previewStream = null;
          probeYtDlpItem(item, true);
          renderPosterWithOverlay(item, 'Carregando player...', false);
        });
      } else {
        renderPosterWithOverlay(item, 'Erro ao carregar vídeo', false);
      }
    }
  };

  if (hlsInstance) {
    let recoverAttempts = 0;
    hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, () => {
      updateProgressUi();
      updateTrimUi();
      vid.play().catch(() => {});
    });
    hlsInstance.on(window.Hls.Events.ERROR, (_ev, data) => {
      if (!data || !data.fatal) return;
      if (recoverAttempts < 1) {
        recoverAttempts++;
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
          hlsInstance.recoverMediaError();
          return;
        }
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          hlsInstance.startLoad();
          return;
        }
      }
      triggerStreamReloadOverlay();
    });
  }

  on(vid, 'error', () => {
    if (hlsInstance) return; // Handled via Hls.Events.ERROR
    triggerStreamReloadOverlay();
  });

  updateProgressUi();
  updateTrimUi();

  state.activeLightboxVideoCtrl = {
    togglePlay,
    stop: stopPlayback,
    seekBy,
    toggleMute,
    toggleFullscreen,
    markIn,
    markOut,
    isTrimOpen: () => trimOpen,
  };

  state.activeLightboxCleanup = () => {
    for (const unsub of listeners) unsub();
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch {
        // ignore
      }
      hlsInstance = null;
    }
    try {
      vid.pause();
      vid.removeAttribute('src');
      vid.load();
    } catch {
      // ignore
    }
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // ignore
      }
    }
  };

  lbMediaHost.appendChild(wrap);
}

function mountCustomAudioPlayer(item, audioSrc) {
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
  const coverSrc = item.posterUrl || item.previewUrl || item.thumbDataUrl || '';
  if (coverSrc && !(U.isVideoUrlLike?.(coverSrc)) && !(U.isAudioUrlLike?.(coverSrc))) {
    const img = document.createElement('img');
    img.alt = item.caption || item.title || 'Capa da música';
    attachImageWithFallback(img, coverSrc, item.postUrl || item.pageUrl || state.pageUrl, () => {
      img.replaceWith(buildFallbackNode({ ...item, kind: 'audio' }));
    });
    coverWrap.appendChild(img);
  } else {
    coverWrap.appendChild(buildFallbackNode({ ...item, kind: 'audio' }));
  }

  const info = document.createElement('div');
  info.className = 'lb-music-info';

  const titleEl = document.createElement('h3');
  titleEl.className = 'lb-music-title';
  titleEl.textContent = item.caption || item.title || item.filename || 'Faixa de áudio';

  const artistEl = document.createElement('div');
  artistEl.className = 'lb-music-artist';
  if (item.authorName && item.author) {
    artistEl.textContent = `${item.authorName} (@${item.author})`;
  } else if (item.author) {
    artistEl.textContent = `@${item.author}`;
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
  metaLine.textContent = item.tags || (item.ext ? item.ext.toUpperCase() : 'ÁUDIO');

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
  handleStart.hidden = true;
  const handleEnd = document.createElement('div');
  handleEnd.className = 'lb-trim-handle is-end';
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
  playBtn.title = 'Play / Pause (Espaço ou K)';
  playBtn.textContent = '⏸';

  const stopBtn = document.createElement('button');
  stopBtn.type = 'button';
  stopBtn.className = 'lb-ctrl-btn';
  stopBtn.title = 'Stop';
  stopBtn.textContent = '⏹';

  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'lb-ctrl-btn';

  const stepSelect = document.createElement('select');
  stepSelect.className = 'lb-step-select';
  stepSelect.setAttribute('aria-label', 'Salto em segundos');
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

  const updateStepButtons = () => {
    const s = Number(state.settings.seekStepSec || 10);
    backBtn.textContent = `⏪ -${s}s`;
    fwdBtn.textContent = `+${s}s ⏩`;
  };
  updateStepButtons();

  const timeReadout = document.createElement('span');
  timeReadout.className = 'lb-time-readout';

  const speedBtn = document.createElement('button');
  speedBtn.type = 'button';
  speedBtn.className = 'lb-ctrl-btn';
  speedBtn.textContent = '1×';

  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.className = 'lb-ctrl-btn';
  muteBtn.textContent = '🔊';

  const volSlider = document.createElement('input');
  volSlider.type = 'range';
  volSlider.className = 'lb-vol-slider';
  volSlider.min = '0';
  volSlider.max = '1';
  volSlider.step = '0.05';
  volSlider.value = '1';
  volSlider.setAttribute('aria-label', 'Volume');

  const trimToggleBtn = document.createElement('button');
  trimToggleBtn.type = 'button';
  trimToggleBtn.className = 'lb-ctrl-btn';
  trimToggleBtn.textContent = '✂ Recortar';

  controlsRow.append(playBtn, stopBtn, backBtn, stepSelect, fwdBtn, timeReadout, speedBtn, muteBtn, volSlider, trimToggleBtn);

  const trimBar = document.createElement('div');
  trimBar.className = 'lb-trim-bar';
  trimBar.hidden = true;
  const startGroup = document.createElement('label');
  startGroup.className = 'lb-trim-group';
  const startLabel = document.createElement('span');
  startLabel.textContent = 'Início';
  const startInput = document.createElement('input');
  startInput.type = 'text';
  startInput.className = 'lb-trim-input';
  startInput.value = '00:00';
  const markStartBtn = document.createElement('button');
  markStartBtn.type = 'button';
  markStartBtn.className = 'lb-ctrl-btn';
  markStartBtn.textContent = '[ Agora';
  startGroup.append(startLabel, startInput, markStartBtn);

  const endGroup = document.createElement('label');
  endGroup.className = 'lb-trim-group';
  const endLabel = document.createElement('span');
  endLabel.textContent = 'Fim';
  const endInput = document.createElement('input');
  endInput.type = 'text';
  endInput.className = 'lb-trim-input';
  endInput.value = '00:30';
  const markEndBtn = document.createElement('button');
  markEndBtn.type = 'button';
  markEndBtn.className = 'lb-ctrl-btn';
  markEndBtn.textContent = 'Agora ]';
  endGroup.append(endLabel, endInput, markEndBtn);

  const trimDurEl = document.createElement('span');
  trimDurEl.className = 'lb-trim-dur';
  const cutDlBtn = document.createElement('button');
  cutDlBtn.type = 'button';
  cutDlBtn.className = 'primary-btn lb-trim-cut-btn';
  cutDlBtn.textContent = '✂ Baixar trecho MP3';
  trimBar.append(startGroup, endGroup, trimDurEl, cutDlBtn);
  deck.append(timelineWrap, controlsRow, trimBar);
  wrap.appendChild(deck);

  let trimOpen = false;
  let trimInitialized = false;
  let clipStartSec = 0;
  let clipEndSec = 30;
  const speeds = [1, 1.25, 1.5, 2, 0.75];
  let speedIdx = 0;

  const getKnownDuration = () => {
    if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) return audioEl.duration;
    if (item.durationMs > 0) return item.durationMs / 1000;
    return 0;
  };

  const updateProgressUi = () => {
    const dur = getKnownDuration();
    const cur = Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
    const forceHours = dur >= 3600;
    timeReadout.textContent = `${U.formatTimecode(cur, forceHours)} / ${dur > 0 ? U.formatTimecode(dur, forceHours) : '--:--'}`;
    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
    progressEl.style.width = `${pct}%`;
    thumbEl.style.left = `${pct}%`;
  };

  const updateTrimUi = () => {
    const dur = getKnownDuration();
    const forceHours = dur >= 3600;
    if (document.activeElement !== startInput) startInput.value = U.formatTimecode(clipStartSec, forceHours);
    if (document.activeElement !== endInput) endInput.value = U.formatTimecode(clipEndSec, forceHours);
    const span = clipEndSec - clipStartSec;
    const valid = span >= 0.5 && clipStartSec >= 0 && (dur <= 0 || clipEndSec <= dur + 0.5);
    cutDlBtn.disabled = !valid || cutDlBtn.classList.contains('is-progress');
    trimDurEl.textContent = valid ? `Trecho: ${U.formatTimecode(span, span >= 3600)}` : 'Trecho inválido';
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

  const seekTo = (sec) => {
    const dur = getKnownDuration();
    try { audioEl.currentTime = Math.max(0, dur > 0 ? Math.min(dur, sec) : sec); } catch { /* ignore */ }
    updateProgressUi();
  };
  const seekBy = (deltaSec) => seekTo((Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0) + deltaSec);
  const togglePlay = () => (audioEl.paused ? audioEl.play().catch(() => {}) : audioEl.pause());
  const stopPlayback = () => { audioEl.pause(); seekTo(trimOpen ? clipStartSec : 0); syncPlayState(); };
  const toggleMute = () => { audioEl.muted = !audioEl.muted; muteBtn.textContent = audioEl.muted || audioEl.volume === 0 ? '🔇' : '🔊'; };
  const markIn = () => { clipStartSec = Math.max(0, audioEl.currentTime || 0); if (clipEndSec <= clipStartSec + 0.5) clipEndSec = clipStartSec + 30; updateTrimUi(); };
  const markOut = () => { const dur = getKnownDuration(); clipEndSec = dur > 0 ? Math.min(dur, audioEl.currentTime || 0) : (audioEl.currentTime || 0); if (clipEndSec <= clipStartSec + 0.5) clipStartSec = Math.max(0, clipEndSec - 10); updateTrimUi(); };
  const syncPlayState = () => {
    const playing = !audioEl.paused;
    playBtn.textContent = playing ? '⏸' : '▶';
    eq.classList.toggle('is-playing', playing);
  };

  let dragging = false;
  on(timelineWrap, 'pointerdown', (e) => {
    const dur = getKnownDuration();
    if (dur <= 0) return;
    dragging = true;
    const rect = track.getBoundingClientRect();
    seekTo(Math.max(0, Math.min(1, (e.clientX - rect.left) / (rect.width || 1))) * dur);
  });
  on(timelineWrap, 'pointermove', (e) => {
    const dur = getKnownDuration();
    if (dur <= 0) return;
    const rect = track.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / (rect.width || 1)));
    hoverTooltip.hidden = false;
    hoverTooltip.style.left = `${ratio * 100}%`;
    hoverTooltip.textContent = U.formatTimecode(ratio * dur, dur >= 3600);
    if (dragging) seekTo(ratio * dur);
  });
  on(timelineWrap, 'pointerup', () => { dragging = false; });
  on(timelineWrap, 'pointerleave', () => { dragging = false; hoverTooltip.hidden = true; });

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
  on(speedBtn, 'click', () => { speedIdx = (speedIdx + 1) % speeds.length; audioEl.playbackRate = speeds[speedIdx]; speedBtn.textContent = `${speeds[speedIdx]}×`; });
  on(muteBtn, 'click', toggleMute);
  on(volSlider, 'input', () => { audioEl.volume = parseFloat(volSlider.value) || 0; if (audioEl.volume > 0 && audioEl.muted) audioEl.muted = false; muteBtn.textContent = audioEl.muted || audioEl.volume === 0 ? '🔇' : '🔊'; });
  on(trimToggleBtn, 'click', () => {
    trimOpen = !trimOpen;
    trimBar.hidden = !trimOpen;
    trimToggleBtn.classList.toggle('is-active', trimOpen);
    if (trimOpen && !trimInitialized) {
      trimInitialized = true;
      const dur = getKnownDuration();
      clipStartSec = Math.floor(audioEl.currentTime || 0);
      clipEndSec = dur > 0 ? Math.min(dur, clipStartSec + 30) : clipStartSec + 30;
    }
    updateTrimUi();
  });
  on(markStartBtn, 'click', markIn);
  on(markEndBtn, 'click', markOut);
  on(cutDlBtn, 'click', () => downloadClipItem({ ...item, kind: 'audio', ext: 'mp3' }, clipStartSec, clipEndSec, cutDlBtn));

  on(audioEl, 'loadedmetadata', () => { updateProgressUi(); updateTrimUi(); });
  on(audioEl, 'play', syncPlayState);
  on(audioEl, 'playing', syncPlayState);
  on(audioEl, 'pause', syncPlayState);
  on(audioEl, 'ended', syncPlayState);
  on(audioEl, 'timeupdate', updateProgressUi);
  on(audioEl, 'error', () => showToast('Não foi possível reproduzir esta faixa de áudio diretamente.', 'error'));

  updateProgressUi();
  updateTrimUi();
  syncPlayState();

  state.activeLightboxVideoCtrl = {
    togglePlay,
    stop: stopPlayback,
    seekBy,
    toggleMute,
    toggleFullscreen: () => {},
    markIn,
    markOut,
    isTrimOpen: () => trimOpen,
  };
  state.activeLightboxCleanup = () => {
    for (const unsub of listeners) unsub();
    try {
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();
    } catch { /* ignore */ }
  };

  lbMediaHost.appendChild(wrap);
}

function renderLightboxMedia(item, opts = {}) {
  cleanupLightboxMedia();

  const chosenVariant = getSelectedVariantForItem(item);
  const chosenUrl = getSelectedUrlForItem(item);
  const isYtDlp = isYtDlpItem(item, chosenVariant);

  if (isYtDlp) {
    const stream = item.previewStream;
    if (stream && (stream.hlsUrl || stream.videoUrl)) {
      mountCustomVideoPlayer(item, {
        videoSrc: stream.videoUrl || '',
        audioSrc: stream.audioUrl || '',
        hlsUrl: stream.hlsUrl || '',
        mode: stream.mode || 'muxed',
      });
      return;
    }

    const directUrl = findDirectPlayableVideoUrl(item);
    if (directUrl) {
      mountCustomVideoPlayer(item, {
        videoSrc: directUrl,
        audioSrc: '',
        mode: 'direct',
      });
      return;
    }

    if (item.hlsUrl && (opts.probeFailed || !state.helper.online)) {
      mountCustomVideoPlayer(item, {
        hlsUrl: item.hlsUrl,
        mode: 'hls',
      });
      return;
    }

    if (opts.probeFailed) {
      renderPosterWithOverlay(item, '▶ Tentar carregar player', true, () => {
        probeYtDlpItem(item, true);
        renderPosterWithOverlay(item, 'Carregando player...', false);
      });
    } else if (state.helper.online) {
      renderPosterWithOverlay(item, 'Carregando player...', false);
    } else {
      renderPosterWithOverlay(item, 'Motor local offline — abra na página original', false);
    }
    return;
  }

  if (item.sunoEncrypted && (item.kind === 'audio' || item.kind === 'video')) {
    const itemId = item.id;
    const mountDecryptedSuno = (decrypted) => {
      const playbackUrl = URL.createObjectURL(dataUrlToBlob(decrypted.dataUrl));
      if (item.kind === 'audio') {
        mountCustomAudioPlayer(item, playbackUrl);
      } else {
        mountCustomVideoPlayer(item, { videoSrc: playbackUrl, audioSrc: '', mode: 'direct' });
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
        if (state.lightboxItemId !== itemId) return;
        cleanupLightboxMedia();
        mountDecryptedSuno(decrypted);
      })
      .catch((err) => {
        if (state.lightboxItemId !== itemId) return;
        cleanupLightboxMedia();
        renderPosterWithOverlay(item, 'Falha ao carregar o áudio — clique para tentar de novo', true, () => {
          renderLightboxMedia(item);
        });
        showToast(String(err?.message || err), 'error');
      });
    return;
  }

  if (item.kind === 'video' && chosenUrl) {
    if (chosenUrl.includes('.m3u8')) {
      mountCustomVideoPlayer(item, {
        hlsUrl: chosenUrl,
        mode: 'hls',
      });
    } else {
      mountCustomVideoPlayer(item, {
        videoSrc: chosenUrl,
        audioSrc: '',
        mode: 'direct',
      });
    }
    return;
  }

  if (item.kind === 'audio' && chosenUrl) {
    mountCustomAudioPlayer(item, chosenUrl);
    return;
  }

  if (item.kind === 'gif' && chosenUrl && !chosenUrl.includes('.m3u8')) {
    const isVideoBackedGif =
      /\.(?:mp4|webm|mov|m4v)(?:[?#]|$)/i.test(chosenUrl) ||
      ['mp4', 'webm', 'mov'].includes((item.ext || '').toLowerCase());
    if (isVideoBackedGif) {
      const vid = document.createElement('video');
      vid.src = chosenUrl;
      if (item.posterUrl || item.thumbDataUrl) vid.poster = item.posterUrl || item.thumbDataUrl;
      vid.autoplay = true;
      vid.loop = true;
      vid.muted = true;
      vid.playsInline = true;
      state.activeLightboxCleanup = () => {
        try {
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
        } catch {
          // ignore
        }
      };
      lbMediaHost.appendChild(vid);
      return;
    }
    renderPosterWithOverlay(item, '', false);
    return;
  }

  renderPosterWithOverlay(item, '', false);
}

function openLightbox(visibleIndex, source = 'gallery') {
  const list = source === 'favorites' ? getFilteredFavorites() : getFilteredItems(false);
  if (visibleIndex < 0 || visibleIndex >= list.length) return;
  state.lightboxIndex = visibleIndex;
  state.lightboxSource = source;
  const item = list[visibleIndex];
  state.lightboxItemId = item.id;

  const chosenVariant = getSelectedVariantForItem(item);
  const needsYtDlp = isYtDlpItem(item, chosenVariant);
  const targetUrl =
    (chosenVariant?.engine === 'yt-dlp' && chosenVariant.url) ||
    item.postUrl ||
    item.url ||
    item.pageUrl ||
    state.pageUrl;
  const cachedProbe = targetUrl ? state.probeCacheByUrl.get(targetUrl) : null;
  if (cachedProbe && needsYtDlp && !item.previewStream) {
    Object.assign(item, applyProbeResultToItem(item, cachedProbe, targetUrl));
  }

  lbKind.textContent = getKindLabel(item.kind);
  lbTitle.textContent = item.author ? `@${item.author}` : (item.title || item.caption || item.filename || '');
  updateLightboxSpecs(item);

  const linkUrl = item.postUrl || item.pageUrl || '';
  if (linkUrl) {
    lbPostLink.href = linkUrl;
    lbPostLink.hidden = false;
  } else {
    lbPostLink.hidden = true;
  }

  populateLightboxQualitySelect(item);

  const parsedPage = U.safeParseUrl(state.pageUrl);
  lbCapturePost.hidden = !(source === 'gallery' && parsedPage && U.isXHostname(parsedPage.hostname) && item.postId);
  lbDelete.hidden = source !== 'gallery';
  lbFav.textContent = state.favoritesById.has(item.id) ? '★ Nos Favoritos' : '★ Favoritar';

  lbPrev.disabled = visibleIndex <= 0;
  lbNext.disabled = visibleIndex >= list.length - 1;
  lightbox.hidden = false;

  renderLightboxMedia(item);

  const directUrl = findDirectPlayableVideoUrl(item);
  if (needsYtDlp && !item.previewStream && !directUrl) {
    if (state.helper.online && targetUrl) {
      const alreadyProbed = state.probedUrls.has(targetUrl);
      probeYtDlpItem(item, alreadyProbed);
    } else {
      renderLightboxMedia(item, { probeFailed: true });
    }
  }
}

function closeLightbox() {
  lightbox.hidden = true;
  cleanupLightboxMedia();
  state.lightboxIndex = -1;
  state.lightboxItemId = null;
}

function getCurrentLightboxItem() {
  const list = state.lightboxSource === 'favorites' ? getFilteredFavorites() : getFilteredItems(false);
  return list[state.lightboxIndex] || null;
}

// --- Data & View Sync ---

function switchView(nextView) {
  state.view = nextView === 'favorites' ? 'favorites' : 'gallery';
  const isFav = state.view === 'favorites';
  viewTabGallery.classList.toggle('is-active', !isFav);
  viewTabGallery.setAttribute('aria-selected', String(!isFav));
  viewTabFavorites.classList.toggle('is-active', isFav);
  viewTabFavorites.setAttribute('aria-selected', String(isFav));
  galleryViewEl.hidden = isFav;
  favoritesViewEl.hidden = !isFav;
  if (isFav) renderFavorites();
  else renderGallery();
}

function applyPayload(payload) {
  if (!payload) return;
  if (payload.tabId) state.tabId = payload.tabId;
  state.supported = payload.supported !== false;
  state.error = payload.error || '';
  state.sunoProtectedCount = Number(payload.sunoProtectedCount) || 0;
  state.pageUrl = payload.pageUrl || '';
  state.pageTitle = payload.pageTitle || '';
  if (payload.pageFaviconUrl !== undefined) state.pageFaviconUrl = payload.pageFaviconUrl || '';
  state.site = payload.site || '';
  state.items = (Array.isArray(payload.items) ? payload.items : []).map((it) => {
    const targetUrl = it.postUrl || it.url || '';
    const cached = targetUrl ? state.probeCacheByUrl.get(targetUrl) : null;
    return cached && it.engine === 'yt-dlp' ? applyProbeResultToItem(it, cached, targetUrl) : it;
  });

  sourceLabelEl.textContent = state.pageTitle || state.site || state.pageUrl || 'Página atual';
  sourceLabelEl.title = state.pageUrl;
  renderGallery();

  if (state.helper.online) {
    const ytItems = state.items.filter((it) => it.engine === 'yt-dlp');
    const targets = ytItems.filter((it) => it.isPrimaryVideo || ytItems.length === 1);
    for (const it of targets) {
      probeYtDlpItem(it, false);
    }
  }
}

async function loadMedia(messageType = 'GET_TAB_MEDIA') {
  const res = await ext.runtime.sendMessage({
    type: messageType,
    tabId: state.tabId,
  });
  applyPayload(res);
}

async function loadFavoritesAndDownloads() {
  const [favs, dlMap] = await Promise.all([getAllFavorites(), getDownloadMap()]);
  state.favorites = favs;
  state.favoritesById = new Map(favs.map((f) => [f.id, f]));
  state.downloadedMap = dlMap;
}

async function loadSettings() {
  const stored = await ext.storage.local.get({
    baseSubfolder: 'iBaixador',
    organizeBySite: true,
    organizeByAuthor: false,
    saveAs: false,
    useBrowserCookies: false,
    seekStepSec: 10,
    minImageSize: 150,
    favoriteAutoDownload: 'demand',
    xCaptureButtonEnabled: true,
    xCaptureAutoDownload: false,
  });
  state.settings = stored;
  optBaseSubfolder.value = stored.baseSubfolder ?? 'iBaixador';
  optOrganizeSite.checked = stored.organizeBySite !== false;
  optOrganizeAuthor.checked = Boolean(stored.organizeByAuthor);
  optSaveAs.checked = Boolean(stored.saveAs);
  if (optUseBrowserCookies) optUseBrowserCookies.checked = Boolean(stored.useBrowserCookies);
  if (optMinImageSize) optMinImageSize.value = String(stored.minImageSize ?? 150);
  optFavAutoDl.value = stored.favoriteAutoDownload || 'demand';
  optXCaptureBtn.checked = stored.xCaptureButtonEnabled !== false;
  optXCaptureAutoDl.checked = Boolean(stored.xCaptureAutoDownload);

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
    await loadFavoritesAndDownloads();
  }
  if (res && Array.isArray(res.items)) {
    applyPayload({ ...res, supported: true });
  } else {
    state.items = state.items.filter((it) => !ids.includes(it.id));
    renderGallery();
  }
  showToast(
    ids.length === 1 ? 'Item removido da galeria.' : `${ids.length} itens removidos da galeria.`,
    'success'
  );
}

function openConfirmModal({ title, message, showClearHistory = false, okText = 'Confirmar remoção', onConfirm }) {
  confirmModalTitle.textContent = title || 'Confirmar remoção';
  confirmModalDesc.textContent = message || '';
  confirmClearDlWrap.hidden = !showClearHistory;
  confirmClearDl.checked = false;
  confirmModalOk.textContent = okText;
  state.pendingConfirm = onConfirm;
  confirmModal.hidden = false;
}

function closeConfirmModal() {
  confirmModal.hidden = true;
  state.pendingConfirm = null;
}

function confirmAndRemoveItems(items, title) {
  if (!Array.isArray(items) || items.length === 0) return;
  const ids = items.map((it) => it.id);
  const anyDownloaded = items.some((it) => isItemDownloaded(it));
  const msg = items.length === 1
    ? 'Este item será removido da galeria atual (seus favoritos e arquivos já salvos no disco não são apagados).'
    : `${items.length} itens serão removidos da galeria atual (favoritos e arquivos no disco não são apagados).`;

  openConfirmModal({
    title: title || (items.length === 1 ? 'Remover item da galeria?' : `Remover ${items.length} itens da galeria?`),
    message: msg,
    showClearHistory: anyDownloaded,
    okText: items.length === 1 ? 'Remover item' : `Remover (${items.length})`,
    onConfirm: async (clearHistory) => {
      await removeGalleryItems(ids, clearHistory);
      if (!lightbox.hidden) closeLightbox();
    },
  });
}

async function triggerXPostCapture(postId = '') {
  if (!state.tabId) return;
  showToast('Capturando post do X.com...');
  try {
    const res = await ext.runtime.sendMessage({
      type: 'CAPTURE_X_POST_FROM_GALLERY',
      tabId: state.tabId,
      postId,
    });
    if (!res?.ok || !res.capture) {
      showToast(res?.error || 'Não foi possível capturar o post.', 'error');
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
    showToast('Captura do post concluída e adicionada à galeria!', 'success');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
}

// --- Event Listeners ---

viewTabGallery.addEventListener('click', () => switchView('gallery'));
viewTabFavorites.addEventListener('click', () => switchView('favorites'));

tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    tabButtons.forEach((b) => {
      b.classList.remove('is-active');
      b.setAttribute('aria-selected', 'false');
    });
    btn.classList.add('is-active');
    btn.setAttribute('aria-selected', 'true');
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

btnFavSelected.addEventListener('click', async () => {
  const selected = getFilteredItems(true).filter((it) => state.selectedIds.has(it.id));
  for (const it of selected) {
    if (!state.favoritesById.has(it.id)) {
      const rec = await buildFavoriteRecordFromGalleryItem(it);
      await putFavorite(rec);
    }
  }
  await loadFavoritesAndDownloads();
  renderGallery();
  renderFavorites();
  showToast(`${selected.length} itens salvos nos Favoritos ★`, 'success');
});

btnDeleteSelected.addEventListener('click', () => {
  const selected = getFilteredItems(true).filter((it) => state.selectedIds.has(it.id));
  confirmAndRemoveItems(selected, `Remover ${selected.length} selecionados?`);
});

btnClearDownloaded.addEventListener('click', () => {
  const downloaded = state.items.filter((it) => (state.showAuxiliary || !it.isAuxiliary) && isItemDownloaded(it));
  confirmAndRemoveItems(downloaded, `Remover ${downloaded.length} itens já baixados?`);
});

btnClearCaptures.addEventListener('click', () => {
  const captures = state.items.filter((it) => it.source === 'post-capture');
  confirmAndRemoveItems(captures, `Remover ${captures.length} capturas de post?`);
});

btnDownloadSelected.addEventListener('click', () => {
  const selected = getFilteredItems(true).filter((it) => state.selectedIds.has(it.id));
  runBatchDownload(selected);
});

btnDownloadAll.addEventListener('click', () => {
  runBatchDownload(getFilteredItems(false));
});

btnCancelBatch.addEventListener('click', () => {
  state.batchAbortController?.abort();
});

btnFavPage.addEventListener('click', favoriteCurrentPage);
btnCaptureXTop.addEventListener('click', () => triggerXPostCapture(''));

btnRescan.addEventListener('click', async () => {
  btnRescan.disabled = true;
  await loadMedia('RESCAN_TAB');
  btnRescan.disabled = false;
  showToast('Página reescaneada.');
});

btnEmptyRescan.addEventListener('click', () => btnRescan.click());

btnFulltab.addEventListener('click', async () => {
  await ext.runtime.sendMessage({ type: 'OPEN_GALLERY_TAB', tabId: state.tabId, view: state.view });
  if (mode === 'popup') window.close();
});

btnSidepanel.addEventListener('click', () => {
  if (!B.hasSidebarApi()) {
    showToast(`Painel lateral indisponível nesta versão do ${B.getBrowserLabel()}.`, 'error');
    return;
  }
  try {
    B.openSidebar({ tabId: state.tabId, windowId: state.windowId })
      .then(() => {
        if (mode === 'popup') window.close();
      })
      .catch((err) => {
        showToast(String(err?.message || err || 'Não foi possível abrir o painel lateral.'), 'error');
      });
  } catch (err) {
    showToast(String(err?.message || err || 'Não foi possível abrir o painel lateral.'), 'error');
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
      showToast(`Pasta configurada: ${res.name}`, 'success');
    }
  } catch (err) {
    if (err?.name !== 'AbortError') showToast(String(err?.message || err), 'error');
  }
});

btnResetDir.addEventListener('click', async () => {
  await clearSavedDirHandle();
  state.customDirHandle = null;
  renderDirStatus();
  showToast(`Voltando para a pasta Downloads padrão do ${B.getBrowserLabel()}.`);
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

btnCheckHelper?.addEventListener('click', () => checkHelperHealth(false));

optUseBrowserCookies?.addEventListener('change', () => {
  state.settings.useBrowserCookies = optUseBrowserCookies.checked;
  ext.storage.local.set({ useBrowserCookies: optUseBrowserCookies.checked });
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

// Favorites Filter Listeners
favTypeTabs.forEach((btn) => {
  btn.addEventListener('click', () => {
    favTypeTabs.forEach((b) => b.classList.remove('is-active'));
    btn.classList.add('is-active');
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
  const json = await exportFavoritesJson();
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ibaixador_favoritos_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  showToast('Favoritos exportados em JSON.', 'success');
});

btnImportFavs.addEventListener('click', async () => {
  if (B.isFirefox() && mode === 'popup') {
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
    const text = await file.text();
    const count = await importFavoritesJson(text);
    await loadFavoritesAndDownloads();
    renderFavorites();
    renderGallery();
    showToast(`${count} favoritos importados com sucesso.`, 'success');
  } catch (err) {
    showToast(String(err?.message || err), 'error');
  }
  inputImportFavs.value = '';
});

// Favorite Modal Events
favModalClose.addEventListener('click', closeFavoriteModal);
favModalCancel.addEventListener('click', closeFavoriteModal);
favModal.querySelector('.modal-backdrop').addEventListener('click', closeFavoriteModal);
favModalForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fav = state.favoritesById.get(state.editingFavId);
  if (!fav) return;
  const tags = favEditTags.value
    .split(',')
    .map((t) => t.trim().replace(/^#/, '').toLowerCase())
    .filter(Boolean);
  await putFavorite({
    ...fav,
    title: favEditTitle.value.trim() || fav.title,
    collection: favEditCollection.value.trim() || 'Geral',
    tags,
    note: favEditNote.value.trim(),
  });
  await loadFavoritesAndDownloads();
  closeFavoriteModal();
  renderFavorites();
  showToast('Favorito atualizado.', 'success');
});

// Lightbox Events
lbClose.addEventListener('click', closeLightbox);
lightbox.querySelector('.lightbox-backdrop').addEventListener('click', closeLightbox);
lbPrev.addEventListener('click', () => openLightbox(state.lightboxIndex - 1, state.lightboxSource));
lbNext.addEventListener('click', () => openLightbox(state.lightboxIndex + 1, state.lightboxSource));

lbQuality.addEventListener('change', () => {
  const item = getCurrentLightboxItem();
  if (item) {
    const chosen = (item.variants || []).find((v) => getVariantKey(v) === lbQuality.value);
    state.selectedVariantKeyById.set(item.id, lbQuality.value);
    if (chosen?.url) state.selectedVariantUrlById.set(item.id, chosen.url);
    const cardSel = mediaGrid.querySelector(`.media-card[data-id="${CSS.escape(item.id)}"] .card-variant-select`);
    if (cardSel) cardSel.value = lbQuality.value;
    if (!isYtDlpItem(item, chosen) || !state.activeLightboxVideoCtrl) {
      openLightbox(state.lightboxIndex, state.lightboxSource);
    }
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
  if (item) confirmAndRemoveItems([item], 'Remover item da galeria?');
});

confirmModalClose.addEventListener('click', closeConfirmModal);
confirmModalCancel.addEventListener('click', closeConfirmModal);
confirmModal.querySelector('.modal-backdrop').addEventListener('click', closeConfirmModal);
confirmModalOk.addEventListener('click', async () => {
  const cb = state.pendingConfirm;
  const clearHistory = confirmClearDl.checked;
  closeConfirmModal();
  if (typeof cb === 'function') await cb(clearHistory);
});

lbFav.addEventListener('click', async () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  await toggleFavoriteFromItem(item);
  lbFav.textContent = state.favoritesById.has(item.id) ? '★ Nos Favoritos' : '★ Favoritar';
});

lbCopyUrl.addEventListener('click', async () => {
  const item = getCurrentLightboxItem();
  if (!item) return;
  const url = getSelectedUrlForItem(item);
  try {
    await navigator.clipboard.writeText(url);
    showToast('URL copiada para a área de transferência.', 'success');
  } catch {
    showToast('Não foi possível copiar a URL.', 'error');
  }
});

lbDownload.addEventListener('click', () => {
  const item = getCurrentLightboxItem();
  if (item) downloadSingleItem(item, lbDownload);
});

document.addEventListener('keydown', (e) => {
  if (!confirmModal.hidden && e.key === 'Escape') {
    closeConfirmModal();
    return;
  }
  if (!favModal.hidden && e.key === 'Escape') {
    closeFavoriteModal();
    return;
  }
  if (lightbox.hidden) return;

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
    openLightbox(state.lightboxIndex - 1, state.lightboxSource);
  } else if (e.key === 'ArrowRight') {
    openLightbox(state.lightboxIndex + 1, state.lightboxSource);
  } else if ((e.key === ' ' || k === 'k') && ctrl) {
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
    if (item) downloadSingleItem(item, lbDownload);
  }
});

ext.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'MEDIA_UPDATED' && msg.tabId === state.tabId && msg.payload) {
    applyPayload({ ...msg.payload, supported: true });
  } else if (msg?.type === 'FAVORITES_UPDATED') {
    loadFavoritesAndDownloads().then(() => {
      renderGallery();
      if (state.view === 'favorites') renderFavorites();
    });
  }
});

if (mode === 'sidepanel' && ext.tabs?.onActivated) {
  ext.tabs.onActivated.addListener((info) => {
    state.tabId = info.tabId;
    state.selectedIds.clear();
    loadMedia('GET_TAB_MEDIA');
  });
}

if (mode === 'sidepanel' && ext.tabs?.onUpdated) {
  ext.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (tabId === state.tabId && (changeInfo.status === 'complete' || changeInfo.url)) {
      loadMedia('GET_TAB_MEDIA');
    }
  });
}

if (mode === 'sidepanel' && btnSidepanel) {
  btnSidepanel.hidden = true;
}

if (optUseBrowserCookiesLabel) {
  optUseBrowserCookiesLabel.textContent = `Usar cookies do ${B.getBrowserLabel()} se vídeo exigir login/idade`;
}

// Init
await Promise.all([
  loadSettings(),
  loadFavoritesAndDownloads(),
  checkHelperHealth(true),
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
await loadMedia('GET_TAB_MEDIA');

if (initialAction === 'pick-dir' && mode === 'tab') {
  settingsPopover.hidden = false;
  btnSettings.setAttribute('aria-expanded', 'true');
  showToast('Clique em "Escolher pasta no PC" para selecionar o diretório.', 'info');
} else if (initialAction === 'import-favs' && mode === 'tab') {
  showToast('Clique em "Importar JSON" para selecionar o arquivo de backup.', 'info');
}
