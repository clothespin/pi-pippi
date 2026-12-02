#pragma once
#include <stdint.h>

// Shared constants and helpers for pippi species files.
// Each species file (src/pippis/<name>.cpp) includes this header
// and defines its 7 state functions.

// Geometry — shared layout for all species
// The centre column and strip width come from the panel, so one table of
// species art serves the 135px StickS3 and the 320px Core2.
extern const int PIPPI_X_CENTER;
extern const int PIPPI_CANVAS_W;
extern const int PIPPI_Y_BASE;
extern const int PIPPI_Y_OVERLAY;
extern const int PIPPI_CHAR_W;
extern const int PIPPI_CHAR_H;

// Common colors species can use freely
extern const uint16_t PIPPI_BG;
extern const uint16_t PIPPI_HEART;
extern const uint16_t PIPPI_DIM;
extern const uint16_t PIPPI_YEL;
extern const uint16_t PIPPI_WHITE;
extern const uint16_t PIPPI_CYAN;
extern const uint16_t PIPPI_GREEN;
extern const uint16_t PIPPI_PURPLE;
extern const uint16_t PIPPI_RED;
extern const uint16_t PIPPI_BLUE;

// Print one line centered around PIPPI_X_CENTER, optionally x-offset.
void pippiPrintLine(const char* line, int yPx, uint16_t color, int xOff = 0);

// Print N-line sprite block. yOffset is added to PIPPI_Y_BASE for the top row.
void pippiPrintSprite(const char* const* lines, uint8_t nLines, int yOffset, uint16_t color, int xOff = 0);

// Set sprite text color directly + cursor (for ad-hoc particle drawing).
void pippiSetCursor(int x, int y);
void pippiSetColor(uint16_t fg);
void pippiPrint(const char* s);
