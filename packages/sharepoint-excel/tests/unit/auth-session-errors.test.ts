import { afterEach, describe, expect, it, vi } from "vitest";

import { acquireAppToken } from "../../src/auth/token.js";
import type { FetchLike } from "../../src/graph/client.js";
import { openSession } from "../../src/session.js";
import type { SharePointCredentials, SharePointTarget } from "../../src/types.js";

const credentials: SharePointCredentials = { tenantId: "tenant", clientId: "client", clientSecret: "secret" };

const target: SharePointTarget = {
  credentials,
  site: { hostname: "demo.sharepoint.example", sitePath: "sites/demo" },
};

function jsonResponse(status: number, body: unknown, statusText = ""): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: Parameters<FetchLike>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.toString() : input.url;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("acquireAppToken validation and error reporting", () => {
  it("requires a client id and a client secret before calling Azure AD", async (): Promise<void> => {
    const fetchFn = vi.fn<FetchLike>();

    await expect(acquireAppToken({ ...credentials, clientId: "" }, { fetchFn })).rejects.toThrow(
      "clientId is required",
    );
    await expect(acquireAppToken({ ...credentials, clientSecret: "" }, { fetchFn })).rejects.toThrow(
      "clientSecret is required",
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("falls back to unknown_error and the HTTP status text when the error body has no details", async (): Promise<void> => {
    const fetchFn: FetchLike = async () => jsonResponse(502, { message: "upstream unavailable" }, "Bad Gateway");

    await expect(acquireAppToken(credentials, { authBase: "http://auth", fetchFn })).rejects.toThrow(
      "Azure AD token request failed (HTTP 502 unknown_error): Bad Gateway",
    );
  });

  it("rejects a token response whose expires_in is not a number", async (): Promise<void> => {
    const fetchFn: FetchLike = async () =>
      jsonResponse(200, { access_token: "token", token_type: "Bearer", expires_in: "3600" });

    await expect(acquireAppToken(credentials, { authBase: "http://auth", fetchFn })).rejects.toThrow(
      "Token response missing numeric field: expires_in",
    );
  });

  it("uses the global fetch when no fetchFn is injected", async (): Promise<void> => {
    const globalFetch = vi.fn<FetchLike>(async () =>
      jsonResponse(200, { access_token: "token", token_type: "Bearer", expires_in: 60 }),
    );
    vi.stubGlobal("fetch", globalFetch);

    const token = await acquireAppToken(credentials, { authBase: "http://auth/" });

    expect(token.accessToken).toBe("token");
    expect(globalFetch).toHaveBeenCalledWith(
      "http://auth/tenant/oauth2/v2.0/token",
      expect.objectContaining({ method: "POST" }),
    );
  });
});

describe("openSession defaults", () => {
  it("falls back to the global fetch and forwards retry options to the Graph client", async (): Promise<void> => {
    const sleeps: number[] = [];
    let siteAttempts = 0;
    const globalFetch = vi.fn<FetchLike>(async (input) => {
      const url = requestUrl(input);
      if (url === "http://auth/tenant/oauth2/v2.0/token") {
        return jsonResponse(200, { access_token: "token", token_type: "Bearer", expires_in: 3600 });
      }
      if (url === "http://graph/v1.0/sites/demo.sharepoint.example:/sites/demo") {
        siteAttempts += 1;
        return siteAttempts === 1
          ? new Response(null, { status: 429, headers: { "retry-after": "3" } })
          : jsonResponse(200, { id: "site-1", name: "demo", displayName: "Demo Site" });
      }
      if (url === "http://graph/v1.0/sites/site-1/drives") {
        return jsonResponse(200, { value: [{ id: "drive-1", name: "Documents" }] });
      }
      return jsonResponse(404, { error: { code: "itemNotFound", message: url } });
    });
    vi.stubGlobal("fetch", globalFetch);

    const session = await openSession(target, {
      authBase: "http://auth",
      graphBase: "http://graph/v1.0",
      retry: {
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      },
    });

    expect(session.token.accessToken).toBe("token");
    expect(session.site.displayName).toBe("Demo Site");
    expect(session.drives.map((drive) => drive.id)).toEqual(["drive-1"]);
    expect(sleeps).toEqual([3000]);
    expect(globalFetch).toHaveBeenCalledTimes(4);
  });
});
