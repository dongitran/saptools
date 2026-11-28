import { describe, expect, it } from "vitest";

import { createInterruptCleanup } from "../../src/interrupt-cleanup.js";
import type { InterruptHooks } from "../../src/interrupt-cleanup.js";

interface Recorded {
  readonly hooks: InterruptHooks;
  readonly listeners: Map<string, () => void>;
  readonly removed: string[];
  readonly killed: number[];
  readonly raised: string[];
}

function recordingHooks(hostListeners = 0): Recorded {
  const listeners = new Map<string, () => void>();
  const removed: string[] = [];
  const killed: number[] = [];
  const raised: string[] = [];
  return {
    listeners,
    removed,
    killed,
    raised,
    hooks: {
      once: (signal, listener) => {
        listeners.set(signal, listener);
      },
      listenerCount: () => hostListeners,
      removeDir: (path) => {
        removed.push(path);
      },
      kill: (pid) => {
        killed.push(pid);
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
    cleanup.trackProcess(4242);
    finishedDir();

    recorded.listeners.get("SIGINT")?.();

    expect(recorded.removed).toEqual(["/tmp/saptools-cf-hana-tunnel-log-open"]);
    expect(recorded.killed).toEqual([4242]);
    expect(recorded.raised).toEqual(["SIGINT"]);
  });

  it("does not stop a process whose tracking already ended", () => {
    const recorded = recordingHooks();
    const cleanup = createInterruptCleanup(recorded.hooks);
    const untrack = cleanup.trackProcess(4242);
    untrack();

    recorded.listeners.get("SIGTERM")?.();

    expect(recorded.killed).toEqual([]);
  });

  it("leaves the signal to the host program when it handles that signal itself", () => {
    const recorded = recordingHooks(1);
    const cleanup = createInterruptCleanup(recorded.hooks);
    cleanup.trackDir("/tmp/saptools-cf-hana-open");

    recorded.listeners.get("SIGHUP")?.();

    expect(recorded.removed).toEqual(["/tmp/saptools-cf-hana-open"]);
    expect(recorded.raised).toEqual([]);
  });

  it("installs its signal listeners only once, on first use", () => {
    const recorded = recordingHooks();
    const cleanup = createInterruptCleanup(recorded.hooks);
    expect(recorded.listeners.size).toBe(0);

    cleanup.trackDir("/tmp/a");
    cleanup.trackDir("/tmp/b");

    expect([...recorded.listeners.keys()]).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
  });
});
