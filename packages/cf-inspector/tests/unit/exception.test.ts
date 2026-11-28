import { describe, expect, it, vi } from "vitest";

import type { InspectorSession } from "../../src/inspector/index.js";
import { captureException } from "../../src/snapshot/exception.js";
import type { PauseEvent } from "../../src/types.js";

function makeSession(
  responder: (method: string, params: Record<string, unknown>) => unknown,
): InspectorSession {
  const send = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    return responder(method, params);
  });
  return {
    client: { send } as never,
    target: { id: "t", type: "node" } as never,
    scripts: new Map(),
    pauseBuffer: [],
    pauseWaitGate: { active: false },
    debuggerState: {},
    dispose: async (): Promise<void> => undefined,
  };
}

function pauseFor(reason: string, data?: unknown): PauseEvent {
  return {
    reason,
    hitBreakpoints: [],
    callFrames: [],
    ...(data === undefined ? {} : { data }),
  };
}

describe("captureException", () => {
  it("returns undefined for non-exception pauses", async () => {
    const session = makeSession(() => ({}));
    expect(await captureException(session, pauseFor("other"), 4096)).toBeUndefined();
  });

  it("returns an explanatory error when no exception data is attached", async () => {
    const session = makeSession(() => ({}));
    const result = await captureException(session, pauseFor("exception"), 4096);
    expect(result?.error).toContain("no exception data");
  });

  it("renders a primitive string exception as a JSON-quoted value", async () => {
    const session = makeSession(() => ({}));
    const result = await captureException(
      session,
      pauseFor("exception", { type: "string", value: "boom" }),
      4096,
    );
    expect(result?.value).toBe("\"boom\"");
    expect(result?.type).toBe("string");
  });

  it("renders a primitive number exception", async () => {
    const session = makeSession(() => ({}));
    const result = await captureException(
      session,
      pauseFor("exception", { type: "number", value: 42 }),
      4096,
    );
    expect(result?.value).toBe("42");
    expect(result?.type).toBe("number");
  });

  it("walks the exception object via Runtime.getProperties and surfaces the message", async () => {
    const session = makeSession((method, params) => {
      if (method === "Runtime.getProperties") {
        const objectId = params["objectId"];
        if (objectId === "exc-1") {
          return {
            result: [
              { name: "message", value: { type: "string", value: "thing went wrong" } },
              { name: "name", value: { type: "string", value: "Error" } },
            ],
          };
        }
      }
      return {};
    });
    const result = await captureException(
      session,
      pauseFor("exception", {
        type: "object",
        description: "Error: thing went wrong",
        objectId: "exc-1",
      }),
      4096,
    );
    expect(result?.type).toBe("object");
    const parsed = JSON.parse(result?.value ?? "{}") as { message?: string; name?: string };
    expect(parsed.message).toBe("thing went wrong");
    expect(parsed.name).toBe("Error");
    expect(result?.description).toBe("thing went wrong");
  });

  it("falls back to the description when object materialization yields nothing readable", async () => {
    const session = makeSession((method) => {
      if (method === "Runtime.getProperties") {
        return { result: [] };
      }
      return {};
    });
    const result = await captureException(
      session,
      pauseFor("exception", {
        type: "object",
        description: "Error: opaque",
        objectId: "exc-2",
      }),
      4096,
    );
    expect(result?.value).toBe("Error: opaque");
    expect(result?.description).toBe("Error: opaque");
  });

  it("handles promiseRejection pauses the same way as exception pauses", async () => {
    const session = makeSession(() => ({ result: [] }));
    const result = await captureException(
      session,
      pauseFor("promiseRejection", {
        type: "object",
        description: "Rejected!",
        objectId: "exc-rej",
      }),
      4096,
    );
    expect(result?.value).toBe("Rejected!");
  });

  it("limits exception value length to maxValueLength", async () => {
    const session = makeSession(() => ({}));
    const result = await captureException(
      session,
      pauseFor("exception", { type: "string", value: "a".repeat(20) }),
      8,
    );
    expect(result).toMatchObject({
      value: "\"aaaaaaa",
      truncated: true,
      originalLength: 22,
      valueOriginalLength: 22,
    });
  });

  it("preserves string output and field-local length for a truncated message override", async () => {
    const session = makeSession((method, params) => {
      if (method === "Runtime.getProperties" && params["objectId"] === "exc-long") {
        return {
          result: [
            { name: "message", value: { type: "string", value: "message-too-long" } },
            { name: "name", value: { type: "string", value: "Error" } },
          ],
        };
      }
      return {};
    });
    const result = await captureException(
      session,
      pauseFor("exception", {
        type: "object",
        description: "Error: message-too-long",
        objectId: "exc-long",
      }),
      8,
    );
    expect(result).toMatchObject({
      description: "message-",
      truncated: true,
      descriptionOriginalLength: 16,
      valueOriginalLength: expect.any(Number),
      originalLength: expect.any(Number),
    });
    expect(result?.originalLength).toBe(result?.valueOriginalLength);
    expect(typeof result?.description).toBe("string");
  });

  it("reads the exception object's own properties in a single request without previews", async () => {
    const reads: Record<string, unknown>[] = [];
    const session = makeSession((method, params) => {
      if (method === "Runtime.getProperties") {
        reads.push(params);
        if (params["objectId"] === "exc-once") {
          return {
            result: [
              { name: "stack", value: { type: "string", value: "Error: once\n    at x" } },
              { name: "message", value: { type: "string", value: "once" } },
            ],
          };
        }
      }
      return {};
    });
    const result = await captureException(
      session,
      pauseFor("exception", { type: "object", description: "Error: once", objectId: "exc-once" }),
      4096,
    );
    expect(result?.description).toBe("once");
    expect(JSON.parse(result?.value ?? "{}")).toMatchObject({ message: "once" });
    expect(reads.filter((params) => params["objectId"] === "exc-once")).toHaveLength(1);
    expect(reads.every((params) => params["generatePreview"] === false)).toBe(true);
  });

  it("finds the message even when it is not among the first expanded properties", async () => {
    const session = makeSession((method, params) => {
      if (method === "Runtime.getProperties" && params["objectId"] === "exc-wide") {
        const filler = Array.from({ length: 25 }, (_unused, index) => ({
          name: `field${index.toString()}`,
          value: { type: "number", value: index },
        }));
        return { result: [...filler, { name: "message", value: { type: "string", value: "late message" } }] };
      }
      return {};
    });
    const result = await captureException(
      session,
      pauseFor("exception", { type: "object", description: "Error: late message", objectId: "exc-wide" }),
      4096,
    );
    expect(result?.description).toBe("late message");
  });
});
