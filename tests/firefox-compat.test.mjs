import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, relPath), 'utf8'));
}

function loadCompatAndSites(globals = {}) {
  const sandbox = {
    globalThis: null,
    self: null,
    URL,
    Blob,
    Uint8Array,
    atob,
    decodeURIComponent,
    encodeURIComponent,
    ...globals,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const compatCode = fs.readFileSync(path.join(rootDir, 'shared/browser-compat.js'), 'utf8');
  const sitesCode = fs.readFileSync(path.join(rootDir, 'shared/site-registry.js'), 'utf8');
  vm.runInNewContext(compatCode, sandbox);
  vm.runInNewContext(sitesCode, sandbox);
  return {
    B: sandbox.IBaixadorBrowser,
    Sites: sandbox.IBaixadorSites,
  };
}

test('manifest.firefox.json mirrors Chrome MV3 features with Firefox-specific settings', () => {
  const chromeManifest = readJson('manifest.json');
  const firefoxManifest = readJson('manifest.firefox.json');

  assert.equal(firefoxManifest.manifest_version, 3);
  assert.ok(
    firefoxManifest.version === chromeManifest.version ||
      firefoxManifest.version.startsWith(`${chromeManifest.version}.`),
    `Expected Firefox version ${firefoxManifest.version} to match or patch Chrome version ${chromeManifest.version}`
  );
  assert.equal(firefoxManifest.default_locale, chromeManifest.default_locale);
  assert.equal(firefoxManifest.name, chromeManifest.name);
  assert.equal(firefoxManifest.short_name, chromeManifest.short_name);
  assert.equal(firefoxManifest.description, chromeManifest.description);
  assert.deepEqual(firefoxManifest.icons, chromeManifest.icons);
  assert.deepEqual(firefoxManifest.action, chromeManifest.action);
  assert.deepEqual(firefoxManifest.commands, chromeManifest.commands);
  assert.deepEqual(firefoxManifest.host_permissions, chromeManifest.host_permissions);
  assert.deepEqual(firefoxManifest.content_scripts, chromeManifest.content_scripts);

  assert.equal(firefoxManifest.content_scripts[1].js[0], 'shared/browser-compat.js');
  assert.deepEqual(firefoxManifest.background, {
    scripts: ['background/service-worker.js'],
    type: 'module',
  });
  assert.equal(firefoxManifest.sidebar_action.default_panel, 'ui/gallery.html?mode=sidepanel');
  assert.equal(firefoxManifest.side_panel, undefined);

  assert.equal(firefoxManifest.permissions.includes('favicon'), false);
  assert.equal(firefoxManifest.permissions.includes('sidePanel'), false);
  assert.equal(firefoxManifest.permissions.includes('clipboardWrite'), true);

  const gecko = firefoxManifest.browser_specific_settings?.gecko;
  assert.ok(gecko?.id);
  assert.ok(Number(String(gecko?.strict_min_version || '0').split('.')[0]) >= 140);
  assert.deepEqual(gecko?.data_collection_permissions, { required: ['none'] });

  const referenced = [
    ...firefoxManifest.background.scripts,
    ...Object.values(firefoxManifest.icons),
    ...firefoxManifest.content_scripts.flatMap((cs) => cs.js),
    firefoxManifest.action.default_popup.split('?')[0],
    firefoxManifest.sidebar_action.default_panel.split('?')[0],
  ];
  for (const rel of referenced) {
    assert.equal(fs.existsSync(path.join(rootDir, rel)), true, `Missing file: ${rel}`);
  }
});

test('browser-compat detects Firefox, extracts UUID host, opens sidebar, and converts data URLs', async () => {
  let sidebarOpenCalls = 0;
  const fxUuid = '12345678-aaaa-bbbb-cccc-0123456789ab';
  const fakeBrowser = {
    runtime: {
      id: 'ibaixador@ibaixador.dev',
      getURL: (p = '') => `moz-extension://${fxUuid}/${p}`,
    },
    sidebarAction: {
      open: () => {
        sidebarOpenCalls++;
        return Promise.resolve();
      },
    },
  };

  const { B, Sites } = loadCompatAndSites({ browser: fakeBrowser });
  assert.equal(B.getExtApi(), fakeBrowser);
  assert.equal(B.isFirefox(), true);
  assert.equal(B.getExtensionHost(), fxUuid);
  assert.equal(B.getBrowserLabel(), 'Firefox');
  assert.equal(B.getCookieBrowserId(), 'firefox');
  assert.equal(B.supportsDirectoryPicker(), false);
  assert.equal(B.hasSidebarApi(), true);

  await B.openSidebar({ tabId: 42 });
  assert.equal(sidebarOpenCalls, 1);

  const blob = B.dataUrlToBlob('data:text/plain;base64,SGVsbG8=');
  assert.equal(blob.type, 'text/plain');
  assert.equal(await blob.text(), 'Hello');

  const site = Sites.resolveSiteInfo('https://example.com/post/1');
  assert.equal(site.fallbackFaviconUrl, 'https://example.com/favicon.ico');
  assert.equal(site.fallbackFaviconUrl.includes('/_favicon/'), false);
});

test('browser-compat supports Chrome runtime and sidePanel API', async () => {
  let sidePanelArgs = null;
  const chromeId = 'omnhhjpikolmkjkineepggcepfkcboba';
  const fakeChrome = {
    runtime: {
      id: chromeId,
      getURL: (p = '') => `chrome-extension://${chromeId}/${p}`,
    },
    sidePanel: {
      open: (opts) => {
        sidePanelArgs = opts;
        return Promise.resolve();
      },
    },
  };

  const { B, Sites } = loadCompatAndSites({
    chrome: fakeChrome,
    window: { showDirectoryPicker: () => Promise.resolve() },
  });
  assert.equal(B.getExtApi(), fakeChrome);
  assert.equal(B.isFirefox(), false);
  assert.equal(B.getExtensionHost(), chromeId);
  assert.equal(B.getBrowserLabel(), 'Chrome');
  assert.equal(B.getCookieBrowserId(), 'chrome');
  assert.equal(B.supportsDirectoryPicker(), true);
  assert.equal(B.hasSidebarApi(), true);

  await B.openSidebar({ tabId: 7 });
  assert.deepEqual({ ...sidePanelArgs }, { tabId: 7 });

  const site = Sites.resolveSiteInfo('https://example.com/post/1');
  assert.equal(
    site.fallbackFaviconUrl,
    `chrome-extension://${chromeId}//_favicon/?pageUrl=${encodeURIComponent('https://example.com')}&size=64`
  );
});

test('runtime scripts avoid direct chrome.* API calls outside browser-compat.js', () => {
  const checkedFiles = [
    'background/service-worker.js',
    'content/media-detector.js',
    'content/x-post-capture.js',
    'ui/gallery.js',
  ];
  for (const rel of checkedFiles) {
    const src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    const matches = src.match(/\bchrome\./g) || [];
    assert.equal(matches.length, 0, `${rel} still contains direct chrome.* references: ${matches.length}`);
  }
});
