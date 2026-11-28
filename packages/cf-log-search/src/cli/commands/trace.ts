import type { OpenSearchClient } from "@saptools/core";
import { OpenSearchRequestError } from "@saptools/core";
import type { Command } from "commander";

import { DEFAULT_INDEX_PATTERN, OTEL_SPANS_INDEX_PATTERN } from "../../config.js";
import { errorMessage } from "../../errors.js";
import { mapHitToLogRow } from "../../row-mapper.js";
import type { LogRow } from "../../types.js";
import { withOpenSearchClient } from "../client-bootstrap.js";
import type { TraceOpts } from "../commandTypes.js";
import { emitRows, parseFormat, printNotice } from "../output.js";
import { withCredentialOptions, withFormatOption, withSaveOption, withTargetOptions } from "../shared-options.js";

/** `vcap_request_id` is a per-hop id — in practice this rarely matches many documents; bounded generously in case an app's logging framework does echo it onto several lines. */
const TRACE_LOG_LIMIT = 50;
const SPAN_LIMIT = 200;
/** Router rows looked up when the row cap hid the one to join on; more than one only matters if the newest lacks a trace id. */
const RTR_LOOKUP_LIMIT = 5;
/** Spans were seen arriving minutes after their log rows live; past this, lag no longer explains a missing span. */
const SPAN_LAG_WINDOW_MS = 15 * 60_000;

function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value : "";
}

interface SpanSummary {
  readonly traceId: string;
  readonly spanId: string;
  readonly name: string;
  readonly startTime: string;
  readonly serviceName: string;
}

function mapHitToSpanSummary(source: Record<string, unknown>): SpanSummary {
  return {
    traceId: readString(source, "traceId"),
    spanId: readString(source, "spanId"),
    name: readString(source, "name"),
    startTime: readString(source, "startTime"),
    serviceName: readString(source, "serviceName"),
  };
}

/**
 * Joins on the RTR row's own `traceId` (already gated by `resolveTraceId` in
 * `row-mapper.ts`), never on `vcap_request_id` — verified live 2026-09-12
 * (see the design doc §8) that a `vcap_request_id` → span-attribute join is
 * both encoding-fragile (the array-valued-attribute quirk) and
 * kind-fragile (only SPAN_KIND_SERVER spans carry the attribute at all),
 * while a direct `traceId` term match is a plain top-level keyword field on
 * both sides and was confirmed to work reliably once ingestion lag (also
 * verified live) has passed.
 */
async function fetchCorrelatedSpans(
  client: OpenSearchClient,
  traceId: string,
): Promise<{ readonly spans: readonly SpanSummary[]; readonly totalHits: number }> {
  const response = await client.search(OTEL_SPANS_INDEX_PATTERN, {
    size: SPAN_LIMIT,
    query: { term: { traceId } },
    sort: [{ startTime: "asc" }],
    track_total_hits: true,
  });
  return { spans: response.hits.map((hit) => mapHitToSpanSummary(hit._source)), totalHits: response.totalHits };
}

function isPastSpanLag(timestamp: string): boolean {
  const loggedAt = Date.parse(timestamp);
  return Number.isFinite(loggedAt) && Date.now() - loggedAt > SPAN_LAG_WINDOW_MS;
}

function noSpanNotice(joinRow: LogRow): string {
  if (isPastSpanLag(joinRow.timestamp)) {
    return `no span found for trace id ${joinRow.traceId} — the request is older than spans take to arrive, so it was most likely not sampled/traced, or its spans are past the span index's retention.`;
  }
  return `no span found for trace id ${joinRow.traceId} yet — spans can lag log ingestion for a while (verified live); retry shortly, or this request may not have been sampled/traced.`;
}

/** Real traces can hold many times more spans than the cap; the first page of them alone must not read as the whole trace. */
async function correlatedSpanRows(client: OpenSearchClient, joinRow: LogRow): Promise<readonly Record<string, unknown>[]> {
  const { spans, totalHits } = await fetchCorrelatedSpans(client, joinRow.traceId);
  if (spans.length === 0) {
    printNotice(noSpanNotice(joinRow));
  } else if (totalHits > spans.length) {
    printNotice(`showing the first ${String(spans.length)} of ${String(totalHits)} spans of trace id ${joinRow.traceId} (by start time) — use cf-otel to analyze the whole trace.`);
  }
  return spans.map(spanToOutputRow);
}

/**
 * The log rows are already in hand when the span query runs, so a failure there (a timeout, a
 * span index this credential may not read) reports itself and exits 1 instead of discarding them.
 * Only a 401 is rethrown, for the client bootstrap to refresh the credential and retry: the same
 * credential has just read the log index, so a 403 is about the span index, not a stale credential.
 */
function isStaleCredential(error: unknown): boolean {
  return error instanceof OpenSearchRequestError && error.status === 401;
}

async function spanRowsOrNotice(client: OpenSearchClient, joinRow: LogRow): Promise<readonly Record<string, unknown>[]> {
  try {
    return await correlatedSpanRows(client, joinRow);
  } catch (error) {
    if (isStaleCredential(error)) {
      throw error;
    }
    printNotice(`could not fetch the spans for trace id ${joinRow.traceId} (${errorMessage(error)}); showing the log rows only.`);
    process.exitCode = 1;
    return [];
  }
}

function logRowToOutputRow(row: LogRow): Record<string, unknown> {
  return {
    KIND: "log",
    TIMESTAMP: row.timestamp,
    SOURCE_TYPE: row.sourceType,
    APP: row.appName,
    LEVEL: row.level,
    MESSAGE: row.message,
    STATUS: row.responseStatus ?? "",
    TRACE_ID: row.traceId,
    SPAN_ID: "",
    SPAN_NAME: "",
  };
}

function spanToOutputRow(span: SpanSummary): Record<string, unknown> {
  return {
    KIND: "span",
    TIMESTAMP: span.startTime,
    SOURCE_TYPE: "",
    APP: span.serviceName,
    LEVEL: "",
    MESSAGE: "",
    STATUS: "",
    TRACE_ID: span.traceId,
    SPAN_ID: span.spanId,
    SPAN_NAME: span.name,
  };
}

/**
 * The row whose trace id spans are joined on: an RTR row among the rows shown
 * or, when the oldest-first row cap cut some rows off, one looked up directly —
 * the router logs a request when it ends, so its row is usually the newest
 * sharing the id and the first to fall past the cap.
 */
async function findJoinRow(client: OpenSearchClient, vcapRequestId: string, logRows: readonly LogRow[], totalHits: number): Promise<LogRow | undefined> {
  const shown = logRows.find((row) => row.traceId.length > 0);
  if (shown !== undefined || totalHits <= logRows.length) {
    return shown;
  }
  const response = await client.search(DEFAULT_INDEX_PATTERN, {
    size: RTR_LOOKUP_LIMIT,
    query: {
      bool: {
        filter: [{ term: { "vcap_request_id.keyword": vcapRequestId } }, { term: { "source_type.keyword": "RTR" } }, { exists: { field: "trace_id" } }],
      },
    },
    sort: [{ "@timestamp": "desc" }],
  });
  return response.hits.map((hit) => mapHitToLogRow({ id: hit._id, source: hit._source })).find((row) => row.traceId.length > 0);
}

async function runTrace(vcapRequestId: string, opts: TraceOpts): Promise<void> {
  const format = parseFormat(opts.format);
  await withOpenSearchClient(opts, async (client) => {
    const logResponse = await client.search(DEFAULT_INDEX_PATTERN, {
      size: TRACE_LOG_LIMIT,
      query: { term: { "vcap_request_id.keyword": vcapRequestId } },
      sort: [{ "@timestamp": "asc" }],
      track_total_hits: true,
    });
    const logRows = logResponse.hits.map((hit) => mapHitToLogRow({ id: hit._id, source: hit._source }));

    if (logRows.length === 0) {
      printNotice(`no logs-cfsyslog-* document has vcap_request_id "${vcapRequestId}" — check the id, or that it falls within this instance's current retention window.`);
    } else if (logResponse.totalHits > logRows.length) {
      printNotice(`showing the first ${String(logRows.length)} of ${String(logResponse.totalHits)} log rows sharing vcap_request_id "${vcapRequestId}" (oldest first) — search --vcap-request-id with a wide enough --since and a higher --limit shows more of them.`);
    }

    const outputRows: Record<string, unknown>[] = logRows.map(logRowToOutputRow);

    if (opts.withSpan) {
      const joinRow = await findJoinRow(client, vcapRequestId, logRows, logResponse.totalHits);
      if (joinRow === undefined) {
        if (logRows.length > 0) {
          printNotice("no RTR row with a real trace id was found for this request id — --with-span has nothing to join on (only RTR rows carry a usable trace id; see the SKILL.md's trace_id note).");
        }
      } else {
        outputRows.push(...(await spanRowsOrNotice(client, joinRow)));
      }
    }

    await emitRows({ command: "trace", format, save: opts.save, rows: outputRows });
  });
}

export function registerTraceCommand(program: Command): void {
  const command = program
    .command("trace <vcap-request-id>")
    .description("every logs-cfsyslog-* document sharing one exact per-hop request id, optionally joined to its OTel trace")
    .option("--with-span", "also fetch the correlated spans from otel-v1-apm-span-* (joins on the matched RTR row's own trace id — see SKILL.md)", false);
  withFormatOption(command);
  withSaveOption(command);
  withTargetOptions(command);
  withCredentialOptions(command);
  command.action(async (vcapRequestId: string, _options: unknown, cmd: Command) => {
    await runTrace(vcapRequestId, cmd.opts<TraceOpts>());
  });
}
