/**
 * The slice of D-Bus this bridge needs, and nothing more.
 *
 * BLE on Linux is BlueZ, and BlueZ is a D-Bus service. The alternative was a
 * Python worker holding a `bleak` client (see git history), which cost a second
 * runtime on the machine, a stdio control protocol between the two halves of one
 * program, and a class of bug where the bridge could not tell that its worker's
 * ATT channel had vanished. What it needs from the bus is small and fixed:
 *
 *   method calls    Hello, GetManagedObjects, Get/Set, Connect, Disconnect,
 *                   StartNotify, WriteValue, Start/StopDiscovery
 *   one match rule  PropertiesChanged plus ObjectManager's Added/Removed
 *
 * so this file implements the wire protocol rather than depending on a library:
 * `EXTERNAL` auth over the system bus socket, the eleven-byte message header
 * plus padded body, and a marshaller for exactly the signatures BlueZ uses here.
 * Anything else it refuses loudly instead of guessing.
 *
 * Two properties of the bus are load-bearing for the rest of the bridge and are
 * easy to get wrong from the other side:
 *
 *  - A notification subscription belongs to the *connection*. A short-lived
 *    process that calls `StartNotify` and exits leaves `Notifying: false` and
 *    the device never sends again, which is why driving `busctl` cannot work as
 *    the data path: the process that subscribes must be the process that writes,
 *    for as long as the link matters.
 *  - A `WriteValue` reply means the ATT write was confirmed by the device, which
 *    is the flow control the device's 2048-byte RX ring depends on. An accepted
 *    write with no reply path would silently overflow it.
 */

import { EventEmitter } from "node:events";
import * as net from "node:net";

const HEADER_FIXSIZE = 12;
const PROTOCOL_VERSION = 1;
/** The greeting is local; anything slower than this is a broken bus. */
const GREETING_TIMEOUT_MS = 5_000;

// Message types (D-Bus spec 3.1).
const METHOD_CALL = 1;
const METHOD_RETURN = 2;
const ERROR = 3;
const SIGNAL = 4;

// Header field codes (D-Bus spec 3.1.1).
const F_PATH = 1;
const F_INTERFACE = 2;
const F_MEMBER = 3;
const F_ERROR_NAME = 4;
const F_REPLY_SERIAL = 5;
const F_DESTINATION = 6;
const F_SENDER = 7;
const F_SIGNATURE = 8;

export type BusValue = unknown;

export interface SignalMatch {
  path?: string;
  interface?: string;
  member?: string;
  sender?: string;
}

export interface Incoming {
  /**
   * Set when the header parsed but the body did not. The reply still has to end the
   * wait it started: a caller that is merely never answered waits out its timeout
   * and looks like a radio problem.
   */
  decodeError?: Error;
  type: number;
  serial: number;
  replySerial?: number;
  path?: string;
  interface?: string;
  member?: string;
  sender?: string;
  errorName?: string;
  signature: string;
  /** Values in signature order, variants unwrapped to their value. */
  body: BusValue[];
}

export interface CallOptions {
  path: string;
  interface: string;
  member: string;
  destination: string;
  /** D-Bus signature of the arguments; omit for no arguments. */
  signature?: string;
  args?: BusValue[];
  timeoutMs?: number;
}

/** Alignment of the first byte of a value of this type. */
/**
 * Wire alignment, straight off the spec table. The bus aligns relative to the start
 * of the message, and a value whose alignment this file gets wrong still round
 * trips through this file -- it just disagrees with every other implementation,
 * which looks like a hung reply. `b` is 4, not 1. An array is 4 (its length field)
 * even when its entries align to 8, and a variant is 1 whatever it holds.
 */
function alignment(type: string): number {
  switch (type) {
    case "y":
    case "g":
    case "v":
      return 1;
    case "n":
    case "q":
      return 2;
    case "x":
    case "t":
    case "d":
      return 8;
    case "b":
    case "i":
    case "u":
    case "h":
    case "s":
    case "o":
      return 4;
    default:
      return type.startsWith("a") ? 4 : 8; // arrays by their length; structs and entries by 8
  }
}

class Writer {
  private readonly chunks: Buffer[] = [];
  private used = 0;

  /**
   * `base` is where these bytes will sit inside the message. Alignment is a
   * property of the message, not of the value being written, and an array body is
   * assembled in a writer of its own -- without a base, the first entry of an
   * array pads against zero instead of against the message, and every entry after
   * it is read out of the wrong place.
   */
  private readonly base: number;

  constructor(base = 0) {
    this.base = base;
  }

  get offset(): number {
    return this.base + this.used;
  }

  private push(buffer: Buffer): void {
    this.chunks.push(buffer);
    this.used += buffer.length;
  }

  pad(to: number): void {
    // Not (offset + to - 1): that adds a whole unit whenever offset is already
    // aligned, so every field lands with padding in front of it.
    const aligned = Math.ceil(this.offset / to) * to;
    if (aligned > this.offset) this.push(Buffer.alloc(aligned - this.offset));
  }

  byte(value: number): void {
    this.push(Buffer.from([value & 0xff]));
  }

  fixed(value: number, size: number, signed = false): void {
    const buffer = Buffer.alloc(size);
    if (signed) buffer.writeIntLE(value, 0, size);
    else buffer.writeUIntLE(value >>> 0, 0, size);
    this.push(buffer);
  }

  raw(buffer: Buffer): void {
    this.push(buffer);
  }

  string(value: string): void {
    const bytes = Buffer.from(value, "utf8");
    this.fixed(bytes.length, 4);
    this.push(bytes);
    this.byte(0);
  }

  signature(value: string): void {
    const bytes = Buffer.from(value, "utf8");
    this.byte(bytes.length);
    this.push(bytes);
    this.byte(0);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks, this.used);
  }
}

/** Cursor over a message body or header field array. */
class Reader {
  private buffer: Buffer;
  private at: number;

  constructor(buffer: Buffer, at = 0) {
    this.buffer = buffer;
    this.at = at;
  }

  get offset(): number {
    return this.at;
  }

  align(to: number): void {
    const aligned = Math.ceil(this.at / to) * to;
    if (aligned > this.buffer.length) throw new Error(`dbus: short message (align ${to})`);
    this.at = aligned;
  }

  byte(): number {
    const value = this.buffer.readUInt8(this.at);
    this.at += 1;
    return value;
  }

  fixed(size: number, signed = false): number {
    const value = signed
      ? this.buffer.readIntLE(this.at, size)
      : this.buffer.readUIntLE(this.at, size);
    this.at += size;
    return value;
  }

  string(): string {
    const length = this.fixed(4);
    const value = this.buffer.toString("utf8", this.at, this.at + length);
    this.at += length + 1; // trailing NUL
    return value;
  }

  signature(): string {
    const length = this.byte();
    const value = this.buffer.toString("ascii", this.at, this.at + length);
    this.at += length + 1;
    return value;
  }

  bytes(count: number): Buffer {
    const value = this.buffer.subarray(this.at, this.at + count);
    this.at += count;
    return value;
  }
}

/** Split `a{sv}` / `(ii)s` style signatures into top-level types. */
/**
 * Signature parsing. `scanType` is the only place that knows about nesting:
 * counting braces separately for the writer and the reader is how a nested dict
 * (`a{oa{sa{sv}}}`, what GetManagedObjects answers) got read past its end.
 */
function scanType(signature: string, from: number): [string, number] {
  const open = signature[from]!;
  if (open !== "{" && open !== "(") return [open, from + 1];
  const close = open === "{" ? "}" : ")";
  let depth = 0;
  let index = from;
  for (; index < signature.length; index += 1) {
    const char = signature[index]!;
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) {
        index += 1;
        break;
      }
    }
  }
  return [signature.slice(from, index), index];
}

/** Top-level types of a signature, containers intact. */
function splitTop(signature: string): string[] {
  const out: string[] = [];
  let index = 0;
  while (index < signature.length) {
    if (signature[index] === "a") {
      const [element, next] = scanType(signature, index + 1);
      out.push(`a${element}`);
      index = next;
    } else {
      const [type, next] = scanType(signature, index);
      out.push(type);
      index = next;
    }
  }
  return out;
}

/** `a{kv}` -> [key, value]. */
function splitDict(arrayType: string): [string, string] {
  const types = splitTop(arrayType.slice(2, -1));
  if (types.length !== 2) throw new Error(`dbus: bad dict type ${arrayType}`);
  return [types[0]!, types[1]!];
}

/** Members of a struct type `(..)`. */
function membersOf(structType: string): string[] {
  return splitTop(structType.slice(1, -1));
}

/** The element type of an array type `aX`. */
function elementType(arrayType: string): string {
  const [element] = scanType(arrayType, 1);
  return element;
}

/** Structs and dict entries align to 8, whatever they hold. */
const CONTAINER_ALIGN = 8;

export function marshal(signature: string, values: BusValue[]): Buffer {
  const types = splitTop(signature);
  if (types.length !== values.length) {
    throw new Error(`dbus: ${signature} wants ${types.length} args, got ${values.length}`);
  }
  const writer = new Writer();
  types.forEach((type, index) => writeValue(writer, type, values[index]));
  return writer.toBuffer();
}

function writeValue(writer: Writer, type: string, value: BusValue): void {
  writer.pad(alignment(type));
  switch (type) {
    case "y":
      writer.byte(Number(value) & 0xff);
      return;
    case "b":
      writer.fixed(value ? 1 : 0, 4);
      return;
    case "n":
      writer.fixed(Number(value), 2, true);
      return;
    case "q":
      writer.fixed(Number(value), 2);
      return;
    case "i":
      writer.fixed(Number(value), 4, true);
      return;
    case "u":
      writer.fixed(Number(value), 4);
      return;
    case "x":
      writer.fixed(Number(value), 8, true);
      return;
    case "t":
      writer.fixed(Number(value), 8);
      return;
    case "h":
      // An index into the message's fd array; nothing here passes fd-backed data.
      writer.fixed(Number(value), 4);
      return;
    case "s":
    case "o":
      writer.string(String(value));
      return;
    case "g":
      writer.signature(String(value));
      return;
    case "v": {
      const [inner, encoded] = variantOf(value);
      writer.signature(inner);
      writeValue(writer, inner, encoded);
      return;
    }
    default:
      break;
  }
  if (type.startsWith("a{")) {
    const [keyType, valueType] = splitDict(type);
    const entries = value as Record<string, BusValue> | Map<string, BusValue>;
    const pairs: [BusValue, BusValue][] =
      entries instanceof Map ? [...entries.entries()] : Object.entries(entries ?? {});
    // The declared size of an array is its elements and nothing else -- not its
    // length field, and not the padding that gets the first element onto its own
    // boundary. A dict-entry array therefore reserves up to 7 bytes that belong to
    // no entry, which is only visible in the byte count, and the broker checks the
    // byte count: get it wrong and it drops the connection without a reply
    // (`Peer :1.NNNN is being disconnected as it sent a message with an invalid
    // body` -- journalctl is the only place that says so).
    const body = new Writer(alignTo(writer.offset + 4, CONTAINER_ALIGN));
    for (const [key, item] of pairs) {
      body.pad(CONTAINER_ALIGN);
      writeValue(body, keyType, key);
      writeValue(body, valueType, item);
    }
    const bytes = body.toBuffer();
    writer.fixed(bytes.length, 4);
    writer.pad(CONTAINER_ALIGN);
    writer.raw(bytes);
    return;
  }
  if (type.startsWith("a")) {
    const element = elementType(type);
    const align = alignment(element);
    const body = new Writer(alignTo(writer.offset + 4, align));
    for (const item of toIterable(value)) writeValue(body, element, item);
    const bytes = body.toBuffer();
    writer.fixed(bytes.length, 4);
    writer.pad(align);
    writer.raw(bytes);
    return;
  }
  if (type.startsWith("(")) {
    const members = membersOf(type);
    const items = toIterable(value);
    members.forEach((member, index) => writeValue(writer, member, items[index]));
    return;
  }
  throw new Error(`dbus: cannot marshal type ${type}`);
}

function toIterable(value: BusValue): BusValue[] {
  if (Buffer.isBuffer(value)) return [...value.values()];
  if (Array.isArray(value)) return value;
  if (value instanceof Map) return [...value.values()];
  return Array.from(value as Iterable<BusValue>);
}

/**
 * A variant needs the type the caller means. Bare strings and booleans are the
 * common case and almost always right; everything else says so explicitly with
 * `variant("as", [...])`, because guessing an array's element type is how a
 * discovery filter silently stops filtering.
 */
function variantOf(value: BusValue): [string, BusValue] {
  if (isVariant(value)) return [value.sig, value.value];
  if (typeof value === "string") return ["s", value];
  if (typeof value === "boolean") return ["b", value];
  if (Buffer.isBuffer(value)) return ["ay", value];
  if (Number.isInteger(value)) return ["i", value];
  throw new Error(`dbus: cannot infer a variant for ${typeof value}`);
}

export type Variant = { sig: string; value: BusValue };

export function variant(sig: string, value: BusValue): Variant {
  return { sig, value };
}

function isVariant(value: BusValue): value is Variant {
  return typeof value === "object" && value !== null && "sig" in (value as Variant) && "value" in (value as Variant);
}

/**
 * Decode `signature`'s worth of values out of a message body.
 *
 * No base offset is needed: a body always begins 8-aligned in the message, so
 * body-relative and message-relative alignment agree for everything D-Bus can ask
 * for here.
 */
export function unmarshal(buffer: Buffer, signature: string): BusValue[] {
  const reader = new Reader(buffer);
  return splitTop(signature).map((type) => readValue(reader, type));
}


function readValue(reader: Reader, type: string): BusValue {
  reader.align(alignment(type));
  switch (type) {
    case "y":
      return reader.byte();
    case "b":
      return reader.fixed(4) !== 0;
    case "n":
      return reader.fixed(2, true);
    case "q":
      return reader.fixed(2);
    case "i":
      return reader.fixed(4, true);
    case "u":
      return reader.fixed(4);
    case "x":
      return reader.fixed(8, true);
    case "t":
      return reader.fixed(8);
    case "h":
      return reader.fixed(4);
    case "s":
      return reader.string();
    case "o":
      return reader.string();
    case "g":
      return reader.signature();
    case "v": {
      // The signature first, then the value aligned the way that type alone
      // requires -- `q` inside a variant is 2, not 4.
      return readValue(reader, reader.signature());
    }
    default:
      break;
  }
  if (type.startsWith("a{")) {
    const [keyType, valueType] = splitDict(type);
    const length = reader.fixed(4);
    // The padding after the length belongs to the array but to no entry, so the
    // end has to be measured after it -- see the same note in writeValue.
    reader.align(CONTAINER_ALIGN);
    const end = reader.offset + length;
    const out: Record<string, BusValue> = {};
    while (reader.offset < end) {
      reader.align(CONTAINER_ALIGN);
      const key = readValue(reader, keyType);
      const value = readValue(reader, valueType);
      out[String(key)] = value;
    }
    return out;
  }
  if (type.startsWith("a")) {
    const element = elementType(type);
    const length = reader.fixed(4);
    reader.align(alignment(element));
    const end = reader.offset + length;
    if (element === "y") return reader.bytes(length);
    const out: BusValue[] = [];
    while (reader.offset < end) out.push(readValue(reader, element));
    return out;
  }
  if (type.startsWith("(")) {
    const members = membersOf(type.slice(1, -1));
    return members.map((member) => readValue(reader, member));
  }
  throw new Error(`dbus: cannot unmarshal type ${type}`);
}

export interface BluezBusOptions {
  /** Default: $DBUS_SYSTEM_BUS_ADDRESS, then /run/dbus/system_bus_socket. */
  address?: string;
  /** Match rule additions are async; keep them for teardown. */
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * One connection to the system bus.
 *
 * The bridge needs exactly one, for the life of the transport, because it is the
 * connection that holds the BLE notification subscription.
 */
export class BluezBus extends EventEmitter {
  private socket?: net.Socket;
  private inbox: Buffer = Buffer.alloc(0);
  private serial = 0;
  /** Auth greeting in flight; carries the bytes that arrived past its newline. */
  private auth?: { resolve: () => void; reject: (error: Error) => void; buffer: Buffer; anonymous?: boolean };
  private readonly pending = new Map<
    number,
    { resolve: (message: Incoming) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }
  >();
  private readonly rules = new Set<string>();
  private connected?: Promise<void>;
  private closing = false;

  /** Our unique name on the bus, from the greeting (`:1.42`). */
  uniqueName = "";

  private readonly address: string;
  private readonly onLog?: (level: "info" | "warn" | "error", message: string) => void;

  constructor(options: BluezBusOptions = {}) {
    super();
    this.address = options.address ?? systemBusAddress();
    this.onLog = options.onLog;
    // A bus that dies must not take pi with it.
    super.on("error", () => {});
  }

  get alive(): boolean {
    return this.socket !== undefined && !this.closing;
  }

  async connect(): Promise<void> {
    if (this.connected) return this.connected;
    // Reopening is allowed: close() latches `closing` to stop the reconnect machinery,
    // but a client that hangs up and dials again is normal, and leaving the latch set
    // would make every later call answer "not connected" on a live socket.
    this.closing = false;
    // `greet` runs inside the memoized connect promise, so it has to use the
    // non-reentrant path; calling `call` here would await the promise it is part of.
    this.connected = this.openSocket().then(() => this.greet());
    return this.connected.catch((error: unknown) => {
      this.connected = undefined;
      throw error;
    });
  }

  /**
   * Hello is not optional: a connection that opens with any other message is closed
   * by the bus without a reply, which looks like a hung call. It also hands back our
   * unique name, which is how a signal from ourselves is told apart from another
   * session's.
   */
  private async greet(): Promise<void> {
    const reply = await this.callNow({
      destination: "org.freedesktop.DBus",
      path: "/org/freedesktop/DBus",
      interface: "org.freedesktop.DBus",
      member: "Hello",
      timeoutMs: GREETING_TIMEOUT_MS,
    });
    this.uniqueName = String(reply.body[0] ?? "");
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = net.connect(this.address);
      socket.once("error", (error) => reject(withPrefix(error, `dbus connect ${this.address}`)));
      socket.once("connect", () => {
        socket.off("error", reject);
        this.socket = socket;
        this.auth = { resolve, reject, buffer: Buffer.alloc(0) };
        // The overload set types this chunk as `string | Buffer`; a socket we never
        // put into string mode only ever yields Buffers.
        socket.on("data", (chunk: Buffer) => this.onSocketData(chunk));
        socket.on("close", () => this.onClosed("connection closed"));
        socket.on("error", (error) => this.onLog?.("warn", `dbus: ${error.message}`));
        // NUL byte first, then EXTERNAL with our uid in hex: the spec's "same user
        // as the socket" proof, which the kernel confirms out of band through
        // SO_PEERCRED. ANONYMOUS is the fallback for a bus configured to allow it.
        // `process.getuid()` is a function, not a property: reading a property that
        // is not there would authenticate as uid 0, which the bus refuses.
        const uid = typeof process.getuid === "function" ? process.getuid() : 0;
        const request = `AUTH EXTERNAL ${Buffer.from(String(uid)).toString("hex")}\r\n`;
        socket.write(Buffer.concat([Buffer.from([0]), Buffer.from(request, "latin1")]));
      });
    });
  }

  /**
   * An auth reply and a real message can arrive in one read -- the bus has nothing
   * to wait for after `BEGIN`. Swallowing the greeting as a frame, or dropping the
   * message that rode in with "OK", both surface later as a call that never
   * answers, so the bytes past the greeting go to the frame parser.
   */
  private onSocketData(chunk: Buffer): void {
    const auth = this.auth;
    if (!auth) {
      this.onData(chunk);
      return;
    }
    auth.buffer = Buffer.concat([auth.buffer, chunk]);
    for (;;) {
      const end = auth.buffer.indexOf("\r\n");
      if (end < 0) return;
      const line = auth.buffer.subarray(0, end).toString("latin1");
      const rest = auth.buffer.subarray(end + 2);
      if (line.startsWith("OK ")) {
        this.auth = undefined;
        this.socket?.write("BEGIN\r\n");
        auth.resolve();
        if (rest.length > 0) this.onData(rest);
        return;
      }
      if (line.startsWith("REJECTED")) {
        if (auth.anonymous) {
          this.auth = undefined;
          auth.reject(new Error(`dbus auth rejected: ${line}`));
          this.socket?.destroy();
          return;
        }
        auth.anonymous = true;
        auth.buffer = rest;
        this.socket?.write(`AUTH ANONYMOUS ${Buffer.from("pi-buddy").toString("hex")}\r\n`);
        continue;
      }
      auth.buffer = rest;
    }
  }

  private onClosed(reason: string): void {
    this.socket = undefined;
    this.connected = undefined;
    for (const [, waiter] of this.pending) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error(`dbus: ${reason}`));
    }
    this.pending.clear();
    if (!this.closing) this.emit("disconnected", reason);
  }

  private onData(chunk: Buffer): void {
    debug(`recv ${chunk.length} bytes: ${hex(chunk)}`);
    this.inbox = this.inbox.length === 0 ? chunk : Buffer.concat([this.inbox, chunk]);
    for (;;) {
      if (this.inbox.length < HEADER_FIXSIZE) return;
      const bodyLength = this.inbox.readUInt32LE(4);
      const arrayLength = this.inbox.readUInt32LE(12);
      const arrayEnd = 16 + align8(arrayLength);
      const total = arrayEnd + bodyLength;
      if (this.inbox.length < total) return;
      const raw = this.inbox.subarray(0, total);
      this.inbox = this.inbox.subarray(total);
      let message: Incoming;
      try {
        message = parseMessage(raw);
      } catch (error) {
        // A frame this library cannot read is its own bug, and the connection is
        // still good: drop it, keep the session, say so loudly.
        this.onLog?.("error", `dbus: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      debug(
        `frame type=${message.type} serial=${message.serial} reply=${message.replySerial ?? "-"} sig=${message.signature || "-"} member=${message.member ?? "-"}`,
      );
      if (message.decodeError) this.failDecoded(message);
      else this.dispatch(message);
    }
  }

  /** A reply whose body was unreadable: fail the wait, do not resolve it empty. */
  private failDecoded(message: Incoming): void {
    const error = message.decodeError ?? new Error("dbus: unreadable reply");
    this.onLog?.("error", `dbus: ${error.message}`);
    if (message.replySerial === undefined) return;
    const waiter = this.pending.get(message.replySerial);
    if (!waiter) return;
    this.pending.delete(message.replySerial);
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  private dispatch(message: Incoming): void {
    if (message.replySerial !== undefined) {
      const waiter = this.pending.get(message.replySerial);
      if (!waiter) return;
      this.pending.delete(message.replySerial);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (message.type === ERROR) {
        const text = message.body.map(String).filter(Boolean).join(": ");
        waiter.reject(new DBusError(message.errorName ?? "org.freedesktop.DBus.Error.Failed", text || message.errorName || "dbus error", message));
      } else {
        waiter.resolve(message);
      }
      return;
    }
    if (message.type === SIGNAL) this.emit("signal", message);
  }

  async call(options: CallOptions): Promise<Incoming> {
    // Always await connect(), never just check it: the socket exists before the
    // greeting is finished, and a call written before BEGIN is a protocol
    // violation the bus answers by hanging up.
    await this.connect();
    return this.callNow(options);
  }

  /** The call itself; the connection and the greeting are already settled. */
  private async callNow(options: CallOptions): Promise<Incoming> {
    if (!this.alive) throw new Error("dbus: not connected");
    const socket = this.socket!;
    const serial = ++this.serial;
    const frame = buildMethodCall(serial, options);
    return new Promise<Incoming>((resolve, reject) => {
      const timer =
        options.timeoutMs && options.timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(serial);
              reject(new Error(`dbus: timeout after ${options.timeoutMs}ms on ${options.interface}.${options.member}`));
            }, options.timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(serial, { resolve, reject, timer });
      debug(`send ${options.interface}.${options.member} serial=${serial}: ${hex(frame)}`);
      socket.write(frame, (error) => {
        if (!error) return;
        this.pending.delete(serial);
        if (timer) clearTimeout(timer);
        reject(error);
      });
    });
  }

  /**
   * Subscribe to signals. The match rule is registered on the bus, so the daemon
   * only sends what is wanted; the same rule is never sent twice.
   */
  async addMatch(rule: string): Promise<void> {
    if (this.rules.has(rule)) return;
    this.rules.add(rule);
    await this.call({
      destination: "org.freedesktop.DBus",
      path: "/org/freedesktop/DBus",
      interface: "org.freedesktop.DBus",
      member: "AddMatch",
      signature: "s",
      args: [rule],
    });
  }

  async nameHasOwner(service: string): Promise<boolean> {
    const reply = await this.call({
      destination: "org.freedesktop.DBus",
      path: "/org/freedesktop/DBus",
      interface: "org.freedesktop.DBus",
      member: "NameHasOwner",
      signature: "s",
      args: [service],
    });
    return Boolean(reply.body[0]);
  }

  close(): void {
    this.closing = true;
    this.socket?.destroy();
    this.onClosed("closed");
  }
}

export class DBusError extends Error {
  /** The D-Bus error name, e.g. org.bluez.Error.NotConnected. */
  readonly dbusName: string;
  readonly body?: Incoming;

  constructor(dbusName: string, message: string, body?: Incoming) {
    super(message);
    this.name = "DBusError";
    this.dbusName = dbusName;
    this.body = body;
  }

  /** True for the D-Bus equivalent of "no such thing" / "not connected". */
  matches(...names: string[]): boolean {
    return names.some((needle) => this.dbusName === needle || this.message.includes(needle));
  }
}

function withPrefix(error: unknown, prefix: string): Error {
  return error instanceof Error ? new Error(`${prefix}: ${error.message}`) : new Error(String(error));
}

function alignTo(value: number, to: number): number {
  return Math.ceil(value / to) * to;
}

function align8(value: number): number {
  return Math.ceil(value / 8) * 8;
}

function buildMethodCall(serial: number, options: CallOptions): Buffer {
  // Header fields are a dict of `yv`: the key byte, the value's variant
  // signature, then the variant payload itself.
  const header = new Writer();
  const put = (code: number, signature: string, value: BusValue) => {
    header.pad(8);
    header.byte(code);
    // A variant is its own signature and then the value: writing a literal "v"
    // in front makes the daemon read the field as a variant holding a variant
    // and silently drop the call.
    header.signature(signature);
    writeValue(header, signature, value);
  };
  put(F_PATH, "o", options.path);
  put(F_INTERFACE, "s", options.interface);
  put(F_MEMBER, "s", options.member);
  put(F_DESTINATION, "s", options.destination);
  if (options.signature) put(F_SIGNATURE, "g", options.signature);

  const body = options.signature ? marshal(options.signature, options.args ?? []) : Buffer.alloc(0);
  const fieldsBuffer = header.toBuffer();

  // The body starts on the 8-boundary after the fields array, so a fields array
  // that is not a multiple of 8 is padded -- and the frame has to carry that
  // padding even when the body is empty, or the peer reads a body that runs past
  // the end and drops the call without answering it.
  //
  const out = Buffer.alloc(HEADER_FIXSIZE + 4 + align8(fieldsBuffer.length) + body.length);
  out.writeUInt8(0x6c, 0); // 'l' little endian
  out.writeUInt8(METHOD_CALL, 1);
  out.writeUInt8(0, 2); // flags: no reply wanted would be 0x1; we always want one
  out.writeUInt8(PROTOCOL_VERSION, 3);
  out.writeUInt32LE(body.length, 4);
  out.writeUInt32LE(serial, 8);
  out.writeUInt32LE(fieldsBuffer.length, 12);
  fieldsBuffer.copy(out, 16);
  body.copy(out, 16 + align8(fieldsBuffer.length));
  return out;
}

function parseMessage(frame: Buffer): Incoming {
  const endian = String.fromCharCode(frame.readUInt8(0));
  if (endian !== "l") throw new Error(`dbus: only little-endian messages are supported (got ${endian})`);
  const type = frame.readUInt8(1);
  const bodyLength = frame.readUInt32LE(4);
  const serial = frame.readUInt32LE(8);
  const arrayLength = frame.readUInt32LE(12);
  const fields = new Reader(frame, 16);
  const out: Incoming = { type, serial, signature: "", body: [] };
  const end = 16 + arrayLength;
  while (fields.offset < end) {
    fields.align(8);
    const code = fields.byte();
    const inner = fields.signature(); // the variant's own signature
    const value = readValue(fields, inner);
    switch (code) {
      case F_PATH:
        out.path = String(value);
        break;
      case F_INTERFACE:
        out.interface = String(value);
        break;
      case F_MEMBER:
        out.member = String(value);
        break;
      case F_ERROR_NAME:
        out.errorName = String(value);
        break;
      case F_REPLY_SERIAL:
        out.replySerial = Number(value);
        break;
      case F_SENDER:
        out.sender = String(value);
        break;
      case F_SIGNATURE:
        out.signature = String(value);
        break;
      case 9: // UNIX_FDS: an fd-backed call we do not make; the count is all we need
        break;
      default:
        break;
    }
  }
  if (bodyLength > 0 && out.signature) {
    const bodyStart = end + (align8(arrayLength) - arrayLength);
    try {
      out.body = unmarshal(frame.subarray(bodyStart, bodyStart + bodyLength), out.signature);
    } catch (error) {
      out.decodeError = new Error(
        `cannot decode ${out.signature} from ${out.interface ?? "?"}.${out.member ?? "reply"}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return out;
}

/** PI_BUDDY_DBUS_DEBUG=1 dumps frames; every wire bug so far was invisible without it. */
function debug(text: string): void {
  if (process.env.PI_BUDDY_DBUS_DEBUG) console.error("[dbus]", text);
}

/** Frames are long; only `PI_BUDDY_DBUS_DEBUG=full` dumps them whole. */
function hex(buffer: Buffer): string {
  const limit = process.env.PI_BUDDY_DBUS_DEBUG === "full" ? buffer.length : 240;
  return buffer.toString("hex", 0, Math.min(buffer.length, limit));
}

export function systemBusAddress(): string {
  const configured = process.env.DBUS_SYSTEM_BUS_ADDRESS;
  if (configured) {
    const unix = /^unix:([^]*)$/.exec(configured);
    if (unix?.[1]) {
      const parts = new Map(unix[1].split(",").map((part) => part.split("=") as [string, string]));
      const path = parts.get("path");
      if (path) return path;
    }
  }
  return "/run/dbus/system_bus_socket";
}
