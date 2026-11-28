// cspell:words retarget
import { afterEach, describe, expect, it, vi } from "vitest";

import * as cf from "../../src/cf.js";
import type { CurrentCfTarget } from "../../src/cf.js";
import { resolveAppBindings, selectBinding, toConnectionTarget } from "../../src/credentials.js";
import { CredentialsNotFoundError } from "../../src/errors.js";
import type { HanaBinding } from "../../src/types.js";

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

const HANA_VCAP_SERVICES = `VCAP_SERVICES:
{"hana":[{"name":"hana-primary","credentials":{"host":"hana.example.internal","port":"443","user":"DB_USER","password":"db-password","schema":"APP_SCHEMA","hdi_user":"HDI_USER","hdi_password":"HDI_PASSWORD","url":"","database_id":"DB-1","certificate":"test-certificate"}}]}`;

describe("resolveAppBindings: selector text and app names", () => {
  it("echoes an explicit selector with a lower-case region and trimmed parts", async () => {
    vi.spyOn(cf, "cfApi").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfAuth").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfTargetSpace").mockResolvedValue(undefined);
    vi.spyOn(cf, "cfEnv").mockResolvedValue(`${HANA_VCAP_SERVICES}\nVCAP_APPLICATION:{}`);
    vi.spyOn(cf, "withCfSession").mockImplementation(async (work) => await work({ cfHome: "/tmp/fake" }));
    vi.stubEnv("SAP_EMAIL", "u@example.com");
    vi.stubEnv("SAP_PASSWORD", "p");

    const resolved = await resolveAppBindings(" EU10 / example-org / space-demo / app-demo ", {});

    expect(resolved.selector).toBe("eu10/example-org/space-demo/app-demo");
    expect(resolved.appName).toBe("app-demo");
  });

  it.each(["-v", "eu10/example-org/space-demo/--help"])(
    "refuses the app name in %j, which the cf CLI would read as an option",
    async (selector) => {
      const readTarget = vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
      const envDirect = vi.spyOn(cf, "cfEnvDirect").mockResolvedValue("");
      const session = vi.spyOn(cf, "withCfSession");

      await expect(resolveAppBindings(selector, {})).rejects.toThrow(
        /App name "--?[a-z]+" starts with "-", which the cf CLI reads as an option/,
      );
      expect(readTarget).not.toHaveBeenCalled();
      expect(envDirect).not.toHaveBeenCalled();
      expect(session).not.toHaveBeenCalled();
    },
  );

  it("names the app Cloud Foundry found when a bare name differs only in case", async () => {
    vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
    vi.spyOn(cf, "cfEnvDirect").mockResolvedValue(`${HANA_VCAP_SERVICES}\nVCAP_APPLICATION:${vcapApplication()}`);

    await expect(resolveAppBindings("APP-DEMO", {})).rejects.toThrow(
      'Cloud Foundry names this app "app-demo", not "APP-DEMO"; app names are matched exactly, ' +
        'so pass "app-demo". No database connection was opened.',
    );
  });

  it("passes on what cf said when a bare app cannot be read", async () => {
    vi.spyOn(cf, "readCurrentCfTarget").mockResolvedValue(sampleTarget);
    vi.spyOn(cf, "cfEnvDirect").mockRejectedValue({ stderr: "FAILED\nApp 'ghost-app' not found.\n" });

    await expect(resolveAppBindings("ghost-app", {})).rejects.toThrow(
      /Verify with "cf target" and "cf env ghost-app"\. cf said: App 'ghost-app' not found\.$/,
    );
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

  it("lists each binding's index and schema when a named binding is missing", () => {
    expect(() =>
      selectBinding(
        [
          sampleBinding({ name: "primary" }),
          { credentials: sampleCredentials() },
          sampleBinding({ name: "audit" }),
        ],
        { bindingName: "missing" },
      ),
    ).toThrow(
      'No HANA binding named "missing"; available: 0 primary (schema APP_SCHEMA), ' +
        "1 unnamed (schema APP_SCHEMA), 2 audit (schema APP_SCHEMA)",
    );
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

function thrownBy(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

describe("selectBinding: what an unknown name or index error lists", () => {
  const bindings: readonly HanaBinding[] = [
    sampleBinding({ name: "hana-ai", credentials: sampleCredentials({ schema: "SCHEMA_AI" }) }),
    sampleBinding({
      name: "hana-background",
      credentials: sampleCredentials({ schema: "SCHEMA_BACKGROUND" }),
    }),
    { credentials: sampleCredentials({ schema: "" }) },
  ];
  const LISTED =
    "0 hana-ai (schema SCHEMA_AI), 1 hana-background (schema SCHEMA_BACKGROUND), " +
    "2 unnamed (no schema)";

  it("lists every binding by index, name and schema for an unknown name", () => {
    expect(thrownBy(() => selectBinding(bindings, { bindingName: "hana-config" }))).toMatchObject({
      code: "AMBIGUOUS_BINDING",
      message: `No HANA binding named "hana-config"; available: ${LISTED}`,
    });
  });

  it.each(["HANA-AI", " hana-ai", "hana-ai\t", " Hana-AI "])(
    "suggests the binding %j differs from only by case or surrounding spaces",
    (requested) => {
      expect(thrownBy(() => selectBinding(bindings, { bindingName: requested }))).toMatchObject({
        code: "AMBIGUOUS_BINDING",
        message: `No HANA binding named "${requested}"; available: ${LISTED}; did you mean "hana-ai"?`,
      });
    },
  );

  it("prefers the binding that differs only by surrounding spaces over one that differs by case", () => {
    const sameButCase = [
      sampleBinding({ name: "HANA" }),
      sampleBinding({ name: "hana" }),
    ];

    expect(() => selectBinding(sameButCase, { bindingName: " hana " })).toThrow(
      'did you mean "hana"?',
    );
  });

  it("lists every binding by index, name and schema for an out-of-range index", () => {
    expect(thrownBy(() => selectBinding(bindings, { bindingIndex: 7 }))).toMatchObject({
      code: "AMBIGUOUS_BINDING",
      message: `No HANA binding at index 7; valid indexes: 0-2; available: ${LISTED}`,
    });
  });
});

describe("selectBinding: a binding name and a binding index together", () => {
  const ai = sampleBinding({ name: "hana-ai", credentials: sampleCredentials({ schema: "SCHEMA_AI" }) });
  const background = sampleBinding({
    name: "hana-background",
    credentials: sampleCredentials({ schema: "SCHEMA_BACKGROUND" }),
  });

  it("accepts them when they select the same binding", () => {
    expect(selectBinding([ai, background], { bindingName: "hana-background", bindingIndex: 1 })).toBe(
      background,
    );
  });

  it("refuses them, naming both bindings, when they select different ones", () => {
    expect(
      thrownBy(() => selectBinding([ai, background], { bindingName: "hana-ai", bindingIndex: 1 })),
    ).toMatchObject({
      code: "AMBIGUOUS_BINDING",
      message:
        'HANA binding name "hana-ai" and index 1 select different bindings: ' +
        "0 hana-ai (schema SCHEMA_AI) and 1 hana-background (schema SCHEMA_BACKGROUND); " +
        "pass only one of --binding and --binding-index (bindingName and bindingIndex in the API)",
    });
  });

  it("reports an unknown name or an out-of-range index the way each alone would", () => {
    expect(() => selectBinding([ai, background], { bindingName: "missing", bindingIndex: 0 })).toThrow(
      'No HANA binding named "missing"; available: ',
    );
    expect(() => selectBinding([ai, background], { bindingName: "hana-ai", bindingIndex: 5 })).toThrow(
      "No HANA binding at index 5; valid indexes: 0-1; available: ",
    );
  });

  it("lets the index tell apart bindings that share a name", () => {
    const first = sampleBinding({ name: "shared", credentials: sampleCredentials({ schema: "SCHEMA_ONE" }) });
    const second = sampleBinding({ name: "shared", credentials: sampleCredentials({ schema: "SCHEMA_TWO" }) });

    expect(selectBinding([first, second], { bindingName: "shared", bindingIndex: 1 })).toBe(second);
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
