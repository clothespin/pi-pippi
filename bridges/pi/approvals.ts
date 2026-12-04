/**
 * Approval policy: which pi tool calls are worth interrupting a human for.
 *
 * Three modes (config.approvals):
 *   off     - never block; the pet only reflects state
 *   tirith  - ask an installed tirith engine which calls deserve a human, and
 *             raise its verdicts as override questions (see tirith.ts). Default.
 *   regex   - the minimal embedded policy: a deny-list and an allow-list read
 *             from the environment, matched against the call string below
 *
 * The built-in pattern deny-list (`dangerous`) and the gate-everything mode
 * (`all`) are gone on purpose: a fixed list of regexes is too blunt an
 * instrument to run a session on, and it prompted several times a minute on
 * ordinary work. Deciding what is risky is the engine's job — tirith today,
 * whatever replaces it tomorrow. `regex` remains only as the dependency-free
 * floor: two lists in config, no engine, no heuristics.
 *
 * pi still owns its own safety story; this exists so the device buttons mean
 * something, and so a walk-away session has a choke point.
 */

export type ApprovalPolicy = "off" | "tirith" | "regex";

/**
 * The policy a session runs when nothing says otherwise: the engine decides.
 * A machine without tirith hears about it on the status line and on the first
 * call that cannot be checked (`tirith not found — run anyway?`), rather than
 * silently falling back to a pattern list nobody wrote.
 */
export const DEFAULT_POLICY: ApprovalPolicy = "tirith";

/**
 * The legacy spellings, mapped to the mode that replaces them. State files and
 * shell profiles written before this landed say `dangerous` (the deny-list) or
 * `all`; both mean "the engine decides" now, and the caller says so once.
 */
const LEGACY_POLICIES: Record<string, ApprovalPolicy> = {
  dangerous: DEFAULT_POLICY,
  risky: DEFAULT_POLICY,
  all: DEFAULT_POLICY,
  every: DEFAULT_POLICY,
};

export interface GateDecision {
  gate: boolean;
  /** Short label shown as the device prompt tool (e.g. "Bash", "Write"). */
  tool: string;
  /** One-line preview of the call (device budget: 43 bytes). */
  hint: string;
  /** Why this call was gated; surfaced in the block reason. */
  risk?: string;
}

// ---------------------------------------------------------------------------
// `regex`: the embedded two-list policy.
// ---------------------------------------------------------------------------

/**
 * Environment variables holding the `regex` policy's lists, one pattern per
 * line. Newlines and not commas: a comma is a legal character inside a regex
 * quantifier (`\d{1,3}`), and splitting on it would silently rewrite patterns.
 * Blank lines and surrounding whitespace are ignored, and an unset variable is
 * an empty list — the defaults are stubs, because the engine is the point and
 * an embedded list is the fallback, not the product.
 */
export const REGEX_DENY_ENV = "PI_PIPPI_REGEX_DENY";
export const REGEX_ALLOW_ENV = "PI_PIPPI_REGEX_ALLOW";

/** The shipped stub lists: nothing is dangerous until a human says so. */
export const REGEX_DENY_DEFAULTS: readonly string[] = [];
export const REGEX_ALLOW_DEFAULTS: readonly string[] = [];

/** A list read from the environment, with the patterns that do not compile. */
export interface RegexConfig {
  deny: RegExp[];
  allow: RegExp[];
  /** Source text of patterns that are not valid regexes, for one log line. */
  invalid: string[];
}

/**
 * Compile one list, defensively: an operator's typo in a config string is not
 * allowed to throw inside a tool call. The bad pattern is reported (and the
 * rest of the list still applies) rather than dropping the whole policy.
 *
 * Compiled once per raw environment string, because this runs on every gated
 * call and a session may gate thousands of times against one config.
 */
const compiledCache = new Map<string, { patterns: RegExp[]; invalid: string[] }>();
function compileList(raw: string | undefined, defaults: readonly string[]): { patterns: RegExp[]; invalid: string[] } {
  const lines = (raw ?? "").split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const effective = raw === undefined || lines.length === 0 ? [...defaults] : lines;
  const key = effective.join("\n");
  const cached = compiledCache.get(key);
  if (cached) return cached;
  const patterns: RegExp[] = [];
  const invalid: string[] = [];
  for (const source of effective) {
    try {
      patterns.push(new RegExp(source, "i"));
    } catch {
      invalid.push(source);
    }
  }
  const compiled = { patterns, invalid };
  compiledCache.set(key, compiled);
  return compiled;
}

/** The session's current `regex` configuration. */
export function readRegexConfig(env: NodeJS.ProcessEnv = process.env): RegexConfig {
  const deny = compileList(env[REGEX_DENY_ENV], REGEX_DENY_DEFAULTS);
  const allow = compileList(env[REGEX_ALLOW_ENV], REGEX_ALLOW_DEFAULTS);
  return { deny: deny.patterns, allow: allow.patterns, invalid: [...deny.invalid, ...allow.invalid] };
}

/**
 * The string a `regex` rule is tested against: the payload the call is really
 * about, never the JSON envelope (which would let a stray field name match a
 * pattern). The shell tools contribute their command, the file tools the paths
 * they touch, `codemode` its source.
 */
export function matchStringOf(toolName: string, input: Record<string, unknown>): string {
  const command = shellCommandOf(toolName, input);
  if (command !== undefined) return command;
  const fields = TARGET_FIELDS[toolName];
  if (fields) {
    const named = fields.map((f) => asString(input[f])).filter((v): v is string => !!v);
    // A patch names its files in the body, not in a field; those paths are the
    // call's payload too.
    if (named.length > 0) return named.join("\n");
    return patchTargets(input).join("\n");
  }
  const code = asString(input.code);
  if (code !== undefined && CODE_TOOLS.has(toolName)) return code;
  return "";
}

/**
 * One rule, one answer: deny wins over allow, because an allow-list is an
 * exemption and an exemption is only ever allowed to un-gate.
 */
export function regexGate(string: string, config: RegexConfig): string | undefined {
  const denied = config.deny.some((pattern) => pattern.test(string));
  if (!denied) return undefined;
  if (config.allow.some((pattern) => pattern.test(string))) return undefined;
  return "matched the approvals=regex deny-list";
}

// ---------------------------------------------------------------------------
// Tool shapes: which calls exist to be judged at all.
// ---------------------------------------------------------------------------

/** Tools worth considering at all; the rest run freely. */
const GATEABLE = new Set([
  "bash",
  "write",
  "edit",
  "edit_file",
  "apply_patch",
  "str_replace_editor",
  // Two more ways to run a shell than the first version of this list knew:
  // `process` is a shell (`command`), and `codemode` reaches the shell through
  // `tools.bash`, whose nested calls pi fires through `tool_call` like any
  // other (docs/extensions.md "Calling Other Tools"). Under `tirith` those
  // nested calls are what gets judged; the script itself carries no command.
  "process",
  "codemode",
]);

/** Tools whose payload is a command string. */
const SHELL_BODIED: Record<string, string[]> = {
  bash: ["command", "cmd"],
  process: ["command"],
};

/** Tools whose payload is a path (or a patch body full of them). */
const TARGET_FIELDS: Record<string, string[]> = {
  write: ["path", "file", "filePath", "filename"],
  edit: ["path", "file", "filePath", "filename"],
  edit_file: ["path", "file", "filePath", "filename"],
  apply_patch: [],
  str_replace_editor: ["path", "file", "filePath", "filename"],
};

/** Tools whose payload is source text. */
const CODE_TOOLS = new Set(["codemode"]);

const TOOL_LABELS: Record<string, string> = {
  bash: "Bash",
  write: "Write",
  edit: "Edit",
  edit_file: "Edit",
  apply_patch: "Patch",
  str_replace_editor: "Edit",
  process: "Process",
  codemode: "Codemode",
};

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Paths a patch body touches. apply_patch is not a pi tool -- it is here for
 * hosts and MCP servers that bring their own -- so the two dialects in the wild
 * are matched, and the field holding the body is found by shape rather than by
 * name because that is the only thing we can rely on across hosts.
 */
function patchTargets(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const value of Object.values(input)) {
    if (typeof value !== "string" || !PATCH_BODY.test(value)) continue;
    for (const line of value.split("\n")) {
      // *** Add File: p / *** Update File: p / *** Delete File: p
      const star = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:?\s*(.+?)\s*$/.exec(line);
      if (star?.[1]) {
        out.push(unquote(star[1]));
        continue;
      }
      // diff --git a/x b/x (the a/ path; a rename's destination is on the +++ line)
      const git = /^diff --git a\/(.*?) b\/.*$/.exec(line);
      if (git?.[1]) {
        out.push(git[1]);
        continue;
      }
      // --- a/p / +++ b/p, with the optional tab-separated timestamp git emits.
      const uni = /^(?:---|\+\+\+) (?!\/dev\/null)(?:[ab]\/)?(.+?)(?:\t.*)?$/.exec(line);
      if (uni?.[1]) out.push(uni[1]);
    }
  }
  return out;
}

/** A string that is a patch rather than prose: one of the headers above. */
const PATCH_BODY = /^(?:\*\*\* (?:Add|Update|Delete) File|diff --git |--- a\/|\+\+\+ b\/|@@ -\d+)/m;

function unquote(p: string): string {
  const q = p[0];
  return (q === '"' || q === "'") && p.endsWith(q) && p.length > 1 ? p.slice(1, -1) : p;
}

/** One-line preview of a tool call, sized for the device's hint field. */
export function previewInput(toolName: string, input: Record<string, unknown>): string {
  const command = asString(input.command) ?? asString(input.cmd);
  if (command) return command;
  const target = asString(input.path) ?? asString(input.file) ?? asString(input.filePath) ?? asString(input.filename);
  if (target) {
    const extra = asString(input.content) ?? asString(input.oldText) ?? asString(input.text);
    return extra ? `${target} — ${extra.slice(0, 60)}` : target;
  }
  // A patch: name the files it touches, since "Patch" plus 80 bytes of JSON body
  // is not something a device prompt can be answered usefully from.
  const targets = patchTargets(input);
  if (targets.length) {
    const shown = targets.slice(0, 2).join(", ");
    return targets.length > 2 ? `${shown} +${targets.length - 2} more` : shown;
  }
  // A codemode script is a wall of JavaScript and the device has room for about forty
  // characters: lead with the first line that does something.
  const code = asString(input.code);
  if (code) {
    const lines = code
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const busy = lines.find((line) => !/^(?:\/\/|import\b|export\b)/.test(line));
    const lead = busy ?? lines[0];
    if (lead) return lead.slice(0, 78);
  }
  const json = JSON.stringify(input);
  return json === "{}" ? toolName : json.slice(0, 80);
}

/**
 * The built-in answer for one call, under the policy that has no engine.
 *
 * `off` and `tirith` are answered here only in the negative: the engine's
 * verdict is produced in tirith.ts, and a non-execution call under `tirith` is
 * the engine's "nothing to check" — a pass, not a guess. `regex` is the whole
 * embedded policy: the call string against the two lists.
 */
export function classifyToolCall(
  policy: ApprovalPolicy,
  toolName: string,
  input: Record<string, unknown>,
  options: { cwd?: string; config?: RegexConfig } = {},
): GateDecision {
  const tool = TOOL_LABELS[toolName] ?? toolName;
  const hint = previewInput(toolName, input);
  if (policy === "off" || !GATEABLE.has(toolName)) return { gate: false, tool, hint };
  if (policy === "tirith") return { gate: false, tool, hint };

  const risk = regexGate(matchStringOf(toolName, input), options.config ?? readRegexConfig());
  return risk ? { gate: true, tool, hint, risk } : { gate: false, tool, hint };
}

export function parsePolicy(value: string | undefined): ApprovalPolicy | undefined {
  const normalised = value?.trim().toLowerCase();
  if (!normalised) return undefined;
  if (normalised === "off" || normalised === "none") return "off";
  if (normalised === "tirith") return "tirith";
  if (normalised === "regex" || normalised === "list") return "regex";
  return LEGACY_POLICIES[normalised];
}

/** True for a policy whose legacy spelling still appears in saved state. */
export function isLegacyPolicy(value: unknown): boolean {
  return typeof value === "string" && Object.hasOwn(LEGACY_POLICIES, value.trim().toLowerCase());
}

/**
 * The label and preview a prompt would show, without any policy's opinion.
 * The tirith mapping needs these to fill a GateDecision the engine decides;
 * building them here keeps the tool-name table in one file.
 */
export function describeToolCall(
  toolName: string,
  input: Record<string, unknown>,
): { tool: string; hint: string } {
  return { tool: TOOL_LABELS[toolName] ?? toolName, hint: previewInput(toolName, input) };
}

/**
 * The shell command a tool call carries, for engines that judge commands.
 * `bash` and `process` both take one; `codemode` is deliberately absent — its
 * payload is JavaScript, and the nested `tools.bash` calls it makes arrive as
 * their own `tool_call` events, where the engine judges them like any other.
 * File tools carry paths, which no command engine judges.
 */
export function shellCommandOf(toolName: string, input: Record<string, unknown>): string | undefined {
  const fields = SHELL_BODIED[toolName];
  if (!fields) return undefined;
  const command = fields.map((f) => asString(input[f])).filter((v): v is string => !!v).join("\n");
  // Whitespace-only is no command: nothing is being asked about it.
  return command.trim().length > 0 ? command : undefined;
}
