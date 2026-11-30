"""The claim board: who is allowed to connect to the buddy, decided by mtime.

Two pi windows on one machine can each decide the buddy is theirs, and neither
can see it in the radio. BlueZ hands the ACL to whoever asks and leaves the
incumbent's connection alone, and the displaced worker finds out by writing to a
characteristic nobody is listening on -- which it reports as nothing at all. So a
session can keep a green status light, keep pushing snapshots at a device it is
not attached to, and queue approval prompts nobody there will ever answer. That
happened on this machine; see bridges/pi/claims.ts for the same rules in the
bridge, which needs the answer for a different reason (an approval that will
never be seen belongs in the terminal).

The protocol is a directory of files named by pid, with three rules:

    touch $BOARD/$PPID      on human input, unconditionally
    before claiming         am I the newest stamp in there?
    if not                  stand down, and wait to be typed at

The directory is the state, so a session keeps none: there is no token to hand
back, no lease to expire, nothing to clean up after a crash. A dead process
cannot touch its file again, so it ages out of contention by itself -- mtime
moves one way only, and moving it takes being alive and being typed at. Put the
board on a tmpfs and stale stamps are free to accumulate, because a zombie's
stamp can never outrank a live session's, and a board full of zombies means no
live session wants the buddy.

Which is why the check is `mtime` (`stat -c %Y`, `find -printf %T@`) and not
birth time (`%W`): birth time never moves, so a session stamping its file again
-- which is the protocol, and the only way a window takes the buddy back -- would
be invisible, and the earliest touch on the board would win forever. It is not
because birth time is unavailable: on this machine's tmpfs `%W` reports a real
creation time, so "it reads 0 on tmpfs" is true of some systems and load-bearing
on none of them.

Run directly to watch what the board thinks, which is also how to see a second
window's stamp arrive:

    python3 bridges/pi/worker/claim_board.py
"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path
from typing import Callable, List, Optional, Tuple

Log = Callable[[str, str], None]

#: Slack in the ordering, in seconds: zero, and claims.ts:``TIE_MS`` is the long
#: answer. A one-second tolerance sounds kind and is wrong in the only case a person
#: produces -- two windows typed into a second apart are two decisions, and the newer
#: one is the human's, which a tolerance would call a tie. Exact ties are a clock
#: artifact (`touch a & touch b` lands on the same nanosecond here), and they go to
#: the higher pid: one answer, read off the same directory by both sessions, wrong
#: only until the next keystroke reorders the board.
TIE_S = 0.0

#: How old a rival's stamp can be and still count as a claim on the buddy.
#:
#: Liveness is the real test -- a process that no longer exists cannot take the
#: pet, and treating its last stamp as a claim is how one session that was killed
#: instead of quit keeps the buddy from everybody, forever, since mtime moves one
#: way only and nothing is coming to clean a tmpfs. This is the belt to that
#: suspender: a stamp older than this is not evidence of a claim even if its pid
#: happens to exist, which covers a pid recycled by an unrelated process and a
#: board mounted somewhere that survives a reboot.
RIVAL_TTL_S = 300.0

#: The mask: one file, not named by pid, refreshed by whichever session has an approval
#: prompt on the screen. A question there outranks the ranking, because the session that
#: asked has a tool call parked and the other window is not waiting for anything; and a
#: second session taking the link does not merely move the pet, it moves the question off
#: the screen with an answer still owed. So while a mask is fresh, claims stop -- which is
#: what two windows asking at once needs in order to come out as one question at a time
#: rather than as a fight over who gets to be ignored.
#:
#: A fact about a directory, like the stamps, and read by the same subtraction every
#: party performs: the mtime is when the question started and the approval timeout is a
#: constant both sides are configured with, so
#:
#:     [ $(($(date +%s) - $(stat -c %Y "$LOCKDIR/APPROVAL"))) -gt $TIMEOUT ]
#:
#: is the whole protocol. Nothing to hand back, nothing to clean, and a session that died
#: mid-question stops being a question by subtraction -- the buddy comes back around on
#: its own. Which is also why the mask is written once and never refreshed: a start time
#: that moves is a deadline that never arrives.
MASK_NAME = "APPROVAL"

#: How long a mask means anything after its last refresh. The bridge sets this to the
#: approval timeout it is running -- that is the longest the question can still be
#: there -- and this is the fallback for a board that was told neither.
MASK_TTL_S = 300.0

DEFAULT_DIR = Path("/tmp") / "pi-buddy-claims"


def default_dir() -> Path:
    """Where the stamps live: its own override, then the directory the bridges
    already share so a deployment that relocates the buddy's state moves the board
    with it, then the system temp directory -- a tmpfs, which is the point."""
    return Path(
        os.environ.get("PI_BUDDY_CLAIM_DIR")
        or os.environ.get("PI_BUDDY_STATE_DIR")
        or DEFAULT_DIR
    )


def alive(pid: int) -> bool:
    """Is `pid` a process that could still act?

    `kill -0` answers without signalling anything. EPERM means the process exists
    and belongs to somebody else, which is still alive.
    """
    if pid == os.getpid():
        return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


class Board:
    """A directory of files named by pid, stamped by whoever wanted the buddy last.

    Stateless apart from `lost`, which is less a fact the board holds than a
    decision it took action on: `check()` recomputes it from the directory every
    time, so neither a restart nor a board cleared out from under it can leave a
    session confused about where it stands.
    """

    def __init__(
        self,
        log: Log,
        pid: Optional[int] = None,
        path: Optional[str] = None,
        rival_ttl_s: float = RIVAL_TTL_S,
        tie_s: float = TIE_S,
        mask_ttl_s: float = MASK_TTL_S,
        is_alive: Callable[[int], bool] = alive,
    ) -> None:
        self.log = log
        # A worker's parent is the pi process, which is the thing a human types
        # into and the thing whose exit retires a stamp.
        self.pid = int(pid if pid is not None else os.getppid())
        self.dir = Path(path) if path else default_dir()
        self.rival_ttl_s = rival_ttl_s
        self.tie_s = tie_s
        self.mask_ttl_s = mask_ttl_s
        self.is_alive = is_alive
        self.lost = False
        self.beaten_by: Optional[int] = None
        self._warned = False
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            self._warn(f"claim board at {self.dir} is unusable ({exc}); claiming on its own")

    # ------------------------------------------------------------------ stamps
    def stamp_file(self, pid: Optional[int] = None) -> Path:
        return self.dir / str(self.pid if pid is None else pid)

    def mask_file(self) -> Path:
        return self.dir / MASK_NAME

    def mask_age(self, now: Optional[float] = None) -> Optional[float]:
        """Seconds since a question on the pet was refreshed, or None if nothing is
        masking. Read side only, on purpose: a worker never asks a question, so writing
        a mask and putting it down belong to the bridge (claims.ts), and this is the
        half that has to agree with it."""
        try:
            at = self.mask_file().stat().st_mtime
        except OSError:
            return None  # no mask, or no board: either way nothing is masked
        age = (time.time() if now is None else now) - at
        return age if age <= self.mask_ttl_s else None

    def mask_owner(self) -> Optional[int]:
        """Whoever wrote the mask, for a message to a human. Never for a decision: the
        file is being rewritten while it is read, so its contents are a name in a
        sentence and the mtime alone is the fact."""
        try:
            pid = int(self.mask_file().read_text().strip())
        except (OSError, ValueError):
            return None
        return pid if pid > 0 else None

    def touch(self) -> None:
        """Say this session wanted the buddy, now.

        Called on human input, before anything else is known -- and allowed to fail
        quietly, because a session that cannot stamp still tries to claim rather
        than silently losing the pet to a permissions problem on a temp directory.
        """
        try:
            self.stamp_file().touch()
        except OSError as exc:
            self._warn(f"could not stamp the claim board ({exc})")

    def retire(self) -> None:
        """Stop counting as a rival. Ours only, by name: we have no authority over
        a stamp we did not make, which is the whole reason this cannot degenerate
        into two sessions deleting each other's way back in."""
        try:
            os.unlink(self.stamp_file())
        except OSError:
            pass  # already gone, which is the same outcome

    def entries(self) -> List[Tuple[float, int]]:
        """Every stamp on the board as (mtime, pid), oldest first. Dead pids are
        listed; whether they count is `check()`'s business, not the directory's."""
        try:
            scan = list(os.scandir(self.dir))
        except OSError:
            return []
        out: List[Tuple[float, int]] = []
        for entry in scan:
            try:
                pid = int(entry.name)
            except ValueError:
                continue  # a scratch directory is not ours alone
            if not entry.is_file():
                continue  # a directory is not a claim, whatever it is named
            try:
                out.append((entry.stat().st_mtime, pid))
            except OSError:
                continue  # retired between the listing and the stat
        out.sort()
        return out

    def own_mtime(self) -> Optional[float]:
        try:
            return self.stamp_file().stat().st_mtime
        except OSError:
            return None

    # ---------------------------------------------------------------- verdict
    def live(self, now: Optional[float] = None) -> List[Tuple[float, int]]:
        """Stamped, young enough, and still running: oldest first."""
        now = time.time() if now is None else now
        return [
            (at, pid)
            for at, pid in self.entries()
            if now - at <= self.rival_ttl_s and self.is_alive(pid)
        ]

    def newest_rival(self, now: Optional[float] = None) -> Optional[Tuple[float, int]]:
        """The most recent live claim that is not ours."""
        rivals = [entry for entry in self.live(now) if entry[1] != self.pid]
        return rivals[-1] if rivals else None

    def check(self) -> bool:
        """May this session claim the buddy? False means a live session stamped
        more recently: a human decision made in a window this one cannot see, which
        is precisely the thing no part of the radio stack will ever report.

        Our own stamp is the floor, not a tiebreaker, and having no stamp at all is
        the oldest position on the board rather than a free pass -- a session that
        has never been typed at has no claim on the buddy.
        """
        now = time.time()
        # A question on the screen comes before the ranking: that is what the mask is
        # for, and the ordering is the point -- a claim that has to wait for an answer is
        # a claim that would otherwise have stolen it.
        held = self.mask_age(now)
        if held is not None:
            self.lost = True
            self.beaten_by = self.mask_owner()
            self.log(
                "info",
                f"an approval prompt was refreshed {held:.0f}s ago; not claiming",
            )
            return False
        rival = self.newest_rival(now)
        if rival is None:
            self.lost = False
            self.beaten_by = None
            return True
        own = self.own_mtime()
        # Ties go to the higher pid: one answer, computed the same way by both
        # sessions, and wrongness there cannot survive the next keystroke.
        if own is not None and (
            rival[0] < own + self.tie_s or (rival[0] == own and self.pid > rival[1])
        ):
            self.lost = False
            self.beaten_by = None
            return True
        self.lost = True
        self.beaten_by = rival[1]
        self.log(
            "info",
            f"pid {rival[1]} claimed the buddy {now - rival[0]:.0f}s ago; "
            f"this session was last asked {f'{now - own:.0f}s ago' if own else 'never'}",
        )
        return False

    def leader(self) -> Optional[int]:
        """Who touched last among the living.

        What the bridge asks when a reclaim loop has to be broken: the only way to
        name the window that should be told to stop and the one that should be told
        to go, without either session being inside the other's decision. Sessions
        claim the buddy; the board is what makes "sessions", plural, safe.
        """
        live = self.live()
        return live[-1][1] if live else None

    def _warn(self, message: str) -> None:
        if self._warned:
            return
        self._warned = True
        self.log("warn", message)


#: The `find` printf format the protocol is specified in: mtime and basename.
PRINTF = "%T@ %f\\n"


def command(dir: Optional[str] = None, pid: Optional[int] = None) -> str:
    """The check as a shell one-liner, for debugging and for anyone watching from
    outside.

    Two traps this form steps around rather than falls into. `%T@` is mtime, not
    `%W@`: birth time never moves, and a stamp that cannot be refreshed is a claim
    that cannot be renewed. And `%f`, the basename, not `stat -c %n`: `stat DIR`
    describes the directory itself instead of the stamps inside it, so a check
    written that way compares a path to a pid, answers "no" forever, and the buddy
    belongs to nobody -- which is a silent failure of exactly the kind this whole
    file is about, since every session would stand down and say nothing.

    `pid` defaults to `$$` because a session asks the question about itself; passing
    one is only for testing what the one-liner means. An empty board answers "no" to
    it, which is correct -- a session about to claim has already stamped, so a board
    with nothing on it is a board nobody has used.
    """
    where = dir or DEFAULT_DIR
    who = "$$" if pid is None else str(pid)
    return (
        f"[[ $(find {where} -maxdepth 1 -type f -printf '{PRINTF}' 2>/dev/null "
        f"| sort -nr | head -n1 | awk '{{print $2}}') == {who} ]]"
    )


def _demo() -> None:
    board = Board(lambda level, msg: print(f"[{level}] {msg}", file=sys.stderr))
    print(f"board: {board.dir}  pid: {board.pid}  (Ctrl-C to stop)")
    try:
        while True:
            board.touch()
            now = time.time()
            verdict = "leader" if board.check() else f"stands down (pid {board.beaten_by})"
            detail = ", ".join(
                f"pid {pid} {now - at:.0f}s{' dead' if not board.is_alive(pid) else ''}"
                for at, pid in board.entries()
            ) or "(no other stamps)"
            print(f"{time.strftime('%H:%M:%S')} {verdict:26s} {detail}")
            time.sleep(1)
    except KeyboardInterrupt:
        board.retire()


if __name__ == "__main__":
    _demo()
