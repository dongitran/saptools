import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { shellQuoteForCommand, shellWord } from "../../src/shell-quote.js";

const execFileAsync = promisify(execFile);

describe("shell quoting for copy-paste commands", () => {
  it.each([
    ["demo-app", "demo-app"],
    ["org.a_b@1:2,3+4%5/6", "org.a_b@1:2,3+4%5/6"],
    ["key=value", "key=value"],
    ["team space", "'team space'"],
    ["it's", "'it'\"'\"'s'"],
    ["=ls", "'=ls'"],
    ["$HOME", "'$HOME'"],
    ["app*", "'app*'"],
    ["~user", "'~user'"],
    ["", "''"],
  ] as const)("renders %j as %s", (value, expected) => {
    expect(shellWord(value)).toBe(expected);
  });

  it("always quotes with shellQuoteForCommand", () => {
    expect(shellQuoteForCommand("demo-app")).toBe("'demo-app'");
  });

  it.runIf(process.platform !== "win32")(
    "round-trips awkward names through a POSIX shell unchanged",
    async () => {
      const names = ["team space", "it's", "=ls", "$HOME", "a;b", "x`y`", "*", "line\nbreak"];
      for (const name of names) {
        const { stdout } = await execFileAsync("sh", ["-c", `printf '%s' ${shellWord(name)}`]);
        expect(stdout).toBe(name);
      }
    },
  );
});
