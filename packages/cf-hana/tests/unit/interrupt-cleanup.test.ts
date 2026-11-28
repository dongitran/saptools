import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { createInterruptCleanup, signalHooks } from "../../src/interrupt-cleanup.js";
import type { InterruptCleanup, InterruptHooks } from "../../src/interrupt-cleanup.js";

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
  const hostHandlers = Array.from({ length: hostListeners }, () => () => undefined);
  return {
    listeners,
    exitListeners,
    removed,
    killed,
    raised,
    detached,
    hooks: {
      prepend: (signal, listener) => {
        listeners.set(signal, listener);
      },
      off: (signal) => {
        detached.push(signal);
      },
      listeners: (signal) => [listeners.get(signal), ...hostHandlers],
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

  it("stops tracked processes before it removes tracked directories", () => {
    const recorded = recordingHooks();
    const order: string[] = [];
    const cleanup = createInterruptCleanup({
      ...recorded.hooks,
      removeDir: (path) => {
        order.push(`remove ${path}`);
      },
    });
    cleanup.trackDir("/tmp/saptools-cf-hana-login");
    cleanup.trackProcess(() => {
      order.push("stop cf auth");
    });

    for (const listener of recorded.exitListeners) {
      listener();
    }

    expect(order).toEqual(["stop cf auth", "remove /tmp/saptools-cf-hana-login"]);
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

describe("signalHooks over a real emitter", () => {
  interface Effects {
    readonly removed: string[];
    readonly raised: string[];
  }

  function emitterCleanup(emitter: EventEmitter): { readonly cleanup: InterruptCleanup; readonly effects: Effects } {
    const effects: Effects = { removed: [], raised: [] };
    const cleanup = createInterruptCleanup(
      signalHooks(emitter, {
        onExit: () => undefined,
        removeDir: (path) => {
          effects.removed.push(path);
        },
        raise: (signal) => {
          effects.raised.push(signal);
        },
      }),
    );
    return { cleanup, effects };
  }

  it("leaves the signal to a host's once handler registered before cf-hana's", () => {
    const emitter = new EventEmitter();
    const graceful = vi.fn();
    emitter.once("SIGINT", graceful);
    const { cleanup, effects } = emitterCleanup(emitter);
    cleanup.trackDir("/tmp/saptools-cf-hana-open");

    emitter.emit("SIGINT");

    expect(graceful).toHaveBeenCalledTimes(1);
    expect(effects.removed).toEqual([]);
    expect(effects.raised).toEqual([]);
  });

  it("leaves the signal to a host's once handler registered after cf-hana's", () => {
    const emitter = new EventEmitter();
    const { cleanup, effects } = emitterCleanup(emitter);
    cleanup.trackDir("/tmp/saptools-cf-hana-open");
    const graceful = vi.fn();
    emitter.once("SIGTERM", graceful);

    emitter.emit("SIGTERM");

    expect(graceful).toHaveBeenCalledTimes(1);
    expect(effects.removed).toEqual([]);
    expect(effects.raised).toEqual([]);
  });

  it("cleans up and re-raises once the host's once handler has had its signal", () => {
    const emitter = new EventEmitter();
    emitter.once("SIGINT", vi.fn());
    const { cleanup, effects } = emitterCleanup(emitter);
    cleanup.trackDir("/tmp/saptools-cf-hana-open");

    emitter.emit("SIGINT");
    emitter.emit("SIGINT");

    expect(effects.removed).toEqual(["/tmp/saptools-cf-hana-open"]);
    expect(effects.raised).toEqual(["SIGINT"]);
    expect(emitter.listenerCount("SIGINT")).toBe(0);
  });

  it("cleans up and re-raises when nothing else listens, as the CLI needs for exit code 128+n", () => {
    const emitter = new EventEmitter();
    const { cleanup, effects } = emitterCleanup(emitter);
    cleanup.trackDir("/tmp/saptools-cf-hana-open");

    emitter.emit("SIGHUP");

    expect(effects.removed).toEqual(["/tmp/saptools-cf-hana-open"]);
    expect(effects.raised).toEqual(["SIGHUP"]);
    expect(emitter.listenerCount("SIGHUP")).toBe(0);
  });

  it("does not take a second copy of cf-hana in the same process for a host listener", () => {
    const emitter = new EventEmitter();
    const first = emitterCleanup(emitter);
    const second = emitterCleanup(emitter);
    first.cleanup.trackDir("/tmp/saptools-cf-hana-first");
    second.cleanup.trackDir("/tmp/saptools-cf-hana-second");

    emitter.emit("SIGINT");

    expect([...first.effects.removed, ...second.effects.removed].sort()).toEqual([
      "/tmp/saptools-cf-hana-first",
      "/tmp/saptools-cf-hana-second",
    ]);
    expect([...first.effects.raised, ...second.effects.raised]).toEqual(["SIGINT", "SIGINT"]);
  });
});
