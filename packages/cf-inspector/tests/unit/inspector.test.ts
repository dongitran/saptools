import { performance } from "node:perf_hooks";
import { runInNewContext, Script } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import type { CdpClient } from "../../src/cdp/client.js";
import type { InspectorSession } from "../../src/inspector/index.js";
import {
  buildHitCountedCondition,
  clearHitCounters,
  evaluateGlobal,
  evaluateOnFrame,
  getProperties,
  removeBreakpoint,
  resume,
  runSetupEvals,
  setBreakpoint,
  setPauseOnExceptions,
  validateExpression,
  waitForPause,
} from "../../src/inspector/index.js";
import { internalsForTesting as sessionInternals } from "../../src/inspector/session.js";
import { CfInspectorError } from "../../src/types.js";
import type { PauseEvent, ScriptInfo } from "../../src/types.js";

import { evaluateInFrame } from "./frameEvaluation.js";

function makeSession(
  buffer: PauseEvent[] = [],
  scripts: ReadonlyMap<string, ScriptInfo> = new Map(),
): {
  session: InspectorSession;
  fireEvent: (params: unknown) => void;
  fireResumed: () => void;
} {
  const listeners = new Map<string, ((p: unknown) => void)[]>();
  const fire = (method: string, params: unknown): void => {
    const list = listeners.get(method) ?? [];
    for (const fn of list) {
      fn(params);
    }
  };
  const fireEvent = (params: unknown): void => {
    fire("Debugger.paused", params);
  };
  const fireResumed = (): void => {
    fire("Debugger.resumed", {});
  };
  const client = {
    waitFor: vi.fn(async (method: string, options: { timeoutMs: number; predicate?: (p: unknown) => boolean }) => {
      return await new Promise<unknown>((resolve, reject) => {
        const off = ((): (() => void) => {
          const wrapped = (raw: unknown): void => {
            if (options.predicate && !options.predicate(raw)) {
              return;
            }
            cleanup();
            resolve(raw);
          };
          const list = listeners.get(method) ?? [];
          list.push(wrapped);
          listeners.set(method, list);
          return (): void => {
            const next = (listeners.get(method) ?? []).filter((fn) => fn !== wrapped);
            listeners.set(method, next);
          };
        })();
        const timer = setTimeout(() => {
          cleanup();
          reject(new CfInspectorError("BREAKPOINT_NOT_HIT", `timed out after ${options.timeoutMs.toString()}ms`));
        }, options.timeoutMs);
        function cleanup(): void {
          clearTimeout(timer);
          off();
        }
      });
    }),
  } as unknown as CdpClient;
  const session: InspectorSession = {
    client,
    target: { id: "t", type: "node" } as never,
    scripts,
    pauseBuffer: [...buffer],
    pauseWaitGate: { active: false },
    debuggerState: {},
    dispose: async (): Promise<void> => undefined,
  };
  return { session, fireEvent, fireResumed };
}

describe("waitForPause", () => {
  it("drains a pre-buffered matching event without awaiting a new one", async () => {
    const { session } = makeSession([
      {
        reason: "other",
        hitBreakpoints: ["bp-1"],
        callFrames: [],
        receivedAtMs: 123,
      },
    ]);
    const result = await waitForPause(session, { timeoutMs: 50, breakpointIds: ["bp-1"] });
    expect(result.hitBreakpoints).toEqual(["bp-1"]);
    expect(result.receivedAtMs).toBe(123);
    expect(session.pauseBuffer).toHaveLength(0);
  });

  it("reports a dedicated timeout when a buffered unmatched pause never resumes", async () => {
    const { session } = makeSession([
      {
        reason: "other",
        hitBreakpoints: ["bp-other"],
        callFrames: [],
      },
    ]);
    await expect(
      waitForPause(session, { timeoutMs: 30, breakpointIds: ["bp-1"] }),
    ).rejects.toMatchObject({ code: "UNRELATED_PAUSE_TIMEOUT" });
  });

  it("returns the first buffered event when no breakpointIds filter is given", async () => {
    const { session } = makeSession([
      { reason: "step", hitBreakpoints: [], callFrames: [] },
      { reason: "other", hitBreakpoints: ["bp-2"], callFrames: [] },
    ]);
    const result = await waitForPause(session, { timeoutMs: 50 });
    expect(result.reason).toBe("step");
    // one event was consumed; second remains buffered for a future call
    expect(session.pauseBuffer).toHaveLength(1);
  });

  it("waits on the live CDP event when buffer is empty", async () => {
    const { session, fireEvent } = makeSession([]);
    const before = performance.now();
    const promise = waitForPause(session, { timeoutMs: 200, breakpointIds: ["bp-7"] });
    setTimeout(() => {
      fireEvent({
        reason: "other",
        hitBreakpoints: ["bp-7"],
        callFrames: [
          {
            callFrameId: "f1",
            functionName: "fn",
            url: "file:///x.js",
            location: { lineNumber: 10, columnNumber: 0 },
            scopeChain: [],
          },
        ],
      });
    }, 5);
    const result = await promise;
    expect(result.reason).toBe("other");
    expect(result.hitBreakpoints).toEqual(["bp-7"]);
    expect(result.callFrames).toHaveLength(1);
    expect(result.callFrames[0]?.functionName).toBe("fn");
    expect(result.receivedAtMs).toBeDefined();
    const receivedAtMs = result.receivedAtMs ?? 0;
    expect(receivedAtMs).toBeGreaterThanOrEqual(before);
    expect(receivedAtMs).toBeLessThanOrEqual(performance.now());
  });

  it("fills a missing frame URL from the script map when CDP only reports a scriptId", async () => {
    const scripts = new Map<string, ScriptInfo>([
      ["script-1", { scriptId: "script-1", url: "file:///workspace/app/src/handler.js" }],
    ]);
    const { session, fireEvent } = makeSession([], scripts);
    const promise = waitForPause(session, { timeoutMs: 200, breakpointIds: ["bp-url"] });

    setTimeout(() => {
      fireEvent({
        reason: "other",
        hitBreakpoints: ["bp-url"],
        callFrames: [
          {
            callFrameId: "frame-url",
            functionName: "handler",
            url: "",
            location: { scriptId: "script-1", lineNumber: 4, columnNumber: 2 },
            scopeChain: [],
          },
        ],
      });
    }, 5);

    const result = await promise;
    expect(result.callFrames[0]?.url).toBe("file:///workspace/app/src/handler.js");
  });

  it("ignores live events whose breakpointId is not in the filter", async () => {
    const { session, fireEvent, fireResumed } = makeSession([]);
    const promise = waitForPause(session, { timeoutMs: 100, breakpointIds: ["bp-9"] });
    setTimeout(() => {
      fireEvent({ reason: "other", hitBreakpoints: ["bp-other"], callFrames: [] });
    }, 5);
    setTimeout(() => {
      fireResumed();
    }, 15);
    await expect(promise).rejects.toThrow();
  });

  it("waits cooperatively through an unmatched pause and then returns a matching pause", async () => {
    const { session, fireEvent, fireResumed } = makeSession([]);
    const unmatched: PauseEvent[] = [];
    const promise = waitForPause(session, {
      timeoutMs: 300,
      breakpointIds: ["bp-1"],
      onUnmatchedPause: (pause) => {
        unmatched.push(pause);
      },
    });
    setTimeout(() => {
      fireEvent({ reason: "debuggerStatement", hitBreakpoints: [], callFrames: [] });
    }, 5);
    setTimeout(() => {
      fireResumed();
    }, 20);
    setTimeout(() => {
      fireEvent({ reason: "other", hitBreakpoints: ["bp-1"], callFrames: [] });
    }, 35);
    const result = await promise;
    expect(result.hitBreakpoints).toEqual(["bp-1"]);
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]?.reason).toBe("debuggerStatement");
  });

  it("fails immediately on unmatched pauses in strict mode", async () => {
    const { session, fireEvent } = makeSession([]);
    const promise = waitForPause(session, {
      timeoutMs: 300,
      breakpointIds: ["bp-1"],
      unmatchedPausePolicy: "fail",
    });
    setTimeout(() => {
      fireEvent({ reason: "debuggerStatement", hitBreakpoints: [], callFrames: [] });
    }, 5);
    await expect(promise).rejects.toMatchObject({ code: "UNRELATED_PAUSE" });
  });

  it("does not wait for resume when a buffered unmatched pause already resumed", async () => {
    const { session, fireEvent } = makeSession([
      {
        reason: "debuggerStatement",
        hitBreakpoints: [],
        callFrames: [],
        receivedAtMs: 10,
      },
    ]);
    session.debuggerState.lastResumedAtMs = 20;
    const promise = waitForPause(session, { timeoutMs: 300, breakpointIds: ["bp-1"] });
    setTimeout(() => {
      fireEvent({ reason: "other", hitBreakpoints: ["bp-1"], callFrames: [] });
    }, 5);
    await expect(promise).resolves.toMatchObject({ hitBreakpoints: ["bp-1"] });
  });

  it("flips pauseWaitGate.active on while waiting and back off after the live event resolves", async () => {
    const { session, fireEvent } = makeSession([]);
    expect(session.pauseWaitGate.active).toBe(false);
    const promise = waitForPause(session, { timeoutMs: 200, breakpointIds: ["bp-1"] });
    // Yield once so waitForPause reaches the live-mode branch and flips the gate.
    await new Promise<void>((r) => setImmediate(r));
    expect(session.pauseWaitGate.active).toBe(true);
    fireEvent({ reason: "other", hitBreakpoints: ["bp-1"], callFrames: [] });
    await promise;
    expect(session.pauseWaitGate.active).toBe(false);
  });

  it("leaves the gate off when the buffered match path returns synchronously", async () => {
    const { session } = makeSession([
      { reason: "other", hitBreakpoints: ["bp-1"], callFrames: [] },
    ]);
    await waitForPause(session, { timeoutMs: 50, breakpointIds: ["bp-1"] });
    // The gate is only flipped on the live-mode branch; a buffer hit must not
    // touch it. Otherwise consecutive buffered hits would gate each other.
    expect(session.pauseWaitGate.active).toBe(false);
  });

  it("releases the gate even when the live wait rejects on timeout", async () => {
    const { session } = makeSession([]);
    await expect(
      waitForPause(session, { timeoutMs: 30, breakpointIds: ["bp-x"] }),
    ).rejects.toThrow();
    expect(session.pauseWaitGate.active).toBe(false);
  });
});

describe("NodeWorker discovery", () => {
  function makeWorkerClient(
    options: { readonly failEnable?: boolean; readonly unsupported?: boolean } = {},
  ): {
    readonly client: CdpClient;
    readonly calls: { readonly method: string; readonly params: Record<string, unknown> }[];
    readonly fire: (method: string, params: unknown) => void;
  } {
    const listeners = new Map<string, ((params: unknown) => void)[]>();
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const fire = (method: string, params: unknown): void => {
      for (const listener of listeners.get(method) ?? []) {
        listener(params);
      }
    };
    const client = {
      on: (method: string, listener: (params: unknown) => void): (() => void) => {
        const current = listeners.get(method) ?? [];
        current.push(listener);
        listeners.set(method, current);
        return (): void => {
          listeners.set(method, (listeners.get(method) ?? []).filter((entry) => entry !== listener));
        };
      },
      send: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        calls.push({ method, params });
        if (method === "NodeWorker.enable" && options.unsupported === true) {
          throw new CfInspectorError(
            "CDP_REQUEST_FAILED",
            "method not found",
            JSON.stringify({ code: -32601, message: "method not found" }),
          );
        }
        if (method === "NodeWorker.enable" && options.failEnable === true) {
          throw new CfInspectorError("CDP_REQUEST_FAILED", "NodeWorker.enable timed out");
        }
        if (method === "NodeWorker.enable") {
          fire("NodeWorker.attachedToWorker", {
            sessionId: "session-2",
            workerInfo: { workerId: "2", type: "worker", title: "[worker 2]", url: "worker-2.mjs" },
          });
          fire("NodeWorker.attachedToWorker", {
            sessionId: "session-1",
            workerInfo: { workerId: "1", type: "worker", title: "[worker 1]", url: "worker-1.mjs" },
          });
        }
        return {};
      }),
    } as unknown as CdpClient;
    return { client, calls, fire };
  }

  it("collects existing workers before NodeWorker.enable resolves and sorts stable indices", async () => {
    const { client, calls } = makeWorkerClient();
    const discovery = await sessionInternals.startNodeWorkerDiscovery(client);
    expect(discovery.supported).toBe(true);
    expect(discovery.list().map((worker) => worker.workerId)).toEqual(["1", "2"]);
    expect(calls[0]).toEqual({
      method: "NodeWorker.enable",
      params: { waitForDebuggerOnStart: false },
    });
    await discovery.dispose();
    expect(calls.at(-1)?.method).toBe("NodeWorker.disable");
  });

  it("tracks workers that attach and detach after discovery starts", async () => {
    const { client, fire } = makeWorkerClient();
    const discovery = await sessionInternals.startNodeWorkerDiscovery(client);
    fire("NodeWorker.attachedToWorker", {
      sessionId: "session-3",
      workerInfo: { workerId: "3", type: "worker", title: "[worker 3]", url: "" },
    });
    expect(discovery.list()).toHaveLength(3);
    fire("NodeWorker.detachedFromWorker", { sessionId: "session-2" });
    expect(discovery.list().map((worker) => worker.workerId)).toEqual(["1", "3"]);
    await discovery.dispose();
  });

  it("keeps main-isolate debugging available when NodeWorker is unsupported", async () => {
    const { client } = makeWorkerClient({ unsupported: true });
    const discovery = await sessionInternals.startNodeWorkerDiscovery(client);
    expect(discovery.supported).toBe(false);
    expect(discovery.list()).toEqual([]);
    await discovery.dispose();
  });

  it("does not misreport a NodeWorker protocol failure as unsupported", async () => {
    const { client } = makeWorkerClient({ failEnable: true });
    await expect(sessionInternals.startNodeWorkerDiscovery(client)).rejects.toMatchObject({
      code: "CDP_REQUEST_FAILED",
      message: "NodeWorker.enable timed out",
    });
  });
});

interface SendCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

function makeSendSession(
  responder: (call: SendCall) => unknown,
): { session: InspectorSession; calls: SendCall[] } {
  const calls: SendCall[] = [];
  const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    const call: SendCall = { method, params };
    calls.push(call);
    return responder(call);
  });
  const session: InspectorSession = {
    client: { send } as unknown as CdpClient,
    target: { id: "t", type: "node" } as never,
    scripts: new Map(),
    pauseBuffer: [],
    pauseWaitGate: { active: false },
    debuggerState: {},
    dispose: async (): Promise<void> => undefined,
  };
  return { session, calls };
}

describe("setBreakpoint", () => {
  it("calls Debugger.setBreakpointByUrl with the urlRegex derived from file/line and a 0-indexed lineNumber", async () => {
    const { session, calls } = makeSendSession((_call) => ({
      breakpointId: "bp-42",
      locations: [
        { scriptId: "s-1", url: "file:///app/src/handler.js", lineNumber: 41, columnNumber: 0 },
      ],
    }));
    const handle = await setBreakpoint(session, {
      file: "src/handler.ts",
      line: 42,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("Debugger.setBreakpointByUrl");
    expect(calls[0]?.params["lineNumber"]).toBe(41);
    expect(typeof calls[0]?.params["urlRegex"]).toBe("string");
    expect(handle.breakpointId).toBe("bp-42");
    expect(handle.line).toBe(42);
    expect(handle.resolvedLocations).toHaveLength(1);
    expect(handle.resolvedLocations[0]?.scriptId).toBe("s-1");
  });

  it("forwards an optional condition into the CDP params", async () => {
    const { calls, session } = makeSendSession(() => ({ breakpointId: "bp-1", locations: [] }));
    await setBreakpoint(session, {
      file: "src/handler.ts",
      line: 1,
      condition: "req.userId === 'foo'",
    });
    expect(calls[0]?.params["condition"]).toBe("req.userId === 'foo'");
  });

  it("returns a handle with empty resolvedLocations when CDP did not bind the breakpoint", async () => {
    const { session } = makeSendSession(() => ({ breakpointId: "bp-1", locations: [] }));
    const handle = await setBreakpoint(session, { file: "wrong/path.ts", line: 1 });
    expect(handle.resolvedLocations).toEqual([]);
  });

  it("throws CDP_REQUEST_FAILED when CDP omits the breakpointId", async () => {
    const { session } = makeSendSession(() => ({ locations: [] }));
    await expect(setBreakpoint(session, { file: "x.ts", line: 1 })).rejects.toThrow(
      CfInspectorError,
    );
  });

  it.each([0, -3, 2.5])("rejects line %s before sending anything, as the CLI does", async (line) => {
    const { calls, session } = makeSendSession(() => ({ breakpointId: "bp-1", locations: [] }));
    await expect(setBreakpoint(session, { file: "x.js", line })).rejects.toMatchObject({
      code: "INVALID_BREAKPOINT",
    });
    expect(calls).toHaveLength(0);
  });
});

describe("buildHitCountedCondition", () => {
  it("pauses from the Nth hit on and counts every hit in a global counter", () => {
    const evaluation = evaluateInFrame(buildHitCountedCondition(3, "src/handler.ts:1:abc", undefined), [1, 2, 3, 4]);
    expect(evaluation.results).toEqual([false, false, true, true]);
    expect(evaluation.globals["__CFI_HITS"]).toEqual({ "src/handler.ts:1:abc": 4 });
  });

  it("requires both the hit count and the user condition", () => {
    const evaluation = evaluateInFrame(buildHitCountedCondition(2, "key-1", "k % 2 === 1"), [1, 2, 3, 4, 5]);
    expect(evaluation.results).toEqual([false, false, true, false, true]);
  });

  it("evaluates the user condition against the frame's receiver, arguments, and short local names", () => {
    const condition = buildHitCountedCondition(
      1,
      "key-1",
      "this.name === \"frame-receiver\" && arguments.length === 2 && arguments[0] === k && m === 7 && hits === \"local-hits\" && key === \"local-key\"",
    );
    expect(evaluateInFrame(condition, [1]).results).toEqual([true]);
  });

  it("keeps working when the user condition ends with a line comment", () => {
    const condition = buildHitCountedCondition(1, "key-1", "m === 7 // the local m");
    expect(evaluateInFrame(condition, [1]).results).toEqual([true]);
  });

  it("keeps counting when the frame has a local named globalThis", () => {
    const evaluation = evaluateInFrame(
      buildHitCountedCondition(2, "key-1", "m === 7 && globalThis === undefined"),
      [1, 2, 3],
      { shadowGlobalThis: true },
    );
    expect(evaluation.results).toEqual([false, true, true]);
    expect(evaluation.globals["__CFI_HITS"]).toEqual({ "key-1": 3 });
  });

  it("falls back to globalThis when the generated code runs as strict code", () => {
    const evaluation = evaluateInFrame(buildHitCountedCondition(2, "key-1", undefined), [1, 2], { strict: true });
    expect(evaluation.results).toEqual([false, true]);
    expect(evaluation.globals["__CFI_HITS"]).toEqual({ "key-1": 2 });
  });

  it("embeds the counter key as a JSON string literal", () => {
    const evaluation = evaluateInFrame(buildHitCountedCondition(1, "a\"b", undefined), [1]);
    expect(evaluation.globals["__CFI_HITS"]).toEqual({ "a\"b": 1 });
  });
});

describe("setBreakpoint hit-count", () => {
  it("rejects a non-positive hit count synchronously", async () => {
    const { session } = makeSendSession(() => ({ breakpointId: "bp-1", locations: [] }));
    await expect(
      setBreakpoint(session, { file: "x.ts", line: 1, hitCount: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_HIT_COUNT" });
    await expect(
      setBreakpoint(session, { file: "x.ts", line: 1, hitCount: 1.5 }),
    ).rejects.toMatchObject({ code: "INVALID_HIT_COUNT" });
  });

  it("forwards a hit-count gate as the CDP condition string and reports its counter key", async () => {
    const { session, calls } = makeSendSession(() => ({ breakpointId: "bp-1", locations: [] }));
    const handle = await setBreakpoint(session, { file: "x.ts", line: 5, hitCount: 7 });
    const cond = calls[0]?.params["condition"];
    expect(typeof cond).toBe("string");
    expect(handle.hitCountKey).toBeDefined();
    const evaluation = evaluateInFrame(String(cond), [1, 2, 3, 4, 5, 6, 7]);
    expect(evaluation.results.at(-1)).toBe(true);
    expect(evaluation.results.slice(0, -1).every((result) => result === false)).toBe(true);
    expect(Object.keys(evaluation.globals["__CFI_HITS"] as object)).toEqual([handle.hitCountKey]);
  });

  it("omits the counter key when no hit count is requested", async () => {
    const { session } = makeSendSession(() => ({ breakpointId: "bp-1", locations: [] }));
    const handle = await setBreakpoint(session, { file: "x.ts", line: 5, condition: "ok" });
    expect(handle.hitCountKey).toBeUndefined();
  });

  it("uses a fresh counter key in every process so earlier runs cannot pre-satisfy the count", async () => {
    const keys: string[] = [];
    for (let run = 0; run < 2; run += 1) {
      vi.resetModules();
      const fresh = await import("../../src/inspector/breakpoints.js");
      const { session } = makeSendSession(() => ({ breakpointId: "bp-1", locations: [] }));
      const handle = await fresh.setBreakpoint(session, { file: "x.ts", line: 5, hitCount: 2 });
      keys.push(handle.hitCountKey ?? "");
    }
    expect(keys[0]).not.toBe("");
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("clearHitCounters", () => {
  it("deletes the given keys from the inspectee counter global and drops it when empty", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "undefined" } }));
    await clearHitCounters(session, ["k1", "k\"2"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("Runtime.evaluate");
    expect(calls[0]?.params["silent"]).toBe(true);
    const context: Record<string, unknown> = { __CFI_HITS: { k1: 3, "k\"2": 1 } };
    runInNewContext(String(calls[0]?.params["expression"]), context);
    expect("__CFI_HITS" in context).toBe(false);
  });

  it("keeps counters that belong to other sessions", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "undefined" } }));
    await clearHitCounters(session, ["mine"]);
    const context: Record<string, unknown> = { __CFI_HITS: { mine: 1, theirs: 4 } };
    runInNewContext(String(calls[0]?.params["expression"]), context);
    expect(context["__CFI_HITS"]).toEqual({ theirs: 4 });
  });

  it("does nothing without keys and swallows transport failures", async () => {
    const quiet = makeSendSession(() => ({}));
    await clearHitCounters(quiet.session, []);
    expect(quiet.calls).toHaveLength(0);
    const failing = makeSendSession(() => {
      throw new Error("tunnel gone");
    });
    await expect(clearHitCounters(failing.session, ["k1"])).resolves.toBeUndefined();
  });
});

describe("setPauseOnExceptions", () => {
  it("forwards the state to Debugger.setPauseOnExceptions", async () => {
    const { session, calls } = makeSendSession(() => ({}));
    await setPauseOnExceptions(session, "uncaught");
    expect(calls[0]?.method).toBe("Debugger.setPauseOnExceptions");
    expect(calls[0]?.params["state"]).toBe("uncaught");
  });

  it("supports each documented state", async () => {
    const { session, calls } = makeSendSession(() => ({}));
    await setPauseOnExceptions(session, "all");
    await setPauseOnExceptions(session, "caught");
    await setPauseOnExceptions(session, "none");
    expect(calls.map((c) => c.params["state"])).toEqual(["all", "caught", "none"]);
  });
});

describe("waitForPause pauseReasons filter", () => {
  it("returns a buffered pause whose reason matches the allow-list and forwards data", async () => {
    const { session } = makeSession([
      { reason: "exception", hitBreakpoints: [], callFrames: [], data: { type: "object", description: "boom" } },
    ]);
    const result = await waitForPause(session, {
      timeoutMs: 50,
      pauseReasons: ["exception"],
    });
    expect(result.reason).toBe("exception");
    expect(result.data).toEqual({ type: "object", description: "boom" });
  });

  it("treats reasons outside the allow-list as unmatched and times out cooperatively", async () => {
    const { session } = makeSession([
      { reason: "other", hitBreakpoints: ["bp-1"], callFrames: [] },
    ]);
    await expect(
      waitForPause(session, { timeoutMs: 30, pauseReasons: ["exception"] }),
    ).rejects.toMatchObject({ code: "UNRELATED_PAUSE_TIMEOUT" });
  });

  it("waits for live exception pauses when buffer is empty", async () => {
    const { session, fireEvent } = makeSession([]);
    const promise = waitForPause(session, { timeoutMs: 200, pauseReasons: ["exception"] });
    setTimeout(() => {
      fireEvent({ reason: "exception", hitBreakpoints: [], callFrames: [], data: { type: "string", value: "boom" } });
    }, 5);
    const result = await promise;
    expect(result.reason).toBe("exception");
    expect(result.data).toEqual({ type: "string", value: "boom" });
  });
});

describe("removeBreakpoint", () => {
  it("calls Debugger.removeBreakpoint with the supplied id", async () => {
    const { session, calls } = makeSendSession(() => ({}));
    await removeBreakpoint(session, "bp-1");
    expect(calls[0]?.method).toBe("Debugger.removeBreakpoint");
    expect(calls[0]?.params["breakpointId"]).toBe("bp-1");
  });
});

describe("resume", () => {
  it("calls Debugger.resume", async () => {
    const { session, calls } = makeSendSession(() => ({}));
    await resume(session);
    expect(calls[0]?.method).toBe("Debugger.resume");
  });

  it("marks the session running once the resume is acknowledged", async () => {
    const { session } = makeSendSession(() => ({}));
    const pause: PauseEvent = { reason: "other", hitBreakpoints: ["bp-1"], callFrames: [] };
    session.debuggerState.paused = true;
    session.debuggerState.currentPause = pause;
    await resume(session);
    expect(session.debuggerState.paused).toBe(false);
    expect(session.debuggerState.currentPause).toBeUndefined();
  });

  it("keeps a newer pause that arrived before the resume acknowledgement was handled", async () => {
    const resumedPause: PauseEvent = { reason: "other", hitBreakpoints: ["bp-1"], callFrames: [] };
    const newerPause: PauseEvent = { reason: "other", hitBreakpoints: ["bp-1"], callFrames: [], receivedAtMs: 2 };
    const { session } = makeSendSession(() => {
      // Debugger.resumed and the next Debugger.paused can be read in the same
      // chunk as the response, before the awaiting code continues.
      session.debuggerState.paused = true;
      session.debuggerState.currentPause = newerPause;
      return {};
    });
    session.debuggerState.paused = true;
    session.debuggerState.currentPause = resumedPause;
    await resume(session);
    expect(session.debuggerState.paused).toBe(true);
    expect(session.debuggerState.currentPause).toBe(newerPause);
  });
});

describe("evaluateOnFrame / evaluateGlobal / getProperties", () => {
  it("evaluateOnFrame routes via Debugger.evaluateOnCallFrame with silent: true", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "string", value: "ok" } }));
    await evaluateOnFrame(session, "frame-1", "1+1");
    expect(calls[0]?.method).toBe("Debugger.evaluateOnCallFrame");
    expect(calls[0]?.params["callFrameId"]).toBe("frame-1");
    expect(calls[0]?.params["expression"]).toBe("1+1");
    expect(calls[0]?.params["silent"]).toBe(true);
    expect(calls[0]?.params).not.toHaveProperty("throwOnSideEffect");
  });

  it("evaluateOnFrame forwards an explicit throwOnSideEffect guard", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "number", value: 2 } }));
    await evaluateOnFrame(session, "frame-1", "1+1", { throwOnSideEffect: true });
    expect(calls[0]?.params["throwOnSideEffect"]).toBe(true);
  });

  it("evaluateGlobal routes via Runtime.evaluate with silent: true", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "string", value: "ok" } }));
    await evaluateGlobal(session, "1+1");
    expect(calls[0]?.method).toBe("Runtime.evaluate");
    expect(calls[0]?.params["silent"]).toBe(true);
  });

  it("evaluateGlobal awaits a returned promise in the same request when the isolate can run", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "number", value: 42 } }));
    await evaluateGlobal(session, "Promise.resolve(42)");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params["awaitPromise"]).toBe(true);
  });

  it.each([
    ["waits for a debugger", { waitingForDebugger: true }],
    ["is paused", { paused: true }],
  ] as const)("evaluateGlobal in an isolate that %s returns a promise unawaited, with a rejection handler", async (_label, state) => {
    const { session, calls } = makeSendSession((call) => (call.method === "Runtime.evaluate"
      ? { result: { type: "object", subtype: "promise", objectId: "promise-1" } }
      : {}));
    Object.assign(session.debuggerState, state);
    const result = await evaluateGlobal(session, "Promise.reject(new Error('x'))");
    expect(result.result?.subtype).toBe("promise");
    expect(calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Runtime.callFunctionOn"]);
    expect(calls[0]?.params).not.toHaveProperty("awaitPromise");
    expect(calls[1]?.params["objectId"]).toBe("promise-1");
  });

  it("evaluateGlobal in a paused isolate leaves a result that is no promise alone", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "number", value: 2 } }));
    session.debuggerState.paused = true;
    await evaluateGlobal(session, "1+1");
    expect(calls.map((call) => call.method)).toEqual(["Runtime.evaluate"]);
  });

  it("runSetupEvals stops waiting for an expression's promise once its signal aborts", async () => {
    const { session } = makeSendSession(async () => await new Promise<never>(() => undefined));
    const controller = new AbortController();
    const setup = runSetupEvals(session, ["new Promise(() => {})"], controller.signal);
    controller.abort();
    await expect(setup).rejects.toMatchObject({ code: "ABORTED" });
  });


  // V8 gives up on a promise nothing can settle any more, as Node 22 does for
  // one that nothing in the app references.
  const collected = (): never => {
    throw new CfInspectorError(
      "CDP_REQUEST_FAILED",
      "CDP request 4 failed: Promise was collected",
      JSON.stringify({ code: -32_000, message: "Promise was collected" }),
    );
  };

  it("evaluateGlobal says why a promise that V8 collected never settled", async () => {
    const { session } = makeSendSession(collected);
    await expect(evaluateGlobal(session, "new Promise(() => {})")).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
      message: expect.stringContaining("can never settle") as unknown,
    });
  });

  it("runSetupEvals reports a promise that V8 collected as a failed setup evaluation", async () => {
    const { session } = makeSendSession(collected);
    await expect(runSetupEvals(session, ["new Promise(() => {})"])).rejects.toMatchObject({
      code: "SETUP_EVAL_FAILED",
      message: expect.stringContaining("can never settle") as unknown,
    });
  });

  it("runSetupEvals runs nothing once its signal has aborted", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "undefined" } }));
    const controller = new AbortController();
    controller.abort();
    await expect(runSetupEvals(session, ["globalThis.setUp = 1"], controller.signal))
      .rejects.toMatchObject({ code: "ABORTED" });
    expect(calls).toHaveLength(0);
  });

  it("runSetupEvals evaluates setup expressions sequentially", async () => {
    const { session, calls } = makeSendSession(() => ({ result: { type: "undefined" } }));
    await runSetupEvals(session, ["globalThis.first = 1", "globalThis.second = 2"]);
    expect(calls.map((call) => call.method)).toEqual(["Runtime.evaluate", "Runtime.evaluate"]);
    expect(calls.map((call) => call.params["expression"])).toEqual([
      "globalThis.first = 1",
      "globalThis.second = 2",
    ]);
  });

  it("runSetupEvals throws SETUP_EVAL_FAILED with exception.description first", async () => {
    const { session } = makeSendSession(() => ({
      exceptionDetails: {
        text: "text fallback",
        exception: { description: "ReferenceError: setup boom" },
      },
    }));
    await expect(runSetupEvals(session, ["missing.setup"])).rejects.toMatchObject({
      code: "SETUP_EVAL_FAILED",
      message: "ReferenceError: setup boom",
    });
  });

  it("runSetupEvals falls back to exceptionDetails.text", async () => {
    const { session } = makeSendSession(() => ({
      exceptionDetails: { text: "setup text failure" },
    }));
    await expect(runSetupEvals(session, ["throw new Error('x')"])).rejects.toMatchObject({
      code: "SETUP_EVAL_FAILED",
      message: "setup text failure",
    });
  });

  it("runSetupEvals falls back to a setup evaluation message", async () => {
    const { session } = makeSendSession(() => ({ exceptionDetails: {} }));
    await expect(runSetupEvals(session, ["throw 1"])).rejects.toMatchObject({
      code: "SETUP_EVAL_FAILED",
      message: "setup evaluation failed",
    });
  });

  it("getProperties parses out the result array", async () => {
    const { session, calls } = makeSendSession(() => ({
      result: [
        { name: "a", value: { type: "number", value: 1 } },
        { name: "b", value: { type: "number", value: 2 } },
      ],
    }));
    const props = await getProperties(session, "obj-7");
    expect(calls[0]?.method).toBe("Runtime.getProperties");
    expect(calls[0]?.params["objectId"]).toBe("obj-7");
    expect(props).toHaveLength(2);
  });

  it("getProperties returns an empty array when CDP returns a non-array", async () => {
    const { session } = makeSendSession(() => ({ result: undefined }));
    const props = await getProperties(session, "obj-x");
    expect(props).toEqual([]);
  });
});

describe("validateExpression", () => {
  it("resolves when CDP reports no exceptionDetails", async () => {
    const { session, calls } = makeSendSession(() => ({ scriptId: "s-1" }));
    await expect(validateExpression(session, "1+1")).resolves.toBeUndefined();
    expect(calls[0]?.method).toBe("Runtime.compileScript");
    expect(calls[0]?.params["expression"]).toBe("1+1");
    expect(calls[0]?.params["persistScript"]).toBe(false);
  });

  it("throws INVALID_EXPRESSION with the exception.description when V8 reports a SyntaxError", async () => {
    const { session } = makeSendSession(() => ({
      exceptionDetails: { exception: { description: "SyntaxError: Unexpected token ')'" } },
    }));
    await expect(validateExpression(session, "1+)")).rejects.toMatchObject({
      code: "INVALID_EXPRESSION",
      message: expect.stringContaining("SyntaxError"),
    });
  });

  it("falls back to exceptionDetails.text when no exception object is present", async () => {
    const { session } = makeSendSession(() => ({
      exceptionDetails: { text: "compile failed" },
    }));
    await expect(validateExpression(session, "")).rejects.toMatchObject({
      code: "INVALID_EXPRESSION",
      message: "compile failed",
    });
  });

  it("uses a sentinel sourceURL so the validation script is identifiable in CDP logs", async () => {
    const { session, calls } = makeSendSession(() => ({ scriptId: "s-1" }));
    await validateExpression(session, "x");
    expect(calls[0]?.params["sourceURL"]).toBe("<cf-inspector-validate>");
  });

  /** Answers `Runtime.compileScript` as V8 does, with the same syntax rules. */
  const compileLikeV8 = (call: SendCall): unknown => {
    try {
      new Script(String(call.params["expression"]));
      return { scriptId: "s-1" };
    } catch (error: unknown) {
      return { exceptionDetails: { exception: { description: `SyntaxError: ${(error as Error).message}` } } };
    }
  };

  // A private name is valid in the class method where the breakpoint stops,
  // and V8 evaluates a condition there, so the check must accept it.
  it.each(["this.#count > 1", "#count in this && this.#count", "a.b; this.#count"])(
    "accepts %j, checked inside a class that declares its private names",
    async (expression) => {
      const { session, calls } = makeSendSession(compileLikeV8);
      await expect(validateExpression(session, expression)).resolves.toBeUndefined();
      expect(calls).toHaveLength(2);
    },
  );

  it("still catches a syntax error next to a private name", async () => {
    const { session } = makeSendSession(compileLikeV8);
    await expect(validateExpression(session, "this.#count ===")).rejects.toMatchObject({ code: "INVALID_EXPRESSION" });
  });

  it.each(["\"#constructor\"", "local.tag === \"#x\" ? 010 : 1", "a // #b"])(
    "checks %j as written: a # in a string or comment is no private name",
    async (expression) => {
      const { session, calls } = makeSendSession(compileLikeV8);
      await expect(validateExpression(session, expression)).resolves.toBeUndefined();
      expect(calls).toHaveLength(1);
    },
  );
});
