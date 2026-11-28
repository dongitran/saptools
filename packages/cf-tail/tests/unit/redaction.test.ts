import type {
  ParsedLogRow,
  PersistSnapshotInput,
  RuntimeAppState,
  RuntimeStreamState,
} from "@saptools/cf-logs";
import { parseRecentLogs } from "@saptools/cf-logs";
import { describe, expect, it } from "vitest";

import {
  buildRedactionRules,
  redactLines,
  redactLogRow,
  redactPersistInput,
  redactRuntimeState,
  redactStreamState,
  redactText,
} from "../../src/redaction.js";

const LOGIN_LINE = "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT login user@example.com";
const MASKED_LOGIN_LINE = "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT login ***";
const EMAIL_RULES = buildRedactionRules({ email: "user@example.com" });

const SECRETS = {
  corr: "SECRET-CORR",
  vcap: "SECRET-VCAP",
  tenant: "SECRET-TENANT",
  ip: "203.0.113.7",
} as const;

function routerRow(): ParsedLogRow {
  const [row] = parseRecentLogs(
    `2026-04-12T09:14:41.00+0700 [RTR/0] OUT app.example.test - ` +
      `[2026-04-12T02:14:41.000Z] "GET /x HTTP/1.1" 200 4 1 "-" "agent/1.0" ` +
      `"10.0.1.1:1001" "10.0.2.1:2001" x_correlationid:"${SECRETS.corr}" ` +
      `vcap_request_id:"${SECRETS.vcap}" tenantid:"${SECRETS.tenant}" ` +
      `x_cf_true_client_ip:"${SECRETS.ip}" response_time:0.1`,
  );
  if (row === undefined) {
    throw new Error("fixture did not parse");
  }
  return row;
}

describe("redactLogRow", () => {
  it("redacts every secret from every string field on the row", () => {
    const row = routerRow();
    const rules = buildRedactionRules({ secrets: Object.values(SECRETS) });

    const redacted = redactLogRow(row, rules);

    // Asserted over every string-valued field rather than a hand-listed few:
    // `redactLogRow` spreads `...row` and then overrides named fields, so a
    // field added to ParsedLogRow but forgotten there passes through
    // unredacted and TypeScript cannot catch it. This is what makes that a
    // test failure instead of a silent leak.
    const leaked = Object.entries(redacted)
      .filter(([, value]) => typeof value === "string")
      .filter(([, value]) => Object.values(SECRETS).some((secret) => (value as string).includes(secret)))
      .map(([key]) => key);

    expect(leaked).toEqual([]);
  });

  it("redacts the split correlation and hop identifiers", () => {
    const row = routerRow();
    const rules = buildRedactionRules({ secrets: [SECRETS.corr, SECRETS.vcap] });

    const redacted = redactLogRow(row, rules);

    expect(row.correlationId).toBe(SECRETS.corr);
    expect(row.vcapRequestId).toBe(SECRETS.vcap);
    expect(redacted.correlationId).toBe("***");
    expect(redacted.vcapRequestId).toBe("***");
    expect(redacted.requestId).toBe("***");
  });

  it("returns the row untouched when there are no rules", () => {
    const row = routerRow();

    expect(redactLogRow(row, [])).toBe(row);
  });

  it("redacts strings nested anywhere in the JSON payload and keeps other values", () => {
    const [row] = parseRecentLogs(
      "2026-04-12T09:14:40.00+0700 [APP/PROC/WEB/0] OUT " +
        '{"msg":"auth for user@example.com","ctx":{"token":"tok-123","retries":2,"ok":true,"none":null},' +
        '"tags":["tok-123","plain"]}',
    );
    if (row === undefined) {
      throw new Error("fixture did not parse");
    }
    const rules = buildRedactionRules({ email: "user@example.com", secrets: ["tok-123"] });

    const redacted = redactLogRow(row, rules);

    expect(redacted.jsonPayload).toEqual({
      msg: "auth for ***",
      ctx: { token: "***", retries: 2, ok: true, none: null },
      tags: ["***", "plain"],
    });
    expect(row.jsonPayload?.["msg"]).toBe("auth for user@example.com");
  });
});

describe("redactText", () => {
  it("keeps applying later rules after skipping a secret that equals the mask", () => {
    const rules = buildRedactionRules({ password: "pw", secrets: ["***"] });

    expect(rules.map((rule) => rule.value)).toEqual(["***", "pw"]);
    expect(redactText("mask *** and pw", rules)).toBe("mask *** and ***");
  });
});

describe("redactLines", () => {
  it("returns the same lines without rules and masks every line otherwise", () => {
    const lines = ["login user@example.com", "ok"];

    expect(redactLines(lines, [])).toBe(lines);
    expect(redactLines(lines, EMAIL_RULES)).toEqual(["login ***", "ok"]);
  });
});

describe("redactRuntimeState", () => {
  it("masks the raw text and every row of an app state", () => {
    const state: RuntimeAppState = {
      appName: "demo-app",
      runningInstances: 1,
      rawText: LOGIN_LINE,
      rows: parseRecentLogs(LOGIN_LINE),
    };

    expect(redactRuntimeState(state, [])).toBe(state);
    const redacted = redactRuntimeState(state, EMAIL_RULES);
    expect(redacted.appName).toBe("demo-app");
    expect(redacted.rawText).toBe(MASKED_LOGIN_LINE);
    expect(redacted.rows.map((row) => row.message)).toEqual(["login ***"]);
  });
});

describe("redactStreamState", () => {
  it("masks the stream message and passes states without a message through", () => {
    const failed: RuntimeStreamState = {
      status: "error",
      message: "cf logs failed for user@example.com",
      updatedAt: "2026-04-12T02:14:40.000Z",
    };
    const streaming: RuntimeStreamState = { status: "streaming", updatedAt: "2026-04-12T02:14:40.000Z" };

    expect(redactStreamState(failed, EMAIL_RULES)).toEqual({ ...failed, message: "cf logs failed for ***" });
    expect(redactStreamState(streaming, EMAIL_RULES)).toBe(streaming);
    expect(redactStreamState(failed, [])).toBe(failed);
  });
});

describe("redactPersistInput", () => {
  it("masks the raw text and rows before a snapshot is persisted", () => {
    const input: PersistSnapshotInput = {
      key: {
        apiEndpoint: "https://api.cf.ap10.hana.ondemand.com",
        org: "sample-org",
        space: "sample",
        app: "demo-app",
      },
      rawText: LOGIN_LINE,
      rows: parseRecentLogs(LOGIN_LINE),
      fetchedAt: "2026-04-12T02:14:40.000Z",
      logLimit: 50,
    };

    expect(redactPersistInput(input, [])).toBe(input);
    const redacted = redactPersistInput(input, EMAIL_RULES);
    expect(redacted).toEqual({
      ...input,
      rawText: MASKED_LOGIN_LINE,
      rows: [expect.objectContaining({ message: "login ***", rawBody: "login ***" })],
    });
  });
});
