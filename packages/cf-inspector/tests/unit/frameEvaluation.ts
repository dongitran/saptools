import { runInNewContext } from "node:vm";

export interface FrameEvaluation {
  readonly results: readonly unknown[];
  readonly payloads: readonly string[];
  readonly globals: Readonly<Record<string, unknown>>;
}

export interface FrameEvaluationOptions {
  readonly bindingName?: string;
  /** Declare frame locals named after the built-ins generated code relies on. */
  readonly shadowBuiltins?: boolean;
}

const SHADOWED_BUILTINS = `
  const JSON = { stringify() { throw new Error("frame-local JSON"); } };
  const Date = { now() { throw new Error("frame-local Date"); } };
  const String = () => { throw new Error("frame-local String"); };
`;

// V8 evaluates a breakpoint condition like a direct eval inside the paused
// frame: the frame's receiver, arguments, and locals are all in scope. The
// locals below reuse short names that generated wrapper code could shadow.
function frameSource(extraLocals: string): string {
  return `
const receiver = { name: "frame-receiver" };
function frame(k, extra) {
  const r = { statusCode: 200 };
  const s = "local-s";
  const v = "local-v";
  const m = 7;
  const read = "local-read";
  const payload = "local-payload";
  const value = "local-value";
  const error = "local-error";
  const hits = "local-hits";
  const key = "local-key";
  ${extraLocals}
  return eval(__generatedCondition);
}
__ticks.map((tick) => frame.call(receiver, tick, "extra-" + tick));
`;
}

/**
 * Evaluates a generated breakpoint condition once per tick inside a simulated
 * paused frame, collecting every payload sent through the logpoint binding.
 */
export function evaluateInFrame(
  condition: string,
  ticks: readonly number[] = [1],
  options: FrameEvaluationOptions | string = {},
): FrameEvaluation {
  const resolved: FrameEvaluationOptions = typeof options === "string" ? { bindingName: options } : options;
  const payloads: string[] = [];
  const context: Record<string, unknown> = {
    __generatedCondition: condition,
    __ticks: ticks,
    [resolved.bindingName ?? "__cfiLogpoint"]: (payload: unknown): void => {
      payloads.push(typeof payload === "string" ? payload : "<non-string payload>");
    },
  };
  const source = frameSource(resolved.shadowBuiltins === true ? SHADOWED_BUILTINS : "");
  const results = runInNewContext(source, context) as unknown[];
  return { results, payloads, globals: context };
}
