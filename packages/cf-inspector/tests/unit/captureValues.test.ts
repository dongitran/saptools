import { describe, expect, it } from "vitest";

import type { InspectorSession } from "../../src/inspector/index.js";
import { captureSnapshot, internalsForTesting, wasTerminated } from "../../src/snapshot/capture.js";
import { evaluateCapture } from "../../src/snapshot/evaluation.js";
import { captureException } from "../../src/snapshot/exception.js";
import { withSerializedObjectCapture } from "../../src/snapshot/objects.js";
import { captureProperties, LARGE_ARRAY_LENGTH } from "../../src/snapshot/properties.js";
import { toStructuredValue } from "../../src/snapshot/values.js";
import type { PauseEvent } from "../../src/types.js";

const { describeProperty, evalResultToCaptured } = internalsForTesting;

interface RecordedCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

type Responder = (method: string, params: Record<string, unknown>) => unknown;

function sessionAnswering(respond: Responder): { readonly session: InspectorSession; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const session = {
    client: {
      send: async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
        calls.push({ method, params });
        return await Promise.resolve(respond(method, params));
      },
    },
    debuggerState: {},
  } as unknown as InspectorSession;
  return { session, calls };
}

function element(index: number): unknown {
  return { name: index.toString(), value: { type: "number", value: index * 10 } };
}

/**
 * A V8 stand-in holding one array of `length` elements under objectId "big".
 * Reading it without `nonIndexedPropertiesOnly` fails the test: that answer
 * would hold one property per element.
 */
function bigArraySession(length: number): ReturnType<typeof sessionAnswering> {
  return sessionAnswering((method, params) => {
    if (method === "Runtime.getProperties" && params["objectId"] === "big") {
      if (params["nonIndexedPropertiesOnly"] !== true) {
        throw new Error("the whole array was read");
      }
      return { result: [{ name: "length", value: { type: "number", value: length } }] };
    }
    if (method === "Runtime.callFunctionOn" && params["objectId"] === "big") {
      const count = (params["arguments"] as readonly { readonly value: number }[])[0]?.value ?? 0;
      return { result: { type: "object", subtype: "array", description: `Array(${count.toString()})`, objectId: "head" } };
    }
    if (method === "Runtime.getProperties" && params["objectId"] === "head") {
      return { result: [element(0), element(1), element(2), { name: "length", value: { type: "number", value: 3 } }] };
    }
    if (method === "Runtime.getProperties" && params["objectId"] === "holder") {
      return {
        result: [{
          name: "rows",
          value: { type: "object", subtype: "array", description: `Array(${length.toString()})`, objectId: "big" },
        }],
      };
    }
    return { result: [] };
  });
}

describe("values that used to render wrongly", () => {
  it("renders null as null for properties and for captures", () => {
    expect(describeProperty({ name: "n", value: { type: "object", subtype: "null", value: null } }))
      .toEqual({ value: "null", type: "object" });
    expect(evalResultToCaptured("nothing", { result: { type: "object", subtype: "null", value: null } }))
      .toEqual({ expression: "nothing", value: "null", type: "object" });
  });

  it("names accessor properties instead of calling them undefined", () => {
    const fn = { type: "function", description: "get total() {}" };
    const missing = { type: "undefined" };
    expect(describeProperty({ name: "a", get: fn, set: missing }).value).toBe("[getter]");
    expect(describeProperty({ name: "b", get: missing, set: fn }).value).toBe("[setter]");
    expect(describeProperty({ name: "c", get: fn, set: fn }).value).toBe("[getter/setter]");
    expect(describeProperty({ name: "d" }).value).toBe("undefined");
  });

  it("reports thrown null and undefined values", async () => {
    const { session } = sessionAnswering(() => ({ result: [] }));
    const pause = (data: unknown): PauseEvent => ({ reason: "exception", hitBreakpoints: [], callFrames: [], data });
    expect(await captureException(session, pause({ type: "object", subtype: "null", value: null }), 1_000))
      .toMatchObject({ value: "null" });
    expect(await captureException(session, pause({ type: "undefined" }), 1_000))
      .toMatchObject({ value: "undefined" });
  });

  it("renders a top-level array as an array and a RegExp by its source", async () => {
    const { session } = sessionAnswering((method, params) => {
      if (method === "Runtime.getProperties" && params["objectId"] === "list") {
        return { result: [element(0), element(1), { name: "length", value: { type: "number", value: 2 } }] };
      }
      if (method === "Runtime.getProperties" && params["objectId"] === "pattern") {
        return { result: [{ name: "lastIndex", value: { type: "number", value: 0 } }] };
      }
      return { result: [] };
    });
    const list = { result: { type: "object", subtype: "array", description: "Array(2)", objectId: "list" } };
    expect(await withSerializedObjectCapture(session, "list", list, evalResultToCaptured("list", list), 1_000))
      .toMatchObject({ value: "[0,10]" });
    const pattern = { result: { type: "object", subtype: "regexp", description: "/a+b/g", objectId: "pattern" } };
    expect(await withSerializedObjectCapture(session, "pattern", pattern, evalResultToCaptured("pattern", pattern), 1_000))
      .toMatchObject({ value: "/a+b/g" });
  });

  it("renders a RegExp, Map, Set, or Date by its description at any depth, even with own properties", async () => {
    const epoch = "Thu Jan 01 1970 00:00:00 GMT+0000 (Coordinated Universal Time)";
    const { session, calls } = sessionAnswering((method, params) => {
      if (method !== "Runtime.getProperties") {
        return { result: [] };
      }
      if (params["objectId"] === "holder") {
        return {
          result: [
            { name: "r", value: { type: "object", subtype: "regexp", description: "/ab/g", objectId: "r" } },
            { name: "m", value: { type: "object", subtype: "map", description: "Map(1)", objectId: "m" } },
            { name: "s", value: { type: "object", subtype: "set", description: "Set(1)", objectId: "s" } },
            { name: "d", value: { type: "object", subtype: "date", description: epoch, objectId: "d" } },
          ],
        };
      }
      // The pattern's lastIndex, or a property added to the value, such as `map[5] = "five"`.
      return { result: [{ name: params["objectId"] === "r" ? "lastIndex" : "5", value: { type: "number", value: 0 } }] };
    });
    const holder = { result: { type: "object", description: "Object", objectId: "holder" } };
    const nested = await withSerializedObjectCapture(session, "holder", holder, evalResultToCaptured("holder", holder), 1_000);
    expect(JSON.parse(nested.value ?? "null")).toEqual({ r: "/ab/g", m: "Map(1)", s: "Set(1)", d: epoch });
    expect(calls.map((call) => call.params["objectId"])).toEqual(["holder"]);
    for (const [subtype, description] of [["map", "Map(1)"], ["set", "Set(1)"], ["date", epoch]] as const) {
      const top = { result: { type: "object", subtype, description, objectId: subtype } };
      expect(await withSerializedObjectCapture(session, subtype, top, evalResultToCaptured(subtype, top), 1_000))
        .toEqual({ expression: subtype, value: description, type: "object" });
    }
  });
});

describe("capture expressions", () => {
  it("evaluates an object literal as a value rather than as a block", async () => {
    const { session, calls } = sessionAnswering(() => ({ result: { type: "number", value: 1 } }));
    await evaluateCapture(session, "frame-1", "{ a: m, b: s } // both", { maxValueLength: 100, throwOnSideEffect: true });
    await evaluateCapture(session, "frame-1", "user.id", { maxValueLength: 100, throwOnSideEffect: true });
    const sent = calls.map((call) => call.params["expression"]);
    expect(sent).toEqual(["(\n{ a: m, b: s } // both\n)", "user.id"]);
  });
});

describe("boxed values and other special values in captures", () => {
  /** V8's view of `new Number(3)`, `new String("str")`, a Promise with a property, and `-0`. */
  function boxedSession(): ReturnType<typeof sessionAnswering> {
    return sessionAnswering((method, params) => {
      if (method === "Debugger.evaluateOnCallFrame") {
        return { result: { type: "object", className: "Number", description: "Number", objectId: "n" } };
      }
      if (method !== "Runtime.getProperties") {
        return { result: [] };
      }
      const primitive = (value: unknown): unknown => ({ result: [], internalProperties: [{ name: "[[PrimitiveValue]]", value }] });
      switch (params["objectId"]) {
        case "holder": {
          return {
            result: [
              { name: "n", value: { type: "object", className: "Number", description: "Number", objectId: "n" } },
              { name: "s", value: { type: "object", className: "String", description: "String", objectId: "s" } },
              { name: "p", value: { type: "object", subtype: "promise", className: "Promise", description: "Promise", objectId: "p" } },
              { name: "z", value: { type: "number", unserializableValue: "-0", description: "-0" } },
            ],
          };
        }
        case "n": {
          return primitive({ type: "number", value: 3, description: "3" });
        }
        case "s": {
          // Read without its indexed properties, one per character.
          return params["nonIndexedPropertiesOnly"] === true
            ? primitive({ type: "string", value: "str" })
            : { result: [{ name: "0", value: { type: "string", value: "s" } }] };
        }
        default: {
          return { result: [{ name: "tag", value: { type: "string", value: "t" } }] };
        }
      }
    });
  }

  it("writes a Number, String, or other boxed value as its primitive, at any depth", async () => {
    const { session } = boxedSession();
    const holder = { result: { type: "object", description: "Object", objectId: "holder" } };
    const nested = await withSerializedObjectCapture(session, "holder", holder, evalResultToCaptured("holder", holder), 1_000);
    expect(JSON.parse(nested.value ?? "null")).toEqual({ n: 3, s: "str", p: "Promise", z: "-0" });
    expect(await evaluateCapture(session, "frame-1", "n", { maxValueLength: 1_000, throwOnSideEffect: true }))
      .toEqual({ expression: "n", value: "3", type: "number" });
  });
});

describe("an isolate terminated while it is paused", () => {
  it("tells captures that V8 refused because the isolate's execution was terminated", async () => {
    // What V8 answers once `worker.terminate()` hits a worker paused at the breakpoint.
    const { session } = sessionAnswering(() => {
      throw new Error("CDP request 9 failed: Execution was terminated");
    });
    const pause: PauseEvent = {
      reason: "other",
      hitBreakpoints: ["bp"],
      callFrames: [{ callFrameId: "f1", functionName: "work", lineNumber: 1, columnNumber: 0, scopeChain: [] }],
    };
    const terminated = await captureSnapshot(session, pause, { captures: ["k"], stackDepth: 1 });
    expect(wasTerminated(terminated)).toBe(true);
    expect(wasTerminated({ captures: [], stack: [{ functionName: "f", line: 1, column: 1, captures: terminated.captures }] }))
      .toBe(true);
    expect(wasTerminated({ captures: [{ expression: "k", error: "ReferenceError: k is not defined" }] })).toBe(false);
    expect(wasTerminated({ captures: [{ expression: "k", value: "\"Execution was terminated\"" }] })).toBe(false);
  });
});

describe("capturing large arrays", () => {
  it("reads only the shown elements of an array longer than the large-array limit", async () => {
    const length = 1_000_000;
    const { session, calls } = bigArraySession(length);
    const captured = await captureProperties(session, "big", 3, 1, 1_000, length);
    expect(captured.variables.map((variable) => variable.name)).toEqual(["0", "1", "2"]);
    expect(captured.omittedCount).toBe(length - 3);
    const slice = calls.find((call) => call.method === "Runtime.callFunctionOn");
    expect(slice?.params["arguments"]).toEqual([{ value: 3 }]);
    expect(slice?.params["throwOnSideEffect"]).toBe(true);
  });

  it("reads an array at the limit in full, as before", async () => {
    const { session, calls } = sessionAnswering(() => ({ result: [element(0)] }));
    await captureProperties(session, "small", 3, 1, 1_000, LARGE_ARRAY_LENGTH);
    expect(calls.map((call) => call.method)).toEqual(["Runtime.getProperties"]);
    expect(calls[0]?.params["nonIndexedPropertiesOnly"]).toBeUndefined();
  });

  it("counts the elements of a large array at the depth limit without reading them", async () => {
    const length = 5_000;
    const { session } = bigArraySession(length);
    const captured = await captureProperties(session, "holder", 8, 0, 1_000);
    expect(captured.variables[0]).toMatchObject({ name: "rows", value: "Array(5000)", omittedCount: length });
  });

  it("still shows what it can when the slice of a large array is refused", async () => {
    const { session } = sessionAnswering((method, params) => {
      if (method === "Runtime.callFunctionOn") {
        throw new Error("EvalError: Possible side-effect in debug-evaluate");
      }
      if (method === "Runtime.getProperties" && params["nonIndexedPropertiesOnly"] === true) {
        return { result: [{ name: "length", value: { type: "number", value: 2_000 } }] };
      }
      throw new Error("the whole array was read");
    });
    const captured = await captureProperties(session, "big", 3, 1, 1_000, 2_000);
    expect(captured.variables.map((variable) => variable.name)).toEqual(["length"]);
    expect(captured.omittedCount).toBe(2_000);
  });

  it("copies the head of a large array element by element, which an array subclass allows", async () => {
    const { session, calls } = bigArraySession(5_000);
    await captureProperties(session, "big", 3, 1, 1_000, 5_000);
    const copy = calls.find((call) => call.method === "Runtime.callFunctionOn");
    // Array.prototype.slice would construct the subclass, which the side-effect guard refuses.
    expect(String(copy?.params["functionDeclaration"])).not.toContain("slice");
  });

  it("does not count an array's length among the omitted entries", async () => {
    const elements = Array.from({ length: 10 }, (_, index) => element(index));
    const { session } = sessionAnswering(() => ({
      result: [...elements, { name: "length", value: { type: "number", value: 10 } }],
    }));
    expect((await captureProperties(session, "ten", 3, 1, 1_000, 10)).omittedCount).toBe(7);
    // A plain object with a property named length keeps counting it.
    expect((await captureProperties(session, "object", 3, 1, 1_000)).omittedCount).toBe(8);
  });
});

describe("array rendering", () => {
  it("renders an array subclass as an array, and a Map with numeric keys by its description", async () => {
    const { session } = sessionAnswering((method, params) => {
      if (method === "Runtime.getProperties" && params["objectId"] === "holder") {
        return {
          result: [
            { name: "batch", value: { type: "object", subtype: "array", description: "Batch(2)", objectId: "batch" } },
            { name: "cache", value: { type: "object", subtype: "map", description: "Map(2)", objectId: "cache" } },
          ],
        };
      }
      if (method === "Runtime.getProperties" && params["objectId"] === "batch") {
        return { result: [element(0), element(1), { name: "length", value: { type: "number", value: 2 } }] };
      }
      if (method === "Runtime.getProperties" && params["objectId"] === "cache") {
        // `cache[0] = ...` on a Map: an own property, not an element.
        return { result: [element(0)] };
      }
      return { result: [] };
    });
    const holder = { result: { type: "object", description: "Object", objectId: "holder" } };
    const captured = await withSerializedObjectCapture(session, "holder", holder, evalResultToCaptured("holder", holder), 1_000);
    // An own property would stand in for the whole Map, entries and type gone.
    expect(JSON.parse(captured.value ?? "null")).toEqual({ batch: [0, 10], cache: "Map(2)" });
  });

  it("still renders a hand-built variable described as a built-in array as an array", () => {
    const children = [{ name: "0", value: "1", type: "number" }, { name: "length", value: "1", type: "number" }];
    expect(toStructuredValue({ name: "list", value: "Array(1)", children })).toEqual([1]);
    expect(toStructuredValue({ name: "set", value: "Set(1)", children: [{ name: "0", value: "1", type: "number" }] }))
      .toEqual({ 0: 1 });
  });
});

describe("thrown arrays", () => {
  it("renders a thrown array as an array, as a capture does", async () => {
    const { session } = sessionAnswering((method, params) => {
      if (method === "Runtime.getProperties" && params["objectId"] === "thrown") {
        return { result: [element(0), element(1), { name: "length", value: { type: "number", value: 2 } }] };
      }
      return { result: [] };
    });
    const pause: PauseEvent = {
      reason: "exception",
      hitBreakpoints: [],
      callFrames: [],
      data: { type: "object", subtype: "array", description: "Array(2)", objectId: "thrown" },
    };
    expect(await captureException(session, pause, 1_000)).toMatchObject({ value: "[0,10]" });
  });
});
