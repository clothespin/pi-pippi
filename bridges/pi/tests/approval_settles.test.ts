// A parked approval must settle on its own, with nothing else in the process
// keeping it awake.
//
// Run as a child because the failure is invisible in a test runner: node exits
// when the event loop empties, and the exit looks like any other hung or truncated
// test. The child asks a bridge for a decision, awaits it, and prints what it got.
// If the timeout that ends the wait cannot wake the process -- a timer marked
// `unref`, which is node's way of saying "don't wait for me" -- then nothing is
// pending, node exits, and the await is abandoned with the tool call still parked
// on it. Upstream that is a pi session that never returns from a gated tool: the
// pet's own prompt clears on the device's clock and the session side waits forever.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const CHILD = `
import { PippiBridge, MemoryStateStore } at BRIDGE;
class Radio {
  constructor() { this.state = { connected: false }; this.listeners = []; }
  subscribe(l) { this.listeners.push(l); }
  emit(e) { for (const l of [...this.listeners]) l(e); }
  get connected() { return this.state.connected; }
  get running() { return true; }
  start() { return Promise.resolve(); }
  async stop() {}
  async scan() { return []; }
  async unpair() {}
  async claim() {
    this.state = { connected: true, address: "AA:BB:CC:DD:EE:FF", mtu: 185 };
    this.emit({ type: "state", state: this.state });
  }
  write() {}
}
const radio = new Radio();
const bridge = new PippiBridge(radio, new MemoryStateStore(), {});
await bridge.start({
  approvals: "regex",
  approvalTimeoutMs: 300,
  device: "AA:BB:CC:DD:EE:FF",
  claimDir: process.env.PI_PIPPI_CLAIM_DIR,
  minSnapshotGapMs: 0,
});
bridge.noteUserInput();
await new Promise((r) => setTimeout(r, 10));
// Deliberately no other handle: the only thing that can end this process is the
// approval's own timeout firing.
const outcome = await bridge.requestApproval({ tool: "bash", hint: "child probe" });
process.stdout.write("outcome=" + outcome + "\\\\n");
`;

test("a parked approval outlives an empty event loop", () => {
  const bridgePath = join(fileURLToPath(new URL(".", import.meta.url)), "..", "bridge.ts");
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", CHILD.replace("at BRIDGE", `from ${JSON.stringify(bridgePath)}`)],
    { encoding: "utf8", timeout: 15_000, env: process.env },
  );
  assert.match(
    result.stdout,
    /outcome=timeout/,
    `the child printed ${JSON.stringify(result.stdout)} (status ${result.status}, signal ${result.signal}, ` +
      "error " + String(result.error?.message ?? "") + ") -- an approval whose timeout cannot wake an " +
      "idle process is a tool call parked forever",
  );
});
