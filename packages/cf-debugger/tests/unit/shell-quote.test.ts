import { describe, expect, it } from "vitest";

import { shellQuoteForCommand, shellWord } from "../../src/shell-quote.js";

describe("shell quoting for copy-paste commands", () => {
  it.each([
    ["demo-app", "demo-app"],
    ["org.a_b@1:2,3+4%5/6", "org.a_b@1:2,3+4%5/6"],
    ["https://api.example.com:8443", "https://api.example.com:8443"],
    ["key=value", "key=value"],
    ["team space", "'team space'"],
    ["it's", "'it'\"'\"'s'"],
    ["=ls", "'=ls'"],
    ["$HOME", "'$HOME'"],
    ["a;b", "'a;b'"],
    ["x`y`", "'x`y`'"],
    ["app*", "'app*'"],
    ["~user", "'~user'"],
    ["line\nbreak", "'line\nbreak'"],
    ["", "''"],
  ] as const)("renders %j as %s", (value, expected) => {
    expect(shellWord(value)).toBe(expected);
  });

  it("always quotes with shellQuoteForCommand", () => {
    expect(shellQuoteForCommand("demo-app")).toBe("'demo-app'");
  });
});
