// cspell:words AEIOU ALPHANUM BSTRING HEXTOBIN NCLOB NSTRING SECONDDATE SHORTTEXT SMALLDECIMAL
import { QueryError } from "../errors.js";
import type { SqlParam } from "../types.js";

import { canonicalDate, canonicalTime, canonicalTimestamp } from "./hdb-datetime.js";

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

interface FloatType {
  readonly name: string;
  /** The largest magnitude the type holds: float32's for REAL, float64's for DOUBLE. */
  readonly max: number;
}

interface DateTimeType {
  readonly name: string;
  /** The text hdb parses for the trimmed value, or undefined when it is not one. */
  readonly canonical: (text: string) => string | undefined;
  readonly requirement: string;
}

interface TextType {
  readonly name: string;
  /** A character LOB, which hdb also writes from a Buffer, as the LOB's bytes. */
  readonly lob: boolean;
}

/** hdb's ioType values for placeholders that take a value: input and input/output. */
const INPUT_IO_TYPES: ReadonlySet<number> = new Set([1, 2]);
// Type codes are hdb's (lib/protocol/common/TypeCode.js).
const TINYINT_TYPE_CODE = 1;
const INTEGER_TYPES: ReadonlyMap<number, IntegerType> = new Map([
  [TINYINT_TYPE_CODE, { name: "TINYINT", min: 0n, max: 255n }],
  [2, { name: "SMALLINT", min: -32_768n, max: 32_767n }],
  [3, { name: "INTEGER", min: -2_147_483_648n, max: 2_147_483_647n }],
  [4, { name: "BIGINT", min: -9_223_372_036_854_775_808n, max: 9_223_372_036_854_775_807n }],
]);
const FLOAT_TYPES: ReadonlyMap<number, FloatType> = new Map([
  [6, { name: "REAL", max: 3.4028234663852886e38 }],
  [7, { name: "DOUBLE", max: Number.MAX_VALUE }],
]);
/** A SMALLDECIMAL placeholder arrives as DECIMAL too. */
const DECIMAL_TYPE_CODE = 5;
const DATE_TYPE_CODE = 14;
const TIME_TYPE_CODE = 15;
const TIMESTAMP_TYPE_CODE = 16;
const DATE_FORMS = "YYYY-MM-DD, YYYY/MM/DD or YYYYMMDD";
const TIME_FORMS = "HH:MM or HH:MM:SS[.fff], 24-hour or with AM/PM";
/** At the data format version hdb uses, a SECONDDATE placeholder arrives as TIMESTAMP. */
const DATE_TIME_TYPES: ReadonlyMap<number, DateTimeType> = new Map([
  [
    DATE_TYPE_CODE,
    {
      name: "DATE",
      canonical: canonicalDate,
      requirement: `must be a valid date (${DATE_FORMS}) or a timestamp for a DATE placeholder`,
    },
  ],
  [
    TIME_TYPE_CODE,
    {
      name: "TIME",
      canonical: canonicalTime,
      requirement: `must be a valid time (${TIME_FORMS}) or a timestamp for a TIME placeholder`,
    },
  ],
  [
    TIMESTAMP_TYPE_CODE,
    {
      name: "TIMESTAMP",
      canonical: canonicalTimestamp,
      requirement:
        `must be a valid date (${DATE_FORMS}), optionally followed by T or a space and a time ` +
        `(${TIME_FORMS}), for a TIMESTAMP placeholder`,
    },
  ],
]);
/** Character and character-LOB placeholders, which take a `Date` as its ISO text. */
const TEXT_TYPES: ReadonlyMap<number, TextType> = new Map([
  [8, { name: "CHAR", lob: false }],
  [9, { name: "VARCHAR", lob: false }],
  [10, { name: "NCHAR", lob: false }],
  [11, { name: "NVARCHAR", lob: false }],
  [25, { name: "CLOB", lob: true }],
  [26, { name: "NCLOB", lob: true }],
  [29, { name: "STRING", lob: false }],
  [30, { name: "NSTRING", lob: false }],
  [51, { name: "TEXT", lob: true }],
  [52, { name: "SHORTTEXT", lob: false }],
  [55, { name: "ALPHANUM", lob: false }],
]);
/** Binary placeholders, which hdb writes from a Buffer only. */
const BINARY_TYPE_NAMES: ReadonlyMap<number, string> = new Map([
  [12, "BINARY"],
  [13, "VARBINARY"],
  [27, "BLOB"],
  [33, "BSTRING"],
]);
const INTEGER_TEXT = /^[+-]?\d+$/;
// The fraction digits follow the dot only, so long digit runs do not backtrack quadratically.
const NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const NUMBER_PARTS = /^[+-]?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const HEX_BYTES = /^0[xX](?:[\dA-Fa-f]{2})*$/;
/** hdb writes DECIMAL as a decimal128: at most 34 digits, and exponents -6176 to 6111. */
const DECIMAL_DIGITS = 34;
const DECIMAL_MIN_EXPONENT = -6176;
const DECIMAL_MAX_EXPONENT = 6111;
const FRACTION_HINT =
  "HANA typed the placeholder from what it is compared or combined with; " +
  "to pass a fraction, write CAST(? AS DECIMAL(p,s)) in place of the ?";
const BOOLEAN_HINT = "BOOLEAN placeholders travel as TINYINT: for a BOOLEAN, use true/false or 1/0";
const HEX_HINT = "To pass hex without the 0x, write HEXTOBIN(?) in place of the ?";
const SINGLE_VALUE_REQUIREMENT = "must be a single value such as a string, number, Date or Buffer";
const LIST_HINT = "Each ? takes one value: for a list, write one ? per item, such as IN (?, ?)";
const MAX_SHOWN_VALUE_LENGTH = 40;
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const UNSAFE_NUMBER_REQUIREMENT =
  `is outside the range a JavaScript number holds exactly, ${String(MIN_SAFE)} to ${String(MAX_SAFE)}`;

function shownValue(value: string | number | bigint): string {
  if (typeof value === "bigint") {
    return `${String(value)}n`;
  }
  if (typeof value === "number") {
    return String(value);
  }
  if (value.length <= MAX_SHOWN_VALUE_LENGTH) {
    return JSON.stringify(value);
  }
  return `${JSON.stringify(`${value.slice(0, MAX_SHOWN_VALUE_LENGTH)}...`)} (${String(value.length)} characters)`;
}

/** "an" before a type name read with a vowel sound: INTEGER, ALPHANUM, NVARCHAR ("en-varchar"). */
function article(typeName: string): string {
  return /^(?:[AEIOU]|N[^AEIOU])/.test(typeName) ? "an" : "a";
}

function placeholderOf(typeName: string): string {
  return `${article(typeName)} ${typeName} placeholder`;
}

function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * `shown` is the received value as printed: quoted text, a number, a bigint
 * such as `10n`, `Invalid Date`, or what a value is, such as "an object".
 */
function refuse(position: number, requirement: string, shown: string, hint?: string): QueryError {
  const message = `Parameter ${String(position)} ${requirement}; received ${shown}`;
  return new QueryError(hint === undefined ? message : `${message}. ${hint}`);
}

function integerRequirement(type: IntegerType): string {
  return type.name === "TINYINT"
    ? "must be true, false, or a whole number for a TINYINT or BOOLEAN placeholder"
    : `must be a whole number for ${placeholderOf(type.name)}`;
}

/** A fraction such as 9.5, refused by a placeholder HANA typed from an integer column or literal. */
function isFraction(value: string | number): boolean {
  if (typeof value === "string") {
    const text = value.trim();
    return NUMBER_TEXT.test(text) && isFraction(Number(text));
  }
  return Number.isFinite(value) && !Number.isInteger(value);
}

function refuseWholeNumber(type: IntegerType, position: number, value: string | number): QueryError {
  const hint = isFraction(value) ? FRACTION_HINT : undefined;
  return refuse(position, integerRequirement(type), shownValue(value), hint);
}

function checkRange(
  value: bigint,
  type: IntegerType,
  position: number,
  shown: string | number | bigint,
): void {
  if (value < type.min || value > type.max) {
    throw refuse(
      position,
      `is outside the ${type.name} range ${String(type.min)} to ${String(type.max)}`,
      shownValue(shown),
      type.name === "TINYINT" ? BOOLEAN_HINT : undefined,
    );
  }
}

/** The value hdb writes exactly: a number while it is safe, decimal text beyond. */
function exactInteger(
  value: bigint,
  type: IntegerType,
  position: number,
  shown: string | bigint,
): number | string {
  checkRange(value, type, position, shown);
  return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value.toString();
}

/**
 * Past 2^53 a JavaScript number no longer holds every integer, so it may not
 * be the value the caller wrote: 9007199254740993 is 9007199254740992.
 */
function bindIntegerNumber(value: number, type: IntegerType, position: number): number {
  if (!Number.isInteger(value)) {
    throw refuseWholeNumber(type, position, value);
  }
  checkRange(BigInt(value), type, position, value);
  if (!Number.isSafeInteger(value)) {
    throw refuse(
      position,
      UNSAFE_NUMBER_REQUIREMENT,
      shownValue(value),
      `For ${placeholderOf(type.name)}, pass the value as a string or a bigint`,
    );
  }
  return value;
}

/**
 * hdb writes an integer parameter from `Number(value)` without checking it,
 * so `""` binds 0, `"0.7"` binds 0 and `"0x10"` binds 16 - a filter then
 * matches rows it should not. Accept only whole numbers in the type's range.
 * A TINYINT placeholder also takes true/false: HANA describes BOOLEAN
 * placeholders as TINYINT at the data format version hdb uses. hdb refuses a
 * bigint outright ("Cannot convert a BigInt value to a number").
 */
function bindInteger(value: unknown, type: IntegerType, position: number): unknown {
  if (typeof value === "number") {
    return bindIntegerNumber(value, type, position);
  }
  if (typeof value === "bigint") {
    return exactInteger(value, type, position, value);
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
    throw refuseWholeNumber(type, position, value);
  }
  return exactInteger(BigInt(text), type, position, value);
}

function refuseInfinite(typeName: string, position: number, value: number): QueryError {
  return refuse(position, `must be a finite number for ${placeholderOf(typeName)}`, shownValue(value));
}

/**
 * hdb writes number text that overflows the type as an infinity, which HANA
 * rejects with "the value inf is not acceptable".
 */
function checkFloatRange(
  number: number,
  type: FloatType,
  position: number,
  shown: string | number | bigint,
): void {
  if (Math.abs(number) > type.max) {
    throw refuse(
      position,
      `is outside the ${type.name} range ${String(-type.max)} to ${String(type.max)}`,
      shownValue(shown),
    );
  }
}

function bindFloat(value: unknown, type: FloatType, position: number): unknown {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw refuseInfinite(type.name, position, value);
    }
    checkFloatRange(value, type, position, value);
    return value;
  }
  if (typeof value === "bigint") {
    checkFloatRange(Number(value), type, position, value);
    return value.toString();
  }
  if (typeof value !== "string") {
    return value;
  }
  const text = value.trim();
  if (!NUMBER_TEXT.test(text)) {
    throw refuse(position, `must be a number for a ${type.name} placeholder`, shownValue(value));
  }
  checkFloatRange(Number(text), type, position, value);
  return text;
}

/** A loop rather than /0+$/, which backtracks quadratically over a long run of zeros. */
function withoutTrailingZeros(digits: string): string {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") {
    end -= 1;
  }
  return digits.slice(0, end);
}

/**
 * The exponent hdb's DECIMAL writer (stringToDecimal) gives number text. It
 * drops leading zeros and the zeros that end the fraction; past 34 digits it
 * rounds to 34 and moves the zeros, or the nines a round-up carries through,
 * that end them into the exponent. It writes the exponent unchecked, so
 * 1e20000 reached HANA as a negative number and 1e4294967301 as 1e5.
 */
function hdbDecimalExponent(text: string): number {
  const match = NUMBER_PARTS.exec(text);
  const fraction = withoutTrailingZeros(match?.[2] ?? "");
  const digits = `${match?.[1] ?? ""}${fraction}`.replace(/^0+/, "");
  const exponent = Number(match?.[3] ?? "0") - fraction.length;
  if (digits.length <= DECIMAL_DIGITS) {
    return exponent;
  }
  const kept = digits.slice(0, DECIMAL_DIGITS);
  const roundsUp = digits.charAt(DECIMAL_DIGITS) > "4";
  const dropped = kept.length - kept.replace(roundsUp ? /9+$/ : /0+$/, "").length;
  return exponent + digits.length - DECIMAL_DIGITS + dropped;
}

/**
 * The digits of number text that carry value: leading zeros and the zeros
 * that end it move into the exponent, so only the rest need room in the
 * decimal128's 34 digits.
 */
function significantDigits(text: string): string {
  const match = NUMBER_PARTS.exec(text);
  return withoutTrailingZeros(`${match?.[1] ?? ""}${match?.[2] ?? ""}`.replace(/^0+/, ""));
}

function checkedDecimalText(text: string, position: number, shown: string | bigint): string {
  // Past 34 digits hdb rounds silently, so a filter would match other rows.
  if (significantDigits(text).length > DECIMAL_DIGITS) {
    throw refuse(
      position,
      `has more significant digits than the driver writes for a DECIMAL placeholder (at most ${String(DECIMAL_DIGITS)})`,
      shownValue(shown),
      "Pass it as text through TO_DECIMAL(?) in place of the ?",
    );
  }
  const exponent = hdbDecimalExponent(text);
  if (exponent < DECIMAL_MIN_EXPONENT || exponent > DECIMAL_MAX_EXPONENT) {
    throw refuse(position, "is too large or too small for a DECIMAL placeholder", shownValue(shown));
  }
  return text;
}

/**
 * hdb's DECIMAL pattern takes text with no digits at all, so "-", "+", "e5"
 * and ".e3" bound 0, while " 1" failed. Trim the text and require number
 * text whose exponent hdb can write. A bigint binds as its digits.
 */
function bindDecimal(value: unknown, position: number): unknown {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw refuseInfinite("DECIMAL", position, value);
    }
    return value;
  }
  if (typeof value === "bigint") {
    return checkedDecimalText(value.toString(), position, value);
  }
  if (typeof value !== "string") {
    return value;
  }
  const text = value.trim();
  if (!NUMBER_TEXT.test(text)) {
    throw refuse(position, "must be a number for a DECIMAL placeholder", shownValue(value));
  }
  return checkedDecimalText(text, position, value);
}

/**
 * hdb writes date and time placeholders from text only, so a `Date` (a
 * declared `SqlParam`) failed with "Wrong input for TIMESTAMP type". Bind
 * it as the UTC text hdb parses: the date part for DATE, the time part for
 * TIME, and the full ISO timestamp for TIMESTAMP and text placeholders. A
 * numeric placeholder still gets the Date itself, as before.
 */
function bindDate(value: Date, dataType: number, position: number): string {
  const typeName = DATE_TIME_TYPES.get(dataType)?.name ?? "text";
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

/**
 * hdb finds a date or time anywhere in the text and checks no ranges, so
 * "x2026-01-02y" bound 2026-01-02, while forms HANA's literals take, such as
 * "2026-09-18" for a TIMESTAMP, failed. See hdb-datetime.ts.
 */
function bindDateText(value: string, type: DateTimeType, position: number): string {
  const canonical = type.canonical(value.trim());
  if (canonical === undefined) {
    throw refuse(position, type.requirement, shownValue(value));
  }
  return canonical;
}

/**
 * hdb takes only a Buffer for a binary placeholder, so text failed with
 * "Wrong input for BINARY type". Bind 0x hex text, which is how results
 * print binary values, as its bytes.
 */
function bindBinaryText(value: string, typeName: string, position: number): Buffer {
  const text = value.trim();
  if (!HEX_BYTES.test(text)) {
    throw refuse(
      position,
      `must be 0x followed by an even number of hex digits for ${placeholderOf(typeName)}`,
      shownValue(value),
      HEX_HINT,
    );
  }
  return Buffer.from(text.slice(2), "hex");
}

function bindText(value: string, dataType: number, position: number): SqlParam {
  const dateTimeType = DATE_TIME_TYPES.get(dataType);
  if (dateTimeType !== undefined) {
    return bindDateText(value, dateTimeType, position);
  }
  const binaryTypeName = BINARY_TYPE_NAMES.get(dataType);
  return binaryTypeName === undefined ? value : bindBinaryText(value, binaryTypeName, position);
}

function describeBuffer(length: number): string {
  return length === 0 ? "an empty Buffer" : `a Buffer of ${counted(length, "byte")}`;
}

/**
 * hdb writes a character placeholder from a string only, so a number, a
 * boolean or a bigint failed with "Argument must be a string", also where a
 * filter compares a text column with a number. Bind such a value as its
 * JavaScript text, as a `Date` binds as its ISO text. A Buffer has no text to
 * bind, except for a character LOB, which hdb writes from its bytes.
 */
function bindTextPlaceholder(value: unknown, type: TextType, dataType: number, position: number): unknown {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw refuseInfinite(type.name, position, value);
    }
    return String(value);
  }
  if (typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value instanceof Date) {
    return bindDate(value, dataType, position);
  }
  if (Buffer.isBuffer(value) && !type.lob) {
    throw refuse(
      position,
      `must be text, not a Buffer, for ${placeholderOf(type.name)}`,
      describeBuffer(value.length),
    );
  }
  return value;
}

/** The numeric placeholder type a code names, or `undefined` for any other type. */
function numericTypeName(dataType: number): string | undefined {
  if (dataType === DECIMAL_TYPE_CODE) {
    return "DECIMAL";
  }
  return INTEGER_TYPES.get(dataType)?.name ?? FLOAT_TYPES.get(dataType)?.name;
}

function bindParameter(value: unknown, dataType: number, position: number): unknown {
  // hdb reads a Buffer for a number from its text: Buffer.from("0x10") bound 16.
  const numericName = numericTypeName(dataType);
  if (numericName !== undefined && Buffer.isBuffer(value)) {
    throw refuse(position, `must be a number for ${placeholderOf(numericName)}`, describeBuffer(value.length));
  }
  const integerType = INTEGER_TYPES.get(dataType);
  if (integerType !== undefined) {
    return bindInteger(value, integerType, position);
  }
  const floatType = FLOAT_TYPES.get(dataType);
  if (floatType !== undefined) {
    return bindFloat(value, floatType, position);
  }
  if (dataType === DECIMAL_TYPE_CODE) {
    return bindDecimal(value, position);
  }
  const textType = TEXT_TYPES.get(dataType);
  if (textType !== undefined) {
    return bindTextPlaceholder(value, textType, dataType, position);
  }
  if (value instanceof Date && DATE_TIME_TYPES.has(dataType)) {
    return bindDate(value, dataType, position);
  }
  return typeof value === "string" ? bindText(value, dataType, position) : value;
}

function describeArray(length: number): string {
  return length === 0 ? "an empty array" : `an array of ${counted(length, "item")}`;
}

function isPlainObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * When the first value is an array, hdb runs the statement as a batch, once
 * per inner array, so `[["a", "b"], ["c", "d"]]` for two placeholders ran a
 * write twice. Any other array or object reached hdb's writer, which refused
 * it with "Unbound parameters found." or an error naming no parameter.
 */
function assertSingleValue(value: unknown, position: number): void {
  // hdb binds undefined as NULL, the very write the builders refuse it for.
  if (value === undefined) {
    throw refuse(position, "has no value", "undefined", "Pass null to bind NULL");
  }
  if (Array.isArray(value)) {
    throw refuse(position, SINGLE_VALUE_REQUIREMENT, describeArray(value.length), LIST_HINT);
  }
  if (isPlainObject(value)) {
    throw refuse(position, SINGLE_VALUE_REQUIREMENT, "an object");
  }
}

/**
 * Check each value against the type HANA reported for its placeholder and
 * return the values to hand to hdb. Values line up with the input and
 * input/output placeholders in order; output placeholders take no value.
 * Arrays and plain objects are refused even when hdb describes no
 * placeholders. The values are typed `unknown` because JavaScript callers
 * are not held to `SqlParam`.
 */
export function bindParameters(
  params: readonly unknown[],
  descriptions: readonly ParameterDescription[] | undefined,
): unknown[] {
  for (const [index, value] of params.entries()) {
    assertSingleValue(value, index + 1);
  }
  if (descriptions === undefined) {
    return [...params];
  }
  const inputs = descriptions.filter((description) => INPUT_IO_TYPES.has(description.ioType));
  return params.map((value, index) => {
    const description = inputs[index];
    return description === undefined ? value : bindParameter(value, description.dataType, index + 1);
  });
}
