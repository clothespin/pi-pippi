#pragma once
#include <M5Unified.h>
#include <stdint.h>
#include "provider_badges.h"   // PROVIDER_BADGE_BIG/SMALL: the badge's two sizes

// ─────────────────────────────────────────────────────────────────────
// Board abstraction. Everything that differs between the M5Stack StampS3
// (the original target: 135x240 portrait, one button, no touch, PM1 power)
// and the M5Stack Core2 (320x240 landscape, three buttons + capacitive
// touch, AXP192/AXP2101 power) lives here or behind one of the
// BOARD_* flags below. Add a board by adding a block here; main.cpp is
// written against W/H, the BOARD_* flags and these wrappers.
// ─────────────────────────────────────────────────────────────────────

// The m5stack-core2 board manifest passes -DARDUINO_M5STACK_Core2, which is
// also what M5Unified/M5GFX key their own Core2 setup off, so the three can
// never disagree about which board is being built.
#if defined (ARDUINO_M5STACK_Core2)
  #define BUDDY_CORE2 1
#endif

#if defined (BUDDY_CORE2)
  // M5Stack Core2: ESP32-D0WDQ6, 320x240 ILI9342C/E (rotation 0 = landscape),
  // FT6336U touch on internal I2C, AXP192 (or AXP2101 on Core2 v1.1) PMIC,
  // BM8563 RTC, MPU9250 IMU, NS4168 speaker, three physical front buttons
  // (their own GPIOs). 8MB flash + 4MB PSRAM.
  static const int W = 320, H = 240;

  static const bool BOARD_HAS_TOUCH      = true;
  static const bool BOARD_HAS_BTN_C      = true;
  static const bool BOARD_PORTRAIT_PANEL = false;
  // The full 320x240 canvas is 150KB; internal DMA-capable RAM cannot spare
  // that next to the Bluetooth stack, so it lives in PSRAM (see board.cpp for
  // the fallback path).
  static const bool BOARD_CANVAS_PSRAM   = true;
  // The PMIC reports a charge level, so the voltage→% guess is only a fallback.
  static const bool BOARD_HAS_PMIC_GAUGE = true;
  // The green front LED is not on an ESP32 pin: it hangs off the AXP192's GPIO1
  // and is written over I2C (Power_Class::setLed, reg 0x9A). M5Unified also
  // covers the Core2 v1.1's AXP2101, which has on/off but no brightness.
  static const bool BOARD_HAS_STATUS_LED  = true;
  // Budget for the resident event sounds (see sounds.cpp). The whole set from
  // tools/prep_sounds.py is ~88KB and fits here because the samples live in the
  // same PSRAM the canvas does. Whether a board has a speaker at all is left to
  // the runtime -- playWav() says no and the event plays as a tone -- rather
  // than asserted here, because the amplifier a given revision carries is not
  // something a compile-time constant should claim.
  static const uint32_t BOARD_SOUND_CACHE = 256 * 1024;
  static const char BOARD_NAME[]         = "M5Stack Core2";
  static const char BOARD_MCU[]          = "ESP32";

  // Raw touch geometry of the Core2's FT6336U: the controller spans 320x280
  // while the visible panel is 320x240, so raw == panel pixels for every
  // on-screen point and raw y >= 240 is the bezel under the panel, over the
  // three front buttons. Hit-testing happens in raw space, and gestures that
  // start there are reported as nothing at all (see board.cpp), so a press on
  // the bezel can never activate UI.
  //
  // M5Unified can additionally alias touches in a bottom band into BtnA/B/C
  // (M5Unified.inl, tb_y = 240 - getTouchButtonHeight(), tb_k = 614) but that
  // is opt-in and stays at its default of 0. Keep it that way: with aliasing on
  // every tap near the bottom of the panel would fire a button as well.
  static const int  BOARD_TOUCH_BTN_Y    = 240;
#else
  // M5Stack StampS3: ESP32-S3, 135x240 ST7789V2 portrait, BtnA only, BMI270
  // IMU, PM1 power, RX8130 RTC, no touch.
  static const int W = 135, H = 240;

  static const bool BOARD_HAS_TOUCH      = false;
  static const bool BOARD_HAS_BTN_C      = false;
  static const bool BOARD_PORTRAIT_PANEL = true;
  static const bool BOARD_CANVAS_PSRAM   = false;
  static const bool BOARD_HAS_PMIC_GAUGE = false;
  // No brightness-led path: Power_Class::setLed has cases for the PaperS3 and
  // the C6 boards and none for this one, so the call would go nowhere.
  static const bool BOARD_HAS_STATUS_LED  = false;
  // No PSRAM, so this comes out of the internal heap the Bluetooth stack also
  // wants. Sized to the set tools/prep_sounds.py actually emits (87,876B as of
  // this writing) with a little room, since a cue that does not fit plays as a
  // tone and a refused allocation is a tone rather than a crash.
  static const uint32_t BOARD_SOUND_CACHE = 96 * 1024;
  static const char BOARD_NAME[]         = "M5Stack StampS3";
  static const char BOARD_MCU[]          = "ESP32-S3";

  static const int  BOARD_TOUCH_BTN_Y    = 0;   // unused
#endif

static const int CX = W / 2;

// Panels are centred; on the wide panel the 118px original would look like a
// postage stamp, so menus take a proportion of the width instead.
static const int PANEL_W = BOARD_HAS_TOUCH ? 208 : 118;

// Row pitch inside menu panels (6px glyphs + leading).
static const int MENU_ROW_H = BOARD_HAS_TOUCH ? 16 : 14;

// Transcript / wrapped-text width in 6px glyphs at text size 1, plus the row
// cell wrapInto() writes into. The +3 is slack for the continuation indent and
// the terminator; the two have to move together or wrapInto's row type stops
// matching the buffers callers pass it.
static const int TEXT_COLS = BOARD_HAS_TOUCH ? 49 : 21;
static const int TEXT_ROW_W = TEXT_COLS + 3;

// The band the pet is centered in on the home screen: the whole of the panel's
// upper part, and the number character.cpp centers the art in. It used to decide
// the transcript as well -- "take what is left below me" -- which is how the pane
// ended up twelve lines deep with a strip of bare panel between the art and its
// news. The pane now declares its own size, and HOME_H is only the pet's business.
static const int HOME_H = 140;
static const int HUD_LH = 8;   // transcript row pitch: 6px glyphs + leading
// Transcript lines on screen at once. Both panels are 240 tall and the pane hugs
// the bottom edge, so the pane is 14*8 + 4 = 116px and starts at y=124 -- 34px
// under the art on the wide panel, where the pet and its mark hang from y=10 and
// end at 87 and 90, and 16px under the art on the 135px panel, where the pet is
// centered in the band above and ends at 108. That clearance is the whole limit on
// this number: art taller than 108px would touch the pane's first line on the
// narrow panel, so a taller pack has to move the pane, not hope.
static const int TRANSCRIPT_ROWS = 14;
// The pane's own geometry, so anything that has to clear what the transcript drew
// (the approval dialog) can do it from one definition instead of a second magic
// number that drifts the way `HOME_H` nearly did.
static const int TRANSCRIPT_PAD = 4;
static const int TRANSCRIPT_H = TRANSCRIPT_ROWS * HUD_LH + TRANSCRIPT_PAD;
static const int TRANSCRIPT_TOP = H - TRANSCRIPT_H;
// Display rows the transcript is wrapped into -- not the lines stored, which is
// TamaState::TRANSCRIPT_MAX: one line becomes up to five rows on the 21-glyph
// panel. It only has to be comfortably more than the panel shows at a time, so
// scrolling back is worth a press; the rows past it are the oldest, which is the
// right thing to give up.
static const int HUD_ROWS = 32;

// Home screen: the pet and the provider's mark hang from one top edge and are
// centred as a pair, split by a gutter wide enough that neither reads as the
// other's decoration. The 135px panel cannot do that -- its pet is 96 of its 135
// pixels -- so there the pet keeps its old place in the middle of the band and the
// mark stays a small badge pinned to a corner, where it cannot overlap a pet that
// now sits ten pixels lower than it used to.
//
// 80 is the pet's shape rather than its size: the shipped pack is 96x77, and a mark
// that shares the pet's top edge and height reads as the same size even though its
// width differs by a fifth. It is also an even number, which the 4-bit packing in
// tools/make_badges.py depends on: a row is two pixels per byte, and an odd width
// puts every second row half a byte out of step with the stream.
static const int PET_TOP = 10;      // both marks start here on the wide panel
static const int PET_W = 96;        // the shipped pack's canvas, for a frame not loaded yet
static const int BADGE_GUTTER = 80;

static const int BADGE_SIZE = BOARD_HAS_TOUCH ? PROVIDER_BADGE_BIG : PROVIDER_BADGE_SMALL;
static const int BADGE_PAD  = 4;

// The art in a character pack is blitted whole -- these GIFs have no transparency,
// index 0 is a colour that happens to match the panel -- so what the eye calls the
// pet is the box inside the canvas that is not background. A pack declares that box
// in its manifest (`align`, measured by tools/prep_character.py); one that predates
// the field reports the canvas and is laid out exactly where it used to be.
struct ArtBox {
  int canvasW;   // the GIF's own width in panel pixels
  int inkX;      // leftmost non-background column
  int inkW;      // ... through rightmost, inclusive of both edges
};

// Where to blit the pet, and where to draw the mark, so that the ink of the pair is
// centred: canvas-centred art sits five pixels right of ink-centred art on the
// shipped pack, which is what "the left margin should equal the right margin, from
// the edge of the screen to the leftmost coloured pixel" found. Both are functions
// of one box because the gutter is ink-to-ink too -- the only gap the eye sees.
int homePetX(const ArtBox& art);
int homeBadgeX(const ArtBox& art);

static const int BADGE_Y = BOARD_HAS_TOUCH ? PET_TOP : BADGE_PAD;

// The activity lamps, in the gutter between the two marks: two blocks stacked the way
// a NIC's port lights sit, decode above prefill. Twenty pixels is a third of the
// gutter, so they cannot crowd either neighbour, and small enough to read as a lamp
// rather than a third icon competing for the glance the pet and its mark already have.
// Straddling the exact midline is what makes the gutter read as one space instead of
// two margins: the stack is the reason the gap is there.
//
// An even width centres exactly -- the midline of a 320 panel falls between columns
// 159 and 160, and a 20px block lands on it with ten columns either side.
static const int LAMP_SIZE = 20;
static const int LAMP_GAP  = 4;
static const int LAMP_X    = W / 2 - LAMP_SIZE / 2;
// Centred on the marks they sit between, which share a top edge and a height.
static const int LAMP_DECODE_Y  = BOARD_HAS_TOUCH ? PET_TOP + (BADGE_SIZE - (LAMP_SIZE * 2 + LAMP_GAP)) / 2 : BADGE_PAD;
static const int LAMP_PREFILL_Y = LAMP_DECODE_Y + LAMP_SIZE + LAMP_GAP;

// The narrow panel keeps the pet band-centred; see the block above for why the two
// boards cannot agree on one rule.
static const bool PET_AT_TOP = BOARD_HAS_TOUCH;

// ──────────────────────────── power ────────────────────────────────────
// Battery percentage from 0..100. On boards with a PMIC gauge that is the
// source; elsewhere the (vBat - 3.2V)/(4.2V - 3.2V) straight line the
// original firmware used.
int      boardBatteryPercent();
int      boardBatteryMilliVolts();
int      boardBatteryMilliAmps();
// VBUS in millivolts, or 0 when the PMIC cannot report it.
int      boardUsbMilliVolts();
// Presence of USB power. Each PMIC reports this differently and each has a
// signal that lies sometimes; see board.cpp.
bool     boardOnUsb();

// Charge picture for the UI, one source of truth for the clock face icon and
// the DEVICE info page. The heuristics differ per PMIC, see board.cpp.
struct ChargeState {
  bool usb;        // cable in
  bool charging;   // current actually going into the cell
  bool full;       // on cable, nothing going in, cell topped up
  int  percent;
  int  batt_mV;
  int  batt_mA;
};
ChargeState boardCharge();

// Blank the panel: brightness 0 plus the controller's own sleep command.
// Hardware check: if a Core2 ever wakes to a corrupted frame, drop the
// sleep()/wakeup() pair for that board — the backlight alone already blanks it.
void     boardLcdSleep(bool off);
// Brightness from the legacy 8 (dim) .. 100 scale the UI uses.
void     boardSetBrightness(uint8_t legacy);

// ─────────────────────── status LED ───────────────────────
// The session indicator: 0 off, 255 full. Boards without one ignore it.
void     boardStatusLed(uint8_t level);
// Ask the PMIC to cut power. Boards without a PMIC restart instead.
void     boardPowerOff();

// ──────────────────────────── canvas ───────────────────────────────────
// Create the full-screen off-screen canvas. Allocates in PSRAM when the
// board wants that and the allocation succeeds, otherwise falls back to
// internal DMA RAM. Returns false only when both fail.
bool     boardCreateCanvas(M5Canvas& canvas);
// "psram" / "internal" for the DEVICE info page.
const char* boardCanvasSource();

// A sound sample buffer. PSRAM first on boards that have it, for the same
// reason as the canvas: the Bluetooth stack owns most of the internal heap.
// M5Unified's speaker task memcpy()s from this pointer into its own DMA
// buffer, so the samples themselves need no DMA capability. nullptr if the
// allocation was refused, which the caller answers with a tone.
void*    boardAllocSound(size_t n);
void     boardFreeSound(void* p);

// ──────────────────────────── touch ────────────────────────────────────
// One logical touch gesture, polled once per loop(). No-op on boards
// without touch, so call sites stay unconditional.
struct TouchGesture {
  int  x = 0, y = 0;     // panel coordinates of the gesture origin
  bool tap       = false; // short, stationary press and release
  bool swipeLeft  = false;
  bool swipeRight = false;
  bool swipeUp    = false;
  bool swipeDown  = false;
  bool holdStart = false; // finger passed the hold threshold (menu open)
  bool released  = false; // any release this frame, tap or not
};

// Poll the touch panel. `out` is only written when something happened.
// Returns true when `out` describes an event.
bool     boardTouchPoll(TouchGesture& out);

// ────────────────────── touch hit-testing ──────────────────────────────
// Direct-touch UI without duplicating the layout maths: a draw function that
// paints something tappable registers the rect it painted, and the input
// layer resolves the last tap against those rects. Registration happens
// while drawing, so the rects can never drift from the pixels.
enum HitId : uint8_t {
  HIT_NONE = 0,
  HIT_MENU,     // payload = item index
  HIT_SETTING,  // payload = item index
  HIT_RESET,    // payload = item index
  HIT_APPROVE,
  HIT_DENY,
  HIT_ART,           // the buddy area: tap = "A", swipe = page
};

struct HotRect {
  int16_t x0, y0, x1, y1;
  HitId   id;
  uint8_t payload;
};

// Clear and re-register the rects each frame (call before drawing overlays).
void     hotReset();
void     hotAdd(int x, int y, int w, int h, HitId id, uint8_t payload = 0);
// Topmost rect containing (x,y), or HIT_NONE.
HotRect  hotHit(int x, int y);

// ────────────────────── gauges ──────────────────────────────────────
// One primitive for every "n of m" readout, so the stats page cannot grow
// three dialects of bar. `value` cells fill from the left of `max`; only the
// cell geometry is board-specific — on the wide panel the segments sit close
// enough to read as a single bar, while the StampS3's 135px needs a wider gap
// or they merge into a smudge at desk distance. Colour stays the caller's
// business (HOT/RED for a warning, the palette otherwise), so this remains a
// drawing helper with no opinion about thresholds. Returns the x just past the
// gauge so a caller can put a numeric readout after it without duplicating
// the geometry.
int boardGauge(M5Canvas& c, int x, int y, int value, int max,
               uint16_t fill, uint16_t dim);
