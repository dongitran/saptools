import { describe, expect, it, vi } from "vitest";

import type { CdpClient } from "../../src/cdp/client.js";
import {
  evaluateGlobal,
  evaluateOnFrame,
  getPrimitiveValue,
  getProperties,
} from "../../src/inspector/runtime.js";
import type { InspectorSession } from "../../src/inspector/types.js";
import { CfInspectorError } from "../../src/types.js";
import type { PauseEvent } from "../../src/types.js";

interface Deferred {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

/** A session whose answers the test gives, one request at a time. */
function makeManualSession(): { session: InspectorSession; sent: string[]; open: Deferred[] } {
  const sent: string[] = [];
  const open: Deferred[] = [];
  const send = vi.fn(async (method: string) => {
    sent.push(method);
    return await new Promise((resolve, reject) => {
      open.push({ method, resolve, reject });
    });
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
  return { session, sent, open };
}

function pauseEvent(): PauseEvent {
  return { reason: "other", hitBreakpoints: [], callFrames: [] };
}

function terminatedError(): CfInspectorError {
  return new CfInspectorError(
    "CDP_REQUEST_FAILED",
    "CDP request 7 failed: Execution was terminated",
    JSON.stringify({ code: -32_000, message: "Execution was terminated" }),
  );
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function answer(open: Deferred[], method: string, value: unknown): void {
  const index = open.findIndex((request) => request.method === method);
  const request = open.splice(index, 1)[0];
  request?.resolve(value);
}

function fail(open: Deferred[], method: string, error: unknown): void {
  const index = open.findIndex((request) => request.method === method);
  const request = open.splice(index, 1)[0];
  request?.reject(error);
}

// Node aborts the process when a debugger reads object properties of an
// isolate after an evaluation there ran into a termination, as
// worker.terminate() causes for a paused worker.
describe("property reads after an evaluation in the same isolate", () => {
  it("are sent at once while no evaluation is waiting for its answer", async () => {
    const { session, sent } = makeManualSession();
    session.debuggerState.paused = true;
    void getProperties(session, "object-1");
    void evaluateOnFrame(session, "frame-1", "count");
    expect(sent).toEqual(["Runtime.getProperties", "Debugger.evaluateOnCallFrame"]);
    await settle();
  });

  it("wait until every evaluation sent before them has answered", async () => {
    const { session, sent, open } = makeManualSession();
    session.debuggerState.paused = true;
    const evaluation = evaluateOnFrame(session, "frame-1", "count");
    const read = getProperties(session, "object-1");
    await settle();
    expect(sent).toEqual(["Debugger.evaluateOnCallFrame"]);
    answer(open, "Debugger.evaluateOnCallFrame", { result: { type: "number", value: 1 } });
    await evaluation;
    await settle();
    expect(sent).toEqual(["Debugger.evaluateOnCallFrame", "Runtime.getProperties"]);
    answer(open, "Runtime.getProperties", { result: [] });
    await expect(read).resolves.toEqual([]);
  });

  it("are refused, without a request, once an evaluation in the same pause ran into a termination", async () => {
    const { session, sent, open } = makeManualSession();
    session.debuggerState.paused = true;
    session.debuggerState.currentPause = pauseEvent();
    const evaluation = evaluateOnFrame(session, "frame-1", "count");
    const read = getProperties(session, "object-1");
    const primitive = getPrimitiveValue(session, "object-2");
    fail(open, "Debugger.evaluateOnCallFrame", terminatedError());
    await expect(evaluation).rejects.toThrow("Execution was terminated");
    await expect(read).rejects.toThrow("Execution was terminated");
    await expect(primitive).rejects.toThrow("Execution was terminated");
    expect(sent).toEqual(["Debugger.evaluateOnCallFrame"]);
  });

  it("count a termination reported as an exception of the evaluation", async () => {
    const { session, sent, open } = makeManualSession();
    session.debuggerState.paused = true;
    session.debuggerState.currentPause = pauseEvent();
    const evaluation = evaluateOnFrame(session, "frame-1", "count");
    answer(open, "Debugger.evaluateOnCallFrame", {
      exceptionDetails: { text: "Uncaught", exception: { description: "Error: Execution was terminated" } },
    });
    await evaluation;
    await expect(getProperties(session, "object-1")).rejects.toThrow("Execution was terminated");
    expect(sent).toEqual(["Debugger.evaluateOnCallFrame"]);
  });

  it("are sent again in a later pause", async () => {
    const { session, sent, open } = makeManualSession();
    session.debuggerState.paused = true;
    session.debuggerState.currentPause = pauseEvent();
    const evaluation = evaluateOnFrame(session, "frame-1", "count");
    fail(open, "Debugger.evaluateOnCallFrame", terminatedError());
    await expect(evaluation).rejects.toThrow("Execution was terminated");
    session.debuggerState.currentPause = pauseEvent();
    const read = getProperties(session, "object-1");
    expect(sent).toEqual(["Debugger.evaluateOnCallFrame", "Runtime.getProperties"]);
    answer(open, "Runtime.getProperties", { result: [] });
    await expect(read).resolves.toEqual([]);
  });

  it("are not held back by an evaluation that failed otherwise", async () => {
    const { session, sent, open } = makeManualSession();
    session.debuggerState.paused = true;
    session.debuggerState.currentPause = pauseEvent();
    const evaluation = evaluateOnFrame(session, "frame-1", "count");
    fail(open, "Debugger.evaluateOnCallFrame", new CfInspectorError("CDP_REQUEST_FAILED", "CDP request 7 failed: Invalid call frame"));
    await expect(evaluation).rejects.toThrow("Invalid call frame");
    const read = getProperties(session, "object-1");
    await settle();
    expect(sent).toEqual(["Debugger.evaluateOnCallFrame", "Runtime.getProperties"]);
    answer(open, "Runtime.getProperties", { result: [] });
    await expect(read).resolves.toEqual([]);
  });

  it("also wait for a global evaluation", async () => {
    const { session, sent, open } = makeManualSession();
    session.debuggerState.paused = true;
    session.debuggerState.currentPause = pauseEvent();
    const evaluation = evaluateGlobal(session, "1 + 1");
    const read = getProperties(session, "object-1");
    await settle();
    expect(sent).toEqual(["Runtime.evaluate"]);
    fail(open, "Runtime.evaluate", terminatedError());
    await expect(evaluation).rejects.toThrow("Execution was terminated");
    await expect(read).rejects.toThrow("Execution was terminated");
    expect(sent).toEqual(["Runtime.evaluate"]);
  });

  it("are not held back in an isolate that runs, where an evaluation can await a promise for long", async () => {
    const { session, sent, open } = makeManualSession();
    const evaluation = evaluateGlobal(session, "new Promise(() => {})");
    const read = getProperties(session, "object-1");
    expect(sent).toEqual(["Runtime.evaluate", "Runtime.getProperties"]);
    answer(open, "Runtime.getProperties", { result: [] });
    await expect(read).resolves.toEqual([]);
    fail(open, "Runtime.evaluate", terminatedError());
    await expect(evaluation).rejects.toThrow("Execution was terminated");
    // Nothing is held against the isolate once it runs.
    const later = getProperties(session, "object-2");
    expect(sent).toEqual(["Runtime.evaluate", "Runtime.getProperties", "Runtime.getProperties"]);
    answer(open, "Runtime.getProperties", { result: [] });
    await expect(later).resolves.toEqual([]);
  });
});
