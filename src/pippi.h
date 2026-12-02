#pragma once
#include <stdint.h>
#include <M5Unified.h>

// Multi-species ASCII pippi renderer. Each species lives in its own
// src/pippis/<name>.cpp file and exposes 7 state functions matching
// the PersonaState enum order: sleep, idle, busy, attention, celebrate,
// dizzy, heart.
void pippiInit();
void pippiTick(uint8_t personaState);
void pippiInvalidate();
void pippiRenderTo(LovyanGFX* tgt, uint8_t personaState);
void pippiSetSpecies(const char* name);
void pippiSetSpeciesIdx(uint8_t idx);
void pippiNextSpecies();
void pippiSetPeek(bool peek);
uint8_t pippiSpeciesIdx();
uint8_t pippiSpeciesCount();
const char* pippiSpeciesName();

// Per-species state function: takes the global tickCount and renders
// the pippi + any overlays for the current state into the shared sprite.
typedef void (*StateFn)(uint32_t t);

struct Species {
  const char* name;
  uint16_t bodyColor;
  StateFn states[7];   // index by PersonaState (0=sleep .. 6=heart)
};
