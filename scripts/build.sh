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

echo "==> Checking Python helper and shell scripts..."
python3 -B -m py_compile helper/mediavault_helper.py
rm -rf helper/__pycache__
bash -n helper/install-service.sh scripts/build.sh

echo "==> Running unit tests..."
node --test tests/media-utils.test.mjs

echo "==> Building clean extension archive..."
mkdir -p dist
ZIP_NAME="mediavault-v${VERSION}.zip"
ZIP_PATH="dist/${ZIP_NAME}"
rm -f "$ZIP_PATH" dist/SHA256SUMS.txt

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
if echo "$ARCHIVE_FILES" | grep -qE '^(helper|tests|store-assets|dist|scripts|\.github)/'; then
  echo "ERROR: Forbidden development files included inside $ZIP_PATH" >&2
  exit 1
fi

(cd dist && sha256sum "$ZIP_NAME" > SHA256SUMS.txt && sha256sum -c SHA256SUMS.txt)
echo "==> Build ready: ${ZIP_PATH}"
