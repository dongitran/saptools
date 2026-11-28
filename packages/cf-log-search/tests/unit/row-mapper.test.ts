import { describe, expect, it } from "vitest";

import { LOG_ROW_SOURCE_FIELDS, mapHitToLogRow, resolveSpanId, resolveTraceId } from "../../src/row-mapper.js";

describe("resolveTraceId", () => {
  it("returns the trace_id on an RTR document", () => {
    expect(resolveTraceId({ source_type: "RTR", trace_id: "af152fbfbba481911801aa1961e28384" })).toBe(
      "af152fbfbba481911801aa1961e28384",
    );
  });

  it("returns undefined on an APP-log document even when trace_id is present", () => {
    // Regression test for the verified gotcha: on an APP/PROC/WEB document,
    // `trace_id` is unreliable — often a de-hyphenated `correlation_id`, not
    // a real trace id (verified live: correlation_id
    // "cafecafe-babe-4bad-8bad-deadbeefcafe" -> trace_id
    // "cafecafebabe4bad8baddeadbeefcafe", exact de-hyphenation match) — but a
    // later live resample found that a sizeable share instead carry a
    // genuinely different, real trace id. This fixture covers the
    // de-hyphenated case; either way the field must never be trusted off an
    // RTR row (see row-mapper.ts's own doc comment on resolveTraceId).
    expect(
      resolveTraceId({
        source_type: "APP/PROC/WEB",
        trace_id: "cafecafebabe4bad8baddeadbeefcafe",
        correlation_id: "cafecafe-babe-4bad-8bad-deadbeefcafe",
      }),
    ).toBeUndefined();
  });

  it("returns undefined for every other source_type, not only APP/PROC/WEB", () => {
    for (const sourceType of ["CELL", "STG", "API", "APP/TASK/43be6b79"]) {
      expect(resolveTraceId({ source_type: sourceType, trace_id: "some-value" })).toBeUndefined();
    }
  });

  it("returns undefined when source_type is missing entirely", () => {
    expect(resolveTraceId({ trace_id: "x" })).toBeUndefined();
  });

  it("returns undefined when trace_id itself is absent on an RTR document", () => {
    expect(resolveTraceId({ source_type: "RTR" })).toBeUndefined();
  });
});

describe("trace and span id format", () => {
  // Live router rows sometimes carry a client-supplied value (an e-mail address was seen) in the
  // trace id field; joining spans on it can never succeed and would echo personal data.
  it.each(["user@example.com", "not-a-trace-id", "0123456789abcdef", "00000000000000000000000000000000", "0123456789abcdef0123456789abcdeg"])(
    "never treats %j on a router row as a trace id",
    (value) => {
      expect(resolveTraceId({ source_type: "RTR", trace_id: value })).toBeUndefined();
    },
  );

  it("normalizes an upper-case hex trace id to the lower case spans are stored in", () => {
    expect(resolveTraceId({ source_type: "RTR", trace_id: "AF152FBFBBA481911801AA1961E28384" })).toBe("af152fbfbba481911801aa1961e28384");
  });

  it.each(["user@example.com", "0123456789abcdef0123", "0000000000000000"])("never treats %j on a router row as a span id", (value) => {
    expect(resolveSpanId({ source_type: "RTR", span_id: value })).toBeUndefined();
  });

  it("normalizes an upper-case hex span id", () => {
    expect(resolveSpanId({ source_type: "RTR", span_id: "BEEFBEEFBEEFBEEF" })).toBe("beefbeefbeefbeef");
  });

  it("maps a router row with an invalid trace id to an empty traceId rather than the raw value", () => {
    const row = mapHitToLogRow({ id: "r", source: { source_type: "RTR", trace_id: "user@example.com", span_id: "beefbeefbeefbeef" } });
    expect(row.traceId).toBe("");
    expect(row.spanId).toBe("beefbeefbeefbeef");
  });
});

describe("resolveSpanId", () => {
  it("returns span_id only on RTR documents, mirroring resolveTraceId", () => {
    expect(resolveSpanId({ source_type: "RTR", span_id: "beefbeefbeefbeef" })).toBe("beefbeefbeefbeef");
    expect(resolveSpanId({ source_type: "APP/PROC/WEB", span_id: "beefbeefbeefbeef" })).toBeUndefined();
  });
});

describe("mapHitToLogRow", () => {
  it("maps an RTR document into a row with method/path/status/latency and a real traceId", () => {
    const row = mapHitToLogRow({
      id: "abc",
      source: {
        "@timestamp": "2026-09-12T05:07:38.957Z",
        source_type: "RTR",
        app_name: "acme-svc-config",
        space_name: "app",
        organization_name: "acme-demo-org",
        method: "GET",
        request: "/CatalogService/getSettings()",
        response_status: 200,
        response_time_ms: 16.985,
        vcap_request_id: "11111111-1111-4111-8111-111111111111",
        correlation_id: "22222222-2222-4222-8222-222222222222",
        trace_id: "deaddeaddeaddeaddeaddeaddeaddead",
        span_id: "beefbeefbeefbeef",
      },
    });

    expect(row).toEqual({
      id: "abc",
      timestamp: "2026-09-12T05:07:38.957Z",
      sourceType: "RTR",
      appName: "acme-svc-config",
      appId: "",
      spaceName: "app",
      orgName: "acme-demo-org",
      level: "",
      logger: "",
      message: "GET /CatalogService/getSettings() -> 200 (17.0ms)",
      correlationId: "22222222-2222-4222-8222-222222222222",
      vcapRequestId: "11111111-1111-4111-8111-111111111111",
      traceId: "deaddeaddeaddeaddeaddeaddeaddead",
      spanId: "beefbeefbeefbeef",
      method: "GET",
      path: "/CatalogService/getSettings()",
      responseStatus: 200,
      responseTimeMs: 16.985,
    });
  });

  it("maps an APP-log document into a row with msg as the message and an empty traceId", () => {
    const row = mapHitToLogRow({
      id: "def",
      source: {
        "@timestamp": "2026-09-12T05:04:31.044Z",
        source_type: "APP/PROC/WEB",
        app_name: "acme-svc-user",
        space_name: "app",
        organization_name: "acme-demo-org",
        level: "debug",
        logger: "remote",
        msg: "GET <catalog_service>/CatalogService/getSettings()",
        correlation_id: "cafecafe-babe-4bad-8bad-deadbeefcafe",
        trace_id: "cafecafebabe4bad8baddeadbeefcafe",
      },
    });

    expect(row.message).toBe("GET <catalog_service>/CatalogService/getSettings()");
    expect(row.traceId).toBe("");
    expect(row.spanId).toBe("");
    expect(row.method).toBe("");
    expect(row.responseStatus).toBeUndefined();
  });

  it("never throws on a document missing every optional field", () => {
    expect(() => mapHitToLogRow({ id: "x", source: {} })).not.toThrow();
  });
});

describe("LOG_ROW_SOURCE_FIELDS", () => {
  function onlySourceFields(source: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(source).filter(([key]) => LOG_ROW_SOURCE_FIELDS.includes(key)));
  }

  it("names exactly the fields the row mapper reads, for router and application rows alike", () => {
    // Records every key mapHitToLogRow looks up, so a mapper change that starts reading a field the
    // list omits (search would then print "" for it) — or a list entry nothing reads — fails here.
    const read = new Set<string>();
    function recordingSource(sourceType: string): Record<string, unknown> {
      return new Proxy<Record<string, unknown>>(
        {},
        {
          get: (_target, key) => {
            if (typeof key === "string") {
              read.add(key);
            }
            return key === "source_type" ? sourceType : undefined;
          },
        },
      );
    }

    mapHitToLogRow({ id: "r", source: recordingSource("RTR") });
    mapHitToLogRow({ id: "a", source: recordingSource("APP/PROC/WEB") });

    expect([...read].sort()).toEqual([...LOG_ROW_SOURCE_FIELDS].sort());
  });

  // `search` asks OpenSearch for only these `_source` fields, so a field the mapper reads but this
  // list omits would silently map to "" on every row. Real documents carry dozens of fields; the extra
  // ones below (instance_id, x_forwarded_for, ...) must not be needed.
  it("keeps every field an RTR row is built from", () => {
    const restricted = onlySourceFields({
      "@timestamp": "2026-09-12T05:10:00.122Z",
      source_type: "RTR",
      app_name: "acme-svc-config",
      app_id: "0f0f0f0f-1111-4222-8333-444455556666",
      space_name: "app",
      organization_name: "acme-demo-org",
      method: "GET",
      request: "/CatalogService/Products?$top=1",
      response_status: 200,
      response_time_ms: 12.345,
      vcap_request_id: "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb",
      correlation_id: "cccccccc-1111-4222-8333-dddddddddddd",
      trace_id: "0123456789abcdef0123456789abcdef",
      span_id: "fedcba9876543210",
      instance_id: "0",
      x_forwarded_for: "203.0.113.7",
      user_agent: "example-client/1.0",
    });

    expect(mapHitToLogRow({ id: "r", source: restricted })).toEqual({
      id: "r",
      timestamp: "2026-09-12T05:10:00.122Z",
      sourceType: "RTR",
      appName: "acme-svc-config",
      appId: "0f0f0f0f-1111-4222-8333-444455556666",
      spaceName: "app",
      orgName: "acme-demo-org",
      level: "",
      logger: "",
      message: "GET /CatalogService/Products?$top=1 -> 200 (12.3ms)",
      correlationId: "cccccccc-1111-4222-8333-dddddddddddd",
      vcapRequestId: "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb",
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "fedcba9876543210",
      method: "GET",
      path: "/CatalogService/Products?$top=1",
      responseStatus: 200,
      responseTimeMs: 12.345,
    });
  });

  it("keeps every field an APP-log row is built from", () => {
    const restricted = onlySourceFields({
      "@timestamp": "2026-09-12T05:09:42.760Z",
      source_type: "APP/PROC/WEB",
      app_name: "acme-svc-quality",
      app_id: "1a1a1a1a-2b2b-4c3c-8d4d-5e5e5e5e5e5e",
      space_name: "app",
      organization_name: "acme-demo-org",
      level: "error",
      logger: "metrics-exporter",
      msg: "metrics export failed: deadline exceeded",
      correlation_id: "66666666-6666-4666-8666-666666666666",
      vcap_request_id: "77777777-7777-4777-8777-777777777777",
      instance_id: "1",
      process_instance_id: "abcdabcd-0000-4111-8222-3333",
    });

    const row = mapHitToLogRow({ id: "a", source: restricted });

    expect(row).toMatchObject({
      timestamp: "2026-09-12T05:09:42.760Z",
      sourceType: "APP/PROC/WEB",
      appName: "acme-svc-quality",
      appId: "1a1a1a1a-2b2b-4c3c-8d4d-5e5e5e5e5e5e",
      spaceName: "app",
      orgName: "acme-demo-org",
      level: "error",
      logger: "metrics-exporter",
      message: "metrics export failed: deadline exceeded",
      correlationId: "66666666-6666-4666-8666-666666666666",
      vcapRequestId: "77777777-7777-4777-8777-777777777777",
    });
  });
});
