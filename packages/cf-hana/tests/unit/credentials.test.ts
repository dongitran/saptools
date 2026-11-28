import { afterEach, describe, expect, it, vi } from "vitest";

import * as cf from "../../src/cf.js";
import type { CurrentCfTarget } from "../../src/cf.js";
import { resolveAppBindings, selectBinding, toConnectionTarget } from "../../src/credentials.js";
import { CredentialsNotFoundError } from "../../src/errors.js";

import { sampleBinding, sampleCredentials } from "./fixtures/samples.js";

const sampleTarget: CurrentCfTarget = {
  apiEndpoint: "https://api.cf.eu10.hana.ondemand.com",
  orgName: "example-org",
  spaceName: "space-demo",
  regionKey: "eu10",
};

function vcapApplication(overrides: Readonly<Record<string, string>> = {}): string {
  return JSON.stringify({
    application_name: "app-demo",
    cf_api: sampleTarget.apiEndpoint,
    organization_name: sampleTarget.orgName,
    space_name: sampleTarget.spaceName,
    ...overrides,
  });
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("resolveAppBindings", () => {
  it("resolves bare using current target + direct (no SAP needed)", async () => {
    vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
    vi.spyOn(cf, "cfEnvDirect").mockResolvedValue(`VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}
VCAP_APPLICATION:${vcapApplication()}`);

    const resolved = await resolveAppBindings("app-demo", {});
    expect(resolved.source).toBe("live");
    expect(resolved.selectorSource).toBe("ambient");
    expect(resolved.regionConfirmed).toBe(true);
    expect(resolved.selectorCanBePinned).toBe(true);
    expect(resolved.bindings).toHaveLength(1);
    expect(resolved.apiEndpoint).toBe(sampleTarget.apiEndpoint);
    expect(resolved.orgName).toBe(sampleTarget.orgName);
    expect(resolved.spaceName).toBe(sampleTarget.spaceName);
  });

  it("refuses a bare selector when the ambient CF target changes during discovery", async () => {
    vi.spyOn(cf, "readCurrentCfTarget")
      .mockResolvedValueOnce(sampleTarget)
      .mockResolvedValueOnce({
        ...sampleTarget,
        orgName: "different-org",
      });
    vi.spyOn(cf, "cfEnvDirect").mockResolvedValue(`VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}
VCAP_APPLICATION:${vcapApplication()}`);

    await expect(resolveAppBindings("app-demo", {})).rejects.toThrow(
      /CF target changed during binding discovery/,
    );
  });

  it("refuses an A-to-B-to-A ambient retarget using the cf env application identity", async () => {
    const readTarget = vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
    vi.spyOn(cf, "cfEnvDirect").mockResolvedValue(`VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}
VCAP_APPLICATION:${vcapApplication({ organization_name: "different-org" })}`);

    await expect(resolveAppBindings("app-demo", {})).rejects.toThrow(
      /CF env application identity did not match the resolved ambient target/,
    );
    expect(readTarget).toHaveBeenCalledTimes(2);
  });

  it("refuses direct credentials when cf env omits application identity fields", async () => {
    vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
    vi.spyOn(cf, "cfEnvDirect").mockResolvedValue(`VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}
VCAP_APPLICATION:{}`);

    await expect(resolveAppBindings("app-demo", {})).rejects.toThrow(
      /Could not verify cf env application identity/,
    );
  });

  it("falls back to SAP auth only on classified auth error for bare", async () => {
    vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
    vi.spyOn(cf, "cfEnvDirect").mockRejectedValue({ stderr: "not logged in" });
    vi.spyOn(cf, "withCfSession").mockImplementation(async (_work: unknown) => [sampleBinding()]);
    vi.stubEnv("SAP_EMAIL", "u@example.com");
    vi.stubEnv("SAP_PASSWORD", "p");

    const resolved = await resolveAppBindings("app-demo", {});
    expect(resolved.source).toBe("live");
  });

  it("throws specific error for non-auth problem in bare (no SAP forced)", async () => {
    vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
    vi.spyOn(cf, "cfEnvDirect").mockRejectedValue({ stderr: "app not found" });

    await expect(resolveAppBindings("ghost-app", {})).rejects.toThrow(/current target/);
  });

  it("uses the raw current endpoint for bare auth fallback", async () => {
    const current: CurrentCfTarget = {
      apiEndpoint: "https://api.cf.eu10-005.hana.ondemand.com",
      orgName: "example-org",
      spaceName: "space-demo",
      regionKey: "eu10-005",
    };
    vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(current);
    vi.spyOn(cf, "cfEnvDirect").mockRejectedValue({ stderr: "not logged in" });
    const cfApi = vi.spyOn(cf, "cfApi").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfAuth").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfTargetSpace").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfEnv").mockResolvedValue(`VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}
VCAP_APPLICATION:{}`);
    vi.spyOn(cf, "withCfSession").mockImplementation(async (work) => await work({ cfHome: "/tmp/fake" }));
    vi.stubEnv("SAP_EMAIL", "u@example.com");
    vi.stubEnv("SAP_PASSWORD", "p");

    await resolveAppBindings("app-demo", {});

    expect(cfApi).toHaveBeenCalledWith("https://api.cf.eu10-005.hana.ondemand.com", { cfHome: "/tmp/fake" });
  });

  it("resolves explicit indexed and China selectors", async () => {
    const cfApi = vi.spyOn(cf, "cfApi").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfAuth").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfTargetSpace").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfEnv").mockResolvedValue(`VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}
VCAP_APPLICATION:{}`);
    vi.spyOn(cf, "withCfSession").mockImplementation(async (work) => await work({ cfHome: "/tmp/fake" }));
    vi.stubEnv("SAP_EMAIL", "u@example.com");
    vi.stubEnv("SAP_PASSWORD", "p");

    const china = await resolveAppBindings("cn40/example-org/space-demo/app-demo", {});
    const indexed = await resolveAppBindings("eu20-001/example-org/space-demo/app-demo", {});

    expect(cfApi).toHaveBeenCalledWith("https://api.cf.cn40.platform.sapcloud.cn", { cfHome: "/tmp/fake" });
    expect(cfApi).toHaveBeenCalledWith("https://api.cf.eu20-001.hana.ondemand.com", { cfHome: "/tmp/fake" });
    expect(china).toMatchObject({
      selectorSource: "explicit",
      regionConfirmed: true,
      selectorCanBePinned: true,
      apiEndpoint: "https://api.cf.cn40.platform.sapcloud.cn",
      orgName: "example-org",
      spaceName: "space-demo",
    });
    expect(indexed.selectorSource).toBe("explicit");
    expect(indexed.apiEndpoint).toBe("https://api.cf.eu20-001.hana.ondemand.com");
  });

  it("rejects invalid explicit selector shapes and unknown regions before auth", async () => {
    const cfAuth = vi.spyOn(cf, "cfAuth").mockResolvedValue(undefined);
    await expect(resolveAppBindings("eu10/example-org//app-demo", {})).rejects.toThrow(/Invalid selector/);
    await expect(resolveAppBindings("not-a-region/example-org/space-demo/app-demo", {})).rejects.toThrow(/Unknown SAP CF region/);
    await expect(resolveAppBindings("zz99-123/example-org/space-demo/app-demo", {})).rejects.toThrow(/Unknown SAP CF region/);
    expect(cfAuth).not.toHaveBeenCalled();
  });
});

describe("selectBinding", () => {
  it("returns the only binding when there is exactly one", () => {
    const binding = sampleBinding();
    expect(selectBinding([binding], {})).toBe(binding);
  });

  it("throws when multiple bindings are ambiguous", () => {
    expect(() =>
      selectBinding([sampleBinding({ name: "a" }), sampleBinding({ name: "b" })], {}),
    ).toThrow(/multiple HANA bindings/);
  });

  it("selects a binding by name", () => {
    const target = sampleBinding({ name: "wanted" });
    expect(
      selectBinding([sampleBinding({ name: "other" }), target], { bindingName: "wanted" }),
    ).toBe(target);
  });

  it("throws when a named binding is missing", () => {
    expect(() => selectBinding([sampleBinding()], { bindingName: "missing" })).toThrow(
      /No HANA binding named/,
    );
  });

  it("selects a binding by index", () => {
    const target = sampleBinding({ name: "second" });
    expect(
      selectBinding([sampleBinding({ name: "first" }), target], { bindingIndex: 1 }),
    ).toBe(target);
  });

  it("throws when a binding index is out of range", () => {
    expect(() => selectBinding([sampleBinding()], { bindingIndex: 9 })).toThrow(
      /No HANA binding at index/,
    );
  });

  it("throws when there are no bindings", () => {
    expect(() => selectBinding([], {})).toThrow(CredentialsNotFoundError);
  });

  it("names both the CLI flags and the API options when bindings are ambiguous", () => {
    expect(() =>
      selectBinding([sampleBinding({ name: "a" }), sampleBinding({ name: "b" })], {}),
    ).toThrow(
      "App has multiple HANA bindings (a, b); choose one with --binding <name> or " +
        "--binding-index <n> (bindingName or bindingIndex in the API)",
    );
  });

  it("lists each ambiguous binding's index and schema so the right one can be picked", () => {
    expect(() =>
      selectBinding(
        [
          sampleBinding({ name: "ai", credentials: sampleCredentials({ schema: "SCHEMA_AI" }) }),
          { credentials: sampleCredentials({ schema: "SCHEMA_UNNAMED" }) },
          sampleBinding({ name: "audit", credentials: sampleCredentials({ schema: "SCHEMA_AUDIT" }) }),
        ],
        {},
      ),
    ).toThrow(
      "(bindingName or bindingIndex in the API); by index: 0 ai (schema SCHEMA_AI), " +
        "1 unnamed (schema SCHEMA_UNNAMED), 2 audit (schema SCHEMA_AUDIT)",
    );
  });

  it("lists the available names when a named binding is missing", () => {
    expect(() =>
      selectBinding(
        [
          sampleBinding({ name: "primary" }),
          { credentials: sampleCredentials() },
          sampleBinding({ name: "audit" }),
        ],
        { bindingName: "missing" },
      ),
    ).toThrow('No HANA binding named "missing"; available: primary, #1, audit');
  });

  it("states the valid index range when a binding index is out of range", () => {
    expect(() =>
      selectBinding([sampleBinding({ name: "a" }), sampleBinding({ name: "b" })], { bindingIndex: 9 }),
    ).toThrow("No HANA binding at index 9; valid indexes: 0-1");
    expect(() => selectBinding([sampleBinding()], { bindingIndex: 3 })).toThrow(
      "No HANA binding at index 3; valid indexes: 0",
    );
  });
});

describe("toConnectionTarget", () => {
  it("maps the runtime user by default", () => {
    expect(toConnectionTarget(sampleBinding(), "runtime")).toMatchObject({
      user: "DB_USER",
      password: "db-password",
      port: 443,
      schema: "APP_SCHEMA",
    });
  });

  it("maps the HDI user for the hdi role", () => {
    expect(toConnectionTarget(sampleBinding(), "hdi")).toMatchObject({
      user: "HDI_USER",
      password: "HDI_PASSWORD",
    });
  });

  it("rejects an invalid port", () => {
    const binding = sampleBinding({ credentials: sampleCredentials({ port: "not-a-port" }) });
    expect(() => toConnectionTarget(binding, "runtime")).toThrow(/Invalid HANA port/);
  });

  it("asks for the runtime role when the binding has no HDI design-time user", () => {
    const binding = sampleBinding({
      name: "plain-schema",
      credentials: sampleCredentials({ hdiUser: "", hdiPassword: "" }),
    });

    expect(toConnectionTarget(binding, "runtime")).toMatchObject({ user: "DB_USER" });
    expect(() => toConnectionTarget(binding, "hdi")).toThrow(
      'HANA binding "plain-schema" has no HDI design-time user (hdi_user); leave out --role hdi',
    );
  });

  it("names the missing field when the selected binding cannot connect", () => {
    const binding = sampleBinding({ name: "broken", credentials: sampleCredentials({ host: "" }) });

    expect(() => toConnectionTarget(binding, "runtime")).toThrow(
      'HANA binding "broken" has no host in its credentials',
    );
  });
});

describe("extractHanaBindingsFromCfEnv", () => {
  it("keeps every binding when one lacks fields another binding does not need", () => {
    const stdout = `VCAP_SERVICES:
{"hana":[
 {"name":"plain","credentials":{"host":"h","port":"443","user":"u","password":"p","schema":"PLAIN"}},
 {"name":"hdi","credentials":{"host":"h","port":"443","user":"u","password":"p","schema":"S","hdi_user":"hu","hdi_password":"hp","url":"j","database_id":"d","certificate":"c"}}
]}
VCAP_APPLICATION:{}`;

    const bindings = cf.extractHanaBindingsFromCfEnv(stdout);

    expect(bindings.map((binding) => binding.name)).toEqual(["plain", "hdi"]);
    expect(bindings[0]?.credentials).toMatchObject({ schema: "PLAIN", hdiUser: "", certificate: "" });
  });

  it("still refuses credentials that are not an object", () => {
    const stdout = `VCAP_SERVICES:
{"hana":[{"name":"odd","credentials":"not-an-object"}]}
VCAP_APPLICATION:{}`;

    expect(() => cf.extractHanaBindingsFromCfEnv(stdout)).toThrow("HANA credentials must be an object");
  });
});

it("exercises cf helpers for coverage (classify, extract, api, format)", () => {
  expect(cf.classifyCfError("not logged in")).toEqual({ isAuthError: true, reason: "auth/session issue" });
  const stdout = `VCAP_SERVICES:
{"hana":[{"name":"h","credentials":{"host":"h","port":"443","user":"u","password":"p","schema":"s","hdi_user":"hu","hdi_password":"hp","url":"j","database_id":"d","certificate":"c"}}]}
VCAP_APPLICATION:{}`;
  const bs = cf.extractHanaBindingsFromCfEnv(stdout);
  expect(bs).toHaveLength(1);
  expect(cf.getApiEndpointForRegion("eu10")).toBeDefined();
  const t: CurrentCfTarget = { apiEndpoint: "https://api...", orgName: "o", spaceName: "s", regionKey: "eu10" };
  expect(cf.formatCurrentCfAppSelector(t, "app")).toBe("eu10/o/s/app");
});
