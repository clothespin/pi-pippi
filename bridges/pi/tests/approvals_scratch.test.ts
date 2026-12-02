/**
 * Scratch-space deletes and patch bodies. The delete tests touch the real
 * filesystem under /tmp, because the rules are about ownership and symlinks --
 * properties a fabricated path cannot have. The workspace side is pure path
 * arithmetic and deliberately lives outside scratch: if the fake workspace were
 * under /tmp it would be exempt from its own boundary test.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, before, test } from "node:test";

import { classifyToolCall, previewInput, splitSegments } from "../approvals.ts";

/** Never created on disk; only compared against. Not under any scratch root. */
const CWD = join(sep, "work", "pippi-approvals");

let mine = ""; // a scratch directory we own
let mineDeep = ""; // ...several levels inside it
let foreign: string | undefined; // an entry in /tmp owned by someone else

const ME = process.getuid?.() ?? -1;

const ownerOf = (path: string): number => {
  try {
    return lstatSync(path).uid;
  } catch {
    return -1;
  }
};

before(() => {
  mine = mkdtempSync(join(tmpdir(), "pippi-scratch-"));
  mineDeep = join(mine, "nested", "build");
  mkdirSync(mineDeep, { recursive: true });
  // /tmp is world-writable, so what is in there is not necessarily ours; find a
  // real foreign entry rather than pretend the case is rare. Empty on a machine
  // where /tmp holds nothing but ours, and that assertion skips itself.
  foreign = readdirSync("/tmp")
    .filter((name) => name !== mine.split(sep).pop())
    .find((name) => {
      const owner = ownerOf(join("/tmp", name));
      return owner !== -1 && owner !== ME;
    });
});

after(() => {
  rmSync(mine, { recursive: true, force: true });
});

const bash = (command: string) => classifyToolCall("dangerous", "bash", { command }, { cwd: CWD });
const rmFree = (command: string) => assert.equal(bash(command).gate, false, `${command} should not gate`);
const rmGated = (command: string, risk?: string) => {
  const d = bash(command);
  assert.equal(d.gate, true, `${command} should gate`);
  if (risk) assert.equal(d.risk, risk, `${command} risk`);
};

test("recursive delete of a scratch child we own is not gated", () => {
  rmFree(`rm -rf ${mineDeep}`);
  rmFree(`rm -r ${mineDeep}`);
  rmFree(`rm -fr ${mine}`);
  rmFree(`rm -f ${join(mineDeep, "one.txt")}`); // -f matches the pattern too; same terms
  rmFree(`rm --recursive --force ${mineDeep}`);
  rmFree(`rm -rf -- ${mineDeep}`);
  rmFree(`rm -rf "${mineDeep}"`);
  rmFree(`FOO=bar rm -rf ${mineDeep}`);
});

test("a path-named dangerous pattern still outranks the scratch exemption", () => {
  // `/bin/rm` is a scratch delete that mentions /bin, and the "system path
  // write" pattern matches a bare mention of /bin|/usr|/etc anywhere in the
  // command -- including `ls /usr/bin`. That over-breadth predates the scratch
  // exemption and is recorded here rather than fixed silently: the exemption
  // un-gates one pattern, and the others answer for themselves.
  const d = bash(`/bin/rm -rf ${mineDeep}`);
  assert.equal(d.gate, true);
  assert.equal(d.risk, "system path write");
  assert.equal(bash("ls /usr/bin").risk, "system path write");
});

test("the scratch root itself is never exempt, only a child of it", () => {
  rmGated("rm -rf /tmp");
  rmGated("rm -rf /var/tmp");
  rmGated(`rm -rf ${tmpdir()}`);
  rmGated("rm -rf /tmp/.");
  rmGated("rm -rf /tmpevil"); // the prefix trap again
  rmGated("rm -rf /tmp/../etc");
  rmGated(`rm -rf ${mine}/../..`);
});

test("anything outside scratch still gates", () => {
  rmGated("rm -rf /etc");
  rmGated("rm -rf ./build");
  rmGated(`rm -rf ${CWD}`);
  rmGated(`rm -rf ${CWD}/src`);
  rmGated("rm -rf ~/scratch");
  rmGated("rm -rf .");
  rmGated("rm -rf *");
});

test("one bad operand poisons the whole command", () => {
  rmGated(`rm -rf ${mineDeep} /etc`);
  rmGated(`rm -rf /usr ${mineDeep}`);
  rmGated(`rm -rf ${mineDeep} && rm -rf /etc/passwd`);
});

test("harmless neighbours of the delete do not gate it", () => {
  rmFree(`rm -rf ${mineDeep} && echo done`);
  rmFree(`echo hi && rm -rf ${mineDeep}`);
  rmFree(`rm ${mineDeep}/nothing; rm -rf ${mineDeep}`);
  rmFree(`rm -rf ${mine}/a && rm -rf ${mine}/b`);
});

test("expansion we would have to evaluate like a shell stays gated", () => {
  rmGated('rm -rf "$SCRATCH"');
  rmGated("rm -rf ${SCRATCH}/build");
  rmGated("rm -rf /tmp/plant*");
  rmGated("rm -rf /tmp/x[0-9]");
  rmGated("rm -rf $HOME/x");
  rmGated("rm -rf ~+/x");
});

/*
 * Splitting the command into segments is where a quote-blind reader is not merely
 * imprecise but wrong. `rm -rf "/tmp/x|/.."` looks like two segments to a regex
 * split on `|`, whose first operand `/tmp/x` is a scratch child and therefore
 * exempt -- while the shell deletes one argument, `/tmp/x|/..`, which is `/tmp`
 * itself. The exemption for the thing the rule refuses to exempt would be handed
 * out by the parser. So segments are read with quote state, and the only case we
 * cannot read at all -- an unterminated quote -- keeps its prompt.
 */
test("a quoted operator is one argument, not a segment boundary", () => {
  // The case above, made concrete: `/..` is inside the quotes, so the operand is
  // the parent of scratch and nothing here is exempt.
  rmGated('rm -rf "/tmp/x|/.."');
  rmGated('rm -rf "/tmp/a" "/.."');
  rmGated('rm -rf "/tmp/x;/y" "/.."');
  // Operators that are quoted belong to a filename, so this is one delete of a
  // scratch child and not several commands. (Deliberately no `/etc` in the text:
  // a path-named dangerous pattern matches a bare mention of it anywhere, which
  // is a separate pre-existing over-match and would hide what is under test.)
  for (const weird of ["a;b", "a|b", "a&&b"]) {
    mkdirSync(join(mine, weird), { recursive: true });
    rmFree(`rm -rf "${join(mine, weird)}"`);
  }
  // A quote that never closes means we never saw a trustworthy argv. Gate it even
  // though the delete we did parse is fine.
  rmGated(`rm -rf ${mine} "`);
});

/*
 * The symptom above lived in the splitter, not the rules, so the splitter is
 * asserted directly. The property that matters is that it only finds boundaries:
 * consuming a closing quote leaves the next reader with an unbalanced string, and
 * `rm -rf "/tmp/a" "/.."` collapses to a single operand -- a scratch child, and
 * exempt -- with the traversal swallowed rather than poisoning the verdict.
 */
test("splitting finds boundaries and changes nothing else", () => {
  assert.deepEqual(splitSegments(`rm -rf "/tmp/a" "/.."`), [`rm -rf "/tmp/a" "/.."`]);
  assert.deepEqual(splitSegments(`rm -rf "/tmp/a;b" "/.."`), [`rm -rf "/tmp/a;b" "/.."`]);
  assert.deepEqual(splitSegments(`echo "a b"`), [`echo "a b"`]);
  assert.deepEqual(splitSegments(`echo 'a b'`), [`echo 'a b'`]);
  assert.deepEqual(splitSegments(`rm -rf /tmp/a && rm -rf /etc`), [`rm -rf /tmp/a `, ` rm -rf /etc`]);
  assert.deepEqual(splitSegments(`rm -rf /tmp/a; rm -rf /etc`), [`rm -rf /tmp/a`, ` rm -rf /etc`]);
  // A quoted operator in one word must not end the command there.
  assert.deepEqual(splitSegments(`rm -rf "a|b" /tmp/c`), [`rm -rf "a|b" /tmp/c`]);
  // Unbalanced: no answer, which the caller reads as "keep the prompt".
  assert.equal(splitSegments(`rm -rf "/tmp/a`), undefined);
  assert.equal(splitSegments(`rm -rf '/tmp/a`), undefined);
  // An escaped operator is literal, not a boundary.
  // A backslash needs to survive the JS literal to be a shell escape at all.
  assert.deepEqual(splitSegments("rm -rf a\\;b"), ["rm -rf a\\;b"]);
});

test("quotes do not confuse the operators that are really there", () => {
  // `|` outside quotes: the second half is a command, not an operand, so the only
  // delete is the scratch child. `/..` as a command does not run.
  rmFree(`rm -rf ${mineDeep} | tee /dev/null`);
  // A quoted operator in an unrelated segment must not launder this one.
  rmGated(`echo "a|b" && rm -rf /etc`);
  // Half of the command is exempt, half is not; the half that is not decides.
  rmGated(`rm -rf "${mine}" && rm -rf /etc`);
});

test("a symlink out of scratch is not scratch", () => {
  const link = join(mine, "escape");
  symlinkSync(CWD, link);
  rmGated(`rm -rf ${link}`);
  rmGated(`rm -rf ${link}/`); // trailing slash is what makes rm follow it
  rmSync(link, { force: true });

  const dangling = join(mine, "dangling");
  symlinkSync(join(mine, "never-existed"), dangling);
  rmGated(`rm -rf ${dangling}`);
  rmSync(dangling, { force: true });
});

test("a scratch directory we do not own is not exempt", (t) => {
  if (!foreign) {
    t.skip("nothing foreign-owned in /tmp on this machine");
    return;
  }
  rmGated(`rm -rf /tmp/${foreign}`);
});

test("a path that does not exist cannot be destroyed", () => {
  rmFree(`rm -rf ${join(mine, "never-existed")}`);
});

test("a wrapper that changes who runs rm defeats the exemption", () => {
  // sudo is its own pattern, matched after the delete one, so the label is the
  // delete's; what matters is that `sudo` in front is not a scratch delete.
  rmGated(`sudo rm -rf ${mineDeep}`, "recursive delete");
  rmGated(`echo ${mineDeep} | xargs rm -rf`);
  rmGated(`command rm -rf ${mineDeep}`);
});

test("exemptions are per pattern, not per command", () => {
  // The delete half is genuinely scratch, so it stops being the reason; sudo is
  // then the pattern left standing, and the call still gates.
  rmGated(`rm -rf ${mineDeep} && sudo -l`, "privilege escalation");
  // Piping the output of a scratch delete is still a scratch delete.
  rmFree(`rm -rf ${mineDeep} | tee log`);
});

test("other dangerous patterns are untouched by the exemption", () => {
  rmGated("mkfs.ext4 /dev/sda1", "format filesystem");
  rmGated("git push --force origin main", "force push");
});

// ---------------------------------------------------------------- patch bodies

const patch = (body: string, tool = "apply_patch") =>
  classifyToolCall("dangerous", tool, { patch: body }, { cwd: CWD });

test("a patch touching inside the workspace runs", () => {
  assert.equal(patch("*** Begin Patch\n*** Update File: src/main.cpp\n@@\n+x\n*** End Patch").gate, false);
  assert.equal(patch("*** Begin Patch\n*** Add File: bridges/pi/new.ts\n*** End Patch").gate, false);
  assert.equal(patch(`*** Begin Patch\n*** Update File: /tmp/scratch-note.md\n*** End Patch`).gate, false);
});

test("a patch reaching outside the workspace gates", () => {
  for (const body of [
    "*** Update File: ../other-repo/x.ts",
    "*** Add File: ../../outside/x.ts",
    "*** Delete File: /etc/hosts",
    "*** Update File: /work/other-project/x.ts",
  ]) {
    const d = patch(`*** Begin Patch\n${body}\n*** End Patch`);
    assert.equal(d.gate, true, `${body} should gate`);
    assert.equal(d.risk, "outside workspace", `${body} risk`);
  }
});

test("unified diffs are read too", () => {
  const inside = "diff --git a/src/main.cpp b/src/main.cpp\n--- a/src/main.cpp\n+++ b/src/main.cpp\n@@ -1 +1 @@\n-a\n+b\n";
  assert.equal(patch(inside).gate, false);
  for (const body of [
    "--- a/../outside/x.ts\n+++ b/../outside/x.ts\n@@ -1 +1 @@\n",
    "--- /etc/passwd\n+++ /etc/passwd\n@@ -1 +1 @@\n",
    "diff --git a/../../outside/x.ts b/../../outside/x.ts\n",
    "--- a/src/x.ts\t2024-01-01\n+++ b/../outside/x.ts\t2024-01-02\n@@ -1 +1 @@\n",
  ]) {
    const d = patch(body);
    assert.equal(d.gate, true, `${body.split("\n")[0]} should gate`);
    assert.equal(d.risk, "outside workspace");
  }
});

test("/dev/null on the delete side of a diff is not a target", () => {
  assert.equal(patch("--- a/src/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n").gate, false);
});

test("a patch may not write where write could not: same rules, same answers", () => {
  const paths = ["../escape.ts", ".env", "deploy/credentials.json", "~/.ssh/config", "/tmp/x.ts", "src/ok.ts"];
  for (const p of paths) {
    const viaWrite = classifyToolCall("dangerous", "write", { path: p, content: "x" }, { cwd: CWD });
    const viaPatch = patch(`*** Begin Patch\n*** Update File: ${p}\n*** End Patch`);
    assert.equal(viaPatch.gate, viaWrite.gate, `${p}: patch and write must agree`);
    assert.equal(viaPatch.risk, viaWrite.risk, `${p}: and for the same reason`);
  }
});

test("sensitive files gate through a patch", () => {
  for (const body of ["*** Delete File: .env", "*** Update File: keys/id_ed25519"]) {
    const d = patch(`*** Begin Patch\n${body}\n*** End Patch`);
    assert.equal(d.gate, true, `${body} should gate`);
    assert.equal(d.risk, "sensitive path");
  }
});

test("a patch body is not sniffed out of a file being written", () => {
  // Writing a .patch file whose text names an outside path must not gate: the
  // call targets the .patch file, it does not apply it.
  const content = "--- a/../../etc/passwd\n+++ b/../../etc/passwd\n@@ -1 +1 @@\n-x\n";
  const d = classifyToolCall("dangerous", "write", { path: "fixups/hosts.patch", content }, { cwd: CWD });
  assert.equal(d.gate, false);
});

test("an unparseable patch body is left alone, as an unknown tool is", () => {
  assert.equal(patch("please apply my changes, thanks").gate, false);
  assert.equal(classifyToolCall("dangerous", "apply_patch", {}, { cwd: CWD }).gate, false);
});

test("approvals=all still gates patches and scratch deletes", () => {
  const inPatch = classifyToolCall("all", "apply_patch", { patch: "*** Update File: x.ts" }, { cwd: CWD });
  assert.equal(inPatch.gate, true);
  assert.equal(inPatch.risk, "approvals=all");
  assert.equal(classifyToolCall("all", "bash", { command: `rm -rf ${mineDeep}` }, { cwd: CWD }).gate, true);
  assert.equal(classifyToolCall("off", "bash", { command: "rm -rf /etc" }, { cwd: CWD }).gate, false);
});

test("a patch prompt names the files instead of 80 bytes of JSON", () => {
  const body = "*** Begin Patch\n*** Update File: src/a.ts\n*** Update File: src/b.ts\n*** Update File: src/c.ts\n*** End Patch";
  assert.equal(previewInput("apply_patch", { patch: body }), "src/a.ts, src/b.ts +1 more");
  assert.equal(previewInput("apply_patch", { patch: "*** Update File: src/a.ts" }), "src/a.ts");
});
