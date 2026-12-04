"""Generate AppIcon.icns and MenuBarIcon.png using only Python stdlib + macOS sips/iconutil."""
from __future__ import annotations

import math
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib
from pathlib import Path


def _write_png(path: Path, width: int, height: int, rgba: bytearray) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    stride = width * 4
    raw = b"".join(b"\x00" + bytes(rgba[y * stride:(y + 1) * stride]) for y in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    path.write_bytes(png)


def make_app_icon_png(out_png: Path) -> None:
    w = h = 1024
    buf = bytearray(w * h * 4)

    def put(x: int, y: int, r: int, g: int, b: int, a: int = 255) -> None:
        if 0 <= x < w and 0 <= y < h and a > 0:
            i = (y * w + x) * 4
            if a == 255:
                buf[i:i + 4] = bytes((r, g, b, 255))
            else:
                oa = buf[i + 3] / 255.0
                na = a / 255.0
                out_a = na + oa * (1.0 - na)
                if out_a > 0:
                    buf[i] = int((r * na + buf[i] * oa * (1.0 - na)) / out_a)
                    buf[i + 1] = int((g * na + buf[i + 1] * oa * (1.0 - na)) / out_a)
                    buf[i + 2] = int((b * na + buf[i + 2] * oa * (1.0 - na)) / out_a)
                    buf[i + 3] = int(out_a * 255)

    def fill_rrect(rx0: int, ry0: int, rx1: int, ry1: int, r: int, col: tuple[int, int, int]) -> None:
        cr, cg, cb = col
        for y in range(ry0, ry1):
            for x in range(rx0, rx1):
                dx = max(rx0 + r - x, 0, x - (rx1 - r - 1))
                dy = max(ry0 + r - y, 0, y - (ry1 - r - 1))
                if math.hypot(dx, dy) <= r:
                    put(x, y, cr, cg, cb, 255)

    pad, rad = 72, 210
    x0, y0, x1, y1 = pad, pad, w - pad, h - pad
    for y in range(y0, y1):
        t = (y - y0) / (y1 - y0)
        bg = (int(31 - t * 9), int(116 - t * 24), int(93 - t * 18))
        for x in range(x0, x1):
            dx = max(x0 + rad - x, 0, x - (x1 - rad - 1))
            dy = max(y0 + rad - y, 0, y - (y1 - rad - 1))
            dist = math.hypot(dx, dy)
            if dist <= rad:
                alpha = 255 if dist <= rad - 1.5 else int(max(0.0, (rad - dist) / 1.5) * 255)
                put(x, y, bg[0], bg[1], bg[2], alpha)

    cream = (250, 246, 236)
    spine = (224, 217, 200)
    ink = (29, 107, 86)

    fill_rrect(210, 280, 496, 740, 28, cream)
    fill_rrect(528, 280, 814, 740, 28, cream)
    fill_rrect(488, 294, 536, 728, 12, spine)

    for ly in (370, 440, 510, 580, 650):
        fill_rrect(264, ly, 446 if ly != 650 else 390, ly + 22, 11, ink)

    cx, cy = 626, 510
    for r_in, r_out in ((46, 72), (104, 130)):
        for y in range(cy - r_out - 2, cy + r_out + 2):
            for x in range(cx, cx + r_out + 2):
                d = math.hypot(x - cx, y - cy)
                ang = math.atan2(y - cy, x - cx)
                if r_in <= d <= r_out and -0.82 <= ang <= 0.82:
                    put(x, y, ink[0], ink[1], ink[2], 255)
    for y in range(cy - 26, cy + 27):
        for x in range(cx - 26, cx + 27):
            if math.hypot(x - cx, y - cy) <= 24:
                put(x, y, ink[0], ink[1], ink[2], 255)

    _write_png(out_png, w, h, buf)


def make_menubar_icon_png(out_png: Path) -> None:
    """36x36 monochrome template PNG (@2x for 18x18pt macOS menu bar)."""
    w = h = 36
    buf = bytearray(w * h * 4)

    def put(x: int, y: int, a: float = 255) -> None:
        if 0 <= x < w and 0 <= y < h and a > 0:
            i = (y * w + x) * 4
            buf[i] = buf[i + 1] = buf[i + 2] = 0
            buf[i + 3] = max(buf[i + 3], min(255, int(a)))

    def fill_rect(x0: int, y0: int, x1: int, y1: int) -> None:
        for y in range(y0, y1):
            for x in range(x0, x1):
                put(x, y, 255)

    def stroke_rrect(x0: int, y0: int, x1: int, y1: int, r: int, thickness: float = 2.3) -> None:
        for y in range(y0 - 1, y1 + 2):
            for x in range(x0 - 1, x1 + 2):
                dx = max(x0 + r - x, 0, x - (x1 - r - 1))
                dy = max(y0 + r - y, 0, y - (y1 - r - 1))
                d = math.hypot(dx, dy) - r
                if -thickness <= d <= 0.6:
                    put(x, y, 255 if d <= 0 else (0.6 - d) / 0.6 * 255)

    stroke_rrect(3, 6, 20, 30, 3)
    fill_rect(7, 12, 16, 14)
    fill_rect(7, 17, 16, 19)
    fill_rect(7, 22, 13, 24)

    cx, cy = 20, 18
    for r_in, r_out in ((4.0, 6.2), (9.0, 11.2)):
        for y in range(4, 33):
            for x in range(21, 35):
                d = math.hypot(x - cx, y - cy)
                ang = math.atan2(y - cy, x - cx)
                if r_in <= d <= r_out and -0.82 <= ang <= 0.82:
                    put(x, y, 255)

    _write_png(out_png, w, h, buf)


def build_all(resources_dir: Path) -> None:
    resources_dir.mkdir(parents=True, exist_ok=True)
    make_menubar_icon_png(resources_dir / "MenuBarIcon.png")

    if not (shutil.which("sips") and shutil.which("iconutil")):
        return

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        base_png = tmp_dir / "icon_1024.png"
        iconset = tmp_dir / "AppIcon.iconset"
        iconset.mkdir()
        make_app_icon_png(base_png)
        for sz in (16, 32, 128, 256, 512):
            subprocess.run(
                ["sips", "-z", str(sz), str(sz), str(base_png), "--out", str(iconset / f"icon_{sz}x{sz}.png")],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            dbl = sz * 2
            subprocess.run(
                ["sips", "-z", str(dbl), str(dbl), str(base_png), "--out", str(iconset / f"icon_{sz}x{sz}@2x.png")],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        subprocess.run(
            ["iconutil", "-c", "icns", str(iconset), "-o", str(resources_dir / "AppIcon.icns")],
            check=True,
        )


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: make_icons.py <Contents/Resources dir>")
    build_all(Path(sys.argv[1]))
