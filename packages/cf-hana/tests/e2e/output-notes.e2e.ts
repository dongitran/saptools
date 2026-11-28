import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { CLI_PATH, fakeCfTracePath, fakeTracePath, runCli, setupFakeCfBin } from "./helpers.js";

const SELECTOR = "eu10/example-org/space-demo/app-demo";

let home: string;
let fakeBinDir: string;

test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "cf-hana-output-e2e-"));
  fakeBinDir = await setupFakeCfBin(home);
});

test.afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function fakeEnv(): Record<string, string> {
  return {
    HOME: home,
    CF_HANA_DRIVER: "fake",
    CF_HANA_FAKE_CF_TRACE_FILE: fakeCfTracePath(home),
    CF_HANA_FAKE_TRACE_FILE: fakeTracePath(home),
    PATH: `${fakeBinDir}:${process.env["PATH"] ?? ""}`,
    SAP_EMAIL: "user@example.com",
    SAP_PASSWORD: "secret",
  };
}

function savedRef(stdout: string): string {
  const ref = /^ref=(q[0-9a-z]+)$/m.exec(stdout)?.[1];
  if (ref === undefined) {
    throw new Error(`no ref in: ${stdout}`);
  }
  return ref;
}

test("User keeps the exact value of a cell whose line breaks the compact output flattened", async () => {
  const autoSaved = await runCli(
    ["query", SELECTOR, "SELECT * FROM MULTILINE_FIXTURE", "--read-only"],
    fakeEnv(),
  );
  const notSaved = await runCli(
    ["query", SELECTOR, "SELECT * FROM MULTILINE_FIXTURE", "--read-only", "--no-auto-save"],
    fakeEnv(),
  );

  expect(autoSaved.exitCode).toBe(0);
  expect(autoSaved.stdout).toContain("line one line two");
  expect(autoSaved.stderr).toContain(
    "cf-hana: compacted 1 cell(s) (line breaks or tabs shown as spaces); exact values auto-saved as q",
  );
  expect(autoSaved.stderr).not.toContain("--cell-limit");
  expect(notSaved.exitCode).toBe(0);
  expect(notSaved.stderr).toContain(
    "cf-hana: compacted 1 cell(s) (line breaks or tabs shown as spaces); rerun with --save\n",
  );
});

test("User is told the row cap that cut the result and both ways past it", async () => {
  const capped = await runCli(["query", SELECTOR, "SELECT * FROM ITEMS", "--read-only", "--limit", "1"], fakeEnv());

  expect(capped.exitCode).toBe(0);
  expect(capped.stderr).toContain(
    "cf-hana: row limit of 1 reached; rerun with a larger --limit, or with --no-auto-limit, for more rows\n",
  );
});

test("User sees the columns, with their scale, of the table a synonym stands for", async () => {
  const synonym = await runCli(
    ["columns", SELECTOR, "APP_SCHEMA.STATUS_ALIAS", "--format", "json"],
    fakeEnv(),
  );

  expect(synonym.exitCode).toBe(0);
  const listed: unknown = JSON.parse(synonym.stdout);
  expect(listed).toEqual(
    expect.arrayContaining([
      { COLUMN: "SCOPE_NAME", TYPE: "NVARCHAR", LENGTH: 255, NULLABLE: true, POSITION: 3, SCALE: null },
    ]),
  );
  expect(synonym.stderr).toContain(
    'cf-hana: "STATUS_ALIAS" in schema "APP_SCHEMA" is a synonym; listing the columns of ' +
      "APP_SCHEMA.STATUS_ITEMS (TABLE)",
  );
});

test("User gets name suggestions when count names a missing table", async () => {
  const result = await runCli(["count", SELECTOR, "APP_SCHEMA.STATUS_ITEMS_ARCHIVE"], fakeEnv());

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Did you mean:\n  APP_SCHEMA.STATUS_ITEMS (TABLE)");
});

test("User is told when a syntax error sits at the automatic row cap", async () => {
  const result = await runCli(["query", SELECTOR, "SELECT * FROM LIMIT_SYNTAX_ERROR_FIXTURE"], fakeEnv());

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(
    "cf-hana: the automatic row cap added LIMIT 101 to this statement; the syntax error is most " +
      "likely in your SQL just before that LIMIT. Pass --no-auto-limit to send the statement unchanged.",
  );
});

test("User is told a write did not run when its pre-write backup failed", async () => {
  const result = await runCli(
    ["query", SELECTOR, "UPDATE ORDERS SET STATUS = ? WHERE ID = ?", "--param", "DONE", "--param", "7"],
    { ...fakeEnv(), CF_HANA_FAKE_FAIL_STATEMENT: "select" },
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("cf-hana: the pre-write backup failed, so the write was not run\n");
  expect(result.stderr).not.toContain("backup saved to");
});

test("User exporting to /dev/stdout keeps the file that stdout is redirected to", async () => {
  const saved = await runCli(["query", SELECTOR, "SELECT * FROM ITEMS", "--read-only", "--save"], fakeEnv());
  const ref = savedRef(saved.stdout);
  const log = join(home, "run.log");
  await writeFile(log, "line 1\nline 2\n", { mode: 0o644 });
  const before = await stat(log);

  const exitCode = await new Promise<number | null>((resolve) => {
    const child = spawn(
      "sh",
      ["-c", `node "${CLI_PATH}" result export ${ref} --row 1 --column NAME --output /dev/stdout >> "${log}"`],
      { env: { ...process.env, SAPTOOLS_AUTO_UPDATE: "off", ...fakeEnv() }, stdio: "ignore" },
    );
    child.on("close", resolve);
  });

  const after = await stat(log);
  const content = await readFile(log, "utf8");
  expect(exitCode).toBe(0);
  expect(after.ino).toBe(before.ino);
  expect(after.mode & 0o777).toBe(0o644);
  expect(content.startsWith("line 1\nline 2\nsample-row")).toBe(true);
});

test("User sees the saved summary count cells at the query's own cell limit", async () => {
  const saved = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--read-only", "--save", "--cell-limit", "5"],
    fakeEnv(),
  );
  const ref = savedRef(saved.stdout);
  const summary = await runCli(["result", "show", ref], fakeEnv());

  expect(saved.exitCode).toBe(0);
  expect(saved.stderr).toContain("cf-hana: compacted 2 cell(s); read a cell with");
  expect(summary.exitCode).toBe(0);
  const [header, row] = summary.stdout.trim().split("\n");
  const truncatedColumn = (header ?? "").split(",").indexOf("TRUNCATED_CELLS");
  expect(truncatedColumn).toBeGreaterThanOrEqual(0);
  expect((row ?? "").split(",")[truncatedColumn]).toBe("2");
});
