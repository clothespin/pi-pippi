#!/usr/bin/env python3
"""Take a picture of the buddy's panel and save it as a PNG.

Asks the device to read its own LCD back over USB serial, then reassembles the
frame. Everything about this project's appearance used to be verified by somebody
standing at the desk, and one session wrote down a screenshot feature that had
never been built, so this file only exists after the readback was measured: an
8-pixel block placed at (40,30) came back at (40,30), a 320x16 strip costs 7.9ms,
a whole frame 118ms, PSRAM is a fine destination, and two reads of the same rows
differ in zero pixels. See src/capture.h.

The readback ships in the release build, so the frame you photograph is the frame
you shipped -- no special environment:

    pio run -e m5stack-core2 -t upload
    tools/shot.py --pattern --landmarks      # does the pipeline still tell the truth?
    tools/shot.py --out /tmp/shot.png        # the frame actually on the glass

No pyserial: a plain read on the device node plus stty is all the port needs, and
one more dependency for a debug tool is one too many.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

PREFIX = "[shot] "
ROWS_PREFIX = "[rows] "
CAPTURE_TRIES = 2     # extra reads after a truncated frame; see the retry in main()

# What drawTestPattern() in src/capture.cpp puts on the glass, and where. These are
# the check that the whole chain -- panel, read, run-length code, serial, decode,
# pixel order -- still agrees with itself. A picture can look plausible with every
# one of them wrong, which is the entire reason this list exists.
LANDMARKS = [
    (0, 0, "border top-left", 0xFFFF),
    (1, 1, "border top-left", 0xFFFF),
    (2, 2, "inside the border", 0x0000),
    (20, 20, "red block", 0xF800),
    (299, 20, "green block", 0x07E0),
    (20, 219, "blue block", 0x001F),
    (299, 219, "white block", 0xFFFF),
    (60, 120, "crosshair horizontal", 0xFFFF),
    (160, 60, "crosshair vertical", 0xFFFF),
    (100, 60, "background", 0x0000),
]


class ShotError(RuntimeError):
    pass


def decode(tokens: str, want: int) -> list[int]:
    """Un-run-length a token stream: F<6 hex count><4 hex value> | L<2 hex count><4 hex each>."""
    px: list[int] = []
    i = 0
    while i < len(tokens):
        kind = tokens[i]
        if kind == "F":
            n = int(tokens[i + 1:i + 7], 16)
            v = int(tokens[i + 7:i + 11], 16)
            i += 11
            px.extend([v] * n)
        elif kind == "L":
            n = int(tokens[i + 1:i + 3], 16)
            i += 3
            for _ in range(n):
                px.append(int(tokens[i:i + 4], 16))
                i += 4
        else:
            raise ShotError(f"stray character {kind!r} at {i}: {tokens[i:i+16]!r}")
        if len(px) > want:
            raise ShotError(f"stream holds {len(px)} pixels, the frame wanted {want}")
    if len(px) != want:
        raise ShotError(f"stream holds {len(px)} pixels, the frame wanted {want}")
    return px


def rgb565(v: int) -> tuple[int, int, int]:
    """565 -> 888 with the rounding that keeps black black and white white."""
    r = (v >> 11) & 0x1F
    g = (v >> 5) & 0x3F
    b = v & 0x1F
    return ((r * 255 + 15) // 31, (g * 255 + 15) // 63, (b * 255 + 15) // 31)


def lum565(v: int) -> int:
    """0..255. The Rec.601 weights sum to 256 and expect 8-bit inputs, so applying
    them to raw 5- and 6-bit channels caps the result at 49 and a thumbnail made
    that way is all background."""
    r, g, b = rgb565(v)
    return (r * 77 + g * 150 + b * 29) >> 8


def png_from_565(px: list[int], w: int, h: int):
    from PIL import Image

    img = Image.new("RGB", (w, h))
    img.putdata([rgb565(v) for v in px])
    return img


def selftest() -> int:
    ok = True

    def check(what, got, want):
        nonlocal ok
        if got != want:
            print(f"FAIL {what}: got {got!r} want {want!r}")
            ok = False

    check("fill", decode("F0000040FF0", 4), [0x0FF0] * 4)
    check("literal", decode("L021234ABCD", 2), [0x1234, 0xABCD])
    check("mixed", decode("F0000020000L02FFFF0000", 4), [0, 0, 0xFFFF, 0])
    for bad, count, why in [("F0000020000", 3, "a frame longer than the stream"),
                            ("F0000020000", 1, "a stream longer than the frame"),
                            ("Z00", 1, "a stray token")]:
        try:
            decode(bad, count)
            print(f"FAIL {why} raised nothing")
            ok = False
        except ShotError:
            pass
    check("black", rgb565(0x0000), (0, 0, 0))
    check("white", rgb565(0xFFFF), (255, 255, 255))
    check("red", rgb565(0xF800), (255, 0, 0))
    check("lum black", lum565(0x0000), 0)
    check("lum white", lum565(0xFFFF), 255)
    check("lum red", lum565(0xF800), 76)   # 0.299 * 255, the Rec.601 weight
    print("selftest:", "ok" if ok else "FAILED")
    return 0 if ok else 1


def open_port(port: str):
    """Open the console. Opening a USB serial port toggles the modem lines, and a
    board wired for auto-reset reboots -- which is how an early run captured a frame
    a second after the panel had been cleared and read it as a black screen. So:
    open, watch for the boot banner, and if the board reset, let it settle."""
    subprocess.run(["stty", "-F", port, "115200", "raw", "-echo"], check=False,
                   stderr=subprocess.DEVNULL)
    log = open(port, "rb+", buffering=0)      # rb+: the request shares the answer's line
    deadline, reset, buf = time.time() + 3.0, False, b""
    while time.time() < deadline:
        chunk = log.read(512)
        if not chunk:
            if reset:
                break
            continue
        buf += chunk
        if b"setup done" in buf:
            reset = True
            deadline = time.time() + 1.2      # boot done; let the first frame land
        buf = b""
    if reset:
        print("  (opening the port reset the board: the frame is ~1s after boot)",
              file=sys.stderr)
    return log


def capture(log, timeout: float, quiet: bool = False, pattern: bool = False,
            dev_rows: bool = False, snapshot: str | None = None):
    payload: list[str] = []
    fingerprints: list[tuple[int, int, int]] = []
    meta: dict = {}
    begin = end = False
    got = 0
    deadline = time.time() + timeout
    if snapshot:
        # The state you asked for has to be on the glass before the panel is read,
        # and the loop that draws runs ~17 Hz, so this is a pause rather than a wait
        # for an ack. A bridge attached over BLE will happily repaint over it on its
        # next dirty snapshot -- if the provider in the picture is not the one you
        # named, that is what happened, not this line being ignored.
        log.write((json.dumps(json.loads(snapshot)) + "\n").encode())
        log.flush()
        time.sleep(0.35)
    req = {"cmd": "shot"}
    if pattern:
        req["pattern"] = 1
    if dev_rows:
        req["rows"] = 1
    log.write((json.dumps(req) + "\n").encode())
    log.flush()
    buf = b""
    while time.time() < deadline and not (begin and end):
        chunk = log.read(4096)
        if not chunk:
            continue
        buf += chunk
        while b"\n" in buf:
            raw, buf = buf.split(b"\n", 1)
            line = raw.decode("ascii", "replace").strip()
            if line.startswith(ROWS_PREFIX):
                _, y, lit, total = line.split()
                fingerprints.append((int(y), int(lit), int(total, 16)))
                continue
            if not line.startswith(PREFIX):
                if not quiet and ("buddy" in line or "ble" in line):
                    print(f"  {line}", file=sys.stderr)
                continue
            body = line[len(PREFIX):]
            kind = body.split(" ", 1)[0]
            if kind == "begin":
                for part in body.split()[1:]:
                    k, _, v = part.partition("=")
                    meta[k] = int(v) if k != "sum" else v
                begin = True
            elif kind == "d":
                parts = body.split(" ", 1)
                tok = parts[1] if len(parts) > 1 else ""
                payload.append(tok)
                got += len(tok)
            elif kind == "end":
                for part in body.split()[1:]:
                    k, _, v = part.partition("=")
                    meta[k] = v
                end = True
            elif kind == "fail":
                raise ShotError(body)

    if not begin:
        raise ShotError("no [shot] begin: is the device flashed? "
                        "pio run -e m5stack-core2 -t upload")
    if not end:
        raise ShotError(f"frame ended early: {got} payload characters and no [shot] end")

    tokens = "".join(payload)
    want = int(meta["sum"], 16)
    total = 0
    for tok in tokens:
        total = (total + ord(tok)) & 0xFFFFFFFF
    if total != want:
        raise ShotError(f"payload sum is {total:08X}, the device said {want:08X}: a line was lost")

    meta["rows"] = fingerprints
    return meta["w"], meta["h"], decode(tokens, meta["w"] * meta["h"]), meta


def compare_rows(px: list[int], w: int, h: int, dev: list[tuple[int, int, int]],
                 show: int = 8) -> bool:
    """The device read these pixels and printed this summary; the decoder produced
    those pixels from the same frame. Wherever the two disagree, one of them is
    wrong about pixels nobody argues with."""
    if len(dev) != h:
        print(f"FAIL the device reported {len(dev)} rows, the frame is {h} tall")
        return False
    bad = 0
    for y, lit, total in dev:
        row = px[y * w:(y + 1) * w]
        my_lit = sum(1 for v in row if v)
        my_sum = sum(row) & 0xFFFFFFFF
        if my_lit != lit or my_sum != total:
            bad += 1
            if bad <= show:
                first = next((x for x in range(w) if row[x]), -1)
                print(f"  FAIL row {y:3d}: device says {lit:4d} lit sum {total:08X}, "
                      f"decoded {my_lit:4d} lit sum {my_sum:08X}"
                      + (f", decoded first lit pixel at x={first}" if first >= 0 else ""))
    print(f"rows: {'all ' + str(h) if not bad else str(h - bad)}/{h} agree with the panel")
    return bad == 0


def check_landmarks(px: list[int], w: int) -> bool:
    ok = True
    for x, y, what, want in LANDMARKS:
        got = px[y * w + x]
        ok = ok and got == want
        print(f"  {'ok  ' if got == want else 'FAIL'} ({x:3d},{y:3d}) {what:24s} got {got:04X} want {want:04X}")
    print("landmarks:", "all where the pattern puts them" if ok else "WRONG")
    return ok


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--port", default="/dev/ttyACM0")
    ap.add_argument("--out", default="/tmp/shot.png")
    ap.add_argument("--timeout", type=float, default=90.0)
    ap.add_argument("--ascii", action="store_true", help="also print a luminance thumbnail")
    ap.add_argument("--pattern", action="store_true",
                    help="capture a drawn test pattern instead of the live frame")
    ap.add_argument("--landmarks", action="store_true",
                    help="check the captured frame against where the pattern belongs "
                         "(implies --pattern)")
    ap.add_argument("--verify-rows", action="store_true",
                    help="have the device fingerprint the buffer it is streaming and compare "
                         "every row against the decoded frame: separates a bad read from a bad "
                         "encoder from a bad decoder")
    ap.add_argument("--selftest", action="store_true", help="check the decoder and the colour maths")
    ap.add_argument("--snapshot", metavar="JSON",
                    help="write this snapshot line to the device before reading the panel, so a "
                         "state can be photographed without an agent session driving it "
                         "(e.g. --snapshot '{\"provider\":\"anthropic\",\"total\":1}')")
    args = ap.parse_args(argv)

    if args.selftest:
        sys.exit(selftest())

    pattern = args.pattern or args.landmarks
    t0 = time.time()
    log = open_port(args.port)
    tries = 0
    try:
        while True:
            try:
                w, h, px, meta = capture(log, args.timeout, quiet=args.ascii, pattern=pattern,
                                         dev_rows=args.verify_rows, snapshot=args.snapshot)
                break
            except ShotError as e:
                # Measured: while a frame is streaming, another task prints on the same
                # line (`[char] idle_0.gif: 96x77 …` lands in the middle of a `[shot] d`
                # payload), which cuts characters out of the frame. The sum catches it
                # every time, so the honest response is to read the panel again rather
                # than to deliver a frame known to be wrong -- but say so, because a
                # run that always retries is a different problem than one that did once.
                tries += 1
                if tries > CAPTURE_TRIES:
                    raise
                print(f"frame {tries} was truncated ({e}); reading again", file=sys.stderr)
    finally:
        try:
            deadline = time.time() + 0.25
            while time.time() < deadline:
                log.read(4096)
        except Exception:
            pass
        log.close()

    png_from_565(px, w, h).save(args.out)
    bright = sum(1 for v in px if v)
    print(f"{w}x{h} -> {args.out}   read {meta.get('read_ms','?')}ms "
          f"total {meta.get('total_ms','?')}ms in {time.time()-t0:.1f}s   "
          f"{bright}/{len(px)} pixels lit")

    ok = True
    if args.verify_rows:
        ok = compare_rows(px, w, h, meta.get("rows", []))
    if args.landmarks:
        ok = check_landmarks(px, w)
    if args.ascii:
        cols = 100
        rows = max(1, int(h / (w / cols) / 2))
        ramp = " .:-=+*#"
        for ry in range(rows):
            out = ""
            for cx in range(cols):
                y0 = int(ry * h / rows)
                y1 = max(y0 + 1, int((ry + 1) * h / rows))
                x0 = int(cx * w / cols)
                x1 = max(x0 + 1, int((cx + 1) * w / cols))
                lum = sum(lum565(px[y * w + x]) for y in range(y0, y1) for x in range(x0, x1))
                out += ramp[min(7, lum // ((y1 - y0) * (x1 - x0)) // 32)]
            print(out)
    return 0 if ok else 1


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except ShotError as e:
        print(f"shot: {e}", file=sys.stderr)
        sys.exit(1)
