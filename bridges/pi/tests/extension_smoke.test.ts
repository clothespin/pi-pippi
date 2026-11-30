/**
 * Loads the extension exactly as pi loads it and drives every event handler it
 * registers, against a null transport so no device and no worker process are
 * involved.
 *
 * This exists because of a run of bugs that no other test in this directory could
 * have caught: an identifier used at runtime and never defined, or imported by a
 * name that isn't the one exported. Type stripping at import time resolves nothing,
 * so the miss surfaces in the user's editor as "UsageService is not defined" -- and
 * the worse variant surfaces minutes later from a timer, as an uncaught exception
 * that takes pi down. Neither is visible to tests of the pure functions the modules
 * export, which is what the rest of this directory is.
 *
 * What it covers: the module loads, `activate` runs, and every registered handler
 * body executes far enough to touch the names it closes over. What it does not: the
 * device round-trip (bridge.test.ts), the approval policy (approvals.test.ts), and
 * anything behind `ctx.hasUI`, which is stubbed off so this needs no UI surface.
 *
 * Run: node --test bridges/pi/tests/
 */

import assert from "node:assert/strict";
import test from "node:test";

type Handler = (event: never, ctx: never) => unknown;

function stubPi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, unknown>();
  let busSubs = 0;
  return {
    handlers,
    commands,
    get started() {
      return busSubs > 0;
    },
    on(name: string, handler: Handler) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name)!.push(handler);
    },
    registerCommand(name: string, definition: unknown) {
      commands.set(name, definition);
    },
    // Nothing on the bus is answered in here; usage comes from the specified
    // report, which is checked before the bus is touched at all. Subscribing is the
    // visible sign that the usage service started.
    events: {
      emit: () => undefined,
      on: () => {
        busSubs++;
        return () => {};
      },
    },
  };
}

const ctx = () => ({
  hasUI: false,
  cwd: process.cwd(),
  model: { provider: "test", id: "test-model" },
  sessionManager: { getSessionId: () => "smoke-session" },
  getContextUsage: () => ({ percent: 42, window: 200_000 }),
});

/**
 * Payloads shaped like the real ones where the handler reads a field, and empty
 * otherwise: a handler that survives an absent field is a handler that guards it,
 * which is worth knowing on its own.
 */
const events: Record<string, unknown> = {
  input: { text: "hello" },
  session_start: { reason: "startup" },
  session_shutdown: { reason: "quit" },
  model_select: { model: { provider: "test", id: "another-model" } },
  agent_start: {},
  agent_settled: { aborted: false },
  tool_execution_start: { toolCallId: "t1", toolName: "read", args: {} },
  tool_execution_end: { toolCallId: "t1", toolName: "read", isError: false },
  ui_prompt_start: { kind: "input", title: "Question" },
  ui_prompt_end: {},
  message_start: { message: { role: "user" } },
  message_update: { message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
  message_end: { message: { role: "assistant", usage: { input: 10, output: 3 } } },
  turn_end: { message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
  // A tool that no policy gates, so this exercises the handler rather than an
  // approval round-trip that has no device to answer it.
  tool_call: { toolName: "read", input: { path: "README.md" } },
};

test("the extension loads and every handler runs", async () => {
  process.env.PI_BUDDY_TRANSPORT = "null";
  // Approvals off: a gated tool would try to ask a device that is not there, and
  // the policy itself is covered by approvals.test.ts.
  process.env.PI_BUDDY_APPROVALS = "off";
  // A specified report, so the poll runs through the same code a provider's answer
  // would take -- including the warning that says the numbers are not from a
  // provider, which is the line that crashed a session from inside a timer.
  process.env.PI_BUDDY_USAGE_SPEC = "5h=50,7d=25";
  delete process.env.PI_BUDDY_DISABLE;

  const pi = stubPi();
  const mod = await import("../index.ts");
  mod.default(pi as never);

  assert.ok(pi.handlers.size > 0, "the extension registered no event handlers");
  assert.ok(pi.commands.size > 0, "the extension registered no commands");

  // A throw inside a timer is not a rejected promise we can await: the service calls
  // `void this.poll()`, so a missing name becomes an unhandled rejection, and whether
  // that kills the process depends on a node flag. Caught both ways here so the
  // failure names the missing identifier instead of ending the run silently.
  const escaped: string[] = [];
  const onEscape = (error: unknown) =>
    escaped.push((error as Error)?.stack ?? String(error));
  process.on("uncaughtException", onEscape);
  process.on("unhandledRejection", onEscape);
  try {
    for (const [name, event] of Object.entries(events)) {
      const registered = pi.handlers.get(name);
      assert.ok(registered, `pi never registered a handler for "${name}"`);
      for (const handler of registered) {
        await handler(event as never, ctx() as never);
      }
    }
    // Long enough for the usage service's first poll, which is scheduled immediately
    // by session_start and is where the crash above lived.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    process.off("uncaughtException", onEscape);
    process.off("unhandledRejection", onEscape);
  }

  assert.deepEqual(escaped, [], "an event handler threw outside the promise chain");
  // The service subscribes to the usage channel when it starts, so this is the
  // evidence that the polling code was reached at all -- without it, the assertion
  // above would pass merely because nothing ran.
  assert.ok(pi.started, "session_start never started the usage service");
});
