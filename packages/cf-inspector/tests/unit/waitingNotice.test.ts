import { afterEach, describe, expect, it, vi } from "vitest";

import type { CdpClient } from "../../src/cdp/client.js";
import { startTargetIfWaiting } from "../../src/cli/target.js";
import type { InspectorSession } from "../../src/inspector/types.js";
import type { InspectorIsolate } from "../../src/types.js";

function waitingSession(isolate: InspectorIsolate): InspectorSession {
  return {
    client: { send: vi.fn(async () => await Promise.resolve({})) } as unknown as CdpClient,
    target: { id: "t", type: "node" } as never,
    isolate,
    scripts: new Map(),
    pauseBuffer: [],
    pauseWaitGate: { active: false },
    debuggerState: { waitingForDebugger: true },
    dispose: async (): Promise<void> => undefined,
  };
}

describe("letting the waiting workers of a process run", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says so once per command, however many workers of a pool wait", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const main: InspectorSession = { ...waitingSession({ kind: "main" }), debuggerState: {} };
    const workers = ["1", "2", "3"].map((workerId) => waitingSession({ kind: "worker", workerId }));
    const group = { list: (): readonly InspectorSession[] => [main, ...workers] };
    for (const worker of workers) {
      await startTargetIfWaiting(worker, group);
    }
    const notices = stderr.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("waited for a debugger"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("worker 1 waited");
    expect(workers.every((worker) => worker.debuggerState.startedFromWait === true)).toBe(true);
  });
});
