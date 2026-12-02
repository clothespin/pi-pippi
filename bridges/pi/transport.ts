/**
 * The contract between the bridge and whatever is carrying the pippi.
 *
 * Two implementations ship here: `BluezTransport` (ble.ts) talks to the pet over
 * BlueZ and the system bus, and `SimTransport` (simulate.ts) answers the
 * protocol itself so the bridge, its tests, and anyone demoing it can run with no
 * radio. Both report the same events, which is the only reason `bridge.ts` can be
 * tested at all: nothing above this file knows or cares how the bytes travel.
 *
 * A transport is not a socket with a `connected` flag. The interesting questions
 * it has to answer are about ownership -- whose session may hold the link, what
 * happens when the link drops by itself, and what the bridge is told when the
 * answer turns out to be "someone else" -- and those answers are why this
 * interface has a `claim` distinct from `connect` and a `claim_lost` event with no
 * equivalent on any socket.
 */

import { appendFile } from "node:fs";

export interface TransportState {
  connected: boolean;
  address?: string;
  name?: string;
  /** ATT_MTU as BlueZ reports it, once known. */
  mtu?: number;
  /** Whether the link is encrypted -- only the device's own ack knows for sure. */
  secure?: boolean;
  /** Why it is not connected, in the words a human should read. */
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
       * The transport looked at the shared claim board before reconnecting and
       * found a stamp newer than ours: a human asked for the pippi in another
       * window, and waiting there is the policy now. There is no other way to
       * learn this -- the link under us is the adapter's, not ours, and never had
       * to drop.
       */
      type: "claim_lost";
      holder: number | undefined;
      target?: string;
    }
  | {
      /**
       * BlueZ refused the pairing this link requires, which no retry can fix: the
       * panel threw away the long-term key this host is still presenting, so every
       * `Connect` fails authentication the moment pairing is attempted. The panel
       * is DisplayOnly -- it answers each attempt by printing a passkey nobody is
       * waiting at -- so from the desk this looks like a pippi that disconnects
       * for ever. The transport stops dialing and says what to type; a human is
       * the only thing in the system that can delete a bond.
       */
      type: "bond_stale";
      address: string;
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
   * A BlueZ connection belongs to the adapter, not to the process that opened it,
   * so a pippi attached to another pi window is not merely busy: it is
   * unadvertising and therefore undiscoverable, and no amount of retrying from
   * here will reach it. The holder has to be told to let go, and it will not do so
   * on its own, because the bridge only ever connects on human input.
   *
   * Winning is then published, and that is the half this interface cannot do on
   * its own: releasing the link makes the old holder's *link* drop, which it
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

/**
 * Every line to and from the device, appended to a file: the only way to see what
 * the pet was actually told after a session is over, and how a bug report about a
 * missing reaction becomes a question about a specific frame.
 */
export class WireTap {
  // No parameter properties anywhere in this repo: the tests run through node's
  // type stripping, which rejects them outright.
  private readonly path?: string;

  constructor(path?: string) {
    this.path = path;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): WireTap {
    return new WireTap(env.PI_PIPPI_WIRE_LOG);
  }

  record(direction: "tx" | "rx", line: string): void {
    if (!this.path) return;
    const record = `${new Date().toISOString()} ${direction} ${line}\n`;
    // Fire-and-forget, but the callback is required: a promise-less fs call that
    // throws would otherwise surface as an unhandled rejection.
    appendFile(this.path, record, () => {});
  }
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

/** Fan-out to listeners. A listener that throws must not take the transport down. */
export class ListenerBase {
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
        // One bad listener is not a reason to stop telling the others.
      }
    }
  }
}

/**
 * Discards everything. Used when the user disables the bridge but pi still has
 * the extension loaded: the pet is off, so there is nowhere to send a snapshot,
 * and every caller still needs something to call.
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
