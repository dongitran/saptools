import {
  cfEnableSsh,
  cfRestartApp,
  cfSshEnabled,
  cfSshOneShot,
  isSshDisabledError,
  isSshPermissionError,
  type CfExecContext,
  type SshEnablement,
} from "../cf.js";
import {
  buildNodeInspectorCommand,
  DEFAULT_NODE_INSPECTOR_PORT,
  parseNodeInspectorMarkers,
  type ResolvedNodeTarget,
} from "../cloud-foundry/node-process.js";
import type { ActiveSession, SessionStatus, StartDebuggerOptions } from "../types.js";
import { CfDebuggerError } from "../types.js";

import { shellQuoteForCommand } from "./doctor-legacy.js";

type SignalResult = Awaited<ReturnType<typeof cfSshOneShot>>;
type Transition = (
  status: SessionStatus,
  message?: string,
) => Promise<ActiveSession>;
type StatusEmitter = (status: SessionStatus, message?: string) => void;

export interface RemoteSignalInputs {
  readonly options: StartDebuggerOptions;
  readonly target: ResolvedNodeTarget;
  readonly context: CfExecContext;
  readonly transition: Transition;
  readonly emit: StatusEmitter;
  readonly warn: (message: string) => void;
}

function signalFailureDetail(result: SignalResult): string {
  if (result.timedOutAfterMs !== undefined) {
    return `timed out after ${(result.timedOutAfterMs / 1000).toString()}s`;
  }
  const stderr = result.stderr.trim();
  if (stderr.length > 0) {
    return stderr;
  }
  if (result.signal !== undefined) {
    return `terminated by signal ${result.signal}`;
  }
  return `exit code ${String(result.exitCode)}`;
}

function warnOnTruncatedStderr(
  inputs: RemoteSignalInputs,
  result: SignalResult,
): void {
  if (result.stderrTruncated) {
    inputs.warn(
      "Remote SSH stderr diagnostics were truncated; inspector marker parsing used complete stdout.",
    );
  }
}

function parseSignalResult(
  appName: string,
  remotePort: number,
  result: SignalResult,
): number {
  if (result.exitCode !== 0) {
    throw new CfDebuggerError(
      "USR1_SIGNAL_FAILED",
      `Failed to send SIGUSR1 to the Node.js process on ${appName}: ${signalFailureDetail(result)}`,
      result.stderr,
    );
  }
  if (result.stdoutTruncated) {
    throw new CfDebuggerError(
      "INSPECTOR_OUTPUT_TOO_LARGE",
      "Inspector startup stdout exceeded the configured capture limit.",
      result.stderr,
    );
  }
  return parseNodeInspectorMarkers(result.stdout, remotePort).remoteNodePid;
}

async function executeRemoteSignal(inputs: RemoteSignalInputs): Promise<SignalResult> {
  const { options, target, context } = inputs;
  return await cfSshOneShot(
    options.app,
    buildNodeInspectorCommand(target.nodePid, options.remotePort),
    { ...context, phase: "remote inspector signalling" },
    {
      process: target.process,
      instance: target.instance,
    },
  );
}

const SHELL_SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

function shellWord(value: string): string {
  return SHELL_SAFE_WORD.test(value) ? value : shellQuoteForCommand(value);
}

function manualEnableCommand(options: StartDebuggerOptions): string {
  const app = shellWord(options.app);
  return `\`cf enable-ssh ${app} && cf restart ${app}\``;
}

function restartRefusal(options: StartDebuggerOptions, stderr: string): CfDebuggerError {
  return new CfDebuggerError(
    "SSH_NOT_ENABLED",
    `SSH is disabled for ${options.app}. Re-run with --allow-ssh-enable-restart, or run ` +
      `${manualEnableCommand(options)} manually.`,
    stderr,
  );
}

function ensureRestartSafe(inputs: RemoteSignalInputs, stderr: string): void {
  if (inputs.options.allowSshEnableRestart !== true) {
    throw restartRefusal(inputs.options, stderr);
  }
  if (inputs.target.nodePid !== undefined) {
    throw new CfDebuggerError(
      "NODE_PID_RESTART_UNSAFE",
      `Cannot restart ${inputs.options.app} while targeting Node PID ` +
        `${inputs.target.nodePid.toString()}; restart manually and select its new PID.`,
      stderr,
    );
  }
}

async function probeSshEnablement(
  inputs: RemoteSignalInputs,
  phase: string,
): Promise<SshEnablement> {
  return await cfSshEnabled(inputs.options.app, { ...inputs.context, phase });
}

function rejectSshPolicy(
  options: StartDebuggerOptions,
  enablement: SshEnablement,
  stderr: string,
): void {
  if (enablement.disabledScope === "space") {
    throw new CfDebuggerError(
      "SSH_NOT_ENABLED",
      `SSH is disabled for space ${options.space}, so enabling SSH for ${options.app} or ` +
        "restarting it cannot help; no deployment change was made. A space or org manager can " +
        `allow it with \`cf allow-space-ssh ${shellWord(options.space)}\`.`,
      stderr,
    );
  }
  if (enablement.disabledScope === "global") {
    throw new CfDebuggerError(
      "SSH_NOT_ENABLED",
      `SSH is disabled for the whole Cloud Foundry platform, so enabling SSH for ${options.app} ` +
        "or restarting it cannot help; no deployment change was made.",
      stderr,
    );
  }
}

function requireAppLevelDisable(
  options: StartDebuggerOptions,
  enablement: SshEnablement,
  stderr: string,
): void {
  rejectSshPolicy(options, enablement, stderr);
  if (enablement.disabledScope === "app") {
    return;
  }
  // Only a probe that names the app itself rules out a space or platform policy (CF CLI v7+).
  throw new CfDebuggerError(
    "SSH_STATE_UNKNOWN",
    `cf ssh-enabled reported SSH as disabled for ${options.app} without naming whether the app, ` +
      "its space, or the platform disables it, so no deployment change was made. CF CLI v7+ names " +
      `that layer; otherwise check \`cf space-ssh-allowed ${shellWord(options.space)}\` and, if only ` +
      `the app flag is off, run ${manualEnableCommand(options)} manually.`,
    stderr,
  );
}

function sshPermissionDenied(
  options: StartDebuggerOptions,
  enablement: SshEnablement,
  stderr: string,
): CfDebuggerError {
  const detail = enablement.state === "enabled"
    ? "`cf ssh-enabled` reports SSH as enabled, so check that your user has the Space Developer " +
      `role in ${options.org}/${options.space}, or restart the app if SSH was enabled after it last started.`
    : "Its SSH state could not be verified with `cf ssh-enabled`; check your Space Developer role and " +
      "the app, space, and platform SSH settings.";
  return new CfDebuggerError(
    "SSH_PERMISSION_DENIED",
    `CF SSH permission was denied for ${options.app}. ${detail}`,
    stderr,
  );
}

async function enableAppSsh(
  inputs: RemoteSignalInputs,
  stderr: string,
  known?: SshEnablement,
): Promise<void> {
  ensureRestartSafe(inputs, stderr);
  const enablement = known ?? await probeSshEnablement(inputs, "checking app SSH state");
  if (enablement.state === "enabled") {
    throw new CfDebuggerError(
      "SSH_NOT_ENABLED",
      `SSH is already enabled for ${inputs.options.app}, so restarting it is not a remedy. ` +
        "Check space-level SSH policy and your Developer role.",
      stderr,
    );
  }
  if (enablement.state === "unknown") {
    throw new CfDebuggerError(
      "SSH_STATE_UNKNOWN",
      `Could not verify whether SSH is enabled for ${inputs.options.app}; no deployment change was made.`,
      stderr,
    );
  }
  requireAppLevelDisable(inputs.options, enablement, stderr);
  inputs.emit("ssh-enabling", "Enabling app-level SSH");
  await inputs.transition("ssh-enabling", "Enabling app-level SSH");
  await cfEnableSsh(
    inputs.options.app,
    { ...inputs.context, phase: "enabling app SSH" },
  );
  const confirmed = await probeSshEnablement(inputs, "confirming app SSH state");
  if (confirmed.state !== "enabled") {
    throw new CfDebuggerError(
      "SSH_STATE_UNKNOWN",
      `App-level SSH enablement for ${inputs.options.app} could not be confirmed; no restart was attempted.`,
    );
  }
}

async function enableAndRestart(
  inputs: RemoteSignalInputs,
  stderr: string,
  known?: SshEnablement,
): Promise<void> {
  await enableAppSsh(inputs, stderr, known);
  const { app, org, space } = inputs.options;
  inputs.warn(
    `Restarting app ${app} in ${org}/${space} so newly enabled SSH becomes active.`,
  );
  inputs.emit("ssh-restarting", "Restarting app so SSH becomes active");
  await inputs.transition("ssh-restarting", "Restarting app so SSH becomes active");
  await cfRestartApp(app, { ...inputs.context, phase: "restarting the app" });
}

async function retrySignal(inputs: RemoteSignalInputs): Promise<number> {
  inputs.emit("signaling");
  await inputs.transition("signaling");
  const result = await executeRemoteSignal(inputs);
  warnOnTruncatedStderr(inputs, result);
  if (result.exitCode !== 0) {
    throw new CfDebuggerError(
      "USR1_SIGNAL_FAILED",
      `Failed to signal ${inputs.options.app} after enabling SSH: ${signalFailureDetail(result)}`,
      result.stderr,
    );
  }
  return parseSignalResult(
    inputs.options.app,
    inputs.options.remotePort ?? DEFAULT_NODE_INSPECTOR_PORT,
    result,
  );
}

async function recoverSshAuthorizationFailure(
  inputs: RemoteSignalInputs,
  stderr: string,
): Promise<void> {
  // CF CLI v7+ reports an app whose own SSH flag is off with the same generic authorization
  // error as a missing space role, so the probed SSH state decides which failure this is.
  const enablement = await probeSshEnablement(inputs, "checking app SSH state");
  if (enablement.state !== "disabled") {
    throw sshPermissionDenied(inputs.options, enablement, stderr);
  }
  // Classify before the permission check so a policy or an unnamed layer never suggests the flag.
  requireAppLevelDisable(inputs.options, enablement, stderr);
  await enableAndRestart(inputs, stderr, enablement);
}

export async function signalRemoteNode(inputs: RemoteSignalInputs): Promise<number> {
  inputs.emit("signaling");
  await inputs.transition("signaling");
  const result = await executeRemoteSignal(inputs);
  warnOnTruncatedStderr(inputs, result);
  const remotePort = inputs.options.remotePort ?? DEFAULT_NODE_INSPECTOR_PORT;
  if (result.exitCode === 0) {
    return parseSignalResult(inputs.options.app, remotePort, result);
  }
  if (isSshPermissionError(result.stderr)) {
    await recoverSshAuthorizationFailure(inputs, result.stderr);
  } else if (isSshDisabledError(result.stderr)) {
    await enableAndRestart(inputs, result.stderr);
  } else {
    return parseSignalResult(inputs.options.app, remotePort, result);
  }
  return await retrySignal(inputs);
}
