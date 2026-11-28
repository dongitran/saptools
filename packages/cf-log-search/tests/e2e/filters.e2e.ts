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
  expect(await searchIds(["--query", "refused nonexistentword"])).toEqual([]);
});

test("--exclude-logger drops a chatty logger's rows and keeps the rest of the level", async () => {
  expect(await searchIds(["--level", "error"])).toEqual(["app-2", "tel-1"]);
  expect(await searchIds(["--level", "error", "--exclude-logger", "metrics-exporter"])).toEqual(["app-2"]);
});

test("--exclude-query drops rows containing every word of the text", async () => {
  expect(await searchIds(["--level", "error", "--exclude-query", "export failed"])).toEqual(["app-2"]);
  expect(await searchIds(["--level", "error", "--exclude-query", "export nonexistentword"])).toEqual(["app-2", "tel-1"]);
});

test("--logger keeps only that logger's rows", async () => {
  expect(await searchIds(["--logger", "metrics-exporter"])).toEqual(["tel-1"]);
});

test("count applies the same exclusions search does", async () => {
  const result = await runCli(["count", ...targetArgs(), "--level", "error", "--exclude-logger", "metrics-exporter"], env());

  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe("1");
});

test("a --limit beyond one page (Point-in-Time paging) returns the same newest-first rows as a one-page search", async () => {
  const onePage = await searchIds([]);
  const paged = await searchIds(["--limit", "600"]);

  expect(onePage.length).toBe(9);
  expect(paged).toEqual(onePage);
});

test("a result cut by --limit says so, and an exact fit does not", async () => {
  const cut = await runCli(["search", ...targetArgs(), "--level", "error", "--limit", "1", "--format", "json"], env());
  expect(cut.stderr).toContain("showing 1 of 2 matching rows");

  const exact = await runCli(["search", ...targetArgs(), "--level", "error", "--limit", "2", "--format", "json"], env());
  expect(exact.stderr).not.toContain("matching rows");
  expect(JSON.parse(exact.stdout)).toHaveLength(2);
});
