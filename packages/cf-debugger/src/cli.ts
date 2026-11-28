#!/usr/bin/env node

import nodeProcess from "node:process";

import { attachSelfUpdate, registerSelfUpdateCommand } from "@saptools/core";
import { Command } from "commander";

import {
  CLEANUP_FAILURE_EXIT_CODE,
  CleanupFailureError,
  cliErrorExitCode,
  describeCliError,
  describeStopFailure,
  hasTunnelTerminationFailure,
  stopAllExitCode,
} from "./cli-errors.js";
import {
  parseOptionalInteger,
  parseSeconds,
  readRequiredOption,
} from "./cli-input.js";
import {
  mergeSelector,
  resolveOptionalSessionKey,
  resolveSessionKey,
  validateKeyOptions,
} from "./cli-scope.js";
import { DEFAULT_NODE_INSPECTOR_PORT } from "./cloud-foundry/node-process.js";
import { MAX_STARTUP_TIMEOUT_MS } from "./debug-session/constants.js";
import { runDoctor } from "./debug-session/doctor.js";
import { getDebuggerHandleTunnelError } from "./debug-session/lifecycle.js";
import { startDebuggerWithinDeadline } from "./debug-session/start.js";
import {
  createStartupDeadline,
  remainingStartupMs,
  resolveStartupTimeoutMs,
  startupTimeoutError,
} from "./debug-session/startup-deadline.js";
import {
  getSession,
  listSessions,
  stopAllDebuggers,
  stopDebugger,
} from "./debugger.js";
import { readPackageVersion } from "./package-version.js";
import { validateApiEndpointOverride } from "./regions.js";
import { parseRestartEnvironment } from "./restart-policy.js";
import type {
  DebuggerHandle,
  ResolvedSessionKey,
  SessionStatus,
  StartDebuggerOptions,
} from "./types.js";
import { CfDebuggerError } from "./types.js";

interface TargetCommandOptions {
  readonly process?: string;
  readonly instance?: string;
  readonly nodePid?: string;
  readonly apiEndpoint?: string;
}

interface StartCommandOptions extends TargetCommandOptions {
  readonly region?: string;
  readonly org?: string;
  readonly space?: string;
  readonly app?: string;
  readonly port?: string;
  readonly remotePort?: string;
  readonly timeout?: string;
  readonly startupTimeout?: string;
  readonly allowSshEnableRestart?: boolean;
  readonly sshEnableRestart?: boolean;
  readonly verbose?: boolean;
}

interface StopCommandOptions extends TargetCommandOptions {
  readonly region?: string;
  readonly org?: string;
  readonly space?: string;
  readonly app?: string;
  readonly sessionId?: string;
  readonly all?: boolean;
  readonly force?: boolean;
}

type StatusCommandOptions = Omit<StopCommandOptions, "all" | "force">;
const STOP_SCOPE_OPTION_NAMES = [
  "apiEndpoint",
  "app",
  "instance",
  "nodePid",
  "org",
  "process",
  "region",
  "sessionId",
  "space",
] as const;

function logStatus(verbose: boolean, status: SessionStatus, message?: string): void {
  if (!verbose) {
    return;
  }
  const suffix = message === undefined ? "" : `: ${message}`;
  nodeProcess.stdout.write(`[cf-debugger] ${status}${suffix}\n`);
}

interface StartupAbort {
  readonly signal: AbortSignal;
  requestedExitCode(): number | undefined;
  dispose(): void;
}

// Each stops the session in order and exits 128 + signal. Without SIGHUP, closing the terminal
// would kill the controller outright and leave the detached tunnel forwarding with nobody to stop
// it. `nohup` does not change this: Node resets inherited signal dispositions at startup.
const STOP_SIGNALS = [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const;

// A hung-up terminal or a reader that went away can no longer be written to; a failed progress
// write must not end the session before its cleanup runs.
function ignoreClosedOutput(): void {
  const ignore = (): void => undefined;
  nodeProcess.stdout.on("error", ignore);
  nodeProcess.stderr.on("error", ignore);
}

function startupAbort(app: string): StartupAbort {
  const controller = new AbortController();
  let requestedExitCode: number | undefined;
  const listeners = STOP_SIGNALS.map(([signal, exitCode]) => {
    const listener = (): void => {
      if (requestedExitCode !== undefined) {
        return;
      }
      requestedExitCode = exitCode;
      controller.abort();
      nodeProcess.stderr.write(`\nAborting startup for ${app}...\n`);
    };
    nodeProcess.on(signal, listener);
    return [signal, listener] as const;
  });
  return {
    signal: controller.signal,
    requestedExitCode: (): number | undefined => requestedExitCode,
    dispose: (): void => {
      for (const [signal, listener] of listeners) {
        nodeProcess.off(signal, listener);
      }
    },
  };
}

function writeReady(
  app: string,
  key: ResolvedSessionKey,
  handle: DebuggerHandle,
): void {
  nodeProcess.stdout.write(
    `Debugger ready for ${app} (${key.region}/${key.org}/${key.space}).\n` +
      `  Process:     ${key.process}\n` +
      `  Instance:    ${key.instance.toString()}\n` +
      `  Local port:  ${handle.session.localPort.toString()}\n` +
      `  Remote port: ${handle.session.remotePort.toString()}\n` +
      `  Session id:  ${handle.session.sessionId}\n` +
      `  Tunnel PID:  ${handle.session.pid.toString()}\n` +
      `  Node PID:    ${handle.session.remoteNodePid?.toString() ?? "unknown"}\n` +
      "Press Ctrl+C to stop.\n",
  );
}

function writeCleanupError(error: unknown): void {
  nodeProcess.stderr.write(describeStopFailure(error));
}

async function waitForHandle(
  app: string,
  key: ResolvedSessionKey,
  handle: DebuggerHandle,
  startup: StartupAbort,
): Promise<void> {
  let pendingDispose: Promise<void> | undefined;
  let requestedExitCode: number | undefined;
  const dispose = (): Promise<void> => {
    pendingDispose ??= (async (): Promise<void> => {
      nodeProcess.stdout.write(`\nStopping debugger for ${app}...\n`);
      await handle.dispose();
    })();
    return pendingDispose;
  };
  const stop = (exitCode: number) => (): void => {
    // The first stop signal decides the exit status, as during startup.
    requestedExitCode ??= exitCode;
    void dispose()
      .catch((error: unknown) => {
        writeCleanupError(error);
        nodeProcess.exit(CLEANUP_FAILURE_EXIT_CODE);
      });
  };
  for (const [signal, exitCode] of STOP_SIGNALS) {
    nodeProcess.on(signal, stop(exitCode));
  }
  startup.dispose();
  // A stop signal that arrived while the ready state was being written did not abort startup;
  // stop the session now instead of leaving it running after its terminal is gone.
  const pendingStop = startup.requestedExitCode();
  if (pendingStop === undefined) {
    writeReady(app, key, handle);
  } else {
    stop(pendingStop)();
  }
  const code = await handle.waitForExit();
  const tunnelError = getDebuggerHandleTunnelError(handle);
  if (tunnelError !== undefined) {
    nodeProcess.stderr.write(
      `Error [${tunnelError.code}]: ${tunnelError.message}\n`,
    );
    if (tunnelError.stderr !== undefined && tunnelError.stderr.trim().length > 0) {
      nodeProcess.stderr.write(`[cf-debugger transport]\n${tunnelError.stderr.trim()}\n`);
    }
  }
  try {
    await dispose();
  } catch (error: unknown) {
    writeCleanupError(error);
    nodeProcess.exit(CLEANUP_FAILURE_EXIT_CODE);
  }
  nodeProcess.exit(requestedExitCode ?? code ?? 0);
}

function buildStartOptions(
  options: StartCommandOptions,
  key: ResolvedSessionKey,
  app: string,
  signal: AbortSignal,
  startupTimeoutMs: number,
): StartDebuggerOptions {
  const preferredPort = parseOptionalInteger(options.port, "--port", 1, 65_535);
  const remotePort = parseOptionalInteger(options.remotePort, "--remote-port", 1, 65_535);
  const nodePid = parseOptionalInteger(options.nodePid, "--node-pid", 1);
  const tunnelReadyTimeoutMs = parseSeconds(options.timeout, "--timeout");
  const restartEnvironment = parseRestartEnvironment(
    nodeProcess.env["CF_DEBUGGER_ALLOW_RESTART"],
  );
  const allowSshEnableRestart =
    options.sshEnableRestart !== false &&
    restartEnvironment !== "forbid" &&
    (options.allowSshEnableRestart === true || restartEnvironment === "allow");
  return {
    region: key.region,
    org: key.org,
    space: key.space,
    app,
    process: key.process,
    instance: key.instance,
    signal,
    allowSshEnableRestart,
    ...(options.apiEndpoint === undefined ? {} : { apiEndpoint: options.apiEndpoint }),
    ...(preferredPort === undefined ? {} : { preferredPort }),
    ...(remotePort === undefined ? {} : { remotePort }),
    ...(nodePid === undefined ? {} : { nodePid }),
    ...(tunnelReadyTimeoutMs === undefined ? {} : { tunnelReadyTimeoutMs }),
    startupTimeoutMs,
  };
}

function deadlineTimedOut(
  deadline: ReturnType<typeof createStartupDeadline>,
): boolean {
  return remainingStartupMs(deadline.expiresAt) === 0 ||
    (
      deadline.signal.reason instanceof CfDebuggerError &&
      deadline.signal.reason.code === "STARTUP_TIMEOUT"
    );
}

// stop and status select by --api-endpoint, so they check it as start does: a value start rejects
// matches no session, and an accepted one is compared in its canonical form.
function validateEndpointOption<T extends { readonly apiEndpoint?: string }>(options: T): T {
  return options.apiEndpoint === undefined
    ? options
    : {
        ...options,
        apiEndpoint: validateApiEndpointOverride(options.apiEndpoint),
      };
}

function isStartupTimeout(error: unknown): boolean {
  return error instanceof CfDebuggerError && error.code === "STARTUP_TIMEOUT";
}

// After the deadline, the timeout is the startup error to report; an incomplete cleanup still
// keeps its own steps (and exit 70) instead of being replaced.
function asStartupTimeout(error: unknown, timeout: CfDebuggerError): unknown {
  if (error instanceof CleanupFailureError) {
    const errors: readonly unknown[] = error.errors;
    const [original, ...cleanup] = errors;
    return isStartupTimeout(original) ? error : new CleanupFailureError([timeout, ...cleanup], error.cause);
  }
  return isStartupTimeout(error) ? error : timeout;
}

async function handleStart(
  selector: string | undefined,
  rawOptions: StartCommandOptions,
): Promise<void> {
  // `start ... | head -1` closes stdout early; that must never stop the session from cleaning up.
  ignoreClosedOutput();
  const options = validateEndpointOption(mergeSelector(selector, rawOptions));
  const app = readRequiredOption(options.app, "--app or selector");
  const verbose = options.verbose ?? false;
  const startupTimeoutMs = resolveStartupTimeoutMs(
    parseSeconds(options.startupTimeout, "--startup-timeout", MAX_STARTUP_TIMEOUT_MS / 1000),
  );
  const abort = startupAbort(app);
  const deadline = createStartupDeadline(startupTimeoutMs, abort.signal);
  let handle;
  let phase = "current CF target discovery";
  let key: ResolvedSessionKey;
  try {
    key = await resolveSessionKey({ ...options, app }, deadline.signal);
    if (deadlineTimedOut(deadline)) {
      throw startupTimeoutError(startupTimeoutMs, phase);
    }
    phase = "startup";
    handle = await startDebuggerWithinDeadline({
      ...buildStartOptions(options, key, app, deadline.signal, startupTimeoutMs),
      verbose,
      onStatus: (status, message): void => {
        logStatus(verbose, status, message);
      },
    }, deadline);
  } catch (error: unknown) {
    const normalized = deadlineTimedOut(deadline)
      ? asStartupTimeout(error, startupTimeoutError(startupTimeoutMs, phase))
      : error;
    const exitCode = abort.requestedExitCode();
    if (exitCode !== undefined && typeof normalized === "object" && normalized !== null) {
      Reflect.set(normalized, "cliExitCode", exitCode);
    }
    abort.dispose();
    throw normalized;
  } finally {
    deadline.dispose();
  }
  // The startup listeners stay until waitForHandle has its own, so no signal meets a process
  // without one.
  await waitForHandle(app, key, handle, abort);
}

function writeStopResult(result: Awaited<ReturnType<typeof stopDebugger>>): void {
  if (result === undefined) {
    return;
  }
  if (result.warning !== undefined) {
    nodeProcess.stderr.write(`[cf-debugger] warning: ${result.warning}\n`);
  }
  if (result.pending) {
    nodeProcess.stdout.write(
      `Stop requested for session ${result.sessionId} (${result.app}, phase ${result.status}).\n`,
    );
  } else if (result.stale) {
    nodeProcess.stdout.write(
      `Removed ${result.forced ? "forced " : ""}stale session ${result.sessionId} ` +
        `(${result.app}, port ${result.localPort.toString()}).\n`,
    );
  } else {
    nodeProcess.stdout.write(
      `Stopped session ${result.sessionId} (${result.app}, port ${result.localPort.toString()}).\n`,
    );
  }
}

function rejectScopedStopAll(
  selector: string | undefined,
  options: StopCommandOptions,
  command: Command,
): void {
  if (
    options.all === true &&
    (
      selector !== undefined ||
      STOP_SCOPE_OPTION_NAMES.some((name) => command.getOptionValueSource(name) === "cli")
    )
  ) {
    throw new CfDebuggerError(
      "UNSAFE_INPUT",
      "--all cannot be combined with a selector, --session-id, or target selector options.",
    );
  }
}

async function handleStopAll(force: boolean): Promise<void> {
  const summary = await stopAllDebuggers(force);
  for (const outcome of summary.outcomes) {
    if (outcome.error === undefined) {
      writeStopResult(outcome.result);
    } else {
      const code = outcome.error instanceof CfDebuggerError ? ` [${outcome.error.code}]` : "";
      nodeProcess.stderr.write(
        `Failed ${outcome.sessionId} (${outcome.app})${code}: ${outcome.error.message}\n`,
      );
    }
  }
  nodeProcess.stdout.write(
    `Stop summary: ${summary.stopped.toString()} stopped, ${summary.forced.toString()} forced, ` +
      `${summary.stale.toString()} stale, ` +
      `${summary.pending.toString()} pending, ${summary.failed.toString()} failed.\n`,
  );
  const exitCode = stopAllExitCode(
    summary.outcomes.flatMap((outcome) =>
      outcome.error === undefined ? [] : [outcome.error]),
    summary.outcomes.some((outcome) => outcome.result?.homeRetained === true),
  );
  if (exitCode !== undefined) {
    nodeProcess.exitCode = exitCode;
  }
}

async function handleStop(
  selector: string | undefined,
  rawOptions: StopCommandOptions,
  command: Command,
): Promise<void> {
  rejectScopedStopAll(selector, rawOptions, command);
  const options = validateEndpointOption(mergeSelector(selector, rawOptions));
  if (options.all === true) {
    await handleStopAll(options.force === true);
    return;
  }
  // Beside --session-id a key selects nothing, so it is checked but never resolved against cf.
  let key: ResolvedSessionKey | undefined;
  if (options.sessionId === undefined) {
    key = await resolveOptionalSessionKey(options);
  } else {
    validateKeyOptions(options);
  }
  const result = await stopDebugger({
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(key === undefined ? {} : { key }),
    force: options.force === true,
  });
  if (result === undefined) {
    throw new CfDebuggerError(
      "SESSION_NOT_FOUND",
      "No matching session. Use `cf-debugger list` and pass --session-id or an exact key.",
    );
  }
  writeStopResult(result);
  // The session is gone, but its credential-bearing CF home may remain: report it like any other
  // incomplete cleanup.
  if (result.homeRetained === true) {
    nodeProcess.exitCode = CLEANUP_FAILURE_EXIT_CODE;
  }
}

async function handleList(): Promise<void> {
  nodeProcess.stdout.write(`${JSON.stringify(await listSessions(), null, 2)}\n`);
}

async function handleStatus(
  selector: string | undefined,
  rawOptions: StatusCommandOptions,
): Promise<void> {
  const options = validateEndpointOption(mergeSelector(selector, rawOptions));
  if (options.sessionId !== undefined) {
    // A key beside --session-id selects nothing, but is checked exactly as stop checks it.
    validateKeyOptions(options);
  }
  const session = options.sessionId === undefined
    ? await getSession(await resolveSessionKey(options))
    : (await listSessions()).find((candidate) => candidate.sessionId === options.sessionId);
  nodeProcess.stdout.write(`${JSON.stringify(session ?? null, null, 2)}\n`);
}

async function handleDoctor(cleanup: boolean): Promise<void> {
  const report = await runDoctor({ cleanup });
  nodeProcess.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

function registerStartCommand(program: Command): void {
  program
    .command("start")
    .description("Open a debug tunnel for one app")
    .argument("[selector]", "Optional <app> or <region>/<org>/<space>/<app>")
    .option("--region <key>", "CF region key (default: current cf target)")
    .option("--api-endpoint <url>", "Absolute HTTPS CF API endpoint override")
    .option("--org <name>", "CF org (default: current cf target)")
    .option("--space <name>", "CF space (default: current cf target)")
    .option("--app <name>", "CF app name")
    .option("--process <name>", "CF process name", "web")
    .option("-i, --instance <index>", "CF process instance", "0")
    .option("--node-pid <pid>", "Explicit remote Node.js PID")
    .option("--port <number>", "Preferred local port; a busy one falls back to a free port in 20000-20999")
    .option(
      "--remote-port <number>",
      "Port where cf-debugger looks for an existing remote inspector",
      DEFAULT_NODE_INSPECTOR_PORT.toString(),
    )
    .option("--timeout <seconds>", "Tunnel/inspector readiness timeout", "180")
    .option("--startup-timeout <seconds>", "Overall startup deadline (maximum 1800)", "300")
    .option(
      "--allow-ssh-enable-restart",
      "Allow app-level SSH enablement and an app restart (opt-in)",
    )
    .option(
      "--no-ssh-enable-restart",
      "Forbid app-level SSH enablement and restart, overriding flag/environment",
    )
    .option("--verbose", "Print status transitions and tunnel diagnostics", false)
    .action(async (selector: string | undefined, options: StartCommandOptions): Promise<void> => {
      await handleStart(selector, options);
    });
}

function addKeyOptions(command: Command): Command {
  return command
    .option("--region <key>", "CF region key; defaults to the current cf target")
    .option("--api-endpoint <url>", "API endpoint selector, checked like start and compared in canonical form")
    .option("--org <name>", "CF org; defaults to the current cf target")
    .option("--space <name>", "CF space; defaults to the current cf target")
    .option("--app <name>", "CF app name")
    .option("--process <name>", "CF process name", "web")
    .option("-i, --instance <index>", "CF process instance", "0")
    .option("--node-pid <pid>", "Exact remote Node PID selector");
}

function registerStopCommand(program: Command): void {
  addKeyOptions(
    program
      .command("stop")
      .description("Stop one session by exact key/id, or every session with --all")
      .argument("[selector]", "Optional <app> or <region>/<org>/<space>/<app>"),
  )
    .option("--session-id <id>", "Exact session ID selector")
    .option(
      "--all",
      "Attempt every active session; cannot be combined with session selectors",
      false,
    )
    .option(
      "--force",
      "Forget unverifiable state first; best-effort remove its exact owned CF home; " +
        "never signal an unverified process",
      false,
    )
    .action(
      async (
        selector: string | undefined,
        options: StopCommandOptions,
        command: Command,
      ): Promise<void> => {
        await handleStop(selector, options, command);
      },
    );
}

function registerReadCommands(program: Command): void {
  program
    .command("list")
    .description("Print every active debugger session as JSON, pruning stale records and their CF homes")
    .action(async (): Promise<void> => {
      await handleList();
    });
  addKeyOptions(
    program
      .command("status")
      .description("Print one exact session as JSON; null only when no session matches")
      .argument("[selector]", "Optional <app> or <region>/<org>/<space>/<app>"),
  )
    .option("--session-id <id>", "Exact session ID selector")
    .action(async (selector: string | undefined, options: StatusCommandOptions): Promise<void> => {
    await handleStatus(selector, options);
  });
  program
    .command("doctor")
    .description("Report session health, orphan homes/ports, temp files, and legacy credentials")
    .option("--cleanup", "Remove only safe orphan v2 homes and stale v2 temp/lock files", false)
    .action(async (options: { readonly cleanup?: boolean }): Promise<void> => {
      await handleDoctor(options.cleanup === true);
    });
}

export async function main(argv: readonly string[]): Promise<void> {
  const version = readPackageVersion();
  // Every command first checks npm (at most once an hour) and re-runs itself on a newer release; see `@saptools/core`.
  const selfUpdate = { packageName: "@saptools/cf-debugger", currentVersion: version, binName: "cf-debugger", envPrefix: "CF_DEBUGGER" };
  const program = new Command()
    .name("cf-debugger")
    .description("Open an SSH debug tunnel to a SAP BTP Cloud Foundry Node.js inspector")
    .version(version);
  attachSelfUpdate(program, selfUpdate);
  registerStartCommand(program);
  registerStopCommand(program);
  registerReadCommands(program);
  registerSelfUpdateCommand(program, selfUpdate);
  await program.parseAsync([...argv]);
}

function writeTopLevelError(error: unknown): void {
  if (error instanceof CfDebuggerError && error.code === "ABORTED") {
    nodeProcess.stderr.write(`Aborted: ${error.message}\n`);
    nodeProcess.exit(cliErrorExitCode(error));
  }
  if (error instanceof CfDebuggerError || error instanceof CleanupFailureError) {
    nodeProcess.stderr.write(describeCliError(error));
    nodeProcess.exit(cliErrorExitCode(error));
  }
  if (hasTunnelTerminationFailure(error)) {
    const message = error instanceof Error ? error.message : String(error);
    nodeProcess.stderr.write(`Error during cleanup: ${message}\n`);
    nodeProcess.exit(CLEANUP_FAILURE_EXIT_CODE);
  }
  const message = error instanceof Error ? error.message : String(error);
  nodeProcess.stderr.write(`Error: ${message}\n`);
  nodeProcess.exit(cliErrorExitCode(error));
}

try {
  await main(nodeProcess.argv);
} catch (error: unknown) {
  writeTopLevelError(error);
}
