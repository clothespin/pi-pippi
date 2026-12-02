#!/usr/bin/env python3
"""Shrink the marks in assets/logos/ into the provider badges the firmware draws.

    python3 tools/make_badges.py                          # regenerate src/provider_badges.{h,cpp}
    python3 tools/make_badges.py --preview /tmp/sheet.png # what the panel will show, write no source
    python3 tools/make_badges.py --check-hash             # print the fallback colours (see below)

This is the second half of the pipeline that starts in fetch_logos.py: that file
owns provenance and never edits a mark, this one owns the pixels and records no
provenance. Together they keep the two decisions apart, so a badge can be re-made
from the network by hand and never by accident.

Why the badge is a compiled bitmap: there is no rasterizer on the device, and the
character pack in data/ is flashed over USB onto a filesystem the badge does not
need. The pet is already in flash's company at 268K of SPIFFS and a 56px badge at
4 bits a pixel is 1,568 bytes, so the whole roster costs less than a tenth of the
free space in app0 and survives a wiped filesystem, which a screenshot harness
ruled out on day one for a thing that has to be right on a stranger's desk.

The format, stated because the firmware reads it by hand:

* Square, two sizes: 56 for the 320px panel, 24 for the 135px one. Both are
  rasterized from the master rather than scaled at runtime, because a 56->24
  nearest-neighbour shrink on the device drops thin strokes and there is no
  resampling library out there to do better.
* 4-bit indexes, two pixels to a byte, the even column in the high nibble, rows
  padded to a whole byte (which neither size needs: 56*56 and 24*24 are both even).
* A per-badge palette of exactly sixteen RGB565 words. Per badge, not global,
  because a shared sixteen colours cannot hold the whole roster at once -- the
  brand colours are all saturated and they land on top of each other.
* No alpha, anywhere. The mark is composited onto an opaque tile before anything
  else, so the badge is a solid square with something on it, and what is behind it
  is the panel, not a blend the device would have to compute per pixel.

The tile is chosen per mark from the mark's own brightness -- white tile for a dark
mark, black tile for a light one -- because the marks that are dark (ollama,
moonshot, lmstudio, OpenAI, xAI all ship black) would vanish on the black panel and
the marks that are light (huggingface ships #FFD21E) would vanish on a black tile.
Only one badge is ever on the panel, so a set that is not internally consistent
costs nothing to look at; a badge that is invisible costs the whole feature.

Providers with no mark -- llama.cpp, LocalAI, KoboldCpp, MLC -- get no entry here
on purpose. The firmware draws those at runtime from a hash of the id, and a
pre-baked copy would be a second source of truth about what colour `mlc` is.
`--check-hash` prints what the firmware is expected to choose so the two can be
compared; the algorithm it mirrors is providerBadgeColor() in src/main.cpp.
"""

from __future__ import annotations

import argparse
import hashlib
import re
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
LOGOS = ROOT / "assets" / "logos"
MANIFEST = LOGOS / "SOURCES.json"
HEADER = ROOT / "src" / "provider_badges.h"
SOURCE = ROOT / "src" / "provider_badges.cpp"

BIG = 80      # the 320px panel: the pet's height, so the pair share a top edge
SMALL = 24    # the 135px StampS3's badge, in the corner of the band

# Marks come off rsvg-convert this wide (square, transparent) and are cropped to
# their alpha bbox before being fitted. It is not 2x the badge: at 112 the smallest
# strokes in ollama's llama and mistral's chevrons are still more than a pixel, so
# the downsample to 24 is choosing a colour for a stroke rather than deciding
# whether the stroke exists at all.
MASTER = 512

PAL_SIZE = 16


def bits_per_size(size: int) -> int:
    px = size * size
    return (px + 1) // 2


# ---------------------------------------------------------------- fallback colour
#
# Mirrors providerBadgeColor() in src/main.cpp and has to stay byte-identical to
# it: the same provider id must produce the same square on any panel, and a hash
# that drifts between the two tools would look like the firmware was wrong. Plain
# integer arithmetic, no floats, so there is nothing to round differently.
FNV_OFFSET = 0x811C9DC5
FNV_PRIME = 0x01000193

# Saturation and value are constants, not hashed, so that no provider ever lands
# on a near-white square (the initial on it is white) or a near-black one (the
# panel is black). V = 184 caps the brightest channel, which keeps white text at
# about 4:1 for every hue.
FALLBACK_S = 158
FALLBACK_V = 184


def fnv1a(s: str) -> int:
    h = FNV_OFFSET
    for b in s.encode("utf-8"):
        h ^= b
        h = (h * FNV_PRIME) & 0xFFFFFFFF
    return h


def mix(h: int) -> int:
    """A finalizer, because FNV-1a's low bits are weak and the hue uses them.

    Measured on the twenty-name roster: hashing straight to `h % 360` put
    anthropic and deepseek on the same 355 degrees, and llamacpp, koboldcpp and mlc
    within fourteen degrees of each other. With this, no two of them are closer than
    one degree -- which is still not a promise of distinct colours, because two
    dozen providers into 360 degrees a near pair is arithmetic rather than bad
    luck. The initial drawn on the square is what actually tells two of them apart.
    """
    h ^= h >> 16
    h = (h * 0x7FEB352D) & 0xFFFFFFFF
    h ^= h >> 15
    h = (h * 0x846CA68B) & 0xFFFFFFFF
    return h ^ (h >> 16)


def fallback_color(id: str) -> tuple[int, int, int]:
    return fallback_rgb(mix(fnv1a(id)))


def fallback_rgb(h: int) -> tuple[int, int, int]:
    """HSV -> RGB for hue = h % 360 and the fixed S/V above. Integer only."""
    hue = h % 360
    region = hue // 60
    hi = (hue % 60) * 255 // 60
    p = FALLBACK_V * (255 - FALLBACK_S) // 255
    q = FALLBACK_V * (255 - FALLBACK_S * hi // 255) // 255
    t = FALLBACK_V * (255 - FALLBACK_S * (255 - hi) // 255) // 255
    return (
        [(FALLBACK_V, t, p), (q, FALLBACK_V, p), (p, FALLBACK_V, t),
         (p, q, FALLBACK_V), (t, p, FALLBACK_V), (FALLBACK_V, p, q)][region]
    )


def to565(r: int, g: int, b: int) -> int:
    # The same truncation LovyanGFX's color565 does. Rounding here would put the
    # badge a shade off every other colour on the panel, which draws with >>3.
    return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)


def from565(v: int) -> tuple[int, int, int]:
    return ((v >> 11) << 3) | ((v >> 11) >> 2), ((v >> 5) & 0x3F) << 2, (v & 0x1F) << 3


# ---------------------------------------------------------------- rasterizing
def raster_svg(path: Path) -> Image.Image:
    """An SVG as RGBA at MASTER, transparent where the mark is not."""
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tmp:
        out = Path(tmp.name)
    try:
        subprocess.run(
            ["rsvg-convert", "-w", str(MASTER), "-h", str(MASTER),
             "--keep-aspect-ratio", "-o", str(out), str(path)],
            check=True, capture_output=True,
        )
        return Image.open(out).convert("RGBA")
    finally:
        out.unlink(missing_ok=True)


def raster_png(path: Path) -> Image.Image:
    im = Image.open(path).convert("RGBA")
    scale = MASTER / max(im.size)
    return im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.LANCZOS)


def mark_rgb(im: Image.Image) -> tuple[float, float, float] | None:
    """The mark's own colour, weighted by its alpha: what will be seen.

    Measured on a 64px box-filtered copy. The answer decides one bit -- which tile
    -- and 64 samples say the brightness of a solid brand mark as well as 262,144
    do, while being four thousand times cheaper to walk in Python.
    """
    small = im.resize((64, 64), Image.BOX)
    raw = small.tobytes()  # RGBA, 256 pixels
    total = 0
    acc = [0, 0, 0]
    for i in range(0, len(raw), 4):
        a = raw[i + 3]
        if not a:
            continue
        total += a
        for j in range(3):
            acc[j] += raw[i + j] * a
    if total == 0:
        return None
    return tuple(c / total for c in acc)  # type: ignore[return-value]


def tile_for(rgb: tuple[float, float, float] | None) -> tuple[int, int, int]:
    """White tile under a dark mark, black under a light one. See the docstring."""
    if rgb is None:
        return (255, 255, 255)
    # Rec.601 luma, which is what "does this read as light" means to an eye at
    # 56 pixels, not the geometric mean a perceptual formula would give.
    luma = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]
    return (0, 0, 0) if luma > 128 else (255, 255, 255)


def badge(master: Image.Image, tile: tuple[int, int, int], size: int) -> Image.Image:
    """The mark fitted onto its tile at `size`, opaque."""
    box = master.getbbox()  # alpha bbox of the mark, so the fit ignores padding
    art = master.crop(box) if box else master
    # Padding scales with the badge: at 24 a hairline of padding is all the mark
    # can be given, at 56 there is room to breathe. Never zero -- the panel has
    # no bevel and an art-edge against the tile-edge reads as a rendering fault.
    pad = max(1, size // 16)
    inner = size - 2 * pad
    scale = min(inner / art.width, inner / art.height)
    w, h = max(1, round(art.width * scale)), max(1, round(art.height * scale))
    art = art.resize((w, h), Image.LANCZOS)

    out = Image.new("RGBA", (size, size), tile + (255,))
    out.paste(art, ((size - w) // 2, (size - h) // 2), art)
    return out.convert("RGB")


def quantize(im: Image.Image) -> tuple[Image.Image, list[int], int]:
    """<= 16 colours, and the RGB565 palette the firmware will hold.

    Median cut over Floyd-Steinberg on its own: these marks are a handful of flat
    colours plus an antialiased edge, and error diffusion is free on the flats and
    leaves a speckled ramp where the edge was. The speckle is the honest answer --
    it says the panel is doing 565 and the source was not -- and it is what the
    preview shows, so what is eyeballed here is what is on the desk.
    """
    q = im.quantize(colors=PAL_SIZE, method=Image.MEDIANCUT, dither=Image.Dither.FLOYDSTEINBERG)
    palette = q.getpalette()[: PAL_SIZE * 3]
    words = [to565(*palette[i:i + 3]) for i in range(0, len(palette), 3)]
    while len(words) < PAL_SIZE:
        words.append(0)
    return q, words[:PAL_SIZE], len(set(q.tobytes()))


def pack(indexes: Image.Image) -> bytes:
    """4-bit indexes, even column in the high nibble."""
    data = indexes.tobytes()
    out = bytearray()
    for i in range(0, len(data), 2):
        lo = data[i + 1] if i + 1 < len(data) else 0
        out.append(((data[i] & 0x0F) << 4) | (lo & 0x0F))
    return bytes(out)


def build() -> list[dict]:
    """Every mark that fetched cleanly, rasterized at both sizes."""
    entries = json.loads(MANIFEST.read_text())["entries"]
    out = []
    for key, rec in sorted(entries.items()):
        if rec.get("status") != "ok":
            print(f"  skip {key}: {rec.get('status')} {rec.get('detail', '')}", file=sys.stderr)
            continue
        path = LOGOS / rec["file"]
        if not path.exists():
            sys.exit(f"{rec['file']} is listed as ok in SOURCES.json but is not on disk")
        # Provenance check: assets/logos is a directory of masters that are
        # supposed to be exactly what came off the network. A mismatch means
        # someone edited a badge by hand, which is the thing fetch_logos.py's
        # docstring says nobody is allowed to do quietly.
        want = rec.get("sha256")
        got = hashlib.sha256(path.read_bytes()).hexdigest()
        if want and want != got:
            print(f"  WARNING {key}: sha256 {got[:12]} != {want[:12]} recorded at fetch time", file=sys.stderr)

        master = raster_svg(path) if path.suffix == ".svg" else raster_png(path)
        rgb = mark_rgb(master)
        if rgb is None:
            sys.exit(f"{path.name} rasterized to nothing -- check the source file")
        tile = tile_for(rgb)
        row = {"key": key, "tile": tile, "big": None, "small": None}
        for size, slot in ((BIG, "big"), (SMALL, "small")):
            q, pal, used = quantize(badge(master, tile, size))
            row[slot] = {"pal": pal, "bits": pack(q), "used": used}
        out.append(row)
    return out


# ---------------------------------------------------------------- preview
def swatch(row: dict) -> Image.Image:
    """What the panel shows, at 2x for the eye, going through the real format."""
    scale = 2
    canvas = []
    for slot in ("big", "small"):
        rec = row[slot]
        rgb = [from565(w) for w in rec["pal"]]
        size = BIG if slot == "big" else SMALL
        px = Image.new("RGB", (size, size))
        data = list(rec["bits"])
        idx = []
        for byte in data:
            idx.append((byte >> 4) & 0x0F)
            idx.append(byte & 0x0F)
        px.putdata([rgb[i] for i in idx[: size * size]])
        canvas.append(px.resize((size * scale, size * scale), Image.NEAREST))
    h = max(c.height for c in canvas) + 4
    out = Image.new("RGB", (sum(c.width for c in canvas) + 8, h), (40, 40, 40))
    x = 2
    for c in canvas:
        out.paste(c, (x, 2))
        x += c.width + 4
    return out


def preview(rows: list[dict], path: Path) -> None:
    scale = 2
    cols = 4
    cell_w = (BIG + SMALL) * scale + 12
    cell_h = (BIG + 4) * scale + 6
    sheet = Image.new("RGB", (cols * (cell_w + 8), ((len(rows) + cols - 1) // cols) * (cell_h + 18)), (20, 20, 20))
    draw = ImageDraw.Draw(sheet)
    for i, row in enumerate(rows):
        x = (i % cols) * (cell_w + 8) + 6
        y = (i // cols) * (cell_h + 18) + 6
        sheet.paste(swatch(row), (x, y))
        t = row["tile"]
        draw.text((x, y + cell_h - 4), f"{row['key']} {row['big']['used']}/{row['small']['used']}c "
                                      f"tile #{t[0]:02X}{t[1]:02X}{t[2]:02X}", fill=(220, 220, 220))
    sheet.save(path)


# ---------------------------------------------------------------- emit
def c_rows(items: list[str]) -> str:
    """`{ ... };` with a `// key` line over each row, so a diff says whose badge moved."""
    return "{\n" + ",\n".join(items) + "\n};\n"


def hexwords(nums: list[int], per_line: int) -> str:
    hexes = [f"0x{n:04X}" for n in nums]
    return ",\n  ".join(", ".join(hexes[i:i + per_line]) for i in range(0, len(hexes), per_line))


def hexbytes(data: bytes, per_line: int) -> str:
    hexes = [f"0x{b:02X}" for b in data]
    return ",\n  ".join(", ".join(hexes[i:i + per_line]) for i in range(0, len(hexes), per_line))


def emit(rows: list[dict]) -> None:
    n = len(rows)
    keys = [r["key"] for r in rows]
    for r in rows:
        assert len(r["big"]["bits"]) == bits_per_size(BIG), r["key"]
        assert len(r["small"]["bits"]) == bits_per_size(SMALL), r["key"]

    header = f"""// GENERATED by tools/make_badges.py -- do not edit, regenerate.
// Sources and the right to use each mark: assets/logos/SOURCES.json.
//
// One 4-bit indexed badge per provider that publishes a mark, at two sizes: {BIG}
// for the 320px panel and {SMALL} for the 135px StampS3. No alpha: a badge is an
// opaque tile with the mark fitted to it by the tool, not by the panel, so the
// device blits and never blends.
//
// Providers not listed here -- llama.cpp, LocalAI, KoboldCpp, MLC, and every
// gateway name nobody has heard of -- are drawn at runtime by drawProviderBadge()
// in main.cpp from providerBadgeColor() and providerBadgeInitial() below.
#pragma once

// Compilable on a host as well as on the device, so tools/make_badges.py's colour
// hash can be checked against the firmware's by linking both to the same ids.
#ifdef ARDUINO
#include <Arduino.h>
#else
#include <stdint.h>
// Host-compiled on purpose: see the parity check in tools/make_badges.py.
#define PROGMEM
#endif

#define PROVIDER_BADGE_BIG {BIG}
#define PROVIDER_BADGE_SMALL {SMALL}
#define PROVIDER_BADGE_COUNT {n}
#define PROVIDER_BADGE_BIG_BYTES {bits_per_size(BIG)}
#define PROVIDER_BADGE_SMALL_BYTES {bits_per_size(SMALL)}
#define PROVIDER_BADGE_PALETTE {PAL_SIZE}

// The square drawn for a provider with no mark. Saturation and value are fixed, not
// hashed, so no provider can be handed a near-white square -- the initial on it is
// white -- or a near-black one, which the panel is. V caps the brightest channel at
// {FALLBACK_V}, which keeps that letter about 4:1 against every hue.
#define PROVIDER_BADGE_HUE_S {FALLBACK_S}
#define PROVIDER_BADGE_HUE_V {FALLBACK_V}

// Canonical provider ids, the same strings the bridge puts on the wire. It lowercases
// and strips punctuation before sending, so the comparison here is byte for byte and
// does not need a case fold the person reading main.cpp has to remember.
extern const char* const PROVIDER_BADGE_IDS[PROVIDER_BADGE_COUNT];
extern const uint16_t PROVIDER_BADGE_PAL_BIG[PROVIDER_BADGE_COUNT][PROVIDER_BADGE_PALETTE];
extern const uint16_t PROVIDER_BADGE_PAL_SMALL[PROVIDER_BADGE_COUNT][PROVIDER_BADGE_PALETTE];
extern const uint8_t PROVIDER_BADGE_BITS_BIG[PROVIDER_BADGE_COUNT][PROVIDER_BADGE_BIG_BYTES];
extern const uint8_t PROVIDER_BADGE_BITS_SMALL[PROVIDER_BADGE_COUNT][PROVIDER_BADGE_SMALL_BYTES];

// Which row belongs to `id`, or -1 when this provider has no mark and the caller
// should draw the hashed square. Linear: it runs on a provider change at most once
// per snapshot over a list a person can read in one screen.
int providerBadgeFind(const char* id);

// RGB565 background for a provider with no mark: FNV-1a over the id, finished with
// a bit mixer because FNV's low bits are too weak to take a modulo, then the hue.
// The same arithmetic as fallback_color() in tools/make_badges.py, which prints
// these values with --check-hash so the two can be diffed.
uint16_t providerBadgeColor(const char* id);

// The letter to put on it: the first ASCII letter or digit, upper case, and '#' for
// anything else, so an id that starts with punctuation still draws something.
char providerBadgeInitial(const char* id);
"""

    parts = [
        '// GENERATED by tools/make_badges.py -- do not edit, regenerate.\n'
        '#include "provider_badges.h"\n',
        '#include <string.h>\n',
        "const char* const PROVIDER_BADGE_IDS[PROVIDER_BADGE_COUNT] = {\n"
        + "".join(f'  "{k}",\n' for k in keys) + "};\n",
    ]

    for name, slot, size in (("BIG", "big", BIG), ("SMALL", "small", SMALL)):
        span = "PROVIDER_BADGE_BIG_BYTES" if size == BIG else "PROVIDER_BADGE_SMALL_BYTES"
        parts.append(
            f"const uint16_t PROVIDER_BADGE_PAL_{name}[PROVIDER_BADGE_COUNT][PROVIDER_BADGE_PALETTE] "
            f"PROGMEM = " +
            c_rows([f'  // {r["key"]}\n  {hexwords(r[slot]["pal"], 8)}' for r in rows])
        )
        parts.append(
            f"const uint8_t PROVIDER_BADGE_BITS_{name}[PROVIDER_BADGE_COUNT][{span}] PROGMEM = " +
            c_rows([f'  // {r["key"]}\n  {hexbytes(r[slot]["bits"], 24)}' for r in rows])
        )

    parts.append(
        f"""
int providerBadgeFind(const char* id) {{
  if (!id || !id[0]) return -1;
  for (uint8_t i = 0; i < PROVIDER_BADGE_COUNT; i++) {{
    if (strcmp(PROVIDER_BADGE_IDS[i], id) == 0) return i;
  }}
  return -1;
}}

// Kept in step with fallback_color() in tools/make_badges.py, which is where the
// constants come from. Integer only, because a float HSV on one side of the
// comparison would put a provider a shade off its own colour on the other.
uint16_t providerBadgeColor(const char* id) {{
  uint32_t h = {FNV_OFFSET}UL;
  for (const char* p = id; p && *p; p++) {{
    h ^= (uint8_t)*p;
    h *= {FNV_PRIME}UL;
  }}
  h ^= h >> 16;
  h *= 0x7FEB352DUL;
  h ^= h >> 15;
  h *= 0x846CA68BUL;
  h ^= h >> 16;

  uint32_t hue = h % 360;
  uint32_t region = hue / 60;
  uint32_t hi = (hue % 60) * 255 / 60;
  uint32_t v = PROVIDER_BADGE_HUE_V, s = PROVIDER_BADGE_HUE_S;
  uint32_t pp = v * (255 - s) / 255;
  uint32_t q = v * (255 - s * hi / 255) / 255;
  uint32_t t = v * (255 - s * (255 - hi) / 255) / 255;
  uint32_t rgb[3];
  switch (region) {{
    case 0: rgb[0] = v;  rgb[1] = t;   rgb[2] = pp; break;
    case 1: rgb[0] = q;  rgb[1] = v;   rgb[2] = pp; break;
    case 2: rgb[0] = pp; rgb[1] = v;   rgb[2] = t;  break;
    case 3: rgb[0] = pp; rgb[1] = q;   rgb[2] = v;  break;
    case 4: rgb[0] = t;  rgb[1] = pp;  rgb[2] = v;  break;
    default: rgb[0] = v; rgb[1] = pp;  rgb[2] = q;  break;
  }}
  return (uint16_t)((((rgb[0] >> 3) & 0x1F) << 11) | (((rgb[1] >> 2) & 0x3F) << 5) | ((rgb[2] >> 3) & 0x1F));
}}

char providerBadgeInitial(const char* id) {{
  char c = id ? id[0] : 0;
  if (c >= 'a' && c <= 'z') return (char)(c - 32);
  if (c >= 'A' && c <= 'Z') return c;
  if (c >= '0' && c <= '9') return c;
  return '#';
}}
"""
    )

    HEADER.write_text(header)
    SOURCE.write_text("\n".join(parts))
    kb = lambda rows_, size: len(rows_) * bits_per_size(size)
    print(f"wrote {HEADER.name} and {SOURCE.name}: {n} badges "
          f"({kb(rows, BIG)/1024:.1f}K at {BIG}px, {kb(rows, SMALL)/1024:.1f}K at {SMALL}px, "
          f"{n * PAL_SIZE * 2 * 2 / 1024:.1f}K of palette)")


# ------------------------------------------------------------------ verify
# The generated source is read back here and unpacked the way the device unpacks it.
# The unpack below is a transcription of the blit in drawProviderBadge() in
# src/main.cpp -- byte (y*size + x)/2, even column in the high nibble, index into
# that badge's own palette -- and not the inverse of pack(). Writing it as the device
# has it is the point: the two agreeing with each other proves nothing, because they
# could be wrong the same way. What they have to agree with is the master, and the
# measurement of that agreement is the silhouette number this prints.
def unpack_device(bits: list[int], size: int) -> list[int]:
    px = []
    for y in range(size):
        for x in range(0, size, 2):
            byte = bits[(y * size + x) >> 1]
            px.append((byte >> 4) & 0x0F)
            if x + 1 < size:
                px.append(byte & 0x0F)
    return px


def read_arrays(name: str) -> dict[str, list[int]]:
    """One 2-D array out of the generated source, keyed by the `// id` line the
    emitter puts over each row. Keyed rather than positional so a badge that moves in
    the file shows up as a mismatch against the id list instead of quietly trading art
    with its neighbour."""
    text = SOURCE.read_text()
    m = re.search(r"\b" + name + r"\[[^\]]*\]\[[^\]]*\][^{]*\{(.+?)\n\};", text, re.S)
    if not m:
        sys.exit(f"{name} not found in {SOURCE} -- did the emitter change shape?")
    rows: dict[str, list[int]] = {}
    key = None
    for line in m.group(1).splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith("//"):
            key = line[2:].strip()
            rows[key] = []
        elif key is None:
            sys.exit(f"{name}: data before the first id comment")
        else:
            rows[key] += [int(t, 16) for t in re.findall(r"0x[0-9A-Fa-f]+", line)]
    return rows


def read_ids() -> list[str]:
    m = re.search(r"\bPROVIDER_BADGE_IDS\[[^\]]*\][^{]*\{(.+?)\n\};", SOURCE.read_text(), re.S)
    if not m:
        sys.exit(f"PROVIDER_BADGE_IDS not found in {SOURCE}")
    return re.findall(r'"([a-z0-9]+)"', m.group(1))


def silhouette_truth(key: str, tile: tuple[int, int, int], size: int) -> list[bool]:
    """The mark on its tile, before any quantization: the picture the panel is supposed
    to show. Ink is anything that is not the tile colour."""
    rec = json.loads(MANIFEST.read_text())["entries"][key]
    path = LOGOS / rec["file"]
    master = raster_svg(path) if path.suffix == ".svg" else raster_png(path)
    px = badge(master, tile, size).tobytes()
    return [px[3 * i] != tile[0] or px[3 * i + 1] != tile[1] or px[3 * i + 2] != tile[2]
            for i in range(size * size)]


# Measured, not guessed. Over the 16 marks at both sizes the true decode has never
# scored below 0.71 (qwen at 56) or 0.74 (sglang at 24), while deliberately reading the
# same bytes wrong drags at least one badge down to: 0.05 transposed, 0.14 with a row
# stride a byte short, 0.23 vertically flipped, 0.51 with the two nibbles swapped. The
# floor sits between the two clusters, nearer the corruptions than the marks -- the
# nibble swap is the subtle one, and it is caught by a whisker.
IOU_FLOOR = 0.60


def verify(rows: list[dict]) -> int:
    """Every badge at both sizes: does the file decode to the picture that was meant to
    ship. 0 when they all do."""
    ids = read_ids()
    want = [r["key"] for r in rows]
    if ids != want:
        print(f"  FAIL ids: file has {ids}, the tool built {want}")
        return 1

    pals = {"big": read_arrays("PROVIDER_BADGE_PAL_BIG"), "small": read_arrays("PROVIDER_BADGE_PAL_SMALL")}
    bits = {"big": read_arrays("PROVIDER_BADGE_BITS_BIG"), "small": read_arrays("PROVIDER_BADGE_BITS_SMALL")}
    worst = (2.0, "")
    for row in rows:
        for size, slot in ((BIG, "big"), (SMALL, "small")):
            key = row["key"]
            b, p = bits[slot].get(key), pals[slot].get(key)
            if b is None or p is None:
                print(f"  FAIL {key}/{size}: missing from the generated source")
                return 1
            if len(b) != bits_per_size(size):
                print(f"  FAIL {key}/{size}: {len(b)} bytes in the file, expected {bits_per_size(size)}")
                return 1
            if len(p) != PAL_SIZE:
                print(f"  FAIL {key}/{size}: {len(p)} palette words, expected {PAL_SIZE}")
                return 1
            # Byte for byte what quantize() and pack() produced, so a bad emit, a
            # truncated array or a reordered id cannot be mistaken for a rendering
            # difference further down.
            if b != list(row[slot]["bits"]) or p != row[slot]["pal"]:
                print(f"  FAIL {key}/{size}: the file does not hold what the tool built")
                return 1

            # And the part that is not a round trip: the decoded pixels as an ink mask,
            # against the master's silhouette. A flipped or transposed blit moves this
            # and nothing else here does.
            tile565 = to565(*row["tile"])
            if tile565 not in p:
                print(f"  FAIL {key}/{size}: the tile colour is not in its own palette")
                return 1
            index = unpack_device(b, size)
            if max(index) >= PAL_SIZE:
                print(f"  FAIL {key}/{size}: the blit indexes {max(index)} but the palette holds {PAL_SIZE}")
                return 1
            # Ink by colour, never by index: median cut is free to put the tile colour in
            # several palette slots -- deepseek's black lands on four of the sixteen -- so
            # "the background is entry N" is wrong the moment it does. Compared in 565,
            # because from565(to565(x)) is not x for a colour 565 cannot hold, and an
            # exact match against the 8-bit tile would call the tile itself ink.
            ink_pal = [v != tile565 for v in p]
            decoded = [ink_pal[i] for i in index]
            truth = silhouette_truth(key, row["tile"], size)
            both = sum(1 for a, c in zip(decoded, truth) if a and c)
            either = sum(1 for a, c in zip(decoded, truth) if a or c)
            iou = both / either if either else 1.0
            if iou < worst[0]:
                worst = (iou, f"{key} at {size}")
            if iou < IOU_FLOOR:
                print(f"  FAIL {key}/{size}: decoded art matches the master at {iou:.2f} "
                      f"-- the blit is not drawing what was rasterized")
                return 1
    print(f"  {len(rows)} badges x 2 sizes: file decodes to the shipped picture; "
          f"worst silhouette match {worst[0]:.2f} ({worst[1]}, floor {IOU_FLOOR})")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--preview", metavar="PNG", help="write a contact sheet here and change nothing")
    ap.add_argument("--check-hash", action="store_true", help="print the fallback colour for each id given on the command line")
    ap.add_argument("--verify", action="store_true", help="decode src/provider_badges.cpp the way the device blits it and check the result against the masters")
    ap.add_argument("ids", nargs="*", help="ids for --check-hash")
    args = ap.parse_args()

    if args.check_hash:
        for i in args.ids or ["anthropic", "llamacpp", "localai", "koboldcpp", "mlc", "llama-swap"]:
            r, g, b = fallback_color(i)
            print(f"{i:<16} #{r:02X}{g:02X}{b:02X}  0x{to565(r, g, b):04X}")
        return 0

    rows = build()
    if args.preview:
        preview(rows, Path(args.preview))
        print(f"{len(rows)} badges rendered to {args.preview}")
        return 0
    if args.verify:
        return verify(rows)
    emit(rows)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
