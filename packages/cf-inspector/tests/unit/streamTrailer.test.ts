import { afterEach, describe, expect, it, vi } from "vitest";

import type * as TargetModule from "../../src/cli/target.js";
import type { InspectorSessionGroup } from "../../src/inspector/types.js";

const mocks = vi.hoisted(() => ({
  withSessions: vi.fn(),
}));

vi.mock("../../src/cli/target.js", async (importOriginal) => {
  const actual = await importOriginal<typeof TargetModule>();
  return {
    ...actual,
    resolveTargetWithCurrentCfTarget: async (): Promise<unknown> => await Promise.resolve({
      kind: "port",
      port: 9229,
      host: "127.0.0.1",
    }),
    withSessions: mocks.withSessions,
  };
});

const { handleLog } = await import("../../src/cli/commands/log.js");

const emptyGroup: InspectorSessionGroup = {
  workerDiscoverySupported: true,
  targetIndex: 0,
  targetCount: 1,
  list: () => [],
  onSession: () => (): void => undefined,
  onSessionRemoved: () => (): void => undefined,
  onError: () => (): void => undefined,
  dispose: async (): Promise<void> => {
    await Promise.resolve();
  },
};

const stderrSpy = vi.spyOn(process.stderr, "write");

afterEach(() => {
  stderrSpy.mockReset();
  mocks.withSessions.mockReset();
});

describe("log trailer", () => {
  it("is still written when closing the tunnel fails after the stream ended", async () => {
    let stderr = "";
    stderrSpy.mockImplementation((chunk: string | Uint8Array): boolean => {
      stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    });
    mocks.withSessions.mockImplementation(async (
      _target: unknown,
      run: (group: InspectorSessionGroup, port: number) => Promise<unknown>,
    ) => {
      await run(emptyGroup, 9229);
      throw new Error("tunnel cleanup failed");
    });
    await expect(handleLog({ port: "9229", at: "app.js:1", expr: "1", duration: "1", json: true }))
      .rejects.toThrow("tunnel cleanup failed");
    expect(stderr).toContain("{\"stopped\":\"duration\",\"emitted\":0}");
  });
});
