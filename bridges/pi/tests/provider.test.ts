/**
 * The provider badge key: what the bridge puts on the wire, and whether the two
 * ends of the wire agree about which providers have a mark.
 *
 * A key the bridge invents and the firmware has never heard of is drawn as a hashed
 * square, which looks exactly like a broken logo and is exactly a gap in the roster,
 * so the list here and PROVIDER_BADGE_IDS in src/provider_badges.cpp are compared
 * rather than kept in sync by somebody remembering.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  MAX_PROVIDER_BYTES,
  PROVIDER_BADGE_KEYS,
  clampSnapshot,
  encodeSnapshot,
  providerBadgeKey,
} from "../protocol.ts";
import { PippiBridge, MemoryStateStore } from "../bridge.ts";
import type { BridgeTransport, ScanResult, TransportEvent } from "../transport.ts";

/** The quiet transport: this file is about which fields appear, not the radio. */
class Sink implements BridgeTransport {
  readonly kind = "sink";
  state = { connected: false };
  sent: string[] = [];
  async start(): Promise<void> {}
  async connect(): Promise<void> {}
  async claim(): Promise<void> {}
  async scan(): Promise<ScanResult[]> {
    return [];
  }
  write(line: string): void {
    this.sent.push(line);
  }
  async close(): Promise<void> {}
  subscribe(_listener: (event: TransportEvent) => void): () => void {
    return () => {};
  }
}

test("a provider is named one way, whatever the user typed", () => {
  assert.equal(providerBadgeKey("Anthropic"), "anthropic");
  assert.equal(providerBadgeKey("LM Studio"), "lmstudio");
  assert.equal(providerBadgeKey("Hugging Face"), "huggingface");
  assert.equal(providerBadgeKey("xAI"), "xai");
  // pi's own catalog spelling for Moonshot, and the brand it ships under.
  assert.equal(providerBadgeKey("moonshotai"), "moonshot");
  assert.equal(providerBadgeKey("Kimi For Coding"), "moonshot");
  // ...and the codex endpoint is still OpenAI's account.
  assert.equal(providerBadgeKey("openai-codex"), "openai");
  // Two spellings of one local server must be one colour square.
  assert.equal(providerBadgeKey("llama-swap"), providerBadgeKey("llama_swap"));
});

test("nothing to draw is undefined, not an empty string", () => {
  assert.equal(providerBadgeKey(undefined), undefined);
  assert.equal(providerBadgeKey(null), undefined);
  assert.equal(providerBadgeKey(""), undefined);
  // A name with no letters in it is not a name.
  assert.equal(providerBadgeKey("::_-"), undefined);
});

test("the key fits the device's field, and the truncation happens here", () => {
  // The firmware hashes the key it is sent to colour a square it has no art for, so
  // a key clamped in two places means two colours for one gateway.
  const long = "very-long-gateway-name-from-a-config-file.example";
  const key = providerBadgeKey(long);
  assert.ok(key !== undefined);
  assert.ok(Buffer.byteLength(key, "utf8") <= MAX_PROVIDER_BYTES, `clamped to ${key}`);
  assert.equal(providerBadgeKey(long), providerBadgeKey(long.toUpperCase()));

  const line = encodeSnapshot({
    total: 1,
    running: 0,
    waiting: 0,
    msg: "idle",
    entries: [],
    tokens: 0,
    tokens_today: 0,
    provider: key,
  });
  assert.ok(line !== null);
  assert.equal(JSON.parse(line).provider, key);
});

test("an absent provider is absent from the wire, not empty", () => {
  const base = {
    total: 1,
    running: 0,
    waiting: 0,
    msg: "idle",
    entries: [],
    tokens: 0,
    tokens_today: 0,
  };
  // "no provider" and "unchanged" must not be two spellings, or a mark outlives the
  // session it belonged to: the device clears its field on absent.
  const noKey = clampSnapshot(base);
  assert.equal("provider" in noKey, false);
  const emptyKey = clampSnapshot({ ...base, provider: "" });
  assert.equal("provider" in emptyKey, false);
  assert.equal(JSON.parse(encodeSnapshot({ ...base, provider: "" })!).provider, undefined);
  const set = clampSnapshot({ ...base, provider: "anthropic" });
  assert.equal(set.provider, "anthropic");
});

test("the bridge only repaints for a provider that changed", () => {
  const sink = new Sink();
  const bridge = new PippiBridge(sink, new MemoryStateStore());
  assert.equal(bridge.buildSnapshot().provider, undefined);

  bridge.noteProvider("anthropic");
  assert.equal(bridge.buildSnapshot().provider, "anthropic");

  // Re-announcing the same provider under another spelling is the same provider.
  const before = bridge.buildSnapshot().provider;
  bridge.noteProvider("Anthropic");
  assert.equal(bridge.buildSnapshot().provider, before);

  // And a session that stops knowing clears the badge rather than keeping the last one.
  bridge.noteProvider(undefined);
  assert.equal("provider" in bridge.buildSnapshot(), false);
});

test("the roster the bridge sends matches the art the firmware holds", () => {
  // The firmware repo publishes provider_badges.json (tools/make_badges.py);
  // this repo vendors the copy. Reading src/provider_badges.cpp across a repo
  // boundary that no longer exists would read as a missing file, so the
  // published roster is the seam: bumping the fixture is the firmware's
  // PR, bumping PROVIDER_BADGE_KEYS is the matching bridge PR, and this
  // test fails if the two lists ever disagree.
  const fixture = JSON.parse(
    readFileSync(new URL("fixtures/provider_badges.json", import.meta.url), "utf8"),
  ) as { ids: string[] };
  const ids = fixture.ids;
  assert.ok(ids.length > 0, "no ids in the fixture -- the published file's shape changed");
  assert.deepEqual([...PROVIDER_BADGE_KEYS].sort(), [...ids].sort());

  // The wire field is a byte shorter than the device's, which is the terminator.
  for (const id of ids) assert.ok(Buffer.byteLength(id, "utf8") <= MAX_PROVIDER_BYTES, id);
});
