import { EventEmitter, getEventListeners } from "node:events";
import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import type { CdpClient } from "../../src/cdp/client.js";
import { BreakpointFanout } from "../../src/inspector/fanout.js";
import type { SessionBreakpointSetup } from "../../src/inspector/fanout.js";
import type { InspectorSession, InspectorSessionGroup } from "../../src/inspector/types.js";
import { CfInspectorError } from "../../src/types.js";
import type { BreakpointHandle, InspectorIsolate, PauseEvent } from "../../src/types.js";

interface FakeSessionResult {
  readonly session: InspectorSession;
  readonly calls: string[];
  pause(pause?: Partial<PauseEvent>): void;
  close(): void;
}

class FakeGroup implements InspectorSessionGroup {
  private readonly sessions: InspectorSession[] = [];
  private readonly listeners = new Set<(session: InspectorSession) => void>();
  private readonly removedListeners = new Set<(session: InspectorSession) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  public readonly targetIndex = 0;
  public readonly targetCount = 1;
  public readonly workerDiscoverySupported = true;

  public add(session: InspectorSession): void {
    this.sessions.push(session);
    for (const listener of this.listeners) {
      listener(session);
    }
  }

  public list(): readonly InspectorSession[] {
    return this.sessions;
  }

  public remove(session: InspectorSession): void {
    const index = this.sessions.indexOf(session);
    if (index >= 0) {
      this.sessions.splice(index, 1);
    }
    for (const listener of this.removedListeners) {
      listener(session);
    }
  }

  public fail(error: Error): void {
    for (const listener of this.errorListeners) {
      listener(error);
    }
  }

  public onSession(listener: (session: InspectorSession) => void): () => void {
    this.listeners.add(listener);
    for (const session of this.sessions) {
      listener(session);
    }
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  public onSessionRemoved(listener: (session: InspectorSession) => void): () => void {
    this.removedListeners.add(listener);
    return (): void => {
      this.removedListeners.delete(listener);
    };
  }

  public onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return (): void => {
      this.errorListeners.delete(listener);
    };
  }

  public dispose(): Promise<void> {
    return Promise.resolve();
  }
}

function breakpoint(id: string): BreakpointHandle {
  return {
    breakpointId: id,
    file: "worker.mjs",
    line: 10,
    urlRegex: "worker",
    resolvedLocations: [{ scriptId: id, lineNumber: 9 }],
  };
}

function fakeSession(isolate: InspectorIsolate, breakpointId: string): FakeSessionResult {
  const emitter = new EventEmitter();
  const calls: string[] = [];
  const session: InspectorSession = {
    client: {
      isClosed: false,
      waitFor: async (_method: string, options: { readonly signal?: AbortSignal }) =>
        await new Promise<unknown>((resolve, reject) => {
          const onPause = (value: unknown): void => {
            options.signal?.removeEventListener("abort", onAbort);
            resolve(value);
          };
          const onAbort = (): void => {
            emitter.off("pause", onPause);
            reject(new CfInspectorError("ABORTED", "aborted"));
          };
          emitter.once("pause", onPause);
          emitter.once("close", () => {
            reject(new Error("detached worker connection closed"));
          });
          options.signal?.addEventListener("abort", onAbort, { once: true });
        }),
      send: async (method: string): Promise<unknown> => {
        calls.push(method);
        if (method === "Debugger.resume") {
          session.debuggerState.paused = false;
        }
        return {};
      },
    } as unknown as CdpClient,
    target: { id: breakpointId, type: "node" } as never,
    isolate,
    scripts: new Map(),
    pauseBuffer: [],
    pauseWaitGate: { active: false },
    debuggerState: { paused: false },
    dispose: async (): Promise<void> => undefined,
  };
  return {
    session,
    calls,
    pause: (pause = {}): void => {
      const event: PauseEvent = {
        reason: "other",
        hitBreakpoints: [breakpointId],
        callFrames: [],
        ...pause,
      };
      session.debuggerState.paused = true;
      session.debuggerState.currentPause = event;
      emitter.emit("pause", event);
    },
    close: (): void => {
      emitter.emit("close");
    },
  };
}

/** A pause the session received before anything waited for it. */
function bufferPause(session: InspectorSession, breakpointId: string, receivedAtMs: number): void {
  const event: PauseEvent = { reason: "other", hitBreakpoints: [breakpointId], callFrames: [], receivedAtMs };
  session.debuggerState.paused = true;
  session.debuggerState.currentPause = event;
  session.pauseBuffer.push(event);
}

describe("BreakpointFanout", () => {
  it("returns the first isolate and resumes another isolate that also paused", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "7" }, "bp-worker");
    group.add(main.session);
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async (session) => ({
      handles: [breakpoint(session.target.id)],
    }));
    await fanout.ready();

    const pending = fanout.waitForFirst(1_000);
    await vi.waitFor(() => {
      expect(main.session.pauseWaitGate.active).toBe(true);
      expect(worker.session.pauseWaitGate.active).toBe(true);
    });
    worker.pause();
    main.pause();
    const hit = await pending;

    expect(hit.session).toBe(worker.session);
    expect(main.calls).toContain("Debugger.resume");
    expect(worker.calls).not.toContain("Debugger.resume");
    const cleanup = await fanout.cleanup();
    expect(cleanup).toMatchObject({ attempted: 2, cleared: 2 });
  });

  it("serves the isolate whose pause came first, not the one that was set up first", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "7" }, "bp-worker");
    group.add(main.session);
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async (session) => ({
      handles: [breakpoint(session.target.id)],
    }));
    await fanout.ready();
    // Both paused while the previous hit was being captured, the worker first.
    bufferPause(worker.session, "bp-worker", 100);
    bufferPause(main.session, "bp-main", 200);

    const hit = await fanout.waitForFirst(1_000);

    expect(hit.session).toBe(worker.session);
    expect(main.calls).toContain("Debugger.resume");
    expect(worker.calls).not.toContain("Debugger.resume");
    await fanout.cleanup();
  });

  it("does not serve an isolate that ended while the race decided", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "7" }, "bp-worker");
    group.add(main.session);
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async (session) => ({
      handles: [breakpoint(session.target.id)],
    }));
    await fanout.ready();
    bufferPause(worker.session, "bp-worker", 100);
    bufferPause(main.session, "bp-main", 200);

    const pending = fanout.waitForFirst(1_000);
    // The worker's pause came first, but the worker ends before the decision.
    await Promise.resolve();
    group.remove(worker.session);
    const hit = await pending;

    expect(hit.session).toBe(main.session);
    await fanout.cleanup();
  });

  it("arms and races a worker added after waiting starts", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    group.add(main.session);
    const setup = vi.fn(async (session: InspectorSession) => ({
      handles: [breakpoint(session.target.id)],
    }));
    const fanout = new BreakpointFanout(group, setup);
    await fanout.ready();
    const pending = fanout.waitForFirst(1_000);
    const worker = fakeSession({ kind: "worker", workerId: "9" }, "bp-worker");
    group.add(worker.session);
    await vi.waitFor(() => {
      expect(setup).toHaveBeenCalledTimes(2);
      expect(worker.session.pauseWaitGate.active).toBe(true);
    });
    worker.pause();

    await expect(pending).resolves.toMatchObject({ session: worker.session });
    await fanout.cleanup();
  });

  it("does not report ready while a newly attached worker is still arming", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "10" }, "bp-worker");
    group.add(main.session);
    const releases = new Map<InspectorSession, () => void>();
    const setup = vi.fn(async (session: InspectorSession): Promise<SessionBreakpointSetup> =>
      await new Promise<SessionBreakpointSetup>((resolve) => {
        releases.set(session, () => {
          resolve({ handles: [breakpoint(session.target.id)] });
        });
      }));
    const fanout = new BreakpointFanout(group, setup);
    let readyResolved = false;
    const ready = fanout.ready({ includeNewSessions: true }).then(() => {
      readyResolved = true;
    });
    await vi.waitFor(() => {
      expect(releases.has(main.session)).toBe(true);
    });
    group.add(worker.session);
    await vi.waitFor(() => {
      expect(releases.has(worker.session)).toBe(true);
    });

    releases.get(main.session)?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(readyResolved).toBe(false);

    releases.get(worker.session)?.();
    await ready;
    expect(readyResolved).toBe(true);
    await fanout.cleanup();
  });

  it("runs the readiness callback before a post-resolution worker can alter its snapshot", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "12" }, "bp-worker");
    group.add(main.session);
    let releaseWorker: (() => void) | undefined;
    const fanout = new BreakpointFanout(group, async (session) => {
      if (session !== worker.session) {
        return { handles: [breakpoint(session.target.id)] };
      }
      return await new Promise<SessionBreakpointSetup>((resolve) => {
        releaseWorker = () => {
          resolve({ handles: [breakpoint(session.target.id)] });
        };
      });
    });
    const order: string[] = [];
    const ready = fanout.ready({
      includeNewSessions: true,
      onReady: (outcomes) => {
        order.push(`event:${outcomes.length.toString()}`);
      },
    });
    void ready.then(() => {
      order.push("add");
      group.add(worker.session);
    });

    await ready;
    await Promise.resolve();
    expect(order).toEqual(["event:1", "add"]);
    expect(releaseWorker).toEqual(expect.any(Function));
    releaseWorker?.();
    await fanout.cleanup();
  });

  it("rejects readiness instead of emitting when the session group fails during arming", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    group.add(main.session);
    let releaseSetup: (() => void) | undefined;
    const fanout = new BreakpointFanout(group, async (session) =>
      await new Promise<SessionBreakpointSetup>((resolve) => {
        releaseSetup = () => {
          resolve({ handles: [breakpoint(session.target.id)] });
        };
      }));
    const onReady = vi.fn();
    const ready = fanout.ready({ includeNewSessions: true, onReady });
    await vi.waitFor(() => {
      expect(releaseSetup).toEqual(expect.any(Function));
    });

    group.fail(new Error("worker attach failure during initial arming"));

    await expect(ready).rejects.toThrow("worker attach failure during initial arming");
    expect(onReady).not.toHaveBeenCalled();
    releaseSetup?.();
    await fanout.cleanup();
  });

  it("keeps the pre-existing default readiness behavior when a group error is not requested", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    group.add(main.session);
    let releaseSetup: (() => void) | undefined;
    const fanout = new BreakpointFanout(group, async (session) =>
      await new Promise<SessionBreakpointSetup>((resolve) => {
        releaseSetup = () => {
          resolve({ handles: [breakpoint(session.target.id)] });
        };
      }));
    const ready = fanout.ready();
    await vi.waitFor(() => {
      expect(releaseSetup).toEqual(expect.any(Function));
    });

    group.fail(new Error("ignored late-worker attach error"));
    releaseSetup?.();

    await expect(ready).resolves.toBeUndefined();
    await fanout.cleanup();
  });

  it("resumes paused sessions and clears breakpoints during abort cleanup", async () => {
    const group = new FakeGroup();
    const worker = fakeSession({ kind: "worker", workerId: "11" }, "bp-worker");
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async () => ({ handles: [breakpoint("bp-worker")] }));
    await fanout.ready();
    worker.pause();
    const cleanup = await fanout.cleanup();

    expect(cleanup).toEqual({ attempted: 1, cleared: 1, resumed: 1 });
    expect(worker.calls).toEqual(["Debugger.removeBreakpoint", "Debugger.resume"]);
  });

  it("bounds cleanup when setup or resume never settles", async () => {
    const setupGroup = new FakeGroup();
    const setupSession = fakeSession({ kind: "main" }, "bp-main");
    setupGroup.add(setupSession.session);
    const setupFanout = new BreakpointFanout(
      setupGroup,
      async () => await new Promise<never>(() => undefined),
    );
    const setupStarted = performance.now();
    await setupFanout.cleanup(20);
    expect(performance.now() - setupStarted).toBeLessThan(100);

    const resumeGroup = new FakeGroup();
    const resumeSession = fakeSession({ kind: "main" }, "bp-main");
    resumeSession.pause();
    resumeSession.session.client.send = async (): Promise<never> =>
      await new Promise<never>(() => undefined);
    resumeGroup.add(resumeSession.session);
    const resumeFanout = new BreakpointFanout(resumeGroup, async () => ({ handles: [] }));
    await resumeFanout.ready();
    const resumeStarted = performance.now();
    await resumeFanout.cleanup(20);
    expect(performance.now() - resumeStarted).toBeLessThan(100);
  });

  it("removes the shared abort listener after every completed race", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    group.add(main.session);
    const fanout = new BreakpointFanout(group, async () => ({ handles: [breakpoint("bp-main")] }));
    await fanout.ready();
    const controller = new AbortController();
    for (let index = 0; index < 5; index += 1) {
      const pending = fanout.waitForFirst(1_000, {}, controller.signal);
      await vi.waitFor(() => {
        expect(main.session.pauseWaitGate.active).toBe(true);
      });
      main.pause();
      await pending;
      await resumeForNextRace(main.session);
    }
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    await fanout.cleanup();
  });

  it("does not include a detached worker in later pause races", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "3" }, "bp-worker");
    group.add(main.session);
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async (session) => ({
      handles: [breakpoint(session.target.id)],
    }));
    await fanout.ready();
    group.remove(worker.session);
    worker.close();
    const pending = fanout.waitForFirst(1_000);
    await vi.waitFor(() => {
      expect(main.session.pauseWaitGate.active).toBe(true);
    });
    main.pause();
    await expect(pending).resolves.toMatchObject({ session: main.session });
    await fanout.cleanup();
  });

  it("continues an active race when a worker detaches", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "4" }, "bp-worker");
    group.add(main.session);
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async (session) => ({
      handles: [breakpoint(session.target.id)],
    }));
    await fanout.ready();
    const pending = fanout.waitForFirst(1_000);
    await vi.waitFor(() => {
      expect(worker.session.pauseWaitGate.active).toBe(true);
    });
    group.remove(worker.session);
    await vi.waitFor(() => {
      expect(main.session.pauseWaitGate.active).toBe(true);
    });
    main.pause();
    await expect(pending).resolves.toMatchObject({ session: main.session });
    await fanout.cleanup();
  });

  it("goes on without a worker that ends while it is being armed", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "4" }, "bp-worker");
    let failWorkerSetup: (error: Error) => void = () => undefined;
    const fanout = new BreakpointFanout(group, async (session) => {
      if (session === worker.session) {
        await new Promise<void>((_resolve, reject) => {
          failWorkerSetup = reject;
        });
      }
      return { handles: [breakpoint(session.target.id)] };
    });
    group.add(main.session);
    group.add(worker.session);
    const readiness = fanout.ready({ includeNewSessions: true });
    // The worker ends while readiness is awaited: Node reports it detached,
    // then its pending requests fail.
    group.remove(worker.session);
    failWorkerSetup(new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Inspector connection closed"));
    await expect(readiness).resolves.toBeUndefined();
    const pending = fanout.waitForFirst(1_000);
    await vi.waitFor(() => {
      expect(main.session.pauseWaitGate.active).toBe(true);
    });
    main.pause();
    await expect(pending).resolves.toMatchObject({ session: main.session });
    await fanout.cleanup();
  });

  it("goes on racing when a worker ends while it is being armed during the race", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    let failWorkerSetup: (error: Error) => void = () => undefined;
    const fanout = new BreakpointFanout(group, async (session) => {
      if (session.isolate?.kind === "worker") {
        await new Promise<void>((_resolve, reject) => {
          failWorkerSetup = reject;
        });
      }
      return { handles: [breakpoint(session.target.id)] };
    });
    group.add(main.session);
    await fanout.ready();
    const pending = fanout.waitForFirst(1_000);
    // A pool worker attaches and ends at once: Node reports it detached, then
    // its pending requests fail.
    const worker = fakeSession({ kind: "worker", workerId: "5" }, "bp-worker");
    group.add(worker.session);
    group.remove(worker.session);
    failWorkerSetup(new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Inspector connection closed"));
    await vi.waitFor(() => {
      expect(main.session.pauseWaitGate.active).toBe(true);
    });
    main.pause();
    await expect(pending).resolves.toMatchObject({ session: main.session });
    await fanout.cleanup();
  });

  it("goes on without a worker whose context ends before Node reports it detached", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "7" }, "bp-worker");
    let failWorkerSetup: (error: Error) => void = () => undefined;
    const fanout = new BreakpointFanout(group, async (session) => {
      if (session === worker.session) {
        await new Promise<void>((_resolve, reject) => {
          failWorkerSetup = reject;
        });
      }
      return { handles: [breakpoint(session.target.id)] };
    });
    group.add(main.session);
    group.add(worker.session);
    const readiness = fanout.ready({ includeNewSessions: true });
    // Node reports the worker's default context destroyed, answers its pending
    // request with an error, and only then reports it detached.
    worker.session.debuggerState.isolateEnded = true;
    failWorkerSetup(new CfInspectorError("CDP_REQUEST_FAILED", "Cannot find context with specified id"));
    await expect(readiness).resolves.toBeUndefined();
    const pending = fanout.waitForFirst(1_000);
    await vi.waitFor(() => {
      expect(main.session.pauseWaitGate.active).toBe(true);
    });
    group.remove(worker.session);
    main.pause();
    await expect(pending).resolves.toMatchObject({ session: main.session });
    await fanout.cleanup();
  });

  it("fails when the connection of a pinned worker closes while it is being armed", async () => {
    // With one worker pinned it is the only session, and its connection closes
    // only with the whole connection, such as when the target exits.
    const group = new FakeGroup();
    const worker = fakeSession({ kind: "worker", workerId: "6" }, "bp-worker");
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async () => {
      (worker.session.client as unknown as { isClosed: boolean }).isClosed = true;
      throw new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "The target process is exiting");
    });
    await expect(fanout.ready({ includeNewSessions: true })).rejects.toThrow("The target process is exiting");
    await fanout.cleanup();
  });

  it("counts the workers that ended before they were armed", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const early = fakeSession({ kind: "worker", workerId: "9" }, "bp-early");
    const armed = fakeSession({ kind: "worker", workerId: "10" }, "bp-armed");
    let failEarlySetup: (error: Error) => void = () => undefined;
    const fanout = new BreakpointFanout(group, async (session) => {
      if (session === early.session) {
        await new Promise<void>((_resolve, reject) => {
          failEarlySetup = reject;
        });
      }
      return { handles: [breakpoint(session.target.id)] };
    });
    group.add(main.session);
    group.add(early.session);
    group.add(armed.session);
    const readiness = fanout.ready({ includeNewSessions: true });
    group.remove(early.session);
    failEarlySetup(new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Inspector connection closed"));
    await readiness;
    // A worker that ends once armed does not count.
    group.remove(armed.session);
    expect(fanout.endedWhileArming).toBe(1);
    await fanout.cleanup();
  });

  it("fails when a pinned worker ends while it is being armed", async () => {
    // The pinned worker is the command's target: its end ends the command.
    const group = new FakeGroup();
    const worker = fakeSession({ kind: "worker", workerId: "8" }, "bp-worker");
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async () => {
      worker.session.debuggerState.isolateEnded = true;
      throw new CfInspectorError("CDP_REQUEST_FAILED", "Cannot find context with specified id");
    });
    await expect(fanout.ready({ includeNewSessions: true })).rejects.toThrow("Cannot find context");
    await fanout.cleanup();
  });

  it("clears handles tracked before a later setup failure", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    group.add(main.session);
    const fanout = new BreakpointFanout(group, async (_session, trackHandle) => {
      trackHandle(breakpoint("bp-created"));
      throw new Error("second breakpoint failed");
    });
    await expect(fanout.ready()).rejects.toThrow("second breakpoint failed");
    await expect(fanout.cleanup()).resolves.toMatchObject({ attempted: 1, cleared: 1 });
    expect(main.calls).toContain("Debugger.removeBreakpoint");
  });

  it("does not resume an unrelated pause during cleanup", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    group.add(main.session);
    const fanout = new BreakpointFanout(group, async () => ({ handles: [breakpoint("bp-main")] }));
    await fanout.ready();
    main.pause({ hitBreakpoints: ["some-other-breakpoint"] });

    await expect(fanout.cleanup()).resolves.toMatchObject({ resumed: 0 });
    expect(main.calls).not.toContain("Debugger.resume");
  });

  it("resumes an owned exception pause when another isolate fails during setup", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "main");
    const worker = fakeSession({ kind: "worker", workerId: "12" }, "worker");
    group.add(main.session);
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async (session) => {
      if (session === main.session) {
        main.pause({ reason: "exception", hitBreakpoints: [] });
        return { handles: [] };
      }
      throw new Error("worker setup failed");
    }, ["exception", "promiseRejection"]);

    await expect(fanout.ready()).rejects.toThrow("worker setup failed");
    await expect(fanout.cleanup()).resolves.toMatchObject({ resumed: 1 });
    expect(main.calls).toContain("Debugger.resume");
  });

  it("disarms every isolate before the caller resumes the winner and does not clear twice", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const worker = fakeSession({ kind: "worker", workerId: "13" }, "bp-worker");
    group.add(main.session);
    group.add(worker.session);
    const fanout = new BreakpointFanout(group, async (session) => ({
      handles: [breakpoint(session.target.id)],
    }));
    await fanout.ready();
    const pending = fanout.waitForFirst(1_000);
    await vi.waitFor(() => {
      expect(main.session.pauseWaitGate.active).toBe(true);
    });
    main.pause();
    const hit = await pending;

    const disarmed = fanout.disarm();
    const resumed = hit.session.client.send("Debugger.resume");
    expect(main.calls).toEqual(["Debugger.removeBreakpoint", "Debugger.resume"]);
    expect(worker.calls).toEqual(["Debugger.removeBreakpoint"]);
    await Promise.all([disarmed, resumed]);

    const cleanup = await fanout.cleanup();
    expect(cleanup).toMatchObject({ attempted: 2, cleared: 2 });
    expect(main.calls.filter((method) => method === "Debugger.removeBreakpoint")).toHaveLength(1);
    expect(worker.calls.filter((method) => method === "Debugger.removeBreakpoint")).toHaveLength(1);
  });

  it("does not arm a session that attaches after the fan-out was disarmed", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    group.add(main.session);
    const setup = vi.fn(async (session: InspectorSession) => ({
      handles: [breakpoint(session.target.id)],
    }));
    const fanout = new BreakpointFanout(group, setup);
    await fanout.ready();
    await fanout.disarm();
    const late = fakeSession({ kind: "worker", workerId: "14" }, "bp-late");
    group.add(late.session);
    const cleanup = await fanout.cleanup();
    expect(setup).toHaveBeenCalledTimes(1);
    expect(cleanup).toMatchObject({ attempted: 1, cleared: 1 });
    expect(late.calls).toEqual([]);
  });

  it("resumes an isolate that paused while the breakpoint removals were still in flight", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    const send = main.session.client.send.bind(main.session.client);
    main.session.client.send = async <TResult = unknown>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      const answer = await send<TResult>(method, params);
      if (method === "Debugger.removeBreakpoint") {
        // The line was hit once more before V8 handled the removal.
        main.pause();
      }
      return answer;
    };
    group.add(main.session);
    const fanout = new BreakpointFanout(group, async () => ({ handles: [breakpoint("bp-main")] }));
    await fanout.ready();
    const cleanup = await fanout.cleanup();
    expect(cleanup).toMatchObject({ attempted: 1, cleared: 1, resumed: 1 });
    expect(main.calls).toEqual(["Debugger.removeBreakpoint", "Debugger.resume"]);
    expect(main.session.debuggerState.paused).toBe(false);
  });

  it("sends the resume of an already paused isolate before the removal answers arrive", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    let answerRemoval: () => void = (): void => undefined;
    const send = main.session.client.send.bind(main.session.client);
    main.session.client.send = async <TResult = unknown>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<TResult> => {
      const answer = send<TResult>(method, params);
      if (method === "Debugger.removeBreakpoint") {
        await new Promise<void>((resolveRemoval) => {
          answerRemoval = resolveRemoval;
        });
      }
      return await answer;
    };
    group.add(main.session);
    const fanout = new BreakpointFanout(group, async () => ({ handles: [breakpoint("bp-main")] }));
    await fanout.ready();
    main.pause();
    const cleanup = fanout.cleanup();
    await vi.waitFor(() => {
      expect(main.calls).toEqual(["Debugger.removeBreakpoint", "Debugger.resume"]);
    });
    answerRemoval();
    await expect(cleanup).resolves.toMatchObject({ cleared: 1, resumed: 1 });
  });

  it("removes hit counters for breakpoints that used one", async () => {
    const group = new FakeGroup();
    const main = fakeSession({ kind: "main" }, "bp-main");
    group.add(main.session);
    const fanout = new BreakpointFanout(group, async () => ({
      handles: [{ ...breakpoint("bp-main"), hitCountKey: "x.ts:5:abc" }],
    }));
    await fanout.ready();
    await fanout.cleanup();
    expect(main.calls).toEqual(["Debugger.removeBreakpoint", "Runtime.evaluate"]);
  });
});

async function resumeForNextRace(session: InspectorSession): Promise<void> {
  session.debuggerState.paused = false;
  delete session.debuggerState.currentPause;
  await Promise.resolve();
}
