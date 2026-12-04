// A question on the panel outlives a link that drops under it.
//
// The failure this exists for was invisible by construction. The link wobbled while a
// tool call was parked on an approval; the bridge called the question off, told the
// terminal to ask instead, and the write that would have cleared the panel went nowhere
// because the link was down. So the human was left staring at a question on the pippi,
// pressed A, watched the pet acknowledge it -- and the answer arrived for a prompt the
// bridge had stopped tracking, and was thrown away. The tool call was still waiting in a
// terminal for a decision they were sure they had already made.
//
// Two properties, both tested here:
//   - a drop holds the question open, and the same prompt id goes back to the panel when
//     the link returns, so the answer the human already pressed still resolves it;
//   - a pippi that stays gone still ends the wait, because a switched-off device must not
//     be able to hold a tool call open forever.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PippiBridge, MemoryStateStore, PROMPT_UNSEEN_MS } from "../bridge.ts";

import type { BridgeEvent, BridgeTransport, TransportState } from "../transport.ts";

/**
 * A pippi that remembers what it was asked and owes an answer, like the real one does while
 * the dialog is up. A panel that erased a question does not answer it afterwards, which is
 * what makes the clearing snapshot worth asserting on rather than eyeballing.
 */
class Radio implements BridgeTransport {
  readonly kind = "uart";
  state: TransportState = { connected: false };
  /** prompt ids on the panel right now, in the order they appeared. */
  readonly shown: string[] = [];
  /** answers promised but not yet sent, because the dialog is still up. */
  readonly owed = new Map<string, () => void>();
  /** every line written to the wire, newest last. */
  readonly sent: string[] = [];

  private readonly listeners: Array<(event: BridgeEvent) => void> = [];

  subscribe(listener: (event: BridgeEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  emit(event: BridgeEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  get connected(): boolean {
    return this.state.connected;
  }
  get running(): boolean {
    return true;
  }

  start(): Promise<void> {
    return Promise.resolve();
  }

  async claim(): Promise<void> {
    this.state = { connected: true, address: "AA:BB:CC:DD:EE:FF", mtu: 185 };
    this.emit({ type: "state", state: this.state });
  }

  async close(): Promise<void> {
    // What a transport does when the link goes: a state change, not a quiet field. The
    // bridge stops the same path a wobble takes, which is the whole subject of this file.
    this.state = { connected: false };
    this.emit({ type: "state", state: this.state });
  }

  write(line: string): void {
    this.sent.push(line);
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const prompt = parsed?.prompt;
    if (prompt === undefined) {
      // The panel's dialog is gone, and a pippi that answers a question it is not
      // showing is a bug in the toy and in the bridge's expectations of it.
      this.owed.clear();
      return;
    }
    const id = String((prompt as Record<string, unknown>).id);
    if (!this.owed.has(id)) {
      this.shown.push(id);
      this.owed.set(id, () => this.emit({ type: "line", line: { cmd: "permission", id, decision: "once" } }));
    }
  }

  /** Press A on the panel. */
  answer(id: string): void {
    const pay = this.owed.get(id);
    if (!pay) throw new Error(`nothing on the panel answers ${id}; shown: ${this.shown.join(",")}`);
    this.owed.delete(id);
    pay();
  }
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function started(radio: Radio, extra: Record<string, unknown> = {}): Promise<PippiBridge> {
  const bridge = new PippiBridge(radio, new MemoryStateStore(), {});
  await bridge.start({
    approvals: "regex",
    approvalTimeoutMs: 30_000,
    promptLinkGraceMs: 250,
    device: "AA:BB:CC:DD:EE:FF",
    claimDir: mkdtempSync(join(tmpdir(), "flap-claims-")),
    minSnapshotGapMs: 0,
    ...extra,
  } as never);
  radio.state = { connected: true, address: "AA:BB:CC:DD:EE:FF", mtu: 185 };
  bridge.noteUserInput();
  await tick(10);
  return bridge;
}

test("a question outlives a link that comes back", async () => {
  const radio = new Radio();
  const bridge = await started(radio);
  const asked = bridge.requestApproval({ tool: "bash", hint: "flap" });
  await tick(30);
  const id = bridge.buildSnapshot().prompt?.id;
  assert.ok(id, "the question never reached the panel");
  // Long enough that a human has read it. Below that, a drop is a pippi that is gone and the
  // bridge is right to say so immediately -- the other test in this file covers that case.
  await tick(PROMPT_UNSEEN_MS + 200);

  radio.emit({ type: "state", state: { connected: false } });
  await tick(30);
  assert.equal(bridge.buildSnapshot().prompt?.id, id, "a drop called the question off");

  radio.emit({ type: "state", state: { connected: true, address: "AA:BB:CC:DD:EE:FF", mtu: 185 } });
  await tick(30);
  // The panel was dark for a moment: the question has to be drawn again, with the id the
  // answer will come back carrying.
  assert.equal(bridge.buildSnapshot().prompt?.id, id);
  assert.ok(
    radio.sent.some((line) => line.includes(`"id":"${id}"`)),
    "the question was never put back on the wire",
  );

  // And the press the human already made, answered after the drop: still a decision.
  radio.answer(id);
  assert.equal(await asked, "once");
  await bridge.stop();
});

test("a pippi that stays gone still ends the wait", async () => {
  const radio = new Radio();
  const bridge = await started(radio, { promptLinkGraceMs: 120 });
  const asked = bridge.requestApproval({ tool: "bash", hint: "gone" });
  await tick(PROMPT_UNSEEN_MS + 200);
  radio.emit({ type: "state", state: { connected: false } });
  // Past the grace and well past it: the terminal gets the asking rather than the tool
  // call waiting on a device that has been switched off.
  assert.equal(await asked, "unavailable");
  await bridge.stop();
});

test("answering clears the grace timer", async () => {
  const radio = new Radio();
  const bridge = await started(radio, { promptLinkGraceMs: 120 });
  const asked = bridge.requestApproval({ tool: "bash", hint: "answered then dropped" });
  await tick(PROMPT_UNSEEN_MS + 200);
  const id = bridge.buildSnapshot().prompt?.id;
  assert.ok(id);
  radio.answer(id);
  assert.equal(await asked, "once");
  // A drop after the answer must not resurrect anything: the grace timer is cleared with
  // the question, so there is nothing left to fire and call off the next one.
  radio.emit({ type: "state", state: { connected: false } });
  await tick(200);
  assert.equal(bridge.buildSnapshot().prompt, undefined);
  await bridge.stop();
});

test("a cleared question is not answered afterwards", async () => {
  // The toy's half of the contract, because a bridge test against a pippi that answers
  // regardless would pass the bug straight through: the panel shows a question, is told
  // it is over, and then must not answer it.
  const radio = new Radio();
  const bridge = await started(radio, { approvalTimeoutMs: 5_000 });
  const finish = bridge.requestApproval({ tool: "bash", hint: "clear me", id: "p-clear-1" });
  await tick(50);
  assert.ok(radio.owed.has("p-clear-1"), "the panel never showed the question");
  radio.answer("p-clear-1");
  assert.equal(await finish, "once");
  const at = radio.sent.findIndex((line) => line.includes('"id":"p-clear-1"'));
  assert.ok(at >= 0, "the question never reached the wire");
  const after = radio.sent.slice(at + 1).filter((line) => line.includes('"total"'));
  assert.ok(after.length > 0, "nothing was sent after the answer");
  assert.ok(
    after.some((line) => !line.includes('"prompt"')),
    `the panel was never told the question is over: ${JSON.stringify(after.slice(-1))}`,
  );
  assert.equal(radio.owed.size, 0, "the stand-in still owes an answer to a cleared question");
  await bridge.stop();
});
