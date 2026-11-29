import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CdpClient } from "../../src/cdp/client.js";
import type { CdpTransport, CdpTransportEventMap } from "../../src/cdp/client.js";
import type { Target } from "../../src/cli/commandTypes.js";
import { internalsForTesting } from "../../src/cli/commands/watch.js";
import { internalsForTesting as sessionInternals } from "../../src/inspector/session.js";
import type { InspectorSession, InspectorSessionGroup } from "../../src/inspector/types.js";
import type { InspectorIsolate } from "../../src/types.js";

const { prepareWatchCommand, runWatchGroup } = internalsForTesting;

interface SentMessage {
  readonly id: number;
  readonly method: string;
}

/**
 * Answers every request at once, except one the test holds back: a held
 * request never gets an answer, as when the isolate ends before replying.
 */
class ScriptedTransport extends EventEmitter implements CdpTransport {
  public readonly sent: SentMessage[] = [];
  public readyState = 1;
  public onRequest: ((method: string) => "hold" | "terminated" | undefined) | undefined;

  public constructor(private readonly name: string) {
    super();
  }

  public send(payload: string): void {
    const message = JSON.parse(payload) as SentMessage;
    this.sent.push(message);
    const scripted = this.onRequest?.(message.method);
    if (scripted === "hold") {
      return;
    }
    if (scripted === "terminated") {
      // What V8 answers once the isolate's execution was terminated while paused.
      queueMicrotask(() => {
        this.receive({ id: message.id, error: { code: -32000, message: "Execution was terminated" } });
      });
      return;
    }
    queueMicrotask(() => {
      if (message.method === "Runtime.enable") {
        this.receive({ method: "Runtime.executionContextCreated", params: { context: { id: 1, auxData: { isDefault: true } } } });
      }
      this.receive({ id: message.id, result: this.resultFor(message.method) });
      if (message.method === "Debugger.resume") {
        this.receive({ method: "Debugger.resumed", params: {} });
      }
    });
  }

  public receive(message: unknown): void {
    this.emit("message", JSON.stringify(message));
  }

  /**
   * Ends the isolate as Node reports it before the detach: its default context
   * is destroyed, then its held requests are answered with an error.
   */
  public endContext(heldMethod: string): void {
    this.receive({ method: "Runtime.executionContextDestroyed", params: { executionContextId: 1 } });
    for (const held of this.sent.filter((message) => message.method === heldMethod)) {
      this.receive({ id: held.id, error: { code: -32000, message: "Cannot find context with specified id" } });
    }
  }

  public close(): void {
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3;
    this.emit("close");
  }

  public override on<E extends keyof CdpTransportEventMap>(event: E, listener: CdpTransportEventMap[E]): this {
    return super.on(event, listener);
  }

  public override off<E extends keyof CdpTransportEventMap>(event: E, listener: CdpTransportEventMap[E]): this {
    return super.off(event, listener);
  }

  private resultFor(method: string): unknown {
    if (method === "Debugger.setBreakpointByUrl") {
      return {
        breakpointId: `${this.name}-bp`,
        locations: [{ scriptId: `${this.name}-script`, lineNumber: 0, columnNumber: 0 }],
      };
    }
    if (method === "Debugger.evaluateOnCallFrame") {
      return { result: { type: "number", value: 1, description: "1" } };
    }
    return {};
  }
}

class WatchedGroup implements InspectorSessionGroup {
  public readonly targetIndex = 0;
  public readonly targetCount = 1;
  public readonly workerDiscoverySupported = true;
  private readonly sessions: InspectorSession[] = [];
  private readonly removedListeners = new Set<(session: InspectorSession) => void>();

  public add(session: InspectorSession): void {
    this.sessions.push(session);
  }

  /** A worker ends: Node reports it detached, then its connection closes. */
  public remove(session: InspectorSession): void {
    this.sessions.splice(this.sessions.indexOf(session), 1);
    for (const listener of this.removedListeners) {
      listener(session);
    }
    session.client.dispose();
  }

  public list(): readonly InspectorSession[] {
    return this.sessions;
  }

  public onSession(listener: (session: InspectorSession) => void): () => void {
    for (const session of this.sessions) {
      listener(session);
    }
    return (): void => undefined;
  }

  public onSessionRemoved(listener: (session: InspectorSession) => void): () => void {
    this.removedListeners.add(listener);
    return (): void => {
      this.removedListeners.delete(listener);
    };
  }

  public onError(): () => void {
    return (): void => undefined;
  }

  public dispose(): Promise<void> {
    return Promise.resolve();
  }
}

async function makeSession(
  name: string,
  isolate: InspectorIsolate,
): Promise<{ readonly session: InspectorSession; readonly transport: ScriptedTransport }> {
  const transport = new ScriptedTransport(name);
  const client = await CdpClient.connect({
    url: `ws://${name}`,
    transportFactory: (): Promise<CdpTransport> => Promise.resolve(transport),
    requestTimeoutMs: 1_000,
  });
  const session = await sessionInternals.initSession(client, {
    description: "",
    id: name,
    title: name,
    type: "node",
    url: `file:///${name}.mjs`,
    webSocketDebuggerUrl: `ws://${name}`,
  }, isolate);
  return { session, transport };
}

function pauseAtBreakpoint(name: string): unknown {
  return {
    reason: "other",
    hitBreakpoints: [`${name}-bp`],
    callFrames: [{
      callFrameId: `${name}-frame`,
      functionName: "work",
      location: { scriptId: `${name}-script`, lineNumber: 0, columnNumber: 0 },
      url: "file:///app/pool-worker.mjs",
      scopeChain: [],
    }],
  };
}

const target: Target = { kind: "port", port: 9229, host: "127.0.0.1" };
const stdoutSpy = vi.spyOn(process.stdout, "write");
const stderrSpy = vi.spyOn(process.stderr, "write");

afterEach(() => {
  stdoutSpy.mockReset();
  stderrSpy.mockReset();
});

function captureOutput(): { readonly stdout: () => string; readonly stderr: () => string } {
  let stdout = "";
  let stderr = "";
  const append = (chunk: string | Uint8Array): string =>
    typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  stdoutSpy.mockImplementation((chunk: string | Uint8Array): boolean => {
    stdout += append(chunk);
    return true;
  });
  stderrSpy.mockImplementation((chunk: string | Uint8Array): boolean => {
    stderr += append(chunk);
    return true;
  });
  return { stdout: () => stdout, stderr: () => stderr };
}

interface WorkerEnd {
  /** The worker ends and Node reports it detached. */
  readonly detach: () => void;
  /** The worker's context ends; Node has not reported it detached yet. */
  readonly context: (heldMethod: string) => void;
}

interface PoolWatch {
  readonly result: Awaited<ReturnType<typeof runWatchGroup>>;
  readonly stdout: string;
  readonly stderr: string;
  /** Methods sent to the isolate that paused. */
  readonly sentToPaused: readonly string[];
}

async function watchPool(
  onRequest: (method: string, end: WorkerEnd) => "hold" | "terminated" | undefined,
  pauseIn: "worker" | "main" = "worker",
): Promise<PoolWatch> {
  const output = captureOutput();
  const group = new WatchedGroup();
  const main = await makeSession("main", { kind: "main" });
  const worker = await makeSession("worker", { kind: "worker", workerId: "1" });
  const paused = pauseIn === "worker" ? worker : main;
  group.add(main.session);
  group.add(worker.session);
  const end: WorkerEnd = {
    detach: (): void => {
      queueMicrotask(() => {
        group.remove(worker.session);
      });
    },
    context: (heldMethod): void => {
      queueMicrotask(() => {
        worker.transport.endContext(heldMethod);
      });
    },
  };
  paused.transport.onRequest = (method): "hold" | "terminated" | undefined => onRequest(method, end);
  const command = {
    ...prepareWatchCommand({ bp: ["app/pool-worker.mjs:1"], capture: "v", json: true, timeout: "30" }, target),
    durationMs: 400,
  };
  const running = runWatchGroup(group, command, { bp: [], json: true }, new AbortController().signal);
  await vi.waitFor(() => {
    expect(paused.transport.sent.some((message) => message.method === "Debugger.setBreakpointByUrl")).toBe(true);
  });
  paused.transport.receive({ method: "Debugger.paused", params: pauseAtBreakpoint(pauseIn) });
  const result = await running;
  main.session.client.dispose();
  return {
    result,
    stdout: output.stdout(),
    stderr: output.stderr(),
    sentToPaused: paused.transport.sent.map((message) => message.method),
  };
}

describe("watch across a worker pool", () => {
  it("skips a hit whose worker ends while it is being captured, and keeps watching", async () => {
    const { result, stdout, stderr } = await watchPool((method, end) => {
      if (method !== "Debugger.evaluateOnCallFrame") {
        return undefined;
      }
      end.detach();
      return "hold";
    });

    expect(result).toEqual({ emitted: 0, stoppedReason: "duration" });
    expect(stdout).toBe("");
    expect(stderr).toContain("worker 1 ended while its hit was being captured");
  });

  it("keeps a captured hit whose worker ends before it is resumed, and keeps watching", async () => {
    const { result, stdout } = await watchPool((method, end) => {
      if (method !== "Debugger.resume") {
        return undefined;
      }
      end.detach();
      return "hold";
    });

    expect(result).toEqual({ emitted: 1, stoppedReason: "duration" });
    const event = JSON.parse(stdout.trim()) as Record<string, unknown>;
    expect(event["isolate"]).toEqual({ kind: "worker", workerId: "1" });
    expect(event["captures"]).toEqual([expect.objectContaining({ expression: "v", value: "1" })]);
  });

  it("skips a hit whose worker's context ends while it is being captured, before Node reports it detached", async () => {
    const { result, stdout, stderr } = await watchPool((method, end) => {
      if (method !== "Debugger.evaluateOnCallFrame") {
        return undefined;
      }
      end.context(method);
      return "hold";
    });

    expect(result).toEqual({ emitted: 0, stoppedReason: "duration" });
    expect(stdout).toBe("");
    expect(stderr).toContain("worker 1 ended while its hit was being captured");
  });

  it("keeps a captured hit whose worker's context ends before it is resumed, before Node reports it detached", async () => {
    const { result, stdout } = await watchPool((method, end) => {
      if (method !== "Debugger.resume") {
        return undefined;
      }
      end.context(method);
      return "hold";
    });

    expect(result).toEqual({ emitted: 1, stoppedReason: "duration" });
    expect(JSON.parse(stdout.trim())).toMatchObject({ isolate: { kind: "worker", workerId: "1" } });
  });

  it("skips, and resumes, a hit whose worker is terminated while it is paused", async () => {
    // `worker.terminate()` lands while the worker is paused: V8 refuses every
    // evaluation, and the worker ends only once it is resumed.
    const { result, stdout, stderr, sentToPaused } = await watchPool((method) =>
      method === "Debugger.evaluateOnCallFrame" ? "terminated" : undefined);

    expect(result).toEqual({ emitted: 0, stoppedReason: "duration" });
    expect(stdout).toBe("");
    expect(stderr).toContain("worker 1 ended while its hit was being captured");
    expect(sentToPaused).toContain("Debugger.resume");
  });

  it("keeps a hit of the main isolate whose execution was terminated, as a vm timeout does", async () => {
    const { result, stdout } = await watchPool((method) =>
      method === "Debugger.evaluateOnCallFrame" ? "terminated" : undefined, "main");

    expect(result).toEqual({ emitted: 1, stoppedReason: "duration" });
    expect(JSON.parse(stdout.trim())).toMatchObject({
      isolate: { kind: "main" },
      captures: [expect.objectContaining({ error: expect.stringContaining("Execution was terminated") })],
    });
  });
});
