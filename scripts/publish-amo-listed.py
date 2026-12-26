#!/usr/bin/env python3
"""Publish a listed Firefox version to Mozilla Add-ons (AMO) via API v5.

Reads AMO_JWT_ISSUER and AMO_JWT_SECRET from environment variables or .env
(never prints or logs secret values).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path
from typing import Any

AMO_BASE = "https://addons.mozilla.org"
ROOT_DIR = Path(__file__).resolve().parent.parent


def load_credentials(env_path: Path) -> tuple[str, str]:
    issuer = os.environ.get("AMO_JWT_ISSUER", "").strip()
    secret = os.environ.get("AMO_JWT_SECRET", "").strip()

    if (not issuer or not secret) and env_path.is_file():
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k == "AMO_JWT_ISSUER" and not issuer:
                issuer = v
            elif k == "AMO_JWT_SECRET" and not secret:
                secret = v

    if not issuer or not secret:
        raise RuntimeError("Missing AMO_JWT_ISSUER or AMO_JWT_SECRET (env or .env).")
    return issuer, secret


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def make_jwt(issuer: str, secret: str) -> str:
    now = int(time.time())
    header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = b64url(
        json.dumps(
            {
                "iss": issuer,
                "jti": uuid.uuid4().hex,
                "iat": now,
                "exp": now + 300,
            },
            separators=(",", ":"),
        ).encode("utf-8")
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = b64url(hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


def api_json(
    method: str,
    url: str,
    issuer: str,
    secret: str,
    body: dict[str, Any] | None = None,
    timeout: int = 30,
) -> tuple[int, Any]:
    data = None
    headers = {
        "Authorization": f"JWT {make_jwt(issuer, secret)}",
        "Accept": "application/json",
    }
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except Exception:
            parsed = {"raw": raw[:1000]}
        return exc.code, parsed


def encode_multipart(
    fields: dict[str, str],
    file_field: str,
    file_path: Path,
    content_type: str | None = None,
) -> tuple[bytes, str]:
    boundary = f"----ibx-amo-{uuid.uuid4().hex}"
    chunks: list[bytes] = []

    for name, value in fields.items():
        chunks.append(f"--{boundary}\r\n".encode("ascii"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        chunks.append(f"{value}\r\n".encode("utf-8"))

    ctype = content_type or mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
    file_bytes = file_path.read_bytes()
    chunks.append(f"--{boundary}\r\n".encode("ascii"))
    chunks.append(
        f'Content-Disposition: form-data; name="{file_field}"; filename="{file_path.name}"\r\n'.encode("utf-8")
    )
    chunks.append(f"Content-Type: {ctype}\r\n\r\n".encode("ascii"))
    chunks.append(file_bytes)
    chunks.append(f"\r\n--{boundary}--\r\n".encode("ascii"))

    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def api_multipart(
    url: str,
    issuer: str,
    secret: str,
    fields: dict[str, str],
    file_field: str,
    file_path: Path,
    content_type: str | None = None,
    timeout: int = 60,
    method: str = "POST",
) -> tuple[int, Any]:
    data, mp_ct = encode_multipart(fields, file_field, file_path, content_type)
    headers = {
        "Authorization": f"JWT {make_jwt(issuer, secret)}",
        "Accept": "application/json",
        "Content-Type": mp_ct,
        "Content-Length": str(len(data)),
    }
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except Exception:
            parsed = {"raw": raw[:1000]}
        return exc.code, parsed


def read_manifest_from_xpi(xpi_path: Path) -> tuple[str, str]:
    with zipfile.ZipFile(xpi_path, "r") as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
    guid = str(manifest["browser_specific_settings"]["gecko"]["id"]).strip()
    version = str(manifest["version"]).strip()
    return guid, version


def download_signed_xpi(download_url: str, out_path: Path, issuer: str, secret: str) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(
        download_url,
        headers={"Authorization": f"JWT {make_jwt(issuer, secret)}"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        out_path.write_bytes(resp.read())
    with zipfile.ZipFile(out_path, "r") as zf:
        names = set(zf.namelist())
        if "META-INF/mozilla.rsa" not in names or "META-INF/mozilla.sf" not in names:
            raise RuntimeError(f"Downloaded XPI lacks Mozilla signature entries: {out_path}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Publish listed Firefox XPI to AMO API v5.")
    parser.add_argument("--xpi", help="Path to the unsigned Firefox .xpi file")
    parser.add_argument(
        "--guid",
        default="ibaixador@ibaixador.dev",
        help="Add-on GUID (used when --icon-only is set without --xpi)",
    )
    parser.add_argument(
        "--icon-only",
        action="store_true",
        help="Only upload the listing icon from metadata and exit",
    )
    parser.add_argument(
        "--metadata",
        default=str(ROOT_DIR / "store-assets" / "amo-metadata.json"),
        help="Path to amo-metadata.json",
    )
    parser.add_argument(
        "--env",
        default=str(ROOT_DIR / ".env"),
        help="Path to .env file containing AMO_JWT_ISSUER and AMO_JWT_SECRET",
    )
    parser.add_argument(
        "--poll-seconds",
        type=int,
        default=180,
        help="Seconds to poll review/signing status after creating the listed version",
    )
    args = parser.parse_args()

    meta_path = Path(args.metadata)
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    issuer, secret = load_credentials(Path(args.env))

    if args.icon_only:
        guid = args.guid.strip()
        if args.xpi:
            guid, _ = read_manifest_from_xpi(Path(args.xpi))
        icon_rel = str(meta.get("icon") or "").strip()
        if not icon_rel:
            print("ERROR: No 'icon' configured in metadata.", file=sys.stderr)
            return 1
        icon_path = ROOT_DIR / icon_rel
        if not icon_path.is_file():
            print(f"ERROR: Icon file not found: {icon_path}", file=sys.stderr)
            return 1
        guid_q = urllib.parse.quote(guid, safe="")
        addon_url = f"{AMO_BASE}/api/v5/addons/addon/{guid_q}/"
        print(f"==> Uploading listing icon {icon_rel} for {guid}...")
        code, patched = api_multipart(
            addon_url,
            issuer,
            secret,
            fields={},
            file_field="icon",
            file_path=icon_path,
            content_type="image/png",
            method="PATCH",
        )
        if code != 200:
            print(f"ERROR: PATCH icon failed (HTTP {code}): {patched}", file=sys.stderr)
            return 1
        time.sleep(3)
        code_g, addon_now = api_json("GET", addon_url, issuer, secret)
        if code_g != 200:
            print(f"ERROR: GET addon after icon upload failed (HTTP {code_g}): {addon_now}", file=sys.stderr)
            return 1
        print(json.dumps({
            "id": addon_now.get("id"),
            "guid": addon_now.get("guid"),
            "slug": addon_now.get("slug"),
            "icon_url": addon_now.get("icon_url"),
            "icons": addon_now.get("icons"),
            "status": addon_now.get("status"),
        }, ensure_ascii=False, indent=2))
        return 0

    if not args.xpi:
        print("ERROR: --xpi is required unless --icon-only is used.", file=sys.stderr)
        return 1

    xpi_path = Path(args.xpi)
    if not xpi_path.is_file():
        print(f"ERROR: XPI file not found: {xpi_path}", file=sys.stderr)
        return 1

    guid, version = read_manifest_from_xpi(xpi_path)
    guid_q = urllib.parse.quote(guid, safe="")
    addon_url = f"{AMO_BASE}/api/v5/addons/addon/{guid_q}/"
    print(f"==> Target add-on: {guid} (version {version})")

    # 1. Inspect existing add-on
    code, addon = api_json("GET", addon_url, issuer, secret)
    if code != 200:
        print(f"ERROR: GET addon failed (HTTP {code}): {addon}", file=sys.stderr)
        return 1
    print(f"    Current state: id={addon.get('id')} slug={addon.get('slug')} status={addon.get('status')}")

    # 2. Update listing metadata (try preferred slug first; fall back if taken/rejected)
    patch_payload = {
        "categories": meta["categories"],
        "summary": meta["summary"],
        "description": meta["description"],
        "homepage": meta["homepage"],
        "support_url": meta["support_url"],
        "requires_payment": bool(meta.get("requires_payment", False)),
    }
    preferred_slug = str(meta.get("slug") or "").strip()
    if preferred_slug and addon.get("slug") != preferred_slug:
        patch_with_slug = {**patch_payload, "slug": preferred_slug}
        code, patched = api_json("PATCH", addon_url, issuer, secret, patch_with_slug)
        if code == 200:
            addon = patched
            print(f"==> Updated listing metadata and slug -> {addon.get('slug')}")
        elif code == 400 and "slug" in json.dumps(patched).lower():
            print(f"    WARN: Could not set slug '{preferred_slug}': {patched}. Retrying without slug...")
            code, patched = api_json("PATCH", addon_url, issuer, secret, patch_payload)
            if code != 200:
                print(f"ERROR: PATCH addon metadata failed (HTTP {code}): {patched}", file=sys.stderr)
                return 1
            addon = patched
            print(f"==> Updated listing metadata (keeping slug={addon.get('slug')})")
        else:
            print(f"ERROR: PATCH addon metadata (with slug) failed (HTTP {code}): {patched}", file=sys.stderr)
            return 1
    else:
        code, patched = api_json("PATCH", addon_url, issuer, secret, patch_payload)
        if code != 200:
            print(f"ERROR: PATCH addon metadata failed (HTTP {code}): {patched}", file=sys.stderr)
            return 1
        addon = patched
        print(f"==> Updated listing metadata (slug={addon.get('slug')})")

    # 3. Upload listing icon if still using AMO default icon
    icon_rel = str(meta.get("icon") or "").strip()
    if icon_rel and "default-" in str(addon.get("icon_url") or "default-"):
        icon_path = ROOT_DIR / icon_rel
        if not icon_path.is_file():
            raise RuntimeError(f"Icon file not found: {icon_path}")
        print(f"==> Uploading listing icon {icon_rel}...")
        code_ic, patched_ic = api_multipart(
            addon_url,
            issuer,
            secret,
            fields={},
            file_field="icon",
            file_path=icon_path,
            content_type="image/png",
            method="PATCH",
        )
        if code_ic != 200:
            print(f"ERROR: PATCH icon failed (HTTP {code_ic}): {patched_ic}", file=sys.stderr)
            return 1
        addon = patched_ic
        print(f"    Icon updated -> {addon.get('icon_url')}")

    # 4. Upload previews/screenshots if none exist yet
    existing_previews = addon.get("previews") or []
    if len(existing_previews) == 0 and meta.get("previews"):
        print(f"==> Uploading {len(meta['previews'])} screenshots...")
        previews_url = f"{addon_url}previews/"
        for item in meta["previews"]:
            img_path = ROOT_DIR / item["path"]
            if not img_path.is_file():
                raise RuntimeError(f"Preview image not found: {img_path}")
            position = str(item["position"])
            code, created = api_multipart(
                previews_url,
                issuer,
                secret,
                fields={"position": position},
                file_field="image",
                file_path=img_path,
                content_type="image/png",
            )
            if code not in (200, 201):
                print(f"ERROR: Upload preview {img_path.name} failed (HTTP {code}): {created}", file=sys.stderr)
                return 1
            preview_id = created.get("id")
            if preview_id and item.get("caption"):
                code_cap, cap_resp = api_json(
                    "PATCH",
                    f"{previews_url}{preview_id}/",
                    issuer,
                    secret,
                    {"caption": item["caption"]},
                )
                if code_cap != 200:
                    print(f"ERROR: PATCH caption for preview {preview_id} failed (HTTP {code_cap}): {cap_resp}", file=sys.stderr)
                    return 1
            print(f"    Uploaded #{position}: {img_path.name} (id={preview_id})")
    else:
        print(f"==> Skipping screenshot upload ({len(existing_previews)} previews already present)")

    # 4. Upload XPI package for listed channel
    print(f"==> Uploading {xpi_path.name} (channel=listed)...")
    code, upload = api_multipart(
        f"{AMO_BASE}/api/v5/addons/upload/",
        issuer,
        secret,
        fields={"channel": "listed"},
        file_field="upload",
        file_path=xpi_path,
        content_type="application/x-xpinstall",
        timeout=90,
    )
    if code not in (200, 201):
        print(f"ERROR: Upload XPI failed (HTTP {code}): {upload}", file=sys.stderr)
        return 1

    upload_uuid = str(upload["uuid"])
    upload_url = f"{AMO_BASE}/api/v5/addons/upload/{upload_uuid}/"
    print(f"    Upload UUID: {upload_uuid}; waiting for validation...")

    deadline = time.time() + 180
    while True:
        if upload.get("processed"):
            break
        if time.time() >= deadline:
            print(f"ERROR: Validation timed out for upload {upload_uuid}", file=sys.stderr)
            return 1
        time.sleep(3)
        code, upload = api_json("GET", upload_url, issuer, secret)
        if code != 200:
            print(f"ERROR: Polling upload failed (HTTP {code}): {upload}", file=sys.stderr)
            return 1

    if not upload.get("valid"):
        print(f"ERROR: AMO validation rejected upload {upload_uuid}: {json.dumps(upload.get('validation'), ensure_ascii=False)}", file=sys.stderr)
        return 1
    print("    Validation passed!")

    # 5. Create listed version
    ver_meta = meta["version"]
    ver_payload = {
        "upload": upload_uuid,
        "license": ver_meta["license"],
        "compatibility": ver_meta["compatibility"],
        "approval_notes": ver_meta["approval_notes"],
        "release_notes": ver_meta["release_notes"],
    }
    print(f"==> Creating listed version {version}...")
    code, created_ver = api_json("POST", f"{addon_url}versions/", issuer, secret, ver_payload, timeout=60)
    if code not in (200, 201):
        print(f"ERROR: POST version failed (HTTP {code}): {created_ver}", file=sys.stderr)
        return 1

    ver_id = created_ver.get("id")
    ver_url = f"{addon_url}versions/{ver_id}/"
    file_info = created_ver.get("file") or {}
    file_status = file_info.get("status")
    print(f"    Version created: id={ver_id} version={created_ver.get('version')} channel={created_ver.get('channel')} file_status={file_status}")

    # 6. Poll for auto-approval or review status
    poll_deadline = time.time() + max(0, args.poll_seconds)
    while file_status != "public" and time.time() < poll_deadline:
        time.sleep(10)
        code_v, ver_now = api_json("GET", ver_url, issuer, secret)
        if code_v == 200:
            file_info = ver_now.get("file") or {}
            file_status = file_info.get("status")
            print(f"    Polling version {version}: file_status={file_status}")
            if file_status in ("disabled", "rejected"):
                break

    if file_status == "public" and file_info.get("url"):
        signed_out = ROOT_DIR / "dist" / "signed" / f"ibaixador-v{version}-listed.xpi"
        download_signed_xpi(file_info["url"], signed_out, issuer, secret)
        print(f"==> Approved & signed listed XPI saved to: {signed_out}")

    # 7. Final add-on summary
    code_a, final_addon = api_json("GET", addon_url, issuer, secret)
    if code_a == 200:
        print(json.dumps({
            "id": final_addon.get("id"),
            "guid": final_addon.get("guid"),
            "slug": final_addon.get("slug"),
            "status": final_addon.get("status"),
            "categories": final_addon.get("categories"),
            "previews_count": len(final_addon.get("previews") or []),
            "version": version,
            "file_status": file_status,
            "url": final_addon.get("url"),
            "edit_url": final_addon.get("edit_url"),
        }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
