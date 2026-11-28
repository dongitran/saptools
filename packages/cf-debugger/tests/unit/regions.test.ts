import { describe, expect, it } from "vitest";

import {
  regionKeyForApiEndpoint,
  regionKeyFromSapApiEndpoint,
} from "../../src/cloud-foundry/commands.js";
import {
  canonicalApiEndpoint,
  listKnownRegionKeys,
  redactApiEndpoint,
  resolveApiEndpoint,
  validateApiEndpointOverride,
} from "../../src/regions.js";
import { CfDebuggerError } from "../../src/types.js";

const CURATED_REGIONS: Readonly<Record<string, string>> = {
  ae01: "https://api.cf.ae01.hana.ondemand.com",
  ap01: "https://api.cf.ap01.hana.ondemand.com",
  ap10: "https://api.cf.ap10.hana.ondemand.com",
  ap11: "https://api.cf.ap11.hana.ondemand.com",
  ap12: "https://api.cf.ap12.hana.ondemand.com",
  ap20: "https://api.cf.ap20.hana.ondemand.com",
  ap21: "https://api.cf.ap21.hana.ondemand.com",
  ap30: "https://api.cf.ap30.hana.ondemand.com",
  ap31: "https://api.cf.ap31.hana.ondemand.com",
  br10: "https://api.cf.br10.hana.ondemand.com",
  br20: "https://api.cf.br20.hana.ondemand.com",
  br30: "https://api.cf.br30.hana.ondemand.com",
  ca10: "https://api.cf.ca10.hana.ondemand.com",
  ca20: "https://api.cf.ca20.hana.ondemand.com",
  ch20: "https://api.cf.ch20.hana.ondemand.com",
  cn20: "https://api.cf.cn20.platform.sapcloud.cn",
  cn40: "https://api.cf.cn40.platform.sapcloud.cn",
  eu01: "https://api.cf.eu01.hana.ondemand.com",
  eu02: "https://api.cf.eu02.hana.ondemand.com",
  eu10: "https://api.cf.eu10.hana.ondemand.com",
  "eu10-002": "https://api.cf.eu10-002.hana.ondemand.com",
  "eu10-003": "https://api.cf.eu10-003.hana.ondemand.com",
  "eu10-004": "https://api.cf.eu10-004.hana.ondemand.com",
  "eu10-005": "https://api.cf.eu10-005.hana.ondemand.com",
  "eu10-006": "https://api.cf.eu10-006.hana.ondemand.com",
  eu11: "https://api.cf.eu11.hana.ondemand.com",
  eu12: "https://api.cf.eu12.hana.ondemand.com",
  eu13: "https://api.cf.eu13.hana.ondemand.com",
  eu20: "https://api.cf.eu20.hana.ondemand.com",
  "eu20-001": "https://api.cf.eu20-001.hana.ondemand.com",
  "eu20-002": "https://api.cf.eu20-002.hana.ondemand.com",
  eu21: "https://api.cf.eu21.hana.ondemand.com",
  eu22: "https://api.cf.eu22.hana.ondemand.com",
  eu30: "https://api.cf.eu30.hana.ondemand.com",
  eu31: "https://api.cf.eu31.hana.ondemand.com",
  il30: "https://api.cf.il30.hana.ondemand.com",
  in30: "https://api.cf.in30.hana.ondemand.com",
  jp01: "https://api.cf.jp01.hana.ondemand.com",
  jp10: "https://api.cf.jp10.hana.ondemand.com",
  jp20: "https://api.cf.jp20.hana.ondemand.com",
  jp30: "https://api.cf.jp30.hana.ondemand.com",
  jp31: "https://api.cf.jp31.hana.ondemand.com",
  kr30: "https://api.cf.kr30.hana.ondemand.com",
  sa30: "https://api.cf.sa30.hana.ondemand.com",
  sa31: "https://api.cf.sa31.hana.ondemand.com",
  uk20: "https://api.cf.uk20.hana.ondemand.com",
  us01: "https://api.cf.us01.hana.ondemand.com",
  us02: "https://api.cf.us02.hana.ondemand.com",
  us10: "https://api.cf.us10.hana.ondemand.com",
  "us10-001": "https://api.cf.us10-001.hana.ondemand.com",
  "us10-002": "https://api.cf.us10-002.hana.ondemand.com",
  "us10-003": "https://api.cf.us10-003.hana.ondemand.com",
  us11: "https://api.cf.us11.hana.ondemand.com",
  us20: "https://api.cf.us20.hana.ondemand.com",
  us21: "https://api.cf.us21.hana.ondemand.com",
  "us21-001": "https://api.cf.us21-001.hana.ondemand.com",
  us22: "https://api.cf.us22.hana.ondemand.com",
  us30: "https://api.cf.us30.hana.ondemand.com",
  us31: "https://api.cf.us31.hana.ondemand.com",
  us32: "https://api.cf.us32.hana.ondemand.com",
};

describe("resolveApiEndpoint", () => {
  it.each(Object.entries(CURATED_REGIONS))(
    "keeps the curated mapping for %s",
    (region, endpoint) => {
      expect(resolveApiEndpoint(region)).toBe(endpoint);
    },
  );

  it.each([
    "ap31",
    "eu10-006",
    "eu12",
    "eu21",
    "eu31",
    "us10-003",
    "us21-001",
    "us22",
    "us32",
  ])("includes newly curated region %s", (region) => {
    const endpoint = CURATED_REGIONS[region];
    expect(endpoint).toBeDefined();
    expect(resolveApiEndpoint(region)).toBe(endpoint);
  });

  it("maps curated China regions to the SAP China domain", () => {
    expect(resolveApiEndpoint("cn20")).toBe("https://api.cf.cn20.platform.sapcloud.cn");
    expect(resolveApiEndpoint("cn40")).toBe("https://api.cf.cn40.platform.sapcloud.cn");
  });

  it("synthesizes uncurated region endpoints and warns", () => {
    const warnings: string[] = [];

    expect(resolveApiEndpoint("ap13", undefined, (warning) => warnings.push(warning))).toBe(
      "https://api.cf.ap13.hana.ondemand.com",
    );
    expect(warnings).toEqual([
      expect.stringContaining(
        "ap13 is not in the curated region list; using synthesized API endpoint https://api.cf.ap13.hana.ondemand.com",
      ),
    ]);
  });

  it("derives the China domain for an uncurated cn-family key", () => {
    expect(resolveApiEndpoint("cn99")).toBe(
      "https://api.cf.cn99.platform.sapcloud.cn",
    );
  });

  it("honours a validated HTTPS override before region validation or warning", () => {
    const warnings: string[] = [];

    expect(resolveApiEndpoint("nonsense", "https://custom.example.com", (warning) => {
      warnings.push(warning);
    })).toBe(
      "https://custom.example.com",
    );
    expect(warnings).toEqual([]);
  });

  it.each([
    ["plaintext HTTP", "http://plaintext.example"],
    ["FTP", "ftp://x"],
    ["leading CLI flag", "--skip-ssl-validation"],
    ["whitespace only", "   "],
    ["surrounding whitespace", " https://api.cf.internal.example"],
    ["userinfo", "https://u:p@h.example"],
    ["query", "https://h.example/?x=1"],
    ["fragment", "https://h.example/#x"],
    ["path", "https://h.example/x"],
    ["control character", "https://h.example/\n"],
    ["non-URL", "not-a-url"],
  ])("rejects an unsafe %s endpoint override", (_name, endpoint) => {
    expect(() => resolveApiEndpoint("eu10", endpoint)).toThrow(
      expect.objectContaining({ code: "UNSAFE_INPUT" }),
    );
  });

  it.each([
    ["userinfo", "https://user:s3cret-value@api.example.com"],
    ["userinfo with surrounding whitespace", " https://user:s3cret-value@api.example.com"],
    ["userinfo in a non-HTTPS URL", "http://user:s3cret-value@api.example.com"],
    ["a token in the query string", "https://api.example.com/?token=s3cret-value"],
    ["a token in the fragment", "https://api.example.com/#s3cret-value"],
    ["a password containing ?", "https://user:s3cret-value?tail@api.example.com"],
    ["a password containing #", "https://user:s3cret#value@api.example.com"],
    ["a token in the path", "https://api.example.com/token/s3cret-value"],
    ["scheme-less userinfo", "user:s3cret-value@api.example.com"],
    ["a query behind an invalid port", "https://api.cf.eu10.hana.ondemand.com:99999?token=s3cret-value"],
    ["a path behind an invalid port", "https://api.example.com:99999/token/s3cret-value"],
    ["an @ in the query behind an invalid port", "https://api.example.com:99999/?user=me@corp.example&token=s3cret-value"],
    ["an @ in the fragment behind an invalid port", "https://api.example.com:99999#frag@s3cret-value"],
    ["a password whose digits parse as a port", "https://alice:1234?s3cret-value@api.example.com"],
    ["a bare token", "s3cret-value"],
    ["a scheme-less password", "alice:s3cret-value"],
  ])("never echoes embedded credentials when rejecting %s", (_name, endpoint) => {
    let message = "";
    try {
      resolveApiEndpoint("eu10", endpoint);
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("Invalid --api-endpoint");
    expect(message).not.toContain("s3cret-value");
    expect(message).not.toContain("user:");
  });

  it.each([
    ["http://plaintext.example", "the scheme must be https, not http ("],
    // Only a well-known scheme is named; any other word before ":" may be a secret.
    ["s3cret-value://api.example.com", "the scheme must be https ("],
    ["user:s3cret-value@api.example.com", "the scheme must be https ("],
  ])("names the scheme of %j only when it is a well-known one", (endpoint, reason) => {
    let message = "";
    try {
      validateApiEndpointOverride(endpoint);
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(reason);
    expect(message).not.toContain("s3cret-value");
  });

  it.each([
    ["https://api.cf.eu10.hana.ondemand.com", "https://api.cf.eu10.hana.ondemand.com"],
    ["http://plaintext.example", "http://plaintext.example"],
    ["https://h.example/x?y=1#z", "https://h.example/<redacted>?<redacted>#<redacted>"],
    ["https://u:p@h.example", "https://<redacted>"],
    ["https://alice:1234?p@h.example", "https://<redacted>"],
    ["https://h.example:99999?token=t", "<redacted>"],
    ["user:pw@host.example", "<redacted>"],
    ["not-a-url", "<redacted>"],
    ["secret://h.example", "<redacted>://h.example"],
    // An empty query or fragment carries nothing, so its bare mark shows why the value is rejected.
    ["https://h.example/?", "https://h.example?"],
    ["https://h.example#", "https://h.example#"],
    ["https://h.example/?#", "https://h.example?#"],
    ["https://h.example/x#a?b", "https://h.example/<redacted>#<redacted>"],
    // The first "?" decides, so a "?" inside the fragment does not hide an empty query before it.
    ["https://h.example?#?", "https://h.example?#<redacted>"],
    ["", ""],
  ])("describes %j for errors as %j", (endpoint, described) => {
    expect(redactApiEndpoint(endpoint)).toBe(described);
  });

  it.each([
    ["https://api.cf.eu10.hana.ondemand.com", "https://api.cf.eu10.hana.ondemand.com"],
    ["HTTPS://API.cf.EU10.hana.ondemand.com/", "https://api.cf.eu10.hana.ondemand.com"],
    ["https://api.cf.eu10.hana.ondemand.com:443", "https://api.cf.eu10.hana.ondemand.com"],
    ["https:/api.cf.eu10.hana.ondemand.com", "https://api.cf.eu10.hana.ondemand.com"],
    ["https://api.cf.eu10.hana.ondemand.%63om", "https://api.cf.eu10.hana.ondemand.com"],
    ["https://api.example.com:8443//", "https://api.example.com:8443"],
    // A fully qualified name with its root dot names the same host.
    ["https://api.cf.eu10.hana.ondemand.com.", "https://api.cf.eu10.hana.ondemand.com"],
    ["https://api.example.com.:8443/", "https://api.example.com:8443"],
    // A path is kept: one host may serve several landscapes behind distinct paths.
    ["https://proxy.example.com/landscape-a/", "https://proxy.example.com/landscape-a"],
    [" not a url/ ", "not a url"],
  ])("compares the API endpoint %j as %j", (endpoint, canonical) => {
    expect(canonicalApiEndpoint(endpoint)).toBe(canonical);
  });

  it("strips trailing slashes in linear time, whatever a library caller passes", () => {
    // A backtracking /\/+$/ takes seconds on this input (polynomial ReDoS).
    const slashes = "/".repeat(200_000);
    const started = performance.now();
    expect(canonicalApiEndpoint(`${slashes}x`)).toBe(`${slashes}x`);
    expect(canonicalApiEndpoint(`https://api.example.com${slashes}x`))
      .toBe(`https://api.example.com${slashes}x`);
    expect(canonicalApiEndpoint(`https://api.example.com/x${slashes}`)).toBe("https://api.example.com/x");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it.each([
    "https://api.cf.private.example.com/?",
    "https://api.cf.private.example.com?",
    "https://api.cf.private.example.com#",
    "https://api.cf.private.example.com/?#",
  ])("rejects the empty query or fragment in %j", (endpoint) => {
    // The URL parser reports an empty query or fragment as "", so the raw text decides.
    expect(() => validateApiEndpointOverride(endpoint)).toThrow(
      expect.objectContaining({
        code: "UNSAFE_INPUT",
        message: expect.stringContaining("it must not carry a query string or fragment"),
      }),
    );
  });

  it("returns an accepted override in the canonical form the cf CLI receives", () => {
    // The checks above read the value as a WHATWG URL; cf must not get a spelling it reads otherwise.
    expect(validateApiEndpointOverride("HTTPS://API.cf.private.example.com:443/")).toBe(
      "https://api.cf.private.example.com",
    );
    expect(validateApiEndpointOverride("https:/api.cf.private.example.com")).toBe(
      "https://api.cf.private.example.com",
    );
  });

  it.each([
    "https://api.cf.eu10.hana.ondemand.com:443",
    "HTTPS://API.CF.EU10.HANA.ONDEMAND.COM/",
    "https://api.cf.eu10.hana.ondemand.%63om",
    "https://api.cf.eu10.hana.ondemand.com.",
  ])("recognizes the region of the current target's endpoint %j", (endpoint) => {
    expect(regionKeyForApiEndpoint(endpoint)).toBe("eu10");
  });

  it("accepts a private HTTPS API endpoint without host allowlisting", () => {
    expect(resolveApiEndpoint("nonsense", "https://api.cf.internal.example")).toBe(
      "https://api.cf.internal.example",
    );
  });

  it("rejects non-string programmatic endpoint input with a coded error", () => {
    expect(() => validateApiEndpointOverride(42)).toThrow(
      expect.objectContaining({ code: "UNSAFE_INPUT" }),
    );
  });

  it.each([
    "nonsense",
    "EU10",
    "eu1",
    "eu10-01",
    "eu10-0000",
    "toString",
    "constructor",
    "__proto__",
  ])(
    "throws UNKNOWN_REGION for malformed key %s",
    (region) => {
      expect.assertions(3);
      try {
        resolveApiEndpoint(region);
      } catch (error) {
        if (!(error instanceof CfDebuggerError)) {
          throw error;
        }
        expect(error).toBeInstanceOf(CfDebuggerError);
        expect(error).toMatchObject({ code: "UNKNOWN_REGION" });
        expect(error.message).toMatch(/--api-endpoint/);
      }
    },
  );

  it("does not warn for curated regions", () => {
    const warnings: string[] = [];

    expect(resolveApiEndpoint("eu10", undefined, (warning) => warnings.push(warning))).toBe(
      "https://api.cf.eu10.hana.ondemand.com",
    );
    expect(warnings).toEqual([]);
  });

  it("ignores inherited endpoints for valid-shaped uncurated keys", () => {
    const key = "zz99";
    const inherited = Object.getOwnPropertyDescriptor(Object.prototype, key);
    const warnings: string[] = [];
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      value: "https://attacker.invalid",
    });
    try {
      expect(resolveApiEndpoint(key, undefined, (warning) => warnings.push(warning))).toBe(
        "https://api.cf.zz99.hana.ondemand.com",
      );
      expect(warnings).toHaveLength(1);
    } finally {
      if (inherited === undefined) {
        Reflect.deleteProperty(Object.prototype, key);
      } else {
        Object.defineProperty(Object.prototype, key, inherited);
      }
    }
  });

  it("lists exactly the curated regions", () => {
    const keys = listKnownRegionKeys();
    expect(keys).toHaveLength(Object.keys(CURATED_REGIONS).length);
    expect(new Set(keys)).toEqual(new Set(Object.keys(CURATED_REGIONS)));
    expect(keys).not.toContain("ap13");
  });

  it("round-trips every curated region through the reverse endpoint mapper", () => {
    for (const region of listKnownRegionKeys()) {
      expect(regionKeyFromSapApiEndpoint(resolveApiEndpoint(region))).toBe(region);
    }
  });

  it.each(["ap13", "eu99", "cn99"])(
    "round-trips synthesized region %s through the reverse endpoint mapper",
    (region) => {
      expect(regionKeyFromSapApiEndpoint(resolveApiEndpoint(region))).toBe(region);
    },
  );

  it.each([
    "https://api.cf.cn20.hana.ondemand.com",
    "https://api.cf.eu10.platform.sapcloud.cn",
  ])("rejects a SAP region paired with the wrong domain: %s", (endpoint) => {
    expect(regionKeyFromSapApiEndpoint(endpoint)).toBeUndefined();
  });
});
