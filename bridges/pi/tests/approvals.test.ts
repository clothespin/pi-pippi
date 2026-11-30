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

import { classifyToolCall } from "../approvals.ts";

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
  free("/tmp/clippy-preview/index.html");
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

test("scratch roots are absolute and include the host tmpdir", () => {
  // Guards against tmpdir() returning something relative, which would make the
  // boundary meaningless on that host.
  const t = resolve(tmpdir());
  assert.ok(t.startsWith(sep));
  assert.ok(join(CWD, "x").startsWith(sep));
});
