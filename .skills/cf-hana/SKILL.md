---
name: cf-hana
description: Use when a task involves running SQL, inspecting saved query refs, or discovering schemas, tables, and columns in SAP HANA Cloud databases bound to SAP BTP Cloud Foundry apps through the cf-hana CLI. Covers selector/app targeting, binding choice, read-only SELECT workflows, explicit writes, compact or structured output, saved result refs, and local result inspection.
---

<!-- cspell:words NEXTVAL -->

# CF HANA

## Purpose

Use `cf-hana` for SQL access to SAP HANA Cloud databases bound to SAP BTP Cloud Foundry apps through a `region/org/space/app` selector. Prefer read-only usage. Run writes such as `UPDATE` only when the user explicitly asks for them.

If `cf-hana` is missing, install it from `@saptools/cf-hana`: `npm install -g @saptools/cf-hana`.

## First Steps

1. Identify whether the user wants SQL data, schema discovery, connectivity debugging, saved-ref inspection, or an explicit write.
2. When the user gives only a bare app name, pass it directly and verify the stderr target notice. The CLI fails closed if `cf env` identity differs from the ambient target. Prefer a full `region/org/space/app` selector for writes. If the tool cannot find an active context, ask for the full selector.
3. Use live HANA access only when current database state is needed and the target plus credentials are available.
4. For `SELECT` or `WITH`, use `--read-only --save` when follow-up inspection is likely, or `--format json` for full-value machine output (it keeps `NULL` apart from empty text; `TIMESTAMP` values carry milliseconds).
5. With explicit `--save`, treat the first output line as the ref (`ref=q...`) and the remaining output as compact CSV. `result` commands accept that line as is.

## Safe Live Usage

Use only the command that matches the question:

```bash
cf-hana info eu10/example-org/space-demo/app-demo --read-only
cf-hana ping eu10/example-org/space-demo/app-demo --read-only
cf-hana ping app-demo --read-only
```

For user-provided SQL:

- Run `SELECT` or `WITH` with `--read-only`; add `--save` for a reusable ref or
  choose `--format <value>` for full values on stdout, but do not combine them.
- Pass values with repeated `--param <value>` for `?` placeholders. Each value is
  checked against its placeholder's type: integer placeholders need whole numbers,
  and a `BOOLEAN` placeholder takes `true`/`false`.
- If the SQL starts with a `--` comment, put it after a `--` argument
  (`cf-hana query <selector> --read-only -- "-- note ..."`).
- Run any DML or DDL write—including `INSERT`, `UPDATE`, `UPSERT`, `REPLACE`,
  `MERGE`, and `DELETE`—only when explicitly requested.
- Do not use `--allow-destructive` unless the user explicitly requests that risk.
- Do not quote sensitive cell values in summaries unless they are necessary for the task.

## Command Choice

Use `query` for reads. Output is compact CSV; default max rows is 100, and default max visible cell text is 128 characters:

```bash
cf-hana query eu10/example-org/space-demo/app-demo "SELECT ID, STATUS FROM ORDERS WHERE STATUS = ?" \
  --param OPEN --read-only --save
```

Use `--limit <n>` to request more than 100 rows. Use `--cell-limit <n>` to change visible cell length, up to 10,000. If compact output truncates cells, the CLI auto-saves exact rows and prints a concrete ref on stderr; use `--no-auto-save` to opt out.

For full values on stdout, use `query --format json|json-compact|csv|table`; only the JSON formats (`json`, `json-compact`) keep `NULL`, an empty string, and the text `NULL` apart. Do not combine `--save` with `--format`. `json-compact` returns a flat value array for one query column and row objects otherwise. Columns that share a name (`A.ID, B.ID`) come back as `ID`, `ID_2`, ... with a stderr note; give them `AS` aliases to choose the names.

Use the saved ref for follow-up inspection:

```bash
cf-hana result show q7f3a9c2b
cf-hana result show q7f3a9c2b --row 1
cf-hana result show q7f3a9c2b --row 1 --column CONTENT --length 1000
cf-hana result show q7f3a9c2b --row 1 --column PAYLOAD --path /items/0
cf-hana result search q7f3a9c2b "ready"
cf-hana result export q7f3a9c2b --row 1 --column CONTENT --output content.txt
```

`--path` reads JSON in text cells, including `NCLOB`/`CLOB`; use `--path ""` for the
whole document (`/` means a member with an empty key). `result show` prints at most
`--length` characters (default 128) on one line and says on stderr when it cut a value;
use `result export` for the exact value. `result search` prints at most `--limit`
matches (default 20) and says on stderr when there were more. For long result sets
with `CLOB`/`NCLOB` columns, `TO_NVARCHAR(<column>)` (up to 5000 characters) is much
faster, since every LOB cell costs a round trip.

Use `query` for explicit writes; there is no separate `update` command. Do not pass `--read-only` for writes:

```bash
cf-hana query eu10/example-org/space-demo/app-demo "UPDATE ORDERS SET STATUS = ? WHERE ID = ?" \
  --param CLOSED --param 42
```

The CLI backs up `UPDATE`, `UPSERT`, `REPLACE`, matched `MERGE`, and `DELETE`
pre-images before executing. One of those writes is refused if its required
pre-image cannot be derived or stored, even with `--allow-destructive`.

Use `tables` and `columns` for schema discovery; `columns` describes tables and views,
and for a synonym (how HDI containers reach each other's tables) the object it stands
for, named on stderr, while `tables` lists tables only (query `SYS.VIEWS` for views).
Schema and object names are case-sensitive as stored (usually upper case); an empty
listing prints a stderr note naming a differently-cased schema, close table, view and
synonym names, or the binding of the app that uses that schema (it can also mean a
missing privilege). Use `json-compact` for flat name lists:

```bash
cf-hana tables eu10/example-org/space-demo/app-demo APP_SCHEMA --format json
cf-hana columns eu10/example-org/space-demo/app-demo APP_SCHEMA.ORDERS --format json
cf-hana tables eu10/example-org/space-demo/app-demo APP_SCHEMA --format json-compact
```

Use `count` when only cardinality is needed:

```bash
cf-hana count eu10/example-org/space-demo/app-demo APP_SCHEMA.ORDERS
```

Key options:

- `--refresh`: deprecated compatibility flag; binding discovery is already live. Use `--refresh-metadata` only for the table/view suggestion cache.
- `--role runtime|hdi`: choose the binding user.
- `--binding <name>` or `--binding-index <n>`: disambiguate HANA bindings.
- `--timeout <ms>`: set the connect timeout and each statement's timeout. It is not a
  deadline for the whole command: Cloud Foundry lookups and the SSH tunnel fallback take
  extra time.
- `--limit <n>`: request more than the default 100 rows for bare reads.
- `--cell-limit <n>`: change visible cell length for compact CSV.
- `--no-auto-save`: do not retain exact rows when compact output truncates cells.
- `--format table|json|json-compact|csv`: request full-value query output or catalog formats (only the JSON formats keep `NULL` apart from empty text).
- `--result-ttl-minutes <n>`: change explicit or automatic saved-result expiry.
- `--read-only`: block every write, and reads that change state anywhere in the
  statement, subqueries included (`FOR UPDATE`, `FOR SHARE LOCK`, `NEXTVAL`,
  `SELECT ... INTO`, `{call ...}`). A read must start with `SELECT` or `WITH`.
- `--param <value>`: values are checked against each placeholder's type. Dates take
  `YYYY-MM-DD` (also `YYYY/MM/DD`, `YYYYMMDD`; a date alone works for a TIMESTAMP),
  times `HH:MM[:SS]`, binary values `0x<hex>`; to pass a fraction where HANA typed
  the `?` as an integer, write `CAST(? AS DECIMAL(p,s))`.
- `--allow-destructive`: only for explicit user-requested destructive work. `CALL`,
  `DO` blocks, `EXEC`, `IMPORT`, `GRANT`/`REVOKE`, `RENAME` and `CREATE OR REPLACE` need
  it too, and none of those (nor `DROP`/`TRUNCATE`/`ALTER`) is backed up before it runs.
- `--tunnel`: skip the direct connection attempt and connect via an SSH
  tunnel through the target app or another app in the same org/space immediately.
- `--refresh-tunnel`: stop the cached SSH tunnel so the next tunnel this command
  needs is opened fresh.

## Troubleshooting

If selector resolution fails for a bare app name (no active context found), ask the user to provide the full `region/org/space/app` selector.

If credentials are missing for explicit selectors or auth fallback, ask for valid SAP credentials in the environment or equivalent secure input; never print those values.

If multiple HANA bindings exist, the error and `info` list each one as
`index name (schema S)`; pick the binding whose schema holds the data, or ask for the
intended binding name or index:

```bash
cf-hana info eu10/example-org/space-demo/app-demo --binding <name>
cf-hana info eu10/example-org/space-demo/app-demo --binding-index 0
```

If HANA reports insufficient privilege, use the CLI hint: it names the current
technical user and the binding of the app that uses the schema, if any. Retry with
that `--binding <name>` or another pinned app selector only after choosing it; the
CLI does not retry automatically. With `--role hdi`, the HDI design-time user
usually cannot read the container's objects; leave out `--role hdi` to read them.

If a query is too broad, add a `WHERE` clause or use `--limit <n>`. Keep `--read-only` enabled unless the user explicitly requests a write.
`FOR JSON`/`FOR XML` queries are never auto-capped; write `LIMIT <n>` before `FOR JSON`/`FOR XML` to bound the document.

If a direct connection fails (e.g. an IP-allowlisted HANA Cloud instance),
`cf-hana` automatically retries through an SSH tunnel via another app in the
same org/space — no separate action is needed. If a host is already known
from a prior command in this session to need a tunnel, pass `--tunnel` to
skip the direct attempt and its connect-timeout cost. If every candidate app
fails too, the original connection error is preserved unchanged; do not
retry with a different selector without checking with the user first.

If a shortened `--timeout` expires while the host still completes a TLS
handshake, the CLI says so and skips the tunnel. Raise `--timeout` (the HANA
handshake can need several seconds from distant regions; 15000 or more keeps the
tunnel fallback), or pass `--tunnel` if the host is known to need one.
