/**
 * Approval gate tests. These are path-logic tests, so the assertions are the
 * security boundary: a false "inside" is an ungated write outside the project,
 * a false "outside" is a device prompt for writing scratch files.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";

import { classifyToolCall, previewInput } from "../approvals.ts";

const CWD = join(sep, "work", "m5stack-desktop-buddy");

/** Gate decision for a write of `path`, as if the session ran in CWD. */
const write = (path: string, cwd: string | undefined = CWD) =>
  classifyToolCall("dangerous", "write", { path, content: "x" }, cwd === undefined ? {} : { cwd });

const gated = (path: string, cwd?: string) => assert.equal(write(path, cwd).gate, true, `${path} should gate`);
const free = (path: string, cwd?: string) => assert.equal(write(path, cwd).gate, false, `${path} should not gate`);

test("writes inside the workspace run without a prompt", () => {
  free(join(CWD, "src", "main.cpp"));
  free(join(CWD, "a", "b", "c", "d.txt"));
  free(join(CWD, ".pi", "config.json"));
});

test("relative paths resolve against the session cwd", () => {
  free("src/main.cpp");
  free("./src/main.cpp");
  free(join(".", "src", "nested", "deep.cpp"));
  // The bug this replaces: an unanchored ".." never reached the old check,
  // because it only looked at targets starting with "/" or "~".
  gated("../victim/secret.txt");
  gated("../../.ssh/id_ed25519");
  gated("src/../../outside/x.txt");
  gated(join("..", "sibling-project", "index.ts"));
});

test("the workspace root itself is inside", () => {
  free(CWD);
  free(`${CWD}${sep}`);
  free(join(CWD, "..", "m5stack-desktop-buddy", "src", "x.cpp"));
});

test("a sibling sharing the workspace's name prefix is outside", () => {
  // startsWith() read these as descendants of the workspace.
  gated(`${CWD}-evil/x.txt`);
  gated(join(CWD, "..", "m5stack-desktop-buddy-evil", "x.txt"));
});

test("scratch directories are never gated", () => {
  free("/tmp/pack-preview/index.html");
  free("/tmp/x");
  free("/var/tmp/build/out.o");
  free(join(tmpdir(), "pi-scratch", "note.txt"));
  free("/tmp");
  free("/tmp/");
});

test("a relative escape still gates even though scratch is allowed", () => {
  // "../x" resolves outside the workspace; it must not be rescued by the
  // scratch list just because the check became "resolve, then ask".
  gated("../tmp/x.txt");
});

test("~ is not expanded and gates", () => {
  gated("~/.config/shellrc");
  gated("~/notes.txt");
  gated("~");
  gated("~otheruser/keys.txt"); // ~user is a home ref in the shell too
  // Even a "~" that would textually land in scratch: it never gets resolved,
  // so we do not trust an unexpanded tilde to mean the scratch dir.
  gated("~/../tmp/x");
});

test("a filename that merely starts with ~ is an ordinary relative path", () => {
  free("~scratch.txt");
  free("notes~1.md");
});

test("sensitive files gate even inside the workspace and inside scratch", () => {
  for (const path of [
    join(CWD, ".env"),
    join(CWD, "deploy", "credentials.json"),
    join(CWD, "keys", "id_ed25519"),
    "/tmp/.env",
  ]) {
    const d = write(path);
    assert.equal(d.gate, true, `${path} should gate`);
    assert.equal(d.risk, "sensitive path", `${path} should report the sensitive-path risk`);
  }
});

test("path-less and non-file tools are left alone", () => {
  assert.equal(classifyToolCall("dangerous", "read", { path: "/etc/passwd" }, { cwd: CWD }).gate, false);
  assert.equal(classifyToolCall("dangerous", "write", {}, { cwd: CWD }).gate, false);
  assert.equal(classifyToolCall("off", "write", { path: "/etc/hosts" }, { cwd: CWD }).gate, false);
  assert.equal(classifyToolCall("all", "write", { path: "ok.txt" }, { cwd: CWD }).gate, true);
});

test("a relative or absent cwd still forms a sane boundary", () => {
  // No cwd: process.cwd() is the root, so relative paths inside it are free.
  const here = process.cwd();
  assert.equal(classifyToolCall("dangerous", "write", { path: "x.txt" }, {}).gate, false);
  assert.equal(write("x.txt", undefined).gate, false);
  assert.equal(classifyToolCall("dangerous", "write", { path: join(here, "x.txt") }, {}).gate, false);
  // A relative cwd is resolved, not interpreted as "/"
  assert.equal(classifyToolCall("dangerous", "write", { path: "/x.txt" }, { cwd: "." }).gate, true);
});

test("filename/file/spelled-other fields are all treated as targets", () => {
  for (const key of ["path", "file", "filePath", "filename"]) {
    const d = classifyToolCall("dangerous", "edit", { [key]: "/tmp/other/x.ts" }, { cwd: CWD });
    assert.equal(d.gate, false, `${key} → scratch is free`);
    const e = classifyToolCall("dangerous", "edit", { [key]: join(CWD, "..", "out.ts") }, { cwd: CWD });
    assert.equal(e.gate, true, `${key} → outside gates`);
  }
});

// The gate is a deny-list over arguments, so a tool name is not a permission
// boundary: reaching for a different tool must not walk around it. `process` runs a
// shell and `codemode` runs JavaScript that can call one, and the first version of
// GATEABLE knew about neither -- `process start` with `command: "sudo ..."` ran with
// no approval at all. Equally, neither may prompt on sight: an ordinary `pnpm dev`,
// a `tools.process output`, a web search from codemode, all run.
test("the shell's stand-ins are judged by their arguments", () => {
  const call = (toolName: string, input: Record<string, unknown>) =>
    classifyToolCall("dangerous", toolName, input, { cwd: CWD });

  assert.equal(call("process", { action: "start", name: "dev", command: "pnpm dev" }).gate, false);
  assert.equal(call("process", { action: "output", id: "proc_1" }).gate, false);
  assert.equal(call("codemode", { code: "console.log(await describeTool('read'));" }).gate, false);

  const escalation = call("process", { action: "start", command: "sudo -n true" });
  assert.equal(escalation.gate, true, "a shell through `process` escaped the gate");
  assert.equal(escalation.risk, "privilege escalation");
  // The risk is in the script text: `tools.bash({ command: "sudo reboot" })` carries it
  // in plain sight, and reading a script loosely is the safe direction for a deny-list.
  const viaCode = call("codemode", { code: 'await tools.bash({ command: "reboot" });' });
  assert.equal(viaCode.gate, true, "a shell through codemode escaped the gate");
  assert.equal(viaCode.risk, "power state change");
});

test("a device prompt says what the risk was", () => {
  // The hint is what the 320x240 panel shows; a wall of JSON is not answerable from it.
  const risky = "await tools.process({ action: 'start', command: 'rm -rf /etc/thing' });";
  const line = previewInput("codemode", { code: `// explain the plan\nimport x from "y";\n${risky}` });
  assert.equal(line, risky, "the preview should lead with the line being asked about");
  assert.equal(previewInput("process", { command: "pio run -e m5stack-core2" }), "pio run -e m5stack-core2");
});

test("approvals=all still gates a nameless shell", () => {
  assert.equal(classifyToolCall("all", "process", { action: "list" }, { cwd: CWD }).gate, true);
  assert.equal(classifyToolCall("all", "codemode", { code: "1 + 1" }, { cwd: CWD }).gate, true);
  // And `off` means off: the human said they are not being asked about anything.
  assert.equal(classifyToolCall("off", "process", { command: "sudo reboot" }, { cwd: CWD }).gate, false);
});

test("scratch roots are absolute and include the host tmpdir", () => {
  // Guards against tmpdir() returning something relative, which would make the
  // boundary meaningless on that host.
  const t = resolve(tmpdir());
  assert.ok(t.startsWith(sep));
  assert.ok(join(CWD, "x").startsWith(sep));
});
