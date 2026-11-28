import { isAuthRejection } from "@saptools/core";

import { CfLogSearchError, errorMessage } from "../errors.js";

/**
 * OpenSearch's own wording for a script it refused or failed to run —
 * `script_exception`, `cannot execute [inline] scripts`, `cannot execute
 * scripts using [<context>] context` — never the bare word, which an error
 * page's body can contain anywhere.
 */
const SCRIPT_FAILURE = /script_exception|cannot execute (?:\[\w+\] )?scripts/i;
const TIMEOUT = /timed out|gateway time-?out/i;

function routeScriptHint(message: string): string | undefined {
  if (SCRIPT_FAILURE.test(message)) {
    return "grouping routes by request path runs a Painless script, which this cluster refused: pass --with-query-string to group by the raw request field instead.";
  }
  if (TIMEOUT.test(message)) {
    return "grouping routes by request path runs a Painless script over every router row in the window: narrow --since/--until, or pass --with-query-string to group by the raw request field instead.";
  }
  return undefined;
}

function statusOf(error: unknown): number | undefined {
  return error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : undefined;
}

/**
 * Runs a route aggregation and, when it used the route-path script, points a
 * script failure or a timeout at the ways around it: an instance can
 * disallow inline scripts, and a very long window costs the script more than
 * a plain field aggregation. An auth rejection is never touched, even when
 * its response body happens to mention scripts — the client must still see
 * it to refresh the credential — and neither is any other failure.
 */
export async function withRouteScriptHint<T>(usesScript: boolean, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const hint = usesScript && !isAuthRejection(error) ? routeScriptHint(errorMessage(error)) : undefined;
    if (hint === undefined) {
      throw error;
    }
    const status = statusOf(error);
    throw new CfLogSearchError("OPENSEARCH_REQUEST_FAILED", `${errorMessage(error)} — ${hint}`, {
      cause: error,
      ...(status === undefined ? {} : { status }),
    });
  }
}
