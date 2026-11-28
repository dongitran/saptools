import { CfDebuggerError } from "./types.js";

export const CLEANUP_FAILURE_EXIT_CODE = 70;

export class CleanupFailureError extends AggregateError {
  public constructor(errors: readonly unknown[], cause: unknown) {
    super(
      errors,
      "Debugger startup failed and resource cleanup was incomplete",
      { cause },
    );
    this.name = "CleanupFailureError";
  }
}

// 128 + signal for the signals the CLI turns into an orderly stop: SIGHUP, SIGINT and SIGTERM.
const SIGNAL_EXIT_CODES: ReadonlySet<unknown> = new Set([129, 130, 143]);

function requestedCliExitCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const value: unknown = Reflect.get(error, "cliExitCode");
  return typeof value === "number" && SIGNAL_EXIT_CODES.has(value) ? value : undefined;
}

function describeOne(error: unknown): string {
  if (error instanceof CfDebuggerError) {
    return `Error [${error.code}]: ${error.message}`;
  }
  return `Error: ${error instanceof Error ? error.message : String(error)}`;
}

function transportDetail(error: unknown): string {
  if (!(error instanceof CfDebuggerError) || error.stderr === undefined) {
    return "";
  }
  const stderr = error.stderr.trim();
  return stderr.length === 0 ? "" : `[cf-debugger transport]\n${stderr}\n`;
}

function cleanupSteps(error: unknown): readonly unknown[] {
  return error instanceof AggregateError
    ? error.errors.flatMap((nested: unknown) => cleanupSteps(nested))
    : [error];
}

/** The text the CLI prints when stopping a ready session failed, with each step that did not finish. */
export function describeStopFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const label = error instanceof CfDebuggerError ? `Error [${error.code}] during stop` : "Error during stop";
  const steps = cleanupSteps(error).filter((step) => step !== error)
    .map((step) => `  ${describeOne(step)}\n`)
    .join("");
  return `${label}: ${message}\n${steps}`;
}

/** The text the CLI prints for a failure, including every incomplete cleanup step. */
export function describeCliError(error: unknown): string {
  if (!(error instanceof CleanupFailureError)) {
    return `${describeOne(error)}\n${transportDetail(error)}`;
  }
  // cleanupFailedStartup records the startup error first and the cleanup failures after it.
  const errors: readonly unknown[] = error.errors;
  const [original, ...cleanup] = errors;
  const steps = cleanup.flatMap((step: unknown) => cleanupSteps(step))
    .map((step) => `  ${describeOne(step)}\n`)
    .join("");
  return `${describeOne(original)}\n${transportDetail(original)}` +
    `Error: ${error.message}:\n${steps}`;
}

export function hasTunnelTerminationFailure(error: unknown): boolean {
  if (error instanceof CfDebuggerError) {
    return error.code === "TUNNEL_TERMINATION_FAILED";
  }
  return error instanceof AggregateError &&
    error.errors.some((nested: unknown) => hasTunnelTerminationFailure(nested));
}

function hasCleanupFailure(error: unknown): boolean {
  return error instanceof CleanupFailureError ||
    hasTunnelTerminationFailure(error);
}

export function cliErrorExitCode(error: unknown): number {
  // An incomplete cleanup outranks the signal that started the stop: a credential home may remain.
  if (hasCleanupFailure(error)) {
    return CLEANUP_FAILURE_EXIT_CODE;
  }
  const requested = requestedCliExitCode(error);
  if (requested !== undefined) {
    return requested;
  }
  return error instanceof CfDebuggerError && error.code === "ABORTED" ? 130 : 1;
}

/**
 * The exit status of `stop --all`: 70 when a tunnel could not be terminated or a stopped session
 * kept its credential-bearing CF home, 1 for any other failed entry.
 */
export function stopAllExitCode(
  errors: readonly Error[],
  homeRetained = false,
): number | undefined {
  if (homeRetained || errors.some((error) => hasTunnelTerminationFailure(error))) {
    return CLEANUP_FAILURE_EXIT_CODE;
  }
  return errors.length === 0 ? undefined : 1;
}
