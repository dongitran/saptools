import process from "node:process";

import { evaluateGlobal } from "../../inspector/runtime.js";
import type { EvalCommandOptions } from "../commandTypes.js";
import { writeJson } from "../output.js";
import { withTerminationSignal } from "../signals.js";
import { resolveTargetWithCurrentCfTarget, withSession } from "../target.js";
import { warnOnMutationRisk } from "../warnings.js";

export async function handleEval(opts: EvalCommandOptions): Promise<void> {
  warnOnMutationRisk(opts.expr, "eval --expr");
  const target = await resolveTargetWithCurrentCfTarget(opts);
  // A global evaluation needs neither the Debugger nor the Runtime domain:
  // skipping them avoids streaming every loaded script and the console
  // history, and keeps a `debugger` statement from pausing the target.
  const result = await withTerminationSignal(async (signal) => await withSession(target, async (session) => {
    return await evaluateGlobal(session, opts.expr);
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
