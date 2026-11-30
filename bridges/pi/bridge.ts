/**
 * BuddyBridge: the pi-side brain of the integration.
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
  type ApprovalPolicy,
} from "./approvals.ts";
import {
  type PermissionDecision,
  type Phase,
  type Snapshot,
  type TurnEvent,
  type UsageInfo,
  clampSnapshot,
  encodeLine,
  encodeSnapshot,
  encodeTurn,
  localMidnightEpoch,
  oneLine,
  timeSync,
  truncateBytes,
  MAX_PROMPT_HINT_BYTES,
} from "./protocol.ts";
import type { BridgeTransport, ScanResult, TransportState } from "./transport.ts";

export type { ApprovalPolicy };

export type ApprovalOutcome = "once" | "deny" | "timeout" | "unavailable";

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
   * is how the bridge checks whether the buddy is free to be taken back, and a
   * buddy saved by name (PI_BUDDY_DEVICE) has no address to compare.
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
   * How long a blocked tool call waits for this session to take the buddy over
   * from another pi process before asking in the terminal instead.
   */
  claimBudgetMs: number;
  /**
   * How long to keep taking the buddy back after it fell off a live link with
   * nobody asking for it -- a reset, a flash, a battery swap, a walk out of
   * range. 0 means never: let go of the radio and wait for Enter.
   */
  reclaimMs: number;
  /**
   * Pause before the first auto-reclaim. Two reasons it is not small: the buddy
   * is still in its bootloader for the first seconds after a reset, and another
   * window's claim takes 4-6s to land (release_link, then connect), so a hasty
   * scan sees a buddy that is merely mid-claim and takes it off them.
   */
  reclaimFirstMs: number;
  /**
   * Losing the link this soon after an auto-reclaim means somebody took it back,
   * not that the buddy fell over again, and chasing that is a fight: each claim
   * is the drop that arms the other side. One session therefore gets one chase
   * per human decision -- see `intentAt`. Measured on hardware before that rule
   * existed: nine hand-overs in 56s between two windows, no human involved.
   */
  reclaimFightMs: number;
  /**
   * Short label for this session, sent with a pending permission prompt so the
   * device can show which pi window is asking. Deliberately not persisted: a tag
   * that followed you into every window would read the same everywhere and tell
   * you nothing.
   */
  tag?: string;
}

export const DEFAULT_CONFIG: BridgeConfig = {
  approvals: "dangerous",
  approvalTimeoutMs: 60_000,
  keepaliveMs: 10_000,
  statusPollMs: 15_000,
  turnEvents: false,
  minSnapshotGapMs: 400,
  claimBudgetMs: 3_000,
  reclaimMs: 120_000,
  reclaimFirstMs: 12_000,
  reclaimFightMs: 30_000,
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
 * How long to stop trying to take the buddy over after a failed attempt, for
 * approval-driven claims only. A background session cannot reach the pet when it
 * is asleep, and paying `claimBudgetMs` on every gated tool call -- while yanking
 * the link from the window the human is in each time -- is worse than asking in
 * the terminal. Enter and `/buddy connect` are human decisions and ignore this.
 */
const CLAIM_COOLDOWN_MS = 15_000;

// Auto-reclaim cadence, after the grace in DEFAULT_CONFIG. The gap doubles so a
// buddy that is switched off costs one short scan every twenty seconds rather
// than a hammering on the adapter -- a wedged `org.bluez.Error.InProgress` is
// what an unbounded retry loop left behind last time this was tried.
const RECLAIM_MAX_DELAY_MS = 20_000;
/** How long to listen for advertisements before deciding the buddy is not there. */
const RECLAIM_SCAN_MS = 2_500;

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

export class BuddyBridge {
  readonly config: BridgeConfig;
  private readonly transport: BridgeTransport;
  private readonly store: StateStore;
  private readonly events: BridgeEvents;

  private enabled = true;
  private sessionOpen = false;
  private running = false;
  private completed = false;
  private stopped = false;
  private uiPrompt = false;
  private uiPromptLabel = "";
  private lastActivity = "";
  private entries: string[] = [];
  private tools = new Map<string, ToolRow>();
  private tokensTotal = 0;
  private tokensToday = 0;
  private dayEpoch = localMidnightEpoch();
  private activePrompt?: {
    id: string;
    tool: string;
    hint: string;
    resolve: (outcome: ApprovalOutcome) => void;
  };
  private gateChain: Promise<void> = Promise.resolve();
  private pendingAcks = new Map<string, { resolve: (msg: Record<string, unknown>) => void }>();
  private keepalive?: ReturnType<typeof setInterval>;
  private statusPoll?: ReturnType<typeof setInterval>;
  private completeTimer?: ReturnType<typeof setTimeout>;
  private snapshotTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private lastSnapshotAt = 0;
  private lastStatus?: DeviceStatus;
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
  /** Non-null between an unasked-for link drop and either getting it back or giving up. */
  private reclaim?: { deadline: number; delay: number; startedAt: number };
  private reclaimTimer?: ReturnType<typeof setTimeout>;
  private reclaimScanning = false;
  /**
   * When the human last said this window should have the buddy: typed in it, picked
   * a device, `/buddy on`. 0 until they do. This is the authority a chase is drawn
   * from, and unlike a link it is not refreshed by taking the buddy back -- which
   * is the whole reason two windows can no longer chase each other in circles.
   */
  private intentAt = 0;
  /** When an auto-reclaim last handed this session the link. 0 = never. */
  private autoHeldAt = 0;
  /**
   * Set when a link was lost to another window right after this one took it back
   * automatically, so the chase stopped rather than gave up. It is the difference
   * between a status line that says "disconnected" and one that says what actually
   * happened and what ends it, and it clears on the next decision at the keyboard.
   */
  private foughtAway = false;

  constructor(transport: BridgeTransport, store: StateStore, events: BridgeEvents = {}) {
    this.transport = transport;
    this.store = store;
    this.events = events;
    this.config = { ...DEFAULT_CONFIG };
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
      }
    });
    await this.transport.start().catch((error) => {
      this.events.onLog?.("error", `transport failed to start: ${errorMessage(error)}`);
    });
    this.startTimers();
    // Deliberately not connecting. Several pi processes can be open at once and
    // there is one buddy, so a session that attached merely by starting would
    // steal the pet from the window the human is actually in. `connect` happens
    // on human input (noteUserInput) or on an explicit command.
    if (this.enabled && this.config.device && this.config.device !== "") {
      this.events.onLog?.("info", "standby: press Enter in this session to attach the buddy");
    }
  }

  /** Called from pi's session_shutdown. Idempotent. */
  async stop(): Promise<void> {
    const wasOpen = this.sessionOpen;
    this.sessionOpen = false;
    this.endReclaim();
    this.stopTimers();
    this.rejectActivePrompt("unavailable");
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
      void this.transport.close().catch(() => undefined);
      this.stopTimers();
    } else {
      this.intentAt = Date.now();
      this.foughtAway = false;
      this.startTimers();
      void this.connect();
    }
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
   * things to show a human: one needs Enter, the other needs the buddy waking up.
   */
  get hasAttachedOnce(): boolean {
    return this.everLinkUp;
  }

  get connected(): boolean {
    return this.transport.state.connected;
  }

  /**
   * True between an unasked-for link drop and getting the buddy back (or giving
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
    return this.foughtAway;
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
    this.intentAt = Date.now();
    this.foughtAway = false;
    this.store.save({ device: target, deviceName: name });
    this.config.device = target;
    if (name !== undefined) this.config.deviceName = name;
    await this.connect();
  }

  /**
   * Connect, taking the link from another pi session if it holds one.
   *
   * Every caller is a human decision -- Enter in this window (noteUserInput),
   * `/buddy connect`, `/buddy on`, a tool call that needs an answer from a
   * background session -- except the reclaim ladder, which calls it on its own
   * schedule and is bounded by chaseable() and inFight() instead. Nothing here
   * retries on its own: if it did, N open sessions would each reconnect the moment
   * the pet dropped, which is worse than not connected because it makes the
   * adapter unusable for all of them.
   */
  async connect(): Promise<void> {
    if (!this.enabled || !this.sessionOpen) return;
    if (!this.config.device || this.config.device === "") return;
    await this.transport.claim(this.config.device).catch((error) => {
      this.events.onLog?.("error", `connect failed: ${errorMessage(error)}`);
    });
  }

  /**
   * `/buddy forget`: this session stops wanting the device, so the reclaim policy
   * stops chasing it. The store is the caller's to clear (it also drops the
   * pairing), and the bridge keeps working: typing here just has nothing to
   * attach to until a scan finds a buddy again.
   */
  forgetDevice(): void {
    this.endReclaim();
    this.config.device = undefined;
    this.config.deviceName = undefined;
  }

  /**
   * Human input arrived in this pi window, so the buddy follows it here.
   *
   * This is the whole session-hopping policy: the pet belongs to whoever the
   * human last typed at, and since there is one human, claims cannot race. It is
   * called for typed input only -- never for agent activity, tool events or
   * timers -- so a busy background session cannot win the device away from the
   * session being driven. Idempotent while already attached, because it is called
   * on every Enter.
   */
  noteUserInput(): void {
    // Stamped before the early returns: typing here is what authorizes a chase
    // later, and that has to be recorded even when this window already has the
    // buddy and there is nothing to connect. It also ends a lost fight, which is
    // exactly what the message asking for Enter is on about.
    this.intentAt = Date.now();
    this.foughtAway = false;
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
    if (row && isError) {
      this.pushEntry(`✗ ${row.name} failed`);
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
    if (!(tokens > 0) || !(windowMs >= BuddyBridge.MIN_TIMED_MS)) return false;
    const rate = tokens / (windowMs / 1000);
    if (!Number.isFinite(rate) || rate <= 0) return false;
    samples.push(rate);
    if (samples.length > BuddyBridge.SPEED_WINDOW) samples.shift();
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
    if (persisted.approvals && !explicit.has("approvals")) this.config.approvals = persisted.approvals;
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
    this.entries = [stamped, ...this.entries.filter((entry) => entry !== stamped)].slice(0, 8);
  }

  buildSnapshot(): Snapshot {
    this.rolloverDay();
    const prompt = this.activePrompt
      ? {
          id: this.activePrompt.id,
          tool: this.activePrompt.tool,
          hint: this.activePrompt.hint,
          tag: this.config.tag,
        }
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
    if (this.activePrompt) return `approve: ${this.activePrompt.tool}`;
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
  }

  private startTimers(): void {
    if (!this.keepalive) {
      this.keepalive = setInterval(() => {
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
      // Transports may repeat the same state; re-running the burst would put
      // duplicate time/owner/status/snapshot frames on the wire.
      if (this.linkUp) return;
      this.linkUp = true;
      this.everLinkUp = true;
      this.claimFailedAt = 0;
      this.foughtAway = false;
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
      if (wasUp && this.enabled) {
        // The pet is gone, and the two ways that happens are indistinguishable
        // from here: the human took it to another window, or nobody did anything.
        // A chase is allowed for the second reading, and what makes it safe is
        // that a chase is paid for out of the human's last decision rather than
        // out of the link itself, so taking the buddy back never earns the right
        // to take it back again. See inFight() and armReclaim().
        if (this.inFight()) {
          this.foughtAway = true;
          this.events.onLog?.(
            "warn",
            "buddy taken by another window; press Enter here to settle it",
          );
          void this.transport.close().catch(() => undefined);
        } else if (this.chaseable()) this.armReclaim();
        else void this.transport.close().catch(() => undefined);
      }
      this.rejectActivePrompt("unavailable");
    }
  }

  /**
   * True when there is a saved buddy worth chasing, the human has asked for it
   * here at some point, and nothing in this session says "leave it alone"
   * (`/buddy off`, session_shutdown -- both of which `endReclaim` and clear any
   * timer already running).
   *
   * The human-input term is not decoration: a session only ever reaches for the
   * buddy without being asked if somebody has typed in it. A background agent that
   * attached through an approval has no such credit, so when the human's Enter in
   * another window takes the pet, the background session lets go instead of
   * helping itself back.
   */
  private chaseable(): boolean {
    return (
      this.sessionOpen &&
      this.config.reclaimMs > 0 &&
      this.intentAt > 0 &&
      (this.config.device ?? "") !== ""
    );
  }

  /**
   * True when this link was lost to a fight rather than to an accident: we took
   * the buddy back ourselves a moment ago, nothing since then came from the
   * keyboard, and now the link is gone again. Nobody resets a buddy twice in three
   * seconds; the other window reclaimed it, and its claim was the drop. Chasing
   * that is how two windows trade the pet forever, because every claim is exactly
   * the event that arms the other side -- so it stops here, out loud, and Enter
   * settles it wherever the human wants it.
   */
  private inFight(): boolean {
    if (this.autoHeldAt === 0) return false;
    if (this.intentAt > this.autoHeldAt) return false;
    return Date.now() - this.autoHeldAt <= this.config.reclaimFightMs;
  }

  /**
   * Take back a buddy that dropped by itself, on the strength of the last time a
   * human asked for it in this window.
   *
   * Each attempt asks whether the buddy is advertising first, which is the closest
   * thing to asking whether another window has it: a connected peripheral stops
   * advertising, so a buddy a window *holds* cannot be found. What the scan cannot
   * see is a window *claiming* -- a claim is release_link and then a 4-6s connect,
   * and for those seconds the buddy is advertising and looks free to everybody.
   * That is why the scan is not what keeps two windows honest, and cannot be: the
   * rule is that a chase is spent from the human's decision, so a fight is over by
   * the second exchange (inFight), and the grace above is what makes the first one
   * rare. Between them: one flap worst case, no loop, and Enter ends it.
   *
   * The transport is closed on the way in deliberately: the worker's own
   * connection loop reconnects with no idea who might be holding the link, and
   * this policy belongs to the bridge.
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
    this.events.onLog?.("info", "buddy link lost; taking it back");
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
    if (Date.now() >= cycle.deadline) {
      this.endReclaim();
      this.events.onLog?.(
        "warn",
        `buddy did not come back after ${Math.max(1, Math.round(this.config.reclaimMs / 1000))}s; press Enter here to attach it`,
      );
      return;
    }
    this.reclaimScanning = true;
    const waiting = await this.buddyWaiting();
    this.reclaimScanning = false;
    // Either the timer was cancelled (a claim landed, the bridge was turned off)
    // or a newer drop re-armed it while the scan was out; either way this
    // continuation has no business scheduling a second attempt on top of it.
    if (!this.reclaim) return;
    if (waiting) {
      await this.connect();
      // Only a claim that came from this chase counts as taking it by ourselves.
      // Stamping the human's Enter as well would make the next unremarkable drop
      // look like a fight and refuse a chase the human just asked for.
      if (this.connected) this.autoHeldAt = Date.now();
    }
    if (!this.reclaim || this.connected) return;
    cycle.delay = Math.min(cycle.delay * 2, RECLAIM_MAX_DELAY_MS);
    this.scheduleReclaim();
  }

  /**
   * Is the buddy awake and unclaimed right now? A scan that fails and a scan
   * that found nothing get the same answer -- not found -- and both mean "ask
   * again later" rather than "grab it anyway", so a busy adapter cannot turn
   * into a link stolen from another window.
   */
  private async buddyWaiting(): Promise<boolean> {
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
    this.events.onLog?.("info", `buddy back after ${secs}s`);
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
        this.events.onLog?.("warn", `ignoring decision for unknown prompt ${decision.id}`);
        return;
      }
      active.resolve(decision.decision === "once" ? "once" : "deny");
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
    if (!this.connected) {
      // A question that blocks a tool is worth interrupting another session for:
      // wherever the human is looking, that is where the answer has to be given.
      // But the radio may simply be off, and a tool call must not be parked behind
      // it -- so the wait is budgeted, and failures cool off. A claim that lands
      // later still attaches.
      await this.claimForApproval();
      if (!this.connected) return "unavailable" as const;
      return this.queueApproval(request);
    }
    return this.queueApproval(request);
  }

  private async claimForApproval(): Promise<void> {
    if (this.claimFailedAt !== 0 && Date.now() - this.claimFailedAt < CLAIM_COOLDOWN_MS) return;
    await withBudget(this.connect(), this.config.claimBudgetMs);
    if (!this.connected) this.claimFailedAt = Date.now();
  }

  private queueApproval(request: ApprovalRequest): Promise<ApprovalOutcome> {
    const run = this.gateChain.then(() => this.runApproval(request));
    // Keep the queue alive even if a single approval rejects.
    this.gateChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private runApproval(request: ApprovalRequest): Promise<ApprovalOutcome> {
    if (!this.connected) return Promise.resolve("unavailable");
    const id = request.id ?? newPromptId();
    const tool = truncateBytes(oneLine(request.tool), 19);
    const hint = truncateBytes(oneLine(request.hint), MAX_PROMPT_HINT_BYTES);

    return new Promise<ApprovalOutcome>((resolve) => {
      const controller = new AbortController();
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (outcome: ApprovalOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
        controller.abort();
        this.activePrompt = undefined;
        this.sendSnapshot(true);
        resolve(outcome);
      };
      const onAbort = () => finish("unavailable");

      this.activePrompt = { id, tool, hint, resolve: finish };
      request.signal?.addEventListener("abort", onAbort, { once: true });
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
        timer = setTimeout(() => finish("timeout"), this.config.approvalTimeoutMs);
      }

      if (request.localPrompt) {
        void Promise.resolve()
          .then(() => request.localPrompt!(controller.signal))
          .then((answer) => {
            if (answer === null || answer === undefined) return;
            finish(answer ? "once" : "deny");
          })
          .catch(() => {
            /* no local answer; the device and the timeout still apply */
          });
      }
    });
  }

  private rejectActivePrompt(outcome: ApprovalOutcome): void {
    this.activePrompt?.resolve(outcome);
    this.activePrompt = undefined;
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
