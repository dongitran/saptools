import { randomBytes } from "node:crypto";

import type { InspectorSession } from "./types.js";

/** Inspectee global that holds snapshot/watch hit counters. */
export const BREAKPOINT_HIT_COUNTERS = "__CFI_HITS";
/** Inspectee global that holds logpoint hit counters. */
export const LOGPOINT_HIT_COUNTERS = "__CFI_LOG_HITS";

/**
 * The global object, reached without a name that the paused frame could
 * shadow: names in a condition resolve through the frame, which may declare a
 * `globalThis` of its own. V8 compiles breakpoint conditions as sloppy code,
 * even in a strict frame, so a plain function call gets the global object of
 * the frame's realm as `this`. `globalThis` is only the fallback for strict code.
 */
export const GLOBAL_OBJECT = "((function () { return this; })() ?? globalThis)";

/**
 * Splices user code into generated condition code on its own lines, so a
 * trailing `//` comment cannot swallow the code that follows it.
 */
export function embedUserCode(code: string): string {
  return `(\n${code}\n)`;
}

/**
 * The user condition as V8 will compile it: verbatim without a hit count, or
 * embedded in the hit-count expression, where it must be a single expression.
 * Validating this text rejects up front what would otherwise make every
 * evaluation fail silently (a trailing `;`, a statement).
 */
export function breakpointConditionSource(condition: string, hitCount: number | undefined): string {
  return hitCount === undefined ? condition : embedUserCode(condition);
}

/**
 * Counter keys carry a random part: the counters live in the inspectee, which
 * outlives this process, so a key reused by a later run would start that run
 * with the earlier run's count.
 */
export function createHitCounterKey(file: string, line: number): string {
  return `${file}:${line.toString()}:${randomBytes(8).toString("hex")}`;
}

/**
 * Builds an expression that counts every evaluation under `counterKey` and is
 * truthy from the `hitCount`th evaluation on. Its locals live in their own
 * arrow scope, so they never shadow the paused frame's variables.
 */
export function buildHitCountGate(globalName: string, counterKey: string, hitCount: number): string {
  const counters = `globalObject[${JSON.stringify(globalName)}]`;
  const key = JSON.stringify(counterKey);
  return [
    "(() => {",
    `const globalObject = ${GLOBAL_OBJECT};`,
    `const hits = (${counters} = ${counters} || {});`,
    `hits[${key}] = (hits[${key}] || 0) + 1;`,
    `return hits[${key}] >= ${hitCount.toString()};`,
    "})()",
  ].join("\n");
}

function buildClearHitCountersExpression(globalName: string, keys: readonly string[]): string {
  const counters = `globalThis[${JSON.stringify(globalName)}]`;
  return [
    "(() => {",
    `const hits = ${counters};`,
    "if (typeof hits !== \"object\" || hits === null) { return; }",
    ...keys.map((key) => `delete hits[${JSON.stringify(key)}];`),
    `if (Object.keys(hits).length === 0) { delete ${counters}; }`,
    "})()",
  ].join("\n");
}

/**
 * Best-effort removal of this run's hit counters from the inspectee. Other
 * keys stay, and the global goes away once it is empty. Failures are ignored
 * because the counters are harmless once their breakpoints are removed.
 */
export async function clearHitCounters(
  session: InspectorSession,
  keys: readonly string[],
  globalName: string = BREAKPOINT_HIT_COUNTERS,
): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  try {
    await session.client.send("Runtime.evaluate", {
      expression: buildClearHitCountersExpression(globalName, keys),
      silent: true,
      returnByValue: true,
    });
  } catch {
    // The tunnel may already be gone; the leftover keys are inert.
  }
}
