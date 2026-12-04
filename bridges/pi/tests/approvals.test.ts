/**
 * Approval gate tests. The embedded policy is two lists, so the assertions are
 * about which string a rule is tested against and which list wins: a deny that
 * misses is a call that runs ungated, and an allow that outranks a deny nobody
 * wrote is the failure mode to avoid.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";

import {
  classifyToolCall,
  DEFAULT_POLICY,
  isLegacyPolicy,
  matchStringOf,
  parsePolicy,
  previewInput,
  readRegexConfig,
  regexGate,
  REGEX_ALLOW_DEFAULTS,
  REGEX_DENY_DEFAULTS,
} from "../approvals.ts";

const CWD = join(sep, "work", "pi-pippi");

/** The env both lists read from, restored after each test. */
const withRegex = (
  { deny, allow }: { deny?: string; allow?: string },
  run: () => void,
): void => {
  const savedDeny = process.env.PI_PIPPI_REGEX_DENY;
  const savedAllow = process.env.PI_PIPPI_REGEX_ALLOW;
  try {
    if (deny === undefined) delete process.env.PI_PIPPI_REGEX_DENY;
    else process.env.PI_PIPPI_REGEX_DENY = deny;
    if (allow === undefined) delete process.env.PI_PIPPI_REGEX_ALLOW;
    else process.env.PI_PIPPI_REGEX_ALLOW = allow;
    run();
  } finally {
    for (const [key, value] of [
      ["PI_PIPPI_REGEX_DENY", savedDeny],
      ["PI_PIPPI_REGEX_ALLOW", savedAllow],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const call = (policy: "off" | "tirith" | "regex", toolName: string, input: Record<string, unknown>) =>
  classifyToolCall(policy, toolName, input, { cwd: CWD });

// ------------------------------------------------------------------ the modes

test("off means off, and tirith leaves the call to the engine", () => {
  for (const policy of ["off", "tirith"] as const) {
    assert.equal(call(policy, "bash", { command: "sudo rm -rf /" }).gate, false, `${policy} gates nothing itself`);
    assert.equal(call(policy, "write", { path: "~/.ssh/id_rsa", content: "x" }).gate, false);
    assert.equal(call(policy, "process", { command: "reboot" }).gate, false);
  }
  assert.equal(DEFAULT_POLICY, "tirith", "the engine decides unless told otherwise");
});

test("regex with the shipped stub lists gates nothing", () => {
  assert.deepEqual([...REGEX_DENY_DEFAULTS], []);
  assert.deepEqual([...REGEX_ALLOW_DEFAULTS], []);
  withRegex({}, () => {
    assert.equal(call("regex", "bash", { command: "sudo rm -rf /" }).gate, false);
    assert.equal(call("regex", "write", { path: "/etc/shadow", content: "x" }).gate, false);
  });
});

// ---------------------------------------------------------------- the lists

test("a deny match gates and names the list", () => {
  withRegex({ deny: "^sudo\\b" }, () => {
    const d = call("regex", "bash", { command: "sudo -n true" });
    assert.equal(d.gate, true);
    assert.match(d.risk ?? "", /deny-list/);
    assert.equal(d.tool, "Bash");
    assert.equal(call("regex", "bash", { command: "id" }).gate, false, "no match, no prompt");
  });
});

test("allow only ever un-gates: deny wins when both match", () => {
  withRegex({ deny: "^rm\\b", allow: "rm -rf /tmp/" }, () => {
    assert.equal(call("regex", "bash", { command: "rm -rf /var/lib" }).gate, true);
    assert.equal(call("regex", "bash", { command: "rm -rf /tmp/scratch" }).gate, false);
    // An allow that matches alone exempts nothing: there was no gate to lift.
    assert.equal(call("regex", "bash", { command: "echo rm" }).gate, false);
  });
});

test("lists are read one pattern per line, trimmed, blanks dropped", () => {
  const config = readRegexConfig({ PI_PIPPI_REGEX_DENY: "  ^mkfs  \n\n\t\nsudo\n" });
  assert.equal(config.deny.length, 2);
  assert.equal(config.deny[0].test("mkfs.ext4 /dev/sda"), true);
  assert.equal(config.deny[1].test("id && sudo ls"), true, "unanchored patterns match anywhere");
  assert.equal(config.deny[1].test("SUDO ls"), true, "case-insensitive: the shell is not");
  assert.deepEqual(config.invalid, []);
});

test("an invalid pattern is reported and skipped, never thrown", () => {
  const config = readRegexConfig({ PI_PIPPI_REGEX_DENY: "([unclosed\n^ok$" });
  assert.deepEqual(config.invalid, ["([unclosed"]);
  assert.equal(config.deny.length, 1, "the rest of the list still applies");
  assert.equal(config.deny[0].test("ok"), true);
  // And a call against it cannot throw inside the gate.
  assert.equal(classifyToolCall("regex", "bash", { command: "ok" }, { config }).gate, true);
});

test("an empty or unset list is the stub, not a match-everything regex", () => {
  assert.equal(readRegexConfig({}).deny.length, 0);
  assert.equal(readRegexConfig({ PI_PIPPI_REGEX_DENY: "   \n  " }).deny.length, 0);
  assert.equal(readRegexConfig({ PI_PIPPI_REGEX_DENY: "" }).allow.length, 0);
});

test("regexGate is the whole rule: deny, then allow", () => {
  const config = readRegexConfig({ PI_PIPPI_REGEX_DENY: "delete", PI_PIPPI_REGEX_ALLOW: "--dry-run" });
  assert.equal(regexGate("delete the table", config), "matched the approvals=regex deny-list");
  assert.equal(regexGate("delete --dry-run", config), undefined);
  assert.equal(regexGate("nothing", config), undefined);
});

// ------------------------------------------------------- what a rule is matched on

test("the shell tools contribute their command", () => {
  assert.equal(matchStringOf("bash", { command: "sudo ls" }), "sudo ls");
  assert.equal(matchStringOf("bash", { cmd: "sudo ls" }), "sudo ls");
  assert.equal(matchStringOf("bash", { command: "a", cmd: "b" }), "a\nb");
  assert.equal(matchStringOf("process", { command: "pio run", action: "start" }), "pio run");
  // An empty or whitespace command is not a call anybody is asking about.
  assert.equal(matchStringOf("bash", { command: "   " }), "");
});

test("the file tools contribute their paths, including a patch body's", () => {
  for (const key of ["path", "file", "filePath", "filename"]) {
    assert.equal(matchStringOf("write", { [key]: "/etc/hosts", content: "x" }), "/etc/hosts", key);
  }
  assert.equal(
    matchStringOf("apply_patch", {
      patch: "*** Update File: src/main.cpp\n*** Add File: docs/README.md\n",
    }),
    "src/main.cpp\ndocs/README.md",
  );
  // A .diff file being written is not a patch being applied: its contents are
  // prose to this rule, and the named target is the call.
  assert.equal(matchStringOf("write", { path: "out/change.diff", content: "*** Update File: x" }), "out/change.diff");
});

test("codemode contributes its source, and the nested call contributes its own", () => {
  assert.equal(matchStringOf("codemode", { code: "await tools.bash({ command: 'reboot' });" }), "await tools.bash({ command: 'reboot' });");
  // The nested call arrives as `bash` with the real command; that is what the
  // engine and the lists see, under either policy.
  assert.equal(matchStringOf("bash", { command: "reboot" }), "reboot");
});

test("a tool with no payload of any kind matches nothing", () => {
  assert.equal(matchStringOf("read", { path: "/etc/passwd" }), "");
  assert.equal(matchStringOf("bash", {}), "");
  assert.equal(matchStringOf("web_search", { query: "delete database" }), "");
  // ...and tools outside GATEABLE are never gated, however they are spelled.
  assert.equal(call("regex", "read", { path: "/etc/shadow" }).gate, false);
  assert.equal(call("regex", "grep", { pattern: "sudo" }).gate, false);
});

test("a deny pattern cannot match a field name it never saw", () => {
  // The match string is the payload, not the JSON envelope: a key name is not
  // part of what the call does.
  withRegex({ deny: "command" }, () => {
    assert.equal(call("regex", "write", { path: "/tmp/x", content: "hi" }).gate, false);
    assert.equal(call("regex", "bash", { command: "ls" }).gate, false, "the field is named, its value is not");
  });
});

// ------------------------------------------------------------------- previews

test("a device prompt says what the call was", () => {
  const risky = "await tools.process({ action: 'start', command: 'rm -rf /etc/thing' });";
  const line = previewInput("codemode", { code: `// explain the plan\nimport x from "y";\n${risky}` });
  assert.equal(line, risky, "the preview leads with the first line that does something");
  assert.equal(previewInput("process", { command: "pio run -e m5stack-core2" }), "pio run -e m5stack-core2");
  assert.equal(previewInput("write", { path: "src/a.ts", content: "x".repeat(200) }), `src/a.ts — ${"x".repeat(60)}`);
  assert.equal(previewInput("apply_patch", { patch: "*** Add File: a\n*** Add File: b\n*** Add File: c\n" }), "a, b +1 more");
  assert.equal(previewInput("bash", {}), "bash");
});

test("the preview is the same string the gate decided on", () => {
  withRegex({ deny: "^pio\\b" }, () => {
    const d = call("regex", "process", { command: "pio run" });
    assert.equal(d.gate, true);
    assert.equal(d.hint, "pio run");
  });
});

// ---------------------------------------------------------------- parsePolicy

test("parsePolicy knows the three modes and maps the legacy spellings", () => {
  assert.equal(parsePolicy("off"), "off");
  assert.equal(parsePolicy("NONE"), "off");
  assert.equal(parsePolicy(" tirith "), "tirith");
  assert.equal(parsePolicy("Regex"), "regex");
  assert.equal(parsePolicy("list"), "regex");
  assert.equal(parsePolicy(undefined), undefined);
  assert.equal(parsePolicy("  "), undefined);
  assert.equal(parsePolicy("tirish"), undefined);
  // Saved state and shell profiles written before the list shrank.
  assert.equal(parsePolicy("dangerous"), DEFAULT_POLICY);
  assert.equal(parsePolicy("risky"), DEFAULT_POLICY);
  assert.equal(parsePolicy("all"), DEFAULT_POLICY);
  assert.equal(parsePolicy("every"), DEFAULT_POLICY);
  assert.equal(isLegacyPolicy("dangerous"), true);
  assert.equal(isLegacyPolicy("all"), true);
  assert.equal(isLegacyPolicy("tirith"), false);
  assert.equal(isLegacyPolicy(undefined), false);
  assert.equal(isLegacyPolicy(42), false);
});
