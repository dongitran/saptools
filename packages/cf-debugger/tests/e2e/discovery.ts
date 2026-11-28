import { resolveApiEndpoint } from "../../src/regions.js";

import {
  cfExec,
  parseApps,
  parseOrgs,
  parseSpaces,
  withIsolatedCfHome,
} from "./helpers.js";

export interface DebugTarget {
  readonly regionKey: string;
  readonly apiEndpoint: string;
  readonly org: string;
  readonly space: string;
  readonly app: string;
}

const PIN_VARIABLES = [
  "CF_DEBUGGER_E2E_REGION",
  "CF_DEBUGGER_E2E_ORG",
  "CF_DEBUGGER_E2E_SPACE",
  "CF_DEBUGGER_E2E_APPS",
] as const;

interface ScoredTarget extends DebugTarget {
  readonly appState: string;
  readonly runningInstances: number;
}

function scoreTargets(
  regionKey: string,
  apiEndpoint: string,
  org: string,
  space: string,
  count: number,
  appsOutput: string,
): readonly ScoredTarget[] {
  const running = parseApps(appsOutput)
    .filter((app) => app.state === "started" && app.runningInstances > 0)
    .slice(0, count);

  return running.map((app) => ({
    regionKey,
    apiEndpoint,
    org,
    space,
    app: app.name,
    appState: app.state,
    runningInstances: app.runningInstances,
  }));
}

function namedRegions(): readonly string[] {
  return (process.env["CF_DEBUGGER_E2E_REGIONS"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** The skip reason of a live test whose targets nobody chose; see `liveTargetsChosen`. */
export const LIVE_TARGETS_NOT_CHOSEN =
  "live E2E targets not chosen: set CF_DEBUGGER_E2E_REGIONS, or pin CF_DEBUGGER_E2E_REGION/ORG/SPACE/APPS";

/**
 * Live tests signal the Node process of every app they use, so they run only on targets someone
 * chose: pinned ones, or the first running apps in the regions CF_DEBUGGER_E2E_REGIONS names.
 * Scanning every region would reach whichever landscape the credentials happen to see first.
 */
export function liveTargetsChosen(): boolean {
  return PIN_VARIABLES.some((name) => (process.env[name] ?? "").trim().length > 0) ||
    namedRegions().length > 0;
}

function configuredTargetInput(): {
  readonly regionKey: string;
  readonly org: string;
  readonly space: string;
  readonly apps: readonly string[];
} | undefined {
  // A blank pin is no pin, so it can neither target `cf target -o " "` nor complete a partial pin.
  const regionKey = process.env["CF_DEBUGGER_E2E_REGION"]?.trim();
  const org = process.env["CF_DEBUGGER_E2E_ORG"]?.trim();
  const space = process.env["CF_DEBUGGER_E2E_SPACE"]?.trim();
  const appsRaw = process.env["CF_DEBUGGER_E2E_APPS"];
  if (
    regionKey === undefined ||
    org === undefined ||
    space === undefined ||
    appsRaw === undefined
  ) {
    return undefined;
  }
  const apps = appsRaw
    .split(",")
    .map((app) => app.trim())
    .filter((app) => app.length > 0);
  if (regionKey === "" || org === "" || space === "" || apps.length === 0) {
    return undefined;
  }
  return { regionKey, org, space, apps };
}

async function loginTo(
  apiEndpoint: string,
  email: string,
  password: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await cfExec(["api", apiEndpoint], env, 45_000);
    // Credentials stay out of argv, where other local users and error messages could see them.
    await cfExec(["auth"], { ...env, CF_USERNAME: email, CF_PASSWORD: password }, 45_000);
    return true;
  } catch {
    return false;
  }
}

async function discoverTargetsInRegion(
  regionKey: string,
  apiEndpoint: string,
  email: string,
  password: string,
  count: number,
): Promise<readonly ScoredTarget[]> {
  return await withIsolatedCfHome(async ({ env }) => {
    const authenticated = await loginTo(apiEndpoint, email, password, env);
    if (!authenticated) {
      return [];
    }
    let orgs: readonly string[];
    try {
      const { stdout } = await cfExec(["orgs"], env);
      orgs = parseOrgs(stdout);
    } catch {
      return [];
    }

    for (const org of orgs) {
      let spaces: readonly string[];
      try {
        await cfExec(["target", "-o", org], env);
        const { stdout } = await cfExec(["spaces"], env);
        spaces = parseSpaces(stdout);
      } catch {
        continue;
      }

      for (const space of spaces) {
        try {
          await cfExec(["target", "-o", org, "-s", space], env);
          const { stdout } = await cfExec(["apps"], env);
          const targets = scoreTargets(regionKey, apiEndpoint, org, space, count, stdout);
          if (targets.length >= count) {
            return targets;
          }
        } catch {
          continue;
        }
      }
    }

    return [];
  });
}

async function discoverConfiguredTargets(
  email: string,
  password: string,
  count: number,
): Promise<readonly DebugTarget[]> {
  const configured = configuredTargetInput();
  if (configured === undefined) {
    return [];
  }

  const apiEndpoint = resolveApiEndpoint(configured.regionKey);
  return await withIsolatedCfHome(async ({ env }) => {
    const authenticated = await loginTo(apiEndpoint, email, password, env);
    if (!authenticated) {
      // A pinned run that cannot log in is a misconfiguration, not a reason to skip silently.
      throw new Error(`Could not log in to ${apiEndpoint} for the pinned live E2E targets.`);
    }

    try {
      await cfExec(["target", "-o", configured.org, "-s", configured.space], env);
      const { stdout } = await cfExec(["apps"], env);
      const running = parseApps(stdout).filter(
        (app) =>
          configured.apps.includes(app.name) &&
          app.state === "started" &&
          app.runningInstances > 0,
      );
      return running.slice(0, count).map((app) => ({
        regionKey: configured.regionKey,
        apiEndpoint,
        org: configured.org,
        space: configured.space,
        app: app.name,
      }));
    } catch {
      return [];
    }
  });
}

export async function discoverDebugTargets(
  email: string,
  password: string,
  count: number,
): Promise<readonly DebugTarget[]> {
  // Pinned targets are authoritative: falling back would signal Node processes in whatever
  // other org or space the credentials can reach.
  if (configuredTargetInput() !== undefined) {
    return await discoverConfiguredTargets(email, password, count);
  }
  if (PIN_VARIABLES.some((name) => (process.env[name] ?? "").trim().length > 0)) {
    throw new Error(
      `Set all of ${PIN_VARIABLES.join(", ")} (with at least one app name) to pin live E2E ` +
        "targets, or none of them.",
    );
  }

  for (const regionKey of namedRegions()) {
    const apiEndpoint = resolveApiEndpoint(regionKey);
    const targets = await discoverTargetsInRegion(regionKey, apiEndpoint, email, password, count);
    if (targets.length >= count) {
      return targets.map((target) => ({
        regionKey: target.regionKey,
        apiEndpoint: target.apiEndpoint,
        org: target.org,
        space: target.space,
        app: target.app,
      }));
    }
  }

  return [];
}

export async function discoverDebugTarget(
  email: string,
  password: string,
): Promise<DebugTarget | undefined> {
  const targets = await discoverDebugTargets(email, password, 1);
  const first = targets[0];
  return first;
}

export async function discoverTwoDebugTargets(
  email: string,
  password: string,
): Promise<readonly DebugTarget[]> {
  return await discoverDebugTargets(email, password, 2);
}

export async function discoverThreeDebugTargets(
  email: string,
  password: string,
): Promise<readonly DebugTarget[]> {
  return await discoverDebugTargets(email, password, 3);
}
