#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
#include "ble_bridge.h"
#include "xfer.h"

// Which half of a response the bridge says the model is in, for the status
// LED's two breathing rates. A byte-sized enum rather than the wire's strings:
// the LED has two periods to choose between and nothing else to ask.
enum : uint8_t { PHASE_NONE = 0, PHASE_PREFILL, PHASE_DECODE };

struct TamaState {
  uint8_t  sessionsTotal;
  uint8_t  sessionsRunning;
  uint8_t  sessionsWaiting;
  bool     recentlyCompleted;
  uint32_t tokensToday;
  // Context window pressure, 0-100 percent. ctxKnown stays false until a
  // bridge that knows the field sends it, or the moment the link drops: the
  // gauge then reads "n/a" instead of an empty bar, which would look like an
  // untouched window.
  uint8_t  ctxPct;
  bool     ctxKnown;
  // Generation speed in tokens/second, from the bridge's own timing of the
  // model's stream: prefill is the prompt read, decode is the answer written.
  // Zero means never measured -- the rows print "n/a", because 0/s would be a
  // number about a machine that is not there at all. Capped on parse so the
  // widest possible value still fits the stats column on the narrowest panel.
  uint16_t prefillTps;
  uint16_t decodeTps;
  // Which half of a response the bridge says the model is in right now, for the
  // status LED's two breathing rates. PHASE_NONE for an older bridge, which is
  // why the LED falls back to the slow cycle rather than going dark.
  uint8_t  phase;

  // ---------------------------------------------------------------------
  // What the account has left, one row per counter the provider reports.
  //
  // A list because a subscription is not one number: Claude has a five-hour
  // window, a seven-day window and a second seven-day window scoped to one model
  // family, and a single gauge would have to average things that reset on
  // different clocks to show them. Each row carries the short tag the bridge
  // derived from the window's length ("5h", "7d", "7d*"), which is the only thing
  // on the panel telling these apart.
  //
  // Absent means the session has no usage service, and no rows are drawn: a blank
  // bar would read as an exhausted account, which is the one thing worse than
  // saying nothing.
  // ---------------------------------------------------------------------
  static const uint8_t USAGE_MAX = 3;
  struct UsageMeter {
    char     tag[7];      // ASCII, from the bridge; the field's whole alphabet
    uint8_t  pct;         // percent left, valid when hasPct
    bool     hasPct;
    uint32_t leftMinor;   // money, minor units, valid when hasLeft
    uint32_t usedMinor;
    bool     hasLeft, hasUsed;
    char     cur[4];      // three-letter currency, empty when unknown
  };
  uint8_t     usageCount;
  UsageMeter  usage[USAGE_MAX];
  // Below this percentage a bar blinks. Ships 5; the bridge sends it only when the
  // person running it chose something else, so the ordinary wire says nothing and
  // this default stands.
  uint8_t     usageLowPct;
  // False until a report arrives, so a panel that has never been told shows no
  // rows rather than three empty ones.
  bool        usageKnown;

  uint32_t lastUpdated;
  char     msg[24];
  bool     connected;
  // Transcript for the home screen's pane, in the wire's order: index 0 is the
  // newest line (REFERENCE.md "entries"). TRANSCRIPT_MAX is how far back the pane
  // can be scrolled; what fits on screen at a time is a layout question (drawHUD),
  // and when the wrapped lines overflow the display buffer it is the oldest rows
  // that go. 92 bytes per line because the bridge truncates to 80 plus a "HH:MM "
  // stamp and a NUL, and a longer line is the protocol's problem, not the copy's.
  //
  // The name is spelled out because a short one is not available: `LINE_MAX` is a
  // numeric macro somewhere in the Arduino/M5 include closure, so declaring it here
  // reads as `static const uint8_t 40 = 12;` to the compiler.
  static const uint8_t TRANSCRIPT_MAX = 14;
  char     lines[TRANSCRIPT_MAX][92];
  uint8_t  nLines;
  uint16_t lineGen;          // bumps when lines change — lets UI reset scroll
  char     promptId[40];     // pending permission request ID; empty = no prompt
  char     promptTool[20];
  char     promptHint[44];
  // Which pi session is asking, as short a label as the bridge could think of.
  // Optional on the wire -- an older bridge omits it and the approval screen
  // simply has no tag -- and seven bytes because that is what fits on the
  // approve line beside "approve? 12s" on a 240px panel. ASCII by contract, so
  // the length is both a character count and a byte count.
  char     promptTag[8];
  // Who is answering, as a badge key: the wire's `provider`, lowercase and stripped
  // of punctuation by the bridge, so this is compared byte for byte against the
  // table in provider_badges.h. Sixteen because the bridge clamps to fifteen and the
  // sixteenth has to be free for the terminator; the key is also what a hashed
  // fallback square is coloured from, so what is drawn is a function of this string
  // and nothing else.
  char     provider[16];
};

// ---------------------------------------------------------------------------
// Three modes, checked in priority order:
//   demo   → auto-cycle fake scenarios every 8s, ignore live data
//   live   → JSON arrived in the last 10s over USB or BT
//   asleep → no data, all zeros, "No Pi connected"
// ---------------------------------------------------------------------------

static uint32_t _lastLiveMs = 0;
static uint32_t _lastBtByteMs = 0;   // hasClient() lies; track actual BT traffic
static bool     _demoMode   = false;
static uint8_t  _demoIdx    = 0;
static uint32_t _demoNext   = 0;

// Each scenario describes the whole home screen, not just the counters: whose
// mark sits beside the pet, which half of a response the lamps say is in
// flight, and what the transcript pane is scrolling. `asking` additionally owns
// a prompt, which the panel can answer -- see dataDemoAnswer(). An empty
// `prov` means no mark, exactly as an absent `provider` means that on the wire
// (it does not mean "unchanged"), and one unlisted name (`llamaswap`) is in the
// rotation so the hashed square is demonstrated beside the real marks. Spelled
// as the bridge spells it: providerBadgeKey() lowercases and strips punctuation,
// so `llama-swap` on disk reaches the panel as `llamaswap` -- and the hue is
// computed from those hyphenless bytes. Hand the demo the hyphenated form and it
// lights the square a colour the real bridge can never produce: measured on the
// glass, `llamaswap` -> hue 303 rgb(184,70,178), `llama-swap` -> hue 136 green.
struct _Fake {
  const char* n;
  uint8_t     t, r, w;
  bool        c;
  uint32_t    tok;
  const char* prov;        // badge key, "" for none
  const char* ph;          // "prefill" | "decode" | NULL: which half is in flight
  const char* tool;        // asking only: the tool name the dialog shows large
  const char* hint;        // asking only: what it wants to run
  const char* lines[4];    // transcript newest first; NULL ends the list
};
static const _Fake _FAKES[] = {
  {"asleep",   0,0,0,false,      0, "",         NULL,       NULL,   NULL,
               {NULL}},
  {"one idle", 1,0,0,false,  12000, "anthropic",NULL,       NULL,   NULL,
               {"09:12 edit src/data.h", NULL}},
  {"busy",     4,3,0,false,  89000, "sglang",   "decode",   NULL,   NULL,
               {"09:31 bash cargo build --release --features demo",
                "09:30 read src/main.cpp", "09:29 edit src/data.h", NULL}},
  {"attention",2,1,1,false,  45000, "llamaswap","prefill", NULL,   NULL,
               {"09:44 waiting on a decision",
                "09:43 edit bridges/pi/bridge.ts", NULL}},
  {"completed",1,0,0,true,  142000, "openai",   NULL,       NULL,   NULL,
               {"09:52 done: tests green", "09:51 bash npm test", NULL}},
  {"asking",   1,1,1,false,  23000, "anthropic",NULL,       "bash",
               "git push origin main",
               {"09:58 needs a decision", NULL}},
};
static const uint8_t FAKE_N = sizeof(_FAKES) / sizeof(_FAKES[0]);

// Set when the panel answers the demo's prompt: there is no bridge to take the
// question off the screen, so the demo schedules its own clearance. The
// answered "approved" header gets this long to be read, then the prompt goes
// the way a bridge's next snapshot would clear it.
static uint32_t _demoAnswerAt = 0;

inline void dataSetDemo(bool on) {
  _demoMode = on;
  _demoAnswerAt = 0;
  // +8000, not millis(): the rotation steps when `now >= _demoNext`, so arming with
  // "now" showed scenario 0 for a single frame and skipped asleep entirely.
  if (on) { _demoIdx = 0; _demoNext = millis() + 8000; }
}
inline bool dataDemo() { return _demoMode; }

// Called from the same BtnA/BtnB handlers a live prompt runs through. Outside
// demo it does nothing -- a real bridge receives the permission command and is
// the only thing that can end the question.
inline void dataDemoAnswer() {
  if (_demoMode && !_demoAnswerAt) _demoAnswerAt = millis() + 2000;
}

inline bool dataConnected() {
  return _lastLiveMs != 0 && (millis() - _lastLiveMs) <= 30000;
}

inline bool dataBtActive() {
  // Desktop's idle keepalive is ~10s; give it 1.5x headroom.
  return _lastBtByteMs != 0 && (millis() - _lastBtByteMs) <= 15000;
}

inline const char* dataScenarioName() {
  if (_demoMode) return _FAKES[_demoIdx].n;
  if (dataConnected()) return dataBtActive() ? "bt" : "usb";
  return "none";
}

// Set true once the bridge sends a time sync — until then the RTC may
// hold whatever was on the coin cell (or 2000-01-01 if it lost power).
static bool _rtcValid = false;
inline bool dataRtcValid() { return _rtcValid; }

static void _applyJson(const char* line, TamaState* out) {
  JsonDocument doc;
  if (deserializeJson(doc, line)) return;
  if (xferCommand(doc)) { _lastLiveMs = millis(); return; }

  // Bridge sends {"time":[epoch_sec, tz_offset_sec]}; gmtime_r on the
  // adjusted epoch yields local components including weekday.
  JsonArray t = doc["time"];
  if (!t.isNull() && t.size() == 2) {
    time_t local = (time_t)t[0].as<uint32_t>() + (int32_t)t[1];
    struct tm lt; gmtime_r(&local, &lt);
    m5::rtc_time_t tm = { (int8_t)lt.tm_hour, (int8_t)lt.tm_min, (int8_t)lt.tm_sec };
    m5::rtc_date_t dt = { (int16_t)(lt.tm_year + 1900), (int8_t)(lt.tm_mon + 1),
                          (int8_t)lt.tm_mday, (int8_t)lt.tm_wday };
    M5.Rtc.setTime(tm);
    M5.Rtc.setDate(dt);
    extern uint32_t _clkLastRead;
    _clkLastRead = 0;   // force re-read so _clkDt and _rtcValid agree
    _rtcValid = true;
    _lastLiveMs = millis();
    return;
  }

  out->sessionsTotal     = doc["total"]     | out->sessionsTotal;
  out->sessionsRunning   = doc["running"]   | out->sessionsRunning;
  out->sessionsWaiting   = doc["waiting"]   | out->sessionsWaiting;
  out->recentlyCompleted = doc["completed"] | false;
  uint32_t bridgeTokens = doc["tokens"] | 0;
  if (doc["tokens"].is<uint32_t>()) statsOnBridgeTokens(bridgeTokens);
  out->tokensToday = doc["tokens_today"] | out->tokensToday;
  // Optional in the protocol: an older bridge omits it, so leave whatever the
  // last reading was rather than zeroing the gauge on every snapshot.
  if (doc["ctx"].is<uint32_t>()) {
    uint32_t ctxP = doc["ctx"];
    out->ctxPct   = (uint8_t)(ctxP > 100 ? 100 : ctxP);
    out->ctxKnown = true;
  }
  // Optional, like ctx: an older bridge omits the keys and the rows keep the
  // last reading they were given. 9999 t/s is four digits -- wide for any model
  // behind this bridge, narrow enough that the row cannot overrun the stats
  // column on a 240px panel.
  if (doc["prefill"].is<uint32_t>()) {
    uint32_t tps = doc["prefill"];
    out->prefillTps = tps > 9999 ? 9999 : (uint16_t)tps;
  }
  if (doc["decode"].is<uint32_t>()) {
    uint32_t tps = doc["decode"];
    out->decodeTps = tps > 9999 ? 9999 : (uint16_t)tps;
  }
  // The opposite of ctx above, and deliberately so. prefillTps and decodeTps
  // are history -- a speed you measured five minutes ago is still a speed --
  // while the phase is happening now: the bridge sends "prefill" or "decode"
  // only while a response is in flight, and omitting the key is how it says
  // there isn't one. A phase held past its turn would keep the status LED
  // breathing over a model that has stopped.
  const char* ph = doc["phase"];
  out->phase = !ph ? PHASE_NONE : strcmp(ph, "decode")  == 0 ? PHASE_DECODE
                       : strcmp(ph, "prefill") == 0 ? PHASE_PREFILL : PHASE_NONE;
  // Absent means no provider, which is the rule `phase` and `prompt` above both
  // state: the field is cleared, not held. A mark kept on after the session moved to
  // another provider -- or after the bridge that named it went away -- attributes a
  // turn to the wrong company, and a badge that is sometimes stale is worse than one
  // that is sometimes blank.
  if (const char* prov = doc["provider"]) {
    strncpy(out->provider, prov, sizeof(out->provider) - 1);
    out->provider[sizeof(out->provider) - 1] = 0;
  } else {
    out->provider[0] = 0;
  }
  // ---------------------------------------------------------------- usage
  //
  // Whole-array semantics: a snapshot either carries the rows it wants drawn or it
  // carries nothing at all, in which case the rows and the fact that we ever knew
  // both go. Holding on to the last reading would be holding on to a percentage of
  // someone's allowance that may have reset, on a screen that cannot say when.
  //
  // Nothing to draw is also how a bridge that has no usage service arrives, so the
  // whole block is ordinary and not an error path.
  out->usageCount  = 0;
  out->usageLowPct = 5;
  JsonObject usage = doc["usage"];
  if (!usage.isNull()) {
    // An explicit threshold, clamped into the range the blink can mean anything
    // in; 0 means never blink, which someone may genuinely want.
    uint32_t low = usage["low"] | 5;
    out->usageLowPct = (uint8_t)(low > 100 ? 100 : low);

    JsonArray meters = usage["meters"];
    for (JsonObject meter : meters) {
      if (out->usageCount >= TamaState::USAGE_MAX) break;
      TamaState::UsageMeter& u = out->usage[out->usageCount];
      memset(&u, 0, sizeof(u));

      // The tag is what tells two windows apart, so a meter without a usable one is
      // dropped rather than drawn anonymous: an unlabelled bar invites reading one
      // counter as another, which is the exact confusion the tags exist to prevent.
      if (const char* tag = meter["tag"]) {
        strncpy(u.tag, tag, sizeof(u.tag) - 1);
      }
      u.tag[sizeof(u.tag) - 1] = 0;
      if (u.tag[0] == 0) continue;

      if (meter["pct"].is<uint32_t>()) {
        uint32_t pct = meter["pct"];
        u.pct    = (uint8_t)(pct > 100 ? 100 : pct);
        u.hasPct = true;
      }
      if (meter["left"].is<uint32_t>()) { u.leftMinor = meter["left"]; u.hasLeft = true; }
      if (meter["used"].is<uint32_t>()) { u.usedMinor = meter["used"]; u.hasUsed = true; }
      if (const char* cur = meter["cur"]) {
        strncpy(u.cur, cur, sizeof(u.cur) - 1);
        u.cur[sizeof(u.cur) - 1] = 0;
      }
      // A meter with neither a percentage nor money has nothing to say.
      if (!u.hasPct && !u.hasLeft && !u.hasUsed) continue;
      out->usageCount++;
    }
  }
  out->usageKnown = out->usageCount > 0;

  const char* m = doc["msg"];
  if (m) { strncpy(out->msg, m, sizeof(out->msg)-1); out->msg[sizeof(out->msg)-1]=0; }
  JsonArray la = doc["entries"];
  if (!la.isNull()) {
    // The line that was newest before this snapshot, kept so the newest one after
    // it can be compared against. Entries arrive newest first, so that is lines[0].
    // What this must NOT do is compare a transcript line to `msg`: the two are
    // never equal -- entries carry a "HH:MM " stamp and msg does not -- so the
    // comparison came out true on every snapshot, and a keepalive every ten seconds
    // meant the transcript claimed to have changed forever, resetting the pane's
    // scroll back to the newest line under whoever was reading it.
    char prev0[sizeof(out->lines[0])];
    prev0[0] = 0;
    if (out->nLines > 0) memcpy(prev0, out->lines[0], sizeof(prev0));
    uint8_t n = 0;
    for (JsonVariant v : la) {
      if (n >= TamaState::TRANSCRIPT_MAX) break;
      const char* s = v.as<const char*>();
      strncpy(out->lines[n], s ? s : "", 91); out->lines[n][91]=0;
      n++;
    }
    if (n != out->nLines || (n > 0 && strcmp(out->lines[0], prev0) != 0)) {
      out->lineGen++;
    }
    out->nLines = n;
  }
  JsonObject pr = doc["prompt"];
  if (!pr.isNull()) {
    const char* pid = pr["id"]; const char* pt = pr["tool"]; const char* ph = pr["hint"];
    const char* ptg = pr["tag"];
    strncpy(out->promptId,   pid ? pid : "", sizeof(out->promptId)-1);   out->promptId[sizeof(out->promptId)-1]=0;
    strncpy(out->promptTool, pt  ? pt  : "", sizeof(out->promptTool)-1); out->promptTool[sizeof(out->promptTool)-1]=0;
    strncpy(out->promptHint, ph  ? ph  : "", sizeof(out->promptHint)-1); out->promptHint[sizeof(out->promptHint)-1]=0;
    // Absent means "this bridge does not name its sessions", not "the tag is
    // empty", so an older bridge that sends no tag still clears whatever the
    // last one left -- the tag must never outlive the prompt it belonged to.
    strncpy(out->promptTag, ptg ? ptg : "", sizeof(out->promptTag)-1);  out->promptTag[sizeof(out->promptTag)-1]=0;
  } else {
    out->promptId[0] = 0; out->promptTool[0] = 0; out->promptHint[0] = 0; out->promptTag[0] = 0;
  }
  out->lastUpdated = millis();
  _lastLiveMs = millis();
}

template<size_t N>
struct _LineBuf {
  char buf[N];
  uint16_t len = 0;
  void feed(Stream& s, TamaState* out) {
    while (s.available()) {
      char c = s.read();
      if (c == '\n' || c == '\r') {
        if (len > 0) { buf[len]=0; if (buf[0]=='{') _applyJson(buf, out); len=0; }
      } else if (len < N-1) {
        buf[len++] = c;
      }
    }
  }
};

static _LineBuf<1024> _usbLine, _btLine;

inline void dataPoll(TamaState* out) {
  uint32_t now = millis();

  _usbLine.feed(Serial, out);
  // BLE ring buffer is drained manually since it's not a Stream.
  while (bleAvailable()) {
    int c = bleRead();
    if (c < 0) break;
    _lastBtByteMs = millis();
    if (c == '\n' || c == '\r') {
      if (_btLine.len > 0) {
        _btLine.buf[_btLine.len] = 0;
        if (_btLine.buf[0] == '{') _applyJson(_btLine.buf, out);
        _btLine.len = 0;
      }
    } else if (_btLine.len < sizeof(_btLine.buf) - 1) {
      _btLine.buf[_btLine.len++] = (char)c;
    }
  }

  if (_demoMode) {
    // Answered: hold the frozen header for its two seconds, then move on. The
    // modulus is the array, so a scenario added to _FAKES cannot be skipped or
    // read out of bounds -- the old `% 5` silently did both as soon as the
    // list grew.
    if (_demoAnswerAt && now >= _demoAnswerAt) {
      _demoAnswerAt = 0;
      _demoIdx = (_demoIdx + 1) % FAKE_N;
      _demoNext = now + 8000;
    } else if (now >= _demoNext) {
      _demoIdx = (_demoIdx + 1) % FAKE_N;
      _demoNext = now + 8000;
    }
    const _Fake& s = _FAKES[_demoIdx];
    out->sessionsTotal=s.t; out->sessionsRunning=s.r; out->sessionsWaiting=s.w;
    out->recentlyCompleted=s.c; out->tokensToday=s.tok; out->lastUpdated=now;
    out->ctxKnown = false;   // nothing real to gauge
    out->prefillTps = 0;     // speeds belong to the session that produced them
    out->decodeTps  = 0;
    out->phase      = s.ph ? (strcmp(s.ph, "decode") == 0 ? PHASE_DECODE : PHASE_PREFILL)
                           : PHASE_NONE;
    out->connected = true;
    snprintf(out->msg, sizeof(out->msg), "demo: %s", s.n);

    // The pane: same rule _applyJson uses -- lineGen bumps only when the newest
    // line changed, so the scroll position is not thrown away by a snapshot that
    // says the same thing again.
    char prev0[sizeof(out->lines[0])];
    prev0[0] = 0;
    if (out->nLines > 0) memcpy(prev0, out->lines[0], sizeof(prev0));
    uint8_t n = 0;
    while (n < TamaState::TRANSCRIPT_MAX && s.lines[n]) {
      strncpy(out->lines[n], s.lines[n], sizeof(out->lines[0]) - 1);
      out->lines[n][sizeof(out->lines[0]) - 1] = 0;
      n++;
    }
    if (n != out->nLines || (n > 0 && strcmp(out->lines[0], prev0) != 0)) out->lineGen++;
    out->nLines = n;

    strncpy(out->provider, s.prov, sizeof(out->provider) - 1);
    out->provider[sizeof(out->provider) - 1] = 0;

    if (s.tool) {
      strncpy(out->promptId,   "demo",   sizeof(out->promptId) - 1);   out->promptId[sizeof(out->promptId)-1] = 0;
      strncpy(out->promptTool, s.tool,   sizeof(out->promptTool) - 1); out->promptTool[sizeof(out->promptTool)-1] = 0;
      strncpy(out->promptHint, s.hint,   sizeof(out->promptHint) - 1); out->promptHint[sizeof(out->promptHint)-1] = 0;
      strncpy(out->promptTag,  "demo",   sizeof(out->promptTag) - 1);  out->promptTag[sizeof(out->promptTag)-1] = 0;
    } else {
      // An absent prompt is not an unchanged prompt, on the wire or here.
      out->promptId[0] = 0; out->promptTool[0] = 0;
      out->promptHint[0] = 0; out->promptTag[0] = 0;
    }
    return;
  }

  out->connected = dataConnected();
  if (!out->connected) {
    out->sessionsTotal=0; out->sessionsRunning=0; out->sessionsWaiting=0;
    out->recentlyCompleted=false; out->lastUpdated=now;
    out->ctxKnown = false;   // no bridge: the gauge must not freeze at a stale fill
    out->prefillTps = 0;
    out->decodeTps  = 0;
    // ...but a phase does freeze badly here: with no bridge the model is not
    // reading or writing, so the light must not go on breathing it.
    out->phase      = PHASE_NONE;
    // The transcript and a pending question freeze worse than a gauge does, because
    // they are the two things that look like a conversation. Measured on a desk: the
    // machine running the bridge was powered off, and the pippi went on showing
    // yesterday's tool calls beside a permission request nobody was going to answer.
    // `inPrompt` is `promptId[0] && !responseSent`, so a prompt that outlives its
    // bridge holds the approval overlay up forever, keeps `inPrompt` true -- which is
    // what holds the nap and the screen-off rule back -- and leaves a decision on the
    // screen whose answer has nowhere to go. Nothing here keeps a copy of anything
    // the bridge cannot resend: it resends the transcript on every snapshot.
    //
    // lineGen moves once, on the transition. Bumping it every poll would reset the
    // pane's scroll and call wake() thirty times a minute, which is how a screen
    // that is supposed to darken on an idle desk never darkens.
    if (out->nLines != 0) { out->nLines = 0; out->lineGen++; }
    out->promptId[0] = 0; out->promptTool[0] = 0; out->promptHint[0] = 0; out->promptTag[0] = 0;
    strncpy(out->msg, "No Pi connected", sizeof(out->msg)-1);
    out->msg[sizeof(out->msg)-1]=0;
  }
}
