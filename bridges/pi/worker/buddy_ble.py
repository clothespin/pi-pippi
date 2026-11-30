#!/usr/bin/env python3
"""
BLE worker for the pi <-> Buddy bridge.

Owns the Bluetooth link so the Node side stays dependency-free. Speaks a
newline-delimited JSON control protocol on stdin/stdout and the Buddy wire
protocol (see ../../REFERENCE.md) on Nordic UART Service characteristics.

  bridge -> worker : {"op":"connect","target":"AA:BB:CC:DD:EE:FF"}
                     {"op":"claim","target":"AA:BB:CC:DD:EE:FF"}
                     {"op":"scan","timeout":8}
                     {"op":"write","line":{...}}
                     {"op":"ping"}
                     {"op":"close"}
  worker -> bridge : {"event":"ready","bleak":true,"pid":123}
                     {"event":"state","connected":bool,...}
                     {"event":"scan_result","address","name","rssi"}
                     {"event":"scan_done","count":n}
                     {"event":"line","line":{...}}
                     {"event":"log","level":"info","msg":"..."}
                     {"event":"claim_lost","holder":pid,"target":"AA:.."}

Two workers on one machine: see claim_board.py. Each pi session touches a file
named for its parent pid whenever a human types in it, and a worker about to
reconnect checks that its own stamp is still the newest one on that board. It is
the only mechanism that works, because a BlueZ link tells its holder nothing when
another process takes the pet, and a session can otherwise sit there believing it
is attached forever -- which is what an earlier design, and the code before it,
both got wrong.

Modes:
  --mode ble        real device via bleak (default)
                     {"op":"claim"} first asks BlueZ to drop a connection that
                     another process holds; see release_link().
  --mode simulate   in-process fake buddy: acks commands, answers snapshots.
                    Used by the bridge tests and for UI work without hardware.
  --mode null       connect reports success, everything is discarded

The fake exists because most laptops in CI have no radio, and because being
able to drive the whole state machine from a script is the only practical way
to test permission round-trips.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import re
import signal
import sys
import time
from typing import Any, Optional

from claim_board import Board  # sibling file: the worker runs as a script

# BlueZ addresses are what `bluetoothctl disconnect` takes; anything else (a
# device name) has to be resolved before it can be released.
BLUEZ_ADDRESS = re.compile(r"^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")

NUS_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e"
NUS_RX_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e"  # bridge -> device (write)
NUS_TX_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"  # device -> bridge (notify)

# BLE ATT payload ceiling is (MTU - 3). Unknown-MTU fallback; a too-long write
# is retried at the safe minimum (23 - 3) below.
DEFAULT_MTU = 185
MIN_ATT_PAYLOAD = 20
# The device RX ring is 2048 bytes (src/ble_bridge.cpp:20); anything larger in
# the reassembly buffer means we are out of sync, so drop it.
MAX_RX_BUFFER = 4096


def emit(payload: dict[str, Any]) -> None:
    """Write one control-protocol record. Never raises on a closed pipe."""
    try:
        sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
        sys.stdout.flush()
    except (BrokenPipeError, ValueError):
        raise SystemExit(0)


def log(level: str, message: str) -> None:
    emit({"event": "log", "level": level, "msg": str(message)})


# ---------------------------------------------------------------------------
# Simulated device
# ---------------------------------------------------------------------------


class FakeBuddy:
    """Emulates the firmware's reply behaviour for testing."""

    def __init__(self, auto_decision: Optional[str] = None, auto_delay: float = 0.2) -> None:
        self.address = "SIM-000000"
        self.name = "Buddy-SIM"
        self.auto_decision = auto_decision
        self.auto_delay = auto_delay
        self.secure = True
        self.mtu = DEFAULT_MTU
        self.up = 0
        self.char_bytes = 0
        self.file_bytes = 0
        self.current_file = ""
        self.current_size = 0
        self._pending_prompt: Optional[str] = None
        self._timer: Optional[asyncio.TimerHandle] = None

    def status_payload(self) -> dict[str, Any]:
        self.up += 1
        return {
            "name": self.name,
            "owner": "Sim",
            "sec": self.secure,
            "bat": {"pct": 87, "mV": 4012, "mA": -120, "usb": True},
            "sys": {"up": 8412 + self.up, "heap": 84200, "fsFree": 1_200_000, "fsTotal": 4_194_304},
            "stats": {"appr": 42, "deny": 3, "vel": 8, "nap": 12, "lvl": 5},
        }

    def handle(self, line: dict[str, Any]) -> list[dict[str, Any]]:
        """Return the control events this write should produce."""
        cmd = line.get("cmd")
        if cmd == "status":
            return [{"event": "line", "line": {"ack": "status", "ok": True, "n": 0, "data": self.status_payload()}}]
        if cmd in ("name", "owner", "unpair"):
            return [{"event": "line", "line": {"ack": cmd, "ok": True, "n": 0}}]
        if cmd == "char_begin":
            self.char_bytes = 0
            self.file_bytes = 0
            return [{"event": "line", "line": {"ack": "char_begin", "ok": True, "n": 0}}]
        if cmd == "file":
            self.current_file = str(line.get("path", ""))
            self.current_size = int(line.get("size", 0))
            self.file_bytes = 0
            return [{"event": "line", "line": {"ack": "file", "ok": True, "n": 0}}]
        if cmd == "chunk":
            try:
                raw = base64.b64decode(line.get("d", ""), validate=True)
            except Exception as error:  # noqa: BLE001 - report, never crash
                return [{"event": "line", "line": {"ack": "chunk", "ok": False, "n": self.file_bytes, "error": str(error)}}]
            self.file_bytes += len(raw)
            return [{"event": "line", "line": {"ack": "chunk", "ok": True, "n": self.file_bytes}}]
        if cmd == "file_end":
            ok = self.current_size == 0 or self.file_bytes == self.current_size
            line_out = {"ack": "file_end", "ok": ok, "n": self.file_bytes}
            if not ok:
                line_out["error"] = f"wrote {self.file_bytes} of {self.current_size}"
            self.char_bytes += self.file_bytes
            self.file_bytes = 0
            return [{"event": "line", "line": line_out}]
        if cmd == "char_end":
            return [{"event": "line", "line": {"ack": "char_end", "ok": True, "n": self.char_bytes}}]
        if cmd == "permission":
            # A bridge should not send permission decisions; ignore quietly.
            return []
        if "prompt" in line:
            prompt = line.get("prompt") or {}
            prompt_id = prompt.get("id")
            if self.auto_decision and prompt_id and prompt_id != self._pending_prompt:
                self._pending_prompt = prompt_id
                self._schedule_decision(str(prompt_id), self.auto_decision)
            return []
        # Snapshots and time sync need no reply.
        return []

    def _schedule_decision(self, prompt_id: str, decision: str) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._timer:
            self._timer.cancel()
        self._timer = loop.call_later(
            self.auto_delay,
            lambda: emit(
                {"event": "line", "line": {"cmd": "permission", "id": prompt_id, "decision": decision}}
            ),
        )


# ---------------------------------------------------------------------------
# Worker
# ---------------------------------------------------------------------------


class Worker:
    def __init__(self, mode: str, args: argparse.Namespace) -> None:
        self.mode = mode
        self.args = args
        self.closing = False
        # True between the call to discover() and its completion. If the process
        # dies with this set, BlueZ is left pinning the adapter; see stop_discovery.
        self.scanning = False
        self.client: Any = None
        self.connection_task: Optional[asyncio.Task[None]] = None
        self.rx_buffer = b""
        self.att_payload = DEFAULT_MTU - 3
        self.fake = FakeBuddy(args.auto_answer, args.auto_delay) if mode == "simulate" else None
        self.target: Optional[str] = args.target
        # Who may hold the radio, decided by mtime in a shared directory. Read
        # before a reconnection is attempted; stamped when a human asks for the link
        # in this session, and never after a connection succeeds -- which would date
        # this claim to when the radio finished rather than when the human asked, and
        # is exactly how a claim would start outranking the keystroke that beat it.
        self.board = Board(log)
        # One report per gap, not one per dropped frame: the bridge acts on the first,
        # and a keepalive would otherwise shout every ten seconds.
        self.reported_write_gap = False

    # ------------------------------------------------------------- plumbing

    async def handle_command(self, record: dict[str, Any]) -> None:
        op = record.get("op")
        if op in ("connect", "claim"):
            target = record.get("target") or self.args.target
            if not target and self.mode == "ble":
                targets = await self.scan(4, quiet=True)
                if not targets:
                    emit({"event": "state", "connected": False, "error": "no buddy device found; run /buddy scan"})
                    return
                target = targets[0]["address"]
                log("info", f"auto-selected {targets[0].get('name') or target}")
            self.target = target
            # A human asked for the link in THIS window, so this session is by
            # definition the newest claim on the board -- and stamping here is what
            # makes that true even for a front end that does not stamp on input, and
            # what lets a second Enter take the buddy back after standing down.
            self.board.touch()
            if op == "claim" and self.mode == "ble" and not (self.client and self.client.is_connected):
                await self.release_link(str(target))
            await self.start_connection(str(target) if target else None)
        elif op == "scan":
            await self.scan(float(record.get("timeout", self.args.scan_timeout)))
        elif op == "write":
            await self.handle_write(record.get("line"))
        elif op == "ping":
            emit({"event": "log", "level": "info", "msg": "pong"})
        elif op == "close":
            self.closing = True
            await self.teardown()
            emit({"event": "log", "level": "info", "msg": "closing"})
            raise SystemExit(0)
        else:
            log("warn", f"unknown op: {op!r}")

    async def handle_write(self, line: Any) -> None:
        if line is None:
            return
        text = json.dumps(line, separators=(",", ":")) if not isinstance(line, str) else line
        if self.mode == "null":
            return
        if self.mode == "simulate":
            assert self.fake is not None
            parsed = _loads(text)
            if parsed is None:
                return
            for event in self.fake.handle(parsed):
                emit(event)
            return
        await self.ble_write(text.encode("utf-8"))

    # ------------------------------------------------------------ BLE client

    @staticmethod
    async def _discover(scanner: Any, timeout: float) -> Any:
        """`discover()` across bleak versions: return_adv arrived along the way."""
        try:
            return await scanner.discover(timeout=timeout, return_adv=True)
        except TypeError:
            return await scanner.discover(timeout=timeout)

    async def scan(self, timeout: float, quiet: bool = False) -> list[dict[str, Any]]:
        if self.mode != "ble":
            results = [] if self.mode == "null" else [{"address": self.fake.address, "name": self.fake.name, "rssi": -50}]  # type: ignore[union-attr]
            for item in results:
                emit({"event": "scan_result", **item})
            emit({"event": "scan_done", "count": len(results)})
            return results
        try:
            from bleak import BleakScanner  # imported lazily: optional dependency
        except Exception as error:  # noqa: BLE001
            emit({"event": "state", "connected": False, "error": f"bleak unavailable: {error}"})
            emit({"event": "scan_done", "count": 0})
            return []

        found: list[dict[str, Any]] = []
        # Cancellation (the process being shut up mid-scan) derives from
        # BaseException, so it is deliberately not caught below: it leaves
        # `scanning` set, and that is precisely the case where BlueZ has to be
        # cleared on the way out. Every path that does return from here clears it.
        self.scanning = True
        try:
            raw = await self._discover(BleakScanner, timeout)
        except Exception as error:  # noqa: BLE001
            if "InProgress" not in str(error):
                self.scanning = False
                emit({"event": "state", "connected": False, "error": f"scan failed: {error}"})
                emit({"event": "scan_done", "count": 0})
                return []
            # The adapter is still discovering from a scan that never finished --
            # ours or another process's. Clear it and try once, rather than
            # telling the user to restart bluetoothd.
            log("warn", "adapter busy with an old discovery; clearing and retrying once")
            await self.stop_discovery()
            await asyncio.sleep(0.3)
            try:
                raw = await self._discover(BleakScanner, timeout)
            except Exception as retry_error:  # noqa: BLE001
                self.scanning = False
                emit({"event": "state", "connected": False, "error": f"scan failed: {retry_error}"})
                emit({"event": "scan_done", "count": 0})
                return []
        self.scanning = False

        for item in _iter_scan_results(raw):
            uuids = [str(u).lower() for u in item.get("service_uuids", [])]
            name = item.get("name") or ""
            has_nus = NUS_SERVICE_UUID in uuids
            # Filter on the service UUID first (stable). Name prefixes change:
            # the firmware advertises "Pi-XXXX" (BRIDGES.md).
            if not has_nus and not (self.args.name_prefix and name.startswith(self.args.name_prefix)):
                continue
            found.append({"address": item["address"], "name": name, "rssi": item.get("rssi")})

        for item in found:
            emit({"event": "scan_result", **item})
        emit({"event": "scan_done", "count": len(found)})
        if not found and not quiet:
            log(
                "info",
                "no NUS device found: wake the buddy (button press), check settings -> bluetooth, "
                "and on Linux make sure BlueZ is up and this process may access it",
            )
        return found

    async def release_link(self, target: str) -> None:
        """Ask BlueZ to drop a connection to `target`, whoever owns it.

        A connection belongs to the adapter, not to the process that opened it,
        and a connected peripheral stops advertising. So when another pi window
        holds the buddy it is not busy, it is unreachable, and retrying here can
        never win. bleak only closes its own connection, hence the helper.

        Best-effort by design: when nobody holds the link the call simply fails,
        which is the common case and not worth reporting as an error. Only a
        human pressing Enter in a pi window ends up here, so a takeover is
        always something the operator asked for.
        """
        if not BLUEZ_ADDRESS.match(target):
            # A name cannot be disconnected by address, and resolving it first
            # would mean scanning, which is the thing we are trying to avoid.
            return
        try:
            proc = await asyncio.create_subprocess_exec(
                "bluetoothctl",
                "--timeout",
                "5",
                "disconnect",
                target,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(proc.wait(), timeout=8)
        except Exception as error:  # noqa: BLE001 - a missing bluetoothctl is not fatal
            log("info", f"release_link({target}): {error}")

    async def stop_discovery(self) -> None:
        """Clear an adapter left in discovering state.

        BlueZ keeps `Discovering: yes` after the client that started it dies, and
        while it is set every later scan fails with org.bluez.Error.InProgress --
        for every process on the machine, including this one. It is not cleared
        by garbage collection, so any scan that ended abnormally has to clear it.
        """
        try:
            proc = await asyncio.create_subprocess_exec(
                "bluetoothctl",
                "--timeout",
                "5",
                "scan",
                "off",
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(proc.wait(), timeout=8)
        except Exception:  # noqa: BLE001 - best effort
            pass

    async def start_connection(self, target: Optional[str]) -> None:
        if self.connection_task and not self.connection_task.done():
            self.connection_task.cancel()
            try:
                await self.connection_task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self.connection_task = asyncio.create_task(self.connection_loop(target))

    async def connection_loop(self, target: Optional[str]) -> None:
        if self.mode == "null":
            emit({"event": "state", "connected": True, "address": "null", "name": "null transport"})
            return
        if self.mode == "simulate":
            assert self.fake is not None
            emit(
                {
                    "event": "state",
                    "connected": True,
                    "address": self.fake.address,
                    "name": self.fake.name,
                    "mtu": self.fake.mtu,
                    "secure": self.fake.secure,
                }
            )
            return
        backoff = 1.0
        while not self.closing:
            try:
                from bleak import BleakClient  # imported lazily: optional dependency
            except Exception as error:  # noqa: BLE001
                emit({"event": "state", "connected": False, "error": f"bleak unavailable: {error}"})
                return

            # bleak auto-connects to a registered device object on BlueZ.
            client = BleakClient(target, timeout=self.args.connect_timeout)
            try:
                async with client:
                    self.client = client
                    mtu = await read_mtu(client)
                    self.att_payload = max(MIN_ATT_PAYLOAD, (mtu or DEFAULT_MTU) - 3)
                    self.reported_write_gap = False
                    try:
                        await client.start_notify(NUS_TX_UUID, self.on_notify)
                    except Exception as error:  # noqa: BLE001
                        log("error", f"subscribe to TX characteristic failed: {error}")
                    emit(
                        {
                            "event": "state",
                            "connected": True,
                            "address": target,
                            "name": getattr(client, "_name", None) or None,
                            "mtu": mtu,
                            "secure": await link_secure(),
                        }
                    )
                    while not self.closing and client.is_connected:
                        await asyncio.sleep(0.2)
            except asyncio.CancelledError:
                raise
            except Exception as error:  # noqa: BLE001
                emit({"event": "state", "connected": False, "address": target, "error": str(error)})
            finally:
                self.client = None
                self.rx_buffer = b""

            if self.closing:
                break
            emit({"event": "state", "connected": False, "address": target})
            # We held the link, so the drop was ours to lose -- but the board
            # decides whether anyone gets to take it back. After a claim that landed
            # in another window, waiting IS the policy; retrying is what makes a
            # fight, because a reconnect attempt disconnects whoever currently holds
            # the radio. Checked after the backoff, so a loss that arrives during the
            # wait still stops the attempt after it.
            await asyncio.sleep(backoff)
            if not self.board.check():
                emit({"event": "claim_lost", "holder": self.board.beaten_by})
                log("info", "not reconnecting: another session touched the buddy more recently")
                break
            backoff = min(backoff * 2, 10.0)

    def on_notify(self, _handle: Any, data: bytearray) -> None:
        """TX notifications: reassemble lines at the LF boundary."""
        self.rx_buffer += bytes(data)
        if len(self.rx_buffer) > MAX_RX_BUFFER:
            log("warn", f"rx buffer overflow ({len(self.rx_buffer)} bytes); dropping")
            self.rx_buffer = b""
            return
        while b"\n" in self.rx_buffer:
            line, self.rx_buffer = self.rx_buffer.split(b"\n", 1)
            if not line.strip():
                continue
            parsed = _loads(line.decode("utf-8", errors="replace"))
            if parsed is None:
                log("warn", f"non-JSON from device: {line[:120]!r}")
                continue
            emit({"event": "line", "line": parsed})

    async def ble_write(self, payload: bytes) -> None:
        client = self.client
        if client is None:
            # Say so, in the one channel the bridge reads. A worker whose ATT channel
            # went away still answers `ping` and still accepts writes, so a bridge
            # watching only for link events can push snapshots at a pet it is not
            # attached to forever -- which is how a session ends up with a green
            # status light and approval prompts nobody there will ever see. BlueZ never
            # tells us the channel is gone; a write that could not land is the news.
            if not self.reported_write_gap:
                self.reported_write_gap = True
                log("warn", "write dropped: not connected")
                emit(
                    {
                        "event": "state",
                        "connected": False,
                        "address": self.target,
                        "error": "write dropped: not connected",
                    }
                )
            return
        payload = payload + b"\n"
        chunk = self.att_payload
        offset = 0
        while offset < len(payload):
            piece = payload[offset : offset + chunk]
            try:
                # Write-with-response: each ATT write is confirmed, which is what
                # the device's 2048-byte ring needs.
                await client.write_gatt_char(NUS_RX_UUID, piece, response=True)
                offset += len(piece)
            except Exception as error:  # noqa: BLE001
                if chunk > MIN_ATT_PAYLOAD:
                    chunk = MIN_ATT_PAYLOAD
                    log("warn", f"write failed ({error}); retrying at {chunk} byte chunks")
                    continue
                emit({"event": "state", "connected": False, "error": f"write failed: {error}"})
                return

    async def teardown(self) -> None:
        self.closing = True
        # Deliberately no `board.retire()` here. The stamp means "a human asked for
        # the buddy in this session", which outlives a worker: this session may be
        # reconnecting in a second, and a worker that deleted its own way back in on
        # teardown would leave the bridge standing down over a pet nobody holds.
        if self.connection_task and not self.connection_task.done():
            self.connection_task.cancel()
            try:
                await self.connection_task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        client = self.client
        if client is not None:
            try:
                if client.is_connected:
                    await client.disconnect()
            except Exception:  # noqa: BLE001
                pass


async def read_mtu(client: Any) -> Optional[int]:
    """Cross-platform MTU: bleak has no single API for it."""
    provider = getattr(client, "mtu_provider", None)
    if provider is not None:
        try:
            value = await provider.read()
            if isinstance(value, int) and value >= 23:
                return value
        except Exception:  # noqa: BLE001
            pass
    for attribute in ("mtu_gatt", "mtu"):
        value = getattr(client, attribute, None)
        if isinstance(value, int) and value >= 23:
            return value
    return None


async def link_secure() -> Optional[bool]:
    """Best-effort "is the link encrypted" for the status ack's sec field.

    bleak reports pairing state differently per backend; the firmware's own
    status ack carries the authoritative `sec`, so None is fine.
    """
    return None


def _loads(text: Any) -> Optional[dict[str, Any]]:
    if isinstance(text, dict):
        return text
    try:
        parsed = json.loads(text)
    except Exception:  # noqa: BLE001
        return None
    return parsed if isinstance(parsed, dict) else None


def _iter_scan_results(raw: Any):
    """Normalise bleak's two discover() return shapes into plain dicts."""
    if raw is None:
        return
    items: list[Any]
    if isinstance(raw, dict):
        items = list(raw.values())
    else:
        items = list(raw)
    for item in items:
        # return_adv=True -> (BLEDevice, AdvertisementData)
        if isinstance(item, tuple) and len(item) == 2:
            device, adv = item
            yield {
                "address": getattr(device, "address", str(device)),
                "name": getattr(adv, "local_name", None) or getattr(device, "name", None) or "",
                "rssi": getattr(adv, "rssi", None),
                "service_uuids": list(getattr(adv, "service_uuids", []) or []),
            }
        else:
            # Plain dict (a replayed scan, or a bleak version that hands back
            # mappings): attribute access would silently yield empty names.
            if isinstance(item, dict):
                yield {
                    "address": str(item.get("address", item)),
                    "name": item.get("name") or item.get("local_name") or "",
                    "rssi": item.get("rssi"),
                    "service_uuids": [str(u) for u in item.get("service_uuids") or []],
                }
                continue
            yield {
                "address": getattr(item, "address", str(item)),
                "name": getattr(item, "name", None) or "",
                "rssi": getattr(item, "rssi", None),
                "service_uuids": [],
            }


# ---------------------------------------------------------------------------
# stdin reader / main
# ---------------------------------------------------------------------------


async def stdin_loop(worker: Worker) -> None:
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=1024 * 1024)
    try:
        await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    except (ValueError, OSError) as error:
        log("error", f"cannot read stdin: {error}")
        return
    while not worker.closing:
        try:
            line = await reader.readline()
        except (asyncio.LimitOverrunError, ValueError):
            log("warn", "oversized control line; skipping")
            continue
        if not line:
            break  # bridge closed the pipe: exit so we never leak a process
        text = line.decode("utf-8", errors="replace").strip()
        if not text:
            continue
        record = _loads(text)
        if record is None:
            log("warn", f"malformed control line: {text[:120]!r}")
            continue
        try:
            await worker.handle_command(record)
        except SystemExit:
            raise
        except Exception as error:  # noqa: BLE001
            log("error", f"command failed: {error}")
    worker.closing = True
    await worker.teardown()
    raise SystemExit(0)


def _env_float(name: str, fallback: float) -> float:
    """A malformed env var must not crash a worker that is otherwise fine."""
    try:
        return float(os.environ.get(name, ""))
    except ValueError:
        return fallback


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="BLE worker for the pi Buddy bridge")
    parser.add_argument("--mode", choices=["ble", "simulate", "null"], default=os.environ.get("PI_BUDDY_MODE", "ble"))
    parser.add_argument("--target", default=os.environ.get("PI_BUDDY_DEVICE"), help="device address to connect to")
    parser.add_argument("--scan-timeout", type=float, default=8.0)
    parser.add_argument("--connect-timeout", type=float, default=20.0)
    parser.add_argument("--name-prefix", default=os.environ.get("PI_BUDDY_NAME_PREFIX", ""), help="accept devices whose advertised name starts with this")
    parser.add_argument(
        "--auto-answer",
        choices=["once", "deny"],
        default=os.environ.get("PI_BUDDY_AUTO_ANSWER") or None,
        help="simulate: answer prompts automatically (env PI_BUDDY_AUTO_ANSWER)",
    )
    parser.add_argument(
        "--auto-delay",
        type=float,
        default=_env_float("PI_BUDDY_AUTO_DELAY", 0.2),
        help="simulate: seconds before an auto-answer (env PI_BUDDY_AUTO_DELAY)",
    )
    parser.add_argument("--once", action="store_true", help="scan, print results, exit")
    return parser.parse_args(argv)


async def amain(args: argparse.Namespace) -> None:
    worker = Worker(args.mode, args)
    emit({"event": "ready", "bleak": bleak_available(), "mode": args.mode, "pid": os.getpid()})
    if args.once:
        await worker.scan(args.scan_timeout)
        return
    # Dying on SIGTERM was leaving the radio in whatever state the worker was in:
    # a scan that never finished pins `Discovering: yes` on the adapter until
    # bluetoothd is restarted, and a connection is dropped without a Disconnect.
    # So the shutdown path is awaited, not assumed.
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError, ValueError):
            pass  # platforms without signal handling in asyncio: rely on EOF
    runner = asyncio.create_task(stdin_loop(worker))
    stopper = asyncio.create_task(stop.wait())
    try:
        await asyncio.wait({runner, stopper}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        stopper.cancel()
        if runner.done():
            try:
                await runner  # surface a real stdin_loop failure
            except SystemExit:
                pass  # the "close" op's normal way out
        else:
            runner.cancel()
        await worker.teardown()
        if worker.scanning:
            # Only a scan that never completed leaves the adapter pinned, so the
            # common shutdown spawns nothing.
            await worker.stop_discovery()


def bleak_available() -> bool:
    try:
        import bleak  # noqa: F401
    except Exception:  # noqa: BLE001
        return False
    return True


def main() -> None:
    args = parse_args()
    try:
        asyncio.run(amain(args))
    except (KeyboardInterrupt, SystemExit):
        pass


if __name__ == "__main__":
    main()
