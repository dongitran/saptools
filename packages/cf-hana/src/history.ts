import { mkdir, open, readdir, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { DbUserRole, StatementKind } from "./types.js";

const SAPTOOLS_DIR_NAME = ".saptools";
const CF_HANA_DIR_NAME = "cf-hana";
const HISTORIES_DIR_NAME = "histories";
const HISTORY_RETENTION_DAYS = 5;
const HISTORY_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const LINE_FEED = 0x0a;

export type SqlHistoryOperation = "query" | "execute";

export interface SqlHistoryEntryInput {
  readonly version: string;
  readonly operation: SqlHistoryOperation;
  readonly selector: string;
  readonly appName: string;
  readonly schema: string;
  readonly role: DbUserRole;
  readonly statement: StatementKind;
  readonly sql: string;
  readonly paramCount: number;
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

export interface SqlHistoryEntry extends SqlHistoryEntryInput {
  readonly at: string;
}

export interface SqlHistoryWriteOptions {
  readonly now?: Date;
  readonly saptoolsRoot?: string;
}

function defaultSaptoolsRoot(): string {
  return join(homedir(), SAPTOOLS_DIR_NAME);
}

function padDatePart(value: number): string {
  return value.toString().padStart(2, "0");
}

/**
 * The UTC calendar date, the date each entry's `at` carries. Earlier versions
 * named files by the local date; those names have the same shape, so retention
 * still finds and ages them, and nothing needs renaming.
 */
function dateKey(date: Date): string {
  return [
    date.getUTCFullYear().toString(),
    padDatePart(date.getUTCMonth() + 1),
    padDatePart(date.getUTCDate()),
  ].join("-");
}

function retentionCutoffKey(now: Date): string {
  const cutoff = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - HISTORY_RETENTION_DAYS);
  return dateKey(new Date(cutoff));
}

function resolveSaptoolsRoot(root: string | undefined): string {
  return root ?? defaultSaptoolsRoot();
}

export function cfHanaHistoryDirectory(saptoolsRoot?: string): string {
  return join(resolveSaptoolsRoot(saptoolsRoot), CF_HANA_DIR_NAME, HISTORIES_DIR_NAME);
}

/** The history file for the UTC date of `now`. */
export function sqlHistoryFilePath(now: Date = new Date(), saptoolsRoot?: string): string {
  return join(cfHanaHistoryDirectory(saptoolsRoot), `${dateKey(now)}.jsonl`);
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function pruneSqlHistory(now: Date, saptoolsRoot?: string): Promise<void> {
  const historyDir = cfHanaHistoryDirectory(saptoolsRoot);
  let files: readonly string[];
  try {
    files = await readdir(historyDir);
  } catch (error) {
    if (isMissingPathError(error)) {
      return;
    }
    throw error;
  }

  const cutoffKey = retentionCutoffKey(now);
  await Promise.all(
    files
      .filter((file) => HISTORY_FILE_PATTERN.test(file))
      .filter((file) => file.slice(0, 10) < cutoffKey)
      .map(async (file) => {
        await rm(join(historyDir, file), { force: true });
      }),
  );
}

async function endsWithLineFeed(handle: FileHandle, size: number): Promise<boolean> {
  const last = Buffer.alloc(1);
  const { bytesRead } = await handle.read(last, 0, 1, size - 1);
  return bytesRead === 1 && last[0] === LINE_FEED;
}

/**
 * Append one line, first ending a last line that has no line feed: one left by
 * an interrupted write, or by an editor. Appended as it was, the entry would be
 * glued onto that line and neither would parse.
 */
async function appendLine(path: string, line: string): Promise<void> {
  const handle = await open(path, "a+", 0o600);
  try {
    const { size } = await handle.stat();
    const separator = size > 0 && !(await endsWithLineFeed(handle, size)) ? "\n" : "";
    await handle.appendFile(`${separator}${line}\n`, "utf8");
  } finally {
    await handle.close();
  }
}

export async function appendSqlHistory(
  input: SqlHistoryEntryInput,
  options: SqlHistoryWriteOptions = {},
): Promise<SqlHistoryEntry> {
  const now = options.now ?? new Date();
  const historyDir = cfHanaHistoryDirectory(options.saptoolsRoot);
  const entry: SqlHistoryEntry = {
    at: now.toISOString(),
    ...input,
  };

  await mkdir(historyDir, { recursive: true, mode: 0o700 });
  await appendLine(sqlHistoryFilePath(now, options.saptoolsRoot), JSON.stringify(entry));
  try {
    await pruneSqlHistory(now, options.saptoolsRoot);
  } catch {
    // Retention is best-effort; the SQL history entry was already recorded.
  }

  return entry;
}
