import { rmSync } from "node:fs";

type CleanupSignal = "SIGINT" | "SIGTERM" | "SIGHUP";

const CLEANUP_SIGNALS: readonly CleanupSignal[] = ["SIGINT", "SIGTERM", "SIGHUP"];

export interface InterruptHooks {
  readonly once: (signal: CleanupSignal, listener: () => void) => void;
  readonly listenerCount: (signal: CleanupSignal) => number;
  readonly removeDir: (path: string) => void;
  readonly kill: (pid: number) => void;
  readonly raise: (signal: CleanupSignal) => void;
}

export interface InterruptCleanup {
  /** Remember a temporary directory until the returned function is called. */
  readonly trackDir: (path: string) => () => void;
  /** Remember a process to stop until the returned function is called. */
  readonly trackProcess: (pid: number) => () => void;
}

/**
 * A run interrupted with Ctrl-C or killed by a tool timeout skips every
 * `finally`, which left a temporary CF_HOME holding the CF access and
 * refresh tokens, a tunnel log directory, and a half-started `cf ssh`
 * forward behind. Tracked items are removed or stopped when such a signal
 * arrives; the signal is then raised again so the process still ends the
 * way it would have, unless the host program handles that signal itself.
 */
export function createInterruptCleanup(hooks: InterruptHooks): InterruptCleanup {
  const dirs = new Set<string>();
  const pids = new Set<number>();
  let installed = false;

  function cleanUp(signal: CleanupSignal): void {
    for (const dir of dirs) {
      try {
        hooks.removeDir(dir);
      } catch {
        // Best-effort: keep removing the rest.
      }
    }
    for (const pid of pids) {
      try {
        hooks.kill(pid);
      } catch {
        // Already gone.
      }
    }
    dirs.clear();
    pids.clear();
    if (hooks.listenerCount(signal) === 0) {
      hooks.raise(signal);
    }
  }

  function install(): void {
    if (installed) {
      return;
    }
    installed = true;
    for (const signal of CLEANUP_SIGNALS) {
      hooks.once(signal, () => {
        cleanUp(signal);
      });
    }
  }

  return {
    trackDir: (path) => {
      install();
      dirs.add(path);
      return () => {
        dirs.delete(path);
      };
    },
    trackProcess: (pid) => {
      install();
      pids.add(pid);
      return () => {
        pids.delete(pid);
      };
    },
  };
}

const processHooks: InterruptHooks = {
  once: (signal, listener) => {
    process.once(signal, listener);
  },
  listenerCount: (signal) => process.listenerCount(signal),
  removeDir: (path) => {
    rmSync(path, { recursive: true, force: true });
  },
  kill: (pid) => {
    process.kill(pid, "SIGTERM");
  },
  raise: (signal) => {
    process.kill(process.pid, signal);
  },
};

/** The process-wide registry every temporary directory and starting tunnel is tracked in. */
export const interruptCleanup: InterruptCleanup = createInterruptCleanup(processHooks);
