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

  function getCookieBrowserId() {
    return isFirefox() ? 'firefox' : 'chrome';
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
      const target = tabId ? { tabId } : windowId ? { windowId } : null;
      if (!target) {
        return Promise.reject(new Error('Nenhuma janela ou aba ativa detectada para abrir o painel lateral.'));
      }
      return root.chrome.sidePanel.open(target);
    }
    return Promise.reject(new Error('Painel lateral indisponível neste navegador.'));
  }

  function dataUrlToBlob(dataUrl) {
    const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(String(dataUrl || ''));
    if (!match) {
      throw new Error('Dados inválidos.');
    }
    const mimeType = match[1] || 'application/octet-stream';
    const binary = match[2] ? atob(match[3]) : decodeURIComponent(match[3]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  }

  root.IBaixadorBrowser = {
    getExtApi,
    isFirefox,
    getExtensionHost,
    getBrowserLabel,
    getCookieBrowserId,
    supportsDirectoryPicker,
    hasSidebarApi,
    openSidebar,
    dataUrlToBlob,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
