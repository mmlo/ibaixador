function getExtApi(extApi) {
  return extApi || globalThis.IBaixadorBrowser?.getExtApi?.() || globalThis.browser || null;
}

function getRawUiLanguage(extApi) {
  const ext = getExtApi(extApi);
  return String(ext?.i18n?.getUILanguage?.() || globalThis.navigator?.language || 'pt-BR').trim();
}

export function isPortugueseLocale(extApi = null) {
  return /^pt\b/i.test(getRawUiLanguage(extApi));
}

export function getYouTubeLocaleParams(extApi = null) {
  const raw = getRawUiLanguage(extApi).replace(/_/g, '-');
  const m = raw.match(/^([a-z]{2,3})(?:-([a-z]{2}))?/i);
  if (!m) return { hl: 'en', gl: 'US' };
  const lang = m[1].toLowerCase();
  const region = m[2] ? m[2].toUpperCase() : '';
  const hl = region ? `${lang}-${region}` : lang;
  const gl = region || (lang === 'pt' ? 'BR' : 'US');
  return { hl, gl };
}

function formatFallback(template, substitutions) {
  const text = String(template ?? '');
  if (!substitutions || substitutions.length === 0) return text;
  return text.replace(/\$\$|\$([1-9])/g, (match, idx) => {
    if (match === '$$') return '$';
    const pos = Number(idx) - 1;
    return pos >= 0 && pos < substitutions.length ? substitutions[pos] : match;
  });
}

export function t(key, fallback = '', substitutions = null, extApi = null) {
  const ext = getExtApi(extApi);
  const normalizedSubs =
    substitutions == null
      ? undefined
      : Array.isArray(substitutions)
        ? substitutions.map((s) => String(s ?? ''))
        : [String(substitutions)];
  if (typeof ext?.i18n?.getMessage === 'function') {
    try {
      const msg = normalizedSubs
        ? ext.i18n.getMessage(key, normalizedSubs)
        : ext.i18n.getMessage(key);
      if (msg) return msg;
    } catch {
      // Fall back to default copy
    }
  }
  return formatFallback(fallback, normalizedSubs);
}

export function applyStaticI18n(doc = globalThis.document, extApi = null) {
  if (!doc?.documentElement) return;
  const ext = getExtApi(extApi);
  const isPt = isPortugueseLocale(ext);
  doc.documentElement.lang = isPt ? 'pt-BR' : 'en';
  if (isPt || typeof ext?.i18n?.getMessage !== 'function') return;

  const titleMsg = ext.i18n.getMessage('uiPageTitle');
  if (titleMsg) doc.title = titleMsg;
  for (const el of doc.querySelectorAll('[data-i18n]')) {
    const msg = ext.i18n.getMessage(el.dataset.i18n);
    if (msg) el.textContent = msg;
  }
  for (const el of doc.querySelectorAll('[data-i18n-title]')) {
    const msg = ext.i18n.getMessage(el.dataset.i18nTitle);
    if (msg) el.title = msg;
  }
  for (const el of doc.querySelectorAll('[data-i18n-placeholder]')) {
    const msg = ext.i18n.getMessage(el.dataset.i18nPlaceholder);
    if (msg) el.placeholder = msg;
  }
  for (const el of doc.querySelectorAll('[data-i18n-aria-label]')) {
    const msg = ext.i18n.getMessage(el.dataset.i18nAriaLabel);
    if (msg) el.setAttribute('aria-label', msg);
  }
}
