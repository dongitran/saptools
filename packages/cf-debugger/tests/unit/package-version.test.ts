import { readFileSync } from "node:fs";
import type * as NodeFs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { readPackageVersion } from "../../src/package-version.js";

// Only individual tests replace the file contents; every other read uses the real file system.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const packageJsonPath = fileURLToPath(new URL("../../package.json", import.meta.url));

describe("readPackageVersion", () => {
  it("returns the version declared in the package manifest", () => {
    const manifest: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));

    const version = readPackageVersion();

    expect(manifest).toEqual(expect.objectContaining({ version }));
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(vi.mocked(readFileSync)).toHaveBeenCalledWith(pathToFileURL(packageJsonPath), "utf8");
  });

  it.each([
    ["null", "null"],
    ["a JSON string", "\"0.3.0\""],
  ])("rejects metadata that is %s instead of an object", (_name, content) => {
    vi.mocked(readFileSync).mockReturnValueOnce(content);

    expect(() => readPackageVersion()).toThrow(
      expect.objectContaining({
        code: "PACKAGE_METADATA_INVALID",
        message: "Package metadata is not an object.",
      }),
    );
  });

  it.each([
    ["no version field", "{\"name\":\"@saptools/cf-debugger\"}"],
    ["an empty version", "{\"version\":\"\"}"],
    ["a numeric version", "{\"version\":3}"],
  ])("rejects metadata with %s", (_name, content) => {
    vi.mocked(readFileSync).mockReturnValueOnce(content);

    expect(() => readPackageVersion()).toThrow(
      expect.objectContaining({
        code: "PACKAGE_METADATA_INVALID",
        message: "Package metadata has no version.",
      }),
    );
  });
});
