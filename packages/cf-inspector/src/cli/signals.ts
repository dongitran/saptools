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
  const onOutputClosed = (): void => {
    if (!abort.signal.aborted) {
      closedOutputSignals.add(abort.signal);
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
  }
}

/** Signals of commands that stopped because stdout's reader went away. */
const closedOutputSignals = new WeakSet<AbortSignal>();
const outputClosedListeners = new Set<() => void>();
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
      listener();
    }
  });
  process.stderr.on("error", ignoreOutputError);
}

function ignoreOutputError(): void {
  // Warnings and trailers that cannot be written are dropped.
}
