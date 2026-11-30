#include "sounds.h"
#include <stdio.h>
#include <LittleFS.h>
#include <M5Unified.h>
#include "board.h"
#include "character.h"
#include "stats.h"

namespace {

struct Entry {
  const char* file;   // <character>/sounds/<file>
  uint16_t toneHz;    // what this device did before the pack shipped a sound
  uint16_t toneMs;
  uint8_t* buf;
  uint32_t len;
  // 0 = not looked for yet, 1 = ready, 2 = unavailable. One filesystem attempt
  // per sound: these fire from the input path, and a pack that lacks a given
  // file must not pay an open() every time a menu cursor moves.
  uint8_t state;
};

// Order and names must match enum Snd (sounds.h) and SOUNDS in prep_sounds.py.
Entry g[] = {
  {"prompt.wav",  1200,  80, nullptr, 0, 0},  // the arrival chirp it used to be
  {"timeout.wav",  700,  60, nullptr, 0, 0},  // no cue existed for this before
  {"approve.wav", 2400,  60, nullptr, 0, 0},
  {"deny.wav",     600,  60, nullptr, 0, 0},
  {"move.wav",    1800,  30, nullptr, 0, 0},
  {"apply.wav",   2400,  30, nullptr, 0, 0},
  {"arm.wav",     1400,  60, nullptr, 0, 0},
  {"wipe.wav",     800, 200, nullptr, 0, 0},
};
static_assert((int)Snd::COUNT_ == sizeof(g) / sizeof(g[0]),
              "enum Snd and the sound table have drifted apart");

uint32_t resident = 0;

bool load(Entry& e) {
  const char* base = characterPath();
  if (!base || !base[0]) return false;
  char path[80];
  snprintf(path, sizeof(path), "%s/sounds/%s", base, e.file);
  File f = LittleFS.open(path, "r");
  if (!f) return false;
  const uint32_t n = f.size();
  if (!n) { f.close(); return false; }
  if (resident + n > BOARD_SOUND_CACHE) {
    Serial.printf("[snd] %s: %luB will not fit the %luB cache, tone instead\n",
                  e.file, (unsigned long)n, (unsigned long)BOARD_SOUND_CACHE);
    f.close();
    return false;
  }
  // The buffer is handed to the speaker task and read asynchronously, so it is
  // never freed while it might still be playing -- resident for the session,
  // which is what the budget above is for.
  uint8_t* buf = (uint8_t*)boardAllocSound(n);
  if (!buf) { f.close(); return false; }
  const int rd = f.read(buf, n);
  f.close();
  if (rd != (int)n) { boardFreeSound(buf); return false; }
  e.buf = buf; e.len = n; resident += n;
  Serial.printf("[snd] %s: %luB\n", e.file, (unsigned long)n);
  return true;
}

} // namespace

void playSound(Snd id) {
  if (!settings().sound) return;
  const unsigned i = (unsigned)id;
  if (i >= sizeof(g) / sizeof(g[0])) return;
  Entry& e = g[i];
  if (e.state == 0) e.state = load(e) ? 1 : 2;

  if (e.state == 1) {
    // repeat=1, not 0: zero means loop forever in this API. stop_current=true
    // so a new event preempts the sound it follows -- that is what the tones
    // did when a key was held down, and it is also the only mode that cannot
    // leave loop() waiting on a free channel.
    if (M5.Speaker.playWav(e.buf, e.len, 1, -1, true)) return;
    // Refused (header it dislikes, no free channel). The event still has to be
    // audible, and a buffer that fails once must not be retried per keypress.
    Serial.printf("[snd] %s: speaker refused it\n", e.file);
    e.state = 2;
  }
  M5.Speaker.tone(e.toneHz, e.toneMs);
}
