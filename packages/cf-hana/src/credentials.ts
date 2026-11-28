import {
  cfApi,
  cfAuth,
  cfEnv,
  cfEnvDirect,
  cfTargetSpace,
  classifyCfError,
  extractCfEnvApplicationIdentity,
  extractHanaBindingsFromCfEnv,
  formatCurrentCfAppSelector,
  getApiEndpointForRegion,
  normalizeSapCfApiEndpoint,
  readCurrentCfTarget,
  withCfSession,
} from "./cf.js";
import type { CfEnvApplicationIdentity } from "./cf.js";
import { readSapCredentials } from "./config.js";
import type { SapCredentials } from "./config.js";
import { CfHanaError, CredentialsNotFoundError } from "./errors.js";
import type { CredentialSource, DbUserRole, HanaBinding, SelectorSource } from "./types.js";

export interface ResolveBindingsOptions {
  /** Deprecated compatibility flag. Binding discovery is always live. */
  readonly refresh?: boolean;
  readonly email?: string;
  readonly password?: string;
}

function errorMessageFromUnknown(error: unknown): string {
  return error instanceof Error ? error.message : "Invalid or untrusted CF API endpoint.";
}

export interface ResolvedBindings {
  readonly selector: string;
  readonly appName: string;
  readonly bindings: readonly HanaBinding[];
  readonly source: CredentialSource;
  readonly selectorSource: SelectorSource;
  readonly regionConfirmed: boolean;
  readonly selectorCanBePinned: boolean;
  readonly apiEndpoint: string;
  readonly orgName: string;
  readonly spaceName: string;
}

interface ResolvedAppTarget {
  readonly selector: string;
  readonly apiEndpoint: string;
  readonly orgName: string;
  readonly spaceName: string;
  readonly appName: string;
  readonly selectorSource: SelectorSource;
  readonly regionConfirmed: boolean;
  readonly selectorCanBePinned: boolean;
}

export interface BindingSelector {
  readonly bindingName?: string;
  readonly bindingIndex?: number;
}

export interface SelectedConnectionTarget {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly schema: string;
  readonly certificate: string;
  readonly databaseId: string;
}

/** The cf CLI reads an argument that starts with `-` as an option, so such an app name never reaches `cf env`. */
function assertAppNameIsNotAnOption(appName: string): void {
  if (appName.startsWith("-")) {
    throw new CfHanaError(
      "CONFIG",
      `App name "${appName}" starts with "-", which the cf CLI reads as an option`,
    );
  }
}

function parseExplicitTarget(selector: string): ResolvedAppTarget {
  const [rawRegionKey, orgName, spaceName, appName, extra] = selector
    .split("/")
    .map((part) => part.trim());
  if (extra !== undefined || !rawRegionKey || !orgName || !spaceName || !appName) {
    throw new CfHanaError(
      "CONFIG",
      `Invalid selector "${selector}". Use region/org/space/app or a bare app name.`,
    );
  }
  assertAppNameIsNotAnOption(appName);
  // Region keys are lower case; the canonical form keeps one cache, history
  // and backup name per target however the selector was typed.
  const regionKey = rawRegionKey.toLowerCase();
  const apiEndpoint = getApiEndpointForRegion(regionKey);
  if (apiEndpoint === undefined) {
    throw new CfHanaError(
      "CONFIG",
      `Unknown SAP CF region "${regionKey}". Verify the current SAP region list or use the current CF target.`,
    );
  }
  try {
    return {
      selector: [regionKey, orgName, spaceName, appName].join("/"),
      apiEndpoint: normalizeSapCfApiEndpoint(apiEndpoint),
      orgName,
      spaceName,
      appName,
      selectorSource: "explicit",
      regionConfirmed: true,
      selectorCanBePinned: true,
    };
  } catch (error) {
    throw new CfHanaError("CONFIG", errorMessageFromUnknown(error), { cause: error });
  }
}

async function resolveTarget(selector: string): Promise<ResolvedAppTarget> {
  if (selector.includes("/")) {
    return parseExplicitTarget(selector);
  }
  assertAppNameIsNotAnOption(selector);
  const current = await readCurrentCfTarget();
  if (current === undefined) {
    throw new CfHanaError(
      "CONFIG",
      "No current CF target found. Run `cf target -o <org> -s <space>` or pass a full region/org/space/app selector.",
    );
  }
  return {
    selector: formatCurrentCfAppSelector(current, selector),
    apiEndpoint: current.apiEndpoint,
    orgName: current.orgName,
    spaceName: current.spaceName,
    appName: selector,
    selectorSource: "ambient",
    regionConfirmed: current.regionKey !== undefined,
    selectorCanBePinned:
      current.regionKey !== undefined && getApiEndpointForRegion(current.regionKey) !== undefined,
  };
}

function commandErrorText(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return "";
  }
  if ("stderr" in error && typeof error.stderr === "string" && error.stderr.length > 0) {
    return error.stderr;
  }
  return "message" in error && typeof error.message === "string" ? error.message : "";
}

const MAX_CF_REASON_LENGTH = 200;

/** The first line of a failed cf command's error that says something (cf prints a bare "FAILED" first). */
function cfFailureReason(errorText: string): string {
  const line = errorText
    .split(/\r?\n/)
    .map((text) => text.trim())
    .find((text) => text !== "" && text !== "FAILED");
  if (line === undefined) {
    return "";
  }
  return line.length > MAX_CF_REASON_LENGTH ? `${line.slice(0, MAX_CF_REASON_LENGTH)}...` : line;
}

function isSameTarget(
  target: ResolvedAppTarget,
  current: Awaited<ReturnType<typeof readCurrentCfTarget>>,
): boolean {
  return (
    current?.apiEndpoint === target.apiEndpoint &&
    current.orgName === target.orgName &&
    current.spaceName === target.spaceName
  );
}

async function assertAmbientTargetUnchanged(target: ResolvedAppTarget): Promise<void> {
  const current = await readCurrentCfTarget();
  if (!isSameTarget(target, current)) {
    throw new CfHanaError(
      "CONFIG",
      "CF target changed during binding discovery; no database connection was opened. Retry or use an explicit region/org/space/app selector.",
    );
  }
}

function readCfEnvApplicationIdentity(stdout: string): CfEnvApplicationIdentity {
  try {
    return extractCfEnvApplicationIdentity(stdout);
  } catch (error) {
    throw new CfHanaError(
      "CONFIG",
      "Could not verify cf env application identity for the ambient target; no database connection was opened. " +
        "Retry or use an explicit region/org/space/app selector.",
      { cause: error },
    );
  }
}

function assertCfEnvApplicationMatchesTarget(
  target: ResolvedAppTarget,
  application: CfEnvApplicationIdentity,
): void {
  const sameSpace =
    application.apiEndpoint === target.apiEndpoint &&
    application.orgName === target.orgName &&
    application.spaceName === target.spaceName;
  if (sameSpace && application.appName === target.appName) {return;}
  // cf env finds an app whatever the case of its name, but the identity check
  // compares exactly; say so instead of suggesting a retry that cannot help.
  if (sameSpace && application.appName.toLowerCase() === target.appName.toLowerCase()) {
    throw new CfHanaError(
      "CONFIG",
      `Cloud Foundry names this app "${application.appName}", not "${target.appName}"; app names are ` +
        `matched exactly, so pass "${application.appName}". No database connection was opened.`,
    );
  }
  throw new CfHanaError(
    "CONFIG",
    "CF env application identity did not match the resolved ambient target; no database connection was opened. " +
      "Retry or use an explicit region/org/space/app selector.",
  );
}

async function readIsolatedBindings(
  target: ResolvedAppTarget,
  sap: SapCredentials,
): Promise<readonly HanaBinding[]> {
  return await withCfSession(async (ctx) => {
    await cfApi(target.apiEndpoint, ctx);
    await cfAuth(sap.email, sap.password, ctx);
    await cfTargetSpace(target.orgName, target.spaceName, ctx);
    return extractHanaBindingsFromCfEnv(await cfEnv(target.appName, ctx));
  });
}

async function readBareBindings(
  target: ResolvedAppTarget,
  options: ResolveBindingsOptions,
): Promise<readonly HanaBinding[]> {
  let stdout: string;
  try {
    stdout = await cfEnvDirect(target.appName);
  } catch (directError) {
    const errorText = commandErrorText(directError);
    const classified = classifyCfError(errorText);
    if (!classified.isAuthError) {
      const reason = cfFailureReason(errorText);
      throw new CfHanaError(
        "CONFIG",
        `Failed to get HANA bindings for bare app "${target.appName}" using current target (org=${target.orgName}, space=${target.spaceName}). ` +
          `Verify with "cf target" and "cf env ${target.appName}".${reason === "" ? "" : ` cf said: ${reason}`}`,
        { cause: directError },
      );
    }
    const sap = readSapCredentials({ email: options.email, password: options.password });
    if (sap === undefined) {
      throw new CredentialsNotFoundError(
        `Current CF session problem for bare app "${target.appName}" (${classified.reason}).\n` +
          `Run "cf login" + "cf target", or provide SAP_EMAIL + SAP_PASSWORD.`,
        { cause: directError },
      );
    }
    return await readIsolatedBindings(target, sap);
  }
  const application = readCfEnvApplicationIdentity(stdout);
  await assertAmbientTargetUnchanged(target);
  assertCfEnvApplicationMatchesTarget(target, application);
  return extractHanaBindingsFromCfEnv(stdout);
}

/** Resolve every HANA binding for a pinned selector or the current CF target. */
export async function resolveAppBindings(
  rawSelector: string,
  options: ResolveBindingsOptions,
): Promise<ResolvedBindings> {
  const selector = rawSelector.trim();
  if (selector.length === 0) {
    throw new CfHanaError("CONFIG", "App selector is required");
  }
  const target = await resolveTarget(selector);
  const bindings =
    target.selectorSource === "ambient"
      ? await readBareBindings(target, options)
      : await readExplicitBindings(target, options);
  if (bindings.length === 0) {
    throw new CredentialsNotFoundError(`App "${target.selector}" has no HANA service binding.`);
  }
  return {
    selector: target.selector,
    appName: target.appName,
    bindings,
    source: "live",
    selectorSource: target.selectorSource,
    regionConfirmed: target.regionConfirmed,
    selectorCanBePinned: target.selectorCanBePinned,
    apiEndpoint: target.apiEndpoint,
    orgName: target.orgName,
    spaceName: target.spaceName,
  };
}

async function readExplicitBindings(
  target: ResolvedAppTarget,
  options: ResolveBindingsOptions,
): Promise<readonly HanaBinding[]> {
  const sap = readSapCredentials({ email: options.email, password: options.password });
  if (sap === undefined) {
    throw new CredentialsNotFoundError(
      `SAP_EMAIL and SAP_PASSWORD are required to fetch HANA bindings for explicit selector "${target.selector}".`,
    );
  }
  return await readIsolatedBindings(target, sap);
}

function bindingLabels(bindings: readonly HanaBinding[]): string {
  return bindings.map((binding, index) => binding.name ?? `#${String(index)}`).join(", ");
}

function schemaLabel(schema: string): string {
  return schema === "" ? "no schema" : `schema ${schema}`;
}

/** `0 name (schema S)`: the binding at `index`, the way the CLI flags address it. */
function describeBinding(binding: HanaBinding, index: number): string {
  return `${String(index)} ${binding.name ?? "unnamed"} (${schemaLabel(binding.credentials.schema)})`;
}

/** `0 name (schema S), 1 unnamed (schema T)`: what tells same-app bindings apart. */
function bindingsByIndex(bindings: readonly HanaBinding[]): string {
  return bindings.map((binding, index) => describeBinding(binding, index)).join(", ");
}

function validIndexRange(bindings: readonly HanaBinding[]): string {
  const last = bindings.length - 1;
  return last <= 0 ? "0" : `0-${String(last)}`;
}

/** A binding name that `requested` differs from only by case or surrounding spaces. */
function nearBindingName(bindings: readonly HanaBinding[], requested: string): string | undefined {
  const wanted = requested.trim();
  if (wanted === "") {
    return undefined;
  }
  const names = bindings.flatMap((binding) => (binding.name === undefined ? [] : [binding.name]));
  return (
    names.find((name) => name.trim() === wanted) ??
    names.find((name) => name.trim().toUpperCase() === wanted.toUpperCase())
  );
}

function bindingNamed(bindings: readonly HanaBinding[], name: string): HanaBinding {
  const match = bindings.find((binding) => binding.name === name);
  if (match !== undefined) {
    return match;
  }
  const near = nearBindingName(bindings, name);
  const suggestion = near === undefined ? "" : `; did you mean "${near}"?`;
  throw new CfHanaError(
    "AMBIGUOUS_BINDING",
    `No HANA binding named "${name}"; available: ${bindingsByIndex(bindings)}${suggestion}`,
  );
}

function bindingAtIndex(bindings: readonly HanaBinding[], index: number): HanaBinding {
  const match = bindings[index];
  if (match !== undefined) {
    return match;
  }
  throw new CfHanaError(
    "AMBIGUOUS_BINDING",
    `No HANA binding at index ${String(index)}; valid indexes: ${validIndexRange(bindings)}; ` +
      `available: ${bindingsByIndex(bindings)}`,
  );
}

/**
 * A name and an index together must pick the same binding. The binding at the
 * index is checked for the name, rather than compared with the first binding
 * of that name, so an index can still tell same-named bindings apart.
 */
function bindingNamedAtIndex(
  bindings: readonly HanaBinding[],
  name: string,
  index: number,
): HanaBinding {
  const named = bindingNamed(bindings, name);
  const indexed = bindingAtIndex(bindings, index);
  if (indexed.name === name) {
    return indexed;
  }
  throw new CfHanaError(
    "AMBIGUOUS_BINDING",
    `HANA binding name "${name}" and index ${String(index)} select different bindings: ` +
      `${describeBinding(named, bindings.indexOf(named))} and ${describeBinding(indexed, index)}; ` +
      "pass only one of --binding and --binding-index (bindingName and bindingIndex in the API)",
  );
}

/** Pick a single HANA binding from an app's bindings. */
export function selectBinding(
  bindings: readonly HanaBinding[],
  selector: BindingSelector,
): HanaBinding {
  const { bindingName, bindingIndex } = selector;
  if (bindingName !== undefined && bindingIndex !== undefined) {
    return bindingNamedAtIndex(bindings, bindingName, bindingIndex);
  }
  if (bindingName !== undefined) {
    return bindingNamed(bindings, bindingName);
  }
  if (bindingIndex !== undefined) {
    return bindingAtIndex(bindings, bindingIndex);
  }
  return onlyBinding(bindings);
}

function onlyBinding(bindings: readonly HanaBinding[]): HanaBinding {
  const first = bindings[0];
  if (first === undefined) {
    throw new CredentialsNotFoundError("No HANA bindings are available for this app");
  }
  if (bindings.length > 1) {
    throw new CfHanaError(
      "AMBIGUOUS_BINDING",
      `App has multiple HANA bindings (${bindingLabels(bindings)}); ` +
        "choose one with --binding <name> or --binding-index <n> " +
        `(bindingName or bindingIndex in the API); by index: ${bindingsByIndex(bindings)}`,
    );
  }
  return first;
}

/** Map a HANA binding to concrete connection parameters for the chosen role. */
export function toConnectionTarget(
  binding: HanaBinding,
  role: DbUserRole,
): SelectedConnectionTarget {
  const credentials = binding.credentials;
  const label = binding.name === undefined ? "HANA binding" : `HANA binding "${binding.name}"`;
  const required: readonly (readonly [string, string])[] = [
    ["host", credentials.host],
    ["port", credentials.port],
    ["user", credentials.user],
    ["password", credentials.password],
    ["schema", credentials.schema],
  ];
  const missing = required.find(([, value]) => value === "");
  if (missing !== undefined) {
    throw new CredentialsNotFoundError(`${label} has no ${missing[0]} in its credentials`);
  }
  if (role === "hdi" && (credentials.hdiUser === "" || credentials.hdiPassword === "")) {
    throw new CredentialsNotFoundError(
      `${label} has no HDI design-time user (hdi_user); leave out --role hdi to connect as its runtime user`,
    );
  }
  const port = Number.parseInt(credentials.port, 10);
  if (!Number.isInteger(port) || port <= 0) {
    throw new CfHanaError("CONFIG", `Invalid HANA port in binding: "${credentials.port}"`);
  }
  return {
    host: credentials.host,
    port,
    user: role === "hdi" ? credentials.hdiUser : credentials.user,
    password: role === "hdi" ? credentials.hdiPassword : credentials.password,
    schema: credentials.schema,
    certificate: credentials.certificate,
    databaseId: credentials.databaseId ?? "",
  };
}
