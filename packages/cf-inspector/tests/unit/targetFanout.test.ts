import { beforeEach, describe, expect, it, vi } from "vitest";

import { resolveTarget, withSessions } from "../../src/cli/target.js";
import type { InspectorSession, InspectorSessionGroup } from "../../src/inspector/types.js";

const mocks = vi.hoisted(() => ({
  connectInspector: vi.fn(),
  connectInspectorGroup: vi.fn(),
}));

vi.mock("../../src/inspector/session.js", () => ({
  connectInspector: mocks.connectInspector,
  connectInspectorGroup: mocks.connectInspectorGroup,
}));

vi.mock("../../src/cli/sessionLock.js", () => ({
  acquireDebugSessionLock: async (): Promise<{ release: () => Promise<void> }> =>
    await Promise.resolve({ release: async (): Promise<void> => undefined }),
}));

// The command also locks the inspector target by the id it lists.
vi.mock("../../src/inspector/discovery.js", () => ({
  discoverInspectorTargets: async (): Promise<readonly { readonly id: string }[]> =>
    await Promise.resolve([{ id: "target-0" }, { id: "target-1" }]),
}));

function fakeGroup(): InspectorSessionGroup {
  return {
    targetIndex: 1,
    targetCount: 2,
    workerDiscoverySupported: true,
    list: (): readonly InspectorSession[] => [],
    onSession: (): (() => void) => (): void => undefined,
    onSessionRemoved: (): (() => void) => (): void => undefined,
    onError: (): (() => void) => (): void => undefined,
    dispose: async (): Promise<void> => undefined,
  };
}

describe("isolate fan-out with a raw target selector", () => {
  beforeEach(() => {
    mocks.connectInspector.mockReset();
    mocks.connectInspectorGroup.mockReset();
  });

  it.each(["0", "1"])("attaches to every isolate of raw target %s", async (index) => {
    mocks.connectInspectorGroup.mockResolvedValueOnce(fakeGroup());

    await withSessions(resolveTarget({ port: "9229", target: index }), async () => undefined);

    expect(mocks.connectInspectorGroup).toHaveBeenCalledWith(expect.objectContaining({
      port: 9229,
      targetIndex: Number(index),
    }));
    expect(mocks.connectInspector).not.toHaveBeenCalled();
  });

  it("pins one session on the selected raw target when an isolate is selected as well", async () => {
    mocks.connectInspector.mockResolvedValueOnce({
      targetIndex: 1,
      targetCount: 2,
      dispose: async (): Promise<void> => undefined,
    });

    await withSessions(resolveTarget({ port: "9229", target: "1", mainOnly: true }), async () => undefined);

    expect(mocks.connectInspector).toHaveBeenCalledWith(expect.objectContaining({ targetIndex: 1 }));
    expect(mocks.connectInspectorGroup).not.toHaveBeenCalled();
  });
});
