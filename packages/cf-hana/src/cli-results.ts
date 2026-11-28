import { randomBytes } from "node:crypto";
import { fstatSync } from "node:fs";
import type { Stats } from "node:fs";
import { realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Command } from "commander";

import { integerOption, shellArgument } from "./cli-options.js";
import {
  CLI_NAME,
  DEFAULT_CELL_LIMIT,
  DEFAULT_RESULT_SEARCH_LIMIT,
  MAX_CELL_LIMIT,
} from "./config.js";
import { CfHanaError } from "./errors.js";
import { formatCompactCsv } from "./format.js";
import type { CompactCsv, CompactedCell } from "./format.js";
import { isTextLobType } from "./lob.js";
import {
  inspectJsonCell,
  readCellWindow,
  searchResultSession,
  selectResultCell,
  selectResultRow,
} from "./result-inspect.js";
import type { CellWindow, SelectedResultCell } from "./result-inspect.js";
import type { CellPreview } from "./result-preview.js";
import { errnoCode, systemErrorText } from "./result-store-files.js";
import {
  clearResultSessions,
  listResultSessions,
  pruneResultSessions,
  readResultSession,
} from "./result-store.js";
import type { ResultSession } from "./result-store.js";
import type {
  QueryResult,
  QueryResultColumn,
  QueryRow,
  SqlParam,
} from "./types.js";

/**
 * Cell limit for the tables that `result show` and `result search` print. The
 * value or preview they carry is already cut to `--length` (in bytes for a
 * binary cell), so a second cut here would only damage the type, length,
 * offset, and path fields printed next to it.
 */
const WHOLE_CELLS = Number.MAX_SAFE_INTEGER;
/** How many compacted cells or values a note names before it only counts the rest. */
const MAX_NAMED_IN_NOTE = 10;

/** `--save` prints its ref as `ref=q...`; accept that line as it is. */
function savedRef(ref: string): string {
  const trimmed = ref.trim();
  return trimmed.startsWith("ref=") ? trimmed.slice("ref=".length) : trimmed;
}

interface ShowOptions {
  readonly row?: number;
  readonly column?: string;
  readonly offset?: number;
  readonly length?: number;
  readonly path?: string;
}

interface SearchOptions {
  readonly row?: number;
  readonly column?: string;
  readonly limit?: number;
  readonly length?: number;
}

interface ExportOptions {
  readonly row?: number;
  readonly column?: string;
  readonly output?: string;
}

/** A cell or JSON value whose printed text is not its exact value. */
interface CompactedItem {
  readonly name: string;
  readonly preview: CellPreview;
}

function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

function printNotice(text: string): void {
  process.stderr.write(`${CLI_NAME}: ${text}\n`);
}

function positive(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new CfHanaError("CONFIG", `${name} must be a positive safe integer; received ${String(resolved)}`);
  }
  return resolved;
}

function boundedLength(value: number | undefined): number {
  const resolved = positive("--length", value, DEFAULT_CELL_LIMIT);
  if (resolved > MAX_CELL_LIMIT) {
    throw new CfHanaError("CONFIG", `--length must be at most ${String(MAX_CELL_LIMIT)}; received ${String(resolved)}`);
  }
  return resolved;
}

function nonNegative(name: string, value: number | undefined): number {
  const resolved = value ?? 0;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new CfHanaError("CONFIG", `${name} must be a non-negative safe integer; received ${String(resolved)}`);
  }
  return resolved;
}

/** At most `MAX_NAMED_IN_NOTE` items, then only how many more there are. */
function namedList(items: readonly string[]): string {
  const named = items.slice(0, MAX_NAMED_IN_NOTE);
  const unnamed = items.length - named.length;
  return unnamed > 0 ? `${named.join(", ")}, and ${String(unnamed)} more` : named.join(", ");
}

function resultFromRows(
  rows: readonly QueryRow[],
  columns: readonly QueryResultColumn[],
): QueryResult {
  return {
    rows,
    columns,
    rowCount: rows.length,
    statement: "select",
    truncated: false,
    elapsedMs: 0,
  };
}

function csvTable(rows: readonly QueryRow[], columns: readonly string[], limit: number): CompactCsv {
  const result = resultFromRows(
    rows,
    columns.map((name) => ({ name, typeName: "" })),
  );
  return formatCompactCsv(result, limit);
}

function csv(rows: readonly QueryRow[], columns: readonly string[], limit: number): string {
  return csvTable(rows, columns, limit).text;
}

/** The command that writes one exact cell. Printed after a colon, unquoted, so a quoted column name is quoted once. */
function exportCommand(ref: string, row: number, column: string): string {
  return `${CLI_NAME} result export ${ref} --row ${String(row)} --column ${column} --output <file>`;
}

function compactionDetail(preview: CellPreview): string {
  const unit = preview.unit === "bytes" ? "bytes" : "characters";
  return [
    ...(preview.truncated
      ? [`${String(preview.shownLength)} of ${String(preview.originalLength)} ${unit}`]
      : []),
    ...(preview.flattened ? ["line breaks and tabs shown as spaces"] : []),
  ].join("; ");
}

function compactedList(items: readonly CompactedItem[]): string {
  return namedList(items.map((item) => `${shellArgument(item.name)} (${compactionDetail(item.preview)})`));
}

/** Name the cells of a `--row` view whose text is not their exact value. */
function printRowCompaction(ref: string, row: number, cells: readonly CompactedCell[]): void {
  if (cells.length === 0) {
    return;
  }
  const single = cells.length === 1 ? cells[0] : undefined;
  const pronoun = single === undefined ? "one" : "it";
  const column = single === undefined ? "<col>" : shellArgument(single.column);
  // A cell window flattens line breaks too, so only a cut is worth reading there.
  const read = cells.some((cell) => cell.preview.truncated)
    ? `add --column ${column} to read ${pronoun} with --offset and --length, or `
    : "";
  const list = compactedList(cells.map((cell) => ({ name: cell.column, preview: cell.preview })));
  printNotice(
    `compacted ${String(cells.length)} cell(s) of row ${String(row)}: ${list}; ` +
      `${read}write ${pronoun} exactly with: ${exportCommand(ref, row, column)}`,
  );
}

/** Name the JSON values of a `--path` view whose text is not their exact value. */
function printPathCompaction(
  ref: string,
  cell: SelectedResultCell,
  length: number,
  values: readonly CompactedItem[],
): void {
  if (values.length === 0) {
    return;
  }
  const raise = length < MAX_CELL_LIMIT && values.some((value) => value.preview.truncated)
    ? `raise --length (at most ${String(MAX_CELL_LIMIT)}) to see more, or `
    : "";
  printNotice(
    `compacted ${String(values.length)} JSON value(s): ${compactedList(values)}; ${raise}` +
      `write the whole cell exactly with: ${exportCommand(ref, cell.row, shellArgument(cell.column))}`,
  );
}

/** What a cell window leaves out of the value, or `undefined` when it shows all of it exactly. */
function windowNote(
  ref: string,
  cell: SelectedResultCell,
  window: CellWindow,
  length: number,
  flattened: boolean,
): string | undefined {
  const unit = window.type === "binary" ? "bytes" : "characters";
  if (window.offset > 0 && window.offset >= window.originalLength) {
    return (
      `offset ${String(window.offset)} is past the end of the value, which is ` +
      `${String(window.originalLength)} ${unit} long`
    );
  }
  const command = exportCommand(ref, cell.row, shellArgument(cell.column));
  const shown = Math.min(length, window.originalLength - window.offset);
  if (window.offset + shown < window.originalLength) {
    return (
      `showing ${String(shown)} of ${String(window.originalLength)} ${unit} from offset ` +
      `${String(window.offset)}${flattened ? ", with line breaks and tabs as spaces" : ""}; ` +
      `page with --offset and --length, or write the exact value with: ${command}`
    );
  }
  return flattened
    ? `VALUE shows line breaks and tabs as spaces; write the exact value with: ${command}`
    : undefined;
}

function showPath(session: ResultSession, cell: SelectedResultCell, path: string, length: number): void {
  const inspected = inspectJsonCell(cell.value, path, length, cell.typeName);
  const rows = inspected.map((row) => ({ PATH: row.path, TYPE: row.type, VALUE: row.value }));
  print(csv(rows, ["PATH", "TYPE", "VALUE"], WHOLE_CELLS));
  const compacted = inspected.flatMap((row) =>
    row.compacted === undefined ? [] : [{ name: row.path, preview: row.compacted }],
  );
  printPathCompaction(session.ref, cell, length, compacted);
}

function showWindow(
  session: ResultSession,
  cell: SelectedResultCell,
  offset: number,
  length: number,
): void {
  const window = readCellWindow(cell.value, offset, length, cell.typeName);
  const table = csvTable(
    [
      {
        ROW: cell.row,
        COLUMN: cell.column,
        TYPE: window.type,
        ORIGINAL_LENGTH: window.originalLength,
        OFFSET: window.offset,
        VALUE: window.value,
      },
    ],
    ["ROW", "COLUMN", "TYPE", "ORIGINAL_LENGTH", "OFFSET", "VALUE"],
    WHOLE_CELLS,
  );
  print(table.text);
  const flattened = table.compactedCells.some((item) => item.column === "VALUE" && item.preview.flattened);
  const note = windowNote(session.ref, cell, window, length, flattened);
  if (note !== undefined) {
    printNotice(note);
  }
}

async function runShow(ref: string, options: ShowOptions): Promise<void> {
  const session = await readResultSession(savedRef(ref));
  const length = boundedLength(options.length);
  if (options.row === undefined) {
    if (
      options.column !== undefined ||
      options.path !== undefined ||
      options.offset !== undefined
    ) {
      throw new CfHanaError("CONFIG", "--column, --path, and --offset require --row");
    }
    print(summaryCsv(session));
    return;
  }
  if (options.column === undefined) {
    if (options.path !== undefined || options.offset !== undefined) {
      throw new CfHanaError("CONFIG", "--path and --offset require --column");
    }
    const row = selectResultRow(session, options.row);
    const compact = formatCompactCsv(resultFromRows([row], session.result.columns), length);
    print(compact.text);
    printRowCompaction(session.ref, options.row, compact.compactedCells);
    return;
  }
  const selected = selectResultCell(session, options.row, options.column);
  if (options.path !== undefined) {
    showPath(session, selected, options.path, length);
    return;
  }
  showWindow(session, selected, nonNegative("--offset", options.offset), length);
}

/** TRUNCATED_CELLS counts the cells the query's compact output compacted, at the cell limit it used. */
function summaryCsv(session: ResultSession): string {
  const compact = formatCompactCsv(session.result, session.cellLimit);
  return csv(
    [
      {
        REF: session.ref,
        ROWS: session.result.rowCount,
        COLUMNS: session.result.columns.length,
        ROW_TRUNCATED: session.result.truncated,
        TRUNCATED_CELLS: compact.truncatedCells,
        EXPIRES_AT: session.expiresAt,
      },
    ],
    ["REF", "ROWS", "COLUMNS", "ROW_TRUNCATED", "TRUNCATED_CELLS", "EXPIRES_AT"],
    WHOLE_CELLS,
  );
}

async function runSearch(ref: string, text: string, options: SearchOptions): Promise<void> {
  const session = await readResultSession(savedRef(ref));
  const length = boundedLength(options.length);
  const limit = positive("--limit", options.limit, DEFAULT_RESULT_SEARCH_LIMIT);
  // One match past the limit tells whether the limit hid anything.
  const found = searchResultSession(session, text, {
    limit: Math.min(limit + 1, Number.MAX_SAFE_INTEGER),
    previewLength: length,
    ...(options.row === undefined ? {} : { row: options.row }),
    ...(options.column === undefined ? {} : { column: options.column }),
  });
  const matches = found.slice(0, limit);
  const rows = matches.map((match) => ({
    ROW: match.row,
    COLUMN: match.column,
    OFFSET: match.offset ?? null,
    PATH: match.path,
    PREVIEW: match.preview,
  }));
  print(csv(rows, ["ROW", "COLUMN", "OFFSET", "PATH", "PREVIEW"], WHOLE_CELLS));
  if (found.length > limit) {
    printNotice(`showing the first ${String(limit)} match(es); raise --limit to see more`);
  }
}

function cellExportValue(value: SqlParam, typeName?: string): string | Buffer {
  if (Buffer.isBuffer(value)) {
    return isTextLobType(typeName) ? value.toString("utf8") : value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value === null) {
    return "";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  return value.toString();
}

/** The system error without the path it names, which can be the temporary file; the message names the output path. */
function writeError(path: string, error: unknown, step: string): CfHanaError {
  return new CfHanaError("CONFIG", `Could not write ${path}: ${systemErrorText(error)} (${step})`, { cause: error });
}

async function writeStep<T>(path: string, step: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw writeError(path, error, step);
  }
}

/** What an output path holds: nothing yet, a regular file or a directory (through any symlinks), or anything else. */
async function outputKind(path: string): Promise<"absent" | "file" | "directory" | "other"> {
  let stats: Stats;
  try {
    stats = await stat(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return "absent";
    }
    throw writeError(path, error, "while checking what is at that path");
  }
  if (stats.isFile()) {
    return "file";
  }
  return stats.isDirectory() ? "directory" : "other";
}

/** Names that open this process's own stdout or stderr. */
const STANDARD_STREAM_PATHS: ReadonlyMap<string, 1 | 2> = new Map([
  ["/dev/stdout", 1],
  ["/dev/fd/1", 1],
  ["/proc/self/fd/1", 1],
  ["/dev/stderr", 2],
  ["/dev/fd/2", 2],
  ["/proc/self/fd/2", 2],
]);

function sameFile(stats: Stats, fd: number): boolean {
  try {
    const stream = fstatSync(fd);
    return stream.dev === stats.dev && stream.ino === stats.ino;
  } catch {
    return false;
  }
}

/**
 * The standard stream `path` writes to: one named directly, or a regular file
 * that stdout or stderr is redirected to. Such a target must be written
 * through the stream itself; replacing the file would drop everything else
 * the redirect collects, and reopening it would truncate an appending one.
 */
async function standardStreamOf(path: string): Promise<1 | 2 | undefined> {
  const named = STANDARD_STREAM_PATHS.get(path);
  if (named !== undefined) {
    return named;
  }
  let stats: Stats;
  try {
    stats = await stat(path);
  } catch {
    return undefined;
  }
  if (!stats.isFile()) {
    return undefined;
  }
  if (sameFile(stats, 1)) {
    return 1;
  }
  return sameFile(stats, 2) ? 2 : undefined;
}

async function writeToStream(fd: 1 | 2, data: string | Buffer): Promise<void> {
  const stream = fd === 1 ? process.stdout : process.stderr;
  await new Promise<void>((resolve, reject) => {
    stream.write(data, (error) => {
      if (error === null || error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // The write already failed, and that failure is the one worth reporting.
  }
}

/**
 * Write an exported cell 0600 whether or not the file exists: `writeFile`'s
 * `mode` applies only to a file it creates, so an existing 0644 file stayed
 * 0644. A 0600 file written beside the target and renamed over it also never
 * leaves a half-written value. This process's own stdout or stderr, also when
 * redirected to a file, is written through the stream, and another device or
 * pipe, which has no mode of its own to make private, is written to directly.
 */
async function writePrivateFile(path: string, data: string | Buffer): Promise<void> {
  const stream = await standardStreamOf(path);
  if (stream !== undefined) {
    await writeStep(path, "while writing to it", () => writeToStream(stream, data));
    return;
  }
  const kind = await outputKind(path);
  if (kind === "directory") {
    throw new CfHanaError("CONFIG", `Could not write ${path}: it is a directory; give the path of a file to write`);
  }
  if (kind === "other") {
    await writeStep(path, "while writing to it", () => writeFile(path, data));
    return;
  }
  // Resolved, so a symlink keeps pointing at the file it names, as before.
  const target = kind === "file" ? await writeStep(path, "while resolving the path", () => realpath(path)) : path;
  const directory = dirname(target);
  // A fixed-length name: one built from the target's could pass the file name length limit.
  const temporary = join(directory, `.${CLI_NAME}-export.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
  } catch (error) {
    // EEXIST: the name was already taken, so the file there is not this write's to remove.
    if (errnoCode(error) !== "EEXIST") {
      await removeQuietly(temporary);
    }
    throw writeError(path, error, `while writing a temporary file in ${directory}`);
  }
  try {
    await rename(temporary, target);
  } catch (error) {
    await removeQuietly(temporary);
    throw writeError(path, error, `while moving the temporary file over ${target}`);
  }
}

async function runExport(ref: string, options: ExportOptions): Promise<void> {
  if (options.row === undefined || options.column === undefined) {
    throw new CfHanaError("CONFIG", "result export requires --row and --column");
  }
  if (options.output === undefined || options.output.trim().length === 0) {
    throw new CfHanaError("CONFIG", "result export requires --output");
  }
  const session = await readResultSession(savedRef(ref));
  const selected = selectResultCell(session, options.row, options.column);
  await writePrivateFile(options.output, cellExportValue(selected.value, selected.typeName));
  print(`wrote=${options.output}`);
  if (selected.value === null) {
    printNotice(
      `row ${String(selected.row)} column ${shellArgument(selected.column)} is NULL; wrote an empty file`,
    );
  }
}

/** Newest first, as the store lists them. CREATED_AT comes last, so every earlier column keeps its position. */
async function runList(): Promise<void> {
  const summaries = await listResultSessions();
  const rows = summaries.map((summary) => ({
    REF: summary.ref,
    ROWS: summary.rowCount,
    COLUMNS: summary.columnCount,
    ROW_TRUNCATED: summary.truncated,
    EXPIRES_AT: summary.expiresAt,
    CREATED_AT: summary.createdAt,
  }));
  print(csv(rows, ["REF", "ROWS", "COLUMNS", "ROW_TRUNCATED", "EXPIRES_AT", "CREATED_AT"], DEFAULT_CELL_LIMIT));
}

async function runPrune(): Promise<void> {
  const outcome = await pruneResultSessions();
  print(`removed=${String(outcome.removed)}`);
  // Kept off stdout so `removed=N` stays the single machine-readable line.
  if (outcome.retainedRefs.length > 0) {
    // Name the refs: a retained session is omitted from `result list` and only
    // `result clear` removes one, so the ref is the only way a user can find the file.
    printNotice(
      `${String(outcome.retainedRefs.length)} saved result(s) were left in place because this version ` +
        `could not read them: ${outcome.retainedRefs.join(", ")}`,
    );
  }
  if (outcome.failed > 0) {
    printNotice(`${String(outcome.failed)} expired saved result(s) could not be deleted; check directory permissions`);
    // The only machine-readable health signal this store has. Reporting a
    // partial sweep as success meant `if <cli> result prune; then ...` could
    // never detect a store it had failed to clean.
    process.exitCode = 1;
  }
}

/** Like prune: `removed=N` on stdout, what could not be removed on stderr, and a non-zero exit when anything was. */
async function runClear(): Promise<void> {
  const outcome = await clearResultSessions();
  print(`removed=${String(outcome.removed)}`);
  if (outcome.failures.length === 0) {
    return;
  }
  const failures = namedList(outcome.failures.map((failure) => `${failure.path} (${failure.message})`));
  printNotice(`${String(outcome.failures.length)} saved result(s) could not be removed: ${failures}`);
  process.exitCode = 1;
}

export function registerResultCommands(program: Command): void {
  const result = program.command("result").description("inspect saved query refs");
  result
    .command("show <ref>")
    .description("show a saved result, row, cell, or JSON path")
    .option("--row <n>", "one-based result row", integerOption("--row"))
    .option("--column <name>", "exact column name")
    .option("--offset <n>", "text code-point or binary byte offset", integerOption("--offset"))
    .option("--length <n>", "maximum characters or bytes to print", integerOption("--length"))
    .option("--path <pointer>", "JSON Pointer inside a saved text cell")
    .action(async (ref: string, _options: unknown, command: Command) => {
      await runShow(ref, command.opts<ShowOptions>());
    });
  result
    .command("search <ref> <text>")
    .description("search saved text and JSON values")
    .option("--row <n>", "one-based result row", integerOption("--row"))
    .option("--column <name>", "exact column name")
    .option(
      "--limit <n>",
      `maximum matches to print (default ${String(DEFAULT_RESULT_SEARCH_LIMIT)})`,
      integerOption("--limit"),
    )
    .option("--length <n>", "maximum preview characters", integerOption("--length"))
    .action(async (ref: string, text: string, _options: unknown, command: Command) => {
      await runSearch(ref, text, command.opts<SearchOptions>());
    });
  result
    .command("export <ref>")
    .description("write one exact saved cell to a file")
    .requiredOption("--output <path>", "output file path")
    .option("--row <n>", "one-based result row", integerOption("--row"))
    .option("--column <name>", "exact column name")
    .action(async (ref: string, _options: unknown, command: Command) => {
      await runExport(ref, command.opts<ExportOptions>());
    });
  result.command("list").description("list active saved refs").action(async () => {
    await runList();
  });
  result.command("prune").description("remove expired saved refs").action(async () => {
    await runPrune();
  });
  result.command("clear").description("remove all saved refs").action(async () => {
    await runClear();
  });
}
