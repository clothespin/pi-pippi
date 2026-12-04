# Changelog

## Unreleased

- **General questions.** The approval plumbing is now one instance of a question
  framework: `confirm` (yes/no — approvals), `select` (a choice among
  alternatives), and `number` (a bounded value), asked through the same claim,
  queue, device/terminal race, and timeout (`bridge.requestQuestion`, terminal
  dialogs via `buildLocalPrompt`). The wire carries a `kind` only when it is
  not a confirm, so v1 bridges and firmware are untouched; the device draws
  `select`/`number` from firmware 0.2.0 (REFERENCE.md "Question kinds") and the
  bridge asks those kinds in the terminal until then. Answers are validated
  against the open question; one that does not fit is ignored and logged.
- **Approval policies: `off` · `tirith` · `regex`.** `dangerous` and `all` are
  removed. A fixed pattern list proved too blunt to run a session on — it
  prompted several times a minute on ordinary work — and `all` gates calls the
  engine has already cleared. The default is now `tirith`: the engine decides
  what deserves a human, with nothing behind it. `regex` is the embedded
  dependency-free floor — `PI_PIPPI_REGEX_DENY` and `PI_PIPPI_REGEX_ALLOW`, one
  regex per line, matched against the call string (the command for
  `bash`/`process`, the paths for `write`/`edit`/`apply_patch`, the source for
  `codemode`); deny gates, allow only ever un-gates, the shipped defaults are
  empty, and a pattern that does not compile is reported and skipped. A saved
  `approvals` or `PI_PIPPI_APPROVALS` still saying `dangerous`/`all` is read as
  `tirith` and reported once.
- **Tirith approval front end.** The `tirith` policy hands `bash`/`process`
  calls to `tirith check --defer`: what the engine wants a human for lands in
  tirith's pending registry and is raised as a question on the pet **and** in
  pi's terminal dialog at once, on one clock — first answer wins, and the
  device's A/B answer is recorded back with `tirith pending resolve`. A
  rejection the engine refuses to defer becomes an **override** question: the
  human's yes is the Pi shape of rerunning with the bypass env. Warnings stay
  advisory, and the calls a command engine cannot judge — the file tools, and a
  `codemode` script itself (its nested `tools.bash` calls arrive as their own
  `tool_call`, each checked on its own) — pass. A missing, broken, timed-out, or
  oversize-engine-limited call is no longer judged by a list: it is asked as
  "the engine could not check this — run anyway?", which an unanswered question
  turns into a block. `/pippi status` says which mode and engine are in charge
  (`tirith (engine: …)`, `tirith (no engine — every call asks)`,
  `regex (deny N, allow M)`). `PI_PIPPI_TIRITH_BIN` /
  `PI_PIPPI_TIRITH_TIMEOUT` tune it. `tirith-guard` in the same session is no
  longer a conflict: see the guard-yield contract below.
- **Multi-line commands find their pending entry.** `command_redacted` is the
  command with secrets rewritten in place (`$(…)` → `[REDACTED:…]`, `~/x` →
  `[REDACTED:path]`) cut at exactly 120 characters, newlines included — so the
  exact `record.command_redacted === command` comparison missed every deferred
  call longer than the cap, which is most of what an agent writes, and the
  human's answer was never recorded: the entry just stayed "pending". An entry
  is now associated when the stored string is a prefix of the command, or — when
  a secret was redacted before the cut, so length no longer lines up — when the
  untouched text before its first `[REDACTED` marker is a prefix of it
  (`redactedPrefixOf`). The head must clear 16 characters of real command:
  a match in the permissive direction resolves somebody else's decision, while a
  missed one only leaves an entry open. Exact equality still wins at any length,
  and newest-first is unchanged. Verified against the engine: a 218-character
  multi-line `sudo` call now yields a `pendingId` and `tirith pending resolve`
  closes it.
- **Guard-yield contract.** While a session holds the pippi link with approvals
  on, the bridge exports `PI_PIPPI_GUARD_DISARM=1`, and clears it on link-loss,
  displacement, `/pippi off`, `/pippi approvals off`, and shutdown — so the
  stock `tirith-guard` (a veto-only floor with no knob for its rejection paths:
  exit 1/3/4 and `requires_approval` are unconditional vetoes) is in force
  exactly when the pet is not. A gated call that reaches no approval surface at
  all while the export is set now **fails closed** instead of passing with a
  warning. `scripts/make-guard-pippi-aware.mjs` is the opt-in patch that makes
  the installed guard honor the export, so a claimed session's pet answer is the
  decision rather than a veto the guard re-imposes; it is marker-checked,
  idempotent, syntax-checked before writing, keeps a one-time `.stock.bak`, and
  is re-appliable after `tirith setup pi-cli` refreshes the guard.
- **Hardened tirith policy** at `.tirith/policy.yaml`: the `ai-agent-heavy`
  template plus the approval families the removed deny-list used to gate
  (privilege tools, force push, working-tree discard, broad chmod, `.env`
  destruction, raw-device writes, destructive SQL, infra/cloud destroys,
  cron/launchd removal), wired into `approval_rules`. With no pattern list
  behind the engine this file is the gate, so it matters more than it did.
  Tirith merges the
  user-global `~/.config/tirith/policy.yaml` with the project's
  `.tirith/policy.yaml` (and reports the global path in `policy_path_used`),
  so copy the project file into each project that runs an agent — and harden
  the global one too, or projects without a `.tirith/` run on it alone.

## 0.1.0 - 2026-12-02

First public release of the pi bridge for the pippi desk pet.

- `/pippi scan` / `/pippi connect` pair a pet over Bluetooth (Nordic UART).
- Session activity — idle, busy, attention, completed — streams to the device.
- Risky tool calls raise an approval on the pet; A answers yes, B no, and
  the first answer across windows wins.
- `/pippi approvals off|dangerous|all`, `/pippi name`, `/pippi tag`,
  `/pippi push` (character packs), `/pippi status`.
- Custom character packs flash over BLE or USB (`flash_character.py`).
