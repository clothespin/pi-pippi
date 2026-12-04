/**
 * Tirith front end: pippi is a surface for tirith's approval workflow rather
 * than a policy of its own. This module is the whole gate under the default
 * `approvals=tirith` — there is no second list of rules behind it.
 *
 * Tirith's contract (the same one tirith-guard and the shell hooks use):
 *
 *   tirith check --defer --json --non-interactive --shell posix  (command on stdin)
 *
 *   exit 0  allow           `requires_approval: true` still means "ask a human"
 *   exit 1  block           hard block: a verdict, not a question — asked as an override
 *   exit 2  warn            advisory; not gated (tirith's own default semantics)
 *   exit 3  ack required    a policy gate that needs a human; asked, no registry
 *   exit 4  deferred        recorded in the pending registry; asked, and the
 *                           answer is recorded back with `tirith pending resolve`
 *   other  checker failure  asked as an override: "the engine could not check
 *                           this — run anyway?", which an unanswered question
 *                           turns into a block (PI_PIPPI_ON_TIMEOUT=block)
 *
 * `--defer` is what makes this a front end and not a second gate: a block that
 * needs a human lands in the pending registry (`tirith pending list`) instead
 * of being enforced here, so the question can be asked on the device and the
 * answer recorded against the same decision tirith's audit log will show. The
 * resolution is bookkeeping only — "it grants no execution permission" — the
 * allow/block pippi returns to pi is what governs the call, which is exactly
 * the division of labour a front end has: tirith decides what is worth asking,
 * the human answers, pippi carries the answer both ways.
 *
 * The pending registry carries no link back to the check that created an
 * entry (the verdict JSON has no id), so an entry is associated by its
 * `command_redacted` being the stored form of the command that was checked,
 * newest first. The engine rewrites secrets in place and cuts the result at 120
 * characters, so "the stored form of" is a prefix question with an evidence
 * floor (`redactedPrefixOf`): a multi-line or otherwise long command matches its
 * own entry even when a secret was redacted near the front. A call that matches
 * nothing is still asked; the answer simply is not recorded in the registry.
 *
 * Mapping decisions worth knowing before editing:
 *  - Every rejection is an override question, not a silent verdict. In the
 *    shell the human overrides a rejection by rerunning with the bypass env;
 *    the Pi shape of the same judgement is the gate blocking on the question
 *    and answering it from the pet or the terminal — the human stays the
 *    final authority even for the verdicts tirith refuses to defer (exit 1:
 *    CRITICAL overrides, blocklist, agent-rule denials). The findings ride
 *    along as the "why", so the override is made knowing what it overrides.
 *    An unanswered question blocks (PI_PIPPI_ON_TIMEOUT=block is the default).
 *  - The same holds for a failure to reach a verdict. There is no embedded
 *    pattern list to fall back to — a fixed deny-list was judged too blunt to
 *    run a session on — so a missing binary, a timeout, an oversized command
 *    or a malformed verdict is put to the human as its own override question.
 *    That fails closed on silence and never silently open, which is what an
 *    engine outage should mean. The first problem is logged; the rest stay
 *    quiet, because a wedged checker that repeats itself on every tool call
 *    would bury the session.
 *  - Deferred decisions (exit 4) are recorded in the pending registry, and
 *    the human's answer is recorded back against them; a hard block has no
 *    registry entry, and its override lives in the call's outcome.
 *  - A warn stays advisory, matching tirith's own default and the guard's.
 *    Policies that mean it say `block`, or carry `strict_warn` (exit 3), and
 *    the acknowledgement is asked here.
 *  - A check with no policy file behind it (`policy_path_used: null`) runs on
 *    tirith's defaults, which are looser than the hardened template this
 *    project ships; that is said once, because "the pet stopped asking" is
 *    otherwise indistinguishable from "tirith saw nothing wrong".
 *
 * Only shell-bodied tools are checked: `bash` and `process` carry a command
 * string, which is the one thing `tirith check` judges. A `codemode` script is
 * not a command, so the script itself passes — but the calls it makes go
 * through pi's `tool_call` handlers as nested calls (`parentToolCallId` set,
 * docs/extensions.md "Calling Other Tools"), and each of those is checked here
 * like one the model issued. File tools carry paths, which no command engine
 * judges; nothing gates them under `tirith`.
 *
 * Note on tirith-guard: if the pi extension `tirith setup pi-cli` installed is
 * also loaded, it vetoes exactly the approvals this module would ask about (it
 * has no confirmation surface, so exit 1/4 are both blocks to it). A session
 * that wants pippi to front approvals should not also run the guard, or should
 * run the patched copy (`scripts/make-guard-pippi-aware.mjs`) that yields
 * while this bridge owns the call.
 */

import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

import { classifyToolCall, describeToolCall, shellCommandOf, type ApprovalPolicy, type GateDecision } from "./approvals.ts";

/** The risk line for a call the engine could not judge, and why. */
const UNCHECKED_SUFFIX = " — run anyway?";
import { errorMessage } from "./bridge.ts";
import { oneLine, truncateBytes } from "./protocol.ts";

/** The name tirith records audits under for checks this bridge starts. */
const TIRITH_INTEGRATION = "pi-pippi";

/**
 * Upper bound on the checker's JSON response. A block verdict for a large
 * script can carry more findings than Node's default buffer holds; a response
 * past this limit makes the child unreadable, so it is killed and reported as
 * an error rather than parsed from a truncated tail.
 */
const MAX_CHECK_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * Commands larger than this are not sent to the checker: `tirith check` reads
 * stdin capped at one mebibyte, and a command past the cap is never partially
 * inspected — the gate asks about it as an unchecked call instead.
 */
export const MAX_CHECK_COMMAND_BYTES = 1024 * 1024;

/** Per-check timeout when the caller sets none; matches the guard's budget. */
export const DEFAULT_CHECK_TIMEOUT_MS = 10_000;

/** How a check came back, before pippi's approval policy is applied to it. */
export type TirithState = "allow" | "block" | "warn" | "ack" | "deferred" | "error";

export interface TirithFinding {
  rule_id?: string;
  custom_rule_id?: string;
  severity?: string;
  title?: string;
  description?: string;
  remediation?: string;
  mitre_id?: string;
}

export interface TirithVerdict {
  state: TirithState;
  /** Exit 0 with `requires_approval: true`: the policy said ask a human. */
  requiresApproval: boolean;
  findings: TirithFinding[];
  /** One-line, capped rendering of the findings, for GateDecision.risk. */
  summary: string;
  /** The policy file the check resolved, or null when tirith ran on defaults. */
  policyPath?: string | null;
  /** Why state === "error"; for the bridge log, never for the device. */
  error?: string;
}

/** What the gate should do with one tool call, as seen by the event handler. */
export type TirithGateResult =
  /** Nothing to ask: the call runs. */
  | { kind: "pass" }
  /** A question for the human — the device and the terminal at once, one clock. */
  | { kind: "ask"; decision: GateDecision; bin?: string; pendingId?: string };

/**
 * The tirith binary, or undefined when there is none to ask.
 *
 * `PI_PIPPI_TIRITH_BIN` wins over PATH outright, including when it points at
 * something that is not executable: a broken override should fail as itself —
 * the checker's error names the path — rather than silently fall back to
 * whatever else is on PATH. The PATH scan takes the first executable hit.
 */
export function findTirith(): string | undefined {
  const override = process.env.PI_PIPPI_TIRITH_BIN?.trim();
  if (override) return override;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "tirith");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Does this policy put the engine in charge of the call?
 *
 * `tirith` — yes, always, and there is nothing behind it: the engine's verdict
 * is the gate. `regex` and `off` are answered by approvals.ts without ever
 * asking the engine, so switching the engine off is a config change, not a
 * reinstall.
 */
export function delegationActive(policy: ApprovalPolicy): boolean {
  return policy === "tirith";
}

export interface TirithGateOptions {
  /** The session's cwd: the policy file is resolved from it, repo-style. */
  cwd?: string;
  /** An abandoned tool call: kill the checker with it. */
  signal?: AbortSignal;
  /** Milliseconds before the checker is killed; the verdict becomes an error. */
  timeoutMs?: number;
  /** Called for every problem worth a line in the log; the caller dedupes. */
  onProblem?: (message: string) => void;
}

/**
 * The one door between a pi tool call and a gate decision.
 *
 * `off` and `regex` are answered by the embedded rules and handed back as
 * pass/ask. Under `tirith` — the default — every shell-bodied call goes to the
 * engine (see the module docstring for the verdict mapping), and every call the
 * engine cannot answer is a question rather than a guess: nothing here falls
 * back to a pattern list, because there is no pattern list any more.
 */
export async function resolveGateDecision(
  policy: ApprovalPolicy,
  toolName: string,
  input: Record<string, unknown>,
  options: TirithGateOptions = {},
): Promise<TirithGateResult> {
  const builtin = (): TirithGateResult => {
    const decision = classifyToolCall(policy, toolName, input, { cwd: options.cwd });
    return decision.gate ? { kind: "ask", decision } : { kind: "pass" };
  };

  if (!delegationActive(policy)) return builtin();
  const base = describeToolCall(toolName, input);
  const ask = (risk: string, extra: { bin?: string; pendingId?: string } = {}): TirithGateResult => ({
    kind: "ask",
    decision: { ...base, gate: true, risk },
    ...extra,
  });

  const bin = findTirith();
  if (!bin) {
    // Not a pass, and not a silent block: the human can still run the call,
    // from a session that says why the engine was not there. Logged once.
    options.onProblem?.(
      "approvals=tirith but no tirith binary was found on PATH; every gated call asks whether to " +
        "run unchecked (install tirith, or set PI_PIPPI_TIRITH_BIN, or /pippi approvals regex)",
    );
    return ask(`tirith not found — the call cannot be checked${UNCHECKED_SUFFIX}`);
  }

  const command = shellCommandOf(toolName, input);
  // codemode, the file tools, and anything without a command string: the engine
  // has nothing to read, so it has no verdict. A codemode script's nested
  // `tools.bash` calls arrive as their own tool_call and are checked there.
  if (command === undefined) return { kind: "pass" };
  if (Buffer.byteLength(command, "utf8") > MAX_CHECK_COMMAND_BYTES) {
    // `tirith check` caps stdin at one mebibyte and never partially inspects,
    // so the honest answer is "this one went unchecked", asked as a question.
    options.onProblem?.(
      `a gated command exceeded the ${MAX_CHECK_COMMAND_BYTES}-byte inspection limit; ` +
        "it is asked about unchecked instead of judged by a list",
    );
    return ask(`command larger than the ${MAX_CHECK_COMMAND_BYTES}-byte inspection limit${UNCHECKED_SUFFIX}`, { bin });
  }

  const verdict = await checkCommand(bin, command, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    cwd: options.cwd,
  });
  if (verdict.state === "error") {
    // A failure to reach a verdict is not a verdict of "fine", and with no
    // deny-list behind it there is nothing else to ask: the human answers for
    // the engine, and silence blocks (PI_PIPPI_ON_TIMEOUT=block).
    options.onProblem?.(`${verdict.error ?? "tirith check failed"}`);
    return ask(`tirith could not check this call (${verdict.error ?? "no verdict"})${UNCHECKED_SUFFIX}`, { bin });
  }
  if (verdict.policyPath === null) {
    // Not an error — an observation worth one line: with no policy file the
    // engine runs on defaults, and "the pet stopped asking" should not be a
    // mystery. The hardened template ships with the pi-pippi repo.
    options.onProblem?.(
      `tirith resolved no policy file for ${options.cwd ?? "this directory"} and ran on defaults, ` +
        "which are looser than the hardened template (see .tirith/policy.yaml in the pi-pippi repo)",
    );
  }

  switch (verdict.state) {
    case "block":
      // The engine refused to defer this one — and the refusal is still the
      // human's to override, the way a rerun with the bypass env overrides it
      // in the shell. No registry entry exists for it; the override lives in
      // the outcome the gate returns.
      return ask(`tirith hard-blocked this call: ${verdict.summary} — override?`, { bin });
    case "warn":
      // Advisory, by tirith's own semantics; a policy that means it blocks.
      return { kind: "pass" };
    case "ack":
      return ask("tirith: warning acknowledgement required by policy", { bin });
    case "deferred": {
      const pendingId = await findPendingId(bin, command, { timeoutMs: options.timeoutMs });
      if (!pendingId) {
        options.onProblem?.(
          "a deferred tirith decision could not be associated with the pending registry " +
            "(the redacted command did not match); the question is asked, but the answer " +
            "cannot be recorded against it",
        );
      }
      return ask(`${verdict.summary} — deferred, pending review (tirith pending)`, { bin, pendingId });
    }
    default: {
      // allow: the policy's "ask" is the one verdict only a surface that can
      // ask is meaningful for — which is what the pet is.
      if (verdict.requiresApproval) return ask("tirith: human approval required by policy", { bin });
      return { kind: "pass" };
    }
  }
}

/** Record a human's answer against the pending registry. Best effort. */
export async function resolvePending(
  bin: string,
  id: string,
  approve: boolean,
  reason: string,
  options: { timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string }> {
  const run = await runCapturing(
    bin,
    ["pending", "resolve", id, approve ? "approve" : "deny", "--reason", reason],
    { timeoutMs: options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS },
  );
  if (run.error) return { ok: false, error: run.error };
  if (run.code !== 0) {
    return { ok: false, error: `tirith pending resolve exited ${run.code ?? run.signal ?? "?"}` };
  }
  return { ok: true };
}

/**
 * The pending-registry id of a deferred decision for `command`, or undefined.
 *
 * The registry is the only link between a deferred block and a human answer,
 * and the check that created the entry does not name it, so the association is
 * by `command_redacted`, newest first. Matching it is prefix work, not equality
 * — see `redactedPrefixOf` for what the engine does to the stored string and
 * why an exact comparison loses almost every multi-line command.
 */
export async function findPendingId(
  bin: string,
  command: string,
  options: { timeoutMs?: number } = {},
): Promise<string | undefined> {
  const run = await runCapturing(bin, ["pending", "list", "--json"], {
    timeoutMs: options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
  });
  if (run.error || run.code !== 0) return undefined;
  let entries: unknown;
  try {
    entries = JSON.parse(run.stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(entries)) return undefined;
  const matches = entries.filter((entry): entry is Record<string, unknown> => {
    if (entry === null || typeof entry !== "object") return false;
    const record = entry as Record<string, unknown>;
    return (
      typeof record.id === "string" &&
      record.status === "pending" &&
      typeof record.command_redacted === "string" &&
      redactedPrefixOf(record.command_redacted, command)
    );
  });
  if (matches.length === 0) return undefined;
  // ISO-8601 with a fixed offset sorts lexicographically = chronologically.
  matches.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  return matches[0].id as string;
}

/**
 * The shortest real command whose 16-character head could stand for a longer
 * one, so prefix matching never answers for a call nobody made. Shorter than
 * this, exact equality is the only association — the cost of which is one
 * entry that stays pending, never a wrong `resolve`.
 */
const MIN_PREFIX_EVIDENCE = 16;

/**
 * Can `redacted` — what tirith stored for the check of `sent` — be the stored
 * form of exactly this command?
 *
 * Measured against the engine (`tirith 0.5.0`, `check --defer`): `command_redacted`
 * is the command with secrets rewritten in place — `$(…)` becomes `[REDACTED:…]`,
 * `~/x` becomes `[REDACTED:path]`, an `AWS_SECRET_ACCESS_KEY=…` value becomes
 * `[REDACTED:web3_secret]` — and the result is cut at exactly 120 characters.
 * Newlines survive, so a multi-line command longer than the cap is stored as its
 * first 120 characters: the exact comparison this used to make lost every one,
 * which left a real deferred decision — and the human's answer to it — dangling
 * in the registry as "pending" forever. Long single-line commands were cut the
 * same way; multi-line just made it routine.
 *
 * So the stored string is a prefix of the command *as redacted*, and two shapes
 * follow. With no marker in it, it is literally a prefix of `sent`. With markers,
 * rewriting changed its length against `sent`, so no string-prefix relation holds
 * across the first marker — but everything before that first marker is untouched
 * text, and that head is still a prefix of `sent`. Matching the head is what
 * associates a long command carrying an early secret; the marker's own position
 * is then implied by the head's, so nothing about where the cut happened is
 * trusted.
 *
 * Evidence rules, deliberately one-sided: a match wrong in the permissive
 * direction resolves somebody else's pending decision, while a match missed only
 * leaves an entry open (and logs). So the head must clear MIN_PREFIX_EVIDENCE
 * characters of real command. A stored string can end up *longer* than the
 * command it came from — `[REDACTED:web3_secret]` is roomier than the secret it
 * replaced — which is another reason length comparisons are not the test; only
 * the head's prefix relation to `sent` is.
 */
export function redactedPrefixOf(redacted: string, sent: string): boolean {
  if (redacted === sent) return true;
  const marker = redacted.indexOf("[REDACTED");
  const head = marker === -1 ? redacted : redacted.slice(0, marker);
  if (head.length < MIN_PREFIX_EVIDENCE) return false;
  return sent.startsWith(head);
}

export interface TirithCheckOptions {
  /** Milliseconds before the checker is killed; the verdict becomes an error. */
  timeoutMs?: number;
  /** An abandoned tool call: kill the checker with it. */
  signal?: AbortSignal;
  /** The session's cwd: tirith resolves the policy file from it. */
  cwd?: string;
}

/**
 * Run one check and read the verdict, never throwing: every failure mode —
 * spawn, timeout, signal, malformed JSON, unexpected exit code — comes back as
 * `state: "error"` with a message, and it is the caller's policy what an error
 * means (pippi: the human is asked whether to run the call unchecked).
 *
 * `--defer` is what turns a block that needs a human into a pending-registry
 * entry instead of a verdict enforced here; see the module docstring. The
 * command goes in on stdin rather than as an argument, the way the guard hands
 * it over: no argument-length ceiling, and a command that happens to contain
 * quotes or `$` arrives as text instead of being re-parsed.
 */
export function checkCommand(
  bin: string,
  command: string,
  options: TirithCheckOptions = {},
): Promise<TirithVerdict> {
  return runCapturing(
    bin,
    ["check", "--defer", "--json", "--non-interactive", "--shell", "posix"],
    {
      input: command,
      timeoutMs: options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
      signal: options.signal,
      cwd: options.cwd,
      maxBytes: MAX_CHECK_RESPONSE_BYTES,
      env: { ...process.env, TIRITH_INTEGRATION },
    },
  ).then(classifyCheck);
}

/** Exit code → verdict, the mapping the guard extension established. */
function classifyCheck(run: RunResult): TirithVerdict {
  const failed = (error: string): TirithVerdict => ({
    state: "error",
    requiresApproval: false,
    findings: [],
    summary: "",
    error,
  });
  if (run.timedOut) return failed("tirith check timed out");
  if (run.oversized) return failed(`tirith check response exceeded the ${MAX_CHECK_RESPONSE_BYTES}-byte limit`);
  if (run.aborted) return failed("tirith check abandoned with the tool call");
  // A spawn failure or a killed run carries its own story; the null exit code
  // beside it is a consequence, not the verdict.
  if (run.error) return failed(run.error);
  if (run.code === null) return failed(`tirith check terminated by ${run.signal ?? "a signal"}`);
  if (run.code !== 0 && run.code !== 1 && run.code !== 2 && run.code !== 3 && run.code !== 4) {
    return failed(`tirith check exited with unexpected code ${run.code}`);
  }

  let parsed: unknown;
  let jsonOk = true;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    jsonOk = false;
  }
  const verdictObj =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  const findings = Array.isArray(verdictObj?.findings) ? (verdictObj!.findings as TirithFinding[]) : [];
  const requiresApproval = verdictObj?.requires_approval;
  const policyPath =
    typeof verdictObj?.policy_path_used === "string" ? verdictObj.policy_path_used : null;

  switch (run.code) {
    case 1:
      // A block is a verdict even when its JSON did not survive the wire: the
      // engine said stop, and a malformed findings list only costs the human
      // the "why" beside the override question, never the question itself.
      return {
        state: "block",
        requiresApproval: false,
        findings,
        policyPath,
        summary: summarizeFindings(findings, run.stdout, "tirith security check failed"),
      };
    case 2:
      return {
        state: "warn",
        requiresApproval: false,
        findings,
        policyPath,
        summary: summarizeFindings(findings, run.stdout, "tirith security warnings detected (non-blocking)"),
      };
    case 3:
      return {
        state: "ack",
        requiresApproval: false,
        findings,
        policyPath,
        summary: "tirith: warning acknowledgement required by policy",
      };
    case 4:
      return {
        state: "deferred",
        requiresApproval: false,
        findings,
        policyPath,
        summary: summarizeFindings(findings, run.stdout, "tirith security check failed"),
      };
    default: {
      // Exit 0 permits the call, so the approval gate is mandatory here: a
      // response without a readable boolean cannot be trusted to mean "no
      // question", and the caller falls back rather than guess.
      if (!jsonOk || typeof requiresApproval !== "boolean") {
        return failed("tirith check response was not JSON with a boolean requires_approval");
      }
      return {
        state: "allow",
        requiresApproval: requiresApproval === true,
        findings,
        policyPath,
        summary: "",
      };
    }
  }
}

/**
 * The findings as one capped line, in the shape the guard renders them, for
 * GateDecision.risk — which reaches the terminal confirmation and the block
 * reason, so the human and the model both see what the engine objected to.
 * `raw` is the unparseable-stdout fallback: a block still owes a reason.
 */
export function summarizeFindings(
  findings: TirithFinding[],
  raw: string,
  fallback: string,
  maxBytes = 160,
): string {
  if (findings.length === 0) {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    return truncateBytes(oneLine(trimmed.slice(0, 500)), maxBytes);
  }
  const parts = findings.map((finding) => {
    const title = finding?.title || finding?.rule_id || "unknown";
    return finding?.severity ? `[${finding.severity}] ${title}` : title;
  });
  return truncateBytes(oneLine(`tirith: ${parts.join("; ")}`), maxBytes);
}

// ---------------------------------------------------------------------------
// The spawn seam: one runner for the check, the pending list, and the resolve.
// ---------------------------------------------------------------------------


interface RunResult {
  stdout: string;
  code: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  timedOut?: boolean;
  oversized?: boolean;
  aborted?: boolean;
}

interface RunOptions {
  /** Fed to the child's stdin. */
  input?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  cwd?: string;
  /** Kill the child once stdout passes this; `oversized` says which it was. */
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawn `bin args`, collect stdout, and report how it ended — never throwing,
 * and never resolving twice: spawn failure, timeout, oversize, abort, and
 * signal death all come back as fields on one result object.
 */
function runCapturing(bin: string, args: string[], options: RunOptions): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, {
        stdio: ["pipe", "pipe", "ignore"],
        env: options.env ?? process.env,
        cwd: options.cwd,
      });
    } catch (error) {
      resolve({ stdout: "", code: null, error: errorMessage(error) });
      return;
    }

    let stdout = "";
    let settled = false;
    const result: RunResult = { stdout: "", code: null };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      result.stdout = stdout;
      resolve(result);
    };

    const kill = (): void => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone; the close event still carries the verdict */
      }
    };

    const timer = setTimeout(() => {
      result.timedOut = true;
      kill();
    }, options.timeoutMs);
    // A hung checker must not be the reason a pi session cannot exit.
    timer.unref?.();

    const onAbort = (): void => {
      result.aborted = true;
      kill();
    };
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      // Already abandoned when the run started: do not spawn-then-discover.
      if (options.signal.aborted) onAbort();
    }

    child.stdout?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (options.maxBytes !== undefined && Buffer.byteLength(stdout, "utf8") > options.maxBytes) {
        result.oversized = true;
        kill();
      }
    });
    // A child that dies before reading its stdin closes the pipe; the close
    // event reports it, and this only stops EPIPE from surfacing as a crash.
    child.stdin?.on("error", () => undefined);
    child.on("error", (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code;
      result.error = code === "ENOENT" ? `${bin} not found` : errorMessage(error);
      finish();
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      result.code = code;
      result.signal = signal;
      finish();
    });

    try {
      if (options.input !== undefined) child.stdin?.end(options.input);
      else child.stdin?.end();
    } catch {
      // The child exited before its stdin was written; close reports it.
    }
  });
}