import { QueryError } from "../errors.js";
import type { SqlParam } from "../types.js";

/** How hdb describes one placeholder of a prepared statement. */
export interface ParameterDescription {
  readonly dataType: number;
  readonly ioType: number;
}

interface IntegerType {
  readonly name: string;
  readonly min: bigint;
  readonly max: bigint;
}

/** hdb's ioType values for placeholders that take a value: input and input/output. */
const INPUT_IO_TYPES: ReadonlySet<number> = new Set([1, 2]);
const TINYINT_TYPE_CODE = 1;
const INTEGER_TYPES: ReadonlyMap<number, IntegerType> = new Map([
  [TINYINT_TYPE_CODE, { name: "TINYINT", min: 0n, max: 255n }],
  [2, { name: "SMALLINT", min: -32_768n, max: 32_767n }],
  [3, { name: "INTEGER", min: -2_147_483_648n, max: 2_147_483_647n }],
  [4, { name: "BIGINT", min: -9_223_372_036_854_775_808n, max: 9_223_372_036_854_775_807n }],
]);
const FLOAT_TYPE_NAMES: ReadonlyMap<number, string> = new Map([
  [6, "REAL"],
  [7, "DOUBLE"],
]);
const DATE_TYPE_CODE = 14;
const TIME_TYPE_CODE = 15;
const DATE_TYPE_NAMES: ReadonlyMap<number, string> = new Map([
  [DATE_TYPE_CODE, "DATE"],
  [TIME_TYPE_CODE, "TIME"],
  [16, "TIMESTAMP"],
]);
/** Character and text-LOB placeholders, which take a `Date` as its ISO text. */
const TEXT_TYPE_CODES: ReadonlySet<number> = new Set([8, 9, 10, 11, 25, 26, 29, 30, 51, 52, 55]);
const INTEGER_TEXT = /^[+-]?\d+$/;
const NUMBER_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const MAX_SHOWN_VALUE_LENGTH = 40;
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function shownValue(value: string | number): string {
  if (typeof value === "number") {
    return String(value);
  }
  if (value.length <= MAX_SHOWN_VALUE_LENGTH) {
    return JSON.stringify(value);
  }
  return `${JSON.stringify(`${value.slice(0, MAX_SHOWN_VALUE_LENGTH)}...`)} (${String(value.length)} characters)`;
}

function article(typeName: string): string {
  return typeName === "INTEGER" ? "an" : "a";
}

/** `shown` is the received value as printed: quoted text, a number, or `Invalid Date`. */
function refuse(position: number, requirement: string, shown: string): QueryError {
  return new QueryError(`Parameter ${String(position)} ${requirement}; received ${shown}`);
}

function integerRequirement(type: IntegerType): string {
  return type.name === "TINYINT"
    ? "must be true, false, or a whole number for a TINYINT or BOOLEAN placeholder"
    : `must be a whole number for ${article(type.name)} ${type.name} placeholder`;
}

function checkRange(value: bigint, type: IntegerType, position: number, shown: string | number): void {
  if (value < type.min || value > type.max) {
    throw refuse(
      position,
      `is outside the ${type.name} range ${String(type.min)} to ${String(type.max)}`,
      shownValue(shown),
    );
  }
}

/**
 * hdb writes an integer parameter from `Number(value)` without checking it,
 * so `""` binds 0, `"0.7"` binds 0 and `"0x10"` binds 16 - a filter then
 * matches rows it should not. Accept only whole numbers in the type's range.
 * A TINYINT placeholder also takes true/false: HANA describes BOOLEAN
 * placeholders as TINYINT at the data format version hdb uses.
 */
function bindInteger(value: SqlParam, type: IntegerType, position: number): SqlParam {
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw refuse(position, integerRequirement(type), shownValue(value));
    }
    checkRange(BigInt(value), type, position, value);
    return value;
  }
  if (typeof value !== "string") {
    return value;
  }
  const text = value.trim();
  if (type.name === "TINYINT") {
    const lowered = text.toLowerCase();
    if (lowered === "true" || lowered === "false") {
      return lowered === "true" ? 1 : 0;
    }
  }
  if (!INTEGER_TEXT.test(text)) {
    throw refuse(position, integerRequirement(type), shownValue(value));
  }
  const parsed = BigInt(text);
  checkRange(parsed, type, position, value);
  return parsed >= MIN_SAFE && parsed <= MAX_SAFE ? Number(parsed) : parsed.toString();
}

function bindFloatText(value: string, typeName: string, position: number): string {
  const text = value.trim();
  if (!NUMBER_TEXT.test(text)) {
    throw refuse(position, `must be a number for a ${typeName} placeholder`, shownValue(value));
  }
  return text;
}

/**
 * hdb writes date and time placeholders from text only, so a `Date` (a
 * declared `SqlParam`) failed with "Wrong input for TIMESTAMP type". Bind
 * it as the UTC text hdb parses: the date part for DATE, the time part for
 * TIME, and the full ISO timestamp for TIMESTAMP and text placeholders. A
 * numeric placeholder still gets the Date itself, as before.
 */
function bindDate(value: Date, dataType: number, position: number): string {
  const typeName = DATE_TYPE_NAMES.get(dataType) ?? "text";
  if (Number.isNaN(value.getTime())) {
    throw refuse(position, `must be a valid date for a ${typeName} placeholder`, "Invalid Date");
  }
  const iso = value.toISOString();
  const year = value.getUTCFullYear();
  // hdb's date parsing is unanchored, so year 10000 would bind as 0000.
  if (year < 1 || year > 9999) {
    throw refuse(position, `must be a date in the years 0001 to 9999 for a ${typeName} placeholder`, iso);
  }
  if (dataType === DATE_TYPE_CODE) {
    return iso.slice(0, 10);
  }
  return dataType === TIME_TYPE_CODE ? iso.slice(11, 23) : iso;
}

function bindParameter(value: SqlParam, dataType: number, position: number): SqlParam {
  const integerType = INTEGER_TYPES.get(dataType);
  if (integerType !== undefined) {
    return bindInteger(value, integerType, position);
  }
  const floatTypeName = FLOAT_TYPE_NAMES.get(dataType);
  if (floatTypeName !== undefined && typeof value === "string") {
    return bindFloatText(value, floatTypeName, position);
  }
  if (value instanceof Date && (DATE_TYPE_NAMES.has(dataType) || TEXT_TYPE_CODES.has(dataType))) {
    return bindDate(value, dataType, position);
  }
  return value;
}

/**
 * Check each value against the type HANA reported for its placeholder and
 * return the values to hand to hdb. Values line up with the input and
 * input/output placeholders in order; output placeholders take no value.
 */
export function bindParameters(
  params: readonly SqlParam[],
  descriptions: readonly ParameterDescription[] | undefined,
): SqlParam[] {
  if (descriptions === undefined) {
    return [...params];
  }
  const inputs = descriptions.filter((description) => INPUT_IO_TYPES.has(description.ioType));
  return params.map((value, index) => {
    const description = inputs[index];
    return description === undefined ? value : bindParameter(value, description.dataType, index + 1);
  });
}
