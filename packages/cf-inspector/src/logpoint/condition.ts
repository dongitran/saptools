import { randomBytes } from "node:crypto";

import {
  buildHitCountGate,
  embedUserCode,
  GLOBAL_OBJECT,
  LOGPOINT_HIT_COUNTERS,
} from "../inspector/conditionCode.js";
import { CfInspectorError } from "../types.js";

const SENTINEL_PREFIX = "__CFI_LOG_";
const SENTINEL_SUFFIX = "__";

/**
 * Global function installed by `Runtime.addBinding`. Calling it sends its
 * string argument to this inspector session as `Runtime.bindingCalled`
 * without touching the inspectee's console or stdout.
 */
export const LOGPOINT_BINDING_NAME = "__cfiLogpoint";

export interface LogpointConditionOptions {
  readonly predicate?: string;
  readonly hitCount?: number;
  readonly counterKey?: string;
  /** Binding that receives the payloads (default: `__cfiLogpoint`). */
  readonly bindingName?: string;
  /**
   * Longest value text sent (default: unlimited). Longer text is cut inside
   * the inspectee, and the payload carries its full length as `n`.
   */
  readonly maxValueLength?: number;
}

/**
 * Builds the reporting function. It receives the user expression as a thunk
 * created at the top level of the condition, so the expression keeps the
 * paused frame's `this`, `arguments`, and locals; the locals declared here are
 * never in scope for user code. The binding and the built-ins are read from
 * the global object (`GLOBAL_OBJECT`) because the reporter's own names still
 * resolve through the frame, which may declare a `JSON`, `Date`, `String`, or
 * `globalThis` of its own. The payload is JSON: `{ s: sentinel, t: inspectee
 * epoch ms, k: typeof value, v: value text, n?: full length of a cut v }`, or
 * `{ s, t, e: error message }`. `v` is a string value itself, the JSON text of
 * any other value, or `String(value)` when it has no JSON form.
 */
function buildReporter(sentinel: string, bindingName: string, maxValueLength: number | undefined): string {
  const sentinelLiteral = JSON.stringify(sentinel);
  const cut = maxValueLength === undefined
    ? []
    : [
      `if (rendered.length > ${maxValueLength.toString()}) {`,
      `payload.v = rendered.slice(0, ${maxValueLength.toString()});`,
      "payload.n = rendered.length;",
      "}",
    ];
  return [
    "((read) => {",
    `const globalObject = ${GLOBAL_OBJECT};`,
    "const { JSON: json, Date: date, String: text } = globalObject;",
    "let payload;",
    "try {",
    "const value = read();",
    "const kind = typeof value;",
    "const rendered = kind === \"string\" ? value : (kind === \"bigint\" ? text(value) + \"n\" : (json.stringify(value) ?? text(value)));",
    `payload = { s: ${sentinelLiteral}, t: date.now(), k: kind, v: rendered };`,
    ...cut,
    "} catch (error) {",
    "let message;",
    "try { message = error && error.message ? text(error.message) : text(error); } catch { message = \"logpoint expression threw\"; }",
    `payload = { s: ${sentinelLiteral}, t: date.now(), e: message };`,
    "}",
    `globalObject[${JSON.stringify(bindingName)}](json.stringify(payload));`,
    "return false;",
    "})",
  ].join("\n");
}

/**
 * Builds a native breakpoint condition that reports `expression` through the
 * logpoint binding and always evaluates to `false`, so the inspectee never
 * pauses. The hit-count gate and the predicate run first; user code is
 * evaluated directly in the frame at the breakpoint location.
 *
 * The caller must register the binding first, with
 * `Runtime.addBinding({ name: LOGPOINT_BINDING_NAME })` or the `bindingName`
 * option, and read `Runtime.bindingCalled` payloads; `streamLogpoint` does
 * both. Without the binding every evaluation throws and nothing is reported.
 */
export function buildLogpointCondition(
  sentinel: string,
  expression: string,
  options: LogpointConditionOptions = {},
): string {
  const guards: string[] = [];
  if (options.hitCount !== undefined) {
    guards.push(buildHitCountGate(LOGPOINT_HIT_COUNTERS, options.counterKey ?? sentinel, options.hitCount));
  }
  const userPredicate = options.predicate?.trim();
  if (userPredicate !== undefined && userPredicate.length > 0) {
    guards.push(embedUserCode(userPredicate));
  }
  const limit = options.maxValueLength;
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
    throw new CfInspectorError(
      "INVALID_ARGUMENT",
      `Invalid maxValueLength: ${String(limit)} — expected a positive integer`,
    );
  }
  const reporter = buildReporter(sentinel, options.bindingName ?? LOGPOINT_BINDING_NAME, limit);
  const report = `${reporter}(() => ${embedUserCode(expression)})`;
  return guards.length === 0 ? report : `${guards.join(" && ")} ? ${report} : false`;
}

export function generateSentinel(): string {
  return `${SENTINEL_PREFIX}${randomBytes(8).toString("hex")}${SENTINEL_SUFFIX}`;
}

export { SENTINEL_PREFIX };
