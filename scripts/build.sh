#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="$(python3 -c '
import json
with open("manifest.json", encoding="utf-8") as f:
    m = json.load(f)
assert m.get("manifest_version") == 3, "Expected manifest_version 3"
v = m.get("version", "").strip()
assert v, "Missing version in manifest.json"
print(v)
')"

echo "==> Validating locale files and manifest constraints (v${VERSION})..."
python3 -c '
import json
for loc in ["_locales/en/messages.json", "_locales/pt_BR/messages.json"]:
    with open(loc, encoding="utf-8") as f:
        data = json.load(f)
    ext_name = data["extName"]["message"]
    ext_desc = data["extDescription"]["message"]
    assert len(ext_name) <= 45, f"{loc}: extName length {len(ext_name)} > 45"
    assert len(ext_desc) <= 132, f"{loc}: extDescription length {len(ext_desc)} > 132"
    print(f"    {loc}: OK (extName={len(ext_name)}, extDescription={len(ext_desc)})")
'

echo "==> Checking JavaScript syntax..."
shopt -s nullglob
for js in background/*.js content/*.js content/adapters/*.js shared/*.js ui/*.js; do
  node --check "$js"
done

echo "==> Checking Python helper, icon generator, and shell scripts..."
python3 -B -m py_compile helper/ibaixador_helper.py scripts/generate-ico.py
rm -rf helper/__pycache__ scripts/__pycache__
bash -n \
  helper/install-service.sh \
  scripts/build.sh \
  scripts/build-macos-pkg.sh \
  installer/install-unix.sh \
  installer/Instalar-macOS.command \
  installer/macos-pkg/scripts-ext/postinstall \
  installer/macos-pkg/scripts-helper/postinstall

echo "==> Generating Windows installer icon and validating installer templates..."
python3 -B scripts/generate-ico.py
python3 -c '
from pathlib import Path
import xml.etree.ElementTree as ET

bom_crlf_files = [
    "installer/install-windows.ps1",
    "installer/windows-exe/install-deps.ps1",
    "installer/windows-exe/iBaixador.iss",
    "installer/windows-exe/info-before.txt",
    "scripts/build-windows-exe.ps1",
]
for fp in bom_crlf_files:
    raw = Path(fp).read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf"), f"{fp} must have UTF-8 BOM"
    assert b"\r\n" in raw, f"{fp} must use CRLF line endings"

bat = Path("installer/Instalar-Windows.bat").read_bytes()
assert b"\r\n" in bat, "installer/Instalar-Windows.bat must use CRLF line endings"

iss_txt = Path("installer/windows-exe/iBaixador.iss").read_text(encoding="utf-8-sig")
assert "BrazilianPortuguese.isl" in iss_txt, "iBaixador.iss missing BrazilianPortuguese.isl"
for comp in ["\"extension\"", "\"helper\"", "\"helper\\python\"", "\"helper\\ytdlp\"", "\"helper\\ffmpeg\"", "\"helper\\deno\""]:
    assert f"Name: {comp};" in iss_txt, f"iBaixador.iss missing component {comp}"

assert Path("installer/windows-exe/ibaixador.ico").stat().st_size > 100
assert Path("installer/windows-exe/wizard-small.bmp").stat().st_size > 100
ET.parse("installer/macos-pkg/Distribution.xml.tmpl")
print("    Windows BOM/CRLF, Inno Setup .iss, icon, and Distribution.xml.tmpl: OK")
'

echo "==> Running unit tests..."
node --test tests/media-utils.test.mjs

echo "==> Building clean extension archive..."
mkdir -p dist
ZIP_NAME="ibaixador-v${VERSION}.zip"
ZIP_PATH="dist/${ZIP_NAME}"
BUNDLE_NAME="iBaixador-v${VERSION}-bundle.zip"
BUNDLE_PATH="dist/${BUNDLE_NAME}"
PKG_NAME="iBaixador-v${VERSION}-macOS.pkg"
EXE_NAME="iBaixador-v${VERSION}-Setup.exe"

rm -f \
  "$ZIP_PATH" \
  "$BUNDLE_PATH" \
  dist/install-windows.ps1 \
  dist/install-unix.sh \
  dist/TELEGRAM-POST.txt \
  dist/SHA256SUMS.txt

zip -r "$ZIP_PATH" \
  manifest.json \
  _locales \
  icons \
  background \
  content \
  shared \
  ui \
  vendor \
  -x "*.DS_Store" "*/__pycache__/*" "*.pyc" >/dev/null

echo "==> Verifying archive layout..."
ARCHIVE_FILES="$(unzip -Z1 "$ZIP_PATH")"
echo "$ARCHIVE_FILES" | grep -qx "manifest.json"
echo "$ARCHIVE_FILES" | grep -qx "_locales/en/messages.json"
echo "$ARCHIVE_FILES" | grep -qx "_locales/pt_BR/messages.json"
if echo "$ARCHIVE_FILES" | grep -qE '^(helper|tests|store-assets|dist|scripts|installer|\.github)/'; then
  echo "ERROR: Forbidden development files included inside $ZIP_PATH" >&2
  exit 1
fi

echo "==> Preparing standalone installers and multiplatform Telegram bundle..."
cp installer/install-windows.ps1 dist/install-windows.ps1
cp installer/install-unix.sh dist/install-unix.sh
chmod +x dist/install-unix.sh

BUNDLE_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/ibx-bundle.XXXXXX")"
trap 'rm -rf "$BUNDLE_STAGE"' EXIT
BUNDLE_ROOT="${BUNDLE_STAGE}/iBaixador-v${VERSION}"
mkdir -p "${BUNDLE_ROOT}/helper"

cp "$ZIP_PATH" "${BUNDLE_ROOT}/${ZIP_NAME}"
cp installer/Instalar-Windows.bat "${BUNDLE_ROOT}/Instalar-Windows.bat"
cp installer/install-windows.ps1 "${BUNDLE_ROOT}/install-windows.ps1"
cp installer/Instalar-macOS.command "${BUNDLE_ROOT}/Instalar-macOS.command"
cp installer/install-unix.sh "${BUNDLE_ROOT}/install-unix.sh"
cp installer/LEIA-ME.txt "${BUNDLE_ROOT}/LEIA-ME.txt"
cp helper/ibaixador_helper.py "${BUNDLE_ROOT}/helper/ibaixador_helper.py"
chmod +x "${BUNDLE_ROOT}/Instalar-macOS.command" "${BUNDLE_ROOT}/install-unix.sh" "${BUNDLE_ROOT}/helper/ibaixador_helper.py"

python3 - "$VERSION" "${BUNDLE_ROOT}/guia-instalacao.html" <<'PYEOF'
import sys
from pathlib import Path

version, out_path = sys.argv[1], sys.argv[2]
tpl = Path("installer/guia-instalacao.template.html").read_text(encoding="utf-8")
rendered = (
    tpl.replace("__IBX_VERSION__", version)
    .replace("__IBX_INSTALL_PATH__", "Execute primeiro o instalador do seu sistema (Windows/macOS/Linux) ou extraia o .zip em uma pasta fixa.")
    .replace("__IBX_OS_LABEL__", "Windows • macOS • Linux")
    .replace("__IBX_MODE_TITLE__", "iBaixador — Pacote Local Multiplataforma")
    .replace("__IBX_MODE_NOTE__", "Use Instalar-Windows.bat (Windows), Instalar-macOS.command (macOS) ou ./install-unix.sh (Linux) para extrair e abrir o guia com o caminho pronto.")
    .replace("__IBX_PASTE_SHORTCUT__", "Ctrl+V (Windows/Linux) ou Cmd+Shift+G (macOS)")
    .replace("__IBX_HELPER_STATUS__", "Opcional durante a execução do instalador")
)
assert "__IBX_" not in rendered, "Unreplaced placeholder in bundle guia-instalacao.html"
Path(out_path).write_text(rendered, encoding="utf-8")
PYEOF

(
  cd "$BUNDLE_STAGE"
  zip -r "${ROOT_DIR}/${BUNDLE_PATH}" "iBaixador-v${VERSION}" >/dev/null
)

echo "==> Generating SHA256SUMS.txt and TELEGRAM-POST.txt..."
(
  cd dist
  DIST_TARGETS=("$ZIP_NAME" "$BUNDLE_NAME" "install-windows.ps1" "install-unix.sh")
  if [ -f "$EXE_NAME" ]; then
    DIST_TARGETS+=("$EXE_NAME")
  fi
  if [ -f "$PKG_NAME" ]; then
    DIST_TARGETS+=("$PKG_NAME")
  fi
  sha256sum "${DIST_TARGETS[@]}" > SHA256SUMS.txt
  sha256sum -c SHA256SUMS.txt
)

python3 - "$VERSION" "$BUNDLE_NAME" "$ZIP_NAME" "$PKG_NAME" "$EXE_NAME" <<'PYEOF'
import sys
from pathlib import Path

version, bundle_name, zip_name, pkg_name, exe_name = sys.argv[1:6]
checksums = Path("dist/SHA256SUMS.txt").read_text(encoding="utf-8").strip()
tpl = Path("installer/telegram-post-template.txt").read_text(encoding="utf-8")
post = (
    tpl.replace("__IBX_VERSION__", version)
    .replace("__IBX_BUNDLE_NAME__", bundle_name)
    .replace("__IBX_ZIP_NAME__", zip_name)
    .replace("__IBX_PKG_NAME__", pkg_name)
    .replace("__IBX_EXE_NAME__", exe_name)
    .replace("__IBX_CHECKSUMS__", checksums)
)
assert "__IBX_" not in post, "Unreplaced placeholder in dist/TELEGRAM-POST.txt"
Path("dist/TELEGRAM-POST.txt").write_text(post, encoding="utf-8")
PYEOF

echo "==> Build ready:"
ls -lh dist/
