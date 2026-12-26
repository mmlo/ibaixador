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

FX_VERSION="$(python3 -c '
import json
with open("manifest.firefox.json", encoding="utf-8") as f:
    m = json.load(f)
assert m.get("manifest_version") == 3, "Expected manifest_version 3"
v = m.get("version", "").strip()
assert v, "Missing version in manifest.firefox.json"
print(v)
')"

echo "==> Validating locale files and manifest constraints (Chrome v${VERSION}, Firefox v${FX_VERSION})..."
python3 -c '
import json
from pathlib import Path

with open("manifest.json", encoding="utf-8") as f:
    cm = json.load(f)
version = cm["version"].strip()

with open("manifest.firefox.json", encoding="utf-8") as f:
    fm = json.load(f)
assert fm.get("manifest_version") == 3, "Firefox manifest must be MV3"
fm_version = fm.get("version", "").strip()
assert fm_version == version or fm_version.startswith(version + "."), f"Firefox manifest version mismatch: {fm_version} vs {version}"
gecko = fm.get("browser_specific_settings", {}).get("gecko", {})
gecko_id = gecko.get("id")
assert gecko_id, "Missing browser_specific_settings.gecko.id"
min_ver = gecko.get("strict_min_version", "")
assert min_ver and int(min_ver.split(".")[0]) >= 140, f"Expected strict_min_version >= 140, got {min_ver!r}"
required_data = gecko.get("data_collection_permissions", {}).get("required")
assert required_data == ["none"], f"Expected data_collection_permissions.required == none, got {required_data!r}"
assert fm.get("background", {}).get("type") == "module", "Firefox background must be type module"
assert fm.get("background", {}).get("scripts"), "Firefox background.scripts missing"
assert "service_worker" not in fm.get("background", {}), "Firefox background must not define service_worker"
assert fm.get("sidebar_action", {}).get("default_panel"), "Firefox sidebar_action.default_panel missing"
assert "side_panel" not in fm, "Firefox manifest must not define side_panel"
perms = fm.get("permissions", [])
assert "favicon" not in perms, "Firefox manifest must not include favicon permission"
assert "sidePanel" not in perms, "Firefox manifest must not include sidePanel permission"

for bg_script in fm["background"]["scripts"]:
    assert Path(bg_script).is_file(), f"Missing Firefox background script: {bg_script}"
for cs in fm.get("content_scripts", []):
    for js in cs.get("js", []):
        assert Path(js).is_file(), f"Missing Firefox content script: {js}"
for icon_path in fm.get("icons", {}).values():
    assert Path(icon_path).is_file(), f"Missing Firefox icon: {icon_path}"
popup_path = fm.get("action", {}).get("default_popup", "").split("?", 1)[0]
assert Path(popup_path).is_file(), f"Missing Firefox popup: {popup_path}"
panel_path = fm["sidebar_action"]["default_panel"].split("?", 1)[0]
assert Path(panel_path).is_file(), f"Missing Firefox sidebar panel: {panel_path}"

print(f"    manifest.firefox.json: OK (id={gecko_id}, min={min_ver})")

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
python3 -B -m py_compile helper/ibaixador_helper.py scripts/generate-ico.py scripts/publish-amo-listed.py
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
node --test tests/media-utils.test.mjs tests/suno-decrypt.test.mjs tests/firefox-compat.test.mjs
python3 -B -m unittest discover -s tests -p 'test_*.py'

echo "==> Building clean extension archives (Chrome & Firefox)..."
mkdir -p dist
ZIP_NAME="ibaixador-v${VERSION}.zip"
ZIP_PATH="dist/${ZIP_NAME}"
FIREFOX_DIR="dist/firefox"
XPI_NAME="ibaixador-v${FX_VERSION}-firefox.xpi"
XPI_PATH="dist/${XPI_NAME}"
BUNDLE_NAME="iBaixador-v${VERSION}-bundle.zip"
BUNDLE_PATH="dist/${BUNDLE_NAME}"
PKG_NAME="iBaixador-v${VERSION}-macOS.pkg"
EXE_NAME="iBaixador-v${VERSION}-Setup.exe"

rm -f \
  "$ZIP_PATH" \
  "$XPI_PATH" \
  "$BUNDLE_PATH" \
  dist/install-windows.ps1 \
  dist/install-unix.sh \
  dist/SHA256SUMS.txt
rm -rf "$FIREFOX_DIR"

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

mkdir -p "$FIREFOX_DIR"
cp manifest.firefox.json "${FIREFOX_DIR}/manifest.json"
cp -R _locales icons background content shared ui vendor "${FIREFOX_DIR}/"
find "$FIREFOX_DIR" \( -name ".DS_Store" -o -name "*.pyc" -o -name "__pycache__" \) -exec rm -rf {} +
(
  cd "$FIREFOX_DIR"
  zip -r "${ROOT_DIR}/${XPI_PATH}" . -x "*.DS_Store" "*/__pycache__/*" "*.pyc" >/dev/null
)

echo "==> Verifying archive layouts..."
ARCHIVE_FILES="$(unzip -Z1 "$ZIP_PATH")"
echo "$ARCHIVE_FILES" | grep -qx "manifest.json"
echo "$ARCHIVE_FILES" | grep -qx "shared/browser-compat.js"
echo "$ARCHIVE_FILES" | grep -qx "_locales/en/messages.json"
echo "$ARCHIVE_FILES" | grep -qx "_locales/pt_BR/messages.json"
if echo "$ARCHIVE_FILES" | grep -qE '^(helper|tests|store-assets|dist|scripts|installer|\.github)/|manifest\.firefox\.json'; then
  echo "ERROR: Forbidden development files included inside $ZIP_PATH" >&2
  exit 1
fi

XPI_FILES="$(unzip -Z1 "$XPI_PATH")"
echo "$XPI_FILES" | grep -qx "manifest.json"
echo "$XPI_FILES" | grep -qx "shared/browser-compat.js"
echo "$XPI_FILES" | grep -qx "_locales/en/messages.json"
echo "$XPI_FILES" | grep -qx "_locales/pt_BR/messages.json"
if echo "$XPI_FILES" | grep -qE '^(helper|tests|store-assets|dist|scripts|installer|\.github)/|manifest\.firefox\.json'; then
  echo "ERROR: Forbidden development files included inside $XPI_PATH" >&2
  exit 1
fi
unzip -p "$XPI_PATH" manifest.json | python3 -c '
import json, sys
m = json.load(sys.stdin)
assert "browser_specific_settings" in m and "sidebar_action" in m
assert "side_panel" not in m
assert "favicon" not in m.get("permissions", [])
assert "sidePanel" not in m.get("permissions", [])
'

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

echo "==> Generating SHA256SUMS.txt..."
(
  cd dist
  DIST_TARGETS=("$ZIP_NAME" "$XPI_NAME" "$BUNDLE_NAME" "install-windows.ps1" "install-unix.sh")
  if [ -f "$EXE_NAME" ]; then
    DIST_TARGETS+=("$EXE_NAME")
  fi
  if [ -f "$PKG_NAME" ]; then
    DIST_TARGETS+=("$PKG_NAME")
  fi
  sha256sum "${DIST_TARGETS[@]}" > SHA256SUMS.txt
  sha256sum -c SHA256SUMS.txt
)

echo "==> Build ready:"
ls -lh dist/
