import { describe, expect, it } from "vitest";

import {
  buildBreakpointUrlRegex,
  parseBreakpointSpec,
  parseRemoteRoot,
} from "../../src/pathMapper.js";
import { CfInspectorError } from "../../src/types.js";

describe("parseBreakpointSpec", () => {
  it("parses file:line", () => {
    expect(parseBreakpointSpec("src/handler.ts:42")).toEqual({
      file: "src/handler.ts",
      line: 42,
    });
  });

  it("supports absolute paths and last colon split", () => {
    expect(parseBreakpointSpec("/usr/srv/handler.ts:1")).toEqual({
      file: "/usr/srv/handler.ts",
      line: 1,
    });
  });

  it("rejects missing colon", () => {
    expect(() => parseBreakpointSpec("file.ts")).toThrow(CfInspectorError);
  });

  it("rejects non-positive line numbers", () => {
    expect(() => parseBreakpointSpec("file.ts:0")).toThrow(CfInspectorError);
    expect(() => parseBreakpointSpec("file.ts:-3")).toThrow(CfInspectorError);
  });

  it("rejects non-integer lines", () => {
    expect(() => parseBreakpointSpec("file.ts:1.5")).toThrow(CfInspectorError);
    expect(() => parseBreakpointSpec("file.ts:abc")).toThrow(CfInspectorError);
  });

  it("rejects empty file path", () => {
    expect(() => parseBreakpointSpec(":42")).toThrow(CfInspectorError);
  });
});

describe("parseRemoteRoot", () => {
  it("returns none when undefined or empty", () => {
    expect(parseRemoteRoot(undefined)).toEqual({ kind: "none" });
    expect(parseRemoteRoot("   ")).toEqual({ kind: "none" });
  });

  it("returns literal for plain paths and strips trailing slash", () => {
    expect(parseRemoteRoot("/home/vcap/app")).toEqual({
      kind: "literal",
      value: "/home/vcap/app",
    });
    expect(parseRemoteRoot("/home/vcap/app/")).toEqual({
      kind: "literal",
      value: "/home/vcap/app",
    });
  });

  it("parses regex: prefix", () => {
    const result = parseRemoteRoot("regex:^/example-root-.*$");
    expect(result).toEqual({
      kind: "regex",
      pattern: "^/example-root-.*$",
      flags: "",
    });
  });

  it("parses /pattern/flags slash-delimited form", () => {
    const result = parseRemoteRoot("/^\\/example-root-[a-z]+$/i");
    expect(result).toEqual({
      kind: "regex",
      pattern: "^\\/example-root-[a-z]+$",
      flags: "i",
    });
  });

  it("treats a path with a trailing slash as a literal path", () => {
    expect(parseRemoteRoot("/home/vcap/app/")).toEqual({
      kind: "literal",
      value: "/home/vcap/app",
    });
    // Directory names may hold characters that regexes use.
    for (const value of ["/app/", "/my-app.v2/", "/c++/", "/app(1)/", "/[a]/", "/app+/", "/home|srv/"]) {
      expect(parseRemoteRoot(value)).toEqual({ kind: "literal", value: value.slice(0, -1) });
    }
  });

  it("reads a slash-delimited regex without flags as a regex when it is anchored or escaped", () => {
    expect(parseRemoteRoot("/^\\/srv\\/app$/")).toEqual({ kind: "regex", pattern: "^\\/srv\\/app$", flags: "" });
    expect(parseRemoteRoot("/^(home|srv)/")).toEqual({ kind: "regex", pattern: "^(home|srv)", flags: "" });
    expect(parseRemoteRoot("/(home|srv)$/")).toEqual({ kind: "regex", pattern: "(home|srv)$", flags: "" });
    expect(parseRemoteRoot("/srv\\/app/")).toEqual({ kind: "regex", pattern: "srv\\/app", flags: "" });
  });

  it("respects escaped slashes when finding the closing slash", () => {
    const result = parseRemoteRoot("/foo\\/bar/i");
    expect(result.kind).toBe("regex");
    if (result.kind === "regex") {
      expect(result.pattern).toBe("foo\\/bar");
    }
  });

  it("returns literal for single-character paths and preserves trailing slash absence", () => {
    expect(parseRemoteRoot("/")).toEqual({ kind: "literal", value: "/" });
  });

  it("rejects a regex: pattern longer than the length cap", () => {
    const long = "a".repeat(201);
    expect(() => parseRemoteRoot(`regex:${long}`)).toThrow(CfInspectorError);
  });

  it("accepts a regex: pattern right at the length cap", () => {
    const atCap = "a".repeat(200);
    expect(() => parseRemoteRoot(`regex:${atCap}`)).not.toThrow();
  });

  it("rejects a nested-quantifier regex pattern (classic catastrophic backtracking shape)", () => {
    expect(() => parseRemoteRoot("regex:(a+)+$")).toThrow(CfInspectorError);
    expect(() => parseRemoteRoot("regex:(a*)+$")).toThrow(CfInspectorError);
    expect(() => parseRemoteRoot("/(\\d+)+/i")).toThrow(CfInspectorError);
  });

  it("still accepts a normal, non-nested-quantifier regex pattern", () => {
    expect(() => parseRemoteRoot("regex:^/example-root-[a-z]+$")).not.toThrow();
  });

  it("reads a path whose last segment looks like regex flags as a literal path", () => {
    // An unescaped "/" cannot occur inside a /pattern/flags literal.
    expect(parseRemoteRoot("/home/vcap/app/node_modules/ms")).toEqual({
      kind: "literal",
      value: "/home/vcap/app/node_modules/ms",
    });
    expect(parseRemoteRoot("/srv/opt/ui")).toEqual({ kind: "literal", value: "/srv/opt/ui" });
  });

  it("reads a two-segment path whose last segment looks like regex flags as a literal path", () => {
    // Nothing in "opt", "srv", or "my-app.v2" needs a regex: these are directories.
    for (const value of ["/opt/ms", "/srv/gm", "/data/v", "/my-app.v2/i"]) {
      expect(parseRemoteRoot(value)).toEqual({ kind: "literal", value });
    }
    expect(parseRemoteRoot("/app.+/i")).toEqual({ kind: "regex", pattern: "app.+", flags: "i" });
    expect(parseRemoteRoot("/home|srv/g")).toEqual({ kind: "regex", pattern: "home|srv", flags: "g" });
  });

  it("keeps a slash-delimited regex whose slashes are escaped or inside a class", () => {
    expect(parseRemoteRoot("/^\\/home\\/vcap\\/app$/i")).toEqual({
      kind: "regex",
      pattern: "^\\/home\\/vcap\\/app$",
      flags: "i",
    });
    expect(parseRemoteRoot("/app[/]v2/u")).toEqual({ kind: "regex", pattern: "app[/]v2", flags: "u" });
  });

  it("rejects a regex that does not compile with INVALID_REMOTE_ROOT", () => {
    for (const value of ["regex:[unclosed", "regex:(open", "/[unclosed/i"]) {
      expect(() => parseRemoteRoot(value)).toThrow(expect.objectContaining({ code: "INVALID_REMOTE_ROOT" }));
    }
  });
});

describe("buildBreakpointUrlRegex relative paths", () => {
  function tailOf(file: string): RegExp {
    return new RegExp(buildBreakpointUrlRegex({ file, remoteRoot: { kind: "none" } }));
  }

  it("keeps the leading dot of a directory such as .next", () => {
    const regex = tailOf(".next/server/page.js");
    expect(regex.test("file:///app/.next/server/page.js")).toBe(true);
    expect(regex.test("file:///app/next/server/page.js")).toBe(false);
  });

  it("still drops ./, ../, and a leading slash", () => {
    expect(tailOf("./src/handler.ts").test("file:///app/src/handler.js")).toBe(true);
    expect(tailOf("../lib/util.js").test("file:///app/lib/util.js")).toBe(true);
    expect(tailOf("/srv/app/src/x.ts").test("file:///srv/app/src/x.js")).toBe(true);
  });
});

describe("buildBreakpointUrlRegex", () => {
  it("falls back to (?:^|/) anchored urlRegex when no remote-root is given", () => {
    const regex = buildBreakpointUrlRegex({
      file: "src/handler.ts",
      remoteRoot: { kind: "none" },
    });
    const r = new RegExp(regex);
    expect(r.test("file:///home/vcap/app/src/handler.ts")).toBe(true);
    expect(r.test("file:///home/vcap/app/src/handler.js")).toBe(true);
    expect(r.test("file:///home/vcap/app/other/src/handler.ts")).toBe(true);
    expect(r.test("file:///home/vcap/app/src/other.ts")).toBe(false);
  });

  it("anchors the urlRegex against a literal remote-root", () => {
    const regex = buildBreakpointUrlRegex({
      file: "src/handler.ts",
      remoteRoot: { kind: "literal", value: "/home/vcap/app" },
    });
    const r = new RegExp(regex);
    expect(r.test("file:///home/vcap/app/src/handler.ts")).toBe(true);
    expect(r.test("file:///home/vcap/app/src/handler.js")).toBe(true);
    expect(r.test("file:///example-root-foo/src/handler.ts")).toBe(false);
  });

  it("interpolates a regex remote-root", () => {
    const setting = parseRemoteRoot("regex:/example-root-[a-z]+");
    const regex = buildBreakpointUrlRegex({
      file: "src/handler.ts",
      remoteRoot: setting,
    });
    const r = new RegExp(regex);
    expect(r.test("file:///example-root-alpha/src/handler.ts")).toBe(true);
    expect(r.test("file:///example-root-beta/src/handler.js")).toBe(true);
    expect(r.test("file:///other/src/handler.ts")).toBe(false);
  });

  it("normalizes anchored regex remote-roots before embedding them in a file URL regex", () => {
    const setting = parseRemoteRoot("regex:^/(home/vcap/app|example-root-.*)$");
    const regex = buildBreakpointUrlRegex({
      file: "src/handler.ts",
      remoteRoot: setting,
    });
    const r = new RegExp(regex);
    expect(regex).toBe("^file://(?:/(home/vcap/app|example-root-.*))/src/handler\\.(?:ts|js|mts|mjs|cts|cjs)$");
    expect(r.test("file:///home/vcap/app/src/handler.ts")).toBe(true);
    expect(r.test("file:///example-root-alpha/src/handler.js")).toBe(true);
    expect(r.test("file:///other/src/handler.ts")).toBe(false);
  });

  it("wraps unparenthesized alternation in the user pattern so it cannot escape the file-url anchors", () => {
    // Without the non-capturing-group wrap, `^file://${pattern}/.../$` parses
    // `pattern = "/foo|/bar"` as `(^file:///foo)|(/bar/.../$)`, matching
    // unrelated URLs like `ws://other/bar/src/handler.ts`. The wrap binds the
    // `|` to the user pattern only.
    const setting = parseRemoteRoot("regex:/foo|/bar");
    const regex = buildBreakpointUrlRegex({
      file: "src/handler.ts",
      remoteRoot: setting,
    });
    const r = new RegExp(regex);
    expect(r.test("file:///foo/src/handler.ts")).toBe(true);
    expect(r.test("file:///bar/src/handler.ts")).toBe(true);
    expect(r.test("ws://other/bar/src/handler.ts")).toBe(false);
    expect(r.test("file:///foo-something/src/handler.ts")).toBe(false);
  });

  it("normalizes anchored slash-delimited regex remote-roots before embedding them", () => {
    const setting = parseRemoteRoot("/^\\/example-root-[a-z]+$/i");
    const regex = buildBreakpointUrlRegex({
      file: "src/handler.ts",
      remoteRoot: setting,
    });
    const r = new RegExp(regex);
    expect(r.test("file:///example-root-alpha/src/handler.ts")).toBe(true);
    expect(r.test("file:///other/src/handler.ts")).toBe(false);
  });

  it("does not add a duplicate slash for root remote-root values", () => {
    const regex = buildBreakpointUrlRegex({
      file: "src/handler.ts",
      remoteRoot: { kind: "literal", value: "/" },
    });
    const r = new RegExp(regex);
    expect(regex).toBe("^file:///src/handler\\.(?:ts|js|mts|mjs|cts|cjs)$");
    expect(r.test("file:///src/handler.ts")).toBe(true);
    expect(r.test("file:////src/handler.ts")).toBe(false);
  });

  it("strips ./ leading and accepts files without .ts/.js extension", () => {
    const regex = buildBreakpointUrlRegex({
      file: "./src/server",
      remoteRoot: { kind: "none" },
    });
    const r = new RegExp(regex);
    expect(r.test("file:///app/src/server.js")).toBe(true);
    expect(r.test("file:///app/src/server")).toBe(true);
  });

  it("escapes special regex characters in the file part", () => {
    const regex = buildBreakpointUrlRegex({
      file: "src/[id].ts",
      remoteRoot: { kind: "none" },
    });
    const r = new RegExp(regex);
    expect(r.test("file:///app/src/[id].ts")).toBe(true);
    expect(r.test("file:///app/src/Aid.ts")).toBe(false);
  });
});
