/**
 * Approval policy: which pi tool calls are worth interrupting a human for.
 *
 * Four modes (config.approvals):
 *   off       - never block; the pet only reflects state
 *   dangerous - block calls matching the patterns below (default)
 *   all       - block every tool call the bridge knows about
 *   tirith    - ask an installed tirith engine which shell commands deserve a
 *               human (see tirith.ts); the patterns below still judge the file
 *               tools, and still judge everything when tirith is not there
 *
 * "dangerous" is deliberately a deny-list rather than a sandbox: pi still owns
 * its own safety story. This exists so the device buttons mean something, and
 * so a walk-away session has a choke point. "tirith" delegates that judgement
 * to an engine with a policy and a threat database; the deny-list here is the
 * fallback that makes the delegation safe to switch on.
 */

import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

export type ApprovalPolicy = "off" | "dangerous" | "all" | "tirith";

export interface GateDecision {
  gate: boolean;
  /** Short label shown as the device prompt tool (e.g. "Bash", "Write"). */
  tool: string;
  /** One-line preview of the call (device budget: 43 bytes). */
  hint: string;
  /** Why this call was gated; surfaced in the block reason. */
  risk?: string;
}

/** Shell patterns worth a human. Kept as regexes with a reason each. */
export const DANGEROUS_BASH: Array<{
  pattern: RegExp;
  risk: string;
  /**
   * Look again at the actual arguments before believing the pattern. A pattern
   * that matches too broadly ("any recursive delete") is only acceptable if the
   * exemption is narrower than the match, so this answers "may this specific
   * call proceed?" and must never widen what the pattern would have allowed.
   */
  exempt?: (command: string, root: string) => boolean;
}> = [
  {
    pattern: /\brm\s+(-[a-z]*[rf][a-z]*\b|--recursive\b)/i,
    risk: "recursive delete",
    exempt: deletesOnlyScratch,
  },
  { pattern: /\bsudo\b/i, risk: "privilege escalation" },
  { pattern: /\b(doas|pkexec)\b/i, risk: "privilege escalation" },
  { pattern: /\bdd\b[^|]*\bof=\/dev\//i, risk: "raw device write" },
  { pattern: /\bmkfs(\.\w+)?\b/i, risk: "format filesystem" },
  { pattern: /\b(shutdown|reboot|poweroff|halt)\b/i, risk: "power state change" },
  { pattern: /\bkill\s+(-9\s+)?-?1\b/i, risk: "kill init" },
  { pattern: /:\(\)\s*\{.*\|.*\};\s*:/, risk: "fork bomb" },
  { pattern: /\b(curl|wget|fetch)\b[^|]*\|\s*(sudo\s+)?(ba|z|k|)sh\b/i, risk: "remote code execution" },
  { pattern: /\bgit\s+push\b[^;|]*(-f\b|--force\b|--force-with-lease\b)/i, risk: "force push" },
  { pattern: /\bgit\s+(reset|clean|checkout)\b[^;|]*(-[fdh]\b|--hard\b)/i, risk: "discard working tree" },
  { pattern: /\bchmod\b[^;|]*(-R\b|777)/i, risk: "broad permission change" },
  { pattern: /\bchown\b[^;|]*-R\b/i, risk: "recursive ownership change" },
  { pattern: /(^|[\s;&(])\.env\b[^;|]*\b(rm|mv|cat|>|>>)/i, risk: "secret file access" },
  { pattern: /(?:^|\s)\/(?:etc|usr|bin|sbin|System|Library)\b/i, risk: "system path write" },
  { pattern: /\b(DROP|DELETE|TRUNCATE)\s+(TABLE|DATABASE)\b/i, risk: "destructive SQL" },
  { pattern: /\b(kubectl|terraform|helm)\b[^;|]*\b(apply|delete|destroy|rollback)\b/i, risk: "infra change" },
  { pattern: /\baws\b[^;|]*\b(delete|remove|terminate)\b/i, risk: "cloud destroy" },
  { pattern: /\bcrontab\b\s+-[r]/i, risk: "cron removal" },
  { pattern: /\blaunchctl\b\s+(unload|remove|bootout)/i, risk: "service removal" },
];

/** Files whose contents should never be overwritten without asking. */
export const SENSITIVE_PATHS: RegExp[] = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/,
  /(^|\/)credentials(\.json)?$/i,
  /(^|\/)\.gitconfig$/,
  /(^|\/)\.bashrc$|(^|\/)\.zshrc$|(^|\/)\.profile$/,
];

/**
 * Directories whose contents are throwaways: writing there is not "outside the
 * workspace" and does not deserve an interrupt. os.tmpdir() is in the list
 * beside the literal POSIX ones because macOS puts $TMPDIR under /var/folders
 * and Windows puts it somewhere else entirely, and the device-side prompt is
 * supposed to mean the same thing on every host.
 */
function scratchRoots(): string[] {
  const roots = new Set<string>();
  for (const dir of ["/tmp", "/var/tmp", tmpdir()]) {
    if (!dir) continue;
    roots.add(resolve(dir));
    // macOS spells /tmp as /private/tmp the moment anything resolves it, and
    // callers hand us whichever spelling they started from.
    try {
      roots.add(resolve(realpathSync(dir)));
    } catch {
      // Not on this host: the plain spelling still stands.
    }
  }
  return [...roots];
}

const SCRATCH_DIRS = scratchRoots();

/**
 * Is `abs` at or under `root`? Both must already be absolute and normalized
 * (resolve() does that). A prefix test is not the same thing: `startsWith(root)`
 * calls /work/pi-pippi-evil/x a descendant of /work/pi-pippi,
 * and relative() has no such sibling confusion because it answers structurally.
 *
 * We never resolve the *target* against the filesystem. Only the roots get
 * realpath'd, because a symlink inside the workspace pointing outward would
 * otherwise launder a write to anywhere, and the target usually does not exist
 * yet anyway.
 */
function inside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  if (rel === "" || rel === ".") return true;
  if (isAbsolute(rel)) return false; // different drive or UNC root
  // "..foo" is a sibling-free filename, not a traversal: compare against ".."
  // and ".."+separator, not against the two-character prefix.
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

/**
 * A path that means "somewhere under a home directory": `~`, `~/x`, or a
 * `~user/x` expansion. Deliberately not any string starting with a tilde, so a
 * file actually named `~scratch.txt` in the workspace is just a file.
 */
const HOME_REF = /^~($|[\\/]|[^\\/]+[\\/])/;

function strictlyInside(root: string, abs: string): boolean {
  return inside(root, abs) && root !== abs;
}

/**
 * May `rm -r…` be waved through? Only when every operand of every recursive rm
 * in the command is a *child* of a scratch directory (never `/tmp` itself),
 * owned by the user running the bridge, and not a symlink pointing out of
 * scratch.
 *
 * The ownership test is what makes "it is in /tmp" mean something: /tmp is
 * world-writable, so a directory there is not necessarily yours, and on a shared
 * machine "scratch" is somebody else's data. `/tmp` itself is excluded because
 * wiping it takes everyone else's scratch with it, however the top-level
 * directory happens to be owned.
 *
 * Anything we cannot resolve stays gated, which is why the failure mode of every
 * check here is `false`: an unquoted glob, a `$VAR` we would have to expand the
 * way the shell does, a path that is a symlink to somewhere else, a platform
 * without POSIX uids. `rm -rf` is the most valuable prompt on the device; it is
 * allowed to be over-eager, not wrong.
 */
function deletesOnlyScratch(command: string, root: string): boolean {
  const segments = splitSegments(command);
  if (!segments) return false; // unterminated quote: we do not know the argv
  let sawGatedRm = false;
  for (const segment of segments) {
    const argv = tokenize(segment);
    // `FOO=bar rm -rf /tmp/x` still runs rm.
    while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) argv.shift();
    if (!argv.length || basename(argv[0]) !== "rm") continue; // `xargs rm`, `command rm`: still gated

    const flags: string[] = [];
    const operands: string[] = [];
    let endOfFlags = false;
    for (const arg of argv.slice(1)) {
      if (!endOfFlags && arg === "--") endOfFlags = true;
      else if (!endOfFlags && arg.startsWith("-") && arg !== "-") flags.push(arg);
      else operands.push(arg);
    }
    const recursive = flags.some((f) => /-[a-zA-Z]*[rR]/.test(f) || f === "--recursive");
    // The pattern fires on -f as readily as -r, so a force-delete of one scratch
    // file is waved through on the same terms as a recursive one: refusing it
    // while allowing `rm -rf` of the directory above it would be theatre. A rm
    // with neither flag is not this pattern's business anywhere else either, so
    // it decides nothing here -- `rm /tmp/a && rm -rf /tmp/b` is one delete and
    // one no-op, not two things to fear.
    if (!recursive && !flags.some((f) => /-[a-zA-Z]*[fF]/.test(f) || f === "--force")) continue;
    sawGatedRm = true;
    if (!operands.length) return false;
    for (const operand of operands) if (!isOwnedScratchChild(operand, root)) return false;
  }
  return sawGatedRm;
}

/**
 * Shell control operators, but only the ones that are not inside quotes.
 *
 * The naive regex split is unsound and this is the command that proves it:
 * `rm -rf "/tmp/x|/.."` splits into `rm -rf "/tmp/x` and `/.."`, so the parser
 * checks an operand that is a *prefix* of the real one -- `/tmp/x`, a scratch
 * child, exempt -- while the shell deletes `/tmp`, which the rule says is never
 * exempt. Reading a truncated operand as if it were the whole path is the bug;
 * refusing to read the command at all is not. So splitting tracks quote state,
 * and an unbalanced quote makes the whole command ungovernable: we keep the
 * prompt rather than guess at an argv we never parsed.
 */
export function splitSegments(command: string): string[] | undefined {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | "" = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote) {
      // Backslash is inert inside single quotes, live inside double ones.
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += ch + command[i + 1];
        i++;
      } else if (ch === quote) {
        // Keep it. This function only finds boundaries; dropping the closing quote
        // would leave tokenize() reading an unbalanced string, and `rm -rf "/tmp/a"
        // "/.."` becomes one operand `/tmp/a "/..` -- a scratch child, exempt --
        // with the traversal operand swallowed instead of poisoning the verdict.
        current += ch;
        quote = "";
      } else current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[i + 1];
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const pair = command.slice(i, i + 2);
    if (pair === "&&" || pair === "||") {
      segments.push(current);
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|") {
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote) return undefined; // unterminated quote: no trustworthy argv
  segments.push(current);
  return segments;
}

/** Glob, expansion or escape we would have to resolve the way a shell does. */
const SHELL_EXPANSION = /[$*?{}[\]`\\]/;

/** Split one command into words, honouring quotes and backslash escapes. */
function tokenize(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: "'" | '"' | "" = "";
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (quote) {
      const next = line[i + 1];
      if (ch === "\\" && quote === '"' && next !== undefined) {
        current += next;
        i++;
      } else if (ch === quote) quote = "";
      else current += ch;
      continue;
    }
    const next = line[i + 1];
    if (ch === "\\" && next !== undefined) {
      current += next;
      started = true;
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) out.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started) out.push(current);
  return out;
}

/**
 * Location half of the scratch rule, with no I/O in it: a scratch *child*, never
 * a scratch root. Asserted directly because on Linux every scratch root is
 * root-owned, so the ownership test in isOwnedScratchChild happens to reject
 * `rm -rf /tmp` and this rule looks redundant here. It is not redundant on
 * macOS, where $TMPDIR is /var/folders/.../T and belongs to the user; there,
 * this is the rule that stops a wipe of the whole temp tree.
 */
export function isScratchLocation(raw: string, root: string): boolean {
  if (raw === "" || HOME_REF.test(raw) || SHELL_EXPANSION.test(raw)) return false;
  const abs = resolve(root, raw);
  return SCRATCH_DIRS.some((d) => strictlyInside(d, abs));
}

function isOwnedScratchChild(operand: string, root: string): boolean {
  if (!isScratchLocation(operand, root)) return false;
  const abs = resolve(root, operand);

  // No POSIX ownership to check on this platform, so "yours" is unverifiable.
  const uid = process.getuid?.();
  if (uid === undefined) return false;

  // ENOENT is the only failure allowed to mean "fine": a recursive delete of a
  // path that is not there destroys nothing. Everything else fails closed -- a
  // throwing gate breaks the tool call with something the device cannot render,
  // and an over-eager prompt is the cheaper mistake. This is also what kept the
  // first version of this function from working at all: `abs` was undefined,
  // lstatSync threw, and a bare `catch { return true }` answered "go ahead" for
  // every scratch path on the machine.
  let owner: number;
  try {
    owner = lstatSync(abs).uid;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (owner !== uid) return false;

  // Symlinks are the hole in "it is under /tmp": `rm -rf /tmp/link/` with a
  // trailing slash traverses into whatever link points at. Checking only the
  // operand is enough -- rm does not follow symlinks it meets while descending.
  try {
    const real = realpathSync(abs);
    return SCRATCH_DIRS.some((d) => strictlyInside(d, real));
  } catch {
    return false; // dangling or unreadable: gated
  }
}

/** The file a call targets, however that tool happens to spell the field. */
function targetOf(input: Record<string, unknown>): string | undefined {
  return asString(input.path) ?? asString(input.file) ?? asString(input.filePath) ?? asString(input.filename);
}

/** Tools worth considering at all; the rest run freely. */
const GATEABLE = new Set([
  "bash",
  "write",
  "edit",
  "edit_file",
  "apply_patch",
  "str_replace_editor",
  // Two more ways to run a shell that the first version of this list did not know
  // about. `process` is a shell (`command`), and `codemode` is JavaScript that can
  // call the shell, so its source is scanned as text. Without them the gate was
  // bypassable by reaching for the other tool: `process start` with
  // `command: "sudo ..."` ran with no approval at all.
  "process",
  "codemode",
]);

/**
 * Tools whose danger lives in a string, not in a path: the shell itself and the
 * two fields that can carry one. Scanned by the same `DANGEROUS_BASH` patterns, so
 * a call that would be allowed through `bash` is allowed here -- the list is the
 * policy, and this only says which fields get read.
 */
const SHELL_BODIED: Record<string, string[]> = {
  bash: ["command", "cmd"],
  process: ["command"],
  // A codemode script is not a shell command, so patterns match inside it as text:
  // `tools.bash({ command: "sudo ..." })` contains the risk in plain sight. Reading
  // it loosely over-gates on a script that merely mentions `sudo` in a comment, which
  // is the acceptable direction for a deny-list whose alternative is silence.
  codemode: ["code"],
};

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
 *
 * Empty for write/edit calls, which name their file directly: a .diff file being
 * written is not a patch being applied, and reading paths out of its contents
 * would prompt for the paths it merely mentions.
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
      // "a/" and "b/" are stripped as a prefix, which misreads a real directory
      // named a/ -- but the unstripped form differs only by a leading component,
      // so both answers land on the same side of every boundary we care about.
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

/**
 * Why this path deserves an interrupt, or undefined to let it through. One copy
 * of the rule for single-target tools and patch bodies alike, so the two can
 * never drift apart: a patch that could write where `write` could not would make
 * the gate a joke.
 */
function pathRisk(raw: string, root: string): string | undefined {
  for (const pattern of SENSITIVE_PATHS) {
    if (pattern.test(raw)) return "sensitive path";
  }
  // "~" is left unexpanded on purpose: expanding it means trusting the host
  // environment, and $HOME is outside both the workspace and the scratch roots,
  // so the answer is "gate" either way.
  if (HOME_REF.test(raw)) return "outside workspace";
  const abs = resolve(root, raw);
  if (inside(root, abs) || SCRATCH_DIRS.some((d) => inside(d, abs))) return undefined;
  return "outside workspace";
}

/** One-line preview of a tool call, sized for the device's hint field. */
export function previewInput(toolName: string, input: Record<string, unknown>): string {
  const command = asString(input.command) ?? asString(input.cmd);
  if (command) return command;
  const target = targetOf(input);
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
  // characters. Lead with the line that carries the risk when there is one -- that is
  // the line the human is being asked about -- and otherwise with the first line that
  // does something.
  const code = asString(input.code);
  if (code) {
    const lines = code
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const risky = lines.find((line) => DANGEROUS_BASH.some(({ pattern }) => pattern.test(line)));
    const busy = lines.find((line) => !/^(?:\/\/|import\b|export\b)/.test(line));
    const lead = risky ?? busy ?? lines[0];
    if (lead) return lead.slice(0, 78);
  }
  const json = JSON.stringify(input);
  return json === "{}" ? toolName : json.slice(0, 80);
}

export function classifyToolCall(
  policy: ApprovalPolicy,
  toolName: string,
  input: Record<string, unknown>,
  options: { cwd?: string } = {},
): GateDecision {
  const tool = TOOL_LABELS[toolName] ?? toolName;
  const hint = previewInput(toolName, input);
  // "tirith" delegates the shell tools to the engine, which asks tirith before
  // calling in here; what still reaches this function under that policy is the
  // file tools, codemode, and every call the engine could not answer. "dangerous"
  // is the policy those get — the delegation is a layer on top of the deny-list,
  // not a replacement for the parts of it that do not overlap.
  const effective = policy === "tirith" ? "dangerous" : policy;
  if (effective === "off" || !GATEABLE.has(toolName)) return { gate: false, tool, hint };

  if (effective === "all") return { gate: true, tool, hint, risk: "approvals=all" };

  // The shell and its two stand-ins: nothing here is dangerous by name, only by
  // what was passed. An ordinary `bash`, `process start` or `codemode` call matches
  // no pattern and runs without interrupting anybody.
  const fields = SHELL_BODIED[toolName];
  if (fields) {
    const command = fields.map((f) => asString(input[f])).filter((v): v is string => !!v).join("\n");
    const root = resolve(options.cwd ?? process.cwd());
    for (const { pattern, risk, exempt } of DANGEROUS_BASH) {
      if (!pattern.test(command)) continue;
      // An exemption may only ever un-gate, so a pattern whose matcher says
      // "dangerous" and whose exemption says "actually, fine" is answered by the
      // exemption -- and only when there is one to ask.
      if (exempt?.(command, root)) continue;
      return { gate: true, tool, hint, risk };
    }
    return { gate: false, tool, hint };
  }

  // ctx.cwd is whatever the session was started in and may be relative, so
  // normalize it before treating it as a boundary; a relative root makes
  // relative() answer against process.cwd() instead.
  const root = resolve(options.cwd ?? process.cwd());

  // write / edit: one named file.
  const target = targetOf(input);
  if (target !== undefined) {
    const risk = pathRisk(target, root);
    return risk ? { gate: true, tool, hint, risk } : { gate: false, tool, hint };
  }

  // No named file: the targets live in the patch body. An unparseable body stays
  // ungated, as it was -- this gate is a deny-list, and inventing a target we
  // cannot read would train nobody to trust it. A host that wants belt and
  // braces sets approvals=all, which gates every call before any of this runs.
  for (const path of patchTargets(input)) {
    const risk = pathRisk(path, root);
    if (risk) return { gate: true, tool, hint, risk };
  }
  return { gate: false, tool, hint };
}

export function parsePolicy(value: string | undefined): ApprovalPolicy | undefined {
  const normalised = value?.trim().toLowerCase();
  if (normalised === "off" || normalised === "none") return "off";
  if (normalised === "dangerous" || normalised === "risky") return "dangerous";
  if (normalised === "all" || normalised === "every") return "all";
  if (normalised === "tirith") return "tirith";
  return undefined;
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
 * The shell command a tool call carries, for engines that judge commands
 * rather than patterns. `bash` and `process` both take one; `codemode` is
 * deliberately absent — its payload is JavaScript, and a command engine parses
 * shell, so a codemode script stays with the text scan in SHELL_BODIED. File
 * tools carry paths, which no command engine judges.
 */
export function shellCommandOf(toolName: string, input: Record<string, unknown>): string | undefined {
  const fields = COMMAND_FIELDS[toolName];
  if (!fields) return undefined;
  const command = fields.map((f) => asString(input[f])).filter((v): v is string => !!v).join("\n");
  // Whitespace-only is no command: the caller's built-in path judges it, which
  // is where an empty `bash` call has always landed.
  return command.trim().length > 0 ? command : undefined;
}

/**
 * The shell-bodied tools whose payload is a real command string, tied to the
 * field list the text scan uses so the two can never drift apart.
 */
const COMMAND_FIELDS: Record<string, string[]> = {
  bash: SHELL_BODIED.bash,
  process: SHELL_BODIED.process,
};
