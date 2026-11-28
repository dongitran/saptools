// cspell:words SMALLDECIMAL
import type { QueryResultColumn, SqlParam } from "./types.js";

type Row = Record<string, SqlParam>;
type CellNormalizer = (value: SqlParam) => SqlParam;

function normalizeBooleanCell(value: SqlParam): SqlParam {
  if (value === 0) {
    return false;
  }
  if (value === 1) {
    return true;
  }
  if (typeof value !== "string") {
    return value;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "0") {
    return false;
  }
  if (normalized === "1") {
    return true;
  }
  if (normalized === "false") {
    return false;
  }
  if (normalized === "true") {
    return true;
  }
  return value;
}

const EXPONENT_DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;
/**
 * HANA keeps at most 34 significant decimal digits. Past that many padding
 * zeros the plain form stops being easier to read than the exponent form.
 */
const MAX_PLAIN_PADDING_ZEROS = 34;

function stripLeadingZeros(digits: string): string {
  let start = 0;
  while (start < digits.length - 1 && digits.charAt(start) === "0") {
    start += 1;
  }
  return digits.slice(start);
}

function stripTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits.charAt(end - 1) === "0") {
    end -= 1;
  }
  return digits.slice(0, end);
}

function placeDecimalPoint(digits: string, pointIndex: number): string {
  if (pointIndex <= 0) {
    return `0.${"0".repeat(-pointIndex)}${digits}`;
  }
  if (pointIndex >= digits.length) {
    return `${digits}${"0".repeat(pointIndex - digits.length)}`;
  }
  return `${digits.slice(0, pointIndex)}.${digits.slice(pointIndex)}`;
}

/**
 * Rewrite a DECIMAL that hdb rendered in exponent form (`8e+1`, `-4.275e+1`,
 * which is how floating decimals and SMALLDECIMAL arrive) into plain decimal
 * text by moving the decimal point in the digit string, so no precision is
 * lost. Any other text is returned unchanged.
 */
export function plainDecimalText(text: string): string {
  const match = EXPONENT_DECIMAL_PATTERN.exec(text);
  if (match === null) {
    return text;
  }
  const [, sign = "", integerDigits = "", fractionDigits = "", exponentText = ""] = match;
  const exponent = Number(exponentText);
  if (!Number.isSafeInteger(exponent)) {
    return text;
  }
  const digits = `${integerDigits}${fractionDigits}`;
  const pointIndex = integerDigits.length + exponent;
  const paddingZeros = pointIndex <= 0 ? -pointIndex : Math.max(0, pointIndex - digits.length);
  if (paddingZeros > MAX_PLAIN_PADDING_ZEROS) {
    return text;
  }
  const [integerPart = "", fractionPart = ""] = placeDecimalPoint(digits, pointIndex).split(".");
  const integer = stripLeadingZeros(integerPart);
  const fraction = stripTrailingZeros(fractionPart);
  const plain = fraction.length === 0 ? integer : `${integer}.${fraction}`;
  return plain === "0" || sign !== "-" ? plain : `-${plain}`;
}

function normalizeDecimalCell(value: SqlParam): SqlParam {
  return typeof value === "string" ? plainDecimalText(value) : value;
}

function cellNormalizer(column: QueryResultColumn): CellNormalizer | undefined {
  const type = column.typeName.trim().toUpperCase();
  if (type === "BOOLEAN") {
    return normalizeBooleanCell;
  }
  if (type === "DECIMAL") {
    return normalizeDecimalCell;
  }
  return undefined;
}

function normalizeRow(
  row: Row,
  normalizers: readonly (readonly [string, CellNormalizer])[],
): Row {
  let normalizedRow: Row | undefined;
  for (const [name, normalize] of normalizers) {
    const value = row[name];
    if (value === undefined) {
      continue;
    }
    const normalizedValue = normalize(value);
    if (normalizedValue === value) {
      continue;
    }
    normalizedRow ??= { ...row };
    normalizedRow[name] = normalizedValue;
  }
  return normalizedRow ?? row;
}

/**
 * Turn driver cell representations into stable values before a result leaves
 * the connection: BOOLEAN cells become `true`/`false` and exponent-form DECIMAL
 * text becomes plain decimal text. Rows that need no change are returned as-is.
 */
export function normalizeResultRows(
  rows: readonly Row[],
  columns: readonly QueryResultColumn[],
): readonly Row[] {
  // The hdb driver gives same-named columns their own keys. For a driver that
  // does not, a row holds only the last of them, so that column's type decides.
  const lastColumnByName = new Map(columns.map((column) => [column.name, column] as const));
  const normalizers = [...lastColumnByName.values()].flatMap((column) => {
    const normalize = cellNormalizer(column);
    return normalize === undefined ? [] : [[column.name, normalize] as const];
  });
  if (normalizers.length === 0 || rows.length === 0) {
    return rows;
  }
  return rows.map((row) => normalizeRow(row, normalizers));
}
