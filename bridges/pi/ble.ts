/**
 * BLE transport over BlueZ, in this process.
 *
 * The pippi speaks Nordic UART: a write characteristic the bridge pushes JSON
 * lines at, and a notify characteristic it answers on. BlueZ exposes both as
 * D-Bus objects, so this file is a client of the system bus -- `bluez.ts` is the
 * wire format, and there is no third language and no child process anywhere in
 * the path from a tool call to the pet.
 *
 * That is deliberate. The alternative that used to live here spawned a Python
 * worker, and the worker bought three things that all had to be paid for again
 * on this side of the pipe: a second claim protocol, because the board in
 * claims.ts is TypeScript and a worker cannot read it; a second copy of every
 * number, because `PI_PIPPI_RECLAIM` means nothing to a process with no idea
 * what a session is; and a process boundary that could die on its own terms,
 * which is a failure mode nobody outside this file can reason about. A crash in
 * here is an ordinary rejected promise.
 *
 * What had to survive from the Python worker is the knowledge, most of it about
 * ownership rather than radio:
 *
 *  - A connection belongs to the adapter, not to whoever opened it, and a
 *    connected peripheral stops advertising. Another window's pippi is not busy,
 *    it is unreachable, so taking it back means disconnecting whoever holds it.
 *  - Whether this session may reconnect at all is a question about a directory
 *    of stamps, asked before the attempt and never after it.
 *  - BlueZ reports a dropped link by signal or not at all, and a write that
 *    cannot land is the other half of the news.
 */

import { setTimeout as delay } from "node:timers/promises";

import { BluezBus, DBusError, type Incoming } from "./bluez.ts";
import { ClaimBoard } from "./claims.ts";
import { parseDeviceLine } from "./protocol.ts";
import {
  ListenerBase,
  WireTap,
  type BridgeTransport,
  type ScanResult,
  type TransportState,
} from "./transport.ts";

// --------------------------------------------------------------------------- ids

/** How long ATT flow control is worth waiting out before the frame is abandoned. */
const WRITE_RETRY_LIMIT = 25;

const NUS_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_TX = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_RX = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";

const ADAPTER = "/org/bluez/hci0";
const DEVICE_IFACE = "org.bluez.Device1";
const ADAPTER_IFACE = "org.bluez.Adapter1";
const SERVICE_IFACE = "org.bluez.GattService1";
const CHAR_IFACE = "org.bluez.GattCharacteristic1";
const PROPS_IFACE = "org.freedesktop.DBus.Properties";
const OBJECT_MANAGER = "org.freedesktop.DBus.ObjectManager";

/** ATT_MTU before anything is known: three bytes of ATT header. */
const DEFAULT_MTU = 23;
/** The floor every BLE stack must answer, so a chunk this size always fits. */
const MIN_ATT_PAYLOAD = 20;
/** A link shorter than this never really worked, so the dial after it backs off. */
const FAST_DROP_MS = 2_000;
/**
 * How long the dial loop may keep trying without ever getting a link. The backoff
 * below bounds how loud the loop is; this bounds how long it is allowed to be
 * wrong. A host that is powered off is not going to answer the two-hundredth dial,
 * and a transport that asks every fifteen seconds until the process exits is not a
 * policy but a leak -- it also leaves the human looking at "connecting" forever
 * when the truthful answer is "I cannot reach it".
 */
const DIAL_BUDGET_MS = 90_000;
/** A device that talks without ever finishing a line is broken; stop buffering. */
const MAX_RX_BUFFER = 4096;

const ADDRESS = /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/;

const BLUEZ_TIMEOUT = Symbol("bluez timeout");

// --------------------------------------------------------------------------- bus

export interface BusRequest {
  destination: string;
  path: string;
  interface: string;
  member: string;
  signature?: string;
  args?: unknown[];
  /** ms; the call rejects with a `bluez timeout` sentinel when it runs out. */
  timeoutMs?: number;
}

export interface BusReply {
  body: unknown[];
}

export interface BusSignal {
  path: string;
  interface?: string;
  member?: string;
  body: unknown[];
}

/**
 * The slice of a D-Bus client this transport needs: ask a question, register for
 * signals, hang up. Tests answer these themselves, which is the only way the
 * ownership logic in here is testable without a radio and a system bus.
 */
export interface BleBus {
  connect(): Promise<void>;
  close(): void;
  call(request: BusRequest): Promise<BusReply>;
  addMatch(rule: string): Promise<void>;
  signals(listener: (signal: BusSignal) => void): () => void;
  /**
   * Fires when the socket goes away on its own -- bluetoothd restarted, say. The
   * match rule went with it, so anything waiting on a signal should give up and the
   * next attempt has to redo the handshake.
   */
  disconnected(listener: () => void): () => void;
}

/** BluezBus, seen through `BleBus`. */
export class BluezBusAdapter implements BleBus {
  private readonly bus: BluezBus;

  constructor(bus?: BluezBus) {
    this.bus = bus ?? new BluezBus();
  }

  connect(): Promise<void> {
    return this.bus.connect();
  }

  close(): void {
    this.bus.close();
  }

  async call(request: BusRequest): Promise<BusReply> {
    const call: Promise<Incoming> = this.bus.call({
      destination: request.destination,
      path: request.path,
      interface: request.interface,
      member: request.member,
      signature: request.signature,
      args: request.args,
    });
    // BluezBus reports its own timeout as a rejected Error; making it a distinct
    // value is what lets a caller tell "nobody answered" from "answered no".
    const timeout = request.timeoutMs
      ? new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(BLUEZ_TIMEOUT), request.timeoutMs);
          timer.unref?.();
        })
      : undefined;
    const reply = await (timeout ? Promise.race([call, timeout]) : call);
    return { body: reply.body };
  }

  addMatch(rule: string): Promise<void> {
    return this.bus.addMatch(rule);
  }

  signals(listener: (signal: BusSignal) => void): () => void {
    const wrapped = (signal: Incoming): void => {
      listener({
        // A D-Bus message always has a path; the wire layer types it optional
        // because a malformed frame might not, and a signal without one is noise
        // rather than something this transport can route.
        path: signal.path ?? "",
        interface: signal.interface,
        member: signal.member,
        body: signal.body,
      });
    };
    this.bus.on("signal", wrapped);
    return () => this.bus.off("signal", wrapped);
  }

  disconnected(listener: () => void): () => void {
    this.bus.on("disconnected", listener);
    return () => this.bus.off("disconnected", listener);
  }
}

// ---------------------------------------------------------------------- framing

/**
 * Notifications are ATT fragments, not messages: one JSON line routinely arrives
 * as two notifications and one notification can finish one line and start the
 * next. Splitting on LF is the whole job, and the ceiling is what stops a device
 * that never sends a newline from growing this buffer until the bridge dies.
 */
class LineFramer {
  private buffer = "";
  private overflowed = false;

  /** Complete lines, in order. Empty ones are not returned. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    if (this.buffer.length > MAX_RX_BUFFER) {
      this.buffer = "";
      this.overflowed = true;
      return [];
    }
    this.overflowed = false;
    const lines: string[] = [];
    for (;;) {
      const at = this.buffer.indexOf("\n");
      if (at < 0) break;
      const line = this.buffer.slice(0, at).replace(/\r$/, "");
      this.buffer = this.buffer.slice(at + 1);
      if (line.length > 0) lines.push(line);
    }
    return lines;
  }

  /** True on the call that dropped a buffer for want of a newline. */
  get didOverflow(): boolean {
    return this.overflowed;
  }

  reset(): void {
    this.buffer = "";
  }
}

// ------------------------------------------------------------------- transport

export interface BleTransportOptions {
  bus?: BleBus;
  /** The shared board that decides which session may hold the radio. */
  board?: ClaimBoard;
  /** Device: address or name. The last thing a human named wins over a default. */
  device?: string;
  connectTimeoutMs?: number;
  scanTimeoutMs?: number;
  /** How long the dial loop may go without a link before it stops and says so. */
  dialBudgetMs?: number;
  /** Every frame in both directions, appended here. $PI_PIPPI_WIRE_LOG by default. */
  wireLogPath?: string;
  /** Only advertise-matches by service UUID unless a name starts with this. */
  namePrefix?: string;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

interface Peer {
  path: string;
  address: string;
  name: string;
  connected: boolean;
}

/**
 * One pippi, reached over the system bus.
 *
 * `connect()` resolves when a link and a notification subscription exist, and
 * stays resolved: the loop behind it keeps the link up until the board says
 * another window has a better claim, which is the difference between a pet that
 * comes back after a reset and one that waits for a keystroke.
 */
export class BluezTransport extends ListenerBase implements BridgeTransport {
  readonly kind = "ble";
  state: TransportState = { connected: false };

  private readonly bus: BleBus;
  private board: ClaimBoard;
  private readonly connectTimeoutMs: number;
  private readonly dialBudgetMs: number;
  private readonly scanTimeoutMs: number;
  private readonly namePrefix: string;
  private readonly logger?: (level: "info" | "warn" | "error", message: string) => void;
  private framer = new LineFramer();
  /** Every frame in both directions, when $PI_PIPPI_WIRE_LOG names a file. */
  private readonly tap: WireTap;
  private attPayload = MIN_ATT_PAYLOAD;
  private target?: string;
  private peer?: Peer;
  private rxChar?: string;
  private txChar?: string;
  private linkTask?: Promise<void>;
  /** Set once per gap in the ATT channel, so a keepalive cannot shout about it. */
  private reportedWriteGap = false;
  private stopLink: (() => void) | undefined;
  /** Set when the bus, not the radio, is what ended the last link. */
  private busGone = false;
  /** Consecutive failed dial attempts, which is what the next wait is drawn from. */
  private dialFails = 0;
  private retryStartedAt = 0;
  private linkUpAt = 0;
  private closing = false;
  private started?: Promise<void>;
  /**
   * One ATT write in flight, in the order the bridge produced them.
   *
   * BlueZ answers a second `WriteValue` on a characteristic while one is still
   * outstanding with `org.bluez.Error.InProgress`, and the bridge writes whenever
   * a snapshot is due -- so without a queue here, an ordinary busy session spends
   * its life tripping over itself and reporting a dead link that is fine.
   */
  private writeQueue: string[] = [];
  private writing = false;
  private unsubscribes: Array<() => void> = [];

  constructor(options: BleTransportOptions = {}) {
    super();
    this.bus = options.bus ?? new BluezBusAdapter();
    this.board = options.board ?? new ClaimBoard();
    this.target = options.device ?? process.env.PI_PIPPI_DEVICE;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 25_000;
    this.scanTimeoutMs = options.scanTimeoutMs ?? 8_000;
    this.dialBudgetMs = options.dialBudgetMs ?? DIAL_BUDGET_MS;
    this.namePrefix = options.namePrefix ?? "";
    this.tap = new WireTap(options.wireLogPath ?? process.env.PI_PIPPI_WIRE_LOG);
    this.logger = options.log;
  }

  /**
   * What the transport noticed, said twice: as an event, which is how the bridge
   * (and a test) hears about it, and to whatever logger the caller supplied.
   *
   * Doing only the second is how a real pi session ends up silent about a radio
   * that is misbehaving: `bridgeLog` shows the human `error` level and nothing
   * else, so anything reported out-of-band is invisible unless it also travels on
   * the event channel the bridge reads.
   */
  private log(level: "info" | "warn" | "error", message: string): void {
    this.emit({ type: "log", level, message });
    this.logger?.(level, message);
  }

  /** The board this transport consults -- exposed so a caller can share its own. */
  get claims(): ClaimBoard {
    return this.board;
  }

  /**
   * Point this transport at somebody else's board.
   *
   * The bridge owns the board, because a stamp is a fact about a human decision
   * and the bridge is where those arrive; a transport built before the bridge was
   * configured cannot be the one holding it. Two boards in one process would each
   * remember writing the mask, and the point of the mask is that only one session
   * has a question on the pet.
   */
  setClaimBoard(board: ClaimBoard): void {
    this.board = board;
  }

  async start(): Promise<void> {
    this.closing = false;
    this.started ??= this.startOnce();
    return this.started;
  }

  private async startOnce(): Promise<void> {
    await this.bus.connect();
    // Without a match rule the bus delivers nothing at all -- not an error, just
    // silence, which is the most confusing failure this file can have.
    await this.bus.addMatch(`type='signal',sender='org.bluez'`);
    this.unsubscribes.push(this.bus.signals((signal) => this.onSignal(signal)));
    // A match rule belongs to a connection, and so does the ACL link: bluetoothd
    // gets restarted by packaging updates, and a transport that kept the memoized
    // handshake would spend the rest of the session asking a closed socket -- which
    // it reports as a missing pippi, the most misleading wrong answer available here.
    this.unsubscribes.push(
      this.bus.disconnected(() => {
        if (this.closing) return;
        this.busGone = true;
        this.started = undefined;
        this.log("warn", "dbus connection lost; the link went with it");
        this.stopLink?.();
      }),
    );
    this.emit({ type: "log", level: "info", message: `BLE ready (bluez, board ${this.board.dirPath})` });
  }

  /**
   * Re-dial the bus if it died since the last attempt. Called at the top of every
   * link attempt rather than by the failure sites, because the only thing a caller
   * can do about a dead bus is try again with a live one.
   */
  private async ensureBus(): Promise<void> {
    if (this.started) return;
    this.busGone = false;
    await this.start();
    this.log("info", "dbus connection re-established");
  }

  // -------------------------------------------------------------- connections

  async connect(target?: string): Promise<void> {
    await this.start();
    await this.begin(target ?? this.target, false);
  }

  async claim(target?: string): Promise<void> {
    await this.start();
    await this.begin(target ?? this.target, true);
  }

  /**
   * Point the link loop at a device, optionally taking the link from whoever holds it.
   *
   * Nothing here stamps the board, and that is load-bearing. The board is the whole of
   * who owns the pippi -- a claim is derived from it, not from this method's opinion --
   * so the only thing that may move a stamp is the decision that caused this call:
   * `noteUserInput`, `/pippi connect`, an approval. This method is also how an
   * unattended reconnect arrives, and a loop that dated its own claim would find itself
   * newest every time it looked. Nine hand-overs in 56 seconds was not two windows
   * disagreeing about the board; it was each of them re-awarding itself the pippi
   * between looks, which is what a stamp moved by a retry instead of a human means.
   */
  private async begin(target: string | undefined, takeOver: boolean): Promise<void> {
    // A link we already have is the answer to the same question; re-asking it
    // would tear down a working connection to build the connection we have.
    if (this.state.connected && (!target || this.state.address === target.toUpperCase())) return;
    const found = target ?? (await this.autotarget());
    if (!found) {
      this.fail("no pippi device found; run /pippi scan");
      return;
    }
    this.target = found;
    this.retryStartedAt = 0;
    if (takeOver) await this.releaseLink(found);
    this.restartLink();
    // Return once the link is actually up: a caller that sees success and then
    // reads `connected: false` would conclude the pippi is gone.
    await this.linkUp();
  }

  /** No device named: look for one, and use it if there is exactly one candidate. */
  private async autotarget(): Promise<string | undefined> {
    const results = await this.scan(4_000, { quiet: true });
    if (results.length === 0) return undefined;
    const first = results[0]!;
    this.log("info", `auto-selected ${first.name || first.address}`);
    return first.address;
  }

  private waiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>();

  private linkUp(): Promise<void> {
    if (this.state.connected) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          this.waiters.delete(waiter);
          resolve();
        },
        reject: (error: Error) => {
          this.waiters.delete(waiter);
          reject(error);
        },
      };
      this.waiters.add(waiter);
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error(this.state.error ? `link failed: ${this.state.error}` : "no link"));
      }, this.connectTimeoutMs);
      timer.unref?.();
    });
  }

  private restartLink(): void {
    this.stopLink?.();
    const task = (async () => {
      while (!this.closing) {
        await this.ensureBus();
        const outcome = await this.holdLink();
        // "bus" is not a human letting go: the socket died under us, and the pippi
        // is almost certainly still advertising. Re-dial both.
        if (this.closing || (outcome === "stopped" && !this.busGone)) return;
        // We held the link, so losing it was ours to answer -- but the board
        // decides whether anyone gets to take it back. After a claim that landed
        // in another window, waiting IS the policy, because a reconnect attempt
        // here would disconnect whoever holds the radio now.
        if (!this.board.check().allowed) {
          this.emit({
            type: "claim_lost",
            holder: this.board.leader(),
            target: this.target,
          });
          this.log("info", "not reconnecting: another session touched the pippi more recently");
          return;
        }
        if (this.outOfBudget()) return;
      }
    })();
    this.linkTask = task;
  }

  /**
   * Size the ATT writes off the negotiated MTU. 20 bytes is the floor, not the plan:
   * BlueZ reports 23 until the exchange has happened, so this is called again whenever
   * the property moves (see `onSignal`).
   */
  private setAttPayload(raw: unknown): void {
    const next = Math.max(MIN_ATT_PAYLOAD, (Number(raw) || DEFAULT_MTU) - 3);
    if (next === this.attPayload) return;
    this.attPayload = next;
    if (this.state.connected && this.state.mtu !== Number(raw)) {
      this.setState({ ...this.state, mtu: Number(raw) || undefined });
    }
  }

  /** One connect attempt and the wait until it ends. */
  private async holdLink(): Promise<"dropped" | "stopped" | "bus"> {
    const target = this.target!;
    try {
      if (this.closing) return "stopped";
      const peer = await this.findPeer(target);
      if (!peer) {
        this.fail(`no BlueZ device for ${target}; run /pippi scan`);
        await delay(this.nextDialDelay());
        return "dropped";
      }
      this.peer = peer;
      await this.bus
        .call({ destination: "org.bluez", path: peer.path, interface: DEVICE_IFACE, member: "Connect", timeoutMs: this.connectTimeoutMs })
        .catch((error) => {
          if (!alreadyConnected(error)) throw error;
        });
      const chars = await this.findCharacteristics(peer.path);
      if (!chars.tx || !chars.rx) {
        this.fail(`${peer.address} has no Nordic UART service`);
        await delay(this.nextDialDelay());
        return "dropped";
      }
      this.txChar = chars.tx;
      this.rxChar = chars.rx;
      this.reportedWriteGap = false;
      this.framer = new LineFramer();
      await this.bus
        .call({ destination: "org.bluez", path: chars.tx, interface: CHAR_IFACE, member: "StartNotify" })
        .catch((error) => this.log("warn", `subscribe to TX characteristic failed: ${describe(error)}`));
      // MTU is read after the subscribe rather than before it, and again from signals
      // below, because it is not known when the connect returns: the exchange happens
      // with the first traffic, and a value latched here would be the 23-byte default
      // for the life of a link that ends up carrying 517. That is not cosmetic -- a
      // 200-byte command is ten ATT round trips at 20 bytes and one at 514.
      const mtu = await this.property<number>(CHAR_IFACE, "MTU", chars.tx).catch(() => DEFAULT_MTU);
      this.setAttPayload(mtu);
      this.dialFails = 0;
      this.retryStartedAt = 0;
      this.linkUpAt = Date.now();
      this.setState({
        connected: true,
        address: peer.address,
        name: peer.name || undefined,
        mtu: Number(mtu) || undefined,
      });
      const dropped = await this.waitForDrop(peer.path);
      this.peer = undefined;
      this.framer.reset();
      if (dropped === "stopped") return this.busGone ? "bus" : "stopped";
      this.setState({ connected: false, address: peer.address });
      // A link that died the moment it came up is a failure, not a fresh start: without
      // this, a device that accepts a connection and hangs up again at once yields one
      // connect and one disconnect as fast as BlueZ will answer, forever.
      if (Date.now() - this.linkUpAt < FAST_DROP_MS) await delay(this.nextDialDelay());
      return "dropped";
    } catch (error) {
      if (this.closing) return "stopped";
      if (isAuthFailure(error)) return this.staleBond(this.peer?.address ?? target, error);
      this.setState({ connected: false, address: target, error: describe(error) });
      await delay(this.nextDialDelay());
      return "dropped";
    }
  }

  /**
   * Stop dialing, and tell the one person who can fix this what to type.
   *
   * Every other failure comes back on its own -- a pippi asleep, out of range,
   * behind a wedged adapter -- and that is what the retry ladder and the dial
   * budget are for. A stale bond does not. The panel discarded its key; we are
   * presenting an old one; pairing is attempted and refused identically forever,
   * and each refusal makes the board print a six-digit passkey into an empty room.
   * Nothing the bridge holds can delete a kernel LTK, so the loop is the bug and
   * the sentence is the fix. Pressing Enter runs `claim` again, which restarts
   * dialing: stopping here costs nothing the human cannot undo.
   */
  private staleBond(address: string, error: unknown): "stopped" {
    const message =
      `pairing with ${address} was refused (${describe(error)}): this host presents a key the panel no ` +
      `longer has. Fix it with \`bluetoothctl remove ${address}\`, pair again, and type the six-digit ` +
      `passkey the panel shows. Not retrying until then.`;
    this.setState({ connected: false, address, error: message });
    this.emit({ type: "bond_stale", address });
    this.log("error", message);
    return "stopped";
  }

  /**
   * How long before the next dial. A pippi that is asleep or gone fails the same way
   * forever, and a fixed one-second retry is a permanent one-hertz conversation with
   * BlueZ that never thins out; doubling to a ceiling keeps the first tries responsive
   * (a pippi that was reset is back within seconds) and makes the hundredth cheap.
   */
  private nextDialDelay(): number {
    this.dialFails++;
    if (this.retryStartedAt === 0) this.retryStartedAt = Date.now();
    return Math.min(1_000 * 2 ** Math.min(this.dialFails - 1, 4), 15_000);
  }

  /**
   * Give up, once, out loud. The remedy for a pippi that will not answer is not
   * more dials; it is a human, and the only thing a human can do here is press
   * Enter. So the loop says the bad sentence, leaves the failure in the state for
   * the status line to show, and stops -- and the next Enter finds the retry
   * ladder rebuilt from scratch, because a person who presses it has a reason
   * the last ninety seconds did not have.
   */
  private outOfBudget(): boolean {
    if (this.retryStartedAt === 0) return false;
    const spent = Date.now() - this.retryStartedAt;
    if (spent < this.dialBudgetMs) return false;
    this.retryStartedAt = 0;
    this.setState({
      connected: false,
      address: this.target,
      error: `pippi not reachable after ${Math.round(spent / 1000)}s`,
    });
    this.log("warn", `pippi did not answer in ${Math.round(spent / 1000)}s; press Enter here to try again`);
    return true;
  }

  /** Resolves when the link goes, or when the loop is told to stop. */
  private waitForDrop(peerPath: string): Promise<"dropped" | "stopped"> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (why: "dropped" | "stopped") => {
        if (done) return;
        done = true;
        off();
        this.stopLink = undefined;
        resolve(why);
      };
      const off = this.bus.signals((signal) => {
        if (signal.interface !== PROPS_IFACE || signal.member !== "PropertiesChanged") return;
        if (signal.path !== peerPath) return;
        const changed = signal.body[1] as Record<string, unknown> | undefined;
        if (changed && "Connected" in changed && !changed.Connected) finish("dropped");
      });
      this.stopLink = () => finish("stopped");
    });
  }

  private onSignal(signal: BusSignal): void {
    if (signal.interface === PROPS_IFACE && signal.member === "PropertiesChanged") {
      const changed = signal.body[1] as Record<string, unknown> | undefined;
      if (!changed) return;
      // The negotiated MTU arrives here whenever it changes, which on this stack is
      // after the connect that reported 23. Writes are chunked off this, so ignoring it
      // means writing to a 517-byte link as though it were still a 23-byte one.
      if ("MTU" in changed && signal.path === this.txChar) this.setAttPayload(changed.MTU);
      const value = changed["Value"];
      if (value instanceof Buffer || Buffer.isBuffer(value)) {
        for (const line of this.framer.push(String(value))) {
          this.tap.record("rx", line);
          const parsed = parseDeviceLine(line);
          if (parsed) this.emit({ type: "line", line: parsed });
          else this.emit({ type: "log", level: "warn", message: `non-JSON from device: ${line.slice(0, 120)}` });
        }
        if (this.framer.didOverflow) {
          this.log("warn", `rx buffer overflow; dropping ${MAX_RX_BUFFER}+ bytes`);
        }
        return;
      }
      if (DEVICE_IFACE in changed && "Connected" in changed && !this.linkTask) {
        // A link we never asked about: nothing to reconnect, but a stale
        // "connected" would be a lie.
        this.setState({ connected: false, address: this.state.address });
      }
      return;
    }
    if (signal.interface === "org.freedesktop.DBus.ObjectManager" && signal.member === "InterfacesRemoved") {
      const gone = signal.body[1] as string[];
      if (gone.includes(DEVICE_IFACE) && signal.path === this.peer?.path) {
        this.setState({ connected: false, address: this.peer.address });
      }
    }
  }

  // -------------------------------------------------------------- discovery

  async scan(timeoutMs?: number, options: { quiet?: boolean } = {}): Promise<ScanResult[]> {
    await this.start().catch(() => undefined);
    const ms = timeoutMs ?? this.scanTimeoutMs;
    const found = new Map<string, ScanResult>();
    const collect = async () => {
      for (const peer of await this.peersWithUart()) {
        if (!this.matchesName(peer)) continue;
        found.set(peer.address, { address: peer.address, name: peer.name });
      }
    };
    // A device already known to BlueZ is reported without a radio scan, which is
    // how a pippi that is merely asleep is found; `Discovering` only tells us
    // about advertisers, and this one is often paired and remembered.
    await collect().catch(() => undefined);
    const watcher = this.bus.signals((signal) => {
      if (signal.interface !== "org.freedesktop.DBus.ObjectManager") return;
      if (signal.member !== "InterfacesAdded" && signal.member !== "PropertiesChanged") return;
      void collect().catch(() => undefined);
    });
    let discovering = true;
    try {
      await this.bus.call({ destination: "org.bluez", path: ADAPTER, interface: ADAPTER_IFACE, member: "StartDiscovery" });
    } catch (error) {
      if (!isError(error, "org.bluez.Error.InProgress")) {
        discovering = false;
        this.setState({ connected: false, error: `scan failed: ${describe(error)}` });
      } else {
        // The adapter is still discovering from a scan that never finished --
        // ours or another process's. Clear it and try once.
        this.log("warn", "adapter busy with an old discovery; clearing and retrying once");
        await this.stopDiscovery();
        await delay(300);
        try {
          await this.bus.call({ destination: "org.bluez", path: ADAPTER, interface: ADAPTER_IFACE, member: "StartDiscovery" });
        } catch (retry) {
          discovering = false;
          this.setState({ connected: false, error: `scan failed: ${describe(retry)}` });
        }
      }
    }
    await delay(ms);
    watcher();
    if (discovering) await this.stopDiscovery();
    await collect().catch(() => undefined);
    const results = [...found.values()];
    for (const result of results) this.emit({ type: "scan", results: [result] });
    if (results.length === 0 && !options.quiet) {
      this.log(
        "info",
        "no NUS device found: wake the pippi (button press), check settings -> bluetooth, " +
          "and on Linux make sure BlueZ is up and this process may access it",
      );
    }
    return results;
  }

  private async stopDiscovery(): Promise<void> {
    await this.bus
      .call({ destination: "org.bluez", path: ADAPTER, interface: ADAPTER_IFACE, member: "StopDiscovery" })
      .catch(() => undefined);
  }

  /**
   * Ask BlueZ to drop a connection to `target`, whoever owns it.
   *
   * A connection belongs to the adapter, not to the process that opened it, and a
   * connected peripheral stops advertising -- so when another pi window holds the
   * pippi it is not busy, it is unreachable, and retrying here can never win.
   *
   * Best effort: when nobody holds the link the call simply fails, which is the
   * common case and not worth reporting. Only a human pressing Enter ends up here,
   * so a takeover is always something the operator asked for.
   */
  private async releaseLink(target: string): Promise<void> {
    if (!ADDRESS.test(target.toUpperCase())) return;
    const path = devicePath(target.toUpperCase());
    // Ask before hanging anybody up. Every claim used to put a `Disconnect` on the bus,
    // and a session whose pippi is unreachable issues a claim on every gated tool call,
    // so BlueZ and the device saw a connect/disconnect storm of exactly the kind this
    // bridge exists to prevent. A device that reports no link has none to take over.
    const held = await this.property<boolean>(DEVICE_IFACE, "Connected", path).catch(() => undefined);
    if (held === false) return;
    await this.bus
      .call({ destination: "org.bluez", path, interface: DEVICE_IFACE, member: "Disconnect" })
      .then(() => this.log("info", `released ${target}`))
      .catch(() => undefined);
    // BlueZ removes the object when a link was actually torn down; give the
    // adapter a moment before the reconnect races it.
    await delay(200);
  }

  // ------------------------------------------------------------------ writing

  write(line: string): void {
    this.tap.record("tx", line);
    this.writeQueue.push(line);
    void this.drainWrites();
  }

  private async drainWrites(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.writeQueue.length > 0 && !this.closing) {
        await this.writeLine(this.writeQueue.shift()!);
      }
    } finally {
      this.writing = false;
    }
  }

  private async writeLine(line: string): Promise<void> {
    if (!this.state.connected || !this.rxChar) {
      // Say so in the one channel the bridge reads. A transport whose ATT channel
      // went away still accepts writes, so a bridge watching only link events can
      // push snapshots at a pet it is not attached to forever -- which is how a
      // session ends up with a green status light and prompts nobody will see.
      if (!this.reportedWriteGap) {
        this.reportedWriteGap = true;
        this.log("warn", "write dropped: not connected");
        this.setState({ connected: false, address: this.target, error: "write dropped: not connected" });
      }
      return;
    }
    const payload = Buffer.from(`${line}\n`, "utf8");
    let offset = 0;
    let chunk = this.attPayload;
    let attempts = 0;
    while (offset < payload.length) {
      const piece = payload.subarray(offset, offset + chunk);
      try {
        // Write-with-response: every ATT write is confirmed, which is what the
        // device's 2048-byte receive ring needs to not drop a frame.
        await this.bus.call({
          destination: "org.bluez",
          path: this.rxChar,
          interface: CHAR_IFACE,
          member: "WriteValue",
          signature: "aya{sv}",
          args: [piece, {}],
        });
        offset += piece.length;
      } catch (error) {
        // "InProgress" is BlueZ saying the ATT channel is still busy with the
        // frame before this one. It is flow control, and the only honest answer is
        // to wait and send the same bytes again -- a link that refuses a write for
        // a moment is not a link that is gone, and saying otherwise turns a busy
        // session into a reconnect storm.
        if (isError(error, "org.bluez.Error.InProgress") && !this.closing) {
          await delay(120);
          // The same piece again, not the frame from the start: the bytes before
          // this one are already in the device's ring, and sending them twice
          // corrupts the very line the retry exists to deliver.
          if (++attempts <= WRITE_RETRY_LIMIT) continue;
          this.log("warn", `write still refused after ${WRITE_RETRY_LIMIT} tries; dropping frame`);
          this.writeQueue.length = 0;
          return;
        }
        if (chunk > MIN_ATT_PAYLOAD) {
          chunk = MIN_ATT_PAYLOAD;
          this.log("warn", `write failed (${describe(error)}); retrying at ${chunk} byte chunks`);
          continue;
        }
        this.setState({ connected: false, error: `write failed: ${describe(error)}` });
        return;
      }
    }
  }

  // -------------------------------------------------------------- shutdown

  async close(): Promise<void> {
    this.closing = true;
    this.stopLink?.();
    for (const off of this.unsubscribes) off();
    this.unsubscribes = [];
    for (const waiter of [...this.waiters]) waiter.reject(new Error("transport closed"));
    // Deliberately no `board.retire()`. The stamp means "a human asked for the
    // pippi in this session", which outlives a transport: this session may be
    // reconnecting in a second, and a transport that deleted its own way back in
    // on shutdown would leave the bridge standing down over a pet nobody holds.
    if (this.peer) {
      await this.bus
        .call({ destination: "org.bluez", path: this.peer.path, interface: DEVICE_IFACE, member: "Disconnect" })
        .catch(() => undefined);
    }
    this.bus.close();
    this.linkTask = undefined;
    // A transport that has been closed and is asked to start again has to actually
    // reconnect: the bridge closes the link on a reclaim and opens it again a moment
    // later, and a memoised start() on a dead socket is how a pippi disappears for
    // the rest of the session with "scan failed: dbus: not connected" in the log.
    this.started = undefined;
    this.setState({ connected: false });
  }

  // ------------------------------------------------------------------ lookups

  /** Every object BlueZ knows that has a Device1 interface. */
  private async peers(): Promise<Peer[]> {
    const reply = await this.bus.call({
      destination: "org.bluez",
      path: "/",
      interface: OBJECT_MANAGER,
      member: "GetManagedObjects",
    });
    return peersFrom(reply.body[0]);
  }

  /** Peers exposing the Nordic UART service, found by walking the object tree. */
  private async peersWithUart(): Promise<Peer[]> {
    const objects = await this.objects();
    // Filter on the service UUID, not the advertised name: name prefixes change
    // (the firmware advertises "Pi-XXXX") and a headset is not a pippi.
    const held = new Set(
      Object.values(objects)
        .filter((ifaces) => String(ifaces[SERVICE_IFACE]?.UUID ?? "").toLowerCase() === NUS_SERVICE)
        .map((ifaces) => parentOf(ifaces[SERVICE_IFACE], SERVICE_PARENT_KEYS) ?? ""),
    );
    return peersFrom(objects).filter((peer) => held.has(peer.path));
  }

  private async findPeer(target: string): Promise<Peer | undefined> {
    const wanted = target.toUpperCase();
    const all = await this.peers();
    return (
      all.find((peer) => peer.address.toUpperCase() === wanted) ??
      all.find((peer) => peer.name.toLowerCase() === target.toLowerCase())
    );
  }

  private async findCharacteristics(peerPath: string): Promise<{ tx?: string; rx?: string }> {
    const objects = await this.objects();
    const uartServices = new Set(
      Object.entries(objects)
        .filter(([, ifaces]) => {
          const service = ifaces[SERVICE_IFACE];
          if (!service) return false;
          // BlueZ renamed the service's parent from `Service` to `Device`; a tree
          // with only one of the two names has to be read by both, because the
          // version doing the publishing is the user's, not ours.
          const parent = parentOf(service, SERVICE_PARENT_KEYS);
          return parent === peerPath && String(service.UUID ?? "").toLowerCase() === NUS_SERVICE;
        })
        .map(([path]) => path),
    );
    let tx: string | undefined;
    let rx: string | undefined;
    for (const [path, ifaces] of Object.entries(objects)) {
      const char = ifaces[CHAR_IFACE];
      if (!char) continue;
      if (!uartServices.has(String(parentOf(char, ["Service"]) ?? ""))) continue;
      const uuid = String(char.UUID ?? "").toLowerCase();
      if (uuid === NUS_TX) tx = path;
      if (uuid === NUS_RX) rx = path;
    }
    return { tx, rx };
  }

  /** BlueZ's whole tree in one reply, as an object keyed by path. */
  private async objects(): Promise<Record<string, Record<string, Record<string, unknown>>>> {
    const reply = await this.bus.call({
      destination: "org.bluez",
      path: "/",
      interface: OBJECT_MANAGER,
      member: "GetManagedObjects",
    });
    return (reply.body[0] ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  }

  private async property<T>(iface: string, name: string, path: string): Promise<T> {
    const reply = await this.bus.call({
      destination: "org.bluez",
      path,
      interface: PROPS_IFACE,
      member: "Get",
      signature: "ss",
      args: [iface, name],
    });
    return reply.body[0] as T;
  }

  private matchesName(peer: Peer): boolean {
    return this.namePrefix === "" || peer.name.startsWith(this.namePrefix);
  }

  // ------------------------------------------------------------------- report

  private setState(state: TransportState): void {
    this.state = state;
    this.emit({ type: "state", state });
    if (state.connected) {
      for (const waiter of [...this.waiters]) waiter.resolve();
    } else if (state.error) {
      for (const waiter of [...this.waiters]) waiter.reject(new Error(state.error));
    }
  }

  private fail(message: string): void {
    this.setState({ connected: false, address: this.target, error: message });
  }
}

// --------------------------------------------------------------------- helpers

/**
 * The property naming a GATT object's parent. `Device` is what current BlueZ
 * publishes on a service; `Service` is what older ones did, and what still names
 * a characteristic's service today -- so a service is read by either name and a
 * characteristic only by `Service`, per tests/fixtures/bluez_gatt_tree.json.
 * Getting this wrong is not a crash: the pippi simply appears to have no Nordic
 * UART service, and every connect fails on a working radio.
 */
const SERVICE_PARENT_KEYS = ["Device", "Service"];

function parentOf(props: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!props) return undefined;
  for (const key of keys) {
    const value = props[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

function peersFrom(managed: unknown): Peer[] {
  const objects = (managed ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  const peers: Peer[] = [];
  for (const [path, ifaces] of Object.entries(objects)) {
    const device = ifaces[DEVICE_IFACE];
    if (!device) continue;
    peers.push({
      path,
      address: String(device.Address ?? ""),
      name: String(device.Name ?? device.Alias ?? ""),
      connected: Boolean(device.Connected),
    });
  }
  return peers;
}

/** The object path BlueZ uses for a peer: the address, punctuated. */
export function devicePath(address: string): string {
  return `/org/bluez/hci0/dev_${address.toUpperCase().replace(/:/g, "_")}`;
}

function alreadyConnected(error: unknown): boolean {
  return isError(error, "org.bluez.Error.AlreadyConnected");
}

/**
 * BlueZ refused the authentication an encrypted link needs, as opposed to failing
 * for a reason that might pass on its own. `org.bluez.Error.Rejected` is left out:
 * GATT writes answer with that for reasons as transient as an unwritten descriptor,
 * and stopping the dial loop for one of those would be worse than retrying it.
 */
function isAuthFailure(error: unknown): boolean {
  return (
    isError(error, "org.bluez.Error.AuthenticationFailed") ||
    isError(error, "org.bluez.Error.AuthenticationRejected") ||
    isError(error, "org.bluez.Error.AuthenticationCanceled")
  );
}

function isError(error: unknown, name: string): boolean {
  if (error instanceof DBusError) return error.matches(name);
  return error instanceof Error && error.message.includes(name);
}

function describe(error: unknown): string {
  if (error === BLUEZ_TIMEOUT) return "BlueZ did not answer in time";
  return error instanceof Error ? error.message : String(error);
}
