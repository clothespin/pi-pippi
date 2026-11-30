/**
 * The claim board: who is allowed to connect to the buddy, decided by mtime.
 *
 * Two pi windows on one machine can each decide the buddy is theirs, and neither
 * can see it in the radio. BlueZ hands the ACL to whoever asks and leaves the
 * incumbent's connection alone, so a displaced session keeps a green status light,
 * keeps pushing snapshots at a device it is not attached to, and queues approval
 * prompts nobody there will ever answer. The bridge needs to know that for two
 * reasons: an approval that will never be seen should be asked in the terminal
 * instead, and a window that is not the leader has no business reconnecting to the
 * buddy behind anyone's back.
 *
 * The protocol is a directory of files named by pid, with three rules:
 *
 *   touch $BOARD/$PPID      on human input, unconditionally
 *   before claiming         am I the newest stamp in there?
 *   if not                  stand down, and wait to be typed at
 *
 * The directory is the state, so a session keeps none: there is no token to hand
 * back, no lease to expire, nothing to clean up after a crash. A dead process
 * cannot touch its file again, so it ages out of contention by itself -- mtime
 * moves one way only, and moving it takes being alive and being typed at. Put the
 * board on a tmpfs and stale stamps are free to accumulate, because a zombie's
 * stamp can never outrank a live session's.
 *
 * Which is why the check reads `mtime` and not birth time: birth time never moves,
 * so a session stamping its file again -- which is the protocol, and the only way a
 * window takes the buddy back -- would be invisible to it, and whoever typed first
 * would win forever. Not because birth time is unavailable: on this machine's tmpfs
 * `stat -c %W` reports a real creation time, so "it reads 0 on tmpfs" is true of
 * some systems and load-bearing on none of them.
 *
 * One implementation, and the worker used to be the second voice that needed it:
 * the radio now lives in this process too, so `command()` is the same check as a
 * shell one-liner for anyone watching from outside -- which is the only way to
 * audit a decision made by four pi windows at once.
 */

import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * How far apart two stamps have to be to count as different claims.
 *
 * Zero, which took some being talked into. A one-second tolerance feels safer than
 * a clock that resolves to nanoseconds, and it is -- in the wrong direction. With a
 * tolerance, two windows typed into a second apart are tied, and a tie means
 * neither may claim, so the human's most recent keystroke loses to the older one
 * and the pet sits unclaimed until someone presses Enter a second time. Strict
 * comparison gets that case right, which is the case a human actually creates.
 *
 * What is left is a genuine tie: two `open(O_CREAT|O_TRUNC)` calls close enough to
 * land on the same tick of the clock, which is repeatable from a shell (`touch a &
 * touch b` lands on the same nanosecond here) and not repeatable by a person, who
 * types in one window at a time. Ties go to the higher pid -- arbitrary, because it
 * can afford to be. It needs no negotiation, both sessions read the same answer off
 * the same directory listing, and the next keystroke anywhere reorders the board and
 * corrects whatever it decided.
 */
const TIE_MS = 0;

/**
 * How old a rival's stamp can be and still count as a claim on the buddy.
 *
 * Liveness is the real test -- a process that no longer exists cannot take the pet,
 * and one crash would otherwise freeze every other window out permanently, since
 * nothing is coming to clean a tmpfs and mtime moves one way only. This is the
 * belt to that pair of suspenders: a stamp older than this is not evidence of a
 * claim even if its pid happens to exist, which covers a pid recycled by an
 * unrelated process and a board mounted somewhere that survives reboots.
 */
const RIVAL_TTL_MS = 300_000;

export interface BoardConfig {
  /** Where the stamps live. A tmpfs by default, so nothing needs cleanup. */
  dir: string;
  /** The process a stamp is named for -- the one a human types into. */
  pid: number;
  /** Rival stamps older than this are debris. */
  rivalTtlMs: number;
  /** A rival this close behind, or ahead, beats us. Zero unless testing. */
  tieMs: number;
  /** How to tell a live session from a stale stamp. Injectable for tests, which
   * invent pids and cannot arrange for them to exist. */
  isAlive: (pid: number) => boolean;
  /**
   * How long a mask means anything: the approval timeout, which every party on this
   * machine is configured with and which is therefore the length of the question the
   * mask is standing in for. See MASK_NAME for the subtraction.
   */
  maskTtlMs: number;
  /** How long a dial in progress means anything: see CLAIM_TTL_MS. */
  claimTtlMs: number;
}

export function defaultBoardDir(): string {
  // Its own override first, then the directory the bridges already share so a
  // deployment that relocates the buddy's state moves the board with it.
  return (
    process.env.PI_BUDDY_CLAIM_DIR ??
    process.env.PI_BUDDY_STATE_DIR ??
    join(tmpdir(), "pi-buddy-claims")
  );
}

/** Is `pid` a process that could still act? */
export function alive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists and belongs to someone else, which is still alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Who is not allowed to take the link, and why. */
export type Verdict =
  | { allowed: true }
  | { allowed: false; reason: "masked" | "stale"; beatenBy: number; ageMs: number };

/**
 * The mask: one file, not named by pid, held by whichever session has an approval
 * prompt on the screen.
 *
 * An approval is the one claim that cannot wait and the one thing that must not be
 * interrupted: a tool call is parked, the question is drawn on the pet, and a second
 * session taking the link does not merely move the pet -- it moves the question, and
 * the first session finds out its prompt is gone with a tool call that has been
 * waiting a minute for an answer nobody was offered. So while one is open, claims are
 * masked, which is what two windows asking at once needs in order to be one question
 * at a time rather than two fights.
 *
 * Like the stamps it is a fact about a directory and not a lock anyone holds, and it is
 * read the same way every party reads it: the mtime is when the question started, the
 * approval timeout is a constant both processes are configured with, and
 *
 *     [ $(($(date +%s) - $(stat -c %Y "$LOCKDIR/APPROVAL"))) -gt $TIMEOUT ]
 *
 * says whether the question is still a question. That is the whole protocol, which is
 * why there is nothing to hand back, nothing to time out on this session's clock, and
 * nothing a crashed session can leave behind: a mask whose owner died stops being a
 * mask by subtraction, and the buddy comes back around by itself.
 *
 * It is also why the mask is written once and never refreshed. Refreshing it moves the
 * start time, and a start time that moves is a deadline that never arrives -- an
 * approval would outlive its own timeout and keep every other window off the buddy for
 * as long as it kept breathing.
 */
const MASK_NAME = "APPROVAL";

/**
 * How long a dial in progress is believed.
 *
 * A connect that is merely slow is not a claim that has been abandoned, so this has to
 * clear the worst case rather than the usual one: about 6s measured here for a whole
 * release-and-dial, against a 25s timeout on the D-Bus call itself. Being fooled the
 * other way -- sitting out a few seconds while nobody is dialing -- is merely
 * annoying, and it is self-correcting: the marker is unlinked when the dial ends, so
 * the TTL is only ever paid by a process that died in the middle of one.
 */
const CLAIM_TTL_MS = 25_000;

/** One file, whoever is dialing: see touchClaim. */
const CLAIM_NAME = "CLAIM";

/** One session's stamp: who, and when they were last asked for the buddy. */
interface Stamp {
  pid: number;
  at: number;
}

/**
 * Is `own` ahead of `rival`? Ties go to the higher pid, which both sessions compute
 * the same way off the same directory listing: the requirement is that a tie has one
 * answer, not which answer it gets, because the next keystroke anywhere reorders the
 * board and corrects it.
 */
function beats(own: Stamp, rival: Stamp, tieMs: number): boolean {
  if (rival.at < own.at + tieMs) return true;
  return rival.at === own.at && own.pid > rival.pid;
}

export class ClaimBoard {
  private dir: string;
  /**
   * How long a mask is believed after its last refresh, which the bridge sets to the
   * approval timeout it is running: that is the longest a question can still be on the
   * screen, so it is the longest a mask without a refresh means anything.
   */
  maskTtlMs: number;
  /** The mtime our own mask was written with, which is how a release knows whose it is. */
  private maskWritten: number | undefined = undefined;
  /** The same, for a dial in progress: whose marker this session wrote, if any. */
  private claimWritten: number | undefined = undefined;
  private claimTtlMs: number;
  private pid: number;
  private rivalTtlMs: number;
  private tieMs: number;
  private isAlive: (pid: number) => boolean;
  private warned = false;

  /** Set by the bridge to surface what the board thinks to a human. */
  onLog: ((level: "info" | "warn", message: string) => void) | undefined = undefined;

  constructor(config: Partial<BoardConfig> = {}) {
    this.dir = config.dir ?? defaultBoardDir();
    // `approvalTimeoutMs: 0` means the prompt waits forever, so the mask cannot be
    // aged out by that number; the stamp TTL is the next best ceiling, and liveness is
    // what actually retires a mask whose holder is gone.
    this.maskTtlMs = config.maskTtlMs ?? RIVAL_TTL_MS;
    this.claimTtlMs = config.claimTtlMs ?? CLAIM_TTL_MS;
    // One pid per process, which is the whole point: the keystroke and the claim
    // are made by the same hand now, and pi's exit is the thing that retires the
    // stamp. Two pi sessions in one terminal are two pids, so they are two lines.
    this.pid = config.pid ?? process.pid;
    this.rivalTtlMs = config.rivalTtlMs ?? RIVAL_TTL_MS;
    this.tieMs = config.tieMs ?? TIE_MS;
    this.isAlive = config.isAlive ?? alive;
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch {
      // Reported by the first touch() that fails, which is the first moment there is
      // somebody listening: onLog is wired after construction, and a board nobody was
      // told about has not cost anyone anything yet.
    }
  }

  private warn(message: string): void {
    if (this.warned) return;
    this.warned = true;
    this.onLog?.("warn", message);
  }

  /** Where this board lives, which is how a caller notices it is a different one. */
  get dirPath(): string {
    return this.dir;
  }

  /**
   * The file this session stamps. Public so a test can age a stamp on purpose --
   * "older than another session's" is the whole protocol, and a test that waited
   * out a real clock to make one would take seconds and still be flaky.
   */
  pathFor(pid: number = this.pid): string {
    return this.file(pid);
  }

  private file(pid: number): string {
    return join(this.dir, String(pid));
  }

  // ---------------------------------------------------------------- the mask

  /**
   * Ask for the mask: this session has a question on the pet, and claims from
   * elsewhere should stop while it is there. There is nothing to win -- a mask is a
   * statement about what is on the screen, and every session reading it sees the same
   * one -- so this is a write, not a negotiation, and two windows that ask in the same
   * instant both see whichever mtime landed last. Neither is wrong: the question that
   * is on the pet is the one the snapshot put there, and both windows compute the same
   * deadline from the same file.
   */
  touchMask(): void {
    try {
      writeFileSync(this.maskFile(), `${this.pid}\n`);
      this.maskWritten = statSync(this.maskFile()).mtimeMs;
    } catch (error) {
      this.warn(`could not take the approval mask (${String(error)})`);
    }
  }

  /**
   * Put the mask down, if it is still the one we put up. A session that was masked by
   * another, then took over, must not have its mask removed by the first one
   * finishing -- so the match is on the mtime we wrote, not on the name of the file.
   */
  clearMask(): void {
    if (this.maskWritten === undefined) return;
    const written = this.maskWritten;
    this.maskWritten = undefined;
    try {
      if (statSync(this.maskFile()).mtimeMs === written) unlinkSync(this.maskFile());
    } catch {
      // Already gone, which is the same outcome.
    }
  }

  /** A question open in another session, with how long ago it was refreshed. */
  maskHeld(now: number = Date.now()): { ageMs: number } | undefined {
    let at: number;
    try {
      at = statSync(this.maskFile()).mtimeMs;
    } catch {
      return undefined; // no mask, or no board: either way nothing is masked
    }
    const ageMs = now - at;
    return ageMs <= this.maskTtlMs ? { ageMs } : undefined;
  }

  /** Is the mask ours? (A holder is never masked by its own question.) */
  holdsMask(): boolean {
    return this.maskWritten !== undefined;
  }

  maskPath(): string {
    return this.maskFile();
  }

  /**
   * Who wrote the mask, for a message to a human. Best effort on purpose: the answer
   * is a name in a sentence, the decision above is made from the mtime alone, and a
   * file that is being rewritten as we read it must never be able to change one into
   * the other.
   */
  maskOwner(): number {
    try {
      const pid = Number(readFileSync(this.maskFile(), "utf8").trim());
      return Number.isInteger(pid) && pid > 0 ? pid : -1;
    } catch {
      return -1;
    }
  }

  private maskFile(): string {
    return join(this.dir, MASK_NAME);
  }

  // ------------------------------------------------------- a dial in progress

  /**
   * Say "I am dialing the buddy right now", and read whether somebody else is.
   *
   * The stamps answer who the human wants and the mask answers who is asking a
   * question. Neither answers the one thing a reconnecting window needs to know before
   * it reaches for a buddy that scans as free: whether another session has already
   * begun the few seconds of work that makes it not free. A claim is `disconnect
   * whoever holds it` and then dial, and for the length of that dial the device is
   * advertising, connected to nobody, and looks exactly like an invitation. Two windows
   * doing that to each other was measured as nine hand-overs in 56s, each one caused by
   * the other's claim looking like an open door.
   *
   * So the marker is the same trick as the mask: a file whose mtime is when the thing
   * started, read the same way by every party, expired by subtraction rather than by a
   * timer somebody has to keep. It is cleared the moment the dial finishes -- up or
   * down -- so a wait caused by it is the length of the dial and not the length of a
   * timeout, and a session killed mid-claim leaves behind a marker that stops meaning
   * anything on its own.
   *
   * It is deliberately *not* part of `check()`. A dial refreshes its mtime on every
   * retry while a stamp only moves when a human types, so folding the two together
   * would let a reconnect loop outrank the window the human is actually in, forever --
   * which is the failure the whole board exists to prevent. `check()` is about
   * permission and does not move; this is about a few seconds, and the right answer to
   * it is "wait", never "stand down".
   */
  touchClaim(): void {
    try {
      writeFileSync(this.claimFile(), `${this.pid}\n`);
      this.claimWritten = statSync(this.claimFile()).mtimeMs;
    } catch (error) {
      // Worth one line: a board that cannot be written means every other window reads
      // "nobody is dialing" while somebody is, which is the bug this exists for.
      this.warn(`could not mark the claim in flight (${String(error)})`);
    }
  }

  /** Put it down, if it is still the one we put up -- the same mtime test as the mask. */
  clearClaim(): void {
    if (this.claimWritten === undefined) return;
    const written = this.claimWritten;
    this.claimWritten = undefined;
    try {
      if (statSync(this.claimFile()).mtimeMs === written) unlinkSync(this.claimFile());
    } catch {
      // Already gone, which is the same outcome.
    }
  }

  /** A dial started elsewhere, with how far along it is. */
  claimInFlight(now: number = Date.now()): { pid: number; ageMs: number } | undefined {
    if (this.claimWritten !== undefined) return undefined; // ours: nobody waits for themselves
    let at: number;
    try {
      const stat = statSync(this.claimFile());
      if (!stat.isFile()) return undefined;
      at = stat.mtimeMs;
    } catch {
      return undefined; // no marker, or no board: nothing is in flight
    }
    const ageMs = now - at;
    if (ageMs > this.claimTtlMs) return undefined;
    // Liveness is the cheap half of the truth: a marker from a process that no longer
    // exists is debris whoever wrote it, and waiting on one is how a window that was
    // killed instead of quit keeps the buddy out of everyone's reach for the TTL.
    const pid = this.claimOwner();
    if (pid > 0 && !this.isAlive(pid)) return undefined;
    return { pid, ageMs };
  }

  /** Who is dialing, for a message to a human. Best effort, as with the mask. */
  claimOwner(): number {
    try {
      const pid = Number(readFileSync(this.claimFile(), "utf8").trim());
      return Number.isInteger(pid) && pid > 0 ? pid : -1;
    } catch {
      return -1;
    }
  }

  /** Public so a test can age a dial on purpose, or fake a rival's. */
  claimPath(): string {
    return this.claimFile();
  }

  private claimFile(): string {
    return join(this.dir, CLAIM_NAME);
  }

  /**
   * Say this session wanted the buddy, now. Called on human input, before anything
   * else is known -- and allowed to fail quietly, because a session that cannot
   * stamp still tries to claim rather than silently losing the pet to a permissions
   * problem on a temporary directory.
   */
  touch(): void {
    try {
      // Truncate rather than utimensat: it creates the file when missing, and the
      // contents never matter, so there is no half-written state a concurrent reader
      // could mistake for something. Two touches in one clock tick read as one claim.
      writeFileSync(this.file(this.pid), "");
    } catch (error) {
      this.warn(`could not stamp the claim board (${String(error)})`);
    }
  }

  /** Every stamp on the board, newest last. Dead pids are still listed. */
  private stamps(): Stamp[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const out: Stamp[] = [];
    for (const name of names) {
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 0) continue; // not a pid, not a claim
      try {
        const stat = statSync(this.file(pid));
        // A directory is not a session, whatever it is named: the board shares a tmpfs
        // with everything else a process leaves behind.
        if (!stat.isFile()) continue;
        out.push({ pid, at: stat.mtimeMs });
      } catch {
        // Retired between listing and stat.
      }
    }
    out.sort((a, b) => a.at - b.at);
    return out;
  }

  /**
   * May this session claim the buddy? False names the process that got there
   * first: a human decision made in a window this one cannot see, which is exactly
   * the thing no part of the radio stack will report.
   *
   * Our own stamp is the floor, not a tiebreaker, and having no stamp at all is the
   * oldest position on the board rather than a free pass: a session that has never
   * been typed at has no claim on the buddy. Stamps landing on exactly the same
   * instant go to the higher pid -- see TIE_MS, which is a story about a clock and
   * not about two people typing at once.
   */
  check(): Verdict {
    const now = Date.now();
    // A question on the screen first: it is what the mask is for, and the ordering is
    // the point -- a claim that has to wait for an answer is a claim that would have
    // stolen the answer.
    const mask = this.maskHeld(now);
    if (mask !== undefined && !this.holdsMask()) {
      return { allowed: false, reason: "masked", beatenBy: this.maskOwner(), ageMs: mask.ageMs };
    }
    const stamps = this.stamps();
    const own = stamps.find((s) => s.pid === this.pid);
    const rivals = stamps.filter(
      (s) =>
        s.pid !== this.pid &&
        now - s.at <= this.rivalTtlMs &&
        // A stamp from a dead session is not a claim, and treating it as one is how
        // a window that was killed instead of quit keeps the buddy from everyone.
        this.isAlive(s.pid),
    );
    const newest = rivals[rivals.length - 1];
    if (newest === undefined) return { allowed: true };
    if (own !== undefined && beats(own, newest, this.tieMs)) return { allowed: true };
    return { allowed: false, reason: "stale", beatenBy: newest.pid, ageMs: now - newest.at };
  }

  /**
   * Who touched last among the living -- what the bridge asks when a reclaim loop
   * has to be broken, since it is the only way to name the window that should be
   * told to stop and the one that should be told to go without either session being
   * inside the other's decision.
   */
  leader(): number | undefined {
    // The same evidence check() uses, so that the answer the bridge reads out of the
    // board -- who to tell to stop, who to tell to go -- is the answer the sessions
    // themselves are acting on. Freshness and liveness both, not either: a stamp in
    // the TTL from a dead process is debris, and a live process that has not been
    // asked for the buddy in five minutes is not claiming it.
    const now = Date.now();
    const live = this.stamps().filter(
      (s) => now - s.at <= this.rivalTtlMs && this.isAlive(s.pid),
    );
    return live[live.length - 1]?.pid;
  }

  /**
   * Has a human ever asked for the buddy in this session? Not "may I claim" --
   * `check()` answers that -- but whether there is a claim here at all. A session
   * that has never been typed at has nothing to spend on taking the pet back after
   * it fell over by itself, however much it would like to.
   */
  hasOwnStamp(): boolean {
    try {
      return statSync(this.file(this.pid)).isFile();
    } catch {
      return false;
    }
  }

  /** Stop counting as a rival. Ours only: we have no authority over a stamp we did not make. */
  retire(): void {
    try {
      unlinkSync(this.file(this.pid));
    } catch {
      // Already gone, which is the same outcome.
    }
  }

  /**
   * The same check as the shell one-liner it was specced as, kept here so the two
   * cannot drift apart on what the protocol means -- and corrected in two places
   * worth knowing about. `find -printf %T@` is mtime, not `%W@` (birth time never
   * moves, so a claim could never be renewed), and `%f` is a basename where
   * `stat -c %n` on a directory would print the directory's own path: written that
   * way the test compares a path to a pid, answers "no" forever, and every session
   * on the machine stands down over a pet nobody is holding.
   */
  command(): string {
    return `[[ $(find ${this.dir} -maxdepth 1 -type f -printf '%T@ %f\n' 2>/dev/null | sort -nr | head -n1 | awk '{print $2}') == $$ ]]`;
  }
}
