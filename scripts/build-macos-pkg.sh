#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "ERROR: scripts/build-macos-pkg.sh requires macOS (Darwin) with pkgbuild and productbuild." >&2
  echo "No Linux/Windows, o .pkg do macOS é gerado automaticamente pelo GitHub Actions (job build-macos-pkg em macos-latest)." >&2
  exit 1
fi

for tool in pkgbuild productbuild unzip python3; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "ERROR: Ferramenta obrigatória ausente no macOS: $tool" >&2
    exit 1
  fi
done

VERSION="$(python3 -c '
import json
with open("manifest.json", encoding="utf-8") as f:
    print(json.load(f)["version"].strip())
')"

EXT_ZIP="dist/ibaixador-v${VERSION}.zip"
if [ ! -f "$EXT_ZIP" ]; then
  echo "==> ${EXT_ZIP} não encontrado; executando scripts/build.sh..."
  ./scripts/build.sh
fi

PKG_OUT="dist/iBaixador-v${VERSION}-macOS.pkg"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ibx-pkg-build.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

EXT_ROOT="${WORK_DIR}/root-ext"
HELPER_ROOT="${WORK_DIR}/root-helper"
PKGS_DIR="${WORK_DIR}/pkgs"
RES_DIR="${WORK_DIR}/resources"
SCRIPTS_EXT="${WORK_DIR}/scripts-ext"
SCRIPTS_HELPER="${WORK_DIR}/scripts-helper"

mkdir -p \
  "${EXT_ROOT}/Applications/iBaixador/extension" \
  "${HELPER_ROOT}/Applications/iBaixador/helper" \
  "$PKGS_DIR" \
  "$RES_DIR" \
  "$SCRIPTS_EXT" \
  "$SCRIPTS_HELPER"

echo "==> Preparando payload da extensão (v${VERSION})..."
unzip -oq "$EXT_ZIP" -d "${EXT_ROOT}/Applications/iBaixador/extension"
printf '%s\n' "$VERSION" > "${EXT_ROOT}/Applications/iBaixador/version.txt"

render_file() {
  local src="$1"
  local dst="$2"
  IBX_VERSION="$VERSION" \
  IBX_INSTALL_PATH="/Applications/iBaixador/extension" \
  IBX_OS_LABEL="macOS" \
  IBX_MODE_TITLE="Instalação concluída!" \
  IBX_MODE_NOTE="O iBaixador foi instalado em /Applications/iBaixador/extension. Se você está atualizando, clique em Recarregar (↻) em chrome://extensions — seus Favoritos permanecem intactos." \
  IBX_PASTE_SHORTCUT="Cmd+Shift+G depois Cmd+V" \
  IBX_HELPER_STATUS="Instalado se selecionado em 'Personalizar' durante o instalador .pkg (porta 47891)" \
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
  ' "$src" > "$dst"
}

render_file "installer/guia-instalacao.template.html" "${EXT_ROOT}/Applications/iBaixador/guia-instalacao.html"

cat > "${EXT_ROOT}/Applications/iBaixador/Abrir Pasta da Extensao.command" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
EXT_DIR="/Applications/iBaixador/extension"
printf '%s' "$EXT_DIR" | pbcopy || true
open -R "$EXT_DIR" || open "$EXT_DIR"
echo "Caminho copiado: $EXT_DIR"
EOF

cat > "${EXT_ROOT}/Applications/iBaixador/Desinstalar iBaixador.command" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

echo "iBaixador — Desinstalador macOS"
read -r -p "Deseja remover /Applications/iBaixador e o LaunchAgent do Helper? [s/N] " ans || ans=""
case "$ans" in
  s|S|sim|SIM|y|Y|yes|YES) ;;
  *) echo "Cancelado."; exit 0 ;;
esac

PLIST="${HOME}/Library/LaunchAgents/com.ibaixador.helper.plist"
if [ -f "$PLIST" ]; then
  launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || launchctl unload "$PLIST" >/dev/null 2>&1 || true
  rm -f "$PLIST"
fi

if [ -d "/Applications/iBaixador" ]; then
  if [ -w "/Applications/iBaixador" ] && [ -w "/Applications" ]; then
    rm -rf "/Applications/iBaixador"
  else
    osascript -e 'do shell script "rm -rf /Applications/iBaixador" with administrator privileges'
  fi
fi

echo "iBaixador removido. Lembre-se de remover o cartão em chrome://extensions."
read -r -p "Pressione Enter para fechar..." _ || true
EOF

chmod +x \
  "${EXT_ROOT}/Applications/iBaixador/Abrir Pasta da Extensao.command" \
  "${EXT_ROOT}/Applications/iBaixador/Desinstalar iBaixador.command"

cp "helper/ibaixador_helper.py" "${HELPER_ROOT}/Applications/iBaixador/helper/ibaixador_helper.py"
chmod +x "${HELPER_ROOT}/Applications/iBaixador/helper/ibaixador_helper.py"

cp "installer/macos-pkg/scripts-ext/postinstall" "${SCRIPTS_EXT}/postinstall"
cp "installer/macos-pkg/scripts-helper/postinstall" "${SCRIPTS_HELPER}/postinstall"
chmod +x "${SCRIPTS_EXT}/postinstall" "${SCRIPTS_HELPER}/postinstall"

echo "==> Construindo pacotes componentes..."
pkgbuild \
  --root "$EXT_ROOT" \
  --scripts "$SCRIPTS_EXT" \
  --identifier "com.ibaixador.extension" \
  --version "$VERSION" \
  --install-location "/" \
  "${PKGS_DIR}/ibaixador-extension.pkg"

pkgbuild \
  --root "$HELPER_ROOT" \
  --scripts "$SCRIPTS_HELPER" \
  --identifier "com.ibaixador.helper" \
  --version "$VERSION" \
  --install-location "/" \
  "${PKGS_DIR}/ibaixador-helper.pkg"

cp "icons/icon128.png" "${RES_DIR}/icon.png"
render_file "installer/macos-pkg/Distribution.xml.tmpl" "${WORK_DIR}/Distribution.xml"
render_file "installer/macos-pkg/welcome.html.tmpl" "${RES_DIR}/welcome.html"
render_file "installer/macos-pkg/conclusion.html.tmpl" "${RES_DIR}/conclusion.html"

PRODUCT_ARGS=(
  --distribution "${WORK_DIR}/Distribution.xml"
  --resources "$RES_DIR"
  --package-path "$PKGS_DIR"
)

if [ -n "${MACOS_INSTALLER_SIGN_IDENTITY:-}" ]; then
  echo "==> Assinando .pkg com identidade: ${MACOS_INSTALLER_SIGN_IDENTITY}"
  PRODUCT_ARGS+=(--sign "$MACOS_INSTALLER_SIGN_IDENTITY")
fi

mkdir -p dist
rm -f "$PKG_OUT"
productbuild "${PRODUCT_ARGS[@]}" "$PKG_OUT"

if [ -f "dist/SHA256SUMS.txt" ]; then
  (
    cd dist
    PKG_BASE="$(basename "$PKG_OUT")"
    grep -v " ${PKG_BASE}$" SHA256SUMS.txt > SHA256SUMS.txt.tmp || true
    shasum -a 256 "$PKG_BASE" >> SHA256SUMS.txt.tmp
    mv SHA256SUMS.txt.tmp SHA256SUMS.txt
  )
fi

echo "==> macOS .pkg pronto: ${PKG_OUT}"
