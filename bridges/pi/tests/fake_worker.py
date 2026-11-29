#!/usr/bin/env python3
"""Fixture for transport.test.ts: a stdio worker with no BLE dependency.

It speaks the same NDJSON control protocol as worker/buddy_ble.py, with two
test hooks:

* {"op":"connect","target":"fail…"}  -> emits a failed state instead of linking
* {"op":"write","line":{"echo":…}}    -> echoes the line straight back as an rx line
* stderr is written on startup so the bridge must prove it does not treat
  stderr as protocol data.
"""

from __future__ import annotations

import json
import sys


def emit(record: dict) -> None:
    sys.stdout.write(json.dumps(record, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> int:
    sys.stderr.write("fake worker starting\n")
    sys.stderr.flush()
    emit({"event": "ready", "bleak": False, "pid": 1})
    for raw in sys.stdin:
        try:
            command = json.loads(raw)
        except json.JSONDecodeError:
            emit({"event": "log", "level": "warn", "msg": f"unparsable: {raw.strip()}"})
            continue
        op = command.get("op")
        if op == "connect":
            target = command.get("target") or ""
            if str(target) == "ignore":
                pass  # never answers: exercises the connect timeout
            elif str(target).startswith("fail"):
                emit({"event": "state", "connected": False, "error": f"no such device: {target}"})
            else:
                emit({"event": "state", "connected": True, "address": "FA:KE", "name": "Fake-Buddy", "mtu": 185, "secure": True})
        elif op == "scan":
            emit({"event": "scan_result", "address": "AA:01", "name": "Claude-01", "rssi": -55})
            emit({"event": "scan_result", "address": "AA:02", "name": "Other", "rssi": -70})
            emit({"event": "scan_done", "count": 2})
        elif op == "write":
            line = command.get("line")
            if isinstance(line, dict) and "echo" in line:
                emit({"event": "line", "line": line})
            if isinstance(line, str):
                emit({"event": "line", "line": line})
        elif op == "ping":
            emit({"event": "log", "level": "info", "msg": "pong"})
        elif op == "close":
            return 0
        else:
            emit({"event": "log", "level": "warn", "msg": f"unknown op {op!r}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
