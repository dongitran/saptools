import { createServer } from "node:http";

export const FAKE_USERNAME = "fake-dashboards-user";
export const FAKE_PASSWORD = "fake-dashboards-password";

interface Doc {
  readonly _id: string;
  readonly _source: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RtrDocOptions {
  readonly responseTimeMs?: number;
  readonly request?: string;
}

function rtrDoc(id: string, appName: string, timestamp: string, status: number, vcapRequestId: string, traceId: string, options: RtrDocOptions = {}): Doc {
  return {
    _id: id,
    _source: {
      "@timestamp": timestamp,
      source_type: "RTR",
      app_name: appName,
      app_id: "a0a0a0a0-0000-4000-8000-000000000001",
      space_name: "app",
      organization_name: "acme-demo-org",
      method: "GET",
      request: "/CatalogService/getSettings()",
      ...(options.request === undefined ? {} : { request: options.request }),
      response_status: status,
      response_time_ms: options.responseTimeMs ?? 16.9,
      vcap_request_id: vcapRequestId,
      correlation_id: "22222222-2222-4222-8222-222222222222",
      trace_id: traceId,
      span_id: "beefbeefbeefbeef",
      // Real RTR documents carry dozens of fields the row mapper never reads; these stand in for
      // them, so the `_source` restriction `search` sends is exercised against extra fields.
      x_forwarded_for: "203.0.113.7",
      user_agent: "example-client/1.0",
    },
  };
}

function appLogDoc(id: string, appName: string, timestamp: string, level: string, msg: string, correlationId: string, logger = "remote"): Doc {
  return {
    _id: id,
    _source: {
      "@timestamp": timestamp,
      source_type: "APP/PROC/WEB",
      app_name: appName,
      app_id: "a0a0a0a0-0000-4000-8000-000000000002",
      space_name: "app",
      organization_name: "acme-demo-org",
      level,
      logger,
      msg,
      correlation_id: correlationId,
      // Regression fixture for the verified trace_id gotcha: on an APP-log
      // document this field is unreliable — sometimes a de-hyphenated
      // correlation_id as modeled here, sometimes (a live sample found it
      // fairly often) a genuinely different real trace id instead — and the
      // row-mapper (unit-tested already) must ignore it either way.
      trace_id: correlationId.replace(/-/g, ""),
      instance_id: "0",
    },
  };
}

/**
 * The real CLI is spawned as a subprocess (`runCli`) and reads the actual
 * system clock — unlike the unit tests, there is no `now: () => Date` to
 * freeze. `search`/`count`/`apps` all default to `--since 1h`, so fixture
 * timestamps must stay recent relative to whenever the suite actually runs,
 * not pinned to the date this fixture was authored. Anchored 5 minutes ago,
 * preserving the exact original relative gaps between the four documents
 * (rtr-2 1.957s before rtr-1, app-1 ~3m7.913s before rtr-1, app-2 1.044s
 * before app-1) so sort-order and "same request" groupings are unchanged.
 */
function isoOffsetFromNow(msAgo: number): string {
  return new Date(Date.now() - msAgo).toISOString();
}

/**
 * The documents obj-* and tel-1, added after the original ones, are all
 * older than every original one, so "newest RTR row" and "newest APP-log row" are
 * still rtr-1 and app-1, and no original per-app count changes: obj-* model
 * one OData endpoint hit with different `$filter` values, tel-1 a
 * chatty `metrics-exporter` logger at level error.
 */
function buildDataset(): readonly Doc[] {
  const rtr1Ago = 5 * 60_000;
  const rtr2Ago = rtr1Ago + 1_957;
  const rtr3Ago = rtr1Ago + 300;
  const rtr4Ago = rtr1Ago + 600;
  const app1Ago = rtr1Ago + 187_913;
  const app2Ago = app1Ago + 1_044;
  const olderAgo = 10 * 60_000;
  return [
    rtrDoc("rtr-1", "acme-svc-config", isoOffsetFromNow(rtr1Ago), 200, "11111111-1111-4111-8111-111111111111", "deaddeaddeaddeaddeaddeaddeaddead"),
    rtrDoc("rtr-2", "acme-svc-config", isoOffsetFromNow(rtr2Ago), 500, "44444444-4444-4444-8444-444444444444", "facefacefacefacefacefacefaceface"),
    rtrDoc("rtr-3", "acme-svc-config", isoOffsetFromNow(rtr3Ago), 500, "55555555-5555-4555-8555-555555555555", "0123456789abcdef0123456789abcdef", { responseTimeMs: 10 }),
    rtrDoc("rtr-4", "acme-svc-config", isoOffsetFromNow(rtr4Ago), 500, "77777777-7777-4777-8777-777777777777", "abcdefabcdefabcdefabcdefabcdefab", { responseTimeMs: 200 }),
    appLogDoc("app-1", "acme-svc-user", isoOffsetFromNow(app1Ago), "debug", "GET CatalogService/getSettings()", "cafecafe-babe-4bad-8bad-deadbeefcafe"),
    appLogDoc("app-2", "acme-svc-user", isoOffsetFromNow(app2Ago), "error", "connection refused talking to db", "66666666-6666-4666-8666-666666666666"),
    rtrDoc("obj-1", "acme-svc-object", isoOffsetFromNow(olderAgo), 200, "88888888-8888-4888-8888-888888888888", "11112222333344445555666677778888", { request: "/ObjectService/Items?$filter=id%20eq%201" }),
    rtrDoc("obj-2", "acme-svc-object", isoOffsetFromNow(olderAgo + 100), 200, "99999999-9999-4999-8999-999999999999", "88887777666655554444333322221111", { request: "/ObjectService/Items?$filter=id%20eq%202" }),
    appLogDoc("tel-1", "acme-svc-user", isoOffsetFromNow(olderAgo + 200), "error", "metrics export failed: deadline exceeded", "12121212-1212-4212-8212-121212121212", "metrics-exporter"),
  ];
}

const DATASET: readonly Doc[] = buildDataset();

interface SpanDoc {
  readonly _id: string;
  readonly _source: Record<string, unknown>;
}

function spanDoc(id: string, traceId: string, spanId: string, name: string, kind: string, msAgo: number, serviceName: string): SpanDoc {
  return {
    _id: id,
    _source: {
      traceId,
      spanId,
      name,
      kind,
      startTime: isoOffsetFromNow(msAgo),
      serviceName,
    },
  };
}

/**
 * At least one span shares `rtr-1`'s own `trace_id` ("deaddeaddeaddeaddeaddeaddeaddead" —
 * reused verbatim from `buildDataset()`, never re-invented, so this stays correct if that
 * fixture value ever changes) so `trace --with-span` on `rtr-1`'s `vcap_request_id` has a real
 * match. Timed to start ~100-150ms after `rtr-1`'s own timestamp (a smaller `msAgo` than
 * `rtr1Ago`, i.e. later in time), the way a real inbound request's spans start just after the
 * router logged the request.
 */
const SPAN_DATASET: readonly SpanDoc[] = [
  spanDoc("span-1", "deaddeaddeaddeaddeaddeaddeaddead", "beefbeefbeefbeef", "GET /CatalogService/getSettings()", "SPAN_KIND_SERVER", 5 * 60_000 - 100, "acme-svc-config"),
  spanDoc("span-2", "deaddeaddeaddeaddeaddeaddeaddead", "cafecafecafecafe", "db - SELECT", "SPAN_KIND_CLIENT", 5 * 60_000 - 80, "acme-svc-config"),
];

function getField(source: Record<string, unknown>, field: string): unknown {
  return field in source ? source[field] : undefined;
}

function firstEntry(value: unknown): readonly [string, unknown] | undefined {
  return isRecord(value) ? Object.entries(value)[0] : undefined;
}

/** A rough stand-in for OpenSearch's standard analyzer: lowercase alphanumeric runs. */
function tokens(text: string): readonly string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 0);
}

/**
 * `match`'s real semantics: the query's words are ORed unless `operator: "and"` asks for all of
 * them, and a query that analyzes to no words matches nothing (`zero_terms_query: none`).
 */
function matchesText(fieldValue: unknown, spec: unknown): boolean {
  const query = isRecord(spec) ? spec["query"] : spec;
  const requireAll = isRecord(spec) && spec["operator"] === "and";
  const haystack = new Set(tokens(typeof fieldValue === "string" ? fieldValue : ""));
  const wanted = tokens(String(query));
  if (wanted.length === 0) {
    return false;
  }
  return requireAll ? wanted.every((token) => haystack.has(token)) : wanted.some((token) => haystack.has(token));
}

function matchesClause(source: Record<string, unknown>, clause: Record<string, unknown>): boolean {
  if (clause["match_all"] !== undefined) {
    return true;
  }
  const term = firstEntry(clause["term"]);
  if (term !== undefined) {
    const [rawField, value] = term;
    const field = rawField.replace(/\.keyword$/, "");
    return getField(source, field) === value;
  }
  const terms = firstEntry(clause["terms"]);
  if (terms !== undefined) {
    const [rawField, values] = terms;
    const value = getField(source, rawField.replace(/\.keyword$/, ""));
    return Array.isArray(values) && values.includes(value);
  }
  const prefix = firstEntry(clause["prefix"]);
  if (prefix !== undefined) {
    const [rawField, value] = prefix;
    const fieldValue = getField(source, rawField.replace(/\.keyword$/, ""));
    return typeof fieldValue === "string" && typeof value === "string" && fieldValue.startsWith(value);
  }
  const match = firstEntry(clause["match"]);
  if (match !== undefined) {
    const [field, spec] = match;
    return matchesText(getField(source, field), spec);
  }
  const range = firstEntry(clause["range"]);
  if (range !== undefined) {
    const [field, spec] = range;
    const value = getField(source, field);
    // Like OpenSearch, a range never matches a document that lacks the field.
    if (value === undefined) {
      return false;
    }
    if (isRecord(spec)) {
      const gte = spec["gte"];
      const lte = spec["lte"];
      // Dates compare as instants, as OpenSearch compares them, so an offset or a longer fraction still orders right.
      if (typeof value === "string" && typeof gte === "string" && Date.parse(value) < Date.parse(gte)) {
        return false;
      }
      if (typeof value === "string" && typeof lte === "string" && Date.parse(value) > Date.parse(lte)) {
        return false;
      }
      if (typeof value === "number" && typeof gte === "number" && value < gte) {
        return false;
      }
      if (typeof value === "number" && typeof lte === "number" && value > lte) {
        return false;
      }
    }
    return true;
  }
  return true;
}

function matchesQuery(source: Record<string, unknown>, query: unknown): boolean {
  if (!isRecord(query) || query["match_all"] !== undefined) {
    return true;
  }
  if (isRecord(query["bool"])) {
    const must = Array.isArray(query["bool"]["must"]) ? (query["bool"]["must"] as Record<string, unknown>[]) : [];
    const filter = Array.isArray(query["bool"]["filter"]) ? (query["bool"]["filter"] as Record<string, unknown>[]) : [];
    const mustNot = Array.isArray(query["bool"]["must_not"]) ? (query["bool"]["must_not"] as Record<string, unknown>[]) : [];
    return [...must, ...filter].every((clause) => matchesClause(source, clause)) && !mustNot.some((clause) => matchesClause(source, clause));
  }
  return matchesClause(source, query);
}

/** Applies `_source: { includes: [...] }` the way OpenSearch does, so the CLI only ever sees the fields it asked for. */
function projectSource(source: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown> {
  const sourceSpec = body["_source"];
  const includes = isRecord(sourceSpec) && Array.isArray(sourceSpec["includes"]) ? sourceSpec["includes"] : undefined;
  if (includes === undefined) {
    return source;
  }
  return Object.fromEntries(Object.entries(source).filter(([key]) => includes.includes(key)));
}

/** Honors a leading `@timestamp` sort in either direction; any other or absent sort keeps dataset order. */
function sortedForBody(docs: readonly Doc[], body: Record<string, unknown>): readonly Doc[] {
  const sort = body["sort"];
  const first = Array.isArray(sort) ? firstEntry(sort[0]) : undefined;
  if (first?.[0] !== "@timestamp") {
    return docs;
  }
  const newestFirst = sortedNewestFirst(docs);
  return first[1] === "asc" ? [...newestFirst].reverse() : newestFirst;
}

function sortKey(doc: Doc): { readonly timestampMs: number } {
  return { timestampMs: Date.parse(String(doc._source["@timestamp"])) };
}

/** Newest first, matching `pit-pagination.ts`'s `[@timestamp desc, _doc asc]` — ties broken by array position, simulating `_doc` order. */
function sortedNewestFirst(docs: readonly Doc[]): readonly Doc[] {
  return [...docs].sort((a, b) => sortKey(b).timestampMs - sortKey(a).timestampMs);
}

interface PitState {
  readonly matches: readonly Doc[];
}

const openPits = new Map<string, PitState>();
let pitCounter = 0;

/** The snapshot is frozen newest-first: the CLI's only Point-in-Time caller always sorts `[@timestamp desc, _doc asc]`, so the fake does not re-sort per page. */
function handleOpenPit(_path: string): unknown {
  pitCounter += 1;
  const pitId = `fake-pit-${String(pitCounter)}`;
  openPits.set(pitId, { matches: sortedNewestFirst(DATASET) });
  return { pit_id: pitId };
}

function handleClosePit(body: Record<string, unknown>): unknown {
  const ids = Array.isArray(body["pit_id"]) ? body["pit_id"] : [];
  const results = ids.map((id) => {
    const existed = typeof id === "string" && openPits.delete(id);
    return { successful: existed };
  });
  return { pits: results };
}

function handlePitSearch(body: Record<string, unknown>): unknown {
  const pit = body["pit"];
  const pitId = isRecord(pit) ? pit["id"] : undefined;
  if (typeof pitId !== "string") {
    return { error: { type: "illegal_argument_exception", reason: "missing pit.id" }, status: 400 };
  }
  const state = openPits.get(pitId);
  if (state === undefined) {
    return { error: { type: "search_context_missing_exception", reason: `pit ${pitId} not found (or already closed)` }, status: 404 };
  }
  const matches = state.matches.filter((doc) => matchesQuery(doc._source, body["query"]));
  const size = typeof body["size"] === "number" ? body["size"] : 10;
  const searchAfter = body["search_after"];
  let startIndex = 0;
  if (Array.isArray(searchAfter) && searchAfter.length > 0) {
    const afterIndex = Number(searchAfter[searchAfter.length - 1]);
    startIndex = Number.isFinite(afterIndex) ? afterIndex + 1 : 0;
  }
  const page = matches.slice(startIndex, startIndex + size);
  return {
    pit_id: pitId,
    hits: {
      total: { value: matches.length },
      hits: page.map((doc, index) => ({ _id: doc._id, _source: projectSource(doc._source, body), sort: [sortKey(doc).timestampMs, startIndex + index] })),
    },
  };
}

interface AggBucketGroup {
  readonly key: string | number;
  readonly docs: readonly Doc[];
}

type TermsKey = (source: Record<string, unknown>) => unknown;

/**
 * The fake cannot run Painless, so it emulates the one script the CLI sends — the route-path
 * script, which reads `request.keyword` and cuts it at the first `?`. Any other script gets
 * no key extractor at all, so a regression that sends a different script yields no buckets.
 */
function termsKeyFor(terms: Record<string, unknown>): TermsKey | undefined {
  if (typeof terms["field"] === "string") {
    const field = terms["field"].replace(/\.keyword$/, "");
    return (source) => getField(source, field);
  }
  const script = terms["script"];
  const sourceText = isRecord(script) && typeof script["source"] === "string" ? script["source"] : "";
  if (!sourceText.includes("doc['request.keyword']") || !sourceText.includes("indexOf('?')")) {
    return undefined;
  }
  return (source) => {
    const request = getField(source, "request");
    return typeof request === "string" ? request.split("?")[0] : undefined;
  };
}

function groupByTermsKey(docs: readonly Doc[], keyOf: TermsKey): readonly AggBucketGroup[] {
  const groups = new Map<string | number, Doc[]>();
  for (const doc of docs) {
    const key = keyOf(doc._source);
    if (typeof key !== "string" && typeof key !== "number") {
      continue;
    }
    const bucket = groups.get(key);
    if (bucket === undefined) {
      groups.set(key, [doc]);
    } else {
      bucket.push(doc);
    }
  }
  return [...groups.entries()].map(([key, bucketDocs]) => ({ key, docs: bucketDocs }));
}

function nearestRankPercentile(sortedValues: readonly number[], percent: number): number | undefined {
  if (sortedValues.length === 0) {
    return undefined;
  }
  const rank = Math.ceil((percent / 100) * sortedValues.length);
  const index = Math.min(Math.max(rank, 1), sortedValues.length) - 1;
  return sortedValues[index];
}

function computePercentiles(docs: readonly Doc[], field: string, percents: readonly number[]): Record<string, number> {
  const values = docs
    .map((doc) => getField(doc._source, field))
    .filter((value): value is number => typeof value === "number")
    .sort((a, b) => a - b);
  const result: Record<string, number> = {};
  for (const percent of percents) {
    const value = nearestRankPercentile(values, percent);
    if (value !== undefined) {
      result[`${String(percent)}.0`] = value;
    }
  }
  return result;
}

/** OpenSearch's terms order: most documents first, ties by key ascending. */
function byDocCountThenKey(a: AggBucketGroup, b: AggBucketGroup): number {
  if (a.docs.length !== b.docs.length) {
    return b.docs.length - a.docs.length;
  }
  return String(a.key).localeCompare(String(b.key), "en", { numeric: true });
}

/** `size` cuts the ordered buckets, and what it cut is reported as `sum_other_doc_count`, as the real cluster does. */
function termsAggregation(docs: readonly Doc[], spec: Record<string, unknown>, terms: Record<string, unknown>, keyOf: TermsKey): Record<string, unknown> {
  const groups = [...groupByTermsKey(docs, keyOf)].sort(byDocCountThenKey);
  const size = typeof terms["size"] === "number" ? terms["size"] : 10;
  const kept = groups.slice(0, size);
  const nestedAggs = isRecord(spec["aggs"]) ? spec["aggs"] : undefined;
  return {
    buckets: kept.map((group) => ({
      key: group.key,
      doc_count: group.docs.length,
      ...(nestedAggs === undefined ? {} : buildAggregations(group.docs, nestedAggs)),
    })),
    sum_other_doc_count: groups.slice(size).reduce((total, group) => total + group.docs.length, 0),
  };
}

function buildAggregations(docs: readonly Doc[], aggs: Record<string, unknown>): Record<string, unknown> {
  const aggregations: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(aggs)) {
    if (!isRecord(spec)) {
      continue;
    }
    const terms = isRecord(spec["terms"]) ? spec["terms"] : undefined;
    const keyOf = terms === undefined ? undefined : termsKeyFor(terms);
    if (terms !== undefined && keyOf !== undefined) {
      aggregations[name] = termsAggregation(docs, spec, terms, keyOf);
      continue;
    }
    const missing = isRecord(spec["missing"]) ? spec["missing"]["field"] : undefined;
    if (typeof missing === "string") {
      const field = missing.replace(/\.keyword$/, "");
      aggregations[name] = { doc_count: docs.filter((doc) => getField(doc._source, field) === undefined).length };
      continue;
    }
    if (isRecord(spec["percentiles"])) {
      const percentilesSpec = spec["percentiles"];
      if (typeof percentilesSpec["field"] === "string" && Array.isArray(percentilesSpec["percents"])) {
        const field = percentilesSpec["field"];
        const percents = percentilesSpec["percents"].filter((p): p is number => typeof p === "number");
        aggregations[name] = { values: computePercentiles(docs, field, percents) };
      }
    }
  }
  return aggregations;
}

function handlePlainSearch(body: Record<string, unknown>): unknown {
  const matches = DATASET.filter((doc) => matchesQuery(doc._source, body["query"]));
  const aggs = body["aggs"];
  if (isRecord(aggs)) {
    return { hits: { total: { value: matches.length }, hits: [] }, aggregations: buildAggregations(matches, aggs) };
  }
  // Row-returning plain searches: `trace`'s `vcap_request_id` lookup and `search` when its whole
  // result fits one page. Honors a leading `@timestamp` sort, `size` (with OpenSearch's default when absent)
  // and `_source.includes` the way the real cluster does, so the e2e row assertions see the same
  // order and the same fields a live search would.
  const size = typeof body["size"] === "number" ? body["size"] : 10;
  const page = sortedForBody(matches, body).slice(0, size);
  return { hits: { total: { value: matches.length }, hits: page.map((doc) => ({ _id: doc._id, _source: projectSource(doc._source, body) })) } };
}

function handleSpanSearch(body: Record<string, unknown>): unknown {
  const matches = SPAN_DATASET.filter((doc) => matchesQuery(doc._source, body["query"]));
  return {
    hits: {
      total: { value: matches.length },
      hits: matches.map((doc) => ({ _id: doc._id, _source: doc._source })),
    },
  };
}

function handleMapping(): unknown {
  return {
    "logs-cfsyslog-000099": {
      mappings: {
        properties: {
          level: { type: "text", fields: { keyword: { type: "keyword", ignore_above: 256 } } },
          response_status: { type: "integer" },
          "@timestamp": { type: "date" },
        },
      },
    },
  };
}

export interface FakeOpenSearch {
  readonly url: string;
  readonly close: () => Promise<void>;
  /** How many Point-in-Time searches have been opened so far, so a test can tell which path `search` took. */
  readonly pitOpenCount: () => number;
}

/** Start the fake OpenSearch Dashboards console-proxy server, with Point-in-Time support cf-metrics's/cf-otel's fixtures do not need. */
export async function startFakeOpenSearch(): Promise<FakeOpenSearch> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/console/proxy") {
      res.writeHead(404).end("not found");
      return;
    }
    const expectedAuth = `Basic ${Buffer.from(`${FAKE_USERNAME}:${FAKE_PASSWORD}`).toString("base64")}`;
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    if (req.headers["osd-xsrf"] !== "true") {
      res.writeHead(400).end("missing osd-xsrf header");
      return;
    }
    const path = url.searchParams.get("path") ?? "";
    const method = url.searchParams.get("method") ?? "GET";
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const body: unknown = raw.length > 0 ? JSON.parse(raw) : {};
      const requestBody = isRecord(body) ? body : {};
      let result: unknown;
      if (path.includes("/_search/point_in_time") && method === "POST") {
        result = handleOpenPit(path);
      } else if (path === "_search/point_in_time" && method === "DELETE") {
        result = handleClosePit(requestBody);
      } else if (path === "_search" && isRecord(requestBody["pit"])) {
        result = handlePitSearch(requestBody);
      } else if (path.endsWith("/_mapping")) {
        result = handleMapping();
      } else if (path.endsWith("/_count")) {
        result = { count: DATASET.filter((doc) => matchesQuery(doc._source, requestBody["query"])).length };
      } else if (path.startsWith("otel-v1-apm-span")) {
        result = handleSpanSearch(requestBody);
      } else {
        result = handlePlainSearch(requestBody);
      }
      const status = isRecord(result) && typeof result["status"] === "number" ? result["status"] : 200;
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    });
  });
  return await new Promise<FakeOpenSearch>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${String(port)}`,
        pitOpenCount: () => pitCounter,
        close: async () => {
          await new Promise<void>((done) => {
            server.close(() => {
              done();
            });
          });
        },
      });
    });
  });
}
