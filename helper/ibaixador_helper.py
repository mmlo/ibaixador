#!/usr/bin/env python3
"""iBaixador Local Companion Helper (yt-dlp + ffmpeg).

Binds strictly to 127.0.0.1:47891 and exposes probe/download/job/open-file
endpoints restricted to chrome-extension:// and moz-extension:// origins (plus local CLI requests).
"""

from __future__ import annotations

import base64
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


HOST = "127.0.0.1"
PORT = 47891
VERSION = "1.6.4"
DOWNLOAD_ROOT = Path.home() / "Downloads"
PROBE_CACHE_TTL_SEC = 600
STREAM_TOKEN_TTL_SEC = 1800
STREAM_TOKEN_MAX = 500
HLS_SESSION_TTL_SEC = 1800
HLS_SESSION_MAX = 500
JOB_RETENTION_SEC = 3600
STANDARD_HEIGHTS = [2160, 1440, 1080, 720, 480, 360]

ALLOWED_ORIGIN_PREFIXES = ("chrome-extension://", "moz-extension://")
ALLOWED_COOKIE_BROWSERS = {"chrome", "firefox", "chromium", "edge", "brave", "vivaldi", "opera", "safari"}

PROBE_CACHE: dict[tuple[str, bool, str, str], tuple[float, dict[str, Any]]] = {}
PROBE_CACHE_LOCK = threading.Lock()
PROBE_KEY_LOCKS: dict[tuple[str, bool, str, str], threading.Lock] = {}

STREAM_TOKENS: dict[str, dict[str, Any]] = {}
STREAM_TOKENS_LOCK = threading.Lock()

HLS_SESSIONS: dict[str, dict[str, Any]] = {}
HLS_SESSIONS_LOCK = threading.Lock()

JOBS: dict[str, dict[str, Any]] = {}
JOBS_LOCK = threading.Lock()
JOB_PROCS: dict[str, subprocess.Popen[str]] = {}
_WIN_SUBPROCESS_KWARGS: dict[str, Any] = (
    {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    if sys.platform == "win32"
    else {}
)


def find_executable(name: str) -> str:
    portable_bin = Path(__file__).resolve().parent.parent / "bin"
    if sys.platform == "win32":
        exts = ("", ".exe", ".cmd", ".bat") if not name.lower().endswith((".exe", ".cmd", ".bat")) else ("",)
        for ext in exts:
            cand = portable_bin / f"{name}{ext}"
            if cand.is_file():
                return str(cand)
    else:
        cand = portable_bin / name
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)

    found = shutil.which(name)
    if found:
        return found

    if sys.platform == "darwin":
        candidates = [
            Path("/opt/homebrew/bin") / name,
            Path("/usr/local/bin") / name,
            Path.home() / ".local" / "bin" / name,
            Path("/usr/bin") / name,
        ]
    elif sys.platform == "win32":
        local_appdata = Path(os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local")))
        user_profile = Path(os.environ.get("USERPROFILE", str(Path.home())))
        win_dirs = [
            local_appdata / "iBaixador" / "bin",
            local_appdata / "Microsoft" / "WinGet" / "Links",
            user_profile / "scoop" / "shims",
            Path("C:/ProgramData/chocolatey/bin"),
        ]
        exts = ("", ".exe", ".cmd", ".bat") if not name.lower().endswith((".exe", ".cmd", ".bat")) else ("",)
        candidates = [d / f"{name}{ext}" for d in win_dirs for ext in exts]
    else:
        candidates = [
            Path.home() / ".local" / "bin" / name,
            Path("/usr/local/bin") / name,
            Path("/usr/bin") / name,
        ]

    for c in candidates:
        if c.is_file() and (sys.platform == "win32" or os.access(c, os.X_OK)):
            return str(c)
    return ""


YTDLP_BIN = find_executable("yt-dlp")
FFMPEG_BIN = find_executable("ffmpeg")
NODE_BIN = find_executable("node")
DENO_BIN = find_executable("deno")
YTDLP_VERSION = ""


def detect_ytdlp_version() -> str:
    global YTDLP_VERSION
    if YTDLP_VERSION:
        return YTDLP_VERSION
    if not YTDLP_BIN:
        return ""
    try:
        res = subprocess.run(
            [YTDLP_BIN, "--version"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
            **_WIN_SUBPROCESS_KWARGS,
        )
        YTDLP_VERSION = (res.stdout or "").strip()
    except Exception:
        YTDLP_VERSION = ""
    return YTDLP_VERSION


def detect_js_runtime() -> str:
    if DENO_BIN:
        return f"deno:{DENO_BIN}"
    if NODE_BIN:
        return f"node:{NODE_BIN}"
    return ""


def normalize_cookie_browser(raw: Any, origin: str = "") -> str:
    if isinstance(raw, str):
        cand = raw.strip().lower()
        if cand in ALLOWED_COOKIE_BROWSERS:
            return cand
    if isinstance(origin, str) and origin.startswith("moz-extension://"):
        return "firefox"
    return "chrome"


def build_base_ytdlp_flags(use_cookies: bool = False, cookie_browser: str = "chrome") -> list[str]:
    flags = ["--no-playlist", "--no-warnings"]
    js_rt = detect_js_runtime()
    if js_rt:
        flags.extend(["--js-runtimes", js_rt])
    if FFMPEG_BIN:
        flags.extend(["--ffmpeg-location", str(Path(FFMPEG_BIN).parent)])
    if use_cookies:
        flags.extend(["--cookies-from-browser", normalize_cookie_browser(cookie_browser)])
    return flags


def is_valid_http_url(url: Any) -> bool:
    if not isinstance(url, str):
        return False
    u = url.strip()
    if not (u.startswith("http://") or u.startswith("https://")):
        return False
    try:
        parsed = urllib.parse.urlparse(u)
        return parsed.scheme in ("http", "https") and bool(parsed.netloc)
    except Exception:
        return False


def is_safe_public_http_url(url: Any) -> bool:
    if not is_valid_http_url(url):
        return False
    try:
        parsed = urllib.parse.urlparse(str(url).strip())
        host = (parsed.hostname or "").lower()
        if not host or host == "localhost" or host.endswith(".local") or host.endswith(".internal"):
            return False
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        if not infos:
            return False
        for info in infos:
            ip_str = info[4][0].split("%", 1)[0]
            ip_obj = ipaddress.ip_address(ip_str)
            if (
                not ip_obj.is_global
                or ip_obj.is_private
                or ip_obj.is_loopback
                or ip_obj.is_link_local
                or ip_obj.is_multicast
                or ip_obj.is_reserved
                or ip_obj.is_unspecified
            ):
                return False
        return True
    except Exception:
        return False


def sanitize_segment(seg: str, max_len: int = 64) -> str:
    if not isinstance(seg, str):
        return ""
    cleaned = seg.replace("..", "")
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", cleaned)
    cleaned = re.sub(r"\s+", "_", cleaned)
    cleaned = re.sub(r"_+", "_", cleaned)
    cleaned = cleaned.strip("._ ")
    return cleaned[:max_len]


def resolve_output_dir(
    base_subfolder: str = "iBaixador",
    organize_by_site: bool = True,
    organize_by_author: bool = False,
    site_key: str = "site",
    author: str = "",
) -> Path:
    root_resolved = DOWNLOAD_ROOT.resolve()
    root_resolved.mkdir(parents=True, exist_ok=True)

    parts: list[str] = []
    if isinstance(base_subfolder, str) and base_subfolder.strip():
        for raw_part in re.split(r"[/\\]+", base_subfolder.strip()):
            safe = sanitize_segment(raw_part)
            if safe:
                parts.append(safe)

    if organize_by_site:
        safe_site = sanitize_segment(site_key or "site") or "site"
        parts.append(safe_site)

    if organize_by_author and author:
        safe_author = sanitize_segment(author)
        if safe_author:
            parts.append(safe_author)

    target = root_resolved
    for part in parts:
        target = target / part

    resolved_target = target.resolve()
    if resolved_target != root_resolved and root_resolved not in resolved_target.parents:
        raise ValueError("Caminho de destino fora da pasta Downloads não permitido.")

    resolved_target.mkdir(parents=True, exist_ok=True)
    return resolved_target


def pick_unique_stem(dest_dir: Path, raw_stem: str) -> str:
    safe_stem = sanitize_segment(raw_stem, max_len=96) or f"media_{int(time.time())}"
    media_exts = (".mp4", ".mp3", ".m4a", ".webm", ".mkv", ".mov")

    def exists_any(stem: str) -> bool:
        for ext in media_exts:
            if (dest_dir / f"{stem}{ext}").exists():
                return True
        return False

    if not exists_any(safe_stem):
        return safe_stem

    for idx in range(1, 500):
        candidate = f"{safe_stem}_{idx}"
        if not exists_any(candidate):
            return candidate
    return f"{safe_stem}_{int(time.time())}"


def pick_best_thumbnail(info: dict[str, Any]) -> str:
    vid_id = str(info.get("id") or "")
    extractor = str(info.get("extractor_key") or info.get("extractor") or "").lower()
    thumb = str(info.get("thumbnail") or "")
    if "youtube" in extractor and re.fullmatch(r"[A-Za-z0-9_-]{11}", vid_id):
        # High-res JPG fallback that renders reliably in all contexts
        if not thumb or ".webp" in thumb:
            return f"https://i.ytimg.com/vi/{vid_id}/maxresdefault.jpg"
        return thumb
    if thumb:
        return thumb
    thumbs = info.get("thumbnails")
    if isinstance(thumbs, list) and thumbs:
        thumbs_sorted = sorted(
            [t for t in thumbs if isinstance(t, dict) and t.get("url")],
            key=lambda t: (int(t.get("width") or 0) * int(t.get("height") or 0)),
            reverse=True,
        )
        if thumbs_sorted:
            return str(thumbs_sorted[0]["url"])
    return ""


def format_preset_label(height: int, is_best: bool) -> str:
    prefix = f"{height}p 4K MP4" if height >= 2160 else f"{height}p 2K MP4" if height >= 1440 else f"{height}p MP4"
    return f"{prefix} (Melhor)" if is_best else prefix


def is_video_format(f: dict[str, Any]) -> bool:
    if not isinstance(f, dict) or f.get("vcodec") == "none":
        return False
    ext = str(f.get("ext") or "").lower()
    if ext in ("mhtml", "jpg", "jpeg", "png", "webp", "vtt", "srt"):
        return False
    if f.get("vcodec") is not None:
        return True
    return int(f.get("height") or 0) > 0 or ext in ("mp4", "webm", "mkv", "mov")


def is_audio_only_format(f: dict[str, Any]) -> bool:
    return isinstance(f, dict) and f.get("vcodec") == "none" and f.get("acodec") != "none"


def has_audio_track(f: dict[str, Any]) -> bool:
    if not isinstance(f, dict) or f.get("acodec") == "none":
        return False
    if f.get("acodec") is not None:
        return True
    if f.get("vcodec") is None:
        return is_video_format(f)
    return False


def infer_format_height(f: dict[str, Any]) -> int:
    h = int(f.get("height") or 0)
    if h > 0:
        return h
    for candidate in (str(f.get("format_id") or ""), str(f.get("url") or "")):
        m = re.search(r"(\d{3,4})p\b", candidate, re.I)
        if m:
            return int(m.group(1))
    return 0


def estimate_format_size(formats: list[dict[str, Any]], max_height: int, duration_sec: float = 0.0) -> int:
    best_video = 0
    best_video_has_audio = False
    best_audio = 0
    for f in formats:
        if not isinstance(f, dict):
            continue
        size = int(f.get("filesize") or f.get("filesize_approx") or 0)
        if size <= 0 and duration_sec > 0:
            tbr = float(f.get("tbr") or f.get("abr") or 0)
            if tbr > 0:
                size = int((tbr * 1000.0 / 8.0) * duration_sec)
        if size <= 0:
            continue
        if is_video_format(f):
            h = infer_format_height(f)
            if h > 0 and h <= max_height and size > best_video:
                best_video = size
                best_video_has_audio = has_audio_track(f)
        elif is_audio_only_format(f):
            if size > best_audio:
                best_audio = size
    if best_video <= 0:
        return 0
    return best_video if best_video_has_audio else (best_video + best_audio)


def build_presets_from_info(info: dict[str, Any]) -> tuple[list[dict[str, Any]], int, int]:
    formats = info.get("formats") if isinstance(info.get("formats"), list) else []
    webpage_url = str(info.get("webpage_url") or info.get("original_url") or "")
    duration_sec = float(info.get("duration") or 0)

    video_formats = [
        f for f in formats
        if is_video_format(f) and int(f.get("height") or 0) > 0
    ]

    quality_map: dict[int, int] = {}
    max_width = 0
    max_height = 0
    for f in video_formats:
        w = int(f.get("width") or 0)
        h = int(f.get("height") or 0)
        if w > max_width:
            max_width = w
        if h > max_height:
            max_height = h
        if h > 0:
            q = min(w, h) if (w > 0 and h > 0) else h
            if h > quality_map.get(q, 0):
                quality_map[q] = h

    if max_width == 0:
        max_width = int(info.get("width") or 0)
    if max_height == 0:
        max_height = int(info.get("height") or 0)

    qualities_present = sorted(quality_map.keys(), reverse=True)
    chosen_qualities = [q for q in STANDARD_HEIGHTS if q in qualities_present]
    if not chosen_qualities and qualities_present:
        chosen_qualities = qualities_present[:4]

    presets: list[dict[str, Any]] = []
    if chosen_qualities:
        for idx, q in enumerate(chosen_qualities):
            is_best = idx == 0
            target_h = quality_map[q]
            presets.append({
                "key": f"h{target_h}",
                "preset": f"h{target_h}",
                "label": format_preset_label(q, is_best),
                "height": target_h,
                "ext": "mp4",
                "audioOnly": False,
                "filesizeApprox": estimate_format_size(formats, target_h, duration_sec),
                "url": webpage_url,
                "engine": "yt-dlp",
            })
    else:
        presets.append({
            "key": "best",
            "preset": "best",
            "label": "Melhor qualidade (MP4)",
            "height": max_height,
            "ext": "mp4",
            "audioOnly": False,
            "filesizeApprox": 0,
            "url": webpage_url,
            "engine": "yt-dlp",
        })

    presets.append({
        "key": "audio-mp3",
        "preset": "audio-mp3",
        "label": "Áudio MP3",
        "height": 0,
        "ext": "mp3",
        "audioOnly": True,
        "filesizeApprox": 0,
        "url": webpage_url,
        "engine": "yt-dlp",
    })

    return presets, max_width, max_height


def prune_stream_tokens(now: float | None = None) -> None:
    ts = now if now is not None else time.time()
    expired = [k for k, v in STREAM_TOKENS.items() if (ts - float(v.get("createdAt") or 0)) > STREAM_TOKEN_TTL_SEC]
    for k in expired:
        STREAM_TOKENS.pop(k, None)
    if len(STREAM_TOKENS) > STREAM_TOKEN_MAX:
        by_age = sorted(STREAM_TOKENS.items(), key=lambda kv: float(kv[1].get("createdAt") or 0))
        excess = len(STREAM_TOKENS) - STREAM_TOKEN_MAX
        for k, _ in by_age[:excess]:
            STREAM_TOKENS.pop(k, None)


def register_stream_token(url: str, headers: dict[str, Any] | None, content_type: str = "") -> str:
    token = uuid.uuid4().hex
    clean_headers: dict[str, str] = {}
    if isinstance(headers, dict):
        for k, v in headers.items():
            if isinstance(k, str) and isinstance(v, str) and k.lower() not in ("host", "range", "content-length"):
                clean_headers[k] = v
    now = time.time()
    with STREAM_TOKENS_LOCK:
        prune_stream_tokens(now)
        STREAM_TOKENS[token] = {
            "url": url,
            "headers": clean_headers,
            "contentType": content_type,
            "createdAt": now,
        }
    return f"http://{HOST}:{PORT}/stream/{token}"


def get_stream_token_entry(token: str) -> dict[str, Any] | None:
    now = time.time()
    with STREAM_TOKENS_LOCK:
        prune_stream_tokens(now)
        entry = STREAM_TOKENS.get(token)
        return dict(entry) if entry else None


def guess_mime_from_fmt(fmt: dict[str, Any], is_audio: bool = False) -> str:
    ext = str(fmt.get("ext") or "").lower()
    if is_audio:
        if ext in ("m4a", "mp4"):
            return "audio/mp4"
        if ext == "webm":
            return "audio/webm"
        if ext == "mp3":
            return "audio/mpeg"
        return "audio/mp4"
    if ext == "webm":
        return "video/webm"
    return "video/mp4"


def prune_hls_sessions(now: float | None = None) -> None:
    ts = now if now is not None else time.time()
    expired = [k for k, v in HLS_SESSIONS.items() if (ts - float(v.get("createdAt") or 0)) > HLS_SESSION_TTL_SEC]
    for k in expired:
        HLS_SESSIONS.pop(k, None)
    if len(HLS_SESSIONS) > HLS_SESSION_MAX:
        by_age = sorted(HLS_SESSIONS.items(), key=lambda kv: float(kv[1].get("createdAt") or 0))
        excess = len(HLS_SESSIONS) - HLS_SESSION_MAX
        for k, _ in by_age[:excess]:
            HLS_SESSIONS.pop(k, None)


def sanitize_upstream_headers(headers: dict[str, Any] | None) -> dict[str, str]:
    clean: dict[str, str] = {}
    if isinstance(headers, dict):
        for k, v in headers.items():
            if isinstance(k, str) and isinstance(v, str) and k.lower() not in ("host", "range", "content-length"):
                clean[k] = v
    return clean


def register_hls_session(
    video_playlist_url: str,
    audio_playlist_url: str,
    headers: dict[str, Any] | None,
    video_codec: str,
    width: int,
    height: int,
) -> str:
    token = uuid.uuid4().hex
    now = time.time()
    with HLS_SESSIONS_LOCK:
        prune_hls_sessions(now)
        HLS_SESSIONS[token] = {
            "videoPlaylistUrl": video_playlist_url,
            "audioPlaylistUrl": audio_playlist_url,
            "headers": sanitize_upstream_headers(headers),
            "videoCodec": video_codec or "avc1.4D401F",
            "width": width or 1280,
            "height": height or 720,
            "videoPlaylistText": "",
            "audioPlaylistText": "",
            "videoSegs": [],
            "audioSegs": [],
            "videoMapUrl": "",
            "audioMapUrl": "",
            "createdAt": now,
        }
    return f"http://{HOST}:{PORT}/hls/{token}/master.m3u8"


def is_original_audio_fmt(f: dict[str, Any]) -> tuple[int, int]:
    pref = int(f.get("language_preference") or 0)
    note = str(f.get("format_note") or "").lower()
    is_dubbed = "dubbed" in note
    is_orig = (pref > 0 or "original" in note or "default" in note) and not is_dubbed
    return (1 if is_orig else 0, 0 if is_dubbed else 1)


def build_preview_stream(info: dict[str, Any]) -> dict[str, Any] | None:
    formats = info.get("formats") if isinstance(info.get("formats"), list) else []
    http_formats = [
        f for f in formats
        if isinstance(f, dict)
        and is_valid_http_url(f.get("url"))
        and str(f.get("protocol") or "").lower() in ("http", "https", "")
    ]
    hls_formats = [
        f for f in formats
        if isinstance(f, dict)
        and is_valid_http_url(f.get("url"))
        and "m3u8" in str(f.get("protocol") or "").lower()
    ]

    muxed_http = [
        f for f in http_formats
        if is_video_format(f)
        and has_audio_track(f)
        and str(f.get("ext") or "").lower() in ("mp4", "webm")
    ]
    hd_muxed_http = [f for f in muxed_http if infer_format_height(f) >= 480]
    hls_videos = [
        f for f in hls_formats
        if is_video_format(f)
        and int(f.get("height") or 0) > 0
    ]
    if not hls_videos:
        hls_videos = [f for f in hls_formats if is_video_format(f)]
    hls_audios = [
        f for f in hls_formats
        if is_audio_only_format(f)
    ]

    def muxed_rank(f: dict[str, Any]) -> tuple[int, int, int, float]:
        h = infer_format_height(f)
        within_720 = 1 if (0 < h <= 720) else 0
        is_mp4 = 1 if str(f.get("ext") or "").lower() == "mp4" else 0
        is_h264 = 1 if str(f.get("vcodec") or "").lower().startswith("avc1") else 0
        height_score = h if within_720 else max(0, 720 - h)
        return (within_720, is_mp4, is_h264, float(height_score) + float(f.get("tbr") or 0) * 0.001)

    # Priority 1: Progressive muxed HTTP/HTTPS MP4/WebM >= 480p (Pornhub, TikTok, Vimeo, etc.)
    if hd_muxed_http:
        best_m = sorted(hd_muxed_http, key=muxed_rank, reverse=True)[0]
        h_val = infer_format_height(best_m) or int(info.get("height") or 0)
        raw_w = int(best_m.get("width") or 0)
        if raw_w > 0:
            w_val = raw_w
        elif h_val > 0:
            info_w = int(info.get("width") or 0)
            info_h = int(info.get("height") or 0)
            w_val = int(round(h_val * info_w / info_h)) if (info_w > 0 and info_h > 0) else int(round(h_val * 16 / 9))
        else:
            w_val = int(info.get("width") or 0)
        return {
            "mode": "muxed",
            "videoUrl": register_stream_token(
                str(best_m["url"]),
                best_m.get("http_headers"),
                guess_mime_from_fmt(best_m, is_audio=False),
            ),
            "width": w_val,
            "height": h_val,
        }

    # Priority 2: Native HLS m3u8 streams (YouTube 720p + original audio, XVideos 720p muxed HLS)
    if hls_videos:
        def hls_video_rank(f: dict[str, Any]) -> tuple[int, int, int, int]:
            h = int(f.get("height") or 0)
            within_720 = 1 if (0 < h <= 720) else 0
            vcodec = str(f.get("vcodec") or "").lower()
            is_h264 = 1 if vcodec.startswith("avc1") else 0
            height_score = h if within_720 else 0
            return (within_720, is_h264, height_score, -abs(h - 720))

        best_hv = sorted(hls_videos, key=hls_video_rank, reverse=True)[0]
        audio_pl_url = ""
        if hls_audios and not has_audio_track(best_hv):
            def hls_audio_rank(f: dict[str, Any]) -> tuple[int, int, int, float]:
                orig_flags = is_original_audio_fmt(f)
                fid = str(f.get("format_id") or "")
                high_tier = 1 if fid.startswith("234") else 0
                tbr = float(f.get("abr") or f.get("tbr") or 0)
                return (orig_flags[0], orig_flags[1], high_tier, tbr)

            best_ha = sorted(hls_audios, key=hls_audio_rank, reverse=True)[0]
            audio_pl_url = str(best_ha["url"])

        w_val = int(best_hv.get("width") or info.get("width") or 1280)
        h_val = int(best_hv.get("height") or info.get("height") or 720)
        hls_url = register_hls_session(
            video_playlist_url=str(best_hv["url"]),
            audio_playlist_url=audio_pl_url,
            headers=best_hv.get("http_headers"),
            video_codec=str(best_hv.get("vcodec") or "avc1.4D401F"),
            width=w_val,
            height=h_val,
        )
        return {
            "mode": "hls",
            "hlsUrl": hls_url,
            "width": w_val,
            "height": h_val,
        }

    # Priority 3: Remaining progressive muxed HTTP/HTTPS MP4/WebM (e.g. 360p fallback when no HLS exists)
    if muxed_http:
        best_m = sorted(muxed_http, key=muxed_rank, reverse=True)[0]
        h_val = infer_format_height(best_m) or int(info.get("height") or 0)
        raw_w = int(best_m.get("width") or 0)
        if raw_w > 0:
            w_val = raw_w
        elif h_val > 0:
            info_w = int(info.get("width") or 0)
            info_h = int(info.get("height") or 0)
            w_val = int(round(h_val * info_w / info_h)) if (info_w > 0 and info_h > 0) else int(round(h_val * 16 / 9))
        else:
            w_val = int(info.get("width") or 0)
        return {
            "mode": "muxed",
            "videoUrl": register_stream_token(
                str(best_m["url"]),
                best_m.get("http_headers"),
                guess_mime_from_fmt(best_m, is_audio=False),
            ),
            "width": w_val,
            "height": h_val,
        }

    # Priority 4: Fallback separated DASH HTTPS video + audio -> synchronized proxy streams
    videos = [
        f for f in http_formats
        if is_video_format(f)
        and not has_audio_track(f)
        and int(f.get("height") or 0) > 0
        and str(f.get("ext") or "").lower() in ("mp4", "webm")
    ]
    audios = [
        f for f in http_formats
        if is_audio_only_format(f)
        and str(f.get("ext") or "").lower() in ("m4a", "mp4", "webm")
    ]

    if not videos:
        return None

    def video_rank(f: dict[str, Any]) -> tuple[int, int, int, int, float]:
        h = int(f.get("height") or 0)
        within_720 = 1 if (0 < h <= 720) else 0
        is_mp4 = 1 if str(f.get("ext") or "").lower() == "mp4" else 0
        vcodec = str(f.get("vcodec") or "").lower()
        is_h264 = 1 if vcodec.startswith("avc1") else 0
        height_score = h if within_720 else 0
        return (within_720, is_h264, is_mp4, height_score, -abs(h - 720))

    best_v = sorted(videos, key=video_rank, reverse=True)[0]
    video_url = register_stream_token(
        str(best_v["url"]),
        best_v.get("http_headers"),
        guess_mime_from_fmt(best_v, is_audio=False),
    )

    audio_url = ""
    if audios:
        def audio_rank(f: dict[str, Any]) -> tuple[int, int, int, float]:
            orig_flags = is_original_audio_fmt(f)
            is_aac = 1 if str(f.get("ext") or "").lower() in ("m4a", "mp4") else 0
            abr = float(f.get("abr") or f.get("tbr") or 0)
            return (orig_flags[0], orig_flags[1], is_aac, abr)

        best_a = sorted(audios, key=audio_rank, reverse=True)[0]
        audio_url = register_stream_token(
            str(best_a["url"]),
            best_a.get("http_headers"),
            guess_mime_from_fmt(best_a, is_audio=True),
        )

    return {
        "mode": "av-sync" if audio_url else "video-only",
        "videoUrl": video_url,
        "audioUrl": audio_url,
        "width": int(best_v.get("width") or info.get("width") or 0),
        "height": int(best_v.get("height") or info.get("height") or 0),
    }


def run_probe(
    url: str,
    use_cookies: bool = False,
    force_refresh: bool = False,
    fallback_url: str = "",
    cookie_browser: str = "chrome",
) -> dict[str, Any]:
    if not YTDLP_BIN:
        raise RuntimeError("yt-dlp não encontrado no sistema.")

    cookie_browser_key = normalize_cookie_browser(cookie_browser)
    fb_clean = fallback_url.strip() if is_valid_http_url(fallback_url) and fallback_url.strip() != url else ""
    cache_key = (url, use_cookies, cookie_browser_key, fb_clean)
    now = time.time()
    with PROBE_CACHE_LOCK:
        if force_refresh:
            PROBE_CACHE.pop(cache_key, None)
        else:
            cached = PROBE_CACHE.get(cache_key)
            if cached and (now - cached[0]) < PROBE_CACHE_TTL_SEC:
                return cached[1]
        key_lock = PROBE_KEY_LOCKS.setdefault(cache_key, threading.Lock())

    with key_lock:
        if not force_refresh:
            now = time.time()
            with PROBE_CACHE_LOCK:
                cached = PROBE_CACHE.get(cache_key)
                if cached and (now - cached[0]) < PROBE_CACHE_TTL_SEC:
                    return cached[1]

        effective_url = url
        cmd = [YTDLP_BIN, *build_base_ytdlp_flags(use_cookies, cookie_browser_key), "--skip-download", "-J", "--", url]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=28, check=False, **_WIN_SUBPROCESS_KWARGS)
        if proc.returncode != 0 and fb_clean:
            fb_cmd = [YTDLP_BIN, *build_base_ytdlp_flags(False, cookie_browser_key), "--skip-download", "-J", "--", fb_clean]
            fb_proc = subprocess.run(fb_cmd, capture_output=True, text=True, timeout=28, check=False, **_WIN_SUBPROCESS_KWARGS)
            if fb_proc.returncode == 0:
                proc = fb_proc
                effective_url = fb_clean

        if proc.returncode != 0:
            err_msg = (proc.stderr or proc.stdout or f"yt-dlp exited with {proc.returncode}").strip()
            raise RuntimeError(err_msg[-300:])

        info = json.loads(proc.stdout)
        if effective_url != url and not info.get("webpage_url"):
            info["webpage_url"] = effective_url
        presets, max_w, max_h = build_presets_from_info(info)
        for p in presets:
            p["url"] = effective_url
        duration_sec = float(info.get("duration") or 0)
        if duration_sec <= 0:
            for fmt in info.get("formats") or []:
                raw_u = str(fmt.get("url") or "") if isinstance(fmt, dict) else ""
                if "efg=" not in raw_u:
                    continue
                try:
                    qs = urllib.parse.parse_qs(urllib.parse.urlparse(raw_u).query)
                    efg_raw = (qs.get("efg") or [""])[0]
                    if efg_raw:
                        b64 = efg_raw.replace("-", "+").replace("_", "/")
                        b64 += "=" * (-len(b64) % 4)
                        efg_obj = json.loads(base64.b64decode(b64).decode("utf-8", errors="ignore"))
                        d_s = float(efg_obj.get("duration_s") or 0)
                        if d_s > 0:
                            duration_sec = d_s
                            break
                except Exception:
                    continue
        result = {
            "ok": True,
            "id": str(info.get("id") or ""),
            "extractor": str(info.get("extractor_key") or info.get("extractor") or ""),
            "title": str(info.get("title") or "Vídeo"),
            "author": str(info.get("uploader") or info.get("channel") or ""),
            "channelUrl": str(info.get("channel_url") or info.get("uploader_url") or ""),
            "webpageUrl": effective_url,
            "durationMs": int(round(duration_sec * 1000)) if duration_sec > 0 else 0,
            "thumbnail": pick_best_thumbnail(info),
            "width": max_w,
            "height": max_h,
            "presets": presets,
            "preview": build_preview_stream(info),
        }
        with PROBE_CACHE_LOCK:
            PROBE_CACHE[cache_key] = (time.time(), result)
        return result


def prune_old_jobs() -> None:
    now = time.time()
    with JOBS_LOCK:
        stale = [
            jid for jid, job in JOBS.items()
            if job.get("status") in ("done", "error", "cancelled")
            and (now - float(job.get("updatedAt") or now)) > JOB_RETENTION_SEC
        ]
        for jid in stale:
            JOBS.pop(jid, None)
            JOB_PROCS.pop(jid, None)


def parse_percent(raw_pct: str) -> float:
    m = re.search(r"(\d+(?:\.\d+)?)", raw_pct or "")
    if not m:
        return 0.0
    try:
        return max(0.0, min(100.0, float(m.group(1))))
    except ValueError:
        return 0.0


def format_clip_tag(start_sec: float, end_sec: float) -> str:
    def fmt(s: float) -> str:
        total = max(0, int(s))
        h = total // 3600
        m = (total % 3600) // 60
        sec = total % 60
        return f"{h}h{m:02d}m{sec:02d}s" if h > 0 else f"{m:02d}m{sec:02d}s"
    return f"{fmt(start_sec)}-{fmt(end_sec)}"


def parse_ffmpeg_time_sec(line: str) -> float | None:
    m = re.search(r"\btime=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)", line or "")
    if not m:
        return None
    try:
        return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    except ValueError:
        return None


def run_download_worker(
    job_id: str,
    cmd: list[str],
    dest_dir: Path,
    clip_duration: float = 0.0,
    expected_output_path: str = "",
    fallback_cmd: list[str] | None = None,
) -> None:
    final_path = ""
    last_lines: list[str] = []

    def exec_cmd(target_cmd: list[str]) -> int:
        nonlocal final_path, last_lines
        last_lines = []
        proc = subprocess.Popen(
            target_cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            **_WIN_SUBPROCESS_KWARGS,
        )
        with JOBS_LOCK:
            if JOBS.get(job_id, {}).get("status") == "cancelled":
                proc.terminate()
                return -1
            JOB_PROCS[job_id] = proc
            JOBS[job_id]["status"] = "downloading"
            JOBS[job_id]["updatedAt"] = time.time()

        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            last_lines.append(line)
            if len(last_lines) > 25:
                last_lines.pop(0)

            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job:
                    break
                if job.get("status") == "cancelled":
                    proc.terminate()
                    break

                if line.startswith("IBX_PROG|"):
                    parts = line.split("|", 4)
                    prog_status = parts[1] if len(parts) > 1 else ""
                    pct_str = parts[2] if len(parts) > 2 else ""
                    speed_str = parts[3].strip() if len(parts) > 3 else ""
                    eta_str = parts[4].strip() if len(parts) > 4 else ""
                    pct = parse_percent(pct_str)
                    if prog_status == "finished":
                        pct = 100.0
                    job["percent"] = pct
                    job["speed"] = "" if speed_str in ("NA", "Unknown B/s") else speed_str
                    job["eta"] = "" if eta_str in ("NA", "Unknown") else eta_str
                    job["status"] = "downloading"
                    job["stageLabel"] = f"{int(round(pct))}%"
                    job["updatedAt"] = time.time()
                elif line.startswith("IBX_FINAL|"):
                    final_path = line.split("|", 1)[1].strip()
                elif "[Merger]" in line or "[ExtractAudio]" in line or "[Fixup" in line:
                    job["status"] = "merging"
                    job["stageLabel"] = "Mesclando..."
                    job["updatedAt"] = time.time()
                elif clip_duration > 0:
                    elapsed = parse_ffmpeg_time_sec(line)
                    if elapsed is not None:
                        pct = min(99.0, max(0.0, (elapsed / clip_duration) * 100.0))
                        job["percent"] = pct
                        job["status"] = "downloading"
                        job["stageLabel"] = f"Recortando {int(round(pct))}%"
                        job["updatedAt"] = time.time()

        return proc.wait()

    try:
        rc = exec_cmd(cmd)
        with JOBS_LOCK:
            cancelled = JOBS.get(job_id, {}).get("status") == "cancelled"
        if rc != 0 and not cancelled and fallback_cmd:
            rc = exec_cmd(fallback_cmd)

        with JOBS_LOCK:
            JOB_PROCS.pop(job_id, None)
            job = JOBS.get(job_id)
            if not job:
                return
            if job.get("status") == "cancelled":
                job["updatedAt"] = time.time()
                return

            if rc == 0:
                resolved_out = final_path
                if (not resolved_out or not Path(resolved_out).exists()) and expected_output_path and Path(expected_output_path).exists():
                    resolved_out = expected_output_path
                if not resolved_out or not Path(resolved_out).exists():
                    newest = sorted(dest_dir.glob("*"), key=lambda p: p.stat().st_mtime, reverse=True)
                    if newest:
                        resolved_out = str(newest[0])
                out_obj = Path(resolved_out) if resolved_out else dest_dir
                dl_root = DOWNLOAD_ROOT.resolve()
                try:
                    rel_path = str(out_obj.resolve().relative_to(dl_root))
                except Exception:
                    rel_path = out_obj.name

                job["status"] = "done"
                job["percent"] = 100.0
                job["stageLabel"] = "Baixado ✓"
                job["outputPath"] = str(out_obj)
                job["filename"] = out_obj.name
                job["relativePath"] = rel_path
                job["updatedAt"] = time.time()
            else:
                job["status"] = "error"
                job["error"] = " | ".join(last_lines[-3:]) or f"yt-dlp retornou código {rc}"
                job["updatedAt"] = time.time()
    except Exception as exc:
        with JOBS_LOCK:
            JOB_PROCS.pop(job_id, None)
            job = JOBS.get(job_id)
            if job and job.get("status") != "cancelled":
                job["status"] = "error"
                job["error"] = str(exc)
                job["updatedAt"] = time.time()


def start_download_job(body: dict[str, Any], default_cookie_browser: str = "chrome") -> str:
    if not YTDLP_BIN:
        raise RuntimeError("yt-dlp não encontrado no sistema.")

    url = str(body.get("url") or "").strip()
    if not is_valid_http_url(url):
        raise ValueError("URL inválida para download.")

    raw_start = body.get("clipStart")
    raw_end = body.get("clipEnd")
    has_clip = raw_start is not None or raw_end is not None
    clip_start = 0.0
    clip_end = 0.0
    clip_duration = 0.0

    if has_clip:
        try:
            clip_start = float(raw_start if raw_start is not None else 0.0)
            clip_end = float(raw_end if raw_end is not None else 0.0)
        except (TypeError, ValueError) as exc:
            raise ValueError("Tempos de recorte inválidos.") from exc
        if clip_start < 0 or clip_end <= clip_start or (clip_end - clip_start) < 0.5:
            raise ValueError("Intervalo de recorte inválido (fim deve ser maior que início em pelo menos 0,5s).")
        if not FFMPEG_BIN:
            raise RuntimeError("ffmpeg não encontrado para realizar o recorte.")
        clip_duration = clip_end - clip_start

    dest_dir = resolve_output_dir(
        base_subfolder=str(body.get("baseSubfolder") if body.get("baseSubfolder") is not None else "iBaixador"),
        organize_by_site=body.get("organizeBySite") is not False,
        organize_by_author=bool(body.get("organizeByAuthor")),
        site_key=str(body.get("siteKey") or "site"),
        author=str(body.get("author") or ""),
    )

    filename_stem = str(body.get("filenameStem") or "").strip()
    clip_suffix = f"_cut_{format_clip_tag(clip_start, clip_end)}" if has_clip else ""
    if filename_stem:
        unique_stem = pick_unique_stem(dest_dir, f"{filename_stem}{clip_suffix}")
        output_tpl = str(dest_dir / f"{unique_stem}.%(ext)s")
    else:
        unique_stem = ""
        output_tpl = str(dest_dir / f"%(title).80s_%(id)s{clip_suffix}.%(ext)s")

    audio_only = bool(body.get("audioOnly")) or str(body.get("preset") or "") == "audio-mp3"
    height = int(body.get("height") or 0)
    if not height:
        m_h = re.fullmatch(r"h(\d+)", str(body.get("preset") or ""))
        if m_h:
            height = int(m_h.group(1))

    direct_clip = bool(body.get("directClip")) and has_clip
    use_cookies = bool(body.get("useCookies"))
    cookie_browser = normalize_cookie_browser(
        body.get("cookieBrowser"),
        "moz-extension://" if default_cookie_browser == "firefox" else "",
    )
    raw_fallback = str(body.get("fallbackUrl") or "").strip()
    fb_url = raw_fallback if is_valid_http_url(raw_fallback) and raw_fallback != url else ""
    expected_output_path = ""
    fallback_cmd: list[str] | None = None

    if direct_clip:
        stem_for_file = unique_stem or pick_unique_stem(dest_dir, f"clip{clip_suffix}")
        out_ext = "mp3" if audio_only else "mp4"
        expected_output_path = str(dest_dir / f"{stem_for_file}.{out_ext}")
        if audio_only:
            cmd = [
                FFMPEG_BIN,
                "-y",
                "-ss", f"{clip_start:.3f}",
                "-to", f"{clip_end:.3f}",
                "-i", url,
                "-vn",
                "-c:a", "libmp3lame",
                "-q:a", "2",
                expected_output_path,
            ]
        else:
            cmd = [
                FFMPEG_BIN,
                "-y",
                "-ss", f"{clip_start:.3f}",
                "-to", f"{clip_end:.3f}",
                "-i", url,
                "-c:v", "libx264",
                "-preset", "veryfast",
                "-crf", "20",
                "-c:a", "aac",
                "-b:a", "192k",
                "-movflags", "+faststart",
                expected_output_path,
            ]
    else:
        cmd = [YTDLP_BIN, *build_base_ytdlp_flags(use_cookies, cookie_browser)]

        if audio_only:
            cmd.extend(["-f", "bestaudio/best", "-x", "--audio-format", "mp3", "--audio-quality", "0"])
        else:
            if height > 0:
                fmt = f"bv*[height<={height}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<={height}]+ba/b[height<={height}]/best"
            else:
                fmt = "bv*[vcodec^=avc1]+ba[ext=m4a]/bv*+ba/best"
            cmd.extend(["-f", fmt])
            if FFMPEG_BIN:
                cmd.extend(["--merge-output-format", "mp4"])

        if has_clip:
            cmd.extend(["--download-sections", f"*{clip_start:.3f}-{clip_end:.3f}"])
            if not audio_only:
                cmd.append("--force-keyframes-at-cuts")

        cmd.extend([
            "--newline",
            "--progress",
            "--progress-template",
            "download:IBX_PROG|%(progress.status)s|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
            "--print",
            "after_move:IBX_FINAL|%(filepath)s",
            "-o",
            output_tpl,
            "--",
            url,
        ])
        if fb_url:
            fallback_cmd = [*cmd[:-1], fb_url]

    prune_old_jobs()
    job_id = uuid.uuid4().hex[:12]
    now = time.time()
    with JOBS_LOCK:
        JOBS[job_id] = {
            "id": job_id,
            "status": "queued",
            "percent": 0.0,
            "speed": "",
            "eta": "",
            "stageLabel": "Recortando..." if has_clip else "Iniciando...",
            "outputPath": "",
            "filename": "",
            "relativePath": "",
            "error": "",
            "createdAt": now,
            "updatedAt": now,
        }

    thread = threading.Thread(
        target=run_download_worker,
        args=(job_id, cmd, dest_dir, clip_duration, expected_output_path, fallback_cmd),
        daemon=True,
    )
    thread.start()
    return job_id


def open_local_file_in_manager(raw_path: str) -> None:
    if not raw_path or not isinstance(raw_path, str):
        raise ValueError("Caminho inválido.")
    target = Path(raw_path).resolve()
    root_resolved = DOWNLOAD_ROOT.resolve()
    if target != root_resolved and root_resolved not in target.parents:
        raise ValueError("Acesso permitido apenas dentro de ~/Downloads.")
    if not target.exists():
        raise FileNotFoundError("Arquivo não encontrado no disco.")

    if sys.platform == "darwin":
        cmd = ["open", str(target)] if target.is_dir() else ["open", "-R", str(target)]
        subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return

    if sys.platform == "win32":
        cmd = ["explorer", str(target)] if target.is_dir() else ["explorer", f"/select,{target}"]
        subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return

    try:
        subprocess.Popen(
            [
                "dbus-send",
                "--session",
                "--dest=org.freedesktop.FileManager1",
                "--type=method_call",
                "/org/freedesktop/FileManager1",
                "org.freedesktop.FileManager1.ShowItems",
                f"array:string:{target.as_uri()}",
                "string:",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception:
        folder = target if target.is_dir() else target.parent
        subprocess.Popen(
            ["xdg-open", str(folder)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )


class HelperHandler(BaseHTTPRequestHandler):
    server_version = f"iBaixadorHelper/{VERSION}"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _allowed_cors_origin(self) -> str:
        origin = (self.headers.get("Origin") or "").strip()
        if origin.startswith(ALLOWED_ORIGIN_PREFIXES):
            return origin
        return ""

    def _check_security(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in (f"{HOST}:{PORT}", f"localhost:{PORT}"):
            self._send_json(403, {"ok": False, "error": "Invalid Host header"})
            return False

        origin = (self.headers.get("Origin") or "").strip()
        if origin and not origin.startswith(ALLOWED_ORIGIN_PREFIXES):
            self._send_json(403, {"ok": False, "error": "Forbidden origin"})
            return False
        return True

    def _send_cors_headers(self) -> None:
        cors_origin = self._allowed_cors_origin()
        if cors_origin:
            self.send_header("Access-Control-Allow-Origin", cors_origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send_json(self, code: int, payload: dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0 or length > 1_048_576:
            return {}
        raw = self.rfile.read(length)
        if not raw:
            return {}
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else {}

    def do_OPTIONS(self) -> None:
        if not self._check_security():
            return
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def _handle_stream(self, token: str, head_only: bool = False) -> None:
        entry = get_stream_token_entry(token)
        if not entry:
            self._send_json(404, {"ok": False, "error": "Stream expirado ou não encontrado."})
            return

        upstream_headers = dict(entry.get("headers") or {})
        range_hdr = self.headers.get("Range")
        if range_hdr:
            upstream_headers["Range"] = range_hdr

        req = urllib.request.Request(
            entry["url"],
            headers=upstream_headers,
            method="HEAD" if head_only else "GET",
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                status = getattr(resp, "status", 200)
                self.send_response(status)
                self._send_cors_headers()
                ct = resp.headers.get("Content-Type") or entry.get("contentType") or "application/octet-stream"
                self.send_header("Content-Type", ct)
                if resp.headers.get("Content-Length"):
                    self.send_header("Content-Length", resp.headers["Content-Length"])
                if resp.headers.get("Content-Range"):
                    self.send_header("Content-Range", resp.headers["Content-Range"])
                self.send_header("Accept-Ranges", resp.headers.get("Accept-Ranges") or "bytes")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()

                if not head_only:
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
        except urllib.error.HTTPError as exc:
            self.send_response(exc.code)
            self._send_cors_headers()
            if exc.headers.get("Content-Range"):
                self.send_header("Content-Range", exc.headers["Content-Range"])
            self.end_headers()
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            try:
                self._send_json(502, {"ok": False, "error": f"Falha no stream upstream: {exc}"})
            except (BrokenPipeError, ConnectionResetError):
                return

    def do_HEAD(self) -> None:
        if not self._check_security():
            return
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/stream/"):
            token = path[len("/stream/"):].strip("/")
            self._handle_stream(token, head_only=True)
            return
        self.send_response(404)
        self._send_cors_headers()
        self.end_headers()

    def _send_text_playlist(self, text: str) -> None:
        data = text.encode("utf-8")
        self.send_response(200)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _fetch_and_rewrite_hls_playlist(self, token: str, kind: str) -> str:
        now = time.time()
        with HLS_SESSIONS_LOCK:
            prune_hls_sessions(now)
            sess = HLS_SESSIONS.get(token)
            if not sess:
                return ""
            cached_key = "videoPlaylistText" if kind == "v" else "audioPlaylistText"
            if sess.get(cached_key):
                return str(sess[cached_key])
            pl_url = str(sess.get("videoPlaylistUrl" if kind == "v" else "audioPlaylistUrl") or "")
            headers = dict(sess.get("headers") or {})

        if not pl_url:
            return ""

        req = urllib.request.Request(pl_url, headers=headers)
        with urllib.request.urlopen(req, timeout=12) as resp:
            raw_text = resp.read().decode("utf-8", errors="replace")

        seg_urls: list[str] = []
        map_url = ""
        rewritten_lines: list[str] = []
        is_fmp4 = False

        for line in raw_text.splitlines():
            stripped = line.strip()
            if not stripped:
                rewritten_lines.append("")
                continue
            if stripped.startswith("#EXT-X-MAP:"):
                m = re.search(r'URI="([^"]+)"', stripped)
                if m:
                    map_url = urllib.parse.urljoin(pl_url, m.group(1))
                    is_fmp4 = True
                    map_ext = ".mp4" if re.search(r"\.(?:mp4|m4s)(?:[?#]|$)", map_url, re.I) else ""
                    stripped = re.sub(r'URI="([^"]+)"', f'URI="seg/{kind}/map{map_ext}"', stripped)
                rewritten_lines.append(stripped)
                continue
            if stripped.startswith("#"):
                rewritten_lines.append(stripped)
                continue
            abs_seg = urllib.parse.urljoin(pl_url, stripped)
            idx = len(seg_urls)
            seg_urls.append(abs_seg)
            seg_path = urllib.parse.urlparse(abs_seg).path.lower()
            if is_fmp4 or seg_path.endswith(".mp4") or seg_path.endswith(".m4s"):
                seg_ext = "m4s"
            else:
                seg_ext = "ts" if kind == "v" else "aac"
            rewritten_lines.append(f"seg/{kind}/{idx}.{seg_ext}")

        rewritten = "\n".join(rewritten_lines) + "\n"
        with HLS_SESSIONS_LOCK:
            sess = HLS_SESSIONS.get(token)
            if sess:
                sess["videoPlaylistText" if kind == "v" else "audioPlaylistText"] = rewritten
                sess["videoSegs" if kind == "v" else "audioSegs"] = seg_urls
                if map_url:
                    sess["videoMapUrl" if kind == "v" else "audioMapUrl"] = map_url
        return rewritten

    def _handle_hls(self, subpath: str) -> None:
        parts = [p for p in subpath.split("/") if p]
        if len(parts) < 2:
            self._send_json(404, {"ok": False, "error": "Rota HLS inválida."})
            return

        token = parts[0]
        tail = parts[1:]
        now = time.time()
        with HLS_SESSIONS_LOCK:
            prune_hls_sessions(now)
            sess = HLS_SESSIONS.get(token)
            sess_copy = dict(sess) if sess else None

        if not sess_copy:
            self._send_json(404, {"ok": False, "error": "Sessão HLS expirada ou não encontrada."})
            return

        # 1. master.m3u8
        if tail == ["master.m3u8"]:
            vcodec = sess_copy.get("videoCodec") or "avc1.4D401F"
            w = int(sess_copy.get("width") or 1280)
            h = int(sess_copy.get("height") or 720)
            has_audio = bool(sess_copy.get("audioPlaylistUrl"))
            lines = ["#EXTM3U", "#EXT-X-VERSION:3"]
            if has_audio:
                lines.append('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Original",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"')
                lines.append(f'#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION={w}x{h},CODECS="{vcodec},mp4a.40.2",AUDIO="aud"')
            else:
                lines.append(f'#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION={w}x{h}')
            lines.append("video.m3u8")
            self._send_text_playlist("\n".join(lines) + "\n")
            return

        # 2. video.m3u8 / audio.m3u8
        if tail in (["video.m3u8"], ["audio.m3u8"]):
            kind = "v" if tail[0] == "video.m3u8" else "a"
            try:
                pl_text = self._fetch_and_rewrite_hls_playlist(token, kind)
            except Exception as exc:
                self._send_json(502, {"ok": False, "error": f"Falha ao obter playlist HLS: {exc}"})
                return
            if not pl_text:
                self._send_json(404, {"ok": False, "error": "Playlist HLS indisponível."})
                return
            self._send_text_playlist(pl_text)
            return

        # 3. seg/<v|a>/<idx|map>
        if len(tail) == 3 and tail[0] == "seg" and tail[1] in ("v", "a"):
            kind = tail[1]
            seg_ref = tail[2].split(".", 1)[0]
            if not sess_copy.get("videoPlaylistText" if kind == "v" else "audioPlaylistText"):
                try:
                    self._fetch_and_rewrite_hls_playlist(token, kind)
                    with HLS_SESSIONS_LOCK:
                        sess = HLS_SESSIONS.get(token)
                        sess_copy = dict(sess) if sess else {}
                except Exception:
                    pass

            target_url = ""
            if seg_ref == "map":
                target_url = str(sess_copy.get("videoMapUrl" if kind == "v" else "audioMapUrl") or "")
            else:
                try:
                    idx = int(seg_ref)
                    segs = sess_copy.get("videoSegs" if kind == "v" else "audioSegs") or []
                    if 0 <= idx < len(segs):
                        target_url = str(segs[idx])
                except ValueError:
                    target_url = ""

            if not target_url:
                self._send_json(404, {"ok": False, "error": "Segmento HLS não encontrado."})
                return

            seg_hdrs = dict(sess_copy.get("headers") or {})
            range_hdr = self.headers.get("Range")
            if range_hdr:
                seg_hdrs["Range"] = range_hdr

            req = urllib.request.Request(target_url, headers=seg_hdrs)
            try:
                with urllib.request.urlopen(req, timeout=15) as resp:
                    self.send_response(getattr(resp, "status", 200))
                    self._send_cors_headers()
                    ct = resp.headers.get("Content-Type") or "video/mp2t"
                    self.send_header("Content-Type", ct)
                    if resp.headers.get("Content-Length"):
                        self.send_header("Content-Length", resp.headers["Content-Length"])
                    if resp.headers.get("Content-Range"):
                        self.send_header("Content-Range", resp.headers["Content-Range"])
                    self.send_header("Accept-Ranges", resp.headers.get("Accept-Ranges") or "bytes")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
            except urllib.error.HTTPError as exc:
                self.send_response(exc.code)
                self._send_cors_headers()
                if exc.headers.get("Content-Range"):
                    self.send_header("Content-Range", exc.headers["Content-Range"])
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError):
                return
            except Exception as exc:
                try:
                    self._send_json(502, {"ok": False, "error": f"Falha no segmento HLS: {exc}"})
                except (BrokenPipeError, ConnectionResetError):
                    return
            return

        self._send_json(404, {"ok": False, "error": "Recurso HLS não encontrado."})

    def _handle_proxy_img(self, query_str: str) -> None:
        params = urllib.parse.parse_qs(query_str)
        target_url = str((params.get("url") or [""])[0] or "").strip()
        referer = str((params.get("referer") or [""])[0] or "").strip()

        if not is_safe_public_http_url(target_url):
            self._send_json(400, {"ok": False, "error": "URL pública inválida para proxy de imagem."})
            return

        headers = {
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        }
        if referer and is_valid_http_url(referer):
            headers["Referer"] = referer

        req = urllib.request.Request(target_url, headers=headers)
        max_bytes = 15 * 1024 * 1024
        try:
            with urllib.request.urlopen(req, timeout=12) as resp:
                ct = str(resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                if not ct.startswith("image/"):
                    self._send_json(415, {"ok": False, "error": f"Tipo de conteúdo não é imagem: {ct or 'desconhecido'}"})
                    return

                cl_header = resp.headers.get("Content-Length")
                if cl_header and int(cl_header) > max_bytes:
                    self._send_json(413, {"ok": False, "error": "Imagem excede o limite de 15 MB."})
                    return

                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        self._send_json(413, {"ok": False, "error": "Imagem excede o limite de 15 MB."})
                        return
                    chunks.append(chunk)

                data = b"".join(chunks)
                self.send_response(200)
                self._send_cors_headers()
                self.send_header("Content-Type", ct)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "private, max-age=300")
                self.end_headers()
                self.wfile.write(data)
        except urllib.error.HTTPError as exc:
            self._send_json(exc.code, {"ok": False, "error": f"HTTP {exc.code}"})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            self._send_json(502, {"ok": False, "error": f"Falha ao obter imagem: {exc}"})

    def do_GET(self) -> None:
        if not self._check_security():
            return

        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path == "/proxy-img":
            self._handle_proxy_img(parsed.query)
            return

        if path.startswith("/hls/"):
            self._handle_hls(path[len("/hls/"):])
            return

        if path.startswith("/stream/"):
            token = path[len("/stream/"):].strip("/")
            self._handle_stream(token, head_only=False)
            return

        if path == "/health":
            with JOBS_LOCK:
                active = sum(1 for j in JOBS.values() if j.get("status") in ("queued", "downloading", "merging"))
            self._send_json(200, {
                "ok": True,
                "service": "ibaixador-helper",
                "version": VERSION,
                "ytdlp": detect_ytdlp_version(),
                "ytdlpPath": YTDLP_BIN,
                "ffmpeg": bool(FFMPEG_BIN),
                "jsRuntime": detect_js_runtime(),
                "downloadRoot": str(DOWNLOAD_ROOT),
                "activeJobs": active,
            })
            return

        if path.startswith("/jobs/"):
            job_id = path[len("/jobs/"):].strip("/")
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                snapshot = dict(job) if job else None
            if not snapshot:
                self._send_json(404, {"ok": False, "error": "Job não encontrado."})
                return
            self._send_json(200, {"ok": True, "job": snapshot})
            return

        self._send_json(404, {"ok": False, "error": "Rota não encontrada."})

    def do_POST(self) -> None:
        if not self._check_security():
            return

        path = urllib.parse.urlparse(self.path).path
        try:
            body = self._read_json_body()
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": f"JSON inválido: {exc}"})
            return

        if path == "/probe":
            url = str(body.get("url") or "").strip()
            if not is_valid_http_url(url):
                self._send_json(400, {"ok": False, "error": "URL HTTP/HTTPS inválida."})
                return
            try:
                origin = (self.headers.get("Origin") or "").strip()
                cookie_browser = normalize_cookie_browser(body.get("cookieBrowser"), origin)
                data = run_probe(
                    url,
                    bool(body.get("useCookies")),
                    bool(body.get("forceRefresh")),
                    str(body.get("fallbackUrl") or "").strip(),
                    cookie_browser,
                )
                self._send_json(200, data)
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if path == "/download":
            try:
                origin = (self.headers.get("Origin") or "").strip()
                cookie_browser = normalize_cookie_browser(body.get("cookieBrowser"), origin)
                job_id = start_download_job(body, default_cookie_browser=cookie_browser)
                self._send_json(200, {"ok": True, "jobId": job_id})
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        if path.startswith("/jobs/") and path.endswith("/cancel"):
            job_id = path[len("/jobs/"):-len("/cancel")].strip("/")
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                proc = JOB_PROCS.get(job_id)
                if not job:
                    self._send_json(404, {"ok": False, "error": "Job não encontrado."})
                    return
                job["status"] = "cancelled"
                job["stageLabel"] = "Cancelado"
                job["updatedAt"] = time.time()
            if proc and proc.poll() is None:
                try:
                    proc.terminate()
                except Exception:
                    pass
            self._send_json(200, {"ok": True})
            return

        if path == "/open-file":
            try:
                open_local_file_in_manager(str(body.get("path") or ""))
                self._send_json(200, {"ok": True})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        self._send_json(404, {"ok": False, "error": "Rota não encontrada."})


def main() -> None:
    detect_ytdlp_version()
    ThreadingHTTPServer.allow_reuse_address = True
    server = ThreadingHTTPServer((HOST, PORT), HelperHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
