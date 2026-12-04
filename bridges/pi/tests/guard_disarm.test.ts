/**
 * The guard-yield contract. While a session holds the pippi link with approvals
 * on, the bridge exports PI_PIPPI_GUARD_DISARM=1; a claim-aware tirith-guard
 * (scripts/make-guard-pippi-aware.mjs) stands down on it and the bridge owns
 * ask-or-block -- including failing closed when no approval surface can be
 * reached. The stock guard ignores the variable, so the export alone changes
 * nothing; these tests pin both halves: the lifecycle of the variable, and the
 * fail-closed answer it buys.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { PippiBridge, MemoryStateStore } from "../bridge.ts";
import { ClaimBoard } from "../claims.ts";
import type { BridgeTransport, ScanResult, TransportEvent, TransportState } from "../transport.ts";

const GUARD_ENV = "PI_PIPPI_GUARD_DISARM";
const DEVICE = "FA:KE:11:22:33:44";

/** A transport whose link is a state the test flips by hand. */
class LinkTransport implements BridgeTransport {
  readonly kind = "link";
  state: TransportState = { connected: false };
  private listeners = new Set<(event: TransportEvent) => void>();

  async start(): Promise<void> {}
  async connect(): Promise<void> {
    this.setState({ connected: true, address: DEVICE, name: "Fake-Pippi" });
  }
  async claim(): Promise<void> {
    await this.connect();
  }
  async scan(): Promise<ScanResult[]> {
    return [{ address: DEVICE, name: "Fake-Pippi" }];
  }
  write(_line: string): void {}
  async close(): Promise<void> {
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
  dropLink(): void {
    this.setState({ connected: false, address: DEVICE, error: "test: link lost" });
  }
  emitClaimLost(holder: number): void {
    for (const listener of [...this.listeners]) {
      listener({ type: "claim_lost", holder } as TransportEvent);
    }
  }
}

const BOARD_DIR = mkdtempSync(join(tmpdir(), "guard-disarm-claims-"));
let nextPid = 2_000;
function window(): ClaimBoard {
  return new ClaimBoard({ dir: BOARD_DIR, pid: ++nextPid, isAlive: () => true });
}

let savedGuard: string | undefined;
beforeEach(() => {
  savedGuard = process.env[GUARD_ENV];
  delete process.env[GUARD_ENV];
});
afterEach(() => {
  if (savedGuard === undefined) delete process.env[GUARD_ENV];
  else process.env[GUARD_ENV] = savedGuard;
});

async function makeBridge(transport: LinkTransport, config: Record<string, unknown> = {}) {
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {});
  await bridge.start({
    device: DEVICE,
    claimBoard: window(),
    approvalTimeoutMs: 50,
    claimBudgetMs: 50,
    minSnapshotGapMs: 0,
    ...config,
  });
  return bridge;
}

const settle = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("a session that never linked does not disarm the guard", async () => {
  const transport = new LinkTransport();
  const bridge = await makeBridge(transport);
  await settle();
  assert.equal(process.env[GUARD_ENV], undefined);
  assert.equal(bridge.guardDisarmed, false);
  await bridge.stop();
});

test("holding the link with approvals on exports the yield contract", async () => {
  const transport = new LinkTransport();
  const bridge = await makeBridge(transport);
  bridge.noteUserInput();
  await settle();
  assert.equal(transport.state.connected, true);
  assert.equal(process.env[GUARD_ENV], "1");
  assert.equal(bridge.guardDisarmed, true);
  await bridge.stop();
});

test("approvals off suppresses the export even with the link up", async () => {
  const transport = new LinkTransport();
  const bridge = await makeBridge(transport);
  bridge.config.approvals = "off";
  bridge.noteUserInput();
  await settle();
  assert.equal(transport.state.connected, true);
  assert.equal(
    process.env[GUARD_ENV],
    undefined,
    "nothing gates when approvals are off; the guard must stay the floor",
  );
  bridge.config.approvals = "regex";
  bridge.syncGuardDisarm();
  assert.equal(process.env[GUARD_ENV], "1");
  await bridge.stop();
});

test("losing the link re-arms the guard", async () => {
  const transport = new LinkTransport();
  const bridge = await makeBridge(transport, { reclaimMs: 0 });
  bridge.noteUserInput();
  await settle();
  assert.equal(process.env[GUARD_ENV], "1");
  transport.dropLink();
  assert.equal(process.env[GUARD_ENV], undefined);
  assert.equal(bridge.guardDisarmed, false);
  await bridge.stop();
});

test("displacement by another window re-arms the guard", async () => {
  const transport = new LinkTransport();
  const bridge = await makeBridge(transport, { reclaimMs: 0 });
  bridge.noteUserInput();
  await settle();
  transport.emitClaimLost(4242);
  await settle();
  assert.equal(process.env[GUARD_ENV], undefined);
  assert.equal(bridge.fought, true);
  await bridge.stop();
});

test("shutdown clears the contract", async () => {
  const transport = new LinkTransport();
  const bridge = await makeBridge(transport);
  bridge.noteUserInput();
  await settle();
  assert.equal(process.env[GUARD_ENV], "1");
  await bridge.stop();
  assert.equal(process.env[GUARD_ENV], undefined);
});

test("turning the bridge off re-arms the guard", async () => {
  const transport = new LinkTransport();
  const bridge = await makeBridge(transport);
  bridge.noteUserInput();
  await settle();
  bridge.setEnabled(false);
  assert.equal(process.env[GUARD_ENV], undefined);
  await bridge.stop();
});

test("a chased link re-exports the contract when the pet comes back", async () => {
  const transport = new LinkTransport();
  const bridge = await makeBridge(transport, { reclaimMs: 60_000, reclaimFirstMs: 5 });
  bridge.noteUserInput();
  await settle();
  transport.dropLink();
  assert.equal(process.env[GUARD_ENV], undefined);
  await settle(60);
  assert.equal(transport.state.connected, true, "the reclaim ladder should have the pet back");
  assert.equal(process.env[GUARD_ENV], "1");
  await bridge.stop();
});

// ---------------------------------------------------------------- the flip

async function loadExtension() {
  process.env.PI_PIPPI_TRANSPORT = "null";
  process.env.PI_PIPPI_CLAIM_DIR = mkdtempSync(join(tmpdir(), "guard-disarm-ext-claims-"));
  process.env.PI_PIPPI_STATE_DIR = mkdtempSync(join(tmpdir(), "guard-disarm-ext-state-"));
  process.env.PI_PIPPI_APPROVALS = "regex";
  // The embedded list is what gates here, so this test has to say what is
  // dangerous: with the shipped stubs nothing would, and the fall-through
  // below would be testing nothing.
  process.env.PI_PIPPI_REGEX_DENY = "\\brm\\s+-[a-z]*r[a-z]*\\b";
  process.env.PI_PIPPI_TIRITH_BIN = "/nonexistent/tirith-for-tests";
  process.env.PI_PIPPI_USAGE_SPEC = "5h=50,7d=25";
  delete process.env.PI_PIPPI_DISABLE;
  const handlers = new Map<string, Array<(event: never, ctx: never) => unknown>>();
  const pi = {
    on(name: string, handler: (event: never, ctx: never) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand: () => undefined,
    events: { emit: () => undefined, on: () => () => undefined },
  };
  const mod = await import("../index.ts");
  mod.default(pi as never);
  return handlers;
}

function ctxFor(notes: string[]) {
  return {
    hasUI: false,
    cwd: process.cwd(),
    model: { provider: "test", id: "test-model" },
    sessionManager: { getSessionId: () => "guard-disarm-test" },
    getContextUsage: () => ({ percent: 1, window: 200_000 }),
    ui: {
      notify: (message: string) => notes.push(message),
      setStatus: () => undefined,
    },
  };
}

test("a gated call that reached no surface fails closed while the guard yields", async () => {
  const notes: string[] = [];
  const handlers = await loadExtension();
  const ctx = ctxFor(notes) as never;
  const fire = async (name: string, event: unknown): Promise<unknown[]> => {
    const results: unknown[] = [];
    for (const handler of handlers.get(name) ?? []) {
      results.push(await handler(event as never, ctx));
    }
    return results;
  };

  await fire("session_start", { reason: "startup" });

  // The command never runs: the handler gates it. `rm -rf` is on the test's
  // own deny-list, and with the engine pointed at nothing the embedded list is
  // what decides.
  const call = { toolName: "bash", input: { command: "sudo rm -rf /tmp/pippi-flip-target" } };

  // No link held: the guard is the floor, so pippi may let pi continue.
  delete process.env[GUARD_ENV];
  let results = await fire("tool_call", call);
  assert.equal(results[0], undefined);
  assert.ok(
    notes.some((n) => n.includes("letting pi continue")),
    "the unclaimed fall-through still warns and passes",
  );

  // The same call while this session holds the pet: nothing else enforces, so
  // it fails closed and says why.
  process.env[GUARD_ENV] = "1";
  results = await fire("tool_call", call);
  const blocked = results[0] as { block?: boolean; reason?: string } | undefined;
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /failing closed/);

  // And back to the floor when the link is released.
  delete process.env[GUARD_ENV];
  results = await fire("tool_call", call);
  assert.equal(results[0], undefined);

  await fire("session_shutdown", { reason: "quit" });
});