/**
 * The general question framework: pippi's approval plumbing is one instance of
 * it, and these tests cover the rest of the vocabulary — a choice among
 * alternatives, a number — plus the two rules that keep the vocabulary safe on
 * a wire and a panel that only agreed to part of it:
 *
 *  - a confirm question stays the v1 wire shape (no `kind` on the snapshot),
 *    so an old panel keeps seeing the bytes it was built for;
 *  - a question kind the firmware cannot draw is never sent to it — it is
 *    asked in the terminal alone, and the log says why once.
 *
 * The answers are the security boundary here too: a device decision that does
 * not fit the open question is ignored rather than guessed at, and a question
 * that cannot be answered is settled by the timeout, never invented.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildLocalPrompt,
  MemoryStateStore,
  PippiBridge,
  type BridgeConfig,
  type BridgeEvents,
  type PromptUi,
  type QuestionAnswer,
  type QuestionRequest,
} from "../bridge.ts";
import { clampPrompt, parseDeviceLine } from "../protocol.ts";
import type { BridgeTransport, ScanResult, TransportEvent, TransportState } from "../transport.ts";

class FakeTransport implements BridgeTransport {
  readonly kind = "fake";
  state: TransportState = { connected: false };
  sent: string[] = [];
  /** The firmware version this stand-in answers with in its status ack. */
  version: string | undefined;

  private listeners = new Set<(event: TransportEvent) => void>();

  async start(): Promise<void> {}

  async connect(): Promise<void> {
    this.setState({ connected: true, name: "Fake-Pippi", address: "FA:KE" });
  }

  async claim(): Promise<void> {
    this.setState({ connected: true, name: "Fake-Pippi", address: "FA:KE" });
  }

  async scan(): Promise<ScanResult[]> {
    return [];
  }

  write(line: string): void {
    this.sent.push(line);
    const parsed = parseDeviceLine(line);
    if (parsed?.cmd === "status" && this.version !== undefined) {
      this.fromDevice({ ack: "status", ok: true, data: { name: "Fake-Pippi", sec: true, version: this.version } });
    }
  }

  async close(): Promise<void> {
    this.setState({ connected: false });
  }

  subscribe(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setState(state: TransportState): void {
    this.state = state;
    this.dispatch({ type: "state", state });
  }

  fromDevice(line: Record<string, unknown>): void {
    this.dispatch({ type: "line", line });
  }

  lastSnapshot(): Record<string, any> {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      const parsed = parseDeviceLine(this.sent[i]);
      if (parsed && parsed.total !== undefined) return parsed as Record<string, any>;
    }
    return {};
  }

  private dispatch(event: TransportEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

type Log = Array<{ level: string; message: string }>;

function makeBridge(
  overrides: Partial<BridgeConfig> = {},
  version?: string,
): { bridge: PippiBridge; transport: FakeTransport; logs: Log; start: () => Promise<void> } {
  const transport = new FakeTransport();
  transport.version = version;
  const store = new MemoryStateStore();
  const logs: Log = [];
  const events: BridgeEvents = {
    onLog: (level, message) => logs.push({ level: String(level), message: String(message) }),
  };
  const bridge = new PippiBridge(transport, store, events);
  return {
    bridge,
    transport,
    logs,
    start: async () => {
      await bridge.start({
        owner: "Test",
        device: "FA:KE",
        minSnapshotGapMs: 0,
        keepaliveMs: 60_000,
        statusPollMs: 60_000,
        approvals: "regex",
        approvalTimeoutMs: 5_000,
        ...overrides,
      });
      bridge.noteUserInput();
      await tick();
    },
  };
}

const tick = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The open question's id, from the last snapshot that carried one. */
function promptId(transport: FakeTransport): string {
  const prompt = transport.lastSnapshot().prompt;
  assert.ok(prompt, "a question should be on the panel");
  return prompt.id as string;
}

// ------------------------------------------------------------------- confirm

test("a confirm question is the v1 wire: no kind on the snapshot, once answers approved", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  const pending = bridge.requestQuestion({ kind: "confirm", tool: "Bash", hint: "rm -rf /tmp/scratch" });
  await tick();
  const prompt = transport.lastSnapshot().prompt;
  assert.equal(prompt.tool, "Bash");
  assert.equal("kind" in prompt, false, "confirm must stay the absent-kind wire shape");
  transport.fromDevice({ cmd: "permission", id: prompt.id, decision: "once" });
  assert.deepEqual(await pending, { outcome: "answered", answer: { kind: "confirm", approved: true } });
  await bridge.stop();
});

test("requestApproval maps the confirm answer to its own vocabulary", async () => {
  const { bridge, transport, start } = makeBridge();
  await start();
  const pending = bridge.requestApproval({ tool: "Bash", hint: "ls" });
  await tick();
  transport.fromDevice({ cmd: "permission", id: promptId(transport), decision: "deny" });
  assert.equal(await pending, "deny");
  await bridge.stop();
});

test("a device decision that does not fit the question is ignored, and the question stays open", async () => {
  const { bridge, transport, logs, start } = makeBridge();
  await start();
  const pending = bridge.requestQuestion({ kind: "confirm", tool: "Bash", hint: "ls" });
  await tick();
  const id = promptId(transport);
  transport.fromDevice({ cmd: "permission", id, decision: "choice", index: 0 });
  await tick();
  assert.equal(transport.lastSnapshot().waiting, 1, "a choice answer cannot settle a confirm");
  assert.ok(
    logs.some((l) => l.level === "error" && l.message.includes("cannot use")),
    `the ignored answer should be logged: ${JSON.stringify(logs)}`,
  );
  transport.fromDevice({ cmd: "permission", id, decision: "once" });
  assert.deepEqual(await pending, { outcome: "answered", answer: { kind: "confirm", approved: true } });
  await bridge.stop();
});

// -------------------------------------------------------------------- select

const SELECT_OPTS = ["Approve", "Deny", "Ask later"];

test("a select question reaches a question-kind firmware with its options, and choice answers it", async () => {
  const { bridge, transport, start } = makeBridge({}, "0.2.0");
  await start();
  await bridge.pollStatus();
  const pending = bridge.requestQuestion({
    kind: "select",
    tool: "Tirith",
    hint: "sudo apt install foo",
    options: SELECT_OPTS,
  });
  await tick();
  const prompt = transport.lastSnapshot().prompt;
  assert.equal(prompt.kind, "select");
  assert.deepEqual(prompt.options, SELECT_OPTS);
  transport.fromDevice({ cmd: "permission", id: prompt.id, decision: "choice", index: 2 });
  assert.deepEqual(await pending, { outcome: "answered", answer: { kind: "select", index: 2 } });
  await bridge.stop();
});

test("a select answer past the end of the list is ignored, not wrapped around", async () => {
  const { bridge, transport, start } = makeBridge({}, "0.2.0");
  await start();
  await bridge.pollStatus();
  const pending = bridge.requestQuestion({ kind: "select", tool: "T", hint: "pick", options: SELECT_OPTS });
  await tick();
  const id = promptId(transport);
  transport.fromDevice({ cmd: "permission", id, decision: "choice", index: 7 });
  await tick();
  assert.equal(transport.lastSnapshot().waiting, 1, "an out-of-range index must not settle");
  transport.fromDevice({ cmd: "permission", id, decision: "choice", index: 0 });
  assert.deepEqual(await pending, { outcome: "answered", answer: { kind: "select", index: 0 } });
  await bridge.stop();
});

test("the option list is clamped to the device budget, and answers validate against the clamped list", async () => {
  const { bridge, transport, start } = makeBridge({}, "0.2.0");
  await start();
  await bridge.pollStatus();
  const pending = bridge.requestQuestion({
    kind: "select",
    tool: "T",
    hint: "many options",
    options: ["one", "two", "three", "four", "five", "six", "seven", "eight"],
  });
  await tick();
  const prompt = transport.lastSnapshot().prompt;
  assert.equal(prompt.options.length, 6, "the wire carries at most MAX_PROMPT_OPTIONS");
  const id = prompt.id as string;
  transport.fromDevice({ cmd: "permission", id, decision: "choice", index: 7 });
  await tick();
  assert.equal(transport.lastSnapshot().waiting, 1, "index 7 is not in the list the device has");
  transport.fromDevice({ cmd: "permission", id, decision: "choice", index: 5 });
  assert.deepEqual(await pending, { outcome: "answered", answer: { kind: "select", index: 5 } });
  await bridge.stop();
});

test("a select with one usable option degrades to a confirm", async () => {
  const { bridge, transport, start } = makeBridge({}, "0.2.0");
  await start();
  await bridge.pollStatus();
  const pending = bridge.requestQuestion({ kind: "select", tool: "T", hint: "really?", options: ["Only"] });
  await tick();
  const prompt = transport.lastSnapshot().prompt;
  assert.equal("kind" in prompt, false, "a list of one is a statement, not a question");
  transport.fromDevice({ cmd: "permission", id: prompt.id, decision: "once" });
  assert.deepEqual(await pending, { outcome: "answered", answer: { kind: "confirm", approved: true } });
  await bridge.stop();
});

// -------------------------------------------------------------------- number

test("a number question answers with its value, clamped into the range", async () => {
  const { bridge, transport, start } = makeBridge({}, "0.2.0");
  await start();
  await bridge.pollStatus();
  const pending = bridge.requestQuestion({
    kind: "number",
    tool: "Retries",
    hint: "how many attempts?",
    min: 1,
    max: 10,
    value: 3,
    step: 1,
    unit: "tries",
  });
  await tick();
  const prompt = transport.lastSnapshot().prompt;
  assert.equal(prompt.kind, "number");
  assert.equal(prompt.min, 1);
  assert.equal(prompt.max, 10);
  assert.equal(prompt.value, 3);
  transport.fromDevice({ cmd: "permission", id: prompt.id, decision: "value", value: 99 });
  assert.deepEqual(await pending, { outcome: "answered", answer: { kind: "number", value: 10 } });
  await bridge.stop();
});

test("a non-numeric value answer is ignored", async () => {
  const { bridge, transport, start } = makeBridge({}, "0.2.0");
  await start();
  await bridge.pollStatus();
  const pending = bridge.requestQuestion({ kind: "number", tool: "T", hint: "n?", min: 0, max: 5, value: 1 });
  await tick();
  const id = promptId(transport);
  transport.fromDevice({ cmd: "permission", id, decision: "value", value: "lots" });
  await tick();
  assert.equal(transport.lastSnapshot().waiting, 1);
  transport.fromDevice({ cmd: "permission", id, decision: "value", value: 2 });
  assert.deepEqual(await pending, { outcome: "answered", answer: { kind: "number", value: 2 } });
  await bridge.stop();
});

// ------------------------------------------------------------- firmware gate

test("question kinds the firmware cannot draw are asked in the terminal, and logged once", async () => {
  const { bridge, transport, logs, start } = makeBridge({}, "0.1.0");
  await start();
  await bridge.pollStatus();
  const ask = async (): Promise<QuestionAnswer> => {
    const result = await bridge.requestQuestion({
      kind: "select",
      tool: "T",
      hint: "pick",
      options: SELECT_OPTS,
      localPrompt: async () => ({ kind: "select", index: 1 }),
    });
    assert.equal(result.outcome, "answered", `expected answered, got ${JSON.stringify(result)}`);
    if (result.outcome !== "answered") throw new Error("unreachable");
    return result.answer;
  };
  const first = await ask();
  assert.deepEqual(first, { kind: "select", index: 1 });
  // The panel was never shown a list it cannot cycle: no prompt ever went out.
  assert.equal(transport.lastSnapshot().prompt, undefined);
  const second = await ask();
  assert.deepEqual(second, { kind: "select", index: 1 });
  const notes = logs.filter((l) => l.message.includes("cannot render select questions"));
  assert.equal(notes.length, 1, `the fact is logged once, not per question: ${JSON.stringify(logs)}`);
  await bridge.stop();
});

test("a question kind the firmware cannot draw, with no terminal prompt, is unavailable", async () => {
  const { bridge, start } = makeBridge();
  await start();
  const result = await bridge.requestQuestion({ kind: "number", tool: "T", hint: "n?", min: 0, max: 5, value: 1 });
  assert.equal(result.outcome, "unavailable");
  await bridge.stop();
});

test("an unknown firmware version is treated as cannot-draw, not as compatible", async () => {
  const { bridge, start } = makeBridge();
  await start();
  // No pollStatus, no version: the select must not be sent to a panel whose
  // capabilities are unknown, and without a terminal it cannot be asked at all.
  const result = await bridge.requestQuestion({ kind: "select", tool: "T", hint: "pick", options: SELECT_OPTS });
  assert.equal(result.outcome, "unavailable");
  await bridge.stop();
});

test("a disabled bridge asks nothing", async () => {
  const { bridge, start } = makeBridge();
  await start();
  await bridge.setEnabled(false);
  const result = await bridge.requestQuestion({ kind: "confirm", tool: "T", hint: "x" });
  assert.equal(result.outcome, "unavailable");
  await bridge.setEnabled(true);
  await bridge.stop();
});

test("an unanswered question is settled by the timeout, never invented", async () => {
  const { bridge, transport, start } = makeBridge({ approvalTimeoutMs: 30 });
  await start();
  const pending = bridge.requestQuestion({ kind: "confirm", tool: "T", hint: "x" });
  await tick();
  assert.equal(transport.lastSnapshot().waiting, 1);
  assert.deepEqual(await pending, { outcome: "timeout" });
  assert.equal(transport.lastSnapshot().prompt, undefined);
  await bridge.stop();
});

// -------------------------------------------------------- terminal dialogs

function stubUi(answers: {
  confirm?: boolean | undefined;
  select?: string | undefined;
  input?: string | undefined;
}): PromptUi & { titles: string[]; messages: string[] } {
  const titles: string[] = [];
  const messages: string[] = [];
  return {
    titles,
    messages,
    async confirm(title: string, message: string) {
      titles.push(title);
      messages.push(message);
      return answers.confirm;
    },
    async select(title: string, options: string[]) {
      titles.push(title);
      messages.push(options.join("|"));
      return answers.select;
    },
    async input(title: string, placeholder: string) {
      titles.push(title);
      messages.push(placeholder);
      return answers.input;
    },
  };
}

const controller = () => new AbortController();

test("buildLocalPrompt: confirm keeps the approval text, and dismissal is a refusal", async () => {
  const request: QuestionRequest = { kind: "confirm", tool: "Bash", hint: "rm -rf /tmp/x", risk: "recursive delete" };
  const ui = stubUi({ confirm: true });
  const ask = buildLocalPrompt(ui, request, true);
  assert.deepEqual(await ask(controller().signal), { kind: "confirm", approved: true });
  assert.equal(ui.titles[0], "Allow Bash?");
  assert.match(ui.messages[0], /rm -rf \/tmp\/x/);
  assert.match(ui.messages[0], /Why: recursive delete/);
  assert.match(ui.messages[0], /A approves, B denies/);

  const hidden = stubUi({ confirm: true });
  await buildLocalPrompt(hidden, request, false)(controller().signal);
  assert.doesNotMatch(hidden.messages[0], /A approves/);

  const dismissed = stubUi({ confirm: undefined });
  assert.deepEqual(await buildLocalPrompt(dismissed, request, true)(controller().signal), {
    kind: "confirm",
    approved: false,
  });
});

test("buildLocalPrompt: select maps the choice back to its index", async () => {
  const request: QuestionRequest = { kind: "select", tool: "Tirith", hint: "sudo apt install foo", options: SELECT_OPTS };
  const ui = stubUi({ select: SELECT_OPTS[2] });
  assert.deepEqual(await buildLocalPrompt(ui, request, true)(controller().signal), { kind: "select", index: 2 });
  assert.match(ui.titles[0], /Tirith: sudo apt install foo/);
  const gone = stubUi({ select: undefined });
  assert.equal(await buildLocalPrompt(gone, request, true)(controller().signal), null);
});

test("buildLocalPrompt: number parses, clamps, and refuses nonsense", async () => {
  const request: QuestionRequest = { kind: "number", tool: "T", hint: "n?", min: 1, max: 10, value: 3 };
  assert.deepEqual(await buildLocalPrompt(stubUi({ input: "7" }), request, true)(controller().signal), {
    kind: "number",
    value: 7,
  });
  assert.deepEqual(await buildLocalPrompt(stubUi({ input: "999" }), request, true)(controller().signal), {
    kind: "number",
    value: 10,
  });
  assert.equal(await buildLocalPrompt(stubUi({ input: "lots" }), request, true)(controller().signal), null);
  assert.equal(await buildLocalPrompt(stubUi({ input: undefined }), request, true)(controller().signal), null);
});

// ------------------------------------------------------------- wire clamp

test("clampPrompt: kinds travel only when they are not the default, and budgets hold", () => {
  const confirm = clampPrompt({ id: "x", tool: "Bash", hint: "rm" });
  assert.equal("kind" in confirm, false);
  const select = clampPrompt({ id: "x", kind: "select", tool: "T", hint: "pick", options: SELECT_OPTS, defaultIndex: 99 });
  assert.equal(select.kind, "select");
  assert.equal(select.defaultIndex, 2, "an out-of-range cursor start clamps into the list");
  const degraded = clampPrompt({ id: "x", kind: "select", tool: "T", hint: "pick", options: ["Only"] });
  assert.equal("kind" in degraded, false);
  const number = clampPrompt({ id: "x", kind: "number", tool: "T", hint: "n?", min: 5, max: 1, value: 7, step: 0.5, unit: "tries" });
  assert.equal(number.kind, "number");
  assert.equal(number.min, undefined, "an inverted range is dropped, not fixed");
  assert.equal(number.max, undefined);
  assert.equal(number.value, 7);
  assert.equal(number.step, undefined, "a fraction is a slider the panel cannot represent yet");
  assert.equal(number.unit, "tries");
});