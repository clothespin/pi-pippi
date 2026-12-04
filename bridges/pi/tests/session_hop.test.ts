/**
 * Session hopping: several pi processes, one pippi, and the human's Enter is the
 * only thing that moves it -- unless the pippi let go by itself, which nobody
 * should have to press a key for.
 *
 * These assert ownership, not rendering: who may connect, who must not, and what
 * a blocked tool call does when the pet belongs to another window. The radio and
 * BlueZ are replaced by a fake transport that records every attempt to reach it,
 * including what a scan can see: a pippi another window is holding has stopped
 * advertising, which is how the bridge tells "free to take" from "someone is
 * already using it".
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { mkdtempSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { PippiBridge, MemoryStateStore } from "../bridge.ts";
import { ClaimBoard } from "../claims.ts";
import type { BridgeTransport, ScanResult, TransportEvent, TransportState } from "../transport.ts";

class HopTransport implements BridgeTransport {
  readonly kind = "hop";
  state: TransportState = { connected: false };
  sent: Array<Record<string, any>> = [];
  connects = 0;
  claims = 0;
  closes = 0;
  /** True when another session is holding the link: a claim never lands. */
  heldByOther = false;
  /** True when the pippi is unreachable: a claim never answers, like a dead radio. */
  hangClaims = false;
  /** What a scan sees. A pippi a window is holding has stopped advertising. */
  advertising = true;
  scans = 0;
  /**
   * The pippi is gone but BlueZ has not noticed: every write goes to a socket with
   * nothing behind it. `bluetoothctl power off`, a battery that died, a pet walked
   * out of the world -- the session still says attached, and the only evidence is
   * that the write came back failing. Mirrors the transport, which reports the gap once
   * rather than once per frame.
   */
  deadLink = false;
  reportedGap = false;
  /** How long the transport takes to notice. 0 reports in the same tick as the write. */
  gapDelayMs = 0;

  private listeners = new Set<(event: TransportEvent) => void>();

  async start(): Promise<void> {}

  async connect(): Promise<void> {
    this.connects++;
    if (this.heldByOther) throw new Error("connection refused: device is connected to another host");
    this.setState({ connected: true, address: "FA:KE:11:22:33:44", name: "Fake-Pippi" });
  }

  async claim(): Promise<void> {
    this.claims++;
    if (this.hangClaims) return new Promise<void>(() => {});
    if (this.heldByOther) {
      // A real claim drops the other process's link first, so the difference
      // between claim and connect is invisible here; the counters carry it.
      this.heldByOther = false;
    }
    this.setState({ connected: true, address: "FA:KE:11:22:33:44", name: "Fake-Pippi" });
  }

  async scan(): Promise<ScanResult[]> {
    this.scans++;
    if (!this.advertising) return [];
    return [{ address: "FA:KE:11:22:33:44", name: "Fake-Pippi" }];
  }

  write(line: string): void {
    if (this.deadLink) {
      if (this.reportedGap) return;
      this.reportedGap = true;
      setTimeout(() => {
        this.setState({
          connected: false,
          address: "FA:KE:11:22:33:44",
          error: "write dropped: not connected",
        });
      }, this.gapDelayMs);
      return;
    }
    this.sent.push(JSON.parse(line) as Record<string, any>);
  }

  async close(): Promise<void> {
    this.closes++;
    this.setState({ connected: false });
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Deliver a frame the way the radio delivers one: the device answered something,
   * so the bridge has to react to a decision it did not ask for. Prompt answers have
   * to be injectable, or the only thing a test can do with a question is let it time
   * out -- and "what happens when it is answered" is most of what there is to know.
   */
  inbound(line: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener({ type: "line", line });
  }

  setState(state: TransportState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener({ type: "state", state });
  }

  snapshots(): Array<Record<string, any>> {
    return this.sent.filter((frame) => frame.evt === "snap" || frame.total !== undefined);
  }
}

const DEVICE = "FA:KE:11:22:33:44";

/**
 * Chasing a dropped pippi is off by default, so every test that wants it says so.
 * The delays here are the test's own: the shipped ladder is in DEFAULT_CONFIG.
 */
const CHASE = { reclaimMs: 60_000, reclaimFirstMs: 10 };

function makeBridge(transport: HopTransport, config: Record<string, unknown> = {}) {
  return new PippiBridge(transport, new MemoryStateStore(), {}).start({
    device: DEVICE,
    approvalTimeoutMs: 50,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
    ...config,
  });
}

const settle = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A claim board of our own for the whole run, so that "another window" in a test
 * cannot stamp the real one -- which would have a test suite telling a live session
 * on this machine to stand down from its own pippi.
 */
const BOARD_DIR = mkdtempSync(join(tmpdir(), "hop-claims-"));

// One board, one mask: the file that says "a question is on the screen" is named for
// the board, not for the session, exactly as it has to be between real windows. In a
// test file where every window shares a directory that means a test which ends with a
// question open masks every test after it -- and the test after it fails somewhere far
// away, with a claim that never happens and no clue pointing back here.
afterEach(() => {
  try {
    unlinkSync(join(BOARD_DIR, "APPROVAL"));
  } catch {
    // Nothing was asking. That is the normal case.
  }
});
let nextPid = 1_000;

/**
 * A board identity for one simulated window. The pids are invented, so liveness has
 * to be too: a stamp from a process that does not exist is debris by design -- that
 * is what stops a window killed instead of quit from freezing everyone else out --
 * and a test whose fake pids all looked dead would be testing nobody competes.
 */
function window(): ClaimBoard {
  return new ClaimBoard({ dir: BOARD_DIR, pid: ++nextPid, isAlive: () => true });
}

/**
 * Age a window's stamp deliberately. The protocol is an ordering, and a test that
 * slept a real second per assertion to get one would be slow and still guessy
 * against a one-second clock.
 */
function typedAgo(board: ClaimBoard, seconds: number): void {
  board.touch();
  const at = Date.now() / 1000 - seconds;
  utimesSync(board.pathFor(), at, at);
}

test("starting a session does not take the pippi", async () => {
  const transport = new HopTransport();
  await makeBridge(transport);
  // This is the whole point: a second pi window opening must not steal the pet
  // from the window being driven, so nothing may connect merely because a
  // session began.
  assert.equal(transport.connects, 0, "start() must not connect");
  assert.equal(transport.claims, 0, "start() must not claim");
});

test("Enter in this session attaches the pippi", async () => {
  const transport = new HopTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: window(), device: DEVICE, claimBudgetMs: 50 });
  assert.equal(bridge.connected, false);

  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 1);
  assert.equal(bridge.connected, true);
});

/**
 * A board this session cannot write. Not a permissions trick, which root would walk
 * straight past: `/proc/<pid>/…` refuses to hold a file for anybody, so `touch` fails
 * the way a full, frozen, or misowned tmpfs fails -- and the answer has to be the same
 * for all of them, because the stamp is what a claim is made of.
 */
function unstampable(pid: number, onLog?: (message: string) => void): ClaimBoard {
  const board = new ClaimBoard({
    dir: join("/proc", String(process.pid), "no-stamps-here"),
    pid,
    isAlive: () => true,
  });
  if (onLog) board.onLog = (_level, message) => onLog(message);
  return board;
}

test("a keystroke the board refused does not claim the pippi", async () => {
  const transport = new HopTransport();
  const logs: string[] = [];
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({
    claimBoard: unstampable(++nextPid, (m) => logs.push(m)),
    device: DEVICE,
    claimBudgetMs: 50,
  });

  bridge.noteUserInput();
  await settle();
  // Reaching for the radio on a claim that was never made is how two windows end up on
  // one pippi, and it is what the refusal was for: yield, and let the next Enter ask.
  assert.equal(transport.claims, 0, "no stamp, no claim");
  assert.equal(bridge.connected, false);
  assert.equal(bridge.reclaiming, false, "and nothing was armed to go and get it");
  assert.match(logs.join("\n"), /claim board/, "the human gets a reason, not a silence");
  await bridge.stop();
});

test("a device choice outlives a claim that could not be made", async () => {
  // `/pippi connect AA:BB:…` is two decisions, and only one of them failed: which pet
  // this window wants is the human's and is kept, whether the pet may be taken now is
  // the board's and is not.
  const transport = new HopTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: unstampable(++nextPid), claimBudgetMs: 50 });

  await bridge.connectTo(DEVICE, "Fake-Pippi");
  await settle();
  assert.equal(bridge.config.device, DEVICE, "remembered");
  assert.equal(transport.claims, 0, "but not claimed");
  await bridge.stop();
});

test("a session already holding the pippi does not re-claim it", async () => {
  const transport = new HopTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: window(), device: DEVICE });
  bridge.noteUserInput();
  await settle();
  for (let i = 0; i < 5; i++) bridge.noteUserInput();
  await settle();
  // Every Enter would otherwise drop and re-establish a working link.
  assert.equal(transport.claims, 1);
});

test("a pippi that drops by itself is taken back without the human", async () => {
  const transport = new HopTransport();
  const logs: string[] = [];
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({ claimBoard: window(), device: DEVICE, ...CHASE });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  // A reset, a flash, a battery swapped, a walk out of range: the link is gone and
  // nobody was asked for it. The pippi is advertising, so it is waiting for someone.
  transport.setState({ connected: false });
  assert.equal(bridge.reclaiming, true, "the bridge should say it is working on it");
  await settle(30);
  assert.ok(transport.claims >= 2, `expected an automatic reclaim, claims=${transport.claims}`);
  assert.equal(bridge.connected, true);
  assert.equal(bridge.reclaiming, false);
  assert.match(logs.join("\n"), /link lost; taking it back/);
  assert.match(logs.join("\n"), /back after/);
  await bridge.stop();
});

test("a pippi another window is holding is left alone", async () => {
  const transport = new HopTransport();
  const logs: string[] = [];
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({ claimBoard: window(), device: DEVICE, ...CHASE, reclaimMs: 120 });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  // The link dies, and no scan can see the pippi: it is advertising to nobody,
  // because another window is connected to it. Chasing it would take the pet out of
  // the window the human is typing at, the one thing this design refuses -- so the
  // budget runs out instead and Enter stays the way back in.
  transport.advertising = false;
  transport.setState({ connected: false });
  await settle(300);
  assert.equal(transport.claims, 1, "a pippi that is being held must not be claimed");
  assert.ok(transport.scans >= 2, "each attempt asks the radio before it reaches");
  assert.equal(bridge.reclaiming, false, "and then the chase runs out");
  assert.match(logs.join("\n"), /press Enter here/);
  await bridge.stop();
});

test("Enter during a chase is claimed at once, not queued behind a scan", async () => {
  const transport = new HopTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: window(), device: DEVICE, ...CHASE, reclaimFirstMs: 10_000 });
  bridge.noteUserInput();
  await settle();
  transport.setState({ connected: false });
  assert.equal(bridge.reclaiming, true);
  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 2, "the human's Enter does not wait for the retry ladder");
  assert.equal(bridge.reclaiming, false, "and the chase ends with the link it wanted");
  await bridge.stop();
});

test("a chase ends when the human says leave it alone", async () => {
  const transport = new HopTransport();
  transport.advertising = false;
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: window(), device: DEVICE, ...CHASE, reclaimMs: 60_000 });
  bridge.noteUserInput();
  await settle();
  transport.setState({ connected: false });
  await settle(30);
  assert.equal(bridge.reclaiming, true);

  // /pippi off stops the chase; /pippi forget stops wanting the device at all.
  bridge.setEnabled(false);
  assert.equal(bridge.reclaiming, false);
  const claims = transport.claims;
  await settle(80);
  assert.equal(transport.claims, claims, "a disabled bridge must not reach for the radio");
  bridge.forgetDevice();
  bridge.setEnabled(true);
  await settle(40);
  assert.equal(transport.claims, claims, "nothing after /pippi forget may reach for it");
  await bridge.stop();
});

test("reclaim off is the shipped policy: the radio is let go and Enter is the way back", async () => {
  const transport = new HopTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: window(), device: DEVICE, reclaimMs: 0 });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  transport.setState({ connected: false });
  assert.equal(bridge.reclaiming, false);
  await settle(40);
  assert.equal(transport.claims, 1, "PI_PIPPI_RECLAIM=0 keeps the old policy");
  assert.ok(transport.closes >= 1, "the transport must still be let go");

  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 2, "the human can take it back");
  await bridge.stop();
});

test("a session the human never typed in does not chase", async () => {
  const transport = new HopTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  // A background session reaches the device through an approval, never through a
  // keystroke. When the human's Enter takes the pet, that session must let go.
  await bridge.start({ claimBoard: window(), device: DEVICE, ...CHASE });
  await transport.connect();
  await settle();
  assert.equal(bridge.connected, true);

  transport.setState({ connected: false });
  await settle(60);
  assert.equal(bridge.reclaiming, false, "chasing is spent from human intent, not from having held the link");
  assert.equal(transport.claims, 0, `expected no claim, claims=${transport.claims}`);
  await bridge.stop();
});


/**
 * The board, as the bridge uses it: a drop is an accident only while nobody else
 * was asked for the pippi more recently. There is no second bridge in this test,
 * because the protocol reads a directory and not a connection -- one stamp from
 * another pid is as good as another process, and a great deal less racy.
 */
test("a drop is not chased when another window was typed in since", async () => {
  const transport = new HopTransport();
  const logs: string[] = [];
  const here = window();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({ claimBoard: here, device: DEVICE, ...CHASE, reclaimFirstMs: 10 });
  typedAgo(here, 30);
  await transport.connect();
  await settle();
  assert.equal(bridge.connected, true);

  const other = window();
  other.touch();

  transport.setState({ connected: false });
  await settle(60);
  assert.equal(transport.claims, 0, `the chase was refused, claims=${transport.claims}`);
  assert.equal(bridge.reclaiming, false, "a refused chase is over, not waiting");
  assert.equal(bridge.fought, true, "the status line is the only thing a human can read");
  assert.match(logs.join("\n"), /another window \(pid \d+\)/);

  // Typing here is the whole of the remedy, and it is the same remedy in every
  // window: the newest touch is the authority, and it is a file.
  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 1, "Enter claims it");
  assert.equal(bridge.fought, false, "and says so");
  transport.setState({ connected: false });
  await settle(60);
  assert.equal(transport.claims, 2, "the next accident is an accident again");
  await bridge.stop();
});


/**
 * One radio, shared by two bridges, so that claiming can be modelled as what it
 * does rather than what it returns: `release_link` drops the other process's ACL,
 * and for the length of a connect the pippi is advertising and free to see.
 * HopTransport cannot show any of that -- it has one owner and never contradicts
 * it -- which is exactly how the livelock survived the single-transport tests.
 */
class FakeRadio {
  /** Wall-clock ms a claim spends connecting, during which the pippi advertises. */
  claimLandsMs = 0;
  claims = 0;
  handovers = 0;
  /**
   * True when a claim takes the ACL without telling whoever holds it. Nothing
   * else in this file can express that, and it is the case a real adapter
   * produces: BlueZ gives the pet to the second client and says nothing at all to
   * the first, whose connection object goes on saying `connected`. Every thing
   * that session believes about the pippi is then stale in the one direction that
   * matters -- it believes too much -- and only the shared claim record knows.
   */
  stealsSilently = false;

  private holder?: RadioTransport;

  attach(): RadioTransport {
    const transport = new RadioTransport(this, () => this.holder === transport);
    this.holder ??= transport;
    return transport;
  }

  get held(): boolean {
    return this.holder !== undefined;
  }

  /** Called by a claim: the incumbent loses the link before the connect starts. */
  private release(claimant: RadioTransport): void {
    const incumbent = this.holder;
    if (!incumbent || incumbent === claimant) return;
    if (this.stealsSilently) {
      // The one in a thousand percent of cases that is not an accident: the
      // incumbent keeps its connection and every belief that goes with it, so a
      // hand-over has to be announced by the record, not by the link.
      this.holder = undefined;
      this.handovers++;
      return;
    }
    this.holder = undefined;
    this.handovers++;
    incumbent.report({ connected: false });
  }

  /** An accident: the pippi fell off the link by itself, and is advertising again. */
  drop(): void {
    const incumbent = this.holder;
    if (!incumbent) return;
    this.holder = undefined;
    incumbent.report({ connected: false });
  }

  async claim(by: RadioTransport): Promise<void> {
    by.claims++;
    this.release(by);
    if (this.claimLandsMs > 0) await settle(this.claimLandsMs);
    // The ACL belongs to whoever's connect lands last, so a claim that arrives late
    // takes it off whoever won the race in the meantime -- and the kicked session
    // sees exactly the drop that arms its own chase.
    this.release(by);
    this.holder = by;
    by.report({ connected: true, address: DEVICE, name: "Fake-Pippi" });
  }

  releaseBy(by: RadioTransport): void {
    if (this.holder === by) {
      this.holder = undefined;
      this.handovers++;
    }
  }

  /** What a scan sees, which is everything the bridge is allowed to know. */
  scan(): ScanResult[] {
    return this.held ? [] : [{ address: DEVICE, name: "Fake-Pippi" }];
  }
}

class RadioTransport implements BridgeTransport {
  readonly kind = "hop";
  state: TransportState = { connected: false };
  claims = 0;
  closes = 0;
  writes = 0;

  private listeners = new Set<(event: TransportEvent) => void>();

  private readonly radio: FakeRadio;
  private readonly isHolder: () => boolean;

  constructor(radio: FakeRadio, isHolder: () => boolean) {
    this.radio = radio;
    this.isHolder = isHolder;
  }

  async start(): Promise<void> {}
  async connect(): Promise<void> {
    await this.radio.claim(this);
  }
  async claim(): Promise<void> {
    await this.radio.claim(this);
  }
  async scan(): Promise<ScanResult[]> {
    return this.radio.scan();
  }

  /**
   * A write that cannot land is reported as a lost link, exactly as the transport now
   * does. BlueZ hands the pet over without touching the incumbent's connection
   * object, so this is the only thing that ever tells a session it is holding
   * nothing -- and a session that never finds out keeps a green status light and
   * queues approval prompts on a device that stopped listening.
   */
  write(): void {
    this.writes++;
    if (!this.isHolder() && this.state.connected) {
      this.report({ connected: false, error: "write failed: not connected" });
    }
  }
  async close(): Promise<void> {
    this.closes++;
    this.radio.releaseBy(this);
    this.report({ connected: false });
  }
  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  report(state: Partial<TransportState>): void {
    this.state = { ...this.state, ...state };
    for (const listener of [...this.listeners]) listener({ type: "state", state: this.state });
  }

  get holding(): boolean {
    return this.isHolder();
  }
}

/** A second session on the same radio, with the transport kept for assertions. */
async function onRadio(
  radio: FakeRadio,
  config: Record<string, unknown> = {},
  board = window(),
) {
  const transport = radio.attach();
  const logs: string[] = [];
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({ claimBoard: window(), 
    device: DEVICE,
    approvalTimeoutMs: 50,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
    claimBoard: board,
    ...config,
  });
  return { bridge, transport, logs, board };
}

test("a claim that lands before the other window looks is not disturbed", async () => {
  // The production ratio: a claim takes 4-6s and the first chase waits 12s, so by
  // the time the losing window asks, the winning window's Enter has landed and the
  // pippi is invisible. One human, typing in one window at a time, never sees a
  // theft -- which is the whole reason the grace is longer than a claim.
  const radio = new FakeRadio();
  radio.claimLandsMs = 20;
  const a = await onRadio(radio, { ...CHASE, reclaimFirstMs: 40, reclaimMs: 200 });
  a.bridge.noteUserInput();
  await settle(30);
  assert.equal(a.transport.holding, true);

  const b = await onRadio(radio, { ...CHASE, reclaimFirstMs: 40, reclaimMs: 200 });
  b.bridge.noteUserInput();
  await settle(300);

  assert.equal(b.bridge.connected, true, "the window the human typed in has the pet");
  assert.equal(a.transport.holding, false, "and the window they left stays off it");
  assert.equal(a.transport.claims, 1, `the first window must never claim, claims=${a.transport.claims}`);
  assert.equal(radio.handovers, 1, "one hand-over: the human's Enter");
  assert.equal(a.bridge.reclaiming, false, "and the chase it did run has run out");
  await a.bridge.stop();
  await b.bridge.stop();
});


test("a chase cannot overtake a touch, and does not try to", async () => {
  // The livelock in slow motion. B's Enter claims the pet; that claim is the drop
  // that arms A's chase; and A first looks while B is still connecting, so the scan
  // reports a free pippi and taking it is the drop that arms B. No amount of scanning
  // fixes that, because the scan is asked a question the radio cannot answer yet.
  // The board can: B touched after A, so A is refused before it claims, and the
  // human's Enter is left where they put it.
  const radio = new FakeRadio();
  radio.claimLandsMs = 60;
  const chase = { ...CHASE, reclaimFirstMs: 30, reclaimMs: 300 };
  const a = await onRadio(radio, chase);
  a.bridge.noteUserInput();
  await settle(70);
  typedAgo(a.board, 30); // ...but the human has not asked this window in half a minute
  assert.equal(a.transport.holding, true);

  const b = await onRadio(radio, chase);
  b.bridge.noteUserInput(); // the newest touch, and a claim that lands 60ms from now
  await settle(160);
  assert.equal(b.bridge.connected, true, "the newest touch keeps the pet");
  assert.equal(a.transport.claims, 1, `A was refused, claims=${a.transport.claims}`);
  assert.equal(a.bridge.fought, true, "and A says why on its status line");
  assert.equal(radio.handovers, 1, "one hand-over, the human's");
  await a.bridge.stop();
  await b.bridge.stop();
});

test("a question on the screen outranks a keystroke somewhere else", async () => {
  // The mask, from the outside. A prompt can sit open for the whole approval timeout,
  // and a window typed into during that minute is not a decision to take the question
  // off the screen: the asking session has a tool call parked on an answer, the other
  // one has a keystroke. So the question wins the ordering while it exists, and stops
  // winning the moment it does not -- which is the part worth testing, because a mask
  // nobody puts down is how a crashed question grounds the pippi forever.
  const transport = new HopTransport();
  const here = window();
  const logs: string[] = [];
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({
    claimBoard: here,
    device: DEVICE,
    approvals: "regex",
    approvalTimeoutMs: 5_000,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
  });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  const asking = bridge.requestApproval({
    id: "p1",
    tool: "bash",
    hint: "rm -rf /tmp/x",
    localPrompt: async () => null,
  });
  await settle();
  assert.ok(
    transport.snapshots().some((frame) => frame.prompt?.tool === "bash"),
    "the question went to the pet",
  );
  assert.equal(here.maskHeld() !== undefined, true, "and says so on the board");

  // A window typed into while the question is up: recency says take the pet, the mask
  // says the pet is showing somebody's question.
  const other = window();
  other.touch();
  assert.equal(other.check().allowed, false, "a keystroke does not outmask a question");

  // Answer it, and the board is about keystrokes again.
  transport.inbound({ cmd: "permission", id: "p1", decision: "once" });
  assert.equal(await asking, "once");
  await settle();
  assert.equal(here.maskHeld(), undefined, "answering puts the mask down");
  assert.equal(other.check().allowed, true, "so the newest touch is the newest touch again");

  // And a claim interrupted by a human who changed their mind must not leave one up:
  // the mask has to go with the question, or the pippi is out of circulation.
  const gone = new HopTransport();
  gone.hangClaims = true; // the radio never answers: the claim can only time out
  const goneBoard = window();
  const goneBridge = new PippiBridge(gone, new MemoryStateStore(), {});
  await goneBridge.start({
    claimBoard: goneBoard,
    device: DEVICE,
    approvals: "regex",
    approvalTimeoutMs: 5_000,
    claimPreDelayMs: 0,
    claimBudgetMs: 20,
  });
  const goneAt = Date.now();
  assert.equal(
    await goneBridge.requestApproval({ tool: "bash", hint: "rm -rf /tmp/x" }),
    "unavailable",
    "a claim that cannot land has to say so, not park the tool until the timeout",
  );
  assert.ok(
    Date.now() - goneAt < 1_000,
    `the ask took ${Date.now() - goneAt}ms; the pippi side gives up long before that`,
  );
  assert.equal(goneBoard.maskHeld(), undefined, "a dead claim does not keep its mask");
  await bridge.stop();
  await goneBridge.stop();
});

test("a question asked into a pippi that has stopped existing comes back", async () => {
  // The battery died. BlueZ did not hear about it, so the session is attached to an
  // ACL with nothing behind it, and it has just parked a tool call on a question that
  // nobody will ever read off a black screen. Without a report this waits out the whole
  // approval timeout -- 60s of a grounded pippi, a masked board, and a human in another
  // room -- and then blocks the call as a *timeout*, which reads as an unanswered
  // question rather than an undeliverable one.
  const transport = new HopTransport();
  const here = window();
  const logs: string[] = [];
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({
    claimBoard: here,
    device: DEVICE,
    approvals: "regex",
    approvalTimeoutMs: 60_000, // nothing in this test may be decided by the clock
    claimBudgetMs: 50,
    reclaimMs: 0,
    minSnapshotGapMs: 0,
  });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true, "attached, as far as BlueZ is concerned");

  const other = window();
  other.touch();
  transport.deadLink = true;
  transport.gapDelayMs = 25; // the radio does not fail on the same tick it is asked

  const started = Date.now();
  const asking = bridge.requestApproval({
    id: "p1",
    tool: "bash",
    hint: "rm -rf /tmp/x",
    localPrompt: async () => null, // no terminal: the caller must get an answer, not a wait
  });
  await settle(10);
  assert.notEqual(here.maskHeld(), undefined, "the question was asked, as far as anyone knows");
  const outcome = await asking;
  const elapsed = Date.now() - started;

  assert.equal(outcome, "unavailable", "undeliverable, which is not the same as unanswered");
  assert.ok(elapsed < 2_000, `took ${elapsed}ms to notice the pippi was gone`);
  assert.equal(here.maskHeld(), undefined, "a question that was never seen masks nothing");
  assert.equal(transport.sent.some((f) => f.prompt?.tool === "bash"), false, "nothing was drawn");
});

test("an approval takes the pippi from another session", async () => {
  const transport = new HopTransport();
  transport.heldByOther = true;
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: window(), device: DEVICE, approvalTimeoutMs: 50, claimBudgetMs: 50, minSnapshotGapMs: 0 });
  assert.equal(bridge.connected, false);

  // Nobody has typed here, but a tool is blocked waiting for an answer, and the
  // answer has to be given somewhere the human can see.
  const outcome = await bridge.requestApproval({ tool: "bash", hint: "rm -rf /tmp/x", localPrompt: async () => null });

  assert.equal(transport.claims, 1, "the approval had to claim the link");
  // It reached the device rather than resolving early: the prompt went out, and
  // the answer timed out because the fake device never presses a button.
  const withPrompt = transport.snapshots().filter((frame) => frame.prompt?.tool === "bash");
  assert.ok(withPrompt.length >= 1, "the prompt must reach the device");
  assert.equal(outcome, "timeout");
});
test("a claim that never disturbed the link still ends the session that believed in it", async () => {
  // The bug the board exists for, and the reason the transport treats a write that
  // cannot land as news. BlueZ hands the ACL to B without disturbing A's connection,
  // so nothing A is told by the radio says otherwise: A keeps a green status light,
  // keeps pushing snapshots at a device it is not attached to, and queues approval
  // prompts nobody in that room will ever answer. The next write is the only report
  // that ever arrives, and the board is what turns it into "wait for the human"
  // instead of "claim it back and see what happens".
  const radio = new FakeRadio();
  radio.stealsSilently = true;
  radio.claimLandsMs = 10;
  const a = await onRadio(radio, { ...CHASE, reclaimFirstMs: 20, reclaimMs: 200 });
  a.bridge.noteUserInput();
  await settle(30);
  typedAgo(a.board, 30);
  assert.equal(a.bridge.connected, true);
  assert.equal(a.transport.closes, 0);

  const b = await onRadio(radio, { ...CHASE, reclaimFirstMs: 20, reclaimMs: 200 });
  b.bridge.noteUserInput();
  await settle(60);
  assert.equal(b.bridge.connected, true, "the newest touch has the pet");
  assert.equal(a.bridge.connected, true, "and A has not been told anything by the radio");

  // A finds out the way the device tells anyone: it writes, and the write fails.
  a.bridge.setTag("still driving");
  await settle(60);
  assert.equal(a.transport.writes > 0, true, "A has to attempt a write to learn");
  assert.equal(a.bridge.fought, true, "the board is the only thing that could tell A");
  assert.equal(a.bridge.reclaiming, false, "losing to a human is not an accident to chase");
  assert.equal(a.transport.claims, 1, `A must not claim again, claims=${a.transport.claims}`);
  assert.equal(a.transport.closes, 1, "it closes the link it no longer owns");
  assert.ok(
    a.logs.some((line) => /another window/.test(line)),
    `A has to say what happened: ${JSON.stringify(a.logs)}`,
  );

  // And one keystroke moves it back, because the board reports the newest decision
  // rather than settling disputes: B now stands down for A.
  a.bridge.noteUserInput();
  await settle(60);
  assert.equal(a.transport.claims, 2, "Enter here claims it back");
  assert.equal(a.bridge.fought, false);
  assert.equal(radio.handovers, 2, "the second hand-over is the human's too");
  await a.bridge.stop();
  await b.bridge.stop();
});

test("a window the board refused stays refused", async () => {
  // Being told to stand down has to outlast the moment it was said. A radio flap
  // after a refusal is not new evidence: the same rival is still the one the human
  // asked most recently, so the refused window must not read the next drop as an
  // accident and go back for the pet.
  const radio = new FakeRadio();
  radio.claimLandsMs = 10;
  const a = await onRadio(radio, { ...CHASE, reclaimFirstMs: 20, reclaimMs: 300 });
  a.bridge.noteUserInput();
  await settle(30);
  typedAgo(a.board, 30);
  const b = await onRadio(radio, { ...CHASE, reclaimFirstMs: 20, reclaimMs: 300 });
  b.bridge.noteUserInput();
  await settle(60);
  assert.equal(b.bridge.connected, true, "B has the pet");
  assert.equal(a.transport.claims, 1, `A was refused, claims=${a.transport.claims}`);

  // The pippi drops for a reason that has nothing to do with either window.
  radio.drop();
  await settle(120);
  assert.equal(a.transport.claims, 1, `a refused window does not reconsider, claims=${a.transport.claims}`);
  assert.equal(b.transport.holding, true, "and the leader is left alone");
  await a.bridge.stop();
  await b.bridge.stop();
});

test("an approval does not wait on a radio that is not there", async () => {
  const transport = new HopTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  // No device configured: nothing to claim, so the caller falls back to the
  // terminal immediately instead of parking a tool call behind a scan.
  await bridge.start({ claimBoard: window(), approvals: "regex", approvalTimeoutMs: 50, claimBudgetMs: 50 });
  const started = Date.now();
  const outcome = await bridge.requestApproval({ tool: "bash", hint: "rm -rf /tmp/x", localPrompt: async () => null });
  assert.equal(outcome, "unavailable");
  assert.ok(Date.now() - started < 40, `fell through in ${Date.now() - started}ms`);
  assert.equal(transport.claims, 0);
  assert.equal(transport.connects, 0);
});

test("approvals off asks nothing but still follows the human", async () => {
  const transport = new HopTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: window(), approvals: "off", device: DEVICE, claimBudgetMs: 50 });
  // Nothing needs asking, so nothing may be taken from another window for it.
  const outcome = await bridge.requestApproval({ tool: "bash", hint: "rm -rf /", localPrompt: async () => null });
  assert.equal(outcome, "unavailable");
  assert.equal(transport.claims, 0);
  // Hopping is about the pet, not only about approvals: the animation belongs to
  // the window being typed at even when nothing is ever gated.
  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 1);
});

test("a session that cannot reach the pippi stops trying on every call", async () => {
  const transport = new HopTransport();
  transport.hangClaims = true;
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ claimBoard: window(), device: DEVICE, claimBudgetMs: 40, approvalTimeoutMs: 50 });

  const started = Date.now();
  assert.equal(await bridge.requestApproval({ tool: "bash", hint: "ls" }), "unavailable");
  const waited = Date.now() - started;
  assert.ok(waited >= 30, `the first attempt should wait for a link, waited ${waited}ms`);
  assert.equal(transport.claims, 1);

  // A background session runs many gated commands. Once a claim is known to
  // fail, the rest must go straight to the terminal instead of stalling on a radio
  // that is off -- and must stop pulling the link out of the session the human is
  // actually using.
  const again = Date.now();
  assert.equal(await bridge.requestApproval({ tool: "bash", hint: "ls" }), "unavailable");
  assert.ok(Date.now() - again < 30, `second attempt took ${Date.now() - again}ms`);
  assert.equal(transport.claims, 1, "the cooldown should have skipped the claim");
});

test("a pippi taken in another window is let go, though our link never dropped", async () => {
  const transport = new HopTransport();
  const ours = window();
  const logs: string[] = [];
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level: string, message: string) => logs.push(message),
  });
  await bridge.start({
    claimBoard: ours,
    device: DEVICE,
    keepaliveMs: 25,
    approvalTimeoutMs: 50,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
    ...CHASE,
  });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  // Enter in the other window. Ours stays up: measured on BlueZ, a second client's
  // `Connect` succeeds while the first still holds the ACL, and the first window
  // gets no disconnect at all. The board is the only thing that knows.
  typedAgo(ours, 5);
  window().touch();

  await settle(120);
  // Twice, in practice: standing down closes the transport, and the disconnect edge
  // that follows is one this session asked for. What must not happen is a chase.
  assert.ok(transport.closes >= 1, "holding a link we no longer own is not a state to stay in");
  assert.equal(bridge.reclaiming, false, "letting go is not losing");
  assert.equal(bridge.connected, false);
  assert.equal(bridge.fought, true, "the status line has to say who has it");
  assert.ok(
    logs.some((m) => /another window/.test(m)),
    `expected to be told which window took it, saw ${JSON.stringify(logs)}`,
  );
});


test("another window holding a question is not holding our pippi", async () => {
  const transport = new HopTransport();
  const ours = window();
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({
    claimBoard: ours,
    device: DEVICE,
    keepaliveMs: 25,
    approvalTimeoutMs: 50,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
    ...CHASE,
  });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  // A mask says "somebody is waiting on a human", not "somebody owns the pet".
  // Standing down for it would hand the pippi to whoever asked a question first,
  // and the asking session would keep the answer it was already given.
  window().touchMask();
  await settle(120);
  assert.equal(transport.closes, 0, "a question elsewhere is not a claim here");
  assert.equal(bridge.connected, true);
});
