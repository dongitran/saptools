import { describe, expect, it, vi } from "vitest";

describe("library entry", () => {
  it("does no work when imported: the package version is read only by the CLI", async () => {
    vi.resetModules();
    const readPackageMetadata = vi.fn(() => ({ name: "@saptools/cf-log-search", version: "0.0.0" }));
    vi.doMock("@saptools/core", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), readPackageMetadata }));

    const library = await import("../../src/index.js");

    expect(typeof library.buildSearchQuery).toBe("function");
    expect(readPackageMetadata).not.toHaveBeenCalled();
    vi.doUnmock("@saptools/core");
  });
});
