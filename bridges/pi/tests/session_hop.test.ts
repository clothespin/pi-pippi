/**
 * Session hopping: several pi processes, one buddy, and the human's Enter is the
 * only thing that moves it -- unless the buddy let go by itself, which nobody
 * should have to press a key for.
 *
 * These assert ownership, not rendering: who may connect, who must not, and what
 * a blocked tool call does when the pet belongs to another window. The radio and
 * BlueZ are replaced by a fake transport that records every attempt to reach it,
 * including what a scan can see: a buddy another window is holding has stopped
 * advertising, which is how the bridge tells "free to take" from "someone is
 * already using it".
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { BuddyBridge, MemoryStateStore } from "../bridge.ts";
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
  /** True when the buddy is unreachable: a claim never answers, like a dead radio. */
  hangClaims = false;
  /** What a scan sees. A buddy a window is holding has stopped advertising. */
  advertising = true;
  scans = 0;

  private listeners = new Set<(event: TransportEvent) => void>();

  async start(): Promise<void> {}

  async connect(): Promise<void> {
    this.connects++;
    if (this.heldByOther) throw new Error("connection refused: device is connected to another host");
    this.setState({ connected: true, address: "FA:KE:11:22:33:44", name: "Fake-Buddy" });
  }

  async claim(): Promise<void> {
    this.claims++;
    if (this.hangClaims) return new Promise<void>(() => {});
    if (this.heldByOther) {
      // A real claim drops the other process's link first, so the difference
      // between claim and connect is invisible here; the counters carry it.
      this.heldByOther = false;
    }
    this.setState({ connected: true, address: "FA:KE:11:22:33:44", name: "Fake-Buddy" });
  }

  async scan(): Promise<ScanResult[]> {
    this.scans++;
    if (!this.advertising) return [];
    return [{ address: "FA:KE:11:22:33:44", name: "Fake-Buddy" }];
  }

  write(line: string): void {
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
 * Chasing a dropped buddy is off by default, so every test that wants it says so.
 * The delays here are the test's own: the shipped ladder is in DEFAULT_CONFIG.
 */
const CHASE = { reclaimMs: 60_000, reclaimFirstMs: 10 };

function makeBridge(transport: HopTransport, config: Record<string, unknown> = {}) {
  return new BuddyBridge(transport, new MemoryStateStore(), {}).start({
    device: DEVICE,
    approvalTimeoutMs: 50,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
    ...config,
  });
}

const settle = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("starting a session does not take the buddy", async () => {
  const transport = new HopTransport();
  await makeBridge(transport);
  // This is the whole point: a second pi window opening must not steal the pet
  // from the window being driven, so nothing may connect merely because a
  // session began.
  assert.equal(transport.connects, 0, "start() must not connect");
  assert.equal(transport.claims, 0, "start() must not claim");
});

test("Enter in this session attaches the buddy", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE, claimBudgetMs: 50 });
  assert.equal(bridge.connected, false);

  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 1);
  assert.equal(bridge.connected, true);
});

test("a session already holding the buddy does not re-claim it", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE });
  bridge.noteUserInput();
  await settle();
  for (let i = 0; i < 5; i++) bridge.noteUserInput();
  await settle();
  // Every Enter would otherwise drop and re-establish a working link.
  assert.equal(transport.claims, 1);
});

test("a buddy that drops by itself is taken back without the human", async () => {
  const transport = new HopTransport();
  const logs: string[] = [];
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({ device: DEVICE, ...CHASE });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  // A reset, a flash, a battery swapped, a walk out of range: the link is gone and
  // nobody was asked for it. The buddy is advertising, so it is waiting for someone.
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

test("a buddy another window is holding is left alone", async () => {
  const transport = new HopTransport();
  const logs: string[] = [];
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({ device: DEVICE, ...CHASE, reclaimMs: 120 });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  // The link dies, and no scan can see the buddy: it is advertising to nobody,
  // because another window is connected to it. Chasing it would take the pet out of
  // the window the human is typing at, the one thing this design refuses -- so the
  // budget runs out instead and Enter stays the way back in.
  transport.advertising = false;
  transport.setState({ connected: false });
  await settle(300);
  assert.equal(transport.claims, 1, "a buddy that is being held must not be claimed");
  assert.ok(transport.scans >= 2, "each attempt asks the radio before it reaches");
  assert.equal(bridge.reclaiming, false, "and then the chase runs out");
  assert.match(logs.join("\n"), /press Enter here/);
  await bridge.stop();
});

test("Enter during a chase is claimed at once, not queued behind a scan", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE, ...CHASE, reclaimFirstMs: 10_000 });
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
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE, ...CHASE, reclaimMs: 60_000 });
  bridge.noteUserInput();
  await settle();
  transport.setState({ connected: false });
  await settle(30);
  assert.equal(bridge.reclaiming, true);

  // /buddy off stops the chase; /buddy forget stops wanting the device at all.
  bridge.setEnabled(false);
  assert.equal(bridge.reclaiming, false);
  const claims = transport.claims;
  await settle(80);
  assert.equal(transport.claims, claims, "a disabled bridge must not reach for the radio");
  bridge.forgetDevice();
  bridge.setEnabled(true);
  await settle(40);
  assert.equal(transport.claims, claims, "nothing after /buddy forget may reach for it");
  await bridge.stop();
});

test("reclaim off is the shipped policy: the radio is let go and Enter is the way back", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE, reclaimMs: 0 });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  transport.setState({ connected: false });
  assert.equal(bridge.reclaiming, false);
  await settle(40);
  assert.equal(transport.claims, 1, "PI_BUDDY_RECLAIM=0 keeps the old policy");
  assert.ok(transport.closes >= 1, "the transport must still be let go");

  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 2, "the human can take it back");
  await bridge.stop();
});

test("a session the human never typed in does not chase", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  // A background session reaches the device through an approval, never through a
  // keystroke. When the human's Enter takes the pet, that session must let go.
  await bridge.start({ device: DEVICE, ...CHASE });
  await transport.connect();
  await settle();
  assert.equal(bridge.connected, true);

  transport.setState({ connected: false });
  await settle(60);
  assert.equal(bridge.reclaiming, false, "chasing is spent from human intent, not from having held the link");
  assert.equal(transport.claims, 0, `expected no claim, claims=${transport.claims}`);
  await bridge.stop();
});

test("a link taken back by force and lost a moment later is a fight, not an accident", async () => {
  const transport = new HopTransport();
  const logs: string[] = [];
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({ device: DEVICE, ...CHASE, reclaimFightMs: 30_000 });
  bridge.noteUserInput();
  await settle();

  // The buddy falls over: chase, and it comes back on its own.
  transport.setState({ connected: false });
  await settle(30);
  assert.equal(transport.claims, 2, "the first drop is chased");
  assert.equal(bridge.fought, false, "an accident is not a lost fight");

  // A moment later the link is gone again, and nothing was typed. Nobody resets a
  // buddy twice in a row: another window claimed it, and its claim was the drop.
  transport.setState({ connected: false });
  await settle(60);
  assert.equal(bridge.reclaiming, false, "a fight is not chased");
  assert.equal(transport.claims, 2, `expected no second claim, claims=${transport.claims}`);
  assert.match(logs.join("\n"), /another window; press Enter/);
  // The status line is the only channel that reaches a human in a real session
  // (bridgeLog swallows everything below "error"), so the bridge has to carry this.
  assert.equal(bridge.fought, true, "the window that stopped has to say why");

  // The human ends it, and their decision is also what makes chasing possible again.
  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 3, "Enter settles it");
  assert.equal(bridge.fought, false, "Enter is the answer to that status line");
  transport.setState({ connected: false });
  await settle(30);
  assert.equal(transport.claims, 4, "and the next accident is an accident again");
  await bridge.stop();
});

test("an accident long after a fight is an accident", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE, ...CHASE, reclaimFightMs: 25 });
  bridge.noteUserInput();
  await settle();

  transport.setState({ connected: false });
  await settle(30);
  assert.equal(transport.claims, 2);
  // Enough time has gone by that a second loss cannot be the other window any
  // more: this one the buddy really did fall over, and it gets chased.
  await settle(40);
  transport.setState({ connected: false });
  await settle(30);
  assert.equal(transport.claims, 3, "a drop after the fight window is chased again");
  await bridge.stop();
});

/**
 * One radio, shared by two bridges, so that claiming can be modelled as what it
 * does rather than what it returns: `release_link` drops the other process's ACL,
 * and for the length of a connect the buddy is advertising and free to see.
 * HopTransport cannot show any of that -- it has one owner and never contradicts
 * it -- which is exactly how the livelock survived the single-transport tests.
 */
class FakeRadio {
  /** Wall-clock ms a claim spends connecting, during which the buddy advertises. */
  claimLandsMs = 0;
  claims = 0;
  handovers = 0;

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
    this.holder = undefined;
    this.handovers++;
    incumbent.report({ connected: false });
  }

  /** An accident: the buddy fell off the link by itself, and is advertising again. */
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
    by.report({ connected: true, address: DEVICE, name: "Fake-Buddy" });
  }

  releaseBy(by: RadioTransport): void {
    if (this.holder === by) {
      this.holder = undefined;
      this.handovers++;
    }
  }

  /** What a scan sees, which is everything the bridge is allowed to know. */
  scan(): ScanResult[] {
    return this.held ? [] : [{ address: DEVICE, name: "Fake-Buddy" }];
  }
}

class RadioTransport implements BridgeTransport {
  readonly kind = "hop";
  state: TransportState = { connected: false };
  claims = 0;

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
  write(): void {}
  async close(): Promise<void> {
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
async function onRadio(radio: FakeRadio, config: Record<string, unknown> = {}) {
  const transport = radio.attach();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({
    device: DEVICE,
    approvalTimeoutMs: 50,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
    ...config,
  });
  return { bridge, transport };
}

test("a claim that lands before the other window looks is not disturbed", async () => {
  // The production ratio: a claim takes 4-6s and the first chase waits 12s, so by
  // the time the losing window asks, the winning window's Enter has landed and the
  // buddy is invisible. One human, typing in one window at a time, never sees a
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

test("a window that took the buddy back itself does not take it back again", async () => {
  // The shape of the livelock, played out between two sessions on one radio: the
  // claim is slower than the other window's first look, so what its scan finds is a
  // buddy that is merely mid-claim -- and taking it is the drop that arms the other
  // one. The scan cannot break that, because it cannot see a claim coming. What
  // breaks it is that a chase is paid for out of the human's decision, so the window
  // that already took the pet by itself once lets the human's newest Enter stand.
  const radio = new FakeRadio();
  radio.claimLandsMs = 60;
  const fight = { ...CHASE, reclaimFirstMs: 30, reclaimMs: 300, reclaimFightMs: 30_000 };
  const a = await onRadio(radio, fight);
  a.bridge.noteUserInput();
  await settle(70);
  assert.equal(a.transport.holding, true);

  // An accident, chased and won: A now holds the buddy on its own initiative.
  radio.drop();
  await settle(120);
  assert.equal(a.transport.claims, 2, "the accident was chased");
  assert.equal(a.transport.holding, true);

  // The human types in B, and B's claim drops A while B is still connecting.
  const b = await onRadio(radio, fight);
  b.bridge.noteUserInput();
  await settle(160);
  assert.equal(b.bridge.connected, true, "the newest Enter keeps the pet");
  assert.equal(a.transport.claims, 2, `a won chase buys no more chases, claims=${a.transport.claims}`);
  assert.equal(radio.handovers, 1, "one hand-over, the human's");
  await a.bridge.stop();
  await b.bridge.stop();
});

test("an approval takes the buddy from another session", async () => {
  const transport = new HopTransport();
  transport.heldByOther = true;
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE, approvalTimeoutMs: 50, claimBudgetMs: 50, minSnapshotGapMs: 0 });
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

test("an approval does not wait on a radio that is not there", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  // No device configured: nothing to claim, so the caller falls back to the
  // terminal immediately instead of parking a tool call behind a scan.
  await bridge.start({ approvals: "dangerous", approvalTimeoutMs: 50, claimBudgetMs: 50 });
  const started = Date.now();
  const outcome = await bridge.requestApproval({ tool: "bash", hint: "rm -rf /tmp/x", localPrompt: async () => null });
  assert.equal(outcome, "unavailable");
  assert.ok(Date.now() - started < 40, `fell through in ${Date.now() - started}ms`);
  assert.equal(transport.claims, 0);
  assert.equal(transport.connects, 0);
});

test("approvals off asks nothing but still follows the human", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ approvals: "off", device: DEVICE, claimBudgetMs: 50 });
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

test("a session that cannot reach the buddy stops trying on every call", async () => {
  const transport = new HopTransport();
  transport.hangClaims = true;
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE, claimBudgetMs: 40, approvalTimeoutMs: 50 });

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
