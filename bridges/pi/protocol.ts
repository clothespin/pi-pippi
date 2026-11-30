/**
 * Buddy wire protocol: constants, payload types, and encoders that respect
 * the *device-side* buffer budgets.
 *
 * The budgets below are not style preferences. They come from the firmware:
 *
 *   src/data.h:14   char msg[24]              -> 23 UTF-8 bytes + NUL
 *   src/data.h:16   char lines[8][92]         -> 8 entries, 91 bytes each
 *   src/data.h:19   char promptId[40]         -> 39 bytes
 *   src/data.h:20   char promptTool[20]       -> 19 bytes
 *   src/data.h:21   char promptHint[44]       -> 43 bytes
 *   src/data.h:27   char promptTag[8]         -> 7 bytes, ASCII
 *   src/data.h:145  _LineBuf<1024>            -> a longer line is truncated
 *                                                by the device and the
 *                                                truncated JSON fails to
 *                                                parse, so it is dropped
 *   src/ble_bridge.cpp:20  RX_CAP = 2048      -> the BLE ring holds ~2 lines;
 *                                                flooding it drops bytes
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
export const MAX_ENTRIES = 8;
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
  prompt?: Prompt;
}

export type Phase = "prefill" | "decode";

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
