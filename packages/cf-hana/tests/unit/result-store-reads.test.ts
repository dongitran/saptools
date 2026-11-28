import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createResultSession, listResultSessions, pruneResultSessions, readResultSession } from "../../src/result-store.js";
import type { HanaClientInfo, QueryResult } from "../../src/types.js";

// Every other export stays real: only `readFile` is wrapped, to count which manifests an operation reads.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const info: HanaClientInfo = {
  selector: "eu10/neutral-org/dev/neutral-app",
  appName: "neutral-app",
  host: "hana.example.internal",
  schema: "APP_SCHEMA",
  role: "runtime",
  driver: "fake",
  credentialSource: "live",
};

const result: QueryResult = {
  rows: [{ ID: 1, NAME: "alpha" }],
  columns: [
    { name: "ID", typeName: "INTEGER" },
    { name: "NAME", typeName: "NVARCHAR" },
  ],
  rowCount: 1,
  statement: "select",
  truncated: false,
  elapsedMs: 1,
};

let rootDir: string;

const resultsDir = (): string => join(rootDir, "cf-hana", "results");
const manifestOf = (ref: string): string => join(resultsDir(), ref, "manifest.json");

/** The manifests read since the last `mockClear`, by path. */
function manifestReads(): readonly string[] {
  return vi
    .mocked(fsPromises.readFile)
    .mock.calls.map(([path]) => (typeof path === "string" ? path : ""))
    .filter((path) => path.endsWith("manifest.json"));
}

async function save(ref: string): Promise<void> {
  await createResultSession({ result, info }, { saptoolsRoot: rootDir, ref });
}

/** A ref as an earlier version saved it: a manifest and no summary. */
async function plantWithoutSummary(ref: string): Promise<void> {
  const created = await createResultSession({ result, info }, { saptoolsRoot: rootDir, ref });
  await fsPromises.rm(join(created.directory, "summary.json"), { force: true });
}

beforeEach(async () => {
  rootDir = await fsPromises.mkdtemp(join(tmpdir(), "cf-hana-result-reads-"));
});

afterEach(async () => {
  await fsPromises.rm(rootDir, { recursive: true, force: true });
});

describe("which manifests each store operation parses", () => {
  it("lets list and prune parse no manifest of a ref that has a summary", async () => {
    await save("q10000001");
    await save("q10000002");
    await save("q10000003");
    vi.mocked(fsPromises.readFile).mockClear();

    await listResultSessions({ saptoolsRoot: rootDir });
    await pruneResultSessions({ saptoolsRoot: rootDir });

    expect(manifestReads()).toEqual([]);
  });

  it("lets show, search and export parse only the manifest they read, and a save none", async () => {
    await save("q10000001");
    await save("q10000002");
    vi.mocked(fsPromises.readFile).mockClear();

    await readResultSession("q10000001", { saptoolsRoot: rootDir });
    expect(manifestReads()).toEqual([manifestOf("q10000001")]);

    vi.mocked(fsPromises.readFile).mockClear();
    await save("q10000004");
    expect(manifestReads()).toEqual([]);
  });

  it("parses a ref saved without a summary once, to give it one, and never again", async () => {
    await save("q10000001");
    await plantWithoutSummary("q10000003");
    vi.mocked(fsPromises.readFile).mockClear();

    await readResultSession("q10000001", { saptoolsRoot: rootDir });
    expect(manifestReads()).toEqual([manifestOf("q10000003"), manifestOf("q10000001")]);
    await expect(fsPromises.stat(join(resultsDir(), "q10000003", "summary.json"))).resolves.toBeDefined();

    vi.mocked(fsPromises.readFile).mockClear();
    await save("q10000004");
    await readResultSession("q10000001", { saptoolsRoot: rootDir });
    expect(manifestReads()).toEqual([manifestOf("q10000001")]);
  });

  it("removes an expired ref saved without a summary at the next command that touches the store", async () => {
    await plantWithoutSummary("q10000003");
    const eightDaysLater = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);

    await createResultSession({ result, info }, { saptoolsRoot: rootDir, ref: "q10000004", now: () => eightDaysLater });

    await expect(fsPromises.stat(join(resultsDir(), "q10000003"))).rejects.toThrow(/ENOENT/);
  });

  it("parses a ref saved without a summary once per list, not once for the prune and again for the list", async () => {
    await save("q10000002");
    await plantWithoutSummary("q10000001");
    vi.mocked(fsPromises.readFile).mockClear();

    await listResultSessions({ saptoolsRoot: rootDir });

    expect(manifestReads()).toEqual([manifestOf("q10000001")]);
  });
});
