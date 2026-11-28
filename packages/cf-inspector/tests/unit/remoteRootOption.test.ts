import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { parseRemoteRootOption } from "../../src/cli/warnings.js";

describe("parseRemoteRootOption", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns that /pattern/flags flags are ignored, since V8 matches script URLs without flags", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(parseRemoteRootOption("/^\\/home\\/vcap\\/app$/i")).toMatchObject({ kind: "regex", flags: "i" });
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0]?.[0])).toContain("--remote-root regex flags \"i\" are ignored");
  });

  it("stays quiet for literal paths and regex: patterns", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(parseRemoteRootOption("/home/vcap/app")).toEqual({ kind: "literal", value: "/home/vcap/app" });
    expect(parseRemoteRootOption("regex:^/home/vcap/app$")).toMatchObject({ kind: "regex", flags: "" });
    expect(parseRemoteRootOption(undefined)).toEqual({ kind: "none" });
    expect(write).not.toHaveBeenCalled();
  });
});
