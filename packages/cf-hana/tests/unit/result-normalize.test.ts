import { describe, expect, it } from "vitest";

import {
  createRow,
  normalizeResultRows,
  plainDecimalText,
  rowCell,
} from "../../src/result-normalize.js";

describe("row construction and reads", () => {
  it("creates every column as an own property, whatever its name", () => {
    const row = createRow([
      ["__proto__", Buffer.from([1])],
      ["constructor", "c"],
      ["toString", 3],
    ]);

    // A Buffer assigned through the inherited `__proto__` setter would have become the row's prototype.
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.keys(row)).toEqual(["__proto__", "constructor", "toString"]);
    expect(rowCell(row, "__proto__")).toEqual(Buffer.from([1]));
    expect(rowCell(row, "constructor")).toBe("c");
    expect(rowCell(row, "toString")).toBe(3);
  });

  it("reads a column the row does not hold as NULL rather than an inherited member", () => {
    expect(rowCell({}, "__proto__")).toBeNull();
    expect(rowCell({}, "constructor")).toBeNull();
    expect(rowCell({ A: null }, "A")).toBeNull();
    expect(rowCell({ A: 0 }, "A")).toBe(0);
  });
});

describe("plainDecimalText", () => {
  it.each([
    ["8e+1", "80"],
    ["5e-1", "0.5"],
    ["1e+0", "1"],
    ["1.25e+0", "1.25"],
    ["1.234567891e+6", "1234567.891"],
    ["1.2e-6", "0.0000012"],
    ["-4.275e+1", "-42.75"],
    ["-5e-1", "-0.5"],
    ["0e+0", "0"],
    ["-0e+0", "0"],
    ["0e-5", "0"],
    ["1e+20", "100000000000000000000"],
    ["80e+1", "800"],
    ["1E5", "100000"],
    ["9.999999999999999999999999999999999e+33", "9999999999999999999999999999999999"],
    ["1e-35", "0.00000000000000000000000000000000001"],
  ])("rewrites %s as %s", (input, expected) => {
    expect(plainDecimalText(input)).toBe(expected);
  });

  it.each([
    // Fixed-scale decimals already arrive in plain form and keep their scale.
    ["123.4500"],
    ["-0.10"],
    // More than 34 padding zeros would bury the digits; exponent form stays.
    ["1e+35"],
    ["1e-36"],
    ["abc"],
    [""],
    ["1.e+5"],
    ["e+5"],
    ["1e+"],
  ])("leaves %s unchanged", (input) => {
    expect(plainDecimalText(input)).toBe(input);
  });
});

describe("normalizeResultRows", () => {
  it("normalizes only DECIMAL and BOOLEAN columns and keeps untouched rows by reference", () => {
    const untouched = { NAME: "8e+1", AMOUNT: "12.50", FLAG: null };
    const rows = [{ NAME: "8e+1", AMOUNT: "1.5e+1", FLAG: 1 }, untouched];

    const normalized = normalizeResultRows(rows, [
      { name: "NAME", typeName: "NVARCHAR" },
      { name: "AMOUNT", typeName: "DECIMAL" },
      { name: "FLAG", typeName: "BOOLEAN" },
    ]);

    expect(normalized).toEqual([{ NAME: "8e+1", AMOUNT: "15", FLAG: true }, untouched]);
    expect(normalized[1]).toBe(untouched);
    expect(rows[0]).toEqual({ NAME: "8e+1", AMOUNT: "1.5e+1", FLAG: 1 });
  });

  it("uses the type of the last column with a repeated name, whose value the driver row keeps", () => {
    // hdb builds each row as an object literal, so the last of two same-named columns wins.
    const normalized = normalizeResultRows(
      [{ FLAG: 1, V: "1e+5" }],
      [
        { name: "FLAG", typeName: "BOOLEAN" },
        { name: "V", typeName: "DECIMAL" },
        { name: "FLAG", typeName: "INTEGER" },
        { name: "V", typeName: "NVARCHAR" },
      ],
    );

    expect(normalized).toEqual([{ FLAG: 1, V: "1e+5" }]);
  });

  it("normalizes a column aliased __proto__ as an ordinary own property", () => {
    const rows = [createRow([["__proto__", 1], ["constructor", "2.5e+0"]])];

    const [normalized] = normalizeResultRows(rows, [
      { name: "__proto__", typeName: "BOOLEAN" },
      { name: "constructor", typeName: "DECIMAL" },
    ]);

    expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
    expect(Object.keys(normalized ?? {})).toEqual(["__proto__", "constructor"]);
    expect(rowCell(normalized ?? {}, "__proto__")).toBe(true);
    expect(rowCell(normalized ?? {}, "constructor")).toBe("2.5");
  });

  it("leaves a typed column the row does not hold absent, never reading an inherited member", () => {
    const row = { B: "1" };

    const [normalized] = normalizeResultRows([row], [
      { name: "constructor", typeName: "DECIMAL" },
      { name: "__proto__", typeName: "BOOLEAN" },
    ]);

    expect(normalized).toBe(row);
  });
});
