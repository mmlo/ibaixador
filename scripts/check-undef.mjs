#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const GLOBAL_ALLOWLIST = new Set([
  // ECMAScript builtins & globals
  'Array', 'ArrayBuffer', 'BigInt', 'BigInt64Array', 'BigUint64Array', 'Boolean',
  'DataView', 'Date', 'Error', 'EvalError', 'Float32Array', 'Float64Array',
  'Function', 'Infinity', 'Int16Array', 'Int32Array', 'Int8Array', 'Intl',
  'JSON', 'Map', 'Math', 'NaN', 'Number', 'Object', 'Promise', 'Proxy',
  'RangeError', 'ReferenceError', 'Reflect', 'RegExp', 'Set', 'SharedArrayBuffer',
  'String', 'Symbol', 'SyntaxError', 'TypeError', 'URIError', 'Uint16Array',
  'Uint32Array', 'Uint8Array', 'Uint8ClampedArray', 'WeakMap', 'WeakRef', 'WeakSet',
  'arguments', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent',
  'escape', 'globalThis', 'isFinite', 'isNaN', 'parseFloat', 'parseInt',
  'undefined', 'unescape',
  // DOM / Web / Worker / Media / Storage APIs
  'AbortController', 'AbortSignal', 'Audio', 'AudioContext', 'AudioDecoder',
  'Blob', 'BroadcastChannel', 'CSS', 'Cache', 'CacheStorage', 'CanvasRenderingContext2D',
  'ClipboardItem', 'Comment', 'CompressionStream', 'CustomEvent', 'DOMException',
  'DOMParser', 'DecompressionStream', 'Document', 'DocumentFragment', 'Element',
  'EncodedAudioChunk', 'EncodedVideoChunk', 'Event', 'EventTarget', 'File',
  'FileReader', 'FileSystemDirectoryHandle', 'FileSystemFileHandle', 'FormData',
  'HTMLAudioElement', 'HTMLCanvasElement', 'HTMLElement', 'HTMLIFrameElement',
  'HTMLImageElement', 'HTMLMediaElement', 'HTMLVideoElement', 'Headers',
  'IDBDatabase', 'IDBKeyRange', 'IDBObjectStore', 'IDBRequest', 'IDBTransaction',
  'Image', 'ImageBitmap', 'ImageData', 'Location', 'ManagedMediaSource',
  'MediaError', 'MediaRecorder', 'MediaSource', 'MediaStream', 'MediaStreamTrack',
  'MessageChannel', 'MessagePort', 'MutationObserver', 'Navigator', 'Node',
  'NodeFilter', 'NodeList', 'Notification', 'OfflineAudioContext', 'OffscreenCanvas',
  'Path2D', 'Performance', 'PromiseRejectionEvent', 'ReadableStream', 'Request',
  'ResizeObserver', 'Response', 'ShadowRoot', 'SourceBuffer', 'Storage',
  'Text', 'TextDecoder', 'TextEncoder', 'TimeRanges', 'TransformStream',
  'TreeWalker', 'URL', 'URLSearchParams', 'VideoDecoder', 'WebSocket', 'Window',
  'Worker', 'WritableStream', 'XMLHttpRequest',
  'alert', 'atob', 'btoa', 'caches', 'cancelAnimationFrame', 'clearInterval',
  'clearTimeout', 'clients', 'cloneInto', 'confirm', 'console', 'createImageBitmap', 'crypto',
  'customElements', 'document', 'fetch', 'getComputedStyle', 'history', 'indexedDB',
  'localStorage', 'location', 'matchMedia', 'navigator', 'performance', 'prompt',
  'queueMicrotask', 'requestAnimationFrame', 'self', 'sessionStorage',
  'setInterval', 'setTimeout', 'structuredClone', 'webkitAudioContext', 'window',
  // WebExtension & bundled library globals
  'browser', 'chrome', 'Hls',
  // Project classic-script globals
  'IBaixadorBrowser', 'IBaixadorGenericAdapter', 'IBaixadorInstagramAdapter',
  'IBaixadorSites', 'IBaixadorSunoAdapter', 'IBaixadorUniversalVideoAdapter',
  'IBaixadorUtils', 'IBaixadorXAdapter', 'IBaixadorXCapture',
  'IBaixadorXVideosAdapter', 'IBaixadorYouTubeAdapter',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'new', 'of', 'else', 'do', 'export', 'default',
]);

const STMT_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends',
  'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof',
  'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);

const PUNCTS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=',
  '...', '==', '!=', '<=', '>=', '<<', '>>', '&&', '||', '??', '?.',
  '=>', '++', '--', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

function isIdStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdPart(ch) {
  return isIdStart(ch) || (ch >= '0' && ch <= '9');
}

function isWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v' || ch === '\u00a0' || ch === '\ufeff';
}

function tokenize(source) {
  const tokens = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let col = 1;

  // Stack for template literals: each entry holds { braceDepth }
  const tplStack = [];
  // Track open '(' tokens to detect `if (...) /regex/`
  const parenStack = [];

  function advance(count = 1) {
    for (let k = 0; k < count; k++) {
      if (source[i] === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  }

  function prevSigToken() {
    return tokens.length > 0 ? tokens[tokens.length - 1] : null;
  }

  function canStartRegex() {
    const prev = prevSigToken();
    if (!prev) return true;
    if (prev.type === 'id') {
      return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    }
    if (prev.type === 'punct') {
      if (prev.value === ')' && prev.isStmtHeaderClose) return true;
      if (prev.value === ')' || prev.value === ']' || prev.value === '++' || prev.value === '--') {
        return false;
      }
      return true;
    }
    if (prev.type === 'tpl_head' || prev.type === 'tpl_mid') return true;
    return false;
  }

  function scanTemplateContinuation(isHead, startLine, startCol) {
    let raw = '';
    while (i < n) {
      const ch = source[i];
      if (ch === '\\') {
        raw += ch;
        advance(1);
        if (i < n) { raw += source[i]; advance(1); }
        continue;
      }
      if (ch === '`') {
        advance(1);
        tokens.push({ type: isHead ? 'tpl_nosub' : 'tpl_tail', value: raw, line: startLine, col: startCol });
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        advance(2);
        tokens.push({ type: isHead ? 'tpl_head' : 'tpl_mid', value: raw, line: startLine, col: startCol });
        tplStack.push({ braceDepth: 0 });
        return;
      }
      raw += ch;
      advance(1);
    }
    tokens.push({ type: isHead ? 'tpl_nosub' : 'tpl_tail', value: raw, line: startLine, col: startCol });
  }

  while (i < n) {
    const ch = source[i];
    if (isWs(ch)) {
      advance(1);
      continue;
    }
    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') advance(1);
      continue;
    }
    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      advance(2);
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) advance(1);
      if (i < n) advance(2);
      continue;
    }
    const startLine = line;
    const startCol = col;

    // Template literal start
    if (ch === '`') {
      advance(1);
      scanTemplateContinuation(true, startLine, startCol);
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const q = ch;
      advance(1);
      while (i < n && source[i] !== q) {
        if (source[i] === '\\') {
          advance(1);
          if (i < n) advance(1);
        } else {
          advance(1);
        }
      }
      if (i < n) advance(1);
      tokens.push({ type: 'string', value: '', line: startLine, col: startCol });
      continue;
    }

    // Regex literal vs division
    if (ch === '/' && canStartRegex()) {
      advance(1);
      let inClass = false;
      while (i < n) {
        const c = source[i];
        if (c === '\\') {
          advance(1);
          if (i < n) advance(1);
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          advance(1);
          break;
        } else if (c === '\n') {
          break;
        }
        advance(1);
      }
      while (i < n && isIdPart(source[i])) advance(1);
      tokens.push({ type: 'regex', value: '', line: startLine, col: startCol });
      continue;
    }

    // Number literal
    if ((ch >= '0' && ch <= '9') || (ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      while (i < n && (isIdPart(source[i]) || source[i] === '.')) {
        if ((source[i] === 'e' || source[i] === 'E') && (source[i + 1] === '+' || source[i + 1] === '-')) {
          advance(2);
        } else {
          advance(1);
        }
      }
      tokens.push({ type: 'number', value: '', line: startLine, col: startCol });
      continue;
    }

    // Private identifier (#foo)
    if (ch === '#' && isIdStart(source[i + 1] || '')) {
      advance(1);
      let name = '#';
      while (i < n && isIdPart(source[i])) { name += source[i]; advance(1); }
      tokens.push({ type: 'private', value: name, line: startLine, col: startCol });
      continue;
    }

    // Identifier / keyword
    if (isIdStart(ch)) {
      let name = '';
      while (i < n && isIdPart(source[i])) { name += source[i]; advance(1); }
      tokens.push({ type: 'id', value: name, line: startLine, col: startCol });
      continue;
    }

    // Brace handling for template interpolation
    if (ch === '{') {
      if (tplStack.length > 0) tplStack[tplStack.length - 1].braceDepth++;
      advance(1);
      tokens.push({ type: 'punct', value: '{', line: startLine, col: startCol });
      continue;
    }
    if (ch === '}') {
      if (tplStack.length > 0) {
        const top = tplStack[tplStack.length - 1];
        if (top.braceDepth === 0) {
          tplStack.pop();
          advance(1);
          scanTemplateContinuation(false, startLine, startCol);
          continue;
        }
        top.braceDepth--;
      }
      advance(1);
      tokens.push({ type: 'punct', value: '}', line: startLine, col: startCol });
      continue;
    }

    // Multi-char punctuators
    let matchedPunct = '';
    for (const p of PUNCTS) {
      if (source.startsWith(p, i)) {
        matchedPunct = p;
        break;
      }
    }
    if (matchedPunct) {
      advance(matchedPunct.length);
      tokens.push({ type: 'punct', value: matchedPunct, line: startLine, col: startCol });
      continue;
    }

    // Single-char punctuator (track parens for stmt headers)
    if (ch === '(') {
      const prev = prevSigToken();
      const prev2 = tokens.length > 1 ? tokens[tokens.length - 2] : null;
      const isStmtHeader =
        prev?.type === 'id' &&
        STMT_PAREN_KEYWORDS.has(prev.value) &&
        prev2?.value !== '.' &&
        prev2?.value !== '?.';
      parenStack.push(isStmtHeader);
      advance(1);
      tokens.push({ type: 'punct', value: '(', line: startLine, col: startCol });
      continue;
    }
    if (ch === ')') {
      const isStmtHeaderClose = parenStack.pop() || false;
      advance(1);
      tokens.push({ type: 'punct', value: ')', isStmtHeaderClose, line: startLine, col: startCol });
      continue;
    }

    advance(1);
    tokens.push({ type: 'punct', value: ch, line: startLine, col: startCol });
  }
  return tokens;
}

class Scope {
  constructor(parent, isFunction = false) {
    this.parent = parent;
    this.isFunction = isFunction;
    this.bindings = new Set();
    this.labels = new Set();
  }
  functionScope() {
    let s = this;
    while (s && !s.isFunction) s = s.parent;
    return s || this;
  }
  has(name) {
    let s = this;
    while (s) {
      if (s.bindings.has(name)) return true;
      s = s.parent;
    }
    return false;
  }
}

export function checkSourceForUndef(source, filename = '<input>') {
  // Strip shebang line if present while keeping line numbers aligned
  const cleanSrc = source.startsWith('#!') ? source.replace(/^#![^\n]*/, '') : source;
  const tokens = tokenize(cleanSrc);
  const N = tokens.length;
  const errors = [];

  // Map each token index inside scopes to its enclosing AST-like pass via recursive descent
  const rootScope = new Scope(null, true);
  // Defer identifier checks until pass 2 of each scope so hoisting & forward function calls work
  const deferredRefs = []; // { scope, token }
  const seenErrorKeys = new Set();

  function addRef(scope, tok) {
    if (!tok || tok.type !== 'id' || KEYWORDS.has(tok.value)) return;
    deferredRefs.push({ scope, tok });
  }

  function peek(pos, off = 0) {
    const idx = pos + off;
    return idx >= 0 && idx < N ? tokens[idx] : null;
  }

  function findMatching(pos, open, close) {
    let depth = 0;
    for (let k = pos; k < N; k++) {
      const t = tokens[k];
      if (t.type === 'punct' && t.value === open) depth++;
      else if (t.type === 'punct' && t.value === close) {
        depth--;
        if (depth === 0) return k;
      } else if (t.type === 'tpl_head') {
        // Balance template braces implicitly via tokens (tpl_head/tpl_mid/tpl_tail already match)
        depth++;
      } else if (t.type === 'tpl_tail') {
        depth--;
        if (depth === 0) return k;
      }
    }
    return N;
  }

  // Hoist `var` and `function` declarations within a block (without entering nested functions/classes)
  function hoistBlock(start, end, fnScope, blockScope, hoistFuncsIntoBlock = false) {
    let p = start;
    while (p < end) {
      const t = tokens[p];
      if (!t) break;
      if (t.type === 'punct' && (t.value === '(' || t.value === '[')) {
        p = findMatching(p, t.value, t.value === '(' ? ')' : ']') + 1;
        continue;
      }
      if (t.type === 'id' && t.value === 'var') {
        p = collectPatternBindings(p + 1, end, fnScope, { isVar: true });
        continue;
      }
      if (t.type === 'id' && t.value === 'function') {
        let q = p + 1;
        if (tokens[q]?.value === '*') q++;
        if (tokens[q]?.type === 'id' && !KEYWORDS.has(tokens[q].value)) {
          (hoistFuncsIntoBlock ? blockScope : fnScope).bindings.add(tokens[q].value);
        }
        const openP = tokens.findIndex((tk, idx) => idx > p && idx < end && tk.value === '(');
        if (openP >= 0) {
          const closeP = findMatching(openP, '(', ')');
          const openB = closeP + 1;
          if (tokens[openB]?.value === '{') {
            p = findMatching(openB, '{', '}') + 1;
            continue;
          }
        }
      }
      if (t.type === 'id' && t.value === 'class') {
        const nameTok = tokens[p + 1];
        if (nameTok?.type === 'id' && !KEYWORDS.has(nameTok.value)) {
          blockScope.bindings.add(nameTok.value);
        }
        const openB = tokens.findIndex((tk, idx) => idx > p && idx < end && tk.value === '{');
        if (openB >= 0) {
          p = findMatching(openB, '{', '}') + 1;
          continue;
        }
      }
      if (t.type === 'punct' && t.value === '{') {
        const closeB = findMatching(p, '{', '}');
        // Still hoist `var` from nested blocks into fnScope!
        hoistVarsOnly(p + 1, closeB, fnScope);
        p = closeB + 1;
        continue;
      }
      p++;
    }
  }

  function hoistVarsOnly(start, end, fnScope) {
    let p = start;
    while (p < end) {
      const t = tokens[p];
      if (!t) break;
      if (t.type === 'id' && (t.value === 'function' || t.value === 'class')) {
        const openB = tokens.findIndex((tk, idx) => idx > p && idx < end && tk.value === '{');
        if (openB >= 0) {
          if (t.value === 'function' && tokens[p + 1]?.value !== '(' && tokens[p + 1]?.value !== '*') {
            // Do not hoist nested function expression/block-scoped decl across fn boundary
          }
          p = findMatching(openB, '{', '}') + 1;
          continue;
        }
      }
      if (t.type === 'id' && t.value === 'var') {
        p = collectPatternBindings(p + 1, end, fnScope, { isVar: true });
        continue;
      }
      p++;
    }
  }

  // Only records binding names without evaluating initializers (for hoisting)
  function collectPatternBindings(start, end, targetScope, { isVar = false } = {}) {
    let p = start;
    while (p < end) {
      const t = tokens[p];
      if (!t) break;
      if (t.type === 'punct' && t.value === ';') return p + 1;
      if (t.type === 'punct' && t.value === '...') { p++; continue; }
      if (t.type === 'id' && (t.value === 'in' || t.value === 'of')) return p + 1;
      if (t.type === 'id' && !KEYWORDS.has(t.value)) {
        targetScope.bindings.add(t.value);
        p++;
      } else if (t.type === 'punct' && t.value === '{') {
        const closeB = findMatching(p, '{', '}');
        p = collectDestructObjNames(p + 1, closeB, targetScope);
        p = closeB + 1;
      } else if (t.type === 'punct' && t.value === '[') {
        const closeA = findMatching(p, '[', ']');
        collectDestructArrNames(p + 1, closeA, targetScope);
        p = closeA + 1;
      }
      // Skip initializer until top-level ',' or ';'
      while (p < end) {
        const tk = tokens[p];
        if (tk.type === 'punct' && (tk.value === ',' || tk.value === ';')) break;
        if (tk.type === 'id' && (tk.value === 'in' || tk.value === 'of')) return p + 1;
        if (tk.type === 'punct' && (tk.value === '(' || tk.value === '[' || tk.value === '{')) {
          p = findMatching(p, tk.value, tk.value === '(' ? ')' : tk.value === '[' ? ']' : '}') + 1;
          continue;
        }
        p++;
      }
      if (isVar && tokens[p]?.value === ',') {
        p++;
        continue;
      }
      if (tokens[p]?.value === ',') {
        p++;
        continue;
      }
      return p;
    }
    return p;
  }

  function collectDestructObjNames(start, end, scope) {
    let p = start;
    while (p < end) {
      const t = tokens[p];
      if (t.type === 'punct' && (t.value === ',' || t.value === '...')) { p++; continue; }
      if (t.type === 'punct' && t.value === '[') {
        p = findMatching(p, '[', ']') + 1;
        if (tokens[p]?.value === ':') p++;
      } else if ((t.type === 'id' || t.type === 'string' || t.type === 'number') && tokens[p + 1]?.value === ':') {
        p += 2;
      } else if (t.type === 'id' && !KEYWORDS.has(t.value)) {
        scope.bindings.add(t.value);
        p++;
        while (p < end && tokens[p].value !== ',') {
          if (tokens[p].value === '(' || tokens[p].value === '[' || tokens[p].value === '{') {
            p = findMatching(p, tokens[p].value, tokens[p].value === '(' ? ')' : tokens[p].value === '[' ? ']' : '}') + 1;
          } else p++;
        }
        continue;
      } else {
        p++;
        continue;
      }
      // Now at target pattern after `:`
      const target = tokens[p];
      if (target?.value === '{') {
        const closeB = findMatching(p, '{', '}');
        collectDestructObjNames(p + 1, closeB, scope);
        p = closeB + 1;
      } else if (target?.value === '[') {
        const closeA = findMatching(p, '[', ']');
        collectDestructArrNames(p + 1, closeA, scope);
        p = closeA + 1;
      } else if (target?.type === 'id' && !KEYWORDS.has(target.value)) {
        scope.bindings.add(target.value);
        p++;
      }
      while (p < end && tokens[p].value !== ',') {
        if (tokens[p].value === '(' || tokens[p].value === '[' || tokens[p].value === '{') {
          p = findMatching(p, tokens[p].value, tokens[p].value === '(' ? ')' : tokens[p].value === '[' ? ']' : '}') + 1;
        } else p++;
      }
    }
    return p;
  }

  function collectDestructArrNames(start, end, scope) {
    let p = start;
    while (p < end) {
      const t = tokens[p];
      if (t.type === 'punct' && (t.value === ',' || t.value === '...')) { p++; continue; }
      if (t.type === 'punct' && t.value === '{') {
        const closeB = findMatching(p, '{', '}');
        collectDestructObjNames(p + 1, closeB, scope);
        p = closeB + 1;
      } else if (t.type === 'punct' && t.value === '[') {
        const closeA = findMatching(p, '[', ']');
        collectDestructArrNames(p + 1, closeA, scope);
        p = closeA + 1;
      } else if (t.type === 'id' && !KEYWORDS.has(t.value)) {
        scope.bindings.add(t.value);
        p++;
      } else {
        p++;
      }
      while (p < end && tokens[p].value !== ',') {
        if (tokens[p].value === '(' || tokens[p].value === '[' || tokens[p].value === '{') {
          p = findMatching(p, tokens[p].value, tokens[p].value === '(' ? ')' : tokens[p].value === '[' ? ']' : '}') + 1;
        } else p++;
      }
    }
  }

  // Parse a parameter list inside `(...)`, binding names into fnScope and checking default exprs
  function parseParams(start, end, fnScope) {
    let p = start;
    while (p < end) {
      const t = tokens[p];
      if (t.type === 'punct' && (t.value === ',' || t.value === '...')) { p++; continue; }
      p = parseBindingPattern(p, end, fnScope, fnScope);
      if (tokens[p]?.value === '=') {
        p = parseExprUntil(p + 1, end, fnScope, (tk) => tk.type === 'punct' && tk.value === ',');
      }
      if (tokens[p]?.value === ',') p++;
    }
  }

  function parseBindingPattern(pos, end, bindScope, exprScope) {
    const t = tokens[pos];
    if (!t || pos >= end) return pos;
    if (t.type === 'id' && !KEYWORDS.has(t.value)) {
      bindScope.bindings.add(t.value);
      return pos + 1;
    }
    if (t.type === 'punct' && t.value === '{') {
      const closeB = Math.min(end, findMatching(pos, '{', '}'));
      let p = pos + 1;
      while (p < closeB) {
        const tk = tokens[p];
        if (tk.type === 'punct' && (tk.value === ',' || tk.value === '...')) { p++; continue; }
        if (tk.type === 'punct' && tk.value === '[') {
          const closeK = Math.min(closeB, findMatching(p, '[', ']'));
          parseExprRange(p + 1, closeK, exprScope);
          p = closeK + 1;
          if (tokens[p]?.value === ':') {
            p = parseBindingPattern(p + 1, closeB, bindScope, exprScope);
          }
        } else if ((tk.type === 'id' || tk.type === 'string' || tk.type === 'number') && tokens[p + 1]?.value === ':') {
          p = parseBindingPattern(p + 2, closeB, bindScope, exprScope);
        } else if (tk.type === 'id' && !KEYWORDS.has(tk.value)) {
          bindScope.bindings.add(tk.value);
          p++;
        } else {
          p++;
          continue;
        }
        if (tokens[p]?.value === '=') {
          p = parseExprUntil(p + 1, closeB, exprScope, (x) => x.type === 'punct' && x.value === ',');
        }
        if (tokens[p]?.value === ',') p++;
      }
      return closeB + 1;
    }
    if (t.type === 'punct' && t.value === '[') {
      const closeA = Math.min(end, findMatching(pos, '[', ']'));
      let p = pos + 1;
      while (p < closeA) {
        const tk = tokens[p];
        if (tk.type === 'punct' && (tk.value === ',' || tk.value === '...')) { p++; continue; }
        p = parseBindingPattern(p, closeA, bindScope, exprScope);
        if (tokens[p]?.value === '=') {
          p = parseExprUntil(p + 1, closeA, exprScope, (x) => x.type === 'punct' && x.value === ',');
        }
        if (tokens[p]?.value === ',') p++;
      }
      return closeA + 1;
    }
    return pos + 1;
  }

  function parseImportDecl(pos, end, moduleScope) {
    let p = pos + 1;
    if (tokens[p]?.value === '(') {
      // Dynamic import(...)
      const closeP = Math.min(end, findMatching(p, '(', ')'));
      parseExprRange(p + 1, closeP, moduleScope);
      return closeP + 1;
    }
    if (tokens[p]?.type === 'string') return p + 1;
    while (p < end) {
      const t = tokens[p];
      if (!t || (t.type === 'punct' && t.value === ';')) return p + 1;
      if (t.type === 'id' && t.value === 'from') {
        return Math.min(end, p + 2 + (tokens[p + 2]?.value === ';' ? 1 : 0));
      }
      if (t.type === 'punct' && t.value === '*') {
        if (tokens[p + 1]?.value === 'as' && tokens[p + 2]?.type === 'id') {
          moduleScope.bindings.add(tokens[p + 2].value);
          p += 3;
          continue;
        }
      } else if (t.type === 'punct' && t.value === '{') {
        const closeB = Math.min(end, findMatching(p, '{', '}'));
        let q = p + 1;
        while (q < closeB) {
          if (tokens[q]?.value === ',') { q++; continue; }
          if (tokens[q]?.type === 'id') {
            if (tokens[q + 1]?.value === 'as' && tokens[q + 2]?.type === 'id') {
              moduleScope.bindings.add(tokens[q + 2].value);
              q += 3;
            } else {
              moduleScope.bindings.add(tokens[q].value);
              q++;
            }
          } else q++;
        }
        p = closeB + 1;
        continue;
      } else if (t.type === 'id' && !KEYWORDS.has(t.value)) {
        moduleScope.bindings.add(t.value);
      }
      p++;
    }
    return p;
  }

  function parseObjectLiteral(start, end, scope) {
    let p = start;
    while (p < end) {
      const t = tokens[p];
      if (!t) break;
      if (t.type === 'punct' && t.value === ',') { p++; continue; }
      if (t.type === 'punct' && t.value === '...') {
        p = parseExprUntil(p + 1, end, scope, (tk) => tk.type === 'punct' && tk.value === ',');
        continue;
      }
      // Optional async / * / get / set prefix for object methods
      if (
        t.type === 'id' &&
        (t.value === 'async' || t.value === 'get' || t.value === 'set') &&
        tokens[p + 1] &&
        tokens[p + 1].value !== ':' &&
        tokens[p + 1].value !== ',' &&
        tokens[p + 1].value !== '('
      ) {
        p++;
      }
      if (tokens[p]?.value === '*') p++;

      const keyTok = tokens[p];
      if (!keyTok || p >= end) break;

      if (keyTok.type === 'punct' && keyTok.value === '[') {
        const closeK = Math.min(end, findMatching(p, '[', ']'));
        parseExprRange(p + 1, closeK, scope);
        p = closeK + 1;
      } else {
        p++;
      }

      const next = tokens[p];
      if (!next || next.value === ',') {
        // Shorthand property: `{ foo }`
        if (keyTok.type === 'id' && !KEYWORDS.has(keyTok.value)) addRef(scope, keyTok);
        if (next?.value === ',') p++;
        continue;
      }
      if (next.value === ':') {
        p = parseExprUntil(p + 1, end, scope, (tk) => tk.type === 'punct' && tk.value === ',');
        if (tokens[p]?.value === ',') p++;
        continue;
      }
      if (next.value === '(') {
        // Object method shorthand `foo(a, b) { ... }`
        const closeP = Math.min(end, findMatching(p, '(', ')'));
        const fnScope = new Scope(scope, true);
        parseParams(p + 1, closeP, fnScope);
        if (tokens[closeP + 1]?.value === '{') {
          const closeB = Math.min(end, findMatching(closeP + 1, '{', '}'));
          parseBlock(closeP + 2, closeB, fnScope, false);
          p = closeB + 1;
        } else {
          p = closeP + 1;
        }
        if (tokens[p]?.value === ',') p++;
        continue;
      }
      if (next.value === '=') {
        // Default value in destructuring shorthand used inside expr
        if (keyTok.type === 'id' && !KEYWORDS.has(keyTok.value)) addRef(scope, keyTok);
        p = parseExprUntil(p + 1, end, scope, (tk) => tk.type === 'punct' && tk.value === ',');
        if (tokens[p]?.value === ',') p++;
        continue;
      }
    }
  }

  function parseClassBody(start, end, scope) {
    let p = start;
    while (p < end) {
      const t = tokens[p];
      if (!t || (t.type === 'punct' && t.value === ';')) { p++; continue; }
      if (t.type === 'id' && (t.value === 'static' || t.value === 'async' || t.value === 'get' || t.value === 'set')) {
        if (t.value === 'static' && tokens[p + 1]?.value === '{') {
          const closeSB = Math.min(end, findMatching(p + 1, '{', '}'));
          parseBlock(p + 2, closeSB, new Scope(scope, true), false);
          p = closeSB + 1;
          continue;
        }
        if (tokens[p + 1] && tokens[p + 1].value !== '(' && tokens[p + 1].value !== '=' && tokens[p + 1].value !== ';') {
          p++;
          continue;
        }
      }
      if (t.type === 'punct' && t.value === '*') { p++; continue; }
      if (t.type === 'punct' && t.value === '[') {
        const closeK = Math.min(end, findMatching(p, '[', ']'));
        parseExprRange(p + 1, closeK, scope);
        p = closeK + 1;
      } else {
        p++;
      }
      if (tokens[p]?.value === '(') {
        const closeP = Math.min(end, findMatching(p, '(', ')'));
        const fnScope = new Scope(scope, true);
        parseParams(p + 1, closeP, fnScope);
        if (tokens[closeP + 1]?.value === '{') {
          const closeB = Math.min(end, findMatching(closeP + 1, '{', '}'));
          parseBlock(closeP + 2, closeB, fnScope, false);
          p = closeB + 1;
        } else {
          p = closeP + 1;
        }
      } else if (tokens[p]?.value === '=') {
        p = parseExprUntil(p + 1, end, scope, (tk) => tk.type === 'punct' && tk.value === ';');
      }
    }
  }

  function parseFunctionLike(pos, end, outerScope, { isDecl = false } = {}) {
    let p = pos + 1;
    if (tokens[p]?.value === '*') p++;
    const fnScope = new Scope(outerScope, true);
    const nameTok = tokens[p];
    if (nameTok?.type === 'id' && !KEYWORDS.has(nameTok.value)) {
      if (isDecl) {
        outerScope.functionScope().bindings.add(nameTok.value);
      } else {
        fnScope.bindings.add(nameTok.value);
      }
      p++;
    }
    if (tokens[p]?.value === '(') {
      const closeP = Math.min(end, findMatching(p, '(', ')'));
      parseParams(p + 1, closeP, fnScope);
      p = closeP + 1;
    }
    if (tokens[p]?.value === '{') {
      const closeB = Math.min(end, findMatching(p, '{', '}'));
      parseBlock(p + 1, closeB, fnScope, false);
      return closeB + 1;
    }
    return p;
  }

  function parseClassLike(pos, end, outerScope, { isDecl = false } = {}) {
    let p = pos + 1;
    const classScope = new Scope(outerScope, false);
    const nameTok = tokens[p];
    if (nameTok?.type === 'id' && !KEYWORDS.has(nameTok.value)) {
      if (isDecl) outerScope.bindings.add(nameTok.value);
      else classScope.bindings.add(nameTok.value);
      p++;
    }
    if (tokens[p]?.type === 'id' && tokens[p].value === 'extends') {
      p = parseExprUntil(p + 1, end, classScope, (tk) => tk.type === 'punct' && tk.value === '{');
    }
    if (tokens[p]?.value === '{') {
      const closeB = Math.min(end, findMatching(p, '{', '}'));
      parseClassBody(p + 1, closeB, classScope);
      return closeB + 1;
    }
    return p;
  }

  function parseExprUntil(start, end, scope, stopPred) {
    let p = start;
    let ternaryDepth = 0;
    while (p < end) {
      const t = tokens[p];
      if (!t) break;
      if (ternaryDepth === 0 && stopPred(t, p)) return p;
      p = parseSingleExprToken(p, end, scope, (delta) => { ternaryDepth = Math.max(0, ternaryDepth + delta); });
    }
    return p;
  }

  function parseExprRange(start, end, scope) {
    return parseExprUntil(start, end, scope, () => false);
  }

  function isPropertyAccessPrev(pos) {
    const prev = peek(pos, -1);
    return Boolean(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'));
  }

  function parseSingleExprToken(p, end, scope, onTernary = () => {}) {
    const t = tokens[p];
    if (!t || p >= end) return end;

    if (t.type === 'punct' && t.value === '?') {
      onTernary(1);
      return p + 1;
    }
    if (t.type === 'punct' && t.value === ':') {
      onTernary(-1);
      return p + 1;
    }
    // Single-param arrow function: `x => ...`
    if (
      t.type === 'id' &&
      !KEYWORDS.has(t.value) &&
      !isPropertyAccessPrev(p) &&
      tokens[p + 1]?.type === 'punct' &&
      tokens[p + 1].value === '=>'
    ) {
      const fnScope = new Scope(scope, true);
      fnScope.bindings.add(t.value);
      const bodyStart = p + 2;
      if (tokens[bodyStart]?.value === '{') {
        const closeB = Math.min(end, findMatching(bodyStart, '{', '}'));
        parseBlock(bodyStart + 1, closeB, fnScope, false);
        return closeB + 1;
      }
      return parseExprUntil(bodyStart, end, fnScope, (tk) =>
        tk.type === 'punct' && (tk.value === ',' || tk.value === ';' || tk.value === ':' || tk.value === ')' || tk.value === ']' || tk.value === '}')
      );
    }
    // `async x => ...` or `async (...) => ...`
    if (t.type === 'id' && t.value === 'async' && !isPropertyAccessPrev(p)) {
      const next = tokens[p + 1];
      if (next?.type === 'id' && next.value === 'function') {
        return parseFunctionLike(p + 1, end, scope, { isDecl: false });
      }
      if (next?.type === 'id' && !KEYWORDS.has(next.value) && tokens[p + 2]?.value === '=>') {
        return parseSingleExprToken(p + 1, end, scope, onTernary);
      }
      if (next?.value === '(') {
        const closeP = Math.min(end, findMatching(p + 1, '(', ')'));
        if (tokens[closeP + 1]?.value === '=>') {
          const fnScope = new Scope(scope, true);
          parseParams(p + 2, closeP, fnScope);
          const bodyStart = closeP + 2;
          if (tokens[bodyStart]?.value === '{') {
            const closeB = Math.min(end, findMatching(bodyStart, '{', '}'));
            parseBlock(bodyStart + 1, closeB, fnScope, false);
            return closeB + 1;
          }
          return parseExprUntil(bodyStart, end, fnScope, (tk) =>
            tk.type === 'punct' && (tk.value === ',' || tk.value === ';' || tk.value === ':' || tk.value === ')' || tk.value === ']' || tk.value === '}')
          );
        }
      }
    }
    // Parenthesized expression OR arrow params `(...) => ...`
    if (t.type === 'punct' && t.value === '(') {
      const closeP = Math.min(end, findMatching(p, '(', ')'));
      if (tokens[closeP + 1]?.value === '=>') {
        const fnScope = new Scope(scope, true);
        parseParams(p + 1, closeP, fnScope);
        const bodyStart = closeP + 2;
        if (tokens[bodyStart]?.value === '{') {
          const closeB = Math.min(end, findMatching(bodyStart, '{', '}'));
          parseBlock(bodyStart + 1, closeB, fnScope, false);
          return closeB + 1;
        }
        return parseExprUntil(bodyStart, end, fnScope, (tk) =>
          tk.type === 'punct' && (tk.value === ',' || tk.value === ';' || tk.value === ':' || tk.value === ')' || tk.value === ']' || tk.value === '}')
        );
      }
      parseExprRange(p + 1, closeP, scope);
      return closeP + 1;
    }
    if (t.type === 'punct' && t.value === '{') {
      const closeB = Math.min(end, findMatching(p, '{', '}'));
      parseObjectLiteral(p + 1, closeB, scope);
      return closeB + 1;
    }
    if (t.type === 'punct' && t.value === '[') {
      const closeA = Math.min(end, findMatching(p, '[', ']'));
      parseExprRange(p + 1, closeA, scope);
      return closeA + 1;
    }
    if (t.type === 'tpl_head') {
      // Find matching tpl_tail and parse each `${...}` inside
      let q = p + 1;
      let tplDepth = 1;
      let exprStart = q;
      while (q < end && tplDepth > 0) {
        const tk = tokens[q];
        if (tk.type === 'tpl_head') {
          tplDepth++;
          q++;
        } else if (tplDepth === 1 && (tk.type === 'tpl_mid' || tk.type === 'tpl_tail')) {
          parseExprRange(exprStart, q, scope);
          if (tk.type === 'tpl_tail') {
            tplDepth = 0;
            return q + 1;
          }
          exprStart = q + 1;
          q++;
        } else if (tk.type === 'tpl_tail') {
          tplDepth--;
          q++;
        } else {
          q++;
        }
      }
      return q;
    }
    if (t.type === 'id' && t.value === 'function' && !isPropertyAccessPrev(p)) {
      return parseFunctionLike(p, end, scope, { isDecl: false });
    }
    if (t.type === 'id' && t.value === 'class' && !isPropertyAccessPrev(p)) {
      return parseClassLike(p, end, scope, { isDecl: false });
    }
    if (t.type === 'id' && t.value === 'import' && !isPropertyAccessPrev(p)) {
      return parseImportDecl(p, end, scope);
    }
    // `typeof bareIdent` does not throw ReferenceError for undeclared globals
    if (t.type === 'id' && t.value === 'typeof' && !isPropertyAccessPrev(p)) {
      const next = tokens[p + 1];
      const after = tokens[p + 2];
      if (
        next?.type === 'id' &&
        !KEYWORDS.has(next.value) &&
        !(after?.type === 'punct' && (after.value === '.' || after.value === '?.' || after.value === '['))
      ) {
        return p + 2;
      }
      return p + 1;
    }
    if (t.type === 'id' && !KEYWORDS.has(t.value) && !isPropertyAccessPrev(p)) {
      addRef(scope, t);
    }
    return p + 1;
  }

  function parseBlock(start, end, scope, isModuleRoot = false) {
    hoistBlock(start, end, scope.functionScope(), scope, !isModuleRoot && !scope.isFunction);
    let p = start;
    while (p < end) {
      p = parseStatement(p, end, scope, isModuleRoot);
    }
  }

  function parseStatement(p, end, scope, isModuleRoot = false) {
    const t = tokens[p];
    if (!t || p >= end) return end;
    if (t.type === 'punct' && t.value === ';') return p + 1;

    // Labelled statement `label: stmt`
    if (t.type === 'id' && !KEYWORDS.has(t.value) && tokens[p + 1]?.value === ':') {
      scope.labels.add(t.value);
      return p + 2;
    }

    // `break label` / `continue label`
    if (t.type === 'id' && (t.value === 'break' || t.value === 'continue')) {
      const next = tokens[p + 1];
      if (next && next.line === t.line && next.type === 'id' && !KEYWORDS.has(next.value)) {
        return p + 2;
      }
      return p + 1;
    }

    // Block statement
    if (t.type === 'punct' && t.value === '{') {
      const closeB = Math.min(end, findMatching(p, '{', '}'));
      parseBlock(p + 1, closeB, new Scope(scope, false), false);
      return closeB + 1;
    }

    // `import`
    if (t.type === 'id' && t.value === 'import' && isModuleRoot) {
      return parseImportDecl(p, end, scope);
    }

    // `export`
    if (t.type === 'id' && t.value === 'export') {
      const next = tokens[p + 1];
      if (next?.value === '{') {
        const closeB = Math.min(end, findMatching(p + 1, '{', '}'));
        const isReExport = tokens[closeB + 1]?.type === 'id' && tokens[closeB + 1].value === 'from';
        if (!isReExport) {
          let q = p + 2;
          while (q < closeB) {
            if (tokens[q]?.value === ',') { q++; continue; }
            if (tokens[q]?.type === 'id' && !KEYWORDS.has(tokens[q].value)) {
              addRef(scope, tokens[q]);
              if (tokens[q + 1]?.value === 'as') q += 3;
              else q++;
            } else q++;
          }
        }
        return isReExport ? Math.min(end, closeB + 3) : closeB + 1;
      }
      if (next?.value === '*') {
        let q = p + 2;
        if (tokens[q]?.value === 'as') q += 2;
        if (tokens[q]?.value === 'from') q += 2;
        return Math.min(end, q);
      }
      if (next?.value === 'default') {
        const afterDef = tokens[p + 2];
        if (afterDef?.value === 'function') return parseFunctionLike(p + 2, end, scope, { isDecl: true });
        if (afterDef?.value === 'async' && tokens[p + 3]?.value === 'function') return parseFunctionLike(p + 3, end, scope, { isDecl: true });
        if (afterDef?.value === 'class') return parseClassLike(p + 2, end, scope, { isDecl: true });
        return parseExprUntil(p + 2, end, scope, (tk) => tk.type === 'punct' && tk.value === ';');
      }
      return p + 1;
    }

    // Variable declarations (`const`, `let`, `var`)
    if (t.type === 'id' && (t.value === 'const' || t.value === 'let' || t.value === 'var')) {
      const bindTarget = t.value === 'var' ? scope.functionScope() : scope;
      let q = p + 1;
      while (q < end) {
        q = parseBindingPattern(q, end, bindTarget, scope);
        if (tokens[q]?.value === '=') {
          q = parseExprUntil(q + 1, end, scope, (tk) => tk.type === 'punct' && (tk.value === ',' || tk.value === ';'));
        }
        if (tokens[q]?.value === ',') {
          q++;
          continue;
        }
        break;
      }
      return tokens[q]?.value === ';' ? q + 1 : q;
    }

    // Function declaration (sync/async)
    if (t.type === 'id' && t.value === 'async' && tokens[p + 1]?.value === 'function') {
      return parseFunctionLike(p + 1, end, scope, { isDecl: true });
    }
    if (t.type === 'id' && t.value === 'function') {
      return parseFunctionLike(p, end, scope, { isDecl: true });
    }

    // Class declaration
    if (t.type === 'id' && t.value === 'class') {
      return parseClassLike(p, end, scope, { isDecl: true });
    }

    // `for (...)` / `for await (...)`
    if (t.type === 'id' && t.value === 'for') {
      let openP = p + 1;
      if (tokens[openP]?.value === 'await') openP++;
      if (tokens[openP]?.value === '(') {
        const closeP = Math.min(end, findMatching(openP, '(', ')'));
        const loopScope = new Scope(scope, false);
        let q = openP + 1;
        if (tokens[q]?.type === 'id' && (tokens[q].value === 'const' || tokens[q].value === 'let' || tokens[q].value === 'var')) {
          const bindTarget = tokens[q].value === 'var' ? scope.functionScope() : loopScope;
          q++;
          while (q < closeP) {
            q = parseBindingPattern(q, closeP, bindTarget, loopScope);
            if (tokens[q]?.value === '=') {
              q = parseExprUntil(q + 1, closeP, loopScope, (tk) => tk.type === 'punct' && (tk.value === ',' || tk.value === ';'));
            }
            if (tokens[q]?.value === ',') { q++; continue; }
            break;
          }
          if (tokens[q]?.type === 'id' && (tokens[q].value === 'in' || tokens[q].value === 'of')) {
            parseExprRange(q + 1, closeP, loopScope);
          } else {
            parseExprRange(q, closeP, loopScope);
          }
        } else {
          parseExprRange(q, closeP, loopScope);
        }
        return parseStatement(closeP + 1, end, loopScope, false);
      }
    }

    // `catch (err) { ... }` / `catch { ... }`
    if (t.type === 'id' && t.value === 'catch') {
      const catchScope = new Scope(scope, false);
      let q = p + 1;
      if (tokens[q]?.value === '(') {
        const closeP = Math.min(end, findMatching(q, '(', ')'));
        parseParams(q + 1, closeP, catchScope);
        q = closeP + 1;
      }
      if (tokens[q]?.value === '{') {
        const closeB = Math.min(end, findMatching(q, '{', '}'));
        parseBlock(q + 1, closeB, catchScope, false);
        return closeB + 1;
      }
      return q;
    }

    // `switch (expr) { ... }`
    if (t.type === 'id' && t.value === 'switch' && tokens[p + 1]?.value === '(') {
      const closeP = Math.min(end, findMatching(p + 1, '(', ')'));
      parseExprRange(p + 2, closeP, scope);
      if (tokens[closeP + 1]?.value === '{') {
        const closeB = Math.min(end, findMatching(closeP + 1, '{', '}'));
        parseBlock(closeP + 2, closeB, new Scope(scope, false), false);
        return closeB + 1;
      }
      return closeP + 1;
    }

    // `if` / `while` / `with`
    if (t.type === 'id' && (t.value === 'if' || t.value === 'while' || t.value === 'with') && tokens[p + 1]?.value === '(') {
      const closeP = Math.min(end, findMatching(p + 1, '(', ')'));
      parseExprRange(p + 2, closeP, scope);
      return parseStatement(closeP + 1, end, scope, false);
    }

    // `case expr:` / `default:`
    if (t.type === 'id' && t.value === 'case') {
      const colonPos = parseExprUntil(p + 1, end, scope, (tk) => tk.type === 'punct' && tk.value === ':');
      return tokens[colonPos]?.value === ':' ? colonPos + 1 : colonPos;
    }
    if (t.type === 'id' && (t.value === 'default' || t.value === 'else' || t.value === 'try' || t.value === 'finally' || t.value === 'do')) {
      return p + 1 + (tokens[p + 1]?.value === ':' ? 1 : 0);
    }

    // Expression statement (also covers `return`, `throw`, etc.)
    const stmtStart = (t.type === 'id' && (t.value === 'return' || t.value === 'throw')) ? p + 1 : p;
    let q = stmtStart;
    while (q < end) {
      const tk = tokens[q];
      if (!tk) break;
      if (tk.type === 'punct' && tk.value === ';') return q + 1;
      if (tk.type === 'punct' && tk.value === '}') return q;
      q = parseSingleExprToken(q, end, scope);
      // Automatic semicolon check across newline when next token cleanly starts a statement
      const prevTok = tokens[q - 1];
      const nextTok = tokens[q];
      if (
        prevTok &&
        nextTok &&
        nextTok.line > prevTok.line &&
        !isContinuationPunct(prevTok) &&
        !isContinuationPrefix(nextTok)
      ) {
        break;
      }
    }
    return q === p ? p + 1 : q;
  }

  function isContinuationPunct(tok) {
    if (tok.type === 'tpl_head' || tok.type === 'tpl_mid') return true;
    if (tok.type === 'id') return REGEX_PRECEDING_KEYWORDS.has(tok.value) || tok.value === 'extends';
    if (tok.type === 'punct') {
      return !['}', ')', ']', '++', '--', ';'].includes(tok.value);
    }
    return false;
  }

  function isContinuationPrefix(tok) {
    if (tok.type === 'punct') {
      return ['.', '?.', ':', '?', '&&', '||', '??', ',', '+', '-', '*', '/', '%', '**', '=', '===', '!==', '==', '!=', '<', '>', '<=', '>=', '&', '|', '^', '=>'].includes(tok.value);
    }
    if (tok.type === 'id') return tok.value === 'in' || tok.value === 'instanceof';
    return false;
  }

  parseBlock(0, N, rootScope, true);

  for (const { scope, tok } of deferredRefs) {
    if (scope.has(tok.value) || GLOBAL_ALLOWLIST.has(tok.value)) continue;
    const key = `${tok.line}:${tok.col}:${tok.value}`;
    if (seenErrorKeys.has(key)) continue;
    seenErrorKeys.add(key);
    errors.push({
      file: filename,
      line: tok.line,
      col: tok.col,
      name: tok.value,
      message: `${filename}:${tok.line}:${tok.col}: Undeclared identifier '${tok.value}'`,
    });
  }

  return errors;
}

function collectFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (/\.(js|mjs)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const targets = process.argv.slice(2).length > 0
    ? process.argv.slice(2).map((p) => path.resolve(p))
    : ['background', 'content', 'shared', 'ui'].flatMap((d) => collectFiles(path.join(ROOT_DIR, d)));
  const allErrors = [];
  for (const file of targets.sort()) {
    const rel = path.relative(ROOT_DIR, file);
    const src = fs.readFileSync(file, 'utf8');
    allErrors.push(...checkSourceForUndef(src, rel));
  }
  if (allErrors.length > 0) {
    for (const err of allErrors) console.error(err.message);
    process.exit(1);
  }
  console.log(`    check-undef: OK (${targets.length} files scanned, 0 undeclared identifiers)`);
}
