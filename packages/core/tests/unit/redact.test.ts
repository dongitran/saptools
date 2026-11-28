import { describe, expect, it } from "vitest";

import { redactCredentials } from "../../src/redact.js";

describe("redactCredentials", () => {
  it.each([
    ["Authorization: Basic dXNlcjpwYXNz", "Authorization: Basic [redacted]"],
    ["authorization: bearer eyJhbGciOiJIUzI1NiJ9.e30.sig-_x", "authorization: bearer [redacted]"],
    ["https://user:hunter2@registry.example.com/npm/", "https://[redacted]@registry.example.com/npm/"],
    ["registry=https://token@registry.example.com", "registry=https://[redacted]@registry.example.com"],
    ['{"password":"s3cret","user":"x"}', '{"password":"[redacted]","user":"x"}'],
    ['{"client_secret" : "a\\"b"}', '{"client_secret":"[redacted]"}'],
    ['{"Authorization":"Bearer abc.def"}', '{"Authorization":"[redacted]"}'],
    ["GET /cb?code=x&access_token=abc123&state=y", "GET /cb?code=x&access_token=[redacted]&state=y"],
    ["password=hunter2 rest", "password=[redacted] rest"],
    ["https://ci:Summer@2026@npm.example.com/", "https://[redacted]@npm.example.com/"],
    ["apikey=abc&clientSecret=def&_authToken=ghi&api_key=jkl", "apikey=[redacted]&clientSecret=[redacted]&_authToken=[redacted]&api_key=[redacted]"],
    ['{"apiKey":"abc"}', '{"apiKey":"[redacted]"}'],
  ])("redacts %j", (input, expected) => {
    expect(redactCredentials(input)).toBe(expected);
  });

  it("keeps an @ inside a URL path, which is not userinfo", () => {
    expect(redactCredentials("https://registry.example.com/@saptools%2Fcf-log-search")).toBe("https://registry.example.com/@saptools%2Fcf-log-search");
  });

  // cf stderr can be megabytes; every pattern must stay linear on input built to make it backtrack.
  it.each([
    ["a dotted run", "a.".repeat(100_000)],
    ["an unterminated secret key", `"${"token".repeat(40_000)}`],
    ["an unterminated secret value", `{"password":"${"x".repeat(200_000)}`],
  ])("redacts %s quickly", (_label, input) => {
    const started = performance.now();
    redactCredentials(input);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("leaves text without credentials alone", () => {
    const text = 'HTTP 400 {"error":{"type":"search_phase_execution_exception","reason":"all shards failed"}} at https://dash.example.com/app';
    expect(redactCredentials(text)).toBe(text);
  });
});
