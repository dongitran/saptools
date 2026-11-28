import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { exitQuietlyOnBrokenPipe } from "../../src/cli-broken-pipe.js";

function streamError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("exitQuietlyOnBrokenPipe", () => {
  it("exits with code 0 when the reader of a stream goes away", () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const exit = vi.fn();
    exitQuietlyOnBrokenPipe([stdout, stderr], exit);

    stderr.emit("error", streamError("write EPIPE", "EPIPE"));

    expect(exit).toHaveBeenCalledWith(0);
  });

  it("rethrows any other stream error", () => {
    const stdout = new PassThrough();
    const exit = vi.fn();
    exitQuietlyOnBrokenPipe([stdout], exit);

    expect(() => stdout.emit("error", streamError("disk failure", "EIO"))).toThrow("disk failure");
    expect(exit).not.toHaveBeenCalled();
  });
});
