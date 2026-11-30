#!/usr/bin/env python3
"""
Put the Office 97 sounds a character plays into its pack.

Each sound is chosen for one meaning (a permission request arrived, the user
refused it, ...), never for variety, and nothing here repeats on a timer. The
firmware looks the files up by these names, so a character rethemes the whole
device by dropping a different set in its sounds/ folder.

WAVs are re-encoded rather than copied, for three independent reasons:
  * M5Unified's playWav() refuses anything but audiofmt==1 (uncompressed PCM,
    8..16 bit, 1..2 channels). The original reminder.wav is IMA ADPCM, so the
    sound the theme is named after would silently fail to play.
  * The same check rejects a header whose first sub-chunk is not at byte 36, so
    metadata (ffmpeg's LIST/INFO block) has to be off.
  * Levels across the Office set span ~20 dB, which on a 1W speaker means some
    events are inaudible and others winces; they are loudness-normalised to a
    common level.

Usage:
  python3 tools/prep_sounds.py characters/clippy
  python3 tools/prep_sounds.py --src /mnt/iso/Sounds --only prompt,timeout characters/clippy
  python3 tools/prep_sounds.py --list
"""
import argparse
import json
import shutil
import subprocess
import sys
import wave
from pathlib import Path

# logical name -> (source file, what it means on the device, max seconds)
# The cap is a duration, not a size: an event sound that overruns the state
# change it announces stops being a cue and becomes noise. Trailing silence is
# trimmed first, so the cap only bites on genuinely long sources.
SOUNDS = {
    "prompt":  ("reminder.wav",  "a permission request arrived",            2.2),
    "timeout": ("Whoosh.wav",    "a request went away unanswered",          1.0),
    "approve": ("Chimes.wav",    "the user allowed it",                     1.5),
    "deny":    ("Glass.wav",     "the user refused it",                     1.2),
    "move":    ("Type.wav",      "selection moved, page turned",            0.5),
    "apply":   ("Camera.wav",    "an action was taken, a panel opened",     1.0),
    "arm":     ("CarBrake.wav",  "destructive action awaiting confirmation", 1.2),
    "wipe":    ("Explode.wav",   "destructive action executed",             1.5),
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
LEVEL = "-16"         # LUFS, integrated; Office set spans ~20 dB as shipped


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


def prep(pack: Path, src_dir: Path, only: set[str] | None) -> None:
    if not (pack / "manifest.json").exists():
        sys.exit(f"no manifest.json in {pack} — is that a character pack?")
    out_dir = pack / "sounds"
    # Stale files would keep playing after being dropped from the map, because
    # the firmware resolves by name.
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir()

    rows, total = [], 0
    for name, (fname, meaning, cap) in SOUNDS.items():
        if only and name not in only:
            continue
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
    ap.add_argument("--src", default="/mnt/iso/Sounds", help="where the Office 97 WAVs live")
    ap.add_argument("--only", help="comma-separated subset of names to write")
    ap.add_argument("--list", action="store_true", help="show the map and exit")
    a = ap.parse_args()
    if a.list:
        for k, (f, m, c) in SOUNDS.items():
            print(f"{k:<8} <- {f:<14} <= {c:.1f}s  {m}")
        return
    if not a.pack:
        ap.error("a pack directory is required (or --list)")
    if shutil.which("ffmpeg") is None:
        sys.exit("ffmpeg not found — it does the PCM conversion and normalisation")
    prep(Path(a.pack).resolve(), Path(a.src).resolve(),
         set(a.only.split(",")) if a.only else None)


if __name__ == "__main__":
    main()
