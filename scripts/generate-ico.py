#!/usr/bin/env python3
"""Generate a multi-resolution PNG-in-ICO file from icons/icon*.png using stdlib only."""

from __future__ import annotations

import struct
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
ICON_FILES = [
    ROOT_DIR / "icons" / "icon16.png",
    ROOT_DIR / "icons" / "icon32.png",
    ROOT_DIR / "icons" / "icon48.png",
    ROOT_DIR / "icons" / "icon128.png",
]
OUT_ICO = ROOT_DIR / "installer" / "windows-exe" / "ibaixador.ico"


def parse_png_dimensions(data: bytes) -> tuple[int, int]:
    if data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        raise ValueError("Invalid PNG header")
    width, height = struct.unpack(">II", data[16:24])
    return width, height


def build_ico(png_paths: list[Path], output_path: Path) -> None:
    images: list[tuple[int, int, bytes]] = []
    for p in png_paths:
        raw = p.read_bytes()
        w, h = parse_png_dimensions(raw)
        images.append((w, h, raw))

    count = len(images)
    header = struct.pack("<HHH", 0, 1, count)
    offset = 6 + (16 * count)
    entries = bytearray()
    payload = bytearray()

    for w, h, raw in images:
        b_w = 0 if w >= 256 else w
        b_h = 0 if h >= 256 else h
        entries.extend(struct.pack("<BBBBHHII", b_w, b_h, 0, 0, 1, 32, len(raw), offset))
        payload.extend(raw)
        offset += len(raw)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_bytes(bytes(header) + bytes(entries) + bytes(payload))


if __name__ == "__main__":
    build_ico(ICON_FILES, OUT_ICO)
    print(f"Generated {OUT_ICO} ({OUT_ICO.stat().st_size} bytes)")
