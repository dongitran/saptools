import { describe, expect, it } from "vitest";

import {
  parseOptionalInteger,
  parseSeconds,
  readOptionalScopeOption,
  readRequiredOption,
} from "../../src/cli-input.js";

describe("CLI option parsing", () => {
  it("names the flag and the range when an integer option is out of range", () => {
    expect(parseOptionalInteger(undefined, "--port", 1, 65_535)).toBeUndefined();
    expect(parseOptionalInteger("8080", "--port", 1, 65_535)).toBe(8080);
    expect(() => parseOptionalInteger("70000", "--port", 1, 65_535)).toThrowError(
      "--port must be from 1 to 65535.",
    );
    expect(() => parseOptionalInteger("1.5", "--instance", 0)).toThrowError("--instance must be an integer.");
  });

  it("converts seconds and reports limits in seconds", () => {
    expect(parseSeconds(undefined, "--timeout")).toBeUndefined();
    expect(parseSeconds("5", "--timeout")).toBe(5_000);
    expect(() => parseSeconds("0", "--timeout")).toThrowError(
      "--timeout must be a positive whole number of seconds.",
    );
    expect(() => parseSeconds("1801", "--startup-timeout", 1_800)).toThrowError(
      "--startup-timeout must be a whole number of seconds from 1 to 1800.",
    );
  });

  it("keeps an omitted scope option omitted and rejects an empty or padded one", () => {
    expect(readOptionalScopeOption(undefined, "--org")).toBeUndefined();
    expect(readOptionalScopeOption("org-a", "--org")).toBe("org-a");
    expect(() => readOptionalScopeOption("", "--org")).toThrowError(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: "--org must not be empty; omit it to use the current cf target.",
      }),
    );
    expect(() => readOptionalScopeOption("  ", "--space")).toThrowError("--space must not be empty");
    expect(() => readOptionalScopeOption(" dev", "--space")).toThrowError(
      "--space must not contain surrounding whitespace.",
    );
  });

  it("requires a non-blank required option", () => {
    expect(readRequiredOption("demo-app", "--app")).toBe("demo-app");
    expect(() => readRequiredOption(" ", "--app")).toThrowError("Missing required option --app.");
  });
});
