import { describe, expect, it } from "vitest";

import { parseDrainResult } from "../../src/payload.js";

describe("payload parsing", () => {
  it("parses raw runtime events without redacting captured values", () => {
    const parsed = parseDrainResult(
      {
        events: [
          {
            id: "trace-1",
            timestamp: "2026-06-18T07:22:10.120Z",
            instance: "0",
            method: "post",
            path: "/odata/v4/orders",
            url: "https://app.example.com/odata/v4/orders?access_token=raw-token",
            normalizedUrl: "/odata/v4/orders?access_token=raw-token",
            status: 201,
            durationMs: 42,
            requestBytes: 12,
            responseBytes: 24,
            requestHeaders: { authorization: "Bearer raw-token" },
            responseHeaders: { "set-cookie": "session=raw-cookie" },
            requestBodyPreview: "{\"client_secret\":\"raw-secret\"}",
            responseBodyPreview: "{\"token\":\"raw-response-token\"}",
            requestBodyTruncated: false,
            responseBodyTruncated: false,
            droppedBeforeEvent: 0,
            traceId: "trace-1",
            correlationId: "corr-1",
          },
        ],
        droppedCount: 0,
        queueSize: 0,
      },
      { appId: "finance-uat-api", maxBodyBytes: 4096 },
    );

    expect(parsed.events[0]).toEqual(
      expect.objectContaining({
        appId: "finance-uat-api",
        method: "POST",
        requestHeaders: { authorization: "Bearer raw-token" },
        responseHeaders: { "set-cookie": "session=raw-cookie" },
        requestBodyPreview: "{\"client_secret\":\"raw-secret\"}",
        responseBodyPreview: "{\"token\":\"raw-response-token\"}",
      }),
    );
  });

  it("ignores malformed events and truncates long body previews", () => {
    const parsed = parseDrainResult(
      {
        events: [
          null,
          {
            method: "GET",
            url: "/health",
            requestBodyPreview: "abcdef",
            responseBodyPreview: "123456",
          },
        ],
        droppedCount: 2,
        queueSize: 9,
      },
      { appId: "finance-uat-api", maxBodyBytes: 3 },
    );

    expect(parsed.droppedCount).toBe(2);
    expect(parsed.queueSize).toBe(9);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0]).toEqual(
      expect.objectContaining({
        requestBodyPreview: "abc",
        requestBodyTruncated: true,
        responseBodyPreview: "123",
        responseBodyTruncated: true,
      }),
    );
  });

  it.each([
    ["null", null],
    ["an array", [{ url: "/orders" }]],
    ["a string", "events"],
  ])("returns an empty drain result for %s", (_name, payload) => {
    expect(parseDrainResult(payload, { appId: "orders-api", maxBodyBytes: 64 })).toEqual({
      drainId: null,
      events: [],
      droppedCount: 0,
      queueSize: 0,
    });
  });

  it("falls back to normalizedUrl or path and drops events without any URL", () => {
    const parsed = parseDrainResult(
      {
        drainId: "d7",
        events: [
          { normalizedUrl: "/orders?$top=1" },
          { path: "/health" },
          { method: "post", status: 204 },
          "not-an-event",
        ],
        droppedCount: -1,
        queueSize: "3",
      },
      { appId: "orders-api", maxBodyBytes: 64 },
    );

    expect(parsed.drainId).toBe("d7");
    expect(parsed.droppedCount).toBe(0);
    expect(parsed.queueSize).toBe(0);
    expect(parsed.events).toEqual([
      expect.objectContaining({
        method: "GET",
        url: "/orders?$top=1",
        normalizedUrl: "/orders?$top=1",
        status: null,
      }),
      expect.objectContaining({ method: "GET", url: "/health", normalizedUrl: "/health", path: "/health" }),
    ]);
  });

  it("stringifies scalar and multi-value headers and drops unsupported header values", () => {
    const parsed = parseDrainResult(
      {
        events: [
          {
            url: "/orders",
            requestHeaders: {
              "content-length": 42,
              "x-retry": true,
              accept: ["application/json", "text/plain"],
              "x-object": { nested: "value" },
              "x-null": null,
            },
            responseHeaders: "not-a-header-map",
          },
        ],
      },
      { appId: "orders-api", maxBodyBytes: 64 },
    );

    expect(parsed.events[0]?.requestHeaders).toEqual({
      "content-length": "42",
      "x-retry": "true",
      accept: "application/json, text/plain",
    });
    expect(parsed.events[0]?.responseHeaders).toEqual({});
  });
});
