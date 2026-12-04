/**
 * A pippi that is not there.
 *
 * The bridge is mostly a state machine about ownership, prompts and file
 * transfer, and none of that needs a radio to be wrong or right. This transport
 * answers the device protocol itself -- the same acks, the same prompt behaviour,
 * the same counters -- so `npm test` covers the bridge end to end and
 * `dev-run.mjs --simulate` can drive a full session on a laptop with the BLE
 * switched off.
 *
 * It is a stand-in, not a simulator of the device's bugs: it never fragments a
 * line, never runs out of heap, and always answers. Radio behaviour -- MTU,
 * fragmentation, drops, the claim board's timing -- only `ble.ts` exercises, and
 * only a real pippi settles those.
 */

import { parseDeviceLine } from "./protocol.ts";
import { ListenerBase, WireTap, type BridgeTransport, type ScanResult, type TransportState } from "./transport.ts";

export interface SimTransportOptions {
  /** Answer every prompt this way, as if a human were quick: "once" | "always" | "deny". */
  autoDecision?: string;
  autoDelayMs?: number;
  address?: string;
  name?: string;
  /**
   * The firmware version the stand-in reports in its status ack. Absent is the
   * common case — a panel that has never answered for a version is "unknown",
   * which the bridge treats as "cannot render question kinds".
   */
  version?: string;
  wireLogPath?: string;
  log?: (level: "info" | "warn", message: string) => void;
}

/** The pet's side of the protocol, minus the pet. */
class FakePippi {
  readonly address = "SIM-000000";
  readonly name = "Pippi-SIM";
  readonly secure = true;
  readonly mtu = 23;

  private up = 0;
  private charBytes = 0;
  private fileBytes = 0;
  private currentFile = "";
  private currentSize = 0;
  private pendingPrompt?: string;
  // Plain fields, assigned in the constructor: node's type stripping rejects
  // TypeScript parameter properties, and this file is imported by the tests.
  private readonly autoDecision: string | undefined;
  private readonly autoDelayMs: number;
  private readonly emitLine: (line: Record<string, unknown>) => void;
  private readonly version: string | undefined;

  constructor(
    autoDecision: string | undefined,
    autoDelayMs: number,
    emitLine: (line: Record<string, unknown>) => void,
    version: string | undefined,
  ) {
    this.autoDecision = autoDecision;
    this.autoDelayMs = autoDelayMs;
    this.emitLine = emitLine;
    this.version = version;
  }

  private status(): Record<string, unknown> {
    this.up += 1;
    return {
      name: this.name,
      // A real panel answers its firmware version here (version.h); the bridge's
      // question-kind gate reads it, and a stand-in that never says is "unknown".
      ...(this.version === undefined ? {} : { version: this.version }),
      owner: "Sim",
      sec: this.secure,
      bat: { pct: 87, mV: 4012, mA: -120, usb: true },
      sys: { up: 8412 + this.up, heap: 84200, fsFree: 1_200_000, fsTotal: 4_194_304 },
      stats: { appr: 42, deny: 3, vel: 8, nap: 12, lvl: 5 },
    };
  }

  /** The replies this write earns, in order. */
  handle(line: Record<string, unknown>): Array<Record<string, unknown>> {
    const ack = (name: string, extra: Record<string, unknown> = {}) => [{ ack: name, ok: true, n: 0, ...extra }];
    switch (line.cmd) {
      case "status":
        return ack("status", { data: this.status() });
      case "name":
      case "owner":
      case "unpair":
        return ack(String(line.cmd));
      case "char_begin":
        this.charBytes = 0;
        this.fileBytes = 0;
        return ack("char_begin");
      case "file":
        this.currentFile = String(line.path ?? "");
        this.currentSize = Number(line.size ?? 0);
        this.fileBytes = 0;
        return ack("file");
      case "chunk": {
        const raw = decodeChunk(String(line.d ?? ""));
        if (raw === undefined) {
          return [{ ack: "chunk", ok: false, n: this.fileBytes, error: "chunk: not base64" }];
        }
        this.fileBytes += raw;
        return [{ ack: "chunk", ok: true, n: this.fileBytes }];
      }
      case "file_end": {
        const ok = this.currentSize === 0 || this.fileBytes === this.currentSize;
        const reply: Record<string, unknown> = { ack: "file_end", ok, n: this.fileBytes };
        if (!ok) reply.error = `wrote ${this.fileBytes} of ${this.currentSize}`;
        this.charBytes += this.fileBytes;
        this.fileBytes = 0;
        return [reply];
      }
      case "char_end":
        return [{ ack: "char_end", ok: true, n: this.charBytes }];
      case "permission":
        // A bridge should not send decisions; ignore quietly.
        return [];
    }
    if (line.prompt !== undefined) {
      const prompt = line.prompt as Record<string, unknown>;
      const id = prompt.id === undefined ? undefined : String(prompt.id);
      // Any question still owed that is not this one has been replaced on the panel, and
      // a pippi that answers a question nobody is asking is a bug in the toy.
      this.cancelOwed(id);
      if (this.autoDecision && id && id !== this.pendingPrompt) {
        this.pendingPrompt = id;
        this.scheduleDecision(id, this.autoDecision);
      }
      return [];
    }
    // A snapshot with no prompt means the panel cleared the question. Whatever answer was
    // counted out for it belongs to a screen that no longer shows it, and sending it would
    // let the toy invent a decision the human never made.
    this.pendingPrompt = undefined;
    this.cancelOwed();
    // Time sync and the rest of a plain snapshot need no reply.
    return [];
  }

  /** Answers this stand-in has promised and not yet sent, by the prompt they answer. */
  private readonly owed = new Map<string, ReturnType<typeof setTimeout>>();

  private scheduleDecision(id: string, decision: string): void {
    const timer = setTimeout(() => {
      this.owed.delete(id);
      this.emitLine({ cmd: "permission", id, decision });
    }, this.autoDelayMs);
    // Never hold the process open for a prompt nobody answered.
    timer.unref?.();
    this.owed.set(id, timer);
  }

  /**
   * Forget every promised answer except `keep` -- which is nothing at all when the panel
   * has cleared the question. Pairs with the device's own behaviour: a real panel erases
   * the dialog the moment a snapshot arrives without a prompt in it.
   */
  private cancelOwed(keep?: string): void {
    for (const [id, timer] of [...this.owed]) {
      if (id === keep) continue;
      clearTimeout(timer);
      this.owed.delete(id);
    }
  }
}

function decodeChunk(text: string): number | undefined {
  try {
    return Buffer.from(text, "base64").length;
  } catch {
    return undefined;
  }
}

/**
 * A transport whose pippi is a few lines of TypeScript.
 *
 * There is no link to keep and nobody to claim it from, so `connect()` cannot
 * fail and `claim()` is `connect()`: the ownership rules live above this, in
 * bridge.ts, and are the thing worth testing here.
 */
export class SimTransport extends ListenerBase implements BridgeTransport {
  readonly kind = "simulate";
  state: TransportState = { connected: false };

  private readonly fake: FakePippi;
  private readonly tap: WireTap;
  private log: (level: "info" | "warn", message: string) => void;
  private scanning = false;

  constructor(options: SimTransportOptions = {}) {
    super();
    this.log = options.log ?? (() => {});
    this.tap = new WireTap(options.wireLogPath ?? process.env.PI_PIPPI_WIRE_LOG);
    this.fake = new FakePippi(
      options.autoDecision ?? process.env.PI_PIPPI_AUTO_ANSWER,
      options.autoDelayMs ?? numberFromEnv(process.env.PI_PIPPI_AUTO_DELAY_MS, 200),
      (line) => {
        this.tap.record("rx", JSON.stringify(line));
        this.emit({ type: "line", line });
      },
      options.version,
    );
  }

  async start(): Promise<void> {
    this.emit({ type: "log", level: "info", message: "simulated pippi ready" });
  }

  async connect(): Promise<void> {
    this.state = {
      connected: true,
      address: this.fake.address,
      name: this.fake.name,
      mtu: this.fake.mtu,
      secure: this.fake.secure,
    };
    this.emit({ type: "state", state: this.state });
  }

  async claim(target?: string): Promise<void> {
    await this.connect();
    void target;
  }

  async scan(): Promise<ScanResult[]> {
    this.scanning = true;
    const results = [{ address: this.fake.address, name: this.fake.name, rssi: -50 }];
    this.emit({ type: "scan", results });
    this.scanning = false;
    return results;
  }

  write(line: string): void {
    this.tap.record("tx", line);
    const parsed = parseDeviceLine(line);
    if (!parsed) {
      this.log("warn", "write: dropping unparsable frame");
      return;
    }
    for (const reply of this.fake.handle(parsed)) this.emit({ type: "line", line: reply });
  }

  get isScanning(): boolean {
    return this.scanning;
  }

  async close(): Promise<void> {
    this.state = { connected: false };
    this.emit({ type: "state", state: this.state });
  }
}

function numberFromEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
