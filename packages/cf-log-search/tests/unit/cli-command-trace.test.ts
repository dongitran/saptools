import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";

function fakeLogHit(id: string, sourceType: string, extra: Record<string, unknown> = {}) {
  return { _id: id, _source: { "@timestamp": "2026-09-12T06:00:00.000Z", source_type: sourceType, app_name: "acme-svc-config", vcap_request_id: "11111111-1111-4111-8111-111111111111", ...extra } };
}

describe("trace command", () => {
  it("returns just the matched log rows when --with-span is not passed", async () => {
    vi.resetModules();
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string) => {
            expect(index).toBe("logs-cfsyslog-*");
            return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead", method: "GET", request: "/x", response_status: 200 })] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--format", "json"]);

    const printed = JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join(""));
    expect(printed).toEqual([expect.objectContaining({ KIND: "log", SOURCE_TYPE: "RTR" })]);
    logSpy.mockRestore();
  });

  it("--with-span joins on the matched RTR row's own traceId, never on vcap_request_id, against otel-v1-apm-span-*", async () => {
    vi.resetModules();
    const searchCalls: { index: string; body: Record<string, unknown> }[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string, body: Record<string, unknown>) => {
            searchCalls.push({ index, body });
            if (index === "logs-cfsyslog-*") {
              return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead", method: "GET", request: "/x", response_status: 200 })] };
            }
            return { totalHits: 1, hits: [{ _id: "span-1", _source: { traceId: "deaddeaddeaddeaddeaddeaddeaddead", spanId: "beefbeefbeefbeef", name: "GET /x", kind: "SPAN_KIND_SERVER", startTime: "2026-09-12T06:00:00.100Z", serviceName: "acme-svc-config" } }] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

    const spanCall = searchCalls.find((call) => call.index === "otel-v1-apm-span-*");
    expect(spanCall?.body["query"]).toEqual({ term: { traceId: "deaddeaddeaddeaddeaddeaddeaddead" } });
    expect(JSON.stringify(spanCall?.body)).not.toContain("vcap_request_id");
    const printed = JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join(""));
    expect(printed).toEqual(expect.arrayContaining([expect.objectContaining({ KIND: "span", SPAN_ID: "beefbeefbeefbeef" })]));
    logSpy.mockRestore();
  });

  it("--with-span finds no RTR row among APP-log-only matches and does not query the span index at all", async () => {
    vi.resetModules();
    const searchCalls: { index: string; body: Record<string, unknown> }[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string, body: Record<string, unknown>) => {
            searchCalls.push({ index, body });
            return { totalHits: 1, hits: [fakeLogHit("app-1", "APP/PROC/WEB")] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span"]);

    expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/no RTR row with a real trace id/);
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]?.index).toBe("logs-cfsyslog-*");
    errSpy.mockRestore();
  });

  it("--with-span prints a lag notice, not an error, when zero spans are found for a recent request", async () => {
    vi.resetModules();
    const recent = new Date(Date.now() - 60_000).toISOString();
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string) => {
            if (index === "logs-cfsyslog-*") {
              return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { "@timestamp": recent, trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
            }
            return { totalHits: 0, hits: [] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span"]);

    expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/lag log ingestion.*retry shortly/);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("--with-span does not blame ingestion lag when the router row is older than spans take to arrive", async () => {
    // Retrying never helps for an old request: its spans were not sampled, or have aged out.
    vi.resetModules();
    const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string) => {
            if (index === "logs-cfsyslog-*") {
              return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { "@timestamp": old, trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
            }
            return { totalHits: 0, hits: [] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span"]);

    const stderr = errSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(stderr).toMatch(/no span found for trace id deaddeaddeaddeaddeaddeaddeaddead/);
    expect(stderr).not.toMatch(/retry shortly/);
    expect(stderr).toMatch(/not sampled|retention/);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("--with-span never joins on, or prints, a router trace id that is not a W3C trace id", async () => {
    // Router rows copy whatever the client sent; an e-mail address was seen in the field live.
    vi.resetModules();
    const searchCalls: string[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string) => {
            searchCalls.push(index);
            return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { trace_id: "user@example.com", method: "GET", request: "/x", response_status: 200 })] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

    const stdout = logSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(JSON.parse(stdout)).toEqual([expect.objectContaining({ KIND: "log", TRACE_ID: "" })]);
    expect(stdout).not.toContain("user@example.com");
    expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/nothing to join on/);
    expect(searchCalls).toEqual(["logs-cfsyslog-*"]);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("--with-span still prints the log rows, and exits 1, when the span query fails", async () => {
    vi.resetModules();
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string) => {
            if (index === "logs-cfsyslog-*") {
              return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead", method: "GET", request: "/x", response_status: 200 })] };
            }
            throw new Error("OpenSearch request failed with HTTP 503");
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exitCodeBefore = process.exitCode;

    try {
      await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

      expect(JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join(""))).toEqual([expect.objectContaining({ KIND: "log", SOURCE_TYPE: "RTR" })]);
      expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/could not fetch the spans.*HTTP 503.*log rows only/);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = exitCodeBefore;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("--with-span keeps the log rows when the span index is refused (403) to a credential the log index accepted", async () => {
    // The same credential just read the log rows, so a 403 here is about the span index, not a stale credential:
    // treating it as one would drop the rows, the cached credential and a second discovery for nothing.
    vi.resetModules();
    const { OpenSearchRequestError } = await import("@saptools/core");
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string) => {
            if (index === "logs-cfsyslog-*") {
              return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
            }
            throw new OpenSearchRequestError("OpenSearch request to otel-v1-apm-span-*/_search failed: HTTP 403 security_exception", { status: 403 });
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exitCodeBefore = process.exitCode;

    try {
      await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

      expect(JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join(""))).toEqual([expect.objectContaining({ KIND: "log" })]);
      expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/could not fetch the spans.*HTTP 403/);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = exitCodeBefore;
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("--with-span lets an auth rejection from the span query through, so the credential can be refreshed", async () => {
    vi.resetModules();
    const { OpenSearchRequestError } = await import("@saptools/core");
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string) => {
            if (index === "logs-cfsyslog-*") {
              return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
            }
            throw new OpenSearchRequestError("OpenSearch rejected the credential (HTTP 401)", { status: 401 });
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await expect(
      program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]),
    ).rejects.toThrow(/HTTP 401/);
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it("--with-span says how many spans were left out when the trace is bigger than the span cap", async () => {
    // Real traces can exceed the span cap many times over; a silent first page reads as the whole trace.
    vi.resetModules();
    const searchCalls: { index: string; body: Record<string, unknown> }[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string, body: Record<string, unknown>) => {
            searchCalls.push({ index, body });
            if (index === "logs-cfsyslog-*") {
              return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
            }
            return { totalHits: 1200, hits: [{ _id: "span-1", _source: { traceId: "deaddeaddeaddeaddeaddeaddeaddead", spanId: "beefbeefbeefbeef", startTime: "2026-09-12T06:00:00.100Z" } }] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

    const stderr = errSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(stderr).toMatch(/showing the first 1 of 1200 spans/);
    expect(searchCalls.find((call) => call.index === "otel-v1-apm-span-*")?.body["track_total_hits"]).toBe(true);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("says how many log rows were left out when more documents share the id than the row cap", async () => {
    vi.resetModules();
    const searchBodies: Record<string, unknown>[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (_index: string, body: Record<string, unknown>) => {
            searchBodies.push(body);
            return { totalHits: 120, hits: [fakeLogHit("app-1", "APP/PROC/WEB")] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--format", "json"]);

    expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/showing the first 1 of 120 log rows/);
    // Without it OpenSearch stops counting at its default limit and the notice would understate the total.
    expect(searchBodies[0]?.["track_total_hits"]).toBe(true);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("--with-span still joins through the RTR row when the oldest-first row cap left it out", async () => {
    // The router logs a request when it ends, so its row is usually the newest sharing the id —
    // the first to fall past an oldest-first cap.
    vi.resetModules();
    const searchCalls: { index: string; body: Record<string, unknown> }[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string, body: Record<string, unknown>) => {
            searchCalls.push({ index, body });
            if (index === "otel-v1-apm-span-*") {
              return { totalHits: 1, hits: [{ _id: "span-1", _source: { traceId: "deaddeaddeaddeaddeaddeaddeaddead", spanId: "beefbeefbeefbeef", startTime: "2026-09-12T06:00:00.100Z" } }] };
            }
            if (JSON.stringify(body["query"]).includes('"source_type.keyword":"RTR"')) {
              return { totalHits: 1, hits: [fakeLogHit("rtr-late", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
            }
            return { totalHits: 61, hits: [fakeLogHit("app-1", "APP/PROC/WEB")] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

    const rtrLookup = searchCalls.find((call) => call.index === "logs-cfsyslog-*" && JSON.stringify(call.body["query"]).includes('"source_type.keyword":"RTR"'));
    expect(rtrLookup?.body["query"]).toEqual({
      bool: {
        filter: [
          { term: { "vcap_request_id.keyword": "11111111-1111-4111-8111-111111111111" } },
          { term: { "source_type.keyword": "RTR" } },
          { exists: { field: "trace_id" } },
        ],
      },
    });
    expect(rtrLookup?.body["sort"]).toEqual([{ "@timestamp": "desc" }]);
    expect(searchCalls.find((call) => call.index === "otel-v1-apm-span-*")?.body["query"]).toEqual({ term: { traceId: "deaddeaddeaddeaddeaddeaddeaddead" } });
    expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).not.toMatch(/nothing to join on/);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("--with-span joins through a router row already among the shown rows without looking it up again", async () => {
    vi.resetModules();
    const searchCalls: { index: string; body: Record<string, unknown> }[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string, body: Record<string, unknown>) => {
            searchCalls.push({ index, body });
            if (index === "otel-v1-apm-span-*") {
              return { totalHits: 0, hits: [] };
            }
            return { totalHits: 61, hits: [fakeLogHit("app-1", "APP/PROC/WEB"), fakeLogHit("rtr-1", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

    expect(searchCalls.map((call) => call.index)).toEqual(["logs-cfsyslog-*", "otel-v1-apm-span-*"]);
    expect(searchCalls[1]?.body["query"]).toEqual({ term: { traceId: "deaddeaddeaddeaddeaddeaddeaddead" } });
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("--with-span skips a looked-up router row without a trace id in favour of one that has it", async () => {
    vi.resetModules();
    const searchCalls: { index: string; body: Record<string, unknown> }[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string, body: Record<string, unknown>) => {
            searchCalls.push({ index, body });
            if (index === "otel-v1-apm-span-*") {
              return { totalHits: 0, hits: [] };
            }
            if (JSON.stringify(body["query"]).includes('"source_type.keyword":"RTR"')) {
              return { totalHits: 2, hits: [fakeLogHit("rtr-new", "RTR", { trace_id: "" }), fakeLogHit("rtr-old", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
            }
            return { totalHits: 61, hits: [fakeLogHit("app-1", "APP/PROC/WEB")] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

    expect(searchCalls.find((call) => call.index === "otel-v1-apm-span-*")?.body["query"]).toEqual({ term: { traceId: "deaddeaddeaddeaddeaddeaddeaddead" } });
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("--with-span reports nothing to join on when the direct router-row lookup finds none either", async () => {
    vi.resetModules();
    const searchCalls: { index: string; body: Record<string, unknown> }[] = [];
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string, body: Record<string, unknown>) => {
            searchCalls.push({ index, body });
            if (JSON.stringify(body["query"]).includes('"source_type.keyword":"RTR"')) {
              return { totalHits: 0, hits: [] };
            }
            return { totalHits: 61, hits: [fakeLogHit("app-1", "APP/PROC/WEB")] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

    expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/nothing to join on/);
    expect(searchCalls.some((call) => call.index === "otel-v1-apm-span-*")).toBe(false);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("prints no truncation notice when every matching log row and span was returned", async () => {
    vi.resetModules();
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({
          search: vi.fn(async (index: string) => {
            if (index === "logs-cfsyslog-*") {
              return { totalHits: 1, hits: [fakeLogHit("rtr-1", "RTR", { trace_id: "deaddeaddeaddeaddeaddeaddeaddead" })] };
            }
            return { totalHits: 1, hits: [{ _id: "span-1", _source: { traceId: "deaddeaddeaddeaddeaddeaddeaddead", spanId: "beefbeefbeefbeef", startTime: "2026-09-12T06:00:00.100Z" } }] };
          }),
        });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "11111111-1111-4111-8111-111111111111", "--with-span", "--format", "json"]);

    expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).not.toMatch(/showing the first/);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("prints a not-found notice, at exit 0, when no log document matches the id at all", async () => {
    vi.resetModules();
    vi.doMock("../../src/cli/client-bootstrap.js", () => ({
      withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
        await work({ search: vi.fn(async () => ({ totalHits: 0, hits: [] })) });
      }),
    }));
    const { registerTraceCommand } = await import("../../src/cli/commands/trace.js");
    const program = new Command();
    registerTraceCommand(program);
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "trace", "00000000-0000-0000-0000-000000000000"]);

    expect(errSpy.mock.calls.map((call) => String(call[0])).join("")).toMatch(/no logs-cfsyslog-\* document/);
    errSpy.mockRestore();
  });
});
