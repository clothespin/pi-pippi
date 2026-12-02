/**
 * Protocol encoder tests: the numbers here are firmware buffer sizes, so a
 * regression means silently dropped snapshots on the device.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_LINE_BYTES,
  MAX_MSG_BYTES,
  MAX_PROMPT_HINT_BYTES,
  MAX_PROMPT_ID_BYTES,
  MAX_PROMPT_TAG_BYTES,
  MAX_PROMPT_TOOL_BYTES,
  byteLength,
  clampSnapshot,
  encodeSnapshot,
  encodeTurn,
  localMidnightEpoch,
  oneLine,
  sanitizeTag,
  timeSync,
  truncateBytes,
} from "../protocol.ts";

const base = {
  total: 1,
  running: 0,
  waiting: 0,
  msg: "idle",
  entries: [],
  tokens: 0,
  tokens_today: 0,
};

test("clampSnapshot passes a known phase and drops an unknown one", () => {
  assert.equal(clampSnapshot({ ...base, phase: "prefill" }).phase, "prefill");
  assert.equal(clampSnapshot({ ...base, phase: "decode" }).phase, "decode");
  // The firmware switches on the string, so a phase it has never heard of must
  // not reach it; omitting is also how "no phase" travels, so there is no value
  // to send in its place.
  const odd = clampSnapshot({ ...base, phase: "sideways" as never });
  assert.equal("phase" in odd, false);
  assert.equal("phase" in clampSnapshot({ ...base, phase: undefined }), false);
});

test("truncateBytes counts UTF-8 bytes, not characters", () => {
  assert.equal(truncateBytes("abc", 5), "abc");
  // U+2026 is 3 bytes, so a 5 byte budget keeps 2 characters plus the ellipsis.
  assert.equal(truncateBytes("abcdef", 5), "ab\u2026");
  assert.equal(byteLength(truncateBytes("abcdef", 5)), 5);
  assert.equal(truncateBytes("abcdef", 2), "");
});

test("truncateBytes never splits a multi-byte code point", () => {
  const value = "日本語テキスト"; // 3 bytes each
  for (let max = 1; max <= 20; max++) {
    const out = truncateBytes(value, max);
    assert.ok(byteLength(out) <= max, `${JSON.stringify(out)} exceeds ${max}`);
    // No replacement characters means no split code point.
    assert.ok(!out.includes("\uFFFD"));
  }
});

test("oneLine collapses newlines that would break NDJSON framing", () => {
  assert.equal(oneLine("line1\nline2\r\n\ttabbed"), "line1 line2 tabbed");
  const encoded = JSON.stringify({ msg: oneLine("a\nb") });
  assert.ok(!encoded.includes("\n"));
});

test("clampSnapshot respects every device field budget", () => {
  const clamped = clampSnapshot({
    ...base,
    msg: "x".repeat(200),
    entries: Array.from({ length: 40 }, (_, i) => `entry ${i} ${"y".repeat(200)}`),
    prompt: { id: "i".repeat(100), tool: "t".repeat(100), hint: "h".repeat(400) },
  });
  assert.equal(byteLength(clamped.msg), MAX_MSG_BYTES);
  assert.equal(clamped.entries.length, MAX_ENTRIES);
  for (const entry of clamped.entries) assert.ok(byteLength(entry) <= MAX_ENTRY_BYTES);
  assert.equal(byteLength(clamped.prompt!.id), MAX_PROMPT_ID_BYTES);
  assert.equal(byteLength(clamped.prompt!.tool), MAX_PROMPT_TOOL_BYTES);
  assert.equal(byteLength(clamped.prompt!.hint), MAX_PROMPT_HINT_BYTES);
});

test("negative counters are clamped (device reads unsigned)", () => {
  const clamped = clampSnapshot({ ...base, total: -3, running: -1, waiting: -2, tokens: -5, tokens_today: -9 });
  assert.deepEqual(
    { total: clamped.total, running: clamped.running, waiting: clamped.waiting, tokens: clamped.tokens, tokens_today: clamped.tokens_today },
    { total: 0, running: 0, waiting: 0, tokens: 0, tokens_today: 0 },
  );
});

test("ctx is rounded, clamped, and omitted when unknown", () => {
  assert.equal(clampSnapshot({ ...base, ctx: 63.6 }).ctx, 64);
  assert.equal(clampSnapshot({ ...base, ctx: 140 }).ctx, 100);
  assert.equal(clampSnapshot({ ...base, ctx: -8 }).ctx, 0);
  // Unknown is not zero: with no field the device draws "n/a", and a snapshot
  // that claimed 0% would read as a window nobody has used.
  assert.equal("ctx" in clampSnapshot({ ...base, ctx: undefined }), false);
  assert.equal("ctx" in clampSnapshot({ ...base, ctx: NaN }), false);
});

test("a worst-case snapshot still fits one BLE notification", () => {
  // Firmware parses with StaticJsonDocument<1024>; an oversized line is dropped
  // silently on the device, so this bound is the contract.
  const line = encodeSnapshot({
    total: 999_999,
    running: 1,
    waiting: 1,
    completed: true,
    msg: "m".repeat(500),
    entries: Array.from({ length: 40 }, (_, i) => `entry ${i} ${"e".repeat(400)}`),
    tokens: 12_345_678,
    tokens_today: 8_765_432,
    prompt: { id: "p".repeat(200), tool: "t".repeat(200), hint: "h".repeat(600) },
  });
  assert.ok(byteLength(line) <= MAX_LINE_BYTES, `line is ${byteLength(line)} bytes`);
  const parsed = JSON.parse(line) as { entries: unknown[]; prompt: { hint: string } };
  // Entry count is clamped to the device's TRANSCRIPT_MAX first; if the worst case still
  // does not fit, trailing entries are dropped rather than emitting an unparsable
  // line -- and "trailing" is load-bearing, because entries are newest first, so
  // what the pane loses is the oldest thing the pet knew and never the news.
  assert.ok(parsed.entries.length > 0 && parsed.entries.length <= MAX_ENTRIES);
  const survivors = parsed.entries as string[];
  assert.match(survivors[0], /^entry 0 /, "the newest entry is the last one dropped");
  for (let i = 1; i < survivors.length; i++) {
    assert.ok(
      Number(survivors[i].match(/^entry (\d+) /)?.[1]) ===
        Number(survivors[i - 1].match(/^entry (\d+) /)?.[1]) + 1,
      "what survives is the newest run of entries, in order",
    );
  }
  assert.ok(byteLength(parsed.prompt.hint) <= MAX_PROMPT_HINT_BYTES);
});

test("encodeSnapshot keeps the completed flag when present", () => {
  const parsed = JSON.parse(encodeSnapshot({ ...base, completed: true })) as { completed?: boolean };
  assert.equal(parsed.completed, true);
  const without = JSON.parse(encodeSnapshot(base)) as { completed?: boolean };
  assert.equal(without.completed, undefined);
});

test("encodeTurn drops oversize events and long tails", () => {
  const small = encodeTurn({ evt: "turn", role: "assistant", content: [{ type: "text", text: "hi" }] });
  assert.ok(small);
  assert.equal((JSON.parse(small!) as { evt: string }).evt, "turn");

  const huge = encodeTurn({
    evt: "turn",
    role: "assistant",
    content: [{ type: "text", text: "x".repeat(5000) }],
  });
  assert.equal(huge, null);

  const many = encodeTurn({
    evt: "turn",
    role: "assistant",
    content: Array.from({ length: 40 }, (_, i) => ({ type: "text", text: `block ${i} ${"t".repeat(20)}` })),
  });
  assert.ok(many, "under 4KB should be kept, trimmed to the line budget");
  assert.ok(byteLength(many!) <= MAX_LINE_BYTES);
  assert.ok((JSON.parse(many!) as { content: unknown[] }).content.length < 40);
});

test("timeSync sends [epoch, seconds east of UTC]", () => {
  const sync = timeSync(new Date("2026-01-01T00:00:00Z"));
  assert.equal(sync.time[0], Math.floor(Date.UTC(2026, 0, 1) / 1000));
  // `===` not strictEqual: -0 % 60 is -0 in UTC and Object.is says no.
  assert.ok(sync.time[1] % 60 === 0, `offset ${sync.time[1]} is not whole minutes`);
  assert.ok(Math.abs(sync.time[1]) <= 14 * 3600);
});

test("localMidnightEpoch is the start of the local day", () => {
  const midnight = localMidnightEpoch();
  const now = new Date(midnight * 1000);
  assert.equal(now.getHours(), 0);
  assert.equal(now.getMinutes(), 0);
  assert.equal(now.getSeconds(), 0);
});

test("prompt hint budget matches the firmware's char[44]", () => {
  const clamped = clampSnapshot({ ...base, prompt: { id: "a", tool: "Bash", hint: "h".repeat(100) } });
  assert.equal(byteLength(clamped.prompt!.hint), MAX_PROMPT_HINT_BYTES);
});

// --- session tag: which pi window is asking ---------------------------------

test("tag budget matches the firmware's char[8]", () => {
  const clamped = clampSnapshot({ ...base, prompt: { id: "a", tool: "Bash", hint: "x", tag: "supercalifragilisticexpialidocious" } });
  assert.equal(byteLength(clamped.prompt!.tag!), MAX_PROMPT_TAG_BYTES);
});

test("a tag with nothing the panel could draw is omitted, not sent empty", () => {
  for (const value of ["🙂", "セッション", "   \t ", "", "\u0001\u0002"]) {
    const clamped = clampSnapshot({ ...base, prompt: { id: "a", tool: "Bash", hint: "x", tag: value } });
    assert.equal(clamped.prompt!.tag, undefined, `expected no tag for ${JSON.stringify(value)}`);
  }
});

test("sanitizeTag keeps the drawable part of mixed scripts", () => {
  assert.equal(sanitizeTag("café-2"), "caf-2");
  // A dropped character leaves its neighbours joined by whatever was either side.
  // Ugly, but collapsing it would be inventing a character the user did not type.
  assert.equal(sanitizeTag("x-π-y"), "x--y");
  assert.equal(sanitizeTag("  two   words  "), "two-wor");
  // Whitespace joins rather than vanishing, so a tag from a spaced directory
  // name still reads as the name.
  assert.equal(sanitizeTag("a\nb"), "a-b");
  assert.equal(sanitizeTag("   \t  "), "");
  assert.equal(sanitizeTag(""), "");
});

test("a tag cannot push a snapshot past the device line budget", () => {
  const line = encodeSnapshot({
    ...base,
    entries: Array.from({ length: MAX_ENTRIES }, () => "e".repeat(MAX_ENTRY_BYTES)),
    prompt: { id: "i".repeat(200), tool: "t".repeat(60), hint: "h".repeat(400), tag: "x".repeat(90) },
  });
  assert.ok(byteLength(line) <= MAX_LINE_BYTES, `line was ${byteLength(line)} bytes`);
  assert.ok(JSON.parse(line).prompt.tag);
});

test("a full pane of ordinary entries reaches the device whole", () => {
  // The point of raising the entry count is scrollback in the pane, which only
  // happens if a full pane actually arrives. Entries are `HH:MM ` plus the tool and
  // its argument, which is what this measures: nothing arrives clipped, and the
  // count is not quietly reduced to fit by the encoder.
  const entries = Array.from({ length: MAX_ENTRIES }, (_, i) => `14:0${i} bash ls -la src/${"ab".repeat(6)}`);
  const line = encodeSnapshot({ ...base, entries });
  assert.ok(byteLength(line) <= MAX_LINE_BYTES, `line is ${byteLength(line)} bytes`);
  assert.deepEqual((JSON.parse(line) as { entries: string[] }).entries, entries);
});

// --- throughput rows: prefill / decode --------------------------------------

test("speeds survive the encoder as whole numbers", () => {
  const parsed = JSON.parse(encodeSnapshot({ ...base, prefill: 2048.7, decode: 91.2 })) as {
    prefill?: number;
    decode?: number;
  };
  assert.equal(parsed.prefill, 2049);
  assert.equal(parsed.decode, 91);
});

test("an unmeasured speed is absent from the line, not zero", () => {
  // The firmware reads an absent field as 0 and prints "n/a". A literal 0 in
  // the JSON would mean the same thing on the screen but not in reasoning: it
  // would say the model ran at zero tokens a second.
  for (const value of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const snapshot = clampSnapshot({ ...base, prefill: value, decode: value });
    assert.equal("prefill" in snapshot, false, `${String(value)} must not become a rate`);
    assert.equal("decode" in snapshot, false);
    assert.equal("prefill" in JSON.parse(encodeSnapshot(snapshot)), false);
  }
});

test("an absurd rate is bounded to what the firmware field can hold", () => {
  const clamped = clampSnapshot({ ...base, prefill: 1e12, decode: 99_999.4 });
  assert.equal(clamped.prefill, 99_999);
  assert.equal(clamped.decode, 99_999);
});

test("two more rows still fits the firmware's line buffer", () => {
  // data.h parses a capped-length line; a snapshot that overflowed it would be
  // silently dropped and the pet would look frozen.
  const line = encodeSnapshot({
    ...base,
    prefill: 12345,
    decode: 678,
    msg: "generating",
    entries: ["one", "two", "three", "four", "five"],
  });
  assert.ok(
    byteLength(line) <= MAX_LINE_BYTES,
    `${byteLength(line)} bytes exceeds the ${MAX_LINE_BYTES} byte buffer`,
  );
});
