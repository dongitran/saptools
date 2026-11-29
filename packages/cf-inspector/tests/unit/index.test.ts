import { describe, expect, it } from "vitest";

import {
  BREAKPOINT_HIT_COUNTERS,
  buildBreakpointUrlRegex,
  buildHitCountedCondition,
  buildLogpointCondition,
  LOGPOINT_BINDING_NAME,
  LOGPOINT_HIT_COUNTERS,
  captureException,
  captureSnapshot,
  CdpClient,
  CfInspectorError,
  clearHitCounters,
  connectInspector,
  discoverInspectorTargets,
  evaluateGlobal,
  evaluateOnFrame,
  fetchInspectorVersion,
  getPossibleBreakpoints,
  getProperties,
  getScriptSource,
  listScripts,
  openCfTunnel,
  openOwnedCfTunnel,
  parseBreakpointSpec,
  parseRemoteRoot,
  removeBreakpoint,
  releaseObject,
  releaseObjectGroup,
  resume,
  runSetupEvals,
  setBreakpoint,
  setBreakpointAtLocation,
  setPauseOnExceptions,
  streamLogpoint,
  stepInto,
  stepOut,
  stepOver,
  validateExpression,
  waitForPause,
  walkStack,
} from "../../src/index.js";
import type { CdpSendOptions } from "../../src/index.js";

describe("public package API", () => {
  it("keeps the documented function exports available", () => {
    expect(buildBreakpointUrlRegex).toEqual(expect.any(Function));
    expect(buildHitCountedCondition).toEqual(expect.any(Function));
    expect(buildLogpointCondition).toEqual(expect.any(Function));
    expect(captureException).toEqual(expect.any(Function));
    expect(captureSnapshot).toEqual(expect.any(Function));
    expect(clearHitCounters).toEqual(expect.any(Function));
    expect(connectInspector).toEqual(expect.any(Function));
    expect(discoverInspectorTargets).toEqual(expect.any(Function));
    expect(evaluateGlobal).toEqual(expect.any(Function));
    expect(evaluateOnFrame).toEqual(expect.any(Function));
    expect(fetchInspectorVersion).toEqual(expect.any(Function));
    expect(getPossibleBreakpoints).toEqual(expect.any(Function));
    expect(getProperties).toEqual(expect.any(Function));
    expect(getScriptSource).toEqual(expect.any(Function));
    expect(listScripts).toEqual(expect.any(Function));
    expect(openCfTunnel).toEqual(expect.any(Function));
    expect(openOwnedCfTunnel).toEqual(expect.any(Function));
    expect(parseBreakpointSpec).toEqual(expect.any(Function));
    expect(parseRemoteRoot).toEqual(expect.any(Function));
    expect(removeBreakpoint).toEqual(expect.any(Function));
    expect(releaseObject).toEqual(expect.any(Function));
    expect(releaseObjectGroup).toEqual(expect.any(Function));
    expect(resume).toEqual(expect.any(Function));
    expect(runSetupEvals).toEqual(expect.any(Function));
    expect(setBreakpoint).toEqual(expect.any(Function));
    expect(setBreakpointAtLocation).toEqual(expect.any(Function));
    expect(setPauseOnExceptions).toEqual(expect.any(Function));
    expect(streamLogpoint).toEqual(expect.any(Function));
    expect(stepInto).toEqual(expect.any(Function));
    expect(stepOut).toEqual(expect.any(Function));
    expect(stepOver).toEqual(expect.any(Function));
    expect(validateExpression).toEqual(expect.any(Function));
    expect(waitForPause).toEqual(expect.any(Function));
    expect(walkStack).toEqual(expect.any(Function));
  });

  it("exports the names of the logpoint binding and the inspectee hit-counter globals", () => {
    expect(LOGPOINT_BINDING_NAME).toBe("__cfiLogpoint");
    expect(BREAKPOINT_HIT_COUNTERS).toBe("__CFI_HITS");
    expect(LOGPOINT_HIT_COUNTERS).toBe("__CFI_LOG_HITS");
  });

  it("names the client type that sessions carry, with its send options", () => {
    const options: CdpSendOptions = { progressEvents: ["Debugger.scriptParsed"] };
    const send = (client: CdpClient): Promise<unknown> => client.send("Debugger.enable", {}, options);
    expect(send).toEqual(expect.any(Function));
  });

  it("exports the client class at runtime, as its bundled type declaration says", () => {
    expect(CdpClient).toEqual(expect.any(Function));
    expect(Object.getOwnPropertyNames(CdpClient)).toContain("connect");
  });

  it("keeps the package error type constructible", () => {
    const err = new CfInspectorError("INVALID_ARGUMENT", "bad input", "details");

    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("INVALID_ARGUMENT");
    expect(err.message).toBe("bad input");
    expect(err.detail).toBe("details");
  });

  it("supports the new error codes added in this release", () => {
    expect(new CfInspectorError("INVALID_HIT_COUNT", "bad").code).toBe("INVALID_HIT_COUNT");
    expect(new CfInspectorError("INVALID_PAUSE_TYPE", "bad").code).toBe("INVALID_PAUSE_TYPE");
    expect(new CfInspectorError("SETUP_EVAL_FAILED", "bad").code).toBe("SETUP_EVAL_FAILED");
  });
});
