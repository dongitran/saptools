import { CfHanaError } from "./errors.js";
import type { ConnectOptions, DbUserRole, QueryOptions } from "./types.js";

/** The longest delay a Node.js timer holds; a longer one fires at once, with a TimeoutOverflowWarning. */
export const MAX_TIMEOUT_MS = 2_147_483_647;
/** The row cap fetches one row more than it returns, and that count must stay a safe integer. */
export const MAX_AUTO_LIMIT = Number.MAX_SAFE_INTEGER - 1;

const ROLES: ReadonlySet<unknown> = new Set<DbUserRole>(["runtime", "hdi"]);
const BOOLEAN_CONNECT_OPTIONS = ["readOnly", "allowDestructive", "refresh", "tunnel", "refreshTunnel"] as const;
const TIMEOUT_RULE = `a whole number from 1 to ${String(MAX_TIMEOUT_MS)}`;
const NON_NEGATIVE_RULE = "zero or a positive whole number";

function configError(message: string): CfHanaError {
  return new CfHanaError("CONFIG", message);
}

/** A received value as an error message shows it: text quoted, objects by kind only. */
function shown(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") {
    return `${String(value)}n`;
  }
  if (typeof value === "function") {
    return "a function";
  }
  if (Array.isArray(value)) {
    return "an array";
  }
  return typeof value === "object" && value !== null ? "an object" : String(value);
}

/** Only the kind of a value that may be a secret, so the error never repeats it. */
function kindOf(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "object") {
    return Array.isArray(value) ? "an array" : "an object";
  }
  return `a ${typeof value}`;
}

function isOptionsObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldOf(options: object, name: string): unknown {
  return Reflect.get(options, name);
}

function assertWholeNumber(name: string, value: unknown, range: { min: number; max: number; rule: string }): void {
  if (value === undefined) {
    return;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= range.min && value <= range.max) {
    return;
  }
  throw configError(`${name} must be ${range.rule}; received ${shown(value)}`);
}

/** A timeout a Node.js timer can hold: refused rather than letting every statement fail at once. */
export function assertTimeout(name: string, value: unknown): void {
  assertWholeNumber(name, value, { min: 1, max: MAX_TIMEOUT_MS, rule: TIMEOUT_RULE });
}

function assertBoolean(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw configError(`${name} must be true or false; received ${shown(value)}`);
  }
}

function assertString(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== "string") {
    throw configError(`${name} must be a string; received ${shown(value)}`);
  }
}

function assertSecretString(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== "string") {
    throw configError(`${name} must be a string; received ${kindOf(value)}`);
  }
}

function assertRole(value: unknown): void {
  if (value !== undefined && !ROLES.has(value)) {
    throw configError(`role must be "runtime" or "hdi"; received ${shown(value)}`);
  }
}

/** `false` turns the cap off; any other value must be a row count the capped fetch can still count past. */
export function assertValidAutoLimit(value: unknown): void {
  if (value === false) {
    return;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_AUTO_LIMIT) {
    throw configError(
      `autoLimit must be a whole number from 1 to ${String(MAX_AUTO_LIMIT)}; received ${shown(value)}`,
    );
  }
}

/** The fields of a pool options object; whatever else it holds is ignored. */
export function assertPoolFields(pool: object): void {
  assertWholeNumber("pool.max", fieldOf(pool, "max"), {
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
    rule: "a positive whole number",
  });
  assertWholeNumber("pool.idleTimeoutMs", fieldOf(pool, "idleTimeoutMs"), {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    rule: NON_NEGATIVE_RULE,
  });
  assertTimeout("pool.acquireTimeoutMs", fieldOf(pool, "acquireTimeoutMs"));
}

function assertPoolOption(pool: unknown): void {
  if (pool === undefined || pool === false) {
    return;
  }
  if (!isOptionsObject(pool)) {
    throw configError(`pool must be false or an object of pool options; received ${shown(pool)}`);
  }
  assertPoolFields(pool);
}

function assertConnectOptions(options: unknown): asserts options is ConnectOptions {
  if (!isOptionsObject(options)) {
    throw configError(`Connect options must be an object; received ${shown(options)}`);
  }
  assertRole(fieldOf(options, "role"));
  assertString("bindingName", fieldOf(options, "bindingName"));
  assertWholeNumber("bindingIndex", fieldOf(options, "bindingIndex"), {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    rule: NON_NEGATIVE_RULE,
  });
  for (const name of BOOLEAN_CONNECT_OPTIONS) {
    assertBoolean(name, fieldOf(options, name));
  }
  const autoLimit = fieldOf(options, "autoLimit");
  if (autoLimit !== undefined) {
    assertValidAutoLimit(autoLimit);
  }
  assertTimeout("queryTimeoutMs", fieldOf(options, "queryTimeoutMs"));
  assertTimeout("connectTimeoutMs", fieldOf(options, "connectTimeoutMs"));
  assertSecretString("email", fieldOf(options, "email"));
  assertSecretString("password", fieldOf(options, "password"));
  assertPoolOption(fieldOf(options, "pool"));
  const onTunnelStatus = fieldOf(options, "onTunnelStatus");
  if (onTunnelStatus !== undefined && typeof onTunnelStatus !== "function") {
    throw configError(`onTunnelStatus must be a function; received ${shown(onTunnelStatus)}`);
  }
}

function assertQueryOptions(options: unknown): asserts options is QueryOptions {
  if (!isOptionsObject(options)) {
    throw configError(`Query options must be an object; received ${shown(options)}`);
  }
  assertTimeout("timeoutMs", fieldOf(options, "timeoutMs"));
  const autoLimit = fieldOf(options, "autoLimit");
  if (autoLimit !== undefined) {
    assertValidAutoLimit(autoLimit);
  }
  assertBoolean("allowDestructive", fieldOf(options, "allowDestructive"));
}

/** The app selector as a JavaScript caller may pass it, refused before any Cloud Foundry lookup. */
export function assertSelector(selector: unknown): asserts selector is string {
  if (typeof selector !== "string") {
    throw configError(
      `App selector must be a string: region/org/space/app or a bare app name; received ${shown(selector)}`,
    );
  }
}

/** `connect()` options as a JavaScript caller may pass them; `null` and `undefined` mean none. */
export function validateConnectOptions(options: unknown): ConnectOptions {
  if (options === undefined || options === null) {
    return {};
  }
  assertConnectOptions(options);
  return options;
}

/** Per-statement options as a JavaScript caller may pass them; `null` and `undefined` mean none. */
export function validateQueryOptions(options: unknown): QueryOptions {
  if (options === undefined || options === null) {
    return {};
  }
  assertQueryOptions(options);
  return options;
}
