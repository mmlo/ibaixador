#!/usr/bin/env bash
set -euo pipefail

FALLBACK_REPO="mmlo/ibaixador"

SCRIPT_SOURCE="${BASH_SOURCE[0]:-$0}"
SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_SOURCE")" && pwd)"
SCRIPT_PATH="${SCRIPT_DIR}/$(basename "$SCRIPT_SOURCE")"

UNAME_S="$(uname -s)"
if [ "$UNAME_S" = "Darwin" ]; then
  OS_TYPE="macos"
  OS_LABEL="macOS"
  PASTE_SHORTCUT="Cmd+Shift+G depois Cmd+V"
  if [ -f "/Applications/iBaixador/extension/manifest.json" ] && [ -w "/Applications/iBaixador" ]; then
    DEFAULT_INSTALL_DIR="/Applications/iBaixador"
  else
    DEFAULT_INSTALL_DIR="${HOME}/Applications/iBaixador"
  fi
else
  OS_TYPE="linux"
  OS_LABEL="Linux"
  PASTE_SHORTCUT="Ctrl+V"
  DEFAULT_INSTALL_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/ibaixador"
fi

ZIP_PATH=""
INSTALL_DIR="$DEFAULT_INSTALL_DIR"
WITH_HELPER=0
NO_HELPER=0
DO_UNINSTALL=0
NO_OPEN=0
PAUSE_ON_EXIT=0
ASSUME_YES=0

usage() {
  cat <<EOF
iBaixador — Instalador Local (Linux & macOS)

Uso:
  $(basename "$0") [opções]

Opções:
  --zip <arquivo>        Caminho para ibaixador-vX.Y.Z.zip
  --install-dir <pasta>  Pasta fixa de instalação (padrão: $DEFAULT_INSTALL_DIR)
  --with-helper          Instala também o Companion Helper (yt-dlp + ffmpeg)
  --no-helper            Não instala o Companion Helper
  --uninstall            Remove a instalação e o serviço do Companion Helper
  --no-open              Não abre o guia HTML ao final
  --pause                Aguarda Enter ao finalizar (usado no .command)
  -y, --yes              Responde automaticamente às confirmações sem interação
  -h, --help             Mostra esta ajuda
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --zip)
      [ "$#" -ge 2 ] || { echo "ERRO: --zip exige um argumento." >&2; exit 1; }
      ZIP_PATH="$2"
      shift 2
      ;;
    --install-dir)
      [ "$#" -ge 2 ] || { echo "ERRO: --install-dir exige um argumento." >&2; exit 1; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --with-helper)
      WITH_HELPER=1
      shift
      ;;
    --no-helper)
      NO_HELPER=1
      shift
      ;;
    --uninstall)
      DO_UNINSTALL=1
      shift
      ;;
    --no-open)
      NO_OPEN=1
      shift
      ;;
    --pause)
      PAUSE_ON_EXIT=1
      shift
      ;;
    -y|--yes)
      ASSUME_YES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERRO: opção desconhecida: $1" >&2
      usage
      exit 1
      ;;
  esac
done

log_step() { printf '==> %s\n' "$1"; }
log_ok() { printf '[OK] %s\n' "$1"; }
log_warn() { printf '[AVISO] %s\n' "$1" >&2; }
log_err() { printf '[ERRO] %s\n' "$1" >&2; }

finish_pause() {
  if [ "$PAUSE_ON_EXIT" -eq 1 ] && [ -t 0 ]; then
    printf '\n'
    read -r -p "Pressione Enter para fechar..." _ || true
  fi
}

render_template() {
  local src_file="$1"
  local dst_file="$2"
  IBX_VERSION="$3" \
  IBX_INSTALL_PATH="$4" \
  IBX_OS_LABEL="$5" \
  IBX_MODE_TITLE="$6" \
  IBX_MODE_NOTE="$7" \
  IBX_PASTE_SHORTCUT="$8" \
  IBX_HELPER_STATUS="$9" \
  awk '
    function replace_all(str, pat, rep,    idx, out, plen) {
      out = ""
      plen = length(pat)
      while ((idx = index(str, pat)) > 0) {
        out = out substr(str, 1, idx - 1) rep
        str = substr(str, idx + plen)
      }
      return out str
    }
    {
      line = $0
      line = replace_all(line, "__IBX_VERSION__", ENVIRON["IBX_VERSION"])
      line = replace_all(line, "__IBX_INSTALL_PATH__", ENVIRON["IBX_INSTALL_PATH"])
      line = replace_all(line, "__IBX_OS_LABEL__", ENVIRON["IBX_OS_LABEL"])
      line = replace_all(line, "__IBX_MODE_TITLE__", ENVIRON["IBX_MODE_TITLE"])
      line = replace_all(line, "__IBX_MODE_NOTE__", ENVIRON["IBX_MODE_NOTE"])
      line = replace_all(line, "__IBX_PASTE_SHORTCUT__", ENVIRON["IBX_PASTE_SHORTCUT"])
      line = replace_all(line, "__IBX_HELPER_STATUS__", ENVIRON["IBX_HELPER_STATUS"])
      print line
    }
  ' "$src_file" > "$dst_file"
}

write_embedded_template() {
  cat > "$1" <<'EOF'
<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>iBaixador v__IBX_VERSION__ — Guia de Instalação Local</title>
  <link rel="icon" type="image/png" href="extension/icons/icon48.png" />
  <style>
    :root { color-scheme: dark; --bg:#0b0e14; --surface:#131823; --surface-2:#192130; --border:#263147; --text:#eef2f8; --muted:#9aa7bd; --accent:#38bdf8; --accent-2:#22c55e; --warn:#f59e0b; --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; }
    * { box-sizing: border-box; }
    body { margin:0; padding:28px 18px 48px; font-family:var(--sans); background:radial-gradient(circle at top right,#142238 0%,var(--bg) 52%); color:var(--text); line-height:1.55; }
    .container { max-width:820px; margin:0 auto; }
    .hero { background:linear-gradient(135deg,rgba(56,189,248,.14),rgba(34,197,94,.08)); border:1px solid var(--border); border-radius:16px; padding:24px 26px; margin-bottom:20px; }
    .hero-top { display:flex; align-items:center; gap:14px; }
    .hero-avatar { width:56px; height:56px; border-radius:14px; flex-shrink:0; }
    .badges { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; }
    .badge { display:inline-flex; align-items:center; padding:4px 10px; border-radius:999px; font-size:12px; font-weight:600; background:var(--surface-2); border:1px solid var(--border); color:var(--accent); }
    .badge.ok { color:var(--accent-2); }
    h1 { margin:0 0 8px; font-size:26px; }
    .subtitle { margin:0; color:var(--muted); font-size:15px; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:14px; padding:20px 22px; margin-bottom:16px; }
    .card h2 { margin:0 0 12px; font-size:17px; color:#fff; }
    .path-box { display:flex; flex-wrap:wrap; gap:10px; align-items:center; background:#0a0d12; border:1px solid var(--border); border-radius:10px; padding:12px 14px; }
    .path-box code { flex:1 1 320px; font-family:var(--mono); font-size:13px; color:#7dd3fc; word-break:break-all; user-select:all; }
    button.btn { border:1px solid #2b4c6f; background:#0ea5e9; color:#06101b; font-weight:700; font-size:13px; padding:9px 14px; border-radius:8px; cursor:pointer; }
    button.btn.secondary { background:var(--surface-2); color:var(--text); border-color:var(--border); font-weight:600; }
    button.btn.copied { background:var(--accent-2); border-color:var(--accent-2); color:#051b0d; }
    .browser-row { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }
    .steps { margin:0; padding-left:20px; }
    .steps li { margin-bottom:12px; }
    kbd { display:inline-block; padding:2px 7px; font-family:var(--mono); font-size:12px; background:var(--surface-2); border:1px solid var(--border); border-radius:6px; color:#fff; }
    .note { margin-top:12px; padding:11px 13px; border-radius:10px; background:rgba(245,158,11,.1); border:1px solid rgba(245,158,11,.35); color:#fde68a; font-size:13px; }
    .status-line { font-size:14px; color:var(--muted); margin:0; }
    .status-line strong { color:var(--text); }
  </style>
</head>
<body>
  <main class="container">
    <section class="hero">
      <div class="hero-top">
        <img class="hero-avatar" src="extension/icons/icon128.png" alt="iBaixador" width="56" height="56" onerror="this.style.display='none'" />
        <div>
          <div class="badges"><span class="badge">iBaixador v__IBX_VERSION__</span><span class="badge">__IBX_OS_LABEL__</span><span class="badge ok">100% Local &amp; Offline</span></div>
          <h1>__IBX_MODE_TITLE__</h1>
          <p class="subtitle">__IBX_MODE_NOTE__</p>
        </div>
      </div>
    </section>
    <section class="card">
      <h2>1. Pasta da extensão instalada</h2>
      <div class="path-box"><code id="install-path">__IBX_INSTALL_PATH__</code><button type="button" class="btn" data-copy-target="install-path">Copiar caminho</button></div>
      <div class="note">Não apague esta pasta após carregar no navegador: o Chrome/Brave/Edge lê os arquivos da extensão diretamente dela.</div>
    </section>
    <section class="card">
      <h2>2. Carregar no navegador (3 passos)</h2>
      <ol class="steps">
        <li>Abra a página de extensões do seu navegador:
          <div class="browser-row">
            <button type="button" class="btn secondary" data-copy-text="chrome://extensions">Copiar chrome://extensions</button>
            <button type="button" class="btn secondary" data-copy-text="brave://extensions">Copiar brave://extensions</button>
            <button type="button" class="btn secondary" data-copy-text="edge://extensions">Copiar edge://extensions</button>
          </div>
        </li>
        <li>Ative o <strong>Modo do desenvolvedor</strong> no canto superior direito.</li>
        <li>Clique em <strong>Carregar sem compactação</strong>, cole o caminho com <kbd>__IBX_PASTE_SHORTCUT__</kbd> e confirme.</li>
      </ol>
    </section>
    <section class="card">
      <h2>3. Atualizações futuras sem perder Favoritos</h2>
      <p class="status-line">Ao instalar uma nova versão na mesma pasta, abra <code>chrome://extensions</code> e clique em <strong>↻ (Recarregar)</strong> no cartão do iBaixador. Seus Favoritos (IndexedDB) permanecem intactos.</p>
    </section>
    <section class="card">
      <h2>4. Companion Helper Local (opcional)</h2>
      <p class="status-line"><strong>Status:</strong> __IBX_HELPER_STATUS__</p>
    </section>
    <section class="card">
      <h2>5. Desenvolvedor &amp; Suporte no Telegram</h2>
      <p class="status-line"><strong>Canal oficial (Desenvolvedor):</strong> <a href="https://t.me/iBaixadorBOT" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">https://t.me/iBaixadorBOT</a></p>
      <p class="status-line" style="margin-top:6px;"><strong>Grupo para dúvidas e suporte:</strong> <a href="https://t.me/iBaixador" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">https://t.me/iBaixador</a></p>
    </section>
  </main>
  <script>
    (function(){
      function fb(t){var a=document.createElement('textarea');a.value=t;a.style.position='fixed';a.style.top='-9999px';document.body.appendChild(a);a.select();try{document.execCommand('copy');}catch(e){}document.body.removeChild(a);}
      document.querySelectorAll('button[data-copy-target],button[data-copy-text]').forEach(function(b){
        b.addEventListener('click',function(){
          var tid=b.getAttribute('data-copy-target');
          var txt=tid?(document.getElementById(tid)||{}).textContent:b.getAttribute('data-copy-text');
          var orig=b.getAttribute('data-orig')||b.textContent; b.setAttribute('data-orig',orig);
          var done=function(){b.textContent='Copiado!';b.classList.add('copied');setTimeout(function(){b.textContent=orig;b.classList.remove('copied');},1600);};
          if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText((txt||'').trim()).then(done).catch(function(){fb((txt||'').trim());done();});}else{fb((txt||'').trim());done();}
        });
      });
    })();
  </script>
</body>
</html>
EOF
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest().lower())' "$file"
  else
    echo ""
  fi
}

verify_checksum_if_present() {
  local zip_file="$1"
  local zip_dir
  local zip_name
  zip_dir="$(dirname "$zip_file")"
  zip_name="$(basename "$zip_file")"
  local sums_file="${zip_dir}/SHA256SUMS.txt"
  [ -f "$sums_file" ] || return 0

  local expected=""
  expected="$(awk -v target="$zip_name" '
    /^[[:space:]]*[a-fA-F0-9]{64}[[:space:]]+/ {
      h = tolower($1)
      f = $2
      sub(/^\*/, "", f)
      n = split(f, parts, "/")
      if (parts[n] == target) {
        print h
        exit
      }
    }
  ' "$sums_file")"

  [ -n "$expected" ] || return 0

  local actual
  actual="$(compute_sha256 "$zip_file")"
  if [ -z "$actual" ]; then
    log_warn "Nenhuma ferramenta SHA-256 disponível; pulando validação de checksum."
    return 0
  fi
  if [ "$actual" != "$expected" ]; then
    log_err "Falha na verificação SHA-256 de $zip_name! Esperado: $expected | Obtido: $actual"
    exit 1
  fi
  log_ok "Integridade SHA-256 verificada ($zip_name)."
}

find_local_zip() {
  if [ -n "$ZIP_PATH" ]; then
    if [ ! -f "$ZIP_PATH" ]; then
      log_err "Arquivo ZIP não encontrado: $ZIP_PATH"
      exit 1
    fi
    local abs_dir
    abs_dir="$(cd "$(dirname "$ZIP_PATH")" && pwd)"
    printf '%s/%s\n' "$abs_dir" "$(basename "$ZIP_PATH")"
    return 0
  fi

  local search_dirs=(
    "$SCRIPT_DIR"
    "$(cd "${SCRIPT_DIR}/.." && pwd)"
    "$PWD"
    "${HOME}/Downloads"
    "${HOME}/Downloads/Telegram Desktop"
  )

  local candidates=()
  local dir f base
  for dir in "${search_dirs[@]}"; do
    [ -d "$dir" ] || continue
    for f in "${dir}"/ibaixador-v*.zip; do
      [ -f "$f" ] || continue
      base="$(basename "$f")"
      case "$base" in
        *-bundle.zip) continue ;;
      esac
      candidates+=("$f")
    done
  done

  if [ "${#candidates[@]}" -eq 0 ]; then
    return 1
  fi

  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import os, re, sys
def key(p):
    b = os.path.basename(p)
    m = re.search(r"ibaixador-v(\d+)\.(\d+)\.(\d+)", b)
    ver = tuple(int(x) for x in m.groups()) if m else (0, 0, 0)
    try:
        mt = os.path.getmtime(p)
    except OSError:
        mt = 0.0
    return (ver, mt)
print(max(sys.argv[1:], key=key))
' "${candidates[@]}"
    return 0
  fi

  # Fallback sem Python: ordena por versão numérica extraída do nome
  local best=""
  best="$(for f in "${candidates[@]}"; do
    base="$(basename "$f")"
    ver="$(printf '%s\n' "$base" | sed -n 's/.*ibaixador-v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1)"
    [ -n "$ver" ] || ver="0.0.0"
    printf '%s\t%s\n' "$ver" "$f"
  done | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 | cut -f2-)"
  printf '%s\n' "$best"
}

download_latest_zip() {
  local tmp_dir="$1"
  local api_url="https://api.github.com/repos/${FALLBACK_REPO}/releases/latest"
  command -v curl >/dev/null 2>&1 || {
    log_err "curl não encontrado para baixar o pacote do GitHub."
    exit 1
  }
  log_step "Consultando última versão no GitHub Releases..."
  local json_resp
  json_resp="$(curl -fsSL -H "User-Agent: iBaixador-Installer" "$api_url")"

  local asset_url=""
  local sha_url=""
  if command -v python3 >/dev/null 2>&1; then
    local parsed
    parsed="$(printf '%s' "$json_resp" | python3 -c '
import json, sys
data = json.load(sys.stdin)
zip_url = ""
sha_url = ""
for a in data.get("assets", []):
    name = a.get("name", "")
    if name.startswith("ibaixador-v") and name.endswith(".zip") and not name.endswith("-bundle.zip") and not zip_url:
        zip_url = a.get("browser_download_url", "")
    elif name == "SHA256SUMS.txt":
        sha_url = a.get("browser_download_url", "")
print(zip_url)
print(sha_url)
')"
    asset_url="$(printf '%s\n' "$parsed" | sed -n '1p')"
    sha_url="$(printf '%s\n' "$parsed" | sed -n '2p')"
  else
    asset_url="$(printf '%s\n' "$json_resp" | grep -oE 'https://[^"]+ibaixador-v[0-9]+\.[0-9]+\.[0-9]+\.zip' | head -n 1 || true)"
    sha_url="$(printf '%s\n' "$json_resp" | grep -oE 'https://[^"]+SHA256SUMS\.txt' | head -n 1 || true)"
  fi

  if [ -z "$asset_url" ]; then
    log_err "Não foi possível localizar ibaixador-v*.zip no último release do GitHub."
    exit 1
  fi

  mkdir -p "$tmp_dir"
  local dest_zip="${tmp_dir}/$(basename "$asset_url")"
  log_step "Baixando $(basename "$asset_url")..."
  curl -fsSL -L -H "User-Agent: iBaixador-Installer" "$asset_url" -o "$dest_zip"
  if [ -n "$sha_url" ]; then
    curl -fsSL -L -H "User-Agent: iBaixador-Installer" "$sha_url" -o "${tmp_dir}/SHA256SUMS.txt" || true
  fi
  printf '%s\n' "$dest_zip"
}

stop_and_remove_helper_service() {
  local expected_helper="${INSTALL_DIR}/helper/ibaixador_helper.py"
  if [ "$OS_TYPE" = "macos" ]; then
    local plist="${HOME}/Library/LaunchAgents/com.ibaixador.helper.plist"
    if [ -f "$plist" ] && grep -Fq "$expected_helper" "$plist" 2>/dev/null; then
      launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || launchctl unload "$plist" >/dev/null 2>&1 || true
      rm -f "$plist"
      log_ok "LaunchAgent removido: $plist"
    fi
  else
    local unit="${HOME}/.config/systemd/user/ibaixador-helper.service"
    if [ -f "$unit" ] && grep -Fq "$expected_helper" "$unit" 2>/dev/null; then
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now ibaixador-helper.service >/dev/null 2>&1 || true
      fi
      rm -f "$unit"
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user daemon-reload >/dev/null 2>&1 || true
      fi
      log_ok "Serviço systemd removido: $unit"
    fi
  fi
}

do_uninstall() {
  log_step "Desinstalando iBaixador de: $INSTALL_DIR"
  if [ "$ASSUME_YES" -ne 1 ] && [ -t 0 ]; then
    read -r -p "Deseja remover '$INSTALL_DIR' e o serviço do Companion Helper? [s/N] " ans || ans=""
    case "$ans" in
      s|S|sim|SIM|y|Y|yes|YES) ;;
      *)
        echo "Desinstalação cancelada."
        finish_pause
        exit 0
        ;;
    esac
  fi

  stop_and_remove_helper_service

  if [ -d "$INSTALL_DIR" ]; then
    rm -rf "$INSTALL_DIR"
    log_ok "Pasta removida: $INSTALL_DIR"
  else
    log_warn "Pasta não encontrada: $INSTALL_DIR"
  fi

  echo ""
  echo "Para concluir, abra chrome://extensions no navegador e remova o cartão do iBaixador."
  finish_pause
  exit 0
}

read_manifest_version() {
  local manifest_file="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8")).get("version",""))' "$manifest_file" 2>/dev/null || true
  else
    sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest_file" | head -n 1
  fi
}

extract_zip_to_dir() {
  local zip_file="$1"
  local target_dir="$2"
  if command -v unzip >/dev/null 2>&1; then
    unzip -oq "$zip_file" -d "$target_dir"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m zipfile -e "$zip_file" "$target_dir"
  else
    log_err "Instale 'unzip' ou 'python3' para extrair o pacote."
    exit 1
  fi
}

copy_to_clipboard() {
  local text="$1"
  if [ "$OS_TYPE" = "macos" ]; then
    if command -v pbcopy >/dev/null 2>&1; then
      printf '%s' "$text" | pbcopy && return 0
    fi
  else
    if [ -n "${WAYLAND_DISPLAY:-}" ] && command -v wl-copy >/dev/null 2>&1; then
      printf '%s' "$text" | wl-copy && return 0
    fi
    if command -v xclip >/dev/null 2>&1 && [ -n "${DISPLAY:-}" ]; then
      printf '%s' "$text" | xclip -selection clipboard && return 0
    fi
    if command -v xsel >/dev/null 2>&1 && [ -n "${DISPLAY:-}" ]; then
      printf '%s' "$text" | xsel --clipboard --input && return 0
    fi
  fi
  return 1
}

if [ "$DO_UNINSTALL" -eq 1 ]; then
  do_uninstall
fi

echo ""
echo "============================================================"
echo "  iBaixador — Instalador Local ($OS_LABEL)"
echo "============================================================"
echo ""

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ibaixador-install.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

RESOLVED_ZIP=""
if RESOLVED_ZIP="$(find_local_zip)"; then
  :
else
  log_warn "Arquivo ibaixador-v*.zip não encontrado localmente."
  SHOULD_DL=0
  if [ "$ASSUME_YES" -eq 1 ]; then
    SHOULD_DL=1
  elif [ -t 0 ]; then
    read -r -p "Deseja baixar a versão mais recente do servidor oficial (GitHub)? [S/n] " ans_dl || ans_dl="n"
    case "$ans_dl" in
      ""|s|S|sim|SIM|y|Y|yes|YES) SHOULD_DL=1 ;;
    esac
  fi
  if [ "$SHOULD_DL" -ne 1 ]; then
    log_err "Coloque ibaixador-vX.Y.Z.zip na mesma pasta deste script ou passe --zip <arquivo>."
    finish_pause
    exit 1
  fi
  RESOLVED_ZIP="$(download_latest_zip "$TMP_DIR")"
fi

log_step "Pacote selecionado: $RESOLVED_ZIP"
verify_checksum_if_present "$RESOLVED_ZIP"

mkdir -p "$INSTALL_DIR"
EXT_DIR="${INSTALL_DIR}/extension"
STAGING_DIR="${INSTALL_DIR}/_staging"

IS_UPDATE=0
PREV_VERSION=""
if [ -f "${EXT_DIR}/manifest.json" ]; then
  IS_UPDATE=1
  PREV_VERSION="$(read_manifest_version "${EXT_DIR}/manifest.json")"
fi

rm -rf "$STAGING_DIR"
mkdir -p "$STAGING_DIR"

log_step "Extraindo extensão..."
extract_zip_to_dir "$RESOLVED_ZIP" "$STAGING_DIR"

if [ ! -f "${STAGING_DIR}/manifest.json" ]; then
  # Normaliza caso exista uma única subpasta contendo manifest.json
  sub_count="$(find "$STAGING_DIR" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
  if [ "$sub_count" = "1" ]; then
    inner_dir="$(find "$STAGING_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    if [ -f "${inner_dir}/manifest.json" ]; then
      mv "${inner_dir}"/* "$STAGING_DIR/"
      rmdir "$inner_dir"
    fi
  fi
fi

if [ ! -f "${STAGING_DIR}/manifest.json" ]; then
  log_err "O pacote ZIP não contém manifest.json válido."
  finish_pause
  exit 1
fi

rm -rf "$EXT_DIR"
mv "$STAGING_DIR" "$EXT_DIR"

VERSION="$(read_manifest_version "${EXT_DIR}/manifest.json")"
[ -n "$VERSION" ] || VERSION="1.6.1"
printf '%s\n' "$VERSION" > "${INSTALL_DIR}/version.txt"

if [ "$IS_UPDATE" -eq 1 ]; then
  log_ok "Extensão atualizada (v${PREV_VERSION:-?} -> v${VERSION}) em: $EXT_DIR"
else
  log_ok "Extensão instalada (v${VERSION}) em: $EXT_DIR"
fi

# --- Companion Helper (Opcional) ---
INSTALL_HELPER=0
HELPER_STATUS="Não instalado (opcional — a extensão funciona normalmente sem ele)"

if [ "$WITH_HELPER" -eq 1 ]; then
  INSTALL_HELPER=1
elif [ "$NO_HELPER" -eq 1 ] || [ "$ASSUME_YES" -eq 1 ]; then
  INSTALL_HELPER=0
elif [ -t 0 ]; then
  echo ""
  read -r -p "Deseja instalar o Companion Helper local (yt-dlp + ffmpeg, porta 47891)? [s/N] " ans_h || ans_h="n"
  case "$ans_h" in
    s|S|sim|SIM|y|Y|yes|YES) INSTALL_HELPER=1 ;;
  esac
fi

if [ "$INSTALL_HELPER" -eq 1 ]; then
  log_step "Configurando Companion Helper local..."
  HELPER_DIR="${INSTALL_DIR}/helper"
  HELPER_DEST="${HELPER_DIR}/ibaixador_helper.py"
  mkdir -p "$HELPER_DIR"

  HELPER_SRC=""
  for cand in \
    "${SCRIPT_DIR}/helper/ibaixador_helper.py" \
    "$(cd "${SCRIPT_DIR}/.." && pwd)/helper/ibaixador_helper.py"; do
    if [ -f "$cand" ]; then
      HELPER_SRC="$cand"
      break
    fi
  done

  if [ -n "$HELPER_SRC" ]; then
    cp "$HELPER_SRC" "$HELPER_DEST"
  elif command -v curl >/dev/null 2>&1; then
    if ! curl -fsSL "https://raw.githubusercontent.com/${FALLBACK_REPO}/v${VERSION}/helper/ibaixador_helper.py" -o "$HELPER_DEST"; then
      curl -fsSL "https://raw.githubusercontent.com/${FALLBACK_REPO}/main/helper/ibaixador_helper.py" -o "$HELPER_DEST"
    fi
  else
    log_err "helper/ibaixador_helper.py não encontrado localmente e curl indisponível."
    exit 1
  fi
  chmod +x "$HELPER_DEST"

  PY3_BIN="$(command -v python3 || true)"
  if [ -z "$PY3_BIN" ]; then
    log_warn "python3 não encontrado no PATH; o Companion Helper precisa de Python 3."
    HELPER_STATUS="Arquivos copiados, mas requer Python 3 + yt-dlp + ffmpeg"
  else
    if [ "$OS_TYPE" = "macos" ]; then
      PLIST_DIR="${HOME}/Library/LaunchAgents"
      PLIST_FILE="${PLIST_DIR}/com.ibaixador.helper.plist"
      LOG_DIR="${HOME}/Library/Logs"
      mkdir -p "$PLIST_DIR" "$LOG_DIR"
      cat > "$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.ibaixador.helper</string>
  <key>ProgramArguments</key>
  <array>
    <string>${PY3_BIN}</string>
    <string>${HELPER_DEST}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/ibaixador-helper.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/ibaixador-helper.log</string>
</dict>
</plist>
EOF
      launchctl bootout "gui/$(id -u)" "$PLIST_FILE" >/dev/null 2>&1 || launchctl unload "$PLIST_FILE" >/dev/null 2>&1 || true
      if launchctl bootstrap "gui/$(id -u)" "$PLIST_FILE" >/dev/null 2>&1 || launchctl load -w "$PLIST_FILE" >/dev/null 2>&1; then
        log_ok "Companion Helper iniciado via LaunchAgent (127.0.0.1:47891)."
        HELPER_STATUS="Instalado e ativo em 127.0.0.1:47891 (LaunchAgent)"
      else
        log_warn "LaunchAgent gravado em $PLIST_FILE, mas não foi possível iniciar na sessão atual."
        HELPER_STATUS="Configurado em LaunchAgent ($PLIST_FILE)"
      fi
    else
      SERVICE_DIR="${HOME}/.config/systemd/user"
      SERVICE_FILE="${SERVICE_DIR}/ibaixador-helper.service"
      mkdir -p "$SERVICE_DIR"
      cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=iBaixador Local yt-dlp & ffmpeg Companion Helper
After=network-online.target

[Service]
Type=simple
Environment="PATH=${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart=${PY3_BIN} ${HELPER_DEST}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF
      if command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable --now ibaixador-helper.service >/dev/null 2>&1; then
        log_ok "Companion Helper ativo via systemd --user (127.0.0.1:47891)."
        HELPER_STATUS="Instalado e ativo em 127.0.0.1:47891 (systemd --user)"
      else
        log_warn "systemd --user indisponível nesta sessão. Você pode iniciar manualmente com: ${PY3_BIN} ${HELPER_DEST}"
        HELPER_STATUS="Configurado em ${SERVICE_FILE} (início manual ou após login gráfico)"
      fi
    fi
  fi

  echo ""
  echo "Status das ferramentas opcionais do Companion Helper:"
  if [ -n "$PY3_BIN" ]; then
    echo "  • Python 3       [OK]      — Motor que executa o Companion Helper local (porta 47891)."
  else
    echo "  • Python 3       [Ausente] — Motor que executa o Companion Helper local (porta 47891)."
  fi
  if command -v yt-dlp >/dev/null 2>&1; then
    echo "  • yt-dlp         [OK]      — Baixa vídeos/áudios de YouTube, Reddit, Vimeo e 1000+ sites."
  else
    echo "  • yt-dlp         [Ausente] — Baixa vídeos/áudios de YouTube, Reddit, Vimeo e 1000+ sites."
  fi
  if command -v ffmpeg >/dev/null 2>&1; then
    echo "  • FFmpeg         [OK]      — Une vídeo+áudio 1080p/4K em MP4, extrai MP3 e recorta trechos."
  else
    echo "  • FFmpeg         [Ausente] — Une vídeo+áudio 1080p/4K em MP4, extrai MP3 e recorta trechos."
  fi
  if command -v deno >/dev/null 2>&1 || command -v node >/dev/null 2>&1; then
    echo "  • Deno / Node.js [OK]      — Resolve desafios JS anti-bot modernos do YouTube no yt-dlp."
  else
    echo "  • Deno / Node.js [Ausente] — Resolve desafios JS anti-bot modernos do YouTube no yt-dlp."
  fi

  missing_deps=""
  command -v yt-dlp >/dev/null 2>&1 || missing_deps="${missing_deps} yt-dlp"
  command -v ffmpeg >/dev/null 2>&1 || missing_deps="${missing_deps} ffmpeg"
  if ! command -v deno >/dev/null 2>&1 && ! command -v node >/dev/null 2>&1; then
    missing_deps="${missing_deps} deno"
  fi
  if [ -n "$missing_deps" ]; then
    echo ""
    log_warn "Ferramentas opcionais ausentes no PATH:${missing_deps}"
    if [ "$OS_TYPE" = "macos" ]; then
      echo "    Instale via Homebrew: brew install${missing_deps}"
    else
      echo "    Instale via gerenciador de pacotes da sua distro (apt / dnf / pacman) ou pipx/pip install yt-dlp."
    fi
  fi
fi

# --- Copiar instalador local e criar desinstalador ---
DEST_INSTALLER="${INSTALL_DIR}/install-unix.sh"
if [ -f "$SCRIPT_PATH" ] && [ "$SCRIPT_PATH" != "$DEST_INSTALLER" ]; then
  cp "$SCRIPT_PATH" "$DEST_INSTALLER"
  chmod +x "$DEST_INSTALLER"
fi

UNINSTALL_SH="${INSTALL_DIR}/uninstall.sh"
cat > "$UNINSTALL_SH" <<EOF
#!/usr/bin/env bash
exec bash "${DEST_INSTALLER}" --uninstall --install-dir "${INSTALL_DIR}" "\$@"
EOF
chmod +x "$UNINSTALL_SH"

# --- Renderizar guia HTML local ---
TEMPLATE_SRC=""
for cand in \
  "${SCRIPT_DIR}/guia-instalacao.html" \
  "${SCRIPT_DIR}/guia-instalacao.template.html"; do
  if [ -f "$cand" ] && grep -q "__IBX_INSTALL_PATH__" "$cand" 2>/dev/null; then
    TEMPLATE_SRC="$cand"
    break
  fi
done

if [ -z "$TEMPLATE_SRC" ]; then
  TEMPLATE_SRC="${TMP_DIR}/guia-instalacao.template.html"
  write_embedded_template "$TEMPLATE_SRC"
fi

if [ "$IS_UPDATE" -eq 1 ]; then
  MODE_TITLE="Atualização concluída!"
  MODE_NOTE="Atualizado para v${VERSION} na mesma pasta fixa. Abra chrome://extensions e clique em Recarregar (↻) — seus Favoritos permanecem intactos."
else
  MODE_TITLE="Instalação pronta!"
  MODE_NOTE="A extensão foi extraída em uma pasta permanente. Siga os 3 passos abaixo para ativá-la no seu navegador."
fi

GUIDE_OUT="${INSTALL_DIR}/guia-instalacao.html"
render_template \
  "$TEMPLATE_SRC" \
  "$GUIDE_OUT" \
  "$VERSION" \
  "$EXT_DIR" \
  "$OS_LABEL" \
  "$MODE_TITLE" \
  "$MODE_NOTE" \
  "$PASTE_SHORTCUT" \
  "$HELPER_STATUS"

if copy_to_clipboard "$EXT_DIR"; then
  log_ok "Caminho da extensão copiado para a área de transferência!"
fi

echo ""
echo "============================================================"
echo "  ${MODE_TITLE} (iBaixador v${VERSION})"
echo "============================================================"
echo "Pasta da extensão: ${EXT_DIR}"
if [ "$IS_UPDATE" -eq 1 ]; then
  echo "Próximo passo: abra chrome://extensions e clique em Recarregar (↻)."
else
  echo "Próximo passo:"
  echo "  1. Abra chrome://extensions (ou brave://extensions / edge://extensions)"
  echo "  2. Ative 'Modo do desenvolvedor' (canto superior direito)"
  echo "  3. Clique em 'Carregar sem compactação' e selecione a pasta acima"
fi
echo ""
echo "Canal oficial (Desenvolvedor): https://t.me/iBaixadorBOT"
echo "Grupo de dúvidas e suporte:    https://t.me/iBaixador"
echo ""

if [ "$NO_OPEN" -ne 1 ]; then
  if [ "$OS_TYPE" = "macos" ]; then
    open "$GUIDE_OUT" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1 && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    xdg-open "$GUIDE_OUT" >/dev/null 2>&1 &
  fi
fi

finish_pause
