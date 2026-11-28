import { rmSync } from "node:fs";

type CleanupSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

const CLEANUP_SIGNALS: readonly CleanupSignal[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export interface InterruptHooks {
  readonly on: (signal: CleanupSignal, listener: () => void) => void;
  readonly off: (signal: CleanupSignal, listener: () => void) => void;
  readonly listenerCount: (signal: CleanupSignal) => number;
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

/**
 * A run stopped by Ctrl-C or a tool timeout, or ended by `process.exit`,
 * skips every `finally`, which left a temporary CF_HOME holding the CF access
 * and refresh tokens, a tunnel log directory, and a half-started `cf ssh`
 * forward behind. Tracked items are removed or stopped when the process
 * exits, and when one of these signals arrives that the host program does not
 * handle itself; the signal is then raised again so the process still ends
 * the way it would have. `@saptools/core`'s `trackTempDir` does not fit here:
 * it cannot stop processes, and it always exits with code 1, also in a host
 * program that handles the signal and keeps running.
 */
export function createInterruptCleanup(hooks: InterruptHooks): InterruptCleanup {
  const dirs = new Set<string>();
  const stops = new Set<() => void>();
  let installed = false;

  function cleanUp(): void {
    for (const dir of dirs) {
      try {
        hooks.removeDir(dir);
      } catch {
        // Best-effort: keep removing the rest.
      }
    }
    for (const stop of stops) {
      try {
        stop();
      } catch {
        // Already gone.
      }
    }
    dirs.clear();
    stops.clear();
  }

  function install(): void {
    if (installed) {
      return;
    }
    installed = true;
    for (const signal of CLEANUP_SIGNALS) {
      const listener = (): void => {
        // A host program with its own listener decides whether this signal
        // ends the process; until it exits, the tracked items are still in use.
        if (hooks.listenerCount(signal) > 1) {
          return;
        }
        cleanUp();
        hooks.off(signal, listener);
        hooks.raise(signal);
      };
      hooks.on(signal, listener);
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

const processHooks: InterruptHooks = {
  on: (signal, listener) => {
    process.on(signal, listener);
  },
  off: (signal, listener) => {
    process.removeListener(signal, listener);
  },
  listenerCount: (signal) => process.listenerCount(signal),
  onExit: (listener) => {
    process.on("exit", listener);
  },
  removeDir: (path) => {
    rmSync(path, { recursive: true, force: true });
  },
  raise: (signal) => {
    process.kill(process.pid, signal);
  },
};

/** The process-wide registry every temporary directory and starting tunnel is tracked in. */
export const interruptCleanup: InterruptCleanup = createInterruptCleanup(processHooks);
