import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collectListedScripts,
  compileScriptUrlFilter,
  warnOnListScriptsSelection,
} from "../../src/cli/commands/listScripts.js";
import type { InspectorSession } from "../../src/inspector/types.js";

const writeErrorSpy = vi.spyOn(process.stderr, "write");

afterEach(() => {
  writeErrorSpy.mockReset();
});

function captureStderr(fn: () => void): string {
  let output = "";
  writeErrorSpy.mockImplementation((chunk: string | Uint8Array): boolean => {
    output += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  fn();
  return output;
}

describe("list-scripts output", () => {
  it("flags an inline source map instead of printing its data", () => {
    const scripts = new Map([
      ["1", { scriptId: "1", url: "file:///app/a.js", sourceMapURL: `data:application/json;base64,${"A".repeat(5_000)}` }],
      ["2", { scriptId: "2", url: "file:///app/b.js", sourceMapURL: "b.js.map" }],
    ]);
    const session = { isolate: { kind: "main" }, scripts } as unknown as InspectorSession;
    expect(collectListedScripts([session])).toEqual([
      { scriptId: "1", url: "file:///app/a.js", inlineSourceMap: true, isolate: { kind: "main" } },
      { scriptId: "2", url: "file:///app/b.js", sourceMapURL: "b.js.map", isolate: { kind: "main" } },
    ]);
  });
});

describe("list-scripts filtering", () => {
  it("matches escaped literal characters in script URL patterns", () => {
    const filter = compileScriptUrlFilter("sample-app\\.mjs");

    expect(filter?.("file:///repo/packages/cf-inspector/tests/e2e/fixtures/sample-app.mjs")).toBe(true);
    expect(filter?.("file:///repo/packages/cf-inspector/tests/e2e/fixtures/sample-appxmjs")).toBe(false);
  });

  it("reads a pattern of empty alternatives as no filter, like an empty one, and skips an empty alternative", () => {
    expect(compileScriptUrlFilter("|")).toBeUndefined();
    expect(compileScriptUrlFilter("||")).toBeUndefined();
    const trailing = compileScriptUrlFilter("worker|");
    expect(trailing?.("file:///srv/worker.js")).toBe(true);
    expect(trailing?.("file:///srv/main.js")).toBe(false);
  });

  it("supports documented wildcard and alternative script URL patterns without RegExp input", () => {
    const wildcard = compileScriptUrlFilter("dist/.+\\.js");
    const alternative = compileScriptUrlFilter("/home/vcap/app|ValidatePayloadWorker");

    expect(wildcard?.("file:///home/vcap/app/dist/service.js")).toBe(true);
    expect(wildcard?.("file:///home/vcap/app/dist/.js")).toBe(false);
    expect(alternative?.("file:///home/vcap/app/srv/server.js")).toBe(true);
    expect(alternative?.("worker://ValidatePayloadWorker/index.js")).toBe(true);
  });

  it("treats unsupported regex metacharacters as literals", () => {
    const filter = compileScriptUrlFilter("[sample]");

    expect(filter?.("file:///tmp/[sample]/app.js")).toBe(true);
    expect(filter?.("file:///tmp/sample/app.js")).toBe(false);
  });

  it("ignores empty alternatives instead of matching every script URL", () => {
    const filter = compileScriptUrlFilter("|sample-app\\.mjs|");

    expect(filter?.("file:///tmp/sample-app.mjs")).toBe(true);
    expect(filter?.("file:///tmp/other.mjs")).toBe(false);
  });
});

describe("list-scripts selection diagnostics", () => {
  const workerTargets = [{
    sessionId: "session-1",
    workerId: "1",
    type: "worker",
    title: "[worker 1]",
    url: "file:///app/worker.mjs",
  }];

  it("retains the implicit raw-target notice while suppressing obsolete worker advice during fan-out", () => {
    const output = captureStderr(() => {
      warnOnListScriptsSelection(
        { kind: "port", port: 9229, host: "127.0.0.1" },
        { targetCount: 2, targetIndex: 0, workerTargets },
      );
    });

    expect(output).toContain("target 0 of 2");
    expect(output).not.toContain("main isolate");
  });

  it("gives no worker advice when --target picks a raw target, whose workers are listed as well", () => {
    const output = captureStderr(() => {
      warnOnListScriptsSelection(
        { kind: "port", port: 9229, host: "127.0.0.1", targetIndex: 1 },
        { targetCount: 2, targetIndex: 1, workerTargets },
      );
    });

    expect(output).toBe("");
  });
});
