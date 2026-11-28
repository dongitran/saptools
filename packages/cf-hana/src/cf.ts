import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CfHanaError } from "./errors.js";
import { interruptCleanup } from "./interrupt-cleanup.js";
import type { HanaBinding } from "./types.js";

const MAX_BUFFER = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const CF_RETRY_ATTEMPTS = 3;
const CF_RETRY_BASE_DELAY_MS = 500;
const CF_BIN_ENV = "CF_HANA_CF_BIN";
const CF_NOT_ON_PATH_MESSAGE =
  "The cf CLI was not found on PATH. Install the Cloud Foundry CLI, or add the folder that holds cf to PATH.";

/**
 * There is no `cf` executable to run. Every cf command fails the same way,
 * so this is neither retried nor reworded as the failure of one command, and
 * `readCurrentCfTarget` does not mistake it for a missing CF target.
 */
class CfCliNotFoundError extends CfHanaError {
  constructor(cause: unknown) {
    const configured = process.env[CF_BIN_ENV];
    super(
      "CONFIG",
      configured === undefined
        ? CF_NOT_ON_PATH_MESSAGE
        : `The cf CLI set in ${CF_BIN_ENV} was not found: ${configured}`,
      { cause },
    );
    this.name = "CfCliNotFoundError";
  }
}

/** Minimal context for an isolated CF CLI invocation. */
export interface CfExecContext {
  readonly cfHome: string;
}

/** Data from `cf target`. */
export interface CurrentCfTarget {
  readonly apiEndpoint: string;
  readonly orgName: string;
  readonly spaceName: string;
  readonly regionKey?: string;
}

/** Application identity embedded in the same `cf env` response as service credentials. */
export interface CfEnvApplicationIdentity {
  readonly apiEndpoint: string;
  readonly orgName: string;
  readonly spaceName: string;
  readonly appName: string;
}

const REGION_API_MAP: Record<string, string> = {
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
  us32: "https://api.cf.us32.hana.ondemand.com",
};

export function normalizeSapCfApiEndpoint(apiEndpoint: string): string {
  const trimmed = apiEndpoint.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid or untrusted CF API endpoint "${apiEndpoint}".`);
  }
  if (/^https:\/\/[^/]*:\d+(?:[/?#]|$)/i.test(trimmed)) {
    throw new Error(`Invalid or untrusted CF API endpoint "${apiEndpoint}".`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.pathname.replace(/(?<!\/)\/+$/, "") !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(`Invalid or untrusted CF API endpoint "${apiEndpoint}".`);
  }
  const hostname = parsed.hostname.toLowerCase();
  const match = /^api\.cf\.([a-z]{2}\d{2}(?:-\d{3})?)\.(hana\.ondemand\.com|platform\.sapcloud\.cn)$/.exec(hostname);
  if (!match) {
    throw new Error(`Invalid or untrusted CF API endpoint "${apiEndpoint}".`);
  }
  return `https://${hostname}`;
}

export function getApiEndpointForRegion(regionKey: string): string | undefined {
  return REGION_API_MAP[regionKey.trim().toLowerCase()];
}

export function getRegionKeyForApi(apiEndpoint: string): string | undefined {
  let normalized: string;
  try {
    normalized = normalizeSapCfApiEndpoint(apiEndpoint);
  } catch {
    return undefined;
  }
  for (const [key, endpoint] of Object.entries(REGION_API_MAP)) {
    if (endpoint.toLowerCase() === normalized) {
      return key;
    }
  }
  return /^https:\/\/api\.cf\.([a-z]{2}\d{2}(?:-\d{3})?)\.hana\.ondemand\.com$/.exec(normalized)?.[1];
}

/** Run work inside a fresh temporary CF_HOME. Directory is always cleaned. */
export async function withCfSession<T>(work: (ctx: CfExecContext) => Promise<T>): Promise<T> {
  const cfHome = await mkdtemp(join(tmpdir(), "saptools-cf-hana-"));
  const untrack = interruptCleanup.trackDir(cfHome);
  const ctx: CfExecContext = { cfHome };
  try {
    return await work(ctx);
  } finally {
    await rm(cfHome, { recursive: true, force: true });
    untrack();
  }
}

export function resolveCfBin(): { bin: string; argsPrefix: readonly string[] } {
  const raw = process.env[CF_BIN_ENV] ?? "cf";
  if (/\.(?:c|m)?js$/i.test(raw)) {
    return { bin: process.execPath, argsPrefix: [raw] };
  }
  return { bin: raw, argsPrefix: [] };
}

function buildEnv(ctx: CfExecContext, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  delete env["SAP_EMAIL"];
  delete env["SAP_PASSWORD"];
  env["CF_HOME"] = ctx.cfHome;
  return env;
}

/**
 * One `cf` command, tracked for interrupt cleanup until it exits. A signal
 * sent to this process alone leaves its children running, and a `cf auth` or
 * `cf target` past its last output could still write its login into the
 * temporary CF_HOME, recreating it after cleanup removed it. Cleanup stops
 * the command first, with SIGKILL so it runs no further, and then removes the
 * directory. Rejects with the error shape `util.promisify(execFile)` gives,
 * the command's output attached, which the retry policy and messages read;
 * an executable that does not exist (ENOENT) rejects with a CfCliNotFoundError.
 */
function execCf(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const command: { child?: ChildProcess } = {};
    const untrack = interruptCleanup.trackProcess(() => {
      command.child?.kill("SIGKILL");
    });
    try {
      command.child = execFile(
        bin,
        args,
        { env, encoding: "utf8", maxBuffer: MAX_BUFFER, timeout: timeoutMs, killSignal: "SIGKILL" },
        (error, stdout, stderr) => {
          untrack();
          if (error === null) {
            resolve(stdout);
            return;
          }
          if (error.code === "ENOENT") {
            reject(new CfCliNotFoundError(error));
            return;
          }
          const failure: Error = Object.assign(error, {
            stdout: error.stdout ?? stdout,
            stderr: error.stderr ?? stderr,
          });
          reject(failure);
        },
      );
    } catch (error) {
      untrack();
      throw error;
    }
  });
}

async function execWithRetries(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  maxAttempts: number = CF_RETRY_ATTEMPTS,
): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await execCf(bin, args, env, timeoutMs);
    } catch (err) {
      if (err instanceof CfCliNotFoundError) {
        throw err;
      }
      lastErr = err;

      const e = err as { killed?: boolean; code?: number | string; stderr?: string | Buffer; message?: string };
      const output = `${e.message ?? ""} ${e.stderr ? String(e.stderr) : ""}`.toLowerCase();
      
      const isTimeout = e.killed === true; 
      const isNetworkFlake = 
        output.includes("error performing request") ||
        output.includes("timeout") ||
        output.includes("connection reset") ||
        output.includes("connection refused") ||
        output.includes("eof") ||
        output.includes("502 bad gateway") ||
        output.includes("503 service unavailable") ||
        output.includes("504 gateway timeout") ||
        output.includes("dial tcp") ||
        output.includes("no such host");

      if (!isTimeout && !isNetworkFlake) {
        throw err; // Fail fast for user errors
      }

      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, CF_RETRY_BASE_DELAY_MS * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

interface RunCfExecOptions {
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
}

async function runCf(
  args: readonly string[],
  ctx: CfExecContext,
  overrides: Record<string, string> = {},
  execOptions: RunCfExecOptions = {},
): Promise<string> {
  const { bin, argsPrefix } = resolveCfBin();
  const env = buildEnv(ctx, overrides);

  try {
    return await execWithRetries(
      bin,
      [...argsPrefix, ...args],
      env,
      execOptions.timeoutMs,
      execOptions.maxAttempts,
    );
  } catch (lastErr) {
    if (lastErr instanceof CfCliNotFoundError) {
      throw lastErr;
    }
    const e = lastErr as { stderr?: string | Buffer; message?: string } | undefined;
    const detail = e?.stderr ? String(e.stderr) : (e?.message ?? "");
    const cmd = args[0] === "auth" ? "cf auth" : `cf ${args.join(" ")}`;
    throw new Error(`${cmd} failed: ${detail}`.trim(), { cause: lastErr });
  }
}

export async function cfApi(apiEndpoint: string, ctx: CfExecContext): Promise<void> {
  await runCf(["api", apiEndpoint], ctx);
}

/** Auth using env vars (professional, matches cf-events pattern). */
export async function cfAuth(email: string, password: string, ctx: CfExecContext): Promise<void> {
  await runCf(["auth"], ctx, {
    CF_USERNAME: email,
    CF_PASSWORD: password,
  });
}

export async function cfTargetSpace(
  orgName: string,
  spaceName: string,
  ctx: CfExecContext,
): Promise<void> {
  await runCf(["target", "-o", orgName, "-s", spaceName], ctx);
}

export async function cfEnv(appName: string, ctx: CfExecContext): Promise<string> {
  return await runCf(["env", appName], ctx);
}

/**
 * Direct current user CF context for bare app names.
 * No isolated CF_HOME or forced re-authentication: the current target supplies the app scope.
 */
export async function cfEnvDirect(appName: string): Promise<string> {
  const { bin, argsPrefix } = resolveCfBin();
  const env = { ...process.env };
  delete env["SAP_EMAIL"];
  delete env["SAP_PASSWORD"];
  return await execWithRetries(bin, [...argsPrefix, "env", appName], env);
}

/**
 * List apps in the target org/space, isolated context (tunnel jump-host
 * discovery). An optional `timeoutMs` bounds this to a single attempt (no
 * retries) instead of the default retry policy - a slow call inside an
 * already-tight shared tunnel-fallback deadline shouldn't be retried into an
 * even slower one; this discovery call is best-effort, unlike the
 * correctness-critical `cfAuth`/`cfTargetSpace` retries.
 */
export async function cfApps(ctx: CfExecContext, timeoutMs?: number): Promise<string> {
  return await runCf(
    ["apps"],
    ctx,
    {},
    timeoutMs === undefined ? {} : { timeoutMs, maxAttempts: 1 },
  );
}

/**
 * List apps in the current ambient target, no CF_HOME override (mirrors
 * {@link cfEnvDirect}). See {@link cfApps} for the `timeoutMs` behavior.
 */
export async function cfAppsDirect(timeoutMs?: number): Promise<string> {
  const { bin, argsPrefix } = resolveCfBin();
  const env = { ...process.env };
  delete env["SAP_EMAIL"];
  delete env["SAP_PASSWORD"];
  return await execWithRetries(
    bin,
    [...argsPrefix, "apps"],
    env,
    timeoutMs,
    timeoutMs === undefined ? undefined : 1,
  );
}

/**
 * The current `cf target`, or undefined when cf reports none it can use. A
 * missing cf CLI throws instead: "no current target" would send the user to
 * run `cf target`, which cannot work either.
 */
export async function readCurrentCfTarget(): Promise<CurrentCfTarget | undefined> {
  const { bin, argsPrefix } = resolveCfBin();
  const env = { ...process.env };
  delete env["SAP_EMAIL"];
  delete env["SAP_PASSWORD"];

  try {
    const stdout = await execWithRetries(bin, [...argsPrefix, "target"], env);
    return parseCfTargetOutput(stdout);
  } catch (error) {
    if (error instanceof CfCliNotFoundError) {
      throw error;
    }
    return undefined;
  }
}

export function parseCfTargetOutput(stdout: string): CurrentCfTarget | undefined {
  const fields = parseTargetFields(stdout);
  const api = fields.get("api endpoint");
  const org = fields.get("org");
  const space = fields.get("space");
  if (!api || !org || !space) {
    return undefined;
  }
  let normalizedApi: string;
  try {
    normalizedApi = normalizeSapCfApiEndpoint(api);
  } catch {
    return undefined;
  }
  const regionKey = getRegionKeyForApi(normalizedApi);
  return {
    apiEndpoint: normalizedApi,
    orgName: org,
    spaceName: space,
    ...(regionKey ? { regionKey } : {}),
  };
}

function parseTargetFields(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx < 0) {continue;}
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key && val) {map.set(key, val);}
  }
  return map;
}

export interface CfAppRow {
  readonly name: string;
  readonly state: string;
}

/**
 * Parses `cf apps` table output. This is a display table, not a stable
 * machine format, so parsing stays deliberately tolerant: it looks for a
 * header row starting with "name" and reads the first two whitespace-
 * delimited columns (name, requested state) from every non-blank row after
 * it, ignoring anything it doesn't recognize rather than throwing.
 */
export function parseCfAppsOutput(stdout: string): readonly CfAppRow[] {
  const lines = stdout.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => /^\s*name\s+\S/i.test(line));
  if (headerIndex === -1) {
    return [];
  }
  const rows: CfAppRow[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const [name, state] = trimmed.split(/\s+/);
    if (name === undefined || state === undefined) {
      continue;
    }
    rows.push({ name, state });
  }
  return rows;
}

export function formatCurrentCfAppSelector(target: CurrentCfTarget, appName: string): string {
  const name = appName.trim();
  if (!name) {throw new Error("App name is required.");}
  const region = target.regionKey ?? "current";
  return `${region}/${target.orgName}/${target.spaceName}/${name}`;
}

/* VCAP parser */

function findJsonObjectEnd(source: string, startIndex: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = startIndex; index < source.length; index++) {
    const character = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString && character === "\\") {
      escaped = true;
      continue;
    }
    if (character === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {continue;}
    if (character === "{") {
      depth++;
      continue;
    }
    if (character === "}" && --depth === 0) {return index;}
  }
  return -1;
}

function extractVcapApplicationJson(stdout: string): string {
  const marker = "VCAP_APPLICATION:";
  const markerIndex = stdout.indexOf(marker);
  if (markerIndex === -1) {
    throw new Error("VCAP_APPLICATION section not found in cf env output");
  }
  const afterMarker = stdout.slice(markerIndex + marker.length);
  const openIndex = afterMarker.indexOf("{");
  if (openIndex === -1) {
    throw new Error("VCAP_APPLICATION JSON payload not found in cf env output");
  }
  const closeIndex = findJsonObjectEnd(afterMarker, openIndex);
  if (closeIndex === -1) {
    throw new Error("Malformed VCAP_APPLICATION JSON in cf env output");
  }
  return afterMarker.slice(openIndex, closeIndex + 1);
}

function requireApplicationField(
  application: Record<string, unknown>,
  field: string,
): string {
  const value = application[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`VCAP_APPLICATION.${field} must be a non-empty string`);
  }
  return value.trim();
}

export function extractCfEnvApplicationIdentity(stdout: string): CfEnvApplicationIdentity {
  let application: unknown;
  try {
    application = JSON.parse(extractVcapApplicationJson(stdout));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("VCAP_APPLICATION is not valid JSON", { cause: error });
    }
    throw error;
  }
  if (!isRecord(application)) {throw new Error("VCAP_APPLICATION must be an object");}
  return {
    appName: requireApplicationField(application, "application_name"),
    apiEndpoint: normalizeSapCfApiEndpoint(requireApplicationField(application, "cf_api")),
    orgName: requireApplicationField(application, "organization_name"),
    spaceName: requireApplicationField(application, "space_name"),
  };
}

function extractVcapSection(stdout: string): string {
  const start = stdout.indexOf("VCAP_SERVICES:");
  if (start === -1) {throw new Error("VCAP_SERVICES section not found in cf env output");}
  const after = stdout.slice(start + "VCAP_SERVICES:".length);
  const end = after.indexOf("VCAP_APPLICATION:");
  const block = end === -1 ? after : after.slice(0, end);
  return block.trim();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Read one binding's credentials without requiring every field: a plain
 * schema binding has no `hdi_user`, and one incomplete binding must not make
 * the app's other bindings unusable. A missing field reads as "", and the
 * selected binding is checked for what its role needs when it is used.
 */
function mapCreds(raw: unknown): HanaBinding["credentials"] {
  if (!isRecord(raw)) {throw new Error("HANA credentials must be an object");}
  const text = (key: string): string => (typeof raw[key] === "string" ? raw[key] : "");
  const port = typeof raw["port"] === "number" ? String(raw["port"]) : text("port");
  return {
    host: text("host"),
    port,
    user: text("user"),
    password: text("password"),
    schema: text("schema"),
    hdiUser: text("hdi_user"),
    hdiPassword: text("hdi_password"),
    ...(text("url") === "" ? {} : { url: text("url") }),
    ...(text("database_id") === "" ? {} : { databaseId: text("database_id") }),
    certificate: text("certificate"),
  };
}

export function extractHanaBindingsFromCfEnv(stdout: string): readonly HanaBinding[] {
  const jsonText = extractVcapSection(stdout);
  let vcap: unknown;
  try {
    vcap = JSON.parse(jsonText);
  } catch {
    throw new Error("VCAP_SERVICES is not valid JSON");
  }
  if (!isRecord(vcap)) {throw new Error("VCAP_SERVICES must be an object");}

  const hana = vcap["hana"];
  if (hana === undefined) {return [];}
  if (!Array.isArray(hana)) {throw new Error("VCAP_SERVICES.hana must be an array when present");}

  return hana.map((b: unknown): HanaBinding => {
    if (!isRecord(b)) {throw new Error("HANA binding must be an object");}
    const name = typeof b["name"] === "string" ? b["name"] : undefined;
    return {
      ...(name ? { name } : {}),
      credentials: mapCreds(b["credentials"]),
    };
  });
}

/**
 * Professional classification: only re-auth for real session/unauth problems.
 */
export function classifyCfError(stderr: string | undefined = "", stdout: string | undefined = ""): {
  readonly isAuthError: boolean;
  readonly reason: string;
} {
  const text = `${stderr} ${stdout}`.toLowerCase();
  if (
    text.includes("not logged in") ||
    text.includes("unauthorized") ||
    text.includes("forbidden") ||
    text.includes("credentials were rejected") ||
    text.includes("authentication failed") ||
    text.includes("cf auth") ||
    text.includes("token") ||
    text.includes("expired") ||
    text.includes("session")
  ) {
    return { isAuthError: true, reason: "auth/session issue" };
  }
  return { isAuthError: false, reason: "" };
}
