import { rmSync } from "node:fs";

type CleanupSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

const CLEANUP_SIGNALS: readonly CleanupSignal[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Marks cf-hana's own signal listeners. A registered symbol is the same in
 * every copy of this module, so two copies loaded into one host program do
 * not take each other for the host's handler, which would leave the signal
 * handled by nobody.
 */
const OWN_LISTENER: unique symbol = Symbol.for("@saptools/cf-hana/interrupt-cleanup");

export interface InterruptHooks {
  /** Add `listener` ahead of every listener already there. */
  readonly prepend: (signal: CleanupSignal, listener: () => void) => void;
  readonly off: (signal: CleanupSignal, listener: () => void) => void;
  /** The listeners `signal` has right now; a `once` listener is among them until it runs. */
  readonly listeners: (signal: CleanupSignal) => readonly unknown[];
  readonly onExit: (listener: () => void) => void;
  readonly removeDir: (path: string) => void;
  readonly raise: (signal: CleanupSignal) => void;
}

export interface InterruptCleanup {
  /** Remember a temporary directory until the returned function is called. */
  readonly trackDir: (path: string) => () => void;
  /**
   * Remember how to stop a process until the returned function is called.
   * A stop callback, not a pid: it can signal through the child's own handle,
   * which never reaches an unrelated process that reused the pid.
   */
  readonly trackProcess: (stop: () => void) => () => void;
}

function isOwnListener(listener: unknown): boolean {
  return typeof listener === "function" && OWN_LISTENER in listener;
}

/**
 * A run stopped by Ctrl-C or a tool timeout, or ended by `process.exit`,
 * skips every `finally`, which left a temporary CF_HOME holding the CF access
 * and refresh tokens, a tunnel log directory, a half-started `cf ssh`
 * forward, and running `cf` commands behind. Tracked items are stopped or
 * removed when the process exits, and when one of these signals arrives that
 * the host program does not handle itself; the signal is then raised again
 * so the process still ends the way it would have, with exit code 128+n.
 * `@saptools/core`'s `trackTempDir` does not fit here: it cannot stop
 * processes, and it always exits with code 1, also in a host program that
 * handles the signal and keeps running.
 */
export function createInterruptCleanup(hooks: InterruptHooks): InterruptCleanup {
  const dirs = new Set<string>();
  const stops = new Set<() => void>();
  let installed = false;

  function cleanUp(): void {
    // Processes first: a `cf` command still running could otherwise write its
    // login into a CF_HOME after the directory was removed, recreating it.
    for (const stop of stops) {
      try {
        stop();
      } catch {
        // Already gone.
      }
    }
    for (const dir of dirs) {
      try {
        hooks.removeDir(dir);
      } catch {
        // Best-effort: keep removing the rest.
      }
    }
    stops.clear();
    dirs.clear();
  }

  function listenerFor(signal: CleanupSignal): () => void {
    const listener = (): void => {
      // Decided while this listener runs ahead of all others: Node removes a
      // `once` listener just before calling it, so a host program's
      // `process.once` handler is still listed here, and not once it has run.
      // A host program with a handler of its own decides whether this signal
      // ends the process; until it exits, the tracked items are still in use.
      if (hooks.listeners(signal).some((other) => !isOwnListener(other))) {
        return;
      }
      cleanUp();
      hooks.off(signal, listener);
      hooks.raise(signal);
    };
    return Object.assign(listener, { [OWN_LISTENER]: true });
  }

  function install(): void {
    if (installed) {
      return;
    }
    installed = true;
    for (const signal of CLEANUP_SIGNALS) {
      hooks.prepend(signal, listenerFor(signal));
    }
    hooks.onExit(cleanUp);
  }

  return {
    trackDir: (path) => {
      install();
      dirs.add(path);
      return () => {
        dirs.delete(path);
      };
    },
    trackProcess: (stop) => {
      install();
      stops.add(stop);
      return () => {
        stops.delete(stop);
      };
    },
  };
}

/** What signal handling needs from an emitter such as `process`. */
export interface SignalSource {
  prependListener(event: CleanupSignal, listener: () => void): unknown;
  removeListener(event: CleanupSignal, listener: () => void): unknown;
  listeners(event: CleanupSignal): readonly unknown[];
}

/** Signal hooks over `source`, with the side effects that are not about listeners. */
export function signalHooks(
  source: SignalSource,
  effects: Pick<InterruptHooks, "onExit" | "removeDir" | "raise">,
): InterruptHooks {
  return {
    prepend: (signal, listener) => {
      source.prependListener(signal, listener);
    },
    off: (signal, listener) => {
      source.removeListener(signal, listener);
    },
    listeners: (signal) => source.listeners(signal),
    ...effects,
  };
}

const processHooks: InterruptHooks = signalHooks(process, {
  onExit: (listener) => {
    process.on("exit", listener);
  },
  removeDir: (path) => {
    rmSync(path, { recursive: true, force: true });
  },
  raise: (signal) => {
    process.kill(process.pid, signal);
  },
});

/** The process-wide registry every temporary directory, starting tunnel and `cf` command is tracked in. */
export const interruptCleanup: InterruptCleanup = createInterruptCleanup(processHooks);
