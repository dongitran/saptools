import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registerCountCommand } from "../../src/cli/commands/count.js";

const { countMock } = vi.hoisted(() => ({
  countMock: vi.fn(async (_index: string, _body: Record<string, unknown>): Promise<number> => 42),
}));

vi.mock("../../src/cli/client-bootstrap.js", () => ({
  withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
    await work({ count: countMock });
  }),
}));

describe("count command", () => {
  beforeEach(() => {
    countMock.mockClear();
  });

  it("prints the count OpenSearch returned", async () => {
    const program = new Command();
    registerCountCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    // Every optional filter flag at once — see search.ts's equivalent test
    // for why (each of buildSearchQuery's conditional spreads exercised).
    await program.parseAsync([
      "node",
      "cf-log-search",
      "count",
      "--app",
      "my-app",
      "--log-space",
      "app",
      "--level",
      "error",
      "--logger",
      "remote",
      "--source-type",
      "RTR",
      "--query",
      "connection refused",
      "--vcap-request-id",
      "11111111-1111-4111-8111-111111111111",
      "--correlation-id",
      "22222222-2222-4222-8222-222222222222",
      "--status",
      "500",
      "--since",
      "24h",
      "--until",
      "1h",
    ]);

    expect(logSpy).toHaveBeenCalledWith("42\n");
    expect(countMock.mock.calls[0]?.[0]).toBe("logs-cfsyslog-*");
    logSpy.mockRestore();
  });

  it("counts with the same exclusions search applies", async () => {
    const program = new Command();
    registerCountCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "count", "--level", "error", "--exclude-logger", "metrics-exporter", "--exclude-query", "favicon"]);

    const body = countMock.mock.calls[0]?.[1] as { query: { bool: { filter: unknown[]; must_not: unknown[] } } };
    expect(body.query.bool.filter).toContainEqual({ term: { "level.keyword": "error" } });
    expect(body.query.bool.must_not).toEqual([{ terms: { "logger.keyword": ["metrics-exporter"] } }, { match: { msg: { query: "favicon", operator: "and" } } }]);
    logSpy.mockRestore();
  });

  it("rejects a single-value filter given twice, as search does", async () => {
    const program = new Command();
    registerCountCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "count", "--level", "warn", "--level", "warning"])).rejects.toThrow(/--level was given more than once/);
    expect(countMock).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it.each(["not-a-number", "1e2"])("rejects --status %j before any network call", async (status) => {
    const program = new Command();
    registerCountCommand(program);
    const errorSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "count", "--status", status])).rejects.toThrow(/--status/);
    expect(countMock).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });
});
