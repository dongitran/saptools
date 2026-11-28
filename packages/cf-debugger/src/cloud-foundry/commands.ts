import {
  canonicalApiEndpoint,
  listKnownRegionKeys,
  redactApiEndpoint,
  resolveApiEndpoint,
} from "../regions.js";
import { CfDebuggerError } from "../types.js";

import {
  boundDiagnosticText,
  type CfExecContext,
  credentialEnvValues,
  executeFileBounded,
  redactSensitiveText,
  runCf,
  withoutCredentialEnv,
} from "./execute.js";

const CURRENT_TARGET_TIMEOUT_MS = 30_000;

function rethrowControlFlowError(error: unknown): void {
  if (
    error instanceof CfDebuggerError &&
    (
      error.code === "ABORTED" ||
      error.code === "CF_MUTATION_TIMEOUT" ||
      error.code === "STARTUP_TIMEOUT"
    )
  ) {
    throw error;
  }
}

export interface CurrentCfTargetReadOptions {
  readonly command?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface CurrentCfTarget {
  readonly apiEndpoint: string;
  readonly region?: string;
  readonly org: string;
  readonly space: string;
}

export async function cfApi(apiEndpoint: string, context: CfExecContext): Promise<void> {
  await runCf({
    args: ["api", apiEndpoint],
    retryPolicy: "retry-transient",
  }, context);
}

export async function cfAuth(
  email: string,
  password: string,
  context: CfExecContext,
): Promise<void> {
  try {
    await runCf({
      args: ["auth"],
      retryPolicy: "retry-transient",
    }, context, {
      env: { CF_PASSWORD: password, CF_USERNAME: email },
      sensitiveValues: [email, password],
    });
  } catch (error: unknown) {
    rethrowControlFlowError(error);
    if (error instanceof CfDebuggerError) {
      throw new CfDebuggerError(
        "CF_AUTH_FAILED",
        `${error.message}. Check SAP_EMAIL and SAP_PASSWORD before retrying.`,
        error.stderr,
      );
    }
    throw error;
  }
}

export async function cfLogin(
  apiEndpoint: string,
  email: string,
  password: string,
  context: CfExecContext,
): Promise<void> {
  try {
    await cfApi(apiEndpoint, context);
  } catch (error: unknown) {
    rethrowControlFlowError(error);
    if (error instanceof CfDebuggerError) {
      throw new CfDebuggerError("CF_LOGIN_FAILED", error.message, error.stderr);
    }
    throw error;
  }
  await cfAuth(email, password, context);
}

export async function cfTarget(
  org: string,
  space: string,
  context: CfExecContext,
): Promise<void> {
  try {
    await runCf({
      args: ["target", "-o", org, "-s", space],
      retryPolicy: "retry-transient",
    }, context);
  } catch (err: unknown) {
    rethrowControlFlowError(err);
    if (err instanceof CfDebuggerError) {
      throw new CfDebuggerError("CF_TARGET_FAILED", err.message, err.stderr);
    }
    throw err;
  }
}

export async function cfAppExists(appName: string, context: CfExecContext): Promise<boolean> {
  try {
    // `--guid` needs one lookup instead of the full health summary and fails with the same
    // "not found" diagnostic.
    await runCf({
      args: ["app", appName, "--guid"],
      retryPolicy: "retry-transient",
    }, context);
    return true;
  } catch (err: unknown) {
    rethrowControlFlowError(err);
    const stderr = err instanceof CfDebuggerError ? err.stderr ?? "" : "";
    if (stderr.toLowerCase().includes("not found")) {
      return false;
    }
    throw err;
  }
}

export type SshEnablementState = "disabled" | "enabled" | "unknown";
export type SshDisabledScope = "app" | "global" | "space";

export interface SshEnablement {
  readonly state: SshEnablementState;
  /** The layer `cf ssh-enabled` names as disabling SSH; older CLIs name none. */
  readonly disabledScope?: SshDisabledScope;
  /** The redacted probe failure, when `cf ssh-enabled` itself failed. */
  readonly detail?: string;
}

function sshDisabledScope(lines: readonly string[]): SshDisabledScope | undefined {
  // Cloud Controller reports only the first disabling layer: platform, then space, then app. It has
  // phrased the reason "ssh is disabled …" since October 2019 and "Disabled …" before that.
  const reasons = lines.map((line) => line.replace(/^ssh is /, ""));
  if (reasons.includes("disabled globally")) {
    return "global";
  }
  if (reasons.some((reason) => reason.startsWith("disabled for space"))) {
    return "space";
  }
  return reasons.includes("disabled for app") ? "app" : undefined;
}

export function parseSshEnabledOutput(stdout: string): SshEnablement {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.length > 0);
  // Match the fixed status prefix so an app name inside the line cannot flip the verdict.
  if (lines.some((line) => line.startsWith("ssh support is enabled"))) {
    return { state: "enabled" };
  }
  if (!lines.some((line) => line.startsWith("ssh support is disabled"))) {
    return { state: "unknown" };
  }
  const disabledScope = sshDisabledScope(lines);
  return disabledScope === undefined
    ? { state: "disabled" }
    : { state: "disabled", disabledScope };
}

export async function cfSshEnabled(
  appName: string,
  context: CfExecContext,
): Promise<SshEnablement> {
  try {
    const stdout = await runCf({
      args: ["ssh-enabled", appName],
      retryPolicy: "retry-transient",
    }, context);
    return parseSshEnabledOutput(stdout);
  } catch (err: unknown) {
    rethrowControlFlowError(err);
    // CfDebuggerError messages from runCf are already redacted.
    return { state: "unknown", detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function cfEnableSsh(appName: string, context: CfExecContext): Promise<void> {
  try {
    await runCf({
      args: ["enable-ssh", appName],
      retryPolicy: "mutation",
    }, context);
  } catch (err: unknown) {
    rethrowControlFlowError(err);
    if (err instanceof CfDebuggerError) {
      throw new CfDebuggerError("SSH_NOT_ENABLED", err.message, err.stderr);
    }
    throw err;
  }
}

export async function cfRestartApp(appName: string, context: CfExecContext): Promise<void> {
  await runCf({
    args: ["restart", appName],
    retryPolicy: "mutation",
  }, context);
}

export async function readCurrentCfTarget(
  options: CurrentCfTargetReadOptions = {},
): Promise<CurrentCfTarget | undefined> {
  // A library caller's env joins the process env, so its credentials are kept out of the child and
  // masked in the failure text the same way.
  const env = { ...process.env, ...options.env };
  try {
    const { stdout } = await executeFileBounded(
      options.command ?? process.env["CF_DEBUGGER_CF_BIN"] ?? "cf",
      ["target"],
      {
        env: { ...withoutCredentialEnv(env), CF_COLOR: "false" },
        maxBuffer: 16 * 1024 * 1024,
        timeoutMs: options.timeoutMs ?? CURRENT_TARGET_TIMEOUT_MS,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
    return parseCurrentCfTarget(stdout);
  } catch (error: unknown) {
    if (
      options.signal?.aborted === true ||
      (typeof error === "object" && error !== null && Reflect.get(error, "code") === "ABORT_ERR")
    ) {
      throw new CfDebuggerError("ABORTED", "Current CF target discovery was aborted.");
    }
    throw new CfDebuggerError("CF_TARGET_FAILED", `cf target failed: ${targetFailureDetail(error, env)}`);
  }
}

// `cf target` may print whoever is logged in on stderr, and its failure text reaches CLI error
// details, so the credential values this process knows are masked and the text is bounded like
// other CF output.
function targetFailureDetail(error: unknown, env: NodeJS.ProcessEnv): string {
  const message = error instanceof Error ? error.message : String(error);
  return boundDiagnosticText(redactSensitiveText(message, credentialEnvValues(env)));
}

export function parseCurrentCfTarget(stdout: string): CurrentCfTarget | undefined {
  const fields = parseTargetFields(stdout);
  const apiEndpoint = fields.get("api endpoint");
  const org = fields.get("org");
  const space = fields.get("space");
  if (!isPresent(apiEndpoint) || !isPresent(org) || !isPresent(space)) {
    return undefined;
  }

  const region = regionKeyForApiEndpoint(apiEndpoint);
  return {
    apiEndpoint,
    ...(region === undefined ? {} : { region }),
    org,
    space,
  };
}

export function requireCurrentCfRegion(
  target: Pick<CurrentCfTarget, "apiEndpoint" | "region">,
  instruction = "Pass --region explicitly.",
): string {
  if (target.region !== undefined) {
    return target.region;
  }
  throw new CfDebuggerError(
    "CF_TARGET_FAILED",
    // `cf target` prints the endpoint as it was configured, which may carry credentials.
    `Current CF API endpoint ${JSON.stringify(redactApiEndpoint(target.apiEndpoint))} does not match ` +
      `a known SAP region. ${instruction}`,
  );
}

function parseTargetFields(stdout: string): Map<string, string> {
  return new Map(
    stdout
      .split("\n")
      .map((line): readonly [string, string] | undefined => {
        const separator = line.indexOf(":");
        if (separator < 0) {
          return undefined;
        }
        return [
          line.slice(0, separator).trim().toLowerCase(),
          line.slice(separator + 1).trim(),
        ];
      })
      .filter((field): field is readonly [string, string] => field !== undefined),
  );
}

export function regionKeyForApiEndpoint(apiEndpoint: string): string | undefined {
  const canonical = canonicalApiEndpoint(apiEndpoint);
  const known = listKnownRegionKeys()
    .find((key) => canonicalApiEndpoint(resolveApiEndpoint(key)) === canonical);
  if (known !== undefined) {
    return known;
  }
  return regionKeyFromSapApiEndpoint(canonical);
}

export function regionKeyFromSapApiEndpoint(apiEndpoint: string): string | undefined {
  const match = /^https:\/\/api\.cf\.([a-z]{2}\d{2}(?:-\d{3})?)\.(hana\.ondemand\.com|platform\.sapcloud\.cn)$/.exec(apiEndpoint);
  const regionKey = match?.[1];
  const domain = match?.[2];
  if (regionKey === undefined || domain === undefined) {
    return undefined;
  }
  const expectedDomain = regionKey.startsWith("cn")
    ? "platform.sapcloud.cn"
    : "hana.ondemand.com";
  return domain === expectedDomain ? regionKey : undefined;
}

function isPresent(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}
