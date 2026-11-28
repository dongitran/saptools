import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import nodeProcess from "node:process";

import { CfDebuggerError } from "../types.js";

const MAX_BUFFER = 16 * 1024 * 1024;
export const DEFAULT_CF_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_CF_OPERATION_TIMEOUT_MS = 300_000;
export const MUTATING_CF_ATTEMPT_TIMEOUT_MS = 180_000;
const MUTATION_DIAGNOSTIC_RESERVE_MS = 250;
const REDACTED_ARG = "<redacted>";
const DIAGNOSTIC_TEXT_LIMIT = 4_096;
const MAX_RETRY_DELAY_MS = 10_000;

export interface CfRetryStatus {
  readonly attempt: number;
  readonly command: string;
  readonly delayMs: number;
  readonly remainingMs: number;
}

export interface CfExecContext {
  readonly cfHome: string;
  readonly command?: string;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
  readonly startupTimeoutMs?: number;
  readonly phase?: string;
  readonly onRetry?: (status: CfRetryStatus) => void;
  readonly sensitiveValues?: readonly string[];
  readonly onTunnelOutput?: (stream: "stderr" | "stdout", text: string) => void;
}

export interface CfRunOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly sensitiveValues?: readonly string[];
  /** Maximum duration of one child execution. */
  readonly timeoutMs?: number;
  /** Overall budget when no startup deadline is supplied. */
  readonly retryBudgetMs?: number;
}

export interface CfCommand {
  readonly args: readonly string[];
  readonly retryPolicy: "mutation" | "retry-transient";
}

interface CfFailureDetails {
  readonly code: string | undefined;
  readonly killed: boolean;
  readonly message: string;
  readonly stderr: string | undefined;
}

interface ResolvedCfRunOptions {
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly redactionValues: readonly string[];
  readonly attemptTimeoutMs: number;
  readonly deadlineAt: number;
}

export interface BoundedExecFileOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly maxBuffer?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
}

interface ExecutionSettlement {
  settled: boolean;
}

interface CfAttemptPlan {
  readonly timeoutMs: number;
}

// cf-debugger reads these itself and hands them to `cf auth` explicitly; no other cf child, least
// of all the long-lived detached tunnel, should carry them in its environment.
const CREDENTIAL_ENV_NAMES: ReadonlySet<string> = new Set([
  "SAP_EMAIL",
  "SAP_PASSWORD",
  "CF_USERNAME",
  "CF_PASSWORD",
]);

/** The values of the credential variables in env, which no diagnostic may repeat. */
export function credentialEnvValues(env: NodeJS.ProcessEnv): readonly string[] {
  return Object.entries(env).flatMap(([name, value]) =>
    CREDENTIAL_ENV_NAMES.has(name.toUpperCase()) && value !== undefined && value.length > 0
      ? [value]
      : []);
}

export function withoutCredentialEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    // Environment names are case-insensitive on Windows.
    Object.entries(env).filter(([name]) => !CREDENTIAL_ENV_NAMES.has(name.toUpperCase())),
  );
}

export function buildEnv(cfHome: string): NodeJS.ProcessEnv {
  return { ...withoutCredentialEnv(nodeProcess.env), CF_COLOR: "false", CF_HOME: cfHome };
}

export function resolveBin(context: CfExecContext): string {
  return context.command ?? nodeProcess.env["CF_DEBUGGER_CF_BIN"] ?? "cf";
}

export function redactSensitiveText(text: string, values: readonly string[]): string {
  const pattern = sensitiveValuesPattern(values);
  return pattern === undefined ? text : text.replace(pattern, REDACTED_ARG);
}

// One pass, longest value first, so no value is matched inside an earlier mask; letter case is
// ignored because cf may print a user name in another case than the one configured.
function sensitiveValuesPattern(values: readonly string[]): RegExp | undefined {
  const normalized = normalizeSensitiveValues(values);
  return normalized.length === 0
    ? undefined
    : new RegExp(normalized.map((value) => value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")).join("|"), "giu");
}

export function normalizeSensitiveValues(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value.length > 0))]
    .sort((left, right) => right.length - left.length);
}

export function startupDeadlineLabel(startupTimeoutMs: number | undefined): string {
  return startupTimeoutMs === undefined
    ? "configured"
    : `${(startupTimeoutMs / 1000).toString()}s`;
}

function abortError(context: CfExecContext): CfDebuggerError {
  if (context.deadlineAt !== undefined && Date.now() >= context.deadlineAt) {
    return new CfDebuggerError(
      "STARTUP_TIMEOUT",
      `Debugger startup exceeded its ${startupDeadlineLabel(context.startupTimeoutMs)} deadline ` +
        `during ${context.phase ?? "a CF command"}.`,
    );
  }
  return new CfDebuggerError("ABORTED", "Operation aborted by caller");
}

function waitForRetry(
  delayMs: number,
  context: CfExecContext,
): Promise<void> {
  if (context.signal?.aborted) {
    return Promise.reject(abortError(context));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(context));
    };
    const timer = setTimeout(() => {
      context.signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    context.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function formatArgsForError(
  args: readonly string[],
  sensitiveValues: readonly string[],
): string {
  // Authentication secrets are intentionally supplied only through the child environment.
  return redactSensitiveText(args.join(" "), sensitiveValues);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readFailureDetails(error: unknown): CfFailureDetails {
  const object = typeof error === "object" && error !== null ? error : undefined;
  const field = (key: string): unknown => object === undefined ? undefined : Reflect.get(object, key);
  return {
    code: optionalString(field("code")),
    killed: field("killed") === true,
    message: error instanceof Error ? error.message : String(error),
    stderr: optionalString(field("stderr")),
  };
}

function hasTransientDiagnostic(error: CfFailureDetails): boolean {
  // CF CLI transport failures sometimes have no errno. Inspect stderr only:
  // stdout can contain app names or payloads that merely mention these phrases.
  const diagnostic = error.stderr?.toLowerCase() ?? "";
  const phrases = [
    "error performing request",
    "connection reset by peer",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
    "dial tcp",
    "i/o timeout",
  ];
  return phrases.some((phrase) => diagnostic.includes(phrase));
}

function isCredentialRejection(
  args: readonly string[],
  error: CfFailureDetails,
): boolean {
  if (args[0] !== "auth") {
    return false;
  }
  const diagnostic = `${error.stderr ?? ""} ${error.message}`.toLowerCase();
  const phrases = [
    "authentication failed",
    "credentials were rejected",
    "invalid credentials",
    "invalid email",
    "invalid password",
    "invalid username",
    "incorrect password",
    "not authorized",
    "unauthorized",
  ];
  return phrases.some((phrase) => diagnostic.includes(phrase)) ||
    /\b(?:401|403)\b/.test(diagnostic);
}

function isTransientNetworkError(
  error: CfFailureDetails,
  attemptTimedOut: boolean,
): boolean {
  if (attemptTimedOut) {
    // This is tied to our own execFile timeout, not arbitrary output mentioning a timeout.
    return true;
  }
  const networkCodes = [
    "ETIMEDOUT",
    "ECONNRESET",
    "ENOTFOUND",
    "ECONNREFUSED",
    "EHOSTUNREACH",
    "ENETUNREACH",
  ];
  return (error.code !== undefined && networkCodes.includes(error.code)) ||
    hasTransientDiagnostic(error);
}

function requirePositiveMilliseconds(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CfDebuggerError(
      "UNSAFE_INPUT",
      `${name} must be a positive safe integer.`,
    );
  }
  return value;
}

function resolveRunOptions(
  context: CfExecContext,
  input: number | CfRunOptions,
): ResolvedCfRunOptions {
  const options = typeof input === "number" ? { timeoutMs: input } : input;
  const retryBudgetMs = requirePositiveMilliseconds(
    options.retryBudgetMs ?? DEFAULT_CF_OPERATION_TIMEOUT_MS,
    "retryBudgetMs",
  );
  const attemptTimeoutMs = requirePositiveMilliseconds(
    options.timeoutMs ?? DEFAULT_CF_COMMAND_TIMEOUT_MS,
    "timeoutMs",
  );
  const deadlineAt = context.deadlineAt ?? Date.now() + retryBudgetMs;
  if (!Number.isSafeInteger(deadlineAt) || deadlineAt <= 0) {
    throw new CfDebuggerError(
      "UNSAFE_INPUT",
      "deadlineAt must be a positive safe integer timestamp.",
    );
  }
  return {
    env: options.env,
    redactionValues: normalizeSensitiveValues([
      ...(context.sensitiveValues ?? []),
      ...(options.sensitiveValues ?? []),
    ]),
    attemptTimeoutMs,
    deadlineAt,
  };
}

async function executeCfAttempt(
  args: readonly string[],
  context: CfExecContext,
  options: ResolvedCfRunOptions,
  timeoutMs: number,
): Promise<string> {
  const result = await executeFileBounded(resolveBin(context), args, {
    env: {
      ...buildEnv(context.cfHome),
      ...options.env,
      CF_COLOR: "false",
      CF_HOME: context.cfHome,
    },
    maxBuffer: MAX_BUFFER,
    timeoutMs,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  });
  return result.stdout;
}

function signalCfChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // The command already exited.
  }
}

function rejectBoundedExecution(
  settlement: ExecutionSettlement,
  cleanup: () => void,
  reject: (reason?: unknown) => void,
  failure: Error,
): void {
  if (settlement.settled) {
    return;
  }
  settlement.settled = true;
  cleanup();
  reject(failure);
}

function handleBoundedCompletion(
  settlement: ExecutionSettlement,
  cleanup: () => void,
  resolve: (value: { readonly stderr: string; readonly stdout: string }) => void,
  reject: (reason?: unknown) => void,
  signal: AbortSignal | undefined,
  error: Error | null,
  stdout: string,
  stderr: string,
): void {
  if (settlement.settled) {
    return;
  }
  if (error === null && signal?.aborted !== true) {
    settlement.settled = true;
    cleanup();
    resolve({ stderr, stdout });
    return;
  }
  const failure = error ?? new Error("Command was aborted.");
  Reflect.set(failure, "stderr", stderr);
  rejectBoundedExecution(settlement, cleanup, reject, failure);
}

function terminateBoundedExecution(
  settlement: ExecutionSettlement,
  cleanup: () => void,
  reject: (reason?: unknown) => void,
  child: ChildProcess,
  code: "ABORT_ERR" | "ETIMEDOUT",
  message: string,
): void {
  if (settlement.settled) {
    return;
  }
  signalCfChild(child, "SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
  const failure = new Error(message);
  Reflect.set(failure, "code", code);
  Reflect.set(failure, "killed", true);
  Reflect.set(failure, "stderr", "");
  rejectBoundedExecution(settlement, cleanup, reject, failure);
}

export async function executeFileBounded(
  command: string,
  args: readonly string[],
  options: BoundedExecFileOptions,
): Promise<{ readonly stderr: string; readonly stdout: string }> {
  return await new Promise((resolve, reject) => {
    const settlement: ExecutionSettlement = { settled: false };
    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const child = execFile(command, [...args], {
      env: options.env,
      maxBuffer: options.maxBuffer ?? MAX_BUFFER,
      encoding: "utf8",
    }, (error: Error | null, stdout: string, stderr: string) => {
      handleBoundedCompletion(
        settlement,
        cleanup,
        resolve,
        reject,
        options.signal,
        error,
        stdout,
        stderr,
      );
    });
    const terminate = (
      code: "ABORT_ERR" | "ETIMEDOUT",
      message: string,
    ): void => {
      terminateBoundedExecution(settlement, cleanup, reject, child, code, message);
    };
    const onAbort = (): void => {
      terminate("ABORT_ERR", "Command was aborted.");
    };
    const timer = setTimeout(() => {
      terminate("ETIMEDOUT", "Command exceeded its execution deadline.");
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
    }
  });
}

function retryDelayMs(attempt: number): number {
  return Math.min(1000 * (2 ** Math.min(attempt - 1, 10)), MAX_RETRY_DELAY_MS);
}

/**
 * Diagnostic text a CLI error carries, bounded to 4096 characters and cut before a surrogate pair
 * rather than through it. Callers mask it first, so no credential is cut in half and left partly
 * shown.
 */
export function boundDiagnosticText(text: string): string {
  if (text.length <= DIAGNOSTIC_TEXT_LIMIT) {
    return text;
  }
  const lastKept = text.charCodeAt(DIAGNOSTIC_TEXT_LIMIT - 1);
  const end = lastKept >= 0xd8_00 && lastKept <= 0xdb_ff
    ? DIAGNOSTIC_TEXT_LIMIT - 1
    : DIAGNOSTIC_TEXT_LIMIT;
  return `${text.slice(0, end)}…`;
}

function createCfCliError(
  args: readonly string[],
  failure: CfFailureDetails,
  redactionValues: readonly string[],
): CfDebuggerError {
  // A failing cf command's stderr appears in the message and again as its transport details.
  const stderr = boundDiagnosticText(redactSensitiveText(failure.stderr?.trim() ?? "", redactionValues));
  const fallback = boundDiagnosticText(redactSensitiveText(failure.message, redactionValues));
  const detail = stderr.length > 0 ? stderr : fallback;
  return new CfDebuggerError(
    "CF_CLI_FAILED",
    `cf ${formatArgsForError(args, redactionValues)} failed: ${detail}`,
    stderr,
  );
}

function mutationTimeoutError(
  args: readonly string[],
  redactionValues: readonly string[],
): CfDebuggerError {
  const verb = args[0] ?? "command";
  return new CfDebuggerError(
    "CF_MUTATION_TIMEOUT",
    `cf ${formatArgsForError(args, redactionValues)} did not complete within its deadline ` +
      `and was not retried, because it mutates the deployed application. The ${verb} may still ` +
      "be completing on the platform; check the application state before retrying.",
  );
}

function timeoutError(
  context: CfExecContext,
  args: readonly string[],
  redactionValues: readonly string[],
): CfDebuggerError {
  if (context.deadlineAt !== undefined) {
    return new CfDebuggerError(
      "STARTUP_TIMEOUT",
      `Debugger startup could not complete within its ${startupDeadlineLabel(context.startupTimeoutMs)} ` +
        `deadline during ${context.phase ?? "a CF command"}.`,
    );
  }
  return new CfDebuggerError(
    "CF_CLI_TIMEOUT",
    `cf ${formatArgsForError(args, redactionValues)} exceeded its overall retry budget.`,
  );
}

function reportRetry(
  context: CfExecContext,
  args: readonly string[],
  attempt: number,
  delayMs: number,
  remainingMs: number,
  redactionValues: readonly string[],
): void {
  context.onRetry?.({
    attempt,
    command: `cf ${formatArgsForError(args, redactionValues)}`,
    delayMs,
    remainingMs,
  });
}

function planCfAttempt(
  command: CfCommand,
  options: ResolvedCfRunOptions,
  context: CfExecContext,
): CfAttemptPlan {
  const remainingMs = options.deadlineAt - Date.now();
  if (remainingMs <= 0) {
    throw timeoutError(context, command.args, options.redactionValues);
  }
  const attemptCap = command.retryPolicy === "mutation"
    ? Math.min(MUTATING_CF_ATTEMPT_TIMEOUT_MS, options.attemptTimeoutMs * 3)
    : options.attemptTimeoutMs;
  const attemptBudget = command.retryPolicy === "mutation"
    ? Math.max(1, remainingMs - MUTATION_DIAGNOSTIC_RESERVE_MS)
    : remainingMs;
  return {
    // A mutating child must time out before the overall startup signal so the
    // user receives the specific "mutation may still be in flight" diagnostic.
    timeoutMs: Math.max(1, Math.min(attemptCap, attemptBudget)),
  };
}

async function handleCfAttemptFailure(
  error: unknown,
  command: CfCommand,
  context: CfExecContext,
  options: ResolvedCfRunOptions,
  attempt: number,
  attemptTimeoutMs: number,
  startedAt: number,
): Promise<void> {
  const failure = readFailureDetails(error);
  if (context.signal?.aborted || failure.code === "ABORT_ERR") {
    throw abortError(context);
  }
  const elapsedMs = Date.now() - startedAt;
  const attemptTimedOut = failure.killed &&
    elapsedMs + 100 >= attemptTimeoutMs;
  if (command.retryPolicy === "mutation") {
    throw attemptTimedOut
      ? mutationTimeoutError(command.args, options.redactionValues)
      : createCfCliError(command.args, failure, options.redactionValues);
  }
  if (
    isCredentialRejection(command.args, failure) ||
    !isTransientNetworkError(failure, attemptTimedOut)
  ) {
    throw createCfCliError(command.args, failure, options.redactionValues);
  }
  const delayMs = retryDelayMs(attempt);
  const remainingMs = options.deadlineAt - Date.now();
  if (remainingMs <= delayMs) {
    throw timeoutError(context, command.args, options.redactionValues);
  }
  reportRetry(
    context,
    command.args,
    attempt,
    delayMs,
    remainingMs,
    options.redactionValues,
  );
  await waitForRetry(delayMs, context);
}

export async function runCf(
  command: CfCommand,
  context: CfExecContext,
  input: number | CfRunOptions = {},
): Promise<string> {
  if (context.signal?.aborted) {
    throw abortError(context);
  }
  const options = resolveRunOptions(context, input);
  let attempt = 0;

  for (;;) {
    const plan = planCfAttempt(command, options, context);
    attempt += 1;
    const startedAt = Date.now();
    try {
      return await executeCfAttempt(command.args, context, options, plan.timeoutMs);
    } catch (error: unknown) {
      await handleCfAttemptFailure(
        error,
        command,
        context,
        options,
        attempt,
        plan.timeoutMs,
        startedAt,
      );
    }
  }
}
