/**
 * Tirith front-end tests. The fake binary is the whole trick: `tirith check`
 * and `tirith pending` are black boxes whose contracts are five exit codes, a
 * JSON shape, and a registry, so the tests stand up a script that answers in
 * exactly those shapes and check that pippi reads them the way tirith's own
 * hooks and guard established — deferred blocks become questions the registry
 * can record, hard blocks become override questions, warns stay advisory, and
 * a broken checker falls back to the built-in list instead of guessing.
 *
 * These are policy-boundary tests, so the assertions are the security boundary
 * in both directions: a verdict that should ask and does not is a tool call
 * that runs without a human, and an error that is not caught is a tool call
 * that never runs at all.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  checkCommand,
  delegationActive,
  findPendingId,
  findTirith,
  resolveGateDecision,
  resolvePending,
  summarizeFindings,
} from "../tirith.ts";
import { classifyToolCall, describeToolCall, parsePolicy, shellCommandOf } from "../approvals.ts";

// ---------------------------------------------------------------- fake engine

/**
 * A stand-in for `tirith`: the command text on stdin picks the canned
 * response, so one script covers every verdict without the tests mutating
 * process state between calls. The recording files (`FAKE_STDIN_FILE`,
 * `FAKE_ARGS_FILE`, `FAKE_PWD_FILE`, `FAKE_RESOLVE_FILE`) are how the
 * stdin/argv/cwd contracts get checked rather than assumed. `pending list`
 * serves whatever `FAKE_PENDING_FILE` holds; `pending resolve` records its
 * argv.
 */
const FAKE_SOURCE = `#!/bin/sh
if [ "$1" = "pending" ]; then
  if [ "$2" = "list" ]; then
    cat "$FAKE_PENDING_FILE"
    exit 0
  fi
  if [ "$2" = "resolve" ]; then
    printf '%s' "$*" > "$FAKE_RESOLVE_FILE"
    printf 'Resolved.\\n'
    exit 0
  fi
  exit 0
fi
printf '%s' "$*" > "$FAKE_ARGS_FILE"
cmd=$(cat)
printf '%s' "$cmd" > "$FAKE_STDIN_FILE"
pwd > "$FAKE_PWD_FILE"
case "$cmd" in
  *BLOCKME*)
    printf '{"action":"block","requires_approval":false,"policy_path_used":"/fake/.tirith/policy.yaml","findings":[{"rule_id":"blast_writes_system_path","severity":"HIGH","title":"destructive command targets a system path"}]}'
    exit 1 ;;
  *WARNME*)
    printf '{"action":"warn","requires_approval":false,"policy_path_used":"/fake/.tirith/policy.yaml","findings":[{"rule_id":"plain_http_to_sink","severity":"MEDIUM","title":"Plain HTTP URL in execution context"}]}'
    exit 2 ;;
  *ASKME*)
    printf '{"action":"allow","requires_approval":true,"policy_path_used":"/fake/.tirith/policy.yaml","findings":[]}'
    exit 0 ;;
  *ACKME*)
    printf '{"action":"block","requires_approval":false,"policy_path_used":"/fake/.tirith/policy.yaml","findings":[]}'
    exit 3 ;;
  *DEFERME*)
    printf '{"action":"block","requires_approval":false,"policy_path_used":"/fake/.tirith/policy.yaml","findings":[{"severity":"HIGH","title":"deferred thing"}]}'
    exit 4 ;;
  *NOPOLICY*)
    printf '{"action":"allow","requires_approval":false,"policy_path_used":null,"findings":[]}'
    exit 0 ;;
  *MALFORM*)
    printf 'this is not json'
    exit 0 ;;
  *CRASH*)
    exit 7 ;;
  *HANG*)
    # exec so the kill lands on the sleeper itself: a child sleep would
    # outlive the killed shell holding stdout open, and close would wait it out.
    exec sleep 30 ;;
  *)
    printf '{"action":"allow","requires_approval":false,"policy_path_used":"/fake/.tirith/policy.yaml","findings":[]}'
    exit 0 ;;
esac
`;

/** Registry served to `pending list --json`: matches, newest-first ordering, and a resolved decoy. */
const FAKE_PENDING = JSON.stringify([
  { id: "newest", created_at: "2026-12-04T05:00:02.000000000+00:00", status: "pending", command_redacted: "DEFERME", source: "deferred", rule_ids: ["custom_rule_match"], severity: "high" },
  { id: "older", created_at: "2026-12-03T05:00:01.000000000+00:00", status: "pending", command_redacted: "DEFERME", source: "deferred", rule_ids: ["custom_rule_match"], severity: "high" },
  { id: "resolved", created_at: "2026-12-04T05:00:03.000000000+00:00", status: "resolved", command_redacted: "DEFERME", source: "deferred", rule_ids: [], severity: "high" },
  { id: "other", created_at: "2026-12-04T05:00:04.000000000+00:00", status: "pending", command_redacted: "ls -la", source: "deferred", rule_ids: [], severity: "high" },
]);

let fakeDir: string;
let fakeBin: string;
let stdinFile: string;
let argsFile: string;
let pwdFile: string;
let resolveFile: string;
let pendingFile: string;

test.before(() => {
  fakeDir = mkdtempSync(join(tmpdir(), "pippi-tirith-test-"));
  fakeBin = join(fakeDir, "tirith");
  stdinFile = join(fakeDir, "stdin.txt");
  argsFile = join(fakeDir, "args.txt");
  pwdFile = join(fakeDir, "pwd.txt");
  resolveFile = join(fakeDir, "resolve.txt");
  pendingFile = join(fakeDir, "pending.json");
  writeFileSync(fakeBin, FAKE_SOURCE, { mode: 0o755 });
  chmodSync(fakeBin, 0o755);
  writeFileSync(pendingFile, FAKE_PENDING);
  process.env.FAKE_STDIN_FILE = stdinFile;
  process.env.FAKE_ARGS_FILE = argsFile;
  process.env.FAKE_PWD_FILE = pwdFile;
  process.env.FAKE_RESOLVE_FILE = resolveFile;
  process.env.FAKE_PENDING_FILE = pendingFile;
  process.env.PI_PIPPI_TIRITH_BIN = fakeBin;
});

test.after(() => {
  rmSync(fakeDir, { recursive: true, force: true });
  for (const key of ["FAKE_STDIN_FILE", "FAKE_ARGS_FILE", "FAKE_PWD_FILE", "FAKE_RESOLVE_FILE", "FAKE_PENDING_FILE", "PI_PIPPI_TIRITH_BIN"]) {
    delete process.env[key];
  }
});

/** Options every fake-binary call shares: the fake dir is a real cwd. */
const gateOpts = () => ({ cwd: fakeDir, timeoutMs: 5000 });

/** Clear the registry file so a test starts from a known state. */
const setPending = (json: string): void => writeFileSync(pendingFile, json);

// ------------------------------------------------------------------ detection

test("findTirith returns the override even when it is broken", () => {
  const saved = process.env.PI_PIPPI_TIRITH_BIN;
  try {
    process.env.PI_PIPPI_TIRITH_BIN = join(fakeDir, "no-such-tirith");
    // An explicit path fails as itself: the checker's error names it, and the
    // caller falls back. Silently using a different binary would be a lie.
    assert.equal(findTirith(), join(fakeDir, "no-such-tirith"));
  } finally {
    if (saved === undefined) delete process.env.PI_PIPPI_TIRITH_BIN;
    else process.env.PI_PIPPI_TIRITH_BIN = saved;
  }
});

test("findTirith scans PATH when there is no override", () => {
  const savedBin = process.env.PI_PIPPI_TIRITH_BIN;
  const savedPath = process.env.PATH;
  try {
    delete process.env.PI_PIPPI_TIRITH_BIN;
    process.env.PATH = `${join(fakeDir, "empty")}${":"}${fakeDir}`;
    assert.equal(findTirith(), fakeBin);
    process.env.PATH = join(fakeDir, "empty");
    assert.equal(findTirith(), undefined);
    process.env.PATH = "";
    assert.equal(findTirith(), undefined);
  } finally {
    if (savedBin === undefined) delete process.env.PI_PIPPI_TIRITH_BIN;
    else process.env.PI_PIPPI_TIRITH_BIN = savedBin;
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
});

test("delegationActive is the two-policy rule, and only those two", () => {
  assert.equal(delegationActive("tirith", undefined), true);
  assert.equal(delegationActive("dangerous", "/usr/bin/tirith"), true);
  assert.equal(delegationActive("dangerous", undefined), false);
  assert.equal(delegationActive("all", "/usr/bin/tirith"), false);
  assert.equal(delegationActive("off", "/usr/bin/tirith"), false);
});

// ------------------------------------------------------------- check contract

test("the command arrives on stdin, the argv is the guard's plus --defer, and cwd is the session's", async () => {
  const verdict = await checkCommand(fakeBin, "echo hello | grep h", { cwd: fakeDir });
  assert.equal(verdict.state, "allow");
  assert.equal(verdict.requiresApproval, false);
  assert.equal(readFileSync(stdinFile, "utf8"), "echo hello | grep h");
  const args = readFileSync(argsFile, "utf8");
  assert.match(args, /--json/);
  assert.match(args, /--defer/);
  assert.match(args, /--non-interactive/);
  assert.match(args, /--shell posix/);
  assert.equal(readFileSync(pwdFile, "utf8").trim(), fakeDir);
});

test("exit 0 with requires_approval false is a plain allow", async () => {
  const verdict = await checkCommand(fakeBin, "ls -la", { cwd: fakeDir });
  assert.equal(verdict.state, "allow");
  assert.equal(verdict.requiresApproval, false);
});

test("exit 0 with requires_approval true still reads as allow-with-a-question", async () => {
  const verdict = await checkCommand(fakeBin, "ASKME", { cwd: fakeDir });
  assert.equal(verdict.state, "allow");
  assert.equal(verdict.requiresApproval, true);
});

test("exit 1 block, exit 2 warn, exit 3 ack, exit 4 deferred map to their states", async () => {
  assert.equal((await checkCommand(fakeBin, "BLOCKME", { cwd: fakeDir })).state, "block");
  assert.equal((await checkCommand(fakeBin, "WARNME", { cwd: fakeDir })).state, "warn");
  assert.equal((await checkCommand(fakeBin, "ACKME", { cwd: fakeDir })).state, "ack");
  assert.equal((await checkCommand(fakeBin, "DEFERME", { cwd: fakeDir })).state, "deferred");
});

test("a malformed allow response is an error, not a permission", async () => {
  const verdict = await checkCommand(fakeBin, "MALFORM", { cwd: fakeDir });
  assert.equal(verdict.state, "error");
  assert.match(verdict.error ?? "", /requires_approval/);
});

test("an unexpected exit code is an error", async () => {
  const verdict = await checkCommand(fakeBin, "CRASH", { cwd: fakeDir });
  assert.equal(verdict.state, "error");
  assert.match(verdict.error ?? "", /unexpected code 7/);
});

test("a missing binary is an error naming the path", async () => {
  const verdict = await checkCommand(join(fakeDir, "no-such-tirith"), "BLOCKME", { cwd: fakeDir });
  assert.equal(verdict.state, "error");
  assert.match(verdict.error ?? "", /no-such-tirith not found/);
});

test("a hung checker is killed and reported as an error", async () => {
  const verdict = await checkCommand(fakeBin, "HANG", { cwd: fakeDir, timeoutMs: 150 });
  assert.equal(verdict.state, "error");
  assert.match(verdict.error ?? "", /timed out/);
});

test("an abandoned tool call kills the checker", async () => {
  const controller = new AbortController();
  const pending = checkCommand(fakeBin, "HANG", { cwd: fakeDir, signal: controller.signal });
  controller.abort();
  const verdict = await pending;
  assert.equal(verdict.state, "error");
  assert.match(verdict.error ?? "", /abandoned/);
});

// ------------------------------------------------------------ gate decisions

test("a delegating policy passes a plain allow", async () => {
  const result = await resolveGateDecision("tirith", "bash", { command: "ls -la" }, gateOpts());
  assert.equal(result.kind, "pass");
});

test("exit 0 requires_approval becomes a question", async () => {
  const result = await resolveGateDecision("tirith", "bash", { command: "ASKME" }, gateOpts());
  assert.equal(result.kind, "ask");
  if (result.kind !== "ask") return;
  assert.equal(result.decision.gate, true);
  assert.match(result.decision.risk ?? "", /approval required by policy/);
});

test("a hard block becomes an override question, with the findings as the why", async () => {
  const result = await resolveGateDecision("tirith", "bash", { command: "BLOCKME" }, gateOpts());
  assert.equal(result.kind, "ask");
  if (result.kind !== "ask") return;
  assert.equal(result.decision.gate, true);
  assert.match(result.decision.risk ?? "", /hard-blocked this call/);
  assert.match(result.decision.risk ?? "", /destructive command targets a system path/);
  assert.match(result.decision.risk ?? "", /override\?/);
  // A hard block has no pending-registry entry; the override lives in the
  // outcome the gate returns.
  assert.equal(result.pendingId, undefined);
});

test("a warn passes: advisory, as the engine and the guard treat it", async () => {
  const result = await resolveGateDecision("tirith", "bash", { command: "WARNME" }, gateOpts());
  assert.equal(result.kind, "pass");
});

test("an acknowledgement-required verdict becomes a question", async () => {
  const result = await resolveGateDecision("tirith", "bash", { command: "ACKME" }, gateOpts());
  assert.equal(result.kind, "ask");
  if (result.kind !== "ask") return;
  assert.match(result.decision.risk ?? "", /acknowledgement required/);
  // An ack is per-call: there is no registry entry to record against.
  assert.equal(result.pendingId, undefined);
});

test("a deferred block becomes a question carrying its pending-registry id", async () => {
  const result = await resolveGateDecision("tirith", "bash", { command: "DEFERME" }, gateOpts());
  assert.equal(result.kind, "ask");
  if (result.kind !== "ask") return;
  assert.equal(result.pendingId, "newest");
  assert.equal(result.bin, fakeBin);
  assert.match(result.decision.risk ?? "", /deferred, pending review \(tirith pending\)/);
  assert.match(result.decision.risk ?? "", /\[HIGH\] deferred thing/);
});

test("a deferred block whose registry entry cannot be matched is still asked", async () => {
  setPending("[]");
  try {
    const problems: string[] = [];
    const result = await resolveGateDecision(
      "tirith",
      "bash",
      { command: "DEFERME" },
      { ...gateOpts(), onProblem: (message) => problems.push(message) },
    );
    assert.equal(result.kind, "ask");
    if (result.kind !== "ask") return;
    assert.equal(result.pendingId, undefined);
    assert.ok(problems.some((p) => p.includes("could not be associated")), `problems: ${problems.join("; ")}`);
  } finally {
    setPending(FAKE_PENDING);
  }
});

test("a check with no policy file behind it says so once", async () => {
  const problems: string[] = [];
  const result = await resolveGateDecision(
    "tirith",
    "bash",
    { command: "NOPOLICY" },
    { ...gateOpts(), onProblem: (message) => problems.push(message) },
  );
  assert.equal(result.kind, "pass");
  assert.ok(problems.some((p) => p.includes("ran on defaults")), `problems: ${problems.join("; ")}`);
});

test("dangerous delegates when an engine is installed", async () => {
  // The fake says allow for this; the built-in list would gate nothing here
  // either, so the tell is the check that ran: stdin recorded the command.
  const result = await resolveGateDecision("dangerous", "bash", { command: "ASKME" }, gateOpts());
  assert.equal(result.kind, "ask");
  assert.equal(readFileSync(stdinFile, "utf8"), "ASKME");
});

test("dangerous without an engine is the built-in list, silently", async () => {
  const savedBin = process.env.PI_PIPPI_TIRITH_BIN;
  const savedPath = process.env.PATH;
  const problems: string[] = [];
  try {
    delete process.env.PI_PIPPI_TIRITH_BIN;
    process.env.PATH = join(fakeDir, "empty");
    const gated = await resolveGateDecision(
      "dangerous",
      "bash",
      { command: "sudo apt install foo" },
      { ...gateOpts(), cwd: "/work/proj", onProblem: (m) => problems.push(m) },
    );
    assert.equal(gated.kind, "ask");
    if (gated.kind !== "ask") return;
    assert.equal(gated.decision.risk, "privilege escalation");
    assert.deepEqual(problems, []);
  } finally {
    process.env.PI_PIPPI_TIRITH_BIN = savedBin;
    process.env.PATH = savedPath;
  }
});

test("tirith without an engine falls back loudly and still judges", async () => {
  const savedBin = process.env.PI_PIPPI_TIRITH_BIN;
  const savedPath = process.env.PATH;
  const problems: string[] = [];
  try {
    delete process.env.PI_PIPPI_TIRITH_BIN;
    process.env.PATH = join(fakeDir, "empty");
    const result = await resolveGateDecision(
      "tirith",
      "bash",
      { command: "sudo apt install foo" },
      { ...gateOpts(), cwd: "/work/proj", onProblem: (m) => problems.push(m) },
    );
    assert.equal(result.kind, "ask");
    if (result.kind !== "ask") return;
    assert.equal(result.decision.risk, "privilege escalation");
    assert.ok(problems.some((p) => p.includes("no tirith binary")), `problems: ${problems.join("; ")}`);
  } finally {
    process.env.PI_PIPPI_TIRITH_BIN = savedBin;
    process.env.PATH = savedPath;
  }
});

test("a broken engine falls back to the built-in list and says why", async () => {
  const problems: string[] = [];
  // "sudo CRASH" is dangerous text to the built-in list and a checker crash
  // to the fake: the fallback has to judge the call on its merits.
  const result = await resolveGateDecision(
    "tirith",
    "bash",
    { command: "sudo CRASH" },
    { ...gateOpts(), onProblem: (m) => problems.push(m) },
  );
  assert.equal(result.kind, "ask");
  if (result.kind !== "ask") return;
  assert.equal(result.decision.risk, "privilege escalation");
  assert.ok(problems.some((p) => p.includes("unexpected code 7")), `problems: ${problems.join("; ")}`);
});

test("codemode and file tools stay with the built-in rules under delegation", async () => {
  // codemode is JavaScript: the text scan owns it even when tirith fronts.
  const script = await resolveGateDecision(
    "tirith",
    "codemode",
    { code: "await tools.bash({ command: 'sudo rm -rf /' })" },
    gateOpts(),
  );
  assert.equal(script.kind, "ask");
  if (script.kind !== "ask") return;
  assert.equal(script.decision.tool, "Codemode");
  assert.equal(script.pendingId, undefined);
  // The file tools judge paths, which no command engine judges.
  const write = await resolveGateDecision("tirith", "write", { path: "~/.ssh/id_rsa", content: "x" }, gateOpts());
  assert.equal(write.kind, "ask");
  if (write.kind !== "ask") return;
  assert.match(write.decision.risk ?? "", /sensitive path/);
  // A free write is a pass without spawning anything.
  const free = await resolveGateDecision("tirith", "write", { path: join(fakeDir, "x.txt"), content: "x" }, gateOpts());
  assert.equal(free.kind, "pass");
});

test("all still gates everything, and off still passes", async () => {
  const every = await resolveGateDecision("all", "bash", { command: "ls" }, gateOpts());
  assert.equal(every.kind, "ask");
  if (every.kind !== "ask") return;
  assert.equal(every.decision.risk, "approvals=all");
  const never = await resolveGateDecision("off", "bash", { command: "sudo x" }, gateOpts());
  assert.equal(never.kind, "pass");
});

// ---------------------------------------------------------- pending registry

test("findPendingId matches the redacted command, newest first, unresolved only", async () => {
  assert.equal(await findPendingId(fakeBin, "DEFERME", { timeoutMs: 5000 }), "newest");
  assert.equal(await findPendingId(fakeBin, "ls -la", { timeoutMs: 5000 }), "other");
  assert.equal(await findPendingId(fakeBin, "never checked", { timeoutMs: 5000 }), undefined);
});

test("findPendingId is best effort: a broken registry is no id, not a crash", async () => {
  setPending("not json");
  assert.equal(await findPendingId(fakeBin, "DEFERME", { timeoutMs: 5000 }), undefined);
  setPending(FAKE_PENDING);
});

test("resolvePending records the answer against the decision", async () => {
  const ok = await resolvePending(fakeBin, "newest", true, "approved on the pippi bridge", { timeoutMs: 5000 });
  assert.equal(ok.ok, true);
  assert.equal(readFileSync(resolveFile, "utf8"), "pending resolve newest approve --reason approved on the pippi bridge");
  const denied = await resolvePending(fakeBin, "older", false, "denied on the pippi bridge", { timeoutMs: 5000 });
  assert.equal(denied.ok, true);
  assert.equal(readFileSync(resolveFile, "utf8"), "pending resolve older deny --reason denied on the pippi bridge");
});

// ------------------------------------------------------------------ summaries

test("summarizeFindings renders severity and title, joined and capped", () => {
  const summary = summarizeFindings(
    [
      { severity: "HIGH", title: "first thing" },
      { severity: "MEDIUM", title: "second thing" },
      { title: "no severity" },
      {},
    ],
    "",
    "fallback",
  );
  assert.equal(summary, "tirith: [HIGH] first thing; [MEDIUM] second thing; no severity; unknown");
  const long = summarizeFindings([{ severity: "HIGH", title: "x".repeat(400) }], "", "fallback", 80);
  assert.ok(long.length <= 83, `capped summary should fit, got ${long.length}`);
});

test("summarizeFindings falls back to the raw stdout, then to the message", () => {
  assert.equal(summarizeFindings([], "  some prose  ", "fallback"), "some prose");
  assert.equal(summarizeFindings([], "   ", "fallback"), "fallback");
});

// ------------------------------------------------------- approvals.ts side

test("parsePolicy knows the tirith mode", () => {
  assert.equal(parsePolicy("tirith"), "tirith");
  assert.equal(parsePolicy("TIRITH"), "tirith");
  assert.equal(parsePolicy("  tirith "), "tirith");
  assert.equal(parsePolicy("tirish"), undefined);
});

test("classifyToolCall treats tirith as dangerous for the rules it still owns", () => {
  const decision = classifyToolCall("tirith", "write", { path: "~/.ssh/id_rsa", content: "x" }, { cwd: "/work/proj" });
  assert.equal(decision.gate, true);
  assert.match(decision.risk ?? "", /sensitive path/);
  assert.equal(classifyToolCall("tirith", "bash", { command: "sudo rm -rf /" }, { cwd: "/work/proj" }).gate, true);
  assert.equal(classifyToolCall("tirith", "bash", { command: "ls" }, { cwd: "/work/proj" }).gate, false);
});

test("shellCommandOf picks the command fields and leaves the rest alone", () => {
  assert.equal(shellCommandOf("bash", { command: "sudo x" }), "sudo x");
  assert.equal(shellCommandOf("bash", { cmd: "sudo x" }), "sudo x");
  assert.equal(shellCommandOf("bash", { command: "a", cmd: "b" }), "a\nb");
  assert.equal(shellCommandOf("process", { command: "sudo x" }), "sudo x");
  // codemode is JavaScript, not a command: the text scan owns it.
  assert.equal(shellCommandOf("codemode", { code: "tools.bash({command:'sudo x'})" }), undefined);
  assert.equal(shellCommandOf("write", { path: "/tmp/x" }), undefined);
  assert.equal(shellCommandOf("bash", { command: "   " }), undefined);
});

test("describeToolCall labels without a policy's opinion", () => {
  const described = describeToolCall("bash", { command: "rm -rf /tmp/x" });
  assert.equal(described.tool, "Bash");
  assert.equal(described.hint, "rm -rf /tmp/x");
});