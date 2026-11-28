import { EventEmitter } from "node:events";

import { readResultSession } from "@saptools/core";
import { describe, expect, it, vi } from "vitest";

import { emitRows, exitQuietlyOnBrokenPipe, parseFormat, parseNonNegativeIntOption, parsePositiveIntOption, printNotice } from "../../src/cli/output.js";

describe("parseFormat", () => {
  it("accepts each of the four valid formats", () => {
    for (const format of ["table", "json", "json-compact", "csv"]) {
      expect(parseFormat(format)).toBe(format);
    }
  });
  it("rejects an unknown format", () => {
    expect(() => parseFormat("yaml")).toThrow(/Invalid --format/);
  });
  it("defaults to table when undefined", () => {
    expect(parseFormat(undefined)).toBe("table");
  });
});

describe("parseNonNegativeIntOption", () => {
  it("accepts zero", () => {
    expect(parseNonNegativeIntOption("0")).toBe(0);
  });
  it("rejects a negative value", () => {
    expect(() => parseNonNegativeIntOption("-1")).toThrow(/non-negative/);
  });
});

describe("parsePositiveIntOption", () => {
  it("rejects zero", () => {
    expect(() => parsePositiveIntOption("0")).toThrow(/positive/);
  });
});

describe("printNotice", () => {
  it("shows control characters from server or log text as escapes, keeping line breaks", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      printNotice(`id ${String.fromCharCode(0x1b)}]0;owned${String.fromCharCode(0x07)} not found\r\nsecond line`);
      const written = write.mock.calls.map((call) => String(call[0])).join("");
      expect(written).toBe("cf-log-search: id \\u001b]0;owned\\u0007 not found\\r\nsecond line\n");
    } finally {
      write.mockRestore();
    }
  });
});

describe("exitQuietlyOnBrokenPipe", () => {
  // `cf-log-search search ... | head` closes the pipe early; that is the reader's choice, not a crash.
  it("exits 0 on EPIPE and rethrows any other stream error", () => {
    const stream = new EventEmitter();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    try {
      exitQuietlyOnBrokenPipe(stream);
      stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      expect(exit).toHaveBeenCalledWith(0);
      expect(() => stream.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" }))).toThrow(/EIO/);
    } finally {
      exit.mockRestore();
    }
  });

  it("keeps a failing exit code set before the pipe closed", () => {
    // trace sets 1 when its span query fails; `| head` must not turn that into a success.
    const stream = new EventEmitter();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const before = process.exitCode;
    process.exitCode = 1;
    try {
      exitQuietlyOnBrokenPipe(stream);
      stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      process.exitCode = before;
      exit.mockRestore();
    }
  });
});

describe("emitRows --save", () => {
  it("saves a missing value as null, as JSON output writes it, so a saved result shows the same keys", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const printed = await emitRows({ command: "search", format: "json", save: true, rows: [{ A: undefined, B: 1 }] })
      .then(() => write.mock.calls.map((call) => String(call[0])).join(""))
      .finally(() => {
        write.mockRestore();
      });
    const ref = /ref=(\S+)/.exec(printed)?.[1] ?? "";
    const root = process.env["CF_LOG_SEARCH_SAPTOOLS_ROOT"];
    const saved = await readResultSession(ref, { cliName: "cf-log-search", ...(root === undefined ? {} : { saptoolsRoot: root }) });

    expect(saved.rows).toEqual([{ A: null, B: 1 }]);
  });
});
