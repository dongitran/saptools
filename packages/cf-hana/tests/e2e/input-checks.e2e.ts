import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
  fakeCfTracePath,
  fakeTracePath,
  readFakeCfTraceEntries,
  runCli,
  setupFakeCfBin,
} from "./helpers.js";

const SELECTOR = "eu10/example-org/space-demo/app-demo";

let home: string;
let fakeBinDir: string;

test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "cf-hana-input-e2e-"));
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

test("User hears what is wrong with the statement before any option conflict", async () => {
  const emptySaved = await runCli(["query", SELECTOR, "", "--save"], fakeEnv());
  const savedWrite = await runCli(
    ["query", SELECTOR, "DELETE FROM ITEMS WHERE ID = 1", "--read-only", "--save"],
    fakeEnv(),
  );
  const formattedWrite = await runCli(
    ["query", SELECTOR, "DELETE FROM ITEMS WHERE ID = 1", "--read-only", "--format", "json"],
    fakeEnv(),
  );

  expect(emptySaved.stderr).toContain("cf-hana: the SQL statement is empty");
  for (const result of [savedWrite, formattedWrite]) {
    expect(result.stderr).toContain("read-only mode blocks DML statements");
    expect(result.stderr).not.toContain("only available for SELECT/WITH statements");
  }
  for (const result of [emptySaved, savedWrite, formattedWrite]) {
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
  }
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User is told a statement of separators and comments only is empty", async () => {
  const results = await Promise.all([
    runCli(["query", SELECTOR, ";"], fakeEnv()),
    runCli(["query", SELECTOR, " ; ;\n", "--read-only"], fakeEnv()),
    runCli(["query", SELECTOR, "/* x */ ; -- y"], fakeEnv()),
  ]);

  for (const result of results) {
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("cf-hana: the SQL statement is empty");
    expect(result.stderr).not.toContain("destructive statement blocked");
  }
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User keeps the read-only reason for a WITH statement that does not parse", async () => {
  const result = await runCli(
    ["query", SELECTOR, "WITH X AS (SELECT 1 A FROM DUMMY), SELECT * FROM X", "--read-only"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("cf-hana: read-only mode");
  expect(result.stderr).not.toContain("WITH write refused");
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User gets a local error for a blank schema or table name in columns and count", async () => {
  const blankSchema = await runCli(["columns", SELECTOR, " .ITEMS"], fakeEnv());
  const blankTable = await runCli(["columns", SELECTOR, "APP_SCHEMA. "], fakeEnv());
  const blankCountTable = await runCli(["count", SELECTOR, "APP_SCHEMA.\t"], fakeEnv());

  expect(blankSchema.stderr).toContain("cf-hana: the schema name in \" .ITEMS\" is empty");
  expect(blankTable.stderr).toContain("cf-hana: the table name in \"APP_SCHEMA. \" is empty");
  expect(blankCountTable.stderr).toContain("cf-hana: the table name in \"APP_SCHEMA.\t\" is empty");
  for (const result of [blankSchema, blankTable, blankCountTable]) {
    expect(result.exitCode).toBe(1);
  }
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User gets option upper bounds checked before any Cloud Foundry call", async () => {
  const ttl = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--save", "--result-ttl-minutes", "525601"],
    fakeEnv(),
  );
  const limit = await runCli(
    ["query", SELECTOR, "SELECT * FROM ITEMS", "--limit", "9007199254740991"],
    fakeEnv(),
  );

  expect(ttl.exitCode).toBe(1);
  expect(ttl.stderr).toContain("cf-hana: --result-ttl-minutes must be at most 525600 (365 days)");
  expect(limit.exitCode).toBe(1);
  expect(limit.stderr).toContain("cf-hana: --limit must be at most 9007199254740990");
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User is pointed at the -- separator when the SQL starts with a dash", async () => {
  const result = await runCli(
    ["query", SELECTOR, "-- note\nSELECT * FROM ITEMS", "--read-only"],
    fakeEnv(),
  );

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("cf-hana: unknown option '-- note");
  expect(result.stderr).not.toMatch(/^error: /m);
  expect(result.stderr).toContain(
    'cf-hana: an argument that starts with "-", such as SQL that begins with a -- comment, must come ' +
      'after a "--" separator, with every option before it, for example: ' +
      'cf-hana query <selector> [options] -- "<sql>"',
  );
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User is told which flag runs a destructive statement, and when to use it", async () => {
  const destructive = await runCli(["query", SELECTOR, "DELETE FROM ITEMS"], fakeEnv());
  const readOnly = await runCli(["query", SELECTOR, "DELETE FROM ITEMS", "--read-only"], fakeEnv());

  expect(destructive.exitCode).toBe(1);
  expect(destructive.stderr).toContain("cf-hana: destructive statement blocked");
  expect(destructive.stderr).toContain(
    "cf-hana: on the command line that is --allow-destructive; " +
      "use it only when this exact statement is intended\n",
  );
  expect(readOnly.exitCode).toBe(1);
  expect(readOnly.stderr).not.toContain("--allow-destructive");
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User is not pointed at --allow-destructive for a refusal that flag cannot lift", async () => {
  const twoStatements = await runCli(
    ["query", SELECTOR, "SELECT 1 FROM DUMMY; SELECT 2 FROM DUMMY", "--read-only"],
    fakeEnv(),
  );
  const unclosed = await runCli(["query", SELECTOR, "SELECT (1 FROM DUMMY", "--read-only"], fakeEnv());
  const alreadyAllowed = await runCli(
    ["query", SELECTOR, "DELETE FROM ITEMS; DELETE FROM ORDERS", "--allow-destructive"],
    fakeEnv(),
  );

  expect(twoStatements.stderr).toContain("cf-hana: only one SQL statement per call is allowed");
  expect(unclosed.stderr).toContain("is never closed");
  for (const result of [twoStatements, unclosed, alreadyAllowed]) {
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain("on the command line that is --allow-destructive");
  }
  await expect(readFakeCfTraceEntries(home)).resolves.toEqual([]);
});

test("User sees command-line usage errors with the cf-hana prefix", async () => {
  const unknownOption = await runCli(["query", SELECTOR, "SELECT 1 FROM DUMMY", "--bogus"], fakeEnv());
  const missingArgument = await runCli(["query"], fakeEnv());

  expect(unknownOption.stderr).toContain("cf-hana: unknown option '--bogus'");
  expect(unknownOption.stderr).not.toContain("separator");
  expect(missingArgument.stderr).toContain("cf-hana: missing required argument 'selector'");
  for (const result of [unknownOption, missingArgument]) {
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toMatch(/^error: /m);
  }
});
