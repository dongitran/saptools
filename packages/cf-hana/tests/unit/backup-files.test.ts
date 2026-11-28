import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createBackupFiles, writeSqlBackup } from "../../src/backup.js";
import type { SqlBackupWriteInput } from "../../src/backup.js";

const BACKUP_SUFFIX = "[0-9a-f]{8}";

let rootDir: string;

function fixedNow(): Date {
  return new Date(Date.UTC(2026, 5, 23, 12, 0, 0));
}

function sampleBackupInput(
  overrides: Partial<SqlBackupWriteInput> = {},
): SqlBackupWriteInput {
  return {
    operation: "update",
    statementSql: "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
    result: {
      rows: [{ ID: 1, STATUS: "OPEN" }],
      columns: [
        { name: "ID", typeName: "INTEGER" },
        { name: "STATUS", typeName: "NVARCHAR" },
      ],
      rowCount: 1,
      statement: "select",
      truncated: false,
      elapsedMs: 3,
    },
    ...overrides,
  };
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "cf-hana-backup-files-"));
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("writeSqlBackup files", () => {
  it("lists every file it wrote, data file first, and nothing else is in the folder", async () => {
    const record = await writeSqlBackup(sampleBackupInput(), {
      now: fixedNow(),
      saptoolsRoot: join(rootDir, ".saptools"),
    });

    expect(record.files).toEqual([record.backupPath, record.statementPath, record.metadataPath]);
    expect((await readdir(record.directory)).sort()).toEqual(
      record.files.map((file) => basename(file)).sort(),
    );
  });

  it("gives two backups of the same selector and operation in the same millisecond their own files", async () => {
    const saptoolsRoot = join(rootDir, ".saptools");
    const options = { now: fixedNow(), saptoolsRoot };
    const first = await writeSqlBackup(sampleBackupInput({ selector: "eu10/org-a/space/app" }), options);
    const second = await writeSqlBackup(
      sampleBackupInput({
        selector: "eu10/org-a/space/app",
        statementSql: "UPDATE ORDERS SET STATUS = ? WHERE ID = 2",
        result: { ...sampleBackupInput().result, rows: [{ ID: 2, STATUS: "DONE" }] },
      }),
      options,
    );

    expect(new Set([...first.files, ...second.files]).size).toBe(6);
    await expect(readFile(first.backupPath, "utf8")).resolves.toBe("ID,STATUS\r\n1,OPEN");
    await expect(readFile(second.backupPath, "utf8")).resolves.toBe("ID,STATUS\r\n2,DONE");
    await expect(readFile(second.statementPath, "utf8")).resolves.toBe(
      "UPDATE ORDERS SET STATUS = ? WHERE ID = 2\n",
    );
    expect(await readdir(first.directory)).toHaveLength(6);
  });

  it("keeps apart two selectors that clean up to the same file name", async () => {
    const options = { now: fixedNow(), saptoolsRoot: join(rootDir, ".saptools") };
    const dashed = await writeSqlBackup(sampleBackupInput({ selector: "eu10/org-a/space-app" }), options);
    const nested = await writeSqlBackup(sampleBackupInput({ selector: "eu10/org-a/space/app" }), options);

    expect(dashed.metadataPath).not.toBe(nested.metadataPath);
    await expect(readJson(dashed.metadataPath)).resolves.toMatchObject({
      selector: "eu10/org-a/space-app",
    });
    await expect(readJson(nested.metadataPath)).resolves.toMatchObject({
      selector: "eu10/org-a/space/app",
    });
  });

  it.each([
    ["../../../../escape", "escape"],
    ["a/b\\c:d", "a-b-c-d"],
    ["", "unknown-operation"],
  ])("keeps the operation %j inside the month folder, named %j", async (operation, part) => {
    const saptoolsRoot = join(rootDir, ".saptools");
    // A JavaScript caller is not held to the WriteBackupOperation type.
    const input = Object.assign(sampleBackupInput(), { operation });
    const record = await writeSqlBackup(input, { now: fixedNow(), saptoolsRoot });

    for (const file of record.files) {
      expect(dirname(file)).toBe(record.directory);
    }
    expect(basename(record.backupPath)).toMatch(
      new RegExp(`^unknown-target-${part}-2026-06-23T120000000Z-${BACKUP_SUFFIX}\\.sql$`),
    );
    expect(await readdir(rootDir)).toEqual([".saptools"]);
    expect(await readdir(join(saptoolsRoot, "cf-hana"))).toEqual(["backups"]);
    await expect(readJson(record.metadataPath)).resolves.toMatchObject({ operation });
  });

  it("keeps file names within the usual 255-byte limit for a very long selector", async () => {
    const record = await writeSqlBackup(
      sampleBackupInput({ selector: `eu10/${"o".repeat(300)}/space/app` }),
      { now: fixedNow(), saptoolsRoot: join(rootDir, ".saptools") },
    );

    for (const file of record.files) {
      expect(Buffer.byteLength(basename(file))).toBeLessThanOrEqual(255);
    }
    await expect(readJson(record.metadataPath)).resolves.toMatchObject({
      selector: `eu10/${"o".repeat(300)}/space/app`,
    });
  });
});

describe("writeSqlBackup metadata", () => {
  it("records what is needed to understand and restore the backup", async () => {
    const record = await writeSqlBackup(
      sampleBackupInput({
        selector: "eu10/example-org/space-demo/app-demo",
        statementParams: ["DONE", 1],
        selectSql: "SELECT * FROM ORDERS WHERE ID = ?",
        selectParams: [1],
        schema: "APP_SCHEMA",
        bindingName: "hana-primary",
        bindingIndex: 0,
        host: "hana.example.internal",
      }),
      { now: fixedNow(), saptoolsRoot: join(rootDir, ".saptools") },
    );

    await expect(readJson(record.metadataPath)).resolves.toEqual({
      selector: "eu10/example-org/space-demo/app-demo",
      operation: "update",
      schema: "APP_SCHEMA",
      bindingName: "hana-primary",
      bindingIndex: 0,
      host: "hana.example.internal",
      statementPath: record.statementPath,
      statementSql: "UPDATE ORDERS SET STATUS = ? WHERE ID = ?",
      statementParams: [
        { kind: "string", value: "DONE" },
        { kind: "number", value: 1 },
      ],
      backupPath: record.backupPath,
      selectSql: "SELECT * FROM ORDERS WHERE ID = ?",
      selectParams: [{ kind: "number", value: 1 }],
      rowCount: 1,
      createdAt: "2026-06-23T12:00:00.000Z",
    });
  });

  it("records a bigint parameter as its exact digits instead of failing to serialize it", async () => {
    const record = await writeSqlBackup(
      sampleBackupInput({ statementParams: [9007199254740993n, "a"], selectParams: [9007199254740993n] }),
      { now: fixedNow(), saptoolsRoot: join(rootDir, ".saptools") },
    );

    await expect(readJson(record.metadataPath)).resolves.toMatchObject({
      statementParams: [{ kind: "bigint", value: "9007199254740993" }, { kind: "string", value: "a" }],
      selectParams: [{ kind: "bigint", value: "9007199254740993" }],
    });
  });

  it("records every parameter type so it can be bound again as it was", async () => {
    const record = await writeSqlBackup(
      sampleBackupInput({
        statementParams: [
          null,
          true,
          new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6)),
          Buffer.from([0, 255]),
          new Date(Number.NaN),
        ],
      }),
      { now: fixedNow(), saptoolsRoot: join(rootDir, ".saptools") },
    );

    await expect(readJson(record.metadataPath)).resolves.toMatchObject({
      statementParams: [
        { kind: "null" },
        { kind: "boolean", value: true },
        { kind: "date", value: "2026-01-02T03:04:05.006Z" },
        { kind: "buffer", value: "AP8=" },
        { kind: "date", value: "Invalid Date" },
      ],
    });
  });

  it("records null for what the caller did not pass", async () => {
    const record = await writeSqlBackup(sampleBackupInput(), {
      now: fixedNow(),
      saptoolsRoot: join(rootDir, ".saptools"),
    });

    await expect(readJson(record.metadataPath)).resolves.toMatchObject({
      selector: null,
      schema: null,
      bindingName: null,
      bindingIndex: null,
      host: null,
      statementParams: null,
      selectSql: null,
      selectParams: null,
    });
  });
});

describe("createBackupFiles", () => {
  it("never overwrites an existing file, and removes the files it created before the clash", async () => {
    const directory = join(rootDir, "files");
    await mkdir(directory);
    const existing = join(directory, "b.statement.sql");
    await writeFile(existing, "another backup", "utf8");

    await expect(
      createBackupFiles([
        { path: join(directory, "b.sql"), content: "rows" },
        { path: existing, content: "mine" },
        { path: join(directory, "b.json"), content: "{}" },
      ]),
    ).rejects.toMatchObject({ code: "EEXIST" });

    await expect(readFile(existing, "utf8")).resolves.toBe("another backup");
    expect(await readdir(directory)).toEqual(["b.statement.sql"]);
  });

  it("creates each file with mode 0600", async () => {
    const path = join(rootDir, "only.sql");
    await createBackupFiles([{ path, content: "rows" }]);

    await expect(readFile(path, "utf8")).resolves.toBe("rows");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});
