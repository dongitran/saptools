import { describe, expect, it } from "vitest";

import { createInterruptCleanup } from "../../src/interrupt-cleanup.js";
import type { InterruptHooks } from "../../src/interrupt-cleanup.js";

interface Recorded {
  readonly hooks: InterruptHooks;
  readonly listeners: Map<string, () => void>;
  readonly exitListeners: (() => void)[];
  readonly removed: string[];
  readonly killed: number[];
  readonly raised: string[];
  readonly detached: string[];
}

/** `hostListeners` other listeners the host program has for every signal. */
function recordingHooks(hostListeners = 0): Recorded {
  const listeners = new Map<string, () => void>();
  const exitListeners: (() => void)[] = [];
  const removed: string[] = [];
  const killed: number[] = [];
  const raised: string[] = [];
  const detached: string[] = [];
  return {
    listeners,
    exitListeners,
    removed,
    killed,
    raised,
    detached,
    hooks: {
      on: (signal, listener) => {
        listeners.set(signal, listener);
      },
      off: (signal) => {
        detached.push(signal);
      },
      listenerCount: () => hostListeners + 1,
      onExit: (listener) => {
        exitListeners.push(listener);
      },
      removeDir: (path) => {
        removed.push(path);
      },
      raise: (signal) => {
        raised.push(signal);
      },
    },
  };
}

describe("createInterruptCleanup", () => {
  it("removes tracked directories and stops tracked processes on a signal, then re-raises it", () => {
    const recorded = recordingHooks();
    const cleanup = createInterruptCleanup(recorded.hooks);
    const finishedDir = cleanup.trackDir("/tmp/saptools-cf-hana-finished");
    cleanup.trackDir("/tmp/saptools-cf-hana-tunnel-log-open");
    cleanup.trackProcess(() => {
      recorded.killed.push(4242);
    });
    finishedDir();

    recorded.listeners.get("SIGINT")?.();

    expect(recorded.removed).toEqual(["/tmp/saptools-cf-hana-tunnel-log-open"]);
    expect(recorded.killed).toEqual([4242]);
    expect(recorded.detached).toEqual(["SIGINT"]);
    expect(recorded.raised).toEqual(["SIGINT"]);
  });

  it("does not stop a process whose tracking already ended", () => {
    const recorded = recordingHooks();
    const cleanup = createInterruptCleanup(recorded.hooks);
    const untrack = cleanup.trackProcess(() => {
      recorded.killed.push(4242);
    });
    untrack();

    recorded.listeners.get("SIGTERM")?.();

    expect(recorded.killed).toEqual([]);
  });

  it("leaves the signal, and the items still in use, to a host program that handles it", () => {
    const recorded = recordingHooks(1);
    const cleanup = createInterruptCleanup(recorded.hooks);
    cleanup.trackDir("/tmp/saptools-cf-hana-open");

    recorded.listeners.get("SIGHUP")?.();

    expect(recorded.removed).toEqual([]);
    expect(recorded.raised).toEqual([]);
    expect(recorded.detached).toEqual([]);
  });

  it("cleans up on any other exit, such as process.exit after an uncaught error", () => {
    const recorded = recordingHooks();
    const cleanup = createInterruptCleanup(recorded.hooks);
    cleanup.trackDir("/tmp/saptools-cf-hana-open");
    cleanup.trackProcess(() => {
      recorded.killed.push(4242);
    });

    for (const listener of recorded.exitListeners) {
      listener();
    }

    expect(recorded.removed).toEqual(["/tmp/saptools-cf-hana-open"]);
    expect(recorded.killed).toEqual([4242]);
    expect(recorded.raised).toEqual([]);
  });

  it("installs its listeners only once, on first use", () => {
    const recorded = recordingHooks();
    const cleanup = createInterruptCleanup(recorded.hooks);
    expect(recorded.listeners.size).toBe(0);

    cleanup.trackDir("/tmp/a");
    cleanup.trackDir("/tmp/b");

    expect([...recorded.listeners.keys()]).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
    expect(recorded.exitListeners).toHaveLength(1);
  });
});
