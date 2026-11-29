import { afterEach, describe, expect, it, vi } from "vitest";

import type { CdpClient } from "../../src/cdp/client.js";
import { warnOnSealedGlobal } from "../../src/cli/warnings.js";
import type { InspectorSession } from "../../src/inspector/types.js";
import type { InspectorIsolate } from "../../src/types.js";

/** A session whose check of the global object answers `value`. */
function sessionAnswering(value: unknown, isolate: InspectorIsolate = { kind: "main" }): InspectorSession {
  return {
    client: { send: vi.fn(async () => await Promise.resolve({ result: { type: "object", value } })) } as unknown as CdpClient,
    target: { id: "t", type: "node" } as never,
    isolate,
    scripts: new Map(),
    pauseBuffer: [],
    pauseWaitGate: { active: false },
    debuggerState: {},
    dispose: async (): Promise<void> => undefined,
  };
}

function captureStderr(): () => string {
  const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return () => write.mock.calls.map(([text]) => String(text)).join("");
}

// V8 reports success for a binding it cannot add to a frozen, sealed, or
// non-extensible global object, and the hit counters cannot be stored there.
describe("an isolate whose global object takes no new properties", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says that log writes nothing from it", async () => {
    const stderr = captureStderr();
    await warnOnSealedGlobal(sessionAnswering([true, false]), { binding: "__cfiLogpoint" });
    expect(stderr()).toContain("the global object of the main isolate is frozen, sealed, or not extensible");
    expect(stderr()).toContain("log cannot add its binding");
  });

  it("says that a hit count never fires there", async () => {
    const stderr = captureStderr();
    await warnOnSealedGlobal(sessionAnswering([false, true], { kind: "worker", workerId: "3" }), { counters: "__CFI_HITS" });
    expect(stderr()).toContain("the global object of worker 3");
    expect(stderr()).toContain("--hit-count cannot count");
  });

  it("says nothing about an ordinary global object", async () => {
    const stderr = captureStderr();
    await warnOnSealedGlobal(sessionAnswering([false, false]), { binding: "__cfiLogpoint", counters: "__CFI_HITS" });
    expect(stderr()).toBe("");
  });
});
