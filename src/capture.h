#pragma once

// Reading the panel back over USB. Built only when BUDDY_CAPTURE is defined --
// see the m5stack-core2-capture environment -- because it is a window into the
// glass, not a feature of the pet, and it freezes the frame while it streams.
//
// Why this exists: everything visual about this project has been verified by
// somebody looking at the desk, and one session recorded a screenshot feature
// it never built. Measured on a Core2, on real glass, on 2026-12-02:
//
//   readRect returns this panel's pixels, correct down to an 8-pixel block
//   placed at (40,30), and they come back byte-swapped against color565
//   (0xF81F reads as 0x1FF8); a 320x16 strip costs 7.9ms, so a whole 320x240
//   frame is about 118ms; and a destination in PSRAM works as well as one in
//   internal RAM, so the frame goes straight into a malloc'd buffer.
//
// Transport is ASCII because the same serial line carries the boot and loop
// logs and anything binary would have to fight them for the port. Runs of
// identical pixels dominate a UI frame -- the background alone is most of it --
// so it goes out run-length coded, which is why a home screen takes seconds
// instead of the twenty that 153,600 raw bytes would.

#ifdef BUDDY_CAPTURE

// Read the whole panel and stream it to USB serial, framed so a reader can
// pick it out of the log and notice if it lost a piece. Blocking: the caller
// owns the loop for the length of the transfer, which is the point -- a frame
// read while the pet animates is two frames.
//
// pattern=true puts a known test pattern on the glass first. Ask for it when the
// hardware or the panel changed and you need to know whether the capture is still
// telling the truth, before you use it to judge anything else.
// rows=true also prints a per-row fingerprint of the very buffer being streamed,
// which is how the capture was checked against itself; tools/shot.py --verify-rows
// asks for it and does the comparison.
void captureStream(bool pattern = false, bool rows = false);

#endif
