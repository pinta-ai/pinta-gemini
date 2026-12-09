/**
 * pinta-gemini hook body (extracted from the former `src/index.ts` so that
 * BOTH entry points can share it):
 *   - `src/index.ts`  → `dist/index.js`  : direct-exec hook (what the Gemini/
 *     Antigravity host invokes as `node dist/index.js --agent … --event …`).
 *   - `src/index.mts` → `dist/index.mjs` : ESM dual-entry that ALSO exports the
 *     `lifecycle` TranscriptSource for the pinta-manager sidecar's runtime
 *     `import()`, while still running this hook when direct-exec'd.
 *
 * The env-file MUST already be loaded (via `loadEnvFile()`) by the entry point
 * before `runHook()` is called, since `loadConfig()` reads `process.env`.
 */
import { loadConfig } from "./core/config.js";
import { parseInvocation, antigravityProduct } from "./core/agent.js";
import { normalize } from "./core/normalize.js";
import { isGuardEvent, isGemini, isSkippedHook } from "./core/types.js";
import type { Agent, Canonical, DecisionOutput, RawEvent } from "./core/types.js";
import { attachGuard, readHookInput } from "@pinta-ai/core";
import { evaluateGuard } from "./core/guard.js";
import type { GuardResult } from "./core/guard.js";
import { deferPayload, Transport } from "./core/transport.js";
import { TraceManager } from "./core/trace.js";
import { buildOtlpPayload } from "./core/otlp.js";
import { formatDecision } from "./core/decision.js";
import { logInvocation } from "./core/invocation-log.js";

// Long string values are cut while streaming, where the span cuts them
// anyway, so a huge tool output cannot balloon this process.
async function readStdin(): Promise<string> {
  return readHookInput(process.stdin);
}

/** Turn boundary → start a fresh trace. gemini=BeforeAgent, antigravity=first PreInvocation. */
function isTurnStart(agent: Agent, c: Canonical, ev: RawEvent): boolean {
  if (isGemini(agent)) return c.hook === "BeforeAgent";
  return c.hook === "PreInvocation" && ev["invocationNum"] === 1;
}

/** Run the hook end-to-end: read stdin, forward OTLP, emit one JSON, exit 0. */
export async function runHook(): Promise<void> {
  const { agent, event } = parseInvocation();
  let out: DecisionOutput = {};
  let ev: RawEvent = {};
  let c: Canonical | undefined;
  let guard: GuardResult | null = null;
  let outputWritten = false;
  const config = loadConfig();

  try {
    ev = JSON.parse((await readStdin()) || "{}") as RawEvent;
    c = normalize(agent, event, ev);

    if (!isSkippedHook(c.hook)) {
      const transport = new Transport(config);

      const sessionId = c.session_id ?? "unknown";
      const trace = new TraceManager(config);
      const traceId = isTurnStart(agent, c, ev) ? trace.newTrace(sessionId) : trace.currentTrace(sessionId);

      // Telemetry span, built BEFORE the guard is asked — because the guard is
      // asked about this span. Since core 0.8.0 it is the one reading of the
      // event, judged by the manager through the same AgentEvent assembly the
      // backend stores it with. Until then the guard got a hand-picked summary
      // beside the span, and the summary drifted — `cwd` (PTA-176) and the
      // hook name (PTA-207) were on the span and not in the summary.
      const product = isGemini(agent) ? undefined : antigravityProduct(ev);
      const payload = buildOtlpPayload({ agent, canonical: c, event: ev, traceId, product });

      if (isGuardEvent(agent, c.hook)) {
        guard = await evaluateGuard(
          payload,
          config.guardEndpoint,
          config.headers['x-pinta-relay-token'],
          agent,
        );
      }

      // Decide FIRST — the guard verdict must be locked in before telemetry, so a
      // telemetry failure can never discard an already-obtained DENY. The raw
      // tool_response is what an AfterTool DENY masks or withholds (PTA-695).
      out = formatDecision(agent, event, guard, ev["tool_response"]);
      if (guard?.decision === "DENY") {
        process.stdout.write(JSON.stringify(out) + "\n");
        outputWritten = true;
      }

      // Telemetry send is best-effort; if it throws, the catch preserves `out` below.
      // The verdict rides on the span the guard judged — same spanId.
      attachGuard(payload, guard);
      if (guard && isGemini(agent) && c.hook === "AfterTool") {
        payload.resourceSpans[0].scopeSpans[0].spans[0].attributes.push({
          key: "pinta.guard.target", value: { stringValue: "tool_output" },
        });
      }
      if (guard?.decision === "DENY") {
        deferPayload(payload, config);
      } else {
        await transport.flush();
        await transport.send(payload);
      }
    }
  } catch (e) {
    process.stderr.write(`[pinta-gemini] error: ${e}\n`);
    // Preserve an already-obtained guard decision (esp. DENY); only fail-open when no
    // guard verdict was reached. Telemetry failure must never flip a DENY to ALLOW.
    out = guard ? formatDecision(agent, event, guard, ev["tool_response"]) : {};
  }

  logInvocation(config, {
    ts: new Date().toISOString(),
    pid: process.pid,
    agent,
    event,
    argv: process.argv.slice(2),
    received_payload: ev,
    normalized: c ?? null,
    guard,
    decision_returned: out,
  });

  if (!outputWritten) process.stdout.write(JSON.stringify(out) + "\n");
  process.exit(0); // always 0
}
