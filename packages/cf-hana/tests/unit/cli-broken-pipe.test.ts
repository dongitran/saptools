import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { ignoreBrokenPipe } from "../../src/cli-broken-pipe.js";

function streamError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("ignoreBrokenPipe", () => {
  it("keeps the command running when the reader of a stream goes away", () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    ignoreBrokenPipe([stdout, stderr]);

    expect(() => stderr.emit("error", streamError("write EPIPE", "EPIPE"))).not.toThrow();
  });

  it("also ignores writes to a stream that the broken pipe already destroyed", () => {
    const stdout = new PassThrough();
    ignoreBrokenPipe([stdout]);

    expect(() =>
      stdout.emit("error", streamError("Cannot call write after a stream was destroyed", "ERR_STREAM_DESTROYED")),
    ).not.toThrow();
  });

  it("rethrows any other stream error", () => {
    const stdout = new PassThrough();
    ignoreBrokenPipe([stdout]);

    expect(() => stdout.emit("error", streamError("disk failure", "EIO"))).toThrow("disk failure");
  });
});
