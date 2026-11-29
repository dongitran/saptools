import process from "node:process";

/**
 * True when `error` is the abort that `signal` caused: an `ABORTED` from the
 * inspector connection or from the tunnel startup of `@saptools/cf-debugger`.
 * Stream commands treat it as a normal stop by signal.
 */
export function isAbortedBy(signal: AbortSignal, error: unknown): boolean {
  if (!signal.aborted || typeof error !== "object" || error === null) {
    return false;
  }
  return Reflect.get(error, "code") === "ABORTED";
}

/**
 * Signals that stop a command. SIGHUP is among them because closing the
 * terminal would otherwise end the process before it closes its Cloud Foundry
 * tunnel.
 */
const STOP_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

/**
 * Run `fn` with a fresh AbortController whose signal aborts on SIGHUP, SIGINT,
 * or SIGTERM, or when stdout can no longer be written to. The handlers stay
 * attached until `fn` settles: a second signal while the command cleans up is
 * ignored instead of ending the process before the tunnel and the target lock
 * are released. They are detached afterwards, so the next signal gets the
 * default Node behaviour again.
 */
export async function withTerminationSignal<T>(
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  guardOutputStreams();
  const abort = new AbortController();
  const onSignal = (): void => {
    abort.abort();
  };
  const onOutputClosed = (stalled: boolean): void => {
    if (!abort.signal.aborted) {
      closedOutputSignals.add(abort.signal);
      if (stalled) {
        stalledOutputSignals.add(abort.signal);
      }
      abort.abort();
    }
  };
  const listeners = STOP_SIGNALS.map((name) => [name, onSignal] as const);
  for (const [name, listener] of listeners) {
    process.on(name, listener);
  }
  outputClosedListeners.add(onOutputClosed);
  try {
    return await fn(abort.signal);
  } finally {
    outputClosedListeners.delete(onOutputClosed);
    for (const [name, listener] of listeners) {
      process.off(name, listener);
    }
    // A reader that went away holds nothing; one that stopped reading, or a
    // stop by signal, may hold the process for as long as it waits.
    if (abort.signal.aborted &&
      (!closedOutputSignals.has(abort.signal) || stalledOutputSignals.has(abort.signal))) {
      endDespiteUnreadOutput();
    }
  }
}

/**
 * How long output may still drain once a signal stopped a command. A reader
 * that stopped reading, as `| sleep 600` does, would otherwise hold the
 * process for as long as it waits, although the user asked it to stop.
 */
const OUTPUT_DRAIN_GRACE_MS = 1_000;

/**
 * How much stdout may hold unread before a stream stops as on a closed
 * output: a reader that stopped reading would otherwise make it keep events
 * in memory without bound.
 */
export const MAX_UNREAD_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Stops the running command, as on a closed output, once stdout holds too much unread output. */
export function checkOutputBacklog(): void {
  if (process.stdout.writableLength <= MAX_UNREAD_OUTPUT_BYTES) {
    return;
  }
  for (const listener of [...outputClosedListeners]) {
    listener(true);
  }
}

/**
 * Ends the process once the grace period is over if stdout still holds unread
 * output then. Node keeps stdout open, so its unread output would keep the
 * process alive; what the reader never took is dropped. The timer is unref'd,
 * so output that drains in time lets the process end on its own.
 */
function endDespiteUnreadOutput(): void {
  if (process.stdout.writableLength === 0) {
    return;
  }
  setTimeout(() => {
    process.exit();
  }, OUTPUT_DRAIN_GRACE_MS).unref();
}

/** Signals of commands that stopped because stdout's reader went away or stopped reading. */
const closedOutputSignals = new WeakSet<AbortSignal>();
/** Of those, the ones whose reader is still there but stopped reading. */
const stalledOutputSignals = new WeakSet<AbortSignal>();
const outputClosedListeners = new Set<(stalled: boolean) => void>();
let outputStreamsGuarded = false;

/**
 * True when the command stopped because stdout could no longer be written to,
 * such as after `| head -n 1`, rather than because of a signal.
 */
export function stoppedByClosedOutput(signal: AbortSignal): boolean {
  return closedOutputSignals.has(signal);
}

/**
 * A write to a closed stdout or stderr fails with an `error` event, after
 * `| head -n 1` or once SIGHUP has closed the terminal. Without a listener
 * the failure would end the process before it resumes the target and closes
 * its tunnel. Such errors are ignored from the first command on, including
 * for the output a command writes after it finishes, and a closed stdout
 * also stops the running command.
 */
function guardOutputStreams(): void {
  if (outputStreamsGuarded) {
    return;
  }
  outputStreamsGuarded = true;
  process.stdout.on("error", () => {
    for (const listener of [...outputClosedListeners]) {
      listener(false);
    }
  });
  process.stderr.on("error", ignoreOutputError);
}

function ignoreOutputError(): void {
  // Warnings and trailers that cannot be written are dropped.
}
