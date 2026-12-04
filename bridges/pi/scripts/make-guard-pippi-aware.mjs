#!/usr/bin/env node
/**
 * make-guard-pippi-aware — opt-in patch for the installed tirith-guard.
 *
 * The stock guard (what `tirith setup pi-cli` writes) is a veto-only floor:
 * every rejection (exit 1), deferral (exit 4), acknowledgement gate (exit 3),
 * and `requires_approval` verdict is an unconditional { block: true }, and
 * none of its environment knobs touch those paths (TIRITH_HOOK_WARN_ACTION is
 * warnings only, TIRITH_HOOK_UNRESOLVED_ACTION is uninspectable vectors only,
 * TIRITH_FAIL_OPEN is checker errors only). With the stock guard loaded,
 * neither the pet's approve button nor a terminal answer can lift a tirith
 * rejection — the veto is not a question.
 *
 * The pippi bridge exports PI_PIPPI_GUARD_DISARM=1 while a session holds the
 * pet link with approvals on (set on link-up, cleared on link-loss,
 * displacement, `/pippi off`, `/pippi approvals off`, and shutdown — see
 * bridges/pi/bridge.ts). This patch adds the one early return that honors it:
 * while the variable is set, the guard stands down and the bridge owns
 * ask-or-block, including failing closed when no approval surface can be
 * reached. Whenever the session is not the human's surface, the variable is
 * not set and the guard is the floor again.
 *
 * The patch is marker-checked, idempotent, keeps a one-time .stock.bak, and
 * syntax-checks the result before writing. `tirith setup pi-cli` overwrites
 * the guard — re-run this script after refreshing it. `--revert` restores.
 *
 * Usage:
 *   node bridges/pi/scripts/make-guard-pippi-aware.mjs [guardPath] [--revert]
 *
 * Default guardPath: ~/.pi/agent/extensions/tirith-guard.ts (user scope).
 * A project-scope install (<repo>/.pi/extensions/tirith-guard.ts) is patched
 * by passing its path.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const MARKER = "[pippi] claim-aware yield";
const HOOK = 'pi.on("tool_call"';
// The header docstring mentions pi.on("tool_call" too; only the registration
// statement counts, so the match is anchored, not a substring search.
const HOOK_RE = /^\s*pi\.on\("tool_call"/;
const BIN_LINE = 'const TIRITH_BIN = "/usr/bin/tirith";';

const args = process.argv.slice(2);
const revert = args.includes("--revert");
const pathArg = args.find((a) => !a.startsWith("--"));
const guardPath = pathArg ?? join(homedir(), ".pi", "agent", "extensions", "tirith-guard.ts");

function fail(message) {
  console.error(`make-guard-pippi-aware: ${message}`);
  process.exit(1);
}

if (!existsSync(guardPath)) {
  fail(`no guard at ${guardPath} — run \`tirith setup pi-cli\` first (or pass the path)`);
}
const original = readFileSync(guardPath, "utf-8");

if (revert) {
  const backup = `${guardPath}.stock.bak`;
  if (!existsSync(backup)) fail(`nothing to revert: ${backup} does not exist`);
  writeFileSync(guardPath, readFileSync(backup, "utf-8"));
  console.log(`reverted ${guardPath} to the stock guard`);
  process.exit(0);
}

if (original.includes(MARKER)) {
  console.log(`${guardPath} is already patched`);
  process.exit(0);
}
const lines = original.split("\n");
const hookLines = lines.filter((l) => HOOK_RE.test(l));
if (hookLines.length !== 1) {
  fail(`expected exactly one ${HOOK} handler, found ${hookLines.length} — the guard drifted; update this script`);
}
if (!original.includes(BIN_LINE)) {
  fail("this does not look like the stock tirith-guard (no TIRITH_BIN line) — refusing to patch");
}

const indent = hookLines[0].match(/^\s*/)[0] + "  ";
const insert = [
  `// ${MARKER} — bridges/pi/scripts/make-guard-pippi-aware.mjs; re-apply after`,
  "// `tirith setup pi-cli` refreshes the guard. The pippi bridge exports",
  "// PI_PIPPI_GUARD_DISARM=1 while this session holds the pet link with approvals",
  "// on; while it is set, the bridge owns ask-or-block (pet, terminal, fail-closed)",
  "// and this guard — with no confirmation surface of its own — stands down. Not",
  "// set: the guard is the floor, exactly as stock.",
  'if (process.env.PI_PIPPI_GUARD_DISARM === "1") {',
  "  if (!globalThis.pippiGuardYieldNoted) {",
  "    globalThis.pippiGuardYieldNoted = true;",
  '    process.stderr.write("tirith-guard: yielding to the pippi bridge (PI_PIPPI_GUARD_DISARM=1); the bridge owns approvals for this session\\n");',
  "  }",
  "  return undefined;",
  "}",
  "",
].map((l) => (l === "" ? "" : indent + l));

const idx = lines.findIndex((l) => HOOK_RE.test(l));
lines.splice(idx + 1, 0, ...insert);
const patched = lines.join("\n");

// Syntax-check before touching the install: the guard deliberately stays valid
// JavaScript even under a .ts name, so a .mjs copy under `node --check` is the
// honest gate.
const dir = mkdtempSync(join(tmpdir(), "guard-patch-"));
const checkFile = join(dir, "guard-check.mjs");
writeFileSync(checkFile, patched);
try {
  execFileSync(process.execPath, ["--check", checkFile], { stdio: "pipe" });
} catch (error) {
  fail(`patched guard failed node --check — not writing:\n${String(error.stderr ?? error)}`);
}

const backup = `${guardPath}.stock.bak`;
if (!existsSync(backup)) copyFileSync(guardPath, backup);
writeFileSync(guardPath, patched);
console.log(`patched ${guardPath}`);
console.log(`  stock copy kept at ${backup}`);
console.log("  the bridge exports PI_PIPPI_GUARD_DISARM=1 while it holds the pippi;");
console.log("  re-run this script after `tirith setup pi-cli` refreshes the guard.");