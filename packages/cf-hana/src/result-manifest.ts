import { CfHanaError } from "./errors.js";
import { createRow, rowCell } from "./result-normalize.js";
import type {
  HanaClientInfo,
  QueryResult,
  QueryResultColumn,
  QueryRow,
  SqlParam,
  StatementKind,
} from "./types.js";

/** The largest absolute millisecond value a `Date` can hold; beyond it, `new Date(v)` is invalid. */
const MAX_DATE_MILLIS = 8_640_000_000_000_000;
/**
 * Base64 as `Buffer.toString("base64")` writes it. `Buffer.from(text, "base64")`
 * never rejects anything: it skips what it cannot decode, so a damaged value
 * would come back as different bytes.
 */
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const STATEMENT_KINDS: ReadonlySet<unknown> = new Set<StatementKind>(["select", "dml", "ddl", "unknown"]);
/**
 * Only their types are checked: earlier versions recorded other values, such as
 * a `credentialSource` of "cache" or "fresh", and nothing reads them back.
 */
const INFO_TEXT_FIELDS = ["selector", "appName", "host", "schema", "role", "driver", "credentialSource"] as const;
const NULL_CELL: StoredCell = { kind: "null" };

export type StoredCell =
  | { readonly kind: "null" }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "date"; readonly value: string }
  | { readonly kind: "buffer"; readonly value: string };

export interface StoredResult {
  readonly columns: readonly QueryResultColumn[];
  readonly rows: readonly (readonly StoredCell[])[];
  readonly rowCount: number;
  readonly statement: StatementKind;
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

export interface StoredResultSession {
  readonly version: 1;
  readonly ref: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly ttlMinutes: number;
  /** Absent from sessions saved by earlier versions; validated where it is read. */
  readonly cellLimit?: number;
  readonly info: HanaClientInfo;
  readonly result: StoredResult;
}

/**
 * What `result list` prints and prune needs, written beside the manifest in the
 * same atomic rename, so neither has to parse a manifest that can run to
 * hundreds of MiB.
 */
export interface StoredSummary {
  readonly version: 1;
  readonly ref: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly truncated: boolean;
}

/**
 * A manifest that parsed, or why not: `unrecognized` is JSON with a version
 * this one does not know, which a newer cf-hana wrote, and `corrupt` is
 * anything else this version did not write, from a partial write to a cell it
 * cannot decode.
 */
export type ManifestRead =
  | { readonly ok: true; readonly session: StoredResultSession }
  | { readonly ok: false; readonly failure: "unrecognized" | "corrupt" };

function encodeCell(value: SqlParam): StoredCell {
  if (value === null) {
    return NULL_CELL;
  }
  if (Buffer.isBuffer(value)) {
    return { kind: "buffer", value: value.toString("base64") };
  }
  if (value instanceof Date) {
    return { kind: "date", value: value.toISOString() };
  }
  if (typeof value === "string") {
    return { kind: "string", value };
  }
  if (typeof value === "number") {
    return { kind: "number", value };
  }
  return { kind: "boolean", value };
}

function decodeCell(cell: StoredCell): SqlParam {
  switch (cell.kind) {
    case "null":
      return null;
    case "buffer":
      return Buffer.from(cell.value, "base64");
    case "date":
      return new Date(cell.value);
    case "string":
      return cell.value;
    case "number":
      return cell.value;
    case "boolean":
      return cell.value;
  }
}

function assertUniqueColumns(columns: readonly QueryResultColumn[]): void {
  const names = new Set<string>();
  for (const column of columns) {
    if (names.has(column.name)) {
      throw new CfHanaError(
        "CONFIG",
        `Saved results require unique SQL aliases; duplicate column "${column.name}"`,
      );
    }
    names.add(column.name);
  }
}

export function encodeResult(result: QueryResult): StoredResult {
  assertUniqueColumns(result.columns);
  return {
    columns: result.columns,
    rows: result.rows.map((row) =>
      result.columns.map((column) => encodeCell(rowCell(row, column.name))),
    ),
    rowCount: result.rowCount,
    statement: result.statement,
    truncated: result.truncated,
    elapsedMs: result.elapsedMs,
  };
}

/** Decode a result `parseManifest` accepted, or one `encodeResult` just built. */
export function decodeResult(result: StoredResult): QueryResult {
  const rows: QueryRow[] = result.rows.map((cells) =>
    createRow(result.columns.map((column, index) => [column.name, decodeCell(cells[index] ?? NULL_CELL)])),
  );
  return { ...result, rows };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStoredCell(value: unknown): value is StoredCell {
  if (!isRecord(value)) {
    return false;
  }
  const cellValue = value["value"];
  switch (value["kind"]) {
    case "null":
      return true;
    case "string":
      return typeof cellValue === "string";
    case "number":
      return typeof cellValue === "number";
    case "boolean":
      return typeof cellValue === "boolean";
    case "date":
      return typeof cellValue === "string" && Number.isFinite(Date.parse(cellValue));
    case "buffer":
      return typeof cellValue === "string" && BASE64_PATTERN.test(cellValue);
    default:
      return false;
  }
}

/** Every version wrote exactly one cell per column, so any other count is damage. */
function isStoredRow(value: unknown, width: number): boolean {
  return Array.isArray(value) && value.length === width && value.every((cell: unknown) => isStoredCell(cell));
}

function isColumn(value: unknown): value is QueryResultColumn {
  if (!isRecord(value)) {
    return false;
  }
  const sourceName = value["sourceName"];
  return (
    typeof value["name"] === "string" &&
    typeof value["typeName"] === "string" &&
    (sourceName === undefined || typeof sourceName === "string")
  );
}

/** Saving refuses duplicate names, and a row cannot hold two values under one name. */
function isColumnList(value: unknown): value is readonly QueryResultColumn[] {
  if (!Array.isArray(value) || !value.every(isColumn)) {
    return false;
  }
  return new Set(value.map((column) => column.name)).size === value.length;
}

function isStoredResult(value: unknown): value is StoredResult {
  if (!isRecord(value)) {
    return false;
  }
  const columns = value["columns"];
  const rows = value["rows"];
  return (
    isColumnList(columns) &&
    Array.isArray(rows) &&
    rows.every((row: unknown) => isStoredRow(row, columns.length)) &&
    isCount(value["rowCount"]) &&
    STATEMENT_KINDS.has(value["statement"]) &&
    typeof value["truncated"] === "boolean" &&
    typeof value["elapsedMs"] === "number"
  );
}

function isClientInfo(value: unknown): value is HanaClientInfo {
  return isRecord(value) && INFO_TEXT_FIELDS.every((field) => typeof value[field] === "string");
}

/**
 * Every value `decodeResult` and the result commands use is checked, so a
 * manifest this version did not write fails here, named as corrupt, rather
 * than later as a raw `TypeError`, an `Invalid time value`, bytes decoded from
 * damaged base64 or an empty cell.
 *
 * The timestamps are only required to be strings: a manifest whose `expiresAt`
 * is not a real instant still passes, because expiry is resolved separately
 * (see `resolveExpiryMillis`). Rejecting it here instead would move it onto the
 * retain path, where no TTL could ever reap it.
 */
function isStoredSession(value: unknown): value is StoredResultSession {
  return (
    isRecord(value) &&
    value["version"] === 1 &&
    typeof value["ref"] === "string" &&
    typeof value["createdAt"] === "string" &&
    typeof value["expiresAt"] === "string" &&
    typeof value["ttlMinutes"] === "number" &&
    isClientInfo(value["info"]) &&
    isStoredResult(value["result"])
  );
}

/** JSON this version did not write, but a newer one may have: its version is a number above 1. */
function hasUnknownVersion(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const version = value["version"];
  return typeof version === "number" && version > 1;
}

export function parseManifest(text: string): ManifestRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, failure: "corrupt" };
  }
  if (isStoredSession(parsed)) {
    return { ok: true, session: parsed };
  }
  return { ok: false, failure: hasUnknownVersion(parsed) ? "unrecognized" : "corrupt" };
}

export function toStoredSummary(session: StoredResultSession): StoredSummary {
  return {
    version: 1,
    ref: session.ref,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    rowCount: session.result.rowCount,
    columnCount: session.result.columns.length,
    truncated: session.result.truncated,
  };
}

/** Only a summary with a real expiry is trusted in place of its manifest. */
function isStoredSummary(value: unknown): value is StoredSummary {
  if (!isRecord(value)) {
    return false;
  }
  const expiresAt = value["expiresAt"];
  return (
    value["version"] === 1 &&
    typeof value["ref"] === "string" &&
    typeof value["createdAt"] === "string" &&
    typeof expiresAt === "string" &&
    Number.isFinite(Date.parse(expiresAt)) &&
    isCount(value["rowCount"]) &&
    isCount(value["columnCount"]) &&
    typeof value["truncated"] === "boolean"
  );
}

/** A summary that can stand in for its manifest, or `undefined` when the manifest has to be read instead. */
export function parseSummary(text: string): StoredSummary | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isStoredSummary(parsed) ? parsed : undefined;
}

/**
 * The instant a session stops being readable, or `undefined` when this version
 * cannot establish one at all.
 *
 * `createResultSession` always writes a parseable `expiresAt`, so an
 * unparseable one means the manifest was damaged, or was written by a version
 * that encodes timestamps differently. `createdAt` plus `ttlMinutes` is tried
 * next, and anything still not datable returns `undefined` — which callers treat
 * as "retain and report", never as "expired". Deleting a manifest whose expiry cannot be established
 * would destroy rows this version can read perfectly well, and would single out
 * the one unreadable case that *is* recoverable.
 *
 * The derived value is bounded by what a `Date` can hold, not by what a float can hold. A `Date`
 * holds at most ±8.64e15 ms, while `Number.isSafeInteger` admits a `ttlMinutes`
 * whose product reaches 5.4e20 — a finite expiry no clock can ever reach, which
 * made such a session immortal *and* uncounted.
 */
export function resolveExpiryMillis(session: StoredResultSession): number | undefined {
  const explicit = Date.parse(session.expiresAt);
  if (Number.isFinite(explicit)) {
    return explicit;
  }
  const created = Date.parse(session.createdAt);
  if (!Number.isFinite(created) || !Number.isSafeInteger(session.ttlMinutes) || session.ttlMinutes <= 0) {
    return undefined;
  }
  const derived = created + session.ttlMinutes * 60_000;
  return Math.abs(derived) > MAX_DATE_MILLIS ? undefined : derived;
}
