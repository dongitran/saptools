import { shellArgument } from "./cli-options.js";
import { CfHanaError } from "./errors.js";
import { isTextLobType } from "./lob.js";
import { rowCell } from "./result-normalize.js";
import { isCompacted, previewCell, scalarText } from "./result-preview.js";
import type { CellPreview } from "./result-preview.js";
import type { ResultSession } from "./result-store.js";
import type { QueryResultColumn, QueryRow, SqlParam } from "./types.js";

export interface SelectedResultCell {
  readonly row: number;
  readonly column: string;
  readonly typeName: string;
  readonly value: SqlParam;
}

export interface CellWindow {
  readonly type: "text" | "binary" | "scalar";
  readonly originalLength: number;
  readonly offset: number;
  readonly value: string;
}

export interface JsonInspectionRow {
  readonly path: string;
  readonly type: string;
  readonly value: string;
  /** The preview `value` came from, present only when it is not the exact JSON string. */
  readonly compacted?: CellPreview;
}

export interface ResultSearchOptions {
  readonly row?: number;
  readonly column?: string;
  readonly limit: number;
  readonly previewLength?: number;
}

export interface ResultSearchMatch {
  readonly row: number;
  readonly column: string;
  /** Code points before the match, as `readCellWindow` (and `result show --offset`) counts them. */
  readonly offset?: number;
  readonly path: string;
  readonly preview: string;
}

/** How many column names a "not found" error lists before it only counts the rest. */
const MAX_NAMED_COLUMNS = 10;

/** `name` is the CLI option the value came from, so the error names what to change. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CfHanaError("CONFIG", `${name} must be a positive safe integer; received ${String(value)}`);
  }
}

function rowRange(rowCount: number): string {
  if (rowCount === 0) {
    return "the saved result has no rows";
  }
  return rowCount === 1 ? "--row takes 1" : `--row takes 1 to ${String(rowCount)}`;
}

/** Select one saved result row using one-based numbering. */
export function selectResultRow(session: ResultSession, rowNumber: number): QueryRow {
  assertPositiveInteger("--row", rowNumber);
  const row = session.result.rows[rowNumber - 1];
  if (row === undefined) {
    throw new CfHanaError(
      "QUERY",
      `Saved result row ${String(rowNumber)} not found; ${rowRange(session.result.rows.length)}`,
    );
  }
  return row;
}

function columnChoices(session: ResultSession): string {
  const names = session.result.columns.map((column) => shellArgument(column.name));
  const listed = names.slice(0, MAX_NAMED_COLUMNS).join(", ");
  const unlisted = names.length - MAX_NAMED_COLUMNS;
  return unlisted > 0 ? `${listed}, and ${String(unlisted)} more` : listed;
}

function selectResultColumn(session: ResultSession, columnName: string): QueryResultColumn {
  const column = session.result.columns.find((item) => item.name === columnName);
  if (column === undefined) {
    throw new CfHanaError(
      "QUERY",
      `Saved result column "${columnName}" not found; --column is case-sensitive and takes one of: ${columnChoices(session)}`,
    );
  }
  return column;
}

/** Select one exact saved cell by its case-sensitive SQL display name. */
export function selectResultCell(
  session: ResultSession,
  rowNumber: number,
  columnName: string,
): SelectedResultCell {
  const row = selectResultRow(session, rowNumber);
  const column = selectResultColumn(session, columnName);
  return {
    row: rowNumber,
    column: column.name,
    typeName: column.typeName,
    value: rowCell(row, column.name),
  };
}

function textRange(value: string, offset: number, length: number): CellWindow {
  let index = 0;
  let selected = "";
  for (const char of value) {
    if (index >= offset && index < offset + length) {
      selected += char;
    }
    index += 1;
  }
  return { type: "text", originalLength: index, offset, value: selected };
}

/** Read a bounded range from an exact saved cell. */
export function readCellWindow(
  value: SqlParam,
  offset: number,
  length: number,
  typeName?: string,
): CellWindow {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CfHanaError("CONFIG", `--offset must be a non-negative safe integer; received ${String(offset)}`);
  }
  assertPositiveInteger("--length", length);
  if (Buffer.isBuffer(value)) {
    if (isTextLobType(typeName)) {
      return textRange(value.toString("utf8"), offset, length);
    }
    return {
      type: "binary",
      originalLength: value.length,
      offset,
      value: `0x${value.subarray(offset, offset + length).toString("hex")}`,
    };
  }
  if (typeof value === "string") {
    return textRange(value, offset, length);
  }
  const text = previewCell(value, Number.MAX_SAFE_INTEGER).text;
  const window = textRange(text, offset, length);
  return { ...window, type: "scalar" };
}

/** RFC 6901 array indexes: `0`, or digits without a leading zero. */
const ARRAY_INDEX_TOKEN = /^(?:0|[1-9]\d*)$/;

function decodePointerToken(token: string): string {
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

/** The pointer `--path` took. A `~` must be followed by `0` or `1` in the whole pointer exactly when in each token. */
function pointerTokens(pointer: string): readonly string[] {
  if (pointer === "") {
    return [];
  }
  if (!pointer.startsWith("/")) {
    throw new CfHanaError(
      "CONFIG",
      `--path must be a JSON Pointer that is empty or starts with "/"; received ${JSON.stringify(pointer)}`,
    );
  }
  if (/~(?:[^01]|$)/.test(pointer)) {
    throw new CfHanaError(
      "CONFIG",
      `--path ${JSON.stringify(pointer)} is not a valid JSON Pointer: "~" must be followed by "0" or "1"`,
    );
  }
  return pointer.slice(1).split("/").map(decodePointerToken);
}

function pointerNotFound(pointer: string): CfHanaError {
  // RFC 6901: "/" is the member whose key is "", not the root - an easy slip.
  const rootHint =
    pointer === "/"
      ? '; "/" names the member with an empty key - use an empty --path "" for the whole document'
      : "";
  return new CfHanaError("QUERY", `JSON Pointer path "${pointer}" not found${rootHint}`);
}

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One step of a pointer. Only own members count: `in` also finds inherited
 * ones such as `constructor`, and `Number()` reads `0x1`, `1e0`, ` 1` and `""`
 * as indexes.
 */
function pointerChild(current: unknown, token: string, pointer: string): unknown {
  if (Array.isArray(current)) {
    const items: readonly unknown[] = current;
    if (!ARRAY_INDEX_TOKEN.test(token) || Number(token) >= items.length) {
      throw pointerNotFound(pointer);
    }
    return items[Number(token)];
  }
  if (isJsonObject(current) && Object.hasOwn(current, token)) {
    return current[token];
  }
  throw pointerNotFound(pointer);
}

function resolvePointer(root: unknown, pointer: string): unknown {
  let current = root;
  for (const token of pointerTokens(pointer)) {
    current = pointerChild(current, token, pointer);
  }
  return current;
}

function escapePointerToken(token: string): string {
  return token.replaceAll("~", "~0").replaceAll("/", "~1");
}

function jsonType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function jsonValueText(value: unknown): string {
  if (Array.isArray(value)) {
    return `items=${String(value.length)}`;
  }
  if (typeof value === "object" && value !== null) {
    return `keys=${String(Object.keys(value).length)}`;
  }
  return jsonSearchText(value);
}

function jsonSearchText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null) {
    return "null";
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

function jsonPreviewText(value: unknown, limit: number): string {
  return typeof value === "string" ? previewCell(value, limit).text : jsonValueText(value);
}

function inspectionRow(path: string, value: unknown, limit: number): JsonInspectionRow {
  if (typeof value !== "string") {
    return { path, type: jsonType(value), value: jsonValueText(value) };
  }
  const preview = previewCell(value, limit);
  const row = { path, type: "string", value: preview.text };
  return isCompacted(preview) ? { ...row, compacted: preview } : row;
}

/**
 * Resolve a JSON Pointer and describe the selected value or its immediate
 * children. CLOB/NCLOB cells arrive from the driver as UTF-8 bytes, so they are
 * decoded with the column type, exactly like `readCellWindow` and search.
 */
export function inspectJsonCell(
  value: SqlParam,
  pointer: string,
  limit: number,
  typeName?: string,
): readonly JsonInspectionRow[] {
  const text = Buffer.isBuffer(value) && isTextLobType(typeName) ? value.toString("utf8") : value;
  if (typeof text !== "string") {
    throw new CfHanaError("QUERY", "JSON Pointer requires a text cell");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new CfHanaError("QUERY", "Saved result cell does not contain valid JSON", {
      cause: error,
    });
  }
  const selected = resolvePointer(parsed, pointer);
  if (Array.isArray(selected)) {
    return selected.map((item, index) =>
      inspectionRow(`${pointer}/${String(index)}`, item, limit),
    );
  }
  if (typeof selected === "object" && selected !== null) {
    return Object.entries(selected).map(([key, item]) =>
      inspectionRow(`${pointer}/${escapePointerToken(key)}`, item, limit),
    );
  }
  return [inspectionRow(pointer, selected, limit)];
}

/** Regular-expression syntax characters, escaped so that the search text only matches itself. */
const PATTERN_SYNTAX = /[\\^$.*+?()[\]{}|/]/g;
/** Code points of context a search preview shows before its match. */
const PREVIEW_CONTEXT = 32;

interface TermMatcher {
  readonly contains: RegExp;
  /** Global, for `matchAll`, which copies it, so no `lastIndex` is ever shared. */
  readonly everywhere: RegExp;
}

/**
 * Case-insensitive matching on the text itself. Matching a lower-cased copy
 * shifts every later offset wherever lower-casing changes the length ("İ"
 * becomes two code units); with the `u` flag, `i` compares code points by
 * Unicode simple case folding, which maps each to exactly one.
 */
function termMatcher(term: string): TermMatcher {
  const source = term.replace(PATTERN_SYNTAX, "\\$&");
  return { contains: new RegExp(source, "iu"), everywhere: new RegExp(source, "giu") };
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** Whether the UTF-16 unit at `index` ends a surrogate pair, which string iteration counts as one code point. */
function endsPair(text: string, index: number): boolean {
  return index > 0 && isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1));
}

/** Code points between two code-point boundaries, counted as `for...of` (and so `readCellWindow`) counts them. */
function codePointsBetween(text: string, start: number, end: number): number {
  let count = 0;
  for (let index = start; index < end; index += 1) {
    if (!endsPair(text, index)) {
      count += 1;
    }
  }
  return count;
}

function advanceCodePoints(text: string, start: number, count: number): number {
  let index = start;
  for (let step = 0; step < count && index < text.length; step += 1) {
    index += endsPair(text, index + 1) ? 2 : 1;
  }
  return index;
}

function retreatCodePoints(text: string, end: number, count: number): number {
  let index = end;
  for (let step = 0; step < count && index > 0; step += 1) {
    index -= endsPair(text, index - 1) ? 2 : 1;
  }
  return index;
}

function searchPreview(text: string, matchIndex: number, length: number): string {
  const start = retreatCodePoints(text, matchIndex, PREVIEW_CONTEXT);
  return text.slice(start, advanceCodePoints(text, start, length)).replaceAll(/[\r\n\t]/g, " ");
}

function plainTextMatches(
  text: string,
  matcher: TermMatcher,
  row: number,
  column: string,
  limit: number,
  previewLength: number,
): readonly ResultSearchMatch[] {
  const matches: ResultSearchMatch[] = [];
  let index = 0;
  let offset = 0;
  for (const found of text.matchAll(matcher.everywhere)) {
    offset += codePointsBetween(text, index, found.index);
    index = found.index;
    matches.push({ row, column, offset, path: "", preview: searchPreview(text, index, previewLength) });
    if (matches.length >= limit) {
      break;
    }
  }
  return matches;
}

function jsonSearchMatches(
  root: unknown,
  matcher: TermMatcher,
  row: number,
  column: string,
  limit: number,
  previewLength: number,
): readonly ResultSearchMatch[] {
  const matches: ResultSearchMatch[] = [];
  // A member whose key matched is already reported with its value as preview.
  const keyMatchedPaths = new Set<string>();
  const stack: { readonly path: string; readonly value: unknown }[] = [
    { path: "", value: root },
  ];
  while (stack.length > 0 && matches.length < limit) {
    const entry = stack.pop();
    if (entry === undefined) {
      break;
    }
    if (typeof entry.value === "object" && entry.value !== null) {
      const entries = Array.isArray(entry.value)
        ? entry.value.map((item, index) => [String(index), item] as const)
        : Object.entries(entry.value);
      for (const [key, value] of entries.reverse()) {
        const path = `${entry.path}/${escapePointerToken(key)}`;
        if (matcher.contains.test(key)) {
          keyMatchedPaths.add(path);
          matches.push({ row, column, path, preview: jsonPreviewText(value, previewLength) });
          if (matches.length >= limit) {
            break;
          }
        }
        stack.push({ path, value });
      }
      continue;
    }
    const text = jsonSearchText(entry.value);
    if (!keyMatchedPaths.has(entry.path) && matcher.contains.test(text)) {
      matches.push({ row, column, path: entry.path, preview: jsonPreviewText(text, previewLength) });
    }
  }
  return matches;
}

/** The text search looks in: text and text LOB cells as they are, other non-binary cells as they print. */
function searchableText(value: SqlParam, typeName: string | undefined): string | undefined {
  if (value === null) {
    return undefined;
  }
  if (Buffer.isBuffer(value)) {
    return isTextLobType(typeName) ? value.toString("utf8") : undefined;
  }
  return typeof value === "string" ? value : scalarText(value);
}

function searchCell(
  value: SqlParam,
  matcher: TermMatcher,
  row: number,
  column: string,
  typeName: string | undefined,
  limit: number,
  previewLength: number,
): readonly ResultSearchMatch[] {
  const text = searchableText(value, typeName);
  if (text === undefined) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      return jsonSearchMatches(parsed, matcher, row, column, limit, previewLength);
    }
  } catch {
    // Non-JSON text is searched literally below.
  }
  return plainTextMatches(text, matcher, row, column, limit, previewLength);
}

/**
 * Search saved text, JSON and printed scalar values, never binary cells. A
 * plain-text match reports the code-point offset `result show --offset` takes.
 */
export function searchResultSession(
  session: ResultSession,
  searchTerm: string,
  options: ResultSearchOptions,
): readonly ResultSearchMatch[] {
  assertPositiveInteger("--limit", options.limit);
  const term = searchTerm.trim();
  if (term.length === 0) {
    throw new CfHanaError("CONFIG", "search text must not be empty");
  }
  const matcher = termMatcher(term);
  const previewLength = options.previewLength ?? 128;
  assertPositiveInteger("--length", previewLength);
  const rows = options.row === undefined
    ? session.result.rows.map((row, index) => ({ row, rowNumber: index + 1 }))
    : [{ row: selectResultRow(session, options.row), rowNumber: options.row }];
  const columns = options.column === undefined
    ? session.result.columns
    : [selectResultColumn(session, options.column)];
  const matches: ResultSearchMatch[] = [];
  for (const item of rows) {
    for (const column of columns) {
      const remaining = options.limit - matches.length;
      matches.push(
        ...searchCell(
          rowCell(item.row, column.name),
          matcher,
          item.rowNumber,
          column.name,
          column.typeName,
          remaining,
          previewLength,
        ),
      );
      if (matches.length >= options.limit) {
        return matches;
      }
    }
  }
  return matches;
}
