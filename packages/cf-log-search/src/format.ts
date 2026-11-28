import type { OutputFormat } from "./types.js";

export type OutputRow = Readonly<Record<string, unknown>>;

/** Wide enough for a stack-trace line, narrow enough that one huge message cannot push every other column off screen. */
const MAX_TABLE_CELL_CHARS = 200;
const PRINTABLE_ASCII = /^[ -~]*$/;
const GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" });

/** C0 controls other than tab, line feed and carriage return, then DEL and the C1 range: what a terminal can act on. */
function isUnsafeControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f);
}

/**
 * Log text comes from applications and can carry terminal control sequences
 * (colour codes, cursor moves, a window-title change); printed raw they act on
 * the reader's terminal instead of being read. Each one is written as a
 * `\uXXXX` escape — also valid inside a JSON string — and everything else is
 * kept.
 */
export function escapeControlCharacters(text: string): string {
  if (PRINTABLE_ASCII.test(text)) {
    return text;
  }
  let escaped = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    escaped += isUnsafeControl(code) ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return escaped;
}

interface CellPiece {
  readonly text: string;
  readonly width: number;
}

/** One character as a table shows it: itself, or the escape for a line break, a tab or a control character. */
function tablePiece(grapheme: string): CellPiece {
  const shown = escapeControlCharacters(grapheme).replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
  return { text: shown, width: shown === grapheme ? 1 : shown.length };
}

/**
 * One table row stays one line, and a long cell is cut between characters as
 * the reader sees them — never inside an emoji, an accented letter or an
 * escape such as `\u001b`.
 */
function tableCellText(text: string): string {
  if (PRINTABLE_ASCII.test(text) && text.length <= MAX_TABLE_CELL_CHARS) {
    return text;
  }
  const pieces: CellPiece[] = [];
  let width = 0;
  for (const { segment } of GRAPHEMES.segment(text)) {
    const piece = tablePiece(segment);
    pieces.push(piece);
    width += piece.width;
    if (width > MAX_TABLE_CELL_CHARS) {
      while (width > MAX_TABLE_CELL_CHARS - 1 && pieces.length > 0) {
        width -= pieces.pop()?.width ?? 0;
      }
      return `${pieces.map((kept) => kept.text).join("")}…`;
    }
  }
  return pieces.map((kept) => kept.text).join("");
}

/** A carriage return not followed by a line feed moves a terminal's cursor back over what was printed. */
function escapeBareCarriageReturns(text: string): string {
  return text.replace(/\r(?!\n)/g, "\\r");
}

function nullForMissing(_key: string, value: unknown): unknown {
  return value === undefined ? null : value;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number" || typeof value === "string") {
    return String(value);
  }
  return JSON.stringify(value);
}

function csvEscape(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function collectColumns(rows: readonly OutputRow[]): string[] {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return columns;
}

/** Render rows as an aligned ASCII table. */
export function formatTable(rows: readonly OutputRow[]): string {
  if (rows.length === 0) {
    return "(no rows)";
  }
  const columns = collectColumns(rows);
  const cellRows = rows.map((row) => columns.map((column) => tableCellText(cellText(row[column]))));
  const widths = columns.map((column, index) =>
    cellRows.reduce((max, cells) => Math.max(max, (cells[index] ?? "").length), column.length),
  );
  const renderRow = (cells: readonly string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join(" | ");
  const separator = widths.map((width) => "-".repeat(width)).join("-+-");
  return [renderRow(columns), separator, ...cellRows.map(renderRow)].join("\n");
}

/**
 * Render rows as pretty-printed, lossless JSON. A missing value is written as
 * `null` rather than dropped, so every row carries the same keys.
 * `JSON.stringify` escapes C0 controls itself but leaves DEL and C1 raw.
 */
export function formatJson(rows: readonly OutputRow[]): string {
  return escapeControlCharacters(JSON.stringify(rows, nullForMissing, 2));
}

/** Render a single column's values as a bare JSON array; falls back to {@link formatJson} otherwise. */
export function formatJsonCompact(rows: readonly OutputRow[], preferredColumn?: string): string {
  const columns = collectColumns(rows);
  const columnName = preferredColumn ?? (columns.length === 1 ? columns[0] : undefined);
  if (columnName === undefined) {
    return formatJson(rows);
  }
  return escapeControlCharacters(
    JSON.stringify(
      rows.map((row) => row[columnName] ?? null),
      null,
      2,
    ),
  );
}

/** Render rows as RFC 4180 CSV. */
export function formatCsv(rows: readonly OutputRow[]): string {
  const columns = collectColumns(rows);
  const csvText = (text: string): string => csvEscape(escapeBareCarriageReturns(escapeControlCharacters(text)));
  const lines = [columns.map(csvText).join(",")];
  for (const row of rows) {
    lines.push(columns.map((column) => csvText(cellText(row[column]))).join(","));
  }
  return lines.join("\r\n");
}

/** Render rows in the requested output format. */
export function formatResult(rows: readonly OutputRow[], format: OutputFormat, compactColumn?: string): string {
  switch (format) {
    case "table":
      return formatTable(rows);
    case "json":
      return formatJson(rows);
    case "json-compact":
      return formatJsonCompact(rows, compactColumn);
    case "csv":
      return formatCsv(rows);
  }
}
