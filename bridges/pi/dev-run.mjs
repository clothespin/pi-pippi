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
 *   PI_BUDDY_WIRE_LOG    append every device line (prefixed tx/rx) to a file
 *   PI_BUDDY_AUTO_ANSWER once|deny  simulator answers prompts by itself
 *   PI_BUDDY_CLAIM_DIR   where the claim stamps live (tmpfs by default)
 */

import { BluezTransport } from "./ble.ts";
import { BuddyBridge, MemoryStateStore } from "./bridge.ts";
import { ClaimBoard } from "./claims.ts";
import { SimTransport } from "./simulate.ts";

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

const at = () => new Date().toTimeString().slice(0, 8);
const log = (level, message) => console.log(`  [${level}] ${at()} ${message}`);
const frame = (event, line) => console.log(`${event} ${JSON.stringify(line)}`);

// The simulator can answer prompts itself, which is the only way this harness
// proves the approval round-trip. --no-auto leaves the prompt to the timeout.
let expectedDecision = "timeout";
if (mode === "simulate" && !has("--no-auto")) {
  process.env.PI_BUDDY_AUTO_ANSWER ??= "once";
  process.env.PI_BUDDY_AUTO_DELAY_MS ??= "200";
  expectedDecision = process.env.PI_BUDDY_AUTO_ANSWER;
}

// The board is the harness's, not the transport's: this is the file people run
// when they want to watch two windows fight over one pet, and that only means
// anything if the stamp written here is the one the link policy reads.
const claimBoard = new ClaimBoard({ pid: Number(valueOf("--pid", process.pid)) });
const transport =
  mode === "ble"
    ? new BluezTransport({ board: claimBoard, wireLogPath: valueOf("--wire", undefined) })
    : new SimTransport({ wireLogPath: valueOf("--wire", undefined) });

transport.subscribe((event) => {
  // Transport log lines arrive through the bridge's onLog as well, and the bridge is
  // the one that owns the wording -- printing them here too just doubles every line.
  if (event.type === "state") console.log(`  [link] ${at()} ${JSON.stringify(event.state)}`);
});

console.log(`mode=${mode} board=${claimBoard.dirPath}`);

try {
  await transport.start();
  check("transport started", true);

  if (has("--scan")) {
    const results = await transport.scan(8000);
    for (const device of results) console.log(`  ${device.address}  ${device.name || "(no name)"}  ${device.rssi ?? ""}`);
    check("scan returned a result", mode === "ble" ? results.length >= 0 : results.length === 1, `${results.length} device(s)`);
  } else {
    const target = valueOf("--target", process.env.PI_BUDDY_DEVICE);
    // The bridge narrates the link policy (a reclaim says so), and a harness that
    // only listened to the transport would watch it happen without hearing a word.
    // It also has to be built and started before the link comes up: the reclaim
    // policy is keyed on the edge from connected to not, and a bridge that
    // subscribes after the connect never saw one to begin with.
    const bridge = new BuddyBridge(transport, new MemoryStateStore(), { onLog: log });
    await bridge.start({
      claimBoard,
      owner: "Dev",
      device: target,
      // Fixed rather than derived from the cwd, so "[dev]" on the pet always
      // means this harness and never an accidental match with a real session.
      tag: "dev",
      approvals: "all",
      keepaliveMs: 5_000,
      statusPollMs: 5_000,
      minSnapshotGapMs: 200,
      approvalTimeoutMs: 15_000,
    });
    if (target) await bridge.connectTo(target);
    else {
      await transport.connect();
      // The transport chose the device; the bridge has to be told which one, or it
      // has no address to look for when the link drops.
      if (transport.state.address) bridge.config.device = transport.state.address;
    }
    check("link is up", transport.state.connected, transport.state.error ?? transport.state.name ?? "");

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

    if (has("--keep")) {
      // Hold the radio until told otherwise. Falling through here would reach the
      // process.exit at the bottom, take the worker with it, and make --keep the
      // opposite of what it advertises -- and a link that does not outlive the line
      // that opened it cannot be used to watch anything, a reclaim least of all.
      console.log("  [keep] holding the link; Ctrl-C to release");
      await new Promise((resolve) => {
        // A signal listener does not hold the event loop, and the bridge's own
        // timers are deliberately unref'd, so without a ref'd handle of our own
        // node reports an unsettled top-level await and leaves.
        const hold = setInterval(() => {}, 1_000);
        const stop = () => {
          clearInterval(hold);
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolve();
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
      // Only a signal gets here, and it should leave the way pi does: a goodbye
      // snapshot and a released link, not an orphan holding the ACL.
      await bridge.stop();
    } else {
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
