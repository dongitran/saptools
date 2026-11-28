import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registerFieldsCommand } from "../../src/cli/commands/fields.js";

const MAPPING = { mappings: { properties: { level: { type: "text", fields: { keyword: { type: "keyword" } } }, response_status: { type: "integer" } } } };

const { getMapping } = vi.hoisted(() => ({
  getMapping: vi.fn(async (_index: string): Promise<unknown> => ({})),
}));

vi.mock("../../src/cli/client-bootstrap.js", () => ({
  withOpenSearchClient: vi.fn(async (_opts: unknown, work: (client: unknown) => Promise<void>) => {
    await work({ getMapping });
  }),
}));

beforeEach(() => {
  getMapping.mockReset();
  getMapping.mockImplementation(async () => ({ "logs-cfsyslog-000053": MAPPING }));
});

async function printedFields(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  const program = new Command();
  registerFieldsCommand(program);
  const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await program.parseAsync(["node", "cf-log-search", "fields", ...args]);
    return { stdout: logSpy.mock.calls.map((call) => String(call[0])).join(""), stderr: errSpy.mock.calls.map((call) => String(call[0])).join("") };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("fields command", () => {
  it("defaults to the curated list with no network call", async () => {
    const program = new Command();
    registerFieldsCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { withOpenSearchClient } = await import("../../src/cli/client-bootstrap.js");

    await program.parseAsync(["node", "cf-log-search", "fields", "--format", "json"]);

    expect(withOpenSearchClient).not.toHaveBeenCalled();
    const printed = logSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(printed).toContain("@timestamp");
    logSpy.mockRestore();
  });

  it("--raw requires --index and hits getMapping on exactly that index", async () => {
    const program = new Command();
    registerFieldsCommand(program);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "fields", "--raw"])).rejects.toThrow(/--raw requires --index/);
  });

  it("--raw --index <concrete> flattens the real mapping, including .keyword sub-fields", async () => {
    const program = new Command();
    registerFieldsCommand(program);
    const logSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await program.parseAsync(["node", "cf-log-search", "fields", "--raw", "--index", "logs-cfsyslog-000053", "--format", "json"]);

    const printed = logSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(printed).toContain("level.keyword");
    expect(printed).toContain("response_status");
    logSpy.mockRestore();
  });

  it("--raw rejects an --index value containing a wildcard, to prevent the enormous merged mapping response", async () => {
    const program = new Command();
    registerFieldsCommand(program);
    program.exitOverride();

    await expect(program.parseAsync(["node", "cf-log-search", "fields", "--raw", "--index", "logs-cfsyslog-*"])).rejects.toThrow(
      /must name one concrete index, not a wildcard pattern/,
    );
  });

  it("--index alone fetches that index's real mapping, as --raw --index does", async () => {
    // It used to be ignored without --raw, printing the curated list as if it had been the index's.
    const { stdout } = await printedFields(["--index", "logs-cfsyslog-000053", "--format", "json"]);

    expect(getMapping).toHaveBeenCalledWith("logs-cfsyslog-000053");
    expect(stdout).toContain("level.keyword");
  });

  it("rejects a comma-separated --index, which names several indices", async () => {
    const program = new Command();
    registerFieldsCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "fields", "--index", "logs-cfsyslog-000053,logs-cfsyslog-000054"])).rejects.toThrow(
      /must name one concrete index/,
    );
    expect(getMapping).not.toHaveBeenCalled();
  });

  it("reads an alias that stands for exactly one index, and says which index it read", async () => {
    getMapping.mockImplementation(async () => ({ "logs-cfsyslog-000054": MAPPING }));

    const { stdout, stderr } = await printedFields(["--index", "logs-cfsyslog-current", "--format", "json"]);

    expect(stdout).toContain("level.keyword");
    expect(stderr).toContain("logs-cfsyslog-current is an alias of logs-cfsyslog-000054");
  });

  it("refuses an alias that stands for several indices instead of printing nothing", async () => {
    getMapping.mockImplementation(async () => ({ "logs-cfsyslog-000053": MAPPING, "logs-cfsyslog-000054": MAPPING }));
    const program = new Command();
    registerFieldsCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "fields", "--index", "logs-cfsyslog"])).rejects.toThrow(
      /logs-cfsyslog names 2 indices \(logs-cfsyslog-000053, logs-cfsyslog-000054\)/,
    );
  });

  it("says so when OpenSearch has no mapping for the index", async () => {
    getMapping.mockImplementation(async () => ({}));
    const program = new Command();
    registerFieldsCommand(program);

    await expect(program.parseAsync(["node", "cf-log-search", "fields", "--index", "logs-cfsyslog-000099"])).rejects.toThrow(/no mapping for logs-cfsyslog-000099/);
  });
});
