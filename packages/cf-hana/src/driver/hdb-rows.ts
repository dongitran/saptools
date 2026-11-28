// cspell:words CESU
import { isTextLobType } from "../lob.js";
import { createRow } from "../result-normalize.js";
import type { QueryResultColumn, SqlParam } from "../types.js";

type ResultRow = Record<string, SqlParam>;

export interface ShapedRows {
  readonly columns: readonly QueryResultColumn[];
  readonly rows: readonly ResultRow[];
}

/** Lead byte of every 3-byte sequence that encodes a UTF-16 surrogate. */
const SURROGATE_LEAD_BYTE = 0xed;
const SURROGATE_SEQUENCE_LENGTH = 3;

function surrogateAt(bytes: Buffer, index: number, low: boolean): number | undefined {
  const second = bytes[index + 1];
  const third = bytes[index + 2];
  if (bytes[index] !== SURROGATE_LEAD_BYTE || second === undefined || third === undefined) {
    return undefined;
  }
  const [min, max] = low ? [0xb0, 0xbf] : [0xa0, 0xaf];
  if (second < min || second > max || (third & 0xc0) !== 0x80) {
    return undefined;
  }
  return 0xd000 | ((second & 0x3f) << 6) | (third & 0x3f);
}

/**
 * HANA sends NCLOB text as CESU-8, which writes a character outside the Basic
 * Multilingual Plane (an emoji, for example) as two 3-byte surrogate sequences
 * where UTF-8 uses one 4-byte sequence. Rewrite each such pair as UTF-8 and
 * keep every other byte as it is, so a buffer that already is UTF-8 survives.
 */
export function cesu8ToUtf8(bytes: Buffer): Buffer {
  const parts: Buffer[] = [];
  let copiedUpTo = 0;
  let index = bytes.indexOf(SURROGATE_LEAD_BYTE);
  while (index !== -1) {
    const high = surrogateAt(bytes, index, false);
    const low = high === undefined
      ? undefined
      : surrogateAt(bytes, index + SURROGATE_SEQUENCE_LENGTH, true);
    if (high === undefined || low === undefined) {
      index = bytes.indexOf(SURROGATE_LEAD_BYTE, index + 1);
      continue;
    }
    parts.push(bytes.subarray(copiedUpTo, index), Buffer.from(String.fromCharCode(high, low), "utf8"));
    copiedUpTo = index + 2 * SURROGATE_SEQUENCE_LENGTH;
    index = bytes.indexOf(SURROGATE_LEAD_BYTE, copiedUpTo);
  }
  if (parts.length === 0) {
    return bytes;
  }
  parts.push(bytes.subarray(copiedUpTo));
  return Buffer.concat(parts);
}

/**
 * Give every result column its own key. The first column with a name keeps
 * it; each later column with the same name becomes NAME_2, NAME_3, and so on,
 * skipping any name that another column of the result really has.
 */
export function uniqueColumnNames(names: readonly string[]): readonly string[] {
  const taken = new Set(names);
  const assigned = new Set<string>();
  return names.map((name) => {
    if (!assigned.has(name)) {
      assigned.add(name);
      return name;
    }
    let suffix = 2;
    while (taken.has(`${name}_${String(suffix)}`)) {
      suffix += 1;
    }
    const unique = `${name}_${String(suffix)}`;
    taken.add(unique);
    assigned.add(unique);
    return unique;
  });
}

function cellValue(value: SqlParam | undefined, textLob: boolean): SqlParam {
  if (value === undefined) {
    return null;
  }
  return textLob && Buffer.isBuffer(value) ? cesu8ToUtf8(value) : value;
}

/**
 * The reported columns, plus a `COLUMN_<n>` entry for every cell a row has
 * beyond them, so a result whose metadata is short loses no values.
 */
function coveringColumns(
  columns: readonly QueryResultColumn[],
  rows: readonly (readonly SqlParam[])[],
): readonly QueryResultColumn[] {
  let width = columns.length;
  for (const row of rows) {
    width = Math.max(width, row.length);
  }
  if (width === columns.length) {
    return columns;
  }
  const extra = Array.from({ length: width - columns.length }, (_, offset): QueryResultColumn => ({
    name: `COLUMN_${String(columns.length + offset + 1)}`,
    typeName: "UNKNOWN",
  }));
  return [...columns, ...extra];
}

/**
 * Turn rows that hdb returned as arrays into keyed rows. Reading by position
 * keeps every value of same-named columns (`A.ID, B.ID`), which keyed rows from
 * hdb would collapse into the last one; a renamed column records the name HANA
 * reported in `sourceName`. Text LOB bytes are re-encoded as UTF-8, and every
 * column, `__proto__` included, becomes an own property of its row.
 */
export function shapeArrayRows(
  reportedColumns: readonly QueryResultColumn[],
  rows: readonly (readonly SqlParam[])[],
): ShapedRows {
  const columns = coveringColumns(reportedColumns, rows);
  const names = uniqueColumnNames(columns.map((column) => column.name));
  const shapedColumns = columns.map((column, index): QueryResultColumn => {
    const name = names[index] ?? column.name;
    return name === column.name ? column : { ...column, name, sourceName: column.name };
  });
  const textLobColumns = shapedColumns.map((column) => isTextLobType(column.typeName));
  return {
    columns: shapedColumns,
    rows: rows.map((row) =>
      createRow(
        shapedColumns.map((column, index) => [
          column.name,
          cellValue(row[index], textLobColumns[index] === true),
        ]),
      ),
    ),
  };
}
