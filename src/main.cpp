#include <M5Unified.h>
#include <LittleFS.h>
#include <stdarg.h>
#include "ble_bridge.h"
#include "board.h"   // W/H, BOARD_* flags, power/brightness/touch wrappers
#include "data.h"
#include "buddy.h"
#include "provider_badges.h"   // generated art: the provider's mark beside the pet
#include "version.h"          // the stamp on the boot line, bumped by scripts/release.sh

M5Canvas spr = M5Canvas(&M5.Lcd);

// Advertise as "Pi-XXXX" (last two BT MAC bytes) so multiple sticks
// in one room are distinguishable in the desktop picker. Name persists in
// btName for the BLUETOOTH info page.
static char btName[16] = "Pi";
static void startBt() {
  uint8_t mac[6] = {0};
  esp_read_mac(mac, ESP_MAC_BT);
  snprintf(btName, sizeof(btName), "Pi-%02X%02X", mac[4], mac[5]);
  bleInit(btName);
}

#include "character.h"
#include "sounds.h"   // event sounds: pack WAVs, tone fallback
#include "stats.h"
// W, H and CX come from board.h (135x240 portrait on the StampS3,
// 320x240 landscape on the Core2).
const int CY_BASE = 120;
// Colors used across multiple UI surfaces
const uint16_t HOT   = 0xFA20;   // red-orange: warnings, impatience, deny
const uint16_t PANEL = 0x2104;   // overlay panel background

enum PersonaState { P_SLEEP, P_IDLE, P_BUSY, P_ATTENTION, P_CELEBRATE, P_DIZZY, P_HEART };
const char* stateNames[] = { "sleep", "idle", "busy", "attention", "celebrate", "dizzy", "heart" };

TamaState    tama;
PersonaState baseState   = P_SLEEP;
PersonaState activeState = P_SLEEP;
uint32_t     oneShotUntil = 0;
uint32_t     lastShakeCheck = 0;
uint32_t     lastDizzyShake = 0;
unsigned long t = 0;

// Menu
bool    menuOpen    = false;
uint8_t menuSel     = 0;
uint8_t brightLevel = 4;           // 0..4 → ScreenBreath 20..100
bool    btnALong    = false;

enum DisplayMode { DISP_NORMAL, DISP_PET, DISP_INFO, DISP_COUNT };
uint8_t displayMode = DISP_NORMAL;
uint8_t infoPage = 0;
uint8_t petPage = 0;
const uint8_t PET_PAGES = 2;
uint8_t msgScroll = 0;
// How far back the pane will actually go, set by drawHUD() from the rows it had
// to work with. The button handler needs it to tell "one more row of history" from
// "pressing against the end of it", which is the difference between a scroll that
// wraps to the newest line and one that silently stops.
uint8_t hudMaxBack = 0;
uint16_t lastLineGen = 0;
char     lastPromptId[40] = "";
uint32_t lastInteractMs = 0;
bool     dimmed = false;
bool     screenOff = false;
bool     swallowBtnA = false;
bool     swallowBtnB = false;
bool     buddyMode = false;
bool     gifAvailable = false;
const uint8_t SPECIES_GIF = 0xFF;   // species NVS sentinel: use the installed GIF

// Cycle GIF (if installed) → ASCII species 0..N-1 → GIF. Persisted to the
// existing "species" NVS key; 0xFF means GIF mode.
static void nextPet() {
  uint8_t n = buddySpeciesCount();
  if (!buddyMode) {                          // GIF → species 0
    buddyMode = true;
    buddySetSpeciesIdx(0);
    speciesIdxSave(0);
  } else if (buddySpeciesIdx() + 1 >= n && gifAvailable) {  // last species → GIF
    buddyMode = false;
    speciesIdxSave(SPECIES_GIF);
  } else {                                   // species i → species i+1
    buddyNextSpecies();
  }
  characterInvalidate();
  if (buddyMode) buddyInvalidate();
}
uint32_t wakeTransitionUntil = 0;
const uint32_t SCREEN_OFF_MS = 30000;

bool     napping = false;
uint32_t napStartMs = 0;
uint32_t promptArrivedMs = 0;
const float    SHAKE_LINEAR_G = 0.85f;
const float    SHAKE_REVERSE_DOT = -0.25f;
const uint8_t  SHAKE_REVERSALS_REQUIRED = 2;
const uint32_t SHAKE_GESTURE_WINDOW_MS = 650;
const uint32_t SHAKE_HIT_GAP_MS = 250;
const uint32_t SHAKE_DIZZY_COOLDOWN_MS = 5000;

// Face-down = Z-axis dominant and negative. Debounced so a toss doesn't count.
// StickS3's IMU shares the M5Unified accel convention used by clockUpdateOrient
// (Z normal to display, +1g face up). The frame counter in loop() keeps a
// single noisy frame from triggering a nap.
static bool isFaceDown() {
  float ax, ay, az;
  if (!M5.Imu.getAccelData(&ax, &ay, &az)) return false;
  return az < -0.7f && fabsf(ax) < 0.5f && fabsf(ay) < 0.5f;
}

static void applyBrightness() { boardSetBrightness(20 + brightLevel * 20); }

static void wake() {
  lastInteractMs = millis();
  if (screenOff) {
    boardLcdSleep(false);
    applyBrightness();
    screenOff = false;
    wakeTransitionUntil = millis() + 12000;
  }
  if (dimmed) { applyBrightness(); dimmed = false; }
}
bool     responseSent = false;
// Which answer was sent, so the pane can say which. The buttons are gone by then
// and only the bridge's next snapshot clears the pane, so the one word that is
// still news to the thumb is what it just did.
bool     responseDeny = false;

// The two breathing rates of the status LED. The period itself is the message:
// n while the model reads its prompt, 2n while it writes the answer, so the two
// waits look different from across the desk. Half a cycle apart in the ratio the
// eye tells apart without a stopwatch; the slow one is also what an older bridge
// gets, since it reports no phase and never asked to be told apart.
const uint32_t BREATH_PREFILL_MS = 1200;
const uint32_t BREATH_DECODE_MS  = 2400;

// Slow fade in and out. Sinusoidal so the turn-around at each end is smooth
// rather than a stutter, and quantised to eight levels because every level is an
// I2C write to the PMIC. Floored above off, so it dims and swells instead of
// blinking. On a Core2 v1.1 the AXP2101 has no brightness control at all
// (M5Unified writes on/off), where this degrades to a pulse at the same rate --
// faster or slower, still never the solid light that means "you".
static uint8_t breathe(uint32_t nowMs, uint32_t periodMs) {
  static const uint8_t LEVELS[] = { 24, 48, 80, 116, 152, 192, 224, 255 };
  const float t = (float)(nowMs % periodMs) / (float)periodMs;
  const float s = 0.5f - 0.5f * cosf(t * 6.2831853f);
  return LEVELS[(int)(s * (sizeof(LEVELS) - 1))];
}

static void sendCmd(const char* json) {
  Serial.println(json);
  size_t n = strlen(json);
  bleWrite((const uint8_t*)json, n);
  bleWrite((const uint8_t*)"\n", 1);
}
const uint8_t INFO_PAGES = 6;
const uint8_t INFO_PG_BUTTONS = 1;
const uint8_t INFO_PG_CREDITS = 5;

void applyDisplayMode() {
  bool peek = displayMode != DISP_NORMAL;
  characterSetPeek(peek);
  buddySetPeek(peek);
  // Clear the whole sprite on mode switch. drawInfo/drawPet clear their
  // own regions when they run, but when you switch FROM info/pet TO normal,
  // those functions stop running and their stale pixels stay behind. Full
  // clear is cheap and guarantees no leftovers between modes.
  spr.fillSprite(0x0000);
  characterInvalidate();  // redraws character on next tick (text mode path)
}

const char* menuItems[] = { "settings", "turn off", "help", "about", "demo", "close" };
const uint8_t MENU_N = 6;

bool    settingsOpen = false;
uint8_t settingsSel  = 0;
// "character" cycles the installed GIF pack and the built-in drawn pets; the
// NVS key behind it is still "species" (0xFF = the GIF), so an installed GIF can
// be hidden by a stale index here even when [char] loaded it fine.
const char* settingsItems[] = { "brightness", "sound", "bluetooth", "wifi", "led", "transcript", "clock rot", "character", "reset", "back" };
const uint8_t SETTINGS_N = 10;

bool    resetOpen = false;
uint8_t resetSel  = 0;
const char* resetItems[] = { "delete char", "factory reset", "back" };
const uint8_t RESET_N = 3;
static uint32_t resetConfirmUntil = 0;
static uint8_t  resetConfirmIdx = 0xFF;

static void applySetting(uint8_t idx) {
  Settings& s = settings();
  switch (idx) {
    case 0:
      brightLevel = (brightLevel + 1) % 5;
      applyBrightness();
      return;
    case 1: s.sound = !s.sound; break;
    case 2:
      // BT toggle is a stored preference only — BLE stays live. Turning
      // BLE off cleanly would require tearing down the BLE stack which
      // the Arduino BLE library doesn't do reliably. If we need a
      // hard-off someday, stop advertising via BLEDevice::getAdvertising().
      s.bt = !s.bt;
      break;
    case 3: s.wifi = !s.wifi; break;   // stored only — no WiFi stack linked
    case 4: s.led = !s.led; break;
    case 5: s.hud = !s.hud; break;
    // Wide panels have no rotation choice to make, so that row only cycles
    // the two states they have.
    case 6: s.clockRot = (s.clockRot + 1) % (BOARD_PORTRAIT_PANEL ? 3 : 2); break;
    case 7: nextPet(); return;
    case 8: resetOpen = true; resetSel = 0; resetConfirmIdx = 0xFF; return;
    case 9: settingsOpen = false; characterInvalidate(); return;
  }
  settingsSave();
}

// Tap-twice confirm: first tap arms (label flips to "really?"), second
// within 3s executes. Scrolling away clears the arm.
static void applyReset(uint8_t idx) {
  uint32_t now = millis();
  bool armed = (resetConfirmIdx == idx) && (int32_t)(now - resetConfirmUntil) < 0;

  if (idx == 2) { resetOpen = false; return; }

  if (!armed) {
    resetConfirmIdx = idx;
    resetConfirmUntil = now + 3000;
    playSound(Snd::Arm);
    return;
  }

  playSound(Snd::Wipe);
  if (idx == 0) {
    // delete char: wipe /characters/, reboot into ASCII mode
    File d = LittleFS.open("/characters");
    if (d && d.isDirectory()) {
      File e;
      while ((e = d.openNextFile())) {
        char path[80];
        snprintf(path, sizeof(path), "/characters/%s", e.name());
        if (e.isDirectory()) {
          File f;
          while ((f = e.openNextFile())) {
            char fp[128];
            snprintf(fp, sizeof(fp), "%s/%s", path, f.name());
            f.close();
            LittleFS.remove(fp);
          }
          e.close();
          LittleFS.rmdir(path);
        } else {
          e.close();
          LittleFS.remove(path);
        }
      }
      d.close();
    }
  } else {
    // factory reset: NVS namespace wipe + filesystem format + BLE bonds.
    // Clears stats, owner, petname, species, settings, GIF characters,
    // and any stored LTKs so the next desktop has to re-pair.
    _prefs.begin("buddy", false);
    _prefs.clear();
    _prefs.end();
    LittleFS.format();
    bleClearBonds();
  }
  delay(300);
  ESP.restart();
}

// Footer hint row inside a menu panel: "<downLbl> ↓  <rightLbl> →" with
// pixel triangles. Panels add MENU_HINT_H to height and call this at bottom.
const int MENU_HINT_H = 14;
static void drawMenuHints(const Palette& p, int mx, int mw, int hy,
                          const char* downLbl = "A", const char* rightLbl = "B") {
  spr.drawFastHLine(mx + 6, hy - 4, mw - 12, p.textDim);
  spr.setTextColor(p.textDim, PANEL);
  // 6px/glyph at size 1; triangle goes 4px after the label ends
  int x = mx + 8;
  spr.setCursor(x, hy); spr.print(downLbl);
  x += strlen(downLbl) * 6 + 4;
  spr.fillTriangle(x, hy + 1, x + 6, hy + 1, x + 3, hy + 6, p.textDim);
  x = mx + mw / 2 + 4;
  spr.setCursor(x, hy); spr.print(rightLbl);
  x += strlen(rightLbl) * 6 + 4;
  spr.fillTriangle(x, hy, x, hy + 6, x + 5, hy + 3, p.textDim);
  if (BOARD_HAS_TOUCH) {
    // Third hint slot on the right of the rule: taps work everywhere a row
    // is drawn, so say it once per panel instead of in the help page.
    spr.setCursor(mx + mw - 6 - 4 * 6, hy);
    spr.print("tap");
  }
}

// Row geometry shared by the three panels: the label baseline and the touch
// target for the row. Registering the target while drawing is what keeps the
// hit area from drifting away from the pixels.
static int panelRowY(int my, int i) { return my + 8 + i * MENU_ROW_H; }
static void panelRowHot(int mx, int my, int mw, int i, HitId hit) {
  hotAdd(mx + 4, panelRowY(my, i) - 2, mw - 8, MENU_ROW_H, hit, (uint8_t)i);
}

static void drawSettings() {
  const Palette& p = characterPalette();
  int mw = PANEL_W, mh = 16 + SETTINGS_N * MENU_ROW_H + MENU_HINT_H;
  int mx = (W - mw) / 2, my = (H - mh) / 2;
  spr.fillRoundRect(mx, my, mw, mh, 4, PANEL);
  spr.drawRoundRect(mx, my, mw, mh, 4, p.textDim);
  spr.setTextSize(1);
  Settings& s = settings();
  bool vals[] = { s.sound, s.bt, s.wifi, s.led, s.hud };
  for (int i = 0; i < SETTINGS_N; i++) {
    bool sel = (i == settingsSel);
    panelRowHot(mx, my, mw, i, HIT_SETTING);
    spr.setTextColor(sel ? p.text : p.textDim, PANEL);
    spr.setCursor(mx + 6, panelRowY(my, i));
    spr.print(sel ? "> " : "  ");
    spr.print(settingsItems[i]);
    spr.setCursor(mx + mw - 36, panelRowY(my, i));
    spr.setTextColor(p.textDim, PANEL);
    if (i == 0) {
      spr.printf("%u/4", brightLevel);
    } else if (i >= 1 && i <= 5) {
      spr.setTextColor(vals[i-1] ? GREEN : p.textDim, PANEL);
      spr.print(vals[i-1] ? " on" : "off");
    } else if (i == 6) {
      // StampS3: the clock flips to landscape when the stick is laid on its
      // side. The Core2 is already wide, so its slot is a plain on/off for
      // the charging clock face (a stale NVS value of 2 lands back on auto).
      static const char* const RN[]  = { "auto", "port", "land" };
      static const char* const WIDE[] = { "auto", "off" };
      spr.print(BOARD_PORTRAIT_PANEL ? RN[s.clockRot]
                                     : WIDE[s.clockRot > 1 ? 0 : s.clockRot]);
    } else if (i == 7) {
      uint8_t total = buddySpeciesCount() + (gifAvailable ? 1 : 0);
      uint8_t pos   = buddyMode ? buddySpeciesIdx() + 1 : total;
      spr.printf("%u/%u", pos, total);
    }
  }
  drawMenuHints(p, mx, mw, my + mh - 12, "Next", "Change");
}

static void drawReset() {
  const Palette& p = characterPalette();
  int mw = PANEL_W, mh = 16 + RESET_N * MENU_ROW_H + MENU_HINT_H;
  int mx = (W - mw) / 2, my = (H - mh) / 2;
  spr.fillRoundRect(mx, my, mw, mh, 4, PANEL);
  spr.drawRoundRect(mx, my, mw, mh, 4, HOT);
  spr.setTextSize(1);
  for (int i = 0; i < RESET_N; i++) {
    bool sel = (i == resetSel);
    panelRowHot(mx, my, mw, i, HIT_RESET);
    spr.setTextColor(sel ? p.text : p.textDim, PANEL);
    spr.setCursor(mx + 6, panelRowY(my, i));
    spr.print(sel ? "> " : "  ");
    bool armed = (i == resetConfirmIdx) &&
                 (int32_t)(millis() - resetConfirmUntil) < 0;
    if (armed) spr.setTextColor(HOT, PANEL);
    spr.print(armed ? "really?" : resetItems[i]);
  }
  drawMenuHints(p, mx, mw, my + mh - 12);
}

void menuConfirm() {
  switch (menuSel) {
    case 0: settingsOpen = true; menuOpen = false; settingsSel = 0; break;
    case 1: boardPowerOff(); break;
    case 2:
    case 3:
      menuOpen = false;
      displayMode = DISP_INFO;
      infoPage = (menuSel == 2) ? INFO_PG_BUTTONS : INFO_PG_CREDITS;
      applyDisplayMode();
      characterInvalidate();
      break;
    case 4: dataSetDemo(!dataDemo()); break;
    case 5: menuOpen = false; characterInvalidate(); break;
  }
}

void drawMenu() {
  const Palette& p = characterPalette();
  int mw = PANEL_W, mh = 16 + MENU_N * MENU_ROW_H + MENU_HINT_H;
  int mx = (W - mw) / 2, my = (H - mh) / 2;
  spr.fillRoundRect(mx, my, mw, mh, 4, PANEL);
  spr.drawRoundRect(mx, my, mw, mh, 4, p.textDim);
  spr.setTextSize(1);
  for (int i = 0; i < MENU_N; i++) {
    bool sel = (i == menuSel);
    panelRowHot(mx, my, mw, i, HIT_MENU);
    spr.setTextColor(sel ? p.text : p.textDim, PANEL);
    spr.setCursor(mx + 6, panelRowY(my, i));
    spr.print(sel ? "> " : "  ");
    spr.print(menuItems[i]);
    if (i == 4) spr.print(dataDemo() ? "  on" : "  off");
  }
  drawMenuHints(p, mx, mw, my + mh - 12);
}

// Clock orientation: gravity along the in-plane X axis means the stick is
// on its side. Signed counter for hysteresis on both transitions — same
// pattern as face-down nap.
//   0 = portrait (sprite path, pet sleeps underneath)
//   1 = landscape, BtnA-side down (M5.Lcd rotation 1)
//   3 = landscape, USB-side down (M5.Lcd rotation 3)
static uint8_t clockOrient   = 0;
static int8_t  orientFrames  = 0;
static uint8_t paintedOrient = 0;
// RTC and IMU share an I2C bus. Reading the RTC at 60fps starves the IMU
// reads in clockUpdateOrient — orientation detection gets noisy. Cache the
// time once per second; mood logic and drawClock both read from here.
static m5::rtc_time_t _clkTm;
static m5::rtc_date_t _clkDt;
uint32_t              _clkLastRead = 0;   // zeroed by data.h on time-sync
static bool           _onUsb       = false;
static void clockRefreshRtc() {
  if (millis() - _clkLastRead < 1000) return;
  _clkLastRead = millis();
  _onUsb = boardOnUsb();
  M5.Rtc.getTime(&_clkTm);
  M5.Rtc.getDate(&_clkDt);
}

static void clockUpdateOrient() {
  // Rotation 0 on the Core2 is already the wide layout this face is drawn
  // for, so tilting the box must not spin it into a 240x320 strip.
  if (!BOARD_PORTRAIT_PANEL) { clockOrient = 0; orientFrames = 0; return; }
  float ax, ay, az;
  M5.Imu.getAccelData(&ax, &ay, &az);
  uint8_t lock = settings().clockRot;
  if (lock == 1) { clockOrient = 0; return; }
  if (lock == 2) {
    // Locked landscape: never drop to 0, but still pick 1 vs 3 from
    // gravity so the cradle works either way up. Need a strong tilt
    // for the 1↔3 swap so handling jitter doesn't flip it; otherwise
    // hold whatever we last had (or 1 from boot).
    if (clockOrient == 0) clockOrient = (ax >= 0) ? 1 : 3;
    if      (ax >  0.5f && clockOrient != 1) clockOrient = 1;
    else if (ax < -0.5f && clockOrient != 3) clockOrient = 3;
    return;
  }
  // Dual threshold: strict to enter (must be clearly sideways), loose to
  // stay (tolerate ~65° of tilt). With one shared threshold a slight lean
  // while sitting on the long edge puts ax right at the boundary and the
  // counter ratchets down in ~half a second.
  bool side = (clockOrient == 0)
    ? fabsf(ax) > 0.7f && fabsf(ay) < 0.5f && fabsf(az) < 0.5f
    : fabsf(ax) > 0.4f;
  if (side) { if (orientFrames < 20) orientFrames++; }
  else      { if (orientFrames > -10) orientFrames--; }
  if (clockOrient == 0 && orientFrames >= 15) {
    clockOrient = (ax > 0) ? 1 : 3;
  } else if (clockOrient != 0 && orientFrames <= -8) {
    clockOrient = 0;
  } else if (clockOrient != 0 && side) {
    // Direct 1↔3: a fast flip keeps |ax|>0.7 (just changes sign), so
    // `side` never drops and the exit-via-0 path can't fire. Watch for
    // ax sign disagreeing with the stored orientation.
    static int8_t swapFrames = 0;
    uint8_t want = (ax > 0) ? 1 : 3;
    if (want != clockOrient) { if (++swapFrames >= 8) { clockOrient = want; swapFrames = 0; } }
    else swapFrames = 0;
  }
}

// Clock face: shown when charging on USB with nothing else going on.
// Portrait paints the upper ~110px to the sprite; pet renders below.
// Landscape draws direct to LCD with rotation — sprite stays untouched.
static const char* const MON[] = {
  "Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"
};
static const char* const DOW[] = {"Sun","Mon","Tue","Wed","Thu","Fri","Sat"};

static uint8_t clockDow() { return _clkDt.weekDay % 7; }

// Small horizontal pill battery with an animated sweep band while charging.
// Shown on the idle clock face so "plugged in and topping up" is visible at
// a glance without eating into the time readout. The sweep is wall-clock
// driven so it keeps moving even if the outer draw is seconds-gated.
static void drawChargeIcon(int cx, int cy, const Palette& p) {
  ChargeState ch = boardCharge();
  int vBat_mV = ch.batt_mV;
  bool charging = ch.charging;
  bool full = ch.full;
  int pct = ch.percent;

  const int BW = 40, BH = 12;
  int bx = cx - BW / 2, by = cy - BH / 2;
  spr.fillRect(bx - 1, by - 1, BW + 4, BH + 2, p.bg);
  spr.drawRect(bx, by, BW, BH, p.textDim);
  spr.fillRect(bx + BW, by + 3, 2, BH - 6, p.textDim);

  int innerW = BW - 4;
  uint16_t col = full ? GREEN : (charging ? p.body : p.textDim);
  int fillW = innerW * pct / 100;
  if (fillW > 0) spr.fillRect(bx + 2, by + 2, fillW, BH - 4, col);

  if (charging && !full) {
    int sweepX = bx + 2 + (int)((millis() / 30) % innerW);
    spr.fillRect(sweepX, by + 2, 2, BH - 4, p.text);
  }

  spr.setTextDatum(ML_DATUM);
  spr.setTextSize(1);
  spr.setTextColor(full ? GREEN : (charging ? p.text : p.textDim), p.bg);
  char lbl[6]; snprintf(lbl, sizeof(lbl), "%d%%", pct);
  spr.drawString(lbl, bx + BW + 6, by + BH / 2);
  spr.setTextDatum(TL_DATUM);
}

static void drawClock() {
  const Palette& p = characterPalette();
  char hm[6]; snprintf(hm, sizeof(hm), "%02u:%02u", _clkTm.hours, _clkTm.minutes);
  char ss[4]; snprintf(ss, sizeof(ss), ":%02u", _clkTm.seconds);
  uint8_t mi = (_clkDt.month >= 1 && _clkDt.month <= 12) ? _clkDt.month - 1 : 0;
  char dl[8]; snprintf(dl, sizeof(dl), "%s %02u", MON[mi], _clkDt.date);

  if (clockOrient == 0) {
    paintedOrient = 0;
    // Bottom half — buddy naturally lives at y=0..82, GIF peeks at top
    // via peek mode. Clearing from 90 leaves both untouched.
    spr.fillRect(0, 90, W, H - 90, p.bg);
    spr.setTextDatum(MC_DATUM);
    if (dataRtcValid()) {
      spr.setTextSize(4); spr.setTextColor(p.text, p.bg);    spr.drawString(hm, CX, 140);
      spr.setTextSize(2); spr.setTextColor(p.textDim, p.bg); spr.drawString(ss, CX, 175);
      spr.setTextSize(1);                                     spr.drawString(dl, CX, 200);
      spr.setTextDatum(TL_DATUM);
      drawChargeIcon(CX - 8, 222, p);
    } else {
      // No RTC yet: pure standby-while-charging page. Keep it dead simple —
      // a label and the animated battery in the usual time slot so the
      // sweep band is the whole point of the screen.
      spr.setTextSize(1); spr.setTextColor(p.textDim, p.bg);
      spr.drawString("standby", CX, 130);
      spr.setTextDatum(TL_DATUM);
      drawChargeIcon(CX - 8, 170, p);
    }
    return;
  }

  // Tilted clock: the StickS3 laid on its side, 240×135 direct-to-LCD. Full
  // fill only on entry; after that text glyph bg cells repaint themselves and
  // the pet box (small, ~90×50) gets a fillRect each pet tick — small enough
  // not to tear. Coordinates are absolute because this branch is only ever
  // reached on that board: clockUpdateOrient() pins the wide panel to
  // rotation 0, whose clock face is the layout above.
  M5.Lcd.setRotation(clockOrient);
  static uint8_t lastSec = 0xFF;
  bool repaint = paintedOrient != clockOrient;
  if (repaint) { M5.Lcd.fillScreen(p.bg); paintedOrient = clockOrient; lastSec = 0xFF; }

  // Seconds tick at 1Hz; redrawing 3 strings at 60fps is 180 SPI ops/sec
  // for nothing. Gate on the second changing (or full repaint).
  if (repaint || _clkTm.seconds != lastSec) {
    lastSec = _clkTm.seconds;
    char wdl[12]; snprintf(wdl, sizeof(wdl), "%s %s %02u", DOW[clockDow()], MON[mi], _clkDt.date);
    char ssl[3]; snprintf(ssl, sizeof(ssl), "%02u", _clkTm.seconds);
    M5.Lcd.setTextDatum(MC_DATUM);
    M5.Lcd.setTextSize(3); M5.Lcd.setTextColor(p.text, p.bg);    M5.Lcd.drawString(hm, 170, 42);
    M5.Lcd.setTextSize(2); M5.Lcd.setTextColor(p.textDim, p.bg); M5.Lcd.drawString(ssl, 170, 72);
                                                                  M5.Lcd.drawString(wdl, 170, 102);
    M5.Lcd.setTextDatum(TL_DATUM);
    M5.Lcd.setTextSize(1);
  }

  // Pet on left at 5 fps. Clear includes the overlay-particle zone above
  // the body (y<30) — species draw Zzz/hearts there via BUDDY_Y_OVERLAY=6
  // which doesn't go through _yb, so the box has to cover it.
  static uint32_t lastPetTick = 0;
  if (millis() - lastPetTick >= 200) {
    lastPetTick = millis();
    if (buddyMode) {
      // ASCII glyphs don't self-clear; wipe the box each tick. Species
      // hardcode BUDDY_X_CENTER=67 / BUDDY_Y_OVERLAY=6 for particles so
      // keep portrait coords and just swap the surface — pet lands
      // upper-left of landscape, which is where we want it anyway.
      M5.Lcd.fillRect(0, 0, 115, 90, p.bg);
      buddyRenderTo(&M5.Lcd, activeState);
    } else {
      // Full-frame GIFs paint every pixel (transparent → pal.bg), so a
      // per-tick clear just adds a visible black flash between wipe and
      // last scanline. The entry fillScreen on paintedOrient change
      // already covers the surround.
      characterSetState(activeState);
      characterRenderTo(&M5.Lcd, 57, 45);
    }
  }
  M5.Lcd.setRotation(0);
}

PersonaState derive(const TamaState& s) {
  // Nobody to be busy for is not the same as nothing to do, and drawing it the same
  // way was the complaint: after the machine running the bridge was shut down, the
  // buddy sat in the same idle it wears when it is attached and bored, so the one
  // state a person can act on was indistinguishable from the one they cannot. This
  // is `dataConnected()`, which is thirty seconds of silence -- the bridge keeps a
  // live link fed every ten seconds, so silence that long is the link being gone,
  // not the bridge being quiet. Sleeping is the pet saying what the pane says in
  // words, and it is the only cue available on a panel showing nothing else.
  if (!s.connected)            return P_SLEEP;
  if (s.sessionsWaiting > 0)   return P_ATTENTION;
  if (s.recentlyCompleted)     return P_CELEBRATE;
  if (s.sessionsRunning >= 3)  return P_BUSY;
  return P_IDLE;   // connected, 0+ sessions, nothing urgent — hang out
}

void triggerOneShot(PersonaState s, uint32_t durMs) {
  activeState = s;
  oneShotUntil = millis() + durMs;
}

bool checkShake() {
  float ax, ay, az;
  if (!M5.Imu.getAccelData(&ax, &ay, &az)) return false;
  uint32_t now = millis();
  float mag = sqrtf(ax*ax + ay*ay + az*az);
  float linear = fabsf(mag - 1.0f);
  static uint8_t reversals = 0;
  static uint32_t gestureStart = 0;
  static uint32_t lastShakeHit = 0;
  static float lastX = 0.0f, lastY = 0.0f, lastZ = 0.0f;

  auto resetShakeGesture = [&]() {
    reversals = 0;
    gestureStart = 0;
    lastShakeHit = 0;
    lastX = lastY = lastZ = 0.0f;
  };

  if (linear <= SHAKE_LINEAR_G) return false;

  if (mag < 0.001f
      || (gestureStart && now - gestureStart > SHAKE_GESTURE_WINDOW_MS)
      || (lastShakeHit && now - lastShakeHit > SHAKE_HIT_GAP_MS)) {
    resetShakeGesture();
  }

  float nx = ax / mag, ny = ay / mag, nz = az / mag;
  if (!gestureStart) {
    gestureStart = now;
    lastShakeHit = now;
    lastX = nx; lastY = ny; lastZ = nz;
    return false;
  }

  float dot = nx * lastX + ny * lastY + nz * lastZ;
  lastShakeHit = now;
  lastX = nx; lastY = ny; lastZ = nz;
  if (dot > SHAKE_REVERSE_DOT) return false;

  reversals++;
  if (reversals < SHAKE_REVERSALS_REQUIRED) return false;
  resetShakeGesture();
  return true;
}




// Persistent screen-level title row ("INFO  n/3") matching the PET header,
// then a per-page section label below it. The fixed title is the cue that
// B cycles pages here just like it does on PET.
static void _infoHeader(const Palette& p, int& y, const char* section, uint8_t page) {
  spr.setTextColor(p.text, p.bg);
  spr.setCursor(4, y); spr.print("Info");
  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(W - 28, y); spr.printf("%u/%u", page + 1, INFO_PAGES);
  y += 12;
  spr.setTextColor(p.body, p.bg);
  spr.setCursor(4, y); spr.print(section);
  y += 12;
}

void drawPasskey() {
  const Palette& p = characterPalette();
  spr.fillSprite(p.bg);
  spr.setTextSize(1);
  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(8, 56);  spr.print("BLUETOOTH PAIRING");
  spr.setCursor(8, 184); spr.print("enter on desktop:");
  spr.setTextSize(3);
  spr.setTextColor(p.text, p.bg);
  char b[8]; snprintf(b, sizeof(b), "%06lu", (unsigned long)blePasskey());
  spr.setCursor((W - 18 * 6) / 2, 110);
  spr.print(b);
}

void drawInfo() {
  const Palette& p = characterPalette();
  const int TOP = 70;
  spr.fillRect(0, TOP, W, H - TOP, p.bg);
  spr.setTextSize(1);
  int y = TOP + 2;
  auto ln = [&](const char* fmt, ...) {
    // Sized for a full line on the widest panel (320px / 6px = 53 columns);
    // 32 would silently clip the DEVICE and CONTROLS pages on a Core2.
    char b[64]; va_list a; va_start(a, fmt); vsnprintf(b, sizeof(b), fmt, a); va_end(a);
    spr.setCursor(4, y); spr.print(b); y += 8;
  };

  if (infoPage == 0) {
    _infoHeader(p, y, "ABOUT", infoPage);
    spr.setTextColor(p.textDim, p.bg);
    ln("I watch your pi");
    ln("coding sessions.");
    y += 6;
    ln("I sleep when nothing's");
    ln("happening, wake when");
    ln("you start working,");
    ln("get impatient when");
    ln("approvals pile up.");
    y += 6;
    spr.setTextColor(p.text, p.bg);
    ln("Press A on a prompt");
    ln("to approve from here.");
    y += 6;
    spr.setTextColor(p.textDim, p.bg);
    ln("18 pets. Settings");
    ln("> character to cycle.");

  } else if (infoPage == 1) {
    _infoHeader(p, y, BOARD_HAS_TOUCH ? "CONTROLS" : "BUTTONS", infoPage);
    if (BOARD_HAS_TOUCH) {
      // Three buttons under the screen plus a finger on the panel; the panel
      // always wins for choosing a row, so say so here rather than making the
      // user guess which gesture approves.
      spr.setTextColor(p.text, p.bg);    ln("A  approve / next");
      spr.setTextColor(p.textDim, p.bg); ln("B  deny / page");
      ln("C  menu"); y += 4;
      spr.setTextColor(p.text, p.bg);    ln("tap");
      spr.setTextColor(p.textDim, p.bg); ln("  next, or choose a row");
      ln("hold  = menu");
      ln("swipe left / right = A / B"); y += 4;
      spr.setTextColor(p.text, p.bg);    ln("Screen");
      spr.setTextColor(p.textDim, p.bg); ln("  idle 30s = off");
      ln("  any touch wakes");
    } else {
    spr.setTextColor(p.text, p.bg);    ln("A   front");
    spr.setTextColor(p.textDim, p.bg); ln("    next screen");
    ln("    approve prompt"); y += 4;
    spr.setTextColor(p.text, p.bg);    ln("B   right side");
    spr.setTextColor(p.textDim, p.bg); ln("    next page");
    ln("    deny prompt"); y += 4;
    spr.setTextColor(p.text, p.bg);    ln("hold A");
    spr.setTextColor(p.textDim, p.bg); ln("    menu"); y += 4;
    spr.setTextColor(p.text, p.bg);    ln("Screen");
    spr.setTextColor(p.textDim, p.bg); ln("    idle 30s = off");
    ln("    any button wakes");
    }

  } else if (infoPage == 2) {
    _infoHeader(p, y, "PI", infoPage);
    spr.setTextColor(p.textDim, p.bg);
    ln("  sessions  %u", tama.sessionsTotal);
    ln("  running   %u", tama.sessionsRunning);
    ln("  waiting   %u", tama.sessionsWaiting);
    y += 8;
    spr.setTextColor(p.text, p.bg);
    ln("LINK");
    spr.setTextColor(p.textDim, p.bg);
    ln("  via       %s", dataScenarioName());
    ln("  ble       %s", !bleConnected() ? "-" : bleSecure() ? "encrypted" : "OPEN");
    uint32_t age = (millis() - tama.lastUpdated) / 1000;
    ln("  last msg  %lus", (unsigned long)age);
    ln("  state     %s", stateNames[activeState]);

  } else if (infoPage == 3) {
    _infoHeader(p, y, "DEVICE", infoPage);

    ChargeState ch = boardCharge();
    int vBat_mV = ch.batt_mV;
    int iBat_mA = ch.batt_mA;
    int vBus_mV = boardUsbMilliVolts();
    int pct = ch.percent;
    bool usb = ch.usb;
    bool charging = ch.charging;
    bool full = ch.full;

    spr.setTextColor(p.text, p.bg);
    spr.setTextSize(2);
    spr.setCursor(4, y);
    spr.printf("%d%%", pct);
    spr.setTextSize(1);
    spr.setTextColor(full ? GREEN : (charging ? HOT : p.textDim), p.bg);
    spr.setCursor(60, y + 4);
    spr.print(full ? "full" : (charging ? "charging" : (usb ? "usb" : "battery")));
    y += 20;

    spr.setTextColor(p.textDim, p.bg);
    ln("  battery  %d.%02dV", vBat_mV/1000, (vBat_mV%1000)/10);
    ln("  current  %+dmA", iBat_mA);
    if (usb) ln("  usb in   %d.%02dV", vBus_mV/1000, (vBus_mV%1000)/10);
    y += 8;

    spr.setTextColor(p.text, p.bg);
    ln("SYSTEM");
    spr.setTextColor(p.textDim, p.bg);
    if (ownerName()[0]) ln("  owner    %s", ownerName());
    uint32_t up = millis() / 1000;
    ln("  uptime   %luh %02lum", up / 3600, (up / 60) % 60);
    ln("  heap     %uKB", ESP.getFreeHeap() / 1024);
    // Where the full-screen canvas ended up: "psram" on boards that ask for
    // it, "internal" if the PSRAM allocation was refused.
    ln("  gfx      %s", boardCanvasSource());
    ln("  bright   %u/4", brightLevel);
    ln("  bt       %s", settings().bt ? (dataBtActive() ? "linked" : "on") : "off");
    // No temperature line: the StampS3's PM1 exposes no die sensor.

  } else if (infoPage == 4) {
    _infoHeader(p, y, "BLUETOOTH", infoPage);
    bool linked = settings().bt && dataBtActive();

    spr.setTextColor(linked ? GREEN : (settings().bt ? HOT : p.textDim), p.bg);
    spr.setTextSize(2);
    spr.setCursor(4, y);
    spr.print(linked ? "linked" : (settings().bt ? "discover" : "off"));
    spr.setTextSize(1);
    y += 20;

    spr.setTextColor(p.textDim, p.bg);
    spr.setTextColor(p.text, p.bg);
    ln("  %s", btName);
    spr.setTextColor(p.textDim, p.bg);
    uint8_t mac[6] = {0};
    esp_read_mac(mac, ESP_MAC_BT);
    ln("  %02X:%02X:%02X:%02X:%02X:%02X",
       mac[0],mac[1],mac[2],mac[3],mac[4],mac[5]);
    y += 8;

    if (linked) {
      uint32_t age = (millis() - tama.lastUpdated) / 1000;
      ln("  last msg  %lus", (unsigned long)age);
    } else if (settings().bt) {
      spr.setTextColor(p.text, p.bg);
      ln("TO PAIR");
      spr.setTextColor(p.textDim, p.bg);
      ln(" pi install");
      ln("   ./bridges/pi");
      ln(" then /buddy scan");
      y += 4;
      ln(" auto-connects via BLE");
    }

  } else {
    _infoHeader(p, y, "CREDITS", infoPage);
    spr.setTextColor(p.textDim, p.bg);
    ln("made by");
    y += 4;
    spr.setTextColor(p.text, p.bg);
    ln("Felix Rieseberg");
    y += 12;
    spr.setTextColor(p.textDim, p.bg);
    ln("source");
    y += 4;
    spr.setTextColor(p.text, p.bg);
    ln("github.com/kaichen");
    ln("m5stack-desktop-buddy");
    y += 12;
    spr.setTextColor(p.textDim, p.bg);
    ln("hardware");
    y += 4;
    ln("%s", BOARD_NAME);
    ln("%s", BOARD_MCU);
  }
}


// Greedy word-wrap into fixed-width rows. Continuation rows get a leading
// space. Returns number of rows written.
static uint8_t wrapInto(const char* in, char out[][TEXT_ROW_W], uint8_t maxRows, uint8_t width) {
  uint8_t row = 0, col = 0;
  const char* p = in;
  while (*p && row < maxRows) {
    while (*p == ' ') p++;                     // skip leading spaces
    // measure next word
    const char* w = p;
    while (*p && *p != ' ') p++;
    uint8_t wlen = p - w;
    if (wlen == 0) break;
    uint8_t need = (col > 0 ? 1 : 0) + wlen;
    if (col + need > width) {
      out[row][col] = 0;
      if (++row >= maxRows) return row;
      out[row][0] = ' '; col = 1;              // continuation indent
    }
    if (col > 1 || (col == 1 && out[row][0] != ' ')) out[row][col++] = ' ';
    else if (col == 1 && row > 0) {}           // already have the indent space
    // hard-break words that still don't fit
    while (wlen > width - col) {
      uint8_t take = width - col;
      memcpy(&out[row][col], w, take); col += take; w += take; wlen -= take;
      out[row][col] = 0;
      if (++row >= maxRows) return row;
      out[row][0] = ' '; col = 1;
    }
    memcpy(&out[row][col], w, wlen); col += wlen;
  }
  if (col > 0 && row < maxRows) { out[row][col] = 0; row++; }
  return row;
}

static void drawApproval() {
  const Palette& p = characterPalette();
  const int AREA = 78;
  // The dialog is 78px tall but the transcript pane above it is taller, and nothing
  // else ever repaints that strip -- so clearing only the dialog's own box leaves
  // the top of the last history frame hanging over the question. Clear from the
  // higher of the two tops.
  const int CLEAR_TOP = TRANSCRIPT_TOP < (H - AREA) ? TRANSCRIPT_TOP : (H - AREA);
  spr.fillRect(0, CLEAR_TOP, W, H - CLEAR_TOP, p.bg);
  spr.drawFastHLine(0, H - AREA, W, p.textDim);

  spr.setTextSize(1);
  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(4, H - AREA + 4);
  char head[24];
  if (responseSent) {
    // Answered. The clock stops here on purpose: a timer still counting up under
    // a question that has been answered -- and going red past ten seconds -- reads
    // as a request still waiting, which is the opposite of what just happened. The
    // wait this line could be reporting is now the bridge's, not yours.
    snprintf(head, sizeof(head), "%s", responseDeny ? "denied" : "approved");
  } else {
    uint32_t waited = (millis() - promptArrivedMs) / 1000;
    snprintf(head, sizeof(head), "approve? %lus", (unsigned long)waited);
    if (waited >= 10) spr.setTextColor(HOT, p.bg);
  }
  spr.print(head);

  // Which pi session is asking, right-aligned on the same line: several windows
  // can want the same buddy, and the pet answers whichever thumb hits the button.
  // Brackets so it cannot read as part of the timer. Deliberately not sized by
  // TEXT_COLS, which counts glyphs for a 320px panel, and drawn only when it
  // still fits beside a timer that has grown wide -- a tag overlapping the clock
  // tells you nothing about who is asking.
  if (tama.promptTag[0]) {
    static const int GLYPH_W = 6;
    char tag[16];
    snprintf(tag, sizeof(tag), "[%.*s]", (int)(sizeof(tama.promptTag) - 1), tama.promptTag);
    const int tagW = (int)strlen(tag) * GLYPH_W;
    if (tagW <= W - 8 - ((int)strlen(head) * GLYPH_W + 6)) {
      spr.setTextColor(p.textDim, p.bg);
      spr.setCursor(W - 4 - tagW, H - AREA + 4);
      spr.print(tag);
    }
  }

  // Size 2 only if it fits one line (~10 chars at 12px on the narrow panel).
  int toolLen = strlen(tama.promptTool);
  const int BIG_MAX = TEXT_COLS / 2;
  spr.setTextColor(p.text, p.bg);
  spr.setTextSize(toolLen <= BIG_MAX ? 2 : 1);
  spr.setCursor(4, H - AREA + (toolLen <= BIG_MAX ? 14 : 18));
  spr.print(tama.promptTool);
  spr.setTextSize(1);

  // Hint wraps to two lines under the tool name
  spr.setTextColor(p.textDim, p.bg);
  int hlen = strlen(tama.promptHint);
  spr.setCursor(4, H - AREA + 34);
  spr.printf("%.*s", TEXT_COLS, tama.promptHint);
  if (hlen > TEXT_COLS) {
    spr.setCursor(4, H - AREA + 42);
    spr.printf("%.*s", TEXT_COLS, tama.promptHint + TEXT_COLS);
  }

  if (responseSent) {
    // The outcome is in the header now; this line only notes that the pane is
    // waiting on the bridge, which is the part the user cannot see from here.
    spr.setTextColor(p.textDim, p.bg);
    spr.setCursor(4, H - 12);
    spr.print("waiting on pi...");
  } else if (BOARD_HAS_TOUCH) {
    // Real buttons on a touch panel: two half-width targets you cannot miss
    // with a thumb, instead of "A" and "B" hints for buttons that are on the
    // other side of the case.
    const int bw = (W - 24) / 2, bh = 26, by = H - bh - 4;
    spr.fillRoundRect(8, by, bw, bh, 4, p.bg);
    spr.drawRoundRect(8, by, bw, bh, 4, GREEN);
    spr.drawRoundRect(9, by + 1, bw - 2, bh - 2, 4, GREEN);
    spr.setTextColor(GREEN, p.bg);
    spr.setTextDatum(MC_DATUM);
    spr.drawString("approve", 8 + bw / 2, by + bh / 2);
    int dx = 16 + bw;
    spr.fillRoundRect(dx, by, bw, bh, 4, p.bg);
    spr.drawRoundRect(dx, by, bw, bh, 4, HOT);
    spr.drawRoundRect(dx + 1, by + 1, bw - 2, bh - 2, 4, HOT);
    spr.setTextColor(HOT, p.bg);
    spr.drawString("deny", dx + bw / 2, by + bh / 2);
    spr.setTextDatum(TL_DATUM);
    hotAdd(8, by, bw, bh, HIT_APPROVE);
    hotAdd(dx, by, bw, bh, HIT_DENY);
  } else {
    spr.setTextColor(GREEN, p.bg);
    spr.setCursor(4, H - 12);
    spr.print("A: approve");
    spr.setTextColor(HOT, p.bg);
    spr.setCursor(W - 48, H - 12);
    spr.print("B: deny");
  }
}

static void tinyHeart(int x, int y, bool filled, uint16_t col) {
  if (filled) {
    spr.fillCircle(x - 2, y, 2, col);
    spr.fillCircle(x + 2, y, 2, col);
    spr.fillTriangle(x - 4, y + 1, x + 4, y + 1, x, y + 5, col);
  } else {
    spr.drawCircle(x - 2, y, 2, col);
    spr.drawCircle(x + 2, y, 2, col);
    spr.drawLine(x - 4, y + 1, x, y + 5, col);
    spr.drawLine(x + 4, y + 1, x, y + 5, col);
  }
}

// Money as the panel shows it: two decimals, a leading $ for dollars and for the
// currency nobody named, and the code spelled out otherwise. No thousands
// separators -- the field is a handful of characters wide and a comma in "12,345.67"
// is a character that could have been a digit. Amounts arrive in minor units and are
// unsigned by contract, so there is no negative to format.
static void fmtMoney(char* out, size_t n, uint32_t minor, const char* cur) {
  if (cur[0] == 0 || strcmp(cur, "USD") == 0) {
    snprintf(out, n, "$%lu.%02lu", (unsigned long)(minor / 100), (unsigned long)(minor % 100));
  } else {
    snprintf(out, n, "%lu.%02lu %s", (unsigned long)(minor / 100), (unsigned long)(minor % 100), cur);
  }
}

static void drawPetStats(const Palette& p) {
  const int TOP = 70;
  spr.fillRect(0, TOP, W, H - TOP, p.bg);
  spr.setTextSize(1);

  // Two columns wherever the panel is wide enough for them: gauges down the
  // left, level and counters down the right. Keyed off W rather than a board
  // #if so the next wide board inherits the layout; the 135px StampS3 keeps
  // one stacked column, at a pitch tight enough to fit the ctx gauge too.
  const bool twoCol = (W >= 240);
  const int LX    = 6;                  // gauge labels
  const int GX    = 46;                 // gauges start after the labels
  const int CELLS = twoCol ? 10 : 8;    // graph resolution scales with width
  const int PITCH = twoCol ? 22 : 18;
  const int CSTEP = twoCol ? 22 : 20;   // right column: level chip down to counters
  const int RCOL  = twoCol ? 12 : 10;   // right column: between those counters
  const int RX    = twoCol ? 190 : LX;  // right column
  auto pctCells = [&](uint8_t pct) { return (int)pct * CELLS / 100; };

  int y = TOP + 12;

  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(LX, y); spr.print("mood");
  {
    uint8_t mood = statsMoodTier();
    uint16_t moodCol = (mood >= 3) ? RED : (mood >= 2) ? HOT : p.textDim;
    for (int i = 0; i < 4; i++) tinyHeart(GX + i * 16, y + 2, i < mood, moodCol);
  }

  y += PITCH;
  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(LX, y); spr.print("fed");
  boardGauge(spr, GX, y + 1, pctCells(statsFedPercent()), CELLS, p.body, p.textDim);

  y += PITCH;
  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(LX, y); spr.print("energy");
  {
    uint8_t en = statsEnergyTier();
    uint16_t enCol = (en >= 4) ? 0x07FF : (en >= 2) ? 0xFFE0 : HOT;
    boardGauge(spr, GX, y + 1, en, 5, enCol, p.textDim);
  }

  y += PITCH;
  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(LX, y); spr.print("ctx");
  if (tama.ctxKnown) {
    // How much of pi's context window is spent: the only place this number
    // appears outside pi itself, and a full gauge means a compaction is near.
    int pct = tama.ctxPct;
    uint16_t col = (pct >= 90) ? RED : (pct >= 70) ? HOT : p.body;
    int endX = boardGauge(spr, GX, y + 1, pctCells((uint8_t)pct), CELLS, col, p.textDim);
    if (twoCol) {
      spr.setTextColor(col, p.bg);
      spr.setCursor(endX + 4, y);
      spr.printf("%d%%", pct);
    }
  } else {
    // Empty cells plus a label: an empty gauge alone would read as a fresh
    // window rather than a bridge that never reported one.
    int endX = boardGauge(spr, GX, y + 1, 0, CELLS, p.textDim, p.textDim);
    if (twoCol) {
      spr.setTextColor(p.textDim, p.bg);
      spr.setCursor(endX + 4, y); spr.print("n/a");
    }
  }

  // ------------------------------------------------------------ usage rows
  //
  // What the account behind this session has left, one row per counter the
  // provider reports.
  //
  // A list rather than a single gauge because a subscription is not one number:
  // Claude has a five-hour window, a seven-day window, and a second seven-day
  // window scoped to one model family, and any single gauge showing those would
  // have to average things that reset on different clocks. The bridge sorts them
  // tightest first, so the top row is the one most likely to be the reason the next
  // request fails.
  //
  // Green cells that drain, which is the opposite of the ctx gauge above it on
  // purpose: that one fills as the window is used, and this one is what is left to
  // spend. Below the threshold a bar blinks, because at that point the number is no
  // longer information but a reason to look up.
  if (tama.usageKnown) {
    // How many rows fit is a question about this panel, not about a board name, so it
    // is answered by measuring -- and measuring means subtracting what has to come
    // below. A row that does not fit is dropped whole rather than drawn off the bottom
    // of the screen, and since the rows arrive sorted tightest first, what survives is
    // the counter most likely to be the reason the next request fails.
    //
    // On the wide panel that leaves room for all three: the counters are in their own
    // column and nothing else comes down this side. On the StampS3 the stats page is
    // one running list, and the tail below -- the level chip, the step before the
    // counters, and the five counters -- leaves room for exactly one. (The rates under
    // the counters are already conditional on their own fit, so they are not counted.)
    const int tail  = twoCol ? 0 : (PITCH + CSTEP + 4 * RCOL);
    const int fits  = (H - 8 - y - tail) / PITCH;
    const uint8_t show = tama.usageCount < fits ? tama.usageCount : (uint8_t)(fits > 0 ? fits : 0);
    // Spacing them out is the other half of having vertical space, and on the wide
    // panel this block is the last thing down its side, so the space under it is its
    // own to distribute. Capped at four pixels, because a block that stretches to meet
    // the bottom of the screen lines up with nothing else on the page -- the rows above
    // are PITCH apart and the eye reads the page against that grid.
    //
    // Only where there is nothing below, which is not true of the StampS3: its counters
    // continue under these rows, and a row spaced wider than the fit calculation allowed
    // would push the last of them off the panel.
    int pitch = PITCH;
    if (show > 0 && tail == 0) {
      const int room = (H - 10 - y) / show;   // last row's glyphs still on screen
      const int most = PITCH + 4;
      pitch = room < most ? room : most;
    }
    for (uint8_t i = 0; i < show; i++) {
      const TamaState::UsageMeter& u = tama.usage[i];
      y += pitch;
      spr.setTextColor(p.textDim, p.bg);
      spr.setCursor(LX, y);
      // The gutter is 40px and a tag worked out from a provider's own identifier can
      // be as long as the wire allows, so it is cut to what fits rather than allowed
      // to run under the gauge. Measured rather than counted, because the font's
      // advance is the only authority on how wide a glyph is.
      char tag[sizeof(u.tag)];
      strcpy(tag, u.tag);
      for (size_t n = strlen(tag); n > 0 && spr.textWidth(tag) > (unsigned)(GX - LX - 2); n--) {
        tag[n - 1] = '\0';
      }
      spr.print(tag);

      if (u.hasPct) {
        bool alarm  = tama.usageLowPct > 0 && u.pct < tama.usageLowPct;
        // Half a second on, half off: quick enough to catch the eye from across a
        // desk, slow enough not to strobe beside a moving character.
        bool lit    = ((millis() / 500) & 1) != 0;
        uint16_t col = alarm ? (lit ? RED : p.textDim) : GREEN;
        int endX = boardGauge(spr, GX, y + 1, pctCells(u.pct), CELLS, col, p.textDim);
        if (twoCol) {
          spr.setTextColor(col, p.bg);
          spr.setCursor(endX + 4, y);
          spr.printf("%u%%", (unsigned)u.pct);
        }
      } else {
        // Money has no ceiling to draw, so it is a number and not a gauge. What is
        // left comes first; what has gone follows it in the dim colour and with the
        // sign a statement would use, which reads as a debit rather than as an
        // account in the red. On the narrow panel only the balance fits, and a
        // balance is the half a person glances for.
        char left[16], spent[16];
        left[0] = spent[0] = 0;
        if (u.hasLeft) fmtMoney(left, sizeof(left), u.leftMinor, u.cur);
        if (u.hasUsed) fmtMoney(spent, sizeof(spent), u.usedMinor, u.cur);
        spr.setTextColor(p.text, p.bg);
        spr.setCursor(GX, y);
        if (left[0] && spent[0] && twoCol) spr.printf("%s -%s", left, spent);
        else if (left[0])                  spr.print(left);
        else if (spent[0])                 spr.print(spent);
        else                               spr.print("n/a");
      }
    }
  }

  // Right column on the wide panel, continuation of the single column on the
  // StampS3.
  int ry = twoCol ? TOP + 12 : y + PITCH;
  spr.fillRoundRect(RX, ry, 42, 14, 3, p.body);
  spr.setTextColor(p.bg, p.body);
  spr.setCursor(RX + 5, ry + 3); spr.printf("Lv %u", stats().level);

  ry += CSTEP;
  // A touch more air between counters when the column has room for it.
  const int RPITCH = RCOL;
  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(RX, ry);
  spr.printf("approved %u", stats().approvals);
  spr.setCursor(RX, ry + RPITCH);
  spr.printf("denied   %u", stats().denials);
  uint32_t nap = stats().napSeconds;
  spr.setCursor(RX, ry + 2 * RPITCH);
  spr.printf("napped   %luh%02lum", nap/3600, (nap/60)%60);
  auto tokFmt = [&](const char* label, uint32_t v, int yPx) {
    spr.setCursor(RX, yPx);
    if (v >= 1000000)   spr.printf("%s%lu.%luM", label, v/1000000, (v/100000)%10);
    else if (v >= 1000) spr.printf("%s%lu.%luK", label, v/1000, (v/100)%10);
    else                spr.printf("%s%lu", label, v);
  };
  tokFmt("tokens   ", stats().tokens, ry + 3 * RPITCH);
  tokFmt("today    ", tama.tokensToday, ry + 4 * RPITCH);

  // Throughput, measured by the bridge from the model's own stream. Kept off
  // the lifetime counters above: those never go down, these are a live rate and
  // read as "right now" -- which is the point of glancing at them.
  auto rateRow = [&](const char* label, uint16_t tps, int yPx) {
    spr.setCursor(RX, yPx);
    // "n/a" until something has actually been timed. Printing 0/s would describe
    // a model that is running and slow, which is the opposite of unmeasured.
    if (tps == 0) spr.printf("%sn/a", label);
    else spr.printf("%s%u/s", label, (unsigned)tps);
  };
  if (ry + 6 * RPITCH + 8 <= H) {
    rateRow("prefill  ", tama.prefillTps, ry + 5 * RPITCH);
    rateRow("decode   ", tama.decodeTps,  ry + 6 * RPITCH);
  }
}

static void drawPetHowTo(const Palette& p) {
  const int TOP = 70;
  spr.fillRect(0, TOP, W, H - TOP, p.bg);
  spr.setTextSize(1);
  int y = TOP + 2;
  auto ln = [&](uint16_t c, const char* s) {
    spr.setTextColor(c, p.bg); spr.setCursor(6, y); spr.print(s); y += 9;
  };
  auto gap = [&]() { y += 4; };

  y += 12;  // room for the PET header drawn by drawPet()

  ln(p.body,    "MOOD");
  ln(p.textDim, " approve fast = up");
  ln(p.textDim, " deny lots = down"); gap();

  ln(p.body,    "FED");
  ln(p.textDim, " 50K tokens =");
  ln(p.textDim, " level up + confetti"); gap();

  ln(p.body,    "ENERGY");
  ln(p.textDim, " face-down to nap");
  ln(p.textDim, " refills to full"); gap();

  ln(p.textDim, "idle 30s = off");
  ln(p.textDim, BOARD_HAS_TOUCH ? "any touch = wake"
                                : "any button = wake"); gap();

  if (BOARD_HAS_TOUCH) {
    ln(p.textDim, "tap: next   hold: menu");
    ln(p.textDim, "swipe left / right = A/B");
  } else {
    ln(p.textDim, "A: screens  B: page");
    ln(p.textDim, "hold A: menu");
  }
}

void drawPet() {
  const Palette& p = characterPalette();
  int y = 70;

  if (petPage == 0) drawPetStats(p);
  else drawPetHowTo(p);

  // Header on top of whichever page drew — title left, counter right
  spr.setTextSize(1);
  spr.setTextColor(p.text, p.bg);
  spr.setCursor(4, y + 2);
  if (ownerName()[0]) {
    spr.printf("%s's %s", ownerName(), petName());
  } else {
    spr.print(petName());
  }
  spr.setTextColor(p.textDim, p.bg);
  spr.setCursor(W - 28, y + 2);
  spr.printf("%u/%u", petPage + 1, PET_PAGES);
}

// The provider's mark, in the corner of the band the pet lives in. A blank is drawn
// rather than skipped: the sprite is not cleared between frames, so a mark from a
// session that ended would go on being credited to whoever is talking now -- which
// is the one thing a badge must not do.
static void drawProviderBadge() {
  const Palette& p = characterPalette();
  const bool big = BOARD_HAS_TOUCH;
  const int size = big ? PROVIDER_BADGE_BIG : PROVIDER_BADGE_SMALL;
  const int badgeX = homeBadgeX(characterBox());

  if (!tama.provider[0]) {
    spr.fillRect(badgeX, BADGE_Y, size, size, p.bg);
    return;
  }

  const int idx = providerBadgeFind(tama.provider);
  if (idx < 0) {
    // No mark for this provider, which is the designed answer rather than a missing
    // one: a square in a colour hashed from the key, with the key's initial over it
    // in opaque white. Deterministic on purpose -- the same gateway is the same
    // colour on every panel and every boot, and the hash is over the string as it
    // arrived, which is why the bridge clamps before sending.
    const uint16_t bg = providerBadgeColor(tama.provider);
    spr.fillRect(badgeX, BADGE_Y, size, size, bg);
    spr.setTextDatum(MC_DATUM);
    spr.setTextSize(size >= 48 ? 4 : 2);
    spr.setTextColor(0xFFFF, bg);
    char letter[2] = { providerBadgeInitial(tama.provider), 0 };
    spr.drawString(letter, badgeX + size / 2, BADGE_Y + size / 2);
    spr.setTextDatum(TL_DATUM);
    return;
  }

  // 4-bit indexes, even column in the high nibble, against a palette per badge.
  // Drawn pixel by pixel rather than through a line buffer: 3,136 of them on a panel
  // already animating a pet, and the cost showed up nowhere next to the transcript
  // wrapping that runs beside it.
  const uint16_t* pal = big ? PROVIDER_BADGE_PAL_BIG[idx] : PROVIDER_BADGE_PAL_SMALL[idx];
  const uint8_t*  bits = big ? PROVIDER_BADGE_BITS_BIG[idx] : PROVIDER_BADGE_BITS_SMALL[idx];
  for (int y = 0; y < size; y++) {
    for (int x = 0; x < size; x += 2) {
      const uint8_t byte = bits[(y * size + x) >> 1];
      spr.drawPixel(badgeX + x, BADGE_Y + y, pal[(byte >> 4) & 0x0F]);
      if (x + 1 < size) spr.drawPixel(badgeX + x + 1, BADGE_Y + y, pal[byte & 0x0F]);
    }
  }
}

// The two lamps between the pet and its mark, lit the way a NIC's port lights are:
// green above for the answer being written, amber below for the prompt being read, and
// whichever is not happening left as a ghost of its own colour. Port lights, not
// gauges -- a lamp is on, or it is a shape you have stopped seeing.
//
// Which one is on is the bridge's to know and not the device's to guess, and this is
// the same `phase` the status LED breathes two rates from: a speed is history (a t/s
// measured five minutes ago is still a speed) while a phase is happening now, so the
// lamps must read the phase or they would go on crediting a model that stopped.
// PHASE_NONE -- no bridge, an older bridge, or a response that finished -- is neither
// lamp lit, never both.
//
// The dim value is the active one at a sixteenth of its BRIGHTNESS, not of its saturation.
// That distinction was learned from the panel: a sixteenth of the saturation at full value
// is rgb(239,255,239) for green and rgb(255,251,239) for amber, which is to say two almost
// white blocks — desaturating a light walks it toward white, so the idle pair did not read
// as a dimmed pair at all. Taking the sixteenth from the value instead keeps the hue and
// drops the luminance by an order of magnitude:
//   green  lit 0x07E0 = rgb(0,255,0)    dim 0x0080 = rgb(0,16,0)     luma 150 -> 9
//   amber  lit 0xFDE0 = rgb(255,191,0)  dim 0x1060 = rgb(16,12,0)    luma 188 -> 12
// Amber's green channel rounds on the way into 565 (12 -> 8 -> 0), a hue shift of a few
// degrees that 6-bit green cannot avoid at this brightness. If the idle lamps turn out too
// faint for a lit desk, the lever is the divisor, not the saturation: an eighth gives
// 0x0100 and 0x20C0 at luma 19 and 24.
// The lamp for the half of the turn the model is in now, blinking once per eight
// tokens of it: bright for four, dim for four, so a blink is a width of eight tokens
// and nothing else. A chosen period would have been easier and would have told you
// about the clock in this program instead of about the model -- this way the light is
// the token rate, and a model that doubles its output doubles the blink.
//
// The token count is arithmetic, not a stream: the wire carries `prefill`/`decode` as
// a measured rate and not the tokens themselves, so each frame adds the tokens that
// rate says arrived since the last one. That ties the blink to the frame clock as well
// as to the model, and the frame clock is the limit: measured over the serial port this
// loop runs at 30 Hz (`delay(16)` plus about 17 ms of drawing), so four frames -- two
// bright, two dim, the fewest frames a blink can be seen in -- is 133 ms, and eight
// tokens in 133 ms is 60 tokens/second. Faster than that the wave alias-grinds into a
// steady half-brightness block, which is why a 400 t/s local prefill reads as flat
// amber rather than as a strobe. The number to change if that is wrong for a desk is
// not this rule but `HALF_BLINK_MT` below.
static void drawActivityLamps(uint32_t now) {
  if (!BOARD_HAS_TOUCH) return;   // the narrow panel has no gutter to put them in
  const bool decoding   = tama.phase == PHASE_DECODE;
  const bool prefilling = tama.phase == PHASE_PREFILL;

  // One blink is eight tokens, so the lamp turns over every four.
  static const uint32_t HALF_BLINK_MT = 4000;
  static uint8_t  blinkPhase = PHASE_NONE;
  static uint32_t milliTokens = 0;
  static uint32_t lastFrameMs = 0;
  static bool     bright = true;

  if (tama.phase != blinkPhase) {
    // A turn starts bright: the first thing a lamp does when the model starts is light
    // up, not sit in whatever half-blink the previous turn's arithmetic left it in.
    blinkPhase  = tama.phase;
    milliTokens = 0;
    lastFrameMs = now;
    bright      = true;
  }

  const uint16_t tps = decoding ? tama.decodeTps : prefilling ? tama.prefillTps : 0;
  uint32_t flips = 0;
  if (tps > 0) {
    // tps x milliseconds is already milli-tokens, which is the unit that keeps this
    // integer: a 30 Hz frame of a 9999 t/s model is under 330k of it.
    milliTokens += (uint32_t)tps * (now - lastFrameMs);
    lastFrameMs = now;
    flips = milliTokens / HALF_BLINK_MT;
    if (flips > 0) {
      milliTokens -= flips * HALF_BLINK_MT;
      if (flips & 1) bright = !bright;
    }
  } else {
    // No rate yet -- a provider that reported no tokens, or the first turn -- so the
    // lamp is simply on for the phase rather than blinking at a speed nobody measured.
    lastFrameMs = now;
    bright = true;
  }

  // The off half of a blink is the idle dim, not black: a lamp that went dark would
  // read as the other one does when no phase is on, and the pair would stop being two
  // independent indicators -- you could not tell "prefilling, currently off" from
  // "nothing happening".
  spr.fillRect(LAMP_X, LAMP_DECODE_Y,  LAMP_SIZE, LAMP_SIZE,
               decoding   ? (bright ? 0x07E0 : 0x0080) : 0x0080);
  spr.fillRect(LAMP_X, LAMP_PREFILL_Y, LAMP_SIZE, LAMP_SIZE,
               prefilling ? (bright ? 0xFDE0 : 0x1060) : 0x1060);

#ifdef BUDDY_CAPTURE
  // A capture build can be asked what the lamp actually did, which is the only way to
  // measure a blink: taking a picture of it resets the board, and a picture is one frame
  // of a wave. Flips only, so the log stays readable.
  if (flips > 0) {
    static uint32_t flipCount = 0;
    flipCount += flips;
    Serial.printf("[lamp] flip #%lu t=%lu phase=%u tps=%u half=%lu\n",
                  (unsigned long)flipCount, (unsigned long)now, (unsigned)tama.phase,
                  (unsigned)tps, (unsigned long)(HALF_BLINK_MT / (tps ? tps : 1)));
  }
#endif
}

void drawHUD() {
  if (tama.promptId[0]) { drawApproval(); return; }

  const Palette& p = characterPalette();
  // The transcript owns its height now (board.h): TRANSCRIPT_ROWS lines against the
  // bottom edge, rather than whatever the pet's band left over. That is what turned
  // twelve lines into fourteen -- the pet and its mark end 34px above where this
  // pane starts on the wide panel, and the row it gained was bare black before.
  const int PAD = TRANSCRIPT_PAD, LH = HUD_LH, WIDTH = TEXT_COLS;
  const int SHOW = TRANSCRIPT_ROWS;
  const int AREA = TRANSCRIPT_H;
  // WIDTH is the wrap width in 6px glyphs, so the wide panel reads twice the
  // transcript per line.
  spr.fillRect(0, TRANSCRIPT_TOP, W, AREA, p.bg);
  spr.setTextSize(1);

  if (tama.lineGen != lastLineGen) { msgScroll = 0; lastLineGen = tama.lineGen; wake(); }

  if (tama.nLines == 0) {
    spr.setTextColor(p.text, p.bg);
    spr.setCursor(4, H - LH - 2);
    spr.print(tama.msg);
    hudMaxBack = 0;
    return;
  }

  // Wrap the transcript into display rows, keeping the order it arrived in, which
  // is newest first. So row 0 is the newest thing the pet knows, and the rows a
  // transcript too long for the buffer has to give up are the oldest ones -- filling
  // from this end is what makes that true.
  static char disp[HUD_ROWS][TEXT_ROW_W];
  static uint8_t srcOf[HUD_ROWS];
  uint8_t nDisp = 0;
  for (uint8_t i = 0; i < tama.nLines && nDisp < HUD_ROWS; i++) {
    uint8_t got = wrapInto(tama.lines[i], &disp[nDisp], HUD_ROWS - nDisp, WIDTH);
    for (uint8_t j = 0; j < got; j++) srcOf[nDisp + j] = i;
    nDisp += got;
  }

  int maxBack = ((int)nDisp > SHOW) ? ((int)nDisp - SHOW) : 0;
  if ((int)msgScroll > maxBack) msgScroll = (uint8_t)maxBack;
  hudMaxBack = (uint8_t)maxBack;

  // Row 0 goes at the bottom and the older ones climb from it, because that is what
  // the `-N` in the corner promises: the newest line is the one already here, and a
  // press reads further back. `srcOf[row] == 0` is the line that just arrived, so it
  // is the one drawn bright; everything above it has been read before.
  for (int i = 0; i < SHOW; i++) {
    uint8_t row = (uint8_t)(msgScroll + i);
    if (row >= nDisp) break;
    bool fresh = (srcOf[row] == 0) && (msgScroll == 0);
    spr.setTextColor(fresh ? p.text : p.textDim, p.bg);
    spr.setCursor(4, H - PAD - LH - i * LH);
    spr.print(disp[row]);
  }
  if (msgScroll > 0) {
    // Top of the pane, where "there is more above this" belongs; the bottom row is
    // the one being read and has nothing to say about it.
    spr.setTextColor(p.body, p.bg);
    spr.setCursor(W - 18, H - AREA + 2);
    spr.printf("-%u", msgScroll);
  }
}

// ──────────────── input ────────────────
// One action vocabulary so BtnA/BtnB, the Core2's third button and touch all
// drive the same state machine: NEXT is "A" (advance selection / cycle
// screen / approve), ACT is "B" (apply / confirm / deny), MENU opens the
// overlay menu. Keeping the mapping in one place is what stops the two
// boards from growing different UIs.
static void approvePrompt() {
  char cmd[96];
  snprintf(cmd, sizeof(cmd), "{\"cmd\":\"permission\",\"id\":\"%s\",\"decision\":\"once\"}", tama.promptId);
  sendCmd(cmd);
  responseSent = true;
  responseDeny = false;
  dataDemoAnswer();   // in demo there is no bridge to take the question back
  uint32_t tookS = (millis() - promptArrivedMs) / 1000;
  statsOnApproval(tookS);
  playSound(Snd::Approve);
  if (tookS < 5) triggerOneShot(P_HEART, 2000);
}

static void denyPrompt() {
  char cmd[96];
  snprintf(cmd, sizeof(cmd), "{\"cmd\":\"permission\",\"id\":\"%s\",\"decision\":\"deny\"}", tama.promptId);
  sendCmd(cmd);
  responseSent = true;
  responseDeny = true;
  dataDemoAnswer();   // in demo there is no bridge to take the question back
  statsOnDenial();
  playSound(Snd::Deny);
}

static void doNext(bool inPrompt) {
  if (inPrompt) { approvePrompt(); return; }
  // Every path below moves a cursor or turns a page, so the cue goes once here
  // rather than once per branch: a branch added later cannot forget it, and a
  // key held to cycle pages cannot queue two per step.
  playSound(Snd::Move);
  if (resetOpen) {
    resetSel = (resetSel + 1) % RESET_N;
    resetConfirmIdx = 0xFF;
  } else if (settingsOpen) {
    settingsSel = (settingsSel + 1) % SETTINGS_N;
  } else if (menuOpen) {
    menuSel = (menuSel + 1) % MENU_N;
  } else {
    displayMode = (displayMode + 1) % DISP_COUNT;
    applyDisplayMode();
  }
}

static void doAct(bool inPrompt) {
  if (inPrompt) { denyPrompt(); return; }
  if (resetOpen) {
    // No cue here: applyReset() plays the arming sound or the wipe, and a sound
    // issued in the same pass as one of those is cut off after a few ms.
    applyReset(resetSel);
  } else if (settingsOpen) {
    playSound(Snd::Apply);
    applySetting(settingsSel);
  } else if (menuOpen) {
    playSound(Snd::Apply);
    menuConfirm();
  } else if (displayMode == DISP_INFO) {
    playSound(Snd::Apply);
    infoPage = (infoPage + 1) % INFO_PAGES;
  } else if (displayMode == DISP_PET) {
    playSound(Snd::Apply);
    petPage = (petPage + 1) % PET_PAGES;
    applyDisplayMode();
  } else {
    playSound(Snd::Apply);
    msgScroll = (msgScroll >= hudMaxBack) ? 0 : msgScroll + 1;
  }
}

// Close whatever sub-panel is open, else toggle the main menu. Shared by the
// long-press and the dedicated third button / touch hold.
static void toggleOverlayMenu() {
  playSound(Snd::Apply);   // opens or closes a panel, whichever this was
  if (resetOpen) { resetOpen = false; }
  else if (settingsOpen) { settingsOpen = false; characterInvalidate(); }
  else {
    menuOpen = !menuOpen;
    menuSel = 0;
    if (!menuOpen) characterInvalidate();
  }
  Serial.println(menuOpen ? "menu open" : "menu close");
}

// Core2 touch. Buttons stay fully functional; touch adds direct access to
// whatever is drawn (hit rects are registered by the draw code) and mirrors
// A/B on the buddy area.
static void handleTouch(bool inPrompt) {
  TouchGesture g;
  if (!boardTouchPoll(g)) return;
  bool contact = g.tap || g.holdStart || g.swipeLeft || g.swipeRight
              || g.swipeUp || g.swipeDown;

  // Contact while dark or napping only wakes. Requiring a second, deliberate
  // tap after the wake is the same rule as swallowBtnA: brushing the panel on
  // the way up must not approve a pending prompt.
  if (screenOff || napping) {
    if (contact) wake();
    return;
  }
  if (g.holdStart) { toggleOverlayMenu(); return; }
  if (g.swipeLeft)  { doNext(inPrompt); return; }
  if (g.swipeRight) { doAct(inPrompt);  return; }
  if (!g.tap) return;

  HotRect h = hotHit(g.x, g.y);
  switch (h.id) {
    case HIT_APPROVE: approvePrompt(); break;
    case HIT_DENY:    denyPrompt();    break;
    // A menu row is tapped to be used, so select and confirm in one go. On
    // the reset panel applyReset() is its own two-tap arming, so this cannot
    // wipe anything by accident.
    case HIT_MENU:
      playSound(Snd::Apply); menuSel = h.payload; menuConfirm(); break;
    case HIT_SETTING:
      playSound(Snd::Apply); settingsSel = h.payload; applySetting(settingsSel); break;
    case HIT_RESET:
      resetSel = h.payload; applyReset(resetSel); break;   // applyReset cues itself
    case HIT_ART:
    default:
      doNext(inPrompt);
      break;
  }
}

void setup() {
  auto cfg = M5.config();
  M5.begin(cfg);
  Serial.begin(115200);
  delay(400);    // let USB CDC re-enumerate so the "boot" print isn't lost
  Serial.printf("[buddy] boot v%s\n", BUDDY_VERSION);
  M5.Lcd.setRotation(0);
  // M5Unified initializes IMU and Speaker from M5.begin() when present.
  startBt();
  applyBrightness();
  lastInteractMs = millis();
  statsLoad();
  settingsLoad();
  petNameLoad();
  buddyInit();

  // BLE stays always-on; s.bt is stored as a preference only.
  if (!boardCreateCanvas(spr)) {
    // Neither PSRAM nor internal RAM could hold the 150KB canvas, and every
    // screen draws through it: running on a 0x0 sprite gives a black panel
    // with a pet that still chirps, so print the reason and stop. A Core2
    // without PSRAM (original v1.0 boards) lands here; v1.1 and Grey have 8MB.
    M5.Lcd.fillScreen(TFT_BLACK);
    M5.Lcd.setTextColor(TFT_RED, TFT_BLACK);
    M5.Lcd.setCursor(4, 4);
    M5.Lcd.printf("canvas alloc failed\nneed 150KB\nheap %uKB psram %uKB\nmaxblock %uKB",
                  ESP.getFreeHeap() / 1024, ESP.getFreePsram() / 1024,
                  ESP.getMaxAllocHeap() / 1024);
    while (true) delay(500);
  }
  characterInit(nullptr);  // scan /characters/ for whatever is installed
  gifAvailable = characterLoaded();
  // species NVS: 0..N-1 = ASCII species, 0xFF = use GIF (also the default,
  // so a fresh install lands on the GIF). With no GIF installed, 0xFF falls
  // through to buddyInit()'s clamped default.
  buddyMode = !(gifAvailable && speciesIdxLoad() == SPECIES_GIF);
  applyDisplayMode();

  {
    const Palette& p = characterPalette();
    spr.fillSprite(p.bg);
    spr.setTextDatum(MC_DATUM);
    spr.setTextSize(2);
    if (ownerName()[0]) {
      char line[40];
      snprintf(line, sizeof(line), "%s's", ownerName());
      spr.setTextColor(p.text, p.bg);   spr.drawString(line, W/2, H/2 - 12);
      spr.setTextColor(p.body, p.bg);   spr.drawString(petName(), W/2, H/2 + 12);
    } else {
      // First boot, no owner pushed yet — say hi.
      spr.setTextColor(p.body, p.bg);   spr.drawString("Hello!", W/2, H/2 - 12);
      spr.setTextSize(1);
      spr.setTextColor(p.textDim, p.bg);
      spr.drawString("a buddy appears", W/2, H/2 + 12);
    }
    spr.setTextDatum(TL_DATUM); spr.setTextSize(1);
    spr.pushSprite(0, 0);
    delay(1800);
  }

  Serial.printf("[buddy] setup done; mode=%s\n", buddyMode ? "ASCII" : "GIF");
}

void loop() {
  M5.update();
  // M5Unified's Speaker manages tones non-blocking internally — no per-loop
  // update() call needed (was required by the legacy M5.Beep API).
  t++;
  if ((t % 60) == 1) Serial.printf("[buddy] loop t=%lu state=%d mode=%d\n", (unsigned long)t, activeState, buddyMode);
  uint32_t now = millis();

  bleTick();
  dataPoll(&tama);
  if (statsPollLevelUp()) triggerOneShot(P_CELEBRATE, 3000);
  baseState = derive(tama);

  // After waking the screen, hold sleep for 12s so users see the wake-up
  // animation. Urgent states (attention, celebrate, busy) override this.
  if (baseState == P_IDLE && (int32_t)(now - wakeTransitionUntil) < 0) baseState = P_SLEEP;

  if ((int32_t)(now - oneShotUntil) >= 0) activeState = baseState;

  // Session indicator, readable across the room with the screen dark. It says
  // what the session needs from you, and nothing else:
  //   solid      a session is waiting on your decision
  //   breathing  the model is working (reading the prompt, writing the answer)
  //   off        nothing claimed, nothing happening
  // The face waits for three running sessions before it looks busy; the LED
  // says so at one, because one session working versus one session waiting on
  // you is the difference the light is for. Deliberately no sound here: a chirp
  // on a timer marks a state the pet is merely sitting in, and steady state is
  // quiet. An unanswered request is heard once, when it arrives, and once more
  // if it goes away without a decision.
  // Prefill or decode is the bridge's to know and not the device's to guess: it
  // is the one that sees the request go out and the first token come back. A
  // bridge that has never heard of the field leaves phase at none, and the light
  // breathes slowly, as it did before there were two rates.
  uint8_t ledLevel = 0;
  if (settings().led) {
    if (tama.sessionsWaiting > 0)      ledLevel = 255;
    else if (tama.sessionsRunning > 0) {
      const uint32_t period = tama.phase == PHASE_PREFILL ? BREATH_PREFILL_MS
                                                          : BREATH_DECODE_MS;
      ledLevel = breathe(now, period);
    }
  }
  boardStatusLed(ledLevel);

  // shake → dizzy + force scenario advance
  if (now - lastShakeCheck > 50) {
    lastShakeCheck = now;
    bool promptActive = tama.promptId[0] && !responseSent;
    bool canShakeDizzy = displayMode == DISP_NORMAL
                      && !menuOpen && !settingsOpen && !resetOpen
                      && !promptActive && !screenOff
                      && (int32_t)(now - oneShotUntil) >= 0
                      && now - lastDizzyShake > SHAKE_DIZZY_COOLDOWN_MS;
    if (canShakeDizzy && checkShake()) {
      wake();
      lastDizzyShake = now;
      triggerOneShot(P_DIZZY, 2000);
      Serial.println("shake: dizzy");
    }
  }

  // BtnA: step through fake scenarios
  // Prompt arrival: beep, reset response flag
  if (strcmp(tama.promptId, lastPromptId) != 0) {
    // A request left the screen. If the slot is now empty and this device never
    // answered it, it was taken on the desktop or abandoned: that is the moment
    // the timeout cue marks. Tested before lastPromptId and responseSent are
    // overwritten, since after that there is nothing left to ask. Nothing of
    // the kind existed before -- promptArrivedMs only ever fed the stats line
    // and the quick-approval easter egg, so a request could only end silently.
    if (lastPromptId[0] && !tama.promptId[0] && !responseSent) playSound(Snd::Timeout);
    strncpy(lastPromptId, tama.promptId, sizeof(lastPromptId)-1);
    lastPromptId[sizeof(lastPromptId)-1] = 0;
    responseSent = false;
    responseDeny = false;
    if (tama.promptId[0]) {
      promptArrivedMs = millis();
      wake();
      playSound(Snd::Prompt);
      // Jump to the approval screen no matter what was open — drawApproval
      // only runs from drawHUD which only runs in DISP_NORMAL.
      displayMode = DISP_NORMAL;
      menuOpen = settingsOpen = resetOpen = false;
      applyDisplayMode();
      characterInvalidate();
      if (buddyMode) buddyInvalidate();
    }
  }

  bool inPrompt = tama.promptId[0] && !responseSent;

  // Button-press wake. Track which button woke the screen so its full
  // press cycle (including long-press) is swallowed — you don't want
  // BtnA-to-wake to also cycle displayMode or open the menu.
  // BtnC is excluded on purpose on the StampS3 (no third button).
  if (M5.BtnA.isPressed() || M5.BtnB.isPressed()
      || (BOARD_HAS_BTN_C && M5.BtnC.isPressed())) {
    if (screenOff) {
      if (M5.BtnA.isPressed()) swallowBtnA = true;
      if (M5.BtnB.isPressed()) swallowBtnB = true;
    }
    wake();
  }

  if (M5.BtnA.pressedFor(600) && !btnALong && !swallowBtnA) {
    btnALong = true;
    toggleOverlayMenu();
  }
  if (M5.BtnA.wasReleased()) {
    if (!btnALong && !swallowBtnA) doNext(inPrompt);
    btnALong = false;
    swallowBtnA = false;
  }

  // BtnB: pet → heart
  if (M5.BtnB.wasPressed()) {
    if (swallowBtnB) { swallowBtnB = false; }
    else doAct(inPrompt);
  }

  // Core2 only: the third front button opens the menu, which is what the
  // StampS3 long-press does. On the StampS3 BtnC never fires.
  if (BOARD_HAS_BTN_C && M5.BtnC.wasPressed()) {
    if (screenOff) { /* the wake above is enough */ }
    else { toggleOverlayMenu(); }
  }

  handleTouch(inPrompt);

  // blink bookkeeping

  // Charging clock: takes over the home screen when on USB power, no
  // overlays, no prompt, no live Pi data, and the RTC has been set
  // by the bridge. Pet sleeps underneath. Exit restores Y via
  // applyDisplayMode() so the next mode-switch isn't visually offset.
  clockRefreshRtc();   // 1Hz internal throttle; also caches _onUsb
  // Plugging in USB while the screen is asleep should bring it back —
  // otherwise the user sees black until they hit a button, which is
  // the exact failure mode we're trying to kill with the standby page.
  static bool prevOnUsb = false;
  if (_onUsb && !prevOnUsb) wake();
  prevOnUsb = _onUsb;
  // Show the clock when nothing is happening — bridge heartbeat alone
  // doesn't count as activity (it's the only way to get the RTC synced).
  bool clocking = displayMode == DISP_NORMAL
               && !menuOpen && !settingsOpen && !resetOpen && !inPrompt
               && tama.sessionsRunning == 0 && tama.sessionsWaiting == 0
               && _onUsb;
  // On the wide panel there is no sideways gesture to wait for, so the clock
  // rotation slot in SETTINGS instead says whether the charging clock face
  // appears at all ("auto" / "off", see drawSettings).
  if (!BOARD_PORTRAIT_PANEL && settings().clockRot == 1) clocking = false;
  // Landscape flip only makes sense with a real time to show. Without RTC
  // the page is just a standby badge, so pin portrait so the "sideways
  // clock" handoff doesn't kick in and paint nonsense.
  if (clocking && dataRtcValid()) clockUpdateOrient();
  else { clockOrient = 0; orientFrames = 0; paintedOrient = 0; }
  bool landscapeClock = clocking && clockOrient != 0;

  static bool wasClocking = false;
  static bool wasLandscape = false;
  if (clocking != wasClocking || landscapeClock != wasLandscape) {
    if (clocking && !landscapeClock) characterSetPeek(true);
    else applyDisplayMode();
    characterInvalidate();
    if (buddyMode) buddyInvalidate();
    wasClocking = clocking;
    wasLandscape = landscapeClock;
  }
  if (clocking) {
    uint8_t dow = clockDow();
    bool weekend = (dow == 0 || dow == 6);
    bool friday  = (dow == 5);

    uint8_t h = _clkTm.hours;
    if (h >= 1 && h < 7)             activeState = P_SLEEP;
    else if (weekend)                activeState = (now/8000 % 6 == 0) ? P_HEART : P_SLEEP;
    else if (h < 9)                  activeState = (now/6000 % 4 == 0) ? P_IDLE  : P_SLEEP;
    else if (h == 12)                activeState = (now/5000 % 3 == 0) ? P_HEART : P_IDLE;
    else if (friday && h >= 15)      activeState = (now/4000 % 3 == 0) ? P_CELEBRATE : P_IDLE;
    else if (h >= 22 || h == 0)      activeState = (now/7000 % 3 == 0) ? P_DIZZY : P_SLEEP;
    else                             activeState = (now/10000 % 5 == 0) ? P_SLEEP : P_IDLE;
  }

  static uint32_t lastPasskey = 0;
  uint32_t pk = blePasskey();
  if (pk && !lastPasskey) { wake(); playSound(Snd::Apply); }
  lastPasskey = pk;

  if (napping || screenOff || landscapeClock) {
    // skip sprite render — face-down, powered off, or landscape clock
    // (which draws direct-to-LCD below)
  } else if (buddyMode) {
    buddyTick(activeState);
  } else if (characterLoaded()) {
    characterSetState(activeState);
    characterTick();
  } else {
    const Palette& p = characterPalette();
    spr.fillSprite(p.bg);
    spr.setTextColor(p.textDim, p.bg);
    spr.setTextSize(1);
    if (xferActive()) {
      uint32_t done = xferProgress(), total = xferTotal();
      spr.setCursor(8, 90);
      spr.print("installing");
      spr.setCursor(8, 102);
      spr.printf("%luK / %luK", done/1024, total/1024);
      int barW = W - 16;
      spr.drawRect(8, 116, barW, 8, p.textDim);
      if (total > 0) {
        int fill = (int)((uint64_t)barW * done / total);
        if (fill > 1) spr.fillRect(9, 117, fill - 1, 6, p.body);
      }
    } else {
      spr.setCursor(8, 100);
      spr.print("no character loaded");
    }
  }
  // Touch targets are rebuilt with the frame: the whole panel is tappable
  // ("tap the buddy" == "A") and the overlays register their own rows on top,
  // which win because hotHit() walks back to front. This happens on every
  // branch, not just the buddy one: if the clock screen left the registry
  // alone, the last normal frame's approve/deny rects would still be live
  // under a screen that shows no buttons at all.
  hotReset();
  hotAdd(0, 0, W, H, HIT_ART);
  if (landscapeClock) {
    drawClock();
  } else if (!napping && !screenOff) {
    if (blePasskey()) drawPasskey();
    else if (clocking) drawClock();
    else if (displayMode == DISP_INFO) drawInfo();
    else if (displayMode == DISP_PET) drawPet();
    else if (settings().hud) { drawHUD(); drawProviderBadge(); drawActivityLamps(now); }
    if (resetOpen) drawReset();
    else if (settingsOpen) drawSettings();
    else if (menuOpen) drawMenu();
    spr.pushSprite(0, 0);
  }

  // Face-down nap: dim immediately, pause animations, accumulate sleep time.
  // Skipped during approval — you're holding it to read, not sleeping it.
  // Exit needs sustained not-down so IMU noise at the threshold doesn't
  // bounce brightness between 8 and full every few frames.
  static int8_t faceDownFrames = 0;
  if (!inPrompt) {
    bool down = isFaceDown();
    if (down)       { if (faceDownFrames < 20) faceDownFrames++; }
    else            { if (faceDownFrames > -10) faceDownFrames--; }
  }

  if (!napping && faceDownFrames >= 15) {
    napping = true;
    napStartMs = now;
    boardSetBrightness(8);
    dimmed = true;
  } else if (napping && faceDownFrames <= -8) {
    napping = false;
    statsOnNapEnd((now - napStartMs) / 1000);
    statsOnWake();
    wake();
  }

  // millis() not the cached `now`: wake() runs after `now` is captured,
  // so now - lastInteractMs underflows when a button is held → flicker.
  // No auto-off on USB power — clock face wants to stay visible while charging.
  if (!screenOff && !inPrompt && !_onUsb
      && millis() - lastInteractMs > SCREEN_OFF_MS) {
    boardLcdSleep(true);
    screenOff = true;
  }

  delay(screenOff ? 100 : 16);
}
