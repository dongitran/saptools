import process from "node:process";

import { getPossibleBreakpoints, removeBreakpoint } from "../../inspector/breakpoints.js";
import { toBreakLocations } from "../../inspector/conversions.js";
import type { InspectorSession } from "../../inspector/types.js";
import { buildBreakpointUrlRegex, compileUrlRegex, parseBreakpointSpec } from "../../pathMapper.js";
import { CfInspectorError } from "../../types.js";
import type { BreakLocation, InspectorIsolate, ScriptInfo } from "../../types.js";
import type { CheckBreakpointCommandOptions } from "../commandTypes.js";
import { writeJson } from "../output.js";
import { withTerminationSignal } from "../signals.js";
import { resolveTargetWithCurrentCfTarget, withSessions } from "../target.js";
import { parseRemoteRootOption, warnOnWaitingTarget } from "../warnings.js";

interface ScriptBreakpointCheck {
  readonly isolate: InspectorIsolate;
  readonly scriptId: string;
  readonly url: string;
  readonly locations: readonly BreakLocation[];
  /** When the line has no break location: the line a breakpoint there binds to instead. */
  readonly movedTo?: number;
  /** Why this script could not be checked. */
  readonly error?: string;
}

interface BreakpointCheckResult {
  readonly file: string;
  readonly line: number;
  readonly status: "breakable" | "unbreakable" | "script-not-loaded";
  readonly scripts: readonly ScriptBreakpointCheck[];
}

export async function handleCheckBreakpoint(
  opts: CheckBreakpointCommandOptions,
): Promise<void> {
  const target = await resolveTargetWithCurrentCfTarget(opts);
  const location = parseBreakpointSpec(opts.bp);
  const remoteRoot = parseRemoteRootOption(opts.remoteRoot);
  const urlRegex = buildBreakpointUrlRegex({ file: location.file, remoteRoot });
  const matcher = compileScriptMatcher(urlRegex);
  const result = await withTerminationSignal(async (signal) => await withSessions(
    target,
    async (group): Promise<BreakpointCheckResult> => {
      warnOnWaitingTarget(group.list());
      const checks = (await Promise.all(group.list().map(async (session) =>
        await checkSession(session, matcher, location.line))))
        .flat();
      const firstError = checks[0]?.error;
      if (firstError !== undefined && checks.every((check) => check.error !== undefined)) {
        throw new CfInspectorError(
          "CDP_REQUEST_FAILED",
          `Could not check ${location.file}:${location.line.toString()}: ${firstError}`,
        );
      }
      const status = checks.length === 0
        ? "script-not-loaded"
        : (checks.some((check) => check.locations.length > 0) ? "breakable" : "unbreakable");
      return { file: location.file, line: location.line, status, scripts: checks };
    },
    undefined,
    signal,
  ));
  if (opts.json) {
    writeJson(result);
    return;
  }
  writeHumanCheck(result);
}

async function checkSession(
  session: InspectorSession,
  matcher: RegExp,
  requestedLine: number,
): Promise<readonly ScriptBreakpointCheck[]> {
  const zeroBasedLine = requestedLine - 1;
  const scripts = [...session.scripts.values()].filter((script) => matcher.test(script.url));
  const listings = await Promise.all(scripts.map(async (script) => await listLineLocations(session, script, zeroBasedLine)));
  // One probe per URL: it binds in every script of that URL at once, and a
  // second probe of the same URL and line would be refused as a duplicate.
  const urlsToProbe = [...new Set(listings.filter((listing) => listing.locations.length === 0)
    .map((listing) => listing.script.url))];
  const probes = new Map(await Promise.all(urlsToProbe.map(async (url) =>
    [url, await probeBinding(session, url, zeroBasedLine)] as const)));
  return listings.map((listing) => toScriptCheck(session, listing, probes.get(listing.script.url), zeroBasedLine));
}

interface LineListing {
  readonly script: ScriptInfo;
  readonly locations: readonly BreakLocation[];
  /** Set when V8 could not list the locations of this script. */
  readonly error?: unknown;
}

async function listLineLocations(
  session: InspectorSession,
  script: ScriptInfo,
  zeroBasedLine: number,
): Promise<LineListing> {
  try {
    const locations = await getPossibleBreakpoints(session, {
      start: { scriptId: script.scriptId, lineNumber: zeroBasedLine, columnNumber: 0 },
      end: { scriptId: script.scriptId, lineNumber: zeroBasedLine + 1, columnNumber: 0 },
    });
    return { script, locations: locations.filter((candidate) => candidate.lineNumber === zeroBasedLine) };
  } catch (error: unknown) {
    // A lost connection fails the command as itself, not as a check failure.
    if (session.client.isClosed) {
      throw error;
    }
    // V8 cannot list break locations in some scripts, such as Node's own
    // `node:internal/*` modules, although breakpoints bind there.
    return { script, locations: [], error };
  }
}

type ProbeOutcome = { readonly bound: readonly BreakLocation[] } | { readonly error: unknown };

function toScriptCheck(
  session: InspectorSession,
  listing: LineListing,
  probe: ProbeOutcome | undefined,
  zeroBasedLine: number,
): ScriptBreakpointCheck {
  const { script } = listing;
  const checked = { isolate: session.isolate ?? { kind: "main" }, scriptId: script.scriptId, url: script.url };
  if (listing.locations.length > 0) {
    return { ...checked, locations: listing.locations };
  }
  if (probe === undefined || "error" in probe) {
    // Without a listing either, this script could not be checked at all.
    return listing.error === undefined
      ? { ...checked, locations: [] }
      : { ...checked, locations: [], error: errorMessage(listing.error) };
  }
  const bound = probe.bound.filter((location) => location.scriptId === script.scriptId);
  const onLine = bound.filter((location) => location.lineNumber === zeroBasedLine);
  const movedTo = bound[0]?.lineNumber;
  if (onLine.length > 0 || movedTo === undefined) {
    return { ...checked, locations: onLine };
  }
  return { ...checked, locations: [], movedTo: movedTo + 1 };
}

/**
 * Where V8 binds a breakpoint set on this line: on a line without code it
 * moves the breakpoint to a nearby statement. The probe's condition is
 * `false`, so it never pauses the target, and it is removed at once.
 */
async function probeBinding(
  session: InspectorSession,
  url: string,
  zeroBasedLine: number,
): Promise<ProbeOutcome> {
  try {
    const result = await session.client.send<{ readonly breakpointId?: unknown; readonly locations?: unknown }>(
      "Debugger.setBreakpointByUrl",
      { url, lineNumber: zeroBasedLine, condition: "false" },
    );
    if (typeof result.breakpointId === "string") {
      try {
        await removeBreakpoint(session, result.breakpointId);
      } catch {
        // Harmless: the probe never pauses, and V8 drops it with the session.
      }
    }
    return { bound: toBreakLocations(result.locations) };
  } catch (error: unknown) {
    if (session.client.isClosed) {
      throw error;
    }
    return { error };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeHumanCheck(result: BreakpointCheckResult): void {
  if (result.status === "script-not-loaded") {
    process.stdout.write(
      `${result.file}:${result.line.toString()} does not match any loaded script. ` +
        "Run list-scripts and check --remote-root/path mapping, or trigger lazy module loading first.\n",
    );
    return;
  }
  if (result.status === "unbreakable") {
    process.stdout.write(
      `${result.file}:${result.line.toString()} matches a loaded script, but this exact line has no breakable location. Try a neighboring executable line.\n`,
    );
  } else {
    process.stdout.write(`${result.file}:${result.line.toString()} is breakable:\n`);
  }
  for (const script of result.scripts) {
    const isolate = script.isolate.kind === "main" ? "main" : `worker ${script.isolate.workerId}`;
    for (const location of script.locations) {
      process.stdout.write(
        `  ${isolate}\t${script.url}\tline ${(location.lineNumber + 1).toString()}:` +
          `${((location.columnNumber ?? 0) + 1).toString()}\n`,
      );
    }
    if (script.movedTo !== undefined) {
      process.stdout.write(`  ${isolate}\t${script.url}\ta breakpoint here binds at line ${script.movedTo.toString()}\n`);
    }
    if (script.error !== undefined) {
      process.stdout.write(`  ${isolate}\t${script.url}\tcould not be checked: ${script.error}\n`);
    }
  }
}

/**
 * Compiles a breakpoint urlRegex the way V8 does for `setBreakpointByUrl`:
 * without flags. With the unicode flag, patterns V8 accepts, such as `\-`,
 * would fail here and the two would disagree on which scripts match.
 */
function compileScriptMatcher(urlRegex: string): RegExp {
  return compileUrlRegex(urlRegex);
}

export const internalsForTesting = { checkSession, compileScriptMatcher };
