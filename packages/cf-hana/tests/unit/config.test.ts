import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_RESULT_TTL_MINUTES,
  cliVersion,
  envName,
  libraryVersion,
  readEnv,
  readSapCredentials,
} from "../../src/config.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function manifestVersion(): unknown {
  const manifest: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  return Reflect.get(Object(manifest), "version");
}

describe("package version", () => {
  it("reads the CLI version from package.json", () => {
    expect(cliVersion()).toBe(manifestVersion());
  });

  it("reads the library version from package.json when it can be found", () => {
    expect(libraryVersion()).toBe(manifestVersion());
  });
});

describe("config", () => {
  it("builds CF_HANA-prefixed environment variable names", () => {
    expect(envName("DRIVER")).toBe("CF_HANA_DRIVER");
  });

  it("keeps saved query result refs for seven days by default", () => {
    expect(DEFAULT_RESULT_TTL_MINUTES).toBe(10_080);
  });

  it("reads a defined environment variable", () => {
    vi.stubEnv("CF_HANA_TEST_VALUE", "hello");
    expect(readEnv("CF_HANA_TEST_VALUE")).toBe("hello");
  });

  it("trims surrounding whitespace and treats blank values as absent", () => {
    vi.stubEnv("CF_HANA_TEST_PADDED", "  spaced  ");
    vi.stubEnv("CF_HANA_TEST_BLANK", "   ");
    expect(readEnv("CF_HANA_TEST_PADDED")).toBe("spaced");
    expect(readEnv("CF_HANA_TEST_BLANK")).toBeUndefined();
  });

  it("returns undefined for an unset environment variable", () => {
    expect(readEnv("CF_HANA_DEFINITELY_UNSET_VARIABLE")).toBeUndefined();
  });

  it("reads SAP credentials from the environment", () => {
    vi.stubEnv("SAP_EMAIL", "user@example.com");
    vi.stubEnv("SAP_PASSWORD", "secret");
    expect(readSapCredentials()).toEqual({
      email: "user@example.com",
      password: "secret",
    });
  });

  it("prefers explicit credential overrides", () => {
    vi.stubEnv("SAP_EMAIL", "env@example.com");
    vi.stubEnv("SAP_PASSWORD", "env-secret");
    expect(
      readSapCredentials({ email: "override@example.com", password: "override-secret" }),
    ).toEqual({ email: "override@example.com", password: "override-secret" });
  });

  it("returns undefined when credentials are incomplete", () => {
    vi.stubEnv("SAP_EMAIL", "user@example.com");
    vi.stubEnv("SAP_PASSWORD", " ");
    expect(readSapCredentials()).toBeUndefined();
  });
});
