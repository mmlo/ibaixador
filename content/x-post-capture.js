(function initXPostCapture() {
  'use strict';

  if (window.__IBX_X_CAPTURE_INSTALLED__) return;
  window.__IBX_X_CAPTURE_INSTALLED__ = true;

  const U = globalThis.IBaixadorUtils;
  const Sites = globalThis.IBaixadorSites;
  const ext = globalThis.IBaixadorBrowser?.getExtApi?.() || globalThis.browser || globalThis.chrome;
  if (!U || !U.isXHostname(location.hostname)) return;

  let buttonEnabled = true;
  let autoDownload = false;
  let scanTimer = null;
  let previewHost = null;
  let isCapturing = false;

  function safeSend(msg) {
    try {
      if (!ext?.runtime?.id) return Promise.resolve(null);
      return ext.runtime.sendMessage(msg).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  function extractArticleMeta(article) {
    const out = {
      postId: '',
      author: '',
      authorName: '',
      postUrl: location.href,
      caption: '',
    };
    if (!article) return out;

    const statusLinks = Array.from(article.querySelectorAll('a[href*="/status/"]'));
    for (const link of statusLinks) {
      const href = link.getAttribute('href') || '';
      const m = href.match(/(?:https?:\/\/(?:x|twitter)\.com)?\/([^/]+)\/status\/(\d+)/i);
      if (m) {
        out.author = m[1] !== 'i' ? m[1] : '';
        out.postId = m[2];
        out.postUrl = `https://x.com/${m[1]}/status/${m[2]}`;
        break;
      }
    }

    const textEl = article.querySelector('[data-testid="tweetText"], [lang][dir="auto"]');
    if (textEl) {
      out.caption = (textEl.textContent || '').trim().slice(0, 200);
    }

    return out;
  }

  function findActionRow(article) {
    // Prefer engagement buttons directly belonging to this article's action bar
    const candidates = Array.from(
      article.querySelectorAll(
        '[data-engagement-action="share"], [data-engagement-action="bookmark"], button[aria-label*="Compartilhar"], button[aria-label*="Share"], button[aria-label*="Salvar post"], button[aria-label*="Bookmark"]'
      )
    );
    if (candidates.length === 0) return null;

    // Pick the last candidate whose closest article is this article (avoids quoted inner cards)
    for (let i = candidates.length - 1; i >= 0; i--) {
      const btn = candidates[i];
      const ownerArticle = btn.closest('[role="article"], article');
      if (ownerArticle && ownerArticle !== article) continue;

      // Walk up to find the horizontal action bar container containing multiple action buttons
      let row = btn.parentElement;
      for (let d = 0; d < 4 && row && row !== article; d++) {
        const siblingBtns = row.querySelectorAll('button, [role="button"]').length;
        if (siblingBtns >= 3) {
          return { row, anchor: btn };
        }
        row = row.parentElement;
      }
      return { row: btn.parentElement, anchor: btn };
    }
    return null;
  }

  function createCaptureButton(article) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-ibx-capture-btn', '1');
    btn.setAttribute('aria-label', 'iBaixador: Capturar post como PNG');
    btn.title = 'Capturar post (iBaixador)';
    btn.style.cssText = [
      'display:inline-flex',
      'align-items:center',
      'justify-content:center',
      'width:32px',
      'height:32px',
      'border-radius:9999px',
      'border:none',
      'background:transparent',
      'color:rgb(113,118,123)',
      'cursor:pointer',
      'padding:0',
      'margin-left:2px',
      'flex-shrink:0',
      'transition:background-color 150ms ease, color 150ms ease',
    ].join(';');

    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '17');
    svg.setAttribute('height', '17');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const body = document.createElementNS(ns, 'path');
    body.setAttribute('d', 'M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z');
    const lens = document.createElementNS(ns, 'circle');
    lens.setAttribute('cx', '12');
    lens.setAttribute('cy', '13');
    lens.setAttribute('r', '4');
    svg.append(body, lens);
    btn.appendChild(svg);

    btn.addEventListener('mouseenter', () => {
      btn.style.backgroundColor = 'rgba(29, 155, 240, 0.12)';
      btn.style.color = '#1d9bf0';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.backgroundColor = 'transparent';
      btn.style.color = 'rgb(113, 118, 123)';
    });

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleCaptureClick(article, btn);
    });

    return btn;
  }

  function injectCaptureButtons() {
    if (!buttonEnabled || !document.body) return;
    const articles = document.querySelectorAll('main [role="article"], main article');
    for (const article of articles) {
      if (article.getAttribute('data-ibx-capture-attached') === '1') continue;
      if (article.querySelector('[data-ibx-capture-btn="1"]')) {
        article.setAttribute('data-ibx-capture-attached', '1');
        continue;
      }
      const found = findActionRow(article);
      if (!found || !found.row) continue;

      const btn = createCaptureButton(article);
      found.row.appendChild(btn);
      article.setAttribute('data-ibx-capture-attached', '1');
    }
  }

  function removeCaptureButtons() {
    document.querySelectorAll('[data-ibx-capture-btn="1"]').forEach((el) => el.remove());
    document.querySelectorAll('[data-ibx-capture-attached="1"]').forEach((el) => el.removeAttribute('data-ibx-capture-attached'));
  }

  function waitFrames() {
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 90)));
    });
  }

  function loadImageFromDataUrl(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = dataUrl;
    });
  }

  function hideElementForCapture(el, hiddenSet, restoredStyles) {
    if (!el || hiddenSet.has(el)) return false;
    hiddenSet.add(el);
    restoredStyles.push({
      el,
      prevVisibility: el.style.getPropertyValue('visibility'),
      prevVisPrio: el.style.getPropertyPriority('visibility'),
      prevOpacity: el.style.getPropertyValue('opacity'),
      prevOpPrio: el.style.getPropertyPriority('opacity'),
    });
    el.style.setProperty('opacity', '0', 'important');
    el.style.setProperty('visibility', 'hidden', 'important');
    return true;
  }

  function restoreHiddenElements(restoredStyles) {
    for (const item of restoredStyles) {
      if (item.prevVisibility) {
        item.el.style.setProperty('visibility', item.prevVisibility, item.prevVisPrio || '');
      } else {
        item.el.style.removeProperty('visibility');
      }
      if (item.prevOpacity) {
        item.el.style.setProperty('opacity', item.prevOpacity, item.prevOpPrio || '');
      } else {
        item.el.style.removeProperty('opacity');
      }
    }
  }

  function hideOccludingElements(article, liveRect, hiddenSet, restoredStyles) {
    let hidAny = false;
    const candidates = document.querySelectorAll('header, nav, [role="banner"], [role="tablist"], main div, main section');
    for (const el of candidates) {
      if (hiddenSet.has(el) || article.contains(el) || el.contains(article)) continue;
      const st = getComputedStyle(el);
      if (st.position !== 'sticky' && st.position !== 'fixed') continue;
      if (st.visibility === 'hidden' || st.display === 'none' || st.opacity === '0') continue;
      const r = el.getBoundingClientRect();
      const overlapsX = r.right > liveRect.left && r.left < liveRect.right;
      const overlapsY = r.bottom > liveRect.top && r.top < liveRect.bottom;
      if (overlapsX && overlapsY && r.height > 0 && r.height <= 260) {
        if (hideElementForCapture(el, hiddenSet, restoredStyles)) hidAny = true;
      }
    }

    // Also sample elementsFromPoint along the top edge of the article to catch any non-obvious occluding bar/underline
    if (typeof document.elementsFromPoint === 'function' && liveRect.width > 20 && liveRect.height > 20) {
      const yOffsets = [2, 22, 48].map((dy) => Math.round(liveRect.top + dy)).filter((y) => y >= 0 && y < window.innerHeight && y < liveRect.bottom);
      const xFractions = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => Math.round(liveRect.left + liveRect.width * f)).filter((x) => x >= 0 && x < window.innerWidth);
      for (const y of yOffsets) {
        for (const x of xFractions) {
          const stack = document.elementsFromPoint(x, y);
          for (const hit of stack) {
            if (!hit || hit === article || article.contains(hit)) break;
            if (hit === document.body || hit === document.documentElement || hit.contains(article)) continue;
            // Walk up to highest non-article-containing sticky/fixed/header/tablist ancestor
            let target = hit;
            let cur = hit;
            while (cur && cur !== document.body && !cur.contains(article)) {
              const st = getComputedStyle(cur);
              const role = cur.getAttribute?.('role') || '';
              if (
                st.position === 'sticky' ||
                st.position === 'fixed' ||
                cur.tagName === 'HEADER' ||
                cur.tagName === 'NAV' ||
                role === 'banner' ||
                role === 'tablist'
              ) {
                target = cur;
              }
              cur = cur.parentElement;
            }
            const r = target.getBoundingClientRect();
            if (r.height > 0 && r.height <= 260 && !target.contains(article)) {
              if (hideElementForCapture(target, hiddenSet, restoredStyles)) hidAny = true;
            }
          }
        }
      }
    }

    return hidAny;
  }

  async function captureArticleElement(article) {
    if (!article) throw new Error('Post não encontrado na página.');
    if (isCapturing) throw new Error('Uma captura já está em andamento.');
    isCapturing = true;

    const restoredStyles = [];
    const hiddenSet = new Set();
    const origScrollY = window.scrollY;

    try {
      if (previewHost) hideElementForCapture(previewHost, hiddenSet, restoredStyles);
      for (const btn of document.querySelectorAll('[data-ibx-capture-btn="1"]')) {
        hideElementForCapture(btn, hiddenSet, restoredStyles);
      }

      const bgColor = getComputedStyle(document.body).backgroundColor || '#000000';
      const initialRect = article.getBoundingClientRect();
      const docTop = initialRect.top + origScrollY;
      const artWidth = Math.max(1, Math.ceil(initialRect.width));
      const artHeight = Math.max(1, Math.ceil(initialRect.height));
      const dpr = window.devicePixelRatio || 1;
      const pad = 10;

      const canvas = document.createElement('canvas');
      canvas.width = Math.round((artWidth + pad * 2) * dpr);
      canvas.height = Math.round((artHeight + pad * 2) * dpr);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      let captured = 0;
      let sliceIndex = 0;
      let lastCaptureTime = 0;

      while (captured < artHeight - 1 && sliceIndex < 12) {
        const topMargin = sliceIndex === 0 && artHeight <= window.innerHeight - 140 ? 128 : 12;
        const targetScroll = Math.max(0, Math.round(docTop + captured - topMargin));
        window.scrollTo({ top: targetScroll, behavior: 'instant' });
        await waitFrames();

        let live = article.getBoundingClientRect();
        if (hideOccludingElements(article, live, hiddenSet, restoredStyles)) {
          await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 45)));
          live = article.getBoundingClientRect();
        }

        const elapsed = Date.now() - lastCaptureTime;
        if (sliceIndex > 0 && elapsed < 560) {
          await new Promise((r) => setTimeout(r, 560 - elapsed));
        }

        const visTop = Math.max(0, live.top);
        const visBottom = Math.min(window.innerHeight, live.bottom);
        const bandStart = Math.max(0, Math.round(visTop - live.top));
        const bandEnd = Math.min(artHeight, Math.round(visBottom - live.top));
        const drawStart = Math.max(captured, bandStart);

        if (bandEnd <= drawStart + 1) {
          break;
        }

        lastCaptureTime = Date.now();
        const shot = await safeSend({ type: 'CAPTURE_VISIBLE_TAB' });
        if (!shot?.ok || !shot.dataUrl) {
          throw new Error(shot?.error || 'Falha ao capturar aba visível.');
        }

        const img = await loadImageFromDataUrl(shot.dataUrl);
        const sliceH = bandEnd - drawStart;
        const srcX = Math.max(0, Math.round(live.left * dpr));
        const srcY = Math.max(0, Math.round((live.top + drawStart) * dpr));
        const srcW = Math.min(img.width - srcX, Math.round(artWidth * dpr));
        const srcH = Math.min(img.height - srcY, Math.round(sliceH * dpr));

        if (srcW > 0 && srcH > 0) {
          ctx.drawImage(
            img,
            srcX,
            srcY,
            srcW,
            srcH,
            Math.round(pad * dpr),
            Math.round((pad + drawStart) * dpr),
            srcW,
            srcH
          );
        }

        captured = bandEnd;
        sliceIndex++;
      }

      const meta = extractArticleMeta(article);
      const pngDataUrl = canvas.toDataURL('image/png');
      const filename = U.sanitizeFilename(
        `post_${U.sanitizeSegment(meta.author || 'x')}_${meta.postId || Date.now()}.png`,
        'png'
      );

      const captureRecord = {
        id: `x:post-capture:${meta.postId || Date.now()}`,
        kind: 'post-capture',
        pngDataUrl,
        width: artWidth + pad * 2,
        height: artHeight + pad * 2,
        author: meta.author,
        authorName: meta.authorName,
        postId: meta.postId,
        postUrl: meta.postUrl,
        caption: meta.caption,
        filename,
        site: 'x.com',
      };

      if (typeof globalThis.__IBX_ADD_CAPTURED_POST__ === 'function') {
        globalThis.__IBX_ADD_CAPTURED_POST__(captureRecord);
      }

      return captureRecord;
    } finally {
      window.scrollTo({ top: origScrollY, behavior: 'instant' });
      restoreHiddenElements(restoredStyles);
      isCapturing = false;
    }
  }

  async function dataUrlToBlob(dataUrl) {
    const res = await fetch(dataUrl);
    return await res.blob();
  }

  function closePreviewCard() {
    if (previewHost && previewHost.parentNode) {
      previewHost.parentNode.removeChild(previewHost);
    }
    previewHost = null;
  }

  function showPreviewCard(captureRecord, initialStatus = '') {
    closePreviewCard();
    if (!document.body) return;

    previewHost = document.createElement('div');
    previewHost.id = 'ibaixador-capture-preview-host';
    previewHost.style.cssText = 'position:fixed;bottom:24px;right:20px;z-index:2147483645;display:block;';

    const shadow = previewHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      .card {
        width: 310px;
        background: rgba(15, 20, 27, 0.96);
        color: #f3f5f8;
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 12px;
        box-shadow: 0 16px 40px rgba(0, 0, 0, 0.6);
        overflow: hidden;
        font-size: 13px;
      }
      .head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 9px 12px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.1);
        font-weight: 600;
      }
      .close {
        all: unset;
        cursor: pointer;
        width: 22px;
        height: 22px;
        border-radius: 999px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: #9aa5b4;
        font-size: 16px;
      }
      .close:hover { background: rgba(255,255,255,0.12); color: #fff; }
      .preview-wrap {
        background: #06080a;
        max-height: 210px;
        overflow: hidden;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 8px;
      }
      .preview-wrap img {
        max-width: 100%;
        max-height: 194px;
        object-fit: contain;
        border-radius: 6px;
      }
      .actions {
        display: flex;
        gap: 6px;
        padding: 10px 12px;
      }
      .btn {
        flex: 1 1 0;
        height: 30px;
        border-radius: 7px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: #1a2029;
        color: #f3f5f8;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        padding: 0 8px;
        white-space: nowrap;
      }
      .btn:hover { background: #232b36; }
      .btn.primary { background: #1d9bf0; border-color: #1d9bf0; color: #fff; }
      .btn.primary:hover { background: #1a8cd8; }
      .btn.done { background: #22c55e; border-color: #22c55e; color: #fff; }
      .status { padding: 0 12px 10px; font-size: 12px; color: #9aa5b4; }
    `;

    const card = document.createElement('div');
    card.className = 'card';

    const head = document.createElement('div');
    head.className = 'head';
    const title = document.createElement('span');
    title.textContent = captureRecord.author ? `Post de @${captureRecord.author}` : 'Captura do Post';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'close';
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closePreviewCard);
    head.append(title, closeBtn);

    const wrap = document.createElement('div');
    wrap.className = 'preview-wrap';
    const img = document.createElement('img');
    img.src = captureRecord.pngDataUrl;
    img.alt = 'Prévia da captura do post';
    wrap.appendChild(img);

    const statusEl = document.createElement('div');
    statusEl.className = 'status';
    statusEl.textContent = initialStatus || `${captureRecord.width}×${captureRecord.height} · PNG`;

    const actions = document.createElement('div');
    actions.className = 'actions';

    const dlBtn = document.createElement('button');
    dlBtn.className = 'btn primary';
    dlBtn.type = 'button';
    dlBtn.textContent = initialStatus ? 'Baixado ✓' : 'Baixar PNG';
    if (initialStatus) dlBtn.classList.add('done');
    dlBtn.addEventListener('click', async () => {
      dlBtn.disabled = true;
      const res = await triggerCaptureDownload(captureRecord);
      dlBtn.disabled = false;
      if (res?.ok) {
        dlBtn.textContent = 'Baixado ✓';
        dlBtn.classList.add('done');
        statusEl.textContent = `Salvo em ${res.filename || captureRecord.filename}`;
      } else {
        statusEl.textContent = res?.error || 'Erro ao baixar PNG.';
      }
    });

    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn';
    copyBtn.type = 'button';
    copyBtn.textContent = 'Copiar';
    copyBtn.addEventListener('click', async () => {
      try {
        const blob = await dataUrlToBlob(captureRecord.pngDataUrl);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        copyBtn.textContent = 'Copiado ✓';
        statusEl.textContent = 'Imagem copiada para a área de transferência.';
      } catch {
        statusEl.textContent = 'Falha ao copiar imagem (clique na página primeiro).';
      }
    });

    const favBtn = document.createElement('button');
    favBtn.className = 'btn';
    favBtn.type = 'button';
    favBtn.textContent = '★ Favoritar';
    favBtn.addEventListener('click', async () => {
      favBtn.disabled = true;
      const siteInfo = Sites ? Sites.resolveSiteInfo(captureRecord.postUrl) : {
        siteKey: 'x',
        siteName: 'X',
        siteDomain: 'x.com',
        iconUrl: '',
        fallbackFaviconUrl: '',
      };
      const res = await safeSend({
        type: 'SAVE_FAVORITE_FROM_CONTENT',
        record: {
          id: captureRecord.id,
          kind: 'post-capture',
          ...siteInfo,
          pageUrl: captureRecord.postUrl,
          mediaUrl: captureRecord.pngDataUrl,
          previewUrl: captureRecord.pngDataUrl,
          thumbDataUrl: captureRecord.pngDataUrl,
          title: captureRecord.caption || `Post de @${captureRecord.author || 'x'}`,
          author: captureRecord.author,
          authorUrl: captureRecord.author ? `https://x.com/${captureRecord.author}` : '',
          postId: captureRecord.postId,
          width: captureRecord.width,
          height: captureRecord.height,
          ext: 'png',
          filename: captureRecord.filename,
          tags: ['post-x'],
          collection: 'Geral',
        },
      });
      favBtn.disabled = false;
      if (res?.ok) {
        favBtn.textContent = 'Salvo ★';
        favBtn.classList.add('done');
        statusEl.textContent = 'Salvo nos Favoritos!';
      } else {
        statusEl.textContent = res?.error || 'Erro ao favoritar.';
      }
    });

    actions.append(dlBtn, copyBtn, favBtn);
    card.append(head, wrap, actions, statusEl);
    shadow.append(style, card);
    document.body.appendChild(previewHost);
  }

  async function triggerCaptureDownload(captureRecord) {
    const stored = await ext.storage.local.get({
      baseSubfolder: 'iBaixador',
      organizeBySite: true,
      organizeByAuthor: false,
      saveAs: false,
    });
    return await safeSend({
      type: 'DOWNLOAD_MEDIA',
      url: captureRecord.pngDataUrl,
      item: {
        id: captureRecord.id,
        kind: 'post-capture',
        site: 'x.com',
        author: captureRecord.author,
        postId: captureRecord.postId,
        ext: 'png',
        filename: captureRecord.filename,
      },
      settings: stored,
      saveAs: stored.saveAs,
    });
  }

  function showErrorToast(message) {
    if (!document.body) return;
    const prev = document.getElementById('ibaixador-capture-error-host');
    if (prev) prev.remove();
    const host = document.createElement('div');
    host.id = 'ibaixador-capture-error-host';
    host.style.cssText = 'position:fixed;bottom:24px;right:20px;z-index:2147483645;display:block;';
    const shadow = host.attachShadow({ mode: 'open' });
    const box = document.createElement('div');
    box.style.cssText = 'max-width:320px;padding:10px 14px;border-radius:10px;background:rgba(15,20,27,0.96);color:#f3f5f8;border:1px solid #ef4444;font:500 13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,0.55);';
    box.textContent = `iBaixador: ${message}`;
    shadow.appendChild(box);
    document.body.appendChild(host);
    setTimeout(() => host.remove(), 4000);
  }

  async function handleCaptureClick(article, btn) {
    if (btn) btn.disabled = true;
    try {
      const cap = await captureArticleElement(article);
      let status = '';
      if (autoDownload) {
        const res = await triggerCaptureDownload(cap);
        if (res?.ok) status = `Salvo em ${res.filename}`;
      }
      showPreviewCard(cap, status);
    } catch (err) {
      const msg = String(err?.message || err || 'Erro ao capturar post.');
      console.warn('[iBaixador] Falha na captura do post:', err);
      showErrorToast(msg);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function capturePostById(postId, strictPostMatch = false) {
    let targetArticle = null;
    const articles = document.querySelectorAll('main [role="article"], main article');
    if (postId) {
      for (const a of articles) {
        if (a.querySelector(`a[href*="/status/${postId}"]`)) {
          targetArticle = a;
          break;
        }
      }
      if (!targetArticle && strictPostMatch) {
        throw new Error('Este post não está visível no DOM atual do X. Role até ele na aba do X ou clique no ícone de câmera direto no post.');
      }
    }
    if (!targetArticle) targetArticle = articles[0] || null;
    if (!targetArticle) throw new Error('Nenhum post visível encontrado para capturar.');
    return await captureArticleElement(targetArticle);
  }

  function setButtonEnabled(enabled) {
    buttonEnabled = Boolean(enabled);
    if (buttonEnabled) injectCaptureButtons();
    else removeCaptureButtons();
  }

  function init() {
    try {
      ext?.storage?.local?.get?.({ xCaptureButtonEnabled: true, xCaptureAutoDownload: false })
        ?.then?.((res) => {
          buttonEnabled = res?.xCaptureButtonEnabled !== false;
          autoDownload = Boolean(res?.xCaptureAutoDownload);
          if (buttonEnabled) injectCaptureButtons();
        })
        ?.catch?.(() => {
          injectCaptureButtons();
        });
      ext?.storage?.onChanged?.addListener?.((changes) => {
        if (changes.xCaptureButtonEnabled) {
          setButtonEnabled(changes.xCaptureButtonEnabled.newValue !== false);
        }
        if (changes.xCaptureAutoDownload) {
          autoDownload = Boolean(changes.xCaptureAutoDownload.newValue);
        }
      });
    } catch {
      injectCaptureButtons();
    }

    if (document.body) {
      const obs = new MutationObserver(() => {
        if (scanTimer) return;
        scanTimer = setTimeout(() => {
          scanTimer = null;
          injectCaptureButtons();
        }, 350);
      });
      obs.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }

  globalThis.IBaixadorXCapture = {
    captureArticleElement,
    capturePostById,
    setButtonEnabled,
  };
})();
