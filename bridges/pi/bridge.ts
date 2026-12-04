/**
 * PippiBridge: the pi-side brain of the integration.
 *
 * It owns nothing about Bluetooth (see transport.ts) and nothing about pi's
 * event names (see index.ts). In between it keeps a session model, renders it
 * into the agent-neutral snapshot the firmware expects, and brokers
 * permission prompts so a button press on the device can allow or block a pi
 * tool call.
 *
 * Design notes worth knowing before editing:
 *  - The firmware stores ONE prompt at a time (src/data.h:19-21), so approval
 *    requests are queued and answered sequentially even though pi may
 *    preflight several tool calls in one turn.
 *  - Snapshots are coalesced (min interval) because the device's BLE RX ring
 *    is 2048 bytes (src/ble_bridge.cpp:20); a state change per token would
 *    overflow it. A 10s keepalive guarantees the device's 30s liveness check.
 *  - Every send goes through protocol.ts so no line can exceed the device's
 *    1024 byte line buffer.
 */

import {
  DEFAULT_POLICY,
  isLegacyPolicy,
  parsePolicy,
  type ApprovalPolicy,
} from "./approvals.ts";
import {
  type PermissionDecision,
  type Phase,
  type Prompt,
  type PromptKind,
  type Snapshot,
  type ToolEvent,
  type TurnEvent,
  type UsageInfo,
  clampPrompt,
  clampSnapshot,
  compareVersions,
  encodeLine,
  encodeSnapshot,
  encodeTurn,
  localMidnightEpoch,
  oneLine,
  providerBadgeKey,
  timeSync,
  truncateBytes,
  MAX_ENTRIES,
  MIN_FIRMWARE_VERSION,
  QUESTION_KINDS_MIN_FIRMWARE,
} from "./protocol.ts";
import { ClaimBoard, type Verdict } from "./claims.ts";
import type { BridgeTransport, ScanResult, TransportState } from "./transport.ts";

export type { ApprovalPolicy };

export type ApprovalOutcome = "once" | "deny" | "timeout" | "unavailable";

/**
 * The general question vocabulary: the approval plumbing is one instance of
 * it. A tool bridge asks whatever it needs answered — yes/no, a choice among
 * alternatives, a number — through `requestQuestion`, and the same claim,
 * queue, device/terminal race, and timeout settle the answer. `confirm` is
 * the approval shape; on the wire it stays the absent `kind` (protocol.ts),
 * so nothing about approvals changed for the device.
 */
export type QuestionKind = PromptKind;

export type QuestionAnswer =
  | { kind: "confirm"; approved: boolean }
  | { kind: "select"; index: number }
  | { kind: "number"; value: number };

export type QuestionResult =
  | { outcome: "answered"; answer: QuestionAnswer }
  | { outcome: "timeout" }
  | { outcome: "unavailable"; why?: string };

export interface QuestionRequest {
  /** Defaults to "confirm". */
  kind?: QuestionKind;
  /** Short label: the device's tool line (19 bytes) and the terminal title seed. */
  tool: string;
  /** One line: the device's hint (43 bytes) and the terminal message seed. */
  hint: string;
  /** Terminal-only second paragraph; the device never sees it. */
  detail?: string;
  /** The confirm "Why:" line — what the question is about. Terminal only. */
  risk?: string;
  /** `select`: the alternatives, clamped to what the device can cycle. */
  options?: string[];
  /** `select`: where the device's cursor starts. */
  defaultIndex?: number;
  /** `number`: bounds, current value, integer increment, short unit suffix. */
  min?: number;
  max?: number;
  value?: number;
  step?: number;
  unit?: string;
  /** Explicit terminal title; the default is kind-shaped. */
  title?: string;
  id?: string;
  /** Abandoned question — resolves as "unavailable". */
  signal?: AbortSignal;
  /**
   * Terminal dialog raced against the device (confirm), or asked alone when
   * the firmware cannot render the kind. First answer wins; the loser is
   * dismissed via the abort signal. Resolve null for "dismissed without an
   * answer" so neither side invents a decision.
   */
  localPrompt?: (signal: AbortSignal) => Promise<QuestionAnswer | null>;
}

/** The slice of pi's UI the terminal dialogs need; `ctx.ui` is one. */
export interface PromptUi {
  confirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean | undefined>;
  select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  input(title: string, placeholder: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
}

/**
 * The default terminal dialog for a question, so a tool bridge that wants
 * pippi's terminal fallback does not write one: `confirm` for a confirm
 * (dismissal counts as a refusal, the way approvals always did), `select` for
 * a choice, `input` for a number — parsed, and clamped into the range rather
 * than thrown away.
 *
 * `deviceVisible` says whether the pet is showing the same question: the
 * confirm message quotes the device's buttons only when it is.
 */
export function buildLocalPrompt(
  ui: PromptUi,
  request: QuestionRequest,
  deviceVisible: boolean,
): (signal: AbortSignal) => Promise<QuestionAnswer | null> {
  const kind = request.kind ?? "confirm";
  return async (signal) => {
    try {
      if (kind === "select") {
        const options = request.options ?? [];
        if (options.length === 0) return null;
        const title = request.title ?? questionTitle(request);
        const choice = await ui.select(title, options, { signal });
        if (choice === undefined || choice === null) return null;
        const index = options.indexOf(choice);
        return index < 0 ? null : { kind: "select", index };
      }
      if (kind === "number") {
        const title = request.title ?? questionTitle(request);
        const text = await ui.input(title, numberPlaceholder(request), { signal });
        if (text === undefined || text === null) return null;
        const parsed = Number(text.trim());
        if (!Number.isFinite(parsed)) return null;
        return { kind: "number", value: clampToRange(parsed, request.min, request.max) };
      }
      const title = request.title ?? `Allow ${request.tool}?`;
      const message = [
        request.hint,
        request.risk === undefined ? undefined : `Why: ${request.risk}`,
        request.detail,
        deviceVisible ? "The pippi device shows the same prompt: A approves, B denies." : undefined,
      ]
        .filter((part): part is string => !!part)
        .join("\n\n");
      const answer = await ui.confirm(title, message, { signal });
      // Dismiss and refusal are the same answer here, as they always were:
      // Escape on a confirm is a no, and when the device answers first the
      // race settles the question and this dismissal is a no-op.
      return { kind: "confirm", approved: answer === true };
    } catch {
      return null;
    }
  };
}

function questionTitle(request: QuestionRequest): string {
  return request.hint ? `${request.tool}: ${request.hint}` : request.tool;
}

function numberPlaceholder(request: QuestionRequest): string {
  const parts: string[] = [];
  if (request.value !== undefined) parts.push(String(request.value));
  else if (request.min !== undefined) parts.push(String(request.min));
  if (request.min !== undefined && request.max !== undefined) parts.push(`${request.min}–${request.max}`);
  if (request.unit) parts.push(request.unit);
  return parts.join(" · ");
}

function clampToRange(value: number, min: number | undefined, max: number | undefined): number {
  const lo = min ?? Number.NEGATIVE_INFINITY;
  const hi = max ?? Number.POSITIVE_INFINITY;
  return Math.round(Math.min(hi, Math.max(lo, value)));
}

/**
 * A device decision, read against the question that is actually open. An
 * answer that does not fit the kind — a `choice` for a confirm, an index past
 * the end of the list — is null: the question stays open and the log says
 * what came in, because a button press that vanishes silently is the one
 * thing this path may not do.
 */
function decodeDeviceDecision(decision: PermissionDecision, prompt: Prompt): QuestionAnswer | null {
  const kind = prompt.kind ?? "confirm";
  if (kind === "select") {
    if (decision.decision !== "choice") return null;
    const count = prompt.options?.length ?? 0;
    const index = decision.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) return null;
    return { kind: "select", index };
  }
  if (kind === "number") {
    if (decision.decision !== "value") return null;
    if (typeof decision.value !== "number" || !Number.isFinite(decision.value)) return null;
    return { kind: "number", value: clampToRange(decision.value, prompt.min, prompt.max) };
  }
  if (decision.decision === "once") return { kind: "confirm", approved: true };
  if (decision.decision === "deny") return { kind: "confirm", approved: false };
  return null;
}

/** A terminal answer, read against the kind that was asked. Same rule: no guessing. */
function decodeQuestionAnswer(answer: QuestionAnswer, prompt: Prompt): QuestionAnswer | null {
  const kind = prompt.kind ?? "confirm";
  if (answer.kind !== kind) return null;
  if (kind === "select") {
    const count = prompt.options?.length ?? 0;
    if (!Number.isInteger(answer.index) || answer.index < 0 || answer.index >= count) return null;
  }
  if (kind === "number" && !Number.isFinite(answer.value)) return null;
  return answer;
}

function describeQuestionAnswer(answer: QuestionAnswer): string {
  if (answer.kind === "confirm") return answer.approved ? "once" : "deny";
  if (answer.kind === "select") return `choice ${answer.index}`;
  return `value ${answer.value}`;
}

function describeQuestionResult(result: QuestionResult): string {
  if (result.outcome === "answered") return describeQuestionAnswer(result.answer);
  return result.outcome;
}

function mapApprovalOutcome(result: QuestionResult): ApprovalOutcome {
  if (result.outcome === "timeout") return "timeout";
  if (result.outcome === "unavailable") return "unavailable";
  const answer = result.answer;
  // A confirm question settled by anything other than a confirm answer is a
  // bug somewhere upstream; fail closed rather than guess which button it was.
  return answer.kind === "confirm" ? (answer.approved ? "once" : "deny") : "deny";
}

export interface PersistedState {
  /** Address (or advertised name) of the device to reconnect to. */
  device?: string;
  deviceName?: string;
  /** Daily token counter: output tokens since `dayEpoch` (local midnight). */
  dayEpoch?: number;
  tokensToday?: number;
  approvals?: ApprovalPolicy;
  enabled?: boolean;
}

export interface StateStore {
  load(): PersistedState;
  save(patch: PersistedState): void;
}

/** In-memory store; the default in tests and when the FS is unavailable. */
export class MemoryStateStore implements StateStore {
  private state: PersistedState;
  constructor(initial: PersistedState = {}) {
    this.state = { ...initial };
  }
  load(): PersistedState {
    return { ...this.state };
  }
  save(patch: PersistedState): void {
    this.state = { ...this.state, ...patch };
  }
}

export interface BridgeConfig {
  /** Owner first name pushed once per connect ({"cmd":"owner"}). */
  owner?: string;
  /** Saved device address/name; empty means "only connect on demand". */
  device?: string;
  /**
   * Advertised name of that device, kept alongside the address because a scan
   * is how the bridge checks whether the pippi is free to be taken back, and a
   * pippi saved by name (PI_PIPPI_DEVICE) has no address to compare.
   */
  deviceName?: string;
  approvals: ApprovalPolicy;
  /** ms to wait for a decision on the device before giving up. 0 = forever. */
  approvalTimeoutMs: number;
  keepaliveMs: number;
  statusPollMs: number;
  /** Send {"evt":"turn"} events. Current firmware ignores them; off by default. */
  turnEvents: boolean;
  /** Minimum gap between two snapshots triggered by state changes. */
  minSnapshotGapMs: number;
  /**
   * How long a blocked tool call waits for this session to take the pippi over
   * from another pi process before asking in the terminal instead.
   *
   * Timed against what a claim costs, not against patience: release_link, a
   * link that may have to come back to life, and a connect the adapter will not
   * rush -- 5-6s measured, end to end. A budget under that does not fail fast, it
   * fails *often*: the tool call gives up mid-claim, the terminal gets the asking,
   * and the claim the human started carries on underneath anyway.
   */
  claimBudgetMs: number;
  /**
   * How long a claim waits before it happens, when the link is not already ours.
   *
   * Claiming is violent by construction: `release_link` first, so a claim that starts
   * while another window's claim is in flight does not just lose the race -- it breaks
   * the handover it lost to, and both sides start over. The grace is the window in
   * which the press that was actually meant can land and be seen by the board, so the
   * claim that goes through is the one the human is looking at.
   *
   * It is not a lock and cannot be: two windows can start their timers at the same
   * moment and both sit for the same interval. What it buys is the overwhelmingly
   * common case -- a press here and a keystroke there a few hundred milliseconds apart
   * -- for that much latency on a claim that would have won anyway. Zero skips it, and
   * a link already held skips it too, because there is no handover to protect.
   */
  claimPreDelayMs: number;
  /**
   * How long to keep taking the pippi back after it fell off a live link with
   * nobody asking for it -- a reset, a flash, a battery swap, a walk out of
   * range. 0 means never: let go of the radio and wait for Enter.
   */
  reclaimMs: number;
  /**
   * Pause before the first auto-reclaim.
   *
   * Two seconds, where it used to be twelve. The twelve was a guess at somebody else's
   * claim: another window's takeover takes 4-6s to land, during which the pippi is
   * attached to nobody and advertising to everyone, and a scan into that gap read as
   * "free" and used to start a fight over it. The delay is not guarding that any more,
   * because the delay was never the thing that could: the board is re-read before every
   * attempt, and a session that is not the leader does not reach for the radio. What is
   * left is the pippi itself -- seconds after a reset it is still in its bootloader, and
   * a scan then proves nothing except that we can scan -- so the first pause is one
   * short nap and the ladder below does the waiting.
   */
  reclaimFirstMs: number;
  /**
   * Where the claim board lives. Default: a directory under the system temp
   * filesystem, which is the same one every other pi process on this machine reads
   * -- see claims.ts. Set it to a private directory in tests, where "another
   * session" is simulated and must not be able to see the real one.
   */
  claimDir?: string;
  /**
   * A claim board to use instead of the one in `claimDir`. For tests, where two
   * "windows" run in one process and need identities that are not both this pid.
   */
  claimBoard?: ClaimBoard;
  /**
   * Short label for this session, sent with a pending permission prompt so the
   * device can show which pi window is asking. Deliberately not persisted: a tag
   * that followed you into every window would read the same everywhere and tell
   * you nothing.
   */
  tag?: string;
  /**
   * How long a question on the panel outlives a link that dropped underneath it.
   *
   * The alternative -- calling the question off the moment the link wobbles -- throws away
   * the answer the human is about to press, because the panel keeps showing a dialog it
   * was never told to clear. See `holdPromptThroughDrop`. Short enough that a pippi which
   * is genuinely gone still ends up asking in the terminal.
   */
  promptLinkGraceMs: number;
}

export const DEFAULT_CONFIG: BridgeConfig = {
  approvals: DEFAULT_POLICY,
  approvalTimeoutMs: 60_000,
  keepaliveMs: 10_000,
  statusPollMs: 15_000,
  turnEvents: false,
  minSnapshotGapMs: 400,
  claimBudgetMs: 10_000,
  claimPreDelayMs: 250,
  reclaimMs: 120_000,
  reclaimFirstMs: 2_000,
  promptLinkGraceMs: 20_000,
};

export interface ApprovalRequest {
  /** Short tool label shown on the device (budget: 19 bytes). */
  tool: string;
  /** One-line preview of the arguments (budget: 43 bytes). */
  hint: string;
  /** Correlates the device ack; must match prompt.id exactly. */
  id?: string;
  /** Abandoned prompt (Esc in pi) — resolves the request as "unavailable". */
  signal?: AbortSignal;
  /**
   * Optional terminal prompt raced against the device. First answer wins;
   * the loser is dismissed via the abort signal. Resolve null for "the dialog
   * was dismissed without an answer" (Escape, or dismissed because the device
   * already answered) so neither side invents a decision.
   */
  localPrompt?: (signal: AbortSignal) => Promise<boolean | null>;
}

/**
 * How long to stop trying to take the pippi over after a failed attempt, for
 * approval-driven claims only. A background session cannot reach the pet when it
 * is asleep, and paying `claimBudgetMs` on every gated tool call -- while yanking
 * the link from the window the human is in each time -- is worse than asking in
 * the terminal. Enter and `/pippi connect` are human decisions and ignore this.
 */
const CLAIM_COOLDOWN_MS = 15_000;

// Auto-reclaim cadence, after the grace in DEFAULT_CONFIG. The gap doubles so a
// pippi that is switched off costs one short scan every twenty seconds rather
// than a hammering on the adapter -- a wedged `org.bluez.Error.InProgress` is
// what an unbounded retry loop left behind last time this was tried.
const RECLAIM_MAX_DELAY_MS = 20_000;
/** How long to listen for advertisements before deciding the pippi is not there. */
const RECLAIM_SCAN_MS = 2_500;

/** `approvalTimeoutMs: 0` means the prompt waits forever, so the mask cannot expire
 * with it: a crashed question would take the pippi out of circulation. */
const MASK_TTL_NO_TIMEOUT_MS = 300_000;

/** How often a claim waiting on somebody else's question asks whether it is over. */
const MASK_POLL_MS = 250;

/**
 * How long a question must have been on the panel before a dropped link counts as something
 * to wait out rather than as a pippi that is gone.
 *
 * The bridge cannot ask the radio whether a snapshot landed: a link that is dead but which
 * BlueZ has not noticed yet looks identical, from here, to one that died a second after the
 * panel drew the question, and the transport only reports the gap some time after the write.
 * So the only evidence available is how long the question has been up. Under this much time
 * nobody has read it, let alone answered it, and holding it buys nothing while a tool call
 * waits; over it, a finger may already be on the button and the question rides the drop.
 *
 * Exported for tests, which have to sit past the window to ask the question they are really
 * asking; a copy of the number in a test file is a number that drifts.
 */
export const PROMPT_UNSEEN_MS = 1_000;

/** How long a mask outlives its last refresh. */
function maskTtlFor(config: BridgeConfig): number {
  return config.approvalTimeoutMs > 0 ? config.approvalTimeoutMs : MASK_TTL_NO_TIMEOUT_MS;
}

async function withBudget(work: Promise<void>, budgetMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.catch(() => undefined),
    // Not `unref`: this timer is the only thing that ends the wait when the claim
    // underneath never answers, and a caller parked on `await` cannot make progress
    // without it -- see the approval timeout for the symptom.
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    }),
  ]);
  clearTimeout(timer);
}

export interface DeviceStatus {
  name?: string;
  owner?: string;
  sec?: boolean;
  /** The firmware's release stamp; the compatibility handshake's answer. */
  version?: string;
  /** The git-describe build beneath the release stamp, when the firmware has one. */
  build?: string;
  bat?: { pct?: number; mV?: number; mA?: number; usb?: boolean };
  sys?: { up?: number; heap?: number; fsFree?: number; fsTotal?: number };
  stats?: { appr?: number; deny?: number; vel?: number; nap?: number; lvl?: number };
  at: number;
}

export interface BridgeEvents {
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
  onStatus?: (status: DeviceStatus) => void;
  onState?: (state: TransportState) => void;
  /**
   * Pull for context-window pressure, 0-100 percent, shown on the device as
   * the "ctx" gauge. Return null when it cannot be known — pi has no window
   * size before the first model response, and reports usage as unknown right
   * after a compaction — and the field is left off the snapshot so the pet
   * reads "n/a" instead of an empty gauge.
   */
  contextUsage?: () => number | null | undefined;
  /**
   * Pull for the provider allowance or balance row. Unlike the gauge above, the
   * device does not show "n/a" when this is absent: no usage means no row, since
   * what it describes belongs to a session that may have no usage service at all.
   * Return undefined for "nothing to show".
   */
  usage?: () => UsageInfo | undefined;
}

interface ToolRow {
  id: string;
  name: string;
  startedAt: number;
}

let promptCounter = 0;
function newPromptId(): string {
  promptCounter += 1;
  return `pi${Date.now().toString(36)}${promptCounter.toString(36)}`;
}

export class PippiBridge {
  readonly config: BridgeConfig;
  private readonly transport: BridgeTransport;
  private readonly store: StateStore;
  private readonly events: BridgeEvents;

  private enabled = true;
  private sessionOpen = false;
  private running = false;
  private completed = false;
  // The last tool call to finish, waiting for the next snapshot to carry it.
  // Transient like `phase`: published once, then cleared, because the event is
  // the call ending — not something the pet should replay on every keepalive.
  private toolEvent?: ToolEvent;
  private stopped = false;
  private uiPrompt = false;
  private uiPromptLabel = "";
  private lastActivity = "";
  // The badge key, not the raw provider id: derived once per change by noteProvider
  // so a snapshot cannot go out with a spelling the device has no art for.
  private providerKey?: string;
  private entries: string[] = [];
  private tools = new Map<string, ToolRow>();
  private tokensTotal = 0;
  private tokensToday = 0;
  private dayEpoch = localMidnightEpoch();
  private activePrompt?: {
    id: string;
    /** The clamped question, as it went (or will go) to the device. */
    prompt: Prompt;
    resolve: (result: QuestionResult) => void;
  };
  /**
   * The last approval this session closed, as `<id> → <outcome> (<why>)`.
   *
   * Diagnostics, and the only answer to the one approval failure that is otherwise
   * unobservable: the human presses A, the device answers, and the bridge has already
   * stopped asking -- so it logs "unknown prompt" and the tool call sits in a terminal
   * waiting for an answer the human believes it already got. Naming the outcome that
   * closed the question is what tells a dropped decision apart from a late one.
   */
  private lastPromptClosed?: string;
  /** See `holdPromptThroughDrop`: armed when the link goes down with a question open. */
  private promptGrace?: ReturnType<typeof setTimeout>;
  /**
   * A question this bridge put on the panel, and which the panel therefore has. The
   * difference matters the moment the link goes: a question the panel is holding may
   * already be answered by a finger on **A**, while one that never arrived is merely
   * undeliverable. Set when a snapshot carrying the live prompt id went out over a live
   * link; cleared with the question.
   */
  private promptOnPanel = false;
  /**
   * When the question appeared on the panel, or undefined if it never did. A question that
   * has been up for less than `PROMPT_UNSEEN_MS` has not been seen by anyone, let alone
   * answered, and that is what separates "the link wobbled under a question somebody may
   * already have answered" from "this pippi is gone" -- which the bridge cannot tell apart
   * at write time, because a link BlueZ has not noticed dying looks identical from here.
   */
  private promptDrawnAt?: number;
  private gateChain: Promise<void> = Promise.resolve();
  private pendingAcks = new Map<string, { resolve: (msg: Record<string, unknown>) => void }>();
  private keepalive?: ReturnType<typeof setInterval>;
  private statusPoll?: ReturnType<typeof setInterval>;
  private completeTimer?: ReturnType<typeof setTimeout>;
  private snapshotTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private lastSnapshotAt = 0;
  private lastStatus?: DeviceStatus;
  private versionChecked = false;
  private unsubscribe?: () => void;

  /**
   * Streaming timings for the assistant response currently in flight. Zero
   * means the mark has not been made: a response that never started cannot be
   * timed, and one that produced no tokens has no decode rate.
   */
  private responseStartMs = 0;
  private firstTokenMs = 0;
  /**
   * Rolling means of the last SPEED_WINDOW samples, tokens/second. A mean and
   * not the last sample because these numbers land on a 6px font next to
   * counters that never move — a reading that jumps 3x between tool calls reads
   * as a glitch rather than a measurement.
   */
  private prefillSamples: number[] = [];
  private decodeSamples: number[] = [];
  private static readonly SPEED_WINDOW = 5;
  /**
   * Sub-50ms windows are dominated by request setup, not by the model. The
   * division is still honest arithmetic, but the number it prints is noise, so
   * the sample is dropped instead.
   */
  private static readonly MIN_TIMED_MS = 50;

  /** Edge detection on the transport's connected flag, so a one-shot burst runs once per link-up. */
  private linkUp = false;
  private everLinkUp = false;
  private claimFailedAt = 0;
  private claimInFlight?: Promise<void>;
  /**
   * One approval-driven claim at a time. pi runs the gated tool calls of a single
   * assistant turn concurrently, so `requestApproval` can be entered five times in
   * one tick, and each entry used to reach for the radio on its own.
   */
  private approvalClaim?: Promise<void>;
  /** The claim failure already told the human about, so one wall is said once. */
  private lastClaimError = "";
  /** Non-null between an unasked-for link drop and either getting it back or giving up. */
  private reclaim?: { deadline: number; delay: number; startedAt: number };
  private reclaimTimer?: ReturnType<typeof setTimeout>;
  private reclaimScanning = false;
  /**
   * Set when this window is not the one the human is using: another process
   * stamped the claim board more recently, which is a decision made in a window
   * this one cannot see. It is the difference between a status line that says
   * "disconnected" and one that says what actually happened and what ends it, and
   * it clears the next time a keyboard is used here.
   */
  private displaced = false;
  /**
   * Who may claim the pippi, read off a directory of files named by pid. The
   * bridge stamps it on human input and consults it before reaching for the pet on
   * its own, which is the only way to know that another window -- not the pippi --
   * ended its claim. See claims.ts.
   */
  private board: ClaimBoard;

  constructor(transport: BridgeTransport, store: StateStore, events: BridgeEvents = {}) {
    this.transport = transport;
    this.store = store;
    this.events = events;
    this.config = { ...DEFAULT_CONFIG };
    this.board = new ClaimBoard({ dir: this.config.claimDir });
    this.board.onLog = (level, message) => this.events.onLog?.(level, message);
    this.board.maskTtlMs = maskTtlFor(this.config);
  }

  // ---------------------------------------------------------------- lifecycle

  /** Called from pi's session_start. Never throws: a broken device must not break pi. */
  async start(config: Partial<BridgeConfig> = {}): Promise<void> {
    // Keys the caller set explicitly win over persisted state; the rest fall
    // back to whatever a previous session saved.
    const explicit = new Set(
      Object.entries(config)
        .filter(([, value]) => value !== undefined && value !== "")
        .map(([key]) => key),
    );
    Object.assign(this.config, config);
    // The board is process-wide, so config can only re-point it, never replace it
    // mid-flight without stranding the stamp a human already wrote.
    if (config.claimBoard) {
      this.board = config.claimBoard;
      this.board.onLog = (level, message) => this.events.onLog?.(level, message);
    } else if (config.claimDir && config.claimDir !== this.board.dirPath) {
      this.board = new ClaimBoard({ dir: config.claimDir });
      this.board.onLog = (level, message) => this.events.onLog?.(level, message);
    }
    // A mask means as long as a question can still be on the screen, so it ages with
    // the timeout this session is running under rather than with the board's own idea.
    this.board.maskTtlMs = maskTtlFor(this.config);
    this.applyPersisted(explicit);
    this.sessionOpen = true;
    this.linkUp = false;
    this.unsubscribe?.();
    this.unsubscribe = this.transport.subscribe((event) => {
      if (event.type === "line") this.handleDeviceLine(event.line);
      else if (event.type === "state") {
        this.handleTransportState(event.state);
        this.events.onState?.(event.state);
      } else if (event.type === "log") {
        this.events.onLog?.(event.level, event.message);
      } else if (event.type === "claim_lost") {
        this.handleDisplaced(event.holder);
      } else if (event.type === "bond_stale") {
        // The transport stopped dialing for a reason no retry can fix, so the
        // reclaim ladder has nothing left to contribute -- and it is not idle
        // hand-wringing either: every cycle is another refused pairing, another
        // passkey on the panel, and another window's claim checked and re-checked.
        // The sentence the transport logged is the fix; Enter starts dialing over.
        this.endReclaim();
      }
    });
    await this.transport.start().catch((error) => {
      this.events.onLog?.("error", `transport failed to start: ${errorMessage(error)}`);
    });
    this.startTimers();
    // Deliberately not connecting. Several pi processes can be open at once and
    // there is one pippi, so a session that attached merely by starting would
    // steal the pet from the window the human is actually in. `connect` happens
    // on human input (noteUserInput) or on an explicit command.
    if (this.enabled && this.config.device && this.config.device !== "") {
      this.events.onLog?.("info", "standby: press Enter in this session to attach the pippi");
    }
  }

  /** Called from pi's session_shutdown. Idempotent. */
  async stop(): Promise<void> {
    const wasOpen = this.sessionOpen;
    this.sessionOpen = false;
    this.endReclaim();
    this.setGuardDisarm(false);
    this.stopTimers();
    this.rejectActivePrompt("this session is closing");
    if (wasOpen && this.connected) {
      // Say goodbye. A total:0 snapshot tells the pet the session closed now,
      // instead of leaving it on "busy" until its ~30s snapshot timeout.
      this.running = false;
      this.uiPrompt = false;
      this.completed = false;
      this.sendSnapshot(true);
    }
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.transport.close().catch(() => undefined);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.store.save({ enabled });
    if (!enabled) {
      this.endReclaim();
      this.setGuardDisarm(false);
      void this.transport.close().catch(() => undefined);
      this.stopTimers();
    } else {
      this.startTimers();
      // Re-derive on re-enable too: the link may have been up the whole time
      // while the bridge was off, and the export should say what is true now.
      this.syncGuardDisarm();
      // Enabling is a human decision, so it is what dates the claim -- but the claim
      // is what the rest of this is for, so a stamp that fails stops it here.
      if (this.stampClaim()) void this.connect();
    }
  }

  /**
   * Our own transport refused to reconnect because the claim board found a stamp newer
   * than ours: a human is working in another window, and BlueZ will let it in
   * whenever it likes. Stand down and say so.
   *
   * This is the only way to find out, which is the entire reason the board exists. A link belongs to the adapter, so the one under us does not have to
   * drop for the pet to stop being ours -- and when it does not drop, this
   * session keeps reporting a pippi it is not attached to, pushing snapshots the
   * device ignores and queueing approval prompts nobody will ever see there. The
   * newest human decision wins, so this one closes the link it no longer owns
   * rather than arguing with a connection.
   */
  private handleDisplaced(holder: number | undefined): void {
    if (!this.sessionOpen) return;
    this.endReclaim();
    this.displaced = true;
    this.setGuardDisarm(false);
    this.events.onLog?.(
      "warn",
      `pid ${holder ?? "?"} claimed the pippi in another window; press Enter here to take it back`,
    );
    void this.transport.close().catch(() => undefined);
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get kind(): string {
    return this.transport.kind;
  }

  /**
   * False until this session has held the link. Distinguishes "another session or
   * no attempt yet" from "we attached and then lost it", which are different
   * things to show a human: one needs Enter, the other needs the pippi waking up.
   */
  get hasAttachedOnce(): boolean {
    return this.everLinkUp;
  }

  get connected(): boolean {
    return this.transport.state.connected;
  }

  /**
   * True between an unasked-for link drop and getting the pippi back (or giving
   * up): the difference between "disconnected" and "disconnected, working on it".
   */
  get reclaiming(): boolean {
    return this.reclaim !== undefined;
  }

  /**
   * True while the last word on this link belongs to another window: we stopped
   * chasing because chasing it would be a fight, and only Enter here changes that.
   */
  get fought(): boolean {
    return this.displaced;
  }

  /**
   * True while this session holds the pippi link with approvals on: the span in
   * which the bridge, not the guard, is the session's enforcement point. The
   * truth lives in the environment (`PI_PIPPI_GUARD_DISARM=1`) so every consumer
   * sees the same fact: a claim-aware tirith-guard
   * (scripts/make-guard-pippi-aware.mjs) stands down on it, and a nested pi that
   * inherits it fail-closes on its own bridge rather than silently inheriting a
   * disarmed guard. The stock guard ignores the variable, so exporting it changes
   * nothing until the patch is applied.
   */
  get guardDisarmed(): boolean {
    return process.env.PI_PIPPI_GUARD_DISARM === "1";
  }

  /**
   * Re-derive the export from the three things that make this session the
   * surface: the link, the bridge, and approvals not being off. Called on the
   * transitions (link up/down, displacement, enable/disable) and after
   * `/pippi approvals ...`, because turning approvals off does not drop the
   * link -- and a patched guard must not stay yielded while nothing else gates.
   */
  syncGuardDisarm(): void {
    this.setGuardDisarm(this.connected && this.enabled && this.config.approvals !== "off");
  }

  private setGuardDisarm(on: boolean): void {
    if (this.guardDisarmed === on) return;
    if (on) process.env.PI_PIPPI_GUARD_DISARM = "1";
    else delete process.env.PI_PIPPI_GUARD_DISARM;
    this.events.onLog?.(
      "info",
      on
        ? "this session holds the pippi with approvals on; PI_PIPPI_GUARD_DISARM=1 exported (a patched tirith-guard yields, the bridge owns approvals)"
        : "PI_PIPPI_GUARD_DISARM cleared; the tirith guard is the floor for this session again",
    );
  }

  get state(): TransportState {
    return this.transport.state;
  }

  get status(): DeviceStatus | undefined {
    return this.lastStatus;
  }

  scan(timeoutMs?: number): Promise<ScanResult[]> {
    return this.transport.scan(timeoutMs);
  }

  /** Remember a device and (re)connect to it. */
  async connectTo(target: string, name?: string): Promise<void> {
    this.store.save({ device: target, deviceName: name });
    this.config.device = target;
    if (name !== undefined) this.config.deviceName = name;
    // The device is remembered even when the claim fails -- that was the human's
    // choice, not the radio's -- but the claim is what the connect is, and a failed
    // stamp means it was not made.
    if (!this.stampClaim()) return;
    await this.connect();
  }

  /**
   * Connect, taking the link from another pi session if it holds one.
   *
   * Every caller is a human decision -- Enter in this window (noteUserInput),
   * `/pippi connect`, `/pippi on`, a tool call that needs an answer from a
   * background session -- except the reclaim ladder, which calls it on its own
   * schedule and is bounded by chaseable() and the claim board instead. Nothing here
   * retries on its own: if it did, N open sessions would each reconnect the moment
   * the pet dropped, which is worse than not connected because it makes the
   * adapter unusable for all of them.
   */
  /**
   * The one route by which this session reaches for the radio, whether the cause is a
   * keystroke or the chase below. What it pointedly does not do is stamp the board:
   * every caller that represents a human decision stamps it first, and if this did too
   * then a retry would date a claim by when the radio got around to it -- which is how a
   * chase makes itself the newest claim on the board forever, in every window,
   * independently.
   */
  async connect(): Promise<void> {
    if (!this.enabled || !this.sessionOpen) return;
    if (!this.config.device || this.config.device === "") return;
    await this.transport.claim(this.config.device).catch((error) => {
      // One failure, one message. A pippi that is asleep, out of range, or behind a
      // wedged BlueZ fails the same way every time, and a session doing work starts a
      // fresh attempt every few seconds -- so the same fact would arrive as a wall of
      // lines and bury the terminal it was meant to inform.
      const message = errorMessage(error);
      if (message === this.lastClaimError) return;
      this.lastClaimError = message;
      this.events.onLog?.("error", `connect failed: ${message}`);
    });
  }

  /**
   * `/pippi forget`: this session stops wanting the device, so the reclaim policy
   * stops chasing it. The store is the caller's to clear (it also drops the
   * pairing), and the bridge keeps working: typing here just has nothing to
   * attach to until a scan finds a pippi again.
   */
  forgetDevice(): void {
    this.endReclaim();
    this.config.device = undefined;
    this.config.deviceName = undefined;
  }

  /**
   * Human input arrived in this pi window, so the pippi follows it here.
   *
   * This is the whole session-hopping policy: the pet belongs to whoever the
   * human last typed at, and since there is one human, claims cannot race. It is
   * called for typed input only -- never for agent activity, tool events or
   * timers -- so a busy background session cannot win the device away from the
   * session being driven. Idempotent while already attached, because it is called
   * on every Enter.
   */
  noteUserInput(): void {
    // Stamped before the early returns, and before anything else: this touch is
    // what a claim is drawn from later, including a chase this session starts after
    // the human has walked away from the keyboard. It also ends a lost claim, which
    // is exactly what the message asking for Enter is on about. If the board refused
    // it, this keystroke bought nothing and is not spent: stay as we were -- attached
    // if attached, yielded if yielded -- and let the next Enter ask again.
    if (!this.stampClaim()) return;
    if (!this.enabled || this.connected) return;
    if (this.claimInFlight) return;
    const claim = this.connect();
    this.claimInFlight = claim;
    claim.finally(() => {
      if (this.claimInFlight === claim) this.claimInFlight = undefined;
    });
  }

  // ------------------------------------------------------------ session model

  /**
   * Relabel this session on the device's approval line. Marking dirty is the
   * whole point of the method: somebody retags because they are about to look at
   * the pet, and a tag that appeared only at the next keepalive would look broken.
   */
  setTag(tag: string | undefined): void {
    this.config.tag = tag;
    this.markDirty();
  }

  noteSession(reason: string): void {
    this.sessionOpen = true;
    this.pushEntry(`session ${reason}`);
    this.markDirty();
  }

  noteAgentStart(): void {
    this.running = true;
    this.completed = false;
    this.stopped = false;
    this.lastActivity = "thinking";
    this.markDirty();
  }

  /** agent_settled: pi will not continue automatically. Drives "done" / "stopped". */
  noteAgentSettled(aborted: boolean): void {
    this.running = false;
    this.lastActivity = aborted ? "stopped" : "done";
    clearTimeout(this.completeTimer);
    if (aborted) {
      // An abort is not a celebration: the pet gets a brief, distinct signal
      // instead of the completion animation.
      this.stopped = true;
      this.completeTimer = setTimeout(() => {
        this.stopped = false;
        this.markDirty();
      }, 10_000);
    } else {
      this.completed = true;
      this.completeTimer = setTimeout(() => {
        this.completed = false;
        this.markDirty();
      }, 15_000);
    }
    this.completeTimer.unref?.();
    this.markDirty();
  }

  noteToolStart(toolCallId: string, toolName: string, hint: string): void {
    this.tools.set(toolCallId, { id: toolCallId, name: toolName, startedAt: Date.now() });
    this.lastActivity = toolName;
    this.pushEntry(`${toolName} ${truncateBytes(oneLine(hint), 60)}`.trim());
    this.markDirty();
  }

  noteToolEnd(toolCallId: string, isError: boolean): void {
    const row = this.tools.get(toolCallId);
    this.tools.delete(toolCallId);
    // Both outcomes are an event worth a face; only the failure is worth a
    // transcript line, which is why the entry push stays inside the old guard.
    this.toolEvent = isError ? "tool_fail" : "tool_ok";
    if (row && isError) {
      this.pushEntry(`✗ ${row.name} failed`);
      this.markDirty();
    } else {
      this.markDirty();
    }
  }

  /** ctx.ui.select/confirm/input/editor spans: waiting, but not device-answerable. */
  noteUiPrompt(active: boolean, kind?: string, title?: string): void {
    this.uiPrompt = active;
    this.uiPromptLabel = active ? oneLine(title || kind || "input") : "";
    this.markDirty();
  }

  /**
   * Who is answering, as pi names it: `event.model.provider` from model_select,
   * and `ctx.model.provider` when a session starts, because restoring a session
   * does not fire model_select and a resumed window would otherwise sit there with
   * no badge on a panel that has been asleep long enough to need one.
   *
   * `undefined` is an answer, and it is "no provider": the device clears its field
   * and draws nothing, which is what a session that has not picked a model yet
   * deserves. A change is the only thing worth a snapshot -- pi re-announces the
   * same model on more events than one would like, and a pet that repaints for
   * those learns nothing.
   */
  noteProvider(provider: string | undefined): void {
    const next = providerBadgeKey(provider);
    if (next === this.providerKey) return;
    this.providerKey = next;
    this.markDirty();
  }

  /**
   * Timing marks for one assistant response. The bridge measures speed itself
   * because providers report token counts but no clock: `prefill` is prompt
   * tokens over time-to-first-token, `decode` is output tokens over streaming
   * time. Measured from the message stream, so prefill includes whatever the
   * provider spends before the first token (queueing and cache reads) — it is
   * the latency you wait through, which is the number worth glancing at.
   */
  noteResponseStart(): void {
    this.responseStartMs = Date.now();
    this.firstTokenMs = 0;
  }

  /** First content delta. Later deltas are ignored; only this one is the mark. */
  noteFirstToken(): void {
    if (!this.responseStartMs || this.firstTokenMs) return;
    this.firstTokenMs = Date.now();
  }

  /**
   * Which half of the response is in progress. Read off the same two marks the
   * speed measurement uses, never tracked alongside them: a phase kept in its
   * own field can disagree with the timestamps that define it, and the status
   * LED would then be wrong about the only thing it is there to say. Both marks
   * clear in noteResponseSpeed, so "finished" needs no third state.
   */
  private responsePhase(): Phase | undefined {
    if (!this.responseStartMs) return undefined;
    return this.firstTokenMs ? "decode" : "prefill";
  }

  noteResponseSpeed(usage: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number }): void {
    const started = this.responseStartMs;
    const first = this.firstTokenMs;
    if (!started || !first || first < started) return;
    const now = Date.now();

    const counted = (value: number | undefined): number =>
      Number.isFinite(value) && (value as number) > 0 ? (value as number) : 0;
    // Every prompt token the model had to read, cache hits included: a cached
    // prompt is still processed, and leaving it out would report a slower
    // prefill on exactly the requests that were cheapest.
    const prompt = counted(usage.input) + counted(usage.cacheRead) + counted(usage.cacheWrite);
    const prefillWindow = first - started;
    let sampled = this.pushSample(this.prefillSamples, prompt, prefillWindow);

    const output = counted(usage.output);
    sampled = this.pushSample(this.decodeSamples, output, now - first) || sampled;

    this.responseStartMs = 0;
    this.firstTokenMs = 0;
    if (sampled) this.markDirty();
  }

  /**
   * Add one rate to a rolling window: `tokens` produced in `windowMs`.
   * A rate that needs no division is a rate that had nothing in it, and a
   * window too short to hold is request setup rather than the model -- either
   * way the arithmetic would print noise, so the sample is refused and the
   * caller is told nothing changed. That keeps meanRate a plain mean, with no
   * poison-sample guard needed there too.
   */
  private pushSample(samples: number[], tokens: number, windowMs: number): boolean {
    if (!(tokens > 0) || !(windowMs >= PippiBridge.MIN_TIMED_MS)) return false;
    const rate = tokens / (windowMs / 1000);
    if (!Number.isFinite(rate) || rate <= 0) return false;
    samples.push(rate);
    if (samples.length > PippiBridge.SPEED_WINDOW) samples.shift();
    return true;
  }

  /** Mean of a sample window, or undefined when nothing has been timed yet. */
  private meanRate(samples: number[]): number | undefined {
    if (!samples.length) return undefined;
    return samples.reduce((sum, n) => sum + n, 0) / samples.length;
  }

  noteAssistantUsage(outputTokens: number): void {
    if (!Number.isFinite(outputTokens) || outputTokens <= 0) return;
    this.rolloverDay();
    this.tokensTotal += outputTokens;
    this.tokensToday += outputTokens;
    this.store.save({ dayEpoch: this.dayEpoch, tokensToday: this.tokensToday });
    this.markDirty();
  }

  /**
   * The usage row, if there is one. A snapshot must not fail because a report was
   * shaped oddly on the way here, so anything thrown is treated as "no row".
   */
  private readUsage(): UsageInfo | undefined {
    const provider = this.events.usage;
    if (!provider) return undefined;
    try {
      return provider();
    } catch {
      return undefined;
    }
  }

  /** A usage report arrived or expired; the row has to travel again. */
  noteUsage(): void {
    this.markDirty();
  }

  private applyPersisted(explicit: ReadonlySet<string> = new Set()): void {
    let persisted: PersistedState;
    try {
      persisted = this.store.load();
    } catch (error) {
      this.events.onLog?.("warn", `state unavailable: ${errorMessage(error)}`);
      return;
    }
    if (persisted.device && !explicit.has("device")) this.config.device = persisted.device;
    if (persisted.deviceName && !explicit.has("deviceName")) this.config.deviceName = persisted.deviceName;
    if (persisted.approvals && !explicit.has("approvals")) {
      // A state file written before `dangerous`/`all` were removed names a
      // policy that no longer exists. Read it through the legacy map -- which
      // answers with the mode that replaces them -- rather than trusting the
      // string, and say so once: "which approvals am I running" should not
      // depend on a value nobody can set any more.
      const policy = parsePolicy(persisted.approvals);
      if (policy) {
        if (isLegacyPolicy(persisted.approvals)) {
          this.events.onLog?.(
            "warn",
            `saved approvals="${persisted.approvals}" is gone; running approvals=${policy} (set it with /pippi approvals off|tirith|regex)`,
          );
        }
        this.config.approvals = policy;
      } else {
        this.events.onLog?.(
          "warn",
          `saved approvals="${String(persisted.approvals)}" is not a policy; keeping ${this.config.approvals}`,
        );
      }
    }
    if (persisted.enabled !== undefined) this.enabled = persisted.enabled;
    this.dayEpoch = localMidnightEpoch();
    this.tokensToday = persisted.dayEpoch === this.dayEpoch ? (persisted.tokensToday ?? 0) : 0;
  }

  private rolloverDay(): void {
    const now = localMidnightEpoch();
    if (now !== this.dayEpoch) {
      this.dayEpoch = now;
      this.tokensToday = 0;
    }
  }

  // ---------------------------------------------------------------- snapshot

  private pushEntry(text: string): void {
    const stamped = `${clockTime()} ${truncateBytes(oneLine(text), 80)}`;
    // Newest first, which is what the device's pane and its byte-budget trim both
    // assume: dropping from the tail is dropping the oldest thing the pet knew.
    this.entries = [stamped, ...this.entries.filter((entry) => entry !== stamped)].slice(0, MAX_ENTRIES);
  }

  buildSnapshot(): Snapshot {
    this.rolloverDay();
    // The clamped question as asked, plus the asking session's label. The kind
    // and its payload ride only when they are not the wire default (see
    // protocol.ts), which clampSnapshot enforces a second time.
    const prompt = this.activePrompt
      ? { ...this.activePrompt.prompt, tag: this.config.tag }
      : undefined;
    return clampSnapshot({
      total: this.sessionOpen ? 1 : 0,
      running: this.running ? 1 : 0,
      waiting: this.activePrompt ? 1 : this.uiPrompt ? 1 : 0,
      completed: this.completed,
      msg: this.summaryLine(),
      entries: this.entries,
      tokens: this.tokensTotal,
      tokens_today: this.tokensToday,
      ctx: this.readContextUsage(),
      prefill: this.meanRate(this.prefillSamples),
      decode: this.meanRate(this.decodeSamples),
      phase: this.responsePhase(),
      // The edge as it stands: sendSnapshot clears it once the line is written.
      event: this.toolEvent,
      provider: this.providerKey,
      // The usage row is absent rather than zeroed when this session has no usage
      // service, which is the ordinary case and not a failure: the device draws no
      // row, and cannot mistake "we never asked" for "nothing spent".
      usage: this.readUsage(),
      prompt,
    });
  }

  /**
   * Context-window pressure for the gauge. A gauge is never worth breaking a
   * snapshot over: a caller without a provider, a null/NaN reading, or one
   * that throws all mean the same thing — send no `ctx` and let the device
   * show "n/a".
   */
  private readContextUsage(): number | undefined {
    const provider = this.events.contextUsage;
    if (!provider) return undefined;
    try {
      const percent = provider();
      return percent === null || percent === undefined || !Number.isFinite(percent)
        ? undefined
        : percent;
    } catch {
      return undefined;
    }
  }

  private summaryLine(): string {
    if (this.activePrompt) return `approve: ${this.activePrompt.prompt.tool}`;
    if (this.uiPrompt) return truncateBytes(`needs ${this.uiPromptLabel || "input"}`, 23);
    if (this.running) return this.lastActivity ? `busy: ${this.lastActivity}` : "busy";
    if (this.completed) return "done";
    if (this.stopped) return "stopped";
    return "idle";
  }

  private markDirty(): void {
    this.dirty = true;
    if (!this.connected) return;
    const sinceLast = Date.now() - this.lastSnapshotAt;
    const wait = Math.max(0, this.config.minSnapshotGapMs - sinceLast);
    if (wait === 0) {
      this.sendSnapshot();
      return;
    }
    if (this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = undefined;
      this.sendSnapshot();
    }, wait);
    this.snapshotTimer.unref?.();
  }

  private sendSnapshot(force = false): void {
    if (!this.connected) return;
    if (!force && !this.dirty) return;
    this.dirty = false;
    this.lastSnapshotAt = Date.now();
    const line = encodeSnapshot(this.buildSnapshot());
    this.transport.write(line);
    // Written, not merely composed: the call's ending has reached the panel, so
    // the edge is spent. Clearing on the write (not inside buildSnapshot) keeps
    // the snapshot a pure read that two callers cannot drain.
    this.toolEvent = undefined;
    // Written, not merely composed: this is the point at which the panel has the question
    // and a press on it means something. `buildSnapshot` puts the live prompt in its own
    // snapshots, so the id is the test -- an old question in a late snapshot must not
    // vouch for a new one.
    if (this.activePrompt && line.includes(this.activePrompt.id)) {
      this.promptOnPanel = true;
      this.promptDrawnAt ??= Date.now();
    }
  }

  /**
   * Look up, on a schedule, the one thing that is otherwise invisible from here:
   * that this session no longer owns the pippi.
   *
   * A BlueZ link belongs to the adapter rather than to the process that opened it,
   * which was measured, not theorized: with one window holding the link, a second
   * window's claim connected, both sessions' replies arrived interleaved, and the
   * first window never saw a disconnect -- it kept reporting an attached pet and
   * writing snapshots to a device that had moved on, queueing approval prompts no
   * one would ever read on it. When the link does drop, `claim_lost` already tells
   * us. When it does not, this is the only way to find out, and the keepalive is
   * the only moment we are guaranteed to be looking.
   *
   * Only a newer stamp means a takeover. A mask means another window is holding a
   * question, which is nobody's business but the one asking it -- the pet is not
   * changing hands, so neither do we.
   */
  private noticeIfTaken(): void {
    if (!this.connected) return;
    const verdict = this.board.check();
    if (verdict.allowed || verdict.reason !== "stale") return;
    this.handleDisplaced(verdict.beatenBy);
  }

  private startTimers(): void {
    if (!this.keepalive) {
      this.keepalive = setInterval(() => {
        this.noticeIfTaken();
        this.sendSnapshot(true);
      }, this.config.keepaliveMs);
      this.keepalive.unref?.();
    }
    if (!this.statusPoll) {
      this.statusPoll = setInterval(() => {
        if (this.connected) void this.pollStatus();
      }, this.config.statusPollMs);
      this.statusPoll.unref?.();
    }
  }

  private stopTimers(): void {
    clearInterval(this.keepalive);
    clearInterval(this.statusPoll);
    clearTimeout(this.snapshotTimer);
    clearTimeout(this.completeTimer);
    this.keepalive = undefined;
    this.statusPoll = undefined;
    this.snapshotTimer = undefined;
  }

  private handleTransportState(state: TransportState): void {
    if (state.connected) {
      // The question, if there is one, is on the panel again -- see holdPromptThroughDrop.
      clearTimeout(this.promptGrace);
      this.promptGrace = undefined;
      // Transports may repeat the same state; re-running the burst would put
      // duplicate time/owner/status/snapshot frames on the wire.
      if (this.linkUp) return;
      this.linkUp = true;
      this.everLinkUp = true;
      this.versionChecked = false;
      this.claimFailedAt = 0;
      this.lastClaimError = "";
      this.displaced = false;
      this.syncGuardDisarm();
      this.noteReclaimed();
      // One-shot on connect: time sync then owner (REFERENCE.md).
      this.transport.write(encodeLine(timeSync()));
      if (this.config.owner) {
        this.transport.write(encodeLine({ cmd: "owner", name: this.config.owner }));
      }
      void this.pollStatus();
      this.sendSnapshot(true);
    } else {
      const wasUp = this.linkUp;
      this.linkUp = false;
      this.setGuardDisarm(false);
      if (wasUp && this.enabled) {
        // The pet is gone, and the two ways that happens are indistinguishable
        // from here: the human took it to another window, or the pippi fell over.
        // What used to settle that was a heuristic about how recently this session
        // had the link, and it settled it wrong often enough to trade the pet
        // between two windows nine times in a minute. Now the question goes to the
        // claim board, where the answer is a fact rather than a guess -- and the
        // transport is closed either way, because a link left held would
        // reconnect without asking anybody.
        if (this.chaseable()) this.armReclaim();
        else void this.transport.close().catch(() => undefined);
      }
      // The link went away with a question up. It does not answer it, so an answer can
      // no longer arrive *for now* -- but the panel still shows the question, so the
      // question is not over either. See holdPromptThroughDrop for why this stopped being
      // a `rejectActivePrompt`, and note the ordering: the snapshot that re-draws it is
      // sent by the up branch, which is also where the grace is cancelled.
      this.holdPromptThroughDrop();
    }
  }

  /**
   * True when there is a saved pippi worth chasing, this session has ever been
   * typed at, and nothing in it says "leave it alone" (`/pippi off` and
   * session_shutdown both `endReclaim` and clear any timer already running).
   *
   * The stamp on the claim board is not decoration: a session only ever reaches for
   * the pippi without being asked if a human asked for it here once. A background
   * agent that attached through an approval has no such stamp, so when the human's
   * Enter in another window takes the pet, the background session lets go instead
   * of helping itself back.
   */
  private chaseable(): boolean {
    return (
      this.sessionOpen &&
      this.config.reclaimMs > 0 &&
      !this.displaced &&
      this.board.hasOwnStamp() &&
      (this.config.device ?? "") !== ""
    );
  }

  /**
   * Whether this session may reach for the pippi on its own, which is not the same
   * question as whether a human asked it to. Says so out loud when the answer is no,
   * because the reason it is no is another window -- invisible from here in every
   * other way -- and "press Enter there, or here" is the whole of what a human can
   * do about it.
   */
  private boardAllowsClaim(): boolean {
    const verdict = this.board.check();
    if (verdict.allowed) return true;
    this.displaced = true;
    this.setGuardDisarm(false);
    this.events.onLog?.("warn", this.boardReason(verdict));
    return false;
  }

  /**
   * Date this window's claim on behalf of a human decision, and answer whether this
   * session may now act. A claim *is* this date -- the board is not a record of a
   * claim, it is the claim -- so a stamp that could not be written means there was no
   * claim to make, and the pippi stays exactly where it is until the human asks again.
   * The write failing is not a fault to work around: it may be the filesystem refusing
   * exactly the collision the board exists to avoid.
   */
  private stampClaim(): boolean {
    if (!this.board.touch()) return false;
    this.displaced = false;
    return true;
  }

  /**
   * Two refusals, because they have two remedies. Somebody else was typed in more
   * recently: pressing Enter here settles that. Somebody else has a question on the
   * screen: pressing Enter here would be interrupting it, and the asking does not have
   * to happen on the pet at all.
   */
  private boardReason(verdict: { beatenBy: number; ageMs: number; reason: "masked" | "stale" }): string {
    const age = Math.max(1, Math.round(verdict.ageMs / 1000));
    return verdict.reason === "masked"
      ? `pid ${verdict.beatenBy} has a question on the pippi; leaving the pippi with it`
      : `another window (pid ${verdict.beatenBy}) was typed in ${age}s ago; ` +
          "leaving the pippi with it -- press Enter here to take it back";
  }

  /**
   * Take back a pippi that dropped by itself, on the strength of the last time a
   * human asked for it in this window.
   *
   * Each attempt asks whether the pippi is advertising first, which is the closest
   * thing to asking whether another window has it: a connected peripheral stops
   * advertising, so a pippi a window *holds* cannot be found. What the scan cannot
   * see is a window *claiming* -- a claim is release_link and then a 4-6s connect,
   * and for those seconds the pippi is advertising and looks free to everybody.
   * That is why the scan is not what keeps two windows honest, and cannot be: the
   * claim board is. Every attempt here asks it first, so a chase stops the moment
   * another window becomes the one a human touched last -- and the grace above is
   * what makes the first collision rare enough to ignore. Worst case: one flap, no
   * loop, and Enter anywhere ends it.
   *
   * The transport is closed on the way in deliberately: its own link loop
   * reconnects with no idea who might be holding the link, and that decision belongs
   * to the bridge.
   */
  private armReclaim(): void {
    void this.transport.close().catch(() => undefined);
    if (this.reclaim) return;
    const now = Date.now();
    this.reclaim = {
      deadline: now + this.config.reclaimMs,
      delay: this.config.reclaimFirstMs,
      startedAt: now,
    };
    this.events.onLog?.("info", "pippi link lost; taking it back");
    this.scheduleReclaim();
  }

  private scheduleReclaim(): void {
    if (!this.reclaim) return;
    clearTimeout(this.reclaimTimer);
    this.reclaimTimer = setTimeout(() => {
      this.reclaimTimer = undefined;
      void this.reclaimOnce();
    }, this.reclaim.delay);
    this.reclaimTimer.unref?.();
  }

  private async reclaimOnce(): Promise<void> {
    const cycle = this.reclaim;
    if (!cycle || !this.enabled || !this.sessionOpen) return this.endReclaim();
    if (this.connected) return this.endReclaim();
    // A scan while the human's own claim is in flight would race it, and losing
    // that race means nothing good: their Enter is the newer decision.
    if (this.claimInFlight || this.reclaimScanning) {
      this.scheduleReclaim();
      return;
    }
    // The board is asked before the radio is, on every attempt: it is two syscalls,
    // and it is the only thing that can tell a pippi another window is holding from
    // a pippi that fell over. A chase that ignores it is a claim, and a claim is a
    // disconnect on whoever has the link.
    if (!this.boardAllowsClaim()) return this.endReclaim();
    if (Date.now() >= cycle.deadline) {
      this.endReclaim();
      this.events.onLog?.(
        "warn",
        `pippi did not come back after ${Math.max(1, Math.round(this.config.reclaimMs / 1000))}s; press Enter here to attach it`,
      );
      return;
    }
    this.reclaimScanning = true;
    const waiting = await this.pippiWaiting();
    this.reclaimScanning = false;
    // Either the timer was cancelled (a claim landed, the bridge was turned off)
    // or a newer drop re-armed it while the scan was out; either way this
    // continuation has no business scheduling a second attempt on top of it.
    if (!this.reclaim) return;
    if (waiting) await this.connect();
    if (!this.reclaim || this.connected) return;
    cycle.delay = Math.min(cycle.delay * 2, RECLAIM_MAX_DELAY_MS);
    this.scheduleReclaim();
  }

  /**
   * Is the pippi awake and unclaimed right now? A scan that fails and a scan
   * that found nothing get the same answer -- not found -- and both mean "ask
   * again later" rather than "grab it anyway", so a busy adapter cannot turn
   * into a link stolen from another window.
   */
  private async pippiWaiting(): Promise<boolean> {
    const device = (this.config.device ?? "").trim().toLowerCase();
    const name = (this.config.deviceName ?? "").trim().toLowerCase();
    if (!device) return false;
    try {
      const seen = await this.transport.scan(RECLAIM_SCAN_MS);
      return seen.some((r) => {
        const address = (r.address ?? "").trim().toLowerCase();
        const found = (r.name ?? "").trim().toLowerCase();
        return address === device || (found !== "" && found === name);
      });
    } catch {
      return false;
    }
  }

  /** Stop chasing without a word: used when something else already explained it. */
  private endReclaim(): void {
    clearTimeout(this.reclaimTimer);
    this.reclaimTimer = undefined;
    this.reclaim = undefined;
  }

  /** Called from the link-up edge: the chase is over, and it worked. */
  private noteReclaimed(): void {
    if (!this.reclaim) return;
    const secs = Math.max(1, Math.round((Date.now() - this.reclaim.startedAt) / 1000));
    this.endReclaim();
    this.events.onLog?.("info", `pippi back after ${secs}s`);
  }

  // ------------------------------------------------------------- device lines

  private handleDeviceLine(line: Record<string, unknown>): void {
    if (line.ack !== undefined) {
      const waiter = this.pendingAcks.get(String(line.ack));
      if (waiter) {
        this.pendingAcks.delete(String(line.ack));
        waiter.resolve(line);
      }
      return;
    }
    if (line.cmd === "permission") {
      const decision = line as unknown as PermissionDecision;
      const active = this.activePrompt;
      if (!active || decision.id !== active.id) {
        // An error, not a warning, and it reaches the window: a human pressed a button on
        // the device, saw the pet acknowledge it, and nothing happened to their tool call.
        // Silent is the one thing this branch may not be.
        this.events.onLog?.(
          "error",
          `answer for ${decision.id} arrived while ${
            active ? `a different question was open (${active.id})` : "no question was open"
          }` +
            (this.lastPromptClosed ? `; the last question closed as ${this.lastPromptClosed}` : "") +
            ". The tool call is still waiting where it was asked.",
        );
        return;
      }
      const answer = decodeDeviceDecision(decision, active.prompt);
      if (answer === null) {
        // A press that vanishes silently is the one thing this branch may not do:
        // the question is still open, and the log says what came in and why it
        // could not be used.
        this.events.onLog?.(
          "error",
          `the pippi answered ${decision.id} with decision ${JSON.stringify(String(decision.decision))}` +
            (decision.index !== undefined ? ` index ${decision.index}` : "") +
            (decision.value !== undefined ? ` value ${decision.value}` : "") +
            `, which this ${active.prompt.kind ?? "confirm"} question cannot use; it is still waiting`,
        );
        return;
      }
      this.events.onLog?.("info", `${decision.id} answered ${describeQuestionAnswer(answer)} on the pippi`);
      active.resolve({ outcome: "answered", answer });
      return;
    }
    // Anything else (unexpected cmd, future firmware events) is just liveness.
  }

  /** Send a command with a `cmd` field and await its matching ack. */
  async sendCommand(
    cmd: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 5_000,
  ): Promise<Record<string, unknown>> {
    if (!this.connected) return { ack: cmd, ok: false, error: "not connected" };
    if (this.pendingAcks.has(cmd)) return { ack: cmd, ok: false, error: "command in flight" };
    return await new Promise<Record<string, unknown>>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingAcks.delete(cmd)) resolve({ ack: cmd, ok: false, error: "ack timeout" });
      }, timeoutMs);
      timer.unref?.();
      this.pendingAcks.set(cmd, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.transport.write(encodeLine({ cmd, ...payload }));
    });
  }

  async pollStatus(): Promise<DeviceStatus | undefined> {
    const ack = await this.sendCommand("status", {}, 4_000);
    if (!ack.ok) return undefined;
    const status = { ...(ack.data as Record<string, unknown> | undefined), at: Date.now() } as DeviceStatus;
    this.lastStatus = status;
    // The compatibility handshake (REFERENCE.md): the first status ack after a
    // connect names the firmware, and we compare it against the floor this
    // bridge was tested against. Once per link, because the poll repeats every
    // couple of seconds and the same warning on every beat is noise that
    // buries the one useful line.
    if (this.linkUp && !this.versionChecked) {
      this.versionChecked = true;
      const cmp = typeof status.version === "string"
        ? compareVersions(status.version, MIN_FIRMWARE_VERSION)
        : null;
      if (cmp === null) {
        this.events.onLog?.(
          "warn",
          `firmware did not report a version; expected at least v${MIN_FIRMWARE_VERSION} -- treating it as unknown, not compatible`,
        );
      } else if (cmp < 0) {
        this.events.onLog?.(
          "warn",
          `firmware version v${status.version} is older than this bridge's floor v${MIN_FIRMWARE_VERSION}; fields may go missing`,
        );
      }
    }
    this.events.onStatus?.(status);
    return status;
  }

  // ------------------------------------------------------------- approval gate

  /**
   * Ask the human to approve a tool call. Queued: the device shows one prompt
   * at a time, so concurrent tool calls line up rather than clobber each
   * other's prompt id.
   */
  async requestApproval(request: ApprovalRequest): Promise<ApprovalOutcome> {
    if (!this.enabled || this.config.approvals === "off") {
      return Promise.resolve("unavailable" as const);
    }
    const result = await this.requestQuestion({
      kind: "confirm",
      tool: request.tool,
      hint: request.hint,
      id: request.id,
      signal: request.signal,
      localPrompt:
        request.localPrompt === undefined
          ? undefined
          : async (signal) => {
              const answer = await request.localPrompt!(signal);
              if (answer === null || answer === undefined) return null;
              return { kind: "confirm", approved: answer === true };
            },
    });
    return mapApprovalOutcome(result);
  }

  private claimForApproval(humanInitiated = false): Promise<void> {
    if (this.claimFailedAt !== 0 && Date.now() - this.claimFailedAt < CLAIM_COOLDOWN_MS) return Promise.resolve();
    // Shared, not per call. Five gated tool calls in one turn are one trip to the
    // radio: without this each of them put a `Disconnect` on the bus, started its own
    // dial, and had that dial taken away by the next one -- five disconnects and four
    // logged failures for what is one attempt to ask one question.
    this.approvalClaim ??= this.acquireApprovalClaim(humanInitiated).finally(() => {
      this.approvalClaim = undefined;
    });
    return this.approvalClaim;
  }

  private async acquireApprovalClaim(humanInitiated: boolean): Promise<void> {
    // An approval does not go through the board's ranking, and it is worth being exact
    // about why: the other window is not asking anything, this one has a tool call
    // parked on an answer that has to be given where a human can see it, and losing
    // that contest to an idle window is how a question ends up with nobody in it.
    // What it does respect is a question already on the screen -- so it waits for the
    // mask, then claims, then puts its own question up and masks the rest.
    if (!(await this.waitForMask())) return;
    await this.preDelayFor(humanInitiated ? "human" : "approval");
    // The first mask is a reservation, taken before the radio is touched: a question
    // five seconds away from being on the screen should already keep another window
    // from settling in. The prompt's own `touchMask` then restamps it, and that second
    // write is the one the arithmetic runs on -- the deadline moves to when the question
    // actually appeared, which is when the pet's dialog started its own count.
    this.board.touchMask();
    // The mask is written whether or not the claim can be, because the question is
    // real either way: it gets asked in the terminal regardless. What a failed stamp
    // cancels is asking it of the pet -- no claim, no radio.
    if (this.stampClaim()) await withBudget(this.connect(), this.config.claimBudgetMs);
    if (!this.connected) {
      this.claimFailedAt = Date.now();
      this.board.clearMask();
    }
  }

  /**
   * How long to sit before taking the radio, depending on who asked. A human-driven
   * claim is capped by the approval timeout it is parked behind -- delaying a claim
   * past the moment its own question stops mattering is just a longer way of failing
   * -- and a claim nobody is waiting on gets the configured grace.
   */
  private async preDelayFor(priority: "human" | "approval"): Promise<void> {
    // Nothing held and nothing targetable: there is no handover in flight to protect,
    // and a session with no pippi configured has to fall through to the terminal right
    // away -- waiting first would be a silent tax on every gated tool call in a window
    // that is not using the pet at all.
    if (this.connected || (this.config.device ?? "") === "") return;
    const configured = this.config.claimPreDelayMs;
    const ms = priority === "human"
      ? Math.min(configured, this.config.approvalTimeoutMs)
      : configured;
    if (ms <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Wait out another session's question. Bounded by that question's own timeout -- the
   * clock it runs on is not ours, and past that point it is either answered or gone --
   * and then the ask falls back to the terminal, which is the degraded path the bridge
   * already has for a pippi it cannot reach.
   */
  private async waitForMask(): Promise<boolean> {
    for (;;) {
      const held = this.board.maskHeld();
      if (held === undefined) return true;
      // The wait is the mask's remaining life and nothing more. Somebody else's
      // question has a start time in that file's mtime and a length in a constant both
      // processes read the same way, so the moment it stops meaning anything is
      // computable rather than something to poll for and hope about -- waiting the full
      // timeout from here would be a second question's worth of delay charged to this
      // one, and waiting past it at all would mean this session outlasted the only
      // evidence it was acting on.
      const left = this.board.maskTtlMs - held.ageMs;
      if (left <= 0) {
        this.events.onLog?.(
          "warn",
          `pid ${this.board.maskOwner()} has had a question on the pippi for ` +
            `${Math.max(1, Math.round(held.ageMs / 1000))}s; asking in the terminal`,
        );
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(MASK_POLL_MS, left)));
    }
  }

  /**
   * Ask the human anything: yes/no, a choice among alternatives, a number.
   *
   * The approval question is one instance of this, and the instance the
   * device wire was built for; the rest is the same machinery — claim, queue,
   * mask, device/terminal race, timeout — with an answer vocabulary that is
   * not a boolean. A kind the firmware cannot draw is never sent to it: the
   * question goes to the terminal alone, and the log says why once.
   */
  async requestQuestion(request: QuestionRequest): Promise<QuestionResult> {
    if (!this.enabled) return { outcome: "unavailable", why: "the bridge is off" };
    const kind = request.kind ?? "confirm";
    const prompt = clampPrompt({
      id: request.id ?? newPromptId(),
      kind,
      tool: request.tool,
      hint: request.hint,
      options: request.options,
      defaultIndex: request.defaultIndex,
      min: request.min,
      max: request.max,
      value: request.value,
      step: request.step,
      unit: request.unit,
    });
    // The kind that survived the clamp: a select that lost its list is a
    // confirm now, and only a confirm is something old firmware can draw.
    const effectiveKind = prompt.kind ?? "confirm";
    if (!this.deviceSupports(effectiveKind)) {
      this.noteKindUnsupported(effectiveKind);
      if (!request.localPrompt) {
        return {
          outcome: "unavailable",
          why: `firmware cannot render ${effectiveKind} questions and no terminal prompt was given`,
        };
      }
      return this.askLocally(request, prompt);
    }
    if (!this.connected) {
      // A question that blocks a tool is worth interrupting another session for:
      // wherever the human is looking, that is where the answer has to be given.
      // But the radio may simply be off, and a tool call must not be parked behind
      // it -- so the wait is budgeted, and failures cool off. A claim that lands
      // later still attaches.
      // Read before the claim, not after: if the claim is what takes a while, an abort
      // during it is a human who changed their mind, and that must not be mistaken for
      // a claim nobody made.
      const humanInitiated = request.signal === undefined || !request.signal.aborted;
      await this.claimForApproval(humanInitiated);
      if (!this.connected) return { outcome: "unavailable" };
    }
    return this.queueQuestion(request, prompt, effectiveKind);
  }

  /**
   * Can the pet actually draw this kind — and answer it in the shape its kind
   * answers in? An unknown firmware version is "no": a question the panel
   * cannot render must not be sent to it, and confirm is the one kind every
   * version that speaks this protocol at all can draw.
   */
  private deviceSupports(kind: QuestionKind): boolean {
    if (kind === "confirm") return true;
    const version = this.lastStatus?.version;
    if (typeof version !== "string") return false;
    const cmp = compareVersions(version, QUESTION_KINDS_MIN_FIRMWARE);
    return cmp !== null && cmp >= 0;
  }

  private readonly kindUnsupportedNoted = new Set<QuestionKind>();

  /** Once per kind: "the pet cannot draw this" is a fact, not an event per question. */
  private noteKindUnsupported(kind: QuestionKind): void {
    if (this.kindUnsupportedNoted.has(kind)) return;
    this.kindUnsupportedNoted.add(kind);
    const version = this.lastStatus?.version;
    this.events.onLog?.(
      "warn",
      `firmware ${version ? `v${version}` : "(version unknown)"} cannot render ${kind} questions; ` +
        `they need v${QUESTION_KINDS_MIN_FIRMWARE}+ and are asked in the terminal instead`,
    );
  }

  /**
   * The terminal-only race, for questions the device cannot draw. No claim and
   * no queue: there is no pet in the picture, and a question nobody asked the
   * radio about does not get to interrupt it.
   */
  private askLocally(request: QuestionRequest, prompt: Prompt): Promise<QuestionResult> {
    return new Promise<QuestionResult>((resolve) => {
      const controller = new AbortController();
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: QuestionResult, why = ""): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.lastPromptClosed = `${prompt.id} → ${describeQuestionResult(result)}${why ? ` (${why})` : ""}`;
        request.signal?.removeEventListener("abort", onAbort);
        controller.abort();
        resolve(result);
      };
      const onAbort = (): void =>
        finish({ outcome: "unavailable", why: "pi called off the question" }, "pi called off the question");
      request.signal?.addEventListener("abort", onAbort, { once: true });
      // Ref'd, on purpose, for the same reason the device race's timer is: an
      // awaited question has no other way to end, and a quiet process must not
      // exit around it.
      if (this.config.approvalTimeoutMs > 0) {
        timer = setTimeout(() => finish({ outcome: "timeout" }, "no answer in time"), this.config.approvalTimeoutMs);
      }
      void Promise.resolve()
        .then(() => request.localPrompt!(controller.signal))
        .then((answer) => {
          if (answer === null || answer === undefined) return;
          const decoded = decodeQuestionAnswer(answer, prompt);
          if (decoded === null) {
            this.events.onLog?.(
              "error",
              `the terminal answered ${prompt.id} with a ${answer.kind}, which this ${prompt.kind ?? "confirm"} question cannot use`,
            );
            return;
          }
          finish({ outcome: "answered", answer: decoded }, "answered in the terminal");
        })
        .catch(() => {
          /* no local answer; the timeout still applies */
        });
    });
  }

  private queueQuestion(
    request: QuestionRequest,
    prompt: Prompt,
    kind: QuestionKind,
  ): Promise<QuestionResult> {
    const run = this.gateChain.then(() => this.runQuestion(request, prompt, kind));
    // Keep the queue alive even if a single question rejects.
    this.gateChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private runQuestion(
    request: QuestionRequest,
    prompt: Prompt,
    kind: QuestionKind,
  ): Promise<QuestionResult> {
    if (!this.connected) {
      return Promise.resolve({ outcome: "unavailable", why: "the link went down before the question ran" });
    }
    const id = prompt.id;

    return new Promise<QuestionResult>((resolve) => {
      const controller = new AbortController();
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (result: QuestionResult, why = ""): void => {
        if (settled) return;
        settled = true;
        this.lastPromptClosed = `${id} → ${describeQuestionResult(result)}${why ? ` (${why})` : ""}`;
        clearTimeout(timer);
        // The question is answered, so a link that went down underneath it has no more
        // claim on anyone's attention.
        clearTimeout(this.promptGrace);
        this.promptGrace = undefined;
        this.promptOnPanel = false;
        this.promptDrawnAt = undefined;
        this.board.clearMask();
        request.signal?.removeEventListener("abort", onAbort);
        controller.abort();
        this.activePrompt = undefined;
        this.sendSnapshot(true);
        resolve(result);
      };
      // pi's own abort signal, which is the agent's, not the human's: a new message, an
      // Escape, or anything else that cancels the tool call lands here. It is worth
      // naming in the log because it is the one path where the pippi's answer can arrive
      // for a question this session has already given up on.
      const onAbort = (): void =>
        finish({ outcome: "unavailable", why: "pi called off the tool call" }, "pi called off the tool call");

      this.activePrompt = { id, prompt, resolve: finish };
      this.promptOnPanel = false;
      this.promptDrawnAt = undefined;
      request.signal?.addEventListener("abort", onAbort, { once: true });
      // Mask, then draw, and only once. The mtime of that file is when the question
      // started -- the same instant the pet's own dialog starts -- and every party
      // decides whether the question is still live by the same subtraction against the
      // same constant. Refreshing it would move the start time, which is the one thing
      // the arithmetic is not allowed to lose: a refreshed mask is an approval that
      // outlives its own timeout and quietly grounds every other window on the machine.
      // The claim stamp beside it is a different matter: this session already made its
      // claim to get here, so a stamp that fails at this point costs the pet's screen
      // and does not call off a question the human is about to answer in the terminal.
      this.stampClaim();
      this.board.touchMask();
      this.sendSnapshot(true);

      if (this.config.approvalTimeoutMs > 0) {
        // Ref'd, on purpose, and this line is the whole approval contract. A timer can
        // be marked `unref` to tell node not to stay alive for it, and this one was --
        // which reads as harmless, because the process has a terminal and a radio and
        // something else always pending. But somebody is waiting on the *outcome* of
        // this timer: an awaited tool call has no other way to end. So on a quiet
        // process the loop empties, node exits with the await abandoned, and the session
        // side of an approval waits forever while the device clears its own prompt on
        // schedule. Anything that resolves a promise somebody is holding is a handle.
        timer = setTimeout(() => finish({ outcome: "timeout" }, "no answer in time"), this.config.approvalTimeoutMs);
      }

      if (request.localPrompt) {
        void Promise.resolve()
          .then(() => request.localPrompt!(controller.signal))
          .then((answer) => {
            if (answer === null || answer === undefined) return;
            const decoded = decodeQuestionAnswer(answer, prompt);
            if (decoded === null) {
              this.events.onLog?.(
                "error",
                `the terminal answered ${id} with a ${answer.kind}, which this ${kind} question cannot use`,
              );
              return;
            }
            finish({ outcome: "answered", answer: decoded }, "answered in the terminal");
          })
          .catch(() => {
            /* no local answer; the device and the timeout still apply */
          });
      }
    });
  }

  private rejectActivePrompt(why: string): void {
    const id = this.activePrompt?.id;
    if (id) {
      this.lastPromptClosed = `${id} → unavailable (${why})`;
      this.events.onLog?.("warn", `calling off ${id}: ${why}`);
    }
    this.activePrompt?.resolve({ outcome: "unavailable", why });
    this.activePrompt = undefined;
  }

  /**
   * The link went down with a question outstanding. The question stays open.
   *
   * It used to be called off here, and that was wrong in a way the panel cannot show:
   * the device keeps drawing a question it was never told to clear, the human presses A,
   * the answer arrives for a prompt this session stopped tracking -- and the tool call is
   * still waiting in a terminal, for a decision they believe they already gave. A button
   * press on a screen that still shows the question is a fact about the world, and the
   * bridge has no business disagreeing with it.
   *
   * So the prompt rides the drop. `handleTransportState` sends a snapshot when the link
   * comes back and `buildSnapshot` derives the prompt from `activePrompt`, so the same
   * question with the same id goes back to the panel and an answer to it resolves again.
   * The grace timer is what keeps a pippi that is really gone from turning that into an
   * infinite wait, and it is the only thing standing between `approvalTimeoutMs: 0` and a
   * tool call that never ends because a device was switched off.
   */
  private holdPromptThroughDrop(): void {
    const active = this.activePrompt;
    if (!active || this.promptGrace) return;
    const grace = this.config.promptLinkGraceMs;
    const drawnFor = this.promptDrawnAt === undefined ? -1 : Date.now() - this.promptDrawnAt;
    if (!this.promptOnPanel || grace <= 0 || drawnFor < PROMPT_UNSEEN_MS) {
      // Either the panel never had it, or it has had it for less than a second: nobody could
      // have answered it yet, so there is no press in flight to honour. A pippi that cannot
      // be reached is undeliverable, which is not the same as unanswered, and the session
      // should hear that now rather than after a grace nobody could use. (The transport
      // reports a dead link late, so "how long the question was up" is the only evidence this
      // side of the radio has that the question was ever drawn at all.)
      this.rejectActivePrompt("the link went down before anyone could answer");
      return;
    }
    // The approval timer keeps running. It is the human's deadline for answering, not the
    // radio's, and a second of Bluetooth is not a reason to hand them more time: pausing it
    // would need the timer hoisted out of `runQuestion` into a field and a resume path, for a
    // story ("the radio ate my timeout") nobody acting on the outcome cares about. What the
    // grace adds on top is a second, shorter bound, and it is the one that decides what a
    // pippi that never comes back is called -- `unavailable`, not `timeout`.
    this.events.onLog?.(
      "info",
      `link dropped with ${active.id} on the panel; holding the question for ${Math.round(grace / 1000)}s`,
    );
    this.promptGrace = setTimeout(() => {
      this.promptGrace = undefined;
      this.rejectActivePrompt(`the pippi had not come back in ${Math.round(grace / 1000)}s`);
    }, grace);
  }

  // ------------------------------------------------------------- turn events

  sendTurn(role: "assistant", content: unknown[]): void {
    if (!this.config.turnEvents || !this.connected) return;
    const event: TurnEvent = { evt: "turn", role, content };
    const line = encodeTurn(event);
    if (line) this.transport.write(line);
    else this.events.onLog?.("info", "turn event dropped (too large)");
  }

  // ------------------------------------------------------------- folder push

  /**
   * Stream a flat character folder to the device (REFERENCE.md "Folder push").
   * Sequential and ack-driven; the device decodes as it goes.
   */
  async pushCharacter(
    files: Array<{ name: string; data: Buffer }>,
    options: { name?: string; total?: number; onProgress?: (sent: number, total: number) => void } = {},
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.connected) return { ok: false, error: "not connected" };
    const total = options.total ?? files.reduce((sum, file) => sum + file.data.length, 0);
    const begin = await this.sendCommand("char_begin", { name: options.name ?? "pet", total }, 6_000);
    if (!begin.ok) return { ok: false, error: String(begin.error ?? "char_begin rejected") };

    let sent = 0;
    for (const file of files) {
      const start = await this.sendCommand("file", { path: file.name, size: file.data.length }, 6_000);
      if (!start.ok) return { ok: false, error: `file ${file.name}: ${start.error ?? "rejected"}` };
      for (let offset = 0; offset < file.data.length; offset += 256) {
        const chunk = file.data.subarray(offset, offset + 256).toString("base64");
        const ack = await this.sendCommand("chunk", { d: chunk }, 4_000);
        if (!ack.ok) return { ok: false, error: `chunk ${offset} of ${file.name}: ${ack.error ?? "failed"}` };
        sent += Math.min(256, file.data.length - offset);
        options.onProgress?.(sent, total);
      }
      const end = await this.sendCommand("file_end", {}, 10_000);
      if (!end.ok) return { ok: false, error: `file_end ${file.name}: ${end.error ?? "failed"}` };
      if (typeof end.n === "number" && end.n !== file.data.length) {
        return { ok: false, error: `${file.name}: device wrote ${end.n} of ${file.data.length} bytes` };
      }
    }
    const done = await this.sendCommand("char_end", {}, 10_000);
    return done.ok ? { ok: true } : { ok: false, error: String(done.error ?? "char_end failed") };
  }
}

/**
 * Ask a human in the terminal, but not past the approval window.
 *
 * The approval timeout is a constant, and every party on this machine already has it:
 * that is what makes the mask work without a single message between sessions -- a
 * question is live while `now - mtime(APPROVAL) <= TIMEOUT` and is not afterwards, and
 * nobody has to be told. The terminal had not got that memo. A dialog there is waiting
 * for an answer with no clock attached to it, so a session whose pet was unavailable
 * parked the tool call indefinitely, and the only thing that ever ended was a human
 * walking over to the keyboard. Same constant, same arithmetic, one fewer way for the
 * surfaces of one approval to disagree about whether the question is still being asked.
 *
 * Expiry is a `null`, the same value a dismissed dialog returns: neither surface may
 * invent an answer, and a window that closed is not a denial -- it is the absence of
 * one, which the caller already knows how to report.
 */
export async function askWithDeadline(
  ask: (signal: AbortSignal) => Promise<boolean | null>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean | null> {
  const controller = new AbortController();
  signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  if (signal?.aborted) controller.abort(signal.reason);
  if (timeoutMs <= 0) {
    // No window configured means the human is in no hurry, not that the asking is off.
    try {
      return await ask(controller.signal);
    } catch {
      return null;
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ask(controller.signal),
      // Ref'd, like the prompt's own timer: a promise somebody is holding can only be
      // ended by a handle, so a timer that is allowed to be skipped is a tool call that
      // is allowed to hang.
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort(new Error("approval window closed"));
          resolve(null);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function clockTime(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
