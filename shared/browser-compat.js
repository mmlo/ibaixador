(function initIBaixadorBrowser(root) {
  'use strict';

  function getExtApi() {
    if (typeof root.browser !== 'undefined' && root.browser?.runtime?.id) {
      return root.browser;
    }
    return root.chrome || root.browser || null;
  }

  function isFirefox() {
    const ext = getExtApi();
    try {
      const baseUrl = ext?.runtime?.getURL?.('');
      if (typeof baseUrl === 'string' && baseUrl.startsWith('moz-extension://')) {
        return true;
      }
    } catch {
      // ignore outside extension context
    }
    return typeof root.browser !== 'undefined' && typeof root.browser.sidebarAction !== 'undefined';
  }

  function getExtensionHost() {
    const ext = getExtApi();
    try {
      const baseUrl = ext?.runtime?.getURL?.('');
      if (typeof baseUrl === 'string' && baseUrl) {
        return new URL(baseUrl).hostname;
      }
    } catch {
      // ignore and fall back to runtime.id
    }
    return ext?.runtime?.id || '';
  }

  function getBrowserLabel() {
    return isFirefox() ? 'Firefox' : 'Chrome';
  }

  function supportsDirectoryPicker() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
  }

  function hasSidebarApi() {
    return Boolean(
      (typeof root.browser !== 'undefined' && root.browser?.sidebarAction?.open) ||
        (typeof root.chrome !== 'undefined' && root.chrome?.sidePanel?.open)
    );
  }

  function openSidebar({ tabId, windowId } = {}) {
    if (typeof root.browser !== 'undefined' && root.browser?.sidebarAction?.open) {
      return root.browser.sidebarAction.open();
    }
    if (typeof root.chrome !== 'undefined' && root.chrome?.sidePanel?.open) {
      const target = windowId ? { windowId } : tabId ? { tabId } : null;
      if (!target) {
        return Promise.reject(new Error('Nenhuma janela ou aba ativa detectada para abrir o painel lateral.'));
      }
      return root.chrome.sidePanel.open(target);
    }
    return Promise.reject(new Error('Painel lateral indisponível neste navegador.'));
  }

  function dataUrlToBlob(dataUrl) {
    const raw = String(dataUrl || '');
    const commaIdx = raw.indexOf(',');
    if (!/^data:/i.test(raw) || commaIdx < 5) {
      throw new Error('Dados inválidos.');
    }
    const headerParts = raw.slice(5, commaIdx).split(';');
    const body = raw.slice(commaIdx + 1);
    const mimeType = (headerParts[0] || 'application/octet-stream').trim() || 'application/octet-stream';
    const isBase64 = headerParts.slice(1).some((p) => p.trim().toLowerCase() === 'base64');
    if (isBase64) {
      const binary = atob(body);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new Blob([bytes], { type: mimeType });
    }
    const decoded = decodeURIComponent(body);
    if (typeof TextEncoder === 'function') {
      return new Blob([new TextEncoder().encode(decoded)], { type: mimeType });
    }
    const utf8Binary = unescape(encodeURIComponent(decoded));
    const bytes = new Uint8Array(utf8Binary.length);
    for (let i = 0; i < utf8Binary.length; i++) {
      bytes[i] = utf8Binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  }

  root.IBaixadorBrowser = {
    getExtApi,
    isFirefox,
    getExtensionHost,
    getBrowserLabel,
    supportsDirectoryPicker,
    hasSidebarApi,
    openSidebar,
    dataUrlToBlob,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
