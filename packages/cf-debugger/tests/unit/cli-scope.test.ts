import { describe, expect, it } from "vitest";

import { resolveOptionalSessionKey, validateKeyOptions } from "../../src/cli-scope.js";

describe("resolveOptionalSessionKey", () => {
  it("checks the key options even when no app selects a session", async () => {
    // stop without --app or --session-id used to ignore a bad --instance and report no session.
    await expect(resolveOptionalSessionKey({ instance: "abc" })).rejects.toMatchObject({
      code: "UNSAFE_INPUT",
      message: "--instance must be an integer.",
    });
    await expect(resolveOptionalSessionKey({})).resolves.toBeUndefined();
  });
});

describe("validateKeyOptions", () => {
  it.each([
    [{ instance: "abc" }, "--instance must be an integer."],
    [{ instance: "-1" }, "--instance must be an integer."],
    [{ nodePid: "abc" }, "--node-pid must be an integer."],
    [{ nodePid: "0" }, "--node-pid must be from 1 to"],
    [{ app: "demo-app", process: "" }, "process must be non-empty"],
    [{ org: "" }, "--org must not be empty"],
    [{ space: " dev" }, "--space must not contain surrounding whitespace"],
    [{ app: "" }, "Missing required option --app or selector."],
    // A partial key is refused, as stop refuses one without --session-id.
    [{ region: "eu10" }, "Missing required option --app or selector."],
    [{ org: "org-a" }, "Missing required option --app or selector."],
    [{ space: "dev" }, "Missing required option --app or selector."],
    // The same check reports first, as resolveSessionKey does: the app, then the scope, then the rest.
    [{ app: "", org: "" }, "Missing required option --app or selector."],
    [{ org: "org-a", instance: "abc" }, "Missing required option --app or selector."],
    [{ app: "demo-app", org: "", instance: "abc" }, "--org must not be empty"],
  ])("rejects %j beside --session-id", (options, message) => {
    expect(() => {
      validateKeyOptions(options);
    }).toThrow(
      expect.objectContaining({ code: "UNSAFE_INPUT", message: expect.stringContaining(message) }),
    );
  });

  it("accepts a complete or absent key", () => {
    // Nothing here reads the current cf target: beside --session-id the key selects nothing.
    const keys = [
      {},
      { app: "demo-app", instance: "1", nodePid: "42" },
      { app: "demo-app", region: "eu10", org: "org-a", space: "dev" },
    ];
    for (const key of keys) {
      expect(() => {
        validateKeyOptions(key);
      }).not.toThrow();
    }
  });
});
