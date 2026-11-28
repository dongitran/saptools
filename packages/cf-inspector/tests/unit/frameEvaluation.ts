import { runInNewContext } from "node:vm";

export interface FrameEvaluation {
  readonly results: readonly unknown[];
  readonly payloads: readonly string[];
  readonly globals: Readonly<Record<string, unknown>>;
}

// V8 evaluates a breakpoint condition like a direct eval inside the paused
// frame: the frame's receiver, arguments, and locals are all in scope. The
// locals below reuse short names that generated wrapper code could shadow.
const FRAME_SOURCE = `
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
  return eval(__generatedCondition);
}
__ticks.map((tick) => frame.call(receiver, tick, "extra-" + String(tick)));
`;

/**
 * Evaluates a generated breakpoint condition once per tick inside a simulated
 * paused frame, collecting every payload sent through the logpoint binding.
 */
export function evaluateInFrame(
  condition: string,
  ticks: readonly number[] = [1],
  bindingName = "__cfiLogpoint",
): FrameEvaluation {
  const payloads: string[] = [];
  const context: Record<string, unknown> = {
    __generatedCondition: condition,
    __ticks: ticks,
    [bindingName]: (payload: unknown): void => {
      payloads.push(String(payload));
    },
  };
  const results = runInNewContext(FRAME_SOURCE, context) as unknown[];
  return { results, payloads, globals: context };
}
