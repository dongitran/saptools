import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerResultCommands } from "../../src/cli-results.js";
import * as resultStore from "../../src/result-store.js";
import type { ResultSession } from "../../src/result-store.js";
import type { HanaClientInfo } from "../../src/types.js";

// Exactly the four bindings `cli-results.ts` imports from the store. A factory
// that misses one resolves it to `undefined` and fails at call time rather than
// at type-check time, so this list must be kept in step with that import.
vi.mock("../../src/result-store.js", () => ({
  clearResultSessions: vi.fn(),
  listResultSessions: vi.fn(),
  pruneResultSessions: vi.fn(),
  readResultSession: vi.fn(),
}));

const info: HanaClientInfo = {
  selector: "placeholder/example-org/space/app",
  appName: "app",
  host: "db.example.internal",
  schema: "APP_SCHEMA",
  role: "runtime",
  driver: "fake",
  credentialSource: "live",
};

function session(overrides: Partial<ResultSession> = {}): ResultSession {
  return {
    ref: "q0000000a",
    createdAt: "2026-09-01T00:00:00.000Z",
    expiresAt: "2026-09-08T00:00:00.000Z",
    ttlMinutes: 10_080,
    cellLimit: 128,
    info,
    result: {
      rows: [
        {
          ID: 1,
          NAME: "alpha",
          DOC: '{"items":[{"name":"first"}]}',
          BLOB: Buffer.from([1, 2, 3]),
          NOTES: Buffer.from("lob text", "utf8"),
          WHEN: new Date("2026-06-25T00:00:00.000Z"),
          ACTIVE: true,
          EMPTY: null,
        },
        {
          ID: 2,
          NAME: "beta",
          DOC: '{"items":[]}',
          BLOB: null,
          NOTES: null,
          WHEN: new Date("2026-06-26T00:00:00.000Z"),
          ACTIVE: false,
          EMPTY: null,
        },
      ],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "NAME", typeName: "NVARCHAR" },
        { name: "DOC", typeName: "NCLOB" },
        { name: "BLOB", typeName: "BLOB" },
        { name: "NOTES", typeName: "NCLOB" },
        { name: "WHEN", typeName: "TIMESTAMP" },
        { name: "ACTIVE", typeName: "BOOLEAN" },
        { name: "EMPTY", typeName: "NVARCHAR" },
      ],
      rowCount: 2,
      statement: "select",
      truncated: false,
      elapsedMs: 3,
    },
    directory: "/tmp/placeholder/q0000000a",
    path: "/tmp/placeholder/q0000000a/manifest.json",
    ...overrides,
  };
}

function buildTestProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerResultCommands(program);
  for (const command of program.commands) {
    command.exitOverride();
    for (const nested of command.commands) {
      nested.exitOverride();
    }
  }
  return program;
}

function captureStdout(): { text: () => string } {
  let buffer = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    buffer += String(chunk);
    return true;
  });
  return { text: () => buffer };
}

function captureStderr(): { text: () => string } {
  let buffer = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    buffer += String(chunk);
    return true;
  });
  return { text: () => buffer };
}

async function run(...args: readonly string[]): Promise<void> {
  await buildTestProgram().parseAsync(["node", "cf-hana", ...args]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("result prune", () => {
  it("prints removed=N and nothing else when the store was clean", async () => {
    vi.mocked(resultStore.pruneResultSessions).mockResolvedValue({ removed: 3, failed: 0, retainedRefs: [] });
    const output = captureStdout();
    const notices = captureStderr();

    await run("result", "prune");

    expect(output.text()).toBe("removed=3\n");
    expect(notices.text()).toBe("");
  });

  it("exits non-zero when a sweep could not delete something, so a script can tell", async () => {
    const original = process.exitCode;
    try {
      vi.mocked(resultStore.pruneResultSessions).mockResolvedValue({ removed: 0, failed: 2, retainedRefs: [] });
      captureStdout();
      captureStderr();

      await run("result", "prune");

      expect(process.exitCode).toBe(1);
    } finally {
      // Restore explicitly: an exit code set inside a test outlives it, and
      // would otherwise mark the whole suite failed on a runner that honours it.
      process.exitCode = original;
    }
  });

  it("leaves the exit code alone on a clean sweep", async () => {
    const original = process.exitCode;
    vi.mocked(resultStore.pruneResultSessions).mockResolvedValue({ removed: 1, failed: 0, retainedRefs: [] });
    captureStdout();

    await run("result", "prune");

    expect(process.exitCode).toBe(original);
  });

  it("keeps removed=N the only stdout line, reporting retained and failed on stderr", async () => {
    vi.mocked(resultStore.pruneResultSessions).mockResolvedValue({ removed: 1, failed: 3, retainedRefs: ["ref0", "ref1"] });
    const output = captureStdout();
    const notices = captureStderr();

    await run("result", "prune");

    expect(output.text()).toBe("removed=1\n");
    expect(notices.text()).toContain("2 saved result(s) were left in place");
    // The refs must be named, not just counted.
    expect(notices.text()).toContain("ref0, ref1");
    expect(notices.text()).toContain("3 expired saved result(s) could not be deleted");
    // The notices must carry the CLI-name prefix every other cf-hana notice uses.
    expect(notices.text()).toContain("cf-hana: ");
  });

  it("does not claim anything was left in place when only a delete failed", async () => {
    vi.mocked(resultStore.pruneResultSessions).mockResolvedValue({ removed: 0, failed: 1, retainedRefs: [] });
    captureStdout();
    const notices = captureStderr();

    await run("result", "prune");

    expect(notices.text()).not.toContain("left in place");
    expect(notices.text()).toContain("1 expired saved result(s) could not be deleted");
  });
});

describe("result clear", () => {
  it("prints the number of removed sessions", async () => {
    vi.mocked(resultStore.clearResultSessions).mockResolvedValue({ removed: 7, failures: [] });
    const output = captureStdout();
    const notices = captureStderr();

    await run("result", "clear");

    expect(output.text()).toBe("removed=7\n");
    expect(notices.text()).toBe("");
  });

  it("names each result it could not remove and why on stderr, and exits non-zero", async () => {
    const original = process.exitCode;
    try {
      vi.mocked(resultStore.clearResultSessions).mockResolvedValue({
        removed: 1,
        failures: [
          { ref: "q0000000b", path: "/store/q0000000b", message: "EACCES: permission denied" },
          { ref: "q0000000c", path: "/store/q0000000c", message: "EBUSY: resource busy or locked" },
        ],
      });
      const output = captureStdout();
      const notices = captureStderr();

      await run("result", "clear");

      expect(output.text()).toBe("removed=1\n");
      expect(notices.text()).toBe(
        "cf-hana: 2 saved result(s) could not be removed: /store/q0000000b (EACCES: permission denied), " +
          "/store/q0000000c (EBUSY: resource busy or locked)\n",
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = original;
    }
  });

  it("names at most ten of them", async () => {
    const original = process.exitCode;
    try {
      const failures = Array.from({ length: 12 }, (_, index) => ({
        ref: `q${String(index).padStart(8, "0")}`,
        path: `/store/q${String(index).padStart(8, "0")}`,
        message: "EACCES: permission denied",
      }));
      vi.mocked(resultStore.clearResultSessions).mockResolvedValue({ removed: 0, failures });
      captureStdout();
      const notices = captureStderr();

      await run("result", "clear");

      expect(notices.text()).toContain("/store/q00000009 (EACCES: permission denied), and 2 more\n");
    } finally {
      process.exitCode = original;
    }
  });
});

describe("result list", () => {
  it("prints one CSV row per active session, with when it was saved last", async () => {
    vi.mocked(resultStore.listResultSessions).mockResolvedValue([
      { ref: "q0000000a", createdAt: "2026-09-01T00:00:00.000Z", expiresAt: "2026-09-08T00:00:00.000Z", rowCount: 2, columnCount: 8, truncated: false },
    ]);
    const output = captureStdout();

    await run("result", "list");

    expect(output.text()).toBe(
      "REF,ROWS,COLUMNS,ROW_TRUNCATED,EXPIRES_AT,CREATED_AT\r\n" +
        "q0000000a,2,8,false,2026-09-08T00:00:00.000Z,2026-09-01T00:00:00.000Z\n",
    );
  });

  it("keeps the store's newest-first order", async () => {
    vi.mocked(resultStore.listResultSessions).mockResolvedValue([
      { ref: "q0000000f", createdAt: "2026-09-02T00:00:00.000Z", expiresAt: "2026-09-09T00:00:00.000Z", rowCount: 1, columnCount: 1, truncated: true },
      { ref: "q0000000a", createdAt: "2026-09-01T00:00:00.000Z", expiresAt: "2026-09-08T00:00:00.000Z", rowCount: 2, columnCount: 8, truncated: false },
    ]);
    const output = captureStdout();

    await run("result", "list");

    expect(output.text().split("\r\n").map((line) => line.split(",")[0])).toEqual(["REF", "q0000000f", "q0000000a"]);
  });

  it("prints only the header when nothing is saved", async () => {
    vi.mocked(resultStore.listResultSessions).mockResolvedValue([]);
    const output = captureStdout();

    await run("result", "list");

    expect(output.text().trim().split("\n")).toHaveLength(1);
  });
});

describe("result show", () => {
  beforeEach(() => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
  });

  it("accepts the ref line --save prints, ref= prefix included", async () => {
    captureStdout();

    await run("result", "show", "ref=q0000000a");
    await run("result", "search", "ref=q0000000a", "alpha");

    expect(vi.mocked(resultStore.readResultSession).mock.calls.map(([ref]) => ref)).toEqual([
      "q0000000a",
      "q0000000a",
    ]);
  });

  it("prints a summary when no row is selected", async () => {
    const output = captureStdout();

    await run("result", "show", "q0000000a");

    expect(output.text()).toContain("REF,ROWS,COLUMNS,ROW_TRUNCATED,TRUNCATED_CELLS,EXPIRES_AT");
    expect(output.text()).toContain("q0000000a,2,8,false");
  });

  it("prints the selected row", async () => {
    const output = captureStdout();

    await run("result", "show", "q0000000a", "--row", "2");

    expect(output.text()).toContain("beta");
    expect(output.text()).not.toContain("alpha");
  });

  it("prints one cell window when a column is selected", async () => {
    const output = captureStdout();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "NAME");

    expect(output.text()).toContain("ROW,COLUMN,TYPE,ORIGINAL_LENGTH,OFFSET,VALUE");
    expect(output.text()).toContain("alpha");
  });

  it("walks a JSON pointer inside a text cell", async () => {
    const output = captureStdout();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "DOC", "--path", "/items/0/name");

    expect(output.text()).toContain("PATH,TYPE,VALUE");
    expect(output.text()).toContain("first");
  });

  it("walks a JSON pointer inside an NCLOB cell, which the driver returns as bytes", async () => {
    const base = session();
    vi.mocked(resultStore.readResultSession).mockResolvedValue({
      ...base,
      result: {
        ...base.result,
        rows: [{ ...base.result.rows[0], DOC: Buffer.from('{"event":"order/created","items":[]}', "utf8") }],
        rowCount: 1,
      },
    });
    const output = captureStdout();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "DOC", "--path", "/event");

    expect(output.text()).toBe("PATH,TYPE,VALUE\r\n/event,string,order/created\n");
  });

  it.each(["--column", "--path", "--offset"])("rejects %s without --row", async (flag) => {
    const value = flag === "--column" ? "NAME" : flag === "--path" ? "/items" : "0";

    await expect(run("result", "show", "q0000000a", flag, value)).rejects.toThrow(
      /--column, --path, and --offset require --row/,
    );
  });

  it.each(["--path", "--offset"])("rejects %s without --column", async (flag) => {
    const value = flag === "--path" ? "/items" : "0";

    await expect(run("result", "show", "q0000000a", "--row", "1", flag, value)).rejects.toThrow(
      /--path and --offset require --column/,
    );
  });

  it("rejects a row number outside the saved result", async () => {
    // Pin the message: with the range guard gone, `selectResultRow` returns
    // undefined and downstream formatting throws a TypeError, which a bare
    // `toThrow()` would happily accept.
    await expect(run("result", "show", "q0000000a", "--row", "99")).rejects.toThrow(
      /Saved result row 99 not found/,
    );
  });
});

describe("result show and search --length", () => {
  beforeEach(() => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
  });

  it("limits only the cell value of a window, not its type, length, or offset", async () => {
    const output = captureStdout();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "NOTES", "--length", "2");

    expect(output.text()).toBe("ROW,COLUMN,TYPE,ORIGINAL_LENGTH,OFFSET,VALUE\r\n1,NOTES,text,8,0,lo\n");
  });

  it("says on stderr how much of a cut value was shown and how to get the rest", async () => {
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "NOTES", "--length", "3");

    // The command follows a colon, unquoted: a column name that needs quoting
    // would otherwise nest its quotes inside the ones around the command.
    expect(errors.text()).toBe(
      "cf-hana: showing 3 of 8 characters from offset 0; page with --offset and --length, " +
        "or write the exact value with: cf-hana result export q0000000a --row 1 --column NOTES --output <file>\n",
    );
  });

  it("quotes a column name in the suggested command exactly once", async () => {
    const base = session();
    vi.mocked(resultStore.readResultSession).mockResolvedValue({
      ...base,
      result: { ...base.result, rows: [{ "MY COL": "abcdef" }], columns: [{ name: "MY COL", typeName: "NVARCHAR" }] },
    });
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "MY COL", "--length", "2");

    expect(errors.text()).toContain(
      "write the exact value with: cf-hana result export q0000000a --row 1 --column 'MY COL' --output <file>\n",
    );
  });

  it("prints no note when the whole value fits", async () => {
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "NOTES");
    await run("result", "show", "q0000000a", "--row", "1", "--column", "BLOB", "--offset", "1", "--length", "2");

    expect(errors.text()).toBe("");
  });

  it("counts a binary window in bytes", async () => {
    const output = captureStdout();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "BLOB", "--offset", "1", "--length", "2");

    expect(output.text()).toBe("ROW,COLUMN,TYPE,ORIGINAL_LENGTH,OFFSET,VALUE\r\n1,BLOB,binary,3,1,0x0203\n");
  });

  it("keeps the full JSON path and type when --length shortens a value", async () => {
    const output = captureStdout();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "DOC", "--path", "/items/0/name", "--length", "3");

    expect(output.text()).toBe("PATH,TYPE,VALUE\r\n/items/0/name,string,fir\n");
  });

  it("keeps the summary fields whole", async () => {
    const output = captureStdout();

    await run("result", "show", "q0000000a", "--length", "3");

    expect(output.text()).toContain("q0000000a,2,8,false,");
    expect(output.text()).toContain("2026-09-08T00:00:00.000Z");
  });

  it("keeps the full match path in search output and shortens only the preview", async () => {
    const output = captureStdout();

    await run("result", "search", "q0000000a", "first", "--length", "3");

    expect(output.text()).toContain("/items/0/name");
  });
});

describe("result search", () => {
  it("prints the matches as CSV", async () => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
    const output = captureStdout();

    await run("result", "search", "q0000000a", "alpha");

    expect(output.text()).toContain("ROW,COLUMN,OFFSET,PATH,PREVIEW");
    expect(output.text()).toContain("alpha");
  });

  it("prints only the header when nothing matches", async () => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
    const output = captureStdout();

    await run("result", "search", "q0000000a", "no-such-text-anywhere");

    expect(output.text().trim().split("\n")).toHaveLength(1);
  });

  it("says so on stderr when --limit hid further matches", async () => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
    const output = captureStdout();
    const errors = captureStderr();

    await run("result", "search", "q0000000a", "a", "--limit", "1");

    expect(output.text().trim().split("\n")).toHaveLength(2);
    expect(errors.text()).toBe("cf-hana: showing the first 1 match(es); raise --limit to see more\n");
  });

  it("accepts the largest --limit without its one-match look-ahead overflowing", async () => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
    captureStdout();
    const errors = captureStderr();

    await run("result", "search", "q0000000a", "alpha", "--limit", String(Number.MAX_SAFE_INTEGER));

    expect(errors.text()).toBe("");
  });

  it("prints no limit note when every match fits", async () => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
    captureStdout();
    const errors = captureStderr();

    await run("result", "search", "q0000000a", "alpha", "--limit", "5");

    expect(errors.text()).toBe("");
  });
});

describe("result export", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "cf-hana-cli-results-"));
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    // A whitespace-only `--output` resolves relative to the working directory,
    // so a regressed guard writes into the package itself. Checked here rather
    // than inside the test, because the test's own `rejects.toThrow` fails
    // first when the guard regresses and an assertion after it would never run.
    const strayPath = "   ";
    const stray = await stat(strayPath).then(() => true, () => false);
    if (stray) {
      await rm(strayPath, { force: true });
    }
    expect(stray).toBe(false);
  });

  it("writes the exact cell value 0600 and prints the path", async () => {
    const output = join(directory, "cell.txt");
    const stdout = captureStdout();

    await run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NAME");

    expect(stdout.text()).toBe(`wrote=${output}\n`);
    await expect(readFile(output, "utf8")).resolves.toBe("alpha");
    expect((await stat(output)).mode & 0o777).toBe(0o600);
  });

  it("writes a text-LOB cell as UTF-8 text rather than raw bytes", async () => {
    const output = join(directory, "cell.txt");
    captureStdout();

    await run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NOTES");

    await expect(readFile(output, "utf8")).resolves.toBe("lob text");
  });

  it("writes a boolean false as a word", async () => {
    const output = join(directory, "cell-false");
    captureStdout();

    await run("result", "export", "q0000000a", "--output", output, "--row", "2", "--column", "ACTIVE");

    await expect(readFile(output, "utf8")).resolves.toBe("false");
  });

  it("writes a binary cell without transcoding it", async () => {
    const output = join(directory, "cell.bin");
    captureStdout();

    await run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "BLOB");

    await expect(readFile(output)).resolves.toEqual(Buffer.from([1, 2, 3]));
  });

  it.each([
    ["a timestamp as ISO-8601", "WHEN", "2026-06-25T00:00:00.000Z"],
    ["a boolean as a word", "ACTIVE", "true"],
    ["a null as an empty file", "EMPTY", ""],
  ])("writes %s", async (_description, column, expected) => {
    const output = join(directory, `cell-${column}`);
    captureStdout();

    await run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", column);

    await expect(readFile(output, "utf8")).resolves.toBe(expected);
  });

  it("requires --row and --column", async () => {
    await expect(
      run("result", "export", "q0000000a", "--output", join(directory, "x"), "--row", "1"),
    ).rejects.toThrow(/result export requires --row and --column/);
  });

  it("rejects a blank --output, which commander's requiredOption still accepts", async () => {
    await expect(
      run("result", "export", "q0000000a", "--output", "   ", "--row", "1", "--column", "NAME"),
    ).rejects.toThrow(/result export requires --output/);
  });
});

/** One row of the cell types `result show --row` cuts: binary, NULL, BOOLEAN, DECIMAL, INTEGER, DATE, and long text. */
function cutSession(): ResultSession {
  const base = session();
  return {
    ...base,
    result: {
      ...base.result,
      rows: [
        {
          BIN: Buffer.from([0]),
          BLOB: Buffer.from([0xed, 1]),
          EMPTY: null,
          FLAG: true,
          DEC: "123.4500",
          N: 42,
          D: "2026-01-02",
          MSG: "m".repeat(741),
          NOTE: "one\ntwo",
        },
      ],
      columns: [
        { name: "BIN", typeName: "BINARY" },
        { name: "BLOB", typeName: "BLOB" },
        { name: "EMPTY", typeName: "NVARCHAR" },
        { name: "FLAG", typeName: "BOOLEAN" },
        { name: "DEC", typeName: "DECIMAL" },
        { name: "N", typeName: "INTEGER" },
        { name: "D", typeName: "DATE" },
        { name: "MSG", typeName: "NVARCHAR" },
        { name: "NOTE", typeName: "NVARCHAR" },
      ],
      rowCount: 1,
    },
  };
}

describe("every view that does not show a value exactly says so on stderr", () => {
  beforeEach(() => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(cutSession());
  });

  it("names a row's cut and flattened cells and keeps stdout as it was", async () => {
    const output = captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1");

    expect(output.text()).toBe(
      `BIN,BLOB,EMPTY,FLAG,DEC,N,D,MSG,NOTE\r\n0x00,0xed01,,true,123.4500,42,2026-01-02,${"m".repeat(128)},one two\n`,
    );
    expect(errors.text()).toBe(
      "cf-hana: compacted 2 cell(s) of row 1: MSG (128 of 741 characters), NOTE (line breaks and tabs shown as spaces); " +
        "add --column <col> to read one with --offset and --length, or write one exactly with: " +
        "cf-hana result export q0000000a --row 1 --column <col> --output <file>\n",
    );
  });

  it("names every cell --length cuts, binary ones in bytes", async () => {
    const output = captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--length", "5");

    expect(output.text()).toBe("BIN,BLOB,EMPTY,FLAG,DEC,N,D,MSG,NOTE\r\n0x00,0xed,,true,123.4,42,2026-,mmmmm,one t\n");
    expect(errors.text()).toBe(
      "cf-hana: compacted 5 cell(s) of row 1: BLOB (1 of 2 bytes), DEC (5 of 8 characters), D (5 of 10 characters), " +
        "MSG (5 of 741 characters), NOTE (5 of 7 characters; line breaks and tabs shown as spaces); " +
        "add --column <col> to read one with --offset and --length, or write one exactly with: " +
        "cf-hana result export q0000000a --row 1 --column <col> --output <file>\n",
    );
  });

  it("gives the exact command for a single flattened cell, which only an export shows exactly", async () => {
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--length", "741");

    expect(errors.text()).toBe(
      "cf-hana: compacted 1 cell(s) of row 1: NOTE (line breaks and tabs shown as spaces); " +
        "write it exactly with: cf-hana result export q0000000a --row 1 --column NOTE --output <file>\n",
    );
  });

  it("gives the exact column for a single cut cell, quoted once when it needs quoting", async () => {
    const base = session();
    vi.mocked(resultStore.readResultSession).mockResolvedValue({
      ...base,
      result: { ...base.result, rows: [{ ID: 1, "LONG TEXT": "t".repeat(200) }], columns: [{ name: "ID", typeName: "INTEGER" }, { name: "LONG TEXT", typeName: "NCLOB" }] },
    });
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1");

    expect(errors.text()).toBe(
      "cf-hana: compacted 1 cell(s) of row 1: 'LONG TEXT' (128 of 200 characters); " +
        "add --column 'LONG TEXT' to read it with --offset and --length, or write it exactly with: " +
        "cf-hana result export q0000000a --row 1 --column 'LONG TEXT' --output <file>\n",
    );
  });

  it("lists at most ten cells", async () => {
    const base = session();
    const names = Array.from({ length: 12 }, (_, index) => `C${String(index + 1)}`);
    vi.mocked(resultStore.readResultSession).mockResolvedValue({
      ...base,
      result: {
        ...base.result,
        rows: [Object.fromEntries(names.map((name) => [name, "xx"]))],
        columns: names.map((name) => ({ name, typeName: "NVARCHAR" })),
      },
    });
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--length", "1");

    expect(errors.text()).toContain(
      "compacted 12 cell(s) of row 1: C1 (1 of 2 characters), C2 (1 of 2 characters), C3 (1 of 2 characters), " +
        "C4 (1 of 2 characters), C5 (1 of 2 characters), C6 (1 of 2 characters), C7 (1 of 2 characters), " +
        "C8 (1 of 2 characters), C9 (1 of 2 characters), C10 (1 of 2 characters), and 2 more; ",
    );
  });

  it("prints no note for a row whose cells all fit", async () => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1");

    expect(errors.text()).toBe("");
  });

  it("names the JSON values a path view cut", async () => {
    const base = session();
    vi.mocked(resultStore.readResultSession).mockResolvedValue({
      ...base,
      result: {
        ...base.result,
        rows: [{ J: JSON.stringify({ long: "l".repeat(300), "two words": "a\tb", n: 1 }) }],
        columns: [{ name: "J", typeName: "NCLOB" }],
      },
    });
    const output = captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "J", "--path", "/long");
    await run("result", "show", "q0000000a", "--row", "1", "--column", "J", "--path", "");

    expect(output.text()).toContain(`/long,string,${"l".repeat(128)}\n`);
    expect(errors.text()).toBe(
      "cf-hana: compacted 1 JSON value(s): /long (128 of 300 characters); raise --length (at most 10000) to see more, " +
        "or write the whole cell exactly with: cf-hana result export q0000000a --row 1 --column J --output <file>\n" +
        "cf-hana: compacted 2 JSON value(s): /long (128 of 300 characters), '/two words' (line breaks and tabs shown as spaces); " +
        "raise --length (at most 10000) to see more, " +
        "or write the whole cell exactly with: cf-hana result export q0000000a --row 1 --column J --output <file>\n",
    );
  });

  it("only suggests the export when no value of the path view was cut", async () => {
    const base = session();
    vi.mocked(resultStore.readResultSession).mockResolvedValue({
      ...base,
      result: { ...base.result, rows: [{ J: '{"a":"x\\ny"}' }], columns: [{ name: "J", typeName: "NCLOB" }] },
    });
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "J", "--path", "/a");

    expect(errors.text()).toBe(
      "cf-hana: compacted 1 JSON value(s): /a (line breaks and tabs shown as spaces); " +
        "write the whole cell exactly with: cf-hana result export q0000000a --row 1 --column J --output <file>\n",
    );
  });

  it("says when a cell window shows line breaks or tabs as spaces", async () => {
    const output = captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "NOTE");
    await run("result", "show", "q0000000a", "--row", "1", "--column", "NOTE", "--length", "5");

    expect(output.text()).toContain("1,NOTE,text,7,0,one two\n");
    expect(errors.text()).toBe(
      "cf-hana: VALUE shows line breaks and tabs as spaces; write the exact value with: " +
        "cf-hana result export q0000000a --row 1 --column NOTE --output <file>\n" +
        "cf-hana: showing 5 of 7 characters from offset 0, with line breaks and tabs as spaces; " +
        "page with --offset and --length, or write the exact value with: " +
        "cf-hana result export q0000000a --row 1 --column NOTE --output <file>\n",
    );
  });

  it("says when --offset is past the end of the value, and how long the value is", async () => {
    const output = captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "MSG", "--offset", "741");
    await run("result", "show", "q0000000a", "--row", "1", "--column", "BLOB", "--offset", "9");

    expect(output.text()).toContain("1,MSG,text,741,741,\n");
    expect(output.text()).toContain("1,BLOB,binary,2,9,0x\n");
    expect(errors.text()).toBe(
      "cf-hana: offset 741 is past the end of the value, which is 741 characters long\n" +
        "cf-hana: offset 9 is past the end of the value, which is 2 bytes long\n",
    );
  });

  it("prints no note for an empty value read from its start", async () => {
    captureStdout();
    const errors = captureStderr();

    await run("result", "show", "q0000000a", "--row", "1", "--column", "EMPTY");

    expect(errors.text()).toBe("");
  });
});

describe("the summary counts compacted cells at the limit the query used", () => {
  function limitSession(cellLimit: number): ResultSession {
    const base = session();
    return {
      ...base,
      cellLimit,
      result: {
        ...base.result,
        rows: [{ A: "a".repeat(150), B: "b".repeat(300), C: "c".repeat(20) }],
        columns: ["A", "B", "C"].map((name) => ({ name, typeName: "NVARCHAR" })),
        rowCount: 1,
      },
    };
  }

  it.each([
    [200, 1],
    [128, 2],
    [10, 3],
  ])("counts at --cell-limit %s", async (cellLimit, expected) => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(limitSession(cellLimit));
    const output = captureStdout();

    await run("result", "show", "q0000000a");

    expect(output.text()).toContain(`q0000000a,1,3,false,${String(expected)},`);
  });
});

describe("result export file handling", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "cf-hana-cli-export-"));
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("makes an existing, more open file 0600 and leaves no temporary file behind", async () => {
    const output = join(directory, "cell.txt");
    await writeFile(output, "an older and longer value", { mode: 0o644 });
    await chmod(output, 0o644);
    captureStdout();

    await run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NAME");

    await expect(readFile(output, "utf8")).resolves.toBe("alpha");
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    await expect(readdir(directory)).resolves.toEqual(["cell.txt"]);
  });

  it("writes through a symlink to its target, keeping the link", async () => {
    const target = join(directory, "target.txt");
    const link = join(directory, "link.txt");
    await writeFile(target, "old", { mode: 0o644 });
    await chmod(target, 0o644);
    await symlink(target, link);
    captureStdout();

    await run("result", "export", "q0000000a", "--output", link, "--row", "1", "--column", "NAME");

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    await expect(readFile(target, "utf8")).resolves.toBe("alpha");
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    await expect(readdir(directory)).resolves.toEqual(["link.txt", "target.txt"]);
  });

  it("still writes to a device such as /dev/null, which has no mode of its own to make private", async () => {
    const stdout = captureStdout();

    await run("result", "export", "q0000000a", "--output", "/dev/null", "--row", "1", "--column", "NAME");

    expect(stdout.text()).toBe("wrote=/dev/null\n");
  });

  it("fails without leaving a temporary file when the directory does not exist", async () => {
    const output = join(directory, "missing", "cell.txt");

    await expect(
      run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NAME"),
    ).rejects.toThrow(`Could not write ${output}: ENOENT`);
    await expect(
      run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NAME"),
    ).rejects.toThrow(
      `Could not write ${output}: ENOENT: no such file or directory (while writing a temporary file in ${join(directory, "missing")})`,
    );
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("reports a path it cannot even inspect, such as one that runs through a regular file", async () => {
    const blocker = join(directory, "not-a-directory");
    await writeFile(blocker, "x");
    const output = join(blocker, "cell.txt");

    await expect(
      run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NAME"),
    ).rejects.toThrow(/ENOTDIR/);
    await expect(
      run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NAME"),
    ).rejects.toThrow(`Could not write ${output}: ENOTDIR: not a directory (while checking what is at that path)`);
    await expect(readdir(directory)).resolves.toEqual(["not-a-directory"]);
  });

  it("refuses a directory as the output, naming it", async () => {
    await expect(
      run("result", "export", "q0000000a", "--output", directory, "--row", "1", "--column", "NAME"),
    ).rejects.toThrow(`Could not write ${directory}: it is a directory; give the path of a file to write`);
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("names the directory it had no permission to write in", async () => {
    const locked = join(directory, "locked");
    await mkdir(locked, { mode: 0o500 });
    await chmod(locked, 0o500);
    const output = join(locked, "cell.txt");
    try {
      await expect(
        run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NAME"),
      ).rejects.toThrow(`Could not write ${output}: EACCES: permission denied (while writing a temporary file in ${locked})`);
    } finally {
      await chmod(locked, 0o700);
    }
  });

  it.skipIf(!existsSync("/dev/full"))("names a device it could not write to", async () => {
    await expect(
      run("result", "export", "q0000000a", "--output", "/dev/full", "--row", "1", "--column", "NAME"),
    ).rejects.toThrow("Could not write /dev/full: ENOSPC: no space left on device (while writing to it)");
  });

  it("says on stderr that a NULL cell was written as an empty file", async () => {
    const output = join(directory, "null.txt");
    const stdout = captureStdout();
    const errors = captureStderr();

    await run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "EMPTY");

    expect(stdout.text()).toBe(`wrote=${output}\n`);
    expect(errors.text()).toBe("cf-hana: row 1 column EMPTY is NULL; wrote an empty file\n");
    await expect(readFile(output, "utf8")).resolves.toBe("");
  });

  it("prints no note for an empty string, which is not NULL", async () => {
    const base = session();
    vi.mocked(resultStore.readResultSession).mockResolvedValue({
      ...base,
      result: { ...base.result, rows: [{ ...base.result.rows[0], NAME: "" }] },
    });
    const output = join(directory, "empty.txt");
    captureStdout();
    const errors = captureStderr();

    await run("result", "export", "q0000000a", "--output", output, "--row", "1", "--column", "NAME");

    expect(errors.text()).toBe("");
  });
});

describe("a column aliased __proto__", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "cf-hana-cli-proto-"));
    const base = session();
    vi.mocked(resultStore.readResultSession).mockResolvedValue({
      ...base,
      result: {
        ...base.result,
        rows: [Object.fromEntries([["__proto__", 1], ["B", 2]])],
        columns: [
          { name: "__proto__", typeName: "INTEGER" },
          { name: "B", typeName: "INTEGER" },
        ],
        rowCount: 1,
      },
    });
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("shows and exports the saved value, not [object Object]", async () => {
    const output = captureStdout();
    const file = join(directory, "proto.txt");

    await run("result", "show", "q0000000a", "--row", "1");
    await run("result", "export", "q0000000a", "--output", file, "--row", "1", "--column", "__proto__");

    expect(output.text()).toContain("__proto__,B\r\n1,2\n");
    await expect(readFile(file, "utf8")).resolves.toBe("1");
  });
});

describe("numeric option validation", () => {
  beforeEach(() => {
    vi.mocked(resultStore.readResultSession).mockResolvedValue(session());
  });

  it("rejects a non-integer", async () => {
    await expect(run("result", "show", "q0000000a", "--row", "abc")).rejects.toThrow(
      /--row must be an integer; received "abc"/,
    );
  });

  it("rejects an integer too large to be exact", async () => {
    await expect(run("result", "show", "q0000000a", "--row", "99999999999999999999")).rejects.toThrow(
      /--row must be a safe integer/,
    );
  });

  it("rejects --length above the maximum", async () => {
    await expect(run("result", "show", "q0000000a", "--length", "10001")).rejects.toThrow(
      /--length must be at most 10000/,
    );
  });

  it("rejects a non-positive --length", async () => {
    await expect(run("result", "show", "q0000000a", "--length", "0")).rejects.toThrow(
      /--length must be a positive safe integer/,
    );
  });

  it("rejects a negative --offset", async () => {
    await expect(
      run("result", "show", "q0000000a", "--row", "1", "--column", "NAME", "--offset", "-1"),
    ).rejects.toThrow(/--offset must be a non-negative safe integer/);
  });

  it("rejects a non-positive --limit on search", async () => {
    await expect(run("result", "search", "q0000000a", "alpha", "--limit", "0")).rejects.toThrow(
      /--limit must be a positive safe integer/,
    );
  });

  it.each([
    [["show", "q0000000a", "--row", "0"], "--row must be a positive safe integer; received 0"],
    [["search", "q0000000a", "alpha", "--row", "-3"], "--row must be a positive safe integer; received -3"],
    [["show", "q0000000a", "--length", "0"], "--length must be a positive safe integer; received 0"],
    [["show", "q0000000a", "--length", "10001"], "--length must be at most 10000; received 10001"],
    [
      ["show", "q0000000a", "--row", "1", "--column", "NAME", "--offset", "-1"],
      "--offset must be a non-negative safe integer; received -1",
    ],
    [["search", "q0000000a", "alpha", "--limit", "0"], "--limit must be a positive safe integer; received 0"],
    [["export", "q0000000a", "--output", "unused", "--row", "0", "--column", "NAME"], "--row must be a positive safe integer; received 0"],
  ])("names the option and the value in: result %j", async (args, message) => {
    await expect(run("result", ...args)).rejects.toThrow(message);
  });
});
