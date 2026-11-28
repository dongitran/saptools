// cspell:words samplelogger tenantid
import { describe, expect, it } from "vitest";

import {
  appendParsedLines,
  appendRawLogText,
  DEFAULT_LOG_LIMIT,
  filterRows,
  parseRecentLogs,
} from "../../src/parser.js";

const routerLine =
  '2026-04-12T09:14:48.20+0700 [RTR/0] OUT demo-app.cfapps.ap10.hana.ondemand.com - ' +
  '[2026-04-12T02:14:48.200Z] "GET /health HTTP/1.1" 200 42 10 "-" "probe/1.0" ' +
  '"10.0.1.1:1001" "10.0.2.1:2001" x_forwarded_for:"1.2.3.4, 10.0.1.1" ' +
  'vcap_request_id:"req-001" response_time:0.001 tenantid:"sample-tenant" ' +
  'x_cf_true_client_ip:"203.0.113.10"';

describe("parser", () => {
  it("drops CF system messages and parses JSON and router access rows", () => {
    const rows = parseRecentLogs(
      [
        "Retrieving logs for app demo-app in org sample-org / space sample as operator@example.test...",
        "",
        '2026-04-12T09:14:45.25+0700 [APP/PROC/WEB/0] OUT {"level":"info","logger":"samplelogger","timestamp":"2026-04-12T02:14:45.255Z","component_name":"demo-app","organization_name":"sample-org","space_name":"sample","msg":"ready","type":"log"}',
        routerLine,
        "Failed to retrieve logs from Log Cache: unexpected status code 404",
      ].join("\n"),
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: 1,
      level: "info",
      logger: "samplelogger",
      component: "demo-app",
      org: "sample-org",
      space: "sample",
      request: "ready",
    });
    expect(rows[1]).toMatchObject({
      id: 2,
      level: "info",
      method: "GET",
      request: "GET /health",
      status: "200",
      latency: "1 ms",
      tenant: "sample-tenant",
      clientIp: "203.0.113.10",
      requestId: "req-001",
    });
  });

  it("appends continuation lines and escalates stack traces to error", () => {
    const rows = appendParsedLines(
      [],
      [
        "2026-04-12T09:14:45.25+0700 [APP/PROC/WEB/0] OUT Request started",
        "Error: sample failure",
        "at sample.js:1:1",
      ],
      { logLimit: DEFAULT_LOG_LIMIT },
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]?.level).toBe("error");
    expect(rows[0]?.message).toContain("Request started\nError: sample failure\nat sample.js:1:1");
  });

  it("trims rows to the configured limit without renumbering stable ids", () => {
    const rows = parseRecentLogs(
      [
        "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT line-1",
        "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT line-2",
        "2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] OUT line-3",
        "2026-04-12T09:14:43.00+0700 [APP/PROC/WEB/0] OUT line-4",
      ].join("\n"),
      { logLimit: 2 },
    );

    expect(rows.map((row) => row.id)).toEqual([3, 4]);
    expect(rows.map((row) => row.message)).toEqual(["line-3", "line-4"]);
  });

  it("filters rows by level and search term with newest rows first", () => {
    const rows = parseRecentLogs(
      [
        "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT alpha ready",
        '2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT {"level":"error","logger":"samplelogger","timestamp":"2026-04-12T02:14:41.000Z","msg":"save failed","type":"log"}',
        '2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] OUT {"level":"warn","logger":"samplelogger","timestamp":"2026-04-12T02:14:42.000Z","msg":"save retry","type":"log"}',
      ].join("\n"),
    );

    const filtered = filterRows(rows, { level: "error", searchTerm: "save" });

    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.message).toBe("save failed");
  });

  it("filters rows by case-insensitive search and minimum level", () => {
    const rows = parseRecentLogs(
      [
        '2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT {"level":"info","logger":"neutral","timestamp":"2026-04-12T02:14:40.000Z","msg":"Alpha Ready","type":"log"}',
        '2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT {"level":"warn","logger":"neutral","timestamp":"2026-04-12T02:14:41.000Z","msg":"Beta Recover","type":"log"}',
        '2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] OUT {"level":"error","logger":"neutral","timestamp":"2026-04-12T02:14:42.000Z","msg":"Gamma Failed","type":"log"}',
        '2026-04-12T09:14:43.00+0700 [RTR/0] OUT neutral.example.test - [2026-04-12T02:14:43.000Z] "GET /health HTTP/1.1" 404 42 10 "-" "probe/1.0" "10.0.1.1:1001" "10.0.2.1:2001" response_time:0.001',
      ].join("\n"),
    );

    const searched = filterRows(rows, { searchTerm: "alpha ready", newestFirst: false, renumber: true });
    const minimumLevel = filterRows(rows, { minLevel: "warn", newestFirst: false, renumber: true });
    const statusSearch = filterRows(rows, { searchTerm: "STATUS=404", newestFirst: false, renumber: true });

    expect(searched.map((row) => row.message)).toEqual(["Alpha Ready"]);
    expect(searched.map((row) => row.id)).toEqual([1]);
    expect(minimumLevel.map((row) => row.level)).toEqual(["warn", "error", "warn"]);
    expect(minimumLevel.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(statusSearch.map((row) => row.status)).toEqual(["404"]);
  });

  it("creates a fallback SYSTEM row for an unparsable leading line", () => {
    const rows = parseRecentLogs("plain leading line");

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "SYSTEM",
      timestamp: "N/A",
      message: "plain leading line",
    });
  });

  it("maps warning json logs and 404 router access logs to warn", () => {
    const rows = parseRecentLogs(
      [
        '2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT {"level":"warning","logger":"samplelogger","timestamp":"2026-04-12T02:14:40.000Z","msg":"sample warning","type":"log"}',
        '2026-04-12T09:14:41.00+0700 [RTR/0] OUT demo-app.cfapps.ap10.hana.ondemand.com - [2026-04-12T02:14:41.000Z] "GET /missing HTTP/1.1" 404 42 10 "-" "probe/1.0" "10.0.1.1:1001" "10.0.2.1:2001" x_forwarded_for:"1.2.3.4, 10.0.1.1" response_time:1.234 true_client_ip:"198.51.100.7"',
      ].join("\n"),
    );

    expect(rows.map((row) => row.level)).toEqual(["warn", "warn"]);
    expect(rows[1]?.latency).toBe("1.234 s");
    expect(rows[1]?.clientIp).toBe("198.51.100.7");
    expect(filterRows(rows, { newestFirst: false }).map((row) => row.id)).toEqual([1, 2]);
  });

  it("keeps undecodable router targets, prefers correlation id, and handles missing latency", () => {
    const rows = parseRecentLogs(
      '2026-04-12T09:14:41.00+0700 [RTR/0] OUT demo-app.cfapps.ap10.hana.ondemand.com - [2026-04-12T02:14:41.000Z] "GET /bad%ZZ?x=%ZZ HTTP/1.1" 500 42 10 "-" "probe/1.0" "10.0.1.1:1001" "10.0.2.1:2001" x_forwarded_for:"1.2.3.4, 10.0.1.1" x_correlationid:"corr-404" response_time:-',
    );

    expect(rows[0]).toMatchObject({
      level: "error",
      request: "GET /bad%ZZ?x=%ZZ",
      requestId: "corr-404",
      correlationId: "corr-404",
      vcapRequestId: "",
      latency: "",
      clientIp: "1.2.3.4",
    });
  });

  it("splits a router line carrying both ids without changing requestId", () => {
    // Shape taken from a live tenant, where every hop of one transaction repeated
    // a single x_correlationid but minted a fresh vcap_request_id.
    const rows = parseRecentLogs(
      [
        '2026-04-12T09:14:41.00+0700 [RTR/2] OUT app.example.test - [2026-04-12T02:14:41.000Z] "GET /a HTTP/1.1" 200 0 532 "-" "axios/1.20.0" "10.0.1.1:1001" "10.0.2.1:2001" vcap_request_id:"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" x_correlationid:"cccccccc-dddd-4eee-8fff-000000000000" response_time:0.017',
        '2026-04-12T09:14:42.00+0700 [RTR/3] OUT app.example.test - [2026-04-12T02:14:42.000Z] "GET /b HTTP/1.1" 200 0 532 "-" "axios/1.20.0" "10.0.1.1:1001" "10.0.2.1:2001" vcap_request_id:"22222222-3333-4444-8555-666666666666" x_correlationid:"cccccccc-dddd-4eee-8fff-000000000000" response_time:0.030',
      ].join("\n"),
    );

    expect(rows.map((row) => row.correlationId)).toEqual([
      "cccccccc-dddd-4eee-8fff-000000000000",
      "cccccccc-dddd-4eee-8fff-000000000000",
    ]);
    expect(rows.map((row) => row.vcapRequestId)).toEqual([
      "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      "22222222-3333-4444-8555-666666666666",
    ]);
    // The legacy field still resolves correlation-first, exactly as before.
    expect(rows.map((row) => row.requestId)).toEqual([
      "cccccccc-dddd-4eee-8fff-000000000000",
      "cccccccc-dddd-4eee-8fff-000000000000",
    ]);
  });

  it("keeps requestId empty on json rows while typing both payload ids", () => {
    const rows = parseRecentLogs(
      '2026-04-12T09:14:45.25+0700 [APP/PROC/WEB/0] OUT {"level":"info","logger":"odata","timestamp":"2026-04-12T02:14:45.255Z","msg":"GET /GlobalSetting","type":"log","correlation_id":"cccccccc-dddd-4eee-8fff-000000000000","x_correlation_id":"cccccccc-dddd-4eee-8fff-000000000000","x_vcap_request_id":"99999999-8888-4777-8666-444444444444","request_id":"99999999-8888-4777-8666-444444444444"}',
    );

    expect(rows[0]).toMatchObject({
      format: "json",
      requestId: "",
      correlationId: "cccccccc-dddd-4eee-8fff-000000000000",
      vcapRequestId: "99999999-8888-4777-8666-444444444444",
    });
  });

  it("falls back through each payload alias and ignores blank values", () => {
    const rows = parseRecentLogs(
      [
        '2026-04-12T09:14:45.25+0700 [APP/PROC/WEB/0] OUT {"level":"info","logger":"l","msg":"m","correlation_id":"   ","x_correlationid":"alias-corr","request_id":"alias-vcap"}',
        '2026-04-12T09:14:46.25+0700 [APP/PROC/WEB/0] OUT {"level":"info","logger":"l","msg":"m"}',
      ].join("\n"),
    );

    expect(rows[0]).toMatchObject({ correlationId: "alias-corr", vcapRequestId: "alias-vcap" });
    expect(rows[1]).toMatchObject({ correlationId: "", vcapRequestId: "" });
  });

  it("makes both ids searchable as key=value tokens", () => {
    const rows = parseRecentLogs(
      '2026-04-12T09:14:41.00+0700 [RTR/2] OUT app.example.test - [2026-04-12T02:14:41.000Z] "GET /a HTTP/1.1" 200 0 532 "-" "agent/1.0" "10.0.1.1:1001" "10.0.2.1:2001" vcap_request_id:"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" x_correlationid:"corr-1" response_time:0.017',
    );

    expect(filterRows(rows, { searchTerm: "vcap_request_id=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" })).toHaveLength(1);
    expect(filterRows(rows, { searchTerm: "correlation_id=corr-1" })).toHaveLength(1);
    expect(filterRows(rows, { searchTerm: "vcap_request_id=nope" })).toHaveLength(0);
    // The token names must not let a requestId= search match the hop id: a
    // camelCase "vcapRequestId=<v>" would contain "requestId=<v>" as a substring.
    expect(filterRows(rows, { searchTerm: "requestId=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" })).toHaveLength(0);
    expect(filterRows(rows, { searchTerm: "requestId=corr-1" })).toHaveLength(1);
  });
  it("treats a \"-\" sentinel in a json payload as no identifier", () => {
    const rows = parseRecentLogs(
      '2026-04-12T09:14:45.25+0700 [APP/PROC/WEB/0] OUT {"level":"info","logger":"l","msg":"m","correlation_id":"-","x_vcap_request_id":"-"}',
    );

    expect(rows[0]).toMatchObject({ correlationId: "", vcapRequestId: "" });
  });
});

describe("parser edge cases", () => {
  it("classifies text rows by fatal and warning keywords, then by the ERR stream", () => {
    const rows = parseRecentLogs(
      [
        "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT FATAL heap limit reached",
        "2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT Warning: option is deprecated",
        "2026-04-12T09:14:42.00+0700 [APP/PROC/WEB/0] ERR npm notice new version available",
        "2026-04-12T09:14:43.00+0700 [APP/PROC/WEB/0] OUT listening on port 8080",
      ].join("\n"),
    );

    expect(rows.map((row) => row.level)).toEqual(["fatal", "warn", "error", "info"]);
  });

  it("keeps an explicit json level when a continuation line mentions an error", () => {
    const rows = parseRecentLogs(
      [
        '2026-04-12T09:14:45.25+0700 [APP/PROC/WEB/0] OUT {"level":"info","logger":"jobs","msg":"retry scheduled"}',
        "Error: upstream timeout",
      ].join("\n"),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      format: "json",
      level: "info",
      message: "retry scheduled\nError: upstream timeout",
      request: "retry scheduled\nError: upstream timeout",
    });
  });

  it("falls back to the raw body and a source-derived logger for json without msg or logger", () => {
    const body = '{"level":"debug","component_name":"demo-app"}';

    const rows = parseRecentLogs(`2026-04-12T09:14:45.25+0700 [APP/PROC/WEB/0] OUT ${body}`);

    expect(rows[0]).toMatchObject({
      format: "json",
      level: "debug",
      message: body,
      request: body,
      logger: "app",
      component: "demo-app",
    });
  });

  it("marks a CF line without a body as (empty)", () => {
    const rows = parseRecentLogs("2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT");

    expect(rows[0]).toMatchObject({ timestamp: "09:14:40", message: "(empty)", rawBody: "", level: "info" });
  });

  it("keeps the text of a CF line whose json-looking body is malformed", () => {
    // Assert only that nothing is lost: today such a line is merged into the previous row instead of
    // becoming its own text row, and fixing that should not require changing this test.
    const malformed = '2026-04-12T09:14:41.00+0700 [APP/PROC/WEB/0] OUT {"level": info}';

    const continued = parseRecentLogs(
      ["2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT before", malformed].join("\n"),
    );
    const leading = parseRecentLogs(malformed);

    expect(continued[0]?.message.startsWith("before")).toBe(true);
    expect(continued.map((row) => row.message).join("\n")).toContain('{"level": info}');
    expect(leading).toHaveLength(1);
    expect(leading[0]?.message).toContain('{"level": info}');
  });

  it("keeps a router row's request summary when a continuation line is appended", () => {
    const rows = parseRecentLogs([routerLine, "upstream detail"].join("\n"));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ method: "GET", request: "GET /health", status: "200", level: "info" });
    expect(rows[0]?.message.endsWith("\nupstream detail")).toBe(true);
  });

  it("treats router lines without a numeric status or a request line as info", () => {
    const rows = parseRecentLogs(
      [
        '2026-04-12T09:14:41.00+0700 [RTR/0] OUT app.example.test - [2026-04-12T02:14:41.000Z] "GET /pending HTTP/1.1" - 0 0 "-" "probe/1.0" response_time:-',
        "2026-04-12T09:14:42.00+0700 [RTR/1] OUT app.example.test - [2026-04-12T02:14:42.000Z] upstream connection reset",
      ].join("\n"),
    );

    expect(rows[0]).toMatchObject({ method: "GET", request: "GET /pending", status: "", latency: "", level: "info" });
    expect(rows[1]).toMatchObject({ host: "app.example.test", method: "", request: "", status: "", level: "info" });
  });

  it("truncates long router request targets to a bounded summary", () => {
    const target = `/v1/items/${"a".repeat(200)}`;

    const rows = parseRecentLogs(
      `2026-04-12T09:14:41.00+0700 [RTR/0] OUT app.example.test - [2026-04-12T02:14:41.000Z] "GET ${target} HTTP/1.1" 200 0 5 "-" "probe/1.0" response_time:0.002`,
    );

    expect(rows[0]?.request).toBe(`GET ${target.slice(0, 111)}...`);
    expect(rows[0]?.request).toHaveLength(118);
  });

  it("falls back to the default row limit for a non-positive or fractional log limit", () => {
    const text = Array.from(
      { length: DEFAULT_LOG_LIMIT + 1 },
      (_, index) => `2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT line-${String(index + 1)}`,
    ).join("\n");

    for (const logLimit of [0, -5, 2.5]) {
      const rows = parseRecentLogs(text, { logLimit });

      expect(rows).toHaveLength(DEFAULT_LOG_LIMIT);
      expect(rows[0]?.message).toBe("line-2");
    }
  });

  it("appends raw text after existing text and keeps only the newest characters past the cap", () => {
    expect(appendRawLogText("first", "second")).toBe("first\nsecond");
    expect(appendRawLogText("", "only")).toBe("only");

    const capped = appendRawLogText("a".repeat(120_000), "tail", { logLimit: 1 });

    expect(capped).toHaveLength(120_000);
    expect(capped.endsWith("a\ntail")).toBe(true);
  });

  it("uses a generic logger and host for a source without a family segment", () => {
    const rows = parseRecentLogs("2026-04-12T09:14:40.00+0700 [/0] OUT orphan entry");

    expect(rows[0]).toMatchObject({ source: "/0", logger: "source", host: "source", message: "orphan entry" });
  });
});
