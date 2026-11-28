import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type * as Core from "@saptools/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A consumer that bundles this library again moves its code away from its
 * package.json: every lookup from `import.meta.url` then comes up empty, and
 * `readPackageMetadata` throws the error such a bundle died with at import.
 */
vi.mock("@saptools/core", async (importOriginal) => {
  const actual = await importOriginal<typeof Core>();
  return {
    ...actual,
    findPackageMetadata: vi.fn(() => undefined),
    readPackageMetadata: vi.fn((_url: string, name: string) => {
      throw new Error(`Cannot find the package.json of ${name} above /bundle/dist`);
    }),
  };
});

const core = await import("@saptools/core");

let tempHome: string;

beforeEach(async () => {
  vi.resetModules();
  tempHome = await mkdtemp(join(tmpdir(), "cf-hana-bundled-"));
  vi.stubEnv("HOME", tempHome);
  vi.stubEnv("USERPROFILE", tempHome);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(core.findPackageMetadata).mockClear();
  vi.mocked(core.readPackageMetadata).mockClear();
  await rm(tempHome, { recursive: true, force: true });
});

describe("the library bundled where its package.json cannot be found", () => {
  it("imports without reading package.json", async () => {
    const api = await import("../../src/index.js");

    expect(api.buildSelect({ schema: "S", table: "T" }).sql).toContain('"S"."T"');
    expect(core.readPackageMetadata).not.toHaveBeenCalled();
    expect(core.findPackageMetadata).not.toHaveBeenCalled();
  });

  it("reports the library version as unknown, looking it up once", async () => {
    const { libraryVersion } = await import("../../src/config.js");

    expect(libraryVersion()).toBe("unknown");
    expect(libraryVersion()).toBe("unknown");
    expect(core.findPackageMetadata).toHaveBeenCalledTimes(1);
    expect(core.readPackageMetadata).not.toHaveBeenCalled();
  });

  it("reports the library version as unknown when the lookup itself throws", async () => {
    vi.mocked(core.findPackageMetadata).mockImplementationOnce(() => {
      throw new TypeError("The URL must be of scheme file");
    });
    const { libraryVersion } = await import("../../src/config.js");

    expect(libraryVersion()).toBe("unknown");
  });

  it("still fails the CLI loudly", async () => {
    const { cliVersion } = await import("../../src/config.js");

    expect(() => cliVersion()).toThrow("Cannot find the package.json of @saptools/cf-hana");
    expect(core.readPackageMetadata).toHaveBeenCalledTimes(1);
  });

  it("records SQL history with an unknown version", async () => {
    const { HanaClient } = await import("../../src/client.js");
    const { ConnectionPool } = await import("../../src/pool.js");
    const { FakeHanaDriver } = await import("./fixtures/fake-driver.js");
    const { sampleConnectionConfig } = await import("./fixtures/samples.js");
    const pool = new ConnectionPool(new FakeHanaDriver(() => ({ rows: [{ ID: 1 }] })), sampleConnectionConfig());
    const client = new HanaClient(pool, {
      selector: "eu10/example-org/space-demo/app-demo",
      appName: "app-demo",
      host: "hana.example.internal",
      schema: "APP_SCHEMA",
      role: "runtime",
      driver: "fake",
      credentialSource: "live",
    });

    await client.query("SELECT ID FROM ORDERS");
    await client.close();

    const historyDir = join(tempHome, ".saptools", "cf-hana", "histories");
    const [file] = await readdir(historyDir);
    const raw = await readFile(join(historyDir, file ?? ""), "utf8");
    expect(JSON.parse(raw.trim())).toMatchObject({ version: "unknown", sql: "SELECT ID FROM ORDERS" });
  });
});
