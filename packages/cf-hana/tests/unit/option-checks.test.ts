import { describe, expect, it } from "vitest";

import { CfHanaError } from "../../src/errors.js";
import {
  MAX_AUTO_LIMIT,
  MAX_TIMEOUT_MS,
  assertSelector,
  assertTimeout,
  assertValidAutoLimit,
  validateConnectOptions,
  validateQueryOptions,
} from "../../src/option-checks.js";

function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("option checks: how a refused value is shown", () => {
  it.each([
    ["text, quoted", "abc", '"abc"'],
    ["a bigint, as a bigint", 5n, "5n"],
    ["a function, by kind", () => 1, "a function"],
    ["an array, by kind", [1, 2], "an array"],
    ["an object, by kind", { a: 1 }, "an object"],
    ["a symbol", Symbol("x"), "Symbol(x)"],
    ["null", null, "null"],
  ])("shows %s", (_name, value, shown) => {
    expect(refusal(() => validateConnectOptions({ role: value }))).toMatchObject({
      code: "CONFIG",
      message: `role must be "runtime" or "hdi"; received ${shown}`,
    });
  });

  it.each([
    ["null", null, "null"],
    ["an array", ["x"], "an array"],
    ["a boolean", true, "a boolean"],
    ["a bigint", 1n, "a bigint"],
  ])("names only the kind of a non-string password: %s", (_name, value, kind) => {
    const error = refusal(() => validateConnectOptions({ password: value }));
    expect(error).toBeInstanceOf(CfHanaError);
    expect(error).toMatchObject({ message: `password must be a string; received ${kind}` });
  });
});

describe("option checks: accepted values", () => {
  it("accepts the bounds it names", () => {
    expect(() => {
      assertTimeout("timeoutMs", 1);
    }).not.toThrow();
    expect(() => {
      assertTimeout("timeoutMs", MAX_TIMEOUT_MS);
    }).not.toThrow();
    expect(() => {
      assertValidAutoLimit(MAX_AUTO_LIMIT);
    }).not.toThrow();
    expect(() => {
      assertValidAutoLimit(false);
    }).not.toThrow();
    expect(MAX_TIMEOUT_MS).toBe(2_147_483_647);
  });

  it("returns valid connect options as given, and none for undefined or null", () => {
    const onTunnelStatus = (): void => undefined;
    const options = {
      role: "hdi",
      bindingName: "hana-primary",
      bindingIndex: 0,
      readOnly: true,
      allowDestructive: false,
      autoLimit: false,
      queryTimeoutMs: 1,
      connectTimeoutMs: MAX_TIMEOUT_MS,
      refresh: false,
      email: "user@example.com",
      password: "secret",
      pool: { max: 1, idleTimeoutMs: 0, acquireTimeoutMs: 1 },
      tunnel: false,
      refreshTunnel: true,
      onTunnelStatus,
      notAnOption: "ignored",
    };

    expect(validateConnectOptions(options)).toBe(options);
    expect(validateConnectOptions({ pool: false })).toEqual({ pool: false });
    expect(validateConnectOptions(undefined)).toEqual({});
    expect(validateConnectOptions(null)).toEqual({});
  });

  it("returns valid query options as given, and none for undefined or null", () => {
    const options = { timeoutMs: 5, autoLimit: 10, allowDestructive: true };

    expect(validateQueryOptions(options)).toBe(options);
    expect(validateQueryOptions(undefined)).toEqual({});
    expect(validateQueryOptions(null)).toEqual({});
  });
});

describe("option checks: refusals", () => {
  it("refuses an array as query options", () => {
    expect(refusal(() => validateQueryOptions([5000]))).toMatchObject({
      code: "CONFIG",
      message: "Query options must be an object; received an array",
    });
  });

  it("refuses an invalid per-call autoLimit", () => {
    expect(refusal(() => validateQueryOptions({ autoLimit: -1 }))).toMatchObject({
      code: "CONFIG",
      message: `autoLimit must be a whole number from 1 to ${String(MAX_AUTO_LIMIT)}; received -1`,
    });
  });

  it("refuses an array as pool options", () => {
    expect(refusal(() => validateConnectOptions({ pool: [] }))).toMatchObject({
      code: "CONFIG",
      message: "pool must be false or an object of pool options; received an array",
    });
  });

  it("accepts any string selector, leaving its shape to the selector parser", () => {
    expect(() => {
      assertSelector("");
    }).not.toThrow();
    expect(refusal(() => {
      assertSelector(Symbol("app"));
    })).toMatchObject({ code: "CONFIG" });
  });
});
