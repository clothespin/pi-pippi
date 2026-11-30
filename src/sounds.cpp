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

// M5Unified squares the master volume and squares the channel volume on top of
// it (Speaker_Class.inl: `volume = magnification * _master_volume * _master_volume`
// and then `tmp = ch_info->volume; tmp *= tmp`), and _master_volume defaults to
// 64 of 255. A sample normalised to -16 LUFS therefore reaches the amp at about a
// sixteenth of its amplitude -- not quiet on the Core2, absent. The tone() that
// this file falls back to is a full-scale square wave, which is why the default
// looks harmless until you ship an actual recording, and why the device played
// the clip, verified the header, and stayed inaudible.
//
// 128 is four times the default amplitude, +12dB. The law is quadratic, so the
// next step up from here is 181 (+6dB), not 256; if a pack ever ships hot enough
// to wince, that is the number to move and not the pack.
//
// 90 after listening to it on a desk: a Core2 driven to 128 is not a
// notification, it is an announcement. The speaker task squares the raw 0-255
// byte (Speaker_Class.inl: magnification * _master_volume * _master_volume), so
// halving the amplitude from 128 is 128/√2 = 90 -- a 6dB step, which is about
// half as loud to a person. Moving along this curve rather than re-rendering a
// quieter pack is also what keeps the fallback tones and the samples in the same
// balance, since both go through the same master.
constexpr uint8_t MASTER_VOLUME = 90;

// Tones get a channel of their own, at the volume that leaves them exactly where
// they always were: the old loudness was master 64 x channel 255, and holding
// that product while doubling the master needs 64*255/128 = 127.5. Without this
// the fix below would put every fallback beep 12dB louder than the device the
// README already calls loud.
constexpr int     TONE_CHANNEL  = 1;
constexpr uint8_t TONE_VOLUME   = 128;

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
  // Once, before anything can be heard. setVolume() only stores a byte that the
  // speaker task reads per mix, so it is safe here rather than at boot, and
  // doing it here means the speaker is configured by the only file that uses it.
  static bool voiced = false;
  if (!voiced) {
    voiced = true;
    M5.Speaker.setVolume(MASTER_VOLUME);
    M5.Speaker.setChannelVolume(TONE_CHANNEL, TONE_VOLUME);
  }
  const unsigned i = (unsigned)id;
  if (i >= sizeof(g) / sizeof(g[0])) return;
  Entry& e = g[i];
  if (e.state == 0) e.state = load(e) ? 1 : 2;

  if (e.state == 1) {
    // repeat=1, not 0: zero means loop forever in this API. stop_current=true
    // so a new event preempts the sound it follows -- that is what the tones
    // did when a key was held down, and it is also the only mode that cannot
    // leave loop() waiting on a free channel. Channel 0 explicitly rather than
    // -1, so a clip never lands on the tone channel and inherits its discount;
    // the cost is that a tone already sounding can overlap the clip it follows
    // instead of being cut short by it, and those tones are 30-200ms.
    if (M5.Speaker.playWav(e.buf, e.len, 1, 0, true)) return;
    // Refused (header it dislikes, no free channel). The event still has to be
    // audible, and a buffer that fails once must not be retried per keypress.
    Serial.printf("[snd] %s: speaker refused it\n", e.file);
    e.state = 2;
  }
  M5.Speaker.tone(e.toneHz, e.toneMs, TONE_CHANNEL);
}
