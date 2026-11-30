#!/usr/bin/env python3
"""
Fill a character pack's sounds/ folder from a mapping file.

The device asks for eight events by name (a permission request arrived, the user
refused it, ...) and resolves each to sounds/<name>.wav -- see src/sounds.h. This
tool is the other half: it re-encodes whatever recordings a character uses into
the one format the device will accept, and checks every file against the
library's own header rules before the pack is flashed.

It deliberately ships no mapping of its own. The names above are the firmware's
contract; which recording answers to each one is a character's business, and the
set of sounds anybody reaches for first is also somebody's trademark. So the pairings
live in a JSON file next to the character that uses them:

    {
      "src_dir": "/path/to/your/audio",
      "sounds": {
        "prompt":  "doorbell.wav",
        "approve": {"file": "ding.wav", "max_s": 1.2}
      }
    }

Only names from the eight below are honoured, and anything absent from the pack is
simply not themed: the firmware falls back to the tone that board used before
sounds existed, so a half-filled map is a normal thing to ship.

Usage:
  python3 tools/prep_sounds.py --map mymap.json characters/bufo
  python3 tools/prep_sounds.py --map mymap.json --src /other/audio --only prompt,timeout <pack>
  python3 tools/prep_sounds.py --map mymap.json --list

Why re-encoding is not optional:
  * M5Unified's playWav() refuses anything but audiofmt==1 (uncompressed PCM,
    8..16 bit, 1..2 channels). A great many stock system sounds are IMA ADPCM,
    which would then fail on the device and not until it is worn.
  * The same check rejects anything before "fmt " at byte 8, so a file that puts
    a metadata list first is out. Beyond that the tool insists `data` sits at byte
    36: playWav does walk sub-chunks looking for it, but the walk trusts each
    chunk's declared size, and one dishonest size wanders off the end of the
    header and returns false. Stripping metadata and then checking the result is
    the header the tool believes it wrote costs nothing and removes the question.
  * Source levels in any collection of found sounds span tens of dB, which on a
    small speaker means some events are inaudible and others are winces; they are
    loudness-normalised to a common level.
"""
import argparse
import json
import shutil
import subprocess
import sys
import wave
from pathlib import Path

# The eight events the firmware asks for, with what each one means on the device
# and a ceiling on length. Names and order must match enum Snd (src/sounds.h);
# the ceiling is a duration, not a size: an event sound that overruns the state
# change it announces stops being a cue and becomes noise. Trailing silence is
# trimmed first, so it only bites on genuinely long sources -- and a map may give
# one sound its own max_s when a source needs more or less.
EVENTS = {
    "prompt":  ("a permission request arrived",               2.2),
    "timeout": ("a request went away unanswered",             1.0),
    "approve": ("the user allowed it",                        1.5),
    "deny":    ("the user refused it",                        1.2),
    "move":    ("selection moved, page turned",               0.5),
    "apply":   ("an action was taken, a panel opened",        1.0),
    "arm":     ("destructive action awaiting confirmation",   1.2),
    "wipe":    ("destructive action executed",                1.5),
}

# Refused here, at pack time, because the device cannot argue with it later:
# sounds.cpp budgets a resident total per board (BOARD_SOUND_CACHE) and simply
# declines whatever no longer fits, falling back to a tone. Without these caps a
# single long sample could arrive, eat the budget, and leave every other event
# on tones with nothing in the pack to explain why.
MAX_FILE = 96_000
MAX_TOTAL = 220_000

TARGET_RATE = 11025   # every original is 11025 or 22050; 8-bit at 11025 halves
                      # the two 16-bit sources with no loss worth the speaker
LEVEL = "-16"         # LUFS, integrated; a found-sound set arrives all over the map


def _probe(src: Path) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries",
         "stream=codec_name,sample_rate,channels:format=duration",
         "-of", "json", str(src)],
        capture_output=True, text=True, check=True).stdout
    j = json.loads(out)
    st = j["streams"][0]
    return {"codec": st["codec_name"], "rate": int(st["sample_rate"]),
            "ch": int(st["channels"]), "dur": float(j["format"]["duration"])}


def _encode(src: Path, dst: Path, max_dur: float) -> tuple[int, float]:
    """Normalise, trim leading/trailing silence, cap, fade the cap, 8-bit mono."""
    dur = _probe(src)["dur"]
    trimmed = dur > max_dur
    end = max_dur if trimmed else dur
    # Head and tail silence only: silenceremove with stop_periods=-1 would also
    # collapse the gaps *inside* a sound (the register ka-ching, the roll of the
    # drum) and turn them into a stutter.
    af = ("silenceremove=start_periods=1:start_threshold=-45dB,"
          "areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse,"
          f"loudnorm=I={LEVEL}:TP=-1.5:LRA=11")
    if trimmed:
        # A hard cut on a decaying sound clicks; 40ms of fade is not audible
        # but keeps the waveform off a cliff.
        fade = max(0.0, min(max_dur - 0.04, end - 0.04))
        af += f",afade=t=out:st={fade:.3f}:d=0.04"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", str(src),
         "-af", af, "-t", f"{end:.3f}",
         "-ac", "1", "-ar", str(TARGET_RATE), "-sample_fmt", "u8",
         "-acodec", "pcm_u8", "-fflags", "+bitexact", "-map_metadata", "-1",
         str(dst)],
        check=True)
    return dst.stat().st_size, end


def _check_canonical(dst: Path) -> None:
    """M5Unified's own header rules, run here so the device is never the first
    thing to notice a file it will reject."""
    raw = dst.read_bytes()
    if raw[0:4] != b"RIFF" or raw[8:16] != b"WAVEfmt ":
        raise SystemExit(f"{dst.name}: not a canonical RIFF/WAVE header")
    audiofmt = int.from_bytes(raw[20:22], "little")
    bits = int.from_bytes(raw[34:36], "little")
    chans = int.from_bytes(raw[22:24], "little")
    if audiofmt != 1:
        raise SystemExit(f"{dst.name}: audiofmt {audiofmt}, playWav needs 1 (PCM)")
    if not 8 <= bits <= 16:
        raise SystemExit(f"{dst.name}: {bits}-bit, playWav supports 8..16")
    if not 1 <= chans <= 2:
        raise SystemExit(f"{dst.name}: {chans} channels")
    if raw[36:40] != b"data":
        raise SystemExit(
            f"{dst.name}: first sub-chunk at 36 is {raw[36:40]!r}, not b'data' — "
            "playWav walks sub-chunks from there and would misread the sample stream")
    if len(raw) > MAX_FILE:
        raise SystemExit(f"{dst.name}: {len(raw):,} bytes over the {MAX_FILE:,} per-file cap")


def load_map(path: Path, src_override: str | None) -> tuple[Path, dict[str, tuple[str, float, str]]]:
    """Read a character's event->recording file.

    Unknown event names are an error rather than a warning: a typo in a map is
    otherwise invisible, because the device simply never asks for a file that was
    never written and the event plays as a tone forever.
    """
    try:
        raw = json.loads(path.read_text())
    except FileNotFoundError:
        sys.exit(f"no map at {path}")
    except json.JSONDecodeError as e:
        sys.exit(f"{path}: {e}")
    src_dir = Path(src_override or raw.get("src_dir") or "")
    if not str(src_dir):
        sys.exit(f"{path}: no src_dir and no --src to use instead")
    sounds = raw.get("sounds") or {}
    out = {}
    for event, spec in sounds.items():
        if event not in EVENTS:
            sys.exit(f"{path}: '{event}' is not one of the eight the device asks for "
                     f"({', '.join(EVENTS)})")
        meaning, cap = EVENTS[event]
        if isinstance(spec, str):
            spec = {"file": spec}
        fname = spec.get("file")
        if not fname:
            sys.exit(f"{path}: '{event}' has no 'file'")
        out[event] = (fname, float(spec.get("max_s", cap)), meaning)
    return src_dir.resolve(), out


def prep(pack: Path, mapping: dict[str, tuple[str, float, str]],
         src_dir: Path, only: set[str] | None) -> None:
    if not (pack / "manifest.json").exists():
        sys.exit(f"no manifest.json in {pack} — is that a character pack?")
    out_dir = pack / "sounds"
    # Stale files would keep playing after being dropped from the map, because
    # the firmware resolves by name.
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir()

    rows, total = [], 0
    for name in EVENTS:                       # firmware order, not the map's
        if name not in mapping:
            continue
        if only and name not in only:
            continue
        fname, cap, meaning = mapping[name]
        src = src_dir / fname
        if not src.exists():
            print(f"  {name:<8} SKIP  no {fname} in {src_dir}", file=sys.stderr)
            continue
        info = _probe(src)
        dst = out_dir / f"{name}.wav"
        size, dur = _encode(src, dst, cap)
        _check_canonical(dst)
        total += size
        note = f"{info['codec']}"
        if info["codec"] != "pcm_u8" or info["rate"] != TARGET_RATE:
            note = f"{note}->{ 'pcm_u8' },{TARGET_RATE}"
        if dur < cap - 0.02 and info["dur"] > dur + 0.05:
            note += " trimmed"
        if dur <= cap + 0.02 and info["dur"] > cap + 0.02:
            note += f" capped {info['dur']:.2f}->{cap:.2f}s"
        rows.append((name, fname, size, dur, note, meaning))

    if total > MAX_TOTAL:
        shutil.rmtree(out_dir)
        sys.exit(f"sounds total {total:,} bytes, over the {MAX_TOTAL:,} cap — "
                 "drop one or shorten it")
    print(f"{len(rows)} sounds -> {out_dir}  ({total:,} bytes)")
    for name, fname, size, dur, note, meaning in rows:
        print(f"  {name:<8} {size:6,}B {dur:5.2f}s  {fname:<14} {note:<24} {meaning}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("pack", nargs="?", help="character pack to write sounds/ into")
    ap.add_argument("--map", required=False, dest="map_path",
                    help="character's event->recording JSON (see this help text)")
    ap.add_argument("--src", help="override the map's src_dir")
    ap.add_argument("--only", help="comma-separated subset of names to write")
    ap.add_argument("--list", action="store_true", help="show the map and exit")
    a = ap.parse_args()
    if not a.map_path:
        ap.error("--map is required: this tool ships no sound mapping of its own")
    src_dir, mapping = load_map(Path(a.map_path).resolve(), a.src)
    if a.list:
        for name in EVENTS:
            meaning, cap = EVENTS[name]
            got = mapping.get(name)
            print(f"{name:<8} <- {got[0] if got else '(not themed)':<18} "
                  f"<= {(got[1] if got else cap):.1f}s  {meaning}")
        print(f"src_dir: {src_dir}")
        return
    if not a.pack:
        ap.error("a pack directory is required (or --list)")
    if shutil.which("ffmpeg") is None:
        sys.exit("ffmpeg not found — it does the PCM conversion and normalisation")
    prep(Path(a.pack).resolve(), mapping, src_dir,
         set(a.only.split(",")) if a.only else None)


if __name__ == "__main__":
    main()
