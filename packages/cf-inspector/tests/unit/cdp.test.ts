import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { CdpClient, createNodeWorkerClient } from "../../src/cdp/client.js";
import type { CdpTransport } from "../../src/cdp/client.js";
import { internalsForTesting as sessionInternals } from "../../src/inspector/session.js";
import { CfInspectorError } from "../../src/types.js";

class MockTransport extends EventEmitter {
  public sent: string[] = [];
  public closed = false;
  public readyState = 1;

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    this.closed = true;
    this.emit("close");
  }

  // satisfy CdpTransport via EventEmitter on/off
  public override on(event: string, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener);
  }
  public override off(event: string, listener: (...args: unknown[]) => void): this {
    return super.off(event, listener);
  }

  // helper
  receive(message: object): void {
    this.emit("message", JSON.stringify(message));
  }
}

async function connect(): Promise<{ client: CdpClient; transport: MockTransport }> {
  const transport = new MockTransport();
  const client = await CdpClient.connect({
    url: "ws://test",
    transportFactory: async (): Promise<CdpTransport> => transport,
    requestTimeoutMs: 200,
  });
  return { client, transport };
}

describe("CdpClient", () => {
  it("correlates request and response by id", async () => {
    const { client, transport } = await connect();
    const sendPromise = client.send("Debugger.enable");
    expect(transport.sent).toHaveLength(1);
    const sentRaw = transport.sent[0];
    expect(sentRaw).toBeDefined();
    const parsed = JSON.parse(sentRaw!) as { id: number; method: string };
    expect(parsed.method).toBe("Debugger.enable");
    transport.receive({ id: parsed.id, result: { ok: true } });
    await expect(sendPromise).resolves.toEqual({ ok: true });
    client.dispose();
  });

  it("reports when the first answer to a request sent after the wait started arrives", async () => {
    const { client, transport } = await connect();
    const nextResponse = client.nextResponseAt();
    const first = client.send("Debugger.removeBreakpoint");
    const second = client.send("Debugger.resume");
    const [firstSent, secondSent] = transport.sent.map((raw) => JSON.parse(raw) as { id: number });
    const before = performance.now();
    transport.receive({ id: firstSent?.id, result: {} });
    const at = await nextResponse;
    transport.receive({ id: secondSent?.id, result: {} });
    await Promise.all([first, second]);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(performance.now());
    client.dispose();
  });

  it("ignores answers to requests that were sent before the wait started", async () => {
    const { client, transport } = await connect();
    const earlier = client.send("NodeWorker.sendMessageToWorker");
    let settled = false;
    const nextResponse = client.nextResponseAt().then((at) => {
      settled = true;
      return at;
    });
    const later = client.send("Debugger.resume");
    const [earlierSent, laterSent] = transport.sent.map((raw) => JSON.parse(raw) as { id: number });
    transport.receive({ id: earlierSent?.id, result: {} });
    await earlier;
    await Promise.resolve();
    expect(settled).toBe(false);
    const before = performance.now();
    transport.receive({ id: laterSent?.id, result: {} });
    await later;
    expect(await nextResponse).toBeGreaterThanOrEqual(before);
    client.dispose();
  });

  it("ignores events and answers to unknown ids when waiting for the next response", async () => {
    const { client, transport } = await connect();
    let settled = false;
    const nextResponse = client.nextResponseAt().then((at) => {
      settled = true;
      return at;
    });
    const pending = client.send("Debugger.resume");
    transport.receive({ method: "Debugger.resumed", params: {} });
    transport.receive({ id: 999, result: {} });
    await Promise.resolve();
    expect(settled).toBe(false);
    transport.receive({ id: (JSON.parse(transport.sent[0] ?? "{}") as { id: number }).id, result: {} });
    await pending;
    await expect(nextResponse).resolves.toEqual(expect.any(Number));
    client.dispose();
  });

  it("resolves a pending next-response wait with undefined when the connection closes", async () => {
    const { client } = await connect();
    const nextResponse = client.nextResponseAt();
    client.dispose();
    await expect(nextResponse).resolves.toBeUndefined();
    await expect(client.nextResponseAt()).resolves.toBeUndefined();
  });

  it("rejects with CfInspectorError on protocol error reply", async () => {
    const { client, transport } = await connect();
    const sendPromise = client.send("Bogus.method");
    const parsed = JSON.parse(transport.sent[0] ?? "{}") as { id: number };
    transport.receive({ id: parsed.id, error: { code: -32601, message: "method not found" } });
    await expect(sendPromise).rejects.toBeInstanceOf(CfInspectorError);
    client.dispose();
  });

  it("times out a hung request with CDP_REQUEST_FAILED", async () => {
    const { client } = await connect();
    await expect(client.send("Stuck.method")).rejects.toMatchObject({
      code: "CDP_REQUEST_FAILED",
    });
    client.dispose();
  });

  it("uses a 60-second request timeout by default", async () => {
    const transport = new MockTransport();
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const client = await CdpClient.connect({
      url: "ws://test",
      transportFactory: async (): Promise<CdpTransport> => transport,
    });

    try {
      const request = client.send("Debugger.enable");
      const parsed = JSON.parse(transport.sent[0] ?? "{}") as { id: number };
      transport.receive({ id: parsed.id, result: { ok: true } });

      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
      await expect(request).resolves.toEqual({ ok: true });
    } finally {
      client.dispose();
      timeoutSpy.mockRestore();
    }
  });

  it("emits subscribed events to listeners", async () => {
    const { client, transport } = await connect();
    const handler = vi.fn();
    client.on("Debugger.paused", handler);
    transport.receive({ method: "Debugger.paused", params: { reason: "breakpoint" } });
    expect(handler).toHaveBeenCalledWith({ reason: "breakpoint" });
    client.dispose();
  });

  it("waitFor resolves when a matching event arrives", async () => {
    const { client, transport } = await connect();
    const promise = client.waitFor<{ reason: string }>("Debugger.paused", {
      timeoutMs: 200,
      predicate: (params) => params.reason === "breakpoint",
    });
    transport.receive({ method: "Debugger.paused", params: { reason: "step" } });
    transport.receive({ method: "Debugger.paused", params: { reason: "breakpoint" } });
    await expect(promise).resolves.toEqual({ reason: "breakpoint" });
    client.dispose();
  });

  it("waitFor rejects with BREAKPOINT_NOT_HIT on timeout", async () => {
    const { client } = await connect();
    await expect(
      client.waitFor("Debugger.paused", { timeoutMs: 50 }),
    ).rejects.toMatchObject({ code: "BREAKPOINT_NOT_HIT" });
    client.dispose();
  });

  it("waitFor rejects immediately when its signal is already aborted", async () => {
    const { client } = await connect();
    const controller = new AbortController();
    controller.abort();

    await expect(client.waitFor("Debugger.paused", {
      timeoutMs: 200,
      signal: controller.signal,
    })).rejects.toMatchObject({ code: "ABORTED" });
    client.dispose();
  });

  it("waitFor rejects when its signal aborts during an active wait", async () => {
    const { client } = await connect();
    const controller = new AbortController();
    const pending = client.waitFor("Debugger.paused", {
      timeoutMs: 200,
      signal: controller.signal,
    });

    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
    client.dispose();
  });

  it("cleans up an aborted wait so the client can wait for the same event again", async () => {
    const { client, transport } = await connect();
    const controller = new AbortController();
    const aborted = client.waitFor("Debugger.paused", {
      timeoutMs: 200,
      signal: controller.signal,
    });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ code: "ABORTED" });

    const next = client.waitFor<{ reason: string }>("Debugger.paused", { timeoutMs: 200 });
    transport.receive({ method: "Debugger.paused", params: { reason: "step" } });

    await expect(next).resolves.toEqual({ reason: "step" });
    client.dispose();
  });

  it("rejects pending requests when the transport closes", async () => {
    const { client, transport } = await connect();
    const promise = client.send("Debugger.enable");
    transport.emit("close");
    await expect(promise).rejects.toBeInstanceOf(CfInspectorError);
    expect(client.isClosed).toBe(true);
  });

  it("sending after dispose throws", async () => {
    const { client } = await connect();
    client.dispose();
    await expect(client.send("Debugger.enable")).rejects.toBeInstanceOf(CfInspectorError);
  });

  it("waitFor on a disposed client rejects with INSPECTOR_CONNECTION_FAILED", async () => {
    const { client } = await connect();
    client.dispose();
    await expect(client.waitFor("Debugger.paused", { timeoutMs: 50 })).rejects.toBeInstanceOf(
      CfInspectorError,
    );
  });

  it("rejects send when the transport throws synchronously", async () => {
    const transport = new MockTransport();
    const client = await CdpClient.connect({
      url: "ws://test",
      transportFactory: async () => transport,
      requestTimeoutMs: 200,
    });
    transport.send = (): void => {
      throw new Error("transport down");
    };
    await expect(client.send("Debugger.enable")).rejects.toMatchObject({
      code: "CDP_REQUEST_FAILED",
    });
    client.dispose();
  });

  it("dispose is idempotent", async () => {
    const { client } = await connect();
    client.dispose();
    client.dispose();
    expect(client.isClosed).toBe(true);
  });

  it("onClose fires for an already-closed client", async () => {
    const { client } = await connect();
    client.dispose();
    const handler = vi.fn();
    client.onClose(handler);
    await new Promise((r) => setTimeout(r, 0));
    expect(handler).toHaveBeenCalled();
  });

  it("onClose fires when the transport later closes", async () => {
    const { client, transport } = await connect();
    const handler = vi.fn();
    const off = client.onClose(handler);
    transport.emit("close");
    expect(handler).toHaveBeenCalled();
    off();
  });

  it("forwards connectTimeoutMs to the transport factory so the WS handshake cannot hang forever", async () => {
    const factoryArgs: { url: string; options: unknown }[] = [];
    const transport = new MockTransport();
    await CdpClient.connect({
      url: "ws://test",
      transportFactory: async (url, options): Promise<CdpTransport> => {
        factoryArgs.push({ url, options });
        return transport;
      },
      connectTimeoutMs: 1234,
    });
    expect(factoryArgs).toHaveLength(1);
    expect(factoryArgs[0]?.options).toEqual({ connectTimeoutMs: 1234 });
  });

  it("omits connectTimeoutMs from factory options when not provided", async () => {
    const factoryArgs: { url: string; options: unknown }[] = [];
    const transport = new MockTransport();
    await CdpClient.connect({
      url: "ws://test",
      transportFactory: async (url, options): Promise<CdpTransport> => {
        factoryArgs.push({ url, options });
        return transport;
      },
    });
    expect(factoryArgs[0]?.options).toEqual({});
  });

  it("treats a throwing predicate as a rejection so the message pipeline keeps running", async () => {
    const { client, transport } = await connect();
    let predicateCalls = 0;
    const promise = client.waitFor<{ reason: string }>("Debugger.paused", {
      timeoutMs: 200,
      predicate: (params) => {
        predicateCalls += 1;
        if (params.reason === "boom") {
          throw new Error("predicate exploded");
        }
        return params.reason === "ok";
      },
    });
    transport.receive({ method: "Debugger.paused", params: { reason: "boom" } });
    transport.receive({ method: "Debugger.paused", params: { reason: "ok" } });
    await expect(promise).resolves.toEqual({ reason: "ok" });
    expect(predicateCalls).toBe(2);
    client.dispose();
  });

  it("does not crash the message pipeline when a subscribed listener throws", async () => {
    const { client, transport } = await connect();
    const settled: unknown[] = [];
    client.on("Debugger.paused", () => {
      throw new Error("listener exploded");
    });
    client.on("Debugger.paused", (params) => {
      settled.push(params);
    });
    // Without safeEmit, the first listener's throw would prevent later
    // listeners (and, more importantly, response correlation on subsequent
    // messages) from running.
    transport.receive({ method: "Debugger.paused", params: { reason: "x" } });
    expect(settled).toEqual([{ reason: "x" }]);
    // Subsequent request/response must still complete.
    const sendPromise = client.send("Debugger.enable");
    const parsed = JSON.parse(transport.sent[0] ?? "{}") as { id: number };
    transport.receive({ id: parsed.id, result: { ok: true } });
    await expect(sendPromise).resolves.toEqual({ ok: true });
    client.dispose();
  });

  it("routes nested worker requests through NodeWorker.sendMessageToWorker", async () => {
    const { client: parent, transport } = await connect();
    const worker = await createNodeWorkerClient(parent, "worker-session-1");
    const resultPromise = worker.send("Runtime.evaluate", { expression: "workerValue" });
    const outer = JSON.parse(transport.sent[0] ?? "{}") as {
      id?: number;
      method?: string;
      params?: { sessionId?: string; message?: string };
    };
    expect(outer.method).toBe("NodeWorker.sendMessageToWorker");
    expect(outer.params?.sessionId).toBe("worker-session-1");
    const inner = JSON.parse(outer.params?.message ?? "{}") as { id?: number; method?: string };
    expect(inner.method).toBe("Runtime.evaluate");
    transport.receive({ id: outer.id, result: {} });
    transport.receive({
      method: "NodeWorker.receivedMessageFromWorker",
      params: {
        sessionId: "worker-session-1",
        message: JSON.stringify({ id: inner.id, result: { result: { value: 42 } } }),
      },
    });
    await expect(resultPromise).resolves.toEqual({ result: { value: 42 } });
    worker.dispose();
    parent.dispose();
  });

  it("isolates nested worker events by session id", async () => {
    const { client: parent, transport } = await connect();
    const first = await createNodeWorkerClient(parent, "worker-session-1");
    const second = await createNodeWorkerClient(parent, "worker-session-2");
    const firstListener = vi.fn();
    const secondListener = vi.fn();
    first.on("Debugger.paused", firstListener);
    second.on("Debugger.paused", secondListener);
    transport.receive({
      method: "NodeWorker.receivedMessageFromWorker",
      params: {
        sessionId: "worker-session-2",
        message: JSON.stringify({ method: "Debugger.paused", params: { reason: "other" } }),
      },
    });
    expect(firstListener).not.toHaveBeenCalled();
    expect(secondListener).toHaveBeenCalledWith({ reason: "other" });
    first.dispose();
    second.dispose();
    parent.dispose();
  });

  it("refuses a worker client on a parent connection that has closed, without an uncaught error", async () => {
    const { client: parent } = await connect();
    parent.dispose(new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "The target process is exiting"));
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      await expect(createNodeWorkerClient(parent, "worker-session-1")).rejects.toThrow("The target process is exiting");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });

  it("closes a worker client whose parent closes before the client is listening", async () => {
    const { client: parent, transport } = await connect();
    const pending = createNodeWorkerClient(parent, "worker-session-1");
    // The parent closes while the worker client is still being created.
    transport.emit("close");
    const worker = await pending.catch(() => undefined);
    expect(worker === undefined || worker.isClosed).toBe(true);
  });

  it("fails a worker client whose parent closes while it is created with the parent's reason", async () => {
    const { client: parent } = await connect();
    const pending = createNodeWorkerClient(parent, "worker-session-1");
    parent.dispose(new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "The target process is exiting"));
    await expect(pending).rejects.toThrow("The target process is exiting");
  });

  it("closes only the matching nested client when a worker detaches", async () => {
    const { client: parent, transport } = await connect();
    const first = await createNodeWorkerClient(parent, "worker-session-1");
    const second = await createNodeWorkerClient(parent, "worker-session-2");
    transport.receive({
      method: "NodeWorker.detachedFromWorker",
      params: { sessionId: "worker-session-1" },
    });
    expect(first.isClosed).toBe(true);
    expect(second.isClosed).toBe(false);
    expect(parent.isClosed).toBe(false);
    second.dispose();
    parent.dispose();
  });

  it("carries more than ten worker clients on one parent without a listener-leak warning", async () => {
    const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const { client: parent } = await connect();
      const workers = await Promise.all(
        Array.from({ length: 12 }, async (_, index) =>
          await createNodeWorkerClient(parent, `worker-session-${index.toString()}`)),
      );
      expect(warnings).not.toHaveBeenCalled();
      for (const worker of workers) {
        worker.dispose();
      }
      parent.dispose();
    } finally {
      warnings.mockRestore();
    }
  });
});

describe("CdpClient progress events", () => {
  function settledState(promise: Promise<unknown>): { readonly current: () => string } {
    let state = "pending";
    promise.then(() => {
      state = "resolved";
    }, (error: unknown) => {
      state = error instanceof CfInspectorError ? `rejected:${error.code}` : "rejected";
    });
    return { current: (): string => state };
  }

  it("restarts a request's timeout on each of its progress events", async () => {
    vi.useFakeTimers();
    try {
      const { client, transport } = await connect();
      const enabling = client.send("Debugger.enable", {}, { progressEvents: ["Debugger.scriptParsed"] });
      const { id } = JSON.parse(transport.sent[0] ?? "{}") as { id: number };
      for (let index = 0; index < 5; index += 1) {
        await vi.advanceTimersByTimeAsync(150);
        transport.receive({ method: "Debugger.scriptParsed", params: { scriptId: index.toString(), url: "" } });
      }
      await vi.advanceTimersByTimeAsync(150);
      transport.receive({ id, result: {} });
      await expect(enabling).resolves.toEqual({});
      transport.receive({ method: "Debugger.scriptParsed", params: { scriptId: "late", url: "" } });
      expect(vi.getTimerCount()).toBe(0);
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still times out a request once its progress events stop", async () => {
    vi.useFakeTimers();
    try {
      const { client, transport } = await connect();
      const enabling = settledState(
        client.send("Debugger.enable", {}, { progressEvents: ["Debugger.scriptParsed"] }),
      );
      await vi.advanceTimersByTimeAsync(150);
      transport.receive({ method: "Debugger.scriptParsed", params: { scriptId: "1", url: "" } });
      await vi.advanceTimersByTimeAsync(199);
      expect(enabling.current()).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      expect(enabling.current()).toBe("rejected:CDP_REQUEST_FAILED");
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not extend a request that named no progress events", async () => {
    vi.useFakeTimers();
    try {
      const { client, transport } = await connect();
      const evaluation = settledState(client.send("Runtime.evaluate", { expression: "1" }));
      await vi.advanceTimersByTimeAsync(150);
      transport.receive({ method: "Debugger.scriptParsed", params: { scriptId: "1", url: "" } });
      await vi.advanceTimersByTimeAsync(50);
      expect(evaluation.current()).toBe("rejected:CDP_REQUEST_FAILED");
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps session setup alive while Debugger.enable streams scripts for longer than the request timeout", async () => {
    vi.useFakeTimers();
    try {
      const { client, transport } = await connect();
      const target = {
        description: "node.js instance",
        id: "target-1",
        type: "node",
        title: "fixture",
        url: "file:///app.js",
        webSocketDebuggerUrl: "ws://test",
      };
      const setup = sessionInternals.initSession(client, target, { kind: "main" });
      const sent = transport.sent.map((raw) => JSON.parse(raw) as { id: number; method: string });
      const runtimeEnable = sent.find((message) => message.method === "Runtime.enable");
      const debuggerEnable = sent.find((message) => message.method === "Debugger.enable");
      transport.receive({ id: runtimeEnable?.id, result: {} });
      for (let index = 0; index < 4; index += 1) {
        await vi.advanceTimersByTimeAsync(150);
        transport.receive({
          method: "Debugger.scriptParsed",
          params: { scriptId: index.toString(), url: `file:///app/${index.toString()}.js` },
        });
      }
      transport.receive({ id: debuggerEnable?.id, result: { debuggerId: "d-1" } });
      const session = await setup;
      expect([...session.scripts.keys()]).toEqual(["0", "1", "2", "3"]);
      client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the connection when the target's default context goes away, and not for a vm context", async () => {
    const { client, transport } = await connect();
    const target = {
      description: "node.js instance",
      id: "target-1",
      type: "node",
      title: "fixture",
      url: "file:///app.js",
      webSocketDebuggerUrl: "ws://test",
    };
    const setup = sessionInternals.initSession(client, target, { kind: "main" });
    for (const message of transport.sent.map((raw) => JSON.parse(raw) as { id: number })) {
      transport.receive({ id: message.id, result: {} });
    }
    await setup;
    transport.receive({ method: "Runtime.executionContextCreated", params: { context: { id: 1, auxData: { isDefault: true } } } });
    transport.receive({ method: "Runtime.executionContextCreated", params: { context: { id: 2, auxData: { isDefault: false } } } });
    transport.receive({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 2 } });
    expect(client.isClosed).toBe(false);
    const pending = client.send("Debugger.resume");
    transport.receive({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 1 } });
    expect(client.isClosed).toBe(true);
    await expect(pending).rejects.toThrow("The target process is exiting");
  });

  it("leaves a worker's own exit to NodeWorker.detachedFromWorker", async () => {
    const { client, transport } = await connect();
    const target = {
      description: "worker",
      id: "worker-1",
      type: "node",
      title: "worker",
      url: "file:///worker.js",
      webSocketDebuggerUrl: "ws://test",
    };
    const setup = sessionInternals.initSession(client, target, { kind: "worker", workerId: "1" });
    for (const message of transport.sent.map((raw) => JSON.parse(raw) as { id: number })) {
      transport.receive({ id: message.id, result: {} });
    }
    await setup;
    transport.receive({ method: "Runtime.executionContextCreated", params: { context: { id: 1, auxData: { isDefault: true } } } });
    transport.receive({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 1 } });
    expect(client.isClosed).toBe(false);
    client.dispose();
  });

  it("hands the target's exit to onTargetExit when one is given, once", async () => {
    const { client, transport } = await connect();
    const target = {
      description: "node.js instance",
      id: "target-1",
      type: "node",
      title: "fixture",
      url: "file:///app.js",
      webSocketDebuggerUrl: "ws://test",
    };
    const onTargetExit = vi.fn();
    const setup = sessionInternals.initSession(client, target, { kind: "main" }, { onTargetExit });
    for (const message of transport.sent.map((raw) => JSON.parse(raw) as { id: number })) {
      transport.receive({ id: message.id, result: {} });
    }
    await setup;
    transport.receive({ method: "Runtime.executionContextCreated", params: { context: { id: 1, auxData: { isDefault: true } } } });
    transport.receive({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 1 } });
    transport.receive({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 1 } });
    expect(onTargetExit).toHaveBeenCalledTimes(1);
    expect(client.isClosed).toBe(false);
    client.dispose();
  });

  it("bounds the scripts V8 keeps, and keeps scripts without a URL out of the session", async () => {
    const { client, transport } = await connect();
    const target = {
      description: "node.js instance",
      id: "target-1",
      type: "node",
      title: "fixture",
      url: "file:///app.js",
      webSocketDebuggerUrl: "ws://test",
    };
    const setup = sessionInternals.initSession(client, target, { kind: "main" });
    const sent = transport.sent.map((raw) => JSON.parse(raw) as { id: number; method: string; params: Record<string, unknown> });
    // Every breakpoint condition run is a new script; V8 keeps them all without
    // a cap, and its cap counts only their source bytes, far fewer than they
    // take, so none is kept.
    expect(sent.find((message) => message.method === "Debugger.enable")?.params).toEqual({ maxScriptsCacheSize: 0 });
    for (const message of sent) {
      transport.receive({ id: message.id, result: {} });
    }
    const session = await setup;
    transport.receive({ method: "Debugger.scriptParsed", params: { scriptId: "1", url: "file:///app/a.js" } });
    transport.receive({ method: "Debugger.scriptParsed", params: { scriptId: "2", url: "" } });
    expect([...session.scripts.keys()]).toEqual(["1"]);
    client.dispose();
  });

  it("forgets a buffered pause once the isolate has resumed", async () => {
    const { client, transport } = await connect();
    const target = {
      description: "node.js instance",
      id: "target-1",
      type: "node",
      title: "fixture",
      url: "file:///app.js",
      webSocketDebuggerUrl: "ws://test",
    };
    const setup = sessionInternals.initSession(client, target, { kind: "main" });
    for (const raw of transport.sent) {
      transport.receive({ id: (JSON.parse(raw) as { id: number }).id, result: {} });
    }
    const session = await setup;
    const paused = { reason: "other", hitBreakpoints: ["bp-1"], callFrames: [] };
    // A pause that lost a race is resumed by the race; the next wait must not
    // return it, since its call frames are gone.
    transport.receive({ method: "Debugger.paused", params: paused });
    transport.receive({ method: "Debugger.resumed", params: {} });
    expect(session.pauseBuffer).toEqual([]);
    transport.receive({ method: "Debugger.paused", params: paused });
    expect(session.pauseBuffer).toHaveLength(1);
    client.dispose();
  });

  it("marks a worker ended once its own default context is destroyed", async () => {
    const { client, transport } = await connect();
    const target = {
      description: "Node worker sub-session",
      id: "1",
      title: "pool",
      type: "worker",
      url: "file:///pool.js",
      webSocketDebuggerUrl: "node-worker://w1",
    };
    const setup = sessionInternals.initSession(client, target, { kind: "worker", workerId: "1" });
    transport.receive({ method: "Runtime.executionContextCreated", params: { context: { id: 1, auxData: { isDefault: true } } } });
    transport.receive({ method: "Runtime.executionContextCreated", params: { context: { id: 2, auxData: { isDefault: false } } } });
    for (const raw of transport.sent) {
      transport.receive({ id: (JSON.parse(raw) as { id: number }).id, result: {} });
    }
    const session = await setup;
    // A vm context of the worker is not the worker.
    transport.receive({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 2 } });
    expect(session.debuggerState.isolateEnded).toBeUndefined();
    transport.receive({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 1 } });
    expect(session.debuggerState.isolateEnded).toBe(true);
    // Only the main isolate's end closes the connection.
    expect(client.isClosed).toBe(false);
    client.dispose();
  });

  it("asks V8 to skip all pauses before it enables the Debugger domain", async () => {
    const { client, transport } = await connect();
    const target = {
      description: "node.js instance",
      id: "target-1",
      type: "node",
      title: "fixture",
      url: "file:///app.js",
      webSocketDebuggerUrl: "ws://test",
    };
    const setup = sessionInternals.initSession(client, target, { kind: "main" }, { skipAllPauses: true });
    const sent = transport.sent.map((raw) => JSON.parse(raw) as { id: number; method: string; params: unknown });
    expect(sent.map((message) => message.method)).toEqual([
      "Runtime.enable",
      "NodeRuntime.enable",
      "Debugger.setSkipAllPauses",
      "Debugger.enable",
    ]);
    expect(sent[2]?.params).toEqual({ skip: true });
    for (const message of sent) {
      transport.receive({ id: message.id, result: {} });
    }
    await setup;
    client.dispose();
  });
});
