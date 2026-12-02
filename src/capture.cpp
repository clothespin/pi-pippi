// Panel readback over USB serial. Compiled only with BUDDY_CAPTURE; see
// capture.h for what was measured to make this worth writing.
#include <Arduino.h>
#include <M5Unified.h>
#include <esp_heap_caps.h>
#include <string.h>
#include "capture.h"

#ifdef BUDDY_CAPTURE

// A 320x16 strip measured 7.9ms and a whole frame 118ms, so the read is not the
// slow part; the port is.
static const int    STRIP_ROWS    = 16;
static const size_t CHUNK_CHARS   = 200;   // payload characters per log line
static const int    MAX_LITERAL   = 255;   // two hex digits of count

// Payload characters so far, for the trailing sum, and the partial line.
static char    _line[CHUNK_CHARS + 1];
static size_t  _lineLen   = 0;
static uint32_t _lineCount = 0;
static uint32_t _sum       = 0;

// The UART TX buffer is smaller than a frame, so every byte goes through here
// with the port asked for room. Returns nothing; a host that stops reading
// stalls the capture rather than truncating it, which is the honest failure.
static void writeBlocked(const char* s, size_t n) {
  size_t off = 0;
  while (off < n) {
    size_t room = Serial.availableForWrite();
    if (!room) { delay(1); continue; }
    size_t take = room < (n - off) ? room : (n - off);
    size_t w = Serial.write((const uint8_t*)s + off, take);
    if (!w) { delay(1); continue; }
    off += w;
  }
}

// Prefix, payload, newline: three writes, no concatenation. Building them into a
// fixed buffer and writing snprintf's return value instead sends the stack after
// the prefix out of the UART, because snprintf reports how much it WOULD have
// written -- which is how a first attempt produced 10-kilobyte "lines" and a sum
// that could not match.
static void writeLine(const char* prefix, const char* s, size_t n) {
  writeBlocked(prefix, strlen(prefix));
  writeBlocked(s, n);
  writeBlocked("\n", 1);
}

static void line(const char* s, size_t n) {
  for (size_t i = 0; i < n; i++) _sum = (_sum + (uint8_t)s[i]) & 0xFFFFFFFF;
  size_t off = 0;
  while (off < n) {
    size_t take = CHUNK_CHARS - _lineLen;
    if (take > n - off) take = n - off;
    memcpy(_line + _lineLen, s + off, take);
    _lineLen += take;
    off += take;
    if (_lineLen == CHUNK_CHARS) {
      writeLine("[shot] d ", _line, _lineLen);
      _lineLen = 0;
      _lineCount++;
    }
  }
}

// Two fixed-width tokens over the pixels of the frame:
//   F<6 hex count><4 hex value>   the value repeated
//   L<2 hex count><4 hex per px>  literals, 1..255 of them
// Runs of one colour are what a screen is mostly made of -- the background alone
// is most of a home screen -- and everything stays printable because this line is
// shared with the boot log. Runs shorter than four stay literal: a token would
// cost more than the pixels it describes.
class Encoder {
 public:
  void px(uint16_t v) {
    if (_runLen && v == _runVal) { _runLen++; return; }
    closeRun();
    _runVal = v;
    _runLen = 1;
  }
  void finish() { closeRun(); flushLit(); }

 private:
  void closeRun() {
    if (!_runLen) return;
    if (_runLen >= 4) {
      // Literals accumulated before this run have to go out first. Emitting the
      // fill token straight away -- which is what this line used to do -- lets every
      // run in the frame jump ahead of the pixels in front of it: right pixel count,
      // right payload checksum, pixels in the wrong places. A whole screenful looked
      // plausible and only a row-by-row fingerprint against the panel caught it.
      flushLit();
      char b[14];
      snprintf(b, sizeof(b), "F%06X%04X", (unsigned)_runLen, _runVal);
      line(b, 11);
    } else {
      for (uint32_t i = 0; i < _runLen; i++) lit(_runVal);
    }
    _runLen = 0;
  }
  void lit(uint16_t v) {
    if (_lit == MAX_LITERAL) flushLit();
    _litv[_lit++] = v;
  }
  void flushLit() {
    if (!_lit) return;
    char b[3 + MAX_LITERAL * 4 + 1];
    size_t n = snprintf(b, sizeof(b), "L%02X", (unsigned)_lit);
    for (int i = 0; i < _lit; i++) n += snprintf(b + n, sizeof(b) - n, "%04X", _litv[i]);
    line(b, n);
    _lit = 0;
  }
  uint32_t _runLen = 0;
  uint16_t _runVal = 0;
  uint16_t _litv[MAX_LITERAL];
  uint16_t _lit = 0;
};

// Something has to be on the glass that is not left to chance, or a black picture
// cannot be told apart from a broken capture. Border, four corner blocks, a
// crosshair through the centre: enough landmarks to catch a stride error, a row
// offset, a byte swap, or a flip -- the four ways a readback can be wrong while
// still returning 76800 plausible pixels.
static void drawTestPattern() {
  const int w = M5.Lcd.width(), h = M5.Lcd.height();
  const uint16_t RED = 0xF800, GREEN = 0x07E0, BLUE = 0x001F, WHITE = 0xFFFF;
  M5.Lcd.fillScreen(0x0000);
  M5.Lcd.drawRect(0, 0, w - 1, h - 1, WHITE);
  M5.Lcd.drawRect(1, 1, w - 3, h - 3, WHITE);
  const int s = 40;
  M5.Lcd.fillRect(4, 4, s, s, RED);
  M5.Lcd.fillRect(w - 4 - s, 4, s, s, GREEN);
  M5.Lcd.fillRect(4, h - 4 - s, s, s, BLUE);
  M5.Lcd.fillRect(w - 4 - s, h - 4 - s, s, s, WHITE);
  M5.Lcd.drawFastHLine(0, h / 2, w, WHITE);
  M5.Lcd.drawFastVLine(w / 2, 0, h, WHITE);
  M5.Lcd.setTextColor(WHITE, 0x0000);
  M5.Lcd.setTextSize(2);
  M5.Lcd.setCursor(4, h / 2 - 14);
  M5.Lcd.println("SHOT");
  M5.Lcd.display();
  delay(60);                       // let the panel finish latching what it was sent
}

// Per-row fingerprints of the buffer that is about to be run-length coded: the same
// pixels, two views. A payload checksum only proves the bytes arrived -- it says
// nothing about whether they mean what the decoder thinks they mean, which is how a
// frame can arrive complete, checksummed, and wrong. With both views from one read,
// the first row where they disagree is the component that is lying.
static void printRows(const uint16_t* buf, int w, int h) {
  for (int y = 0; y < h; y++) {
    uint32_t lit = 0, sum = 0;
    const uint16_t* row = buf + (size_t)y * w;
    for (int x = 0; x < w; x++) { uint16_t v = __builtin_bswap16(row[x]); if (v) lit++; sum += v; }
    Serial.printf("[rows] %3d %5lu %08lX\n", y, (unsigned long)lit, (unsigned long)(sum & 0xFFFFFFFF));
  }
}

void captureStream(bool pattern, bool rows) {
  const int w = M5.Lcd.width(), h = M5.Lcd.height();
  const size_t pxcount = (size_t)w * h;
  if (pattern) {
    drawTestPattern();
    uint16_t corner = 0;               // the border is white; if this is 0000 the
    M5.Lcd.readRect(0, 0, 1, 1, &corner);   // pattern never reached the panel
    Serial.printf("[shot] pattern drawn, corner reads %04X\n", corner);
  }

  // PSRAM, which is where the canvas already lives and which reads back just as
  // well as internal RAM -- measured, after an earlier probe mistook the black
  // top row of the home screen for a failed read.
  uint16_t* buf = (uint16_t*)heap_caps_malloc(pxcount * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!buf) {
    Serial.println("[shot] fail no memory for a frame");
    return;
  }

  const uint32_t t0 = micros();
  for (int y = 0; y < h; y += STRIP_ROWS) {
    int rows = (y + STRIP_ROWS > h) ? (h - y) : STRIP_ROWS;
    M5.Lcd.readRect(0, y, w, rows, buf + (size_t)y * w);
  }
  const uint32_t readUs = micros() - t0;
  if (rows) printRows(buf, w, h);

  Serial.printf("[shot] begin w=%d h=%d read_ms=%lu\n", w, h, (unsigned long)(readUs / 1000));
  _lineLen = 0;
  _lineCount = 0;
  _sum = 0;
  Encoder enc;
  for (size_t i = 0; i < pxcount; i++) enc.px(__builtin_bswap16(buf[i]));
  enc.finish();
  if (_lineLen) {
    writeLine("[shot] d ", _line, _lineLen);
    _lineCount++;
    _lineLen = 0;
  }
  // The sum covers every payload character, so a dropped line cannot arrive as a
  // slightly wrong picture. The picture is the thing under test.
  Serial.printf("[shot] end lines=%lu sum=%08lX total_ms=%lu\n",
                (unsigned long)_lineCount, (unsigned long)_sum,
                (unsigned long)((micros() - t0) / 1000));

  free(buf);
}

#endif
