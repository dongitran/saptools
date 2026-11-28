import type { Writable } from "node:stream";

function isBrokenPipe(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EPIPE";
}

function exitProcess(code: number): void {
  process.exit(code);
}

/**
 * Exit quietly when the reader of stdout or stderr goes away, as in
 * `cf-hana query ... | head`, instead of crashing on an unhandled EPIPE error
 * with a stack trace that looks like a failed query. Any other stream error is
 * rethrown unchanged.
 */
export function exitQuietlyOnBrokenPipe(
  streams: readonly Writable[] = [process.stdout, process.stderr],
  exit: (code: number) => void = exitProcess,
): void {
  for (const stream of streams) {
    stream.on("error", (error: unknown) => {
      if (!isBrokenPipe(error)) {
        throw error;
      }
      exit(0);
    });
  }
}
