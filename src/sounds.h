#pragma once
#include <stdint.h>

// Event sounds, one id per meaning. Nothing here fires on a timer: every id is
// a transition the user cannot see with certainty (a request arrived, it went
// away, a destructive action is armed) or feedback for an action they took.
// The names and this order must match SOUNDS in tools/prep_sounds.py, which
// writes <character>/sounds/<lowercase name>.wav.
enum class Snd : uint8_t {
  Prompt,   // a permission request arrived from the desktop
  Timeout,  // a request went away without a decision from this device
  Approve,  // the user allowed the request
  Deny,     // the user refused it
  Move,     // selection moved / page turned
  Apply,    // an action was taken, a panel opened
  Arm,      // a destructive action is awaiting a second, confirming press
  Wipe,     // a destructive action was executed
  COUNT_
};

// Plays <character>/sounds/<name>.wav if the pack ships it, otherwise the
// tone() this build used before sounds existed -- so a pack that has none is
// exactly as loud and as informative as it was, never silent. Gated on the
// settings sound flag. Safe to call from loop(): the sample is read once,
// cached, and the request interrupts whatever is playing.
void playSound(Snd id);
