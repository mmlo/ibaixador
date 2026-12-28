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
import re
import stat
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path
from typing import Any

AMO_BASE = "https://addons.mozilla.org"
AMO_ALLOWED_HOSTS = {"addons.mozilla.org", "addons.allizom.org"}
ROOT_DIR = Path(__file__).resolve().parent.parent


def is_trusted_amo_url(url: str) -> bool:
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower()
    return parsed.scheme == "https" and (
        host in AMO_ALLOWED_HOSTS
        or host.endswith(".addons.mozilla.org")
        or host.endswith(".addons.allizom.org")
    )


def assert_amo_url(url: str) -> None:
    if not is_trusted_amo_url(url):
        raise RuntimeError(f"Refusing to send AMO JWT to untrusted URL: {url}")


class SafeAmoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, allow_external_https_without_auth: bool = False):
        super().__init__()
        self.allow_external_https_without_auth = allow_external_https_without_auth

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        target = new_req.full_url
        if is_trusted_amo_url(target):
            return new_req
        if self.allow_external_https_without_auth and urllib.parse.urlparse(target).scheme == "https":
            for hdr_name in list(new_req.headers.keys()):
                if hdr_name.lower() == "authorization":
                    new_req.headers.pop(hdr_name, None)
            for hdr_name in list(new_req.unredirected_hdrs.keys()):
                if hdr_name.lower() == "authorization":
                    new_req.unredirected_hdrs.pop(hdr_name, None)
            return new_req
        raise RuntimeError(f"Refusing redirect from AMO to untrusted URL: {target}")


AMO_API_OPENER = urllib.request.build_opener(SafeAmoRedirectHandler(allow_external_https_without_auth=False))
AMO_DOWNLOAD_OPENER = urllib.request.build_opener(SafeAmoRedirectHandler(allow_external_https_without_auth=True))


def load_credentials(env_path: Path) -> tuple[str, str]:
    issuer = os.environ.get("AMO_JWT_ISSUER", "").strip()
    secret = os.environ.get("AMO_JWT_SECRET", "").strip()

    if (not issuer or not secret) and env_path.is_file():
        try:
            mode = stat.S_IMODE(env_path.stat().st_mode)
            if mode & 0o077:
                print(
                    f"WARN: {env_path} permissions ({oct(mode)}) are broader than 0o600; run chmod 600.",
                    file=sys.stderr,
                )
        except OSError:
            pass
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[7:].strip()
            if "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
                v = v[1:-1]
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
                "exp": now + 120,
            },
            separators=(",", ":"),
        ).encode("utf-8")
    )
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = b64url(hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


IDEMPOTENT_METHODS = {"GET", "HEAD", "PUT", "DELETE"}


def _parse_retry_after(headers: Any) -> float | None:
    if not headers:
        return None
    raw = headers.get("Retry-After")
    if not raw:
        return None
    try:
        return max(0.0, min(30.0, float(raw.strip())))
    except (ValueError, TypeError):
        return None


def _open_with_retry(
    opener: urllib.request.OpenerDirector,
    req: urllib.request.Request,
    timeout: int,
    auth_factory: Any = None,
) -> tuple[int, Any]:
    method = (req.get_method() or "GET").upper()
    allow_net_retry = method in IDEMPOTENT_METHODS
    last_err: Exception | None = None
    for attempt in range(3):
        if callable(auth_factory):
            req.add_header("Authorization", f"JWT {auth_factory()}")
        try:
            with opener.open(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw else {}
            except Exception:
                parsed = {"raw": raw[:1000]}
            if exc.code in (429, 500, 502, 503, 504) and allow_net_retry and attempt < 2:
                wait_s = _parse_retry_after(exc.headers)
                time.sleep(wait_s if wait_s is not None else 1.0 * (attempt + 1))
                continue
            return exc.code, parsed
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_err = exc
            if not allow_net_retry:
                return 0, {"error": f"Network error on non-idempotent {method}: {last_err}"}
            if attempt < 2:
                time.sleep(1.0 * (attempt + 1))
    return 0, {"error": f"Network error after retries: {last_err}"}


def api_json(
    method: str,
    url: str,
    issuer: str,
    secret: str,
    body: dict[str, Any] | None = None,
    timeout: int = 30,
) -> tuple[int, Any]:
    assert_amo_url(url)
    data = None
    headers = {
        "Accept": "application/json",
    }
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    return _open_with_retry(AMO_API_OPENER, req, timeout, auth_factory=lambda: make_jwt(issuer, secret))


def _sanitize_header_param(val: str) -> str:
    return re.sub(r'[\r\n"\\]+', "_", str(val or ""))


def encode_multipart(
    fields: dict[str, str],
    file_field: str,
    file_path: Path,
    content_type: str | None = None,
) -> tuple[bytes, str]:
    boundary = f"----ibx-amo-{uuid.uuid4().hex}"
    chunks: list[bytes] = []

    for name, value in fields.items():
        safe_name = _sanitize_header_param(name)
        chunks.append(f"--{boundary}\r\n".encode("ascii"))
        chunks.append(f'Content-Disposition: form-data; name="{safe_name}"\r\n\r\n'.encode("utf-8"))
        chunks.append(f"{value}\r\n".encode("utf-8"))

    ctype = content_type or mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
    file_bytes = file_path.read_bytes()
    safe_field = _sanitize_header_param(file_field)
    safe_filename = _sanitize_header_param(file_path.name)
    chunks.append(f"--{boundary}\r\n".encode("ascii"))
    chunks.append(
        f'Content-Disposition: form-data; name="{safe_field}"; filename="{safe_filename}"\r\n'.encode("utf-8")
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
    assert_amo_url(url)
    data, mp_ct = encode_multipart(fields, file_field, file_path, content_type)
    headers = {
        "Accept": "application/json",
        "Content-Type": mp_ct,
        "Content-Length": str(len(data)),
    }
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    return _open_with_retry(AMO_API_OPENER, req, timeout, auth_factory=lambda: make_jwt(issuer, secret))


def read_manifest_from_xpi(xpi_path: Path) -> tuple[str, str]:
    with zipfile.ZipFile(xpi_path, "r") as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
    guid = str(manifest["browser_specific_settings"]["gecko"]["id"]).strip()
    version = str(manifest["version"]).strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:\.\d+)?", version):
        raise RuntimeError(f"Invalid manifest version in XPI: {version!r}")
    return guid, version


MAX_DOWNLOAD_XPI_BYTES = 50 * 1024 * 1024


def download_signed_xpi(download_url: str, out_path: Path, issuer: str, secret: str) -> None:
    assert_amo_url(download_url)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    last_err: Exception | None = None
    for attempt in range(3):
        req = urllib.request.Request(
            download_url,
            headers={"Authorization": f"JWT {make_jwt(issuer, secret)}"},
        )
        fd, tmp_name = tempfile.mkstemp(prefix=".xpi-", suffix=".tmp", dir=str(out_path.parent))
        tmp_path = Path(tmp_name)
        try:
            total = 0
            with os.fdopen(fd, "wb") as tmp_f, AMO_DOWNLOAD_OPENER.open(req, timeout=60) as resp:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_DOWNLOAD_XPI_BYTES:
                        raise RuntimeError(f"Downloaded XPI exceeds {MAX_DOWNLOAD_XPI_BYTES} byte limit")
                    tmp_f.write(chunk)
            with zipfile.ZipFile(tmp_path, "r") as zf:
                names = set(zf.namelist())
                if "META-INF/mozilla.rsa" not in names or "META-INF/mozilla.sf" not in names:
                    raise RuntimeError(f"Downloaded XPI lacks Mozilla signature entries: {out_path}")
            os.chmod(tmp_path, 0o644)
            os.replace(tmp_path, out_path)
            return
        except urllib.error.HTTPError as exc:
            tmp_path.unlink(missing_ok=True)
            last_err = exc
            if exc.code in (429, 500, 502, 503, 504) and attempt < 2:
                wait_s = _parse_retry_after(exc.headers)
                time.sleep(wait_s if wait_s is not None else 1.0 * (attempt + 1))
                continue
            raise
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            tmp_path.unlink(missing_ok=True)
            last_err = exc
            if attempt < 2:
                time.sleep(1.0 * (attempt + 1))
                continue
            raise
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise
    if last_err is not None:
        raise last_err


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
    parser.add_argument(
        "--refresh-previews",
        action="store_true",
        help="Delete existing AMO screenshots and re-upload previews from metadata",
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

    # 4. Upload previews/screenshots before deleting old ones (avoids leaving listing empty on mid-upload failure)
    existing_previews = addon.get("previews") or []
    previews_url = f"{addon_url}previews/"
    should_upload_previews = (len(existing_previews) == 0 or args.refresh_previews) and bool(meta.get("previews"))
    old_preview_ids = [p.get("id") for p in existing_previews if p.get("id")] if args.refresh_previews else []
    if should_upload_previews:
        print(f"==> Uploading {len(meta['previews'])} screenshots...")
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
        if old_preview_ids:
            print(f"==> Deleting {len(old_preview_ids)} old screenshots...")
            for old_id in old_preview_ids:
                del_code, del_body = api_json("DELETE", f"{previews_url}{old_id}/", issuer, secret)
                if del_code not in (200, 204, 404):
                    print(f"ERROR: DELETE preview {old_id} failed (HTTP {del_code}): {del_body}", file=sys.stderr)
                    return 1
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

    deadline = time.monotonic() + 180
    while True:
        if upload.get("processed"):
            break
        if time.monotonic() >= deadline:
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
    poll_deadline = time.monotonic() + max(0, args.poll_seconds)
    while file_status != "public" and time.monotonic() < poll_deadline:
        time.sleep(10)
        code_v, ver_now = api_json("GET", ver_url, issuer, secret)
        if code_v != 200:
            print(f"ERROR: Polling version {version} failed (HTTP {code_v}): {ver_now}", file=sys.stderr)
            return 1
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
    if file_status in ("disabled", "rejected"):
        print(f"ERROR: AMO version {version} ended with status {file_status!r}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
