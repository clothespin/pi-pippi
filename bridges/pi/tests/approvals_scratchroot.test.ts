/**
 * The location half of the scratch rule, with no filesystem in it.
 *
 * Why this is not covered by the delete tests next door: on Linux every scratch
 * root is root-owned, so `rm -rf /tmp` is rejected by the ownership check and the
 * "a child, never the root" rule never gets exercised. On macOS $TMPDIR is
 * /var/folders/.../T and belongs to the user, where that rule alone stands
 * between `rm -rf $(tmpdir())` and a silent wipe of the whole temp tree. So the
 * rule is asserted where a machine's /tmp permissions cannot mask it.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";

import { isScratchLocation } from "../approvals.ts";

const CWD = join(sep, "work", "pippi-approvals");
const at = (p: string) => isScratchLocation(p, CWD);

test("scratch children are scratch", () => {
  assert.equal(at("/tmp/build"), true);
  assert.equal(at("/tmp/a/b/c/d.txt"), true);
  assert.equal(at("/var/tmp/build/out.o"), true);
  assert.equal(at(join(tmpdir(), "note.txt")), true);
  assert.equal(at("/tmp/"), false); // a trailing slash does not make the root a child
  assert.equal(at("relative-under-nothing"), false); // resolves into the workspace
});

test("a scratch root is not a scratch child", () => {
  assert.equal(at("/tmp"), false);
  assert.equal(at("/tmp/."), false);
  assert.equal(at("/var/tmp"), false);
  assert.equal(at(tmpdir()), false);
  // Deleting the root of one scratch tree from inside another still names a root.
  assert.equal(at(join(tmpdir(), "..", "..", "..")), false);
});

test("look-alikes are not scratch", () => {
  assert.equal(at("/tmpevil"), false);
  assert.equal(at("/var/tmp_evil/x"), false);
  assert.equal(at("/tmp/../etc"), false);
  assert.equal(at("/tmp/../../etc"), false);
  assert.equal(at("/"), false);
  assert.equal(at(CWD), false);
});

test("anything we would have to expand or resolve against a home directory is not scratch", () => {
  assert.equal(at("$TMPDIR/x"), false);
  assert.equal(at("${TMPDIR}/x"), false);
  assert.equal(at("/tmp/plant*"), false);
  assert.equal(at("/tmp/x[0-9]"), false);
  assert.equal(at("/tmp/{a,b}"), false);
  assert.equal(at("`echo tmp`"), false);
  assert.equal(at("~"), false);
  assert.equal(at("~/tmp/x"), false);
  assert.equal(at(""), false);
});
