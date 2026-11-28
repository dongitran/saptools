import process from "node:process";

import { describe, expect, it } from "vitest";

import { isAbortedBy, withTerminationSignal } from "../../src/cli/signals.js";

const STOP_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

function listenerCounts(): readonly number[] {
  return STOP_SIGNALS.map((name) => process.listenerCount(name));
}

describe("withTerminationSignal", () => {
  it.each(STOP_SIGNALS)("aborts the command on %s", async (name) => {
    const aborted = await withTerminationSignal(async (signal) => {
      process.emit(name);
      return await Promise.resolve(signal.aborted);
    });
    expect(aborted).toBe(true);
  });

  it("keeps handling later signals until the command has finished cleaning up", async () => {
    const before = listenerCounts();
    const sigintListenersBefore = process.listenerCount("SIGINT");
    await withTerminationSignal(async (signal) => {
      process.emit("SIGINT");
      expect(signal.aborted).toBe(true);
      // A second Ctrl+C during cleanup must find a listener, or Node's default
      // handler would end the process before the tunnel is closed.
      expect(process.listenerCount("SIGINT")).toBe(sigintListenersBefore + 1);
      process.emit("SIGINT");
      process.emit("SIGHUP");
      await Promise.resolve();
    });
    expect(listenerCounts()).toEqual(before);
  });

  it("keeps cleaning up after SIGHUP even though the closed terminal can no longer be written to", async () => {
    await withTerminationSignal(async () => {
      process.emit("SIGHUP");
      await Promise.resolve();
    });
    // An "error" event without a listener would throw and end the process.
    expect(process.stdout.listenerCount("error")).toBeGreaterThan(0);
    expect(process.stderr.listenerCount("error")).toBeGreaterThan(0);
    expect(() => process.stderr.emit("error", new Error("write EIO"))).not.toThrow();
    expect(() => process.stdout.emit("error", new Error("write EIO"))).not.toThrow();
  });

  it("detaches its listeners when the command fails", async () => {
    const before = listenerCounts();
    await expect(withTerminationSignal(async () => {
      await Promise.resolve();
      throw new Error("command failed");
    })).rejects.toThrow("command failed");
    expect(listenerCounts()).toEqual(before);
  });
});

describe("isAbortedBy", () => {
  it("recognizes an ABORTED error only once the signal has fired", () => {
    const controller = new AbortController();
    const aborted = Object.assign(new Error("Interrupted"), { code: "ABORTED" });
    expect(isAbortedBy(controller.signal, aborted)).toBe(false);
    controller.abort();
    expect(isAbortedBy(controller.signal, aborted)).toBe(true);
    expect(isAbortedBy(controller.signal, Object.assign(new Error("other"), { code: "CDP_REQUEST_FAILED" }))).toBe(false);
    expect(isAbortedBy(controller.signal, "ABORTED")).toBe(false);
  });
});
