/**
 * Transport tests against tests/fake_worker.py — real child process, real
 * pipes, no radio. These cover the framing and the connect handshake, which
 * is where a Node/Python mismatch would show up first.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { NdjsonReader, WorkerTransport, type TransportEvent } from "../transport.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_WORKER = path.join(HERE, "fake_worker.py");

function makeTransport(options: { wireLogPath?: string; connectTimeoutMs?: number } = {}) {
  const transport = new WorkerTransport({
    python: process.env.PI_BUDDY_PYTHON ?? "python3",
    scriptPath: FAKE_WORKER,
    mode: "simulate",
    ...options,
  });
  const events: TransportEvent[] = [];
  const lines: Array<Record<string, unknown>> = [];
  const unsubscribe = transport.subscribe((event) => {
    events.push(event);
    if (event.type === "line") lines.push(event.line);
  });
  return {
    transport,
    events,
    lines,
    unsubscribe,
    async withClose(run: () => Promise<void>) {
      try {
        await run();
      } finally {
        unsubscribe();
        await transport.close().catch(() => undefined);
      }
    },
  };
}

test("NdjsonReader splits on LF only and keeps partial records", () => {
  const reader = new NdjsonReader();
  assert.deepEqual(reader.feed('{"a":1}\n{"b":'), ['{"a":1}']);
  assert.deepEqual(reader.feed('2}\n'), ['{"b":2}']);
  // U+2028 inside a JSON string must not be treated as a record boundary.
  assert.deepEqual(reader.feed('{"s":"a\u2028b"}\n'), ['{"s":"a\u2028b"}']);
  assert.deepEqual(reader.feed("\n\n"), []);
});

test("worker handshake: ready arrives before the first command is answered", async () => {
  const t = makeTransport();
  await t.withClose(async () => {
    await t.transport.start();
    assert.ok(await t.transport.workerReady, "worker never reported ready");
    const logs = t.events.filter((event) => event.type === "log");
    assert.ok(logs.some((event) => event.type === "log" && /ready/.test(event.message)));
    // stderr must surface as a log, never as a protocol line
    assert.ok(logs.some((event) => event.type === "log" && /fake worker starting/.test(event.message)));
    assert.equal(t.lines.length, 0);
  });
});

test("connect resolves with the device identity", async () => {
  const t = makeTransport();
  await t.withClose(async () => {
    await t.transport.connect();
    assert.equal(t.transport.state.connected, true);
    assert.equal(t.transport.state.name, "Fake-Buddy");
    assert.equal(t.transport.state.mtu, 185);
    assert.equal(t.transport.state.secure, true);
  });
});

test("connect rejects when the device cannot be found", async () => {
  const t = makeTransport({ connectTimeoutMs: 4_000 });
  await t.withClose(async () => {
    await assert.rejects(() => t.transport.connect("fail:nowhere"), /no such device/);
    assert.equal(t.transport.state.connected, false);
  });
});

test("a second connect() on a live link is free", async () => {
  const t = makeTransport();
  await t.withClose(async () => {
    await t.transport.connect();
    const before = t.events.filter((event) => event.type === "state").length;
    await t.transport.connect();
    assert.equal(t.events.filter((event) => event.type === "state").length, before);
  });
});

test("connect times out when the worker never answers", async () => {
  const t = makeTransport({ connectTimeoutMs: 400 });
  await t.withClose(async () => {
    await assert.rejects(() => t.transport.connect("ignore"), /no link within/);
  });
});

test("close() rejects a connect that is still in flight", async () => {
  const t = makeTransport({ connectTimeoutMs: 30_000 });
  await t.transport.start();
  const pending = t.transport.connect("ignore");
  // Attach the expectation before closing: a rejection with no handler yet
  // would be reported as an unhandled rejection.
  const expectation = assert.rejects(() => pending, /transport closed/);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await t.transport.close();
  await expectation;
  t.unsubscribe();
});

test("writes reach the device and echoed lines come back parsed", async () => {
  const t = makeTransport();
  await t.withClose(async () => {
    await t.transport.connect();
    t.transport.write(JSON.stringify({ echo: true, cmd: "name", name: "Clawd" }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(t.lines, [{ echo: true, cmd: "name", name: "Clawd" }]);
  });
});

test("a malformed write frame is reported, not thrown", async () => {
  const t = makeTransport();
  await t.withClose(async () => {
    await t.transport.connect();
    assert.doesNotThrow(() => t.transport.write("{not json"));
    const warned = t.events.some((event) => event.type === "log" && /unparsable frame/.test(event.message));
    assert.ok(warned, "expected a warning about the dropped frame");
  });
});

test("scan returns parsed results", async () => {
  const t = makeTransport();
  await t.withClose(async () => {
    const results = await t.transport.scan(2000);
    assert.deepEqual(results, [
      { address: "AA:01", name: "Claude-01", rssi: -55 },
      { address: "AA:02", name: "Other", rssi: -70 },
    ]);
  });
});

test("wire log records both directions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "buddy-wire-"));
  const wire = path.join(dir, "wire.log");
  const t = makeTransport({ wireLogPath: wire });
  await t.withClose(async () => {
    await t.transport.connect();
    t.transport.write(JSON.stringify({ echo: 1, total: 1 }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const log = fs.readFileSync(wire, "utf8");
    assert.match(log, / tx \{"echo":1,"total":1\}/);
    assert.match(log, / rx \{"echo":1,"total":1\}/);
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a worker that dies mid-session is reported, not swallowed", async () => {
  const t = makeTransport();
  await t.transport.start();
  await t.transport.connect();
  // Kill the child out from under the transport: the bridge must learn about it.
  const child = (t.transport as unknown as { child?: { kill: (s: string) => void } }).child;
  assert.ok(child, "child process handle missing");
  child!.kill("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(t.transport.state.connected, false);
  assert.match(t.transport.state.error ?? "", /worker exited/);
  t.unsubscribe();
  await t.transport.close().catch(() => undefined);
});

test("commands sent before the child is up are dropped with a warning", async () => {
  const transport = new WorkerTransport({ python: "python3", scriptPath: FAKE_WORKER, mode: "simulate" });
  const messages: string[] = [];
  transport.subscribe((event) => {
    if (event.type === "log") messages.push(event.message);
  });
  transport.write('{"total":1}');
  assert.ok(messages.some((message) => /dropped/.test(message)));
});
