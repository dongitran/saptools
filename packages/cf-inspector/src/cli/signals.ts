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
 * or SIGTERM. The handlers stay attached until `fn` settles: a second signal
 * while the command cleans up is ignored instead of ending the process before
 * the tunnel and the target lock are released. They are detached afterwards,
 * so the next signal gets the default Node behaviour again.
 */
export async function withTerminationSignal<T>(
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abort = new AbortController();
  const onSignal = (): void => {
    abort.abort();
  };
  for (const name of STOP_SIGNALS) {
    process.on(name, onSignal);
  }
  try {
    return await fn(abort.signal);
  } finally {
    for (const name of STOP_SIGNALS) {
      process.off(name, onSignal);
    }
  }
}
