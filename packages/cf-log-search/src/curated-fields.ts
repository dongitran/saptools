export interface CuratedField {
  readonly field: string;
  readonly type: string;
  readonly appliesTo: "all" | "all but RTR" | "RTR only" | "APP-log only";
  readonly notes: string;
}

export const CURATED_FIELDS: readonly CuratedField[] = [
  { field: "@timestamp", type: "date", appliesTo: "all", notes: "the only safe time field — raw timestamp (no @) is mapped long but arrives as an ISO string, so it is silently _ignored on every document" },
  { field: "source_type", type: "text (+.keyword)", appliesTo: "all", notes: "RTR (router), APP/PROC/WEB (the app's own output), APP/TASK/<8-hex> (a one-off task), and platform rows — CELL, CELL/SSHD, SSH, PROXY, STG, API; `sources` lists what a window really holds" },
  { field: "app_name", type: "text (+.keyword)", appliesTo: "all", notes: "" },
  { field: "app_id", type: "text (+.keyword)", appliesTo: "all", notes: "a normal hyphenated CF GUID — unlike metrics-*'s aliased fields, no remove_hyphens normalizer here" },
  { field: "space_name", type: "text (+.keyword)", appliesTo: "all", notes: "" },
  { field: "organization_name", type: "text (+.keyword)", appliesTo: "all", notes: "" },
  { field: "level", type: "text (+.keyword)", appliesTo: "APP-log only", notes: "RTR rows carry no level field at all" },
  { field: "logger", type: "text (+.keyword)", appliesTo: "APP-log only", notes: "filter with --logger; --exclude-logger drops a chatty logger that drowns out the rest of a level" },
  { field: "msg", type: "text (+.keyword)", appliesTo: "all but RTR", notes: "the full-text field, on application and platform rows alike: --query needs every word, --exclude-query drops matches; RTR rows have none — they are already split into method/request/status" },
  { field: "correlation_id", type: "text (+.keyword)", appliesTo: "all", notes: "coarse: one value spans many requests and many OTel traces, not a per-hop id" },
  { field: "vcap_request_id", type: "text (+.keyword)", appliesTo: "all", notes: "the per-hop request id, the input to trace; --with-span joins spans through the matched RTR row's own traceId, not through this field" },
  { field: "trace_id", type: "text (+.keyword)", appliesTo: "all", notes: "a real OTel trace id only on RTR rows, and only when well-formed (the router copies what the client sent); unreliable on every other row — read it through resolveTraceId(), never directly" },
  { field: "span_id", type: "text (+.keyword)", appliesTo: "RTR only", notes: "paired with trace_id's RTR-only, well-formed-only guarantee — see resolveSpanId()" },
  { field: "method", type: "text (+.keyword)", appliesTo: "RTR only", notes: "filter with --method" },
  { field: "request", type: "text (+.keyword)", appliesTo: "RTR only", notes: "path and query string; top-routes/latency --by route group by the path alone (--with-query-string for the raw value); aggregate on request.keyword; filter with --path-prefix" },
  { field: "response_status", type: "integer", appliesTo: "RTR only", notes: "a real mapped number — filter with --status, not a text match" },
  { field: "response_time_ms", type: "float", appliesTo: "RTR only", notes: "filter with --min-response-ms; on a 101 (WebSocket upgrade) row it is how long the connection stayed open, which latency leaves out unless --include-upgrades" },
  { field: "backend_time_ms", type: "float", appliesTo: "RTR only", notes: "" },
  { field: "user_agent", type: "text (+.keyword)", appliesTo: "RTR only", notes: "" },
  { field: "x_forwarded_for", type: "text (+.keyword)", appliesTo: "RTR only", notes: "" },
];
