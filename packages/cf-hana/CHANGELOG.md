# Changelog

<!-- cspell:words SMALLDECIMAL VARCHAR NEXTVAL NVARCHAR CESU EPIPE HEXTOBIN EHDBOPENCONN EHDBTIMEOUT bigints -->

## 0.10.0

Every item below was found by testing the published 0.9.0 package in two rounds of three test
runs, most of them against a live SAP HANA Cloud 4.00 database (read-only), and was reproduced
before it was fixed.

### Upgrade notes

- `--param` values are checked for more placeholder types. DECIMAL text must be a number (`-`, `+`
  and `e5` were bound as 0). Date and time text must be one of the documented forms, so extra text
  the driver used to ignore (` UTC`, a comma fraction) is refused. Binary placeholders take `0x`
  hex text. DECIMAL values with more than 34 significant digits, which the driver rounded, are
  refused; pass them through `TO_DECIMAL(?)`. Through the API, `undefined`, arrays and plain objects
  are refused as values (use `null` for NULL), so is a `Buffer` for a numeric placeholder, a number
  or boolean on a text placeholder is bound as its text, and a `bigint` works for integer and
  `DECIMAL` placeholders.
- `--read-only` refuses `FOR UPDATE`, `FOR SHARE LOCK` and `SELECT ... INTO` inside subqueries, CTEs
  and set-operation branches too, and an ODBC `{call ...}` escape anywhere in a read.
- `RENAME`, `CREATE OR REPLACE`, `GRANT`, `REVOKE`, `IMPORT`, `EXEC` and `EXECUTE IMMEDIATE` need
  `--allow-destructive`, like `DROP`. `UPSERT INTO`/`REPLACE INTO` are refused; write them without
  `INTO`.
- API: `connect()` refuses bad options before any Cloud Foundry call. That includes a `role` other
  than `runtime`/`hdi`, timeouts outside 1 to 2147483647 ms, a `pool.max` that is not a positive
  whole number, and non-boolean flags: `allowDestructive: "false"` used to allow destructive
  statements. `undefined` in a filter or in `INSERT`/`UPDATE` values is refused (`null` still means
  NULL), and so are `bindingName` and `bindingIndex` that select different bindings, on the CLI too.
  The client keeps its state in private fields, so a `Proxy` around it no longer works.
- `--result-ttl-minutes` is capped at 525600 (365 days).
- API: `listColumns` follows a synonym to the object it stands for, `listCatalogObjects` includes
  synonyms, and `CatalogObjectInfo.type` gains `"SYNONYM"`; the new `describeColumns` also names the
  object.
- `result export` replaces the target through a temporary file in the target's directory, so the
  file is always 0600 and the directory must be writable; a hard link to the old file keeps the old
  content.
- `result search` offsets count code points, as `result show --offset` does; they counted UTF-16
  units.
- Output shapes: JSON output lists each row's members in column order (column names that look like
  integers came first). `columns` gains a `SCALE` column and `result list` a `CREATED_AT` column,
  both after the existing ones; `result list` shows the newest first. A one-column CSV row whose
  value is NULL or empty is written as `""`.
- Usage errors from the argument parser start with `cf-hana:` instead of `error:`.
- Write backups have a random suffix in their file names, and their `.json` now holds the
  statement's and the pre-image's parameter values (the files stay 0600).
- SQL history files are named by UTC date; the metadata cache moves to format version 2, so its
  old files are read again once.

### Security

- `--read-only` checked `FOR UPDATE`, `FOR SHARE LOCK` and `SELECT ... INTO` only outside parentheses,
  so `SELECT * FROM (SELECT * FROM T FOR UPDATE) X` and the same inside a CTE or a `UNION` branch
  passed. They are refused at any depth now, as `NEXTVAL` already was, and so is an ODBC procedure-call
  escape (`SELECT {call P()} ...`, `{?= call F()}`).
- The destructive-statement guard let statements through that replace objects, change privileges or
  run SQL it cannot see: `IMPORT ... WITH REPLACE`, `GRANT`, `REVOKE`, `RENAME`, `CREATE OR REPLACE`,
  and `EXEC`/`EXECUTE IMMEDIATE`. A `DO` block right after a routine's `END` with no `;` between them
  passed too, and so does a `CREATE OR REPLACE` later in a routine chain; the routine chain is now
  walked the way the multi-statement check walks it.
- Logging or serializing a client (`console.log(client)`, `JSON.stringify(client)`) printed the HANA
  user's password and the binding certificate, and the SAP email and password, which were copied into
  the pool even for bare-app connections that never use them. Client state now lives in private
  fields, and the SAP login is held only for explicit selectors; a connection from
  `createDriver().connect()` no longer shows the driver's settings either.
- Nested-array parameters reached the driver's batch mode, so a write through `execute()` would have
  run once per inner array. Arrays and plain objects are refused as values.
- The detached `cf ssh` tunnel process inherited every secret-looking variable of the caller's
  environment except the SAP pair (`GITHUB_TOKEN`, `NPM_TOKEN`, API keys). It now runs without
  `CF_USERNAME`/`CF_PASSWORD`, `VCAP_SERVICES`/`VCAP_APPLICATION`, variables whose names mark them as
  secrets (`TOKEN`, `SECRET`, `PASSWORD`, `PWD`, `PAT`, `API_KEY`, `SSH_KEY`, ...), and values that
  are URLs with a login in them, proxies excepted.
- The pid check before stopping a recorded tunnel was a substring match, so a `node` process whose
  command line held `ssh -L <port>:` got a SIGTERM. The check now reads the arguments and requires
  that tunnel's own `cf ssh ... -L <port>:<host>:` forward.
- An interrupt left running `cf auth`/`cf target`/`cf env` children behind once the temporary CF_HOME
  was deleted; they are stopped first now. A host program's `process.once` signal handler was not
  seen, so cf-hana cut its graceful shutdown short.
- The API ran `cf env` and a HANA login before refusing a statement under `readOnly`, or one with the
  wrong number of parameters, leaving an idle session on the server; it now refuses first, as the CLI
  does.
- `writeSqlBackup({ operation: "../.." })` wrote outside the backups directory; the operation is
  cleaned up like the selector.

### Fixed

Parameters
- DECIMAL and SMALLDECIMAL placeholders bound malformed text as 0, so `WHERE AMOUNT = ?` with `-`
  matched the rows holding 0; they also refused surrounding spaces, and an exponent the driver cannot
  write (`1e20000`) became an unrelated value. They take trimmed number text within range now.
- DECIMAL values with more than 34 significant digits were rounded by the driver, so
  `"1.0000000000000000000000000000000001"` bound as 1; they are refused, with `TO_DECIMAL(?)` as the
  way to pass them.
- DOUBLE and REAL values beyond their range (`1e400`, `1e39` for REAL) failed on the server with
  `the value inf is not acceptable`; they are refused with the range.
- Through the API, `undefined` bound NULL (`execute("UPDATE T SET A = ? ...", [undefined])` wrote
  NULL), and a `Buffer` for a numeric placeholder bound the number in its text
  (`Buffer.from("0x10")` bound 16); both are refused.
- Date and time placeholders refused forms HANA accepts in a literal (a date alone for a TIMESTAMP,
  also through `ADD_DAYS(?, 1)`; `YYYY/MM/DD`; `YYYYMMDD`; `H:MM`), bound `03:04:05 PM` as 03:04:05,
  accepted `x2026-01-02y`, and wrote 59.9995 seconds as second 60. Text is parsed with anchored
  patterns and calendar checks now, and AM/PM is honoured.
- Binary placeholders could not be bound from the CLI at all; `0x` hex text is now taken as the bytes
  (`HEXTOBIN(?)` is suggested otherwise).
- Text placeholders refused API numbers, booleans and bigints (`Argument must be a string`); bigints
  failed even for BIGINT; an unsafe JS integer bound inexactly. Each is handled or refused clearly.
- Refusing a fraction for a placeholder HANA typed as an integer now suggests
  `CAST(? AS DECIMAL(p,s))`, and `TINYINT` range refusals mention that BOOLEAN travels as TINYINT.
- Checking long malformed number text took quadratic time (39 s for 100,000 digits).

Saved results and output
- A one-column CSV row (compact or `--format csv`) whose value was NULL or empty became an empty line,
  which CSV readers skip as no row at all.
- `result show` cut values silently in the row and `--path` views (a DECIMAL `123.4500` shown as
  `123.4`, a DATE as `2026`); every view now says on stderr which cells it did not show exactly, and an
  `--offset` past the end of a value is reported too.
- `result search` reported offsets in UTF-16 units that `result show --offset` misread, so previews
  came back empty after emoji; it also missed number and boolean cells. Offsets are code points now,
  matching uses Unicode case folding without shifting them, and every scalar cell is searched.
- A column aliased `"__proto__"` lost its value in JSON output and in saved results.
- `--path` resolved inherited members (`/constructor`) and non-canonical array indexes (`/01`, `/1e0`).
- The summary's `TRUNCATED_CELLS` was counted at 128 characters whatever `--cell-limit` the query used.
- Compact output showed a line break or tab as a space without counting the cell as compacted, so the
  exact value was not auto-saved; it is now, and the hint only suggests `--cell-limit` when a cell was
  cut. When an automatic save fails, the hint says why instead of suggesting `--save`, which would
  fail the same way.
- Every `result` command and every saving query parsed every saved manifest (100 saved copies of a
  2.1 MB result made `result show` take 9.5 s and `result list` 17.5 s); a small summary beside each
  manifest is read instead. A result saved by an earlier version gets its summary the first time a
  command reads it, and expires as before.
- A manifest with bad content (`columns: [null]`, a bad date, bad base64) failed with raw JS errors or
  printed garbage; it is reported as unreadable. A ref directory without a manifest and a symlinked ref
  are handled the same way everywhere, and a symlink is never followed.
- `result export` kept an existing file's mode (0644 stayed 0644), said nothing when the cell was
  NULL, and printed raw file-system errors; save and store errors now name the path and the step.
  `--output /dev/stdout` (or `/dev/stderr`), and a file one of them is redirected to, is written
  through the stream itself, so the redirect's other output is kept.
- An oversized `--result-ttl-minutes` ran the query and then failed with `Invalid time value`, and
  `--limit 9007199254740991` failed after connecting with a message about `autoLimit`; both are
  refused up front, naming the option.

Command line
- The empty-SQL and read-only checks now run before the `--save`/`--format` checks, so `"" --save`
  says the statement is empty and a write under `--read-only --save` is refused as a write. SQL of
  nothing but `;` and comments is empty, not destructive.
- Under `--read-only`, a `WITH` statement whose CTE list does not parse got the write-backup planner's
  "WITH write refused"; it now gets a read-only reason of its own.
- `columns` and `count` sent a blank schema or table name (`" .T"`, `"S. "`) to HANA, and did not
  accept the SQL-quoted `"S"."T"` form.
- SQL starting with a `--` comment got the bare `unknown option` error; it now points at the `--`
  separator. A refused destructive statement names `--allow-destructive` on a second line (not when
  the flag cannot help, as for two statements or an unclosed parenthesis), and a failed pre-write
  backup says the write did not run.
- The row-limit note named the cap and now also mentions `--no-auto-limit`.
- Explicit selectors are echoed with trimmed parts and a lower-case region, an app name starting with
  `-` is refused instead of reaching `cf env` as an option, a bare name that differs from the app's
  only in case names the app Cloud Foundry reports instead of suggesting a retry, and a failed bare
  `cf env` quotes what cf said. A missing `cf` CLI is reported as such, not as a missing target.

Hints, catalog and suggestions
- The insufficient-privilege hint compared unquoted names as written, so lower-case SQL got
  "none uses schema sales_data" instead of the binding to retry with; it also took the schema of the
  last table in the statement. Names are folded as HANA folds them, and every table the statement
  reads or writes counts, `UPSERT`/`REPLACE` targets and `MERGE ... USING` sources included.
- With `--role hdi` on the binding's own schema, the hint said to leave out `--role hdi` and then to try
  another app; it gives only the role advice now.
- An empty `tables` or `columns` listing of a schema another binding of the app uses now names that
  binding. Unknown `--binding` names and indexes list `index name (schema S)` and suggest a name that
  differs only in case or spaces.
- `columns` listed nothing for a synonym, which is how HDI containers reach each other's tables; it
  lists the columns of the object the synonym stands for and names it. Suggestions include synonyms,
  `count` gives suggestions too, column suggestions look at every table the statement names (aliases
  included), and names that only share a long prefix are no longer suggested.
- A syntax error that HANA reports at the `LIMIT` the automatic row cap appended now says so; a padded
  schema name gets a hint.

Write backups
- A `--` comment before `SET`, `WHERE` or a MERGE clause swallowed the rest of the pre-image, turning
  it into a whole-table copy or a SELECT HANA could not run. Pre-images are now built so no comment
  can, every one is checked offline (balanced parentheses, one value per placeholder), and MERGE
  parameters line up when `WHEN NOT MATCHED` comes first.
- A WITH-prefixed write's pre-image dropped the CTE list, so a table named like a CTE would have been
  backed up instead; the CTE list is kept, and a CTE named like the target is refused. `UPDATE ...
  FROM` copies the whole target, since its `WHERE` refers to the joined tables.
- Backup file names could collide within a millisecond, and files were overwritten silently; names are
  unique and files are created exclusively. The CLI printed the month directory instead of the backup
  file, and the metadata lacked the schema, binding, host and statements needed for a restore; a
  `bigint` parameter made writing the metadata fail after the pre-image was read.
- A write preceded by a `;` (`; DELETE FROM T WHERE ID = 1`, which needs `--allow-destructive`) ran
  without a backup; it is backed up like its bare form.

SSH tunnel fallback
- A slow login on a reachable host (the driver's fixed 5 s wait for its first reply) was taken for an
  unreachable host, so cf-hana opened SSH sessions into unrelated apps; that wait now gets the
  connect timeout and is not taken for an unreachable host (a direct attempt that runs out of its 15 s
  cap in `auto` mode still is).
- A fresh tunnel was thrown away when the caller's `--timeout` was shorter than a tunnelled login, and
  other apps were then SSHed; a cached half-dead tunnel with a short timeout blocked a healthy direct
  path and was never retired. Under a shortened timeout a tunnel is now asked for a TLS handshake:
  one that answers is kept and named in the timeout error, one that does not is stopped, and the run
  carries on directly or through a fresh tunnel.
- A tunnel record that was valid JSON but not a record (another cf-hana version's) blocked tunnelling
  to that host for good; it is taken over after two seconds. The exhaustion error lists only the apps
  a forward was started through, and says so when none was tried.
- A forward that had already exited could still be signalled by its pid, which may by then belong to
  another process, and a fresh tunnel discarded after a long connect attempt was signalled without a
  check; neither happens now.

API and driver
- Nothing bounded the wait for a pooled connection (`pool.max: NaN` queued forever, and
  `client.query()` inside `client.transaction()` on one connection waited for itself); the wait is
  bounded by the new `pool.acquireTimeoutMs`, the call's `timeoutMs` or `queryTimeoutMs`. A caller
  queued behind an open that failed waited out that whole bound; it is served at once now.
- Re-bundling an application that uses the library crashed at import; the version is read lazily and
  recorded as `unknown` when the package's own `package.json` is not there.
- `SET SCHEMA` after login ran outside the connect timeout, so a server that stalled there hung the
  connect forever; login and `SET SCHEMA` now share the connect deadline.
- `selectFrom`, `insertInto`, `update`, `deleteFrom` and statements run inside `transaction()` were
  missing from the SQL history.
- A connection lost before a statement started was reported as failing "before the statement
  finished"; it now says "before the statement's result arrived". The `autoLimit` refusal states the
  accepted range.

### Changed

- `--read-only`, `--allow-destructive`, `--timeout` and `--refresh-tunnel` help say what they cover;
  `--timeout` bounds the connect and each statement, not the whole command.
- `json` output is no longer called lossless: `TIMESTAMP` values carry milliseconds, the precision the
  driver reads.
- The README documents error codes, value types, the API's option checks and history coverage.

### Known limitations

- HANA accepts `24:00:00` as a time (and rolls a timestamp to the next day), but the parameter check
  refuses it; pass `00:00:00` (of the next day) instead.
- Outside `--read-only`, `SELECT {call P()} ...` is not refused, although a bare `{call P()}` needs
  `--allow-destructive`.
- The pre-write backup is a separate statement read just before the write, not in one transaction
  with it, and an `UPSERT ... VALUES` without `WHERE` backs up the whole table. The DDL, privilege
  and unchecked statements that need `--allow-destructive` (`DROP`, `CALL`, `DO`, `IMPORT`, ...) are
  not backed up at all; an unscoped `UPDATE`/`DELETE` is, as a whole-table copy.
- At the default timeout, a half-dead cached tunnel still costs the full connect timeout.
- HANA error messages and column names with characters outside the Basic Multilingual Plane (emoji)
  come back garbled, because the driver decodes them as UTF-8; only cell values are re-encoded.
- CSV records are separated by CRLF; strip the `\r` before reading lines in a shell loop. The package
  is ESM only, and unknown API option keys are ignored.

## 0.9.0

Every item below was found by testing the published 0.8.0 package, most of them against a live SAP
HANA Cloud 4.00 database (read-only), and was reproduced before it was fixed.

### Upgrade notes

- With same-named result columns, `row.ID` now holds the first column's value (it held the last
  one); later columns are `ID_2`, `ID_3`, ...
- `CLOB`/`NCLOB` buffers are now UTF-8. Code that decoded them as CESU-8 itself should decode them
  as UTF-8.
- `selectFrom`, `count`, `update` and `deleteFrom` with a `null` filter value now match the rows where
  that column is NULL; they matched none.
- Integer parameters must be whole-number text: `""`, `"0x10"`, `"1e3"` and `"5.0"` are refused.
- `--read-only` refuses `FOR UPDATE`, `FOR SHARE LOCK`, `NEXTVAL` and `SELECT ... INTO`. `DO` blocks,
  ODBC escapes and statements without a leading keyword need `--allow-destructive`.
- When the reader of its output goes away, a command now carries on without its output and exits with
  its real code; it exited 0 at the first failed write.

### Security

- `--read-only` and the destructive-statement guard could be bypassed with a carriage return. HANA
  ends a `--` comment at a bare carriage return as well as at a line feed, but cf-hana's SQL scanners
  ended it only at a line feed, so SQL after a carriage return inside a comment was invisible to the
  guard while HANA ran it (`' -- \rDELETE FROM T WHERE ID IN (\nSELECT ...)'` passed `--read-only`).
  Every scanner now uses one comment scanner that stops at either character.
- `--read-only` refuses reads that still change database state: `SELECT ... FOR UPDATE` and
  `FOR SHARE LOCK`, which take row locks, `<sequence>.NEXTVAL`, which advances a sequence, and
  `SELECT ... INTO`, which writes its result.
- The destructive-statement guard covers statements whose writes it cannot see. An anonymous
  `DO BEGIN ... END` block ran whatever it contained without the guard or a pre-write backup, an ODBC
  escape such as `{call P()}` avoided the rule for `CALL`, and a statement without a leading keyword
  (a leading `;`, a character the scanner does not read as whitespace) passed as harmless. These, and
  a routine-definition chain that also runs a `DO` block, now need `--allow-destructive`, like `CALL`.
- An interrupted run (Ctrl-C, a tool timeout) no longer leaves a temporary CF_HOME holding live CF
  access and refresh tokens, a tunnel log directory, or a `cf ssh` forward that was not yet recorded.
  They are removed or stopped when the process exits, and on SIGINT, SIGTERM or SIGHUP, after which
  the signal is raised again so the exit code reflects it. A host program that handles that signal
  itself keeps control of the shutdown; the cleanup then runs when the process exits.
- The SSH tunnel process no longer inherits `SAP_EMAIL` and `SAP_PASSWORD`.
- A recorded tunnel pid is signalled only while its command line (from `/proc`, `ps`, or
  Win32_Process on Windows) still is that tunnel's `cf ssh ... -L <port>:...`. Tunnel records survive
  reboots, and the pid of an expired record could belong to an unrelated process, which was sent
  SIGTERM.

### Fixed

- Same-named result columns (`SELECT A.ID, B.ID ...`) kept only the last value and printed it in both
  columns, in every output format. Rows are now read by position: the first column keeps its name and
  later ones become `ID_2`, `ID_3`, ... (the new optional `QueryResultColumn.sourceName` records the
  name HANA reported), and the CLI names the renamed columns on stderr.
- `NCLOB` text with characters outside the Basic Multilingual Plane (emoji, for example) printed
  `U+FFFD` replacement characters in every format, saved result and export. HANA sends such text as
  CESU-8; the driver now rewrites its surrogate pairs as UTF-8.
- Parameter values are checked against the type HANA reports for their placeholder. hdb bound integer
  parameters from `Number(value)`, so `--param ""` bound 0, `0.7` bound 0 and `0x10` bound 16, and a
  filter silently matched the wrong rows. Integer placeholders now take whole numbers in range only,
  `REAL`/`DOUBLE` take number text, and a `BOOLEAN` placeholder (described as `TINYINT`) takes `true`
  and `false`, which failed with `Wrong input for TINYINT type`.
- A connection lost during a statement (a refreshed or expired tunnel, a network drop) crashed the
  CLI with a stack trace from inside hdb, or left it hanging until Node exited with code 13 and no
  message. Running statements now fail with a `CONNECTION` error (also when hdb reports the socket
  failure itself), later ones fail at once, and anything hdb still throws is reported in one line with
  exit code 1.
- `result show --length` and `result search --length` cut every printed field, so the type, length,
  offset and path came out truncated, and a binary window lost bytes. Only the value is limited now,
  in characters for text and in bytes for binary cells.
- Piping output into a reader that stops early (`cf-hana query ... | head`) crashed with an EPIPE
  stack trace; the command now carries on without its output and exits with its real code.
- The insufficient-privilege hint suggested the first other binding of the app whether or not it
  could read the schema. It now names the binding that uses the schema (or says that none does), and
  explains that `--role hdi` connects as the HDI design-time user, which usually cannot read the
  container's objects; empty `tables`/`columns` listings under `--role hdi` say the same.
- A tunnel record file that is not JSON at all (an interrupted write, a full disk) blocked the SSH
  tunnel for that host for good; it is now taken over after a 2-second grace period. A cached tunnel
  whose record is dropped (expired, unanswered, or failing to connect) is now stopped instead of
  running on untracked, but one is kept when only a caller-shortened timeout ran out through it.
- `result search` stopped at its default of 20 matches without saying so; it now notes on stderr when
  `--limit` hid matches. `result show` notes when it printed only part of a value, and the compaction
  hint points at `result export` for exact values rather than presenting `result show` as exact.
- A `--timeout` above 2147483647 ms fired at once with a `TimeoutOverflowWarning` and reported a
  statement timeout; it is now refused.
- The automatic row cap appended its `LIMIT` after a trailing `WITH PARAMETERS (...)` clause, which
  HANA rejects; the `LIMIT` now goes before it, as before `WITH HINT(...)`.
- A connect timeout left the connection attempt running in the background: a pending TCP connect
  kept the process alive until the operating system gave up (the CLI hung after a tunnel fallback had
  already printed its result), and a login that completed stayed open as an idle session. The pending
  attempt is now dropped, and a login that still finishes after the timeout is closed at once.
- A statement timeout waited for the statement before closing the connection, so the statement kept
  running on the server. The connection is now dropped at once through the new optional
  `DriverConnection.destroy()`, which the hdb driver implements and which fails the running
  statement.
- `selectFrom`, `count`, `update` and `deleteFrom` filtered a `null` value with `= NULL`, which never
  matches; they now use `IS NULL`. `buildSelect` (and `selectFrom`) wrote `limit` and `offset` into the
  SQL text unchecked, so a string `limit` went in verbatim; both now take non-negative whole numbers
  only, and `offset` needs a `limit`, as in HANA.
- `Date` parameters, although a declared `SqlParam`, failed on a `TIMESTAMP` placeholder with `Wrong
  input for TIMESTAMP type`. For `DATE`, `TIME`, `TIMESTAMP` and text placeholders they are now bound
  as UTC text (the date, the time, or the full ISO timestamp), for the years 0001 to 9999; a numeric
  placeholder still gets the `Date` itself.
- One HANA binding without a field another binding does not need (`hdi_user` on a plain schema
  binding, for example) made every binding of the app unusable. Only the selected binding is checked
  now, for what its role needs, and the error names the missing field.
- The multi-statement refusal printed `cf-hana:` twice, and an unclosed `(` was reported as content
  after a `;` that the SQL might not have.

### Changed

- The CLI refuses a write under `--read-only` as a write before it checks the parameter count, and
  `CALL` as a non-read. The parameter count of a `WITH`-prefixed write counts the `WITH` clause's
  placeholders too. A statement the guard cannot classify still gets the write-backup planner's reason.
- Empty or comment-only SQL, a blank schema argument to `tables`, and `--binding ""` fail locally.
- The ambiguous-binding error and `info` list every binding as `index name (schema S)`. The client
  info carries them as `availableBindings` (the newly exported `HanaBindingSummary` type).
- Integer option errors name the option: `--limit must be an integer; received "10abc"`.
- `result show`, `result search` and `result export` accept the `ref=q...` line that `--save` prints.
- `count --help` says that it counts the rows of a table or view.

### Known limitations

- `TIMESTAMP` values carry milliseconds, because hdb uses a data format version whose timestamps stop
  there. Select `TO_VARCHAR(<column>, 'YYYY-MM-DD HH24:MI:SS.FF7')` when the full precision matters.
- `--format csv` cannot tell `NULL` from an empty string, and `--format table` cannot tell `NULL` from
  the text `NULL`; `--format json` keeps them apart.
- `result show --path` and `result search` read JSON numbers as JavaScript numbers, so a number with
  more than about 15 significant digits is printed rounded there; `result export` keeps the text.
- Each `CLOB`/`NCLOB`/`BLOB` cell costs one extra round trip. For long result sets of short texts,
  `TO_NVARCHAR(<column>)` (up to 5000 characters) is several times faster.

## 0.8.0

Every item below was reproduced against a live SAP HANA Cloud 4.00 database before it was fixed.

### Fixed

- `columns` now lists the columns of a view. It read only `SYS.TABLE_COLUMNS`, so for a view (most CAP
  entities are exposed as views) it printed `(0 row(s) affected)`. The same lookup feeds the
  invalid-column hint, which therefore never fired for a query against a view either.
- Missing table and view hints work against HANA Cloud. Error 259 there reads `invalid table name:
  Could not find table/view <name> in schema <schema>`, and the name extractor took the word `Could`
  as the object name, so no `Did you mean:` list was ever printed.
- The LOB hint fires for HANA Cloud's wording: error 264 `invalid datatype: "<column>" LOB type in
  ORDER BY clause` (also `GROUP BY` and `distinct select`). Only the older 266/274 wording was matched.
- `BOOLEAN` columns come back as `true`/`false`. hdb negotiates a data format in which the server sends
  `BOOLEAN` with the `TINYINT` type code, so the 0.3.5 normalization (keyed on a `BOOLEAN` type name)
  never ran against a real database. The driver now tells them apart by column length: a genuine
  `TINYINT` always reports 3, a `BOOLEAN` 5 (columns, functions) or 1 (literals).
- Floating `DECIMAL` values (CDS `Decimal` without precision, `SMALLDECIMAL`) are printed as plain
  decimal text: `80`, `0.5`, `-42.75` instead of hdb's `8e+1`, `5e-1`, `-4.275e+1`. The rewrite moves
  the decimal point in the digit string, so no precision is lost; fixed-scale decimals are unchanged.
- The automatic row cap no longer breaks valid SQL: the `LIMIT` is placed before trailing
  `FOR UPDATE`, `FOR SHARE LOCK`, and `WITH HINT(...)` clauses instead of after them, which HANA
  rejected as a syntax error. `FOR JSON` and `FOR XML` statements are no longer capped at all: their
  single result row holds the whole document, so a `LIMIT` would cut rows inside it with no
  truncation notice. The CLI says on stderr that such output is not row-capped.
- The automatic row cap is no longer switched off by a `LIMIT` or `TOP` inside a subquery or CTE, or by
  a `TOP` in one branch of a `UNION`/`INTERSECT`/`EXCEPT`/`MINUS`, each of which caps only its own
  part: such a query returned every row with no row-limit notice. A statement ending in two `--`
  comment lines no longer gets its `LIMIT` inside the first comment.
- `result show --column <c> --path <pointer>` works on `CLOB`/`NCLOB` cells, which the driver returns as
  bytes; it failed with `JSON Pointer requires a text cell` while `result search` read the same cell.
  `result search` also reports a JSON member once when both its key and its value match.
- A `--timeout` shorter than the 15 s tunnel ceiling no longer opens SSH sessions when the database host
  is reachable. A handshake that outlived the short timeout was classified as lost connectivity, so the
  fallback tried `cf ssh` through the target app and then through other apps in the space before
  reporting the same timeout about 27 s later. When the caller shortened the timeout, cf-hana now first
  checks whether the host completes a TLS handshake opened exactly like the driver's own connection
  (the driver's socket factory, so the binding's certificate plus the driver's bundled HANA Cloud
  roots, the same SNI and checks) and, if it does, reports the timeout with a note to raise
  `--timeout` or pass `--tunnel`. A host that does not complete the handshake, and any default or
  longer timeout, keep the tunnel fallback.

### Changed

- `query` refuses a statement that the write-backup planner, `--read-only`, the destructive-statement
  guard, or the `?` parameter count would reject before resolving bindings or opening a database
  session, in the same order the connected flow reports them (a backed-up write is guarded before its
  full parameter count is checked; any other statement has its count checked first).
- Binding selection errors name the CLI flags (`--binding <name>`, `--binding-index <n>`) and list the
  available binding names or the valid index range.
- `info` prints the selected `binding` and, when the app has several, all binding names.
- An empty `tables` or `columns` listing keeps its header instead of printing `(0 row(s) affected)`,
  and stderr says nothing is visible there, naming close matches (including case-only differences).
- `ping` keeps its `OK  <host>  schema=<schema>  <n>ms` line, but `<n>` now measures a statement on an
  already open connection; the number it printed before was mostly connection setup, which is now
  reported on stderr as the first statement's time. Scripts that read `<n>` as connect time should use
  the stderr line. Its `SELECT 1 FROM DUMMY` is no longer recorded in SQL history, like other helper
  SQL. New `HanaClient.ping()`.
- When a result has several columns with the same name, value normalization follows the type of the
  last one, whose value the row holds.
- `result show --path /` explains that `/` names the member with an empty key and that `--path ""`
  addresses the whole document.

## 0.7.0

### Fixed

- Pruning no longer deletes saved results it cannot read. `pruneResultSessions` runs at the head of
  every save, read and list, and it treated four distinct outcomes — file absent, I/O error, invalid
  JSON, unrecognized shape — as one "missing" answer, then `rm -rf`'d the directory. So a
  nominally read-only `result list` destroyed a valid unexpired session whose only difference was a
  newer `version`, and one that was merely unreadable at that moment (a permission error, with the
  data fully intact). Because the self-updater makes mixed versions on one machine normal, that also
  meant an older cf-hana silently wiped a store a newer one had written.

  Reads are now classified, and only an expired session or an empty ref directory is removed. A
  manifest that cannot be read or recognized is left exactly where it is and counted as retained; a
  ref directory holding files under names this version does not know is retained too.

- A saved result with a damaged `expiresAt` is no longer immortal. `Date.parse` returns `NaN` for it
  and `NaN <= now` is `false`, so such a session survived every prune for ever and still read back.
  Expiry now falls back to `createdAt` plus `ttlMinutes`, and a session whose age cannot be
  established by either route is treated as expired.

- One undeletable directory no longer takes the whole store offline. Deletion is attempted per
  session, and the housekeeping prune is best-effort, so `result show` and `result list` keep working
  on intact sessions even when the results directory cannot be listed. `result show` also enforces
  the TTL itself instead of relying on that prune having succeeded.

- `result show` now says which of the three things went wrong. An unreadable manifest and one written
  in a newer format used to report "Saved result not found or expired", which was untrue; both now
  name the file, and a newer format says it was left in place. Added the `RESULT_UNREADABLE` error
  code.

- `result list` reports the ref that actually resolves. The listed ref came from inside the manifest
  while lookup uses the directory name; when those disagreed, `list` advertised a ref that
  `result show` rejected. Expired sessions that prune could not remove are omitted rather than shown.

- Pruning no longer deletes a saved result whose expiry it cannot establish. `resolveExpiryMillis`
  previously fell back to "treat as expired", so a manifest with damaged timestamps had its rows
  deleted even though they were perfectly readable — and a version that changed only the *timestamp
  encoding* (a Temporal `ZonedDateTime`, an ISO week date, epoch millis as a string, or canonical
  ISO with surrounding whitespace, which `Date.parse` does not trim) would have had its data
  destroyed by an older binary. Such a session is now retained and reported, like any other manifest
  this version cannot fully interpret. One rule now covers every case: only an expired session with
  a resolvable date, or a ref directory verified to be empty, is ever deleted.

- A `ttlMinutes` too large to date no longer produces an immortal session. The bound is what a `Date` can hold, not what a float can hold: `Number.isSafeInteger` admits a value whose product with 60000
  reaches 5.4e20, while a `Date` holds at most ±8.64e15 ms — so `createdAt + ttlMinutes` could yield
  a *finite* expiry no clock will ever reach, which survived every prune and was not even counted.
  A derived expiry beyond the `Date` range is now treated as unresolvable, hence retained.

- `result prune` names the refs it left in place instead of only counting them. A retained session is
  omitted from `result list` and no command removes one, so the ref is the only way to find the file.

- `result prune` exits non-zero when it could not delete an expired session. It is the only
  machine-readable health signal the store has, and reporting a partial sweep as success meant
  `if cf-hana result prune; then …` could never detect a store it had failed to clean.

- `PruneOutcome` is now `{ removed, failed, retainedRefs }`. `retained` was a count the user could
  not act on; the refs replace it.

### Changed

- `pruneResultSessions` returns `{ removed, retained, failed }` instead of a bare count.
  `result prune` still prints `removed=N` as its only stdout line and reports retained and
  undeletable counts on stderr. The type is internal to the CLI: `index.ts` deliberately exports no
  part of the result store.

### Known limitations

- A leftover `<ref>.tmp-<pid>` directory from an interrupted save is invisible to `result list`,
  `result prune` and `result clear`, and no TTL reaches it. Reclaim it by hand.
- A retained session is reported by `result prune` but not listed, and there is no `result rm`;
  `result clear` is the only in-tool removal and it removes everything it can see.
- `result list` omits a session it could not read without saying so. Only `result prune` reports
  those.

## 0.6.0

- **Self-updating.** Every command now checks npm for a newer `@saptools/cf-hana` (at most once an hour)
  and, when one exists, installs that exact version and re-runs the command on it, announcing both steps
  on stderr. `SAPTOOLS_AUTO_UPDATE=on|notify|off` controls it (see the README's Updates section); it is
  off by itself in CI, in tests, from a source checkout and inside the re-run. New `cf-hana self-update
  [--check]` forces the check and install now. `--version` now reads `package.json` at runtime. Both come
  from the private, build-time-bundled `@saptools/core` package; the published tarball gains no runtime
  dependency.


## 0.5.4 - 2026-07-26

- **Security fix:** `0.5.3`'s routine/anonymous-block carve-out
  (`isRoutineDefinition`/`isAnonymousBlock`) checked only that a top-level
  `BEGIN` and `END` existed *somewhere* in the string, not that they were
  correctly paired, ordered, or preceded only by plausible header content —
  a bare keyword-existence check, not a structural one. Two independent
  exploit families reopened the exact zero-flags bypass `0.5.3` exists to
  close, in normal mode with no flags required at all:
  1. A reordered/partial body, e.g. `CREATE PROCEDURE p AS DELETE FROM t
     WHERE id=1; DROP TABLE other; END BEGIN` (and the `DO` equivalent).
  2. **(Found by independent review, after this release's first cut
     already shipped internally)** the search for a routine/block's first
     `BEGIN` applied no validation to what it skipped over on the way
     there — it would skip straight past an entire independent,
     `;`-separated statement to reach a later, genuinely well-formed
     `BEGIN ... END`, exempting the smuggled statement along with it, e.g.
     `CREATE PROCEDURE p(x INT); DROP TABLE other; SELECT 1 BEGIN END`.
  Fixed by depth-tracking `BEGIN`/`END` nesting the same way this file
  already depth-tracks parentheses, *and* requiring the region between a
  chunk's header keywords and its own first `BEGIN` to contain no top-level
  `;` and no keyword that could lead an independent, dangerous statement
  from a fixed set (`SELECT`/`CREATE`/`DROP`/`ALTER`/`TRUNCATE`/`RENAME`/
  `COMMENT`/`WITH`/`CALL`/`MERGE`/`UPSERT`/`REPLACE`, plus `INSERT`/
  `UPDATE`/`DELETE` for every header type except `TRIGGER`, since a trigger
  header legitimately references those three as its own event keywords,
  e.g. `BEFORE INSERT` — `MERGE`/`UPSERT`/`REPLACE` have no such legitimate
  role in a trigger header and stay disqualifying for every type). The
  region is also required to skip exactly the routine/trigger's own name
  first (a bare or quoted identifier, optionally schema-qualified) before
  that keyword check runs at all, since a legitimately-named routine can
  coincide with one of those keywords (e.g. an unquoted `replace`) without
  being a smuggled statement — a single identifier token can never itself
  contain a real top-level `;` or a second keyword, so this cannot be used
  to also skip real smuggled content. This closes the reordering bypass, a
  stray `END` with no preceding `BEGIN`, both keywords appearing early with
  real content trailing the close, and both exploit families above. As a
  direct consequence, `0.5.3`'s own disclosed residual limitation — content
  genuinely appended *after* a routine or anonymous block's own real `END`
  — is also closed, for both `CREATE PROCEDURE`/`FUNCTION`/`TRIGGER` and
  `DO` blocks. Chaining several independently-legitimate definitions back
  to back (e.g. two `CREATE PROCEDURE` statements in one call) remains
  allowed, since defining a routine is not itself destructive.
  **Disclosed, narrow residual limitation:** because `TRIGGER` headers are
  exempted from the `INSERT`/`UPDATE`/`DELETE` part of that keyword check
  (to avoid rejecting ordinary trigger event clauses), a chunk that
  specifically disguises itself as `CREATE TRIGGER` and references one of
  those three verbs with no `;` and no `BEFORE`/`AFTER`/`INSTEAD OF` prefix
  at all in its header (e.g. `CREATE TRIGGER t2 DELETE FROM customers
  BEGIN END`, chained after a separate legitimate definition so a real `;`
  exists for the check to matter at all — a fully standalone, semicolon-
  free instance of this shape is already unaffected by this check either
  way, since `hasMultipleStatements` never flags a string with no
  top-level `;` regardless) is not rejected. Distinguishing a legitimate
  trigger event keyword from a bare one requires validating it is actually
  preceded by a trigger-timing keyword, which edges into full
  SQLScript-header grammar parsing — out of scope for this fix, the same
  way parsing a routine body's own contents is out of scope for the
  carve-out itself. This is narrower than either exploit family above: it
  requires specifically choosing `TRIGGER` (not `PROCEDURE`/`FUNCTION`/
  `DO`) as the disguise, using specifically `INSERT`/`UPDATE`/`DELETE` (not
  any other keyword), chained with a real `;` elsewhere in the input.
- **Separately noticed while verifying the fix above, not fixed here:**
  the header-disqualifying keyword set above is a fixed list derived from
  this file's own existing DDL/DML/SELECT/WITH/CALL vocabulary, not every
  keyword that could lead an independent dangerous statement in general —
  `GRANT`/`REVOKE` are notable omissions. This is not unique to the
  routine/block carve-out: a bare, semicolon-free single statement leading
  with an unrecognized keyword (`GRANT`, `REVOKE`, or anything else
  `classifyByKeyword` does not recognize) is *already* treated as
  non-destructive by this guard's existing classifier, with or without any
  routine/trigger wrapper around it, since only a statement's own leading
  keyword and `WHERE`-scope are inspected. Extending the classifier's
  keyword vocabulary to cover `GRANT`/`REVOKE` (and auditing for other
  gaps of the same shape) is a separate, broader task than the
  routine-header validation this release adds, and is not attempted here.
- **Security fix, pre-existing since `0.5.1`/`0.5.2`, broader than
  previously disclosed:** the `WITH`-CTE-list parser (`cteListEndIndex`)
  did not fail closed once a CTE list was itself well-formed — if whatever
  followed it was neither a comma nor a recognizable keyword (e.g. stray
  punctuation), it returned a *defined* result with an empty `""` keyword
  rather than `undefined`, which slipped past the guard's
  unresolved-`WITH` fail-closed check. `0.5.3`'s changelog disclosed a
  narrower version of this gap specific to a semicolon placed mid-CTE-list;
  this follow-up review found the same defect is reachable with no
  semicolon involved at all (`WITH a AS (SELECT 1 FROM DUMMY) !!! DELETE
  FROM customers`). Fixed by requiring the character immediately after a
  completed CTE list to be keyword-shaped (alphabetic) before treating the
  resolution as successful; otherwise it now fails closed exactly like an
  already-malformed CTE list. An unrecognized-but-alphabetic continuation
  (e.g. `EXPLAIN`) is unaffected and continues to resolve and classify
  exactly as before.
- The hand-maintained zero-width/invisible-character allowlist (5 code
  points, added in `0.5.3`) is replaced with a Unicode-property match
  (`\p{Cf}`, the standard "Format" general category), closing several
  realistic gaps it missed — including left-to-right/right-to-left marks,
  soft hyphen, and several invisible math-layout characters — instead of
  only the handful of code points a prior session happened to notice.
  Verified empirically to match every previously-listed code point, match
  none of A-Z/0-9/standard SQL punctuation, and not create any way to hide
  real trailing content.

## 0.5.3 - 2026-07-26

- **Security fix:** the safety guard and pre-write backup planner only ever
  looked at a SQL string's leading statement — nothing checked whether the
  string contained a second, `;`-separated statement after it. A properly
  `WHERE`-scoped write (exactly the kind of statement the guard is designed
  to wave through) could carry an entirely separate, unscoped statement
  (`DELETE FROM t WHERE id=1; DROP TABLE other`) past the guard with **no
  flags required at all**, in both normal and `--read-only` mode. Until this
  release, the only thing preventing a smuggled second statement from
  actually running was SAP HANA's own rejection of multi-statement text —
  behavior this tool never guaranteed and must not be understood to rely on.
  `cf-hana` now refuses any SQL argument containing more than one genuine
  top-level statement, unconditionally — not overridable by
  `--allow-destructive` or `--read-only` — via a structural, quote/comment/
  paren-aware scan for a real (not string-literal, not commented-out,
  not nested) `;` separator, matching the same "cannot safely determine the
  statement's true shape, refuse rather than guess" precedent already
  established for an unresolvable `WITH` clause. The pre-write backup
  planner applies the identical check before doing anything else, since it
  runs on every CLI statement before the main guard does and would otherwise
  fold a smuggled statement straight into its derived backup `SELECT`.
- `CREATE PROCEDURE`/`FUNCTION`/`TRIGGER` definitions **that have a real
  `BEGIN`/`END` body** — and, separately, HANA SQLScript anonymous
  `DO [(...)] BEGIN ... END` blocks — are exempted from this check, since a
  genuine routine/block body legitimately contains many internal,
  top-level-looking semicolons that are not additional smuggled statements.
  An independent review caught that the first implementation of this
  exemption checked only the leading keyword pair (e.g. `CREATE PROCEDURE`)
  with no body required at all, which would have let a bare
  `CREATE PROCEDURE p; DROP TABLE other` skip the multi-statement check
  entirely with no flags required — fixed before release by requiring an
  actual top-level `BEGIN` and `END` to be present. **Disclosed, intentional
  residual limitation:** the exemption still covers the entire
  routine-creation statement once a body is confirmed present, so content
  genuinely appended *after* such a body's own `END` (e.g.
  `CREATE PROCEDURE p AS BEGIN ... END; DROP TABLE other`) is not caught by
  this check either — a full SQLScript `BEGIN`/`END`-nesting-aware parser
  would be required to find where the routine body truly ends, which is out
  of scope for this fix. This narrows a previously-universal gap down to one
  specific, harder-to-reach statement shape; it does not close it completely.
- Also caught by that same review and fixed before release: a lone
  zero-width space or similar invisible Unicode formatting character
  trailing an otherwise ordinary single statement's `;` — a realistic
  artifact of pasting SQL out of a chat app, word processor, or web page —
  was being treated as a smuggled second statement and incorrectly refused.
  An unclosed top-level parenthesis before a genuine `;` separator (itself
  already invalid SQL) also defeated detection and the existing `WHERE`-scope
  check simultaneously; it is now treated the same as an unresolvable `WITH`
  clause — refused outright, since the statement's real shape can't be
  determined.
- Separately noticed while verifying this fix, not fixed here: the `0.5.2`
  `WITH`-CTE-list parser (`cteListEndIndex`) does not fail closed for a `;`
  placed *inside* a multi-CTE list (between two CTE definitions rather than
  after the whole list) — it returns a defined result with an empty
  `keyword` instead of `undefined`. This is not a live guard bypass on its
  own (any input reaching this path also has a genuine top-level `;`, which
  this release's new check independently catches), but it is a real,
  pre-existing gap in the `0.5.2` parser worth a future, narrowly-scoped fix.

## 0.5.2 - 2026-07-25

- **Security fix:** the `0.5.1` fix for `WITH`-prefixed guard bypasses shipped
  with its own gap — a `WITH` statement whose CTE name was a double-quoted
  identifier (e.g. `WITH "x" AS (...) DELETE FROM ...`) was misclassified as
  `unknown` instead of resolving to its real trailing statement, and that
  `unknown` classification was previously treated as non-destructive and
  exempt from the automatic pre-write backup. A quoted-CTE-name write with no
  `WHERE` clause reached the database with no client-side block at all, and
  no backup was attempted for a quoted-CTE-name write of any shape. Anyone
  who upgraded to `0.5.1` believing that release fully closed the `WITH`
  guard-bypass class should know it did not, quite yet — this release does.
  The parser now correctly recognizes a quoted CTE name instead of skipping
  past it as if it were blank space; a genuinely unparseable `WITH` statement
  (for any reason, not only quoting) is now also treated as destructive by
  the safety guard and refuses the pre-write backup outright, rather than
  silently falling back to "not destructive, no backup" as it did before.

## 0.5.1 - 2026-07-25

- **Security fix:** a `WITH`-prefixed write (e.g. `WITH x AS (...) DELETE
  FROM ...`) and a bare `CALL <procedure>()` both previously slipped past
  the `--read-only` and destructive-statement guards entirely — the former
  was always classified as a harmless `SELECT` regardless of what it
  actually did, and the latter was never classified as destructive at all,
  so it ran with no `--allow-destructive` confirmation even in the default
  (non-read-only) mode. Both are now correctly classified and guarded.
  Anyone relying on `--read-only` or the destructive-statement guard as a
  hard trust boundary should treat this as the release that closes that gap.
  The automatic pre-write backup now also correctly recognizes and protects
  a `WITH`-prefixed `UPDATE`/`DELETE`/`UPSERT`/`MERGE`, matching what a
  non-`WITH` equivalent write already produced.
- Disable SAP HANA Cloud's reactive mid-auth redirect on every connection
  (direct and tunneled): on a genuine multi-node HANA Cloud instance, the
  server can redirect an already-established connection to an internal
  per-node hostname that isn't reachable outside SAP's own network, which
  previously defeated the SSH-tunnel fallback by silently abandoning the
  tunnel for a fresh, untunneled connection that failed the same way the
  original direct connection did.
- Fix the SSH-tunnel fallback's candidate discovery calling `cf apps`
  (measured at up to ~20s against a large space) before ever trying the
  already-known target app or a cached "last worked" app, which could
  starve the entire shared fallback budget before a working candidate got a
  chance. Known candidates are now always tried first; `cf apps` is only
  called if none of them work, and is bounded to whatever budget remains
  rather than retried on its own separate timeout/retry policy.
- Cap the direct-connect attempt's own timeout to the tunnel fallback's
  per-candidate ceiling whenever a fallback is available, so a silently
  hanging (rather than actively refused) direct connection can no longer
  consume its full configured timeout before the tunnel path gets a chance
  — lowering the documented worst-case latency from ~85s to ~40s.
- Fix `--refresh-tunnel` leaking the SSH process it superseded; the old
  tunnel is now terminated instead of running until its keepalive elapses.
- Surface a failed tunnel candidate's actual stderr (e.g. "SSH disabled for
  this app") via the existing connectivity status output on stderr, instead
  of discarding it silently.
- Fix a freshly-established or reused tunnel being cached as usable even
  when its own post-connect setup failed in a way that looked like a
  dropped connection rather than a genuine, actionable HANA rejection.
- Bound how long a process waits for another concurrent invocation to
  finish establishing the same host's tunnel, so the entire shared deadline
  can no longer be spent waiting on a leader whose owning process has
  already died.

## 0.5.0 - 2026-07-25

- Add an SSH-tunnel fallback for HANA Cloud hosts unreachable directly (e.g.
  IP-allowlisted landscapes): on a classified connectivity failure, discover
  a jump-host app in the same org/space via `cf apps`, open a local
  `cf ssh -L` port-forward, and retry through it. Zero behavior change when
  the direct connection succeeds.
- Add `--tunnel` to skip the direct attempt and connect via a tunnel
  immediately, and `--refresh-tunnel` to bypass a cached/live tunnel and
  force a fresh attempt. No disable switch: the fallback can only help or
  no-op, and rethrows the original connection error unchanged on total
  failure.
- Persist and reuse the live tunnel under `~/.saptools/cf-hana/tunnel/`
  across every connection this CLI's pool opens and across separate
  invocations run in a row against the same host, with a race-free
  concurrent-establishment marker and automatic reaping of dead or
  cross-org tunnels.

## 0.4.0 - 2026-07-14

- Back up `REPLACE` and matched `MERGE INTO` pre-images, cap backup size, and
  refuse those statements when their target or safe pre-image cannot be derived.
- Confirm every resolved CLI target on stderr, distinguish ambient from explicit
  selectors, and verify direct `cf env` identity against the ambient target.
- Add actionable insufficient-privilege guidance with schema, technical user,
  current binding, and sibling binding names without automatic retries.
- Auto-save exact rows only when compact CSV shortens cells, add
  `--no-auto-save`, and make implicit storage failures non-fatal.
- Add lossless `query --format table|json|json-compact|csv`, flat catalog name
  output, and exact per-command JSON schemas in help while preserving defaults.
- Scope metadata suggestions by binding identity and document the existing
  bounded CF retries and 60-second timeout defaults.

## 0.3.5 - 2026-07-06

- Normalize HANA `BOOLEAN` result columns that arrive from the driver as `1`/`0`
  into JavaScript `true`/`false` values before CLI/API formatting and saved refs.

## 0.3.4 - 2026-07-02

- Keep explicit selector region lookup map-backed so unknown technical keys fail before isolated authentication unless they are added to the maintained SAP CF region catalog.

## 0.3.3 - 2026-07-02

- Fix Cloud Foundry region resolution for indexed SAP regions such as `eu10-005`, representative `eu20`/`us10` indexed endpoints, and China `platform.sapcloud.cn` endpoints.
- Keep bare CLI selectors on the core current-session path so healthy `cf env <app>` calls do not require isolated SAP re-authentication.
- Preserve and validate the current CF API endpoint for auth fallback, reject unsafe endpoint shapes, and keep binding discovery live-only without restoring `cf-sync` cache reads.
- Update `--refresh`, README, and cf-hana skill text to describe the retained compatibility flag truthfully.

## 0.3.2 - 2026-07-01

- Remove the `cf-hana: saved result expires at...` stderr notice from `query --save` output while keeping result refs available for inspection.

## 0.3.1 - 2026-07-01

- Add actionable HANA LOB `ORDER BY`/`GROUP BY` hints that recommend removing LOB columns or wrapping them with `TO_VARCHAR(<column>)`.
- Add invalid-column typo suggestions that inspect target table columns and print close matches to stderr.
- Increase the default saved result TTL from 60 minutes to 7 days.

## 0.3.0 - 2026-07-01

- Add invalid table/view recovery suggestions for failed `query` statements, with nearby table and view names printed to stderr so stdout remains parseable.
- Add a private local metadata cache under `~/.saptools/cf-hana/metadata` with a strict 30-minute TTL and `--refresh-metadata` bypass.
- Include schema-scoped `SYS.TABLES` and `SYS.VIEWS` metadata for suggestions without caching credentials, parameters, result rows, or table data.

## 0.2.0 - 2026-06-25

- Change CLI `query` output for `SELECT`/`WITH` statements to compact CSV and
  remove `--format` from `query`.
- Default bare `SELECT` queries to at most 100 returned rows, with accurate
  N+1 truncation detection.
- Limit visible SELECT data cells to 128 characters by default, configurable
  with `--cell-limit <n>` up to 10,000.
- Add `query --save` and `cf-hana result` commands to save exact returned rows
  for 60 minutes, inspect rows/cells/JSON paths by ref, search saved values,
  export exact cells, and prune local result sessions.
- Keep programmatic query APIs and write backups full-fidelity.

## 0.1.6 - 2026-06-23

- Expand fake-backed E2E coverage for complex `UPDATE` and `DELETE` backups,
  including mixed-case keywords, comments, quoted identifiers, nested queries,
  placeholder filtering, and unscoped writes.
- Verify backup SELECT failures, write failures, filesystem failures, read-only
  mode, malformed SQL, and parameter mismatches cannot bypass backup safety.
- Add opt-in fake-driver statement tracing and deterministic failure injection
  without recording parameter values.

## 0.1.5 - 2026-06-23

- Remove the CLI `--no-backup` opt-out so `cf-hana query` always attempts a
  local backup before running `UPDATE` or `DELETE`.
- Keep backup paths on stderr and keep stdout parseable for table, JSON, and CSV
  output.

## 0.1.4 - 2026-06-23

- Add automatic local CSV backups before CLI `query` runs an `UPDATE` or
  `DELETE`.
- Derive the backup `SELECT` from the write target and top-level `WHERE`
  clause, preserving only the WHERE parameters for `UPDATE` statements.
- Save each backup in its own non-expiring folder with `statement.sql` and
  `backup.csv`.

## 0.1.3 - 2026-06-23

- Add local SQL history for successful direct `query` and `execute` calls under
  `~/.saptools/cf-hana/histories/YYYY-MM-DD.jsonl`.
- Rotate SQL history with five-day retention and keep parameter values,
  credentials, certificates, and result rows out of the history file.
- Keep helper-driven catalog SQL out of user SQL history and document the new
  local state behavior.

## 0.1.2 - 2026-06-23

- Harden connection pooling so queued callers continue after transient reconnect failures.
- Preserve query results when HANA statement cleanup fails and close partially opened clients on schema setup errors.
- Strengthen read-only and destructive-statement checks around comments, quoted identifiers, and unknown statements.
- Improve `explain()` statement isolation, cleanup, and read-only behavior.
- Validate CLI numeric options strictly and align E2E diagnostics with project defaults.

## 0.1.1 - 2026-05-22

- Patch release to publish via npm trusted publishing after the manual `0.1.0` bootstrap.

## 0.1.0 - 2026-05-22

- Initial release: run SQL directly against SAP HANA Cloud databases bound to a Cloud Foundry app, addressed by a `region/org/space/app` selector (or a bare app name).
- Credentials are resolved cache-first via `@saptools/cf-sync`, with an on-demand live Cloud Foundry fetch fallback.
- Includes a `HanaClient` with pooled connections, parameterized queries, transactions, table introspection, query-builder shorthands, a read-only/destructive-statement safety guard, and a `cf-hana` CLI.
