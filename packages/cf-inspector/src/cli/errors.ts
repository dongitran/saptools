import { CfInspectorError } from "../types.js";

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function describe(label: string, error: unknown): string {
  const code = errorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  return `${label}${code === undefined ? "" : ` [${code}]`}: ${message}`;
}

/**
 * The text printed for an error that ends a command. Codes are shown for any
 * error that carries one, such as the tunnel errors of `@saptools/cf-debugger`,
 * and an AggregateError lists its cause and each error it holds, so a failed
 * tunnel cleanup still says what went wrong.
 */
export function formatCliError(error: unknown): string {
  const lines = [describe("Error", error)];
  if (error instanceof CfInspectorError && error.detail !== undefined) {
    lines.push(`  detail: ${error.detail}`);
  }
  if (error instanceof AggregateError) {
    if (error.cause !== undefined) {
      lines.push(describe("  cause", error.cause));
    }
    for (const nested of error.errors) {
      lines.push(describe("  error", nested));
    }
  }
  return `${lines.join("\n")}\n`;
}
