/**
 * Session hopping: several pi processes, one buddy, and the human's Enter is the
 * only thing that moves it.
 *
 * These assert ownership, not rendering: who may connect, who must not, and what
 * a blocked tool call does when the pet belongs to another window. The radio and
 * BlueZ are replaced by a fake transport that records every attempt to reach it.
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
    return [];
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

function makeBridge(transport: HopTransport, config: Record<string, unknown> = {}) {
  return new BuddyBridge(transport, new MemoryStateStore(), {}).start({
    device: DEVICE,
    approvalTimeoutMs: 50,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
    ...config,
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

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

test("a lost link is released, not chased", async () => {
  const transport = new HopTransport();
  const bridge = new BuddyBridge(transport, new MemoryStateStore(), {});
  await bridge.start({ device: DEVICE });
  bridge.noteUserInput();
  await settle();
  assert.equal(bridge.connected, true);

  // Another window's Enter took it (or the buddy slept). Holding the radio open
  // with a reconnect loop would make it unreachable for that window.
  transport.setState({ connected: false });
  await settle();
  assert.equal(bridge.connected, false);
  assert.ok(transport.closes >= 1, "the transport must be let go");
  assert.equal(transport.claims, 1, "losing the link must not retry on its own");

  bridge.noteUserInput();
  await settle();
  assert.equal(transport.claims, 2, "the human can take it back");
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
