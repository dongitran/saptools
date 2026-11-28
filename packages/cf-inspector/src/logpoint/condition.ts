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
 * `{ s, t, e: error message, n?: full length of a cut e }`. `v` is a string
 * value itself, a number as JavaScript prints it (so `NaN`, `Infinity`, and
 * `-0` survive), or the JSON text of any other value. Inside that JSON a
 * BigInt is written as its digits and `n`, and a reference back to an
 * enclosing object as "[Circular]"; a value with no JSON form at all is
 * `String(value)`. Inside that JSON, `NaN`, the infinities, and `-0` are
 * written as text too, since JSON has no form for them. With a length limit,
 * rendering stops a little past it, so for a value longer than the limit `n`
 * counts what was rendered rather than the whole value.
 */
function buildReporter(sentinel: string, bindingName: string, maxValueLength: number | undefined): string {
  const sentinelLiteral = JSON.stringify(sentinel);
  return [
    "((read) => {",
    `const globalObject = ${GLOBAL_OBJECT};`,
    "const { JSON: json, Date: date, String: text, Number: numbers, Object: objects } = globalObject;",
    "const { Array: list, ArrayBuffer: buffers, Map: lookup } = globalObject;",
    ...buildRenderer(maxValueLength),
    "let payload;",
    "try {",
    "const value = read();",
    "const rendered = render(value);",
    `payload = { s: ${sentinelLiteral}, t: date.now(), k: typeof value, v: rendered };`,
    ...cutInside("v", "rendered", maxValueLength),
    "} catch (error) {",
    "let message;",
    "try { message = error && error.message ? text(error.message) : text(error); } catch { message = \"logpoint expression threw\"; }",
    `payload = { s: ${sentinelLiteral}, t: date.now(), e: message };`,
    ...cutInside("e", "message", maxValueLength),
    "}",
    `globalObject[${JSON.stringify(bindingName)}](json.stringify(payload));`,
    "return false;",
    "})",
  ].join("\n");
}

/**
 * Source of `render`, which turns any value into the text sent as `v`. Objects
 * go through JSON.stringify with a replacer that writes BigInt values and the
 * numbers JSON cannot hold as text, marks a reference back to an enclosing
 * object as "[Circular]", and keeps to the rendering budget.
 */
function buildRenderer(maxValueLength: number | undefined): readonly string[] {
  return [
    "const numberText = (number) => number === 0 && 1 / number < 0 ? \"-0\" : text(number);",
    "const render = (value) => {",
    "const kind = typeof value;",
    "if (kind === \"string\") { return value; }",
    "if (kind === \"bigint\") { return text(value) + \"n\"; }",
    "if (kind === \"number\") { return numberText(value); }",
    "const ancestors = [];",
    // The head that stands in for a long array or object, mapped to it.
    "const heads = new lookup();",
    // `room` counts characters the rendering has at least produced: one per
    // value, and a string's length. Whatever comes after the budget would land
    // beyond the cut anyway, so it is left out, and a long string is cut to
    // what can still show. That bounds a large value, a long nested string,
    // and a graph whose shared references would expand without end.
    `let room = ${renderBudget(maxValueLength)};`,
    ...buildHeadCopy(),
    "return json.stringify(value, function (key, item) {",
    ...buildReplacerBody(),
    "}) ?? text(value);",
    "};",
  ];
}

/**
 * Source of `headOf`. JSON.stringify reads every element of an array, and
 * every property of an object, before the replacer can leave it out, and it
 * writes null for each array slot left out. So an array, typed array, or
 * object with more entries than the budget can show is replaced by a copy of
 * its first entries: the rest is never read, and no getter of it runs.
 */
function buildHeadCopy(): readonly string[] {
  return [
    "const headOf = (item) => {",
    "const indexed = list.isArray(item) || (buffers.isView(item) && typeof item.length === \"number\");",
    "const names = indexed ? undefined : objects.keys(item);",
    "if (!((indexed ? item.length : names.length) > room)) { return item; }",
    // A null prototype keeps an own property named __proto__ a property.
    "const head = list.isArray(item) ? [] : (indexed ? {} : objects.create(null));",
    "for (let i = 0; i < room; i += 1) { const name = indexed ? i : names[i]; head[name] = item[name]; }",
    "heads.set(head, item);",
    "return head;",
    "};",
  ];
}

/** Source of the replacer that `render` passes to JSON.stringify. */
function buildReplacerBody(): readonly string[] {
  return [
    "if (room <= 0) { return undefined; }",
    "if (typeof item === \"string\") {",
    "const shown = item.length > room ? item.slice(0, room) : item;",
    "room -= shown.length + 1;",
    "return shown;",
    "}",
    "room -= 1;",
    "if (typeof item === \"number\") { return numbers.isFinite(item) && !(item === 0 && 1 / item < 0) ? item : numberText(item); }",
    "if (typeof item === \"bigint\") { return text(item) + \"n\"; }",
    "if (typeof item !== \"object\" || item === null) { return item; }",
    "const holder = heads.get(this) ?? this;",
    "while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== holder) { ancestors.pop(); }",
    "if (ancestors.includes(item)) { return \"[Circular]\"; }",
    "ancestors.push(item);",
    "return headOf(item);",
  ];
}

/**
 * The rendering budget, as source text: a value starts no earlier than the
 * characters counted before it, so with one more character than the limit the
 * text kept after the cut is complete. Without a limit there is no budget
 * (`1 / 0`, which no local name can shadow, unlike `Infinity`).
 */
function renderBudget(maxValueLength: number | undefined): string {
  return maxValueLength === undefined ? "1 / 0" : (maxValueLength + 1).toString();
}

/** Cuts `text` to the limit inside the inspectee, keeping its full length as `n`. */
function cutInside(field: "v" | "e", text: string, maxValueLength: number | undefined): readonly string[] {
  if (maxValueLength === undefined) {
    return [];
  }
  const limit = maxValueLength.toString();
  return [`if (${text}.length > ${limit}) { payload.${field} = ${text}.slice(0, ${limit}); payload.n = ${text}.length; }`];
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
