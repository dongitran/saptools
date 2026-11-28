import { describe, expect, it, vi } from "vitest";

import { exitOnUncaughtError } from "../../src/cli-last-resort.js";

type Listener = (error: unknown) => void;

function install(): { readonly raise: Listener; readonly written: string[]; readonly exit: ReturnType<typeof vi.fn> } {
  let listener: Listener | undefined;
  const written: string[] = [];
  const exit = vi.fn();
  exitOnUncaughtError({
    on: (_event, handler) => {
      listener = handler;
    },
    write: (text) => {
      written.push(text);
    },
    exit,
  });
  return {
    raise: (error) => {
      listener?.(error);
    },
    written,
    exit,
  };
}

describe("exitOnUncaughtError", () => {
  it("reports a failure inside the HANA driver as a likely lost connection and exits 1", () => {
    const handler = install();
    const error = new TypeError("Cannot read properties of undefined (reading 'closeResultSet')");
    error.stack =
      "TypeError: Cannot read properties of undefined (reading 'closeResultSet')\n" +
      "    at ResultSet.sendClose (/usr/lib/node_modules/@saptools/cf-hana/node_modules/hdb/lib/protocol/ResultSet.js:299:20)";

    handler.raise(error);

    expect(handler.written).toEqual([
      "cf-hana: the HANA driver failed, most likely because the connection was lost: " +
        "Cannot read properties of undefined (reading 'closeResultSet')\n",
    ]);
    expect(handler.exit).toHaveBeenCalledWith(1);
  });

  it("reports any other uncaught error in one line instead of a stack trace", () => {
    const handler = install();

    handler.raise(new Error("something broke"));

    expect(handler.written).toEqual(["cf-hana: unexpected error: something broke\n"]);
    expect(handler.exit).toHaveBeenCalledWith(1);
  });
});
