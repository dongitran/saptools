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
  const onHangUp = (): void => {
    ignoreClosedTerminal();
    abort.abort();
  };
  const listeners = STOP_SIGNALS.map((name) => [name, name === "SIGHUP" ? onHangUp : onSignal] as const);
  for (const [name, listener] of listeners) {
    process.on(name, listener);
  }
  try {
    return await fn(abort.signal);
  } finally {
    for (const [name, listener] of listeners) {
      process.off(name, listener);
    }
  }
}

let closedTerminalIgnored = false;

/**
 * After SIGHUP the terminal is gone and writes to it fail. Without a listener
 * the failure would end the process before it closes its tunnel, so output
 * errors are ignored from then on; the process exits once it has cleaned up.
 */
function ignoreClosedTerminal(): void {
  if (closedTerminalIgnored) {
    return;
  }
  closedTerminalIgnored = true;
  const ignore = (): void => undefined;
  process.stdout.on("error", ignore);
  process.stderr.on("error", ignore);
}
