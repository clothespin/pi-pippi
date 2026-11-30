/**
 * Transport layer between the pi bridge and the device.
 *
 * The bridge process stays dependency-free: BLE is handled by
 * `worker/buddy_ble.py` (bleak), which speaks a tiny newline-delimited JSON
 * control protocol over stdio. Keeping BLE in a child process means
 *  - pi never loads a native BLE binding (crashes in a child are survivable),
 *  - reconnect/scan logic can be swapped for a simulator in tests,
 *  - the same worker is usable from a shell for debugging.
 *
 * Control protocol (bridge -> worker, one JSON object per line):
 *   {"op":"connect","target":"AA:BB:CC:DD:EE:FF"}   connect / reconnect to a device
 *   {"op":"scan","timeout":8}                       list nearby NUS devices
 *   {"op":"write","line":{...}}                     forward one protocol line to the device
 *   {"op":"ping"}                                   liveness probe
 *   {"op":"close"}                                  shut down cleanly
 *
 * Events (worker -> bridge, one JSON object per line):
 *   {"event":"ready","bleak":true,"pid":123}
 *   {"event":"state","connected":bool,"address"?,"name"?,"mtu"?,"secure"?,"error"?}
 *   {"event":"scan_result","address","name","rssi"}
 *   {"event":"scan_done","count":n}
 *   {"event":"line", ...}                           a parsed line from the device
 *   {"event":"log","level":"info|warn|error","msg":"..."}
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { appendFile, existsSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { parseDeviceLine } from "./protocol.ts";

export interface TransportState {
  connected: boolean;
  address?: string;
  name?: string;
  mtu?: number;
  secure?: boolean;
  error?: string;
}

export interface ScanResult {
  address: string;
  name: string;
  rssi?: number;
}

export type TransportListener = (event: TransportEvent) => void;

export type TransportEvent =
  | { type: "state"; state: TransportState }
  | { type: "line"; line: Record<string, unknown> }
  | { type: "scan"; results: ScanResult[] }
  | {
      /**
       * Our worker looked at the shared claim board before reconnecting and found a
       * stamp newer than ours: a human asked for the buddy in another window, and
       * waiting there is the policy now. There is no other way to learn this -- the
       * link under us is the adapter's, not ours, and never had to drop.
       */
      type: "claim_lost";
      holder: number | undefined;
      target?: string;
    }
  | { type: "log"; level: "info" | "warn" | "error"; message: string };

export interface BridgeTransport {
  readonly kind: string;
  state: TransportState;
  start(): Promise<void>;
  connect(target?: string): Promise<void>;
  /**
   * Take the link over from whoever else holds it, then connect.
   *
   * A BlueZ connection belongs to the adapter, not to the process that opened
   * it, so a buddy attached to another pi window is not merely busy: it is
   * unadvertising and therefore undiscoverable, and no amount of retrying from
   * here will reach it. The holder has to be told to let go, and it will not do
   * so on its own, because the bridge only ever connects on human input.
   *
   * Winning is then published, and that is the half this interface cannot do on
   * its own: `release_link` makes the old holder's *link* drop, which its worker
   * reports, but a holder whose link never dropped -- because BlueZ let the second
   * client in without ever disturbing the first -- hears nothing at all, and stays
   * attached to a pet it does not have. See claims.ts and `claim_lost`.
   */
  claim(target?: string): Promise<void>;
  scan(timeoutMs?: number): Promise<ScanResult[]>;
  /** Send one already-serialised protocol line (no trailing newline). */
  write(line: string): void;
  close(): Promise<void>;
  subscribe(listener: TransportListener): () => void;
}

/** Minimal LF-only line splitter (Node's readline also splits on U+2028/U+2029). */
export class NdjsonReader {
  private buffer = "";

  feed(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > 0) lines.push(line);
      index = this.buffer.indexOf("\n");
    }
    return lines;
  }
}

abstract class ListenerBase {
  private listeners = new Set<TransportListener>();

  subscribe(listener: TransportListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected emit(event: TransportEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A listener blowing up must not take the transport down.
      }
    }
  }
}

/**
 * Discards everything. Used when the user disables the bridge but pi still
 * has the extension loaded, and as the fallback when no worker can start.
 */
export class NullTransport extends ListenerBase implements BridgeTransport {
  readonly kind = "null";
  state: TransportState = { connected: false };

  async start(): Promise<void> {}
  async connect(): Promise<void> {}

  async claim(): Promise<void> {}
  async scan(): Promise<ScanResult[]> {
    return [];
  }
  write(_line: string): void {}
  async close(): Promise<void> {}
}

export interface WorkerTransportOptions {
  /** "ble" for the real device, "simulate" for the built-in fake buddy. */
  mode?: "ble" | "simulate";
  python?: string;
  scriptPath?: string;
  /** ms to wait for the worker to report a link after connect(). */
  connectTimeoutMs?: number;
  /** Wire tap: every line to/from the device is appended here (debug + tests). */
  wireLogPath?: string;
  env?: NodeJS.ProcessEnv;
}

type ConnectWaiter = { resolve: () => void; reject: (error: Error) => void };

/** Env-provided numbers can be empty or garbage; never let them become NaN. */
function positive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Python interpreter for the worker, in priority order:
 *   explicit option → $PI_BUDDY_PYTHON → ~/.venvs/pi-buddy (the venv the install
 *   docs create) → python3 on PATH. The venv lookup is what makes `pip install
 *   -r worker/requirements.txt` enough on its own; an explicit choice always
 *   wins, including in tests, which pass their own interpreter.
 */
export function resolvePythonInterpreter(explicit?: string): string {
  const chosen = explicit ?? process.env.PI_BUDDY_PYTHON;
  if (chosen) return chosen;
  const venv = path.join(homedir(), ".venvs", "pi-buddy", "bin", "python");
  return existsSync(venv) ? venv : "python3";
}

export class WorkerTransport extends ListenerBase implements BridgeTransport {
  readonly kind: string;
  state: TransportState = { connected: false };

  private readonly mode: "ble" | "simulate";
  private readonly python: string;
  private readonly scriptPath: string;
  private readonly wireLogPath?: string;
  private readonly connectTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private child?: ChildProcessWithoutNullStreams;
  private readonly stdoutReader = new NdjsonReader();
  private readonly stderrReader = new NdjsonReader();
  private writeQueue: string[] = [];
  private flushing = false;
  private stopping = false;
  private exited?: Promise<number>;
  private bleakReady?: (ok: boolean) => void;
  private bleakSeen = false;

  constructor(options: WorkerTransportOptions = {}) {
    super();
    this.mode = options.mode ?? "ble";
    this.python = resolvePythonInterpreter(options.python);
    this.scriptPath = options.scriptPath ?? defaultWorkerPath();
    this.wireLogPath = options.wireLogPath ?? process.env.PI_BUDDY_WIRE_LOG;
    this.connectTimeoutMs = positive(
      options.connectTimeoutMs ?? Number(process.env.PI_BUDDY_CONNECT_TIMEOUT_MS),
      25_000,
    );
    this.env = options.env ?? process.env;
    this.kind = this.mode === "simulate" ? "simulate" : "ble";
  }

  get workerReady(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.bleakSeen) return resolve(this.mode === "simulate");
      this.bleakReady = resolve;
      // If the worker never gets to say hello, treat it as dead.
      setTimeout(() => resolve(false), 8000).unref?.();
    });
  }

  async start(): Promise<void> {
    if (this.child) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.python, ["-u", this.scriptPath, "--mode", this.mode], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...this.env },
      });
    } catch (error) {
      this.state = { connected: false, error: `worker spawn failed: ${describe(error)}` };
      this.emit({ type: "log", level: "error", message: this.state.error! });
      throw error;
    }
    this.child = child;
    this.stopping = false;

    this.exited = new Promise<number>((resolve) => {
      child.on("exit", (code, signal) => {
        const exitCode = code ?? (signal ? 1 : 0);
        resolve(exitCode);
        if (!this.stopping) {
          this.state = { connected: false, error: `worker exited (${signal ?? code})` };
          this.emit({ type: "state", state: this.state });
          this.emit({ type: "log", level: "error", message: this.state.error! });
        }
        this.child = undefined;
      });
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      for (const line of this.stdoutReader.feed(chunk)) this.handleWorkerLine(line);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      for (const line of this.stderrReader.feed(chunk)) {
        this.emit({ type: "log", level: "warn", message: `worker: ${line}` });
      }
    });

    child.stdin.on("error", (error) => {
      this.emit({ type: "log", level: "error", message: `worker stdin: ${describe(error)}` });
    });
  }

  private handleWorkerLine(raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.emit({ type: "log", level: "warn", message: `worker: ${raw}` });
      return;
    }
    switch (message.event) {
      case "ready":
        this.bleakSeen = true;
        this.bleakReady?.(true);
        this.emit({
          type: "log",
          level: "info",
          message: `ble worker ready (bleak=${String(message.bleak ?? false)})`,
        });
        break;
      case "state": {
        const state: TransportState = {
          connected: Boolean(message.connected),
          address: message.address as string | undefined,
          name: message.name as string | undefined,
          mtu: message.mtu as number | undefined,
          secure: message.secure as boolean | undefined,
          error: message.error as string | undefined,
        };
        this.state = state;
        this.emit({ type: "state", state });
        if (state.connected) {
          for (const waiter of [...this.connectWaiters]) waiter.resolve();
        } else if (state.error) {
          for (const waiter of [...this.connectWaiters]) waiter.reject(new Error(state.error));
        }
        break;
      }
      case "line": {
        const line = message.line;
        if (typeof line === "string") {
          const parsed = parseDeviceLine(line);
          if (parsed) this.forward("rx", JSON.stringify(parsed));
          if (parsed) this.emit({ type: "line", line: parsed });
        } else if (line && typeof line === "object") {
          const parsed = line as Record<string, unknown>;
          this.forward("rx", JSON.stringify(parsed));
          this.emit({ type: "line", line: parsed });
        }
        break;
      }
      case "scan_result":
        this.pendingScan?.push({
          address: String(message.address ?? ""),
          name: String(message.name ?? ""),
          rssi: message.rssi as number | undefined,
        });
        break;
      case "scan_done":
        this.scanResolve?.(this.pendingScan ?? []);
        this.scanResolve = undefined;
        this.pendingScan = undefined;
        break;
      case "claim_lost":
        this.emit({
          type: "claim_lost",
          holder: typeof message.holder === "number" ? message.holder : undefined,
          target: typeof message.target === "string" ? message.target : undefined,
        });
        break;
      case "log":
        this.emit({
          type: "log",
          level: (message.level as "info" | "warn" | "error") ?? "info",
          message: String(message.msg ?? ""),
        });
        break;
      default:
        this.emit({ type: "log", level: "info", message: raw });
    }
  }

  private pendingScan?: ScanResult[];
  private scanResolve?: (results: ScanResult[]) => void;

  async connect(target?: string): Promise<void> {
    await this.link(target, "connect");
  }

  async claim(target?: string): Promise<void> {
    await this.link(target, "claim");
  }

  /**
   * @param op "connect" waits for a link to the device; "claim" additionally
   *   releases a link any other process holds first. Both wait for the worker to
   *   report the link, since returning early would leave callers seeing
   *   `connected: false` after a successful `await`.
   */
  private async link(target: string | undefined, op: "connect" | "claim"): Promise<void> {
    await this.start();
    if (this.state.connected) return;
    await new Promise<void>((resolve, reject) => {
      const waiter: ConnectWaiter = {
        resolve: () => {
          clearTimeout(timer);
          this.connectWaiters.delete(waiter);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          this.connectWaiters.delete(waiter);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.connectWaiters.delete(waiter);
        reject(new Error(this.state.error ? `link failed: ${this.state.error}` : `no link within ${Math.round(this.connectTimeoutMs / 1000)}s`));
      }, this.connectTimeoutMs);
      timer.unref?.();
      this.connectWaiters.add(waiter);
      this.send({ op, target: target ?? null });
    });
  }

  scan(timeoutMs = 8000): Promise<ScanResult[]> {
    return new Promise<ScanResult[]>(async (resolve) => {
      await this.start().catch(() => undefined);
      if (!this.child) return resolve([]);
      if (this.scanResolve) this.scanResolve([]);
      this.pendingScan = [];
      const timer = setTimeout(() => {
        this.scanResolve?.(this.pendingScan ?? []);
        this.scanResolve = undefined;
        this.pendingScan = undefined;
      }, timeoutMs + 2000);
      timer.unref?.();
      this.scanResolve = (results) => {
        clearTimeout(timer);
        resolve(results);
      };
      this.send({ op: "scan", timeout: Math.round(timeoutMs / 1000) });
    });
  }

  write(line: string): void {
    this.forward("tx", line);
    let payload: unknown = line;
    try {
      payload = JSON.parse(line);
    } catch {
      // Never throw from a write: the worker accepts a string line too, and a
      // caller inside pi's event loop must not die over a malformed frame.
      this.emit({ type: "log", level: "warn", message: `write: dropping unparsable frame` });
      return;
    }
    this.send({ op: "write", line: payload });
  }

  private connectWaiters = new Set<ConnectWaiter>();

  private send(command: Record<string, unknown>): void {
    if (!this.child?.stdin.writable) {
      this.emit({ type: "log", level: "warn", message: "worker not running; command dropped" });
      return;
    }
    this.writeQueue.push(JSON.stringify(command));
    void this.flush();
  }

  private async flush(): Promise<void> {
    if (this.flushing || !this.child) return;
    this.flushing = true;
    try {
      while (this.writeQueue.length > 0 && this.child?.stdin.writable) {
        const line = this.writeQueue.shift()! + "\n";
        const ok = this.child.stdin.write(line);
        if (!ok) {
          await new Promise<void>((resolve) => {
            const done = () => resolve();
            this.child?.stdin.once("drain", done);
            // Never block forever on a wedged child.
            const timer = setTimeout(done, 2000);
            timer.unref?.();
          });
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private forward(direction: "tx" | "rx", line: string): void {
    if (!this.wireLogPath) return;
    const record = `${new Date().toISOString()} ${direction} ${line}\n`;
    // Fire-and-forget, but the callback is required: a promise-less fs call
    // that throws would otherwise surface as an unhandled rejection.
    appendFile(this.wireLogPath, record, () => {});
  }

  async close(): Promise<void> {
    const child = this.child;
    // A shutdown must not leave an `await connect()` hanging until its timeout.
    for (const waiter of [...this.connectWaiters]) waiter.reject(new Error("transport closed"));
    if (!child) return;
    this.stopping = true;
    this.send({ op: "close" });
    const exited = this.exited;
    if (!exited) return;
    const finished = await Promise.race([
      exited.then(() => true),
      new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        timer.unref?.();
      }),
    ]);
    if (!finished) {
      child.kill("SIGTERM");
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          timer.unref?.();
        }),
      ]);
    }
    this.child = undefined;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolve worker/buddy_ble.py relative to this file (extensions load via jiti). */
export function defaultWorkerPath(): string {
  const here = typeof import.meta?.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
  return path.resolve(here, "worker", "buddy_ble.py");
}
