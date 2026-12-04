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
- **Tirith approval front end.** When a `tirith` engine is installed, the
  default (`dangerous`) policy and the new `tirith` mode hand `bash`/`process`
  calls to `tirith check --defer`: what the engine wants a human for lands in
  tirith's pending registry and is raised as a question on the pet **and** in
  pi's terminal dialog at once, on one clock — first answer wins, and the
  device's A/B answer is recorded back with `tirith pending resolve`. A
  rejection the engine refuses to defer becomes an **override** question: the
  human's yes is the Pi shape of rerunning with the bypass env. Warnings stay
  advisory; a missing, broken, or timed-out engine falls back to the built-in
  deny-list, which still judges the file tools and codemode. `/pippi status`
  says which engine is in charge. `PI_PIPPI_TIRITH_BIN` /
  `PI_PIPPI_TIRITH_TIMEOUT` tune it. `tirith-guard` in the same session is no
  longer a conflict: see the guard-yield contract below.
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
  template plus the approval families the built-in deny-list used to gate
  (privilege tools, force push, working-tree discard, broad chmod, `.env`
  destruction, raw-device writes, destructive SQL, infra/cloud destroys,
  cron/launchd removal), wired into `approval_rules`. Tirith merges the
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
