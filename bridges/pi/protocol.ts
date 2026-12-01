/**
 * Buddy wire protocol: constants, payload types, and encoders that respect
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
export const MAX_ENTRIES = 12;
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

/** Snapshot the bridge pushes on every change and as a ~10s keepalive. */
export interface Snapshot {
  total: number;
  running: number;
  waiting: number;
  /** Drives the device's "celebrate" face; not in REFERENCE.md but the firmware reads it (src/data.h:96). */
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
   * last few responses (see BuddyBridge.noteResponseSpeed). Omitted until a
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
   * Provider allowance or balance, from the usage protocol on pi's event bus.
   * Omitted when there is no such service in this session, which is the normal
   * state of things and not an error: no service, no row.
   */
  usage?: UsageInfo;
  prompt?: Prompt;
}

export type Phase = "prefill" | "decode";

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

export interface Prompt {
  id: string;
  tool: string;
  hint: string;
  /**
   * Label for the session that is asking, so a person with several pi windows
   * open knows whose `rm` they are approving from across the room. Optional:
   * a bridge that sends none leaves the approval line as it always looked.
   */
  tag?: string;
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

/** Device -> bridge permission decision (src/main.cpp BtnA/BtnB handlers). */
export interface PermissionDecision {
  cmd: "permission";
  id: string;
  decision: "once" | "deny";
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
  const usage = snapshot.usage ? clampUsage(snapshot.usage) : undefined;
  // An empty list and no usage at all are the same message, and it is "no rows":
  // sending `{"meters":[]}` would have the firmware clear a row it was already not
  // showing, at the cost of a field on every snapshot forever after.
  if (usage) clamped.usage = usage;
  if (snapshot.prompt) {
    clamped.prompt = {
      id: truncateBytes(snapshot.prompt.id, MAX_PROMPT_ID_BYTES),
      tool: truncateBytes(oneLine(snapshot.prompt.tool), MAX_PROMPT_TOOL_BYTES),
      hint: truncateBytes(oneLine(snapshot.prompt.hint), MAX_PROMPT_HINT_BYTES),
    };
    // Omit rather than send "": an empty tag and no tag should not be two
    // different things on the wire, and the device clears its field on absent.
    const tag = sanitizeTag(snapshot.prompt.tag ?? "");
    if (tag) clamped.prompt.tag = tag;
  }
  return clamped;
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
