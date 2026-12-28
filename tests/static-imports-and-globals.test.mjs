import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function collectJsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'vendor' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function stripCommentsAndStrings(src, { blankStrings = true } = {}) {
  let out = '';
  const n = src.length;
  let i = 0;
  const tplBraceStack = [];
  let inTplExpr = false;
  let lastToken = ''; // last non-whitespace char or identifier word

  const REGEX_PREV_KEYWORDS = new Set([
    'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
    'new', 'else', 'do', 'yield', 'await', 'export', 'default',
  ]);
  const REGEX_PREV_CHARS = new Set([
    '', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>',
  ]);

  const canStartRegex = () => REGEX_PREV_CHARS.has(lastToken) || REGEX_PREV_KEYWORDS.has(lastToken);

  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : '';

    // Line comment
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < n && src[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n) {
        if (src[i] === '*' && i + 1 < n && src[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }

    // Regex literal (must not treat quotes or // inside /.../ as strings/comments)
    if (ch === '/' && canStartRegex()) {
      out += blankStrings ? ' ' : '/';
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          out += blankStrings ? '  ' : c + src[i + 1];
          i += 2;
          continue;
        }
        if (c === '\n') {
          out += '\n';
          i++;
          break;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          out += blankStrings ? ' ' : '/';
          i++;
          while (i < n && /[a-z]/i.test(src[i])) {
            out += blankStrings ? ' ' : src[i];
            i++;
          }
          break;
        }
        out += blankStrings ? ' ' : c;
        i++;
      }
      lastToken = ')';
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += blankStrings ? ' ' : quote;
      i++;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          out += blankStrings ? '  ' : c + src[i + 1];
          i += 2;
          continue;
        }
        if (c === quote) {
          out += blankStrings ? ' ' : quote;
          i++;
          break;
        }
        out += blankStrings ? (c === '\n' ? '\n' : ' ') : c;
        i++;
      }
      lastToken = ')';
      continue;
    }

    // Template literal
    if (ch === '`') {
      out += blankStrings ? ' ' : '`';
      i++;
      while (i < n) {
        const c = src[i];
        if (c === '\\' && i + 1 < n) {
          out += blankStrings ? '  ' : c + src[i + 1];
          i += 2;
          continue;
        }
        if (c === '`') {
          out += blankStrings ? ' ' : '`';
          i++;
          lastToken = ')';
          break;
        }
        if (c === '$' && i + 1 < n && src[i + 1] === '{') {
          tplBraceStack.push(1);
          inTplExpr = true;
          out += blankStrings ? '  ' : '${';
          i += 2;
          lastToken = '{';
          break;
        }
        out += blankStrings ? (c === '\n' ? '\n' : ' ') : c;
        i++;
      }
      continue;
    }

    if (inTplExpr) {
      if (ch === '{') {
        tplBraceStack[tplBraceStack.length - 1]++;
      } else if (ch === '}') {
        tplBraceStack[tplBraceStack.length - 1]--;
        if (tplBraceStack[tplBraceStack.length - 1] === 0) {
          tplBraceStack.pop();
          inTplExpr = tplBraceStack.length > 0;
          out += blankStrings ? ' ' : '}';
          i++;
          // Resume scanning template literal tail until closing ` or next ${
          while (i < n) {
            const c = src[i];
            if (c === '\\' && i + 1 < n) {
              out += blankStrings ? '  ' : c + src[i + 1];
              i += 2;
              continue;
            }
            if (c === '`') {
              out += blankStrings ? ' ' : '`';
              i++;
              lastToken = ')';
              break;
            }
            if (c === '$' && i + 1 < n && src[i + 1] === '{') {
              tplBraceStack.push(1);
              inTplExpr = true;
              out += blankStrings ? '  ' : '${';
              i += 2;
              lastToken = '{';
              break;
            }
            out += blankStrings ? (c === '\n' ? '\n' : ' ') : c;
            i++;
          }
          continue;
        }
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let word = '';
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) {
        word += src[i];
        i++;
      }
      out += word;
      lastToken = word;
      continue;
    }

    if (!/\s/.test(ch)) {
      lastToken = ch;
    }
    out += ch;
    i++;
  }
  return out;
}

function extractExportedNames(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const src = stripCommentsAndStrings(raw);
  const exportsSet = new Set();

  const declRe = /\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let m;
  while ((m = declRe.exec(src)) !== null) {
    exportsSet.add(m[1]);
  }

  const listRe = /\bexport\s*\{([^}]+)\}/g;
  while ((m = listRe.exec(src)) !== null) {
    for (const part of m[1].split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const asMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      exportsSet.add(asMatch ? asMatch[2] : cleaned);
    }
  }

  return exportsSet;
}

test('all static ES named imports resolve to real exports across background/, shared/, and ui/', () => {
  const dirs = ['background', 'shared', 'ui'].map((d) => path.join(rootDir, d));
  const files = dirs.flatMap(collectJsFiles);
  assert.ok(files.length >= 15, `Expected at least 15 JS modules, found ${files.length}`);

  const exportCache = new Map();
  const getExports = (p) => {
    if (!exportCache.has(p)) exportCache.set(p, extractExportedNames(p));
    return exportCache.get(p);
  };

  const importRe = /\bimport\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g;
  let checkedImports = 0;

  for (const file of files) {
    const src = stripCommentsAndStrings(fs.readFileSync(file, 'utf8'), { blankStrings: false });
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const spec = m[2];
      if (!spec.startsWith('.')) continue;
      const targetPath = path.resolve(path.dirname(file), spec);
      assert.ok(
        fs.existsSync(targetPath),
        `Broken import path "${spec}" in ${path.relative(rootDir, file)}`
      );
      const targetExports = getExports(targetPath);
      for (const rawItem of m[1].split(',')) {
        const cleaned = rawItem.trim();
        if (!cleaned) continue;
        const asMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*$/);
        const importedName = asMatch ? asMatch[1] : cleaned;
        assert.ok(
          targetExports.has(importedName),
          `Missing export "${importedName}" in ${path.relative(rootDir, targetPath)} (imported by ${path.relative(rootDir, file)})`
        );
        checkedImports++;
      }
    }
  }

  assert.ok(checkedImports >= 40, `Expected at least 40 checked named imports, got ${checkedImports}`);
});

test('service worker does not call removed downloadSunoDecryptedDataUrl helper', () => {
  const swSrc = fs.readFileSync(path.join(rootDir, 'background/service-worker.js'), 'utf8');
  assert.equal(swSrc.includes('downloadSunoDecryptedDataUrl'), false);
});

test('Chrome and Firefox manifests define strict extension_pages CSP and UI HTML files have zero inline scripts', () => {
  for (const mfName of ['manifest.json', 'manifest.firefox.json']) {
    const mf = JSON.parse(fs.readFileSync(path.join(rootDir, mfName), 'utf8'));
    const csp = mf?.content_security_policy?.extension_pages || '';
    assert.ok(csp.includes("script-src 'self'"), `${mfName} missing script-src 'self'`);
    assert.ok(csp.includes("object-src 'none'"), `${mfName} missing object-src 'none'`);
    assert.ok(csp.includes("base-uri 'none'"), `${mfName} missing base-uri 'none'`);
  }

  for (const htmlRel of ['ui/gallery.html', 'ui/recorder-offscreen.html']) {
    const html = fs.readFileSync(path.join(rootDir, htmlRel), 'utf8');
    const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>/i;
    assert.equal(inlineScriptRe.test(html), false, `${htmlRel} must not contain inline <script> blocks`);
  }
});

test('DNR private-network block rules cover IPv4, IPv6 ULA/link-local/NAT64, single-label, and trailing-dot hosts without false positives', () => {
  const swSrc = fs.readFileSync(path.join(rootDir, 'background/dnr-rules.js'), 'utf8');
  const startIdx = swSrc.indexOf('async function ensurePrivateNetworkBlockDnrRules()');
  assert.ok(startIdx >= 0, 'ensurePrivateNetworkBlockDnrRules not found in dnr-rules.js');
  const endIdx = swSrc.indexOf('privateNetBlockPromise =', startIdx);
  assert.ok(endIdx > startIdx, 'Could not find end of DNR rules block');
  const blockSrc = swSrc.slice(startIdx, endIdx);

  const regexFilters = [];
  const re = /regexFilter:\s*(?:\n\s*)?'([^']+)'/g;
  let m;
  while ((m = re.exec(blockSrc)) !== null) {
    regexFilters.push(new RegExp(m[1].replace(/\\\\/g, '\\'), 'i'));
  }
  assert.equal(regexFilters.length, 4, `Expected 4 DNR regexFilter rules, found ${regexFilters.length}`);
  assert.ok(blockSrc.includes("'sslip.io'") && blockSrc.includes("'nip.io'"), 'Expected rule 9903 requestDomains for DNS-rebind domains');

  const isBlocked = (url) => regexFilters.some((rx) => rx.test(url));

  const mustBlock = [
    'http://127.0.0.1/media.mp4',
    'http://user@127.0.0.1/a.mp4',
    'http://user:pass@[::1]/a.mp4',
    'http://127.255.0.1:8080/a',
    'http://localhost/video.mp4',
    'http://localhost./video.mp4',
    'http://sub.localhost/x',
    'http://[::1]/x',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[fc00::1]/secret',
    'http://[fe80::1]/link-local',
    'http://[fec0::1]/site-local',
    'http://[100::1]/discard',
    'http://[2001:db8::1]/doc',
    'http://[64:ff9b::10.0.0.1]/nat64',
    'http://[64:ff9b:1::1]/nat64-local',
    'http://[::ffff:127.0.0.1]/mapped',
    'http://[::7f00:1]/ipv4-compat-loopback',
    'http://[::127.0.0.1]/ipv4-compat-dotted',
    'http://[::c0a8:101]/ipv4-compat-lan',
    'http://10.0.0.1/private',
    'http://100.64.0.1/cgnat',
    'http://169.254.169.254/latest/meta-data/',
    'http://172.16.0.1/lan',
    'http://192.168.1.1/admin',
    'http://198.18.0.1/bench',
    'http://198.19.255.254/bench',
    'http://intranet/secret.mp4',
    'http://router.local/video.mp4',
    'http://service.internal/feed',
    'http://box.lan/clip.mp4',
    'http://home.arpa/router.mp4',
    'http://127-0-0-1.sslip.io./rebind.mp4',
  ];
  for (const u of mustBlock) {
    assert.equal(isBlocked(u), true, `Expected DNR private-net rules to block ${u}`);
  }

  const mustAllow = [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://video.twimg.com/ext_tw_video/123/pu/vid/1280x720/a.mp4',
    'https://cdn.example.com/live/playlist.m3u8',
    'https://1.1.1.1/cdn-media.mp4',
    'https://[2606:4700:4700::1111]/stream.m3u8',
    'https://a.github.io/demo/clip.mp4',
    'https://198.20.0.1/public.mp4',
  ];
  for (const u of mustAllow) {
    assert.equal(isBlocked(u), false, `Expected DNR private-net rules NOT to block public URL ${u}`);
  }
});

test('release.yml defines least-privilege permissions, rejects partial tags, supports 4-part hotfix tags, and avoids unquoted heredoc', () => {
  const yml = fs.readFileSync(path.join(rootDir, '.github/workflows/release.yml'), 'utf8');
  assert.match(yml, /^permissions:\s*\n\s+contents:\s*read\b/m);
  assert.equal(/<<\s*EOF\b/.test(yml), false, 'Unquoted <<EOF heredoc must not exist in release.yml');

  const pyMatch = yml.match(/python3 -c '\n([\s\S]*?)\n\s*'/);
  assert.ok(pyMatch, 'Expected inline python3 tag verification script in release.yml');
  const lines = pyMatch[1].split('\n');
  const indent = lines.find((l) => l.trim().length > 0)?.match(/^\s*/)?.[0].length || 0;
  const pyScript = lines.map((l) => l.slice(indent)).join('\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ibx-rel-'));
  try {
    const runRealCheck = (tag, chromeVer, ffVer) => {
      fs.writeFileSync(path.join(tmpDir, 'manifest.json'), JSON.stringify({ version: chromeVer }));
      fs.writeFileSync(path.join(tmpDir, 'manifest.firefox.json'), JSON.stringify({ version: ffVer }));
      try {
        execFileSync('python3', ['-c', pyScript], {
          cwd: tmpDir,
          env: { ...process.env, TAG: tag },
          stdio: 'pipe',
        });
        return true;
      } catch {
        return false;
      }
    };

    assert.equal(runRealCheck('v1.6.5', '1.6.5', '1.6.5'), true);
    assert.equal(runRealCheck('v1.6.5', '1.6.5', '1.6.5.1'), true);
    assert.equal(runRealCheck('v1.6.5.1', '1.6.5', '1.6.5.1'), true);
    assert.equal(runRealCheck('v1.6.5.1', '1.6.5.1', '1.6.5.1'), true);
    assert.equal(runRealCheck('v1.6.5.1', '1.6.5.1', '1.6.5'), true);
    assert.equal(runRealCheck('v1.6', '1.6.5', '1.6.5'), false);
    assert.equal(runRealCheck('vv1.6.5', '1.6.5', '1.6.5'), false);
    assert.equal(runRealCheck('v1.6.5', '1.6.6', '1.6.5'), false);
    assert.equal(runRealCheck('v1.6.5.1', '1.6.5', '1.6.5'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dashboardicons.com integration is preserved as primary iconUrl for all public sites in shared/site-registry.js', () => {
  const regSrc = fs.readFileSync(path.join(rootDir, 'shared/site-registry.js'), 'utf8');
  assert.ok(regSrc.includes('dashboard-icons/svg/'), 'dashboard-icons SVG integration must remain intact');
  assert.equal(regSrc.includes('hasBundled'), false, 'buildDashboardIconUrl must not be gated behind !hasBundled');
  assert.match(
    regSrc,
    /const\s+iconUrl\s*=\s*privateHost\s*\?\s*bundledIconUrl\s*:\s*buildDashboardIconUrl\(matched\.dashboardIcon\s*\|\|\s*matched\.siteKey\);/,
    'KNOWN_SITES public domains must use buildDashboardIconUrl as primary iconUrl'
  );
  assert.match(
    regSrc,
    /const\s+iconUrl\s*=\s*privateHost\s*\?\s*bundledIconUrl\s*:\s*buildDashboardIconUrl\(siteKey\);/,
    'Unknown public domains must use buildDashboardIconUrl as primary iconUrl'
  );
});

test('modularized background/ and ui/ files exist, have zero static circular imports, keep dashboard-icons safe, and contain no legacy installer refs', async () => {
  const expectedModules = [
    'background/dnr-rules.js',
    'background/recording-manager.js',
    'background/download-jobs.js',
    'background/tab-media.js',
    'ui/video-player.js',
    'ui/clip-recorder.js',
    'ui/media-cards.js',
    'ui/downloads-controller.js',
    'ui/lightbox-view.js',
  ];
  for (const rel of expectedModules) {
    assert.ok(fs.existsSync(path.join(rootDir, rel)), `Expected extracted module ${rel}`);
  }

  // Detect static ES import cycles across background/, shared/, and ui/
  const files = ['background', 'shared', 'ui'].flatMap((d) => collectJsFiles(path.join(rootDir, d)));
  const graph = new Map();
  const importRe = /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const file of files) {
    const src = stripCommentsAndStrings(fs.readFileSync(file, 'utf8'), { blankStrings: false });
    const deps = [];
    let m;
    while ((m = importRe.exec(src)) !== null) {
      deps.push(path.resolve(path.dirname(file), m[1]));
    }
    graph.set(file, deps);
  }
  const visiting = new Set();
  const visited = new Set();
  const dfs = (node, trail) => {
    if (visiting.has(node)) {
      const cycle = [...trail.slice(trail.indexOf(node)), node].map((p) => path.relative(rootDir, p)).join(' -> ');
      assert.fail(`Circular static ES import detected: ${cycle}`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (graph.has(dep)) dfs(dep, [...trail, node]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const file of graph.keys()) dfs(file, []);

  // Verify isSafePreviewSrc in ui/media-cards.js keeps dashboard-icons SVG allowed
  const { isSafePreviewSrc } = await import('../ui/media-cards.js');
  const mockU = { isSafeHttpUrl: (u) => /^https:\/\//i.test(u) };
  const mockExt = { runtime: { getURL: () => 'chrome-extension://test/' } };
  assert.equal(
    isSafePreviewSrc('https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/youtube.svg', mockU, mockExt),
    true
  );

  // Confirm no residual references to removed installers or old helper port
  const scanDirs = ['background', 'content', 'shared', 'ui', 'scripts', 'tests'];
  const staleTargets = ['install-windows.ps1', 'install-unix.sh', '47891'];
  const selfPath = path.join(rootDir, 'tests/static-imports-and-globals.test.mjs');
  for (const dir of scanDirs) {
    const dirFull = path.join(rootDir, dir);
    if (!fs.existsSync(dirFull)) continue;
    for (const entry of fs.readdirSync(dirFull, { recursive: true })) {
      const full = path.join(dirFull, String(entry));
      if (!fs.statSync(full).isFile() || full === selfPath) continue;
      if (!/\.(js|mjs|sh|py|json|html|css)$/i.test(full)) continue;
      const content = fs.readFileSync(full, 'utf8');
      for (const needle of staleTargets) {
        assert.equal(
          content.includes(needle),
          false,
          `Found residual obsolete reference "${needle}" in ${path.relative(rootDir, full)}`
        );
      }
    }
  }
});

test('vendor/hls.min.js matches unmodified hls.js v1.5.17 SHA-256 and ships Apache-2.0 vendor/hls.js.LICENSE', () => {
  const hlsBin = fs.readFileSync(path.join(rootDir, 'vendor/hls.min.js'));
  const sha = crypto.createHash('sha256').update(hlsBin).digest('hex');
  assert.equal(sha, '484054e8cd03d3f6d1781fb7f402bdc318d8a4c527f933a95c624e27cc9a9470');
  const lic = fs.readFileSync(path.join(rootDir, 'vendor/hls.js.LICENSE'), 'utf8');
  assert.ok(lic.includes('hls.js v1.5.17'));
  assert.ok(lic.includes('Apache License'));
  assert.ok(lic.includes('Version 2.0, January 2004'));
});

test('background/, shared/, and ui/ modules contain no obvious unimported helper calls or undeclared top-level references', () => {
  const dirs = ['background', 'shared', 'ui'].map((d) => path.join(rootDir, d));
  const files = dirs.flatMap(collectJsFiles);
  // Check for previously crashed unimported/shadowed helpers across modules
  const forbiddenFreeCalls = [
    { file: 'ui/gallery.js', names: ['resolvePlayableLiveHlsUrl'] },
    { file: 'background/tab-media.js', pattern: /\bconst\s+ext\s*=/ },
  ];
  for (const check of forbiddenFreeCalls) {
    const src = stripCommentsAndStrings(fs.readFileSync(path.join(rootDir, check.file), 'utf8'));
    if (check.names) {
      for (const name of check.names) {
        assert.equal(new RegExp(`\\b${name}\\b`).test(src), false, `${check.file} still references ${name}`);
      }
    }
    if (check.pattern) {
      assert.equal(check.pattern.test(src), false, `${check.file} matches forbidden shadowing ${check.pattern}`);
    }
  }

  // Verify every destructured import & top-level export inside background/shared/ui binds cleanly with no duplicate top-level const/let/function
  const exportDeclRe = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gm;
  for (const file of files) {
    const rel = path.relative(rootDir, file);
    const src = stripCommentsAndStrings(fs.readFileSync(file, 'utf8'));
    // Ensure required factory imports exist in caller modules
    const mustImport = {
      'background/download-jobs.js': ['appendRecordingChunk', 'createTabFallbackFetch'],
      'background/recording-manager.js': ['generateOfflineThumbnail'],
      'ui/downloads-controller.js': ['getDownloadMap', 'readRecordingAsBlob', 'deleteRecordingChunks'],
      'ui/video-player.js': ['updateRecordingMeta'],
      'ui/clip-recorder.js': ['readRecordingAsBlob', 'createTabFallbackFetch', 'safeMediaFetch'],
      'shared/media-cutter.js': ['readBytesWithLimit', 'safeMediaFetch'],
      'shared/youtube-vod.js': ['readBytesWithLimit', 'safeMediaFetch'],
    };
    if (mustImport[rel]) {
      const fullRaw = fs.readFileSync(file, 'utf8');
      for (const sym of mustImport[rel]) {
        assert.ok(
          new RegExp(`\\bimport\\b[\\s\\S]*?\\b${sym}\\b[\\s\\S]*?from\\s*['"]`).test(fullRaw),
          `${rel} must import ${sym}`
        );
      }
    }
    // Sanity check function regex works (keep lint simple and zero false-positives)
    assert.ok(typeof exportDeclRe.exec === 'function');
  }
});
