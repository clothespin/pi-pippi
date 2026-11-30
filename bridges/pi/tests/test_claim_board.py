"""Tests for the claim board -- bridges/pi/claims.ts and worker/claim_board.py.

The board exists because a BlueZ link tells its holder nothing when another
process takes the pet, so these are tests of who is believed, when, and on what
evidence. They run against the real filesystem, for the same reason the worker
does: the directory IS the protocol, and faking it would test the fake. Process
liveness is injected, because a test that guessed at which pids happen to exist
on a machine would pass or fail by accident.

Run:
    python3 -m unittest discover -s bridges/pi/tests -p "test_*.py" -v
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Callable, Iterable, Optional, Set

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))

from claim_board import Board, command  # noqa: E402

#: Pids standing in for sessions. 111 and 222 really exist in a container, so
#: liveness never comes from the machine -- only from `living` below.
A, B, ZOMBIE = 111, 222, 424242


class BoardTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = Path(tempfile.mkdtemp())
        self.lines: list[tuple[str, str]] = []
        self.log = lambda level, msg: self.lines.append((level, msg))
        self.living: Set[int] = {A, B}
        self.a = self.make(A)
        self.b = self.make(B)

    def tearDown(self) -> None:
        shutil.rmtree(self.dir, ignore_errors=True)

    def make(self, pid: int, **kwargs) -> Board:
        living: Optional[Iterable[int]] = kwargs.pop("living", None)
        pids = self.living if living is None else set(living)
        is_alive: Callable[[int], bool] = kwargs.pop("is_alive", lambda p: p in pids)
        kwargs.setdefault("path", str(self.dir))
        return Board(self.log, pid=pid, is_alive=is_alive, **kwargs)

    def backdate(self, b: Board, age_s: float) -> None:
        """A stamp from `age_s` ago, because the board resolves at one second and a
        test about ordering cannot leave ordering to the clock."""
        at = time.time() - age_s
        os.utime(b.stamp_file(), (at, at))

    # ------------------------------------------------------------- the ordering
    def test_the_session_typed_at_most_recently_holds_the_buddy(self) -> None:
        self.a.touch()
        self.assertTrue(self.a.check())
        self.assertFalse(self.a.lost)

    def test_a_session_that_was_never_typed_at_has_no_claim(self) -> None:
        # Not a tie to break: never touched is the oldest position on the board, and
        # that is what stops a background window from taking the pet away from the
        # window the human is looking at.
        self.a.touch()
        self.assertFalse(self.b.check())
        self.assertEqual(self.b.beaten_by, A)
        self.assertTrue(self.b.lost)

    def test_the_newest_touch_wins_and_the_other_one_knows_who_beat_it(self) -> None:
        self.a.touch()
        self.b.touch()
        self.backdate(self.a, 10)
        self.assertFalse(self.a.check())
        self.assertEqual(self.a.beaten_by, B)
        # And it stays that way: standing down is not a lap around a loop.
        self.assertFalse(self.a.check())
        self.assertFalse(self.a.check())
        self.assertEqual(sum(1 for level, msg in self.lines if "claimed the buddy" in msg), 3)

    def test_an_exact_tie_goes_to_the_higher_pid_and_both_agree_who_won(self) -> None:
        # Two `open()` calls in the same clock tick really do land on the same
        # nanosecond here (`touch a & touch b` demonstrates it), which no human
        # typing in one window at a time can do. So the rule is not about people, it
        # is about there being one answer: same timestamp, higher pid leads, and both
        # sessions read that off the same directory without speaking. Wrongness here
        # cannot survive the next keystroke, which is the only reason a tie is
        # allowed to be settled by anything as arbitrary as a number.
        at = time.time()
        for board in (self.a, self.b):
            board.touch()
            os.utime(board.stamp_file(), (at, at))
        self.assertTrue(self.b.check(), "B (222) leads the tie")
        self.assertFalse(self.a.check(), "A (111) stands down in the tie")
        self.assertEqual(self.a.beaten_by, B)

    def test_a_widening_gap_between_the_two_touches_eventually_decides(self) -> None:
        self.a.touch()
        self.b.touch()
        self.backdate(self.a, 1.5)
        self.assertFalse(self.a.check())
        self.assertTrue(self.b.check())

    def test_losing_is_recomputed_not_remembered(self) -> None:
        self.a.touch()
        self.assertFalse(self.b.check())
        self.assertTrue(self.b.lost)
        # The human types in the losing window. Its own stamp is now the newest, and
        # there is no other state to clear -- which is the property that lets a
        # session keep no state of its own.
        self.b.touch()
        self.backdate(self.a, 5)
        self.assertTrue(self.b.check())
        self.assertFalse(self.b.lost)
        self.assertFalse(self.a.check(), "and the first window now stands down")

    # --------------------------------------------------------------- who counts
    def test_a_stamp_from_a_dead_session_is_not_a_claim(self) -> None:
        # Without this, a window that was killed instead of quit would freeze every
        # other window out of the buddy for as long as the tmpfs took to clear:
        # mtime moves one way only, and nothing is coming to clean it up.
        self.dir.joinpath(str(ZOMBIE)).touch()
        self.assertTrue(self.a.check())
        self.assertTrue(self.b.check())
        self.assertIsNone(self.a.leader(), "a zombie does not win an election")

    def test_a_rival_older_than_the_ttl_stops_counting(self) -> None:
        # The belt to the liveness check: a pid recycled by an unrelated process, or
        # a board mounted somewhere that survives a reboot.
        self.b.touch()
        self.backdate(self.b, 60)
        self.assertTrue(self.make(A, rival_ttl_s=30).check())
        self.assertFalse(self.a.check(), "at the default ttl that stamp still counts")

    def test_a_file_that_is_not_a_pid_is_not_a_stamp(self) -> None:
        for name in ("claim.json", "not-a-pid", "-3", "12abc"):
            self.dir.joinpath(name).touch()
        self.assertTrue(self.a.check())
        self.assertIsNone(self.a.leader())

    def test_a_directory_named_for_a_pid_is_not_a_stamp(self) -> None:
        self.dir.joinpath(str(B)).mkdir()
        self.assertTrue(self.a.check())

    # ------------------------------------------------------------------ retire
    def test_retiring_only_removes_our_own_stamp(self) -> None:
        # The whole reason this cannot degenerate into two sessions deleting each
        # other back into the game: nobody has authority over a stamp it did not make.
        self.a.touch()
        self.b.touch()
        self.backdate(self.a, 10)
        self.b.retire()
        self.assertTrue(self.dir.joinpath(str(A)).exists())
        self.assertTrue(self.a.check())
        self.assertFalse(self.dir.joinpath(str(B)).exists())

    def test_retiring_opens_the_buddy_up_for_anyone(self) -> None:
        self.a.touch()
        self.backdate(self.a, 5)
        self.assertFalse(self.b.check())
        self.a.retire()
        self.assertTrue(self.b.check(), "nobody is claiming it any more")

    def test_retiring_twice_is_not_an_error(self) -> None:
        self.a.retire()
        self.a.retire()

    # ------------------------------------------------------------------ leader
    def test_the_leader_is_whoever_touched_last_among_the_living(self) -> None:
        self.assertIsNone(self.a.leader(), "an empty board elects nobody")
        self.a.touch()
        self.assertEqual(self.b.leader(), A)
        self.b.touch()
        self.backdate(self.a, 10)
        self.assertEqual(self.a.leader(), B)
        self.dir.joinpath(str(ZOMBIE)).touch()
        self.assertEqual(self.a.leader(), B, "a zombie does not win an election")

    def test_the_leader_does_not_have_to_be_a_session_that_asked(self) -> None:
        # The bridge is not a session and never stamps, and that is the point: it can
        # read the board to say which window should stop and which should go.
        bridge = self.make(999, living={999, A, B})
        self.a.touch()
        self.backdate(self.a, 20)
        self.b.touch()
        self.assertEqual(bridge.leader(), B)
        self.assertFalse(bridge.check(), "an observer that never stamped is not in the running")
        self.assertEqual(bridge.beaten_by, B, "and it can still say who holds it")

    # ------------------------------------------------------------- the plumbing
    def test_the_stamp_is_empty_and_only_moves_mtime(self) -> None:
        self.a.touch()
        self.assertEqual(self.dir.joinpath(str(A)).read_bytes(), b"")
        first = self.a.stamp_file().stat().st_mtime
        time.sleep(1.1)  # one second is what the board resolves at, so wait past it
        self.a.touch()
        self.assertGreater(self.a.stamp_file().stat().st_mtime, first)

    def test_an_unusable_board_warns_once_and_never_blocks_a_claim(self) -> None:
        broken = self.make(A, path="/proc/definitely/not/writable")
        self.assertTrue(broken.check())
        broken.touch()
        self.assertTrue(broken.check())
        warnings = [msg for level, msg in self.lines if level == "warn"]
        self.assertEqual(len(warnings), 1, f"warned {len(warnings)} times: {warnings}")
        self.assertIn("claim board", warnings[0])

    def test_the_board_follows_the_environment(self) -> None:
        from claim_board import default_dir

        for key in ("PI_BUDDY_CLAIM_DIR", "PI_BUDDY_STATE_DIR"):
            os.environ.pop(key, None)
        os.environ["PI_BUDDY_STATE_DIR"] = "/tmp/state-dir"
        self.assertEqual(default_dir(), Path("/tmp/state-dir"))
        os.environ["PI_BUDDY_CLAIM_DIR"] = "/tmp/claim-dir"
        self.assertEqual(default_dir(), Path("/tmp/claim-dir"))
        del os.environ["PI_BUDDY_CLAIM_DIR"], os.environ["PI_BUDDY_STATE_DIR"]
        self.assertEqual(default_dir(), Path("/tmp/pi-buddy-claims"))

    # ------------------------------------------------------------ the shell form
    def shell(self, pid: int) -> bool:
        return (
            subprocess.run(["bash", "-c", command(str(self.dir), pid=pid)], check=False).returncode
            == 0
        )

    def test_the_shell_form_agrees_with_the_class(self) -> None:
        # The protocol was specced as a one-liner, so the one-liner is the contract,
        # and it is run through bash here rather than transcribed.
        self.a.touch()
        self.assertTrue(self.shell(A), "the one stamp on the board wins")
        self.assertFalse(self.shell(B))
        self.backdate(self.a, 10)
        self.b.touch()
        self.assertTrue(self.shell(B))
        self.assertFalse(self.shell(A), "the older session loses the same test both ways")
        self.assertFalse(self.a.check())

    def test_the_shell_form_reads_stamps_not_the_directory_itself(self) -> None:
        # `stat DIR` describes the directory and reports its own mtime, so a check
        # written that way compares a path to a pid and answers "no" forever: every
        # session on the machine gives up, and the buddy belongs to nobody.
        self.a.touch()
        broken = f"[[ $(stat -c '%Y %n' {self.dir} 2>/dev/null | sort -nr | head -n1 | awk '{{print $2}}') == {A} ]]"
        self.assertNotEqual(
            subprocess.run(["bash", "-c", broken], check=False).returncode, 0, "the trap is gone"
        )

    def test_birth_time_is_frozen_so_a_restamp_would_be_invisible(self) -> None:
        # `mtime`, not birth time -- and not for the reason it looks like it should
        # be. On this machine's tmpfs `%W` reports a real birth time, so "it reads 0
        # on tmpfs" is not the argument. The argument is that birth time never moves:
        # a session touching its stamp again -- which IS the protocol, and the only
        # way a window takes the buddy back -- would be invisible to a check written
        # against `%W`, and the first touch of the session that typed first would win
        # forever.
        probe = self.dir / "probe"
        probe.touch()
        before = self.stat_both(probe)
        time.sleep(1.1)  # the board resolves at one second
        probe.touch()
        after = self.stat_both(probe)
        self.assertEqual(before["birth"], after["birth"], "birth time moved on touch")
        self.assertGreater(after["mtime"], before["mtime"], "mtime did not move on touch")
        self.assertIn("'%T@ %f", command(str(self.dir)), "the shell form is not mtime-based")

    def stat_both(self, path: Path) -> dict:
        out = subprocess.run(["stat", "-c", "%W %Y", str(path)], capture_output=True, text=True).stdout
        birth, mtime = out.split()
        return {"birth": int(birth), "mtime": int(mtime)}


if __name__ == "__main__":
    unittest.main()
