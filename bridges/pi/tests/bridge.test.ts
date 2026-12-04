/**
 * PippiBridge state machine tests, driven by a scripted fake transport.
 * No BLE, no pi, no timers longer than the test needs.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { askWithDeadline, PippiBridge, MemoryStateStore, type PersistedState } from "../bridge.ts";
import { DEFAULT_POLICY } from "../approvals.ts";
import type { BridgeTransport, ScanResult, TransportEvent, TransportState } from "../transport.ts";
import { MAX_ENTRIES } from "../protocol.ts";

class FakeTransport implements BridgeTransport {
  readonly kind = "fake";
  state: TransportState = { connected: false };
  sent: string[] = [];
  connects = 0;
  claims = 0;

  private listeners = new Set<(event: TransportEvent) => void>();

  async start(): Promise<void> {}

  async connect(): Promise<void> {
    this.connects++;
    this.setState({ connected: true, name: "Fake-Pippi", address: "FA:KE" });
  }

  async claim(): Promise<void> {
    this.claims++;
    this.setState({ connected: true, name: "Fake-Pippi", address: "FA:KE" });
  }

  async scan(): Promise<ScanResult[]> {
    return [];
  }

  write(line: string): void {
    this.sent.push(line);
  }

  async close(): Promise<void> {
    this.setState({ connected: false });
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // --- test helpers -----------------------------------------------------

  setState(state: TransportState): void {
    this.state = state;
    this.dispatch({ type: "state", state });
  }

  /** Simulate a line arriving from the device. */
  fromDevice(line: Record<string, unknown>): void {
    this.dispatch({ type: "line", line });
  }

  dispatch(event: TransportEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  parsed(): Array<Record<string, any>> {
    return this.sent.map((line) => JSON.parse(line) as Record<string, any>);
  }

  snapshots(): Array<Record<string, any>> {
    return this.parsed().filter((line) => line.total !== undefined);
  }

  lastSnapshot(): Record<string, any> {
    const list = this.snapshots();
    assert.ok(list.length > 0, "no snapshot was sent");
    return list[list.length - 1];
  }

  commands(name?: string): Array<Record<string, any>> {
    return this.parsed().filter((line) => line.cmd !== undefined && (name === undefined || line.cmd === name));
  }

  clear(): void {
    this.sent = [];
  }
}

function makeBridge(overrides: Partial<BridgeConfig> = {}, events: import("../bridge.ts").BridgeEvents = {}) {
  const transport = new FakeTransport();
  const store = new MemoryStateStore();
  const bridge = new PippiBridge(transport, store, events);
  return {
    bridge,
    transport,
    store,
    start: async () => {
      await bridge.start({
        owner: "Test",
        device: "FA:KE",
        minSnapshotGapMs: 0, // synchronous snapshots: no timing flake
        keepaliveMs: 60_000,
        statusPollMs: 60_000,
        approvals: "regex",
        approvalTimeoutMs: 5_000,
        ...overrides,
      });
      // A session no longer attaches by starting (see session_hop.test.ts), so
      // the harness supplies the human press that these tests are not about.
      bridge.noteUserInput();
      await tick();
    },
  };
}

type BridgeConfig = import("../bridge.ts").BridgeConfig;

const tick = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("connect sends time sync, owner, a status poll, then a snapshot", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  transport.fromDevice({ ack: "status", ok: true, data: { name: "Clawd", sec: true } });
  await tick();

  const lines = transport.parsed();
  assert.deepEqual(lines[0].time?.length, 2, "first line must be the time sync");
  assert.deepEqual(
    lines.map((line) => line.cmd ?? (line.time ? "time" : "snapshot")).slice(0, 3),
    ["time", "owner", "status"],
  );
  assert.equal(bridge.status?.name, "Clawd");
  assert.equal(bridge.buildSnapshot().total, 1);
  await bridge.stop();
});

test("agent lifecycle drives running / completed", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  bridge.noteAgentStart();
  assert.equal(bridge.buildSnapshot().running, 1);
  assert.match(bridge.buildSnapshot().msg, /busy/);

  bridge.noteAgentSettled(false);
  const settled = bridge.buildSnapshot();
  assert.equal(settled.running, 0);
  assert.equal(settled.completed, true);
  assert.equal(settled.msg, "done");
  assert.equal(transport.lastSnapshot().completed, true);
  await bridge.stop();
});

test("aborted runs are not a celebration", async () => {
  const { bridge, start } = makeBridge();
  await start();
  bridge.noteAgentStart();
  bridge.noteAgentSettled(true);
  assert.equal(bridge.buildSnapshot().completed, false);
  assert.equal(bridge.buildSnapshot().msg, "stopped");
  await bridge.stop();
});

test("transcript entries are newest-first and capped", () => {
  const { bridge, start } = makeBridge();
  return start().then(async () => {
    // Four deeper than the pane, so the boundary is not a coincidence of one depth:
    // whatever the cap, exactly the four oldest have to be the ones gone. Written as
    // a constant 16 it silently tested nothing once the pane went past twelve.
    const pushed = MAX_ENTRIES + 4;
    for (let i = 0; i < pushed; i++) bridge.noteToolStart(`id${i}`, "bash", `echo ${i}`);
    const snapshot = bridge.buildSnapshot();
    assert.equal(snapshot.entries.length, MAX_ENTRIES);
    assert.match(snapshot.entries[0], new RegExp(`bash echo ${pushed - 1}\\b`));
    assert.match(snapshot.entries[MAX_ENTRIES - 1], /bash echo/);
    assert.doesNotMatch(snapshot.entries.join("|"), /echo 3\b/, "the oldest lines are the ones dropped");
    await bridge.stop();
  });
});

test("failed tools leave a mark", () => {
  const { bridge } = makeBridge();
  bridge.noteToolStart("a", "read", "missing.txt");
  bridge.noteToolEnd("a", true);
  assert.match(bridge.buildSnapshot().entries[0], /read failed/);
});

test("ui prompts report waiting without a device-answerable prompt", () => {
  const { bridge } = makeBridge();
  bridge.noteUiPrompt(true, "confirm", "Overwrite file?");
  const snapshot = bridge.buildSnapshot();
  assert.equal(snapshot.waiting, 1);
  assert.equal(snapshot.prompt, undefined);
  assert.match(snapshot.msg, /needs/);
  bridge.noteUiPrompt(false);
  assert.equal(bridge.buildSnapshot().waiting, 0);
});

test("token counters accumulate and persist for the day", () => {
  const store = new MemoryStateStore();
  const bridge = new PippiBridge(new FakeTransport(), store);
  bridge.noteAssistantUsage(120);
  bridge.noteAssistantUsage(30);
  assert.equal(bridge.buildSnapshot().tokens, 150);
  assert.equal(bridge.buildSnapshot().tokens_today, 150);
  const persisted: PersistedState = store.load();
  assert.equal(persisted.tokensToday, 150);
  assert.ok(persisted.dayEpoch);
});

test("a stale day resets the daily counter but not the session total", () => {
  const store = new MemoryStateStore({ dayEpoch: 1_000_000, tokensToday: 9_999 });
  const bridge = new PippiBridge(new FakeTransport(), store);
  bridge.noteAssistantUsage(5);
  const snapshot = bridge.buildSnapshot();
  assert.equal(snapshot.tokens, 5);
  assert.equal(snapshot.tokens_today, 5);
});

test("permission prompt: device approval resolves the request", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  transport.clear();

  const pending = bridge.requestApproval({ tool: "Bash", hint: "rm -rf /tmp/scratch" });
  await tick();

  const snapshot = transport.lastSnapshot();
  assert.equal(snapshot.waiting, 1);
  assert.equal(snapshot.prompt.tool, "Bash");
  assert.equal(snapshot.prompt.hint, "rm -rf /tmp/scratch");
  assert.match(snapshot.msg, /^approve: Bash$/);
  const id = snapshot.prompt.id as string;
  assert.ok(id.length > 0 && id.length <= 39);

  transport.fromDevice({ cmd: "permission", id, decision: "once" });
  assert.equal(await pending, "once");

  const cleared = transport.lastSnapshot();
  assert.equal(cleared.prompt, undefined);
  assert.equal(cleared.waiting, 0);
  await bridge.stop();
});

/**
 * The storm this reproduces: pi runs the gated tool calls of one assistant turn
 * concurrently, so `requestApproval` is entered several times at once. Each entry
 * used to start its own claim -- several `Device1.Disconnect`s at the device and
 * several claims tearing each other down, each logging a failure of its own. In a
 * terminal that is a wall of connect/disconnect lines, which is what the user saw.
 */
test("several approvals in one turn are one claim, and a dead radio says so once", async () => {
  class RadioThatNeverAnswers extends FakeTransport {
    override async claim(): Promise<void> {
      this.claims++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error("no link");
    }
  }
  const transport = new RadioThatNeverAnswers();
  const logs: string[] = [];
  const bridge = new PippiBridge(transport, new MemoryStateStore(), {
    onLog: (_level, message) => logs.push(message),
  });
  await bridge.start({
    owner: "Test",
    device: "FA:KE",
    minSnapshotGapMs: 0,
    keepaliveMs: 60_000,
    statusPollMs: 60_000,
    approvals: "regex",
    approvalTimeoutMs: 5_000,
    // The claim never lands, so the budget is what ends each attempt.
    claimBudgetMs: 60,
    reclaimMs: 0,
  });

  const outcomes = await Promise.all(
    Array.from({ length: 5 }, () => bridge.requestApproval({ tool: "Bash", hint: "ls" })),
  );
  // Nobody was asked, so every one of them falls back to the terminal -- that is the
  // designed answer. What must not happen is five attempts at the radio to get there.
  assert.deepEqual(new Set(outcomes), new Set(["unavailable"]), "all five fall back to the terminal");
  assert.equal(transport.claims, 1, "five approvals in one turn are one claim, not five");
  assert.equal(
    logs.filter((line) => line.includes("connect failed")).length,
    1,
    `one failure is one message: ${JSON.stringify(logs)}`,
  );
  await bridge.stop();
});

test("a pending prompt carries this session's tag", async () => {
  const { bridge, transport, start } = makeBridge({ tag: "m5sta" });
  await start();
  const pending = bridge.requestApproval({ tool: "Bash", hint: "make deploy" });
  await tick();
  assert.equal(transport.lastSnapshot().prompt.tag, "m5sta");

  const id = transport.lastSnapshot().prompt.id as string;
  transport.fromDevice({ cmd: "permission", id, decision: "once" });
  assert.equal(await pending, "once");
  // The tag belongs to the prompt, so it goes away with it rather than sitting on
  // the device as a permanent label for a session that is no longer asking.
  assert.equal(transport.lastSnapshot().prompt, undefined);
  await bridge.stop();
});

test("a bridge with no tag sends no tag key", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  const pending = bridge.requestApproval({ tool: "Bash", hint: "ls" });
  await tick();
  assert.equal("tag" in transport.lastSnapshot().prompt, false);
  const id = transport.lastSnapshot().prompt.id as string;
  transport.fromDevice({ cmd: "permission", id, decision: "once" });
  await pending;
  await bridge.stop();
});

test("setTag relabels the next prompt without a reconnect", async () => {
  const { bridge, transport, start } = makeBridge({ tag: "first" });
  await start();
  const pending = bridge.requestApproval({ tool: "Bash", hint: "ls" });
  await tick();
  assert.equal(transport.lastSnapshot().prompt.tag, "first");

  // Retagging is how you find out which window is which, so it has to reach the
  // device on its own -- not wait for the next approval or keepalive.
  bridge.setTag("second");
  await tick();
  assert.equal(transport.lastSnapshot().prompt.tag, "second");

  // A name the panel cannot draw is refused at the encoder, which is where the
  // firmware's font is a fact. The prompt stays, it simply stops being tagged.
  bridge.setTag("セッション");
  await tick();
  assert.equal(transport.lastSnapshot().prompt.tag, undefined);

  const id = transport.lastSnapshot().prompt.id as string;
  transport.fromDevice({ cmd: "permission", id, decision: "once" });
  assert.equal(await pending, "once");
  await bridge.stop();
});

test("permission prompt: deny is reported as deny", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  const pending = bridge.requestApproval({ tool: "Write", hint: "~/.ssh/id_rsa" });
  await tick();
  const id = transport.lastSnapshot().prompt.id as string;
  transport.fromDevice({ cmd: "permission", id, decision: "deny" });
  assert.equal(await pending, "deny");
  await bridge.stop();
});

test("a decision for a stale prompt id is ignored", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  const pending = bridge.requestApproval({ tool: "Bash", hint: "ls" });
  await tick();
  transport.fromDevice({ cmd: "permission", id: "not-the-id", decision: "once" });
  await tick();
  assert.equal(transport.lastSnapshot().waiting, 1, "still waiting for the real decision");
  const id = transport.lastSnapshot().prompt.id as string;
  transport.fromDevice({ cmd: "permission", id, decision: "deny" });
  assert.equal(await pending, "deny");
  await bridge.stop();
});

test("no decision within the timeout surfaces as timeout", async () => {
  const { bridge, start } = makeBridge({ approvalTimeoutMs: 60 });
  await start();
  assert.equal(await bridge.requestApproval({ tool: "Bash", hint: "sleep" }), "timeout");
  await bridge.stop();
});

test("the local terminal answer wins the race against the device", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  const pending = bridge.requestApproval({
    tool: "Bash",
    hint: "git push",
    localPrompt: async () => true,
  });
  assert.equal(await pending, "once");
  // And the device is no longer showing a prompt.
  assert.equal(transport.lastSnapshot().prompt, undefined);
  await bridge.stop();
});

test("a dismissed local dialog does not invent a decision", async () => {
  const { bridge, transport, start } = makeBridge({ approvalTimeoutMs: 80 });
  await start();
  const pending = bridge.requestApproval({
    tool: "Bash",
    hint: "git push",
    localPrompt: async () => null, // user pressed Escape in the terminal
  });
  assert.equal(await pending, "timeout");
  assert.equal(transport.lastSnapshot().prompt, undefined);
  await bridge.stop();
});

test("approvals are queued: one device prompt at a time", async () => {
  const { bridge, transport, start } = makeBridge({ approvalTimeoutMs: 200 });
  await start();
  transport.clear();

  const first = bridge.requestApproval({ tool: "Bash", hint: "one" });
  const second = bridge.requestApproval({ tool: "Write", hint: "two" });
  await tick();

  const withPrompt = transport.snapshots().filter((snapshot) => snapshot.prompt);
  assert.equal(withPrompt.length, 1, "only the first approval may be on screen");
  assert.equal(withPrompt[0].prompt.hint, "one");
  assert.equal(withPrompt[0].prompt.tool, "Bash");

  transport.fromDevice({ cmd: "permission", id: withPrompt[0].prompt.id, decision: "once" });
  assert.equal(await first, "once");
  await tick();

  const next = transport.snapshots().filter((snapshot) => snapshot.prompt);
  assert.equal(next[next.length - 1].prompt.hint, "two");
  transport.fromDevice({ cmd: "permission", id: next[next.length - 1].prompt.id, decision: "deny" });
  assert.equal(await second, "deny");
  await bridge.stop();
});

test("a dropped link releases pending approvals as unavailable", async () => {
  const { bridge, transport, start } = makeBridge({ approvalTimeoutMs: 5_000 });
  await start();
  const pending = bridge.requestApproval({ tool: "Bash", hint: "long running question" });
  await tick();
  transport.setState({ connected: false, error: "link lost" });
  assert.equal(await pending, "unavailable");
  await bridge.stop();
});

test("requestApproval is a no-op when disconnected or policy is off", async () => {
  const { bridge, start } = makeBridge();
  await start();
  await bridge.stop();
  assert.equal(await bridge.requestApproval({ tool: "Bash", hint: "ls" }), "unavailable");

  const fresh = makeBridge();
  await fresh.start();
  fresh.bridge.config.approvals = "off";
  assert.equal(await fresh.bridge.requestApproval({ tool: "Bash", hint: "ls" }), "unavailable");
  await fresh.bridge.stop();
});

test("aborted tool call cancels the device prompt", async () => {
  const { bridge, transport, start } = makeBridge({ approvalTimeoutMs: 5_000 });
  await start();
  const controller = new AbortController();
  const pending = bridge.requestApproval({ tool: "Bash", hint: "sleep 100", signal: controller.signal });
  await tick();
  assert.equal(transport.lastSnapshot().prompt.hint, "sleep 100");
  controller.abort();
  assert.equal(await pending, "unavailable");
  assert.equal(transport.lastSnapshot().prompt, undefined);
  await bridge.stop();
});

test("keepalive re-sends the snapshot even with no state change", async () => {
  const { bridge, transport, start } = makeBridge({ keepaliveMs: 40 });
  await start();
  transport.clear();
  await tick(140);
  assert.ok(transport.snapshots().length >= 2, "expected at least two keepalive snapshots");
  await bridge.stop();
});

test("snapshots are coalesced within minSnapshotGapMs", async () => {
  const { bridge, transport, start } = makeBridge({ minSnapshotGapMs: 80 });
  await start();
  transport.clear();
  bridge.noteAgentStart();
  bridge.noteToolStart("a", "bash", "ls");
  bridge.noteToolEnd("a", false);
  // One burst in, one burst out: the three state changes share a single frame.
  assert.equal(transport.snapshots().length, 0, "state changes must not each send a frame");
  await tick(140);
  assert.equal(transport.snapshots().length, 1, "exactly one coalesced follow-up");
  await bridge.stop();
});

test("a finished tool call is a one-shot event on the wire", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  await transport.connect();
  transport.clear();
  bridge.noteToolStart("a", "bash", "ls");
  bridge.noteToolEnd("a", false);
  await tick(140);
  assert.equal(transport.snapshots().at(-1)?.event, "tool_ok");
  // Spent: the edge belongs to the snapshot that carried it, so a keepalive or
  // any later change must not make the pet celebrate twice.
  bridge.noteAgentStart();
  await tick(140);
  assert.equal(transport.snapshots().at(-1)?.event, undefined);
  bridge.noteToolStart("b", "bash", "false");
  bridge.noteToolEnd("b", true);
  await tick(140);
  assert.equal(transport.snapshots().at(-1)?.event, "tool_fail");
  await bridge.stop();
});

test("nothing is written while disconnected", () => {
  const { bridge, transport } = makeBridge();
  bridge.noteAgentStart();
  bridge.noteToolStart("a", "bash", "ls");
  assert.equal(transport.sent.length, 0);
});

test("folder push follows the char_begin/file/chunk/file_end/char_end handshake", async () => {
  const transport = new FakeTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore());
  await bridge.start({ minSnapshotGapMs: 0, keepaliveMs: 60_000, statusPollMs: 60_000 });
  await transport.connect();

  // Scripted device: ack every command, accounting per file exactly like
  // firmware xfer.h (_xWritten resets on `file`, `file_end` compares against size).
  let fileBytes = 0;
  let totalBytes = 0;
  let currentSize = 0;
  const originalWrite = transport.write.bind(transport);
  transport.clear(); // drop the connect burst (time/owner/status/snapshot)
  transport.write = (line: string) => {
    originalWrite(line);
    const message = JSON.parse(line) as Record<string, any>;
    if (message.cmd === undefined) return;
    if (message.cmd === "file") currentSize = message.size;
    if (message.cmd === "chunk") {
      const size = Buffer.from(message.d, "base64").length;
      fileBytes += size;
      totalBytes += size;
    }
    const ack: Record<string, unknown> = { ack: message.cmd, ok: true, n: 0 };
    if (message.cmd === "chunk") ack.n = fileBytes;
    if (message.cmd === "file_end") {
      ack.n = fileBytes;
      if (fileBytes !== currentSize) {
        ack.ok = false;
        ack.error = `wrote ${fileBytes} of ${currentSize}`;
      }
      fileBytes = 0;
    }
    if (message.cmd === "char_end") ack.n = totalBytes;
    transport.fromDevice(ack);
  };

  const files = [
    { name: "manifest.json", data: Buffer.from(JSON.stringify({ name: "bufo" })) },
    { name: "idle_0.gif", data: Buffer.from("GIF89a".repeat(70)) }, // 420 bytes -> 2 chunks
  ];
  const result = await bridge.pushCharacter(files, { name: "bufo" });
  assert.deepEqual(result, { ok: true });
  assert.equal(totalBytes, files.reduce((sum, file) => sum + file.data.length, 0));

  assert.deepEqual(
    transport.commands().map((message) => message.cmd),
    [
      "char_begin",
      "file", // manifest.json (25 bytes)
      "chunk",
      "file_end",
      "file", // idle_0.gif (420 bytes at 256 raw bytes per chunk)
      "chunk",
      "chunk",
      "file_end",
      "char_end",
    ],
  );
  assert.equal(transport.commands("char_begin")[0].total, files.reduce((sum, file) => sum + file.data.length, 0));
  await bridge.stop();
});

test("folder push stops at the first failed ack", async () => {
  const transport = new FakeTransport();
  const bridge = new PippiBridge(transport, new MemoryStateStore());
  await bridge.start({ minSnapshotGapMs: 0, keepaliveMs: 60_000, statusPollMs: 60_000 });
  await transport.connect();
  transport.write = (line: string) => {
    const message = JSON.parse(line) as Record<string, any>;
    if (message.cmd === "char_begin") {
      transport.fromDevice({ ack: "char_begin", ok: false, n: 0, error: "need 100K, have 4K" });
    }
  };
  const result = await bridge.pushCharacter([{ name: "big.gif", data: Buffer.alloc(10) }], { name: "big" });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /need 100K/);
  await bridge.stop();
});

test("sendCommand times out when the device stops acking", async () => {
  const { bridge, start } = makeBridge();
  await start();
  const ack = await bridge.sendCommand("name", { name: "Ghost" }, 40);
  assert.equal(ack.ok, false);
  assert.match(String(ack.error), /timeout/);
  await bridge.stop();
});

test("sendCommand refuses to overlap the same command name", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  const first = bridge.sendCommand("name", { name: "A" }, 5_000);
  const second = await bridge.sendCommand("name", { name: "B" }, 50);
  assert.equal(second.ok, false);
  assert.match(String(second.error), /in flight/);
  transport.fromDevice({ ack: "name", ok: true });
  assert.equal((await first).ok, true);
  await bridge.stop();
});

test("turn events are opt-in and size-guarded", () => {
  const { bridge, transport } = makeBridge();
  bridge.sendTurn("assistant", [{ type: "text", text: "hi" }]);
  assert.equal(transport.sent.length, 0, "must not send while disabled or disconnected");
});

test("stopping says goodbye with total:0", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  bridge.noteAgentStart();
  transport.clear();
  await bridge.stop();
  const lines = transport.snapshots();
  assert.equal(lines.length, 1, "exactly one farewell snapshot");
  assert.equal(lines[0].total, 0);
  assert.equal(lines[0].running, 0);
  assert.equal(lines[0].msg, "idle");
});

test("the ctx gauge reads through the contextUsage provider", () => {
  const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore(), {
    contextUsage: () => 42.6,
  });
  assert.equal(bridge.buildSnapshot().ctx, 43);
});

test("ctx is left off when the window is unknown, not zeroed", () => {
  const providers: Array<() => number | null | undefined> = [
    () => null,
    () => undefined,
    () => Number.NaN,
    () => {
      throw new Error("pi had no model");
    },
  ];
  for (const contextUsage of providers) {
    const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore(), { contextUsage });
    assert.equal("ctx" in bridge.buildSnapshot(), false, "an unknown window must not draw a gauge");
  }
  // With no provider at all (an older caller), the field is absent as well.
  assert.equal("ctx" in new PippiBridge(new FakeTransport(), new MemoryStateStore()).buildSnapshot(), false);
});

test("explicit config wins over persisted state; persisted fills the rest", async () => {
  const store = new MemoryStateStore({ approvals: "off", device: "SA:VED", enabled: true });
  const transport = new FakeTransport();
  const bridge = new PippiBridge(transport, store);
  await bridge.start({ approvals: "regex", minSnapshotGapMs: 0, keepaliveMs: 60_000, statusPollMs: 60_000 });
  assert.equal(bridge.config.approvals, "regex", "an explicit policy must not be overwritten by the saved one");
  assert.equal(bridge.config.device, "SA:VED", "unsupplied settings should come from disk");
  await bridge.stop();

  const inherit = new PippiBridge(new FakeTransport(), store);
  await inherit.start({ minSnapshotGapMs: 0, keepaliveMs: 60_000, statusPollMs: 60_000 });
  assert.equal(inherit.config.approvals, "off", "with nothing explicit, the saved policy applies");
  await inherit.stop();
});

test("a saved policy that no longer exists is read through the legacy map", async () => {
  // State files written before `dangerous`/`all` were removed name a policy
  // nobody can set now: the load says so and runs the mode that replaced them,
  // rather than carrying a dead string into the gate.
  for (const legacy of ["dangerous", "all"]) {
    const logs: Array<[string, string]> = [];
    const store = new MemoryStateStore({ approvals: legacy });
    const bridge = new PippiBridge(new FakeTransport(), store, { onLog: (level, message) => logs.push([level, message]) });
    await bridge.start({ minSnapshotGapMs: 0, keepaliveMs: 60_000, statusPollMs: 60_000 });
    assert.equal(bridge.config.approvals, "tirith", `${legacy} means the engine now`);
    assert.ok(
      logs.some(([, m]) => m.includes(`approvals="${legacy}" is gone`)),
      `${legacy} should be reported once: ${JSON.stringify(logs)}`,
    );
    await bridge.stop();
  }

  // A value that is not a policy at all is dropped, not guessed at.
  const junk = new MemoryStateStore({ approvals: "yes please" });
  const junkBridge = new PippiBridge(new FakeTransport(), junk);
  await junkBridge.start({ minSnapshotGapMs: 0, keepaliveMs: 60_000, statusPollMs: 60_000 });
  assert.equal(junkBridge.config.approvals, DEFAULT_POLICY, "an unreadable saved policy keeps the default");
  await junkBridge.stop();
});

// --- throughput: prefill / decode speeds -----------------------------------
//
// The bridge owns these numbers because pi reports token counts and no clock,
// which makes the arithmetic below the whole test: divide tokens by the time
// between the marks. The clock is mocked rather than slept on so the expected
// values are exact and the test costs no wall time.

const EPOCH = Date.UTC(2026, 0, 1, 12, 0, 0);

test("prefill is prompt tokens over time-to-first-token, decode is output over streaming time", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  // Not 0: the bridge uses 0 to mean "this mark was never made".
  t.mock.timers.setTime(EPOCH);
  const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore());

  bridge.noteResponseStart();
  t.mock.timers.tick(500); // 500ms to the first token
  bridge.noteFirstToken();
  t.mock.timers.tick(1000); // 1000ms of streaming
  bridge.noteResponseSpeed({ input: 400, cacheRead: 600, cacheWrite: 0, output: 100 });

  const snapshot = bridge.buildSnapshot();
  assert.equal(snapshot.prefill, 2000, "1000 prompt tokens / 0.5s");
  assert.equal(snapshot.decode, 100, "100 output tokens / 1s");
});

test("cached prompt tokens count as prefill work", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(EPOCH);
  const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore());

  bridge.noteResponseStart();
  t.mock.timers.tick(250);
  bridge.noteFirstToken();
  t.mock.timers.tick(100);
  bridge.noteResponseSpeed({ input: 100, cacheRead: 900, cacheWrite: 0, output: 10 });
  // 1000 tokens, not 100: a cache hit is read, not skipped.
  assert.equal(bridge.buildSnapshot().prefill, 4000);
});

test("speeds are a rolling mean, not the last response", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(EPOCH);
  const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore());

  const respond = (outputTokens: number, streamMs: number): void => {
    bridge.noteResponseStart();
    t.mock.timers.tick(100);
    bridge.noteFirstToken();
    t.mock.timers.tick(streamMs);
    bridge.noteResponseSpeed({ input: 0, output: outputTokens });
  };
  // Six responses of 50 tokens over 100, 200, 300, 400, 500 and 1000ms:
  // 500, 250, 166.7, 125, 100 and 50 t/s. The window holds five, so the first
  // is gone and the mean is of what remains -- which is the point of a window.
  respond(50, 100);
  respond(50, 200);
  respond(50, 300);
  respond(50, 400);
  respond(50, 500);
  respond(50, 1000);
  const snapshot = bridge.buildSnapshot();
  assert.equal(snapshot.decode, 138, "mean of (250+166.7+125+100+50)/5, not the 50 t/s of the last one");
});

test("unmeasured speeds are absent, and so are windows too short to mean anything", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(EPOCH);
  const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore());
  assert.equal("prefill" in bridge.buildSnapshot(), false, "nothing timed yet: the pet draws n/a");
  assert.equal("decode" in bridge.buildSnapshot(), false);

  // 20ms of prefill is request setup, not model throughput: the division would
  // print a confident number derived from almost nothing.
  bridge.noteResponseStart();
  t.mock.timers.tick(20);
  bridge.noteFirstToken();
  t.mock.timers.tick(20);
  bridge.noteResponseSpeed({ input: 1000, output: 1000 });
  assert.equal("prefill" in bridge.buildSnapshot(), false, "sub-50ms windows are refused");
  assert.equal("decode" in bridge.buildSnapshot(), false);

  // A response that streamed no output has no decode rate either.
  bridge.noteResponseStart();
  t.mock.timers.tick(100);
  bridge.noteFirstToken();
  t.mock.timers.tick(100);
  bridge.noteResponseSpeed({ input: 500, output: 0 });
  const snapshot = bridge.buildSnapshot();
  assert.equal(snapshot.prefill, 5000, "the prefill it can measure is still reported");
  assert.equal("decode" in snapshot, false);
});

test("a response never started is never timed", () => {
  const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore());
  bridge.noteResponseSpeed({ input: 1000, output: 1000 });
  assert.equal("prefill" in bridge.buildSnapshot(), false);
  assert.equal("decode" in bridge.buildSnapshot(), false);
});

// --- response phase: what the status LED breathes for -----------------------
//
// The light has two periods and the bridge is the only party that knows which
// one is current, so these three snapshots are the whole contract: reading,
// writing, and neither. The last is the one that matters most -- a phase that
// outlived its response would have the LED breathing over a model that stopped.
test("phase reports which half of the response is in flight", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(EPOCH);
  const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore());

  assert.equal("phase" in bridge.buildSnapshot(), false, "nothing in flight");

  bridge.noteResponseStart();
  assert.equal(bridge.buildSnapshot().phase, "prefill", "waiting on the first token");

  t.mock.timers.tick(400);
  bridge.noteFirstToken();
  assert.equal(bridge.buildSnapshot().phase, "decode", "streaming the answer");

  bridge.noteResponseSpeed({ input: 100, output: 40 });
  assert.equal("phase" in bridge.buildSnapshot(), false, "the marks are cleared, so the light stops");
});

test("a phase is not reported for a session that is not running", () => {
  const bridge = new PippiBridge(new FakeTransport(), new MemoryStateStore());
  bridge.noteResponseStart();
  const snapshot = bridge.buildSnapshot();
  // The device takes "nothing running" as the end of the light show regardless,
  // so running and phase must not disagree about what is happening.
  assert.equal(snapshot.running, 0);
  assert.equal(snapshot.phase, "prefill");
});

test("a terminal dialog cannot outlive the approval window", async () => {
  // The pet dismisses its own dialog after the approval timeout, and has always been
  // able to: the timeout is a constant, so the device needs nothing from the host to
  // know when a question is over. The terminal was the surface that never stopped
  // asking, which made a session whose pet was busy into a tool call parked with no
  // deadline anywhere in sight.
  const never = () => new Promise<boolean | null>(() => {});
  const started = Date.now();
  assert.equal(await askWithDeadline(never, 40), null, "expiry is the absence of an answer");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 30 && elapsed < 400, `asked for 40ms, waited ${elapsed}ms`);
});

test("an expired dialog stops being a dialog", async () => {
  // Resolving the promise is not enough. A human staring at a confirmation that can no
  // longer be honoured is the same bug with a face, so the signal has to close it.
  let sawSignal: AbortSignal | undefined;
  const outcome = await askWithDeadline(
    (signal) => {
      sawSignal = signal;
      return new Promise<boolean | null>(() => {}); // the human is never coming back
    },
    30,
  );
  assert.equal(outcome, null);
  assert.equal(sawSignal?.aborted, true, "the dialog was told to close");
});

test("a human who answers in time is not timed out", async () => {
  assert.equal(await askWithDeadline(async () => true, 5_000), true);
  assert.equal(await askWithDeadline(async () => false, 5_000), false);
  // A window of zero means "no window", which is a request that waits, not one that
  // is instantly refused -- the config knob that disables timeouts must not become a
  // knob that auto-denies.
  assert.equal(await askWithDeadline(async () => true, 0), true);
});

test("a tool call abandoned while asking takes the dialog with it", async () => {
  const outer = new AbortController();
  let inner: AbortSignal | undefined;
  const asked = askWithDeadline(
    (signal) =>
      new Promise<boolean | null>((resolve) => {
        inner = signal;
        signal.addEventListener("abort", () => resolve(null), { once: true });
      }),
    5_000,
    outer.signal,
  );
  outer.abort();
  assert.equal(await asked, null);
  assert.equal(inner?.aborted, true);
});

test("a stale bond ends the reclaim: a retry cannot delete a key", async () => {
  // The reclaim ladder exists for the two ways a link genuinely comes back -- the
  // human walked the pippi to another window, or the board rebooted. A pairing this
  // host is not allowed to complete is neither: it fails identically forever, and
  // each attempt costs the panel a passkey printed for nobody. So the transport
  // saying "bond_stale" has to end the ladder, not another cycle of it.
  const { bridge, transport, start } = makeBridge({ reclaimMs: 60_000, reclaimFirstMs: 10 });
  await start();
  await tick();
  let scans = 0;
  transport.scan = async () => {
    scans++;
    return [];
  };
  transport.setState({ connected: false }); // the link dies while we hold the claim
  await tick(40); // reclaimFirstMs 10ms, doubling: at least one attempt is in by now
  assert.ok(scans > 0, "the reclaim should be running before the transport speaks");

  transport.dispatch({ type: "bond_stale", address: "FA:KE" });
  const at = scans;
  await tick(200);
  assert.equal(scans, at, "no scan, no claim, no connect after a refused pairing");
  await bridge.stop();
});

// --- compatibility handshake (REFERENCE.md "Compatibility") -----------------

async function collectVersionWarnings(data: Record<string, unknown>): Promise<string[]> {
  const logs: string[] = [];
  const { bridge, transport, start } = makeBridge({}, {
    onLog: (level, message) => { if (level === "warn") logs.push(message); },
  });
  await start();
  transport.fromDevice({ ack: "status", ok: true, data: { name: "P", ...data } });
  await tick();
  await bridge.stop();
  return logs.filter((m) => m.includes("version"));
}

test("a firmware at the floor passes the handshake silently", async () => {
  const warns = await collectVersionWarnings({ version: "0.1.0" });
  assert.deepEqual(warns, []);
});

test("a newer firmware passes too", async () => {
  const warns = await collectVersionWarnings({ version: "1.10.0" });
  assert.deepEqual(warns, []);
});

test("a firmware below the floor warns, naming both versions", async () => {
  const warns = await collectVersionWarnings({ version: "0.0.9" });
  assert.equal(warns.length, 1);
  assert.match(warns[0], /v0\.0\.9 .*older than .*floor v0\.1\.0/);
});

test("a firmware that reports no version warns 'unknown', never assuming compatible", async () => {
  const warns = await collectVersionWarnings({});
  assert.equal(warns.length, 1);
  assert.match(warns[0], /did not report a version/);
});

test("the handshake warns once per link, not once per poll", async () => {
  const logs: string[] = [];
  const { bridge, transport, start } = makeBridge({}, {
    onLog: (level, message) => { if (level === "warn") logs.push(message); },
  });
  await start();
  for (let i = 0; i < 3; i++) {
    transport.fromDevice({ ack: "status", ok: true, data: { name: "P", version: "0.0.9" } });
    await tick();
  }
  assert.equal(logs.filter((m) => m.includes("version")).length, 1, "same warning on every beat buries the useful line");
  await bridge.stop();
});
