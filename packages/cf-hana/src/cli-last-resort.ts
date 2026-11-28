import { CLI_NAME } from "./config.js";
import { errorMessage } from "./errors.js";

export interface LastResortHooks {
  readonly on: (event: "uncaughtException", listener: (error: unknown) => void) => void;
  readonly write: (text: string) => void;
  readonly exit: (code: number) => void;
}

const DRIVER_FRAME = /[\\/]hdb[\\/]lib[\\/]/;

function describeUncaught(error: unknown): string {
  const message = errorMessage(error);
  const stack = error instanceof Error ? (error.stack ?? "") : "";
  return DRIVER_FRAME.test(stack)
    ? `the HANA driver failed, most likely because the connection was lost: ${message}`
    : `unexpected error: ${message}`;
}

const processHooks: LastResortHooks = {
  on: (event, listener) => {
    process.on(event, listener);
  },
  write: (text) => {
    process.stderr.write(text);
  },
  exit: (code) => {
    process.exit(code);
  },
};

/**
 * hdb can throw from its own socket callbacks when a connection drops in the
 * middle of a fetch, outside any promise cf-hana awaits. Report such an
 * error, or any other one nothing caught, in one line and exit 1 instead of
 * printing Node's stack trace.
 */
export function exitOnUncaughtError(hooks: LastResortHooks = processHooks): void {
  hooks.on("uncaughtException", (error) => {
    hooks.write(`${CLI_NAME}: ${describeUncaught(error)}\n`);
    hooks.exit(1);
  });
}
