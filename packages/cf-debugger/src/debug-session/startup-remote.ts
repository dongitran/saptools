import nodeProcess from "node:process";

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
import { shellWord } from "../shell-quote.js";
import type { ActiveSession, SessionStatus, StartDebuggerOptions } from "../types.js";
import { CfDebuggerError } from "../types.js";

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
  /** The CF API endpoint of this session, selected by copy-paste remediation commands. */
  readonly apiEndpoint: string;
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

function inTarget(inputs: RemoteSignalInputs, command: string): string {
  // cf-debugger uses its own CF_HOME, so the user's shell may be on another API, org, or space.
  // `cf api` alone logs the CLI out, so `cf login -a` selects all three before the command runs.
  const { org, space } = inputs.options;
  return `\`cf login -a ${shellWord(inputs.apiEndpoint)} -o ${shellWord(org)} -s ${shellWord(space)} ` +
    `&& ${command}\``;
}

function enableAndRestartCommand(inputs: RemoteSignalInputs): string {
  const app = shellWord(inputs.options.app);
  return inTarget(inputs, `cf enable-ssh ${app} && cf restart ${app}`);
}

function restartAdvice(inputs: RemoteSignalInputs): string {
  const manual = enableAndRestartCommand(inputs);
  if (nodeProcess.env["CF_DEBUGGER_ALLOW_RESTART"] === "0") {
    return `CF_DEBUGGER_ALLOW_RESTART=0 forbids automatic enablement; run ${manual} yourself.`;
  }
  if (inputs.target.nodePid !== undefined) {
    return "cf-debugger never restarts an app while targeting an explicit Node PID; run " +
      `${manual} yourself, then select the new Node PID.`;
  }
  return "Re-run with --allow-ssh-enable-restart (enabling SSH needs the Space Developer role), " +
    `or run ${manual} yourself.`;
}

function ensureRestartSafe(inputs: RemoteSignalInputs, stderr: string): void {
  if (inputs.options.allowSshEnableRestart !== true) {
    throw new CfDebuggerError(
      "SSH_NOT_ENABLED",
      `SSH is disabled for ${inputs.options.app}. ${restartAdvice(inputs)}`,
      stderr,
    );
  }
  if (inputs.target.nodePid !== undefined) {
    throw new CfDebuggerError(
      "NODE_PID_RESTART_UNSAFE",
      `Cannot restart ${inputs.options.app} while targeting Node PID ` +
        `${inputs.target.nodePid.toString()}; run ${enableAndRestartCommand(inputs)} yourself, ` +
        "then select the new Node PID.",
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

function probeDetail(enablement: SshEnablement): string {
  return enablement.detail === undefined ? "" : ` (${enablement.detail})`;
}

function rejectSshPolicy(
  inputs: RemoteSignalInputs,
  enablement: SshEnablement,
  stderr: string,
): void {
  const { app, space } = inputs.options;
  if (enablement.disabledScope === "space") {
    throw new CfDebuggerError(
      "SSH_POLICY_DISABLED",
      `SSH is disabled for space ${space}, so enabling SSH for ${app} or restarting it cannot ` +
        "help; no deployment change was made. A space or org manager can allow it with " +
        `${inTarget(inputs, `cf allow-space-ssh ${shellWord(space)}`)}.`,
      stderr,
    );
  }
  if (enablement.disabledScope === "global") {
    throw new CfDebuggerError(
      "SSH_POLICY_DISABLED",
      `SSH is disabled for the whole Cloud Foundry platform, so enabling SSH for ${app} or ` +
        "restarting it cannot help; no deployment change was made.",
      stderr,
    );
  }
}

function requireAppLevelDisable(
  inputs: RemoteSignalInputs,
  enablement: SshEnablement,
  stderr: string,
): void {
  rejectSshPolicy(inputs, enablement, stderr);
  if (enablement.disabledScope === "app") {
    return;
  }
  // Only a probe that names the app itself rules out a space or platform policy.
  const { app, space } = inputs.options;
  throw new CfDebuggerError(
    "SSH_STATE_UNKNOWN",
    `cf ssh-enabled reported SSH as disabled for ${app} without naming whether the app, its ` +
      "space, or the platform disables it, so no deployment change was made. Check the space " +
      `with ${inTarget(inputs, `cf space-ssh-allowed ${shellWord(space)}`)}; if it allows SSH, run ` +
      `\`cf enable-ssh ${shellWord(app)} && cf restart ${shellWord(app)}\` in that target yourself.`,
    stderr,
  );
}

function sshPermissionDenied(
  inputs: RemoteSignalInputs,
  enablement: SshEnablement,
  stderr: string,
): CfDebuggerError {
  const { app, org, space } = inputs.options;
  const detail = enablement.state === "enabled"
    ? "`cf ssh-enabled` reports SSH as enabled, so check that your user has the Space Developer " +
      `role in ${org}/${space} and that the space allows SSH (\`cf space-ssh-allowed ` +
      `${shellWord(space)}\`; older CLIs report only the app flag), or restart the app if SSH was ` +
      "enabled after it last started."
    : `Its SSH state could not be verified with \`cf ssh-enabled\`${probeDetail(enablement)}; check ` +
      "your Space Developer role and the app, space, and platform SSH settings.";
  return new CfDebuggerError(
    "SSH_PERMISSION_DENIED",
    `CF SSH permission was denied for ${app}. ${detail}`,
    stderr,
  );
}

function sshProbeContradiction(
  inputs: RemoteSignalInputs,
  enablement: SshEnablement,
  stderr: string,
): CfDebuggerError {
  const { app } = inputs.options;
  return enablement.state === "enabled"
    ? new CfDebuggerError(
      "SSH_NOT_ENABLED",
      `SSH is already enabled for ${app}, so restarting it is not a remedy. ` +
        "Check the space SSH policy and your Space Developer role.",
      stderr,
    )
    : new CfDebuggerError(
      "SSH_STATE_UNKNOWN",
      `Could not verify whether SSH is enabled for ${app}${probeDetail(enablement)}; ` +
        "no deployment change was made.",
      stderr,
    );
}

async function enableAndRestart(inputs: RemoteSignalInputs): Promise<void> {
  const { app, org, space } = inputs.options;
  inputs.emit("ssh-enabling", "Enabling app-level SSH");
  await inputs.transition("ssh-enabling", "Enabling app-level SSH");
  await cfEnableSsh(app, { ...inputs.context, phase: "enabling app SSH" });
  const confirmed = await probeSshEnablement(inputs, "confirming app SSH state");
  if (confirmed.state !== "enabled") {
    throw new CfDebuggerError(
      "SSH_STATE_UNKNOWN",
      `cf enable-ssh ran for ${app}, but cf ssh-enabled did not confirm SSH as enabled` +
        `${probeDetail(confirmed)}, so no restart was attempted; the app's SSH flag may now be on.`,
    );
  }
  inputs.warn(
    `Restarting app ${app} in ${org}/${space} so newly enabled SSH becomes active.`,
  );
  inputs.emit("ssh-restarting", "Restarting app so SSH becomes active");
  await inputs.transition("ssh-restarting", "Restarting app so SSH becomes active");
  await cfRestartApp(app, { ...inputs.context, phase: "restarting the app" });
}

async function recoverUnavailableSsh(
  inputs: RemoteSignalInputs,
  stderr: string,
  authorizationError: boolean,
): Promise<void> {
  // CF CLI v6.40+ and v7+ report an app whose own SSH flag is off with the same generic
  // authorization error as a missing space role, so the probed SSH state decides what this is.
  const enablement = await probeSshEnablement(inputs, "checking app SSH state");
  if (enablement.state !== "disabled") {
    throw authorizationError
      ? sshPermissionDenied(inputs, enablement, stderr)
      : sshProbeContradiction(inputs, enablement, stderr);
  }
  // Classify before the permission check so a policy or an unnamed layer never suggests the flag.
  requireAppLevelDisable(inputs, enablement, stderr);
  ensureRestartSafe(inputs, stderr);
  await enableAndRestart(inputs);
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

export async function signalRemoteNode(inputs: RemoteSignalInputs): Promise<number> {
  inputs.emit("signaling");
  await inputs.transition("signaling");
  const result = await executeRemoteSignal(inputs);
  warnOnTruncatedStderr(inputs, result);
  const remotePort = inputs.options.remotePort ?? DEFAULT_NODE_INSPECTOR_PORT;
  if (result.exitCode === 0) {
    return parseSignalResult(inputs.options.app, remotePort, result);
  }
  const authorizationError = isSshPermissionError(result.stderr);
  if (!authorizationError && !isSshDisabledError(result.stderr)) {
    return parseSignalResult(inputs.options.app, remotePort, result);
  }
  await recoverUnavailableSsh(inputs, result.stderr, authorizationError);
  return await retrySignal(inputs);
}
