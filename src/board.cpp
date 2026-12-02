#include "board.h"
#include <esp_heap_caps.h>

// ─────────────────────────────────────────────────────────────────────
// Implementation of the board abstraction declared in board.h.
// ─────────────────────────────────────────────────────────────────────

static const char* _canvasSrc = "none";
const char* boardCanvasSource() { return _canvasSrc; }

bool boardCreateCanvas(M5Canvas& canvas) {
  if (BOARD_CANVAS_PSRAM) {
    // 320*240*2 = 150KB. The Bluetooth stack eats most of the internal
    // DMA-capable heap, so ask for PSRAM first; M5GFX's SPI bus copies a
    // PSRAM-backed canvas through its own DMA buffer, so the blit still works.
    canvas.setPsram(true);
    if (canvas.createSprite(W, H)) { _canvasSrc = "psram"; return true; }
    canvas.setPsram(false);
  }
  if (canvas.createSprite(W, H)) { _canvasSrc = "internal"; return true; }
  return false;
}

void* boardAllocSound(size_t n) {
  if (BOARD_CANVAS_PSRAM) {
    void* p = heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (p) return p;
  }
  return heap_caps_malloc(n, MALLOC_CAP_8BIT);
}

void boardFreeSound(void* p) {
  if (p) heap_caps_free(p);
}

void boardStatusLed(uint8_t level) {
  if (!BOARD_HAS_STATUS_LED) return;
  // Every level is an I2C transaction to the PMIC, on the same internal bus as
  // the touch controller, and the breathing indicator asks for a new one every
  // time through loop(). Only send transitions.
  static int last = -1;
  if ((int)level == last) return;
  last = level;
  M5.Power.setLed(level);
}

// ──────────────────────────── power ────────────────────────────────────

int boardBatteryMilliVolts() {
  int mv = (int)M5.Power.getBatteryVoltage();
  return mv > 0 ? mv : 0;
}

int boardBatteryMilliAmps() {
  return (int)M5.Power.getBatteryCurrent();
}

int boardUsbMilliVolts() {
  // getVBUSVoltage() returns -1 when the PMIC has no such reading.
  int mv = (int)M5.Power.getVBUSVoltage();
  return mv > 0 ? mv : 0;
}

void boardLcdSleep(bool off) {
  if (off) { M5.Display.setBrightness(0); M5.Display.sleep(); }
  else     { M5.Display.wakeup(); }
}

int boardBatteryPercent() {
  if (BOARD_HAS_PMIC_GAUGE) {
    // AXP192 derives this from its own battery-voltage curve and AXP2101
    // (Core2 v1.1) has a real charge-computation engine; both are better
    // calibrated than our straight line. Negative means "no reading".
    int lvl = (int)M5.Power.getBatteryLevel();
    if (lvl >= 0) return lvl > 100 ? 100 : lvl;
  }
  int pct = (boardBatteryMilliVolts() - 3200) / 10;
  if (pct < 0) pct = 0;
  if (pct > 100) pct = 100;
  return pct;
}

bool boardOnUsb() {
  // VBUS voltage first — clean when it works. The StampS3 reads it via I2C
  // from the PM1 chip (reg 0x24/0x25), which occasionally glitches to 0; the
  // AXP192/AXP2101 on Core2 measure it directly.
  if (boardUsbMilliVolts() > 3500) return true;
  // M5Unified hardcodes getBatteryCurrent() to 0 on ESP32-S3, so the ground
  // truth there is the dedicated charging-status pin PM1_G0 exposed via
  // isCharging(). It falls to is_discharging once the cell is topped off, so
  // keep the VBUS check as the primary signal.
  return M5.Power.isCharging() == m5::Power_Class::is_charging;
}

ChargeState boardCharge() {
  ChargeState c;
  c.batt_mV  = boardBatteryMilliVolts();
  c.batt_mA  = boardBatteryMilliAmps();
  c.percent  = boardBatteryPercent();
  c.usb      = boardOnUsb();
  if (BOARD_HAS_PMIC_GAUGE) {
    // AXP192/AXP2101 give a real charge status; current sign is not something
    // the UI should have to trust across PMIC revisions.
    c.charging = M5.Power.isCharging() == m5::Power_Class::is_charging;
    c.full     = c.usb && !c.charging && c.batt_mV > 4100;
  } else {
    c.charging = c.batt_mA > 1;
    c.full     = c.batt_mV > 4100 && c.batt_mA < 10;
  }
  return c;
}

void boardSetBrightness(uint8_t legacy) {
  // Legacy callsites pass 8 (dim), 20..100 (five normal levels).
  uint8_t b = (legacy <= 10) ? 24 : ((uint16_t)legacy * 255U / 100U);
  M5.Display.setBrightness(b);
}

void boardPowerOff() {
  M5.Power.powerOff();
  // Boards without a PMIC come back here; PMIC boards never return.
  ESP.restart();
}

// ──────────────────────────── touch ────────────────────────────────────
#if defined (PIPPI_CORE2)
namespace {
struct TouchTrack {
  bool     active  = false;
  bool     button  = false;   // gesture started in the BtnA/B/C strip
  bool     held    = false;   // this gesture already fired its hold event
  int16_t  rawX    = 0;       // gesture origin, raw == panel pixels
  int16_t  rawY    = 0;
  uint32_t downMs  = 0;
};
TouchTrack _tt;
}

static const int      SWIPE_MIN_PX = 28;
static const uint32_t TAP_MAX_MS   = 450;

bool boardTouchPoll(TouchGesture& out) {
  const auto& d = M5.Touch.getDetail(0);

  if (d.wasPressed()) {
    auto raw        = M5.Touch.getTouchPointRaw(0);
    _tt.active      = true;
    _tt.button      = (raw.y >= BOARD_TOUCH_BTN_Y);
    _tt.rawX        = raw.x;
    _tt.rawY        = raw.y;
    _tt.downMs      = millis();
  }

  // M5Unified's hold threshold (500ms) opens the menu without committing an
  // action, matching the StampS3 long-press-BtnA gesture. Note wasHold() is
  // state == hold_begin and the state machine leaves the state there for as
  // long as the finger stays down (Touch_Class.inl), so it is a level, not an
  // edge: without the !_tt.held gate this would toggle the menu ~60 times a
  // second and chirp on every one of them.
  bool hold = d.wasHold() && _tt.active && !_tt.button && !_tt.held;
  if (hold) _tt.held = true;

  bool any = false;
  if (d.wasReleased()) {
    // A release with no tracked press means the press edge was missed (the
    // loop was busy drawing). The stored origin belongs to the previous
    // gesture, so reporting one now would invent a swipe direction.
    bool tracked = _tt.active;
    _tt.active = false;
    if (tracked) {
      auto raw = M5.Touch.getTouchPointRaw(0);
      out.x = _tt.rawX;
      out.y = _tt.rawY;
      // After the menu has been opened by holding, lifting the finger is not
      // an action as well, however far it drifted in the meantime.
      if (!_tt.button && !_tt.held) {
        int dx = raw.x - _tt.rawX;
        int dy = raw.y - _tt.rawY;
        if (dx < 0) dx = -dx;
        if (dy < 0) dy = -dy;
        if (dx >= SWIPE_MIN_PX || dy >= SWIPE_MIN_PX) {
          if (dx >= dy) { if (raw.x < _tt.rawX) out.swipeLeft = true; else out.swipeRight = true; }
          else          { if (raw.y < _tt.rawY) out.swipeUp   = true; else out.swipeDown = true; }
        } else if (millis() - _tt.downMs <= TAP_MAX_MS) {
          out.tap = true;
        }
      }
      out.released = true;
      any = true;
    }
    _tt.held = false;
  }
  if (hold) { out.holdStart = true; any = true; }
  return any;
}
#else
bool boardTouchPoll(TouchGesture&) { return false; }
#endif

// ────────────────────── touch hit-testing ──────────────────────────────
static const uint8_t HIT_MAX = 24;
static HotRect _hot[HIT_MAX];
static uint8_t _hotN = 0;

void hotReset() { _hotN = 0; }

void hotAdd(int x, int y, int w, int h, HitId id, uint8_t payload) {
  if (w <= 0 || h <= 0) return;
  if (_hotN >= HIT_MAX) {
    // A dropped rect is a dead tap zone with no symptom on screen; the frame
    // that needs more room is the one that has to be noticeable.
    Serial.printf("hotAdd: HIT_MAX (%u) exhausted, id %u dropped\n",
                  (unsigned)HIT_MAX, (unsigned)id);
    return;
  }
  HotRect& r = _hot[_hotN++];
  r.x0 = x; r.y0 = y; r.x1 = x + w - 1; r.y1 = y + h - 1;
  r.id = id; r.payload = payload;
}

// Walk backwards so the most recently drawn (topmost) rect wins.
HotRect hotHit(int x, int y) {
  for (int i = _hotN - 1; i >= 0; i--) {
    const HotRect& r = _hot[i];
    if (x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1) return r;
  }
  return HotRect{0, 0, 0, 0, HIT_NONE, 0};
}

// ────────────────────────── gauges ──────────────────────────
// The cell geometry is the only thing here that knows about boards: the wide
// panel packs cells tighter because it has the pixels to keep them legible.
int boardGauge(M5Canvas& c, int x, int y, int value, int max,
               uint16_t fill, uint16_t dim) {
  if (max <= 0) return x;
  if (value < 0) value = 0;
  if (value > max) value = max;
#if defined(PIPPI_CORE2)
  const int CW = 9, CH = 6, GAP = 2;
#else
  const int CW = 7, CH = 5, GAP = 3;
#endif
  for (int i = 0; i < max; i++) {
    const int cx = x + i * (CW + GAP);
    if (i < value) c.fillRoundRect(cx, y, CW, CH, 2, fill);
    else           c.drawRoundRect(cx, y, CW, CH, 2, dim);
  }
  return x + max * (CW + GAP);
}

// ────────────────────────── home layout ──────────────────────────
// Both marks hang from PET_TOP and the pair is centred by its ink, so the margin
// from the panel edge to the leftmost painted pixel of the pet comes out equal to
// the margin from the rightmost painted pixel of the mark to the other edge -- up
// to the one pixel integer division has to give somebody.
//
// The mark's ink is its tile: the rasterizer paints every pixel of it (tools/
// make_badges.py puts the mark on an opaque field so a black logo survives a black
// panel), so its ink width is BADGE_SIZE by construction. The pet's is whatever the
// pack declared.
//
// The narrow panel keeps the old arrangement. Its pet is 96 of its 135 pixels, so a
// 96 + 80 + 80 group cannot exist there, and the mark stays pinned to a corner where
// it cannot overlap a pet that sits lower than the badge.
static int inkWidth(const ArtBox& art) {
  return art.inkW > 0 ? art.inkW : art.canvasW;
}

int homePetX(const ArtBox& art) {
  if (!BOARD_HAS_TOUCH) return (W - art.canvasW) / 2;
  const int margin = (W - inkWidth(art) - BADGE_GUTTER - BADGE_SIZE) / 2;
  return margin - art.inkX;
}

int homeBadgeX(const ArtBox& art) {
  if (!BOARD_HAS_TOUCH) return W - BADGE_PAD - BADGE_SIZE;
  return homePetX(art) + art.inkX + inkWidth(art) + BADGE_GUTTER;
}
