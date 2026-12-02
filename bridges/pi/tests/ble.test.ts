/**
 * The BlueZ transport, with BlueZ replaced.
 *
 * Nothing here touches a radio or a system bus: `FakeBluez` is an object tree that
 * answers method calls and emits the signals the real adapter emits, which is the
 * only way the parts worth testing get tested at all -- that a link is only
 * reported up once it is actually up, that a line split across two notifications
 * is still one line, that a claim disconnects whoever holds the buddy first, and
 * that a reconnect stops when another window's stamp is the newer one.
 *
 * Run: node --test bridges/pi/tests/ble.test.ts
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import type { BusRequest, BusReply, BleBus, BusSignal } from "../ble.ts";
import { BluezTransport, devicePath } from "../ble.ts";
import { ClaimBoard } from "../claims.ts";

const NUS = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const TX = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
const RX = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
const OTHER = "12345678-1234-5678-1234-567812345678";

const ADDRESS = "08:AA:F2:43:78:AE";
const PEER = devicePath(ADDRESS);

interface FakeDevice {
  address: string;
  name: string;
  serviceUuid: string;
  connected: boolean;
  mtu: number;
}

/** A system bus that owns one adapter, answers like BlueZ, and keeps no state we did not ask for. */
class FakeBluez implements BleBus {
  devices = new Map<string, FakeDevice>();
  calls: string[] = [];
  writes: Buffer[] = [];
  notifications = 0;
  connectError?: string;
  /** GetManagedObjects serves this verbatim when set (see tests/fixtures/). */
  recorded?: unknown;
  /** Fail the first N writes, then succeed: how an MTU too big for the stack looks. */
  failWrites = 0;
  /** Hold every reply: how a wedged adapter looks. */
  silent = false;
  private listeners: Array<(signal: BusSignal) => void> = [];
  private replyHandlers = new Map<string, (request: BusRequest) => BusReply | undefined>();

  constructor(devices: FakeDevice[] = []) {
    for (const device of devices) this.devices.set(device.address, device);
  }

  addDevice(device: Partial<FakeDevice> & { address: string }): void {
    this.devices.set(device.address, {
      name: device.address,
      serviceUuid: NUS,
      connected: false,
      mtu: 23,
      ...device,
    });
  }

  connect(): Promise<void> {
    this.calls.push("connect");
    this.busOpen = true;
    return Promise.resolve();
  }

  closed = false;
  /** False after close(): a dead socket must not answer calls. */
  busOpen = true;
  /** Write instrumentation: how many calls were outstanding, and how many overlapped. */
  inFlight = 0;
  overlaps = 0;
  writeDelayMs = 0;
  /** Fail writes with InProgress instead of "too large". */
  busyWrites = false;
  close(): void {
    this.closed = true;
    this.busOpen = false;
  }

  private busListeners: Array<() => void> = [];

  disconnected(listener: () => void): () => void {
    this.busListeners.push(listener);
    return () => {
      this.busListeners = this.busListeners.filter((item) => item !== listener);
    };
  }

  /**
   * bluetoothd restarted: the socket went away and the match rule went with it, but
   * nothing told the client to stop believing its own link.
   */
  loseBus(): void {
    this.busOpen = false;
    for (const listener of [...this.busListeners]) listener();
  }

  matches: string[] = [];
  addMatch(rule: string): Promise<void> {
    this.matches.push(rule);
    return Promise.resolve();
  }

  signals(listener: (signal: BusSignal) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((item) => item !== listener);
    };
  }

  emit(signal: BusSignal): void {
    for (const listener of [...this.listeners]) listener(signal);
  }

  /** A notification on the TX characteristic: what the pet said. */
  notify(text: string, fragments = 1): void {
    const bytes = Buffer.from(text, "utf8");
    const size = Math.ceil(bytes.length / Math.max(1, fragments));
    for (let at = 0; at < bytes.length; at += size) {
      this.notifications += 1;
      this.emit({
        path: `${PEER}/service0028/char0029`,
        interface: "org.freedesktop.DBus.Properties",
        member: "PropertiesChanged",
        body: ["org.bluez.GattCharacteristic1", { Value: bytes.subarray(at, at + size) }, []],
      });
    }
  }

  /** The adapter noticing the link went away. */
  dropLink(address = ADDRESS): void {
    const device = this.devices.get(address);
    if (!device) return;
    device.connected = false;
    this.emit({
      path: devicePath(address),
      interface: "org.freedesktop.DBus.Properties",
      member: "PropertiesChanged",
      body: ["org.bluez.Device1", { Connected: false }, []],
    });
  }

  /** The ATT exchange finishing after the connect: BlueZ says what the MTU turned out
   * to be, and a transport that latched the value it read at connect is still writing
   * 20-byte pieces over a link that now carries 514. */
  negotiateMtu(mtu: number, address = ADDRESS): void {
    const device = this.devices.get(address);
    if (!device) return;
    device.mtu = mtu;
    this.emit({
      path: `${devicePath(address)}/service0028/char0029`,
      interface: "org.freedesktop.DBus.Properties",
      member: "PropertiesChanged",
      body: ["org.bluez.GattCharacteristic1", { MTU: mtu }, []],
    });
  }

  /** A device BlueZ forgot entirely: the other way a link's end is announced. */
  removeDevice(address = ADDRESS): void {
    this.devices.delete(address);
    this.emit({
      path: devicePath(address),
      interface: "org.freedesktop.DBus.ObjectManager",
      member: "InterfacesRemoved",
      body: [devicePath(address), ["org.bluez.Device1"]],
    });
  }

  /** The way a rival process would take the link: BlueZ drops it and reconnects. */
  takenByRival(address = ADDRESS): void {
    this.dropLink(address);
    const device = this.devices.get(address);
    if (device) device.connected = true;
  }

  onRequest(member: string, handler: (request: BusRequest) => BusReply | undefined): void {
    this.replyHandlers.set(member, handler);
  }

  async call(request: BusRequest): Promise<BusReply> {
    this.calls.push(`${request.interface}.${request.member}`);
    if (!this.busOpen) throw new Error("dbus: not connected");
    if (this.silent) return new Promise<BusReply>(() => {});
    const handler = this.replyHandlers.get(request.member);
    if (handler) {
      const handled = handler(request);
      if (handled) return handled;
    }
    if (request.interface === "org.freedesktop.DBus.ObjectManager") return { body: [this.tree()] };
    if (request.member === "Get") return { body: [this.property(request.args?.[1] as string, request.path)] };
    if (request.member === "Connect") {
      if (this.connectError) throw new Error(this.connectError);
      const device = this.deviceFor(request.path);
      if (!device) throw new Error("org.bluez.Error.NoSuchDevice: No such device");
      device.connected = true;
      return { body: [] };
    }
    if (request.member === "Disconnect") {
      const device = this.deviceFor(request.path);
      if (device) device.connected = false;
      else throw new Error("org.bluez.Error.NotConnected: Not connected");
      return { body: [] };
    }
    if (request.member === "StartNotify") return { body: [] };
    if (request.member === "WriteValue") {
      // Overlap detector: a second write started while one is outstanding is the
      // race that costs a real link `org.bluez.Error.InProgress`.
      if (this.inFlight > 0) this.overlaps += 1;
      this.inFlight += 1;
      if (this.failWrites > 0) {
        this.failWrites -= 1;
        this.inFlight -= 1;
        throw new Error(this.busyWrites ? "org.bluez.Error.InProgress: Operation already in progress" : "org.bluez.Error.NotPermitted: Message too large");
      }
      this.writes.push(Buffer.from(request.args?.[0] as Buffer));
      await (this.writeDelayMs ? wait(this.writeDelayMs) : Promise.resolve());
      this.inFlight -= 1;
      return { body: [] };
    }
    if (request.member === "StartDiscovery" || request.member === "StopDiscovery") return { body: [] };
    throw new Error(`unhandled call: ${request.member}`);
  }

  private deviceFor(path: string): FakeDevice | undefined {
    for (const device of this.devices.values()) {
      if (devicePath(device.address) === path) return device;
    }
    return undefined;
  }

  private property(name: string, path: string): unknown {
    // BlueZ answers `Connected` on a device path, and the transport now asks before it
    // disconnects anybody -- a fake that said nothing about it would hide that decision.
    if (name === "Connected") {
      const device = this.deviceFor(path);
      return device ? device.connected : undefined;
    }
    if (name !== "MTU") return undefined;
    // MTU is per characteristic, and the transport reads it off the TX char.
    for (const device of this.devices.values()) {
      if (path.startsWith(devicePath(device.address))) return device.mtu;
    }
    return 23;
  }

  /** BlueZ's whole tree in one reply: every device, service and characteristic. */
  private tree(): Record<string, Record<string, Record<string, unknown>>> {
    // A recorded tree wins when a test supplies one: the shape of the real thing
    // is the assertion, and a fake invented from memory is worth nothing here.
    if (this.recorded) return this.recorded as never;
    const objects: Record<string, Record<string, Record<string, unknown>>> = {};
    for (const device of this.devices.values()) {
      const peer = devicePath(device.address);
      const service = `${peer}/service0028`;
      objects[peer] = {
        "org.bluez.Device1": {
          Address: device.address,
          Name: device.name,
          Connected: device.connected,
          UUIDs: [device.serviceUuid],
        },
      };
      objects[service] = {
        // `Device`, not `Service`: this is what current BlueZ puts on a
        // GattService1, and the shape is recorded for real in
        // tests/fixtures/bluez_gatt_tree.json. A fake that names it the other way
        // hides exactly one kind of bug -- the one that only happens on hardware.
        "org.bluez.GattService1": { UUID: device.serviceUuid, Device: peer, Primary: true },
      };
      objects[`${service}/char0029`] = {
        "org.bluez.GattCharacteristic1": { UUID: TX, Service: service, Flags: ["notify"] },
      };
      objects[`${service}/char002c`] = {
        "org.bluez.GattCharacteristic1": { UUID: RX, Service: service, Flags: ["write"] },
      };
    }
    return objects;
  }
}

function board(): ClaimBoard {
  return new ClaimBoard({
    dir: mkdtempSync(join(tmpdir(), "ble-board-")),
    isAlive: () => true,
    maskTtlMs: 60_000,
  });
}

/** The same board as another session: the only channel between two windows. */
function otherWindow(ours: ClaimBoard): ClaimBoard {
  return new ClaimBoard({ dir: ours.dirPath, pid: 999_999, isAlive: () => true, maskTtlMs: 60_000 });
}

function harness(
  devices: Array<Partial<FakeDevice> & { address: string }> = [{ address: ADDRESS, name: "Pi-99FE" }],
  options: { wireLogPath?: string; pid?: number; dialBudgetMs?: number } = {},
): { bus: FakeBluez; transport: BluezTransport; events: any[]; board: ClaimBoard } {
  const bus = new FakeBluez();
  for (const device of devices) bus.addDevice(device);
  const claims = board();
  const transport = new BluezTransport({
    bus,
    board: claims,
    connectTimeoutMs: 250,
    scanTimeoutMs: 20,
    dialBudgetMs: options.dialBudgetMs,
    wireLogPath: options.wireLogPath,
  });
  const events: any[] = [];
  transport.subscribe((event) => events.push(event));
  open.push(transport);
  return { bus, transport, events, board: claims };
}

// A transport left running is a reconnect loop holding the process open, and a
// test suite that never exits is read as a hang rather than as a result.
const open: BluezTransport[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((transport) => transport.close().catch(() => undefined)));
});

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = (events: any[]): Array<Record<string, unknown>> =>
  events.filter((event) => event.type === "line").map((event) => event.line);

test("the tree BlueZ actually publishes is the tree we parse", async () => {
  // Recorded from a live adapter with the buddy bonded (see the fixture file),
  // because the alternative is finding out on someone's hardware that a property
  // was named the other way round. If this test ever fails, the transport is
  // blind on real radios and no other test here will say so.
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/bluez_gatt_tree.json", import.meta.url), "utf8"),
  ) as Record<string, Record<string, Record<string, unknown>>>;
  const bus = new FakeBluez();
  bus.recorded = fixture;
  bus.addDevice({ address: ADDRESS, name: "Pi-99FE" });
  const claims = board();
  const transport = new BluezTransport({ bus, board: claims, connectTimeoutMs: 250 });
  open.push(transport);
  await transport.connect(ADDRESS);
  assert.equal(transport.state.connected, true);
  assert.equal(transport.state.name, "Pi-99FE");
  assert.ok(
    bus.calls.includes("org.bluez.GattCharacteristic1.StartNotify"),
    "the TX characteristic at char0029 has to be found in the recorded tree",
  );
});

test("two writes in one tick do not overlap on the ATT channel", async () => {
  // A snapshot and a keepalive landing in the same millisecond is normal. Two
  // WriteValue calls in flight is not: BlueZ rejects the second, and a bridge that
  // treats that as a dead link will spend the session reconnecting.
  const { bus, transport, events } = harness();
  bus.writeDelayMs = 15;
  await transport.connect(ADDRESS);
  transport.write('{"cmd":"snapshot","a":1}');
  transport.write('{"cmd":"snapshot","a":2}');
  transport.write('{"cmd":"snapshot","a":3}');
  await wait(120);
  assert.equal(bus.overlaps, 0, "writes have to queue, not race");
  // Six calls, not three: a 23-byte MTU means a 24-byte frame arrives in pieces.
  // What matters is the concatenation and the ordering.
  assert.equal(
    Buffer.concat(bus.writes).toString("utf8"),
    '{"cmd":"snapshot","a":1}\n{"cmd":"snapshot","a":2}\n{"cmd":"snapshot","a":3}\n',
  );
  assert.ok(!events.some((event) => event.type === "state" && event.state.connected === false), "a busy radio is not a disconnected one");
});

test("a busy ATT channel is waited out, not reported as a failed link", async () => {
  const { bus, transport, events } = harness();
  await transport.connect(ADDRESS);
  bus.busyWrites = true;
  bus.failWrites = 3;
  transport.write('{"cmd":"keepalive"}');
  await wait(80);
  assert.equal(transport.state.connected, true, "InProgress must not end the link");
  assert.ok(!events.some((event) => event.type === "state" && event.state.error === undefined && event.state.connected === false));
  await wait(500);
  assert.ok(bus.writes.length >= 1, "the frame has to go out once the channel frees");
  assert.equal(Buffer.concat(bus.writes).toString("utf8"), '{"cmd":"keepalive"}\n', "and go out exactly once");
});

test("a transport that was closed can be started again", async () => {
  // The reclaim path closes the link and opens it again seconds later. A start()
  // memoised over a dead socket turns that into a buddy that never comes back.
  const { bus, transport } = harness();
  await transport.connect(ADDRESS);
  await transport.close();
  assert.equal(bus.closed, true);
  await transport.start();
  await transport.connect(ADDRESS);
  assert.equal(transport.state.connected, true, "close is not permanent");
});

test("start registers for signals before anything else happens", async () => {
  const { bus, transport } = harness();
  await transport.start();
  assert.deepEqual(bus.calls, ["connect"]);
  assert.equal(bus.matches.length, 1, "a client with no match rule receives nothing at all");
  assert.match(bus.matches[0], /sender='org\.bluez'/);
});

test("connect resolves with the device identity and subscribes to notifications", async () => {
  const { bus, transport } = harness();
  await transport.connect(ADDRESS);
  assert.equal(transport.state.connected, true);
  assert.equal(transport.state.address, ADDRESS);
  assert.equal(transport.state.name, "Pi-99FE");
  assert.ok(bus.calls.includes("org.bluez.GattCharacteristic1.StartNotify"));
});

test("no matching device is a failed connect, not a hanging one", async () => {
  const { transport } = harness([]);
  await assert.rejects(() => transport.connect(ADDRESS), /no buddy device found|no BlueZ device/);
});

test("a bus that died under us is redialed, not reported as a missing buddy", async () => {
  const { bus, transport, events } = harness();
  await transport.connect(ADDRESS);
  bus.loseBus();
  await wait(80);
  assert.ok(
    events.some((event) => event.type === "log" && /dbus connection lost/.test(event.message)),
    "the human needs to know the radio was not the problem",
  );
  assert.equal(transport.state.connected, true, "the buddy never left the room; the socket did");
  assert.equal(bus.calls.filter((call) => call === "connect").length, 2, "and the next attempt goes to a fresh connection");
  assert.equal(bus.matches.length, 2, "a match rule belongs to a connection, so it has to go back up");
});

test("a device without the Nordic UART service is refused by name", async () => {
  const { transport } = harness([{ address: ADDRESS, name: "Headphones", serviceUuid: OTHER }]);
  await assert.rejects(() => transport.connect(ADDRESS), /no Nordic UART service/);
});

test("a second connect on a live link is free", async () => {
  const { bus, transport } = harness();
  await transport.connect(ADDRESS);
  const before = bus.calls.length;
  await transport.connect(ADDRESS);
  assert.equal(bus.calls.length, before, "connecting an already-connected link should send nothing");
});

test("close rejects a connect that is still in flight", async () => {
  const { bus, transport } = harness();
  bus.silent = true;
  const pending = transport.connect(ADDRESS);
  await wait(5);
  await transport.close();
  await assert.rejects(() => pending, /transport closed/);
});

test("a connect that never answers times out instead of waiting forever", async () => {
  const { bus, transport } = harness();
  bus.silent = true;
  await assert.rejects(() => transport.connect(ADDRESS), /no link/);
});

test("writes land on the RX characteristic with a trailing newline", async () => {
  const { bus, transport } = harness();
  await transport.connect(ADDRESS);
  transport.write(JSON.stringify({ cmd: "status" }));
  await wait(20);
  assert.equal(bus.writes.length, 1);
  assert.equal(bus.writes[0].toString("utf8"), '{"cmd":"status"}\n');
});

test("notifications are reassembled at the newline, not at the fragment", async () => {
  const { bus, transport, events } = harness();
  await transport.connect(ADDRESS);
  const payload = JSON.stringify({ ack: "status", ok: true, data: { name: "Buddy" } });
  // The way a real ack arrives: one notification ends mid-object and the next
  // finishes it. A transport that parsed each fragment would see two errors.
  bus.notify(payload.slice(0, 20), 1);
  await wait(5);
  assert.equal(lines(events).length, 0, "a partial line must not be emitted");
  bus.notify(payload.slice(20) + "\n", 1);
  await wait(20);
  assert.deepEqual(lines(events), [JSON.parse(payload)]);
});

test("two lines in one notification are two lines", async () => {
  const { bus, transport, events } = harness();
  await transport.connect(ADDRESS);
  bus.notify('{"ack":"a"}\n{"ack":"b"}\n');
  await wait(20);
  assert.deepEqual(lines(events).map((line) => line.ack), ["a", "b"]);
});

test("a device that never sends a newline is stopped at the buffer ceiling", async () => {
  const { bus, transport, events } = harness();
  await transport.connect(ADDRESS);
  for (let i = 0; i < 40; i += 1) bus.notify("x".repeat(200));
  await wait(30);
  assert.ok(
    events.some((event) => event.type === "log" && /overflow/.test(event.message)),
    "the ceiling has to be reported, or a stuck device looks like a quiet one",
  );
  assert.equal(linesFrom(events).length, 0);
});

test("a write that the stack refuses is retried at 20-byte chunks", async () => {
  // A link negotiated at MTU 185, so the first write is 182-byte pieces and the
  // fallback to 20 is visible: a stack that rejects them is exactly what a device
  // that never negotiated has, and the frame still has to arrive.
  const { bus, transport } = harness([{ address: ADDRESS, name: "Pi-99FE", mtu: 185 }]);
  await transport.connect(ADDRESS);
  bus.failWrites = 1;
  transport.write(JSON.stringify({ cmd: "speak", text: "hello".repeat(30) }));
  await wait(60);
  assert.ok(bus.writes.length >= 2, `expected a retry in pieces, got ${bus.writes.length} write(s)`);
  assert.ok(
    bus.writes.every((piece) => piece.length <= 20),
    "every piece after the fallback must fit the minimum ATT payload",
  );
  assert.ok(
    Buffer.concat(bus.writes).toString("utf8").startsWith('{"cmd":"speak"'),
    "the retry has to resume the frame, not restart it mid-way",
  );
});

test("a write with no link is reported once, not once per keepalive", async () => {
  const { transport, events } = harness();
  await transport.start();
  transport.write('{"cmd":"snapshot"}');
  transport.write('{"cmd":"snapshot"}');
  transport.write('{"cmd":"snapshot"}');
  await wait(20);
  const warnings = events.filter((event) => event.type === "log" && /not connected/.test(event.message));
  assert.equal(warnings.length, 1);
  const failed = events.filter((event) => event.type === "state" && event.state.error === "write dropped: not connected");
  assert.equal(failed.length, 1, "the bridge reacts to the state edge, so it must be a single edge");
});

test("a dropped link is re-taken, and the pet comes back on its own", async () => {
  const { bus, transport, events } = harness();
  await transport.connect(ADDRESS);
  bus.dropLink();
  await wait(20);
  assert.ok(
    events.some((event) => event.type === "state" && event.state.connected === false),
    "the drop has to be reported before the recovery",
  );
  await wait(1_200);
  assert.equal(transport.state.connected, true, "a link that fell should come back without a keystroke");
});

test("a rival's claim stops the reconnect, and says so", async () => {
  const { bus, transport, events, board: ours } = harness();
  await transport.connect(ADDRESS);
  // A human asked for the buddy here a minute ago, and in the other window a moment
  // ago: the buddy belongs there now, and a reconnect from here would steal it back
  // without anyone asking. Note the stamp is made here rather than by the connect
  // above -- the transport does not stamp, on purpose (see the reconnect test).
  ours.touch();
  utimesSync(ours.pathFor(), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const rival = new ClaimBoard({
    dir: ours.dirPath,
    pid: 999_999,
    isAlive: () => true,
    maskTtlMs: 60_000,
  });
  rival.touch();
  const before = bus.calls.filter((call) => call.endsWith("Device1.Connect")).length;
  bus.dropLink();
  await wait(1_200);
  const lost = events.find((event) => event.type === "claim_lost");
  assert.ok(lost, "a claim lost to another window must be reported, not silently retried");
  assert.equal(transport.state.connected, false);
  assert.equal(
    bus.calls.filter((call) => call.endsWith("Device1.Connect")).length,
    before,
    "standing down means not reaching for the radio again",
  );
});

test("claiming disconnects whoever holds the link before reconnecting", async () => {
  const { bus, transport } = harness([{ address: ADDRESS, name: "Pi-99FE", connected: true }]);
  await transport.claim(ADDRESS);
  const order = bus.calls.map((call) => call.split(".").pop());
  assert.ok(order.indexOf("Disconnect") >= 0, "a claim has to release the rival's link first");
  assert.ok(order.indexOf("Disconnect") < order.indexOf("Connect"), "release, then take");
  assert.equal(transport.state.connected, true);
});

test("a buddy that holds no link is not hung up on to claim it", async () => {
  // The storm's other half: a session whose buddy is unreachable issues a claim on every
  // gated tool call, and every claim used to begin with a `Disconnect` for a device that
  // was connected to nobody. BlueZ says so for one property read.
  const { bus, transport } = harness([{ address: ADDRESS, name: "Pi-99FE", connected: false }]);
  await transport.claim(ADDRESS);
  assert.equal(
    bus.calls.filter((call) => call.endsWith("Device1.Disconnect")).length,
    0,
    "nothing was connected, so there was nothing to release",
  );
  assert.ok(
    bus.calls.some((call) => call.endsWith("Device1.Connect")),
    "the claim itself still goes ahead",
  );
  await transport.close();
});

test("scan returns only buddies, by service UUID", async () => {
  const { transport } = harness([
    { address: ADDRESS, name: "Pi-99FE" },
    { address: "11:22:33:44:55:66", name: "Bose QC", serviceUuid: OTHER },
  ]);
  const results = await transport.scan(10);
  assert.equal(results.length, 1);
  assert.equal(results[0].address, ADDRESS);
});

test("an adapter left discovering by a dead process is cleared and retried once", async () => {
  const { bus, transport, events } = harness();
  let attempts = 0;
  bus.onRequest("StartDiscovery", () => {
    attempts += 1;
    if (attempts === 1) throw new Error("org.bluez.Error.InProgress: Operation already in progress");
    return undefined;
  });
  await transport.scan(10);
  assert.equal(attempts, 2, "an InProgress adapter should be cleared and asked again");
  assert.ok(bus.calls.includes("org.bluez.Adapter1.StopDiscovery"));
  assert.ok(events.some((event) => event.type === "log" && /old discovery/.test(event.message)));
});

test("the wire log holds both directions, for the bug report that arrives tomorrow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ble-wire-"));
  const path = join(dir, "wire.log");
  const { bus, transport } = harness([{ address: ADDRESS, name: "Pi-99FE" }], { wireLogPath: path });
  await transport.connect(ADDRESS);
  transport.write('{"cmd":"status"}');
  await wait(20);
  bus.notify('{"ack":"status","ok":true}\n');
  await wait(20);
  const log = readFileSync(path, "utf8");
  assert.match(log, /tx \{"cmd":"status"\}/);
  assert.match(log, /rx \{"ack":"status","ok":true\}/);
});

// Lines only, out of the mixed event stream a transport produces.
function linesFrom(events: Array<Record<string, any>>): Array<Record<string, unknown>> {
  return events.filter((event) => event.type === "line").map((event) => event.line);
}

test("a reconnect does not re-date the claim, so a keystroke still outranks it", async () => {
  // A claim is derived from the board, and the board moves when a human decides
  // something -- not when a radio gets around to it. A transport that stamped as it
  // dialed would find itself the newest claim on every retry, and two windows doing
  // that is exactly the nine-hand-overs-in-56-seconds livelock this replaced: both
  // sides forever re-awarding themselves the buddy between looks. Pinned at the only
  // place it can be, because every other assertion about a reconnect passes either way.
  const { bus, transport, board: ours } = harness();
  ours.touch(); // the human's Enter, some time ago
  const stamped = statSync(ours.pathFor()).mtimeMs;
  await transport.claim(ADDRESS);
  assert.equal(statSync(ours.pathFor()).mtimeMs, stamped, "a claim moves no date");
  bus.dropLink();
  await wait(1_300);
  assert.equal(transport.state.connected, true, "the link came back on its own");
  assert.equal(statSync(ours.pathFor()).mtimeMs, stamped, "without dating a new claim as it did");
  // And that is what keeps a window the human has moved to ahead of us: had the redial
  // stamped, this next keystroke would have had to beat a timestamp from the radio.
  const rival = otherWindow(ours);
  rival.touch();
  assert.equal(ours.check().allowed, false, "one keystroke elsewhere still wins");
});

test("a link that negotiates its MTU after connect writes in bigger pieces", async () => {
  // The first read of MTU is 23 because the exchange has not happened yet -- it is not
  // a wrong answer, it is an early one. The bug is treating it as final: a 300-byte
  // command is fifteen ATT round trips at 20 bytes, one at 514, and every animation
  // frame the pet is sent pays the difference.
  const { bus, transport } = harness();
  await transport.connect(ADDRESS);
  assert.equal(transport.state.mtu, 23);
  const payload = JSON.stringify({ cmd: "file", t: "a".repeat(300) });
  transport.write(payload);
  await wait(50);
  const small = bus.writes.length;
  assert.ok(small > 5, `23-byte MTU means many pieces, got ${small}`);

  bus.writes.length = 0;
  bus.negotiateMtu(517);
  await wait(20);
  assert.equal(transport.state.mtu, 517, "the state keeps the truth the link ended on");
  transport.write(payload);
  await wait(50);
  assert.equal(bus.writes.length, 1, "one piece once the link is wide");
  assert.equal(Buffer.concat(bus.writes).toString(), payload + "\n");
});

test("a buddy that will not answer is left alone, in one sentence", async () => {
  // The retry ladder doubles to fifteen seconds, which is right for a buddy that
  // is asleep and wrong for a host that is powered off: the loop would be asking
  // until the process exits. So there is a budget, and spending it is a decision
  // with a sentence attached, not a silence.
  const { bus, transport, events } = harness([{ address: ADDRESS, name: "Pi-99FE" }], { dialBudgetMs: 1_200 });
  bus.connectError = "Host is not reachable";
  await transport.claim(ADDRESS).catch(() => undefined);
  const dials = () => bus.calls.filter((c) => c === "org.bluez.Device1.Connect").length;
  // The ladder is 1s then 2s, so a 1.2s budget buys exactly two attempts: the second
  // is still inside the budget, the third is not.
  await wait(3_400);
  assert.equal(dials(), 2);
  const gaveUp = events.filter((e) => e.type === "log" && /did not answer in \d+s; press Enter/.test(e.message ?? ""));
  assert.equal(gaveUp.length, 1, `exactly one sentence, saw ${JSON.stringify(gaveUp)}`);
  assert.match(transport.state.error ?? "", /not reachable after \d+s/);
  const stopped = dials();
  await wait(700);
  assert.equal(dials(), stopped, "giving up has to mean giving up");
});

test("Enter starts the budget over, because the human has news the loop does not", async () => {
  const { bus, transport } = harness([{ address: ADDRESS, name: "Pi-99FE" }], { dialBudgetMs: 200 });
  bus.connectError = "Host is not reachable";
  await transport.claim(ADDRESS).catch(() => undefined);
  await wait(1_500);
  const stopped = bus.calls.filter((c) => c === "org.bluez.Device1.Connect").length;
  bus.connectError = undefined;
  await transport.claim(ADDRESS);
  assert.equal(transport.state.connected, true);
  assert.ok(
    bus.calls.filter((c) => c === "org.bluez.Device1.Connect").length > stopped,
    "a claim after giving up must actually dial again",
  );
});

test("a pairing this host is not allowed to finish stops the dialing", async () => {
  // The stale-bond case as it looks from the desk: the panel threw away its key,
  // BlueZ is refused the instant pairing starts, and the board prints a six-digit
  // passkey over and over to nobody. Almost every other link failure is worth
  // retrying; this one *is* the loop, and only a human with bluetoothctl ends it.
  const { bus, transport, events } = harness([{ address: ADDRESS, name: "Pi-99FE" }], { dialBudgetMs: 60_000 });
  bus.connectError = "org.bluez.Error.AuthenticationFailed: Authentication failed";
  await transport.claim(ADDRESS).catch(() => undefined);
  const dials = () => bus.calls.filter((c) => c === "org.bluez.Device1.Connect").length;
  assert.equal(dials(), 1, "one attempt -- a budget of a minute does not buy a second");
  const stale = events.filter((e) => e.type === "bond_stale");
  assert.equal(stale.length, 1);
  assert.equal(stale[0].address, ADDRESS);
  const errors = events.filter((e) => e.type === "log" && e.level === "error");
  assert.equal(errors.length, 1, `one sentence, saw ${JSON.stringify(errors)}`);
  assert.match(errors[0].message, /bluetoothctl remove 08:AA:F2:43:78:AE/);
  assert.match(errors[0].message, /passkey the panel shows/);
  assert.match(transport.state.error ?? "", /bluetoothctl remove/);
  await wait(1_500);
  assert.equal(dials(), 1, "stopping has to mean stopping");
});

test("Enter dials again, because the human may just have fixed the bond", async () => {
  const { bus, transport } = harness([{ address: ADDRESS, name: "Pi-99FE" }], { dialBudgetMs: 60_000 });
  bus.connectError = "org.bluez.Error.AuthenticationRejected: Pairing was rejected";
  await transport.claim(ADDRESS).catch(() => undefined);
  assert.equal(transport.state.connected, false);
  bus.connectError = undefined;
  await transport.claim(ADDRESS);
  assert.equal(transport.state.connected, true, "stopping on a stale bond must not be permanent");
});

test("a BlueZ failure that might pass is not called a stale bond", async () => {
  // `org.bluez.Error.Rejected` in particular is left out of the classification:
  // GATT answers with it for reasons as transient as a descriptor not written yet,
  // and stopping the dial loop over one would turn a hiccup into a buddy that has
  // to be re-attached by hand.
  const { bus, transport, events } = harness([{ address: ADDRESS, name: "Pi-99FE" }], { dialBudgetMs: 1_200 });
  bus.connectError = "org.bluez.Error.NotReady: Adapter is not ready";
  await transport.claim(ADDRESS).catch(() => undefined);
  await wait(1_600);
  assert.equal(events.filter((e) => e.type === "bond_stale").length, 0);
  assert.ok(
    bus.calls.filter((c) => c === "org.bluez.Device1.Connect").length >= 2,
    "a transient failure is still retried",
  );
});
