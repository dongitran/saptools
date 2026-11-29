import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

import { CLI_PATH, ensureCliBuilt } from "./helpers.js";

interface SlowInspector {
  readonly port: number;
  /** Resolves when the CLI has sent Debugger.enable. */
  readonly enableRequested: Promise<void>;
  /** Resolves when the CLI has sent its first request. */
  readonly firstRequest: Promise<void>;
  /** Resolves when the CLI has closed its WebSocket. */
  readonly socketClosed: Promise<void>;
  readonly close: () => Promise<void>;
}

interface SlowInspectorOptions {
  /**
   * Stop reading from the connection once Debugger.enable arrives, so a close
   * frame is never answered, as an inspector does that still has the scripts
   * it has loaded queued for a slow tunnel.
   */
  readonly stopReadingAfterEnable?: boolean;
  /** Accept the WebSocket and never answer anything. */
  readonly answerNothing?: boolean;
}

/**
 * A stand-in for an inspector behind a slow tunnel: it answers every request
 * at once except Debugger.enable, for which it keeps sending scriptParsed
 * events without ever answering.
 */
async function startSlowInspector(options: SlowInspectorOptions = {}): Promise<SlowInspector> {
  const server: Server = createServer((req, res) => {
    const { port } = server.address() as AddressInfo;
    if (req.url !== "/json/list") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{
      description: "node.js instance",
      id: "slow",
      title: "slow-inspector",
      type: "node",
      url: "file:///slow.js",
      webSocketDebuggerUrl: `ws://127.0.0.1:${port.toString()}/slow`,
    }]));
  });
  const sockets = new WebSocketServer({ server });
  const timers = new Set<ReturnType<typeof setInterval>>();
  let markEnableRequested: () => void = () => undefined;
  let markSocketClosed: () => void = () => undefined;
  let markFirstRequest: () => void = () => undefined;
  const enableRequested = new Promise<void>((resolve) => {
    markEnableRequested = resolve;
  });
  const firstRequest = new Promise<void>((resolve) => {
    markFirstRequest = resolve;
  });
  const socketClosed = new Promise<void>((resolve) => {
    markSocketClosed = resolve;
  });
  sockets.on("connection", (socket: WebSocket, upgrade: IncomingMessage) => {
    socket.on("close", () => {
      markSocketClosed();
    });
    socket.on("message", (data: Buffer) => {
      const request = JSON.parse(data.toString("utf8")) as { readonly id: number; readonly method: string };
      markFirstRequest();
      if (options.answerNothing === true) {
        return;
      }
      if (request.method !== "Debugger.enable") {
        socket.send(JSON.stringify({ id: request.id, result: {} }));
        return;
      }
      markEnableRequested();
      if (options.stopReadingAfterEnable === true) {
        upgrade.socket.pause();
      }
      let scriptId = 0;
      const timer = setInterval(() => {
        scriptId += 1;
        socket.send(JSON.stringify({
          method: "Debugger.scriptParsed",
          params: { scriptId: scriptId.toString(), url: `file:///app/${scriptId.toString()}.js` },
        }));
      }, 20);
      timers.add(timer);
      socket.on("close", () => {
        clearInterval(timer);
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    enableRequested,
    firstRequest,
    socketClosed,
    close: async (): Promise<void> => {
      for (const timer of timers) {
        clearInterval(timer);
      }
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

interface CliRun {
  readonly child: ChildProcess;
  readonly result: Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }>;
}

function spawnCli(args: readonly string[], env: Readonly<Record<string, string>>): CliRun {
  const child = spawn(process.execPath, [CLI_PATH, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off", ...env },
  });
  const result = new Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }>(
    (resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        resolve({ exitCode: code, stdout, stderr });
      });
    },
  );
  return { child, result };
}

async function interruptWhileConnecting(
  args: (port: string) => readonly string[],
  signal: NodeJS.Signals = "SIGINT",
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string; readonly exitMs: number }> {
  const inspector = await startSlowInspector();
  const stateRoot = await mkdtemp(join(tmpdir(), "cf-inspector-slow-connect-e2e-"));
  const run = spawnCli(args(inspector.port.toString()), { CF_INSPECTOR_STATE_DIR: stateRoot });
  try {
    await inspector.enableRequested;
    const signalledAt = Date.now();
    run.child.kill(signal);
    const result = await run.result;
    await inspector.socketClosed;
    return { ...result, exitMs: Date.now() - signalledAt };
  } finally {
    if (run.child.exitCode === null && run.child.signalCode === null) {
      run.child.kill("SIGKILL");
    }
    await inspector.close();
    await rm(stateRoot, { recursive: true, force: true });
  }
}

test("snapshot stops at once when interrupted while Debugger.enable is still streaming", async () => {
  ensureCliBuilt();
  const outcome = await interruptWhileConnecting((port) => [
    "snapshot", "--port", port, "--bp", "app/1.js:1", "--timeout", "30",
  ]);
  expect(outcome.exitMs).toBeLessThan(5_000);
  expect(outcome.exitCode).toBe(1);
  expect(outcome.stderr).toContain("Error [ABORTED]: Interrupted while connecting to the inspector");
});

test("list-targets stops at once when interrupted while the inspector never answers", async () => {
  ensureCliBuilt();
  const inspector = await startSlowInspector({ answerNothing: true });
  const stateRoot = await mkdtemp(join(tmpdir(), "cf-inspector-silent-socket-e2e-"));
  const run = spawnCli(["list-targets", "--port", inspector.port.toString()], { CF_INSPECTOR_STATE_DIR: stateRoot });
  try {
    // The listing of workers is waiting on NodeWorker.enable, which is never answered.
    await inspector.firstRequest;
    const signalledAt = Date.now();
    run.child.kill("SIGINT");
    const result = await run.result;
    expect(Date.now() - signalledAt).toBeLessThan(2_000);
    expect(result.exitCode, result.stderr).toBe(1);
    expect(result.stderr).toContain("Error [ABORTED]: Interrupted while connecting to the inspector");
    expect(result.stdout).toBe("");
  } finally {
    if (run.child.exitCode === null && run.child.signalCode === null) {
      run.child.kill("SIGKILL");
    }
    await inspector.close();
    await rm(stateRoot, { recursive: true, force: true });
  }
});

test("snapshot handles SIGHUP like SIGINT instead of being killed by it", async () => {
  ensureCliBuilt();
  const outcome = await interruptWhileConnecting((port) => [
    "snapshot", "--port", port, "--bp", "app/1.js:1", "--timeout", "30",
  ], "SIGHUP");
  expect(outcome.exitMs).toBeLessThan(5_000);
  expect(outcome.exitCode).toBe(1);
  expect(outcome.stderr).toContain("Error [ABORTED]: Interrupted while connecting to the inspector");
});

test("list-scripts and check-breakpoint stop through their own cleanup when interrupted while connecting", async () => {
  ensureCliBuilt();
  const commands: readonly ((port: string) => readonly string[])[] = [
    (port) => ["list-scripts", "--port", port],
    (port) => ["check-breakpoint", "--port", port, "--bp", "app/1.js:1"],
  ];
  for (const command of commands) {
    const outcome = await interruptWhileConnecting(command);
    expect(outcome.exitMs).toBeLessThan(5_000);
    expect(outcome.exitCode, outcome.stderr).toBe(1);
    expect(outcome.stderr).toContain("Error [ABORTED]: Interrupted while connecting to the inspector");
  }
});

test("log and watch exit soon after a signal even when the inspector never answers the close", async () => {
  ensureCliBuilt();
  test.setTimeout(120_000);
  for (const command of ["log", "watch"]) {
    const inspector = await startSlowInspector({ stopReadingAfterEnable: true });
    const stateRoot = await mkdtemp(join(tmpdir(), "cf-inspector-unanswered-close-e2e-"));
    const port = inspector.port.toString();
    const run = spawnCli(command === "log"
      ? ["log", "--port", port, "--at", "app/1.js:1", "--expr", "1", "--duration", "30"]
      : ["watch", "--port", port, "--bp", "app/1.js:1", "--duration", "30"], { CF_INSPECTOR_STATE_DIR: stateRoot });
    try {
      await inspector.enableRequested;
      const signalledAt = Date.now();
      run.child.kill("SIGINT");
      const result = await run.result;
      expect(Date.now() - signalledAt, command).toBeLessThan(5_000);
      expect(result.exitCode, `${command} stderr: ${result.stderr}`).toBe(0);
    } finally {
      if (run.child.exitCode === null && run.child.signalCode === null) {
        run.child.kill("SIGKILL");
      }
      await inspector.close();
      await rm(stateRoot, { recursive: true, force: true });
    }
  }
});

/** A port that accepts connections and never answers, like a tunnel whose far end hangs. */
async function startSilentPort(): Promise<{ readonly port: number; readonly connected: Promise<void>; readonly close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  let markConnected: () => void = () => undefined;
  const connected = new Promise<void>((resolve) => {
    markConnected = resolve;
  });
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    markConnected();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    connected,
    close: async (): Promise<void> => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

test("a signal during inspector discovery stops every command at once", async () => {
  ensureCliBuilt();
  const cases: readonly { readonly args: (port: string) => readonly string[]; readonly expectTrailer: boolean }[] = [
    { args: (port) => ["snapshot", "--port", port, "--bp", "app/1.js:1", "--timeout", "30"], expectTrailer: false },
    { args: (port) => ["list-targets", "--port", port], expectTrailer: false },
    { args: (port) => ["attach", "--port", port], expectTrailer: false },
    {
      args: (port) => ["log", "--port", port, "--at", "app/1.js:1", "--expr", "1", "--duration", "30"],
      expectTrailer: true,
    },
  ];
  for (const { args, expectTrailer } of cases) {
    const silent = await startSilentPort();
    const stateRoot = await mkdtemp(join(tmpdir(), "cf-inspector-silent-discovery-e2e-"));
    const run = spawnCli(args(silent.port.toString()), { CF_INSPECTOR_STATE_DIR: stateRoot });
    try {
      await silent.connected;
      const signalledAt = Date.now();
      run.child.kill("SIGINT");
      const result = await run.result;
      expect(Date.now() - signalledAt, args("").join(" ")).toBeLessThan(2_000);
      if (expectTrailer) {
        expect(result.exitCode, result.stderr).toBe(0);
        expect(JSON.parse(result.stderr.trim().split("\n").at(-1) ?? "{}")).toEqual({ stopped: "signal", emitted: 0 });
      } else {
        expect(result.exitCode, result.stderr).toBe(1);
        expect(result.stderr).toContain("Error [ABORTED]: Interrupted while connecting to the inspector");
      }
    } finally {
      if (run.child.exitCode === null && run.child.signalCode === null) {
        run.child.kill("SIGKILL");
      }
      await silent.close();
      await rm(stateRoot, { recursive: true, force: true });
    }
  }
});

test("log and watch report a signal stop when interrupted while still connecting", async () => {
  ensureCliBuilt();
  for (const command of ["log", "watch"]) {
    const outcome = await interruptWhileConnecting((port) => command === "log"
      ? ["log", "--port", port, "--at", "app/1.js:1", "--expr", "1", "--duration", "30"]
      : ["watch", "--port", port, "--bp", "app/1.js:1", "--duration", "30"]);
    expect(outcome.exitMs, command).toBeLessThan(5_000);
    expect(outcome.exitCode, `${command} stderr: ${outcome.stderr}`).toBe(0);
    const trailer = outcome.stderr.trim().split("\n").at(-1) ?? "";
    expect(JSON.parse(trailer), command).toEqual({ stopped: "signal", emitted: 0 });
  }
});
