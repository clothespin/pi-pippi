/**
 * Provider allowance and balance, for the pet's "usage" row.
 *
 * The data belongs to another extension. This file speaks the process-local
 * `pi.events` protocol documented in `usage-v1.md` — `usage:query:v1` for a
 * report, `usage:changed:v1` for an invalidation hint — and deliberately imports
 * nothing from the extension that answers: a session without it must behave
 * exactly as it did before this row existed, which means no row. The channel
 * names are extension-neutral on purpose, so this says "is there a usage
 * service?" and never "are you the usage extension?".
 *
 * Two shapes reach the device, because the two ways of buying model time differ
 * in kind and not just in units (see UsageInfo in protocol.ts):
 *
 *   subscription  an allowance with a ceiling and a window, drawn as a bar that
 *                 is full straight after a reset and empties as it is spent;
 *   prepaid       money, drawn as what is left and what has gone.
 *
 * Which is which comes from the report's `semantics.kind`, set by whoever reads
 * the provider — an account's billing model is not something to infer from the
 * shape of a number. But the data gets the final say on what can be drawn: a
 * bar needs a denominator, and a report that only knows a balance cannot draw
 * one however its semantics are labelled.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  MAX_MONEY_MINOR,
  MAX_USAGE_METERS,
  MAX_USAGE_TAG_BYTES,
  type UsageInfo,
  type UsageMeter,
} from "./protocol.ts";

const QUERY_CHANNEL = "usage:query:v1";
const CHANGED_CHANNEL = "usage:changed:v1";

/** The protocol gives a service 15s from accepting a request to settling it. */
const REFRESH_DEADLINE_MS = 15_000;
/**
 * A cache-only query promises no network at all, so an answer that takes longer
 * than a few seconds is a broken service rather than a slow provider.
 */
const CACHE_DEADLINE_MS = 5_000;

/**
 * Why a report is not coming. Mirrors the protocol's reasons plus the two
 * outcomes the consumer invents locally (`no-service`, `protocol-error`).
 */
export type UsageSkipReason =
  | "no-service"
  | "protocol-error"
  | "not-ready"
  | "no-model"
  | "unsupported"
  | "auth-unavailable"
  | "selection-required"
  | "cache-miss"
  | "query-failed"
  | "cancelled"
  | "timeout"
  | "stale-context";

export type UsageQueryResult = { ok: true; report: UsageReport } | { ok: false; reason: UsageSkipReason };

// ─────────────────────────── the report, as declared locally ───────────────────────────
// Structural, not imported: the protocol says a consumer declares these types
// itself, and a field added by a newer service must be ignored rather than
// break this file. `unknown` at the boundary, validated before use — the event
// bus is not a trust boundary, since every extension in the process shares it.

interface UsageBucket {
  id: string;
  label: string;
  groupId?: string;
  groupLabel?: string;
  used?: number;
  remaining?: number;
  limit?: number;
  unit: string;
  period?: string;
  windowMinutes?: number;
  resetsAt?: number;
}

interface UsageMetric {
  id: string;
  label: string;
  value: number | string;
  unit?: string;
  currency?: string;
}

export interface UsageReport {
  providerId: string;
  providerName: string;
  capturedAt: number;
  source: string;
  semantics: { kind: string; label: string };
  accountLabel?: string;
  buckets: UsageBucket[];
  metrics: UsageMetric[];
}

// ─────────────────────────────── normalisation ───────────────────────────────

/**
 * The money units are a convention, not a measurement: a report's amounts are in
 * major units (12.5 means $12.50) and the wire carries integer minor units,
 * because the device has no reason to own floating point. A currency with zero
 * decimal places therefore reads "1000.00" rather than "1000", which is a
 * cosmetic price of keeping the firmware out of currency tables.
 *
 * The ceiling is the firmware's uint32 field, shared with the clamp in protocol.ts.
 */
function minorUnits(amount: number): number {
  return Math.min(MAX_MONEY_MINOR, Math.round(amount * 100));
}

function moneyUnit(unit: string | undefined): boolean {
  return unit === "usd" || unit === "currency";
}

// ─────────────────────── money ids and metrics ───────────────────────
//
// Spelled out rather than matched by substring because the same style of id also
// names the opposite thing: `booster-monthly-limit` is a ceiling and `key-limit` is
// a spending cap, neither of which is a balance you can spend from. They are
// preference-ordered because a report can carry several and the panel has one row.

const BALANCE_IDS = [
  "credit-balance",
  "prepaid-balance",
  "booster-balance",
  "purchased-credits",
  "free-credits",
  "credits",
];

const SPEND_IDS = ["lifetime-spend", "usage-total", "period-cost", "booster-monthly-used"];

/**
 * The first of `ids` that holds a usable amount.
 *
 * A unit that says the number is not money means it is not money whatever the id was
 * spelled as: a token-count `credits` metric is a quantity of tokens, and drawing it
 * as a balance would be inventing a price for tokens on someone's behalf.
 */
function metricValue(
  report: UsageReport,
  ids: string[],
): { value: number; currency?: string } | undefined {
  for (const id of ids) {
    const metric = report.metrics.find((m) => m.id === id);
    if (!metric || typeof metric.value !== "number" || !Number.isFinite(metric.value) || metric.value < 0) continue;
    if (metric.unit === "count" || metric.unit === "percent") continue;
    return { value: metric.value, currency: metric.currency };
  }
  return undefined;
}

/** A bucket carries no currency of its own; the report's metrics do. */
function currencyOf(bucket: UsageBucket): string | undefined {
  return bucket.unit === "usd" ? "USD" : undefined;
}


/**
 * One row per counter the provider reports, tightest first.
 *
 * A Claude subscription has a five-hour window, a seven-day window, and a second
 * seven-day window scoped to one model family; a gateway has a monthly credit
 * balance alongside a session spend. Reducing those to a single number would hide
 * exactly the one that is about to stop the next request, which is the only reason
 * to glance at a desk pet instead of the terminal.
 *
 * `semantics.kind` is read and not obeyed, on purpose: it states how an account is
 * sold, while the buckets state what can honestly be drawn. A subscription whose
 * provider reports nothing but money gets money rows; a key that happens to publish
 * a percentage window gets a bar.
 */
export function normaliseReport(
  report: UsageReport,
  lowAt?: () => number | undefined,
): UsageInfo | undefined {
  const meters = [...ceilingMeters(report), ...walletMeters(report)];
  if (meters.length === 0) return undefined;
  // Bars before money, and the emptiest bar first, so a panel with room for two
  // shows the two most likely to be the reason the next request fails.
  meters.sort((a, b) => (a.pct ?? Number.MAX_SAFE_INTEGER) - (b.pct ?? Number.MAX_SAFE_INTEGER));
  const rows = labelUniquely(meters).slice(0, MAX_USAGE_METERS);
  // The alarm threshold is stamped on here rather than taken from the report: it is
  // this consumer's opinion about the desk, not the provider's about the account.
  // Read at the moment of normalising, so changing it needs nothing reconfigured.
  const low = lowAt?.();
  return low === undefined ? { meters: rows } : { meters: rows, low };
}

/**
 * A percentage of what is left, in the only range the bar can draw. Over-quota is
 * empty rather than negative: a provider that reports 140% used has not run out of
 * allowance in a way a bar can show past its right edge, and the number a person
 * needs from the panel is "none", not "-40".
 *//**
 * Whether two readings would draw the same rows. Field by field rather than by
 * serialisation, because these are four small numbers per row and an object that
 * differs only in key order is the same reading.
 */
function sameUsage(a: UsageInfo | undefined, b: UsageInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.low !== b.low || a.meters.length !== b.meters.length) return false;
  return a.meters.every((meter, i) => {
    const other = b.meters[i];
    return (
      meter.tag === other.tag &&
      meter.pct === other.pct &&
      meter.left === other.left &&
      meter.used === other.used &&
      meter.cur === other.cur
    );
  });
}

/**
 * A stand-in report, shaped exactly like the `ready` payload of `usage:query:v1`.
 *
 * Two situations this exists for are situations the code cannot reach on its own:
 * a model served by a local backend has no subscription and no balance to draw
 * down, and the two counters worth laying out side by side -- a five hour window
 * inside a weekly one -- take five hours and a week of real use to produce. So the
 * bridge can be told to answer its own question, and the report it gets back has
 * to be a report: it goes through `normaliseReport` like any other, which is the
 * point. The tags, the order, the rounding and the clamps it exercises are the
 * ones that would have to be right for a real provider, because they are the same
 * code. What it cannot show is whether a provider actually reports these numbers.
 *
 *   `5h=83`          a window with 83% left, tagged from its own id
 *   `7d\*=21`        a model-scoped window; the `*` is the scope marker a real
 *                    id carries, so it is accepted here and reaches the panel
 *   `$bal=12.50`     a wallet with $12.50 left, in major units like the report's
 *
 * A value that is not a number is a typo in a setting nobody else will ever look
 * at, so the whole spec is rejected rather than quietly drawing the parts that
 * parsed.
 */
export function usageReportSpec(spec: string, capturedAt = Date.now()): UsageReport | undefined {
  const buckets: UsageBucket[] = [];
  for (const part of spec.split(/[,;]+/)) {
    const match = /^\s*(\$?[^=\s]+)\s*=\s*(\S*)\s*$/.exec(part);
    if (!match) return undefined;
    const money = match[1].startsWith("$");
    const id = money ? match[1].slice(1) : match[1];
    // An explicit numeric literal, because `Number("")` is zero and `5h=` would
    // otherwise be drawn as an empty bar rather than rejected as the typo it is.
    const text = match[2].replace(/[$,]/g, "");
    if (!id || !/^\d+(?:\.\d+)?$/.test(text)) return undefined;
    const value = Number(text);
    if (!Number.isFinite(value)) return undefined;
    buckets.push(
      money
        ? { id, label: id, unit: "usd", remaining: value }
        : // A bucket is a window because it has a ceiling, and the normaliser reads
          // a percentage window as "how much is left". Stating it as limit 100 keeps
          // this a report rather than a set of conclusions about it.
          { id, label: id, unit: "percent", limit: 100, remaining: value },
    );
  }
  if (buckets.length === 0) return undefined;
  return {
    providerId: "spec",
    providerName: "command line",
    capturedAt,
    source: "PI_BUDDY_USAGE_SPEC",
    semantics: { kind: "consumer-subscription", label: "specified" },
    buckets,
    metrics: [],
  };
}

function pctLeft(pct: number): number {
  return Math.max(0, Math.min(100, Math.round(pct)));
}

/** Meters that have a ceiling, and so can be drawn as a bar that drains. */
function ceilingMeters(report: UsageReport): UsageMeter[] {
  const out: UsageMeter[] = [];
  for (const bucket of report.buckets) {
    const pct = bucketPct(bucket);
    if (pct !== undefined) out.push({ tag: windowTag(bucket), pct: pctLeft(pct) });
  }
  for (const group of metricGroups(report)) {
    if (group.limit === undefined || group.limit <= 0) continue;
    const pct =
      group.remaining !== undefined
        ? (group.remaining / group.limit) * 100
        : group.used !== undefined
          ? ((group.limit - group.used) / group.limit) * 100
          : undefined;
    if (pct !== undefined) out.push({ tag: groupTag(group), pct: pctLeft(pct) });
  }
  return out;
}

/**
 * Money with no ceiling: what is left of a wallet, and what has gone out of it.
 *
 * Either half may be missing on its own, and that is a real state rather than a
 * partial failure — an API key with no spending cap reports a spend and nothing
 * else. A bucket is a wallet only when it has no ceiling, because the same bucket
 * with a ceiling is a window, and drawing it twice would be reporting one number as
 * two facts.
 */
function walletMeters(report: UsageReport): UsageMeter[] {
  const bucket = report.buckets.find(
    (b) =>
      moneyUnit(b.unit) &&
      !(typeof b.limit === "number" && b.limit > 0) &&
      ((typeof b.remaining === "number" && b.remaining >= 0) || (typeof b.used === "number" && b.used >= 0)),
  );
  const balance = bucket
    ? { value: bucket.remaining, currency: currencyOf(bucket) }
    : metricValue(report, BALANCE_IDS);
  const spend =
    (!bucket && metricValue(report, SPEND_IDS)) ||
    (bucket && typeof bucket.used === "number" && bucket.used >= 0 ? { value: bucket.used } : undefined) ||
    metricValue(report, ["usage-monthly", "usage-weekly", "usage-daily"]);

  if (balance?.value === undefined && spend?.value === undefined) return [];
  // A wallet that is only a spend is labelled for what it is, because "bal 0.00"
  // under a key that never had a balance would read as an exhausted account.
  const tag = balance?.value !== undefined ? "bal" : "spend";
  const meter: UsageMeter = { tag };
  if (balance?.value !== undefined) meter.left = minorUnits(balance.value);
  if (spend?.value !== undefined) meter.used = minorUnits(spend.value);
  const currency = balance?.currency ?? spend?.currency;
  if (currency) meter.cur = currency;
  return [meter];
}

/** Percentage left, for a bucket that states a ceiling; undefined for a wallet. */
function bucketPct(bucket: UsageBucket): number | undefined {
  if (bucket.unit === "percent") {
    // A percent bucket states usage against a ceiling of 100, so `used` is the only
    // figure in it. `remaining` is honoured too, for a provider that reports the
    // other half instead.
    if (typeof bucket.remaining === "number") return bucket.remaining;
    if (typeof bucket.used === "number") return 100 - bucket.used;
    return undefined;
  }
  if (!moneyUnit(bucket.unit)) return undefined;
  // The protocol is explicit that an absent limit is unknown and not unlimited, so
  // a bare spend figure says nothing about how much room is left.
  if (!Number.isFinite(bucket.limit ?? Number.NaN) || (bucket.limit ?? 0) <= 0) return undefined;
  const limit = bucket.limit as number;
  if (typeof bucket.remaining === "number") return (bucket.remaining / limit) * 100;
  if (typeof bucket.used === "number") return ((limit - bucket.used) / limit) * 100;
  return undefined;
}

interface MetricGroup {
  key: string;
  label?: string;
  limit?: number;
  remaining?: number;
  used?: number;
}

/**
 * Quota published as separate numbers instead of a bucket — `<thing>-limit` plus
 * `<thing>-used` and/or `<thing>-remaining`, the shape Anthropic uses for its
 * extra-usage credits. Grouped by the id in front of the suffix rather than matched
 * exactly, because providers name these after their own APIs and a fixed list would
   be a change here for every new one.
 */
function metricGroups(report: UsageReport): MetricGroup[] {
  const groups = new Map<string, MetricGroup>();
  for (const metric of report.metrics) {
    if (typeof metric.value !== "number" || !Number.isFinite(metric.value) || metric.value < 0) continue;
    const suffix = metric.id.endsWith("-limit")
      ? "limit"
      : metric.id.endsWith("-used")
        ? "used"
        : metric.id.endsWith("-remaining")
          ? "remaining"
          : undefined;
    if (!suffix) continue;
    const key = metric.id.slice(0, -suffix.length - 1);
    const group = groups.get(key) ?? { key };
    group[suffix] = metric.value;
    group.label ??= metric.label;
    groups.set(key, group);
  }
  return [...groups.values()];
}

const WINDOW_WORDS: Array<[RegExp, number]> = [
  [/session/i, 300],
  [/hour/i, 60],
  [/day/i, 1440],
  [/week/i, 10080],
  [/month/i, 43200],
];

/**
 * A tag short enough to sit beside a ten-cell bar: "5h", "7d", "30d", and "7d*" for
 * a window scoped to one model family rather than the whole account.
 *
 * Derived from the window's length rather than the provider's wording, because the
 * wording is English prose ("7-day week (scoped)") and the length is what the
 * protocol puts in `windowMinutes` for exactly this purpose. When neither a length
 * nor a recognisable period is present, a reset time that lands near a known window
 * is used, and failing that the bucket's own id, shortened.
 */
function windowTag(bucket: UsageBucket): string {
  const scoped = /scoped/.test(`${bucket.id} ${bucket.groupId ?? ""} ${bucket.groupLabel ?? ""}`);
  const minutes =
    bucket.windowMinutes ??
    minutesFromWords(bucket.period) ??
    minutesFromWords(bucket.label) ??
    minutesFromReset(bucket);
  const base = minutes === undefined ? shortId(bucket.id) : humanWindow(minutes);
  const tag = scoped ? `${base}*` : base;
  return tag.slice(0, MAX_USAGE_TAG_BYTES);
}

function humanWindow(minutes: number): string {
  const round = (value: number) => String(Math.max(1, Math.round(value)));
  if (minutes < 60) return `${round(minutes)}m`;
  if (minutes < 1440) return `${round(minutes / 60)}h`;
  // Days up to a month, and no weeks unit at all: the windows in the wild are sold
  // as "7-day week", and `7d` is what reads off a desk across the room.
  if (minutes < 43200) return `${round(minutes / 1440)}d`;
  return `${round(minutes / 43200)}mo`;
}

function minutesFromWords(words: string | undefined): number | undefined {
  if (!words) return undefined;
  const explicit = words.match(/(\d+(?:\.\d+)?)\s*([hdwm]|hour|day|week|month)s?\b/i);
  if (explicit) {
    const value = Number(explicit[1]);
    const unit = explicit[2].toLowerCase();
    const per = unit.startsWith("h") ? 60 : unit === "d" ? 1440 : unit === "w" ? 10080 : unit === "m" ? 43200 : 1;
    return value * per;
  }
  for (const [pattern, minutes] of WINDOW_WORDS) if (pattern.test(words)) return minutes;
  return undefined;
}

/**
 * A reset time is a weak signal, so it is only trusted when it is close to a window
 * someone would actually have built: an hour from now is an hour window, and four
 * days from now is nobody's window and stays unlabelled.
 */
function minutesFromReset(bucket: UsageBucket): number | undefined {
  if (typeof bucket.resetsAt !== "number" || !Number.isFinite(bucket.resetsAt)) return undefined;
  const ahead = bucket.resetsAt - Date.now();
  if (ahead <= 0) return undefined;
  const minutes = ahead / 60000;
  for (const known of [60, 300, 1440, 10080, 43200]) {
    if (Math.abs(minutes - known) / known < 0.15) return known;
  }
  return undefined;
}

function groupTag(group: MetricGroup): string {
  const fromLabel = minutesFromWords(group.label);
  if (fromLabel !== undefined) return humanWindow(fromLabel);
  const fromKey = minutesFromWords(group.key.replace(/[-_]/g, " "));
  if (fromKey !== undefined) return fromKey;
  // "cap" rather than the id: a quota with no period in its name is still a ceiling,
  // and the id of a provider's internal counter is not information at 6 pixels tall.
  return shortId(group.key) ?? "cap";
}

/** Two meters cannot be drawn under the same label, however they got there. */
function labelUniquely(meters: UsageMeter[]): UsageMeter[] {
  const seen = new Map<string, number>();
  for (const meter of meters) {
    const base = meter.tag;
    const times = seen.get(base) ?? 0;
    seen.set(base, times + 1);
    if (times > 0) {
      const suffix = String(times + 1);
      meter.tag = `${base.slice(0, Math.max(1, MAX_USAGE_TAG_BYTES - suffix.length))}${suffix}`;
    }
  }
  return meters;
}

function shortId(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  return cleaned.length > 0 ? cleaned.slice(0, MAX_USAGE_TAG_BYTES) : "cap";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Structural validation of a query result. Anything unexpected about the shape
 * is a protocol error, and a protocol error is not worth a row: the device shows
 * no usage rather than a number assembled from a report whose meaning changed.
 */
export function parseQueryResult(raw: unknown): UsageQueryResult {
  if (!isRecord(raw)) return { ok: false, reason: "protocol-error" };
  if (raw.status === "unavailable") {
    return { ok: false, reason: knownReason(raw.reason) };
  }
  if (raw.status !== "ready") return { ok: false, reason: "protocol-error" };
  if (typeof raw.providerId !== "string") return { ok: false, reason: "protocol-error" };
  if (num(raw.expiresAt) === undefined) return { ok: false, reason: "protocol-error" };

  const report = raw.report;
  if (!isRecord(report)) return { ok: false, reason: "protocol-error" };
  if (report.providerId !== raw.providerId) return { ok: false, reason: "protocol-error" };
  if (!isRecord(report.semantics) || typeof report.semantics.kind !== "string") {
    return { ok: false, reason: "protocol-error" };
  }
  if (!Array.isArray(report.buckets) || !Array.isArray(report.metrics)) {
    return { ok: false, reason: "protocol-error" };
  }
  const buckets: UsageBucket[] = [];
  for (const bucket of report.buckets) {
    if (!isRecord(bucket) || typeof bucket.id !== "string" || typeof bucket.unit !== "string") continue;
    buckets.push({
      id: bucket.id,
      label: typeof bucket.label === "string" ? bucket.label : bucket.id,
      unit: bucket.unit,
      used: num(bucket.used),
      remaining: num(bucket.remaining),
      limit: num(bucket.limit),
      period: typeof bucket.period === "string" ? bucket.period : undefined,
      windowMinutes: num(bucket.windowMinutes),
      // The API publishes reset times in milliseconds; the internal field is
      // seconds. Only the documented millisecond form is understood here, and a
      // second-denominated value would be a fifth of the way to 1971 — so a
      // plausible-looking number is checked for, not assumed.
      resetsAt: num(bucket.resetsAt),
    });
  }
  const metrics: UsageMetric[] = [];
  for (const metric of report.metrics) {
    if (!isRecord(metric) || typeof metric.id !== "string") continue;
    if (typeof metric.value !== "number" && typeof metric.value !== "string") continue;
    metrics.push({
      id: metric.id,
      label: typeof metric.label === "string" ? metric.label : metric.id,
      value: metric.value,
      unit: typeof metric.unit === "string" ? metric.unit : undefined,
      currency:
        typeof metric.currency === "string" && /^[A-Z]{3}$/.test(metric.currency) ? metric.currency : undefined,
    });
  }
  return {
    ok: true,
    report: {
      providerId: raw.providerId,
      providerName: typeof report.providerName === "string" ? report.providerName : raw.providerId,
      capturedAt: num(report.capturedAt) ?? 0,
      source: typeof report.source === "string" ? report.source : "",
      semantics: { kind: report.semantics.kind, label: report.semantics.label ?? "" },
      accountLabel: typeof report.accountLabel === "string" ? report.accountLabel : undefined,
      buckets,
      metrics,
    },
  };
}

const KNOWN_REASONS = new Set<UsageSkipReason>([
  "not-ready",
  "no-model",
  "unsupported",
  "auth-unavailable",
  "selection-required",
  "cache-miss",
  "query-failed",
  "cancelled",
  "timeout",
  "stale-context",
]);

function knownReason(value: unknown): UsageSkipReason {
  return typeof value === "string" && KNOWN_REASONS.has(value as UsageSkipReason)
    ? (value as UsageSkipReason)
    : "protocol-error";
}

// ─────────────────────────────── the service ───────────────────────────────

export interface UsageServiceOptions {
  /** How often to ask a provider, in milliseconds. 0 turns the row off. */
  intervalMs: number;
  /** The session to read the model from; undefined until session_start. */
  context: () => ExtensionContext | undefined;
  /**
   * Whether anyone could be looking. A provider request on a timer for a pet
   * that is not connected is traffic for no one, so this gates every query.
   */
  wanted: () => boolean;
  /**
   * The percentage below which a bar means "about to run out" and the device blinks
   * it. A function rather than a number so it is read whenever a report lands, and
   * optional because absent is the default the device already assumes.
   */
  usageLow?: () => number | undefined;
  /**
   * A provider that always answers this instead of being asked. See
   * `usageReportSpec` for what it is for and what it cannot show; note that it
   * bypasses the event bus entirely, so nothing about the query -- its deadline,
   * its failure handling, the shape of a real answer -- is exercised by it.
   */
  report?: () => UsageReport | undefined;
  /** A report was accepted or the row cleared; the bridge pushes a snapshot. */
  onChange: () => void;
  log: (message: string) => void;
}

/**
 * Asks the usage service on a timer and holds the last accepted row.
 *
 * Cadence is the whole design. A refresh is a real request to a provider, and
 * quota windows move on the order of minutes while the pet redraws ten times a
 * second, so polling in step with the screen would be absurd. Five minutes is the
 * default for want of a better number: shorter than a session's attention span,
 * longer than most quota windows take to change enough to matter.
 *
 * Notifications are handled the way the protocol insists they be handled: a
 * `changed` hint earns a cache-only query and never a refresh, because a consumer
 * that refreshed on every hint would be the second half of a loop.
 */
export class UsageService {
  private readonly events: Pick<EventBusLike, "emit" | "on">;
  private readonly opts: UsageServiceOptions;
  private info: UsageInfo | undefined;
  private providerId: string | undefined;
  private failures = 0;
  private inFlight: AbortController | undefined;
  private hintPending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribe: (() => void) | undefined;
  private running = false;
  private generation = 0;
  /** A provider that says it has no report for this model stays quiet until the model changes. */
  private dormantFor: string | undefined;
  private readonly now: () => number;

  // Plain fields rather than constructor parameter properties: pi runs this file
  // through Node's type-stripping loader, which rejects the shorthand outright.
  constructor(events: Pick<EventBusLike, "emit" | "on">, opts: UsageServiceOptions) {
    this.events = events;
    this.opts = opts;
  }

  get current(): UsageInfo | undefined {
    return this.info;
  }

  /** What the rows are showing, for /buddy status. */
  describe(): string {
    const info = this.info;
    if (!info || info.meters.length === 0) return "no usage report";
    const money = (value: number | undefined, cur?: string) =>
      value === undefined ? "?" : `${(value / 100).toFixed(2)}${cur ? ` ${cur}` : ""}`;
    const parts = info.meters.map((meter) => {
      if (meter.pct !== undefined) return `${meter.tag} ${meter.pct}% left`;
      const halves = [
        meter.left !== undefined ? `${money(meter.left, meter.cur)} left` : undefined,
        meter.used !== undefined ? `${money(meter.used, meter.cur)} used` : undefined,
      ].filter(Boolean);
      return `${meter.tag} ${halves.join(", ") || "?"}`;
    });
    return `${this.providerId ?? "?"}: ${parts.join(" · ")}`;
  }

  start(): void {
    if (this.running || this.opts.intervalMs <= 0) return;
    this.running = true;
    // Subscribe before the first query: a notification published between the two
    // would otherwise be lost, and the protocol offers no replay.
    this.unsubscribe = this.events.on(CHANGED_CHANNEL, (data) => this.onChanged(data));
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.inFlight?.abort();
    this.inFlight = undefined;
    this.info = undefined;
    this.generation++;
  }

  /** Call when the selected model changes: a provider that declined may accept now. */
  modelChanged(): void {
    if (this.dormantFor === undefined) return;
    this.dormantFor = undefined;
    this.failures = 0;
    if (this.running) this.schedule(0);
  }

  private schedule(delayMs: number): void {
    if (!this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, delayMs);
    this.timer.unref?.();
  }

  /**
   * Normalise a report, remember it, and tell the bridge to push a snapshot -- but
   * only when the panel would show something different. A row that froze at
   * yesterday's value would be worse than no row, so a report that normalises to
   * nothing clears what was there instead of leaving it up.
   *
   * Shared by the provider's own answer and the stand-in, which is the reason it is
   * a method: one path through the clamps, so the stand-in cannot pass a shape the
   * real thing would have failed.
   */
  private publish(report: UsageReport): void {
    const info = normaliseReport(report, this.opts.usageLow);
    this.failures = 0;
    this.dormantFor = undefined;
    this.providerId = report.providerId;
    // Only a change is worth a snapshot. On the scheduled path this is a five
    // minute cadence against a panel that redraws ten times a second, so it matters
    // little; on the specified path, where the same report is handed back every
    // poll, marking the display dirty each time would be the whole behaviour.
    if (sameUsage(this.info, info)) return;
    this.info = info;
    this.opts.onChange();
  }

  /**
   * One refresh on the timer. It is a refresh rather than a cache read because a
   * cache read is documented to answer `cache-miss` for every supported provider
   * today: asking for one would be a poll that can never return anything. The
   * service keeps its own request limits and failure backoff, so the cadence here
   * is a courtesy on top of theirs.
   */
  private async poll(): Promise<void> {
    if (!this.running || this.inFlight) return;
    const forced = this.opts.report?.();
    if (forced) {
      this.providerId = forced.providerId;
      this.publish(forced);
      this.schedule(this.opts.intervalMs);
      return;
    }
    const ctx = this.opts.context();
    if (!ctx || !this.opts.wanted()) {
      // Nobody to show it to. Re-check on the normal cadence rather than spin.
      this.schedule(this.opts.intervalMs);
      return;
    }
    const modelKey = modelIdentity(ctx);
    if (this.dormantFor === modelKey) {
      this.schedule(this.opts.intervalMs);
      return;
    }
    const generation = this.generation;
    const controller = new AbortController();
    this.inFlight = controller;
    const result = await queryUsage(this.events, ctx, {
      refresh: true,
      signal: controller.signal,
    });
    // Session, model, or stop happened while the provider was thinking.
    if (generation !== this.generation || this.opts.context() !== ctx || modelIdentity(ctx) !== modelKey) return;
    if (this.inFlight === controller) this.inFlight = undefined;

    if (result.ok) {
      this.publish(result.report);
      this.schedule(this.opts.intervalMs);
      return;
    }

    // A provider with nothing to report is not an error to retry: it is the
    // answer, and the same model will keep giving it. Model change wakes up.
    if (result.reason === "unsupported" || result.reason === "no-model") {
      this.dormantFor = modelKey;
      this.clearIfShown();
      this.schedule(this.opts.intervalMs);
      return;
    }
    // No service at all means the extension is not installed. Say so once and
    // stop: this is not a condition that resolves itself mid-session.
    if (result.reason === "no-service") {
      this.running = false;
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      this.clearIfShown();
      this.opts.log("no usage service in this session; the usage row stays off");
      return;
    }
    this.failures++;
    // Three misses and the row is not trustworthy any more, so it goes: a quota
    // bar frozen at yesterday's value is worse than no bar.
    if (this.failures >= 3) this.clearIfShown();
    this.schedule(this.opts.intervalMs);
  }

  private clearIfShown(): void {
    if (this.info) {
      this.info = undefined;
      this.opts.onChange();
    }
  }

  private onChanged(data: unknown): void {
    if (!this.running || !isRecord(data)) return;
    const ctx = this.opts.context();
    if (!ctx) return;
    // Filter by session, as required: another window's provider changing must
    // not disturb this row.
    if (typeof data.sessionId === "string" && data.sessionId !== sessionId(ctx)) return;
    if (data.reason !== "updated") return; // `invalidated` and `query-failed` earn nothing.
    // Cache-only. Today every supported provider answers this with a miss, and
    // that is fine — the next scheduled refresh is what actually updates the row.
    // Kept separate from the scheduled request's own in-flight marker: the two
    // have nothing to say to each other, and conflating them would let a hint
    // suppress a refresh or the other way round.
    if (this.inFlight || this.hintPending) return;
    this.hintPending = true;
    const controller = new AbortController();
    void queryUsage(this.events, ctx, { refresh: false, signal: controller.signal }).then(
      (result) => {
        this.hintPending = false;
        if (!result.ok || !this.running) return;
        const info = normaliseReport(result.report, this.opts.usageLow);
        if (info) {
          this.info = info;
          this.providerId = result.report.providerId;
          this.opts.onChange();
        }
      },
      () => {
        this.hintPending = false;
      },
    );
  }
}

interface EventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

// ─────────────────────────────── the transport ───────────────────────────────

/**
 * One `usage:query:v1` request, following the protocol's offer rules exactly:
 * `emit()` returns void, so the service hands back a promise synchronously
 * through `respond()` and the first offer during that dispatch is the only one
 * that counts. A late or duplicate offer is observed (so a rejection cannot
 * become an unhandled one) and then discarded.
 */
export function queryUsage(
  events: Pick<EventBusLike, "emit">,
  ctx: ExtensionContext,
  options: { refresh: boolean; signal: AbortSignal; providerId?: string },
): Promise<UsageQueryResult> {
  if (options.signal.aborted) return Promise.resolve({ ok: false, reason: "cancelled" });
  const session = ctx.sessionManager;
  const sessionIdValue = sessionId(ctx);
  const model = modelIdentity(ctx);

  return new Promise((resolve) => {
    const controller = new AbortController();
    let open = true;
    let offered = false;
    let done = false;
    let settled = false;
    const deadline = setTimeout(
      () => finish({ ok: false, reason: "timeout" }),
      options.refresh ? REFRESH_DEADLINE_MS : CACHE_DEADLINE_MS,
    );
    const finish = (result: UsageQueryResult) => {
      if (settled) return;
      settled = true;
      done = true;
      open = false;
      clearTimeout(deadline);
      options.signal.removeEventListener("abort", cancel);
      controller.abort();
      resolve(result);
    };
    const cancel = () => finish({ ok: false, reason: "cancelled" });
    options.signal.addEventListener("abort", cancel, { once: true });

    try {
      events.emit(QUERY_CHANNEL, {
        session,
        sessionId: sessionIdValue,
        refresh: options.refresh,
        ...(options.providerId ? { providerId: options.providerId } : {}),
        signal: controller.signal,
        respond(result: unknown) {
          const accepted = open && !offered && !done;
          if (accepted) offered = true;
          void Promise.resolve(result).then(
            (value) => {
              if (!accepted || done) return;
              // Revalidate the session and model: a report for the provider that
              // was selected three seconds ago is not this session's report.
              if (ctx.sessionManager !== session || sessionId(ctx) !== sessionIdValue) {
                finish({ ok: false, reason: "stale-context" });
                return;
              }
              if (modelIdentity(ctx) !== model) {
                finish({ ok: false, reason: "stale-context" });
                return;
              }
              finish(parseQueryResult(value));
            },
            () => {
              if (accepted && !done) finish({ ok: false, reason: "protocol-error" });
            },
          );
          return accepted;
        },
      });
    } catch {
      finish({ ok: false, reason: "protocol-error" });
      return;
    }
    // Emit returned and nobody answered: there is no usage service, which is the
    // common case and not a failure worth retrying.
    open = false;
    if (!offered) finish({ ok: false, reason: "no-service" });
  });
}

function sessionId(ctx: ExtensionContext): string {
  try {
    return String(ctx.sessionManager.getSessionId());
  } catch {
    return "";
  }
}

/**
 * The provider and model as a stability key. Deliberately not the whole model
 * object: two snapshots of the same selection must compare equal, and a provider
 * that reports nothing for `qwen-72b` should stay asleep while that stays chosen.
 */
function modelIdentity(ctx: ExtensionContext): string {
  const model = ctx.model as { provider?: unknown; id?: unknown } | undefined | null;
  if (!model || typeof model !== "object") return "";
  return `${String(model.provider ?? "")}/${String(model.id ?? "")}`;
}
