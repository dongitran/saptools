// cspell:words DAYDATE SECONDDATE SECONDTIME
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { bindParameters } from "../../src/driver/hdb-params.js";
import { QueryError } from "../../src/errors.js";

// hdb type codes (lib/protocol/common/TypeCode.js). HANA reports DAYDATE, SECONDDATE and
// SECONDTIME placeholders as DATE, TIMESTAMP and TIME at the data format version hdb uses.
const DATE = 14;
const TIME = 15;
const TIMESTAMP = 16;
const NVARCHAR = 11;
const INPUT = 1;

const DATE_REQUIREMENT =
  "must be a valid date (YYYY-MM-DD, YYYY/MM/DD or YYYYMMDD) or a timestamp for a DATE placeholder";
const TIME_REQUIREMENT =
  "must be a valid time (HH:MM or HH:MM:SS[.fff], 24-hour or with AM/PM) or a timestamp for a TIME placeholder";
const TIMESTAMP_REQUIREMENT =
  "must be a valid date (YYYY-MM-DD, YYYY/MM/DD or YYYYMMDD), optionally followed by T or a space and a time " +
  "(HH:MM or HH:MM:SS[.fff], 24-hour or with AM/PM), for a TIMESTAMP placeholder";

interface HdbWriter {
  getParameters(bytesAvailable: number, callback: (error: Error | null, buffer: Buffer) => void): void;
}

interface HdbWriterModule {
  create(params: { readonly types: readonly number[]; readonly values: readonly unknown[] }): HdbWriter;
}

// hdb's own parameter writer, which turns the bound text into the bytes HANA receives.
const hdbWriter: HdbWriterModule = createRequire(import.meta.url)("hdb/lib/protocol/Writer.js");

async function hdbBytes(dataType: number, value: string): Promise<string> {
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

function bound(dataType: number, value: string): string {
  const [result] = bindParameters([value], [{ dataType, ioType: INPUT }]);
  if (typeof result !== "string") {
    throw new TypeError(`expected bound text, received ${typeof result}`);
  }
  return result;
}

function refusal(dataType: number, value: string): string {
  try {
    bindParameters([value], [{ dataType, ioType: INPUT }]);
  } catch (error) {
    if (error instanceof QueryError) {
      return error.message;
    }
    throw error;
  }
  throw new Error(`expected ${JSON.stringify(value)} to be refused`);
}

/** Text each placeholder type now binds, and the text hdb receives for it. */
const DATE_CASES: [string, string][] = [
  ["2026-09-18", "2026-09-18"],
  ["2026-1-2", "2026-01-02"],
  ["2026/01/02", "2026-01-02"],
  ["2026/1/2", "2026-01-02"],
  ["20260102", "2026-01-02"],
  ["  2026-01-02  ", "2026-01-02"],
  ["0001-01-01", "0001-01-01"],
  ["9999-12-31", "9999-12-31"],
  ["2026-09-18T17:14:28.021Z", "2026-09-18"],
  ["2026-09-18 03:04 PM", "2026-09-18"],
  ["20260918 04:13", "2026-09-18"],
];
const TIME_CASES: [string, string][] = [
  ["3:04:05", "03:04:05"],
  ["03:04", "03:04:00"],
  ["3:04", "03:04:00"],
  ["00:00:00", "00:00:00"],
  ["23:59:59", "23:59:59"],
  ["03:04:05.678", "03:04:05.678"],
  ["03:04:05 PM", "15:04:05"],
  ["3:04 pm", "15:04:00"],
  ["11:59:59PM", "23:59:59"],
  ["12:00 AM", "00:00:00"],
  ["12:30:15 PM", "12:30:15"],
  ["1:02:03.5 am", "01:02:03.5"],
  ["10:00:00Z", "10:00:00"],
  ["10:00:00 Z", "10:00:00"],
  ["10:00:00+07:00", "10:00:00"],
  ["10:00-0530", "10:00:00"],
  ["2026-09-18T17:14:28.021Z", "17:14:28.021"],
  ["2026/09/18 3:04 PM", "15:04:00"],
];
const TIMESTAMP_CASES: [string, string][] = [
  ["2026-09-18", "2026-09-18 00:00:00"],
  ["2026/09/18 00:00:00", "2026-09-18 00:00:00"],
  ["2026-09-18 04:13", "2026-09-18 04:13:00"],
  ["20260918", "2026-09-18 00:00:00"],
  ["20260918 4:13:09", "2026-09-18 04:13:09"],
  ["2026-9-8t1:02", "2026-09-08 01:02:00"],
  ["2026-09-18   3:04 PM", "2026-09-18 15:04:00"],
  ["2026-09-18T17:14:28.021Z", "2026-09-18 17:14:28.021"],
  ["2026-09-18T17:14:28.0211234+07:00", "2026-09-18 17:14:28.0211234"],
  ["2026-09-18 17:14:28-0530", "2026-09-18 17:14:28"],
  [" 2026-09-18T17:14:28 ", "2026-09-18 17:14:28"],
];

describe("bindParameters for DATE placeholders", () => {
  it.each(DATE_CASES)("binds %j as %j", (value, expected) => {
    expect(bound(DATE, value)).toBe(expected);
  });

  it.each(["2024-02-29", "2000-02-29", "1600-02-29", "1500-02-29", "0004-02-29"])(
    "binds the leap day %j",
    (value) => {
      expect(bound(DATE, value)).toBe(value);
    },
  );

  it.each([
    "x2026-01-02y",
    "2026-01-02y",
    "2026-01-02Z",
    "2026-13-01",
    "2026-00-10",
    "2026-01-00",
    "2026-01-32",
    "2026-04-31",
    "2026-02-29",
    "1900-02-29",
    "1700-02-29",
    "0000-01-01",
    "2026-01/02",
    "26-01-02",
    "2026-001-02",
    "202601020",
    "2026.01.02",
    "2026-01-02T",
    "2026-01-02T25:00",
    "10:00",
    "",
  ])("refuses %j", (value) => {
    expect(refusal(DATE, value)).toBe(`Parameter 1 ${DATE_REQUIREMENT}; received ${JSON.stringify(value)}`);
  });
});

describe("bindParameters for TIME placeholders", () => {
  it.each(TIME_CASES)("binds %j as %j", (value, expected) => {
    expect(bound(TIME, value)).toBe(expected);
  });

  // hdb rounds the seconds to milliseconds, which would write 59.9999 as an invalid 60.000.
  it("keeps a fraction just below a minute from rounding up to second 60", () => {
    expect(bound(TIME, "23:59:59.9999")).toBe("23:59:59.999");
    expect(bound(TIME, "10:00:58.9999")).toBe("10:00:58.9999");
    expect(bound(TIMESTAMP, "2026-12-31 23:59:59.99951")).toBe("2026-12-31 23:59:59.999");
  });

  it.each([
    "24:00",
    "23:60",
    "23:59:60",
    "13:00 PM",
    "0:30 AM",
    "3:4",
    "123:04",
    "03:04:05y",
    "x03:04:05",
    "03:04.5",
    "03:04:05.",
    "03:04:05 XM",
    "10:00:00+25:00",
    "2026-09-18",
    "PM",
    "",
  ])("refuses %j", (value) => {
    expect(refusal(TIME, value)).toBe(`Parameter 1 ${TIME_REQUIREMENT}; received ${JSON.stringify(value)}`);
  });
});

describe("bindParameters for TIMESTAMP placeholders", () => {
  it.each(TIMESTAMP_CASES)("binds %j as %j", (value, expected) => {
    expect(bound(TIMESTAMP, value)).toBe(expected);
  });

  it.each([
    "2026-09-18 25:00",
    "2026-02-30 10:00",
    "x2026-09-18 10:00",
    "2026-09-18 10:00y",
    "2026-09-18 10:00 +25:00",
    "2026-09-18 10:00:00.",
    "2026-09-18 T10:00",
    "2026-09-18T",
    "2026-09-18Z",
    "2026-09-18 +07:00",
    "10:00",
    "18.09.2026 10:00",
    "",
  ])("refuses %j", (value) => {
    expect(refusal(TIMESTAMP, value)).toBe(
      `Parameter 1 ${TIMESTAMP_REQUIREMENT}; received ${JSON.stringify(value)}`,
    );
  });

  // A pattern that backtracks quadratically takes seconds on these; the checks take about a millisecond.
  it("checks long malformed text in linear time", () => {
    const spaces = " ".repeat(30_000);
    const started = performance.now();

    expect(() => bindParameters([`1:00${spaces}x`], [{ dataType: TIME, ioType: INPUT }])).toThrow(QueryError);
    expect(() => bindParameters([`2026-09-18 1:00${spaces}x`], [{ dataType: TIMESTAMP, ioType: INPUT }])).toThrow(
      QueryError,
    );
    expect(() => bindParameters([`2026-09-18${spaces}x`], [{ dataType: DATE, ioType: INPUT }])).toThrow(QueryError);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("shortens a long refused value in the message", () => {
    const value = `2026-09-18 ${"x".repeat(60)}`;

    expect(refusal(TIMESTAMP, value)).toBe(
      `Parameter 1 ${TIMESTAMP_REQUIREMENT}; received ${JSON.stringify(`${value.slice(0, 40)}...`)} (71 characters)`,
    );
  });
});

describe("bindParameters for date and time text that hdb already took", () => {
  it.each([
    [TIMESTAMP, "2026-09-18T17:14:28.021Z"],
    [TIMESTAMP, "2026-09-18T17:14:28.0211234+07:00"],
    [TIMESTAMP, "2026-09-18 17:14:28-0530"],
    [TIMESTAMP, "2026-09-18T17:14:28"],
    [TIMESTAMP, "2026-09-18 00:00:00.5"],
    [DATE, "2026-09-18T17:14:28.021Z"],
    [DATE, "2026-09-18 17:14:28+07:00"],
    [DATE, "2026-09-18"],
    [TIME, "2026-09-18T17:14:28.021Z"],
    [TIME, "17:14:28.5"],
    [TIME, "17:14:28"],
  ])("makes hdb write the same bytes for type %i and %j", async (dataType, value) => {
    expect(await hdbBytes(dataType, bound(dataType, value))).toBe(await hdbBytes(dataType, value));
  });

  it("hands hdb only text its DATE, TIME and TIMESTAMP writers take", async () => {
    const written = [
      ...DATE_CASES.map(async ([, text]) => await hdbBytes(DATE, text)),
      ...TIME_CASES.map(async ([, text]) => await hdbBytes(TIME, text)),
      ...TIMESTAMP_CASES.map(async ([, text]) => await hdbBytes(TIMESTAMP, text)),
    ];

    expect(await Promise.all(written)).toHaveLength(DATE_CASES.length + TIME_CASES.length + TIMESTAMP_CASES.length);
  });

  it("makes hdb write the forms it refused", async () => {
    expect(await hdbBytes(TIMESTAMP, bound(TIMESTAMP, "2026/09/18 3:04 PM"))).toBe(
      await hdbBytes(TIMESTAMP, "2026-09-18 15:04:00"),
    );
    expect(await hdbBytes(DATE, bound(DATE, "20260102"))).toBe(await hdbBytes(DATE, "2026-01-02"));
    expect(await hdbBytes(TIME, bound(TIME, "3:04"))).toBe(await hdbBytes(TIME, "03:04:00"));
  });
});

describe("bindParameters for values that are not date or time text", () => {
  it("leaves NULL and text for text placeholders as they are", () => {
    expect(bindParameters([null, null, null, "x2026-01-02y"], [
      { dataType: DATE, ioType: INPUT },
      { dataType: TIME, ioType: INPUT },
      { dataType: TIMESTAMP, ioType: INPUT },
      { dataType: NVARCHAR, ioType: INPUT },
    ])).toEqual([null, null, null, "x2026-01-02y"]);
  });
});
