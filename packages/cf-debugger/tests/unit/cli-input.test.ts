import { describe, expect, it } from "vitest";

import {
  parseOptionalInteger,
  parseSeconds,
  readOptionalScopeOption,
  readRequiredOption,
} from "../../src/cli-input.js";

describe("readRequiredOption", () => {
  it("returns a provided value unchanged", () => {
    expect(readRequiredOption(" demo-app ", "--app or selector")).toBe(" demo-app ");
  });

  it.each([
    ["an omitted", undefined],
    ["an empty", ""],
    ["a whitespace-only", "  \t "],
  ])("rejects %s value with the flag name", (_name, value) => {
    expect(() => readRequiredOption(value, "--app or selector")).toThrow(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: "Missing required option --app or selector.",
      }),
    );
  });
});

describe("parseOptionalInteger", () => {
  it("leaves an omitted option undefined", () => {
    expect(parseOptionalInteger(undefined, "--port", 1, 65_535)).toBeUndefined();
  });

  it("accepts integers on both inclusive bounds", () => {
    expect(parseOptionalInteger("1", "--port", 1, 65_535)).toBe(1);
    expect(parseOptionalInteger("65535", "--port", 1, 65_535)).toBe(65_535);
    expect(parseOptionalInteger("0", "--instance", 0)).toBe(0);
  });

  it.each(["", "-1", "1.5", "1e3", " 7", "0x10", "seven"])(
    "rejects the non-integer text %j",
    (raw) => {
      expect(() => parseOptionalInteger(raw, "--port", 1, 65_535)).toThrow(
        expect.objectContaining({ code: "UNSAFE_INPUT", message: "--port must be an integer." }),
      );
    },
  );

  it("rejects values outside the inclusive range with both bounds in the message", () => {
    expect(() => parseOptionalInteger("0", "--port", 1, 65_535)).toThrow(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: "--port must be from 1 to 65535.",
      }),
    );
    expect(() => parseOptionalInteger("65536", "--port", 1, 65_535)).toThrow(
      expect.objectContaining({ message: "--port must be from 1 to 65535." }),
    );
  });

  it("rejects digit strings beyond the safe integer range when no maximum is given", () => {
    expect(() => parseOptionalInteger("9007199254740993", "--node-pid", 1)).toThrow(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: `--node-pid must be from 1 to ${Number.MAX_SAFE_INTEGER.toString()}.`,
      }),
    );
  });
});

describe("parseSeconds", () => {
  it("converts whole seconds to milliseconds", () => {
    expect(parseSeconds("30", "--timeout")).toBe(30_000);
  });

  it("keeps an omitted duration undefined", () => {
    expect(parseSeconds(undefined, "--timeout")).toBeUndefined();
  });

  it("rejects a zero duration in seconds, naming the flag", () => {
    expect(() => parseSeconds("0", "--timeout")).toThrow(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: "--timeout must be a positive whole number of seconds.",
      }),
    );
  });

  it("reports an explicit upper bound in seconds", () => {
    expect(() => parseSeconds("1801", "--startup-timeout", 1_800)).toThrow(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: "--startup-timeout must be a whole number of seconds from 1 to 1800.",
      }),
    );
  });
});

describe("readOptionalScopeOption", () => {
  it("keeps an omitted scope option omitted so the current cf target can supply it", () => {
    expect(readOptionalScopeOption(undefined, "--org")).toBeUndefined();
    expect(readOptionalScopeOption("org-a", "--org")).toBe("org-a");
  });

  it.each([
    ["an empty", ""],
    ["a whitespace-only", "  "],
  ])("rejects %s value instead of filling it from the current target", (_name, value) => {
    expect(() => readOptionalScopeOption(value, "--org")).toThrow(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: "--org must not be empty; omit it to use the current cf target.",
      }),
    );
  });

  it("rejects surrounding whitespace instead of trimming it", () => {
    expect(() => readOptionalScopeOption(" dev", "--space")).toThrow(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: "--space must not contain surrounding whitespace.",
      }),
    );
  });
});
