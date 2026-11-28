import { describe, expect, it } from "vitest";

import { normalizeResultRows, plainDecimalText } from "../../src/result-normalize.js";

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
});
