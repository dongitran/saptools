export { CfInspectorError } from "./types.js";
export type {
  ArmedCommand,
  ArmedEvent,
  BreakLocation,
  BreakpointHandle,
  BreakpointLocation,
  CallFrameInfo,
  CapturedExpression,
  CfInspectorErrorCode,
  ExceptionSnapshot,
  ExactBreakpointHandle,
  FrameSnapshot,
  InspectorConnectOptions,
  InspectorIsolate,
  ListedScriptInfo,
  GetPossibleBreakpointsOptions,
  PauseEvent,
  RemoteRootSetting,
  RemoteObjectInfo,
  ResolvedLocation,
  ScriptLocation,
  SetBreakpointAtLocationInput,
  ScopeInfo,
  ScopeSnapshot,
  SnapshotCaptureResult,
  ScriptInfo,
  StackTraceFrameInfo,
  StackTraceIdInfo,
  StackTraceInfo,
  SnapshotResult,
  VariableSnapshot,
  WatchEvent,
} from "./types.js";

export {
  buildBreakpointUrlRegex,
  parseBreakpointSpec,
  parseRemoteRoot,
} from "./pathMapper.js";

export {
  buildHitCountedCondition,
  BreakpointFanout,
  clearHitCounters,
  connectInspector,
  connectInspectorGroup,
  discoverInspectorTargets,
  evaluateGlobal,
  evaluateOnFrame,
  fetchInspectorVersion,
  startInspectorKeepalive,
  getPossibleBreakpoints,
  getProperties,
  getScriptSource,
  listScripts,
  removeBreakpoint,
  releaseObject,
  releaseObjectGroup,
  resume,
  runIfWaitingForDebugger,
  runSetupEvals,
  setAsyncCallStackDepth,
  setBreakpoint,
  setBreakpointAtLocation,
  setPauseOnExceptions,
  stepInto,
  stepOut,
  stepOver,
  validateExpression,
  waitForPause,
} from "./inspector/index.js";
export type {
  DebuggerState,
  EvaluateOnFrameOptions,
  FanoutReadyOptions,
  GetPropertiesOptions,
  InspectorSession,
  InspectorSessionGroup,
  InspectorTarget,
  InspectorWorkerTarget,
  PauseOnExceptionsState,
  SessionBreakpointOutcome,
  SetBreakpointInput,
  StepIntoOptions,
  WaitForPauseOptions,
} from "./inspector/index.js";

export { captureSnapshot } from "./snapshot/capture.js";
export type { CaptureSnapshotOptions } from "./snapshot/capture.js";
export { captureException } from "./snapshot/exception.js";
export { walkStack } from "./snapshot/stack.js";
export type { WalkStackOptions } from "./snapshot/stack.js";

export { buildLogpointCondition, LOGPOINT_BINDING_NAME } from "./logpoint/condition.js";
export { BREAKPOINT_HIT_COUNTERS, LOGPOINT_HIT_COUNTERS } from "./inspector/conditionCode.js";
export type { LogpointConditionOptions } from "./logpoint/condition.js";
export { streamLogpoint } from "./logpoint/stream.js";
export type {
  LogpointEvent,
} from "./logpoint/events.js";
export type {
  LogpointStopReason,
  LogpointStreamOptions,
  LogpointStreamResult,
} from "./logpoint/stream.js";

export { openCfTunnel, openOwnedCfTunnel } from "./cf/tunnel.js";
export type { OpenedTunnel, TunnelTarget } from "./cf/tunnel.js";

// The client every session carries as `session.client`. The class is exported
// as a value because the bundled type declarations declare it as one.
export { CdpClient } from "./cdp/client.js";
export type { CdpSendOptions } from "./cdp/client.js";
