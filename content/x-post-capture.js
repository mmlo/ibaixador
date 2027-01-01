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
  let watermarkEnabled = true;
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
      const m = href.match(/^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com)?\/([^/]+)\/status\/(\d+)/i);
      if (m) {
        const candidateUrl = `https://x.com/${m[1]}/status/${m[2]}`;
        if (U.isSafeHttpUrl(candidateUrl)) {
          out.author = m[1] !== 'i' ? m[1] : '';
          out.postId = m[2];
          out.postUrl = candidateUrl;
          break;
        }
      }
    }

    const textEl = article.querySelector('[data-testid="tweetText"], [lang][dir="auto"]');
    if (textEl) {
      out.caption = (textEl.textContent || '').trim().slice(0, 200);
    }

    return out;
  }

  const ENGAGEMENT_ANCHOR_SELECTOR = [
    '[data-engagement-action="share"]',
    '[data-engagement-action="bookmark"]',
    '[data-testid="share"]',
    '[data-testid="bookmark"]',
    '[data-testid="removeBookmark"]',
    'button[aria-label*="Compartilhar" i]',
    '[role="button"][aria-label*="Compartilhar" i]',
    'button[aria-label*="Share" i]',
    '[role="button"][aria-label*="Share" i]',
    'button[aria-label*="Salvar" i]',
    '[role="button"][aria-label*="Salvar" i]',
    'button[aria-label*="Itens salvos" i]',
    '[role="button"][aria-label*="Itens salvos" i]',
    'button[aria-label*="Bookmark" i]',
    '[role="button"][aria-label*="Bookmark" i]',
  ].join(', ');

  const ENGAGEMENT_ANY_SELECTOR = [
    ENGAGEMENT_ANCHOR_SELECTOR,
    '[data-engagement-action="reply"]',
    '[data-engagement-action="retweet"]',
    '[data-engagement-action="repost"]',
    '[data-engagement-action="like"]',
    '[data-engagement-action="unlike"]',
    '[data-testid="reply"]',
    '[data-testid="retweet"]',
    '[data-testid="unretweet"]',
    '[data-testid="like"]',
    '[data-testid="unlike"]',
  ].join(', ');

  function queryPostArticles() {
    const nodes = Array.from(
      document.querySelectorAll('main [role="article"], main article, main [data-testid="tweet"]')
    );
    const seen = new Set();
    const out = [];
    for (const node of nodes) {
      if (!node || seen.has(node)) continue;
      const isArticleEl =
        String(node.tagName || '').toUpperCase() === 'ARTICLE' ||
        node.getAttribute?.('role') === 'article';
      if (!isArticleEl) {
        const ancestorArticle = node.parentElement?.closest?.('[role="article"], article');
        if (ancestorArticle) continue;
      }
      seen.add(node);
      out.push(node);
    }
    return out;
  }

  function isOwnedByArticle(el, article) {
    if (!el || !article || !article.contains(el)) return false;
    const owner = el.closest?.('[role="article"], article');
    return !owner || owner === article;
  }

  function hasOwnCaptureButton(article) {
    const btns = article.querySelectorAll('[data-ibx-capture-btn="1"]');
    for (const btn of btns) {
      if (isOwnedByArticle(btn, article)) return true;
    }
    return false;
  }

  function isInlineComposerElement(el) {
    return Boolean(
      el?.closest?.(
        '[data-testid="toolBar"], [data-testid="tweetTextarea_0_label"], [data-testid="inline_reply_offscreen"], form'
      )
    );
  }

  function isValidActionRow(row, article) {
    if (!row || row === article || !article.contains(row)) return false;
    if (isInlineComposerElement(row)) return false;
    if (
      row.querySelector?.(
        '[data-testid="tweetText"], [data-testid="tweetTextarea_0"], [data-testid="tweetButtonInline"]'
      )
    ) {
      return false;
    }
    const btns = row.querySelectorAll('button, [role="button"]');
    let count = 0;
    for (const b of btns) {
      if (b.hasAttribute?.('data-ibx-capture-btn')) continue;
      if (!isOwnedByArticle(b, article)) continue;
      count++;
    }
    if (count < 3) return false;
    if (typeof getComputedStyle === 'function') {
      const st = getComputedStyle(row);
      if (
        st &&
        (st.display === 'none' ||
          st.visibility === 'hidden' ||
          st.flexDirection === 'column' ||
          st.flexDirection === 'column-reverse')
      ) {
        return false;
      }
    }
    return true;
  }

  function findActionRow(article) {
    if (!article) return null;

    // Tier 1: locale-independent [role="group"] engagement bar belonging to this article
    const groups = Array.from(article.querySelectorAll('[role="group"]'));
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i];
      if (!isOwnedByArticle(group, article) || !isValidActionRow(group, article)) continue;
      const engBtns = Array.from(group.querySelectorAll(ENGAGEMENT_ANY_SELECTOR)).filter(
        (el) => isOwnedByArticle(el, article) && !isInlineComposerElement(el)
      );
      if (engBtns.length === 0) continue;
      const anchors = Array.from(group.querySelectorAll(ENGAGEMENT_ANCHOR_SELECTOR)).filter(
        (el) => isOwnedByArticle(el, article) && !isInlineComposerElement(el)
      );
      return { row: group, anchor: anchors[anchors.length - 1] || engBtns[engBtns.length - 1] };
    }

    // Tier 2: anchor walk-up fallback for layouts without [role="group"]
    let candidates = Array.from(article.querySelectorAll(ENGAGEMENT_ANCHOR_SELECTOR)).filter(
      (el) => isOwnedByArticle(el, article) && !isInlineComposerElement(el)
    );
    if (candidates.length === 0) {
      candidates = Array.from(article.querySelectorAll(ENGAGEMENT_ANY_SELECTOR)).filter(
        (el) => isOwnedByArticle(el, article) && !isInlineComposerElement(el)
      );
    }
    if (candidates.length === 0) return null;

    // Pick the last candidate belonging directly to this article (avoids quoted inner cards)
    for (let i = candidates.length - 1; i >= 0; i--) {
      const btn = candidates[i];
      const grp = btn.closest?.('[role="group"]');
      if (grp && isOwnedByArticle(grp, article) && isValidActionRow(grp, article)) {
        return { row: grp, anchor: btn };
      }

      // Walk up to find the horizontal action bar container containing multiple action buttons
      let row = btn.parentElement;
      for (let d = 0; d < 8 && row && row !== article; d++) {
        if (isValidActionRow(row, article)) {
          return { row, anchor: btn };
        }
        row = row.parentElement;
      }
      if (btn.parentElement && btn.parentElement !== article && !isInlineComposerElement(btn.parentElement)) {
        return { row: btn.parentElement, anchor: btn };
      }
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
      'align-self:center',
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
      if (!e.isTrusted) return;
      e.preventDefault();
      e.stopPropagation();
      handleCaptureClick(article, btn);
    });

    return btn;
  }

  function injectCaptureButtons() {
    if (!buttonEnabled || !document.body) return;
    const articles = queryPostArticles();
    for (const article of articles) {
      if (hasOwnCaptureButton(article)) {
        article.setAttribute('data-ibx-capture-attached', '1');
        continue;
      }
      if (article.getAttribute('data-ibx-capture-attached') === '1') {
        article.removeAttribute('data-ibx-capture-attached');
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
    const candidates = document.querySelectorAll(
      'header, nav, [role="banner"], [role="tablist"], [style*="sticky"], [style*="fixed"], [data-testid="primaryColumn"] > div > div'
    );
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
            while (cur && cur !== document.body && cur !== document.documentElement && !cur.contains(article)) {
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

  function resolveCaptureScale(imgDim, fullDim, clientDim, dpr) {
    const fallback = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    if (!(imgDim > 0)) return fallback;
    const innerScale = fullDim > 0 ? imgDim / fullDim : 0;
    const clientScale = clientDim > 0 ? imgDim / clientDim : 0;
    if (innerScale > 0 && clientScale > 0 && fullDim !== clientDim) {
      const innerDiff = Math.abs(innerScale - fallback);
      const clientDiff = Math.abs(clientScale - fallback);
      if (clientDiff < fallback * 0.005 && innerDiff > clientDiff * 2) {
        return clientScale;
      }
      return innerScale;
    }
    return innerScale || clientScale || fallback;
  }

  function computeSafeHorizontalBleed(article, rect, bgColor) {
    let left = 0;
    let right = 0;
    try {
      if (typeof getComputedStyle !== 'function') return { left, right };
      const artStyle = getComputedStyle(article);
      const padLeft = parseFloat(artStyle?.paddingLeft) || 0;
      const padRight = parseFloat(artStyle?.paddingRight) || 0;
      if (padLeft >= 4 && padRight >= 4) return { left: 0, right: 0 };

      let cur = article.parentElement;
      for (let depth = 0; depth < 3 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
        const pStyle = getComputedStyle(cur);
        const pBg = (pStyle?.backgroundColor || '').trim();
        const sameBg = !pBg || pBg === 'transparent' || pBg === 'rgba(0, 0, 0, 0)' || pBg === bgColor;
        if (!sameBg) break;

        const pRect = cur.getBoundingClientRect();
        const pBorderL = parseFloat(pStyle?.borderLeftWidth) || 0;
        const pBorderR = parseFloat(pStyle?.borderRightWidth) || 0;
        const availLeft = rect.left - (pRect.left + pBorderL);
        const availRight = (pRect.right - pBorderR) - rect.right;

        if (left === 0 && padLeft < 4 && availLeft >= 4) {
          left = Math.min(3, Math.floor(availLeft - 1));
        }
        if (right === 0 && padRight < 4 && availRight >= 4) {
          right = Math.min(3, Math.floor(availRight - 1));
        }
        if (pStyle?.overflowX === 'hidden' || pStyle?.overflowX === 'clip') break;
        if ((padLeft >= 4 || left > 0) && (padRight >= 4 || right > 0)) break;
        cur = cur.parentElement;
      }
    } catch {
      return { left: 0, right: 0 };
    }
    return { left, right };
  }

  function isLightBackgroundColor(colorStr) {
    const raw = String(colorStr || '').trim();
    const rgbMatch = raw.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbMatch) {
      const r = Number(rgbMatch[1]);
      const g = Number(rgbMatch[2]);
      const b = Number(rgbMatch[3]);
      return 0.299 * r + 0.587 * g + 0.114 * b >= 140;
    }
    const hexMatch = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hexMatch) {
      const hex = hexMatch[1].length === 3
        ? hexMatch[1].split('').map((c) => c + c).join('')
        : hexMatch[1];
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return 0.299 * r + 0.587 * g + 0.114 * b >= 140;
    }
    return false;
  }

  function drawPostWatermark(canvas, cssWidth, cssHeight, footerH, pad, bgColor, scale) {
    if (!canvas || !(footerH > 0) || !(scale > 0)) return;
    const ctx = canvas.getContext?.('2d');
    if (!ctx || typeof ctx.fillText !== 'function') return;

    const ink = isLightBackgroundColor(bgColor)
      ? 'rgba(15, 20, 25, 0.42)'
      : 'rgba(231, 233, 234, 0.42)';

    ctx.save?.();
    ctx.scale?.(scale, scale);

    const label = 'iBaixador';
    const rightX = cssWidth - pad - 2;
    const centerY = cssHeight - pad - footerH / 2 + 2;

    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = ink;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, rightX, centerY);

    const textW = typeof ctx.measureText === 'function'
      ? (Number(ctx.measureText(label)?.width) || 52)
      : 52;

    if (
      typeof ctx.beginPath === 'function' &&
      typeof ctx.moveTo === 'function' &&
      typeof ctx.lineTo === 'function' &&
      typeof ctx.stroke === 'function'
    ) {
      const iconX = rightX - textW - 14;
      const iconY = centerY - 5;
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1.35;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(iconX + 5, iconY + 1.2);
      ctx.lineTo(iconX + 5, iconY + 6.6);
      ctx.moveTo(iconX + 2.7, iconY + 4.4);
      ctx.lineTo(iconX + 5, iconY + 6.8);
      ctx.lineTo(iconX + 7.3, iconY + 4.4);
      ctx.moveTo(iconX + 1.6, iconY + 7.4);
      ctx.lineTo(iconX + 1.6, iconY + 8.8);
      ctx.lineTo(iconX + 8.4, iconY + 8.8);
      ctx.lineTo(iconX + 8.4, iconY + 7.4);
      ctx.stroke();
    }

    ctx.restore?.();
  }

  async function captureArticleElement(article) {
    if (!article) throw new Error('Post não encontrado na página.');
    if (isCapturing) throw new Error('Uma captura já está em andamento.');
    isCapturing = true;

    const restoredStyles = [];
    const hiddenSet = new Set();
    const origScrollY = window.scrollY;
    const startHref = location.href;

    try {
      if (previewHost) hideElementForCapture(previewHost, hiddenSet, restoredStyles);
      for (const btn of document.querySelectorAll('[data-ibx-capture-btn="1"]')) {
        hideElementForCapture(btn, hiddenSet, restoredStyles);
      }

      const rawBg = (getComputedStyle(document.body).backgroundColor || '').trim();
      const bgColor = !rawBg || rawBg === 'transparent' || rawBg === 'rgba(0, 0, 0, 0)' ? '#000000' : rawBg;
      const initialRect = article.getBoundingClientRect();
      const artWidth = Math.max(1, Math.ceil(initialRect.width));
      const artHeight = Math.max(1, Math.ceil(initialRect.height));
      const bleed = computeSafeHorizontalBleed(article, initialRect, bgColor);
      const captureWidth = artWidth + bleed.left + bleed.right;
      const dpr = window.devicePixelRatio || 1;
      const pad = 10;
      const WATERMARK_FOOTER_H = 22;
      const footerH = watermarkEnabled ? WATERMARK_FOOTER_H : 0;
      const MAX_CANVAS_HEIGHT = 16384;
      const MAX_CANVAS_AREA = 64_000_000;
      const rawCanvasW = Math.round((captureWidth + pad * 2) * dpr);
      const rawCanvasH = Math.round((artHeight + pad * 2 + footerH) * dpr);
      const areaScale = rawCanvasW * rawCanvasH > MAX_CANVAS_AREA
        ? Math.sqrt(MAX_CANVAS_AREA / (rawCanvasW * rawCanvasH))
        : 1;
      const heightScale = rawCanvasH > MAX_CANVAS_HEIGHT ? (MAX_CANVAS_HEIGHT / rawCanvasH) : 1;
      const canvasScale = Math.min(1, heightScale, areaScale);

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(rawCanvasW * canvasScale));
      canvas.height = Math.max(1, Math.round(rawCanvasH * canvasScale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Contexto gráfico 2D indisponível para capturar o post.');
      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      let captured = 0;
      let sliceIndex = 0;
      let lastCaptureTime = 0;

      while (captured < artHeight - 1 && sliceIndex < 12) {
        if (!article.isConnected) {
          throw new Error('Post removido da página durante a captura.');
        }
        const curRect = article.getBoundingClientRect();
        const curDocTop = curRect.top + window.scrollY;
        const viewportH = Math.max(1, document.documentElement?.clientHeight || window.innerHeight || 1);
        const topMargin = sliceIndex === 0 && artHeight <= viewportH - 140 ? 128 : 12;
        const targetScroll = Math.max(0, Math.round(curDocTop + captured - topMargin));
        window.scrollTo({ top: targetScroll, behavior: 'instant' });
        await waitFrames();

        if (!article.isConnected) {
          throw new Error('Post removido da página durante a captura.');
        }
        let live = article.getBoundingClientRect();
        if (hideOccludingElements(article, live, hiddenSet, restoredStyles)) {
          await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 45)));
          live = article.getBoundingClientRect();
        }

        const elapsed = Date.now() - lastCaptureTime;
        if (sliceIndex > 0 && elapsed < 560) {
          await new Promise((r) => setTimeout(r, 560 - elapsed));
        }

        const liveViewportW = Math.max(1, document.documentElement?.clientWidth || window.innerWidth || 1);
        const liveViewportH = Math.max(1, document.documentElement?.clientHeight || window.innerHeight || 1);
        const fullViewportW = Math.max(1, window.innerWidth || liveViewportW);
        const fullViewportH = Math.max(1, window.innerHeight || liveViewportH);
        const visTop = Math.max(0, live.top);
        const visBottom = Math.min(liveViewportH, live.bottom);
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
        const vv = window.visualViewport;
        const isPinchZoomed = Boolean(
          vv && Number.isFinite(vv.scale) && Math.abs(vv.scale - 1) > 0.01 && vv.width > 0 && vv.height > 0
        );
        const vvOffsetX = isPinchZoomed ? (vv.offsetLeft || 0) : 0;
        const vvOffsetY = isPinchZoomed ? (vv.offsetTop || 0) : 0;
        const imgScaleX = isPinchZoomed
          ? (img.width > 0 ? img.width / vv.width : dpr * vv.scale)
          : resolveCaptureScale(img.width, fullViewportW, liveViewportW, dpr);
        const imgScaleY = isPinchZoomed
          ? (img.height > 0 ? img.height / vv.height : dpr * vv.scale)
          : resolveCaptureScale(img.height, fullViewportH, liveViewportH, dpr);
        const visBoundW = isPinchZoomed ? vv.width : liveViewportW;

        const sliceH = bandEnd - drawStart;
        const cropLeftCss = live.left - bleed.left - vvOffsetX;
        const cropRightCss = live.left + artWidth + bleed.right - vvOffsetX;
        const visLeftCss = Math.max(0, cropLeftCss);
        const visRightCss = Math.min(visBoundW, cropRightCss);
        const srcX = Math.max(0, Math.floor(visLeftCss * imgScaleX));
        const srcRight = Math.min(img.width, Math.ceil(visRightCss * imgScaleX));
        const srcW = visRightCss > visLeftCss + 1 ? Math.max(0, srcRight - srcX) : 0;
        const srcY = Math.max(0, Math.round((live.top + drawStart - vvOffsetY) * imgScaleY));
        const srcH = Math.min(img.height - srcY, Math.round(sliceH * imgScaleY));

        if (srcW > 0 && srcH > 0) {
          const destOffsetXCss = visLeftCss - cropLeftCss;
          const destX = Math.round((pad + destOffsetXCss) * dpr * canvasScale);
          const destY = Math.round((pad + drawStart) * dpr * canvasScale);
          const destW = Math.max(1, Math.round((srcW / imgScaleX) * dpr * canvasScale));
          const destH = Math.max(1, Math.round(sliceH * dpr * canvasScale));
          ctx.drawImage(img, srcX, srcY, srcW, srcH, destX, destY, destW, destH);
        }

        captured = bandEnd;
        sliceIndex++;
      }

      let finalCanvas = canvas;
      let finalCssHeight = artHeight + pad * 2 + footerH;
      if (captured > 0 && captured < artHeight - 1) {
        const croppedH = Math.max(1, Math.min(canvas.height, Math.round((captured + pad * 2 + footerH) * dpr * canvasScale)));
        if (croppedH < canvas.height) {
          const cropped = document.createElement('canvas');
          cropped.width = canvas.width;
          cropped.height = croppedH;
          const cctx = cropped.getContext('2d');
          cctx.fillStyle = bgColor;
          cctx.fillRect(0, 0, cropped.width, croppedH);
          const copyH = Math.max(1, Math.min(croppedH, Math.round((captured + pad) * dpr * canvasScale)));
          cctx.drawImage(canvas, 0, 0, canvas.width, copyH, 0, 0, canvas.width, copyH);
          finalCanvas = cropped;
          finalCssHeight = captured + pad * 2 + footerH;
        }
      }

      if (footerH > 0) {
        drawPostWatermark(finalCanvas, captureWidth + pad * 2, finalCssHeight, footerH, pad, bgColor, dpr * canvasScale);
      }

      const meta = extractArticleMeta(article);
      const pngDataUrl = finalCanvas.toDataURL('image/png');
      let thumbDataUrl = '';
      try {
        const maxThumbDim = 360;
        const scale = Math.min(1, maxThumbDim / Math.max(1, finalCanvas.width, finalCanvas.height));
        const tc = document.createElement('canvas');
        tc.width = Math.max(1, Math.round(finalCanvas.width * scale));
        tc.height = Math.max(1, Math.round(finalCanvas.height * scale));
        const tctx = tc.getContext('2d');
        tctx.drawImage(finalCanvas, 0, 0, tc.width, tc.height);
        thumbDataUrl = tc.toDataURL('image/jpeg', 0.8);
      } catch {
        thumbDataUrl = '';
      }
      const filename = U.sanitizeFilename(
        `post_${U.sanitizeSegment(meta.author || 'x')}_${meta.postId || Date.now()}.png`,
        'png'
      );

      const captureRecord = {
        id: `x:post-capture:${meta.postId || Date.now()}`,
        kind: 'post-capture',
        pngDataUrl,
        thumbDataUrl,
        width: captureWidth + pad * 2,
        height: finalCssHeight,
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
      if (location.href === startHref) {
        window.scrollTo({ top: origScrollY, behavior: 'instant' });
      }
      restoreHiddenElements(restoredStyles);
      isCapturing = false;
    }
  }

  async function dataUrlToBlob(dataUrl) {
    if (globalThis.IBaixadorBrowser?.dataUrlToBlob) {
      return globalThis.IBaixadorBrowser.dataUrlToBlob(dataUrl);
    }
    const raw = String(dataUrl || '');
    const commaIdx = raw.indexOf(',');
    if (!/^data:/i.test(raw) || commaIdx < 5) throw new Error('Dados inválidos.');
    const headerParts = raw.slice(5, commaIdx).split(';');
    const body = raw.slice(commaIdx + 1);
    const mimeType = (headerParts[0] || 'application/octet-stream').trim() || 'application/octet-stream';
    const isBase64 = headerParts.slice(1).some((p) => p.trim().toLowerCase() === 'base64');
    if (isBase64) {
      const binary = atob(body);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Blob([bytes], { type: mimeType });
    }
    return new Blob([new TextEncoder().encode(decodeURIComponent(body))], { type: mimeType });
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

    const shadow = previewHost.attachShadow({ mode: 'closed' });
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
    closeBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      closePreviewCard();
    });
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
    dlBtn.addEventListener('click', async (e) => {
      if (!e.isTrusted) return;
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
    copyBtn.addEventListener('click', async (e) => {
      if (!e.isTrusted) return;
      try {
        const blob = await dataUrlToBlob(captureRecord.pngDataUrl);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        copyBtn.textContent = 'Copiado ✓';
        statusEl.textContent = 'Imagem copiada para a área de transferência.';
      } catch {
        const bgCopy = await safeSend({
          type: 'COPY_IMAGE_DATA_URL',
          dataUrl: captureRecord.pngDataUrl,
        });
        if (bgCopy?.ok) {
          copyBtn.textContent = 'Copiado ✓';
          statusEl.textContent = 'Imagem copiada para a área de transferência.';
        } else {
          statusEl.textContent = 'Falha ao copiar imagem (clique na página primeiro).';
        }
      }
    });

    const favBtn = document.createElement('button');
    favBtn.className = 'btn';
    favBtn.type = 'button';
    favBtn.textContent = '★ Favoritar';
    favBtn.addEventListener('click', async (e) => {
      if (!e.isTrusted) return;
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
          previewUrl: captureRecord.thumbDataUrl || captureRecord.pngDataUrl,
          thumbDataUrl: captureRecord.thumbDataUrl || '',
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
    const shadow = host.attachShadow({ mode: 'closed' });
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
    const articles = queryPostArticles();
    if (postId) {
      const cleanPostId = String(postId).replace(/\D+/g, '');
      if (cleanPostId) {
        // First pass: match the article's own focal status link (avoids matching a quoted tweet inside another article)
        for (const a of articles) {
          if (extractArticleMeta(a).postId === cleanPostId) {
            targetArticle = a;
            break;
          }
        }
        // Fallback: any status link inside the article
        if (!targetArticle) {
          for (const a of articles) {
            if (a.querySelector(`a[href*="/status/${cleanPostId}"]`)) {
              targetArticle = a;
              break;
            }
          }
        }
      }
      if (!targetArticle && strictPostMatch) {
        throw new Error('Este post não está visível no DOM atual do X. Role até ele na aba do X ou clique no ícone de câmera direto no post.');
      }
    } else {
      const pathMatch = String(location.pathname || '').match(/^\/[^/]+\/status\/(\d+)/i);
      const urlPostId = pathMatch ? pathMatch[1] : '';
      if (urlPostId) {
        for (const a of articles) {
          if (extractArticleMeta(a).postId === urlPostId) {
            targetArticle = a;
            break;
          }
        }
      }
    }
    if (!targetArticle) targetArticle = articles[0] || null;
    if (!targetArticle) throw new Error('Nenhum post visível encontrado para capturar.');
    return await captureArticleElement(targetArticle);
  }

  let observer = null;

  function scheduleScan(delayMs = 350) {
    if (!buttonEnabled || scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (buttonEnabled) injectCaptureButtons();
    }, delayMs);
  }

  function onVisibilityChange() {
    if (!document.hidden && buttonEnabled) {
      scheduleScan(120);
    }
  }

  function onRouteChange() {
    if (!document.hidden && buttonEnabled) {
      scheduleScan(250);
    }
  }

  function ensureObserverRunning() {
    if (!document.body || observer) return;
    observer = new MutationObserver((records) => {
      if (document.hidden || !buttonEnabled || scanTimer) return;
      let shouldScan = false;
      for (const m of records) {
        if (m.type !== 'childList') continue;
        for (const n of m.addedNodes) {
          if (n && n.nodeType === 1 && n.getAttribute?.('data-ibx-capture-btn') !== '1') {
            shouldScan = true;
            break;
          }
        }
        if (shouldScan) break;
        if (m.removedNodes) {
          for (const n of m.removedNodes) {
            if (
              n &&
              n.nodeType === 1 &&
              (n.getAttribute?.('data-ibx-capture-btn') === '1' ||
                Boolean(n.querySelector?.('[data-ibx-capture-btn="1"]')))
            ) {
              shouldScan = true;
              break;
            }
          }
        }
        if (shouldScan) break;
      }
      if (!shouldScan) return;
      scheduleScan(350);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('popstate', onRouteChange);
  }

  function stopObserver() {
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('popstate', onRouteChange);
  }

  function setButtonEnabled(enabled) {
    buttonEnabled = Boolean(enabled);
    if (buttonEnabled) {
      injectCaptureButtons();
      ensureObserverRunning();
    } else {
      stopObserver();
      removeCaptureButtons();
    }
  }

  function setWatermarkEnabled(enabled) {
    watermarkEnabled = Boolean(enabled);
  }

  function init() {
    try {
      ext?.storage?.local?.get?.({ xCaptureButtonEnabled: true, xCaptureAutoDownload: false, xCaptureWatermark: true })
        ?.then?.((res) => {
          buttonEnabled = res?.xCaptureButtonEnabled !== false;
          autoDownload = Boolean(res?.xCaptureAutoDownload);
          watermarkEnabled = res?.xCaptureWatermark !== false;
          if (buttonEnabled) {
            injectCaptureButtons();
            ensureObserverRunning();
          } else {
            stopObserver();
          }
        })
        ?.catch?.(() => {
          injectCaptureButtons();
          ensureObserverRunning();
        });
      ext?.storage?.onChanged?.addListener?.((changes) => {
        if (changes.xCaptureButtonEnabled) {
          setButtonEnabled(changes.xCaptureButtonEnabled.newValue !== false);
        }
        if (changes.xCaptureAutoDownload) {
          autoDownload = Boolean(changes.xCaptureAutoDownload.newValue);
        }
        if (changes.xCaptureWatermark) {
          watermarkEnabled = changes.xCaptureWatermark.newValue !== false;
        }
      });
    } catch {
      injectCaptureButtons();
      ensureObserverRunning();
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
    setWatermarkEnabled,
    findActionRow,
    injectCaptureButtons,
    resolveCaptureScale,
  };
})();
