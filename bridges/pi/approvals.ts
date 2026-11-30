/**
 * Approval policy: which pi tool calls are worth interrupting a human for.
 *
 * Three modes (config.approvals):
 *   off       - never block; the pet only reflects state
 *   dangerous - block calls matching the patterns below (default)
 *   all       - block every tool call the bridge knows about
 *
 * "dangerous" is deliberately a deny-list rather than a sandbox: pi still owns
 * its own safety story. This exists so the device buttons mean something, and
 * so a walk-away session has a choke point.
 */

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type ApprovalPolicy = "off" | "dangerous" | "all";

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
export const DANGEROUS_BASH: Array<{ pattern: RegExp; risk: string }> = [
  { pattern: /\brm\s+(-[a-z]*[rf][a-z]*\b|--recursive\b)/i, risk: "recursive delete" },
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
 * calls /work/m5stack-buddy-evil/x a descendant of /work/m5stack-desktop-buddy,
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

/** The file a call targets, however that tool happens to spell the field. */
function targetOf(input: Record<string, unknown>): string | undefined {
  return asString(input.path) ?? asString(input.file) ?? asString(input.filePath) ?? asString(input.filename);
}

/** Tools worth considering at all; the rest run freely. */
const GATEABLE = new Set(["bash", "write", "edit", "edit_file", "apply_patch", "str_replace_editor"]);

const TOOL_LABELS: Record<string, string> = {
  bash: "Bash",
  write: "Write",
  edit: "Edit",
  edit_file: "Edit",
  apply_patch: "Patch",
  str_replace_editor: "Edit",
};

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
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
  if (policy === "off" || !GATEABLE.has(toolName)) return { gate: false, tool, hint };

  if (policy === "all") return { gate: true, tool, hint, risk: "approvals=all" };

  if (toolName === "bash") {
    const command = asString(input.command) ?? asString(input.cmd) ?? "";
    for (const { pattern, risk } of DANGEROUS_BASH) {
      if (pattern.test(command)) return { gate: true, tool, hint, risk };
    }
    return { gate: false, tool, hint };
  }

  // write / edit: gate sensitive files, and anything escaping the workspace.
  const target = targetOf(input) ?? "";
  for (const pattern of SENSITIVE_PATHS) {
    if (pattern.test(target)) return { gate: true, tool, hint, risk: "sensitive path" };
  }
  // ctx.cwd is whatever the session was started in and may be relative, so
  // normalize it before treating it as a boundary; a relative root makes
  // relative() answer against process.cwd() instead.
  const root = resolve(options.cwd ?? process.cwd());
  // "~" is left unexpanded on purpose: expanding it means trusting the host
  // environment, and $HOME is outside both the workspace and the scratch roots,
  // so the answer is "gate" either way.
  const abs = HOME_REF.test(target) ? null : resolve(root, target);
  if (abs === null || !(inside(root, abs) || SCRATCH_DIRS.some((d) => inside(d, abs)))) {
    return { gate: true, tool, hint, risk: "outside workspace" };
  }
  return { gate: false, tool, hint };
}

export function parsePolicy(value: string | undefined): ApprovalPolicy | undefined {
  const normalised = value?.trim().toLowerCase();
  if (normalised === "off" || normalised === "none") return "off";
  if (normalised === "dangerous" || normalised === "risky") return "dangerous";
  if (normalised === "all" || normalised === "every") return "all";
  return undefined;
}
