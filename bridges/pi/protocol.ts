/**
 * Pippi wire protocol: constants, payload types, and encoders that respect
 * the *device-side* buffer budgets.
 *
 * The budgets below are not style preferences. They come from the firmware, and
 * they are named by symbol rather than by line number: line numbers move whenever
 * a comment grows, and a stale one is worse than none.
 *
 *   data.h  TamaState::msg[24]        -> 23 UTF-8 bytes + NUL
 *   data.h  TamaState::TRANSCRIPT_MAX = 12 -> at most 12 entries, 91 bytes each,
 *                                        which is how far back the device's pane scrolls
 *   data.h  TamaState::promptId[40]   -> 39 bytes
 *   data.h  TamaState::promptTool[20] -> 19 bytes
 *   data.h  TamaState::promptHint[44] -> 43 bytes
 *   data.h  TamaState::promptTag[8]   -> 7 bytes, ASCII
 *   data.h  _LineBuf<1024>            -> a longer line is truncated
 *                                                by the device and the
 *                                                truncated JSON fails to
 *                                                parse, so it is dropped
 *   ble_bridge.cpp  RX_CAP = 2048     -> the BLE ring holds ~2 lines;
 *                                        flooding it drops bytes
 *
 * Everything this bridge sends goes through encodeLine(), which refuses to
 * emit a line the device cannot parse.
 */

// Nordic UART Service (see REFERENCE.md "Transport").
export const NUS_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
export const NUS_RX_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"; // bridge -> device
export const NUS_TX_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"; // device -> bridge

/** Device line buffer is 1024 bytes incl. NUL; keep headroom for the LF. */
export const MAX_LINE_BYTES = 1000;
/** REFERENCE.md: turn events larger than this are dropped by the bridge. */
export const MAX_TURN_BYTES = 4096;

export const MAX_MSG_BYTES = 23;
/**
 * The pane's depth: TRANSCRIPT_ROWS in board.h says how many lines the panel shows,
 * and this says how many the bridge is willing to send. They are the same number by
 * construction -- sending more would only mean the device drops them on the floor --
 * and fourteen of them still fit the line budget with ordinary entries, which is
 * what "a full pane of ordinary entries reaches the device whole" measures.
 */
export const MAX_ENTRIES = 14;
export const MAX_ENTRY_BYTES = 91;
export const MAX_PROMPT_ID_BYTES = 39;
export const MAX_PROMPT_TOOL_BYTES = 19;
export const MAX_PROMPT_HINT_BYTES = 43;
/**
 * Which pi session is asking, shown beside "approve? 12s" on the approval line.
 * Seven because that is what is left on a 240px panel once the timer is drawn,
 * and it is the device's field (src/data.h promptTag[8]) that decides it.
 */
export const MAX_PROMPT_TAG_BYTES = 7;
/**
 * A select question cycles on the device one option at a time; the list is a
 * handful of short labels, not a menu. Six is the ceiling the panel can draw
 * without becoming a list the human scrolls past instead of reads.
 */
export const MAX_PROMPT_OPTIONS = 6;
/** One option's label budget: the device draws options where the hint goes. */
export const MAX_PROMPT_OPTION_BYTES = 24;
/** A number's unit suffix is drawn beside the value; it is not a sentence. */
export const MAX_PROMPT_UNIT_BYTES = 8;
/**
 * The firmware that can draw a select or a number and answer with `choice` /
 * `value`. Until a release carries question kinds, the bridge keeps those
 * questions in the terminal rather than sending a panel a list it cannot
 * cycle. Bump with the firmware, and only with it.
 */
export const QUESTION_KINDS_MIN_FIRMWARE = "0.2.0";

/**
 * The badge key on the wire. Fifteen because the device stores it in a fixed
 * field (`char provider[16]` in src/data.h) and the last byte has to be free for
 * the terminator the parser assumes.
 *
 * Truncating here rather than there is what makes a fallback square's colour
 * stable: the firmware hashes the key it was sent, so if the device silently
 * chopped a long gateway name, the same gateway configured twice could be drawn
 * two colours by two builds of the bridge. Clamped in one place, hashed from what
 * arrived, reproducible with `python3 tools/make_badges.py --check-hash <key>`.
 */
export const MAX_PROVIDER_BYTES = 15;

/**
 * The oldest firmware release this bridge agrees to drive, as documented in
 * REFERENCE.md's Compatibility section: the handshake is the first `status`
 * ack after connect, and `version` is compared against this floor.
 *
 * 0.1.0 is the release that introduced `status.version` itself: older
 * firmware omits the field, and an omitted version is an unknown version --
 * warned about, never assumed compatible. Bump this only when a wire change
 * makes driving an older panel actually unsafe or silently wrong; additive
 * fields never raise the floor.
 */
export const MIN_FIRMWARE_VERSION = "0.1.0";

/**
 * Compares dotted `major.minor.patch` strings numerically, so "1.10.0" is
 * newer than "1.9.0" -- a string compare would insist otherwise. Non-numeric
 * or missing parts are not a version at all: null, which callers treat as
 * unknown rather than zero.
 */
export function compareVersions(a: string, b: string): number | null {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  if (pa.length !== 3 || pb.length !== 3 || [...pa, ...pb].some(Number.isNaN)) return null;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/**
 * The provider ids the firmware has art for, byte for byte the list published
 * as provider_badges.json by the pippi-m5stack repository's make_badges.py.
 * tests/provider.test.ts fails the two lists apart against the vendored
 * fixture, because a key the bridge invents and the device has never heard of
 * is drawn as a hash square and reads as a bug in the logo rather than a gap
 * in the roster.
 */
export const PROVIDER_BADGE_KEYS: readonly string[] = [
  "anthropic",
  "deepseek",
  "google",
  "huggingface",
  "lmstudio",
  "meta",
  "minimax",
  "mistral",
  "moonshot",
  "ollama",
  "openai",
  "qwen",
  "sglang",
  "strata",
  "vllm",
  "xai",
];

/**
 * Spellings that mean a provider on that list. The left-hand side is the spelling
 * after the same lowercasing and punctuation strip providerBadgeKey() applies, so
 * `openai-codex` arrives here as `openaicodex`.
 *
 * Every entry is a name pi or its user has been seen to report for somebody else:
 * `moonshotai` is what pi's own model catalog calls Moonshot, and Kimi is what it
 * sells under (docs/providers.md: "Kimi For Coding"); `openai-codex` appears in
 * pi's distribution; `gemini` is Google's brand and `GEMINI_API_KEY` its variable;
 * Qwen's two plan providers are both Qwen; `llama-server` is the binary a llama.cpp
 * user starts. A gateway that is not here -- openrouter, groq, cerebras -- is a
 * real answer and gets its own square, which is the truth: it is not Anthropic's
 * account, it is somebody's proxy.
 */
const PROVIDER_BADGE_ALIASES: Readonly<Record<string, string>> = {
  openaicodex: "openai",
  gemini: "google",
  googlevertexai: "google",
  googlegemini: "google",
  mistralai: "mistral",
  moonshotai: "moonshot",
  kimi: "moonshot",
  kimiforcoding: "moonshot",
  qwentokenplanteam: "qwen",
  qwentokenplanindividual: "qwen",
  hf: "huggingface",
  huggingface: "huggingface",
  lmstudioai: "lmstudio",
  llamaserver: "llamacpp",
  mlcllm: "mlc",
};

/**
 * The one key a badge is looked up by, from whatever the session's provider is
 * actually called: lower case, no punctuation, alias resolved, clamped to the wire
 * field. Returns undefined for nothing-to-draw, which is the same answer an empty
 * string gives and is sent as no field at all.
 *
 * The strip is not cosmetic. Two windows on the same server spelled `llama-swap`
 * and `llama_swap` have to be the same colour square, or the badge is a riddle
 * about how the user typed a config file instead of a fact about the model.
 */
export function providerBadgeKey(provider: string | null | undefined): string | undefined {
  if (!provider) return undefined;
  const cleaned = provider.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!cleaned) return undefined;
  const key = PROVIDER_BADGE_ALIASES[cleaned] ?? cleaned;
  return truncateBytes(key, MAX_PROVIDER_BYTES);
}

/** Snapshot the bridge pushes on every change and as a ~10s keepalive. */
export interface Snapshot {
  total: number;
  running: number;
  waiting: number;
  /** Drives the device's "celebrate" face; not in REFERENCE.md but the firmware reads it (pippi-m5stack src/data.h:96). */
  completed?: boolean;
  msg: string;
  entries: string[];
  tokens: number;
  tokens_today: number;
  /**
   * Context window in use, 0-100 percent, rendered as the pet's "ctx" gauge.
   * Omitted when pi cannot say: before a model is picked there is no window
   * size to divide by, and usage reads unknown straight after a compaction.
   * Absent is not the same as 0 — the firmware shows "n/a" rather than an
   * empty bar, so a fresh session and an unreported one stay distinguishable.
   */
  ctx?: number;
  /**
   * Generation speed, tokens per second, measured by the bridge:
   * `prefill` is prompt tokens divided by time-to-first-token, `decode` is
   * output tokens divided by streaming time. Both are rolling means over the
   * last few responses (see PippiBridge.noteResponseSpeed). Omitted until a
   * response has been timed, so the pet draws "n/a" rather than 0/s.
   */
  prefill?: number;
  decode?: number;
  /**
   * Which half of a response the model is in right now: `prefill` is reading
   * the prompt (waiting for the first token), `decode` is writing the answer.
   * The status LED breathes at two different rates for exactly this, so the
   * person across the room can tell "still thinking" from "answering".
   *
   * Transient by nature, so a snapshot that omits it means "no phase", not
   * "unchanged": the device clears its field on absent, the same rule the
   * prompt uses. A phase the device remembers after the turn ended would keep
   * the light breathing over a machine that has stopped working.
   */
  phase?: Phase;
  /**
   * A tool call that just finished: `tool_ok` when it returned, `tool_fail`
   * when it errored. The pet answers with one loop of `celebrate` or `dizzy`
   * — an edge, not a state, so a snapshot that omits it means "no new call",
   * exactly as an absent `phase` means nothing is in flight. The bridge clears
   * it after the snapshot that carries it, so a keepalive cannot re-fire the
   * gag; an older firmware ignores the key and keeps celebrating on
   * `completed`.
   */
  event?: ToolEvent;
  /**
   * Provider allowance or balance, from the usage protocol on pi's event bus.
   * Omitted when there is no such service in this session, which is the normal
   * state of things and not an error: no service, no row.
   */
  usage?: UsageInfo;
  /**
   * Who is answering: the badge key from providerBadgeKey(), the same list the
   * firmware has art for. The pet is drawn on the left of the home screen and the
   * provider's mark on the right, so a desk with three windows can see which one
   * is Opus without leaning over.
   *
   * Absent means "no provider", not "unchanged", the rule `phase` and `prompt`
   * document: a mark held on after the session moved to another provider would
   * attribute a turn to the wrong company, which is the one thing the badge is
   * there to get right. An id the firmware has no art for is not a reason to say
   * nothing -- it draws a square coloured from a hash of the key and the key's
   * initial, which is stable, distinctive, and honest about not being a logo.
   */
  provider?: string;
  prompt?: Prompt;
}

export type Phase = "prefill" | "decode";
export type ToolEvent = "tool_ok" | "tool_fail";

/**
 * What the other half of the desk costs, as the pet's usage rows.
 *
 * A list, because one account rarely has one counter: a Claude subscription has a
 * five-hour window, a seven-day window, and a second seven-day window scoped to one
 * model family, and a meter that quietly reduced those to a single percentage would
 * be reporting something the provider never said. Each meter carries the tag it is
 * drawn under, so a row reading `7d 41%` means that window and not the average of
 * everything the account happens to track.
 *
 * Two kinds of meter, because buying model time is done in two currencies of idea:
 *
 *   pct    a ceiling with a window: cells that are full straight after a reset and
 *          drain as it is spent. `pct` is what is *left*, which is the opposite of
 *          the "ctx" gauge above it.
 *   money  what is still there and what has gone, in minor units. Either half may
 *          be absent on its own, because an API key with no spending cap genuinely
 *          has a spend and no balance.
 *
 * Absent altogether is how "this session has no usage service" travels, and the
 * device draws no rows for it — the rows are not there to be wrong about.
 */
export interface UsageMeter {
  /** Drawn beside the bar, so a short tag is the whole label: "5h", "7d", "7d*". */
  tag: string;
  pct?: number;
  left?: number;
  used?: number;
  cur?: string;
}

export interface UsageInfo {
  /**
   * Tightest first: the meter most likely to be the reason the next request fails
   * belongs at the top, and a panel with room for two shows the two that matter.
   */
  meters: UsageMeter[];
  /**
   * Below this percentage a bar is not merely low but alarming, and the device
   * blinks it. Carried with the data rather than kept on the pet, because it is a
   * judgement about the account ("I am nervous at 5% of my weekly window") and the
   * settings screen is a dozen keypresses away from the desk where that is obvious.
   * Absent means the default.
   */
  low?: number;
}

/** What counts as alarming when nobody has said. */
export const USAGE_LOW_DEFAULT = 5;

/**
 * Meters per report on the wire. Three is what the widest panel has room for and
 * every provider seen so far stays under; the clamp exists so that a provider
 * inventing a fourth window cannot decide the height of the stats screen by itself.
 */
export const MAX_USAGE_METERS = 3;

/** Tag length in bytes, because it is drawn in a fixed field next to the bar. */
export const MAX_USAGE_TAG_BYTES = 6;

/**
 * Money on the wire is integer minor units. The ceiling is $999,999.99 because
 * the device holds it in a uint32, and an account that large is a conversation
 * to have with the provider's account manager rather than a number to draw on a
 * 240px panel; a bigger reading would be a provider reporting something the tool
 * has not thought about.
 */
export const MAX_MONEY_MINOR = 99_999_999;

/**
 * What a question on the device is asking, and how its answer comes back.
 *
 * `confirm` is the approval shape the protocol was built with, and the wire
 * keeps it that way: an absent `kind` is a confirm, so a v1 bridge and v1
 * firmware see exactly the bytes they always did. `select` and `number` are
 * the general questions a tool bridge can ask — choose among alternatives,
 * or settle on a value — and only firmware that knows them (see
 * QUESTION_KINDS_MIN_FIRMWARE) is ever sent one: an older panel would draw a
 * list it cannot cycle and answer with once/deny for it.
 */
export type PromptKind = "confirm" | "select" | "number";

export interface Prompt {
  id: string;
  kind?: PromptKind;
  tool: string;
  hint: string;
  /**
   * Label for the session that is asking, so a person with several pi windows
   * open knows whose `rm` they are approving from across the room. Optional:
   * a bridge that sends none leaves the approval line as it always looked.
   */
  tag?: string;
  /**
   * `select`: the alternatives, in cycle order. At least two survive the
   * clamp or the question degrades to a confirm — a list of one is a statement,
   * not a question.
   */
  options?: string[];
  /** `select`: where the device's cursor starts (0-based, clamped). */
  defaultIndex?: number;
  /** `number`: bounds, current value, increment, and a short suffix ("ms"). */
  min?: number;
  max?: number;
  value?: number;
  step?: number;
  unit?: string;
}

/** One-shot event for a finished turn (Anthropic-style content blocks). */
export interface TurnEvent {
  evt: "turn";
  role: "assistant";
  content: unknown[];
}

export interface DeviceAck {
  ack: string;
  ok?: boolean;
  n?: number;
  error?: string;
  data?: Record<string, unknown>;
}

/** Device -> bridge question decision (src/main.cpp BtnA/BtnB handlers). */
export interface PermissionDecision {
  cmd: "permission";
  id: string;
  /**
   * `once`/`deny` answer a confirm; `choice` answers a select with the
   * 0-based `index` the device settled on; `value` answers a number with the
   * `value` the device settled on. An older bridge only ever sees the first
   * two, and a decision that does not match the open question's kind is
   * ignored rather than guessed at.
   */
  decision: "once" | "deny" | "choice" | "value";
  index?: number;
  value?: number;
}

export function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Truncate to at most `maxBytes` UTF-8 bytes, never splitting a code point.
 * Adds "…" when anything was dropped, and the ellipsis is part of the budget.
 */
export function truncateBytes(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).length <= maxBytes) return value;
  if (maxBytes <= 0) return "";
  const ellipsis = "…";
  const ellipsisBytes = encoder.encode(ellipsis).length;
  if (maxBytes < ellipsisBytes) return "";
  let out = "";
  let bytes = 0;
  const limit = maxBytes - ellipsisBytes;
  for (const ch of value) {
    const size = encoder.encode(ch).length;
    if (bytes + size > limit) break;
    out += ch;
    bytes += size;
  }
  return out + ellipsis;
}

/**
 * A session tag as the panel can draw it: printable ASCII, at most `maxBytes` of
 * them. Not truncateBytes -- that appends "…", three UTF-8 bytes the device font
 * has no glyph for, and a tag is exactly the field that must never render as a
 * hole. Whitespace joins with a hyphen rather than vanishing, because "two wor"
 * still reads as two words while "twowo" reads as a typo. Non-ASCII is dropped
 * rather than transliterated (café -> caf), which is also why character count and
 * byte count agree here. Returns "" when nothing survives; the caller decides on a
 * fallback.
 */
export function sanitizeTag(value: string, maxBytes = MAX_PROMPT_TAG_BYTES): string {
  let out = "";
  for (const char of value.trim().replace(/\s+/g, "-")) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x21 || code > 0x7e) continue;
    if (out.length + 1 > maxBytes) break;
    out += char;
  }
  return out;
}

/** Collapse newlines/tabs and trim so a value fits on a 12px OLED line. */
export function oneLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/**
 * Tokens/second for the pet's speed rows: finite, positive, rounded. Zero and
 * negative become undefined rather than 0, because "never measured" and "infinitely
 * slow" must not render the same way. The ceiling is not a claim about hardware;
 * it keeps a nonsense sample inside the field width the device reserves.
 */
function rateOrUndefined(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(99_999, Math.round(value));
}

/** Normalise a snapshot so every field respects a device budget. */
export function clampSnapshot(snapshot: Snapshot): Snapshot {
  const clamped: Snapshot = {
    total: Math.max(0, Math.trunc(snapshot.total)),
    running: Math.max(0, Math.trunc(snapshot.running)),
    waiting: Math.max(0, Math.trunc(snapshot.waiting)),
    msg: truncateBytes(oneLine(snapshot.msg), MAX_MSG_BYTES),
    entries: snapshot.entries
      .slice(0, MAX_ENTRIES)
      .map((entry) => truncateBytes(oneLine(entry), MAX_ENTRY_BYTES)),
    tokens: Math.max(0, Math.trunc(snapshot.tokens)),
    tokens_today: Math.max(0, Math.trunc(snapshot.tokens_today)),
  };
  if (snapshot.completed !== undefined) clamped.completed = snapshot.completed;
  // Round and clamp: the gauge has ten cells and no use for a fraction, and a
  // provider that over-reports must not push the firmware past full.
  if (snapshot.ctx !== undefined && Number.isFinite(snapshot.ctx)) {
    clamped.ctx = Math.max(0, Math.min(100, Math.round(snapshot.ctx)));
  }
  // Tokens/second as integers, and only when there is a rate to report: a key
  // holding undefined would reach the pet as "present" and draw 0/s where the
  // device wants to show "n/a". The ceiling is absurdly generous on purpose --
  // it exists so a nonsense rate cannot blow the firmware's field width, not to
  // describe real hardware.
  const prefill = rateOrUndefined(snapshot.prefill);
  if (prefill !== undefined) clamped.prefill = prefill;
  const decode = rateOrUndefined(snapshot.decode);
  if (decode !== undefined) clamped.decode = decode;
  // Enumerated rather than passed through: the firmware switches on the string,
  // so a value it has never heard of must not reach it at all. Omitting is also
  // how "no phase" travels, which is why there is no else branch here.
  if (snapshot.phase === "prefill" || snapshot.phase === "decode") {
    clamped.phase = snapshot.phase;
  }
  // Enumerated like `phase`: the firmware switches on the string, and absent is
  // the only way to say "no call finished", so there is no else branch.
  if (snapshot.event === "tool_ok" || snapshot.event === "tool_fail") {
    clamped.event = snapshot.event;
  }
  const usage = snapshot.usage ? clampUsage(snapshot.usage) : undefined;
  // An empty list and no usage at all are the same message, and it is "no rows":
  // sending `{"meters":[]}` would have the firmware clear a row it was already not
  // showing, at the cost of a field on every snapshot forever after.
  if (usage) clamped.usage = usage;
  // Same rule, one step lower: an empty provider is no provider, and the device
  // clears its field on absent, so `"provider":""` would be a second way to spell
  // the thing the absent case already spells.
  if (snapshot.provider) {
    clamped.provider = truncateBytes(oneLine(snapshot.provider), MAX_PROVIDER_BYTES);
  }
  if (snapshot.prompt) {
    clamped.prompt = clampPrompt(snapshot.prompt);
  }
  return clamped;
}

/**
 * One prompt, within every budget the device has for one.
 *
 * The bridge clamps with this when a question is asked, so what the device
 * receives, what an answer is validated against, and what the terminal dialog
 * offers are the same three things. `kind` is sent only when it is not the
 * wire's default: an absent kind is a confirm, which is what keeps the v1
 * approval bytes v1 bytes.
 */
export function clampPrompt(prompt: Prompt): Prompt {
  const clamped: Prompt = {
    id: truncateBytes(prompt.id, MAX_PROMPT_ID_BYTES),
    tool: truncateBytes(oneLine(prompt.tool), MAX_PROMPT_TOOL_BYTES),
    hint: truncateBytes(oneLine(prompt.hint), MAX_PROMPT_HINT_BYTES),
  };
  if (prompt.kind === "select") {
    const options = clampPromptOptions(prompt.options);
    // A select with fewer than two usable options is a confirm wearing a
    // costume: it degrades to one rather than shipping a list the device
    // cannot cycle.
    if (options !== undefined) {
      clamped.kind = "select";
      clamped.options = options;
      if (typeof prompt.defaultIndex === "number" && Number.isFinite(prompt.defaultIndex)) {
        clamped.defaultIndex = Math.max(0, Math.min(options.length - 1, Math.round(prompt.defaultIndex)));
      }
    }
  } else if (prompt.kind === "number") {
    clamped.kind = "number";
    clampNumberFields(prompt, clamped);
  }
  // Omit rather than send "": an empty tag and no tag should not be two
  // different things on the wire, and the device clears its field on absent.
  const tag = sanitizeTag(prompt.tag ?? "");
  if (tag) clamped.tag = tag;
  return clamped;
}

/** Cleaned option labels, or undefined when fewer than two survive. */
function clampPromptOptions(options: unknown): string[] | undefined {
  if (!Array.isArray(options)) return undefined;
  const cleaned: string[] = [];
  for (const option of options) {
    if (typeof option !== "string") continue;
    const text = truncateBytes(oneLine(option), MAX_PROMPT_OPTION_BYTES);
    if (!text) continue;
    cleaned.push(text);
    if (cleaned.length >= MAX_PROMPT_OPTIONS) break;
  }
  return cleaned.length >= 2 ? cleaned : undefined;
}

/**
 * A number question's fields, finite and ordered.
 *
 * Integers only: the device draws a value and steps it, and a fraction is a
 * slider the panel cannot represent yet. An inverted or empty range is dropped
 * rather than fixed — a question with no bounds the bridge can vouch for is
 * the caller's to re-ask, not the clamp's to invent.
 */
function clampNumberFields(source: Prompt, target: Prompt): void {
  const finite = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  let min = finite(source.min);
  let max = finite(source.max);
  if (min !== undefined && max !== undefined && min >= max) {
    min = undefined;
    max = undefined;
  }
  if (min !== undefined) target.min = Math.round(min);
  if (max !== undefined) target.max = Math.round(max);
  const value = finite(source.value);
  if (value !== undefined) {
    const lo = target.min ?? Number.NEGATIVE_INFINITY;
    const hi = target.max ?? Number.POSITIVE_INFINITY;
    target.value = Math.round(Math.min(hi, Math.max(lo, value)));
  }
  const step = finite(source.step);
  if (step !== undefined && step >= 1) target.step = Math.round(step);
  const unit = typeof source.unit === "string" ? source.unit : undefined;
  if (unit) target.unit = truncateBytes(oneLine(unit), MAX_PROMPT_UNIT_BYTES);
}

/**
 * A tag that fits the field it is drawn in, in the alphabet that field can render.
 *
 * Not truncateBytes: that ends a shortened string with an ellipsis, and the tag is
 * drawn in six pixels of the panel's ASCII glyph set, where the ellipsis is a
 * different character than the one the sender had in mind. A tag should arrive
 * already short (normalisation derives them from window lengths); this is the
 * backstop for a provider that sends something else, and it must not make the string
 * harder to read on its way past.
 */
function clampTag(tag: string): string {
  const flat = oneLine(tag).replace(/[^ -~]/g, "");
  return flat.slice(0, MAX_USAGE_TAG_BYTES);
}

/**
 * The usage row's fields, validated on the way out rather than trusted on the way
 * in: the numbers come from a provider's HTTP response, reached through another
 * extension, and the firmware has a uint32 and a fixed-width row waiting at the
 * other end. A reading that cannot be drawn honestly is dropped, since a wrong
 * "5% left" is worse than no bar at all.
 */
function clampUsage(usage: UsageInfo): UsageInfo | undefined {
  const meters: UsageMeter[] = [];
  for (const meter of usage.meters ?? []) {
    // Built key by key so an unknown figure stays absent rather than arriving as an
    // explicit null the firmware would have to distinguish from zero.
    const out: UsageMeter = { tag: clampTag(meter.tag) };
    if (meter.pct !== undefined && Number.isFinite(meter.pct)) {
      // Round and clamp: the bar has ten cells, and a provider that over-reports
      // must not push the firmware past full.
      out.pct = Math.max(0, Math.min(100, Math.round(meter.pct)));
    }
    const money = (value: number | undefined): number | undefined =>
      value === undefined || !Number.isFinite(value) || value < 0
        ? undefined
        : Math.min(MAX_MONEY_MINOR, Math.round(value));
    const left = money(meter.left);
    const used = money(meter.used);
    if (left !== undefined) out.left = left;
    if (used !== undefined) out.used = used;
    // A currency that is not three uppercase letters would be drawn as garbage next
    // to a number, and a number with a garbage currency is a wrong number.
    if (meter.cur && /^[A-Z]{3}$/.test(meter.cur)) out.cur = meter.cur;
    // A meter with nothing to draw is not a row, and neither is one with nothing to
    // call itself: several windows arriving as identical unlabelled bars is worse
    // than the panel not showing usage at all, because it invites reading one as
    // another. A provider that reports a window we cannot name reports a window we
    // do not draw.
    if (out.tag.length === 0) continue;
    if (out.pct === undefined && left === undefined && used === undefined) continue;
    meters.push(out);
    if (meters.length >= MAX_USAGE_METERS) break;
  }
  if (meters.length === 0) return undefined;
  // Only a deliberate threshold travels: a report whose low is the default is the
  // same message as a report that says nothing, and the smaller wire is the one
  // where a field's absence never means two things.
  const low =
    usage.low === undefined || !Number.isFinite(usage.low)
      ? undefined
      : Math.max(0, Math.min(100, Math.round(usage.low)));
  return low === undefined || low === USAGE_LOW_DEFAULT ? { meters } : { meters, low };
}

/**
 * Serialise a snapshot, dropping transcript entries from the tail until the
 * line fits the device's 1024 byte line buffer. Entries are the only variable
 * bulk in a snapshot, so this always converges.
 */
export function encodeSnapshot(snapshot: Snapshot): string {
  let candidate = clampSnapshot(snapshot);
  let line = JSON.stringify(candidate);
  while (byteLength(line) > MAX_LINE_BYTES && candidate.entries.length > 0) {
    candidate = { ...candidate, entries: candidate.entries.slice(0, -1) };
    line = JSON.stringify(candidate);
  }
  return line;
}

/** Serialise a turn event, or null when it cannot be made to fit. */
export function encodeTurn(event: TurnEvent): string | null {
  const full = JSON.stringify(event);
  if (byteLength(full) > MAX_TURN_BYTES) return null;
  let content = event.content;
  let line = full;
  while (byteLength(line) > MAX_LINE_BYTES && content.length > 0) {
    // Prefer keeping the leading blocks: they carry the start of the reply.
    content = content.slice(0, -1);
    line = JSON.stringify({ ...event, content });
  }
  return byteLength(line) > MAX_LINE_BYTES ? null : line;
}

export function encodeLine(value: unknown): string {
  return JSON.stringify(value);
}

/** Parse one device -> bridge line; returns null for anything not JSON. */
export function parseDeviceLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Time sync, sent once per connect: REFERENCE.md "One-shot on connect".
 * The device computes local = epoch + offset, so offset is seconds *east* of
 * UTC for the bridge's local zone (PST -> -25200).
 */
export function timeSync(now: Date = new Date()): { time: [number, number] } {
  const epoch = Math.floor(now.getTime() / 1000);
  // `|| 0` normalises -0, which JSON would serialise as 0 but would make
  // strict equality tests in UTC environments fail.
  const offset = (-Math.floor(now.getTimezoneOffset() * 60) || 0) as number;
  return { time: [epoch, offset] };
}

/** Local midnight epoch for the daily token counter's reset boundary. */
export function localMidnightEpoch(now: Date = new Date()): number {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return Math.floor(start.getTime() / 1000);
}
