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
import hashlib, json, re
from pathlib import Path

with open("manifest.json", encoding="utf-8") as f:
    cm = json.load(f)
version = cm["version"].strip()
assert re.fullmatch(r"\d+\.\d+\.\d+(?:\.\d+)?", version), f"Invalid Chrome version: {version!r}"
assert cm.get("side_panel", {}).get("default_path"), "Chrome side_panel.default_path missing"
assert cm.get("background", {}).get("service_worker"), "Chrome background.service_worker missing"
assert cm.get("background", {}).get("type") == "module", "Chrome background must be type module"
assert Path(cm["background"]["service_worker"]).is_file(), "Missing Chrome service_worker file"
for cs in cm.get("content_scripts", []):
    for js in cs.get("js", []):
        assert Path(js).is_file(), f"Missing Chrome content script: {js}"
for icon_path in cm.get("icons", {}).values():
    assert Path(icon_path).is_file(), f"Missing Chrome icon: {icon_path}"
c_popup = cm.get("action", {}).get("default_popup", "").split("?", 1)[0]
assert Path(c_popup).is_file(), f"Missing Chrome popup: {c_popup}"
c_panel = cm["side_panel"]["default_path"].split("?", 1)[0]
assert Path(c_panel).is_file(), f"Missing Chrome side_panel: {c_panel}"
min_chrome = cm.get("minimum_chrome_version")
assert int(str(min_chrome or "0").split(".")[0]) >= 116, "Expected minimum_chrome_version >= 116"
print(f"    manifest.json: OK (min_chrome={min_chrome})")

with open("manifest.firefox.json", encoding="utf-8") as f:
    fm = json.load(f)
assert fm.get("manifest_version") == 3, "Firefox manifest must be MV3"
fm_version = fm.get("version", "").strip()
assert re.fullmatch(r"\d+\.\d+\.\d+(?:\.\d+)?", fm_version), f"Invalid Firefox version: {fm_version!r}"
v_parts = version.split(".")
fm_parts = fm_version.split(".")
base_match = v_parts[:3] == fm_parts[:3]
assert base_match and (fm_version == version or len(fm_parts) == 4 or len(v_parts) == 4), f"Firefox manifest version mismatch: {fm_version} vs {version}"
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
assert "offscreen" not in perms, "Firefox manifest must not include offscreen permission"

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

locales = {}
for loc in ["_locales/en/messages.json", "_locales/pt_BR/messages.json"]:
    with open(loc, encoding="utf-8") as f:
        data = json.load(f)
    locales[loc] = data
    ext_name = data["extName"]["message"]
    ext_desc = data["extDescription"]["message"]
    assert len(ext_name) <= 45, f"{loc}: extName length {len(ext_name)} > 45"
    assert len(ext_desc) <= 132, f"{loc}: extDescription length {len(ext_desc)} > 132"
    # Enforce Chrome MessageBundle variable syntax (catches adjacent $1$2 parsed as named var $1$)
    for key, entry in data.items():
        msg = entry.get("message", "")
        placeholders = {pk.lower() for pk in (entry.get("placeholders") or {}).keys()}
        named = re.findall(r"\$([A-Za-z0-9_@]+)\$", msg)
        for name in named:
            assert name.lower() in placeholders, f"{loc}:{key}: undefined named placeholder ${name}$ in {msg!r}"
        stripped = re.sub(r"\$[A-Za-z0-9_@]+\$", "", msg)
        bad = re.findall(r"\$(?![1-9$])", stripped)
        assert not bad, f"{loc}:{key}: invalid $ placeholder syntax in {msg!r}"
    print(f"    {loc}: OK (extName={len(ext_name)}, extDescription={len(ext_desc)}, keys={len(data)})")

# Validate every __MSG_*__ token in both manifests exists in every locale
msg_re = re.compile(r"__MSG_([A-Za-z0-9_@]+)__")
for mf_path, mf_obj in [("manifest.json", cm), ("manifest.firefox.json", fm)]:
    tokens = set(msg_re.findall(json.dumps(mf_obj)))
    for loc, data in locales.items():
        missing = sorted(t for t in tokens if t not in data)
        assert not missing, f"{mf_path} missing locale keys in {loc}: {missing}"

# Verify unmodified vendor/hls.min.js + Apache-2.0 license attribution
hls_path = Path("vendor/hls.min.js")
hls_lic = Path("vendor/hls.js.LICENSE")
assert hls_path.is_file(), "Missing vendor/hls.min.js"
assert hls_lic.is_file(), "Missing vendor/hls.js.LICENSE"
expected_hls_sha = "484054e8cd03d3f6d1781fb7f402bdc318d8a4c527f933a95c624e27cc9a9470"
actual_hls_sha = hashlib.sha256(hls_path.read_bytes()).hexdigest()
assert actual_hls_sha == expected_hls_sha, f"vendor/hls.min.js SHA-256 mismatch: {actual_hls_sha}"
print("    vendor/hls.min.js + vendor/hls.js.LICENSE: OK")
'

echo "==> Checking public copy compliance..."
python3 -c '
import re
from pathlib import Path

forbidden = re.compile(
    r"decrypt|descriptograf|desbloquei|\bdrm\b|mango/rights|protected\s+(?:clip|track|stream|audio)|faixas?\s+protegid|streams?\s+protegid|\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|ispforge-builder",
    re.IGNORECASE,
)
targets = [Path("README.md"), Path("manifest.json"), Path("manifest.firefox.json")]
for folder in ["_locales", "store-assets", ".github"]:
    p = Path(folder)
    if p.is_dir():
        targets.extend(sorted(f for f in p.rglob("*") if f.is_file() and f.suffix.lower() in {".md", ".json", ".yml", ".yaml", ".txt"}))
scripts_dir = Path("scripts")
if scripts_dir.is_dir():
    targets.extend(sorted(f for f in scripts_dir.glob("*.py") if f.is_file()))

violations = []
for f in targets:
    if not f.is_file():
        continue
    text = f.read_text(encoding="utf-8", errors="ignore")
    for idx, line in enumerate(text.splitlines(), 1):
        m = forbidden.search(line)
        if m:
            violations.append(f"{f}:{idx}: matched {m.group(0)!r}")

assert not violations, "Public copy compliance violation(s):\n" + "\n".join(violations)
print(f"    Checked {len(targets)} public metadata/doc files: OK")
'

echo "==> Checking JavaScript syntax..."
find background content shared ui -type f \( -name "*.js" -o -name "*.mjs" \) -print0 | xargs -0 -n1 node --check

echo "==> Checking for undeclared identifiers (no-undef)..."
node --check scripts/check-undef.mjs
node scripts/check-undef.mjs

echo "==> Checking shell and Python scripts..."
python3 -c '
import ast, pathlib
for p in sorted(pathlib.Path("scripts").glob("*.py")):
    ast.parse(p.read_text(encoding="utf-8"), filename=str(p))
'
bash -n scripts/build.sh

if [ "${IBX_REQUIRE_FFMPEG:-0}" = "1" ]; then
  command -v ffmpeg >/dev/null 2>&1 || { echo "ERROR: ffmpeg required (IBX_REQUIRE_FFMPEG=1)" >&2; exit 1; }
  command -v ffprobe >/dev/null 2>&1 || { echo "ERROR: ffprobe required (IBX_REQUIRE_FFMPEG=1)" >&2; exit 1; }
fi

echo "==> Running unit tests..."
node --test tests/*.test.mjs

echo "==> Building clean extension archives (Chrome & Firefox)..."
mkdir -p dist
ZIP_NAME="ibaixador-v${VERSION}.zip"
ZIP_PATH="dist/${ZIP_NAME}"
FIREFOX_DIR="dist/firefox"
XPI_NAME="ibaixador-v${FX_VERSION}-firefox.xpi"
XPI_PATH="dist/${XPI_NAME}"

rm -f \
  dist/ibaixador-*.zip \
  dist/ibaixador-*.xpi \
  dist/iBaixador-*.zip \
  dist/SHA256SUMS.txt \
  dist/signed/*.xpi
rm -rf "$FIREFOX_DIR"

zip -r -X "$ZIP_PATH" \
  manifest.json \
  _locales \
  icons \
  background \
  content \
  shared \
  ui \
  vendor \
  -x "*.DS_Store" "*/__pycache__/*" "*.pyc" ".env*" "*/.env*" ".git/*" >/dev/null

mkdir -p "$FIREFOX_DIR"
cp manifest.firefox.json "${FIREFOX_DIR}/manifest.json"
cp -R _locales icons background content shared ui vendor "${FIREFOX_DIR}/"
rm -f "${FIREFOX_DIR}/ui/recorder-offscreen.html" "${FIREFOX_DIR}/ui/recorder-offscreen.js"
find "$FIREFOX_DIR" -depth \( -name ".DS_Store" -o -name "*.pyc" -o -name "__pycache__" -o -name ".env*" \) -exec rm -rf {} +
(
  cd "$FIREFOX_DIR"
  zip -r -X "${ROOT_DIR}/${XPI_PATH}" . -x "*.DS_Store" "*/__pycache__/*" "*.pyc" "*.env" ".git/*" >/dev/null
)

echo "==> Verifying archive layouts..."
ARCHIVE_FILES="$(unzip -Z1 "$ZIP_PATH")"
echo "$ARCHIVE_FILES" | grep -qx "manifest.json"
echo "$ARCHIVE_FILES" | grep -qx "shared/browser-compat.js"
echo "$ARCHIVE_FILES" | grep -qx "shared/mse-muxer.js"
echo "$ARCHIVE_FILES" | grep -qx "shared/webm-to-fmp4.js"
echo "$ARCHIVE_FILES" | grep -qx "shared/youtube-vod.js"
echo "$ARCHIVE_FILES" | grep -qx "shared/vod-download-jobs.js"
echo "$ARCHIVE_FILES" | grep -qx "background/dnr-rules.js"
echo "$ARCHIVE_FILES" | grep -qx "background/recording-manager.js"
echo "$ARCHIVE_FILES" | grep -qx "background/download-jobs.js"
echo "$ARCHIVE_FILES" | grep -qx "background/tab-media.js"
echo "$ARCHIVE_FILES" | grep -qx "ui/video-player.js"
echo "$ARCHIVE_FILES" | grep -qx "ui/clip-recorder.js"
echo "$ARCHIVE_FILES" | grep -qx "ui/media-cards.js"
echo "$ARCHIVE_FILES" | grep -qx "ui/downloads-controller.js"
echo "$ARCHIVE_FILES" | grep -qx "ui/i18n.js"
echo "$ARCHIVE_FILES" | grep -qx "ui/lightbox-view.js"
echo "$ARCHIVE_FILES" | grep -qx "ui/recorder-offscreen.html"
echo "$ARCHIVE_FILES" | grep -qx "ui/recorder-offscreen.js"
echo "$ARCHIVE_FILES" | grep -qx "icons/sites/generic.svg"
echo "$ARCHIVE_FILES" | grep -qx "_locales/en/messages.json"
echo "$ARCHIVE_FILES" | grep -qx "_locales/pt_BR/messages.json"
if echo "$ARCHIVE_FILES" | grep -qE '^(tests|store-assets|dist|scripts|\.github)/|manifest\.firefox\.json|(^|/)\.env|(^|/)\.git|__pycache__|\.pyc$'; then
  echo "ERROR: Forbidden development files included inside $ZIP_PATH" >&2
  exit 1
fi
echo "$ARCHIVE_FILES" | grep -qx "vendor/hls.js.LICENSE"
unzip -p "$ZIP_PATH" manifest.json | python3 -c '
import json, sys
m = json.load(sys.stdin)
assert "side_panel" in m and "service_worker" in m.get("background", {})
assert "browser_specific_settings" not in m and "sidebar_action" not in m
assert "offscreen" in m.get("permissions", []) and "sidePanel" in m.get("permissions", [])
'

XPI_FILES="$(unzip -Z1 "$XPI_PATH")"
echo "$XPI_FILES" | grep -qx "manifest.json"
echo "$XPI_FILES" | grep -qx "shared/browser-compat.js"
echo "$XPI_FILES" | grep -qx "shared/mse-muxer.js"
echo "$XPI_FILES" | grep -qx "shared/webm-to-fmp4.js"
echo "$XPI_FILES" | grep -qx "shared/youtube-vod.js"
echo "$XPI_FILES" | grep -qx "shared/vod-download-jobs.js"
echo "$XPI_FILES" | grep -qx "background/dnr-rules.js"
echo "$XPI_FILES" | grep -qx "background/recording-manager.js"
echo "$XPI_FILES" | grep -qx "background/download-jobs.js"
echo "$XPI_FILES" | grep -qx "background/tab-media.js"
echo "$XPI_FILES" | grep -qx "ui/video-player.js"
echo "$XPI_FILES" | grep -qx "ui/clip-recorder.js"
echo "$XPI_FILES" | grep -qx "ui/media-cards.js"
echo "$XPI_FILES" | grep -qx "ui/downloads-controller.js"
echo "$XPI_FILES" | grep -qx "ui/i18n.js"
echo "$XPI_FILES" | grep -qx "ui/lightbox-view.js"
echo "$XPI_FILES" | grep -qx "icons/sites/generic.svg"
echo "$XPI_FILES" | grep -qx "_locales/en/messages.json"
echo "$XPI_FILES" | grep -qx "_locales/pt_BR/messages.json"
if echo "$XPI_FILES" | grep -qE '^ui/recorder-offscreen\.(html|js)$'; then
  echo "ERROR: Chrome-only offscreen recorder files included inside $XPI_PATH" >&2
  exit 1
fi
if echo "$XPI_FILES" | grep -qE '^(tests|store-assets|dist|scripts|\.github)/|manifest\.firefox\.json|(^|/)\.env|(^|/)\.git|__pycache__|\.pyc$'; then
  echo "ERROR: Forbidden development files included inside $XPI_PATH" >&2
  exit 1
fi
echo "$XPI_FILES" | grep -qx "vendor/hls.js.LICENSE"
unzip -p "$XPI_PATH" manifest.json | python3 -c '
import json, sys
m = json.load(sys.stdin)
assert "browser_specific_settings" in m and "sidebar_action" in m
assert "side_panel" not in m
assert "favicon" not in m.get("permissions", [])
assert "sidePanel" not in m.get("permissions", [])
assert "offscreen" not in m.get("permissions", [])
'

echo "==> Generating SHA256SUMS.txt..."
(
  cd dist
  sha256sum "$ZIP_NAME" "$XPI_NAME" > SHA256SUMS.txt
  sha256sum -c SHA256SUMS.txt
)

echo "==> Build ready:"
ls -lh dist/
