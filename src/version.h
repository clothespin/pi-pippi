#pragma once

// The release stamp, printed on the first line of the boot log.
//
// This exists because "what is on this panel right now?" was otherwise unanswerable:
// the board gets flashed from whatever the tree happens to hold, and a desk pet runs
// headless, so a stale build is only ever discovered by noticing that something you
// fixed is still broken. One line in the log settles it before any measurement built
// on the firmware is trusted.
//
// scripts/release.sh is what writes this. It bumps this line and the bridge's
// package.json together, and its --check fails the release if the two ever disagree --
// a bridge and a panel that think they are different releases is exactly the pair of
// bug reports that wastes a week.
#define BUDDY_VERSION "0.1.0"
