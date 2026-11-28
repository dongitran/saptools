import { describe, expect, it } from "vitest";

import { createGraphClient, GraphHttpError } from "../../src/graph/client.js";
import type { FetchLike, GraphClient } from "../../src/graph/client.js";

interface RecordedRequest {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

interface QueuedGraph {
  readonly client: GraphClient;
  readonly requests: RecordedRequest[];
  readonly sleeps: number[];
}

function requestUrl(input: Parameters<FetchLike>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.toString() : input.url;
}

function queuedGraph(...responses: Response[]): QueuedGraph {
  const requests: RecordedRequest[] = [];
  const sleeps: number[] = [];
  const fetchFn: FetchLike = async (input, init) => {
    requests.push({ url: requestUrl(input), init });
    const next = responses.shift();
    if (next === undefined) {
      throw new Error("Unexpected extra Graph request");
    }
    return next;
  };
  const client = createGraphClient({
    accessToken: "token",
    baseUrl: "http://graph",
    fetchFn,
    retry: {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    },
  });
  return { client, requests, sleeps };
}

function jsonResponse(status: number, body: unknown, statusText = ""): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json" },
  });
}

describe("Graph client error details", () => {
  it("uses the status text when an error response has an empty body", async (): Promise<void> => {
    const { client } = queuedGraph(new Response(null, { status: 404, statusText: "Not Found" }));

    const failure = client.requestJson("/sites/missing");

    await expect(failure).rejects.toBeInstanceOf(GraphHttpError);
    await expect(failure).rejects.toMatchObject({
      status: 404,
      code: undefined,
      detail: "Not Found",
      message: "Microsoft Graph request failed (404): Not Found",
    });
  });

  it("uses the status text when the error body cannot be read", async (): Promise<void> => {
    const brokenBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("socket closed"));
      },
    });
    const { client } = queuedGraph(new Response(brokenBody, { status: 500, statusText: "Internal Server Error" }));

    await expect(client.requestJson("/sites/root")).rejects.toMatchObject({
      status: 500,
      code: undefined,
      detail: "Internal Server Error",
    });
  });

  it("keeps only string error codes and falls back to the status text without a message", async (): Promise<void> => {
    const { client } = queuedGraph(
      jsonResponse(403, { error: { code: "accessDenied" } }, "Forbidden"),
      jsonResponse(400, { error: { code: 400, message: "Invalid request" } }, "Bad Request"),
    );

    await expect(client.requestJson("/sites/a")).rejects.toMatchObject({
      status: 403,
      code: "accessDenied",
      detail: "Forbidden",
      message: "Microsoft Graph request failed (403 accessDenied): Forbidden",
    });
    await expect(client.requestJson("/sites/b")).rejects.toMatchObject({
      status: 400,
      code: undefined,
      detail: "Invalid request",
    });
  });
});

describe("Graph client retries", () => {
  it("backs off exponentially when Retry-After is missing or unparseable", async (): Promise<void> => {
    const { client, requests, sleeps } = queuedGraph(
      new Response(null, { status: 503 }),
      new Response("busy", { status: 503, headers: { "retry-after": "soon" } }),
      jsonResponse(200, { ok: true }),
    );

    await expect(client.requestJson("/sites/root")).resolves.toEqual({ ok: true });
    expect(sleeps).toEqual([500, 1000]);
    expect(requests).toHaveLength(3);
  });
});

describe("Graph client request and response shapes", () => {
  it("prefixes relative paths that lack a leading slash", async (): Promise<void> => {
    const { client, requests } = queuedGraph(jsonResponse(200, { id: "root" }));

    await expect(client.requestJson("sites/root")).resolves.toEqual({ id: "root" });
    expect(requests.map((request) => request.url)).toEqual(["http://graph/sites/root"]);
  });

  it("sends string raw bodies unchanged and without a JSON content type", async (): Promise<void> => {
    const { client, requests } = queuedGraph(new Response(null, { status: 200 }));

    await client.requestNoContent("/drives/d/items/i/content", { method: "PUT", rawBody: "a,b\n1,2" });

    const [request] = requests;
    expect(request?.init?.method).toBe("PUT");
    expect(request?.init?.body).toBe("a,b\n1,2");
    expect(new Headers(request?.init?.headers).get("content-type")).toBeNull();
  });

  it("returns undefined for 204 responses and for responses without a content type", async (): Promise<void> => {
    const { client } = queuedGraph(
      new Response(null, { status: 204 }),
      new Response(new Uint8Array([123, 125]), { status: 200 }),
    );

    await expect(client.requestJson("/sites/root/lists")).resolves.toBeUndefined();
    await expect(client.requestJson("/sites/root/lists")).resolves.toBeUndefined();
  });
});
