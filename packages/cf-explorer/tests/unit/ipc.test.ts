import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CfExplorerError } from "../../src/core/errors.js";
import { MAX_TIMER_MS } from "../../src/core/limits.js";
import { createIpcServer, errorResponse, sendIpcRequest, type IpcRequest } from "../../src/session/ipc.js";

const SMALL_IPC_LIMIT_BYTES = 64;

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function rootsRequest(requestId: string, timeoutMs?: number): IpcRequest {
  return {
    requestId,
    sessionId: "session-a",
    command: "roots",
    args: {},
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

async function exchangeRawLine(socketPath: string, line: string): Promise<unknown> {
  const response = await new Promise<string>((resolve) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    socket.on("connect", () => {
      socket.write(line);
    });
    socket.on("data", (chunk: Buffer | string) => {
      buffer += chunk.toString();
      if (buffer.includes("\n")) {
        socket.end();
        resolve(buffer);
      }
    });
  });
  return JSON.parse(response) as unknown;
}

async function listenRaw(socketPath: string, onConnection: (socket: Socket) => void): Promise<Server> {
  const rawServer = createServer(onConnection);
  await new Promise<void>((resolve) => {
    rawServer.listen(socketPath, () => {
      resolve();
    });
  });
  return rawServer;
}

describe("IPC transport", () => {
  let dir: string;
  let server: Server | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cf-explorer-ipc-"));
  });

  afterEach(async () => {
    server?.close();
    server = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it("round-trips newline-delimited JSON requests", async () => {
    const socketPath = join(dir, "session.sock");
    server = await createIpcServer(socketPath, async (request) => ({
      requestId: request.requestId,
      ok: true,
      durationMs: 2,
      result: { command: request.command },
    }));

    await expect(sendIpcRequest(socketPath, {
      requestId: "request-a",
      sessionId: "session-a",
      command: "roots",
      args: {},
    })).resolves.toMatchObject({
      requestId: "request-a",
      ok: true,
      result: { command: "roots" },
    });
  });

  it("drains multiple newline-delimited requests received in one chunk", async () => {
    const socketPath = join(dir, "drain.sock");
    const seen: string[] = [];
    server = await createIpcServer(socketPath, async (request) => {
      seen.push(request.requestId);
      return { requestId: request.requestId, ok: true, durationMs: 0, result: {} };
    });

    const responses = await new Promise<string[]>((resolve) => {
      const socket = createConnection(socketPath);
      let buffer = "";
      const collected: string[] = [];
      socket.on("connect", () => {
        const requestA = JSON.stringify({
          requestId: "req-a",
          sessionId: "session-a",
          command: "roots",
          args: {},
        });
        const requestB = JSON.stringify({
          requestId: "req-b",
          sessionId: "session-a",
          command: "roots",
          args: {},
        });
        socket.write(`${requestA}\n${requestB}\n`);
      });
      socket.on("data", (chunk: Buffer | string) => {
        buffer += chunk.toString();
        let lineEnd = buffer.indexOf("\n");
        while (lineEnd >= 0) {
          collected.push(buffer.slice(0, lineEnd));
          buffer = buffer.slice(lineEnd + 1);
          lineEnd = buffer.indexOf("\n");
          if (collected.length === 2) {
            socket.end();
            resolve(collected);
            return;
          }
        }
      });
    });
    expect(seen).toEqual(["req-a", "req-b"]);
    expect(responses).toHaveLength(2);
  });

  it("turns handler failures into structured responses", async () => {
    const socketPath = join(dir, "error.sock");
    server = await createIpcServer(socketPath, async () => {
      throw new CfExplorerError("UNSAFE_INPUT", "bad request");
    });

    const response = await sendIpcRequest(socketPath, {
      requestId: "request-b",
      sessionId: "session-a",
      command: "roots",
      args: {},
    });
    expect(response).toMatchObject({
      ok: false,
      error: { code: "UNSAFE_INPUT", message: "bad request" },
    });
  });

  it("rejects malformed broker requests before they reach handlers", async () => {
    const socketPath = join(dir, "malformed.sock");
    server = await createIpcServer(socketPath, async () => ({
      requestId: "unreachable",
      ok: true,
      durationMs: 0,
    }));

    const response = await new Promise<string>((resolve) => {
      const socket = createConnection(socketPath);
      let buffer = "";
      socket.on("connect", () => {
        socket.write("{\"bad\":true}\n");
      });
      socket.on("data", (chunk: Buffer | string) => {
        buffer += chunk.toString();
        if (buffer.includes("\n")) {
          socket.end();
          resolve(buffer);
        }
      });
    });
    expect(JSON.parse(response) as unknown).toMatchObject({
      requestId: "unknown",
      ok: false,
      error: { code: "IPC_FAILED" },
    });
  });

  it("builds typed error responses", () => {
    expect(errorResponse("request-c", new CfExplorerError("IPC_FAILED", "no socket")))
      .toMatchObject({ requestId: "request-c", ok: false, error: { code: "IPC_FAILED" } });
  });

  it("rejects invalid broker responses", async () => {
    const socketPath = join(dir, "invalid.sock");
    server = createServer((socket) => {
      socket.write("{\"ok\":true}\n");
      socket.end();
    });
    await new Promise<void>((resolve) => {
      server?.listen(socketPath, () => {
        resolve();
      });
    });

    await expect(sendIpcRequest(socketPath, {
      requestId: "request-d",
      sessionId: "session-a",
      command: "roots",
      args: {},
    })).rejects.toMatchObject({ code: "IPC_FAILED" });
  });

  it("rejects oversized broker responses", async () => {
    const socketPath = join(dir, "oversized-response.sock");
    server = createServer((socket) => {
      socket.on("data", () => {
        socket.write("x".repeat(SMALL_IPC_LIMIT_BYTES + 1));
      });
    });
    await new Promise<void>((resolve) => {
      server?.listen(socketPath, () => {
        resolve();
      });
    });

    await expect(sendIpcRequest(socketPath, {
      requestId: "request-big",
      sessionId: "session-a",
      command: "roots",
      args: {},
    }, { maxMessageBytes: SMALL_IPC_LIMIT_BYTES })).rejects.toMatchObject({
      code: "IPC_FAILED",
      message: "Broker response exceeded IPC size limit.",
    });
  });

  it("returns a structured error for oversized broker requests", async () => {
    const socketPath = join(dir, "oversized-request.sock");
    server = await createIpcServer(
      socketPath,
      async () => ({
        requestId: "unreachable",
        ok: true,
        durationMs: 0,
      }),
      { maxMessageBytes: SMALL_IPC_LIMIT_BYTES },
    );

    const response = await new Promise<string>((resolve) => {
      const socket = createConnection(socketPath);
      let buffer = "";
      socket.on("connect", () => {
        socket.write("x".repeat(SMALL_IPC_LIMIT_BYTES + 1));
      });
      socket.on("data", (chunk: Buffer | string) => {
        buffer += chunk.toString();
        if (buffer.includes("\n")) {
          socket.end();
          resolve(buffer);
        }
      });
    });
    expect(JSON.parse(response) as unknown).toMatchObject({
      requestId: "unknown",
      ok: false,
      error: {
        code: "IPC_FAILED",
        message: "Broker request exceeded IPC size limit.",
      },
    });
  });

  it("reports connection errors as IPC failures", async () => {
    await expect(sendIpcRequest(join(dir, "missing.sock"), {
      requestId: "request-e",
      sessionId: "session-a",
      command: "roots",
      args: {},
      timeoutMs: 50,
    })).rejects.toMatchObject({ code: "IPC_FAILED" });
  });

  it("rejects response timeouts above the Node timer limit", async () => {
    await expect(sendIpcRequest(join(dir, "missing.sock"), {
      requestId: "request-timeout-overflow",
      sessionId: "session-a",
      command: "roots",
      args: {},
      timeoutMs: MAX_TIMER_MS + 1,
    })).rejects.toMatchObject({ code: "UNSAFE_INPUT" });
  });

  it("answers request lines that are not JSON with an IPC_FAILED error", async () => {
    const socketPath = join(dir, "not-json.sock");
    const handler = vi.fn(async (request: IpcRequest) => ({ requestId: request.requestId, ok: true, durationMs: 0 }));
    server = await createIpcServer(socketPath, handler);

    await expect(exchangeRawLine(socketPath, "not-json\n")).resolves.toMatchObject({
      requestId: "unknown",
      ok: false,
      error: { code: "IPC_FAILED", message: expect.stringContaining("JSON") },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects JSON request lines that are not objects", async () => {
    const socketPath = join(dir, "null-request.sock");
    server = await createIpcServer(socketPath, async (request) => ({
      requestId: request.requestId,
      ok: true,
      durationMs: 0,
    }));

    await expect(exchangeRawLine(socketPath, "null\n")).resolves.toMatchObject({
      requestId: "unknown",
      ok: false,
      error: { code: "IPC_FAILED", message: "Invalid broker request." },
    });
  });

  it("wraps unexpected handler errors as IPC_FAILED responses", async () => {
    const socketPath = join(dir, "handler-error.sock");
    server = await createIpcServer(socketPath, async () => {
      throw new Error("disk full while reading session state");
    });

    await expect(sendIpcRequest(socketPath, rootsRequest("request-f"))).resolves.toMatchObject({
      ok: false,
      error: { code: "IPC_FAILED", message: "disk full while reading session state" },
    });
  });

  it("rejects broker responses that are not JSON objects", async () => {
    const socketPath = join(dir, "null-response.sock");
    server = await listenRaw(socketPath, (socket) => {
      socket.end("null\n");
    });

    await expect(sendIpcRequest(socketPath, rootsRequest("request-g"))).rejects.toMatchObject({
      code: "IPC_FAILED",
      message: "Invalid broker response.",
    });
  });

  it("reassembles a broker response that arrives across several socket reads", async () => {
    const socketPath = join(dir, "large-response.sock");
    const blob = "x".repeat(256 * 1024);
    server = await createIpcServer(socketPath, async (request) => ({
      requestId: request.requestId,
      ok: true,
      durationMs: 1,
      result: { blob },
    }));

    const response = await sendIpcRequest(socketPath, rootsRequest("request-large"));

    expect(response).toMatchObject({ requestId: "request-large", ok: true });
    expect(response.result).toEqual({ blob });
  });

  it("times out a request the broker accepted but did not answer in time", async () => {
    const socketPath = join(dir, "slow.sock");
    const received = deferred();
    const release = deferred();
    const serverSocketClosed = deferred();
    server = await createIpcServer(socketPath, async (request) => {
      received.resolve();
      await release.promise;
      return { requestId: request.requestId, ok: true, durationMs: 0 };
    });
    server.once("connection", (socket: Socket) => {
      socket.once("close", () => {
        serverSocketClosed.resolve();
      });
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = sendIpcRequest(socketPath, rootsRequest("request-slow", 5_000));
      const outcome = expect(pending).rejects.toMatchObject({
        code: "IPC_FAILED",
        message: "Timed out waiting for broker response.",
      });
      await received.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
    await serverSocketClosed.promise;
    release.resolve();
  });

  it("keeps serving after answering a client whose socket has already closed", async () => {
    const socketPath = join(dir, "disconnect.sock");
    const seen: string[] = [];
    const abandonedSocketClosed = deferred();
    server = await createIpcServer(socketPath, async (request) => {
      seen.push(request.requestId);
      if (request.requestId === "request-abandoned") {
        await abandonedSocketClosed.promise;
      }
      return { requestId: request.requestId, ok: true, durationMs: 0, result: { served: request.requestId } };
    });
    server.once("connection", (socket: Socket) => {
      socket.once("close", () => {
        abandonedSocketClosed.resolve();
      });
    });

    await new Promise<void>((resolve) => {
      const socket = createConnection(socketPath, () => {
        socket.end(`${JSON.stringify(rootsRequest("request-abandoned"))}\n`);
      });
      socket.resume();
      socket.once("close", () => {
        resolve();
      });
    });
    await abandonedSocketClosed.promise;

    await expect(sendIpcRequest(socketPath, rootsRequest("request-next"))).resolves.toMatchObject({
      requestId: "request-next",
      ok: true,
      result: { served: "request-next" },
    });
    expect(seen).toEqual(["request-abandoned", "request-next"]);
  });
});
