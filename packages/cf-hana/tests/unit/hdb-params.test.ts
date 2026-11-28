import { describe, expect, it } from "vitest";

import { bindParameters } from "../../src/driver/hdb-params.js";
import { QueryError } from "../../src/errors.js";

// hdb type codes for the placeholder types these tests describe.
const TINYINT = 1;
const SMALLINT = 2;
const INTEGER = 3;
const BIGINT = 4;
const DECIMAL = 5;
const REAL = 6;
const DOUBLE = 7;
const NVARCHAR = 11;
const DATE = 14;
const TIME = 15;
const TIMESTAMP = 16;
const INPUT = 1;
const IN_OUT = 2;
const OUTPUT = 4;

function inputs(...dataTypes: number[]): { dataType: number; ioType: number }[] {
  return dataTypes.map((dataType) => ({ dataType, ioType: INPUT }));
}

function bindError(action: () => unknown): QueryError {
  try {
    action();
  } catch (error) {
    if (error instanceof QueryError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected bindParameters to refuse the value");
}

describe("bindParameters", () => {
  it("passes values through when hdb describes no parameters", () => {
    expect(bindParameters(["0.7", 1], undefined)).toEqual(["0.7", 1]);
  });

  it("binds whole-number text for integer placeholders as numbers", () => {
    expect(bindParameters([" 42 ", "+7", "-0005", "0"], inputs(INTEGER, SMALLINT, INTEGER, TINYINT))).toEqual([
      42, 7, -5, 0,
    ]);
  });

  it("keeps BIGINT text beyond 2^53 as exact decimal text", () => {
    expect(bindParameters(["9223372036854775807", "-0009007199254740993"], inputs(BIGINT, BIGINT))).toEqual([
      "9223372036854775807",
      "-9007199254740993",
    ]);
    expect(bindParameters(["123"], inputs(BIGINT))).toEqual([123]);
  });

  it.each(["0.7", "2.5", "", "   ", "0x10", "1e3", "12abc", "abc", "1_000"])(
    "refuses %j for an INTEGER placeholder instead of letting hdb coerce it",
    (value) => {
      const error = bindError(() => bindParameters([value], inputs(INTEGER)));

      expect(error.message).toBe(
        `Parameter 1 must be a whole number for an INTEGER placeholder; received ${JSON.stringify(value)}`,
      );
    },
  );

  it("refuses non-integral numbers from the programmatic API", () => {
    expect(bindError(() => bindParameters([1, 0.7], inputs(INTEGER, INTEGER))).message).toBe(
      "Parameter 2 must be a whole number for an INTEGER placeholder; received 0.7",
    );
    expect(() => bindParameters([Number.NaN], inputs(INTEGER))).toThrow(QueryError);
    expect(bindParameters([42], inputs(INTEGER))).toEqual([42]);
  });

  it("refuses values outside the placeholder's integer range", () => {
    expect(bindError(() => bindParameters(["256"], inputs(TINYINT))).message).toBe(
      'Parameter 1 is outside the TINYINT range 0 to 255; received "256"',
    );
    expect(() => bindParameters(["-1"], inputs(TINYINT))).toThrow(QueryError);
    expect(() => bindParameters(["32768"], inputs(SMALLINT))).toThrow(QueryError);
    expect(() => bindParameters(["2147483648"], inputs(INTEGER))).toThrow(QueryError);
    expect(() => bindParameters(["9223372036854775808"], inputs(BIGINT))).toThrow(QueryError);
    expect(bindParameters(["255", "-2147483648"], inputs(TINYINT, INTEGER))).toEqual([255, -2147483648]);
  });

  it("binds true and false for a TINYINT placeholder, which is how HANA describes BOOLEAN ones", () => {
    expect(bindParameters(["true", "FALSE", " True "], inputs(TINYINT, TINYINT, TINYINT))).toEqual([1, 0, 1]);
    expect(bindError(() => bindParameters(["yes"], inputs(TINYINT))).message).toBe(
      'Parameter 1 must be true, false, or a whole number for a TINYINT or BOOLEAN placeholder; received "yes"',
    );
    expect(() => bindParameters(["true"], inputs(INTEGER))).toThrow(QueryError);
  });

  it("requires number text for REAL and DOUBLE placeholders", () => {
    expect(bindParameters(["2.5", "-1e3", ".5"], inputs(DOUBLE, DOUBLE, REAL))).toEqual(["2.5", "-1e3", ".5"]);
    expect(bindError(() => bindParameters([""], inputs(DOUBLE))).message).toBe(
      'Parameter 1 must be a number for a DOUBLE placeholder; received ""',
    );
    expect(() => bindParameters(["0x10"], inputs(REAL))).toThrow(QueryError);
    expect(() => bindParameters(["Infinity"], inputs(DOUBLE))).toThrow(QueryError);
  });

  it("leaves text, DECIMAL, NULL, and non-text values for hdb to bind", () => {
    const buffer = Buffer.from("ab");
    const date = new Date(0);
    expect(bindParameters(["0.7", "1.50", null, true, buffer, date], inputs(NVARCHAR, DECIMAL, INTEGER, INTEGER, INTEGER, INTEGER))).toEqual(
      ["0.7", "1.50", null, true, buffer, date],
    );
  });

  it("binds a Date as the text hdb accepts for the placeholder's date or time type, in UTC", () => {
    const at = new Date("2026-09-18T17:14:28.021Z");

    expect(bindParameters([at, at, at, at], inputs(TIMESTAMP, DATE, TIME, NVARCHAR))).toEqual([
      "2026-09-18T17:14:28.021Z",
      "2026-09-18",
      "17:14:28.021",
      "2026-09-18T17:14:28.021Z",
    ]);
  });

  it("leaves a Date for a numeric placeholder to hdb, as before", () => {
    const at = new Date("2026-09-18T17:14:28.021Z");

    expect(bindParameters([at, at], inputs(DOUBLE, BIGINT))).toEqual([at, at]);
  });

  it("refuses a Date outside the years HANA can store", () => {
    expect(
      bindError(() => bindParameters([new Date("+010000-01-01T00:00:00.000Z")], inputs(TIMESTAMP))).message,
    ).toBe(
      "Parameter 1 must be a date in the years 0001 to 9999 for a TIMESTAMP placeholder; " +
        "received +010000-01-01T00:00:00.000Z",
    );
    expect(() => bindParameters([new Date("-000001-06-15T00:00:00.000Z")], inputs(DATE))).toThrow(QueryError);
  });

  it("refuses an invalid Date", () => {
    expect(bindError(() => bindParameters([new Date(Number.NaN)], inputs(TIMESTAMP))).message).toBe(
      "Parameter 1 must be a valid date for a TIMESTAMP placeholder; received Invalid Date",
    );
  });

  it("matches values to input parameters only, skipping output parameters", () => {
    const descriptions = [
      { dataType: NVARCHAR, ioType: OUTPUT },
      { dataType: INTEGER, ioType: IN_OUT },
      { dataType: NVARCHAR, ioType: INPUT },
    ];

    expect(bindParameters(["42", "x"], descriptions)).toEqual([42, "x"]);
    expect(bindError(() => bindParameters(["x", "y"], descriptions)).message).toBe(
      'Parameter 1 must be a whole number for an INTEGER placeholder; received "x"',
    );
  });

  it("shortens a long refused value in the message", () => {
    const error = bindError(() => bindParameters(["x".repeat(200)], inputs(INTEGER)));

    expect(error.message).toBe(
      `Parameter 1 must be a whole number for an INTEGER placeholder; received "${"x".repeat(40)}..." (200 characters)`,
    );
  });
});
