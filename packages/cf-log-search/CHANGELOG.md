# Changelog

All notable changes to `@saptools/cf-log-search` are documented in this file.

## 0.5.0

### Behaviour changes

- **A date-only `--until` now ends where that day begins.** `--until 2026-09-12` is midnight UTC at the start of the 12th; OpenSearch used to round it up to the end of the day, so a script that relied on that now gets one day less. Pass the next day to keep the whole day. More generally an absolute bound is sent as the exact instant typed, read as UTC unless it carries an offset (the order check used to use the local time zone), so `--until …T10:00:00` no longer reaches the end of that second.
- `latency` leaves out HTTP 101 rows (WebSocket upgrades), whose recorded time is how long the connection stayed open; `--include-upgrades` keeps them.
- `apps`, `sources`, `errors`, `latency` and `top-routes` reject a `--limit` above the 10000 values one answer can list, as `search` (5000 rows) and `count --by` do; it used to be cut down silently. `0` means up to 10000.

### Fixed

- A router row's `traceId`/`spanId` is reported only when it is a well-formed W3C id (32 or 16 hex digits, not all zero), lower-cased. The router copies whatever the client sent, so the field could hold any text, personal data included; such a value is now reported as empty, and `trace --with-span` never joins spans on it.
- Time bounds: an hour of 24, a minute or second of 60, an offset beyond 18 hours or a fraction finer than nanoseconds is rejected before any request, instead of by OpenSearch; `2026-09-12T10:00` (no seconds) is accepted; bounds are ordered exactly, years before 0100 included. Both bounds are inclusive, so equal bounds are a one-instant window, except that a date-only `--until` equal to `--since` is refused with advice. An `--until` older than the default `--since 1h` asks for `--since`. All of this is checked before any credential is looked up, so a mistyped bound is no longer reported behind an unrelated credential or Cloud Foundry error.
- An answer that ran on shards but is not a search result — an empty body, JSON without hits, a count or an aggregation missing, a malformed Point-in-Time page — is an error instead of "0" or "(no rows)" at exit 0. An index pattern that matches no index still reads as no rows.
- `trace --with-span`: when the span query fails — including a 403 from a span index this credential may not read — the log rows are still printed, with a notice, and the command exits 1; only a 401 still sends the command back for a fresh credential. The no-span notice tells a recent request (spans can lag; retry shortly) from an older one (most likely not sampled, or aged out).
- Log text can no longer act on the terminal: control characters in table, CSV and JSON output and in notices and errors are written as `\uXXXX` escapes, and CSV shows a bare carriage return as `\r` while keeping real line breaks in quoted fields. A table row stays on one line, line breaks and tabs shown as escapes, and a cell longer than 200 characters is cut with `…`, never inside a character or an escape. JSON, saved results included, writes a missing value as `null`, so every row carries the same keys.
- Credentials: only a cached credential is retried when OpenSearch rejects it; a freshly discovered one that is rejected is reported instead of being rediscovered in vain, and is not kept. A fresh credential is kept for reuse unless OpenSearch rejects it, and a failure to remove a rejected entry no longer hides the retry. When a cached credential's host no longer resolves or its route no longer exists — as after the instance was deleted or recreated — a notice suggests `--refresh-credential`.
- Failure messages: network failures name their cause (DNS, connection refused, TLS) instead of a bare "fetch failed"; an HTTP error body is shown on one line, an HTML error page as its title; a response that is not JSON names its status and content type; a huge `cf` error shows its redacted last lines.
- Credentials are removed from more of what is printed or saved: `Authorization` values, URL userinfo (an `@` in the password included), and secret JSON fields and query parameters (`apikey`, `clientSecret`, `_authToken`, …) in error bodies and `cf` errors. The self-update check drops credentials from a configured registry URL before using or printing it, and ignores one that does not parse. Redaction stays fast on very long text.
- `CLOUD_LOGGING_ALLOW_PARTIAL_SHARDS` turns the partial-shard guard off only for `1`, `true`, `yes` or `on`; any other value, `0` and `false` included, used to turn it off too.
- On SIGINT, SIGTERM or SIGHUP a running `cf` is stopped before its temporary `CF_HOME` is removed, so it cannot write a fresh session back into it, and the directory stays tracked until it is gone. `cf` always runs with `CF_TRACE=false`, so an inherited trace setting cannot print tokens.
- The Point-in-Time is closed by the newest id OpenSearch returned, with its own short deadline, so a slow close no longer holds a finished command.
- `search --limit` above the 5000-row ceiling is rejected up front, naming the ceiling; it used to be cut down silently. A `--limit` that is not a plain positive integer (`1e3`, `0x10`, `5.0`) is rejected.
- `fields --index <name>` lists that index's mapping without needing `--raw`; it used to be ignored. An alias standing for one index is read (and named); one standing for several, or a comma-separated list, is rejected instead of printing an empty list.
- `errors`, `latency` and `top-routes` reject `--app` given twice instead of keeping the last.
- A closed output pipe (`| head`) ends the command quietly instead of with a stack trace, keeping a failing exit code set before it.
- The saved-result directory is made private (0700) when it already existed with a wider mode.

### Added

- `search` and `count`: `--method <verb>`, `--path-prefix </path>` and `--min-response-ms <ms>` to narrow router rows by method, request prefix and response time.
- `count --by <field>` (`app`, `space`, `level`, `logger`, `source-type`, `status`, `method`) breaks the count down per value in one query, most rows first, with `--limit` (default 20), `--format` and `--save`, which plain `count` does not take. Rows without the field are counted as `(none)`, placed by their count, so the rows add up to the plain count, and a notice says how many rows fall in values past the limit.
- `latency --include-upgrades`.
- The operator-syntax rejection of `--query`/`--exclude-query` names the word it objects to.

### Changed

- The curated `fields` reference lists `source_type`, `span_id` and `method` as text with a `.keyword` sub-field, as the live mapping has them, names the platform source types (`CELL/SSHD`, `SSH`, `PROXY`, ...), points at the new filters, and keeps every note short enough for a table cell.
- The package now ships its MIT `LICENSE` file.

### Library

- Importing the package no longer reads `package.json`: the version is read when the CLI starts.
- The published typings stand alone: `pitSearchAll` takes a `PitSearchClient` (exported), a structural type with the one `raw` method it uses, instead of a type from an unpublished workspace package.
- `LogSearchFilters` gains `method`, `pathPrefix` and `minResponseMs`.
- `resolveTimeRange` always returns a `TimeRange` (it falls back to the default `--since`), and `resolveTimeBound` returns an exact instant for an absolute value: the typed digits, with a missing time, fraction or offset spelled out.
- `resolveTraceId`/`resolveSpanId` return only well-formed, lower-cased W3C ids.

## 0.4.0

### Fixed

- `search --query` and `count --query` now require every word of the text to appear in the message, in any order. They used to match rows containing any single one of the words, so common words pulled in unrelated rows, and because results are sorted by time rather than relevance the real matches could be buried among them.
- `top-routes` and `latency --by route` now group router rows by request path, with the query string removed. Every distinct query string (for example each OData `$filter` value) used to count as its own route, which split a busy endpoint into many small rows and could push it out of the ranking entirely. `--with-query-string` keeps the previous grouping.
- `search` no longer reports a result as cut short when `--limit` is exactly the number of matching rows.
- `trace --with-span` finds the router row to join spans on even when its row cap left it out (the router logs a request when it ends, so its row is usually the newest), instead of reporting that there was nothing to join on.

### Added

- `search` and `count`: `--logger <name>`, and the repeatable `--exclude-logger <name>` and `--exclude-query <text>`, to filter by logger and to drop a chatty logger or a recurring message that drowns out the rest of a level. The exclusions never remove router rows.
- `top-routes` and `latency --by route`: `--with-query-string`, to group by the raw request as before. `latency --with-query-string` without `--by route` is an error. If the cluster refuses the route-path script, the error now names `--with-query-string`; if the request times out, it also suggests a narrower window. Auth rejections pass through untouched, so a stale credential is still refreshed.
- `trace` prints a notice, with the exact total, when more log rows or more spans match than it shows, instead of silently returning the first page.

### Changed

- `search` whose `--limit` fits in a single internal page of results (the default does) makes a single plain request instead of opening and closing a Point-in-Time, and every search asks OpenSearch only for the fields a row is built from; a larger `--limit` still pages through a Point-in-Time, and its last page now asks only for the rows still needed. These noticeably shorten a search through the Dashboards console proxy.
- `latency` rounds its percentiles to the precision of the router-row summary in `search`'s message column, in every output format, instead of printing raw estimator floats.
- Stricter input, rejected before any network call:
  - `--status` accepts only a valid HTTP status code; it used to coerce malformed values such as exponent notation, decimals or an empty string.
  - `--query` must contain a word (a letter, digit or emoji) and no operator syntax the search does not support: a standalone upper-case `AND`/`OR`/`NOT`, `&&`/`||`, a `+`/`-`/`!` in front of a word that starts with a letter, or a `*` at a word's start or end — also when glued to a quote or a bracket, as in `-"x"` or `NOT(x)`. A sign in front of a number is simply ignored. Now that every word is required, these would otherwise be matched as literal words — `error -timeout` would require "timeout". Lower-case `and`/`or`/`not` are ordinary words. A blank `--query` used to be ignored and a punctuation-only one matched nothing. `--exclude-query` follows the same rules.
  - `search`/`count` filters that take one value (`--app`, `--level`, `--query`, `--status`, ...) and every command's `--since`/`--until` reject being given twice, instead of silently keeping only the last value.

### Library

- `LogSearchFilters` gains `logger`, `excludeLoggers` and `excludeQueries`; `buildSearchQuery` now emits `{ match: { msg: { query, operator: "and" } } }` for `query` and a `bool.must_not` for the exclusions.
- `pitSearchAll` keeps its signature; it no longer reports `truncated: true` when `maxTotal` is exactly the number of matches, and its last page requests only the hits still needed.
- `CuratedField.appliesTo` gains `"all but RTR"`, now used for `msg`, which platform rows carry as well as application logs.

## 0.3.0

### Added

- `trace <vcap-request-id>` — every `logs-cfsyslog-*` document sharing one exact per-hop request id, with `--with-span` to also pull the correlated `otel-v1-apm-span-*` spans (joined on the matched RTR row's own trace id — verified live to be more reliable than the originally-planned `vcap_request_id`-to-span-attribute join, which depends on an array-encoding workaround and only works on `SPAN_KIND_SERVER` spans).

### Notes

- Span availability lags log-document availability by a real, measured few minutes on this backend; `trace --with-span` reports this explicitly rather than treating a temporarily-empty result as a failure.

## 0.2.0

### Added

- `errors`, `latency`, and `top-routes` — RTR-only analytics over `logs-cfsyslog-*`'s already-structured router-access-log fields (status codes, response times, request paths).

## 0.1.1

### Changed

- No functional changes. Version bump to verify the package's npm publish pipeline (`.github/workflows/cf-log-search.yml`) end-to-end.

## 0.1.0

### Added

- Initial release: `search`, `count`, `fields`, `apps`, `sources`, `result`, and `credential` commands querying `logs-cfsyslog-*`, the historical application-log index SAP Cloud Logging's OpenSearch backend already ingests — full-text and structured search far beyond `cf logs`'s short recent-only buffer.
- Built on `@saptools/core`'s shared Cloud-Logging target resolution, dashboards-credential discovery/cache, and OpenSearch client — the same mechanism `@saptools/cf-otel`/`@saptools/cf-metrics` use.
- A dedicated Point-in-Time-based pagination helper for reliable `search_after` paging over an index with no natural unique sort key (verified live: this index has none, unlike `cf-otel`'s spans).
- Safe handling of the verified `trace_id` field ambiguity: the real OTel trace id only on `RTR` rows, never misread as one on any other `source_type`.
