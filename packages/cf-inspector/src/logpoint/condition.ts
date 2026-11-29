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

/** How many objects and arrays deep a logpoint value is written before "[Too deep]". */
const MAX_RENDER_DEPTH = 500;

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
    "const { Array: list, ArrayBuffer: buffers, Boolean: booleans, BigInt: bigInts, Map: maps, Symbol: symbols } = globalObject;",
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
 * Wraps the user predicate so that one that throws counts as false and reports
 * its error through the binding, as a throwing expression does; V8 drops a hit
 * whose condition throws without a word. A predicate that runs costs no more
 * than before: the reporter, which builds the renderer, still runs only for
 * the hits that pass.
 */
function buildPredicateGuard(
  sentinel: string,
  bindingName: string,
  predicate: string,
  maxValueLength: number | undefined,
): string {
  return [
    "((test) => {",
    "try { return test(); } catch (error) {",
    `const globalObject = ${GLOBAL_OBJECT};`,
    "const { JSON: json, Date: date, String: text } = globalObject;",
    "let message;",
    "try { message = \"--condition threw: \" + (error && error.message ? text(error.message) : text(error)); }",
    "catch { message = \"--condition threw\"; }",
    `const payload = { s: ${JSON.stringify(sentinel)}, t: date.now(), e: message };`,
    ...cutInside("e", "message", maxValueLength),
    `globalObject[${JSON.stringify(bindingName)}](json.stringify(payload));`,
    "return false;",
    "}",
    `})(() => ${embedUserCode(predicate)})`,
  ].join("\n");
}

/**
 * Source of `render`, which turns any value into the text sent as `v`. Objects
 * are written as JSON.stringify writes them, by a serializer of its own that
 * stops once the text is longer than the limit: a long string or property name
 * is cut before it is escaped, and an array, typed array, or object is read
 * only as far as its entries still show, so the getters of the rest never run.
 * BigInt values and the numbers JSON cannot hold are written as text, and a
 * reference back to an enclosing object as "[Circular]".
 */
function buildRenderer(maxValueLength: number | undefined): readonly string[] {
  return [
    "const numberText = (number) => number === 0 && 1 / number < 0 ? \"-0\" : text(number);",
    ...buildBigIntText(maxValueLength),
    "const render = (value) => {",
    "const kind = typeof value;",
    "if (kind === \"string\") { return value; }",
    "if (kind === \"bigint\") { return bigIntText(value); }",
    "if (kind === \"number\") { return numberText(value); }",
    "const parts = [];",
    "const ancestors = [];",
    // How many characters may still be written; see renderBudget.
    `let room = ${renderBudget(maxValueLength)};`,
    "const emit = (token) => { parts.push(token); room -= token.length; };",
    // `room` is negative once an escaped token overran it, and slice(0, -n)
    // would keep nearly the whole string.
    "const emitString = (string) => { emit(json.stringify(string.length > room ? string.slice(0, room > 0 ? room : 0) : string)); };",
    // As in JSON.stringify, any object, a function included, or a BigInt may
    // stand in for itself through toJSON. Node's Buffer#toJSON copies every
    // byte into an array first, so only the bytes that can show are copied.
    "const bufferJSON = globalObject.Buffer?.prototype?.toJSON;",
    "const resolve = (item, key) => {",
    "if (item === null || (typeof item !== \"object\" && typeof item !== \"function\" && typeof item !== \"bigint\")) { return item; }",
    "const toJSON = item.toJSON;",
    "if (typeof toJSON !== \"function\") { return item; }",
    "if (toJSON === bufferJSON) {",
    "return { type: \"Buffer\", data: list.prototype.slice.call(item, 0, room > 0 ? room : 0) };",
    "}",
    "return toJSON.call(item, key);",
    "};",
    // `void 0`, not `undefined`: the frame may declare a local of that name.
    "const writable = (item) => item === null || (item !== void 0 && typeof item !== \"function\" && typeof item !== \"symbol\");",
    ...buildPrimitiveOf(),
    ...buildValueWriter(),
    ...buildContainerWriters(),
    "const top = resolve(value, \"\");",
    "if (!writable(top)) { return text(value); }",
    "write(top);",
    "return parts.join(\"\");",
    "};",
  ];
}

/**
 * Source of `bigIntText`, a BigInt as its digits and `n`. Writing a huge
 * BigInt in decimal takes long, tens of milliseconds for a million bits, so
 * one with far more digits than the limit (four times as many) is described
 * instead. It is told by its size in bits: `BigInt.asIntN` returns a value
 * shorter than the bound as it is, so the check costs nothing for the usual
 * small value however large the limit, while building the bound itself as a
 * power of ten took seconds for a large limit. The bound is the smallest power
 * of two that has more digits than that, so a value described always has.
 * Up to it the digits are written, and cut like any other text.
 */
function buildBigIntText(maxValueLength: number | undefined): readonly string[] {
  if (maxValueLength === undefined) {
    return ["const bigIntText = (big) => text(big) + \"n\";"];
  }
  const digits = maxValueLength * 4;
  // asIntN(bits, big) keeps big as it is exactly when -2 ** (bits - 1) <= big < 2 ** (bits - 1).
  // It takes no more bits than a safe integer, far more than any BigInt has.
  const bits = Math.min(Math.ceil(digits * Math.log2(10)) + 1, Number.MAX_SAFE_INTEGER);
  return [
    "const bigIntText = (big) =>",
    `bigInts.asIntN(${bits.toString()}, big) === big ? text(big) + "n" : "[BigInt of more than ${digits.toString()} digits]";`,
  ];
}

/**
 * Source of `primitiveOf`, what JSON.stringify writes for a Number, String, or
 * Boolean object, or the object itself; a BigInt object is a BigInt, written
 * as text like one. As in JSON.stringify, the internal slot tells, so an object
 * that only inherits from Number.prototype is a plain object, and one made in
 * another realm, which instanceof cannot tell, is still unwrapped. `slotKind`
 * asks each valueOf in turn, and each throws on an object without its slot.
 * An object is asked only when its prototype chain holds such a prototype,
 * which owns a `valueOf` and holds the slot itself, as Number.prototype does,
 * or is BigInt.prototype. Each prototype is looked at once per hit, without
 * running a getter; a Proxy is asked for its prototype once here, and once
 * more when `for...in` lists its properties.
 */
function buildPrimitiveOf(): readonly string[] {
  return [
    "const slotKind = (item) => {",
    "try { numbers.prototype.valueOf.call(item); return 0; } catch {}",
    "try { text.prototype.valueOf.call(item); return 1; } catch {}",
    "try { booleans.prototype.valueOf.call(item); return 2; } catch {}",
    "try { bigInts.prototype.valueOf.call(item); return 3; } catch {}",
    "return -1;",
    "};",
    "let wrapperPrototypes;",
    "const isWrapperPrototype = (link) => {",
    "wrapperPrototypes ??= new maps([[objects.prototype, false], [list.prototype, false]]);",
    "let verdict = wrapperPrototypes.get(link);",
    "if (verdict === void 0) {",
    "verdict = objects.prototype.hasOwnProperty.call(link, \"valueOf\") &&",
    "(slotKind(link) >= 0 || objects.getOwnPropertyDescriptor(link, symbols.toStringTag)?.value === \"BigInt\");",
    "wrapperPrototypes.set(link, verdict);",
    "}",
    "return verdict;",
    "};",
    "const primitiveOf = (item) => {",
    "let link = objects.getPrototypeOf(item);",
    "while (link !== null && !isWrapperPrototype(link)) { link = objects.getPrototypeOf(link); }",
    "if (link === null) { return item; }",
    "const kind = slotKind(item);",
    // ToNumber and ToString, as JSON.stringify, go through valueOf and
    // toString; a Boolean object is written as its slot.
    "if (kind === 0) { return numbers(item); }",
    "if (kind === 1) { return text(item); }",
    "if (kind === 2) { return booleans.prototype.valueOf.call(item); }",
    "return kind === 3 ? bigInts.prototype.valueOf.call(item) : item;",
    "};",
  ];
}

/** Source of `write`, which writes one value that JSON can hold. */
function buildValueWriter(): readonly string[] {
  return [
    "const write = (item) => {",
    "if (item === null) { emit(\"null\"); return; }",
    "const type = typeof item;",
    "if (type === \"object\") {",
    "const primitive = primitiveOf(item);",
    "if (primitive !== item) { write(primitive); return; }",
    "}",
    "if (type === \"string\") { emitString(item); return; }",
    "if (type === \"boolean\") { emit(item ? \"true\" : \"false\"); return; }",
    "if (type === \"number\") {",
    "emit(numbers.isFinite(item) && !(item === 0 && 1 / item < 0) ? text(item) : json.stringify(numberText(item)));",
    "return;",
    "}",
    "if (type === \"bigint\") { emitString(bigIntText(item)); return; }",
    "if (ancestors.includes(item)) { emitString(\"[Circular]\"); return; }",
    // Each level costs a few stack frames, and a breakpoint may sit deep
    // already: past this depth, no real value goes on.
    `if (ancestors.length >= ${MAX_RENDER_DEPTH.toString()}) { emitString("[Too deep]"); return; }`,
    "ancestors.push(item);",
    "if (list.isArray(item)) { writeArray(item); }",
    "else if (buffers.isView(item) && typeof item.length === \"number\") { writeTyped(item); }",
    "else { writeObject(item); }",
    "ancestors.pop();",
    "};",
  ];
}

/**
 * Source of the writers of arrays, typed arrays, and objects. Each stops as
 * soon as nothing more can show; a typed array is written as JSON.stringify
 * writes it, as an object keyed by index.
 */
function buildContainerWriters(): readonly string[] {
  return [
    "const writeArray = (array) => {",
    "emit(\"[\");",
    "for (let i = 0; i < array.length && room > 0; i += 1) {",
    "if (i > 0) { emit(\",\"); }",
    // The separator may have used up the budget: then the element cannot show,
    // and it is not read.
    "if (room <= 0) { break; }",
    "const element = resolve(array[i], text(i));",
    "if (writable(element)) { write(element); } else { emit(\"null\"); }",
    "}",
    "emit(\"]\");",
    "};",
    "const writeTyped = (typed) => {",
    "emit(\"{\");",
    "let i = 0;",
    "for (; i < typed.length && room > 0; i += 1) {",
    "emit((i > 0 ? \",\" : \"\") + json.stringify(text(i)) + \":\");",
    "if (room <= 0) { break; }",
    "write(resolve(typed[i], text(i)));",
    "}",
    // Named properties follow the elements, as in JSON.stringify. Listing them
    // lists every element again, so only once all the elements have fitted.
    "if (i === typed.length && room > 0) {",
    "writeMembers(typed, typed.length === 0, (name) => text(numbers(name)) === name && numbers(name) < typed.length);",
    "}",
    "emit(\"}\");",
    "};",
    "const owns = objects.prototype.hasOwnProperty;",
    "const writeMembers = (object, first, skip) => {",
    "for (const name in object) {",
    "if (room <= 0) { break; }",
    "if (!owns.call(object, name) || skip(name)) { continue; }",
    "const quoted = json.stringify(name.length > room ? name.slice(0, room) : name);",
    // A name that uses up the budget leaves no room for its value, so the
    // value is not read: the descriptor tells, without running a getter or
    // toJSON, whether JSON.stringify would write the property at all.
    "if ((first ? 0 : 1) + quoted.length + 1 >= room) {",
    "const described = objects.getOwnPropertyDescriptor(object, name);",
    "if (described !== void 0 && \"value\" in described && !writable(described.value)) { continue; }",
    "emit((first ? \"\" : \",\") + quoted);",
    "break;",
    "}",
    "const member = resolve(object[name], name);",
    "if (!writable(member)) { continue; }",
    "emit((first ? \"\" : \",\") + quoted + \":\");",
    "first = false;",
    "write(member);",
    "}",
    "};",
    "const writeObject = (object) => {",
    "emit(\"{\");",
    "writeMembers(object, true, () => false);",
    "emit(\"}\");",
    "};",
  ];
}

/**
 * The rendering budget, as source text: how many characters may be written.
 * Writing stops once the text is one character longer than the limit, so the
 * text kept after the cut is complete, and a value longer than the limit is
 * still seen as cut. Without a limit there is no budget (`1 / 0`, which no
 * local name can shadow, unlike `Infinity`).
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
  const limit = options.maxValueLength;
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
    throw new CfInspectorError(
      "INVALID_ARGUMENT",
      `Invalid maxValueLength: ${String(limit)} — expected a positive integer`,
    );
  }
  const bindingName = options.bindingName ?? LOGPOINT_BINDING_NAME;
  const guards: string[] = [];
  if (options.hitCount !== undefined) {
    guards.push(buildHitCountGate(LOGPOINT_HIT_COUNTERS, options.counterKey ?? sentinel, options.hitCount));
  }
  const userPredicate = options.predicate?.trim();
  if (userPredicate !== undefined && userPredicate.length > 0) {
    guards.push(buildPredicateGuard(sentinel, bindingName, userPredicate, limit));
  }
  const reporter = buildReporter(sentinel, bindingName, limit);
  const report = `${reporter}(() => ${embedUserCode(expression)})`;
  return guards.length === 0 ? report : `${guards.join(" && ")} ? ${report} : false`;
}

export function generateSentinel(): string {
  return `${SENTINEL_PREFIX}${randomBytes(8).toString("hex")}${SENTINEL_SUFFIX}`;
}

export { SENTINEL_PREFIX };
