#!/usr/bin/env python3
"""
Flash a prepped character pack via USB (uploadfs).
Faster than the BLE drop target when you're iterating on a character.

Usage:
  python3 tools/flash_character.py -e m5stack-core2 characters/bufo
  python3 tools/flash_character.py characters/bufo      # only if one env exists
"""
import argparse, json, re, shutil, subprocess, sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent
DATA    = PROJECT / "data" / "characters"
CAP     = 1_800_000


def envs() -> list[str]:
    """Every [env:*] in platformio.ini, in file order."""
    return re.findall(r"^\[env:([^\]]+)\]", (PROJECT / "platformio.ini").read_text(), re.M)


def pick_env(requested: str | None) -> str:
    """
    The environment whose board is actually on the cable. uploadfs writes a
    filesystem image for one target and no chip check stops it landing on the
    other one, so with several environments defined this refuses to guess --
    a wrong-partition flash is invisible until the pet misbehaves.
    """
    available = envs()
    if requested:
        if requested not in available:
            sys.exit(f"no [env:{requested}] -- this project has: {', '.join(available)}")
        return requested
    if len(available) == 1:
        return available[0]
    sys.exit(
        "platformio.ini defines several environments "
        f"({', '.join(available)}); pass -e with the board you plugged in"
    )


def flash(src: Path, env: str) -> None:
    if not (src / "manifest.json").exists():
        sys.exit(f"no manifest.json in {src} — run tools/prep_character.py first")
    name = json.loads((src / "manifest.json").read_text())["name"]

    # Walked, not iterdir: a pack's sounds/ subdirectory is part of what gets
    # flashed, and a cap that only counted the GIFs would wave a too-big pack
    # through to a mount failure on the device.
    total = sum(f.stat().st_size for f in src.rglob("*") if f.is_file())
    if total > CAP:
        sys.exit(f"{total:,} bytes — over the {CAP:,} LittleFS cap")

    # uploadfs flashes everything under data/; the firmware only reads one
    # character at a time, so a stale sibling just wastes partition space.
    if DATA.exists():
        shutil.rmtree(DATA)
    dst = DATA / name
    shutil.copytree(src, dst)
    print(f"staged {name}: {total:,} bytes -> {dst}")

    subprocess.run(["pio", "run", "-e", env, "-t", "uploadfs"], cwd=PROJECT, check=True)
    # GIF mode is the species default (0xFF in NVS), so a device that never had
    # characters installed switches over on its own after this flash -- no menu
    # trip needed. The character cycle in settings is only for going back to an
    # ASCII buddy; the row is called "character" now and the key behind it is
    # still "species".
    print("\nflashed. The pet shows GIFs from the next boot; settings -> character cycles back to an ASCII buddy.")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("-e", "--env", help="PlatformIO environment of the connected board")
    ap.add_argument("pack", help="folder containing manifest.json and the state GIFs")
    args = ap.parse_args()
    flash(Path(args.pack).resolve(), pick_env(args.env))
