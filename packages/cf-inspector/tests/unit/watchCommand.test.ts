import { performance } from "node:perf_hooks";

import { describe, expect, it } from "vitest";

import type { Target } from "../../src/cli/commandTypes.js";
import { internalsForTesting } from "../../src/cli/commands/watch.js";

const { prepareWatchCommand, stopReasonAfterEvent } = internalsForTesting;
const target: Target = { kind: "port", port: 9229, host: "127.0.0.1" };

function command(maxEvents?: string): ReturnType<typeof prepareWatchCommand> {
  return prepareWatchCommand({
    bp: ["fixtures/sample-app.mjs:14"],
    json: true,
    timeout: "30",
    ...(maxEvents === undefined ? {} : { maxEvents }),
  }, target);
}

describe("watch stop decision after an event", () => {
  it("keeps watching while no limit is reached", () => {
    expect(stopReasonAfterEvent(command("3"), 1, new AbortController().signal, undefined)).toBeUndefined();
    expect(stopReasonAfterEvent(command(), 50, new AbortController().signal, performance.now() + 60_000))
      .toBeUndefined();
  });

  it("stops on the event that reaches --max-events", () => {
    expect(stopReasonAfterEvent(command("2"), 2, new AbortController().signal, undefined)).toBe("max-events");
  });

  it("stops when a signal arrived while the event was captured", () => {
    const controller = new AbortController();
    controller.abort();
    expect(stopReasonAfterEvent(command(), 1, controller.signal, undefined)).toBe("signal");
  });

  it("stops when --duration ran out while the event was captured", () => {
    expect(stopReasonAfterEvent(command(), 1, new AbortController().signal, performance.now() - 1)).toBe("duration");
  });
});
