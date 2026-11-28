import { describe, expect, it } from "vitest";

import { integerOption } from "../../src/cli-options.js";

describe("integerOption", () => {
  const parseRow = integerOption("--row");

  it("parses integers, including surrounding spaces and a sign", () => {
    expect(parseRow("42")).toBe(42);
    expect(parseRow(" 7 ")).toBe(7);
    expect(parseRow("-3")).toBe(-3);
  });

  it("names the option when the value is not an integer", () => {
    expect(() => parseRow("abc")).toThrow('--row must be an integer; received "abc"');
    expect(() => parseRow("1.5")).toThrow('--row must be an integer; received "1.5"');
    expect(() => parseRow("")).toThrow('--row must be an integer; received ""');
  });

  it("names the option when the integer is too large to be exact", () => {
    expect(() => parseRow("99999999999999999999")).toThrow(
      '--row must be a safe integer; received "99999999999999999999"',
    );
  });
});
