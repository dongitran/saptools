import { CfInspectorError } from "../types.js";
import type { ScriptInfo } from "../types.js";

import { sendEvaluation, sendPropertyRead } from "./terminationGate.js";
import type { CdpEvalResult, CdpProperty, InspectorSession } from "./types.js";

export type PauseOnExceptionsState = "none" | "uncaught" | "caught" | "all";

export interface EvaluateOnFrameOptions {
  readonly throwOnSideEffect?: boolean;
  readonly objectGroup?: string;
  /** Ask V8 for an object preview (default: true). */
  readonly generatePreview?: boolean;
}

export interface GetPropertiesOptions {
  /** Ask V8 for a preview of every property value (default: true). */
  readonly generatePreview?: boolean;
  /** Leave out indexed properties, such as array elements (default: false). */
  readonly nonIndexedPropertiesOnly?: boolean;
}

export interface StepIntoOptions {
  readonly breakOnAsyncCall?: boolean;
}

export async function resume(session: InspectorSession): Promise<void> {
  const resumedPause = session.debuggerState.currentPause;
  await session.client.send("Debugger.resume");
  // Debugger.resumed and a newer Debugger.paused can be handled before this
  // continuation runs; only clear the state if it still describes the pause
  // this call resumed.
  if (session.debuggerState.currentPause === resumedPause) {
    session.debuggerState.paused = false;
    delete session.debuggerState.currentPause;
  }
}

export async function setPauseOnExceptions(
  session: InspectorSession,
  state: PauseOnExceptionsState,
): Promise<void> {
  await session.client.send("Debugger.setPauseOnExceptions", { state });
}

export async function setAsyncCallStackDepth(
  session: InspectorSession,
  maxDepth: number,
): Promise<void> {
  await session.client.send("Debugger.setAsyncCallStackDepth", { maxDepth });
}

export async function evaluateOnFrame(
  session: InspectorSession,
  callFrameId: string,
  expression: string,
  options: EvaluateOnFrameOptions = {},
): Promise<CdpEvalResult> {
  return await sendEvaluation<CdpEvalResult>(session, "Debugger.evaluateOnCallFrame", {
    callFrameId,
    expression,
    returnByValue: false,
    generatePreview: options.generatePreview ?? true,
    silent: true,
    ...(options.throwOnSideEffect === undefined
      ? {}
      : { throwOnSideEffect: options.throwOnSideEffect }),
    ...(options.objectGroup === undefined ? {} : { objectGroup: options.objectGroup }),
  });
}

export function isSideEffectRefusal(result: CdpEvalResult): boolean {
  const classNames = [
    result.result?.className,
    result.exceptionDetails?.exception?.className,
  ];
  const descriptions = [
    result.result?.description,
    result.exceptionDetails?.exception?.description,
  ];
  const isEvalError = classNames.includes("EvalError");
  return isEvalError && descriptions.some(
    (description) =>
      typeof description === "string" &&
      description.toLowerCase().includes("possible side-effect in debug-evaluate"),
  );
}

/**
 * Evaluates `expression` in the global scope. A promise it returns is awaited:
 * its value is the result, and a rejection is reported as `exceptionDetails`.
 * Awaiting in the same request also handles the rejection, which would
 * otherwise reach the app as an unhandled rejection and end its process before
 * a second request could handle it.
 *
 * Node answers an awaiting request only at its next microtask checkpoint,
 * which never comes while the isolate is paused or waits for a debugger. There
 * the result is returned as it is, and a promise is given a rejection handler
 * at once: nothing else runs in such an isolate meanwhile.
 */
export async function evaluateGlobal(
  session: InspectorSession,
  expression: string,
): Promise<CdpEvalResult> {
  const params = { expression, returnByValue: false, generatePreview: true, silent: true };
  if (canRunMicrotasks(session)) {
    try {
      return await sendEvaluation<CdpEvalResult>(session, "Runtime.evaluate", { ...params, awaitPromise: true });
    } catch (error: unknown) {
      throw collectedPromiseError(error) ?? error;
    }
  }
  const result = await sendEvaluation<CdpEvalResult>(session, "Runtime.evaluate", params);
  const promiseId = result.exceptionDetails === undefined && result.result?.subtype === "promise"
    ? result.result.objectId
    : undefined;
  if (promiseId !== undefined) {
    await sendEvaluation(session, "Runtime.callFunctionOn", {
      objectId: promiseId,
      functionDeclaration: HANDLE_REJECTION,
      silent: true,
    });
  }
  return result;
}

/**
 * V8 gives up on an awaited promise that nothing can settle any more, as Node
 * 22 does for one that nothing in the app references, and answers that the
 * promise was collected.
 */
function collectedPromiseError(error: unknown): CfInspectorError | undefined {
  if (!(error instanceof CfInspectorError) || !error.message.includes("Promise was collected")) {
    return undefined;
  }
  return new CfInspectorError(
    "EVALUATION_FAILED",
    "The promise the expression returned can never settle: nothing in the app referenced it, and V8 collected it",
    error.detail,
  );
}

/** Gives a promise a rejection handler, through the intrinsic `then`. */
const HANDLE_REJECTION = "function () { Promise.prototype.then.call(this, undefined, function () {}); }";

function canRunMicrotasks(session: InspectorSession): boolean {
  const state = session.debuggerState;
  return state.paused !== true && state.waitingForDebugger !== true;
}

/**
 * Runs each setup expression in turn. Aborting `signal` stops the wait for an
 * expression whose promise does not settle; it cannot stop the expression.
 * Once `signal` has aborted, no further expression is run.
 */
export async function runSetupEvals(
  session: InspectorSession,
  expressions: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  for (const expression of expressions) {
    if (signal?.aborted === true) {
      throw setupEvalAbortedError();
    }
    const result = await untilAborted(evaluateGlobal(session, expression), signal).catch((error: unknown) => {
      throw error instanceof CfInspectorError && error.code === "EVALUATION_FAILED"
        ? new CfInspectorError("SETUP_EVAL_FAILED", error.message, error.detail)
        : error;
    });
    if (result.exceptionDetails !== undefined) {
      throw new CfInspectorError(
        "SETUP_EVAL_FAILED",
        exceptionDetailsMessage(result, "setup evaluation failed"),
      );
    }
  }
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return await work;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      reject(setupEvalAbortedError());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function setupEvalAbortedError(): CfInspectorError {
  return new CfInspectorError("ABORTED", "Interrupted while a setup evaluation was running");
}

function exceptionDetailsMessage(result: CdpEvalResult, fallback: string): string {
  return typeof result.exceptionDetails?.exception?.description === "string"
    ? result.exceptionDetails.exception.description
    : (typeof result.exceptionDetails?.text === "string"
        ? result.exceptionDetails.text
        : fallback);
}

export function listScripts(session: InspectorSession): readonly ScriptInfo[] {
  return [...session.scripts.values()];
}

interface CdpCompileResult {
  scriptId?: unknown;
  exceptionDetails?: { text?: unknown; exception?: { description?: unknown } };
}

export async function validateExpression(
  session: InspectorSession,
  expression: string,
): Promise<void> {
  let result = await compileForCheck(session, expression);
  // A private name such as `this.#count` is valid only in a class that
  // declares it, as in the method where a breakpoint stops; V8 says which.
  if (compileErrorText(result).includes(PRIVATE_NAME_OUTSIDE_CLASS)) {
    result = await compileForCheck(session, inClassDeclaringPrivateNames(expression));
  }
  if (result.exceptionDetails === undefined) {
    return;
  }
  throw new CfInspectorError("INVALID_EXPRESSION", compileErrorText(result));
}

async function compileForCheck(session: InspectorSession, source: string): Promise<CdpCompileResult> {
  return await session.client.send<CdpCompileResult>("Runtime.compileScript", {
    expression: source,
    sourceURL: "<cf-inspector-validate>",
    persistScript: false,
  });
}

function compileErrorText(result: CdpCompileResult): string {
  if (result.exceptionDetails === undefined) {
    return "";
  }
  return typeof result.exceptionDetails.exception?.description === "string"
    ? result.exceptionDetails.exception.description
    : (typeof result.exceptionDetails.text === "string"
        ? result.exceptionDetails.text
        : "expression failed to compile");
}

/** The end of V8's error for a private name used outside a class that declares it. */
const PRIVATE_NAME_OUTSIDE_CLASS = "must be declared in an enclosing class";

/** A private name, such as `#count` in `this.#count`. */
const PRIVATE_NAME = /#[\p{ID_Start}$_][\p{ID_Continue}$]*/gu;

/**
 * The expression as the body of a method of a class that declares each
 * private name it uses. `#constructor` is no private name a class can hold.
 */
function inClassDeclaringPrivateNames(expression: string): string {
  const names = [...new Set(expression.match(PRIVATE_NAME) ?? [])].filter((name) => name !== "#constructor");
  return `(class { ${names.map((name) => `${name};`).join(" ")} static check() {\n${expression}\n} })`;
}

export async function getProperties(
  session: InspectorSession,
  objectId: string,
  options: GetPropertiesOptions = {},
): Promise<readonly CdpProperty[]> {
  const result = await sendPropertyRead<{ result?: unknown }>(session, "Runtime.getProperties", {
    objectId,
    ownProperties: true,
    accessorPropertiesOnly: false,
    generatePreview: options.generatePreview ?? true,
    ...(options.nonIndexedPropertiesOnly === true ? { nonIndexedPropertiesOnly: true } : {}),
  });
  if (!Array.isArray(result.result)) {
    return [];
  }
  return result.result as readonly CdpProperty[];
}

/**
 * The primitive a boxed value holds, such as 3 for `new Number(3)`, from V8's
 * internal `[[PrimitiveValue]]`. Indexed properties are left out, so a long
 * String object is not listed character by character.
 */
export async function getPrimitiveValue(
  session: InspectorSession,
  objectId: string,
): Promise<NonNullable<CdpProperty["value"]> | undefined> {
  const result = await sendPropertyRead<{ internalProperties?: unknown }>(session, "Runtime.getProperties", {
    objectId,
    ownProperties: true,
    generatePreview: false,
    nonIndexedPropertiesOnly: true,
  });
  const internal: readonly CdpProperty[] = Array.isArray(result.internalProperties) ? result.internalProperties : [];
  return internal.find((property) => property.name === "[[PrimitiveValue]]")?.value;
}

export async function getScriptSource(
  session: InspectorSession,
  scriptId: string,
): Promise<string> {
  if (scriptId.trim().length === 0) {
    throw new CfInspectorError("INVALID_ARGUMENT", "scriptId must not be empty");
  }
  const result = await session.client.send<{ readonly scriptSource?: unknown }>(
    "Debugger.getScriptSource",
    { scriptId },
  );
  if (typeof result.scriptSource !== "string") {
    throw new CfInspectorError(
      "CDP_REQUEST_FAILED",
      "Debugger.getScriptSource did not return scriptSource",
    );
  }
  return result.scriptSource;
}

export async function stepInto(
  session: InspectorSession,
  options: StepIntoOptions = {},
): Promise<void> {
  await session.client.send("Debugger.stepInto", {
    ...(options.breakOnAsyncCall === undefined
      ? {}
      : { breakOnAsyncCall: options.breakOnAsyncCall }),
  });
}

export async function stepOver(session: InspectorSession): Promise<void> {
  await session.client.send("Debugger.stepOver");
}

export async function stepOut(session: InspectorSession): Promise<void> {
  await session.client.send("Debugger.stepOut");
}

export async function releaseObject(
  session: InspectorSession,
  objectId: string,
): Promise<void> {
  await session.client.send("Runtime.releaseObject", { objectId });
}

export async function releaseObjectGroup(
  session: InspectorSession,
  objectGroup: string,
): Promise<void> {
  await session.client.send("Runtime.releaseObjectGroup", { objectGroup });
}

/** Sends `Runtime.releaseObjectGroup` without waiting; queued CDP messages are processed in order. */
export function releaseObjectGroupInBackground(session: InspectorSession, objectGroup: string): void {
  session.client.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {
    // Best-effort: the objects go away with the session anyway.
  });
}

export type { CdpEvalResult, CdpProperty } from "./types.js";
