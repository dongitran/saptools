import { describe, expect, it } from "vitest";

import { parseBrokerBootstrap } from "../../src/broker/bootstrap.js";
import { runBrokerFromEnv } from "../../src/broker.js";
import { MAX_TIMER_MS } from "../../src/core/limits.js";

describe("broker bootstrap", () => {
  it("validates and normalizes broker bootstrap payloads", () => {
    const parsed = parseBrokerBootstrap(JSON.stringify({
      sessionId: "session-a",
      homeDir: "/tmp/cf-explorer-test",
      target: {
        region: " ap10 ",
        org: " org ",
        space: " dev ",
        app: " demo-app ",
        apiEndpoint: " https://api.example.test ",
      },
      process: " worker ",
      instance: 2,
      cfBin: "/tmp/fake-cf.mjs",
      idleTimeoutMs: 1000,
      maxLifetimeMs: 2000,
    }));

    expect(parsed).toEqual({
      sessionId: "session-a",
      homeDir: "/tmp/cf-explorer-test",
      target: {
        region: "ap10",
        org: "org",
        space: "dev",
        app: "demo-app",
        apiEndpoint: "https://api.example.test",
      },
      process: "worker",
      instance: 2,
      cfBin: "/tmp/fake-cf.mjs",
      idleTimeoutMs: 1000,
      maxLifetimeMs: 2000,
    });
  });

  it("normalizes malformed bootstrap JSON into typed broker errors", async () => {
    await expect(runBrokerFromEnv({
      CF_EXPLORER_BROKER_BOOTSTRAP: "not-json",
    })).rejects.toMatchObject({
      code: "BROKER_UNAVAILABLE",
      message: "Invalid broker bootstrap payload.",
    });
  });

  it("rejects invalid bootstrap fields before session startup", async () => {
    const payload = {
      sessionId: "session-a",
      homeDir: "/tmp/cf-explorer-test",
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      process: "",
      instance: 0,
    };

    await expect(runBrokerFromEnv({
      CF_EXPLORER_BROKER_BOOTSTRAP: JSON.stringify(payload),
    })).rejects.toMatchObject({
      code: "BROKER_UNAVAILABLE",
      message: expect.stringContaining("process is required"),
    });
  });

  it("rejects invalid bootstrap target and numeric fields", () => {
    const basePayload = {
      sessionId: "session-a",
      homeDir: "/tmp/cf-explorer-test",
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      process: "web",
      instance: 0,
    };

    expect(() => parseBrokerBootstrap(JSON.stringify({
      ...basePayload,
      target: { ...basePayload.target, apiEndpoint: 42 },
    }))).toThrow(/apiEndpoint/);
    expect(() => parseBrokerBootstrap(JSON.stringify({
      ...basePayload,
      instance: -1,
    }))).toThrow(/Instance/);
    expect(() => parseBrokerBootstrap(JSON.stringify({
      ...basePayload,
      idleTimeoutMs: 0,
    }))).toThrow(/idleTimeoutMs/);
    expect(() => parseBrokerBootstrap(JSON.stringify({
      ...basePayload,
      maxLifetimeMs: MAX_TIMER_MS + 1,
    }))).toThrow(/milliseconds/);
  });

  it("rejects a missing or empty bootstrap payload", () => {
    for (const raw of [undefined, ""]) {
      expect(() => parseBrokerBootstrap(raw)).toThrow(expect.objectContaining({
        code: "BROKER_UNAVAILABLE",
        message: "Missing broker bootstrap payload.",
      }));
    }
  });

  it("omits optional fields that a minimal bootstrap payload does not carry", () => {
    expect(parseBrokerBootstrap(JSON.stringify({
      sessionId: "session-a",
      homeDir: "/tmp/cf-explorer-test",
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      process: "web",
      instance: 0,
    }))).toEqual({
      sessionId: "session-a",
      homeDir: "/tmp/cf-explorer-test",
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      process: "web",
      instance: 0,
    });
  });

  it("names the offending field when a bootstrap payload is structurally invalid", () => {
    const basePayload = {
      sessionId: "session-a",
      homeDir: "/tmp/cf-explorer-test",
      target: { region: "ap10", org: "org", space: "dev", app: "demo-app" },
      process: "web",
      instance: 0,
    };
    const cases: readonly { readonly raw: string; readonly reason: string }[] = [
      { raw: "42", reason: "Bootstrap payload must be an object." },
      { raw: "null", reason: "Bootstrap payload must be an object." },
      { raw: JSON.stringify({ ...basePayload, target: undefined }), reason: "Bootstrap target is required." },
      {
        raw: JSON.stringify({ ...basePayload, target: { ...basePayload.target, org: 42 } }),
        reason: "Bootstrap target fields are required.",
      },
      { raw: JSON.stringify({ ...basePayload, instance: "0" }), reason: "Bootstrap instance is required." },
      {
        raw: JSON.stringify({ ...basePayload, sessionId: "session-a\nrm -rf /" }),
        reason: "sessionId must not contain control line breaks.",
      },
      {
        raw: JSON.stringify({ ...basePayload, idleTimeoutMs: "1000" }),
        reason: "idleTimeoutMs must be a positive safe integer.",
      },
    ];

    for (const { raw, reason } of cases) {
      expect(() => parseBrokerBootstrap(raw)).toThrow(expect.objectContaining({
        code: "BROKER_UNAVAILABLE",
        message: `Invalid broker bootstrap payload: ${reason}`,
      }));
    }
  });
});
