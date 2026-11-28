import { randomBytes } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { WriteBackupOperation, WriteBackupPlan } from "./backup-planner.js";
import { MAX_RESULT_STORE_BYTES } from "./config.js";
import { BackupRequiredError } from "./errors.js";
import { formatCsv } from "./format.js";
import type { QueryResult } from "./types.js";

export { buildWriteBackupPlan } from "./backup-planner.js";
export type { WriteBackupOperation, WriteBackupPlan };

const SAPTOOLS_DIR_NAME = ".saptools";
const CF_HANA_DIR_NAME = "cf-hana";
const BACKUPS_DIR_NAME = "backups";
// Keeps every file name within the usual 255-byte limit, whatever the selector:
// two parts, the 21-character timestamp, the suffix and ".statement.sql".
const MAX_NAME_PART_LENGTH = 100;

export interface SqlBackupWriteInput {
  readonly operation: WriteBackupOperation;
  readonly statementSql: string;
  readonly result: QueryResult;
  readonly selector?: string;
  /** The write's own parameter values, in placeholder order. */
  /** `unknown`: JavaScript callers can pass a bigint, which `SqlParam` does not declare. */
  readonly statementParams?: readonly unknown[] | undefined;
  /** The pre-image SELECT that read `result`, and its parameter values. */
  readonly selectSql?: string | undefined;
  readonly selectParams?: readonly unknown[] | undefined;
  /** Where the rows came from: the binding's schema, the binding, and the HANA host. */
  readonly schema?: string | undefined;
  readonly bindingName?: string | undefined;
  readonly bindingIndex?: number | undefined;
  readonly host?: string | undefined;
}

export interface SqlBackupWriteOptions {
  readonly now?: Date;
  readonly saptoolsRoot?: string;
  readonly maxBytes?: number;
}

export interface SqlBackupRecord {
  readonly directory: string;
  readonly statementPath: string;
  readonly backupPath: string;
  readonly metadataPath: string;
  /** Every file this backup wrote, in the order written: rows, statement, metadata. */
  readonly files: readonly string[];
  readonly rowCount: number;
}

export interface BackupFile {
  readonly path: string;
  readonly content: string;
}

/** A parameter value as stored in the metadata, typed so it can be bound again as it was. */
type StoredParam =
  | { readonly kind: "null" }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "date"; readonly value: string }
  | { readonly kind: "buffer"; readonly value: string }
  | { readonly kind: "bigint"; readonly value: string }
  | { readonly kind: "unsupported"; readonly type: string };

function defaultSaptoolsRoot(): string {
  return join(homedir(), SAPTOOLS_DIR_NAME);
}

function backupTimestamp(now: Date): string {
  return now.toISOString().replace(/:/g, "").replace(".", "");
}

function backupMonth(now: Date): string {
  const year = String(now.getUTCFullYear());
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}${month}`;
}

function sanitizePathPart(value: string | undefined, fallback: string): string {
  const normalized = (value ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, MAX_NAME_PART_LENGTH)
    .replace(/^[-.]+|[-.]+$/g, "");
  return normalized.length > 0 ? normalized : fallback;
}

function backupBaseName(input: SqlBackupWriteInput, now: Date): string {
  return [
    sanitizePathPart(input.selector, "unknown-target"),
    sanitizePathPart(input.operation, "unknown-operation"),
    backupTimestamp(now),
    // Two backups in the same millisecond, or of selectors that clean up to
    // the same text, would otherwise share a name.
    randomBytes(4).toString("hex"),
  ].join("-");
}

function storedParam(value: unknown): StoredParam {
  if (value === null || value === undefined) {
    return { kind: "null" };
  }
  // JSON.stringify throws on a bigint, after the pre-image SELECT already ran.
  if (typeof value === "bigint") {
    return { kind: "bigint", value: value.toString() };
  }
  if (Buffer.isBuffer(value)) {
    return { kind: "buffer", value: value.toString("base64") };
  }
  if (value instanceof Date) {
    return {
      kind: "date",
      value: Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString(),
    };
  }
  if (typeof value === "string") {
    return { kind: "string", value };
  }
  if (typeof value === "number") {
    return { kind: "number", value };
  }
  if (typeof value === "boolean") {
    return { kind: "boolean", value };
  }
  // Anything else is refused before HANA binds it, so only its type is worth keeping.
  return { kind: "unsupported", type: typeof value };
}

function storedParams(values: readonly unknown[] | undefined): readonly StoredParam[] | null {
  return values === undefined ? null : values.map((value) => storedParam(value));
}

function backupMetadata(
  input: SqlBackupWriteInput,
  paths: Pick<SqlBackupRecord, "statementPath" | "backupPath">,
  now: Date,
): Record<string, unknown> {
  return {
    selector: input.selector ?? null,
    operation: input.operation,
    schema: input.schema ?? null,
    bindingName: input.bindingName ?? null,
    bindingIndex: input.bindingIndex ?? null,
    host: input.host ?? null,
    statementPath: paths.statementPath,
    statementSql: input.statementSql,
    statementParams: storedParams(input.statementParams),
    backupPath: paths.backupPath,
    selectSql: input.selectSql ?? null,
    selectParams: storedParams(input.selectParams),
    rowCount: input.result.rowCount,
    createdAt: now.toISOString(),
  };
}

async function createFile(file: BackupFile, created: string[]): Promise<void> {
  const handle = await open(file.path, "wx", 0o600);
  created.push(file.path);
  try {
    await handle.writeFile(file.content, "utf8");
  } finally {
    await handle.close();
  }
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // The error that stopped the backup is the one to report.
  }
}

/**
 * Create each file in order, failing with EEXIST rather than replacing a
 * file that is already there. When one cannot be written, the files this
 * call created are removed, so no half-written backup is left behind.
 */
export async function createBackupFiles(files: readonly BackupFile[]): Promise<void> {
  const created: string[] = [];
  try {
    for (const file of files) {
      await createFile(file, created);
    }
  } catch (error) {
    await Promise.all(created.map((path) => removeQuietly(path)));
    throw error;
  }
}

export function cfHanaBackupRoot(saptoolsRoot?: string): string {
  return join(saptoolsRoot ?? defaultSaptoolsRoot(), CF_HANA_DIR_NAME, BACKUPS_DIR_NAME);
}

export async function writeSqlBackup(
  input: SqlBackupWriteInput,
  options: SqlBackupWriteOptions = {},
): Promise<SqlBackupRecord> {
  const now = options.now ?? new Date();
  const directory = join(cfHanaBackupRoot(options.saptoolsRoot), backupMonth(now));
  const baseName = backupBaseName(input, now);
  const statementPath = join(directory, `${baseName}.statement.sql`);
  const backupPath = join(directory, `${baseName}.sql`);
  const metadataPath = join(directory, `${baseName}.json`);
  const metadata = backupMetadata(input, { statementPath, backupPath }, now);
  const csv = formatCsv(input.result);
  if (Buffer.byteLength(csv) > (options.maxBytes ?? MAX_RESULT_STORE_BYTES)) {
    throw new BackupRequiredError(
      "Write backup exceeds the storage limit; the write was refused",
    );
  }

  await mkdir(directory, { recursive: true, mode: 0o700 });
  // The metadata goes last: a backup that has its .json is complete.
  const files: readonly BackupFile[] = [
    { path: backupPath, content: csv },
    { path: statementPath, content: `${input.statementSql}\n` },
    { path: metadataPath, content: `${JSON.stringify(metadata, null, 2)}\n` },
  ];
  await createBackupFiles(files);

  return {
    directory,
    statementPath,
    backupPath,
    metadataPath,
    files: files.map((file) => file.path),
    rowCount: input.result.rowCount,
  };
}
