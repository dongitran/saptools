import process from "node:process";

import { evaluateGlobal } from "../../inspector/runtime.js";
import type { InspectorSession } from "../../inspector/types.js";
import { CfInspectorError } from "../../types.js";
import type { EvalCommandOptions } from "../commandTypes.js";
import { writeJson } from "../output.js";
import { withTerminationSignal } from "../signals.js";
import { resolveTargetWithCurrentCfTarget, withSession } from "../target.js";
import { noticeSlowEvaluation, warnOnMutationRisk, warnOnWaitingTarget } from "../warnings.js";

/** How long an evaluation may take before the CLI says why it waits. */
const SLOW_EVALUATION_NOTICE_MS = 5_000;

export async function handleEval(opts: EvalCommandOptions): Promise<void> {
  warnOnMutationRisk(opts.expr, "eval --expr");
  const target = await resolveTargetWithCurrentCfTarget(opts);
  // A global evaluation needs neither the Debugger nor the Runtime domain:
  // skipping them avoids streaming every loaded script and the console
  // history, and keeps a `debugger` statement from pausing the target.
  const result = await withTerminationSignal(async (signal) => await withSession(target, async (session) => {
    warnOnWaitingTarget([session]);
    return await evaluateUntilAborted(session, opts.expr, signal);
  }, { enableDomains: false, signal }));
  if (opts.json) {
    writeJson(result);
    if (result.exceptionDetails !== undefined) {
      process.exitCode = 1;
    }
    return;
  }
  writeHumanEvalResult(result);
}

/**
 * A signal cannot stop an expression that is already running in the target,
 * but it ends the wait for its result: the connection is closed, which fails
 * the pending request with ABORTED and lets the lock and tunnel go at once.
 */
async function evaluateUntilAborted(
  session: InspectorSession,
  expression: string,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof evaluateGlobal>>> {
  if (signal.aborted) {
    // The signal came while the connection was being set up.
    throw new CfInspectorError("ABORTED", "Interrupted before the expression was evaluated");
  }
  const onAbort = (): void => {
    session.client.dispose(new CfInspectorError(
      "ABORTED",
      "Interrupted while waiting for the evaluation; the expression may still be running in the target",
    ));
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const slow = setTimeout(noticeSlowEvaluation, SLOW_EVALUATION_NOTICE_MS);
  try {
    return await evaluateGlobal(session, expression);
  } finally {
    clearTimeout(slow);
    signal.removeEventListener("abort", onAbort);
  }
}

function writeHumanEvalResult(result: Awaited<ReturnType<typeof evaluateGlobal>>): void {
  if (result.exceptionDetails !== undefined) {
    const detail =
      typeof result.exceptionDetails.exception?.description === "string"
        ? result.exceptionDetails.exception.description
        : (typeof result.exceptionDetails.text === "string" ? result.exceptionDetails.text : "evaluation failed");
    process.stderr.write(`${detail}\n`);
    process.exitCode = 1;
    return;
  }
  const inner = result.result;
  if (inner === undefined) {
    process.stdout.write("\n");
    return;
  }
  if (typeof inner.value === "string") {
    process.stdout.write(`${inner.value}\n`);
    return;
  }
  if (typeof inner.description === "string") {
    process.stdout.write(`${inner.description}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(inner.value)}\n`);
}
