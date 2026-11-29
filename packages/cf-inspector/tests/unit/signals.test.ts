import process from "node:process";

import { describe, expect, it, vi } from "vitest";

import {
  checkOutputBacklog,
  isAbortedBy,
  MAX_UNREAD_OUTPUT_BYTES,
  stoppedByClosedOutput,
  withTerminationSignal,
} from "../../src/cli/signals.js";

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

  it("stops the command when stdout's reader goes away, and says so", async () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const outcome = await withTerminationSignal(async (signal) => {
      process.stdout.emit("error", epipe);
      return await Promise.resolve({ aborted: signal.aborted, closed: stoppedByClosedOutput(signal) });
    });
    expect(outcome).toEqual({ aborted: true, closed: true });
    // The final output of a one-shot command is written after it returns.
    expect(() => process.stdout.emit("error", epipe)).not.toThrow();
  });

  it("stops the command, as on a closed output, once its reader leaves too much unread", async () => {
    const unread = vi.spyOn(process.stdout, "writableLength", "get");
    try {
      const results = await withTerminationSignal(async (signal) => {
        unread.mockReturnValue(MAX_UNREAD_OUTPUT_BYTES);
        checkOutputBacklog();
        const before = signal.aborted;
        unread.mockReturnValue(MAX_UNREAD_OUTPUT_BYTES + 1);
        checkOutputBacklog();
        return await Promise.resolve({ before, after: signal.aborted, closed: stoppedByClosedOutput(signal) });
      });
      expect(results).toEqual({ before: false, after: true, closed: true });
    } finally {
      unread.mockRestore();
    }
  });

  it("ends the process a second after a backlog stop, as the reader still holds the output", async () => {
    vi.useFakeTimers();
    const unread = vi.spyOn(process.stdout, "writableLength", "get");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    try {
      await withTerminationSignal(async () => {
        unread.mockReturnValue(MAX_UNREAD_OUTPUT_BYTES + 1);
        checkOutputBacklog();
        await Promise.resolve();
      });
      expect(exit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_000);
      expect(exit).toHaveBeenCalledOnce();
    } finally {
      exit.mockRestore();
      unread.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps running when only stderr can no longer be written to", async () => {
    const aborted = await withTerminationSignal(async (signal) => {
      process.stderr.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      return await Promise.resolve(signal.aborted);
    });
    expect(aborted).toBe(false);
  });

  it("reports a stop by signal as such when stdout fails afterwards", async () => {
    const closed = await withTerminationSignal(async (signal) => {
      process.emit("SIGHUP");
      process.stdout.emit("error", new Error("write EIO"));
      return await Promise.resolve(stoppedByClosedOutput(signal));
    });
    expect(closed).toBe(false);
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
