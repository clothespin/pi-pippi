/**
 * The usage rows: normalisation, transport, and the service's own decisions.
 *
 * These reports are transcribed from what providers actually return through the
 * usage protocol — a subscription's five-hour and weekly windows, a scoped weekly
 * window, a prepaid wallet, Anthropic's extra-usage metric triple — because the
 * whole point of normaliseReport is that the shapes differ per provider and the
 * device must still get honest rows out of it, one per counter.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_USAGE_METERS, MAX_USAGE_TAG_BYTES, USAGE_LOW_DEFAULT, clampSnapshot } from "../protocol.ts";
import {
  UsageService,
  normaliseReport,
  parseQueryResult,
  queryUsage,
  usageReportSpec,
  type UsageReport,
} from "../usage.ts";

const report = (over: Partial<UsageReport>): UsageReport => ({
  providerId: "anthropic",
  providerName: "Anthropic",
  capturedAt: 1_700_000_000_000,
  source: "provider-api",
  semantics: { kind: "consumer-subscription", label: "Claude subscription" },
  buckets: [],
  metrics: [],
  ...over,
});

const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

// ─────────────────────────── one row per counter ───────────────────────────

test("a subscription with three windows gives three rows, not an average", () => {
  // The shape a Claude plan reports: five-hour, seven-day, and a second seven-day
  // window scoped to one model family. Averaging them, or showing only the first,
  // would hide whichever one was about to refuse the next request.
  const r = report({
    buckets: [
      { id: "five_hour", label: "5-hour session", used: 15, limit: 100, unit: "percent", windowMinutes: 5 * HOUR },
      { id: "seven_day", label: "7-day week", used: 62, limit: 100, unit: "percent", windowMinutes: WEEK },
      {
        id: "weekly_scoped",
        label: "7-day week (scoped)",
        used: 91,
        limit: 100,
        unit: "percent",
        windowMinutes: WEEK,
      },
    ],
  });
  const info = normaliseReport(r);
  assert.ok(info);
  assert.deepEqual(
    info.meters.map((m) => [m.tag, m.pct]),
    [
      ["7d*", 9],
      ["7d", 38],
      ["5h", 85],
    ],
  );
});

test("a scoped window is marked, because it is a different limit with the same shape", () => {
  const scoped = report({
    buckets: [{ id: "weekly_scoped", label: "Week", used: 10, limit: 100, unit: "percent", windowMinutes: WEEK }],
  });
  assert.equal(normaliseReport(scoped)?.meters[0].tag, "7d*");

  const wholeAccount = report({
    buckets: [{ id: "weekly_all", label: "Week", used: 10, limit: 100, unit: "percent", windowMinutes: WEEK }],
  });
  assert.equal(normaliseReport(wholeAccount)?.meters[0].tag, "7d");
});

test("windows are tagged by length, since the label is prose and the panel is not", () => {
  const r = report({
    buckets: [
      { id: "a", label: "Rolling half hour", used: 1, limit: 100, unit: "percent", windowMinutes: 30 },
      { id: "b", label: "Session", used: 1, limit: 100, unit: "percent", windowMinutes: 5 * HOUR },
      { id: "c", label: "Month to date", used: 1, limit: 100, unit: "percent", windowMinutes: 30 * DAY },
    ],
  });
  assert.deepEqual(normaliseReport(r)?.meters.map((m) => m.tag).sort(), ["1mo", "30m", "5h"]);
});

test("a window with no length falls back to its words, then its id", () => {
  const words = report({ buckets: [{ id: "util", label: "Weekly usage", used: 20, unit: "percent" }] });
  assert.equal(normaliseReport(words)?.meters[0].tag, "7d");

  // No length, no period in the words: the id is the last thing left that means
  // something, cut to the six bytes the field has.
  const bare = report({ buckets: [{ id: "quota_b7", label: "Quota", used: 20, unit: "percent" }] });
  assert.equal(normaliseReport(bare)?.meters[0].tag, "quotab");
});

test("identical tags are made distinct rather than drawn twice under one label", () => {
  const r = report({
    buckets: [
      { id: "a", label: "Session", used: 10, limit: 100, unit: "percent", windowMinutes: 5 * HOUR },
      { id: "b", label: "Session", used: 20, limit: 100, unit: "percent", windowMinutes: 5 * HOUR },
    ],
  });
  assert.deepEqual(
    normaliseReport(r)?.meters.map((m) => m.tag),
    ["5h", "5h2"],
  );
});

test("a percent bucket is read as usage against a ceiling of 100", () => {
  const used = report({ buckets: [{ id: "s", label: "S", used: 20, unit: "percent" }] });
  assert.equal(normaliseReport(used)?.meters[0].pct, 80);
  const remaining = report({ buckets: [{ id: "s", label: "S", remaining: 37, unit: "percent" }] });
  assert.equal(normaliseReport(remaining)?.meters[0].pct, 37);
});

test("a spend against a money ceiling becomes a percentage of that ceiling", () => {
  const r = report({
    semantics: { kind: "api-key", label: "API key" },
    buckets: [{ id: "cap", label: "Monthly cap", used: 2.5, limit: 10, unit: "usd" }],
  });
  assert.deepEqual(normaliseReport(r)?.meters, [{ tag: "1mo", pct: 75 }]);
});

test("quota published as a metric triple is still a bar", () => {
  // Anthropic's extra-usage cap arrives as three metrics rather than a bucket, and
  // grouping them by their shared prefix is what makes a bar possible at all.
  const r = report({
    metrics: [
      { id: "extra-usage-used", label: "Used this month", value: 4, unit: "currency", currency: "USD" },
      { id: "extra-usage-limit", label: "Monthly limit", value: 20, unit: "currency", currency: "USD" },
      { id: "extra-usage-remaining", label: "Remaining", value: 16, unit: "currency", currency: "USD" },
    ],
  });
  assert.deepEqual(normaliseReport(r)?.meters, [{ tag: "1mo", pct: 80 }]);
});

test("an absent limit is unknown and not unlimited", () => {
  // The protocol is explicit: "an absent limit must not be interpreted as
  // unlimited", so a bare `used` figure says nothing about how much room is left —
  // and a bar drawn from it would be invented.
  const noLimit = report({ buckets: [{ id: "s", label: "S", used: 40, unit: "usd" }] });
  assert.equal(normaliseReport(noLimit)?.meters.some((m) => m.pct !== undefined), false);
});

test("usage over the ceiling reads as empty rather than negative", () => {
  const r = report({ buckets: [{ id: "s", label: "S", used: 140, limit: 100, unit: "percent" }] });
  assert.equal(normaliseReport(r)?.meters[0].pct, 0);
});

// ─────────────────────────────── wallets ───────────────────────────────

test("a prepaid wallet shows what is left and what has gone", () => {
  const r = report({
    semantics: { kind: "api-key", label: "API key" },
    buckets: [{ id: "prepaid", label: "Prepaid", used: 12.5, remaining: 37.5, unit: "usd" }],
  });
  assert.deepEqual(normaliseReport(r)?.meters, [{ tag: "bal", left: 3750, used: 1250, cur: "USD" }]);
});

test("a key with no cap reports what it spent and nothing else", () => {
  const r = report({
    semantics: { kind: "api-key", label: "API key" },
    metrics: [{ id: "usage-total", label: "Total spend", value: 4.2, unit: "currency", currency: "USD" }],
  });
  // Tagged "spend" rather than "bal": a row reading "bal 0.00" under a key that
  // never had a balance would read as an exhausted account.
  assert.deepEqual(normaliseReport(r)?.meters, [{ tag: "spend", used: 420, cur: "USD" }]);
});

test("a balance id whose unit says it is not money is not money", () => {
  // Providers have shipped `credits` as a token count. Turning 500,000 tokens into
  // "$500000.00 left" would be a confident lie on a desk.
  const r = report({
    semantics: { kind: "api-key", label: "API key" },
    metrics: [{ id: "credits", label: "Credits", value: 500_000, unit: "count" }],
  });
  assert.equal(normaliseReport(r), undefined);
});

test("a report with no usable numbers shows no rows", () => {
  assert.equal(normaliseReport(report({ notes: ["nothing available"] })), undefined);
});

test("a wallet and a window in one report draw both, window first", () => {
  const r = report({
    semantics: { kind: "api-key", label: "API key" },
    buckets: [
      { id: "cap", label: "Monthly cap", used: 5, limit: 100, unit: "usd" },
      { id: "prepaid", label: "Prepaid", remaining: 3.25, unit: "usd" },
    ],
  });
  assert.deepEqual(normaliseReport(r)?.meters, [
    { tag: "1mo", pct: 95 },
    { tag: "bal", left: 325, cur: "USD" },
  ]);
});

test("a ceiling is not also drawn as a wallet", () => {
  // The same bucket with a limit is a window. Drawing both would report one number
  // as two facts and fill the panel with a duplicate.
  const r = report({
    buckets: [{ id: "cap", label: "Cap", used: 5, remaining: 5, limit: 10, unit: "usd" }],
  });
  assert.deepEqual(normaliseReport(r)?.meters, [{ tag: "cap", pct: 50 }]);
});

// ─────────────────────────── the alarm threshold ───────────────────────────

test("a threshold travels with the rows it describes", () => {
  const r = report({ buckets: [{ id: "s", label: "Session", used: 96, limit: 100, unit: "percent" }] });
  // The report says 4% left; whether that is worrying is the desk's opinion, so it
  // is stamped on here and drawn by the pet.
  assert.deepEqual(normaliseReport(r, () => 10), { meters: [{ tag: "5h", pct: 4 }], low: 10 });
  // Nobody asked, nothing sent: the device's own default is the whole answer.
  assert.deepEqual(normaliseReport(r), { meters: [{ tag: "5h", pct: 4 }] });
});

test("a threshold of zero is a threshold, not an absent one", () => {
  // "Never blink" is a thing a person may want; treating it as "no opinion" would
  // hand the default back and blink at them anyway.
  const r = report({ buckets: [{ id: "s", label: "Session", used: 50, limit: 100, unit: "percent" }] });
  assert.deepEqual(normaliseReport(r, () => 0), { meters: [{ tag: "5h", pct: 50 }], low: 0 });
});

test("the wire keeps a threshold that is not the default", () => {
  const snap = { total: 1, running: 0, waiting: 0, msg: "x", entries: [], tokens: 0, tokens_today: 0 };
  const meters = [{ tag: "5h", pct: 3 }];
  assert.deepEqual(clampSnapshot({ ...snap, usage: { meters, low: 20 } }).usage, { meters, low: 20 });
  assert.deepEqual(clampSnapshot({ ...snap, usage: { meters, low: USAGE_LOW_DEFAULT } }).usage, { meters });
  assert.deepEqual(clampSnapshot({ ...snap, usage: { meters, low: 400 } }).usage, { meters, low: 100 });
});

// ─────────────────────────────── parsing ───────────────────────────────

test("a ready result parses, and a malformed one is a protocol error", () => {
  const ready = { status: "ready", providerId: "anthropic", source: "refresh", expiresAt: 1, report: report({}) };
  assert.equal(parseQueryResult(ready).ok, true);

  for (const bad of [undefined, null, "ready", {}, { status: "ready" }, { status: "ready", report: {} }]) {
    assert.equal(parseQueryResult(bad).ok, false, `accepted ${JSON.stringify(bad)}`);
  }
});

test("an unavailable result keeps its reason", () => {
  assert.deepEqual(parseQueryResult({ status: "unavailable", reason: "cache-miss" }), {
    ok: false,
    reason: "cache-miss",
  });
  // An unrecognised reason must not be mistaken for a known one: it says the service
  // is ahead of this consumer, not that the account is fine.
  assert.equal(parseQueryResult({ status: "unavailable", reason: "spaghetti" }).reason, "protocol-error");
});

// ─────────────────────────────── transport ───────────────────────────────

class FakeBus {
  private handlers = new Map<string, Set<(data: unknown) => void>>();
  /** What a handler registered as the service does with each request. */
  service: ((request: any) => void) | undefined;
  /** How many times anything asked the bus -- so a test can assert it did not. */
  queries = 0;

  emit(channel: string, data: unknown) {
    if (channel.endsWith(":query:v1") && this.service) {
      this.queries++;
      this.service(data);
      return;
    }
    for (const handler of this.handlers.get(channel) ?? []) handler(data);
  }

  on(channel: string, handler: (data: unknown) => void) {
    const set = this.handlers.get(channel) ?? new Set();
    set.add(handler);
    this.handlers.set(channel, set);
    return () => set.delete(handler);
  }

  notify(channel: string, data: unknown) {
    for (const handler of this.handlers.get(channel) ?? []) handler(data);
  }
}

const SESSION_ID = "session-abc";

/**
 * A context, built once per test and handed back by identity. The service rechecks
 * that the session object it queried is still the session object on `ctx` before it
 * believes an answer, so a fixture that manufactured a fresh object per call would
 * exercise the stale-session path on every poll and prove nothing.
 */
function fixture(): { ctx: any; context: () => any } {
  const ctx = {
    sessionManager: { getSessionId: () => SESSION_ID },
    model: { provider: "anthropic", id: "claude-opus-4-8[1m]" },
  } as any;
  return { ctx, context: () => ctx };
}

const windowsReport = {
  status: "ready",
  providerId: "anthropic",
  source: "refresh",
  expiresAt: Number.MAX_SAFE_INTEGER,
  report: report({
    buckets: [
      { id: "five_hour", label: "5-hour session", used: 25, limit: 100, unit: "percent", windowMinutes: 5 * HOUR },
      { id: "seven_day", label: "7-day week", used: 75, limit: 100, unit: "percent", windowMinutes: WEEK },
    ],
  }),
};

test("nobody answering the query is reported as no service, not as an error", async () => {
  const bus = new FakeBus();
  const { context } = fixture();
  const result = await queryUsage(bus, context(), { refresh: true, signal: new AbortController().signal });
  assert.deepEqual(result, { ok: false, reason: "no-service" });
});

test("a service that answers gets its report through", async () => {
  const bus = new FakeBus();
  bus.service = (request) => request.respond(Promise.resolve(windowsReport));
  const { context } = fixture();
  const result: any = await queryUsage(bus, context(), { refresh: true, signal: new AbortController().signal });
  assert.equal(result.ok, true);
  assert.equal(result.report.providerId, "anthropic");
});

test("an offer made after emit() returns is discarded", async () => {
  const bus = new FakeBus();
  bus.service = (request) => {
    // The protocol closes the offer window when emit returns; a service that
    // answers afterwards has done something the consumer must survive.
    setTimeout(() => request.respond(Promise.resolve(windowsReport)), 5);
  };
  const { context } = fixture();
  const result = await queryUsage(bus, context(), { refresh: true, signal: new AbortController().signal });
  assert.equal(result.ok, false);
  assert.equal((result as any).reason, "no-service");
});

test("cancellation is reported as cancelled and never as a report", async () => {
  const bus = new FakeBus();
  // An accepted offer that never settles: the only way to still be waiting when the
  // caller gives up, which is what cancellation has to survive.
  bus.service = (request) => request.respond(new Promise(() => {}));
  const { context } = fixture();
  const controller = new AbortController();
  const pending = queryUsage(bus, context(), { refresh: true, signal: controller.signal });
  controller.abort();
  assert.deepEqual(await pending, { ok: false, reason: "cancelled" });
});

test("an answer for a session that is no longer this one is dropped", async () => {
  const bus = new FakeBus();
  bus.service = (request) => request.respond(Promise.resolve(windowsReport));
  const { ctx, context } = fixture();
  // The session id moves under the request: the report that arrives belongs to a
  // window the user is no longer looking at.
  const pending = queryUsage(bus, context(), { refresh: true, signal: new AbortController().signal });
  ctx.sessionManager = { getSessionId: () => "someone-else" };
  assert.deepEqual(await pending, { ok: false, reason: "stale-context" });
});

// ─────────────────────────────── the service ───────────────────────────────

const quiet = () => {};

test("the service turns a report into rows and tells the bridge", async () => {
  const bus = new FakeBus();
  bus.service = (request) => {
    if (request.refresh) request.respond(Promise.resolve(windowsReport));
    else request.respond(Promise.resolve({ status: "unavailable", reason: "cache-miss" }));
  };
  let changes = 0;
  const service = new UsageService(bus, {
    intervalMs: 60_000,
    context: fixture().context,
    wanted: () => true,
    onChange: () => changes++,
    log: quiet,
  });
  service.start();
  // The first poll is scheduled with no delay, so give the microtasks a turn.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(service.current, {
    meters: [
      { tag: "7d", pct: 25 },
      { tag: "5h", pct: 75 },
    ],
  });
  assert.equal(changes, 1);
  await service.stop();
});

test("no service in the session means the rows stay off and the polling stops", async () => {
  const bus = new FakeBus();
  let changes = 0;
  const messages: string[] = [];
  const service = new UsageService(bus, {
    intervalMs: 10,
    context: fixture().context,
    wanted: () => true,
    onChange: () => changes++,
    log: (message) => messages.push(message),
  });
  service.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(service.current, undefined);
  assert.equal(changes, 0);
  // It says so once, in terms that explain the absence to whoever reads status.
  assert.equal(messages.length, 1);
  assert.match(messages[0], /no usage service/);
  await service.stop();
});

test("a provider that reports nothing for this model is not retried until the model changes", async () => {
  const bus = new FakeBus();
  let queries = 0;
  bus.service = (request) => {
    queries++;
    request.respond(Promise.resolve({ status: "unavailable", reason: "unsupported" }));
  };
  const service = new UsageService(bus, {
    intervalMs: 10,
    context: fixture().context,
    wanted: () => true,
    onChange: quiet,
    log: quiet,
  });
  service.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  const afterDormant = queries;
  assert.ok(afterDormant >= 1, "it asked at least once");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(queries, afterDormant, "it kept asking a provider that already declined");
  service.modelChanged();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(queries > afterDormant, "a model change should wake it up");
  await service.stop();
});

test("a device nobody is looking at is not worth a provider request", async () => {
  const bus = new FakeBus();
  let queries = 0;
  bus.service = (request) => {
    queries++;
    request.respond(Promise.resolve({ status: "unavailable", reason: "timeout" }));
  };
  const service = new UsageService(bus, {
    intervalMs: 10,
    context: fixture().context,
    wanted: () => false,
    onChange: quiet,
    log: quiet,
  });
  service.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(queries, 0);
  await service.stop();
});

test("a change hint asks the cache, never the provider", async () => {
  const bus = new FakeBus();
  const seen: boolean[] = [];
  bus.service = (request) => {
    seen.push(Boolean(request.refresh));
    request.respond(Promise.resolve({ status: "unavailable", reason: "cache-miss" }));
  };
  const service = new UsageService(bus, {
    intervalMs: 10_000,
    context: fixture().context,
    wanted: () => true,
    onChange: quiet,
    log: quiet,
  });
  service.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const refreshes = seen.filter((refresh) => refresh).length;
  assert.ok(refreshes >= 1);
  bus.notify("usage:changed:v1", { sessionId: SESSION_ID, reason: "updated", providerId: "anthropic" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(seen.includes(false), "a changed hint should have produced a cache-only query");
  assert.equal(seen.filter((refresh) => refresh).length, refreshes, "a hint must not trigger a refresh");
  await service.stop();
});

test("another session's change notification is ignored", async () => {
  const bus = new FakeBus();
  const seen: unknown[] = [];
  bus.service = (request) => {
    seen.push(request);
    request.respond(Promise.resolve({ status: "unavailable", reason: "cache-miss" }));
  };
  const service = new UsageService(bus, {
    intervalMs: 10_000,
    context: fixture().context,
    wanted: () => true,
    onChange: quiet,
    log: quiet,
  });
  service.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const before = seen.length;
  bus.notify("usage:changed:v1", { sessionId: "some-other-window", reason: "updated", providerId: "anthropic" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seen.length, before);
  await service.stop();
});

// ─────────────────────────────── the wire ───────────────────────────────

test("the usage rows are clamped on the way out", () => {
  const snap = { total: 1, running: 0, waiting: 0, msg: "x", entries: [], tokens: 0, tokens_today: 0 };
  // A provider that over-reports must not push the firmware's gauge past full.
  assert.deepEqual(clampSnapshot({ ...snap, usage: { meters: [{ tag: "5h", pct: 140 }] } }).usage, {
    meters: [{ tag: "5h", pct: 100 }],
  });
  assert.deepEqual(clampSnapshot({ ...snap, usage: { meters: [{ tag: "5h", pct: -5 }] } }).usage, {
    meters: [{ tag: "5h", pct: 0 }],
  });
  // A currency that is not three uppercase letters would be drawn as garbage.
  assert.deepEqual(
    clampSnapshot({ ...snap, usage: { meters: [{ tag: "bal", left: 1, cur: "us dollars" }] } }).usage,
    { meters: [{ tag: "bal", left: 1 }] },
  );
  // A tag longer than the field is cut to fit, in the field's own alphabet: an
  // ellipsis is not a character the panel's glyph set has.
  assert.deepEqual(
    clampSnapshot({ ...snap, usage: { meters: [{ tag: "seven-day-week", pct: 10 }] } }).usage,
    { meters: [{ tag: "seven-", pct: 10 }] },
  );
  // A tag the panel cannot spell is not a row: unlabelled bars invite reading one
  // as another, which is the failure the tags exist to prevent.
  assert.equal(clampSnapshot({ ...snap, usage: { meters: [{ tag: "неделя", pct: 10 }] } }).usage, undefined);
  // A meter with nothing to draw is not a row, and no rows is no usage at all.
  assert.equal(clampSnapshot({ ...snap, usage: { meters: [{ tag: "5h" }] } }).usage, undefined);
  assert.equal(clampSnapshot({ ...snap, usage: { meters: [] } }).usage, undefined);
});

test("the wire will not carry more meters than the firmware has rows", () => {
  const snap = { total: 1, running: 0, waiting: 0, msg: "x", entries: [], tokens: 0, tokens_today: 0 };
  const many = Array.from({ length: 9 }, (_, i) => ({ tag: `w${i}`, pct: i }));
  const clamped = clampSnapshot({ ...snap, usage: { meters: many } }).usage;
  assert.equal(clamped?.meters.length, MAX_USAGE_METERS);
  // The tightest survive, which is the point of sorting before cutting.
  assert.deepEqual(clamped?.meters.map((m) => m.pct), [0, 1, 2]);
});

// ─────────────────────────── the stand-in report ───────────────────────────

test("a specified report is a report, and the same normalisation runs over it", () => {
  const spec = usageReportSpec("5h=83,7d=21");
  assert.ok(spec);
  assert.equal(spec.providerId, "spec");
  // Two windows, both stated with a ceiling, so both are bars. Emptiest first --
  // the order is normaliseReport's, not the spec's, which is the point of feeding
  // the stand-in through it.
  assert.deepEqual(normaliseReport(spec), {
    meters: [
      { tag: "7d", pct: 21 },
      { tag: "5h", pct: 83 },
    ],
  });
});

test("the clamps that apply to a provider apply to a specified report", () => {
  // Five windows on a panel with room for three, a name far longer than the tag
  // field, and a window reported past full. All three are things a real provider
  // has done; the stand-in has no exemption, so it is checked here too.
  const spec = usageReportSpec("5h=90,7d=80,1h=70,2d=60,an-overlong-window-name=50");
  assert.ok(spec);
  const info = normaliseReport(spec);
  assert.ok(info);
  assert.equal(info.meters.length, MAX_USAGE_METERS);
  for (const meter of info.meters) assert.ok(Buffer.byteLength(meter.tag) <= MAX_USAGE_TAG_BYTES, meter.tag);

  const over = normaliseReport(usageReportSpec("5h=140"));
  assert.deepEqual(over, { meters: [{ tag: "5h", pct: 100 }] });
});

test("a specified wallet arrives in major units and leaves in minor ones", () => {
  const info = normaliseReport(usageReportSpec("$balance=12.50"));
  assert.ok(info);
  assert.equal(info.meters.length, 1);
  assert.equal(info.meters[0].left, 1250);
  assert.equal(info.meters[0].cur, "USD");
});

test("a spec that does not parse is rejected whole, not drawn in part", () => {
  // Someone sets this from a shell once and never looks at it again; half a row
  // would be read as the provider reporting half a window.
  assert.equal(usageReportSpec(""), undefined);
  assert.equal(usageReportSpec("5h="), undefined);
  assert.equal(usageReportSpec("5h=42,bogus"), undefined);
  assert.equal(usageReportSpec("5h=nearly-half"), undefined);
  assert.equal(usageReportSpec("5h=-4"), undefined);
});

test("a specified report needs no usage service and asks the bus nothing", async () => {
  const bus = new FakeBus();
  let changes = 0;
  const service = new UsageService(bus, {
    intervalMs: 10,
    context: () => undefined, // no session: the ordinary path would give up
    wanted: () => true,
    report: () => usageReportSpec("5h=40"),
    onChange: () => changes++,
    log: quiet,
  });
  service.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(service.current, { meters: [{ tag: "5h", pct: 40 }] });
  assert.equal(changes, 1);
  assert.equal(bus.queries, 0);
  await service.stop();
});
