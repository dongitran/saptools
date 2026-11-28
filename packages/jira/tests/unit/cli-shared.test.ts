import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  parseAuthMode,
  parseOptionalPositiveInteger,
  resolveTokens,
  toAuthOptions,
  toRequestOptionsFromCredential,
} from "../../src/cli-shared.js";
import type { JiraCredential, JiraTokens } from "../../src/types.js";

import { createGlobalOptionsProgram } from "./fixtures/cli-harness.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("CLI credential plumbing", () => {
  it("defaults to auto and accepts only the documented modes", () => {
    expect(parseAuthMode(undefined)).toBe("auto");
    expect(parseAuthMode("auto")).toBe("auto");
    expect(parseAuthMode("api-token")).toBe("api-token");
    expect(parseAuthMode("oauth")).toBe("oauth");

    for (const bad of ["", "basic", "API-TOKEN", "token"]) {
      expect(() => parseAuthMode(bad)).toThrow("--auth <mode> must be auto, api-token, or oauth");
    }
  });

  it("carries the authorization header into request options and nothing else", () => {
    const credential: JiraCredential = {
      authMode: "api-token",
      authorization: "Basic secret",
      baseUrl: "https://acme.atlassian.net",
      cloudId: "acme.atlassian.net",
      cloudName: "acme.atlassian.net",
      email: "fred@example.com",
      siteUrl: "https://acme.atlassian.net",
    };

    expect(toRequestOptionsFromCredential(credential)).toEqual({
      authorization: "Basic secret",
      baseUrl: "https://acme.atlassian.net",
      cloudId: "acme.atlassian.net",
    });
  });
});

describe("CLI global flag mapping", () => {
  it("maps every global flag onto the auth options, letting --api-root win over the environment", () => {
    vi.stubEnv("SAPTOOLS_JIRA_API_ROOT", "https://ignored.example.test/ex/jira");
    const program = createGlobalOptionsProgram().parse([
      "--auth", "api-token",
      "--site-url", "https://acme.example.test",
      "--cloud-id", "cloud-9",
      "--api-root", "https://gateway.example.test/ex/jira",
      "--token-store", "/tmp/saptools-jira/tokens.json",
      "--client-id", "app-client",
      "--client-secret", "app-secret",
      "--port", "8123",
    ], { from: "user" });

    expect(toAuthOptions(program)).toEqual({
      apiRoot: "https://gateway.example.test/ex/jira",
      apiToken: { cloudId: "cloud-9", siteUrl: "https://acme.example.test" },
      authMode: "api-token",
      clientId: "app-client",
      clientSecret: "app-secret",
      port: 8123,
      tokenStorePath: "/tmp/saptools-jira/tokens.json",
    });
  });

  it("leaves unset flags out and falls back to SAPTOOLS_JIRA_API_ROOT for the API root", () => {
    vi.stubEnv("SAPTOOLS_JIRA_API_ROOT", undefined);
    expect(toAuthOptions(createGlobalOptionsProgram().parse([], { from: "user" }))).toEqual({
      apiToken: {},
      authMode: "auto",
    });

    vi.stubEnv("SAPTOOLS_JIRA_API_ROOT", "https://env-root.example.test/ex/jira");
    expect(toAuthOptions(createGlobalOptionsProgram().parse([], { from: "user" }))).toEqual({
      apiRoot: "https://env-root.example.test/ex/jira",
      apiToken: {},
      authMode: "auto",
    });
  });

  it("rejects an invalid --port while building the auth options", () => {
    const program = createGlobalOptionsProgram().parse(["--port", "80.5"], { from: "user" });

    expect(() => toAuthOptions(program)).toThrow("--port <number> must be a positive integer");
  });

  it("parses optional positive integers and names the flag when rejecting one", () => {
    expect(parseOptionalPositiveInteger(undefined, "--max-images <number>")).toBeUndefined();
    expect(parseOptionalPositiveInteger("25", "--max-images <number>")).toBe(25);

    for (const raw of ["0", "-3", "2.5", "ten", "", "9007199254740993"]) {
      expect(() => parseOptionalPositiveInteger(raw, "--max-images <number>")).toThrow(
        "--max-images <number> must be a positive integer",
      );
    }
  });

  it("loads the stored OAuth tokens for `jira token` from --token-store and requires one to exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "saptools-jira-cli-shared-"));
    try {
      const tokens: JiraTokens = {
        accessToken: "stored-access-token",
        cloudId: "cloud-1",
        cloudName: "Example Jira",
        expiresIn: 3600,
        issuedAt: Date.now(),
        refreshToken: "stored-refresh-token",
        scope: "read:jira-work",
        tokenType: "Bearer",
      };
      const tokenStorePath = join(dir, "tokens.json");
      await writeFile(tokenStorePath, JSON.stringify(tokens), "utf8");

      await expect(resolveTokens(createGlobalOptionsProgram().parse(["--token-store", tokenStorePath], { from: "user" })))
        .resolves.toEqual(tokens);
      await expect(resolveTokens(createGlobalOptionsProgram().parse(["--token-store", join(dir, "missing.json")], { from: "user" })))
        .rejects.toThrow("Jira token is required.");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
