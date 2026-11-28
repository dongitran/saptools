import nodeProcess from "node:process";

import { readCurrentCfTarget, requireCurrentCfRegion } from "./cf.js";
import type { CurrentCfTargetReadOptions } from "./cf.js";
import {
  parseOptionalInteger,
  readOptionalScopeOption,
  readRequiredOption,
} from "./cli-input.js";
import { resolveNodeTarget } from "./cloud-foundry/node-process.js";
import { redactApiEndpoint, resolveApiEndpoint } from "./regions.js";
import type { ResolvedSessionKey } from "./types.js";
import { CfDebuggerError } from "./types.js";

/** The CLI options that select one session's CF target and remote Node process. */
export interface SessionKeyOptions {
  readonly region?: string;
  readonly org?: string;
  readonly space?: string;
  readonly app?: string;
  readonly process?: string;
  readonly instance?: string;
  readonly nodePid?: string;
  readonly apiEndpoint?: string;
}

interface ResolvedCfScope {
  readonly region: string;
  readonly org: string;
  readonly space: string;
}

export function mergeSelector<
  T extends { region?: string; org?: string; space?: string; app?: string },
>(selector: string | undefined, options: T): T {
  if (selector === undefined) {
    return options;
  }
  const parts = selector.split("/");
  if (parts.length === 1 && parts[0]?.length !== 0) {
    return { ...options, app: options.app ?? parts[0] };
  }
  if (parts.length === 4 && parts.every((part) => part.length > 0)) {
    return {
      ...options,
      region: options.region ?? parts[0],
      org: options.org ?? parts[1],
      space: options.space ?? parts[2],
      app: options.app ?? parts[3],
    };
  }
  throw new CfDebuggerError(
    "UNSAFE_INPUT",
    "Invalid app selector. Expected <app> or non-empty <region>/<org>/<space>/<app> segments.",
  );
}

function currentCfOptions(signal?: AbortSignal): CurrentCfTargetReadOptions | undefined {
  const command = nodeProcess.env["CF_DEBUGGER_CF_BIN"];
  if (command === undefined && signal === undefined) {
    return undefined;
  }
  return {
    ...(command === undefined ? {} : { command }),
    ...(signal === undefined ? {} : { signal }),
  };
}

function currentTargetReadError(error: unknown): CfDebuggerError {
  return new CfDebuggerError(
    "CF_TARGET_FAILED",
    "No current CF target. Run `cf target -o <org> -s <space>` or pass --region/--org/--space.",
    error instanceof Error ? error.message : String(error),
  );
}

function missingCurrentTargetError(): CfDebuggerError {
  return new CfDebuggerError(
    "CF_TARGET_FAILED",
    "No current CF target. Run `cf target -o <org> -s <space>` or pass --region/--org/--space.",
  );
}

function sameApiEndpoint(left: string, right: string): boolean {
  const normalize = (endpoint: string): string => endpoint.trim().replace(/\/+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}

async function resolveCfScope(
  region: string | undefined,
  org: string | undefined,
  space: string | undefined,
  apiEndpoint: string | undefined,
  signal?: AbortSignal,
): Promise<ResolvedCfScope> {
  if (region !== undefined && org !== undefined && space !== undefined) {
    return { region, org, space };
  }
  const current = await readCurrentCfTarget(currentCfOptions(signal)).catch((error: unknown) => {
    if (
      error instanceof CfDebuggerError &&
      (error.code === "ABORTED" || error.code === "STARTUP_TIMEOUT")
    ) {
      throw error;
    }
    throw currentTargetReadError(error);
  });
  if (current === undefined) {
    throw missingCurrentTargetError();
  }
  const resolvedRegion = region ?? requireCurrentCfRegion(current);
  const sessionEndpoint = apiEndpoint ?? resolveApiEndpoint(resolvedRegion);
  if (!sameApiEndpoint(sessionEndpoint, current.apiEndpoint)) {
    // Org and space names belong to one landscape; borrowing them for a session on another API
    // endpoint could target, and with restart permission restart, a same-named app elsewhere.
    // stop and status take --api-endpoint unvalidated as a selector, so neither side is echoed raw.
    throw new CfDebuggerError(
      "UNSAFE_INPUT",
      `The current cf target is on ${redactApiEndpoint(current.apiEndpoint)}, but this session uses ` +
        `${redactApiEndpoint(sessionEndpoint)}; pass --org and --space too, so they cannot come from ` +
        "another landscape.",
    );
  }
  return {
    region: resolvedRegion,
    org: org ?? current.org,
    space: space ?? current.space,
  };
}

export async function resolveSessionKey(
  options: SessionKeyOptions,
  signal?: AbortSignal,
): Promise<ResolvedSessionKey> {
  const app = readRequiredOption(options.app, "--app or selector");
  const region = readOptionalScopeOption(options.region, "--region");
  const org = readOptionalScopeOption(options.org, "--org");
  const space = readOptionalScopeOption(options.space, "--space");
  const nodePid = parseOptionalInteger(options.nodePid, "--node-pid", 1);
  const instance = parseOptionalInteger(options.instance, "--instance", 0);
  const target = resolveNodeTarget({
    ...(options.process === undefined ? {} : { process: options.process }),
    ...(instance === undefined ? {} : { instance }),
    ...(nodePid === undefined ? {} : { nodePid }),
  });
  const scope = await resolveCfScope(region, org, space, options.apiEndpoint, signal);
  return {
    ...scope,
    app,
    process: target.process,
    instance: target.instance,
    ...(options.apiEndpoint === undefined ? {} : { apiEndpoint: options.apiEndpoint }),
    ...(target.nodePid === undefined ? {} : { nodePid: target.nodePid }),
  };
}

/** Rejects an empty or padded --region, --org or --space and reports whether any was given. */
export function validateScopeOptions(options: SessionKeyOptions): boolean {
  return [
    readOptionalScopeOption(options.region, "--region"),
    readOptionalScopeOption(options.org, "--org"),
    readOptionalScopeOption(options.space, "--space"),
  ].some((value) => value !== undefined);
}

export async function resolveOptionalSessionKey(
  options: SessionKeyOptions,
): Promise<ResolvedSessionKey | undefined> {
  if (options.app === undefined) {
    // An empty or padded scope value is reported as such, even beside --session-id.
    if (validateScopeOptions(options)) {
      readRequiredOption(options.app, "--app or selector");
    }
    return undefined;
  }
  return await resolveSessionKey(options);
}
