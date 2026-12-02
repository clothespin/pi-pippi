#include "pippi.h"
#include "pippi_common.h"
#include "board.h"
#include <M5Unified.h>
#include <string.h>

extern M5Canvas spr;

// Mirrors PersonaState in main.cpp
enum { B_SLEEP, B_IDLE, B_BUSY, B_ATTENTION, B_CELEBRATE, B_DIZZY, B_HEART };

// ──────────────── shared geometry ────────────────
// (W - 1) / 2 keeps the StickS3's existing 67 exactly and puts the
// Core2 pippi at 159, dead centre of its wider panel.
const int PIPPI_X_CENTER = (W - 1) / 2;
const int PIPPI_CANVAS_W = W;
const int PIPPI_Y_BASE   = 30;
const int PIPPI_Y_OVERLAY = 6;
const int PIPPI_CHAR_W   = 6;
const int PIPPI_CHAR_H   = 8;

// ──────────────── shared colors ────────────────
const uint16_t PIPPI_BG     = 0x0000;
const uint16_t PIPPI_HEART  = 0xF810;
const uint16_t PIPPI_DIM    = 0x8410;
const uint16_t PIPPI_YEL    = 0xFFE0;
const uint16_t PIPPI_WHITE  = 0xFFFF;
const uint16_t PIPPI_CYAN   = 0x07FF;
const uint16_t PIPPI_GREEN  = 0x07E0;
const uint16_t PIPPI_PURPLE = 0xA01F;
const uint16_t PIPPI_RED    = 0xF800;
const uint16_t PIPPI_BLUE   = 0x041F;

// ──────────────── shared rendering helpers ────────────────
// Render target indirection: defaults to the sprite, but can retarget to
// M5.Lcd for landscape clock mode (both inherit LovyanGFX). Coords stay
// fixed — species hardcode PIPPI_X_CENTER/PIPPI_Y_OVERLAY in their
// particle calls, so retargeting position would only move the body.
static LovyanGFX* _tgt = &spr;
// 2× on home screen, 1× in peek (PET/INFO) and landscape clock. Species
// art is space-padded to a fixed width for alignment at 1×; at 2× we trim
// and re-center per line so the padding doesn't push ink off-screen.
static uint8_t _scale = 1;

void pippiPrintLine(const char* line, int yPx, uint16_t color, int xOff) {
  int len = strlen(line);
  if (_scale > 1) {
    while (len && line[len-1] == ' ') len--;
    while (len && *line == ' ')       { line++; len--; }
  }
  int w = len * PIPPI_CHAR_W * _scale;
  int x = PIPPI_X_CENTER - w / 2 + xOff * _scale;
  _tgt->setTextColor(color, PIPPI_BG);
  _tgt->setCursor(x, yPx);
  for (int i = 0; i < len; i++) _tgt->print(line[i]);
}

void pippiPrintSprite(const char* const* lines, uint8_t nLines, int yOffset, uint16_t color, int xOff) {
  _tgt->setTextSize(_scale);
  int yBase = PIPPI_Y_BASE * _scale - (_scale - 1) * 14;
  for (uint8_t i = 0; i < nLines; i++) {
    pippiPrintLine(lines[i], yBase + (yOffset + i * PIPPI_CHAR_H) * _scale, color, xOff);
  }
}

// Species pass 1× coords (relative to PIPPI_X_CENTER / PIPPI_Y_OVERLAY);
// transform here so all 18 species files stay scale-agnostic.
void pippiSetCursor(int x, int y) {
  _tgt->setCursor(PIPPI_X_CENTER + (x - PIPPI_X_CENTER) * _scale, y * _scale);
}
void pippiSetColor(uint16_t fg)   { _tgt->setTextColor(fg, PIPPI_BG); }
void pippiPrint(const char* s)    { _tgt->setTextSize(_scale); _tgt->print(s); }

// ──────────────── species registry ────────────────
extern const Species CAPYBARA_SPECIES;
extern const Species DUCK_SPECIES;
extern const Species GOOSE_SPECIES;
extern const Species BLOB_SPECIES;
extern const Species CAT_SPECIES;
extern const Species DRAGON_SPECIES;
extern const Species OCTOPUS_SPECIES;
extern const Species OWL_SPECIES;
extern const Species PENGUIN_SPECIES;
extern const Species TURTLE_SPECIES;
extern const Species SNAIL_SPECIES;
extern const Species GHOST_SPECIES;
extern const Species AXOLOTL_SPECIES;
extern const Species CACTUS_SPECIES;
extern const Species ROBOT_SPECIES;
extern const Species RABBIT_SPECIES;
extern const Species MUSHROOM_SPECIES;
extern const Species CHONK_SPECIES;

static const Species* SPECIES_TABLE[] = {
  &CAPYBARA_SPECIES, &DUCK_SPECIES, &GOOSE_SPECIES, &BLOB_SPECIES,
  &CAT_SPECIES, &DRAGON_SPECIES, &OCTOPUS_SPECIES, &OWL_SPECIES,
  &PENGUIN_SPECIES, &TURTLE_SPECIES, &SNAIL_SPECIES, &GHOST_SPECIES,
  &AXOLOTL_SPECIES, &CACTUS_SPECIES, &ROBOT_SPECIES, &RABBIT_SPECIES,
  &MUSHROOM_SPECIES, &CHONK_SPECIES,
};
static const uint8_t N_SPECIES = sizeof(SPECIES_TABLE) / sizeof(SPECIES_TABLE[0]);
static uint8_t currentSpeciesIdx = 0;

// ──────────────── tick state ────────────────
static uint32_t tickCount  = 0;
static uint32_t nextTickAt = 0;
static const uint32_t TICK_MS = 200;

#include "stats.h"

void pippiInit() {
  tickCount = 0;
  nextTickAt = 0;
  uint8_t saved = speciesIdxLoad();
  if (saved < N_SPECIES) currentSpeciesIdx = saved;
}

void pippiSetSpeciesIdx(uint8_t idx) {
  if (idx < N_SPECIES) currentSpeciesIdx = idx;
}

void pippiSetSpecies(const char* name) {
  for (uint8_t i = 0; i < N_SPECIES; i++) {
    if (strcmp(SPECIES_TABLE[i]->name, name) == 0) {
      currentSpeciesIdx = i;
      return;
    }
  }
}

const char* pippiSpeciesName() {
  return SPECIES_TABLE[currentSpeciesIdx]->name;
}

uint8_t pippiSpeciesCount() { return N_SPECIES; }

uint8_t pippiSpeciesIdx() { return currentSpeciesIdx; }

void pippiNextSpecies() {
  currentSpeciesIdx = (currentSpeciesIdx + 1) % N_SPECIES;
  speciesIdxSave(currentSpeciesIdx);
}

// Only redraw when tickCount actually changes — animations run at TICK_MS
// (5 fps), the loop runs at 60 fps, and the redraw is identical between
// ticks. Gating saves ~12× the fillRect + sprite-print work. State changes
// also need a redraw even mid-tick so transitions appear instantly.
static uint8_t lastDrawnState = 0xFF;
static uint8_t lastDrawnSpecies = 0xFF;
void pippiInvalidate() { lastDrawnState = 0xFF; }

void pippiSetPeek(bool peek) {
  uint8_t s = peek ? 1 : 2;
  if (s == _scale) return;
  _scale = s;
  pippiInvalidate();
}

// One-shot render to an arbitrary TFT_eSPI surface (M5.Lcd for landscape
// clock). Bypasses tick gating and the sprite fillRect — caller owns
// clearing. Advances the frame counter so animation runs even when
// pippiTick is bypassed.
// Landscape clock callsite — always 1×.
void pippiRenderTo(LovyanGFX* tgt, uint8_t personaState) {
  uint8_t prevS = _scale; _scale = 1;
  if (personaState >= 7) personaState = B_IDLE;
  uint32_t now = millis();
  if ((int32_t)(now - nextTickAt) >= 0) { nextTickAt = now + TICK_MS; tickCount++; }
  LovyanGFX* prev = _tgt;
  _tgt = tgt;
  const Species* sp = SPECIES_TABLE[currentSpeciesIdx];
  if (sp->states[personaState]) sp->states[personaState](tickCount);
  _tgt = prev; _scale = prevS;
}

void pippiTick(uint8_t personaState) {
  uint32_t now = millis();
  bool ticked = false;
  if ((int32_t)(now - nextTickAt) >= 0) {
    nextTickAt = now + TICK_MS;
    tickCount++;
    ticked = true;
  }

  if (personaState >= 7) personaState = B_IDLE;
  if (!ticked && personaState == lastDrawnState
              && currentSpeciesIdx == lastDrawnSpecies) {
    return;
  }
  lastDrawnState = personaState;
  lastDrawnSpecies = currentSpeciesIdx;

  // Clear the whole render strip — at 2× the body reaches y≈126, at 1× ≈82.
  spr.fillRect(0, 0, PIPPI_CANVAS_W,
               (PIPPI_Y_BASE + 5 * PIPPI_CHAR_H + 12) * _scale, PIPPI_BG);

  const Species* sp = SPECIES_TABLE[currentSpeciesIdx];
  if (sp->states[personaState]) sp->states[personaState](tickCount);
}
