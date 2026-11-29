import { performance } from "node:perf_hooks";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import type { InspectorSession } from "../../src/inspector/index.js";
import { internalsForTesting, streamLogpoint } from "../../src/logpoint/index.js";
import type { BreakpointLocation } from "../../src/types.js";

import { evaluateInFrame } from "./frameEvaluation.js";

const { buildLogpointCondition, parseLogEvent, generateSentinel, SENTINEL_PREFIX } = internalsForTesting;

describe("buildLogpointCondition", () => {
  const sentinel = "__CFI_LOG_abc__";

  function payloadsOf(condition: string, ticks: readonly number[] = [1]): readonly Record<string, unknown>[] {
    return evaluateInFrame(condition, ticks).payloads.map((payload) => JSON.parse(payload) as Record<string, unknown>);
  }

  it("never pauses: the generated condition always evaluates to false", () => {
    const evaluation = evaluateInFrame(buildLogpointCondition(sentinel, "k"), [1, 2]);
    expect(evaluation.results).toEqual([false, false]);
    expect(evaluation.payloads).toHaveLength(2);
  });

  it("evaluates the expression against the frame's receiver, arguments, and short local names", () => {
    const expression = "JSON.stringify([this.name, arguments.length, arguments[0], r.statusCode, s, v, m, read, payload, value, error, hits, key, globalObject])";
    const [event] = payloadsOf(buildLogpointCondition(sentinel, expression), [3]);
    expect(event).toMatchObject({ s: sentinel });
    expect(JSON.parse(String(event?.["v"]))).toEqual([
      "frame-receiver", 2, 3, 200, "local-s", "local-v", 7,
      "local-read", "local-payload", "local-value", "local-error", "local-hits", "local-key",
      "local-globalObject",
    ]);
    expect(typeof event?.["t"]).toBe("number");
  });

  it("tags every value with its type so a string is never mistaken for JSON", () => {
    expect(payloadsOf(buildLogpointCondition(sentinel, "\"1.50\""))[0]).toMatchObject({ v: "1.50", k: "string" });
    expect(payloadsOf(buildLogpointCondition(sentinel, "1.5"))[0]).toMatchObject({ v: "1.5", k: "number" });
    expect(payloadsOf(buildLogpointCondition(sentinel, "undefined"))[0]).toMatchObject({ v: "undefined", k: "undefined" });
    expect(payloadsOf(buildLogpointCondition(sentinel, "5n"))[0]).toMatchObject({ v: "5n", k: "bigint" });
    expect(payloadsOf(buildLogpointCondition(sentinel, "Symbol(\"tag\")"))[0]).toMatchObject({ v: "Symbol(tag)", k: "symbol" });
    expect(payloadsOf(buildLogpointCondition(sentinel, "null"))[0]).toMatchObject({ v: "null", k: "object" });
  });

  it("cuts a long value to the limit inside the inspectee and reports its full length", () => {
    const [cut] = payloadsOf(buildLogpointCondition(sentinel, "s", { maxValueLength: 3 }));
    expect(cut).toMatchObject({ v: "loc", k: "string", n: 7 });
    const [whole] = payloadsOf(buildLogpointCondition(sentinel, "s", { maxValueLength: 7 }));
    expect(whole).toMatchObject({ v: "local-s", k: "string" });
    expect(whole?.["n"]).toBeUndefined();
  });

  it("sends strings as-is and other values as JSON text", () => {
    expect(payloadsOf(buildLogpointCondition(sentinel, "s"))[0]?.["v"]).toBe("local-s");
    expect(payloadsOf(buildLogpointCondition(sentinel, "r"))[0]?.["v"]).toBe('{"statusCode":200}');
    expect(payloadsOf(buildLogpointCondition(sentinel, "m"))[0]?.["v"]).toBe("7");
  });

  it("reports a throwing expression through an explicit error field", () => {
    const [event] = payloadsOf(buildLogpointCondition(sentinel, "r.missing.deep"));
    expect(event?.["v"]).toBeUndefined();
    expect(String(event?.["e"])).toContain("Cannot read properties of undefined");
  });

  it("reports a value that cannot be serialized as an error instead of throwing out of the condition", () => {
    const throwing = "({ get boom() { throw new Error(\"getter failed\"); } })";
    const evaluation = evaluateInFrame(buildLogpointCondition(sentinel, throwing));
    expect(evaluation.results).toEqual([false]);
    const event = JSON.parse(evaluation.payloads[0] ?? "{}") as Record<string, unknown>;
    expect(String(event["e"])).toContain("getter failed");
  });

  it("renders the numbers that JSON cannot hold as JavaScript prints them", () => {
    for (const [expression, text] of [["0 / 0", "NaN"], ["1 / 0", "Infinity"], ["-1 / 0", "-Infinity"], ["-0", "-0"], ["1.5", "1.5"]]) {
      expect(payloadsOf(buildLogpointCondition(sentinel, expression ?? ""))[0], expression).toMatchObject({ v: text, k: "number" });
    }
  });

  it("renders BigInt values inside objects and marks circular references", () => {
    expect(payloadsOf(buildLogpointCondition(sentinel, "({ id: 5n, list: [1n] })"))[0])
      .toMatchObject({ v: '{"id":"5n","list":["1n"]}', k: "object" });
    const circular = "(() => { const loop = { name: \"a\" }; loop.self = loop; return loop; })()";
    expect(payloadsOf(buildLogpointCondition(sentinel, circular))[0])
      .toMatchObject({ v: '{"name":"a","self":"[Circular]"}', k: "object" });
    // A value reached twice, but not through itself, is not circular.
    const shared = "(() => { const shared = { x: 1n }; return { a: shared, b: [shared] }; })()";
    expect(payloadsOf(buildLogpointCondition(sentinel, shared))[0])
      .toMatchObject({ v: '{"a":{"x":"1n"},"b":[{"x":"1n"}]}', k: "object" });
  });

  it("stops rendering a value with cycles soon after the value limit", () => {
    // Each node holds the same child twice, so the graph expands to 2^21
    // leaves; the cycle at the root sends it to the cycle-aware rendering.
    const graph = [
      "(() => {",
      "let node = { leaf: \"x\" };",
      "for (let i = 0; i < 21; i += 1) { node = { a: node, b: node }; }",
      "const root = { self: null, data: node };",
      "root.self = root;",
      "return root;",
      "})()",
    ].join(" ");
    const [event] = payloadsOf(buildLogpointCondition(sentinel, graph, { maxValueLength: 100 }));
    expect(String(event?.["v"])).toHaveLength(100);
    expect(String(event?.["v"]).startsWith("{\"self\":\"[Circular]\",\"data\":{\"a\":{\"a\":")).toBe(true);
    expect(Number(event?.["n"])).toBeLessThan(1_000);
  });

  it("stops rendering a large value without cycles soon after the value limit", () => {
    // Shared references only: plain JSON would expand all 2^21 leaves on every hit.
    const graph = [
      "(() => {",
      "let node = { leaf: \"x\" };",
      "for (let i = 0; i < 21; i += 1) { node = { a: node, b: node }; }",
      "return { data: node };",
      "})()",
    ].join(" ");
    const [event] = payloadsOf(buildLogpointCondition(sentinel, graph, { maxValueLength: 100 }));
    expect(String(event?.["v"])).toHaveLength(100);
    expect(String(event?.["v"]).startsWith("{\"data\":{\"a\":{\"a\":")).toBe(true);
    expect(Number(event?.["n"])).toBeLessThan(1_000);
  });

  it("cuts a long string inside a value before it is serialized", () => {
    const [event] = payloadsOf(buildLogpointCondition(sentinel, "({ body: \"x\".repeat(1_000_000), id: 7 })", {
      maxValueLength: 100,
    }));
    expect(String(event?.["v"])).toBe(`{"body":"${"x".repeat(91)}`);
    expect(Number(event?.["n"])).toBeLessThan(1_000);
  });

  it("renders only the head of a long or sparse array", () => {
    const sparse = "(() => { const list = []; list[5_000_000] = 1; return { list }; })()";
    const [event] = payloadsOf(buildLogpointCondition(sentinel, sparse, { maxValueLength: 100 }));
    expect(String(event?.["v"])).toBe(`{"list":[${"null,".repeat(18)}n`);
    expect(Number(event?.["n"])).toBeLessThan(1_000);
    const typed = "({ bytes: new Uint8Array(5_000_000) })";
    const [bytes] = payloadsOf(buildLogpointCondition(sentinel, typed, { maxValueLength: 40 }));
    expect(String(bytes?.["v"])).toBe("{\"bytes\":{\"0\":0,\"1\":0,\"2\":0,\"3\":0,\"4\":0,");
    expect(Number(bytes?.["n"])).toBeLessThan(1_000);
  });

  it("reads only the properties of a large object that can still show", () => {
    const wide = [
      "(() => {",
      "const wide = {};",
      "for (let i = 0; i < 20000; i += 1) {",
      "Object.defineProperty(wide, \"k\" + i, { enumerable: true, get() { globalThis.__reads += 1; return i; } });",
      "}",
      "globalThis.__reads = 0;",
      "return { wide };",
      "})()",
    ].join(" ");
    const evaluation = evaluateInFrame(`${buildLogpointCondition(sentinel, wide, { maxValueLength: 100 })} || globalThis.__reads`);
    expect(evaluation.results[0]).toBeLessThan(200);
    const event = JSON.parse(evaluation.payloads[0] ?? "{}") as Record<string, unknown>;
    expect(String(event["v"]).startsWith("{\"wide\":{\"k0\":0,\"k1\":1,")).toBe(true);
  });

  it("cuts a long property name before it is serialized", () => {
    const named = "(() => { const o = {}; o[\"k\".repeat(1_000_000)] = 1; return o; })()";
    const [event] = payloadsOf(buildLogpointCondition(sentinel, named, { maxValueLength: 100 }));
    expect(String(event?.["v"])).toBe(`{"${"k".repeat(98)}`);
    expect(Number(event?.["n"])).toBeLessThan(1_000);
  });

  it("does not run the getter of a property whose name alone uses up the budget", () => {
    const named = [
      "(() => {",
      "globalThis.__reads = 0;",
      "const o = { a: 1 };",
      "Object.defineProperty(o, \"k\".repeat(200), { enumerable: true, get() { globalThis.__reads += 1; return 2; } });",
      "return o;",
      "})()",
    ].join(" ");
    const evaluation = evaluateInFrame(`${buildLogpointCondition(sentinel, named, { maxValueLength: 100 })} || globalThis.__reads`);
    expect(evaluation.results).toEqual([0]);
    const event = JSON.parse(evaluation.payloads[0] ?? "{}") as Record<string, unknown>;
    expect(event["v"]).toBe(`{"a":1,"${"k".repeat(92)}`);
  });

  it("does not read an array element once the separator before it used up the budget", () => {
    const list = [
      "(() => {",
      "globalThis.__reads = 0;",
      "const list = [1, 0];",
      "Object.defineProperty(list, 1, { enumerable: true, get() { globalThis.__reads += 1; return 2; } });",
      "return list;",
      "})()",
    ].join(" ");
    // "[1," uses all three characters of a limit of two plus one.
    const evaluation = evaluateInFrame(`${buildLogpointCondition(sentinel, list, { maxValueLength: 2 })} || globalThis.__reads`);
    expect(evaluation.results).toEqual([0]);
    expect((JSON.parse(evaluation.payloads[0] ?? "{}") as Record<string, unknown>)["v"]).toBe("[1");
  });

  it("still leaves out a property with a long name whose value JSON leaves out", () => {
    const skipped = "(() => { const o = {}; o[\"k\".repeat(200)] = undefined; o.b = 1; return o; })()";
    expect(payloadsOf(buildLogpointCondition(sentinel, skipped, { maxValueLength: 100 }))[0]).toMatchObject({ v: "{\"b\":1}" });
  });

  it("cuts a long string after a property name whose escaped form used up the budget", () => {
    const escaped = "(() => { const o = {}; o[\"\\u0001\".repeat(10)] = \"x\".repeat(1_000_000); return o; })()";
    const [event] = payloadsOf(buildLogpointCondition(sentinel, escaped, { maxValueLength: 20 }));
    expect(String(event?.["v"])).toBe(`{"${"\\u0001".repeat(3)}`);
    expect(Number(event?.["n"])).toBeLessThan(1_000);
  });

  it("does not turn a BigInt with far more digits than the limit into text", () => {
    // Formatting a million-bit BigInt in decimal takes tens of milliseconds.
    expect(payloadsOf(buildLogpointCondition(sentinel, "({ big: 2n ** 1_000_000n, small: -42n })", { maxValueLength: 100 }))[0])
      .toMatchObject({ v: "{\"big\":\"[BigInt of more than 400 digits]\",\"small\":\"-42n\"}" });
    expect(payloadsOf(buildLogpointCondition(sentinel, "-(2n ** 1_000_000n)", { maxValueLength: 100 }))[0])
      .toMatchObject({ v: "[BigInt of more than 400 digits]", k: "bigint" });
    expect(payloadsOf(buildLogpointCondition(sentinel, "10n ** 100n", { maxValueLength: 100 }))[0])
      .toMatchObject({ v: `1${"0".repeat(99)}`, n: 102 });
  });

  it("tells a short BigInt from a huge one at a cost that does not grow with the limit", () => {
    // The bound used to be 10n ** (4 * limit), built on every hit: seconds for a large limit.
    const started = performance.now();
    expect(payloadsOf(buildLogpointCondition(sentinel, "({ id: 1n })", { maxValueLength: 20_000_000 }))[0])
      .toMatchObject({ v: "{\"id\":\"1n\"}" });
    expect(performance.now() - started).toBeLessThan(500);
    // With a limit of 40 the bound is 2n ** 532n, so a value described has more
    // than the 160 digits it says: 2n ** 532n has 161.
    const render = (expression: string): unknown =>
      payloadsOf(buildLogpointCondition(sentinel, expression, { maxValueLength: 40 }))[0]?.["v"];
    expect(render("2n ** 532n - 1n")).toBe((2n ** 532n - 1n).toString().slice(0, 40));
    expect(render("-(2n ** 532n)")).toBe((-(2n ** 532n)).toString().slice(0, 40));
    expect(render("2n ** 532n")).toBe("[BigInt of more than 160 digits]");
    expect(render("-(2n ** 532n) - 1n")).toBe("[BigInt of more than 160 digits]");
    // A limit no BigInt can reach still writes the digits.
    expect(payloadsOf(buildLogpointCondition(sentinel, "-12n", { maxValueLength: 1e17 }))[0])
      .toMatchObject({ v: "-12n", k: "bigint" });
  });

  it("copies only the bytes of a Buffer that can show, instead of calling its toJSON", () => {
    // A stand-in for Node's Buffer, whose toJSON copies every byte first.
    const buffer = [
      "(() => {",
      "globalThis.__toJSONCalls = 0;",
      "globalThis.Buffer = class Buffer extends Uint8Array {",
      "toJSON() { globalThis.__toJSONCalls += 1; return { type: \"Buffer\", data: Array.from(this) }; }",
      "};",
      "return { payload: new globalThis.Buffer(1_000_000) };",
      "})()",
    ].join(" ");
    const evaluation = evaluateInFrame(`${buildLogpointCondition(sentinel, buffer, { maxValueLength: 40 })} || globalThis.__toJSONCalls`);
    expect(evaluation.results).toEqual([0]);
    const event = JSON.parse(evaluation.payloads[0] ?? "{}") as Record<string, unknown>;
    expect(event["v"]).toBe("{\"payload\":{\"type\":\"Buffer\",\"data\":[0,0,");
    expect(Number(event["n"])).toBeLessThan(1_000);
  });

  it("renders ordinary values exactly as JSON.stringify does", () => {
    const cases = [
      "({ b: 1, a: [1, \"two\", null, true], 2: \"two\", 1: \"one\", nested: { deep: { x: 0.1 } } })",
      "({ when: new Date(0), skip: undefined, fn() { return 1; }, sym: Symbol(\"s\"), list: [undefined, () => 1, Symbol(\"t\")] })",
      "({ custom: { toJSON(key) { return \"key:\" + key; } }, boxed: [new Number(3), new String(\"s\"), new Boolean(false)] })",
      "(() => { const sparse = [1]; sparse[3] = 4; return { sparse, typed: new Uint8Array([1, 2]), map: new Map([[1, 2]]) }; })()",
      "(() => { const bare = Object.create(null); bare.z = 1; bare.y = \"é\\n\\u0001😀\"; return [bare, {}, [], \"\"]; })()",
      "(() => { class Point { constructor() { this.x = 1; } get y() { return 2; } } return new Point(); })()",
      "(() => { const tagged = [1, 2]; tagged.extra = 3; return { tagged, error: new Error(\"boom\") }; })()",
      "({ fn: Object.assign(() => 1, { toJSON(key) { return \"custom:\" + key; } }) })",
      "Object.assign(() => 1, { toJSON() { return 7; } })",
      "(() => { const bytes = new Uint8Array([1, 2]); bytes.note = \"x\"; bytes[\"07\"] = \"keyed\"; return { bytes }; })()",
      "true",
      "null",
    ];
    for (const expression of cases) {
      const expected = JSON.stringify(runInNewContext(expression) as unknown);
      expect(payloadsOf(buildLogpointCondition(sentinel, expression))[0]?.["v"], expression).toBe(expected);
    }
  });

  it("keeps NaN, infinities, and -0 inside a value as text", () => {
    const special = "({ a: 0 / 0, b: 1 / 0, c: -1 / 0, d: -0, e: [0 / 0], f: 1.5, g: 0 })";
    expect(payloadsOf(buildLogpointCondition(sentinel, special, { maxValueLength: 1_000 }))[0]).toMatchObject({
      v: "{\"a\":\"NaN\",\"b\":\"Infinity\",\"c\":\"-Infinity\",\"d\":\"-0\",\"e\":[\"NaN\"],\"f\":1.5,\"g\":0}",
      k: "object",
    });
  });

  it("keeps an own property named __proto__ of a large object", () => {
    const tricky = "(() => { const o = JSON.parse('{\"__proto__\":1,\"b\":2,\"c\":3}'); return o; })()";
    expect(payloadsOf(buildLogpointCondition(sentinel, tricky, { maxValueLength: 1 }))[0]).toMatchObject({ v: "{" });
    expect(payloadsOf(buildLogpointCondition(sentinel, tricky, { maxValueLength: 12 }))[0])
      .toMatchObject({ v: "{\"__proto__\"" });
  });

  it("still marks a reference back to an array that was cut to its head", () => {
    const loop = "(() => { const list = [1, 2, 3, 4, 5, 6, 7, 8, 9]; list[0] = list; return list; })()";
    const [event] = payloadsOf(buildLogpointCondition(sentinel, loop, { maxValueLength: 12 }));
    expect(String(event?.["v"])).toBe("[\"[Circular]");
  });

  it("calls a getter of the value once", () => {
    const counted = "(() => { globalThis.__getterCalls = 0; return { get id() { globalThis.__getterCalls += 1; return 7n; } }; })()";
    const evaluation = evaluateInFrame(`${buildLogpointCondition(sentinel, counted)} || globalThis.__getterCalls`);
    expect(evaluation.results).toEqual([1]);
  });

  it("cuts a long error message inside the inspectee and reports its full length", () => {
    const [event] = payloadsOf(buildLogpointCondition(sentinel, "(() => { throw new Error(\"x\".repeat(50)); })()", {
      maxValueLength: 10,
    }));
    expect(event).toMatchObject({ e: "xxxxxxxxxx", n: 50 });
  });

  it("keeps reporting when the frame has locals named JSON, Date, or String", () => {
    const value = evaluateInFrame(buildLogpointCondition(sentinel, "m"), [1], { shadowBuiltins: true });
    expect(value.payloads.map((payload) => (JSON.parse(payload) as Record<string, unknown>)["v"])).toEqual(["7"]);
    const failure = evaluateInFrame(buildLogpointCondition(sentinel, "r.missing.deep"), [1], { shadowBuiltins: true });
    expect(failure.results).toEqual([false]);
    expect(String((JSON.parse(failure.payloads[0] ?? "{}") as Record<string, unknown>)["e"]))
      .toContain("Cannot read properties of undefined");
  });

  it("leaves out what JSON leaves out when the frame has a local named undefined", () => {
    const shadowed = (expression: string): Record<string, unknown> => JSON.parse(
      evaluateInFrame(buildLogpointCondition(sentinel, expression, { maxValueLength: 100 }), [1], { shadowBuiltins: true })
        .payloads[0] ?? "{}",
    ) as Record<string, unknown>;
    expect(shadowed("({ a: void 0, b: 1, c: [void 0] })")).toMatchObject({ v: "{\"b\":1,\"c\":[null]}" });
    expect(shadowed("void 0")).toMatchObject({ v: "undefined", k: "undefined" });
  });

  it("writes a Number, String, or Boolean object as its value, as JSON does, whatever its realm", () => {
    // Made in this realm, so foreign to the frame's: instanceof cannot tell them.
    const globals = { foreignNumber: Object(3), foreignString: Object("ab"), foreignBoolean: Object(false) };
    const foreign = evaluateInFrame(
      buildLogpointCondition(sentinel, "({ n: foreignNumber, s: foreignString, b: foreignBoolean })"),
      [1],
      { globals },
    );
    expect(JSON.parse(foreign.payloads[0] ?? "{}")).toMatchObject({ v: "{\"n\":3,\"s\":\"ab\",\"b\":false}" });
    // No internal slot, so JSON.stringify writes them as plain objects.
    const lookalikes = "({ n: Object.create(Number.prototype), s: Object.create(String.prototype), b: Object.create(Boolean.prototype) })";
    expect(payloadsOf(buildLogpointCondition(sentinel, lookalikes))[0]).toMatchObject({ v: "{\"n\":{},\"s\":{},\"b\":{}}" });
    expect(payloadsOf(buildLogpointCondition(sentinel, "Object.create(Number.prototype)"))[0])
      .toMatchObject({ v: "{}", k: "object" });
    // As JSON.stringify: a Number or String object goes through its valueOf or
    // toString, a Boolean object does not.
    const overridden = [
      "(() => {",
      "class Money extends Number { valueOf() { return 42; } }",
      "class Label extends String { toString() { return \"x\"; } }",
      "class Flag extends Boolean { valueOf() { return true; } }",
      "return { n: new Money(5), s: new Label(\"ab\"), b: new Flag(false) };",
      "})()",
    ].join(" ");
    expect(payloadsOf(buildLogpointCondition(sentinel, overridden))[0]).toMatchObject({ v: "{\"n\":42,\"s\":\"x\",\"b\":false}" });
  });

  it("writes a BigInt object as a BigInt", () => {
    expect(payloadsOf(buildLogpointCondition(sentinel, "({ a: Object(1n), b: [Object(-5n)] })"))[0])
      .toMatchObject({ v: "{\"a\":\"1n\",\"b\":[\"-5n\"]}" });
  });

  it("asks a Proxy for its prototype as seldom as it can", () => {
    const counted = [
      "(() => {",
      "globalThis.__protoCalls = 0;",
      "return new Proxy({ a: 1 }, { getPrototypeOf(target) { globalThis.__protoCalls += 1; return Object.getPrototypeOf(target); } });",
      "})()",
    ].join(" ");
    const evaluation = evaluateInFrame(`${buildLogpointCondition(sentinel, counted)} || globalThis.__protoCalls`);
    expect(JSON.parse(evaluation.payloads[0] ?? "{}")).toMatchObject({ v: "{\"a\":1}" });
    // Five before: four instanceof checks and one more look.
    expect(evaluation.results[0]).toBeLessThanOrEqual(2);
  });

  it("stops at a depth no real value reaches instead of overflowing the stack", () => {
    const deep = "(() => { let o = {}; for (let i = 0; i < 3000; i += 1) { o = { o }; } return o; })()";
    const [event] = payloadsOf(buildLogpointCondition(sentinel, deep, { maxValueLength: 1_000_000 }));
    expect(event).not.toHaveProperty("e");
    expect(String(event?.["v"])).toContain("\"[Too deep]\"");
  });

  it("writes objects of another realm about as fast as those of the frame's", () => {
    const condition = buildLogpointCondition(sentinel, "rows", { maxValueLength: 131_072 });
    const fastest = (globals: Record<string, unknown>, setup: string): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now();
        evaluateInFrame(`${setup}; ${condition}`, [1], { globals });
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    const rowsOfThisRealm = Array.from({ length: 20_000 }, (_, id) => ({ id }));
    const own = fastest({}, "var rows = Array.from({ length: 20000 }, (_, id) => ({ id }))");
    const foreign = fastest({ rows: rowsOfThisRealm }, "void 0");
    // Telling them from Number, String, or Boolean objects took three thrown
    // errors per object of another realm: about 28 times as long.
    expect(foreign / own).toBeLessThan(5);
    // Each with a prototype of its own, which the cache per prototype cannot help.
    const ownShapes = fastest({}, "var rows = Array.from({ length: 20000 }, (_, id) => Object.assign(Object.create({ id }), { id }))");
    const foreignShapes = fastest({
      rows: Array.from({ length: 20_000 }, (_, id) => Object.assign(Object.create({ id }) as object, { id })),
    }, "void 0");
    expect(foreignShapes / ownShapes).toBeLessThan(5);
  });

  it("keeps reporting when the frame has a local named globalThis", () => {
    const evaluation = evaluateInFrame(buildLogpointCondition(sentinel, "m"), [1], { shadowGlobalThis: true });
    expect(evaluation.results).toEqual([false]);
    expect(evaluation.payloads.map((payload) => (JSON.parse(payload) as Record<string, unknown>)["v"])).toEqual(["7"]);
  });

  it("keeps counting hits when the frame has a local named globalThis", () => {
    const condition = buildLogpointCondition(sentinel, "k", { hitCount: 2, counterKey: "k1" });
    const evaluation = evaluateInFrame(condition, [1, 2, 3], { shadowGlobalThis: true });
    expect(evaluation.payloads.map((payload) => (JSON.parse(payload) as Record<string, unknown>)["v"]))
      .toEqual(["2", "3"]);
    expect(evaluation.globals["__CFI_LOG_HITS"]).toEqual({ k1: 3 });
  });

  it("falls back to globalThis when the generated code runs as strict code", () => {
    const condition = buildLogpointCondition(sentinel, "k", { hitCount: 2, counterKey: "k1" });
    const evaluation = evaluateInFrame(condition, [1, 2], { strict: true });
    expect(evaluation.payloads.map((payload) => (JSON.parse(payload) as Record<string, unknown>)["v"])).toEqual(["2"]);
    expect(evaluation.globals["__CFI_LOG_HITS"]).toEqual({ k1: 2 });
  });

  it("embeds the sentinel as a JSON string literal", () => {
    const [event] = payloadsOf(buildLogpointCondition('a"b\\c', "m"));
    expect(event?.["s"]).toBe('a"b\\c');
  });

  it("delivers through a custom binding name when one is supplied", () => {
    const condition = buildLogpointCondition(sentinel, "m", { bindingName: "__customBinding" });
    const evaluation = evaluateInFrame(condition, [1], "__customBinding");
    expect(evaluation.payloads).toHaveLength(1);
  });

  it("evaluates the predicate against the paused frame", () => {
    const condition = buildLogpointCondition(sentinel, "k", {
      predicate: "this.name === \"frame-receiver\" && arguments[0] === 2 && m === 7",
    });
    expect(payloadsOf(condition, [1, 2, 3]).map((event) => event["v"])).toEqual(["2"]);
  });

  it("starts emitting once the hit count is reached and counts every hit", () => {
    const condition = buildLogpointCondition(sentinel, "k", { hitCount: 3, counterKey: "k1" });
    const evaluation = evaluateInFrame(condition, [1, 2, 3, 4]);
    expect(evaluation.payloads.map((payload) => (JSON.parse(payload) as Record<string, unknown>)["v"]))
      .toEqual(["3", "4"]);
    expect(evaluation.globals["__CFI_LOG_HITS"]).toEqual({ k1: 4 });
  });

  it("composes the hit count and the predicate with logical AND", () => {
    const condition = buildLogpointCondition(sentinel, "k", {
      hitCount: 2,
      counterKey: "k1",
      predicate: "k % 2 === 1",
    });
    expect(payloadsOf(condition, [1, 2, 3, 4, 5]).map((event) => event["v"])).toEqual(["3", "5"]);
  });

  it("reports a predicate that throws as an error event, instead of a silent gap", () => {
    const condition = buildLogpointCondition(sentinel, "k", { predicate: "k > 1 && missing.deeper" });
    const events = payloadsOf(condition, [1, 2]);
    expect(events.map((event) => event["v"])).toEqual([undefined]);
    expect(events).toHaveLength(1);
    expect(String(events[0]?.["e"])).toMatch(/^--condition threw: .*missing/u);
  });

  it("cuts the error of a predicate that throws to the value length limit", () => {
    const condition = buildLogpointCondition(sentinel, "k", {
      predicate: "(() => { throw new Error(\"x\".repeat(500)); })()",
      maxValueLength: 50,
    });
    const events = payloadsOf(condition, [1]);
    expect(String(events[0]?.["e"])).toHaveLength(50);
    expect(events[0]?.["n"]).toBe("--condition threw: ".length + 500);
  });

  it("keeps working when the expression and predicate end with a line comment", () => {
    const condition = buildLogpointCondition(sentinel, "m // the local m", { predicate: "k > 0 // any tick" });
    expect(payloadsOf(condition).map((event) => event["v"])).toEqual(["7"]);
  });

  it("ignores an empty predicate string and produces the same condition as no options", () => {
    const cond = buildLogpointCondition(sentinel, "user.id", { predicate: "   " });
    expect(cond).toBe(buildLogpointCondition(sentinel, "user.id"));
  });
});

describe("generateSentinel", () => {
  it("produces unique values with the documented prefix and 16 hex chars", () => {
    const a = generateSentinel();
    const b = generateSentinel();
    expect(a).not.toBe(b);
    expect(a.startsWith(SENTINEL_PREFIX)).toBe(true);
    expect(a.endsWith("__")).toBe(true);
    const middle = a.slice(SENTINEL_PREFIX.length, -2);
    expect(middle).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("parseLogEvent", () => {
  const location: BreakpointLocation = { file: "src/handler.ts", line: 42 };
  const sentinel = "__CFI_LOG_test__";

  function payload(fields: Readonly<Record<string, unknown>>): string {
    return JSON.stringify({ s: sentinel, ...fields });
  }

  it("returns undefined when the sentinel does not match", () => {
    expect(parseLogEvent(JSON.stringify({ s: "other", v: "x" }), sentinel, location)).toBeUndefined();
  });

  it("returns undefined for a payload that is not a JSON object string", () => {
    expect(parseLogEvent(undefined, sentinel, location)).toBeUndefined();
    expect(parseLogEvent(42, sentinel, location)).toBeUndefined();
    expect(parseLogEvent("not json", sentinel, location)).toBeUndefined();
    expect(parseLogEvent("[1,2]", sentinel, location)).toBeUndefined();
    expect(parseLogEvent("null", sentinel, location)).toBeUndefined();
  });

  it("decodes a JSON-encoded primitive value and stamps the inspectee time", () => {
    const event = parseLogEvent(payload({ v: "42", t: 1_000_000 }), sentinel, location);
    expect(event?.value).toBe("42");
    expect(event?.at).toBe("src/handler.ts:42");
    expect(event?.ts).toBe(new Date(1_000_000).toISOString());
  });

  it("falls back to the local clock when the payload carries no usable time", () => {
    const before = Date.now();
    const event = parseLogEvent(payload({ v: "1", t: "soon" }), sentinel, location);
    expect(Date.parse(event?.ts ?? "")).toBeGreaterThanOrEqual(before);
  });

  it("keeps a string value exactly as the expression returned it", () => {
    for (const text of ['"hi"', "1.50", "9007199254740993", "12345678901234567890", "1e400", "null"]) {
      expect(parseLogEvent(payload({ v: text, k: "string" }), sentinel, location)).toMatchObject({
        value: text,
        raw: text,
        type: "string",
      });
    }
  });

  it("reports a non-string value as the inspectee rendered it, with its type and no raw copy", () => {
    const event = parseLogEvent(payload({ v: "undefined", k: "undefined" }), sentinel, location);
    expect(event).toMatchObject({ value: "undefined", type: "undefined" });
    expect(event?.raw).toBeUndefined();
  });

  it("takes the full length from the inspectee when it cut the value itself", () => {
    expect(parseLogEvent(payload({ v: "abcd", k: "string", n: 10 }), sentinel, location, 4)).toMatchObject({
      value: "abcd",
      truncated: true,
      originalLength: 10,
    });
  });

  it("preserves an unparseable raw payload as both value and raw", () => {
    const event = parseLogEvent(payload({ v: "not json" }), sentinel, location);
    expect(event?.value).toBe("not json");
    expect(event?.raw).toBe("not json");
  });

  it("keeps an undefined result as an empty raw value", () => {
    const event = parseLogEvent(payload({}), sentinel, location);
    expect(event?.value).toBe("");
    expect(event?.raw).toBe("");
  });

  it("surfaces an inspectee-side error from the explicit error field", () => {
    const event = parseLogEvent(payload({ e: "expression threw" }), sentinel, location);
    expect(event?.error).toBe("expression threw");
    expect(event?.value).toBeUndefined();
  });

  it("treats a value that merely starts with !err: as a value", () => {
    const event = parseLogEvent(payload({ v: "!err:not an error" }), sentinel, location);
    expect(event?.error).toBeUndefined();
    expect(event?.value).toBe("!err:not an error");
  });

  it("takes the full length of an error from the inspectee when it cut the message itself", () => {
    expect(parseLogEvent(payload({ e: "abcd", n: 50 }), sentinel, location, 4)).toMatchObject({
      error: "abcd",
      truncated: true,
      originalLength: 50,
    });
  });

  it("truncates long errors and values to the requested limit", () => {
    expect(parseLogEvent(payload({ e: "abcdef" }), sentinel, location, 3)).toMatchObject({
      error: "abc",
      truncated: true,
      originalLength: 6,
    });
    expect(parseLogEvent(payload({ v: "abcdef" }), sentinel, location, 3)).toMatchObject({
      value: "abc",
      truncated: true,
      originalLength: 6,
    });
  });

  it("passes the JSON text of an object through unchanged", () => {
    const event = parseLogEvent(payload({ v: '{"id":7,"name":"x"}', k: "object" }), sentinel, location);
    expect(event?.value).toBe('{"id":7,"name":"x"}');
    expect(event?.type).toBe("object");
    expect(event?.raw).toBeUndefined();
  });
});

describe("streamLogpoint", () => {
  const location: BreakpointLocation = { file: "src/handler.ts", line: 42 };

  function makeSession(): {
    session: InspectorSession;
    fire: (sentinel: string, value: string, bindingName?: string) => void;
    closeFn: () => void;
    sendCalls: { method: string; params: Record<string, unknown> }[];
  } {
    const sendCalls: { method: string; params: Record<string, unknown> }[] = [];
    const eventListeners = new Map<string, ((p: unknown) => void)[]>();
    let closeListener: (() => void) | undefined;
    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      sendCalls.push({ method, params });
      if (method === "Debugger.setBreakpointByUrl") {
        return { breakpointId: "bp-1", locations: [] };
      }
      if (method === "Debugger.removeBreakpoint") {
        return {};
      }
      return {};
    });
    const fire = (sentinel: string, value: string, bindingName = "__cfiLogpoint"): void => {
      const listeners = eventListeners.get("Runtime.bindingCalled") ?? [];
      for (const fn of listeners) {
        fn({
          name: bindingName,
          payload: JSON.stringify({ s: sentinel, t: 1_000, v: value }),
          executionContextId: 1,
        });
      }
    };
    const session: InspectorSession = {
      client: {
        send,
        on: (method: string, listener: (p: unknown) => void): (() => void) => {
          const list = eventListeners.get(method) ?? [];
          list.push(listener);
          eventListeners.set(method, list);
          return (): void => {
            const next = (eventListeners.get(method) ?? []).filter((l) => l !== listener);
            eventListeners.set(method, next);
          };
        },
        onClose: (listener: () => void): (() => void) => {
          closeListener = listener;
          return (): void => {
            closeListener = undefined;
          };
        },
      } as never,
      target: { id: "t", type: "node" } as never,
      scripts: new Map(),
      pauseBuffer: [],
      pauseWaitGate: { active: false },
      debuggerState: {},
      dispose: async (): Promise<void> => undefined,
    };
    return {
      session,
      fire,
      closeFn: (): void => {
        closeListener?.();
      },
      sendCalls,
    };
  }

  it("sets a breakpoint with the logpoint condition then forwards matching events", async () => {
    const { session, fire, sendCalls } = makeSession();
    const events: unknown[] = [];
    const stream = streamLogpoint(session, {
      location,
      expression: "user.id",
      durationMs: 50,
      onEvent: (event) => {
        events.push(event);
      },
    });
    // Yield the event loop so streamLogpoint completes its setBreakpoint await
    // chain before the test fires binding events.
    await new Promise<void>((r) => setImmediate(r));

    const methods = sendCalls.map((call) => call.method);
    expect(methods.indexOf("Runtime.addBinding")).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf("Runtime.addBinding")).toBeLessThan(methods.indexOf("Debugger.setBreakpointByUrl"));
    expect(sendCalls.find((c) => c.method === "Runtime.addBinding")?.params["name"]).toBe("__cfiLogpoint");
    const setCall = sendCalls.find((c) => c.method === "Debugger.setBreakpointByUrl");
    expect(setCall).toBeDefined();
    expect(setCall?.params["condition"]).toContain("user.id");
    expect(setCall?.params["condition"]).toContain("__CFI_LOG_");
    expect(setCall?.params["condition"]).not.toContain("console.log");

    const sentinel = /__CFI_LOG_[0-9a-f]+__/.exec(setCall?.params["condition"] as string)![0];
    // One matching event; another sentinel and another binding must be filtered out.
    fire(sentinel, "42");
    fire("not-our-sentinel", "xx");
    fire(sentinel, "other-binding", "__someoneElse");

    const result = await stream;
    expect(result.emitted).toBe(1);
    expect(result.stoppedReason).toBe("duration");
    expect(events).toHaveLength(1);
    expect((events[0] as { value: string }).value).toBe("42");

    const removeCall = sendCalls.find((c) => c.method === "Debugger.removeBreakpoint");
    expect(removeCall?.params["breakpointId"]).toBe("bp-1");
  });

  it("sends the breakpoint without waiting for the binding acknowledgement", async () => {
    const order: string[] = [];
    let acknowledgeBinding: () => void = (): void => undefined;
    const send = vi.fn(async (method: string): Promise<unknown> => {
      order.push(method);
      if (method === "Runtime.addBinding") {
        await Promise.race([
          new Promise<void>((resolveBinding) => {
            acknowledgeBinding = resolveBinding;
          }),
          new Promise<void>((resolveLate) => setTimeout(resolveLate, 300)),
        ]);
        order.push("binding acknowledged");
        return {};
      }
      if (method === "Debugger.setBreakpointByUrl") {
        acknowledgeBinding();
        return { breakpointId: "bp-1", locations: [] };
      }
      return {};
    });
    const session = {
      ...makeSession().session,
      client: {
        send,
        on: (): (() => void) => (): void => undefined,
        onClose: (): (() => void) => (): void => undefined,
      } as never,
    };
    const result = await streamLogpoint(session, {
      location,
      expression: "user.id",
      durationMs: 5,
      onEvent: (): void => undefined,
    });
    expect(result.stoppedReason).toBe("duration");
    expect(order.indexOf("Runtime.addBinding")).toBeLessThan(order.indexOf("Debugger.setBreakpointByUrl"));
    expect(order.indexOf("Debugger.setBreakpointByUrl")).toBeLessThan(order.indexOf("binding acknowledged"));
  });

  it("removes the breakpoint and rethrows when the binding cannot be added", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const listeners = new Map<string, number>();
    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      calls.push({ method, params });
      if (method === "Runtime.addBinding") {
        throw new Error("bindings unsupported");
      }
      if (method === "Debugger.setBreakpointByUrl") {
        return { breakpointId: "bp-9", locations: [] };
      }
      return {};
    });
    const session = {
      ...makeSession().session,
      client: {
        send,
        on: (method: string): (() => void) => {
          listeners.set(method, (listeners.get(method) ?? 0) + 1);
          return (): void => {
            listeners.set(method, (listeners.get(method) ?? 1) - 1);
          };
        },
        onClose: (): (() => void) => (): void => undefined,
      } as never,
    };
    await expect(streamLogpoint(session, {
      location,
      expression: "user.id",
      onEvent: (): void => undefined,
    })).rejects.toThrow("bindings unsupported");
    expect(calls.find((call) => call.method === "Debugger.removeBreakpoint")?.params["breakpointId"]).toBe("bp-9");
    expect(listeners.get("Runtime.bindingCalled")).toBe(0);
  });

  it("clears its hit counter from the inspectee when the stream stops", async () => {
    const { session, sendCalls } = makeSession();
    const result = await streamLogpoint(session, {
      location,
      expression: "user.id",
      hitCount: 3,
      durationMs: 5,
      onEvent: (): void => undefined,
    });
    expect(result.stoppedReason).toBe("duration");
    const cleanup = sendCalls.find((call) => call.method === "Runtime.evaluate");
    expect(String(cleanup?.params["expression"])).toContain("__CFI_LOG_HITS");
    expect(String(cleanup?.params["expression"])).toContain(result.sentinel);
    expect(String(cleanup?.params["expression"])).toContain("delete");
  });

  it("propagates an explicit value limit into emitted log events", async () => {
    const { session, fire, sendCalls } = makeSession();
    const events: unknown[] = [];
    const stream = streamLogpoint(session, {
      location,
      expression: "payload",
      maxEvents: 1,
      maxValueLength: 5,
      onEvent: (event) => {
        events.push(event);
      },
    });
    await new Promise<void>((resolveOnce) => setImmediate(resolveOnce));
    const setCall = sendCalls.find((call) => call.method === "Debugger.setBreakpointByUrl");
    const sentinelMatch = /__CFI_LOG_[0-9a-f]+__/.exec(String(setCall?.params["condition"]));
    expect(sentinelMatch?.[0]).toBeDefined();
    // The inspectee cuts the value itself; this payload comes from an older
    // reporter that did not, so the stream cuts it.
    expect(String(setCall?.params["condition"])).toContain("rendered.slice(0, 5)");
    fire(sentinelMatch?.[0] ?? "", "abcdef");
    await expect(stream).resolves.toMatchObject({ emitted: 1, stoppedReason: "max-events" });
    expect(events[0]).toMatchObject({
      value: "abcde",
      truncated: true,
      originalLength: 6,
    });
  });

  it("does not count or emit matching events while the readiness gate is closed", async () => {
    const { session, fire, sendCalls } = makeSession();
    const events: unknown[] = [];
    let open = false;
    const stream = streamLogpoint(session, {
      location,
      expression: "payload",
      maxEvents: 1,
      eventGate: () => open,
      onEvent: (event) => {
        events.push(event);
      },
    });
    await new Promise<void>((resolveOnce) => setImmediate(resolveOnce));
    const setCall = sendCalls.find((call) => call.method === "Debugger.setBreakpointByUrl");
    const sentinel = /__CFI_LOG_[0-9a-f]+__/.exec(String(setCall?.params["condition"]))?.[0] ?? "";

    fire(sentinel, "before");
    expect(events).toHaveLength(0);
    open = true;
    fire(sentinel, "after");

    await expect(stream).resolves.toMatchObject({ emitted: 1, stoppedReason: "max-events" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ value: "after" });
  });

  it("rejects an invalid maxValueLength value", async () => {
    const { session } = makeSession();
    await expect(streamLogpoint(session, {
      location,
      expression: "x",
      maxValueLength: 0,
      onEvent: (): void => void 0,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("stops on AbortSignal with stoppedReason='signal'", async () => {
    const { session } = makeSession();
    const ac = new AbortController();
    const promise = streamLogpoint(session, {
      location,
      expression: "x",
      signal: ac.signal,
      onEvent: (): void => undefined,
    });
    // Give streamLogpoint a chance to await setBreakpoint and reach waitForStop
    // before we fire the signal — otherwise we'd race the listener attachment.
    await new Promise<void>((r) => setTimeout(r, 5));
    ac.abort();
    const result = await promise;
    expect(result.stoppedReason).toBe("signal");
  });

  it("stops with stoppedReason='transport-closed' when the CDP connection drops", async () => {
    const { session, closeFn } = makeSession();
    const promise = streamLogpoint(session, {
      location,
      expression: "x",
      onEvent: (): void => undefined,
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    closeFn();
    const result = await promise;
    expect(result.stoppedReason).toBe("transport-closed");
  });

  it("invokes onBreakpointSet exactly once with the resolved handle", async () => {
    const { session } = makeSession();
    const ac = new AbortController();
    const seen: string[] = [];
    const promise = streamLogpoint(session, {
      location,
      expression: "x",
      signal: ac.signal,
      onEvent: (): void => undefined,
      onBreakpointSet: (handle) => {
        seen.push(handle.breakpointId);
      },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    ac.abort();
    await promise;
    expect(seen).toEqual(["bp-1"]);
  });

  it("stops with stoppedReason='max-events' once the cap is reached", async () => {
    const { session, fire, sendCalls } = makeSession();
    const events: unknown[] = [];
    const stream = streamLogpoint(session, {
      location,
      expression: "user.id",
      maxEvents: 2,
      onEvent: (event) => {
        events.push(event);
      },
    });
    await new Promise<void>((r) => setImmediate(r));
    const setCall = sendCalls.find((c) => c.method === "Debugger.setBreakpointByUrl");
    const sentinel = /__CFI_LOG_[0-9a-f]+__/.exec(setCall?.params["condition"] as string)![0];
    fire(sentinel, "1");
    fire(sentinel, "2");
    fire(sentinel, "3");
    const result = await stream;
    expect(result.stoppedReason).toBe("max-events");
    expect(result.emitted).toBe(2);
    expect(events).toHaveLength(2);
  });

  it("rejects an invalid maxEvents value synchronously", async () => {
    const { session } = makeSession();
    await expect(
      streamLogpoint(session, {
        location,
        expression: "x",
        maxEvents: 0,
        onEvent: (): void => undefined,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("rejects an invalid hitCount value synchronously", async () => {
    const { session } = makeSession();
    await expect(
      streamLogpoint(session, {
        location,
        expression: "x",
        hitCount: -1,
        onEvent: (): void => undefined,
      }),
    ).rejects.toMatchObject({ code: "INVALID_HIT_COUNT" });
  });

  it("returns immediately with stoppedReason='signal' if the signal is already aborted", async () => {
    const { session } = makeSession();
    const ac = new AbortController();
    ac.abort();
    const result = await streamLogpoint(session, {
      location,
      expression: "x",
      signal: ac.signal,
      onEvent: (): void => undefined,
    });
    expect(result.stoppedReason).toBe("signal");
  });

  it("detaches the bindingCalled listener and rethrows when setBreakpoint fails", async () => {
    // We attach the listener BEFORE setBreakpoint to fix a race where a fast
    // inspectee could fire the BP before we subscribe. If setBreakpoint
    // rejects, the early listener must still be cleaned up — otherwise it
    // leaks for the lifetime of the session.
    const sendCalls: { method: string; params: Record<string, unknown> }[] = [];
    const eventListeners = new Map<string, ((p: unknown) => void)[]>();
    const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      sendCalls.push({ method, params });
      if (method === "Debugger.setBreakpointByUrl") {
        throw new Error("backend down");
      }
      return {};
    });
    const session: InspectorSession = {
      client: {
        send,
        on: (method: string, listener: (p: unknown) => void): (() => void) => {
          const list = eventListeners.get(method) ?? [];
          list.push(listener);
          eventListeners.set(method, list);
          return (): void => {
            const next = (eventListeners.get(method) ?? []).filter((l) => l !== listener);
            eventListeners.set(method, next);
          };
        },
        onClose: (): (() => void) => (): void => undefined,
      } as never,
      target: { id: "t", type: "node" } as never,
      scripts: new Map(),
      pauseBuffer: [],
      pauseWaitGate: { active: false },
      debuggerState: {},
      dispose: async (): Promise<void> => undefined,
    };
    await expect(
      streamLogpoint(session, {
        location,
        expression: "x",
        onEvent: (): void => undefined,
      }),
    ).rejects.toThrow(/backend down/);
    expect(eventListeners.get("Runtime.bindingCalled") ?? []).toHaveLength(0);
  });
});
