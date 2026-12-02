#!/usr/bin/env python3
"""
Prep a character pack: downscale GIFs to 96px with a CONSISTENT crop
across all states, so the character is the same size in every animation.
Writes to characters/<name>/ ready to drag onto the Hardware Buddy window.

Usage:
  python3 tools/prep_character.py <character-dir-or-zip>
  python3 tools/prep_character.py --align characters/<name>   # re-measure an existing pack
"""
import json, shutil, statistics, sys, tempfile, zipfile
from pathlib import Path
from PIL import Image, ImageChops, ImageSequence

TARGET_W = 96
REF_W    = 1000   # normalize to this before computing the cross-state bbox
PROJECT  = Path(__file__).resolve().parent.parent
OUT_ROOT = PROJECT / "characters"


def _load_normalized(src_path: Path) -> tuple[list[Image.Image], list[int]]:
    """All frames at REF_W width, RGBA, with durations."""
    im = Image.open(src_path)
    frames, durations = [], []
    for f in ImageSequence.Iterator(im):
        durations.append(f.info.get("duration", 100))
        rgba = f.convert("RGBA").copy()
        scale = REF_W / rgba.width
        frames.append(rgba.resize((REF_W, round(rgba.height * scale)), Image.LANCZOS))
    return frames, durations


def _union(a, b):
    if a is None: return b
    if b is None: return a
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


def _save_state(frames, durations, dst: Path, bbox, bg_rgb):
    out = []
    for f in frames:
        cropped = f.crop(bbox)
        w, h = cropped.size
        new_h = max(1, round(h * TARGET_W / w))
        resized = cropped.resize((TARGET_W, new_h), Image.LANCZOS)
        flat = Image.new("RGB", resized.size, bg_rgb)
        flat.paste(resized, mask=resized.split()[-1])
        out.append(flat.convert("P", palette=Image.ADAPTIVE, colors=64))
    out[0].save(
        dst, save_all=True, append_images=out[1:],
        duration=durations, loop=0, optimize=False, disposal=1,
    )
    return dst.stat().st_size


INK_FLOOR = 16   # 6% of full scale: see the plateau note in measure_align


def measure_align(pack: Path, bg_rgb=(0, 0, 0)) -> dict | None:
    """The box the art actually occupies inside a frame, across the whole pack.

    The firmware blits these GIFs with no transparency -- the pack is flattened
    onto its background -- so a frame's ink is every pixel that is not the
    background, which is exactly what the panel ends up showing. The home screen
    centres the pet and the provider's mark as a pair, and the gutter between them
    has to be measured from ink to ink: measured from the 96px canvas instead, the
    shipped pack's ~5px of dead border put the group five pixels right of centre
    and it read as a mistake even though every number was honoured.

    Median, not union. The union is the canvas -- some `celebrate` frame touches
    both edges -- and a layout built on it is centred for a frame the pet is almost
    never on. The artwork does move by several pixels per frame; this anchors the
    typical frame, which is all a static layout can do.

    A pixel counts as ink when it is `INK_FLOOR` away from the background. Measured
    on the two shipped packs, the median box is identical anywhere from 8 to 48 -- a
    plateau six times wider than the answer -- and clippy's art is 8..88 across all
    of it. Below 8 the box jumps to 1..94, because the resize leaves a one-pixel
    fringe of half-background pixels around the art and `getbbox` counts a single
    faint pixel as an edge. Asking "is there a picture here" rather than "is there a
    pixel here" is the whole measurement.
    """
    lefts, rights = [], []
    for gif in sorted(pack.glob("*.gif")):
        im = Image.open(gif)
        for f in ImageSequence.Iterator(im):
            rgb = f.convert("RGB")
            mask = ImageChops.difference(rgb, Image.new("RGB", rgb.size, bg_rgb)).convert("L")
            box = mask.point(lambda v: 255 if v > INK_FLOOR else 0).getbbox()
            if box:
                lefts.append(box[0])
                rights.append(box[2] - 1)
    if not lefts:
        return None
    x, right = int(statistics.median(lefts)), int(statistics.median(rights))
    print(f"  align: ink x {x}..{right} of {Image.open(gif).size[0]}px canvas "
          f"(median of {len(lefts)} frames)")
    return {"x": x, "w": right - x + 1}


def install(src: Path) -> None:
    if src.suffix == ".zip":
        tmp = Path(tempfile.mkdtemp())
        with zipfile.ZipFile(src) as z:
            z.extractall(tmp)
        found = list(tmp.rglob("manifest.json"))
        if not found:
            sys.exit("no manifest.json in zip")
        src = found[0].parent

    manifest = json.loads((src / "manifest.json").read_text())
    name = manifest["name"]
    bg_hex = manifest.get("colors", {}).get("bg", "#000000").lstrip("#")
    bg_rgb = tuple(int(bg_hex[i:i+2], 16) for i in (0, 2, 4))

    # Pass 1: load every state (single or list), normalize, compute one bbox across all
    loaded = []   # (out_name, state_key, frames, durations, src_bytes)
    global_bbox = None
    for state, cfg in manifest["states"].items():
        entries = cfg if isinstance(cfg, list) else [cfg]
        for i, entry in enumerate(entries):
            gif_src = src / entry
            if not gif_src.exists():
                print(f"  skip {state}[{i}]: {entry} not found")
                continue
            frames, durations = _load_normalized(gif_src)
            out_name = f"{state}_{i}.gif" if len(entries) > 1 else f"{state}.gif"
            loaded.append((out_name, state, frames, durations, gif_src.stat().st_size))
            for f in frames:
                global_bbox = _union(global_bbox, f.getbbox())

    cw, ch = global_bbox[2] - global_bbox[0], global_bbox[3] - global_bbox[1]
    out_h = round(ch * TARGET_W / cw)
    print(f"  global crop: {global_bbox} from {REF_W}-wide reference -> {TARGET_W}x{out_h} on device\n")

    # Pass 2: write
    out = OUT_ROOT / name
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)

    device_states, total = {}, 0
    for out_name, state, frames, durations, src_bytes in loaded:
        dst = out / out_name
        after = _save_state(frames, durations, dst, global_bbox, bg_rgb)
        total += after
        device_states.setdefault(state, []).append(out_name)
        print(f"  {out_name:14s} {src_bytes:>10,}b -> {after:>7,}b  ({len(frames)} frames)")
    # Collapse single-entry lists back to strings for the common case
    device_states = {k: (v[0] if len(v) == 1 else v) for k, v in device_states.items()}

    align = measure_align(out)
    (out / "manifest.json").write_text(json.dumps({
        "name": name,
        "colors": manifest.get("colors", {}),
        "states": device_states,
        **({"align": align} if align else {}),
    }, indent=2))

    cap_kb = 1800
    print(f"\nwrote {name}: {total:,} bytes -> {out}")
    if total > cap_kb * 1024:
        print(f"  warning: over {cap_kb}KB — desktop install will reject it")
        if not shutil.which("gifsicle"):
            hint = {
                "darwin": "brew install gifsicle",
                "win32":  "winget install LCDF.Gifsicle",
            }.get(sys.platform, "apt install gifsicle")
            print(f"  gifsicle not found: {hint}")
        gifs = " ".join(f'"{g}"' for g in out.glob("*.gif"))
        print(f"  shrink: gifsicle --batch --lossy=80 -O3 --colors 64 {gifs}")
    print("next: drag that folder onto the Hardware Buddy window")


def re_align(pack: Path) -> int:
    """Measure an already-prepped pack and write just the `align` key.

    Packs that were prepped before this field existed -- including the ones already
    installed on a device -- otherwise fall back to the canvas box and sit wherever
    the canvas says, which is the very thing the field exists to correct.
    """
    mpath = pack / "manifest.json"
    if not mpath.exists():
        sys.exit(f"no manifest.json in {pack}")
    bg = json.loads(mpath.read_text()).get("colors", {}).get("bg", "#000000").lstrip("#")
    if len(bg) != 6:
        sys.exit(f"manifest colors.bg is {bg!r}, not #rrggbb")
    align = measure_align(pack, tuple(int(bg[i:i + 2], 16) for i in (0, 2, 4)))
    if not align:
        sys.exit(f"no GIF frames in {pack}")
    manifest = json.loads(mpath.read_text())
    manifest["align"] = align
    mpath.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"{pack}: align {align} -- re-flash it, the number travels with the pack")
    return 0


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--align":
        sys.exit(re_align(Path(sys.argv[2]).resolve()))
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    install(Path(sys.argv[1]))
