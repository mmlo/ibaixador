import { deleteFavorite } from '../shared/favorites-db.js';
import { t } from './i18n.js';

export function createFavoritesViewController(deps) {
  const {
    state,
    U,
    ext,
    dom,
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
  } = deps;

  const {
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
  } = dom;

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
    allPill.textContent = t('uiAllSitesCount', 'Todos os sites ($1)', [String(state.favorites.length)]);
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

    if (state.favCollection && !collections.has(state.favCollection)) {
      state.favCollection = '';
    }
    if (state.favTagFilter && !tagCounts.has(state.favTagFilter)) {
      state.favTagFilter = '';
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
    optAll.textContent = t('uiAllCollections', 'Todas as coleções');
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
    card.dataset.id = fav.id;
    card.setAttribute('role', 'listitem');

    const stage = document.createElement('div');
    stage.className = 'card-stage';
    stage.tabIndex = 0;
    stage.setAttribute('role', 'button');
    stage.setAttribute('aria-label', t('uiCardOpenLabel', 'Abrir $1', [fav.title || getKindLabel(fav.kind)]));
    const openThisFav = () => {
      const liveIdx = getFilteredFavorites().findIndex((it) => it && it.id === fav.id);
      openLightbox(liveIdx >= 0 ? liveIdx : visibleIndex, 'favorites');
    };
    stage.addEventListener('click', openThisFav);
    stage.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openThisFav();
      }
    });

    const previewSrc = fav.thumbDataUrl || fav.previewUrl || (fav.kind === 'image' || fav.kind === 'post-capture' ? fav.mediaUrl : '');
    const isAvFavPreview =
      (U.isVideoUrlLike ? U.isVideoUrlLike(previewSrc, '') : (previewSrc.includes('.m3u8') || previewSrc.endsWith('.mp4'))) ||
      (U.isAudioUrlLike ? U.isAudioUrlLike(previewSrc, '') : false);
    if (previewSrc && !isAvFavPreview && !previewSrc.startsWith('blob:')) {
      const img = document.createElement('img');
      img.className = 'card-thumb';
      img.loading = 'lazy';
      img.alt = fav.title;
      attachImageWithFallback(img, previewSrc, fav.pageUrl || '', () => img.replaceWith(buildFallbackNode(fav)), { allowPageFallback: false });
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

    if (fav.pageUrl && U.isSafeHttpUrl(fav.pageUrl)) {
      const openLink = document.createElement('a');
      openLink.className = 'card-mini-btn';
      openLink.href = fav.pageUrl;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.textContent = t('uiFavOpenLink', 'Abrir ↗');
      openLink.title = fav.pageUrl;
      actions.appendChild(openLink);
    }

    const effectiveVariants =
      typeof getEffectiveVariantsForItem === 'function' ? getEffectiveVariantsForItem(fav) : [];
    if (effectiveVariants.length > 1 && typeof getSelectedVariantForItem === 'function' && typeof getVariantKey === 'function') {
      const sel = document.createElement('select');
      sel.className = 'card-variant-select';
      sel.setAttribute('aria-label', t('uiCardQualityAria', 'Qualidade do vídeo'));
      const selectedVariant = getSelectedVariantForItem(fav);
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
        state.selectedVariantKeyById.set(fav.id, sel.value);
        if (chosen?.url) state.selectedVariantUrlById.set(fav.id, chosen.url);
        else state.selectedVariantUrlById.delete(fav.id);
        if (isItemDownloaded(fav)) {
          const dlEntry = state.downloadedMap.get(fav.id);
          const dlVars = Array.isArray(dlEntry?.downloadedVariants) ? dlEntry.downloadedVariants : [];
          const matchedDownloaded = dlVars.some(
            (dv) =>
              dv &&
              typeof dv === 'object' &&
              ((dv.variantKey && dv.variantKey === sel.value) || (Boolean(dv.isDefaultVariant) && isDefaultSelected))
          );
          if ((isDefaultSelected && dlVars.length === 0) || matchedDownloaded) {
            state.reDownloadDirtyIds.delete(fav.id);
          } else {
            state.reDownloadDirtyIds.add(fav.id);
          }
        }
        const cardDlBtn = actions.querySelector('.card-download-btn');
        if (cardDlBtn && !cardDlBtn.classList.contains('is-progress') && typeof bindAndSyncDownloadButton === 'function') {
          bindAndSyncDownloadButton(cardDlBtn, {
            item: fav,
            isDone: typeof isEffectiveItemDownloaded === 'function' ? isEffectiveItemDownloaded(fav) : isItemDownloaded(fav),
            isLightbox: false,
          });
        }
        if (state.lightboxItemId === fav.id && typeof syncLightboxDownloadState === 'function') {
          syncLightboxDownloadState(fav);
        }
      });
      actions.appendChild(sel);
    }

    const dlRecord = state.downloadedMap.get(fav.id);
    const activeJob = typeof getRunningFullBgJobForItem === 'function' ? getRunningFullBgJobForItem(fav.id) : null;
    const isDone =
      typeof isEffectiveItemDownloaded === 'function'
        ? isEffectiveItemDownloaded(fav)
        : isItemDownloaded(fav);
    const chromeDlId = dlRecord?.downloadId || fav.downloadId;

    if (chromeDlId) {
      const showBtn = document.createElement('button');
      showBtn.type = 'button';
      showBtn.className = 'card-mini-btn';
      showBtn.textContent = t('uiFavFolder', 'Pasta');
      showBtn.title = fav.localPath || dlRecord?.localPath || t('uiFavShowInFolderTitle', 'Mostrar arquivo na pasta');
      showBtn.addEventListener('click', () => {
        ext.runtime.sendMessage({
          type: 'SHOW_DOWNLOAD_IN_FOLDER',
          downloadId: chromeDlId,
        });
      });
      actions.appendChild(showBtn);
    }

    if (fav.mediaUrl || fav.pageUrl) {
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'card-download-btn';
      if (typeof bindAndSyncDownloadButton === 'function') {
        bindAndSyncDownloadButton(dlBtn, {
          item: fav,
          isDone,
          isLightbox: false,
          activeJob,
        });
      } else if (activeJob) {
        dlBtn.className = 'card-download-btn is-progress';
        dlBtn.disabled = true;
        dlBtn.textContent =
          typeof formatBgJobButtonLabel === 'function' ? formatBgJobButtonLabel(activeJob) : t('uiDownloading', 'Baixando...');
        dlBtn.title = t('uiBtnRunningTitle', 'Download já está em andamento em segundo plano');
      } else {
        dlBtn.className = `card-download-btn${isDone ? ' is-done' : ''}`;
        dlBtn.textContent = isDone ? t('uiDownloaded', 'Baixado ✓') : t('uiDownload', 'Baixar');
        if (isDone) dlBtn.title = t('uiBtnDoneTitle', 'Vídeo completo já baixado — clique para baixar novamente');
      }
      dlBtn.addEventListener('click', () => {
        downloadSingleItem(
          {
            id: fav.id,
            isFavorite: true,
            kind: fav.kind,
            engine: fav.engine || '',
            url: fav.mediaUrl || fav.pageUrl,
            hlsUrl: fav.hlsUrl || '',
            variants: Array.isArray(fav.variants) ? fav.variants : [],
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
    editBtn.textContent = t('uiFavEdit', 'Editar');
    editBtn.addEventListener('click', () => openFavoriteModal(fav.id));
    actions.appendChild(editBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'card-mini-btn';
    delBtn.textContent = t('uiRemove', 'Remover');
    delBtn.addEventListener('click', async () => {
      const performDelete = async () => {
        await deleteFavorite(fav.id);
        ext.runtime?.sendMessage?.({ type: 'FAVORITES_UPDATED' })?.catch?.(() => {});
        await loadFavoritesAndDownloads();
        renderGallery();
        renderFavorites();
        showToast(t('uiFavRemovedToast', 'Removido dos Favoritos.'));
      };
      if (typeof openConfirmModal === 'function') {
        openConfirmModal({
          title: t('uiFavDeleteTitle', 'Remover dos Favoritos?'),
          message: t('uiFavDeleteMsg', '"$1" será removido da sua lista de Favoritos (arquivos já baixados no disco não são apagados).', [
            fav.title || fav.filename || t('uiFavThisItem', 'Este item'),
          ]),
          showClearHistory: false,
          okText: t('uiFavDeleteOk', 'Remover favorito'),
          onConfirm: performDelete,
        });
      } else {
        await performDelete();
      }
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

  return {
    renderFavoritesSiteBar,
    renderFavoritesControls,
    renderFavorites,
  };
}
