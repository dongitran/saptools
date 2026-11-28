import { DEFAULT_TUNNEL_FALLBACK_BUDGET_MS } from "../config.js";
import { CfHanaError } from "../errors.js";

/** What the candidate loop really did, so that its exhaustion error says it accurately. */
export interface CandidateAttempts {
  /** Apps an SSH forward was opened through, or whose recorded tunnel a connection went through. */
  readonly tried: string[];
  /** Candidates that found another run establishing this host's tunnel and waited on it instead. */
  readonly waitedOn: string[];
}

export function createCandidateAttempts(): CandidateAttempts {
  return { tried: [], waitedOn: [] };
}

function exhaustionMessage(host: string, attempts: CandidateAttempts): string {
  const tried = [...new Set(attempts.tried)];
  if (tried.length > 0) {
    return `Could not establish an SSH tunnel to ${host} through any candidate app (tried: ${tried.join(", ")})`;
  }
  if (attempts.waitedOn.length > 0) {
    return (
      `Could not establish an SSH tunnel to ${host}: no candidate app was tried, because another ` +
      "cf-hana run was establishing a tunnel to this host and did not finish in time. Retry, or pass " +
      "--refresh-tunnel to replace its record."
    );
  }
  return (
    `Could not establish an SSH tunnel to ${host}: the ${String(DEFAULT_TUNNEL_FALLBACK_BUDGET_MS)}ms ` +
    "tunnel budget ran out before any candidate app was tried."
  );
}

/**
 * The error once every candidate failed: the direct attempt's own error when
 * there was one (auto mode), since the tunnel was only a fallback for it.
 */
export function exhaustionError(host: string, directError: unknown, attempts: CandidateAttempts): unknown {
  if (directError !== undefined) {
    return directError;
  }
  return new CfHanaError("CONNECTION", exhaustionMessage(host, attempts));
}
