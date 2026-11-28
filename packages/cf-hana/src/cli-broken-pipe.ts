import type { Writable } from "node:stream";

/** A write to a reader that went away, and any later write to the stream it destroyed. */
const BROKEN_PIPE_CODES: ReadonlySet<string> = new Set(["EPIPE", "ERR_STREAM_DESTROYED"]);

function isBrokenPipe(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    BROKEN_PIPE_CODES.has(error.code)
  );
}

/**
 * Keep running when the reader of stdout or stderr goes away, as in
 * `cf-hana query ... | head`. The output is lost, but the command still does
 * what it was asked to and exits with its real code: exiting at the first
 * failed write reported success for a write that had not run yet. Without
 * this listener the EPIPE crashed the CLI with a stack trace. Any other
 * stream error is rethrown unchanged.
 */
export function ignoreBrokenPipe(streams: readonly Writable[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) {
    stream.on("error", (error: unknown) => {
      if (!isBrokenPipe(error)) {
        throw error;
      }
    });
  }
}
