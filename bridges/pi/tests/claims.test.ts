/**
 * The claim board itself: who may reach for the buddy, and on what evidence.
 *
 * bridges/pi/tests/test_claim_board.py is the thorough version of these, written
 * against the worker's copy of the protocol; this file keeps the TypeScript copy
 * honest about the handful of rules the bridge actually leans on -- newest touch
 * wins, never-typed-at is last in line, a dead pid is debris, ties go to the higher
 * pid, and a board that cannot be read must not stop a session working.
 *
 * The pids are invented, so liveness is injected: whether pid 4242 happens to exist
 * is a fact about the machine running the tests and should never decide one.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { alive, ClaimBoard, defaultBoardDir, type Verdict } from "../claims.ts";

const A = 111;
const B = 222;
const ZOMBIE = 424_242;

class Fixture {
  dir: string;
  logs: string[] = [];
  living = new Set<number>([A, B]);
  a: ClaimBoard;
  b: ClaimBoard;

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "board-"));
    this.a = this.make(A);
    this.b = this.make(B);
  }

  make(pid: number, extra: { rivalTtlMs?: number } = {}): ClaimBoard {
    const board = new ClaimBoard({
      dir: this.dir,
      pid,
      ...extra,
      isAlive: (candidate) => this.living.has(candidate),
    });
    board.onLog = (_level, message) => this.logs.push(message);
    return board;
  }

  /** A stamp from `ms` ago, because ordering is the protocol and a test may not wait. */
  ago(board: ClaimBoard, ms: number): void {
    const at = (Date.now() - ms) / 1000;
    utimesSync(board.pathFor(), at, at);
  }

  tie(...boards: ClaimBoard[]): void {
    const at = Date.now() / 1000;
    for (const board of boards) {
      board.touch();
      utimesSync(board.pathFor(), at, at);
    }
  }

  beat(verdict: Verdict): { beatenBy: number } {
    assert.equal(verdict.allowed, false, "expected a refusal");
    return verdict as { allowed: false; beatenBy: number; ageMs: number };
  }
}

test("the newest touch is the one that claims", async () => {
  const f = new Fixture();
  f.a.touch();
  f.b.touch();
  f.ago(f.a, 10_000);
  assert.equal(f.b.check().allowed, true);
  assert.equal(f.beat(f.a.check()).beatenBy, B);
  // And standing down is not a lap around a loop: the same evidence gives the same
  // answer every time it is asked, which is what lets both sessions agree that one
  // of them is done reaching for the radio.
  assert.equal(f.beat(f.a.check()).beatenBy, B);
  rmSync(f.dir, { recursive: true, force: true });
});

test("a session the human never typed into is last in line, not first", async () => {
  // This is the rule that keeps a second pi window from taking the pet off the first
  // the moment it opens, and it is why `start()` may not stamp: an untyped-at window
  // holds no claim, which is exactly right.
  const f = new Fixture();
  f.a.touch();
  assert.equal(f.beat(f.b.check()).beatenBy, A);
  f.b.touch();
  assert.equal(f.b.check().allowed, true, "one keystroke is the whole remedy");
  rmSync(f.dir, { recursive: true, force: true });
});

test("a stamp from a dead session is debris", async () => {
  // Without this, a window that was killed instead of quit -- or one that crashed
  // mid-claim -- holds the buddy from every other window forever, since nothing is
  // coming to clean a tmpfs and mtime only moves forward.
  const f = new Fixture();
  f.b.touch();
  f.living = new Set([A]); // B is gone; its file is still there
  assert.equal(f.a.check().allowed, true);
  rmSync(f.dir, { recursive: true, force: true });
});

test("a rival that has not been typed at for a long time stops counting", async () => {
  // Liveness is the test, and this is the belt to it: a pid can be recycled by an
  // unrelated process, and a board can be mounted somewhere that outlives a reboot.
  const f = new Fixture();
  f.b.touch();
  f.ago(f.b, 400_000); // older than the five-minute_ttl
  assert.equal(f.a.check().allowed, true);
  rmSync(f.dir, { recursive: true, force: true });
});

test("an exact tie goes to the higher pid", async () => {
  // Two `open()` calls in the same clock tick. A person cannot do this -- they type in
  // one window at a time -- so the requirement is that the two sessions reach one
  // answer rather than the right answer, and the next keystroke reorders the board.
  const f = new Fixture();
  f.tie(f.a, f.b);
  assert.equal(f.b.check().allowed, true, "B leads the tie");
  assert.equal(f.beat(f.a.check()).beatenBy, B);
  rmSync(f.dir, { recursive: true, force: true });
});

test("junk in the directory is not a claim", async () => {
  // The board shares its tmpfs with everything else a session leaves there, and a
  // directory named 12345 is not a session either: reading the protocol off filenames
  // means deciding what is not a filename in it.
  const f = new Fixture();
  f.a.touch();
  writeFileSync(join(f.dir, "state.json"), "{}");
  writeFileSync(join(f.dir, "not-a-pid"), "");
  mkdirSync(join(f.dir, "12345")); // a directory is not a session, whatever it is named
  assert.equal(f.a.check().allowed, true);
  // B is still trailed by A -- and beaten by A specifically, not by a scratch file or
  // a directory whose name happens to parse, which is the failure this guards.
  assert.equal(f.beat(f.b.check()).beatenBy, A);
  assert.equal(f.b.leader(), A);
  rmSync(f.dir, { recursive: true, force: true });
});

test("a board that cannot be used says so once and lets the session work", () => {
  // A directory that cannot hold a stamp. The failure must not read as "somebody else
  // is ahead of me" -- that would take the buddy away from every window on the machine
  // because of a permissions problem on a temporary directory -- so a broken board is
  // a warning and then business as usual, and the warning is not repeated per
  // keystroke.
  const logs: string[] = [];
  const board = new ClaimBoard({
    dir: join("/proc", String(process.pid), "no-stamps-here"),
    pid: A,
  });
  board.onLog = (_level, message) => logs.push(message);
  board.touch();
  assert.equal(board.check().allowed, true, "a broken board is not a rival");
  assert.ok(logs.length >= 1, "it has to say the board is unusable");
  board.touch();
  board.check();
  assert.equal(logs.length, 1, `said once, not on every keystroke: ${JSON.stringify(logs)}`);
});

test("the leader is who a third party says it is", async () => {
  // The bridge is not a session and does not vote; it reads the board to know which
  // window to tell to stop and which to tell to go when a reclaim loop has to break.
  const f = new Fixture();
  const watcher = f.make(ZOMBIE);
  f.a.touch();
  f.ago(f.a, 20_000);
  f.b.touch();
  assert.equal(watcher.leader(), B);
  f.living = new Set([A]); // B dies: the living leader is who is left
  assert.equal(watcher.leader(), A);
  rmSync(f.dir, { recursive: true, force: true });
});

test("the shell one-liner is the same check", async () => {
  // `command()` is documentation you can run while a live session is making a
  // decision, so it has to agree with the code that is making it.
  const f = new Fixture();
  f.a.touch();
  f.ago(f.a, 10_000);
  f.b.touch();
  const command = f.b.command();
  assert.ok(command.includes(f.dir), "the command names the board it reads");
  // `$$` is the shell's own pid, which is what a session running the check inline
  // would expand to; substituting it is the only difference between that and here.
  const asks = (pid: number) => spawnSync("/bin/bash", ["-c", command.replace("$$", String(pid))]).status;
  assert.equal(asks(B), 0, "the leader passes its own command");
  assert.equal(asks(A), 1, "and the trailed session fails it");
  rmSync(f.dir, { recursive: true, force: true });
});

test("defaultBoardDir follows the state directory it was given", async () => {
  // A deployment that relocates PI_BUDDY_STATE_DIR has to move the board with it, or
  // the two windows it is trying to arbitrate stop sharing one.
  const state = process.env.PI_BUDDY_STATE_DIR;
  const claims = process.env.PI_BUDDY_CLAIM_DIR;
  try {
    // The suite runs with its own board (tests/sandbox_board.mjs), and that override
    // is the first thing defaultBoardDir() consults -- so it has to come off before
    // the fallback is worth asserting, or this test passes by reading the sandbox.
    delete process.env.PI_BUDDY_CLAIM_DIR;
    process.env.PI_BUDDY_STATE_DIR = "/tmp/state-here";
    assert.equal(defaultBoardDir(), "/tmp/state-here");
    process.env.PI_BUDDY_CLAIM_DIR = "/tmp/claims-here";
    assert.equal(defaultBoardDir(), "/tmp/claims-here");
  } finally {
    if (state === undefined) delete process.env.PI_BUDDY_STATE_DIR;
    else process.env.PI_BUDDY_STATE_DIR = state;
    if (claims === undefined) delete process.env.PI_BUDDY_CLAIM_DIR;
    else process.env.PI_BUDDY_CLAIM_DIR = claims;
  }
  assert.equal(typeof alive(process.pid), "boolean");
  assert.equal(alive(process.pid), true);
  assert.equal(alive(ZOMBIE), false);
});
