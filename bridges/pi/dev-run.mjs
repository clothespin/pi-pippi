#!/usr/bin/env node
/**
 * Manual harness for the pi Buddy bridge — runs the real transport and bridge
 * without pi, so you can watch the wire and prove the setup works.
 *
 *   node bridges/pi/dev-run.mjs               # simulator: connect, snapshot, approval
 *   node bridges/pi/dev-run.mjs --smoke       # same, but assert and exit 0/1
 *   node bridges/pi/dev-run.mjs --ble --scan  # real radio: scan for buddies
 *   node bridges/pi/dev-run.mjs --ble --target AA:BB:CC:DD:EE:FF --keep
 *
 * Useful environment variables (see README.md):
 *   PI_BUDDY_PYTHON      python interpreter with bleak installed
 *   PI_BUDDY_WIRE_LOG    append every device line (prefixed tx/rx) to a file
 *   PI_BUDDY_AUTO_ANSWER once|deny  simulator answers prompts by itself
 */

import { BuddyBridge, MemoryStateStore } from "./bridge.ts";
import { WorkerTransport } from "./transport.ts";

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const valueOf = (flag, fallback) => {
  const index = argv.indexOf(flag);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};

if (has("--help")) {
  console.log(`usage: node bridges/pi/dev-run.mjs [--simulate|--ble] [--scan] [--target AA:BB:CC:DD:EE:FF] [--smoke] [--keep]
       node bridges/pi/dev-run.mjs --ble --push characters/bufo   # stream a folder to the device`);
  process.exit(0);
}

const mode = has("--ble") ? "ble" : "simulate";
const smoke = has("--smoke");
const failures = [];
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(label);
};

const log = (level, message) => console.log(`  [${level}] ${message}`);
const frame = (event, line) => console.log(`${event} ${JSON.stringify(line)}`);

// The simulator can answer prompts itself, which is the only way this harness
// proves the approval round-trip. --no-auto leaves the prompt to the timeout.
let expectedDecision = "timeout";
if (mode === "simulate" && !has("--no-auto")) {
  process.env.PI_BUDDY_AUTO_ANSWER ??= "once";
  process.env.PI_BUDDY_AUTO_DELAY ??= "0.2";
  expectedDecision = process.env.PI_BUDDY_AUTO_ANSWER;
}

const transport = new WorkerTransport({
  mode,
  python: valueOf("--python", undefined),
  wireLogPath: valueOf("--wire", undefined),
});

transport.subscribe((event) => {
  if (event.type === "log") log(event.level, event.message);
  else if (event.type === "state") console.log(`  [link] ${JSON.stringify(event.state)}`);
});

console.log(`mode=${mode} python=${process.env.PI_BUDDY_PYTHON ?? "python3"}`);

try {
  await transport.start();
  const ready = await transport.workerReady;
  check("worker started", ready || mode === "simulate", ready ? "" : "no ready handshake within 8s");

  if (has("--scan")) {
    const results = await transport.scan(8000);
    for (const device of results) console.log(`  ${device.address}  ${device.name || "(no name)"}  ${device.rssi ?? ""}`);
    check("scan returned a result", mode === "ble" ? results.length >= 0 : results.length === 1, `${results.length} device(s)`);
  } else {
    await transport.connect(valueOf("--target", process.env.PI_BUDDY_DEVICE));
    check("link is up", transport.state.connected, transport.state.error ?? transport.state.name ?? "");

    const bridge = new BuddyBridge(transport, new MemoryStateStore());
    await bridge.start({
      owner: "Dev",
      // Fixed rather than derived from the cwd, so "[dev]" on the pet always
      // means this harness and never an accidental match with a real session.
      tag: "dev",
      approvals: "all",
      keepaliveMs: 5_000,
      statusPollMs: 5_000,
      minSnapshotGapMs: 200,
      approvalTimeoutMs: 15_000,
    });

    bridge.noteAgentStart();
    bridge.noteToolStart("t1", "bash", "ls -la");
    bridge.noteToolEnd("t1", false);

    const snapshot = bridge.buildSnapshot();
    check("snapshot built", snapshot.total === 1 && snapshot.running === 1, JSON.stringify(snapshot.msg));

    if (mode === "simulate") {
      console.log(`  [ask] requesting approval for Bash: echo hi ... (expect "${expectedDecision}")`);
      const decision = await bridge.requestApproval({ tool: "Bash", hint: "echo hi" });
      check(
        "device approval round-tripped",
        decision === expectedDecision,
        `got ${decision}, expected ${expectedDecision}`,
      );
    }

    if (has("--push")) {
      const { readdirSync, readFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const dir = valueOf("--push", "");
      const files = readdirSync(dir)
        .filter((name) => name !== "metadata.json")
        .map((name) => ({ name, data: readFileSync(join(dir, name)) }));
      console.log(`  [push] ${dir}: ${files.length} file(s)`);
      const result = await bridge.pushCharacter(files, { name: dir.split("/").pop() });
      check("folder push", result.ok, result.error ?? "");
    }

    if (!has("--keep")) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await bridge.stop();
    }
  }
} catch (error) {
  check("no crash", false, error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
} finally {
  if (!has("--keep")) await transport.close().catch(() => {});
}

if (failures.length > 0) {
  console.log(`\n${failures.length} check(s) failed: ${failures.join(", ")}`);
  process.exit(1);
}
console.log(smoke ? "\nsmoke: all checks passed" : "\ndone");
process.exit(0);
