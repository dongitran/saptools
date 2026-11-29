import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

import { runIfWaitingForDebugger, waitForPause } from "../../src/inspector/index.js";
import { connectInspector } from "../../src/inspector/session.js";

interface CdpRequest {
  readonly id: number;
  readonly method: string;
}

interface FakeTarget {
  /** Waits for a debugger, as `node --inspect-brk` or `--inspect-wait` makes it. */
  readonly waiting: boolean;
  /** Pauses on its first statement once started, as `--inspect-brk` does. */
  readonly breakOnStart?: boolean;
  /** Answers NodeRuntime.enable with an error, as a runtime without that domain. */
  readonly withoutNodeRuntime?: boolean;
}

interface FakeInspector {
  readonly port: number;
  readonly methods: string[];
  readonly close: () => Promise<void>;
}

const START_PAUSE = {
  reason: "Break on start",
  hitBreakpoints: [],
  callFrames: [{
    callFrameId: "frame-0",
    functionName: "",
    location: { scriptId: "1", lineNumber: 0, columnNumber: 0 },
    url: "",
    scopeChain: [],
    this: { type: "undefined" },
  }],
};

/** An inspector that behaves as Node does for a process that waits for a debugger. */
async function startFakeInspector(behavior: FakeTarget): Promise<FakeInspector> {
  const methods: string[] = [];
  const server: Server = createServer((_req, res) => {
    const { port } = server.address() as AddressInfo;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{
      description: "node.js instance",
      id: "fake",
      title: "fake",
      type: "node",
      url: "file:///fake.js",
      webSocketDebuggerUrl: `ws://127.0.0.1:${port.toString()}/fake`,
    }]));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket: WebSocket) => {
    let waiting = behavior.waiting;
    const send = (payload: unknown): void => {
      socket.send(JSON.stringify(payload));
    };
    socket.on("message", (data: Buffer) => {
      const request = JSON.parse(data.toString("utf8")) as CdpRequest;
      methods.push(request.method);
      if (request.method === "NodeRuntime.enable" && behavior.withoutNodeRuntime === true) {
        send({ id: request.id, error: { code: -32601, message: "'NodeRuntime.enable' wasn't found" } });
        return;
      }
      if (request.method === "NodeRuntime.enable" && waiting) {
        // Node reports it before it answers.
        send({ method: "NodeRuntime.waitingForDebugger", params: {} });
      }
      send({ id: request.id, result: request.method === "Debugger.enable" ? { debuggerId: "fake" } : {} });
      if (request.method === "Runtime.runIfWaitingForDebugger" && waiting) {
        waiting = false;
        if (behavior.breakOnStart === true) {
          send({ method: "Debugger.paused", params: START_PAUSE });
        }
      }
      if (request.method === "Debugger.resume") {
        send({ method: "Debugger.resumed", params: {} });
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    methods,
    close: async (): Promise<void> => {
      for (const client of sockets.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => {
        sockets.close(() => {
          server.close(() => {
            resolve();
          });
        });
      });
    },
  };
}

let inspector: FakeInspector | undefined;

afterEach(async () => {
  await inspector?.close();
  inspector = undefined;
});

describe("a target that waits for a debugger", () => {
  it("is recognized when the session connects", async () => {
    inspector = await startFakeInspector({ waiting: true });
    const session = await connectInspector({ port: inspector.port });
    try {
      expect(session.debuggerState.waitingForDebugger).toBe(true);
    } finally {
      await session.dispose();
    }
  });

  it("is started, and its pause on the first statement is resumed without reaching a wait", async () => {
    inspector = await startFakeInspector({ waiting: true, breakOnStart: true });
    const session = await connectInspector({ port: inspector.port });
    try {
      const wait = waitForPause(session, { timeoutMs: 300 });
      expect(await runIfWaitingForDebugger(session)).toBe(true);
      await expect(wait).rejects.toMatchObject({ code: "BREAKPOINT_NOT_HIT" });
      expect(inspector.methods).toContain("Runtime.runIfWaitingForDebugger");
      expect(inspector.methods).toContain("Debugger.resume");
      expect(session.debuggerState.waitingForDebugger).toBe(false);
      expect(session.debuggerState.paused).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it("does not leave the resumed start pause for a later wait", async () => {
    inspector = await startFakeInspector({ waiting: true, breakOnStart: true });
    const session = await connectInspector({ port: inspector.port });
    try {
      expect(await runIfWaitingForDebugger(session)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(session.pauseBuffer).toEqual([]);
      await expect(waitForPause(session, { timeoutMs: 100 })).rejects.toMatchObject({ code: "BREAKPOINT_NOT_HIT" });
    } finally {
      await session.dispose();
    }
  });

  it("is left alone when it is running already", async () => {
    inspector = await startFakeInspector({ waiting: false });
    const session = await connectInspector({ port: inspector.port });
    try {
      expect(session.debuggerState.waitingForDebugger).toBeUndefined();
      expect(await runIfWaitingForDebugger(session)).toBe(false);
      expect(inspector.methods).not.toContain("Runtime.runIfWaitingForDebugger");
    } finally {
      await session.dispose();
    }
  });

  it("counts as running on a runtime without the NodeRuntime domain", async () => {
    inspector = await startFakeInspector({ waiting: true, withoutNodeRuntime: true });
    const session = await connectInspector({ port: inspector.port });
    try {
      expect(session.debuggerState.waitingForDebugger).toBeUndefined();
      expect(await runIfWaitingForDebugger(session)).toBe(false);
    } finally {
      await session.dispose();
    }
  });
});
