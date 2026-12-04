/**
 * pi <-> Pippi desk-pet bridge.
 *
 * Watches a pi session and pushes the agent-neutral JSON feed the firmware
 * speaks (REFERENCE.md) over BLE, and turns the device's A/B buttons into
 * approve/deny for risky tool calls.
 *
 * Layout:
 *   index.ts      this file — pi events + /pippi command
 *   bridge.ts     session model, snapshot rendering, prompt gate, folder push
 *   approvals.ts  which tool calls deserve an interrupt
 *   tirith.ts     the approval front end: what an installed tirith engine
 *                 decides, and where the device's answers get recorded
 *   transport.ts  what a link has to be able to do, and the null one
 *   ble.ts        the real link: BlueZ over D-Bus
 *   bluez.ts      the D-Bus wire format, with no libraries under it
 *   simulate.ts   a pippi made of TypeScript, for tests and demos
 *   claims.ts     which pi window may hold the pet
 *   state.ts      persisted device + daily token counter
 *   usage.ts      the pet's provider-quota row, asked over pi's event bus
 *
 * Run:
 *   pi -e ./bridges/pi             # or list the dir in settings.json "extensions"
 *   /pippi scan
 *   /pippi connect AA:BB:CC:DD:EE:FF
 *
 * Env:
 *   PI_PIPPI_DISABLE=1                 load but stay off
 *   PI_PIPPI_TRANSPORT=ble|simulate|null
 *   PI_PIPPI_APPROVALS=off|tirith|regex
 *   PI_PIPPI_APPROVAL_TIMEOUT=<sec>    0 waits forever (default 60)
 *   PI_PIPPI_REGEX_DENY=<regex>\n…     `regex`: one pattern per line, gated when
 *                                      the call string matches
 *   PI_PIPPI_REGEX_ALLOW=<regex>\n…    `regex`: an exemption for a deny match
 *                                      (never wider than the deny itself)
 *   PI_PIPPI_TIRITH_BIN=<path>         which tirith `approvals: tirith` asks
 *                                      (default: the first on PATH)
 *   PI_PIPPI_TIRITH_TIMEOUT=<sec>      per-check timeout for the engine
 *                                      (default 10; the call is then asked about
 *                                      unchecked, never waved through)
 *   PI_PIPPI_ON_TIMEOUT=block|allow    default block
 *   PI_PIPPI_RECLAIM=<sec>             how long to chase a pippi that dropped by
 *                                      itself (reset, flash, battery swap) before
 *                                      giving up and waiting for Enter. Default
 *                                      120; 0 never chases. One chase per press of
 *                                      Enter, so two windows cannot fight -- see
 *                                      the reclaim note in README.md.
 *   PI_PIPPI_OWNER=<name>              default: git user.name, else $USER
 *   PI_PIPPI_PROVIDER=<id>             default: the session's model provider;
 *                                      the badge on the right of the pet. Set it
 *                                      when the provider pi is told about is a
 *                                      proxy -- llama-swap serving Qwen should
 *                                      wear Qwen's mark, and only the person who
 *                                      configured the box can say so.
 *   PI_PIPPI_TAG=<label>               default: the working directory's name;
 *                                      shown on the device beside an approval
 *   PI_PIPPI_DEVICE=<address>          override the saved device
 *   PI_PIPPI_TURN_EVENTS=1             send {"evt":"turn"} (firmware ignores today)
 *   PI_PIPPI_WIRE_LOG=<path>           append every tx/rx line for debugging
 *   PI_PIPPI_CLAIM_DIR=<dir>           default /tmp/pi-pippi-claims
 *   PI_PIPPI_STATE_DIR=<dir>           default $XDG_CACHE_HOME/pi-pippi
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { isLegacyPolicy, parsePolicy, previewInput, readRegexConfig } from "./approvals.ts";
import { BluezTransport } from "./ble.ts";
import { askWithDeadline, buildLocalPrompt, PippiBridge, type ApprovalOutcome, type PromptUi } from "./bridge.ts";
import { ClaimBoard } from "./claims.ts";
import { MAX_PROMPT_TAG_BYTES, sanitizeTag, truncateBytes } from "./protocol.ts";
import { FileStateStore, guessOwner, guessSessionTag } from "./state.ts";
import { SimTransport } from "./simulate.ts";
import { NullTransport, type BridgeTransport } from "./transport.ts";
import { findTirith, resolveGateDecision, resolvePending } from "./tirith.ts";
import { UsageService, usageReportSpec } from "./usage.ts";

// The stand-in is announced once per distinct spec, not once per poll: the polls
// are on a timer and the log is read by a person.
let warnedSpec: string | undefined;
let warnedBad: string | undefined;

const STATUS_KEY = "pippi";

interface ContentBlockLike {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

function envFlag(value: string | undefined): boolean {
  return ["1", "true", "on", "yes"].includes((value ?? "").trim().toLowerCase());
}

function envInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * The link to the pet: BlueZ in this process, a scripted stand-in, or nothing.
 *
 * The claim board is made here rather than inside the transport because the bridge
 * keeps one too and the two must agree: a stamp written on Enter and a stamp read
 * before a reconnect are the same fact, and handing one object to both is what
 * stops a session from competing with itself.
 */
function makeTransport(board: ClaimBoard): BridgeTransport {
  const mode = (process.env.PI_PIPPI_TRANSPORT ?? "ble").trim().toLowerCase();
  if (mode === "null" || mode === "none" || mode === "off") return new NullTransport();
  if (mode === "simulate" || mode === "sim") return new SimTransport();
  return new BluezTransport({ board });
}

/** Map pi assistant content onto the Anthropic-style blocks REFERENCE.md expects. */
export function toAnthropicBlocks(content: ContentBlockLike[]): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const block of content) {
    if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
    else if (block.type === "toolCall") {
      blocks.push({ type: "tool_use", id: block.id, name: block.name, input: block.arguments ?? {} });
    }
  }
  return blocks;
}

export default function activate(pi: ExtensionAPI): void {
  const store = new FileStateStore();
  // One board for the process: the bridge stamps it, the transport reads it, and
  // they have to be looking at the same directory to mean the same thing.
  const claimBoard = new ClaimBoard();
  let lastCtx: ExtensionContext | undefined;
  let lastError = "";

  // The one place a message reaches the human: recorded for /pippi's status, and
  // raised in the window when it matters. Everything below logs through this, and
  // nothing outside `activate` may, since both halves need the closing state.
  const bridgeLog = (level: string, message: string): void => {
    if (level === "error") lastError = message;
    if (lastCtx?.hasUI && level === "error") lastCtx.ui.notify(`pippi: ${message}`, "warning");
  };

  const bridge = new PippiBridge(makeTransport(claimBoard), store, {
    onLog: bridgeLog,
    onStatus: () => renderStatus(lastCtx),
    // The pet's "ctx" gauge: how full this session's context window is. pi
    // reports a null percent before the first response and again right after a
    // compaction; the bridge omits the field there and the device shows "n/a".
    contextUsage: () => lastCtx?.getContextUsage?.()?.percent ?? null,
    // The pet's "usage" row: what this account has left, from whichever extension
    // answers the usage protocol on pi's event bus. Undefined means no such service
    // in this session, and the device draws no row at all.
    usage: () => usage.current,
  });

  /**
   * Provider allowance and balance for the pet's usage row. The data belongs to
   * another extension: this speaks the `usage:query:v1` protocol over pi's event bus
   * and imports nothing from whoever answers, so a session without a usage service
   * behaves exactly as it did before the row existed — which is to say, the row is
   * not drawn.
   *
   * Created with the extension; it does no work until a session starts it, asks
   * nothing while no pippi is connected, and stops asking when the provider says it
   * has nothing for the model in use.
   */
  const usage = new UsageService(pi.events, {    // Five minutes. Every poll is a refresh — a cache-only read is documented to
    // miss for every provider today — so this cadence is the rate at which we ask a
    // provider about someone's account, and it is set to match the freshness the
    // usage extension itself keeps on screen. Quota windows are measured in hours.
    intervalMs: envInt(process.env.PI_PIPPI_USAGE_INTERVAL, 300) * 1000,
    context: () => lastCtx,
    // A request against the user's quota, on a timer, for a pet that is switched off
    // or unpaired is traffic for nobody.
    wanted: () => bridge.connected,
    // Below this percentage of an allowance a bar blinks red on the panel. Unset
    // means the device's own default (5%), so the ordinary configuration sends
    // nothing; 0 means never blink.
    usageLow: () => {
      const raw = process.env.PI_PIPPI_USAGE_LOW;
      if (raw === undefined || raw.trim() === "") return undefined;
      const value = Number(raw);
      return Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : undefined;
    },
    onChange: () => bridge.noteUsage(),
    // A report from the command line instead of a provider. Both situations it
    // exists for are ones the panel cannot otherwise be seen working in: a model
    // served by a local backend has no subscription and no balance to draw down, and
    // the second quota window of an account that has only used one takes a week of
    // real use to produce. It answers its own question, so it exercises the layout
    // and the clamps and nothing of the query itself -- see `usageReportSpec`.
    report: () => {
      const raw = process.env.PI_PIPPI_USAGE_SPEC?.trim();
      if (!raw) return undefined;
      const report = usageReportSpec(raw);
      if (report && warnedSpec !== raw) {
        warnedSpec = raw;
        bridgeLog("info", `usage rows are not from a provider: PI_PIPPI_USAGE_SPEC=${raw}`);
      } else if (!report && warnedBad !== raw) {
        warnedBad = raw;
        bridgeLog("error", `PI_PIPPI_USAGE_SPEC="${raw}" does not parse; the usage row stays off`);
        return undefined;
      }
      return report;
    },
    log: (message) => bridgeLog("info", message),
  });

  const disabled = envFlag(process.env.PI_PIPPI_DISABLE);
  const onTimeoutAllow = (process.env.PI_PIPPI_ON_TIMEOUT ?? "block").trim().toLowerCase() === "allow";
  // The engine's own budget, in the seconds this file uses for its other
  // timeouts. Floored at one second: a hung checker is an override question
  // about an unchecked call, but "forever" would park every tool call.
  const tirithTimeoutMs = Math.max(1000, envInt(process.env.PI_PIPPI_TIRITH_TIMEOUT, 10) * 1000);
  // A shell profile or a launcher written before the policy list shrank says
  // `dangerous` or `all`; the legacy map answers with the mode that replaced
  // them, and the session says so once rather than letting the human guess why
  // the pet asks different questions than it used to.
  if (isLegacyPolicy(process.env.PI_PIPPI_APPROVALS)) {
    bridgeLog("warn", `PI_PIPPI_APPROVALS=${process.env.PI_PIPPI_APPROVALS?.trim()} is gone; running ${parsePolicy(process.env.PI_PIPPI_APPROVALS)} (off|tirith|regex)`);
  }
  // The first problem with the engine is the one worth telling the human about;
  // a wedged checker that repeats itself on every tool call would bury the
  // session. The status line keeps saying which engine is in charge either way.
  let tirithProblem = "";
  const noteTirithProblem = (message: string): void => {
    if (tirithProblem) return;
    tirithProblem = message;
    bridgeLog("error", message);
  };
  // The provider pi reports is a fact about the endpoint; this is a fact about what
  // is on the other end of it. Whitespace-only counts as unset: `PI_PIPPI_PROVIDER=`
  // in a shell profile is somebody meaning "no override", not "draw an empty badge".
  const providerOverride = process.env.PI_PIPPI_PROVIDER?.trim() || undefined;

  // ------------------------------------------------------------------ startup

  // A pippi follows the human. Typed input in this window claims the device from
  // whichever other pi session holds it; see PippiBridge.noteUserInput.
  pi.on("input", async (event) => {
    // "rpc" and "extension" sources are not a human at a keyboard: another
    // process scripting pi, or our own sendUserMessage, must not be able to move
    // the pet out from under the window someone is typing in.
    if (event.source !== "interactive") return undefined;
    bridge.noteUserInput();
    return undefined;
  });

  pi.on("session_start", async (event, ctx) => {
    lastCtx = ctx;
    if (disabled) {
      renderStatus(ctx);
      return;
    }
    try {
      // Before start, so the first snapshot out of the gate already says who is
      // answering: restoring a session does not fire model_select, and this is the
      // only place a resumed window finds out.
      bridge.noteProvider(providerOverride ?? ctx.model?.provider);
      await bridge.start({
        claimBoard,
        owner: guessOwner(),
        device: process.env.PI_PIPPI_DEVICE,
        approvals: parsePolicy(process.env.PI_PIPPI_APPROVALS),
        approvalTimeoutMs: envInt(process.env.PI_PIPPI_APPROVAL_TIMEOUT, 60) * 1000,
        reclaimMs: envInt(process.env.PI_PIPPI_RECLAIM, 120) * 1000,
        turnEvents: envFlag(process.env.PI_PIPPI_TURN_EVENTS),
        tag: guessSessionTag(),
      });
    } catch (error) {
      // A missing BLE stack, or no bus to ask, must never break a pi session.
      lastError = error instanceof Error ? error.message : String(error);
    }
    bridge.noteSession(String((event as { reason?: string }).reason ?? "startup"));
    // The usage row's clock starts here, not at load: the queries are about the
    // session's provider and credential, and neither is meaningful before one exists.
    usage.start();
    renderStatus(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    try {
      ctx.ui.setStatus?.(STATUS_KEY, undefined);
    } catch {
      /* TUI already gone */
    }
    // Before the bridge goes away, so a report in flight is abandoned rather than
    // delivered to a device that is no longer ours to paint.
    await usage.stop();
    await bridge.stop();
  });

  // A provider that said "no report for this model" stays asleep until the model
  // changes, which is the one thing that can make the answer different. The badge
  // rides the same event for the same reason: the model is what it is drawn from.
  pi.on("model_select", async (event) => {
    usage.modelChanged();
    bridge.noteProvider(providerOverride ?? event.model?.provider);
  });

  // --------------------------------------------------------------- live state

  pi.on("agent_start", async (_event, ctx) => {
    lastCtx = ctx;
    bridge.noteAgentStart();
    renderStatus(ctx);
  });

  pi.on("agent_settled", async (event, ctx) => {
    lastCtx = ctx;
    bridge.noteAgentSettled(Boolean((event as { aborted?: boolean }).aborted));
    renderStatus(ctx);
  });

  pi.on("tool_execution_start", async (event, ctx) => {
    lastCtx = ctx;
    const args = (event.args ?? {}) as Record<string, unknown>;
    bridge.noteToolStart(event.toolCallId, event.toolName, previewInput(event.toolName, args));
  });

  pi.on("tool_execution_end", async (event) => {
    bridge.noteToolEnd(event.toolCallId, Boolean(event.isError));
  });

  // pi's own blocking dialogs: report "waiting" without offering the device a
  // decision it cannot deliver (the prompt object implies answerability).
  pi.on("ui_prompt_start", async (event, ctx) => {
    lastCtx = ctx;
    bridge.noteUiPrompt(true, String((event as { kind?: string }).kind ?? ""), (event as { title?: string }).title);
    renderStatus(ctx);
  });

  pi.on("ui_prompt_end", async (_event, ctx) => {
    lastCtx = ctx;
    bridge.noteUiPrompt(false);
    renderStatus(ctx);
  });

  // Throughput: pi reports token counts but no clock, so the bridge times the
  // stream itself. message_start is the earliest mark available for a response
  // and the first content event is the first token; message_end supplies the
  // token counts to divide by. See PippiBridge.noteResponseSpeed.
  pi.on("message_start", async (event) => {
    if (disabled) return;
    if ((event.message as { role?: string } | undefined)?.role === "assistant") bridge.noteResponseStart();
  });

  pi.on("message_update", async (event) => {
    if (disabled) return;
    const kind = (event.assistantMessageEvent as { type?: string } | undefined)?.type;
    if (typeof kind === "string" && /_(start|delta)$/.test(kind)) bridge.noteFirstToken();
  });

  pi.on("message_end", async (event) => {
    // PI_PIPPI_DISABLE means "stay out of the filesystem": without this guard a
    // disabled bridge still rewrites state.json on every assistant message.
    if (disabled) return;
    const message = event.message as unknown as
      | { role?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number }; content?: ContentBlockLike[] }
      | undefined;
    if (message?.role !== "assistant") return;    // Close the timing before the token counters so the speed rows and the
    // token rows reach the device from the same snapshot.
    bridge.noteResponseSpeed(message.usage ?? {});
    const output = message.usage?.output;
    if (typeof output === "number") bridge.noteAssistantUsage(output);
  });

  // REFERENCE.md turn events. Current firmware ignores them, so they are
  // opt-in and always size-capped by protocol.ts.
  pi.on("turn_end", async (event) => {
    if (disabled) return;
    const message = event.message as unknown as { role?: string; content?: ContentBlockLike[] } | undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
    const blocks = toAnthropicBlocks(message.content);
    if (blocks.length > 0) bridge.sendTurn("assistant", blocks);
  });

  // ------------------------------------------------------------- approval gate

  pi.on("tool_call", async (event, ctx) => {
    lastCtx = ctx;
    // Deliberately not gated on `bridge.connected`: an unattached session is the
    // interesting case, not the skip case. Whether the question can be asked at
    // all is decided by requestApproval, which takes the pippi over from whichever
    // session holds it and falls back to this terminal. Skipping here because the
    // pet happens to be showing another window would make "unattached" mean "no
    // approvals" -- which is how a background session used to run `rm -rf` free.
    if (disabled || !bridge.isEnabled || bridge.config.approvals === "off") {
      return undefined;
    }

    const input = (event.input ?? {}) as Record<string, unknown>;
    // Under the default policy this is tirith's approval workflow with pippi
    // as its surface: the engine decides what is worth asking, the gate blocks
    // here while the pet and the terminal ask at once on one clock, and the
    // answer — an override included, for the verdicts tirith refused to defer,
    // and for the calls it could not check at all — is recorded back against
    // the pending decision. `regex` is the embedded two-list floor; `off` is
    // off. See tirith.ts.
    const gated = await resolveGateDecision(bridge.config.approvals, event.toolName, input, {
      cwd: ctx.cwd,
      signal: ctx.signal,
      timeoutMs: tirithTimeoutMs,
      onProblem: noteTirithProblem,
    });
    if (gated.kind === "pass") return undefined;
    const { decision, pendingId } = gated;

    // Record a human answer against the pending registry. Bookkeeping, not
    // permission: tirith's resolve "grants no execution permission", and the
    // allow/block returned below is what governs the call.
    const settle = async (approved: boolean): Promise<void> => {
      if (!pendingId || gated.bin === undefined) return;
      const recorded = await resolvePending(
        gated.bin,
        pendingId,
        approved,
        approved ? "approved on the pippi bridge" : "denied on the pippi bridge",
      );
      if (!recorded.ok) {
        noteTirithProblem(
          `the pippi answer could not be recorded in the tirith pending registry: ${recorded.error}`,
        );
      }
    };

    const preview = truncateBytes(previewInput(event.toolName, input), 200);
    // The question framework's terminal dialog, the same one a tool bridge
    // gets: for an approval it renders the text approvals always had. A
    // non-confirm answer cannot come from a confirm question, but if one ever
    // does the wrapper reads it as the refusal it cannot vouch for.
    const askLocally = ctx.hasUI
      ? buildLocalPrompt(toPromptUi(ctx), {
          kind: "confirm",
          tool: decision.tool,
          hint: preview,
          risk: decision.risk ?? "policy",
        }, true)
      : undefined;
    const localPrompt = askLocally
      ? async (signal: AbortSignal): Promise<boolean> => {
          const answer = await askLocally(signal);
          return answer !== null && answer.kind === "confirm" && answer.approved;
        }
      : undefined;

    try {
      ctx.ui.setStatus?.(STATUS_KEY, `⏳ approve ${decision.tool}?  (device: A allow / B deny)`);
    } catch {
      /* no TUI */
    }

    const outcome: ApprovalOutcome = await bridge.requestApproval({
      tool: decision.tool,
      hint: decision.hint,
      signal: ctx.signal,
      localPrompt,
    });
    renderStatus(ctx);

    if (outcome === "once") {
      await settle(true);
      return undefined;
    }
    if (outcome === "deny") {
      await settle(false);
      return { block: true, reason: `Denied on the pippi device (risk: ${decision.risk ?? decision.tool}).` };
    }
    if (outcome === "timeout") {
      // Nobody answered: the question stays in the registry rather than being
      // decided for them, and the block says where it is waiting.
      if (onTimeoutAllow) return undefined;
      return {
        block: true,
        reason:
          `No approval within ${Math.round(bridge.config.approvalTimeoutMs / 1000)}s (risk: ${decision.risk ?? "policy"}).` +
          (pendingId !== undefined
            ? ` The question stays in the tirith pending registry (${pendingId}); resolve it there, or re-run the request.`
            : " Re-run the request, or use /pippi approvals off."),
      };
    }
    // "unavailable" means the human was never asked: this session does not hold
    // the pippi (another window claimed it, or the pet is asleep) and no device
    // answer arrived. Allowing the call would make "the pet is showing a different
    // session" indistinguishable from "approvals are off", so fall back to the
    // terminal, which is the one approval surface still ours.
    if (localPrompt) {
      // Bounded by the same clock the pet was given: an unanswered dialog in a
      // terminal is a tool call parked forever, and "forever" is the one thing an
      // approval is not allowed to be now that the pippi side keeps time.
      const answered = await askWithDeadline(
        localPrompt,
        bridge.config.approvalTimeoutMs,
        ctx.signal,
      );
      if (answered === true) {
        await settle(true);
        return undefined;
      }
      if (answered === false) {
        await settle(false);
        return { block: true, reason: `Denied in the terminal (risk: ${decision.risk ?? decision.tool}).` };
      }
      // null: dismissed without a decision. Neither surface may invent one, and a
      // headless-ish dismissal must not deadlock pi either.
    }
    // Neither surface reached a decision. When this session holds the pippi with
    // approvals on, the guard has yielded to the bridge (PI_PIPPI_GUARD_DISARM)
    // and nothing else stands between the call and the shell -- an unanswered
    // approval fails closed here rather than becoming an allow. A timeout leaves
    // the decision in the tirith registry; so does this.
    if (bridge.guardDisarmed) {
      return {
        block: true,
        reason:
          "No approval surface was reachable and this session holds the pippi, so the tirith guard yields to it -- failing closed. " +
          "Press Enter here to take the pet back and re-run, or /pippi approvals off." +
          (pendingId !== undefined
            ? ` The decision is still in the tirith pending registry (${pendingId}).`
            : ""),
      };
    }
    notify(ctx, "No pippi on this session and no answer in the terminal; letting pi continue.", "warning");
    return undefined;
  });

  // ------------------------------------------------------------ /pippi command

  pi.registerCommand("pippi", {
    description: "Desk-pet bridge: status, connect, approvals, character push",
    getArgumentCompletions: (prefix: string) => {
      const options = [
        "status",
        "scan",
        "connect",
        "forget",
        "on",
        "off",
        "approvals",
        "name",
        "owner",
        "push",
        "ping",
        "help",
      ];
      const trimmed = prefix.trim();
      const matches = options.filter((option) => option.startsWith(trimmed));
      return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args: string, ctx: ExtensionContext) => {
      lastCtx = ctx;
      const [sub = "status", ...rest] = args.trim().split(/\s+/);
      // Typing a /pippi command is the human choosing this window, and extension
      // commands never reach the `input` event, so the claim has to happen here --
      // except for the commands whose whole point is letting go of the pippi.
      if (sub !== "off" && sub !== "forget") bridge.noteUserInput();
      switch (sub) {
        case "status": {
          await showStatus(ctx);
          break;
        }
        case "scan": {
          await scan(ctx);
          break;
        }
        case "connect": {
          await connect(rest.join(" "), ctx);
          break;
        }
        case "forget": {
          // Stop wanting it back before letting go of it, or the unpair below
          // reads as an unasked-for drop and the bridge goes chasing a device the
          // human has just told it to forget.
          bridge.forgetDevice();
          if (bridge.connected) await bridge.sendCommand("unpair");
          store.save({ device: undefined, deviceName: undefined });
          notify(ctx, "Forgot pippi; it will not auto-connect.", "info");
          renderStatus(ctx);
          break;
        }
        case "on":
        case "off": {
          bridge.setEnabled(sub === "on");
          renderStatus(ctx);
          notify(ctx, `Pippi bridge ${sub}.`, "info");
          break;
        }
        case "approvals": {
          const policy = parsePolicy(rest.join(" "));
          if (!policy) {
            notify(ctx, `Approvals: ${approvalsLabel()}. Set with /pippi approvals off|tirith|regex`, "info");
            break;
          }
          bridge.config.approvals = policy;
          store.save({ approvals: policy });
          // Approvals off does not drop the link, and the guard-yield export must
          // not outlive the bridge's ownership of enforcement.
          bridge.syncGuardDisarm();
          notify(ctx, `Approvals: ${policy}.`, "info");
          renderStatus(ctx);
          break;
        }
        case "tag": {
          // No argument: report. Several windows need to be told apart, and the
          // only way to do that from inside one of them is to ask it what it is
          // called -- the pet shows the same string.
          const wanted = rest.join(" ").trim();
          if (!wanted) {
            const current = bridge.config.tag;
            notify(
              ctx,
              current
                ? `This session is "${current}" on the pet. Set with /pippi tag <name> (max ${MAX_PROMPT_TAG_BYTES} characters, ASCII).`
                : `This session sends no tag. Set with /pippi tag <name> (max ${MAX_PROMPT_TAG_BYTES} characters, ASCII).`,
              "info",
            );
            break;
          }
          const tag = sanitizeTag(wanted);
          if (!tag) {
            // Refuse rather than quietly send nothing: a tag made of emoji or CJK
            // is the device font's problem, and swallowing the request would look
            // like the command did nothing at all.
            notify(
              ctx,
              `A tag has to be ${MAX_PROMPT_TAG_BYTES} printable ASCII characters the pet can draw.`,
              "warning",
            );
            break;
          }
          bridge.setTag(tag);
          notify(ctx, `This session is "${tag}" on the pet.`, "info");
          break;
        }
        case "name": {
          const name = rest.join(" ").trim();
          if (!name) {
            notify(ctx, "Usage: /pippi name <pet name>", "info");
            break;
          }
          const ack = await bridge.sendCommand("name", { name: truncateBytes(name, 24) });
          notify(ctx, ack.ok ? `Named the pet “${name}”.` : `Name failed: ${ack.error ?? "no ack"}`, ack.ok ? "info" : "error");
          break;
        }
        case "owner": {
          const name = rest.join(" ").trim() || guessOwner();
          if (!name) {
            notify(ctx, "Usage: /pippi owner <name>", "info");
            break;
          }
          bridge.config.owner = name;
          const ack = await bridge.sendCommand("owner", { name: truncateBytes(name, 24) });
          notify(ctx, ack.ok ? `Owner set to ${name}.` : `Owner failed: ${ack.error ?? "no ack"}`, ack.ok ? "info" : "error");
          break;
        }
        case "ping": {
          const status = await bridge.pollStatus();
          notify(
            ctx,
            status
              ? `Pippi replied: ${JSON.stringify(status).slice(0, 200)}`
              : "No status reply from pippi.",
            status ? "info" : "warning",
          );
          break;
        }
        case "push": {
          await pushCharacter(rest.join(" ").trim(), ctx);
          break;
        }
        default: {
          notify(
            ctx,
            [
              "/pippi status              connection, battery, policy, tokens",
              "/pippi scan                scan for NUS devices",
              "/pippi connect [address]   connect (no arg = scan and pick)",
              "/pippi forget              unpair and forget the device",
              "/pippi on|off              enable/disable the bridge",
              "/pippi approvals <policy>  off | tirith | regex",
              "/pippi tag [name]          what this window is called on the pet",
              "/pippi name <name>         rename the pet",
              "/pippi owner [name]        set the owner name",
              "/pippi push <folder>       stream a character pack",
              "/pippi ping                poll the device",
            ].join("\n"),
            "info",
          );
        }
      }
    },
  });

  // -------------------------------------------------------------------- helpers

  function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
    try {
      ctx.ui.notify?.(message, level);
    } catch {
      /* headless modes no-op */
    }
  }

  function setStatus(ctx: ExtensionContext, text: string | undefined): void {
    try {
      ctx.ui.setStatus?.(STATUS_KEY, text);
    } catch {
      /* headless modes no-op */
    }
  }

  /**
   * The policy as the status line should spell it. "tirith" alone does not say
   * whether an engine is actually there, and "which approvals am I running" is
   * exactly what /pippi status is for.
   */
  function approvalsLabel(): string {
    const bin = findTirith();
    if (bridge.config.approvals === "tirith") {
      // With no engine there is no deny-list behind this mode, so the honest
      // spelling is what the gate actually does: every call becomes a question.
      return bin ? `tirith (engine: ${bin})` : "tirith (no engine — every call asks)";
    }
    if (bridge.config.approvals === "regex") {
      const config = readRegexConfig();
      return `regex (deny ${config.deny.length}, allow ${config.allow.length})`;
    }
    return bridge.config.approvals;
  }

  function renderStatus(ctx?: ExtensionContext): void {
    if (!ctx || !ctx.hasUI) return;
    if (disabled) return setStatus(ctx, "pippi off (PI_PIPPI_DISABLE)");
    if (!bridge.isEnabled) return setStatus(ctx, "pippi off");
    const state = bridge.state;
    if (!state.connected) {
      // Two different silences: never attached here (Enter will attach) versus
      // attached and lost it (the pippi is asleep, or another window has it).
      if (!bridge.hasAttachedOnce) return setStatus(ctx, "○ pippi: standby (Enter to attach)");
      // A third while it is being chased: no action for the human, and saying so
      // is what keeps them from pressing Enter and interrupting the retry.
      if (bridge.reclaiming) return setStatus(ctx, "○ pippi: reconnecting…");
      // A fourth, and this one is not going to fix itself: the chase stopped because
      // taking it back again would be a fight, and the human's Enter is the only
      // thing that ends it. Without this line the pet just looks dead.
      if (bridge.fought) return setStatus(ctx, "○ pippi: another window has it (Enter to take it back)");
      return setStatus(ctx, `○ pippi: disconnected${state.error ? ` — ${state.error}` : ""}`);
    }
    const status = bridge.status;
    const snapshot = bridge.buildSnapshot();
    const parts = [`● ${state.name ?? bridge.config.device ?? "pippi"}`];
    if (status?.bat?.pct !== undefined) parts.push(`${status.bat.pct}%`);
    if (status?.sec === false) parts.push("insecure");
    parts.push(snapshot.running ? "busy" : snapshot.waiting ? "waiting" : "idle");
    setStatus(ctx, parts.join(" · "));
  }

  async function showStatus(ctx: ExtensionContext): Promise<void> {
    if (bridge.connected) await bridge.pollStatus();
    const status = bridge.status;
    const snapshot = bridge.buildSnapshot();
    const state = bridge.state;
    const lines = [
      `Pippi bridge: ${bridge.isEnabled ? "enabled" : "disabled"} (transport: ${bridge.kind})`,
      `Link: ${
        state.connected
          ? `connected — ${state.name ?? "unnamed"} ${state.address ?? ""}${state.mtu ? ` mtu ${state.mtu}` : ""}`.trim()
          : `disconnected${state.error ? ` — ${state.error}` : ""}`
      }`,
      `Encryption: ${status?.sec === undefined ? "unknown (poll /pippi ping)" : status.sec ? "LE Secure Connections" : "none"}`,
      `Battery: ${
        status?.bat?.pct !== undefined
          ? `${status.bat.pct}% (${status.bat.mV ?? "?"}mV${status.bat.mA !== undefined ? `, ${status.bat.mA}mA` : ""}${status.bat.usb ? ", USB" : ""})`
          : "unknown"
      }`,
      `Device: up ${status?.sys?.up ?? "?"}s, free heap ${status?.sys?.heap ?? "?"}, fs free ${status?.sys?.fsFree ?? "?"}`,
      `Pet: level ${status?.stats?.lvl ?? "?"}, approved ${status?.stats?.appr ?? 0}, denied ${status?.stats?.deny ?? 0}`,
      `Approvals: ${approvalsLabel()}, timeout ${Math.round(bridge.config.approvalTimeoutMs / 1000)}s → ${onTimeoutAllow ? "allow" : "block"}`,
      // The string the pet draws beside a pending approval, so "which window is
      // asking?" can be answered from the window rather than from the desk.
      `Session tag: ${bridge.config.tag ?? "none (/pippi tag <name>)"}`,
      `Tokens: ${snapshot.tokens} this session, ${snapshot.tokens_today} today`,
      // Same number the pet's "ctx" gauge draws, so a terminal can confirm the
      // gauge is being fed. "unknown" matches the device's n/a: pi has no
      // window size before the first response, and reports usage as unknown
      // right after a compaction.
      `Context: ${snapshot.ctx === undefined ? "unknown (no window reported)" : `${snapshot.ctx}%`}`,
      `Snapshot: total ${snapshot.total} running ${snapshot.running} waiting ${snapshot.waiting} msg "${snapshot.msg}"`,
    ];
    if (lastError) lines.push(`Last error: ${lastError}`);
    notify(ctx, lines.join("\n"), "info");
    renderStatus(ctx);
  }

  async function scan(ctx: ExtensionContext): Promise<void> {
    setStatus(ctx, "pippi: scanning…");
    const results = await bridge.scan(8000);
    setStatus(ctx, undefined);
    if (results.length === 0) {
      notify(
        ctx,
        "No pippi devices found. Wake the device with a button press and check settings → bluetooth.",
        "warning",
      );
      return;
    }
    notify(ctx, results.map((r) => `${r.name || "unnamed"}  ${r.address}  ${r.rssi ?? "?"}dBm`).join("\n"), "info");
  }

  async function connect(target: string, ctx: ExtensionContext): Promise<void> {
    let chosen = target.trim();
    if (!chosen) {
      setStatus(ctx, "pippi: scanning…");
      const results = await bridge.scan(8000);
      setStatus(ctx, undefined);
      if (results.length === 0) {
        notify(ctx, "No pippi devices found.", "warning");
        return;
      }
      if (!ctx.hasUI) {
        notify(
          ctx,
          `Found: ${results.map((r) => `${r.name || "unnamed"} ${r.address}`).join(", ")}. Use /pippi connect <address>.`,
          "info",
        );
        return;
      }
      const pick = await ctx.ui.select(
        "Connect to which pippi?",
        results.map((r) => `${r.name || "unnamed"}  ${r.address}`),
      );
      if (!pick) return;
      chosen = pick.trim().split(/\s+/).pop() ?? "";
    }
    if (!chosen) return;
    setStatus(ctx, `pippi: connecting to ${chosen}…`);
    await bridge.connectTo(chosen);
    // The link comes up asynchronously; give it a few seconds.
    for (let attempt = 0; attempt < 20 && !bridge.connected; attempt++) await sleep(500);
    if (bridge.connected) {
      await bridge.pollStatus();
      notify(ctx, `Connected to ${bridge.state.name ?? chosen}.`, "info");
    } else {
      notify(
        ctx,
        `Could not connect to ${chosen}${bridge.state.error ? `: ${bridge.state.error}` : ""}. If pairing starts, type the 6-digit passkey the device shows.`,
        "error",
      );
    }
    renderStatus(ctx);
  }

  async function pushCharacter(dir: string, ctx: ExtensionContext): Promise<void> {
    if (!dir) {
      notify(ctx, "Usage: /pippi push <folder>  (flat folder: manifest.json + GIFs)", "info");
      return;
    }
    if (!bridge.connected) {
      notify(ctx, "Not connected to a pippi.", "warning");
      return;
    }
    const root = path.resolve(ctx.cwd ?? process.cwd(), dir);
    const files = collectCharacterFiles(root);
    if ("error" in files) {
      notify(ctx, files.error, "error");
      return;
    }
    if (files.length === 0) {
      notify(ctx, `${root} has no transferable files.`, "warning");
      return;
    }
    const packName = characterName(root, files);
    const total = files.reduce((sum, file) => sum + file.data.length, 0);
    notify(ctx, `Pushing “${packName}” (${files.length} files, ${total} bytes)…`, "info");
    let lastBucket = -1;
    const result = await bridge.pushCharacter(files, {
      name: packName,
      onProgress: (sent) => {
        const bucket = Math.floor((sent / Math.max(1, total)) * 20);
        if (bucket !== lastBucket) {
          lastBucket = bucket;
          setStatus(ctx, `pippi: push ${bucket * 5}%`);
        }
      },
    });
    setStatus(ctx, undefined);
    notify(ctx, result.ok ? `Pushed “${packName}” to the pippi.` : `Push failed: ${result.error}`, result.ok ? "info" : "error");
  }
}

/**
 * Folder-push payload: flat, regular files, dotfiles skipped (REFERENCE.md).
 * Returns { error } instead of throwing so callers can surface a clean message.
 */
export function collectCharacterFiles(
  root: string,
): Array<{ name: string; data: Buffer }> | { error: string } {
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch (error) {
    return { error: `Cannot read ${root}: ${(error as Error).message}` };
  }
  const files: Array<{ name: string; data: Buffer }> = [];
  for (const name of [...names].sort()) {
    if (name.startsWith(".")) continue;
    const full = path.join(root, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0) continue;
    try {
      files.push({ name, data: fs.readFileSync(full) });
    } catch {
      continue;
    }
  }
  return files;
}

/** manifest.json "name" wins over the folder name, like the desktop bridge. */
export function characterName(root: string, files: Array<{ name: string; data: Buffer }>): string {
  const manifest = files.find((file) => file.name === "manifest.json");
  if (manifest) {
    try {
      const parsed = JSON.parse(manifest.data.toString("utf8")) as { name?: unknown };
      if (typeof parsed.name === "string" && parsed.name.trim()) return parsed.name.trim();
    } catch {
      /* fall back to the folder name */
    }
  }
  return path.basename(root);
}

/**
 * The slice of pi's UI the question framework needs. `ctx.ui` is the real one;
 * this only narrows it to the three dialogs and lets the framework pass the
 * race's abort signal through, so a question settled on the device closes its
 * terminal twin instead of leaving it on screen.
 */
function toPromptUi(ctx: ExtensionContext): PromptUi {
  const ui = ctx.ui as unknown as PromptUi;
  return {
    confirm: (title, message, opts) => ui.confirm(title, message, opts),
    select: (title, options, opts) => ui.select(title, options, opts),
    input: (title, placeholder, opts) => ui.input(title, placeholder, opts),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
