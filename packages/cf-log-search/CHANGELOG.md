# Changelog

All notable changes to `@saptools/cf-log-search` are documented in this file.

## Unreleased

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
