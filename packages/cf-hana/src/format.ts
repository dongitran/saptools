import { isTextLobType } from "./lob.js";
import { rowCell } from "./result-normalize.js";
import { isCompacted, previewCell } from "./result-preview.js";
import type { CellPreview } from "./result-preview.js";
import type {
  OutputFormat,
  QueryResult,
  QueryResultColumn,
  QueryRow,
  SqlParam,
} from "./types.js";

type JsonCell = string | number | boolean | null;

function cellText(value: SqlParam, nullText: string, column?: QueryResultColumn): string {
  if (value === null) {
    return nullText;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return isTextLobType(column?.typeName)
      ? value.toString("utf8")
      : `0x${value.toString("hex")}`;
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  return typeof value === "number" ? value.toString() : value;
}

function serializeCell(value: SqlParam, column?: QueryResultColumn): JsonCell {
  if (value === null) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return isTextLobType(column?.typeName)
      ? value.toString("utf8")
      : `0x${value.toString("hex")}`;
  }
  return value;
}

function csvEscape(text: string): string {
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * One CSV record from escaped fields. A record of a single empty field would
 * be an empty line, which CSV readers skip as no record at all, so a row
 * would silently vanish; it is written as `""` instead.
 */
function csvRecord(fields: readonly string[]): string {
  return fields.length === 1 && fields[0] === "" ? '""' : fields.join(",");
}

/** One cell whose compact text is not its exact value. */
export interface CompactedCell {
  /** One-based row number within the formatted result. */
  readonly row: number;
  readonly column: string;
  readonly preview: CellPreview;
}

export interface CompactCsv {
  readonly text: string;
  /**
   * How many cells the text does not show exactly: cut to the cell limit, or
   * with a line break or tab shown as a space. Either way only a saved result
   * still holds the exact value.
   */
  readonly truncatedCells: number;
  /** Those cells, in output order. */
  readonly compactedCells: readonly CompactedCell[];
}

/** Render a result as an aligned ASCII table. */
export function formatTable(result: QueryResult): string {
  if (result.columns.length === 0) {
    return `(${String(result.rowCount)} row(s) affected)`;
  }

  const headers = result.columns.map((column) => column.name);
  const rows = result.rows.map((row) =>
    result.columns.map((column) => cellText(rowCell(row, column.name), "NULL", column)),
  );
  const widths = headers.map((header, index) => {
    const widest = rows.reduce(
      (max, cells) => Math.max(max, (cells[index] ?? "").length),
      header.length,
    );
    return widest;
  });

  const renderRow = (cells: readonly string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join(" | ");
  const separator = widths.map((width) => "-".repeat(width)).join("-+-");
  const body = rows.map((cells) => renderRow(cells));

  return [renderRow(headers), separator, ...body].join("\n");
}

/** The first column of each name, in column order. */
function columnsByName(columns: readonly QueryResultColumn[]): ReadonlyMap<string, QueryResultColumn> {
  const byName = new Map<string, QueryResultColumn>();
  for (const column of columns) {
    if (!byName.has(column.name)) {
      byName.set(column.name, column);
    }
  }
  return byName;
}

/** The listed columns, then any other member the row holds, so no value is dropped. */
function jsonMemberNames(row: QueryRow, columns: ReadonlyMap<string, QueryResultColumn>): readonly string[] {
  const extra = Object.keys(row).filter((name) => !columns.has(name));
  return [...columns.keys(), ...extra];
}

function jsonRow(row: QueryRow, columns: ReadonlyMap<string, QueryResultColumn>): string {
  const members = jsonMemberNames(row, columns).map((name) => {
    const value = JSON.stringify(serializeCell(rowCell(row, name), columns.get(name)));
    return `    ${JSON.stringify(name)}: ${value}`;
  });
  return members.length === 0 ? "{}" : `{\n${members.join(",\n")}\n  }`;
}

/**
 * Render a result's rows as pretty-printed JSON, laid out exactly as
 * `JSON.stringify(rows, null, 2)` would be. Each row is written member by
 * member in column order instead: an object lists integer-like keys such as
 * `"2"` before every other key, and a key named `__proto__` cannot be set on
 * an ordinary object by assignment at all.
 */
export function formatJson(result: QueryResult): string {
  if (result.rows.length === 0) {
    return "[]";
  }
  const columns = columnsByName(result.columns);
  const rows = result.rows.map((row) => `  ${jsonRow(row, columns)}`);
  return `[\n${rows.join(",\n")}\n]`;
}

function formatJsonCompact(result: QueryResult, preferredColumn?: string): string {
  const singleColumn = result.columns.length === 1 ? result.columns[0]?.name : void 0;
  const columnName = preferredColumn ?? singleColumn;
  if (columnName === undefined) {
    return formatJson(result);
  }
  const column = result.columns.find((item) => item.name === columnName);
  const values = result.rows.map((row) => serializeCell(rowCell(row, columnName), column));
  return JSON.stringify(values, null, 2);
}

/** Render a result as RFC 4180 CSV. */
export function formatCsv(result: QueryResult): string {
  const headers = result.columns.map((column) => column.name);
  const lines = [headers.map((header) => csvEscape(header)).join(",")];
  for (const row of result.rows) {
    lines.push(
      csvRecord(
        result.columns.map((column) => csvEscape(cellText(rowCell(row, column.name), "", column))),
      ),
    );
  }
  return lines.join("\r\n");
}

/** Render bounded CSV for CLI SELECT output without mutating the source result. */
export function formatCompactCsv(result: QueryResult, cellLimit: number): CompactCsv {
  const headers = result.columns.map((column) => column.name);
  const lines = [headers.map((header) => csvEscape(header)).join(",")];
  const compactedCells: CompactedCell[] = [];
  for (const [index, row] of result.rows.entries()) {
    const cells = result.columns.map((column) => {
      const preview = previewCell(rowCell(row, column.name), cellLimit, column.typeName);
      if (isCompacted(preview)) {
        compactedCells.push({ row: index + 1, column: column.name, preview });
      }
      return csvEscape(preview.text);
    });
    lines.push(csvRecord(cells));
  }
  return { text: lines.join("\r\n"), truncatedCells: compactedCells.length, compactedCells };
}

/** Render a query result in the requested output format. */
export function formatResult(
  result: QueryResult,
  format: OutputFormat,
  compactColumn?: string,
): string {
  switch (format) {
    case "table":
      return formatTable(result);
    case "json":
      return formatJson(result);
    case "json-compact":
      return formatJsonCompact(result, compactColumn);
    case "csv":
      return formatCsv(result);
  }
}
