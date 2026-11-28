import { expect, test } from "@playwright/test";

import { FAKE_PASSWORD, FAKE_USERNAME, startFakeOpenSearch } from "./fixtures/fake-opensearch.js";
import { BASE_ENV, runCli, targetArgs } from "./helpers.js";

let fakeOpenSearch: Awaited<ReturnType<typeof startFakeOpenSearch>>;

test.beforeAll(async () => {
  fakeOpenSearch = await startFakeOpenSearch();
});

test.afterAll(async () => {
  await fakeOpenSearch.close();
});

function env(): Record<string, string> {
  return {
    ...BASE_ENV,
    CF_LOG_SEARCH_FAKE_DASHBOARDS_URL: fakeOpenSearch.url,
    CF_LOG_SEARCH_FAKE_DASHBOARDS_USERNAME: FAKE_USERNAME,
    CF_LOG_SEARCH_FAKE_DASHBOARDS_PASSWORD: FAKE_PASSWORD,
  };
}

interface Row {
  readonly id: string;
  readonly logger: string;
  readonly message: string;
}

async function searchIds(args: readonly string[]): Promise<readonly string[]> {
  const result = await runCli(["search", ...targetArgs(), ...args, "--format", "json"], env());
  expect(result.exitCode).toBe(0);
  const rows: Row[] = JSON.parse(result.stdout);
  return rows.map((row) => row.id);
}

test("--query requires every word to appear in the message, not just one of them", async () => {
  expect(await searchIds(["--query", "refused db"])).toEqual(["app-2"]);
  // Under OR semantics "refused" alone would still have matched app-2.
  expect(await searchIds(["--query", "refused banana"])).toEqual([]);
});

test("--exclude-logger drops a chatty logger's rows and keeps the rest of the level", async () => {
  expect(await searchIds(["--level", "error"])).toEqual(["app-2", "tel-1"]);
  expect(await searchIds(["--level", "error", "--exclude-logger", "metrics-exporter"])).toEqual(["app-2"]);
});

test("--exclude-query drops rows containing every word of the text", async () => {
  expect(await searchIds(["--level", "error", "--exclude-query", "export failed"])).toEqual(["app-2"]);
  expect(await searchIds(["--level", "error", "--exclude-query", "export banana"])).toEqual(["app-2", "tel-1"]);
});

test("--logger keeps only that logger's rows", async () => {
  expect(await searchIds(["--logger", "metrics-exporter"])).toEqual(["tel-1"]);
});

test("count applies the same exclusions search does", async () => {
  const result = await runCli(["count", ...targetArgs(), "--level", "error", "--exclude-logger", "metrics-exporter"], env());

  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe("1");
});

test("a --limit beyond one page goes through the Point-in-Time path and returns the same newest-first rows as a plain one-page search", async () => {
  // The dataset fits one page either way; paging across pages is unit-tested.
  const opensBefore = fakeOpenSearch.pitOpenCount();
  const onePage = await searchIds([]);
  expect(fakeOpenSearch.pitOpenCount()).toBe(opensBefore);

  const paged = await searchIds(["--limit", "600"]);
  expect(fakeOpenSearch.pitOpenCount()).toBe(opensBefore + 1);

  expect(onePage.length).toBe(9);
  expect(paged).toEqual(onePage);
});

test("rows keep every mapped field through the _source restriction search sends", async () => {
  // The fake applies `_source.includes` like OpenSearch does, so a field missing from the
  // restriction list would come back as "" here instead of its value.
  const rtr = await runCli(["search", ...targetArgs(), "--app", "acme-svc-object", "--limit", "1", "--format", "json"], env());
  expect(JSON.parse(rtr.stdout)).toEqual([
    {
      id: "obj-1",
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      sourceType: "RTR",
      appName: "acme-svc-object",
      appId: "a0a0a0a0-0000-4000-8000-000000000001",
      spaceName: "app",
      orgName: "acme-demo-org",
      level: "",
      logger: "",
      message: "GET /ObjectService/Items?$filter=id%20eq%201 -> 200 (16.9ms)",
      correlationId: "22222222-2222-4222-8222-222222222222",
      vcapRequestId: "88888888-8888-4888-8888-888888888888",
      traceId: "11112222333344445555666677778888",
      spanId: "beefbeefbeefbeef",
      method: "GET",
      path: "/ObjectService/Items?$filter=id%20eq%201",
      responseStatus: 200,
      responseTimeMs: 16.9,
    },
  ]);

  const app = await runCli(["search", ...targetArgs(), "--logger", "metrics-exporter", "--format", "json"], env());
  expect(JSON.parse(app.stdout)).toEqual([
    {
      id: "tel-1",
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      sourceType: "APP/PROC/WEB",
      appName: "acme-svc-user",
      appId: "a0a0a0a0-0000-4000-8000-000000000002",
      spaceName: "app",
      orgName: "acme-demo-org",
      level: "error",
      logger: "metrics-exporter",
      message: "metrics export failed: deadline exceeded",
      correlationId: "12121212-1212-4212-8212-121212121212",
      vcapRequestId: "",
      traceId: "",
      spanId: "",
      method: "",
      path: "",
      // Written as null rather than dropped, so router and application rows carry the same keys.
      responseStatus: null,
      responseTimeMs: null,
    },
  ]);
});

test("a result cut by --limit says so, and an exact fit does not", async () => {
  const cut = await runCli(["search", ...targetArgs(), "--level", "error", "--limit", "1", "--format", "json"], env());
  expect(cut.stderr).toContain("showing 1 of 2 matching rows");

  const exact = await runCli(["search", ...targetArgs(), "--level", "error", "--limit", "2", "--format", "json"], env());
  expect(exact.stderr).not.toContain("matching rows");
  expect(JSON.parse(exact.stdout)).toHaveLength(2);
});

test("router-row filters narrow search and count to the matching requests", async () => {
  const objects = await runCli(["search", ...targetArgs(), "--path-prefix", "/ObjectService/", "--format", "json"], env());
  expect((JSON.parse(objects.stdout) as { id: string }[]).map((row) => row.id).sort()).toEqual(["obj-1", "obj-2"]);

  const slow = await runCli(["search", ...targetArgs(), "--min-response-ms", "100", "--format", "json"], env());
  expect((JSON.parse(slow.stdout) as { id: string }[]).map((row) => row.id)).toEqual(["rtr-4"]);

  expect((await runCli(["count", ...targetArgs(), "--method", "get"], env())).stdout.trim()).toBe("6");
  expect((await runCli(["count", ...targetArgs(), "--method", "POST"], env())).stdout.trim()).toBe("0");
});

test("count --by breaks the plain count down, rows without the field included, and adds up to it", async () => {
  const total = Number((await runCli(["count", ...targetArgs()], env())).stdout.trim());

  const byApp = JSON.parse((await runCli(["count", ...targetArgs(), "--by", "app", "--format", "json"], env())).stdout) as { APP: string; DOC_COUNT: number }[];
  expect(byApp).toEqual([
    { APP: "acme-svc-config", DOC_COUNT: 4 },
    { APP: "acme-svc-user", DOC_COUNT: 3 },
    { APP: "acme-svc-object", DOC_COUNT: 2 },
  ]);
  expect(byApp.reduce((sum, row) => sum + row.DOC_COUNT, 0)).toBe(total);

  const byLevel = JSON.parse((await runCli(["count", ...targetArgs(), "--by", "level", "--format", "json"], env())).stdout) as unknown[];
  expect(byLevel).toEqual([
    { LEVEL: "(none)", DOC_COUNT: 6 },
    { LEVEL: "error", DOC_COUNT: 2 },
    { LEVEL: "debug", DOC_COUNT: 1 },
  ]);

  const byStatus = JSON.parse((await runCli(["count", ...targetArgs(), "--by", "status", "--format", "json"], env())).stdout) as unknown[];
  expect(byStatus).toEqual([
    { STATUS: "200", DOC_COUNT: 3 },
    { STATUS: "500", DOC_COUNT: 3 },
    { STATUS: "(none)", DOC_COUNT: 3 },
  ]);

  const cut = await runCli(["count", ...targetArgs(), "--by", "app", "--limit", "1"], env());
  expect(cut.stderr).toContain("5 more matching rows have other app values");
});

