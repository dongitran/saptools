---
name: cf-log-search
description: >-
  Use when a task involves searching SAP BTP Cloud Foundry application logs further back than
  `cf logs`'s short buffer allows — full-text search, filtering by app/space/level/source type,
  finding router-access-log rows by status code or path, RTR-only analytics (error breakdowns,
  latency percentiles, busiest routes), or correlating a request id to its OpenTelemetry trace —
  through the cf-log-search CLI. Queries already-ingested history in SAP Cloud Logging's
  OpenSearch backend (index pattern logs-cfsyslog-*). This is read-only and historical: for
  live/recent tailing use cf-logs instead.
---

# CF Log Search

## Purpose

Use `cf-log-search` to search SAP Cloud Foundry application logs that have already been ingested
into SAP Cloud Logging's OpenSearch backend — full-text search on application log messages,
structured filtering by app/space/level/source type, and exact filtering on router-access-log
fields (HTTP status code, method, path). This answers "did this error happen yesterday, and on
which app" — something `cf logs` cannot do, since Cloud Foundry's loggregator only retains a short
buffer. For live tailing of what an app is doing right now, use `cf-logs` instead.

If `cf-log-search` is missing, install it from `@saptools/cf-log-search`:
`npm install -g @saptools/cf-log-search`.

## First Steps

1. If nothing is known yet, start with `apps` and `sources` to see which CF apps and which
   `source_type` values (RTR router-access-logs vs. APP/PROC/WEB application logs vs. others) are
   actually present in a time window, then `fields` for the queryable field reference (a curated
   list — this index's real field-name space is enormous and dumping it is deliberately not the
   default; pass `--index <one-concrete-index>` only if you need the real mapping — an alias that
   stands for one index works too, a pattern or a list does not).
2. `search` is the core command — time-bounded (`--since`/`--until`, default `--since 1h`),
   filterable by `--app`/`--log-space`/`--level`/`--logger`/`--source-type`, full-text `--query`
   against the message (application-log rows and platform rows such as `CELL`/`STG`/`API` carry
   one; router rows have none, they are already fully structured), and exact
   `--vcap-request-id`/`--correlation-id`/`--status` filters. Router rows can also be narrowed with
   `--method <verb>`, `--path-prefix </path>` (matched against the request, path then query
   string) and `--min-response-ms <ms>`. Each of these filters, like `--since`/`--until`, takes one
   value; giving one twice is an error. `search --limit` is at most 5000 rows, newest first.
   An absolute `--since`/`--until` is read as UTC unless it carries an offset (`Z`, `+07:00`), as
   OpenSearch reads it; `2026-09-12T10:00` needs no seconds. A date alone is midnight UTC at the
   *start* of that day, so `--since 2026-09-11 --until 2026-09-12` is all of the 11th (plus anything
   stamped exactly at the 12th's midnight, since both bounds are inclusive) — releases before 0.5.0
   read a date-only `--until` as the end of that day. A wrong time bound is reported before any
   credential is looked up.
   `--query` is plain words, every one of which must appear, in any order; quotes are ignored and
   lower-case `and`/`or`/`not` are ordinary words. There is no operator syntax: a standalone
   upper-case `AND`/`OR`/`NOT`, `&&`/`||`, a `+`/`-`/`!` in front of a word that starts with a
   letter, or a `*` at a word's start or end — glued to a quote or bracket too — is rejected with
   an explanation, since it would otherwise be matched as one more literal word (`error -timeout`
   would require "timeout"); a sign in front of a number is simply ignored. There is no
   `field:value` syntax either: use `--level`, `--logger` and the other filters. Letters joined by
   `.`, `:`, `_` or `'` form a single word (`com.example.Service`, `prefix:name`, `snake_case`, an
   IP address), so search for the whole token: a fragment of it matches nothing.
   `--exclude-logger <name>` and `--exclude-query <text>` (both repeatable) drop a chatty logger or
   a recurring message. `--exclude-query` drops every row containing all of its words, anywhere and
   in any order, so pick words distinctive to the message and check what it removes with `count`.
   The exclusions never remove router rows, which have no logger or message.
3. `count` answers "how many", without fetching rows — cheap even over a wide time range. It takes
   exactly the same filters as `search`. `count --by <field>` (app, space, level, logger,
   source-type, status or method) breaks the same count down per value in one query, most rows
   first, with rows that lack the field as `(none)`, placed by their count — so the rows add up to
   the plain count — and a notice when `--limit` (default 20, `0` for up to 10000) left values out.
   `--format`, `--save` and `--limit` apply to `count --by` only; plain `count` prints one number.
4. Retention is **not fixed** — it shrinks as ingestion volume grows. Do not assume "logs from N
   days ago" will always be available; if a search that should match something returns nothing,
   check whether the window has aged out before assuming a filter is wrong.

## Two Very Different Row Shapes

Every row has a `source_type`. The two overwhelmingly common ones behave very differently:

- **`RTR`** (router access log): fully structured — `method`, `path`, `responseStatus` (a real
  number), `responseTimeMs`. **No message field** — `search --query` never matches an RTR row.
- **`APP/PROC/WEB`** (application stdout/stderr): a free-text `message` plus the common envelope
  (`level`, `logger`, `appName`, etc.). This is what `--query` full-text search matches — along
  with the platform rows (`CELL`, `CELL/SSHD`, `SSH`, `PROXY`, `STG`, `API`, ...), which carry a
  message too.

## The `traceId` Field — Read This Before Using It

A row's `traceId` is the real OpenTelemetry trace id — joinable to `cf-otel`'s
`otel-v1-apm-span-*` spans — **only when `sourceType` is `RTR`**. On every other row (the
majority, by volume), the same underlying field is a different, unrelated value and `traceId` is
reported as an empty string rather than that misleading value. **Never treat a non-empty `traceId`
as available on anything but an RTR row**, and never reach for the field on an APP-log row hoping
for a trace correlation — there isn't one at this layer (see `vcapRequestId` below instead). Even on
an RTR row the router copies whatever the client sent, so only a well-formed W3C id (32 hex digits,
not all zero; `spanId` 16) is reported, lower-cased — anything else, an e-mail address included, is
reported as empty and never joined on.

For cross-request correlation, use `vcapRequestId` as the input to `trace <vcap-request-id>` —
the per-hop Cloud Foundry request id. `--with-span` does not join via this field as a span
attribute (that approach was tried and found unreliable — see "Correlate a log line to its trace"
below); it joins through the matched RTR row's own `traceId` instead.

## Credential Discovery

Identical mechanism to `cf-otel`/`cf-metrics` (all three query the same Cloud Logging OpenSearch
backend): a Cloud Logging **dashboards** basic-auth credential is discovered via the Cloud
Foundry v3 API, cached on disk, and reused until it expires or is rejected. Pass `--verbose` to
see which binding it came from. If more than one Cloud Logging instance exists in the space, pass
`--service-instance <name>` explicitly.

`cf-log-search` does **not** support `--allow-mint-credential` (unlike its siblings) — if
discovery fails, narrow with `--service-key <name>` or `--fallback-binding-app <name>` (both
repeatable); minting a new credential is not available from this CLI.

```bash
cf-log-search search --app my-app --region br10 --org my-org --space my-space --verbose
```

## Command Choice

Every command but plain `count` accepts `--format table|json|json-compact|csv` (default `table`);
every row-returning command accepts `--save`, which prints `ref=<id>` instead of the result,
retrievable later with `cf-log-search result show <ref>`. A table keeps each row on one line: line
breaks, tabs and terminal control characters in log text are shown as escapes (`\n`, `\u001b`),
and a cell longer than 200 characters is cut with `…` — use `--format json` for the full text.
JSON escapes control characters too and writes a missing value as `null`, saved results included,
so every row has the same keys. The breakdown commands (`apps`, `sources`, `errors`, `latency`,
`top-routes`, `count --by`) list at most 10000 values; a larger `--limit` is refused.
Saved results are log content: they stay under `~/.saptools/cf-log-search/results/` (readable only
by you) for 7 days; `result prune` removes expired ones and `result clear` all of them.

Blind exploration:

```bash
cf-log-search apps --since 24h
cf-log-search sources --since 24h
cf-log-search fields
```

The core search command:

```bash
cf-log-search search --app my-app --level error --since 6h
cf-log-search search --query "connection refused" --since 24h
cf-log-search search --level error --exclude-logger noisy-logger --exclude-query "health check" --since 6h
cf-log-search search --source-type RTR --status 500 --since 1h
cf-log-search search --vcap-request-id 11111111-1111-4111-8111-111111111111
```

Just a count, cheaper than fetching rows, or a breakdown of it:

```bash
cf-log-search count --app my-app --level error --since 24h
cf-log-search count --level error --by app --since 24h
cf-log-search search --source-type RTR --method POST --path-prefix /odata/v4/ --min-response-ms 2000 --since 6h
```

RTR-only analytics (router access logs — meaningless on application log rows):

```bash
cf-log-search errors --since 24h
cf-log-search latency --by route --since 1h
cf-log-search top-routes --since 24h --limit 10
```

A route is the request path with its query string removed, so one OData endpoint called with many
different `$filter`/`$select` values is counted once. Parameters inside the path itself, such as an
OData function call `Fn(a='x',b='y')`, still make separate routes. Pass `--with-query-string` (on
`top-routes`, or on `latency --by route`) to rank each distinct full request separately instead.
Grouping by path runs a small Painless script over every router row in the window: if a very long
window times out, narrow `--since`/`--until`; if an instance rejects inline scripts, fall back to
`--with-query-string`. `latency` leaves out HTTP 101 rows (WebSocket upgrades), whose recorded time
is how long the connection stayed open; `--include-upgrades` keeps them.

Correlate a log line to its trace:

```bash
cf-log-search trace <vcap-request-id> --with-span
```

`--with-span` joins on the matched RTR row's own trace id, not on `vcap_request_id` — only an RTR
row carries a usable trace id (see "The traceId Field" above). A `--with-span` result with no span
rows and a stderr notice about ingestion lag is normal for a very recent request;
retry shortly rather than assuming correlation failed. For a request older than spans take to
arrive the notice says so instead: the request was most likely not sampled, or its spans have aged
out. If the span query itself fails, the log rows are still printed, with a notice, and the command
exits 1. `trace` caps how many log rows and spans it shows; when more match, a stderr notice says
how many there are — use `cf-otel` for a large trace.

Saved results:

```bash
cf-log-search result show <ref>
cf-log-search result list
cf-log-search result prune
cf-log-search result clear
```

Cached credentials:

```bash
cf-log-search credential list
cf-log-search credential clear
```

## Limitations

- **No live tail.** `cf-log-search` is historical/near-real-time (subject to OpenSearch ingest
  lag), never a replacement for `cf-logs`'s live streaming.
- **Retention is not a fixed guarantee.** It is governed by ingest volume and the backend's own
  lifecycle policy; it has been observed to be tens of days but is not contractual and will shrink
  as ingestion grows.

## Troubleshooting

**`search --query` returns nothing for a message you can see with `cf logs`**: confirm the row is
not an RTR row — RTR rows have no message field at all, so `--query` can never match one. Use
`--source-type RTR --status <code>`/`--source-type RTR` filters for router rows instead. Then
check that every word you passed appears in the message as a whole word: a word glued to its
neighbor by `.`, `:`, `_` or `'` only matches as the whole joined token, and one such word is
enough to make an otherwise right `--query` match nothing.

**A filter you expect to match returns nothing**: check the field is filtered as `.keyword` (exact
match), not full text — `--app`/`--log-space`/`--level`/`--logger`/`--source-type` all match the
value exactly, including case. Use `apps`/`sources` to see the real values first. Levels are
whatever the app logs: some apps write both `warn` and `warning`. `--query` needs every word to be
in the message; drop words you are unsure of rather than adding more.

**`search --level error` is all one recurring message**: a single chatty logger or a periodic
failure can be nearly every row of a level. Drop it with `--exclude-logger <name>` or
`--exclude-query <text>` (both repeatable, and `count` takes them too, so you can measure how much
they remove) instead of narrowing the time window.

**Credential discovery fails with "Could not resolve Cloud Logging dashboards credentials"**: the
message lists every service key and fallback binding tried and why. Pass `--service-key <name>` or
`--fallback-binding-app <name>` before concluding the instance has no usable credential at all.

**"Multiple 'cloud-logging' service instances found in this space"**: pass
`--service-instance <name>` explicitly.

**"the cached dashboards credential … may point at an instance that no longer exists"**: the
cached credential's host no longer resolves, or the Cloud Foundry router says its route does not
exist — typically after the instance was deleted or recreated. Pass `--refresh-credential` once to
rediscover it. A credential that OpenSearch rejects (401/403) is dropped and rediscovered
automatically, but only once: a freshly discovered one that is rejected too is reported, not
retried.

**Your own `cf` session traces to a file** (`cf config --trace <file>`): when `cf target` already
matches the requested org and space, credential discovery reuses that session, and cf writes the
service-binding details it reads — secrets included — to your trace file like any other request.
Turn tracing off (`cf config --trace false`) before running `cf-log-search` there.

**"--until … is earlier than the default --since 1h"**: an absolute `--until` older than an hour
ago needs an explicit `--since` as well.

**`count` and `search`'s reported total disagree slightly for what looks like the same query**:
expected when using a relative `--since` with no `--until` (the default) — each command
re-resolves "now" independently at the moment it runs, so the query is really "everything from
(now − duration) onward, with no upper bound." Both edges of that window move between two calls
issued only seconds apart: the lower bound excludes slightly more old documents, while new
ingestion adds slightly more at the top. On a continuously-ingesting tenant this can make the
**later** call's total come out **either slightly higher or slightly lower** — it is a genuine
two-sided drift, not a one-directional "always grows" effect. Verified live twice: back-to-back
calls for the same filters differed by a tiny fraction of the total, once upwards and once
downwards. What indicates a real bug is a *large* discrepancy — much bigger than the ingest rate
times the seconds between calls — not the direction of the difference.

**`trace --with-span` finds the log row but no span**: spans lag log-document availability by a
real, measured delay on this backend. For a recent request, wait and retry before assuming the
trace id is wrong or the request was not sampled; the notice tells the two cases apart by the
request's age.
