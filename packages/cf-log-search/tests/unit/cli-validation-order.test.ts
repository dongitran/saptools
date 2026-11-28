import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { withOpenSearchClient } = vi.hoisted(() => ({
  withOpenSearchClient: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock("../../src/cli/client-bootstrap.js", () => ({ withOpenSearchClient }));

const { registerAppsCommand } = await import("../../src/cli/commands/apps.js");
const { registerCountCommand } = await import("../../src/cli/commands/count.js");
const { registerErrorsCommand } = await import("../../src/cli/commands/errors.js");
const { registerLatencyCommand } = await import("../../src/cli/commands/latency.js");
const { registerSearchCommand } = await import("../../src/cli/commands/search.js");
const { registerSourcesCommand } = await import("../../src/cli/commands/sources.js");
const { registerTopRoutesCommand } = await import("../../src/cli/commands/top-routes.js");

const COMMANDS: readonly (readonly [string, (program: Command) => void])[] = [
  ["search", registerSearchCommand],
  ["count", registerCountCommand],
  ["errors", registerErrorsCommand],
  ["latency", registerLatencyCommand],
  ["top-routes", registerTopRoutesCommand],
  ["apps", registerAppsCommand],
  ["sources", registerSourcesCommand],
];

// A mistyped time bound must be reported as such, at once: credential discovery runs `cf` and can
// fail on its own first, which would hide the real mistake behind an unrelated error.
describe("time bounds are checked before any credential is discovered", () => {
  beforeEach(() => {
    withOpenSearchClient.mockClear();
  });

  it.each(COMMANDS)("%s rejects an unparseable --since without touching the client", async (name, register) => {
    const program = new Command();
    register(program);

    await expect(program.parseAsync(["node", "cf-log-search", name, "--since", "yesterday"])).rejects.toThrow(/--since "yesterday"/);
    expect(withOpenSearchClient).not.toHaveBeenCalled();
  });

  it.each(COMMANDS)("%s rejects --since after --until without touching the client", async (name, register) => {
    const program = new Command();
    register(program);

    await expect(
      program.parseAsync(["node", "cf-log-search", name, "--since", "2026-09-12T05:00:00Z", "--until", "2026-09-12T04:00:00Z"]),
    ).rejects.toThrow(/later than --until/);
    expect(withOpenSearchClient).not.toHaveBeenCalled();
  });
});

describe("bucket limits", () => {
  beforeEach(() => {
    withOpenSearchClient.mockClear();
  });

  // One terms aggregation can list at most 10000 values; a larger --limit used to be cut down silently.
  it.each([
    ["apps", registerAppsCommand],
    ["sources", registerSourcesCommand],
    ["errors", registerErrorsCommand],
    ["latency", registerLatencyCommand],
    ["top-routes", registerTopRoutesCommand],
  ] as const)("%s rejects a --limit above the 10000 values one breakdown can list", async (name, register) => {
    const program = new Command();
    register(program);

    await expect(program.parseAsync(["node", "cf-log-search", name, "--limit", "10001"])).rejects.toThrow(/--limit 10001 is above the 10000 values one breakdown can list/);
    expect(withOpenSearchClient).not.toHaveBeenCalled();
  });
});

describe("analytics filters given twice", () => {
  beforeEach(() => {
    withOpenSearchClient.mockClear();
  });

  it.each([
    ["errors", registerErrorsCommand],
    ["latency", registerLatencyCommand],
    ["top-routes", registerTopRoutesCommand],
  ] as const)("%s rejects a second --app instead of keeping only the last", async (name, register) => {
    const program = new Command();
    register(program);

    await expect(program.parseAsync(["node", "cf-log-search", name, "--app", "a", "--app", "b"])).rejects.toThrow(/--app was given more than once/);
    expect(withOpenSearchClient).not.toHaveBeenCalled();
  });
});
