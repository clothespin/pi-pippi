"""Tests for the Python BLE worker.

The worker is the only piece that touches real hardware, so the parts that can
be tested without a radio are: the firmware simulator's state machine (its
byte accounting must match xfer.h or a real push silently corrupts), the NDJSON
framing on stdout, and the scan-result normalisation.

Run:
    python3 -m unittest discover -s bridges/pi/tests -p "test_*.py" -v
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import json
import sys
import unittest
from unittest import mock
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))

import buddy_ble  # noqa: E402
from buddy_ble import FakeBuddy, Worker, _iter_scan_results, _loads  # noqa: E402


def acks(events: list[dict[str, Any]], name: str) -> list[dict[str, Any]]:
    return [event["line"] for event in events if event["line"].get("ack") == name]


def run(fake: FakeBuddy, *lines: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for line in lines:
        out.extend(fake.handle(line))
    return out


def payload(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


class StatusTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fake = FakeBuddy(None, 0)

    def test_status_ack_carries_the_fields_the_bridge_reads(self) -> None:
        [event] = self.fake.handle({"cmd": "status"})
        line = event["line"]
        self.assertEqual(line["ack"], "status")
        self.assertTrue(line["ok"])
        data = line["data"]
        for key in ("name", "owner", "sec", "bat", "sys", "stats"):
            self.assertIn(key, data)
        self.assertEqual(data["bat"]["pct"], 87)
        self.assertIn("fsFree", data["sys"])
        self.assertIn("lvl", data["stats"])

    def test_time_sync_and_snapshot_are_silent(self) -> None:
        # Anything the device does not answer must not produce a stray line:
        # the bridge matches acks by name and a stray line would be logged as
        # unexpected traffic.
        self.assertEqual(run(self.fake, {"time": [1, 0]}, {"total": 1, "running": 0}), [])

    def test_permission_line_from_device_is_ignored(self) -> None:
        self.assertEqual(run(self.fake, {"cmd": "permission", "id": "x", "decision": "once"}), [])


class FolderPushTests(unittest.TestCase):
    """Firmware xfer.h semantics: _xWritten is per file, _charBytes is the total."""

    def setUp(self) -> None:
        self.fake = FakeBuddy(None, 0)

    def test_two_files_account_per_file_and_in_total(self) -> None:
        first = b'{"name":"bufo"}'
        second = b"GIF89a" * 70  # 420 bytes -> 256 + 164
        events = run(
            self.fake,
            {"cmd": "char_begin", "name": "bufo", "total": len(first) + len(second)},
            {"cmd": "file", "path": "manifest.json", "size": len(first)},
            {"cmd": "chunk", "d": payload(first)},
            {"cmd": "file_end"},
            {"cmd": "file", "path": "idle_0.gif", "size": len(second)},
            {"cmd": "chunk", "d": payload(second[:256])},
            {"cmd": "chunk", "d": payload(second[256:])},
            {"cmd": "file_end"},
            {"cmd": "char_end"},
        )
        by_cmd = {event["line"]["ack"]: event["line"] for event in events}
        self.assertTrue(all(line["ok"] for line in by_cmd.values()), by_cmd)
        # n is the current file's byte count, not a running total: the bridge
        # compares it against the size it announced for that file.
        self.assertEqual(acks(events, "file_end")[0]["n"], len(first))
        self.assertEqual(acks(events, "file_end")[1]["n"], len(second))
        self.assertEqual(by_cmd["char_end"]["n"], len(first) + len(second))

    def test_short_write_is_rejected(self) -> None:
        events = run(
            self.fake,
            {"cmd": "char_begin", "name": "cut", "total": 10},
            {"cmd": "file", "path": "cut.gif", "size": 10},
            {"cmd": "chunk", "d": payload(b"abc")},
            {"cmd": "file_end"},
        )
        [line] = acks(events, "file_end")
        self.assertFalse(line["ok"])
        self.assertEqual(line["error"], "wrote 3 of 10")

    def test_missing_chunk_fails_the_file(self) -> None:
        events = run(
            self.fake,
            {"cmd": "char_begin", "name": "ghost", "total": 5},
            {"cmd": "file", "path": "ghost.gif", "size": 5},
            {"cmd": "file_end"},
        )
        [line] = acks(events, "file_end")
        self.assertFalse(line["ok"])
        self.assertEqual(line["n"], 0)

    def test_corrupt_base64_reports_instead_of_crashing(self) -> None:
        events = run(
            self.fake,
            {"cmd": "char_begin", "name": "bad", "total": 1},
            {"cmd": "file", "path": "bad.gif", "size": 1},
            {"cmd": "chunk", "d": "not base64 !!"},
        )
        [line] = acks(events, "chunk")
        self.assertFalse(line["ok"])
        self.assertEqual(line["n"], 0)


class AutoAnswerTests(unittest.IsolatedAsyncioTestCase):
    async def test_prompt_is_answered_once_per_id(self) -> None:
        fake = FakeBuddy("once", 0.01)
        emitted: list[dict[str, Any]] = []
        original = buddy_ble.emit
        buddy_ble.emit = emitted.append
        try:
            self.assertEqual(fake.handle({"prompt": {"id": "p1", "tool": "Bash", "hint": "ls"}}), [])
            self.assertEqual(fake.handle({"prompt": {"id": "p1", "tool": "Bash", "hint": "ls"}}), [])
            await asyncio.sleep(0.05)
            decisions = [e["line"] for e in emitted]
            self.assertEqual(len(decisions), 1, "the same prompt id must not queue twice")
            self.assertEqual(decisions[0], {"cmd": "permission", "id": "p1", "decision": "once"})

            emitted.clear()
            fake.handle({"prompt": None})  # cleared
            fake.handle({"prompt": {"id": "p2", "tool": "Write", "hint": "file"}})
            await asyncio.sleep(0.05)
            self.assertEqual([e["line"]["id"] for e in emitted], ["p2"])
        finally:
            buddy_ble.emit = original
            if fake._timer:
                fake._timer.cancel()

class ScheduleSafetyTests(unittest.TestCase):
    """Arming a decision timer without a running event loop must be a no-op."""

    def test_no_loop_no_timer(self) -> None:
        fake = FakeBuddy("deny", 0)
        self.assertEqual(fake.handle({"prompt": {"id": "p3", "tool": "Bash", "hint": "ls"}}), [])
        self.assertIsNone(fake._timer)


class EmitTests(unittest.TestCase):
    def test_emit_writes_exactly_one_line(self) -> None:
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            buddy_ble.emit({"event": "line", "line": {"ack": "status", "ok": True, "data": {"msg": "a\nb"}}})
        text = buffer.getvalue()
        self.assertTrue(text.endswith("\n"))
        self.assertEqual(text.count("\n"), 1, "NDJSON: one record per line")
        parsed = json.loads(text)
        self.assertEqual(parsed["line"]["data"]["msg"], "a\nb")

    def test_logs_are_protocol_records_not_raw_text(self) -> None:
        # stdout is the only channel back to pi, so a log has to be a parseable
        # record of event=log (never a bare line the reader would reject).
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            buddy_ble.log("warn", "device grumpy")
        record = json.loads(buffer.getvalue())
        self.assertEqual(record["event"], "log")
        self.assertEqual(record["level"], "warn")
        self.assertEqual(record["msg"], "device grumpy")
        self.assertNotIn("line", record)


class WriteGapTests(unittest.TestCase):
    """A worker that cannot write has to say so, because nothing else will.

    BlueZ hands the ACL to another process without disturbing this one's connection
    object, and a worker in that state still answers `ping` and still accepts writes.
    So the only report that ever arrives is a write that could not land -- and a
    bridge that never hears it keeps a green status light and queues approval prompts
    on a pet that stopped listening three minutes ago.
    """

    def worker(self) -> Worker:
        worker = Worker("ble", buddy_ble.parse_args(["--mode", "ble"]))
        worker.client = None  # the ATT channel is gone; bleak never said so
        worker.target = "AA:BB:CC:DD:EE:FF"
        return worker

    def events(self, worker: Worker, calls: int) -> list[dict]:
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            for _ in range(calls):
                asyncio.run(worker.ble_write(b'{"cmd":"status"}\n'))
        return [json.loads(line) for line in buffer.getvalue().splitlines() if line]

    def test_a_write_that_cannot_land_is_reported_as_a_lost_link(self) -> None:
        states = [e for e in self.events(self.worker(), 1) if e.get("event") == "state"]
        self.assertEqual(len(states), 1, f"expected one state event: {states}")
        self.assertFalse(states[0]["connected"])
        self.assertEqual(states[0]["address"], "AA:BB:CC:DD:EE:FF")
        self.assertIn("not connected", states[0]["error"])

    def test_one_report_per_gap_not_one_per_snapshot(self) -> None:
        # Snapshots go out on a keepalive; a report per frame would be the same news
        # forever, and the bridge only needs it once to stop believing the link.
        states = [e for e in self.events(self.worker(), 5) if e.get("event") == "state"]
        self.assertEqual(len(states), 1)

    def test_a_gap_after_a_connection_is_news_again(self) -> None:
        worker = self.worker()
        self.events(worker, 1)
        worker.reported_write_gap = False  # a connection came back and reset it
        states = [e for e in self.events(worker, 1) if e.get("event") == "state"]
        self.assertEqual(len(states), 1, "the second loss has to be reported too")


class WorkerSimulateTests(unittest.TestCase):
    def make_args(self) -> Any:
        return buddy_ble.parse_args(["--mode", "simulate"])

    def test_write_in_simulate_mode_replies_on_stdout(self) -> None:
        worker = Worker("simulate", self.make_args())
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            asyncio.run(worker.handle_write({"cmd": "status"}))
        events = [json.loads(line) for line in buffer.getvalue().splitlines() if line]
        self.assertEqual(events[0]["event"], "line")
        self.assertEqual(events[0]["line"]["ack"], "status")

    def test_null_mode_swallows_writes(self) -> None:
        worker = Worker("null", buddy_ble.parse_args(["--mode", "null"]))
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            asyncio.run(worker.handle_write({"cmd": "status"}))
            asyncio.run(worker.handle_command({"op": "connect", "target": "x"}))
        events = [json.loads(line) for line in buffer.getvalue().splitlines() if line]
        self.assertEqual([e for e in events if e.get("event") == "line"], [])
        self.assertIn("null transport", [e.get("name") for e in events])

    def test_unknown_op_is_logged_not_fatal(self) -> None:
        worker = Worker("null", buddy_ble.parse_args(["--mode", "null"]))
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            asyncio.run(worker.handle_command({"op": "banana"}))
        self.assertIn("unknown op", buffer.getvalue())

    def test_ping_emits_pong(self) -> None:
        worker = Worker("null", buddy_ble.parse_args(["--mode", "null"]))
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            asyncio.run(worker.handle_command({"op": "ping"}))
        self.assertEqual(json.loads(buffer.getvalue())["msg"], "pong")


class ReleaseLinkTests(unittest.TestCase):
    """`claim` has to take the buddy off another pi process.

    A BlueZ connection belongs to the adapter, not to whoever opened it, so the
    only way a second session can reach the device is to ask BlueZ to drop the
    first link. That is a call out to bluetoothctl by address, and the failure
    modes worth pinning are the ones that would be invisible at runtime: handing
    it a device name, or treating a missing bluetoothctl as fatal.
    """

    @staticmethod
    def _recorder(calls):
        class Proc:
            async def wait(self):
                return 0

        async def fake(*args, **kwargs):
            calls.append(list(args))
            return Proc()

        return fake

    @staticmethod
    def _ble_worker():
        return Worker("ble", buddy_ble.parse_args(["--mode", "ble"]))

    def test_an_address_is_released_via_bluez(self) -> None:
        calls: list[list[str]] = []
        with mock.patch("asyncio.create_subprocess_exec", self._recorder(calls)):
            asyncio.run(self._ble_worker().release_link("08:AA:F2:43:78:AE"))
        self.assertEqual(calls[0][:4], ["bluetoothctl", "--timeout", "5", "disconnect"])
        self.assertEqual(calls[0][4], "08:AA:F2:43:78:AE")

    def test_a_device_name_is_never_passed_to_disconnect(self) -> None:
        calls: list[list[str]] = []
        with mock.patch("asyncio.create_subprocess_exec", self._recorder(calls)):
            asyncio.run(self._ble_worker().release_link("Pi-99FE"))
        self.assertEqual(calls, [])

    def test_a_missing_bluetoothctl_does_not_kill_the_claim(self) -> None:
        async def boom(*args, **kwargs):
            raise FileNotFoundError("bluetoothctl")

        with mock.patch("asyncio.create_subprocess_exec", boom):
            asyncio.run(self._ble_worker().release_link("AA:BB:CC:DD:EE:FF"))

    def test_stop_discovery_swallows_every_failure(self) -> None:
        async def boom(*args, **kwargs):
            raise RuntimeError("dbus exploded")

        with mock.patch("asyncio.create_subprocess_exec", boom):
            asyncio.run(self._ble_worker().stop_discovery())

    def test_address_pattern(self) -> None:
        self.assertTrue(buddy_ble.BLUEZ_ADDRESS.match("08:AA:F2:43:78:AE"))
        self.assertTrue(buddy_ble.BLUEZ_ADDRESS.match("08:AA:F2:43:78:AE"))
        self.assertIsNone(buddy_ble.BLUEZ_ADDRESS.match("Pi-99FE"))
        self.assertIsNone(buddy_ble.BLUEZ_ADDRESS.match("08:AA:F2:43:78"))
        # Anchored: a name that merely contains an address is not one.
        self.assertIsNone(buddy_ble.BLUEZ_ADDRESS.match("host AA:BB:CC:DD:EE:FF"))

    def test_claim_connects_like_connect(self) -> None:
        """The op name is load-bearing: a typo would leave sessions never attaching."""
        worker = Worker("simulate", buddy_ble.parse_args(["--mode", "simulate"]))
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            asyncio.run(worker.handle_command({"op": "claim", "target": "FAKE"}))
            asyncio.run(worker.teardown())
        events = [json.loads(line) for line in buffer.getvalue().splitlines() if line]
        states = [event for event in events if event.get("event") == "state"]
        self.assertTrue(states, f"claim emitted no state: {events}")
        self.assertTrue(states[0]["connected"])


class ScanNormalisationTests(unittest.TestCase):
    def test_dict_results_pass_through(self) -> None:
        items = list(_iter_scan_results([{"address": "AA:BB", "name": "Pi-1", "service_uuids": [], "rssi": -60}]))
        self.assertEqual(items[0]["name"], "Pi-1")

    def test_bleak_pairs_are_flattened(self) -> None:
        class Adv:
            local_name = "Pi-9"
            service_uuids = [buddy_ble.NUS_SERVICE_UUID]
            rssi = -55

        class Device:
            address = "11:22:33:44:55:66"
            name = "Pi-9"

        items = list(_iter_scan_results([(Device(), Adv())]))
        self.assertEqual(items[0]["address"], "11:22:33:44:55:66")
        self.assertEqual(items[0]["rssi"], -55)
        self.assertEqual(items[0]["service_uuids"][0], buddy_ble.NUS_SERVICE_UUID)

    def test_nus_uuids_are_canonical_nordic(self) -> None:
        # The firmware declares these exact three (M5AS_BlePeriInit, REFERENCE.md).
        self.assertEqual(buddy_ble.NUS_SERVICE_UUID, "6e400001-b5a3-f393-e0a9-e50e24dcca9e")
        self.assertEqual(buddy_ble.NUS_RX_UUID, "6e400002-b5a3-f393-e0a9-e50e24dcca9e")
        self.assertEqual(buddy_ble.NUS_TX_UUID, "6e400003-b5a3-f393-e0a9-e50e24dcca9e")


class LoadsTests(unittest.TestCase):
    def test_bad_json_returns_none(self) -> None:
        self.assertIsNone(_loads("{"))
        self.assertIsNone(_loads(None))
        self.assertEqual(_loads('{"a": 1}'), {"a": 1})


if __name__ == "__main__":
    unittest.main()
