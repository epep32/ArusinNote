#!/usr/bin/env python3
"""Generate ikon Arusin Notes (PNG + ICO) hanya dengan stdlib.

Palet Arus: latar #161a1e, panel #20242a, teal #35c4b5,
teal gelap #0f766e, teks #e8ecef. Gambar: lembar catatan panel
membulat dengan garis-garis teks, baris pertama teal (judul).
Dipakai lokal dan di GitHub Actions (runner belum tentu punya Pillow),
makanya ikon biner tidak ikut di-commit.
"""
import struct
import zlib
from pathlib import Path

SIZE = 512
BG = (0x16, 0x1A, 0x1E, 255)
PANEL = (0x20, 0x24, 0x2A, 255)
TEAL = (0x35, 0xC4, 0xB5, 255)
TEAL_GELAP = (0x0F, 0x76, 0x6E, 255)
TEKS = (0xE8, 0xEC, 0xEF, 255)
REDUP = (0x9A, 0xA3, 0xAB, 255)


def in_rounded_rect(x, y, x0, y0, x1, y1, r):
    if x < x0 or x >= x1 or y < y0 or y >= y1:
        return False
    cx = min(max(x, x0 + r), x1 - r - 1)
    cy = min(max(y, y0 + r), y1 - r - 1)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def render(size=SIZE):
    s = size / 512.0
    # Garis teks di dalam lembar: (y, lebar, warna). Baris pertama
    # teal dan lebih tebal = judul catatan.
    garis = [
        (150, 190, TEAL, 30),
        (225, 240, TEKS, 20),
        (285, 240, REDUP, 20),
        (345, 165, REDUP, 20),
    ]
    pixels = bytearray()
    for y in range(size):
        for x in range(size):
            color = BG
            if in_rounded_rect(x, y, 96 * s, 56 * s, 416 * s, 456 * s, 44 * s):
                color = PANEL
            # Pita teal gelap di tepi kiri lembar.
            if in_rounded_rect(x, y, 96 * s, 56 * s, 128 * s, 456 * s, 16 * s):
                color = TEAL_GELAP
            for gy, lebar, warna, tebal in garis:
                if in_rounded_rect(x, y, 160 * s, gy * s,
                                   (160 + lebar) * s, (gy + tebal) * s,
                                   (tebal / 2) * s):
                    color = warna
            pixels += bytes(color)
    return pixels


def png_bytes(size, pixels):
    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))
    raw = b"".join(
        b"\x00" + bytes(pixels[y * size * 4:(y + 1) * size * 4])
        for y in range(size)
    )
    return (b"\x89PNG\r\n\x1a\n"
            + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9))
            + chunk(b"IEND", b""))


def ico_bytes(png256):
    header = struct.pack("<HHH", 0, 1, 1)
    entry = struct.pack("<BBBBHHII", 0, 0, 0, 0, 1, 32,
                        len(png256), len(header) + 16)
    return header + entry + png256


def main():
    icons = Path(__file__).resolve().parent.parent / "src-tauri" / "icons"
    icons.mkdir(parents=True, exist_ok=True)
    (icons / "icon.png").write_bytes(png_bytes(SIZE, render(SIZE)))
    (icons / "icon.ico").write_bytes(ico_bytes(png_bytes(256, render(256))))
    print(f"ikon ditulis ke {icons}")


if __name__ == "__main__":
    main()
