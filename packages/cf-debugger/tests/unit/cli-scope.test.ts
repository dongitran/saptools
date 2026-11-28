import { describe, expect, it } from "vitest";

import { validateKeyOptions } from "../../src/cli-scope.js";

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
    [{ org: "org-a" }, "Missing required option --app or selector."],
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
