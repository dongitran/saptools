import { describe, expect, it, vi } from "vitest";

import type { CdpClient } from "../../src/cdp/client.js";
import { internalsForTesting } from "../../src/cli/commands/checkBreakpoint.js";
import type { InspectorSession } from "../../src/inspector/types.js";
import { buildBreakpointUrlRegex, parseRemoteRoot } from "../../src/pathMapper.js";
import { CfInspectorError } from "../../src/types.js";

function sessionWithScript(response: unknown): InspectorSession {
  return {
    client: {
      send: vi.fn(async (): Promise<unknown> => response),
    } as unknown as CdpClient,
    target: { id: "target", type: "node" } as never,
    isolate: { kind: "worker", workerId: "42" },
    scripts: new Map([["script-1", {
      scriptId: "script-1",
      url: "file:///home/vcap/app/dist/handler.js",
    }]]),
    pauseBuffer: [],
    pauseWaitGate: { active: false },
    debuggerState: {},
    dispose: async (): Promise<void> => undefined,
  };
}

describe("breakpoint precheck", () => {
  it("reports exact breakable locations for matching loaded scripts", async () => {
    const session = sessionWithScript({
      locations: [{ scriptId: "script-1", lineNumber: 41, columnNumber: 2 }],
    });
    const checks = await internalsForTesting.checkSession(session, /dist\/handler\.js$/u, 42);

    expect(checks).toEqual([{
      isolate: { kind: "worker", workerId: "42" },
      scriptId: "script-1",
      url: "file:///home/vcap/app/dist/handler.js",
      locations: [{ scriptId: "script-1", lineNumber: 41, columnNumber: 2 }],
    }]);
  });

  it("distinguishes a loaded but unbreakable exact line", async () => {
    const session = sessionWithScript({
      locations: [{ scriptId: "script-1", lineNumber: 42, columnNumber: 0 }],
    });
    const checks = await internalsForTesting.checkSession(session, /dist\/handler\.js$/u, 42);
    expect(checks).toHaveLength(1);
    expect(checks[0]?.locations).toEqual([]);
  });

  it("says where V8 moves a breakpoint set on a line without code", async () => {
    const send = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
      if (method === "Debugger.getPossibleBreakpoints") {
        return await Promise.resolve({ locations: [] });
      }
      if (method === "Debugger.setBreakpointByUrl") {
        return await Promise.resolve({
          breakpointId: "probe-1",
          locations: [{ scriptId: "script-1", lineNumber: 43, columnNumber: 4 }],
        });
      }
      return await Promise.resolve({});
    });
    const session = { ...sessionWithScript({}), client: { send } as unknown as CdpClient };
    const checks = await internalsForTesting.checkSession(session, /dist\/handler\.js$/u, 42);

    expect(checks[0]).toMatchObject({ locations: [], movedTo: 44 });
    const probe = send.mock.calls.find(([method]) => method === "Debugger.setBreakpointByUrl");
    // The probe must never pause the target.
    expect(probe?.[1]).toMatchObject({ url: "file:///home/vcap/app/dist/handler.js", lineNumber: 41, condition: "false" });
    expect(send).toHaveBeenCalledWith("Debugger.removeBreakpoint", { breakpointId: "probe-1" });
  });

  it("checks a script whose break locations V8 cannot list, as for Node internals", async () => {
    const send = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
      if (method === "Debugger.getPossibleBreakpoints") {
        throw new Error("Cannot retrive script context");
      }
      if (method === "Debugger.setBreakpointByUrl") {
        return await Promise.resolve({
          breakpointId: "probe-2",
          locations: [{ scriptId: "script-1", lineNumber: 41, columnNumber: 2 }],
        });
      }
      return await Promise.resolve({});
    });
    const session = { ...sessionWithScript({}), client: { send } as unknown as CdpClient };
    const checks = await internalsForTesting.checkSession(session, /dist\/handler\.js$/u, 42);
    expect(checks[0]?.locations).toEqual([{ scriptId: "script-1", lineNumber: 41, columnNumber: 2 }]);
  });

  it("reports a script it cannot check instead of failing the whole command", async () => {
    const send = vi.fn(async (): Promise<unknown> => {
      throw new Error("Cannot retrive script context");
    });
    const session = { ...sessionWithScript({}), client: { send } as unknown as CdpClient };
    const checks = await internalsForTesting.checkSession(session, /dist\/handler\.js$/u, 42);
    expect(checks[0]).toMatchObject({ locations: [], error: "Cannot retrive script context" });
  });

  it("fails with the connection error when the connection is gone, instead of a check error", async () => {
    const lost = new CfInspectorError("INSPECTOR_CONNECTION_FAILED", "Inspector connection closed");
    const send = vi.fn(async (): Promise<unknown> => {
      throw lost;
    });
    const session = { ...sessionWithScript({}), client: { send, isClosed: true } as unknown as CdpClient };
    await expect(internalsForTesting.checkSession(session, /dist\/handler\.js$/u, 42)).rejects.toBe(lost);
  });

  it("returns no script checks for a file that is not loaded", async () => {
    const session = sessionWithScript({ locations: [] });
    await expect(internalsForTesting.checkSession(session, /missing\.js$/u, 42))
      .resolves.toEqual([]);
  });

  it("matches scripts the way V8 matches a urlRegex, without the unicode flag", () => {
    const urlRegex = buildBreakpointUrlRegex({
      file: "dist/handler.js",
      remoteRoot: parseRemoteRoot(String.raw`regex:^/home\-vcap/app`),
    });
    const matcher = internalsForTesting.compileScriptMatcher(urlRegex);
    expect(matcher.test("file:///home-vcap/app/dist/handler.js")).toBe(true);
  });
});
