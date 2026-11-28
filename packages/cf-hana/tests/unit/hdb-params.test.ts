// cspell:words ALPHANUM BSTRING HEXTOBIN NCLOB SHORTTEXT
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { bindParameters } from "../../src/driver/hdb-params.js";
import { QueryError } from "../../src/errors.js";

// hdb type codes (lib/protocol/common/TypeCode.js) for the placeholder types these tests describe.
const TINYINT = 1;
const SMALLINT = 2;
const INTEGER = 3;
const BIGINT = 4;
const DECIMAL = 5;
const REAL = 6;
const DOUBLE = 7;
const CHAR = 8;
const VARCHAR = 9;
const NVARCHAR = 11;
const BINARY = 12;
const VARBINARY = 13;
const DATE = 14;
const TIME = 15;
const TIMESTAMP = 16;
const CLOB = 25;
const NCLOB = 26;
const BLOB = 27;
const BSTRING = 33;
const TEXT = 51;
const SHORTTEXT = 52;
const ALPHANUM = 55;
const INPUT = 1;
const IN_OUT = 2;
const OUTPUT = 4;

const FRACTION_HINT =
  "HANA typed the placeholder from what it is compared or combined with; " +
  "to pass a fraction, write CAST(? AS DECIMAL(p,s)) in place of the ?";
const BOOLEAN_HINT = "BOOLEAN placeholders travel as TINYINT: for a BOOLEAN, use true/false or 1/0";
const HEX_HINT = "To pass hex without the 0x, write HEXTOBIN(?) in place of the ?";
const SINGLE_VALUE = "must be a single value such as a string, number, Date or Buffer";
const LIST_HINT = "Each ? takes one value: for a list, write one ? per item, such as IN (?, ?)";
const UNSAFE_NUMBER =
  "is outside the range a JavaScript number holds exactly, -9007199254740991 to 9007199254740991";
const UNSAFE_NUMBER_HINT = "For a BIGINT placeholder, pass the value as a string or a bigint";

interface HdbWriter {
  getParameters(bytesAvailable: number, callback: (error: Error | null, buffer: Buffer) => void): void;
}

interface HdbWriterModule {
  create(params: { readonly types: readonly number[]; readonly values: readonly unknown[] }): HdbWriter;
}

// hdb's own parameter writer, which turns a bound value into the bytes HANA receives.
const hdbWriter: HdbWriterModule = createRequire(import.meta.url)("hdb/lib/protocol/Writer.js");

async function hdbBytes(dataType: number, value: unknown): Promise<string> {
  return await new Promise((resolve, reject) => {
    hdbWriter.create({ types: [dataType], values: [value] }).getParameters(1024, (error, buffer) => {
      if (error === null) {
        resolve(buffer.toString("hex"));
        return;
      }
      reject(error);
    });
  });
}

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

  it.each(["", "   ", "0x10", "1e3", "5.0", "12abc", "abc", "1_000"])(
    "refuses %j for an INTEGER placeholder instead of letting hdb coerce it",
    (value) => {
      const error = bindError(() => bindParameters([value], inputs(INTEGER)));

      expect(error.message).toBe(
        `Parameter 1 must be a whole number for an INTEGER placeholder; received ${JSON.stringify(value)}`,
      );
    },
  );

  it.each(["0.7", "2.5", "9.5", "-0.5", ".5", "1e-1"])(
    "refuses the fraction %j for an INTEGER placeholder and says how to pass one",
    (value) => {
      const error = bindError(() => bindParameters([value], inputs(INTEGER)));

      expect(error.message).toBe(
        `Parameter 1 must be a whole number for an INTEGER placeholder; received ${JSON.stringify(value)}. ${FRACTION_HINT}`,
      );
    },
  );

  it("gives the fraction hint for every integer placeholder type", () => {
    expect(bindError(() => bindParameters(["2.5"], inputs(BIGINT))).message).toBe(
      `Parameter 1 must be a whole number for a BIGINT placeholder; received "2.5". ${FRACTION_HINT}`,
    );
    expect(bindError(() => bindParameters(["2.5"], inputs(TINYINT))).message).toBe(
      `Parameter 1 must be true, false, or a whole number for a TINYINT or BOOLEAN placeholder; received "2.5". ${FRACTION_HINT}`,
    );
  });

  it("refuses non-integral numbers from the programmatic API", () => {
    expect(bindError(() => bindParameters([1, 0.7], inputs(INTEGER, INTEGER))).message).toBe(
      `Parameter 2 must be a whole number for an INTEGER placeholder; received 0.7. ${FRACTION_HINT}`,
    );
    expect(bindError(() => bindParameters([Number.NaN], inputs(INTEGER))).message).toBe(
      "Parameter 1 must be a whole number for an INTEGER placeholder; received NaN",
    );
    expect(bindParameters([42], inputs(INTEGER))).toEqual([42]);
  });

  it("refuses values outside the placeholder's integer range", () => {
    expect(bindError(() => bindParameters(["256"], inputs(TINYINT))).message).toBe(
      `Parameter 1 is outside the TINYINT range 0 to 255; received "256". ${BOOLEAN_HINT}`,
    );
    expect(bindError(() => bindParameters(["-1"], inputs(TINYINT))).message).toBe(
      `Parameter 1 is outside the TINYINT range 0 to 255; received "-1". ${BOOLEAN_HINT}`,
    );
    expect(bindError(() => bindParameters([-1], inputs(TINYINT))).message).toBe(
      `Parameter 1 is outside the TINYINT range 0 to 255; received -1. ${BOOLEAN_HINT}`,
    );
    expect(bindError(() => bindParameters(["32768"], inputs(SMALLINT))).message).toBe(
      'Parameter 1 is outside the SMALLINT range -32768 to 32767; received "32768"',
    );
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

  it("refuses number text beyond the DOUBLE range instead of letting HANA reject an infinity", () => {
    expect(bindError(() => bindParameters(["1e400"], inputs(DOUBLE))).message).toBe(
      "Parameter 1 is outside the DOUBLE range -1.7976931348623157e+308 to 1.7976931348623157e+308; " +
        'received "1e400"',
    );
    expect(() => bindParameters([" -1e400 "], inputs(DOUBLE))).toThrow(QueryError);
    expect(bindParameters(["1e39", "-1.7976931348623157e308", " 1 "], inputs(DOUBLE, DOUBLE, DOUBLE))).toEqual([
      "1e39",
      "-1.7976931348623157e308",
      "1",
    ]);
  });

  it("refuses number text beyond the REAL range, which is a float32", () => {
    expect(bindError(() => bindParameters(["1e39"], inputs(REAL))).message).toBe(
      "Parameter 1 is outside the REAL range -3.4028234663852886e+38 to 3.4028234663852886e+38; " +
        'received "1e39"',
    );
    expect(() => bindParameters(["-3.5e38"], inputs(REAL))).toThrow(QueryError);
    expect(bindParameters(["3.4028234663852886e38", "-3.4028234663852886e38", "1e-3"], inputs(REAL, REAL, REAL))).toEqual(
      ["3.4028234663852886e38", "-3.4028234663852886e38", "1e-3"],
    );
  });

  it("refuses numbers from the programmatic API that a REAL or DOUBLE placeholder cannot hold", () => {
    expect(bindError(() => bindParameters([Number.POSITIVE_INFINITY], inputs(DOUBLE))).message).toBe(
      "Parameter 1 must be a finite number for a DOUBLE placeholder; received Infinity",
    );
    expect(bindError(() => bindParameters([Number.NaN], inputs(REAL))).message).toBe(
      "Parameter 1 must be a finite number for a REAL placeholder; received NaN",
    );
    expect(bindError(() => bindParameters([1e39], inputs(REAL))).message).toBe(
      "Parameter 1 is outside the REAL range -3.4028234663852886e+38 to 3.4028234663852886e+38; received 1e+39",
    );
    expect(bindParameters([2.5, 1e39, -0.125], inputs(REAL, DOUBLE, DOUBLE))).toEqual([2.5, 1e39, -0.125]);
  });

  it.each(["-", "+", "e5", ".e3", ".", "-.", "", "   ", "1e", "1.2.3", "0x10", "1,5", "Infinity", "NaN", "abc"])(
    "refuses %j for a DECIMAL placeholder instead of letting hdb bind it as 0",
    (value) => {
      const error = bindError(() => bindParameters([value], inputs(DECIMAL)));

      expect(error.message).toBe(
        `Parameter 1 must be a number for a DECIMAL placeholder; received ${JSON.stringify(value)}`,
      );
    },
  );

  it("binds number text for a DECIMAL placeholder, trimmed", () => {
    expect(
      bindParameters(
        [" 1", "1 ", "-1.50", "+.5", "1.", "007", "-2.5E-3", "1e6111", "1e-6176"],
        inputs(DECIMAL, DECIMAL, DECIMAL, DECIMAL, DECIMAL, DECIMAL, DECIMAL, DECIMAL, DECIMAL),
      ),
    ).toEqual(["1", "1", "-1.50", "+.5", "1.", "007", "-2.5E-3", "1e6111", "1e-6176"]);
  });

  // hdb 0.19.12 writes these with a wrapped exponent: 1e20000 and 1000e-6179 as negative numbers,
  // 1e4294967301 as 1e5. The exponent counts hdb's own digits: it keeps at most 34, rounding the
  // rest, and drops only fraction zeros.
  it.each([
    "1e20000",
    "1e4294967301",
    "1e-7000",
    "0.1e-6176",
    "1000e-6179",
    `1${"0".repeat(34)}e6100`,
    `${"9".repeat(34)}e6112`,
    "0e7000",
  ])("refuses the DECIMAL text %j, whose exponent hdb would write out of range", (value) => {
    expect(bindError(() => bindParameters([value], inputs(DECIMAL))).message).toBe(
      `Parameter 1 is too large or too small for a DECIMAL placeholder; received ${JSON.stringify(value)}`,
    );
  });

  it("binds DECIMAL text at the edges of the exponents hdb can write", () => {
    const values = ["0.5e6112", "1000e-6176", `${"9".repeat(34)}e6111`, `1${"0".repeat(32)}5e6000`, "0.000e-10"];

    expect(bindParameters(values, values.map(() => ({ dataType: DECIMAL, ioType: INPUT })))).toEqual(values);
  });

  it.each([
    "1.0000000000000000000000000000000001",
    "12345678901234567890123456789012345678",
    `${"9".repeat(35)}e6076`,
  ])("refuses DECIMAL text %j, whose digits past the 34th the driver would round away", (value) => {
    expect(bindError(() => bindParameters([value], inputs(DECIMAL))).message).toBe(
      `Parameter 1 has more significant digits than the driver writes for a DECIMAL placeholder ` +
        `(at most 34); received ${JSON.stringify(value)}. Pass it as text through TO_DECIMAL(?) in place of the ?`,
    );
  });

  it("refuses a bigint with more than 34 significant digits for a DECIMAL placeholder", () => {
    expect(bindError(() => bindParameters([12345678901234567890123456789012345678n], inputs(DECIMAL))).message).toContain(
      "has more significant digits than the driver writes for a DECIMAL placeholder (at most 34)",
    );
  });

  it("binds DECIMAL text whose only extra digits are leading or trailing zeros", () => {
    const values = [`1${"0".repeat(40)}`, `0.${"0".repeat(40)}1`, `${"1".repeat(34)}.000000`];

    expect(bindParameters(values, values.map(() => ({ dataType: DECIMAL, ioType: INPUT })))).toEqual(values);
  });

  it("binds finite numbers and NULL for a DECIMAL placeholder and refuses NaN and infinities", () => {
    expect(bindParameters([1.5, -2, 1e-300, null], inputs(DECIMAL, DECIMAL, DECIMAL, DECIMAL))).toEqual([
      1.5,
      -2,
      1e-300,
      null,
    ]);
    expect(bindError(() => bindParameters([Number.NaN], inputs(DECIMAL))).message).toBe(
      "Parameter 1 must be a finite number for a DECIMAL placeholder; received NaN",
    );
    expect(() => bindParameters([Number.NEGATIVE_INFINITY], inputs(DECIMAL))).toThrow(QueryError);
  });

  it("binds 0x hex text for binary placeholders as its bytes", () => {
    expect(
      bindParameters(["0xABcd", " 0x0a ", "0X00ff", "0x"], inputs(VARBINARY, BINARY, BLOB, BSTRING)),
    ).toEqual([Buffer.from([0xab, 0xcd]), Buffer.from([0x0a]), Buffer.from([0x00, 0xff]), Buffer.alloc(0)]);
  });

  it("keeps Buffers and NULL for binary placeholders as they are", () => {
    const buffer = Buffer.from("ab");

    expect(bindParameters([buffer, null], inputs(VARBINARY, BLOB))).toEqual([buffer, null]);
    expect(bindParameters([buffer], inputs(VARBINARY))[0]).toBe(buffer);
  });

  it.each(["ABCD", "0xABC", "0xZZ", "0x 12", "hello", ""])(
    "refuses %j for a binary placeholder and suggests 0x or HEXTOBIN",
    (value) => {
      const error = bindError(() => bindParameters([value], inputs(VARBINARY)));

      expect(error.message).toBe(
        "Parameter 1 must be 0x followed by an even number of hex digits for a VARBINARY placeholder; " +
          `received ${JSON.stringify(value)}. ${HEX_HINT}`,
      );
    },
  );

  it("names the binary placeholder type in the message", () => {
    expect(bindError(() => bindParameters(["x"], inputs(BLOB))).message).toBe(
      `Parameter 1 must be 0x followed by an even number of hex digits for a BLOB placeholder; received "x". ${HEX_HINT}`,
    );
    expect(bindError(() => bindParameters(["x"], inputs(BINARY))).message).toContain("for a BINARY placeholder");
  });

  it("leaves text, DECIMAL, NULL, and non-text values for hdb to bind", () => {
    const buffer = Buffer.from("ab");
    const date = new Date(0);
    // A Buffer goes to a binary placeholder: on a numeric one hdb would read it as a number.
    expect(bindParameters(["0.7", "1.50", null, true, buffer, date], inputs(NVARCHAR, DECIMAL, INTEGER, INTEGER, VARBINARY, INTEGER))).toEqual(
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

  // A pattern that backtracks quadratically takes seconds on these; the checks take about a millisecond.
  it("checks long malformed number text in linear time", () => {
    const digits = `${"1".repeat(30_000)}x`;
    const started = performance.now();

    expect(() => bindParameters([digits], inputs(INTEGER))).toThrow(QueryError);
    expect(() => bindParameters([digits], inputs(DOUBLE))).toThrow(QueryError);
    expect(() => bindParameters([digits], inputs(DECIMAL))).toThrow(QueryError);
    expect(() => bindParameters([`0.${"0".repeat(30_000)}1`], inputs(DECIMAL))).toThrow(QueryError);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("shortens a long refused value in the message", () => {
    const error = bindError(() => bindParameters(["x".repeat(200)], inputs(INTEGER)));

    expect(error.message).toBe(
      `Parameter 1 must be a whole number for an INTEGER placeholder; received "${"x".repeat(40)}..." (200 characters)`,
    );
  });
});

describe("bindParameters: one value per placeholder", () => {
  it("refuses undefined, which hdb would bind as NULL, also when no placeholder is described", () => {
    const message = "Parameter 2 has no value; received undefined. Pass null to bind NULL";

    expect(bindError(() => bindParameters([1, undefined], inputs(INTEGER, NVARCHAR))).message).toBe(message);
    expect(bindError(() => bindParameters([1, undefined], undefined)).message).toBe(message);
  });

  it.each([
    [INTEGER, "an INTEGER"],
    [DOUBLE, "a DOUBLE"],
    [DECIMAL, "a DECIMAL"],
  ])("refuses a Buffer for a %s placeholder, which hdb would read as a number", (dataType, placeholder) => {
    expect(bindError(() => bindParameters([Buffer.from("0x10")], inputs(dataType))).message).toBe(
      `Parameter 1 must be a number for ${placeholder} placeholder; received a Buffer of 4 bytes`,
    );
  });

  it("refuses an array value, naming its position, before hdb sees it", () => {
    expect(bindError(() => bindParameters(["a", ["b", "c"]], inputs(NVARCHAR, NVARCHAR))).message).toBe(
      `Parameter 2 ${SINGLE_VALUE}; received an array of 2 items. ${LIST_HINT}`,
    );
  });

  // hdb runs the statement once per inner array when the first value is an array, so a
  // write would change rows once for each of them.
  it("refuses nested arrays, which hdb would run as a batch of statements", () => {
    expect(
      bindError(() => bindParameters([["a", "b"], ["c", "d"]], inputs(NVARCHAR, NVARCHAR))).message,
    ).toBe(`Parameter 1 ${SINGLE_VALUE}; received an array of 2 items. ${LIST_HINT}`);
  });

  it("refuses arrays and plain objects when hdb describes no parameters", () => {
    expect(bindError(() => bindParameters([["a"]], undefined)).message).toBe(
      `Parameter 1 ${SINGLE_VALUE}; received an array of 1 item. ${LIST_HINT}`,
    );
    expect(bindError(() => bindParameters([1, []], undefined)).message).toBe(
      `Parameter 2 ${SINGLE_VALUE}; received an empty array. ${LIST_HINT}`,
    );
    expect(bindError(() => bindParameters([1, { id: 1 }], undefined)).message).toBe(
      `Parameter 2 ${SINGLE_VALUE}; received an object`,
    );
    expect(bindError(() => bindParameters([Object.create(null)], inputs(INTEGER))).message).toBe(
      `Parameter 1 ${SINGLE_VALUE}; received an object`,
    );
  });

  it("keeps Buffer and Date values, which are objects too", () => {
    const buffer = Buffer.from("ab");
    const date = new Date(0);

    const bound = bindParameters([buffer, date], undefined);

    expect(bound[0]).toBe(buffer);
    expect(bound[1]).toBe(date);
  });
});

describe("bindParameters: JavaScript values for text placeholders", () => {
  it("binds numbers, booleans and bigints as their text", () => {
    expect(
      bindParameters(
        [12345, -1.5, true, false, 10n, 0, 7],
        inputs(NVARCHAR, VARCHAR, CHAR, SHORTTEXT, ALPHANUM, NCLOB, TEXT),
      ),
    ).toEqual(["12345", "-1.5", "true", "false", "10", "0", "7"]);
  });

  it("hands hdb's string writer text where it refused the number", async () => {
    await expect(hdbBytes(NVARCHAR, 12345)).rejects.toThrow("Argument must be a string");

    const [bound] = bindParameters([12345], inputs(NVARCHAR));

    await expect(hdbBytes(NVARCHAR, bound)).resolves.toBe(await hdbBytes(NVARCHAR, "12345"));
  });

  it("refuses NaN and infinities, which have no text a column holds", () => {
    expect(bindError(() => bindParameters([Number.NaN], inputs(NVARCHAR))).message).toBe(
      "Parameter 1 must be a finite number for an NVARCHAR placeholder; received NaN",
    );
    expect(bindError(() => bindParameters([Number.POSITIVE_INFINITY], inputs(VARCHAR))).message).toBe(
      "Parameter 1 must be a finite number for a VARCHAR placeholder; received Infinity",
    );
  });

  it("refuses a Buffer for a character placeholder, which hdb writes from text only", () => {
    expect(bindError(() => bindParameters([Buffer.from("abc")], inputs(NVARCHAR))).message).toBe(
      "Parameter 1 must be text, not a Buffer, for an NVARCHAR placeholder; received a Buffer of 3 bytes",
    );
    expect(bindError(() => bindParameters([Buffer.from("a")], inputs(VARCHAR))).message).toBe(
      "Parameter 1 must be text, not a Buffer, for a VARCHAR placeholder; received a Buffer of 1 byte",
    );
    expect(bindError(() => bindParameters([Buffer.alloc(0)], inputs(ALPHANUM))).message).toBe(
      "Parameter 1 must be text, not a Buffer, for an ALPHANUM placeholder; received an empty Buffer",
    );
  });

  it("keeps a Buffer for a character LOB placeholder, which hdb writes as the LOB's bytes", () => {
    const buffer = Buffer.from("abc");

    expect(bindParameters([buffer, buffer, buffer], inputs(CLOB, NCLOB, TEXT))).toEqual([buffer, buffer, buffer]);
  });

  it("keeps text and NULL for text placeholders as they are", () => {
    expect(bindParameters(["0.7", null, " x "], inputs(NVARCHAR, NVARCHAR, NCLOB))).toEqual(["0.7", null, " x "]);
  });
});

describe("bindParameters: bigints and unsafe numbers for numeric placeholders", () => {
  it("binds a bigint for an integer placeholder, as a number when safe and as exact text beyond", () => {
    expect(
      bindParameters(
        [42n, 9_223_372_036_854_775_807n, -9_007_199_254_740_993n, 255n, -32_768n],
        inputs(INTEGER, BIGINT, BIGINT, TINYINT, SMALLINT),
      ),
    ).toEqual([42, "9223372036854775807", "-9007199254740993", 255, -32768]);
  });

  it("hands hdb's BIGINT writer the exact bytes of a bigint beyond 2^53", async () => {
    const value = 9_007_199_254_740_993n;
    const expected = Buffer.alloc(9);
    expected[0] = BIGINT;
    expected.writeBigInt64LE(value, 1);
    await expect(hdbBytes(BIGINT, value)).rejects.toThrow("Cannot convert a BigInt value to a number");

    const [bound] = bindParameters([value], inputs(BIGINT));

    await expect(hdbBytes(BIGINT, bound)).resolves.toBe(expected.toString("hex"));
  });

  it("refuses a bigint outside the placeholder's integer range", () => {
    expect(bindError(() => bindParameters([256n], inputs(TINYINT))).message).toBe(
      `Parameter 1 is outside the TINYINT range 0 to 255; received 256n. ${BOOLEAN_HINT}`,
    );
    expect(bindError(() => bindParameters([2_147_483_648n], inputs(INTEGER))).message).toBe(
      "Parameter 1 is outside the INTEGER range -2147483648 to 2147483647; received 2147483648n",
    );
    expect(bindError(() => bindParameters([9_223_372_036_854_775_808n], inputs(BIGINT))).message).toBe(
      "Parameter 1 is outside the BIGINT range -9223372036854775808 to 9223372036854775807; " +
        "received 9223372036854775808n",
    );
  });

  it("binds a bigint for a DECIMAL placeholder as its exact digits", () => {
    expect(bindParameters([123n, -5n, 10n ** 40n], inputs(DECIMAL, DECIMAL, DECIMAL))).toEqual([
      "123",
      "-5",
      `1${"0".repeat(40)}`,
    ]);
  });

  it("binds a bigint for REAL and DOUBLE placeholders as its digits, range-checked", () => {
    expect(bindParameters([10n, -3n], inputs(DOUBLE, REAL))).toEqual(["10", "-3"]);
    expect(bindError(() => bindParameters([10n ** 39n], inputs(REAL))).message).toBe(
      "Parameter 1 is outside the REAL range -3.4028234663852886e+38 to 3.4028234663852886e+38; " +
        `received 1${"0".repeat(39)}n`,
    );
  });

  it("refuses a JavaScript number past the safe integers for a BIGINT placeholder", () => {
    // 2^53 + 1, written as a JavaScript number, is already 2^53: 9007199254740992.
    expect(bindError(() => bindParameters([2 ** 53 + 1], inputs(BIGINT))).message).toBe(
      `Parameter 1 ${UNSAFE_NUMBER}; received 9007199254740992. ${UNSAFE_NUMBER_HINT}`,
    );
    expect(bindError(() => bindParameters([-(2 ** 63)], inputs(BIGINT))).message).toBe(
      `Parameter 1 ${UNSAFE_NUMBER}; received -9223372036854776000. ${UNSAFE_NUMBER_HINT}`,
    );
    expect(bindParameters([9_007_199_254_740_991, -9_007_199_254_740_991], inputs(BIGINT, BIGINT))).toEqual([
      9_007_199_254_740_991,
      -9_007_199_254_740_991,
    ]);
  });

  it("still names the BIGINT range for a number beyond it", () => {
    expect(bindError(() => bindParameters([2 ** 63], inputs(BIGINT))).message).toBe(
      "Parameter 1 is outside the BIGINT range -9223372036854775808 to 9223372036854775807; " +
        "received 9223372036854776000",
    );
  });

  it("leaves a bigint for hdb when the placeholder takes no number or is not described", () => {
    expect(bindParameters([10n], undefined)).toEqual([10n]);
    expect(bindParameters([10n], inputs(VARBINARY))).toEqual([10n]);
  });
});
