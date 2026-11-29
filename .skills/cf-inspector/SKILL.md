---
name: cf-inspector
description: Use when a task involves debugging a Node.js app on SAP BTP Cloud Foundry through remote inspector access, including setting breakpoints or logpoints, capturing variables/scopes/stacks, watching exceptions, evaluating runtime state, listing loaded scripts, opening CF tunnels, or troubleshooting breakpoint path mapping with the cf-inspector CLI.
---

# CF Inspector

## Purpose

Use the `cf-inspector` CLI to drive a Node.js V8 inspector over the Chrome DevTools Protocol without an IDE. Prefer it when a task needs runtime evidence from a SAP BTP Cloud Foundry Node.js app, such as breakpoint hits, variable values, scopes, stack frames, exceptions, or loaded script paths.

If `cf-inspector` is missing, install it from `@saptools/cf-inspector`: `npm install -g @saptools/cf-inspector`.

Treat captured runtime values as sensitive. Snapshots, scopes, logpoints, exception values, and app environment data can contain tokens, user data, credentials, or business payloads. Redact before sharing outside the local task.

Only one local `cf-inspector` process may actively debug the same target. Every
command that opens a debugger session (`snapshot`, `watch`, `exception`, `log`,
`check-breakpoint`, `eval`, and `list-scripts`) acquires a target-scoped lock
before connecting. If `TARGET_ALREADY_DEBUGGED` is returned, do not retry in
parallel or bypass the guard: wait for the reported owner PID to finish. The
lock also covers the inspector target itself, so another port, tunnel, or
address to the same inspector is refused as well. A dead owner's stale lock is
reclaimed automatically. `attach` and `list-targets` are
safe discovery operations and do not acquire this lock. Debuggers on another
machine or outside `cf-inspector` remain the operator's responsibility because
a local lock cannot detect them.

Node keeps the breakpoints a debugger set in worker threads after its
connection is gone. If a `snapshot`, `watch`, or `exception` command is killed
(SIGKILL, out of memory) or loses its tunnel while armed, every worker that then
hits one of its breakpoints stays paused until the app restarts. Never kill
these commands with SIGKILL; stop them with Ctrl+C or SIGTERM, which clean up.
On apps with workers behind a connection that may drop, prefer `log`, which
never pauses, or `--main-only`. A warning that the target "is paused by another
debugger event" in a worker can mean such a leftover pause.

## First Steps

1. Identify whether the user wants a one-shot snapshot, continuous breakpoint watch, logpoint stream, exception capture, runtime evaluation, script listing, or connectivity check.
2. Choose exactly one target mode:
   - Option A: use all of `--region --org --space --app`. `cf-inspector` never inherits ambient `cf target` values and opens/closes the tunnel internally.
   - Option B: use `--port <number>` and optional `--host <host>` when a local inspector or Cloud Foundry tunnel is already running. For a Cloud Foundry tunnel, open it with `cf-debugger` first by reading and following the `cf-debugger` skill.
3. Use live inspector access when the task needs current runtime evidence and the target plus credentials are available. Ask only when the target, credentials, or side effects of pausing the app are unclear.
4. Choose the narrowest command that answers the question.
5. Prefer JSON output for agent workflows. Use `--no-json` only when the user asks for human-readable output.

## Command Choice

Use `snapshot` for one-shot evidence at a line. It sets one or more breakpoints, waits for the first matching pause, captures expressions/scopes/stack, resumes unless `--keep-paused` is set, prints JSON, then exits.

With no isolate selector, snapshot/watch/exception/log automatically attach to
the main isolate and all current or newly-spawned NodeWorkers. Do not iterate
worker indexes. Read the `isolate` field in results to learn which worker ran
the code. Use `--worker-id <id>` to pin one live worker, `--main-only` to ignore
workers, or the legacy `--worker <index>` only when positional selection is
specifically required. `--target <index>` only picks the raw inspector target;
its main isolate and workers are still all attached.

A target started with `node --inspect-brk` or `--inspect-wait` waits for a
debugger before it runs, and so does every worker it starts. `snapshot`,
`watch`, `exception`, and `log` let each isolate run once it is armed and say
so, also when an earlier command started the process; a worker started while no
command is attached waits for the next one. `list-scripts`, `check-breakpoint`,
and `eval` leave the target waiting and note that it has loaded only its first
scripts.

Node can abort a process whose worker threads end within moments of a debugger
setting them up. When 10 workers that started while the command was attached end
within 10 s, each while being set up or within 250 ms of it, cf-inspector stops
setting up new ones and warns `workers that start from now on are not
debugged`; workers that live longer, or that were running when it connected,
never count.
On such an app, prefer `--main-only` (or `--worker-id` for one long-lived
worker), and do not run command after command against it: every connection
sets its workers up again. A hit whose worker ends while it is captured,
including one the app terminates while it is paused, is skipped with a notice.

When an external request or job must run only after debugger setup, pass
`--ready-event` to `snapshot`, `watch`, `exception`, or `log`. Scan stderr
line-by-line, parse JSON object lines while ignoring ordinary progress and
warnings, and trigger only after receiving:

```json
{"event":"breakpoint-armed","schemaVersion":1,"command":"snapshot","sessions":3,"resolvedLocations":2,"timeoutMs":30000}
```

Require `event === "breakpoint-armed"`, `schemaVersion === 1`, and the expected
`command`. Do not guess a startup delay or poll human prose such as
`Waiting up to`. The event is emitted once, after every initially/currently
registered isolate completes arming and before the command waits. Later workers
still auto-arm but are not included in that event's counts, and a worker that
ends while it is being armed, as a pool recycles its workers, is left out of
them. `resolvedLocations` is `null` for
`exception`, and `timeoutMs` is `null` for `log`. No event is emitted unless
`--ready-event` is passed; an explicitly requested event remains visible with
`snapshot --quiet`. With `log --ready-event`, events received while the other
initial sessions are still arming are neither emitted nor counted, so consume
log stdout only after the marker.

```bash
cf-inspector snapshot --port 9229 \
  --bp dist/handler.js:42 \
  --capture 'req.url, this.user' \
  --timeout 30
```

Use `watch` when every hit matters. It pauses briefly per hit, captures expressions, resumes, streams JSON Lines on stdout, and writes a summary trailer to stderr. It runs until `--duration`, `--max-events`, or a signal; its `--timeout` does not end it.

On a line hit hundreds of times a second, keep `watch --condition` with `--capture` to a few minutes: from about 3 minutes on, the app pauses at each full garbage collection, longer each time (about 1 s after 8 minutes, 5 s after 14), until the command detaches. This is V8 behavior with conditions compiled on every hit and side-effect-checked captures.

```bash
cf-inspector watch --port 9229 \
  --bp dist/handler.js:42 \
  --capture 'user.id, payload' \
  --condition 'user.id !== "system"' \
  --duration 30 \
  --max-events 50
```

Use `log` when the app must not pause. It is not free: V8 compiles the logpoint condition on every hit, which costs the app about 0.3 ms per hit, or 0.2 ms when `--condition` is false, so on a line hit thousands of times a second keep `--duration` short. It creates a non-pausing logpoint from a conditional breakpoint expression that reports each hit through a CDP binding (`Runtime.addBinding`), so nothing is written to the app's own stdout or log stream. It streams JSON Lines and never pauses the inspectee: while it is attached, V8 also skips `debugger` statements and exceptions. `--expr` and `--condition` see the frame's `this`, `arguments`, locals, and private class fields (`this.#count`), and each must be a single expression (no trailing `;`). A `--condition` that throws yields an `error` event ("--condition threw: …"). `--at` takes one location; run one `log` per location. Each event carries `value` (a string exactly as returned, or the JSON text of another value) and `type` (`typeof`); values longer than `--max-value-length` are cut inside the inspectee and marked `truncated` with their `originalLength`.

```bash
cf-inspector log --port 9229 \
  --at dist/handler.js:42 \
  --expr 'JSON.stringify({ user: req.user, body: req.body })' \
  --duration 30
```

Use `exception` to catch thrown errors. It pauses on `uncaught`, `caught`, or `all`, captures the exception value and frame data, then resumes unless `--keep-paused` is set.

```bash
cf-inspector exception --port 9229 \
  --type uncaught \
  --capture 'this' \
  --stack-depth 4 \
  --stack-captures 'arguments[0]' \
  --timeout 30
```

Use `eval` for global runtime state, not paused-frame locals. A promise the expression returns is awaited and a rejection exits non-zero; a target that another debugger holds paused answers only once it resumes (after 5 s `eval` says why it waits).

```bash
cf-inspector eval --port 9229 --expr 'process.uptime()'
```

Use `list-scripts` when breakpoints do not bind or path mapping is uncertain.
Without an isolate selector it aggregates the main isolate and every current
worker. Every JSON entry has an `isolate` tag; `--no-json` appends `main` or
`worker:<workerId>` as a third tab-separated column. `--filter` accepts literal
text, `|` alternatives, and `.*` / `.+` wildcards.

```bash
cf-inspector list-scripts --port 9229 --filter '/home/vcap/app|ValidatePayloadWorker'
```

Use `list-targets` to inspect raw targets and worker IDs. Ordinary breakpoint workflows do not need a worker selector. Node numbers workers anew for every connection, so a `--worker-id` from `list-targets` names the same worker only while no worker started or ended in between: list right before pinning, and check the `isolate` field of the result.

```bash
cf-inspector list-targets --port 9229
cf-inspector snapshot --port 9229 --bp dist/worker.js:42
cf-inspector snapshot --port 9229 --worker-id 3 --bp dist/worker.js:42
```

Use `attach` as a connectivity smoke test for an inspector port or CF tunnel.

```bash
cf-inspector attach --port 9229
```

## Targeting

`cf-inspector` has two targeting modes. Choose exactly one.

### Mode 1: Cloud Foundry app auto-tunnel

Use this mode when the user gives a complete region/org/space/app selector. `cf-inspector` starts the tunnel through `@saptools/cf-debugger`, runs the inspector command, and disposes the tunnel on exit. Do not run `cf-debugger start` first.

```bash
cf-inspector snapshot \
  --region eu10 --org example-org --space space-demo --app app-demo \
  --bp dist/handler.js:42 \
  --capture 'req.url, this.user'
```

### Mode 2: Existing inspector port

Use this mode only when a Cloud Foundry tunnel is already listening locally. Open the tunnel with `cf-debugger` first by reading and following the `cf-debugger` skill. After the tunnel is ready, attach `cf-inspector` to the local port:

```bash
cf-inspector snapshot --port 9229 \
  --bp dist/handler.js:42 \
  --capture 'req.url, this.user'
```

Run live CF tunnel/debug commands directly when the task needs current runtime evidence and required credentials such as `SAP_EMAIL` and `SAP_PASSWORD` are already available. Never echo or persist credential values.

### SSH errors in Mode 1

The auto-tunnel needs SSH to the app. `cf-inspector` never enables SSH or restarts an app, and it
has no `--allow-ssh-enable-restart` flag. cf-inspector 0.9.3 prints these cf-debugger failures as
`Error: <message>` without the code, so recognize them by the message text shown in parentheses.

- `SSH_NOT_ENABLED` (`SSH is disabled for <app>`): the app's own SSH flag is off while the space
  still allows SSH. Enabling it needs a restart, which interrupts the app for everyone using it, so
  ask the user before doing either. With their approval, run the command the message prints; with
  `@saptools/cf-debugger` 0.3.1 or newer it already targets the app's API, org, and space:

  ```bash
  cf login -a <api> -o <org> -s <space> && cf enable-ssh <app> && cf restart <app>
  ```

  `cf login` prompts for credentials. Without a terminal, run `cf api <api>`, then `cf auth` with
  `CF_USERNAME` and `CF_PASSWORD` set in its environment, then `cf target -o <org> -s <space>`,
  and then the two commands.
- `SSH_POLICY_DISABLED` (`SSH is disabled for space <space>` or `… for the whole Cloud Foundry
  platform`): a space or platform policy blocks SSH. Do not enable or restart anything; a space or
  org manager has to allow SSH for the space.
- `SSH_PERMISSION_DENIED` (`CF SSH permission was denied`): `cf ssh-enabled` already reports SSH
  as enabled (or could not verify it), so enabling it again does not help. Check that the user has
  the Space Developer role and that the space allows SSH. Suggest a restart only if SSH was
  enabled after the app last started, and only with the user's approval.
- `SSH_STATE_UNKNOWN` (`cf ssh-enabled reported SSH as disabled for <app> without naming …` or
  `Could not verify whether SSH is enabled for <app>`): nothing was changed, because the CLI could
  not tell whether the app, its space, or the platform disables SSH (CF CLI v6 never says). Check
  the space with the `cf space-ssh-allowed` command the message prints, or use CF CLI v7 or newer,
  and ask the user before enabling SSH or restarting the app.

### Tunnels left behind by Mode 1

In cf-inspector 0.9.3, a Mode 1 command that a signal ends cleans up nothing. That happens when its
terminal closes (`SIGHUP`) or on a second `Ctrl+C`, for any command, and already on the first
`Ctrl+C` or a `SIGTERM` for `attach`, `check-breakpoint`, `eval`, `list-scripts`, and
`list-targets`. Its cf-debugger tunnel keeps running, and its session record
and credential-bearing `CF_HOME` stay on disk. The next Mode 1 run for the same app reuses that
tunnel and does not remove it either. Find it with `cf-debugger list` and remove it with
`cf-debugger stop --session-id <id>` once the debugging is done.

## Breakpoints And Mapping

Write breakpoint locations as `file:line`, for example `dist/handler.js:42`. Rule for SAP CAP: do not set breakpoints on `.ts` source files unless the loaded scripts prove sourcemaps expose those `.ts` URLs; target the compiled `.js` path shown by `list-scripts` instead. Pass repeated `--bp` values to race several locations; the first matching pause wins for `snapshot`.

Use `--remote-root` when local source paths need anchoring to remote V8 script URLs:

```bash
--remote-root /home/vcap/app
--remote-root 'regex:^/(home/vcap/app|example-root-.*)$'
--remote-root 'regex:^/home/vcap/app$'
--remote-root '/^\/home\/vcap\/app$/'
```

The path mapper folds extensions within their language, so a local `dist/foo.js` matches inspector URLs ending in `.js`, `.mjs`, or `.cjs`, and `src/foo.ts` matches `.ts`, `.mts`, or `.cts`. A `.ts` breakpoint never binds to the compiled `.js`, whose lines differ; target the compiled `.js` path and line instead.

When a breakpoint does not bind:

1. Run `cf-inspector list-scripts` against the same target.
2. Compare script URLs to the local `--bp` path.
3. Add or adjust `--remote-root`.
4. Retry with a short `--timeout`.

Before retrying, use `check-breakpoint` with the same file and
`--remote-root`. `script-not-loaded` means the file/path mapping does not match
any loaded script; `unbreakable` means the file is loaded but the exact line is
not executable, and each script's `movedTo` names the line V8 would bind a
breakpoint to instead; `breakable` reports concrete locations across attached
isolates. A script entry with `error` could not be checked.

```bash
cf-inspector check-breakpoint --port 9229 --bp dist/handler.js:42
```

## Captures

Pass comma-separated expressions with `--capture` or `--stack-captures`. The parser preserves commas inside objects, arrays, calls, and quoted strings.

```bash
--capture 'user.id, JSON.stringify({ id: user.id, roles: user.roles })'
```

Use `--include-scopes` only when local scope expansion is needed. Scope capture can be large and may expose secrets.

Use `--max-value-length <chars>` when values can be large. Default capture output is bounded, but captured object JSON can still contain sensitive data.

Arrays longer than 1000 elements are read only as far as they are shown, but strings inside a shorter array or inside an object, and every property of an object, are read in full while the target is paused. For an array of large strings or an object with a huge number of keys, capture a narrower expression, such as `items.length`, `items.slice(0, 5)`, or `Object.keys(map).length`.

Use `--stack-depth <n>` and `--stack-captures <expr,...>` for call stack questions. Stack depth is clamped by implementation.

## Conditions And Hit Counts

Use `--condition <expr>` to gate `snapshot`, `watch`, or `log`. The expression runs in the paused frame or inspectee context. Invalid syntax should fail fast with `INVALID_EXPRESSION`.

Use `--hit-count <n>` to skip early hits. It composes with `--condition` through logical AND. Counts start from zero on every run and are removed from the inspectee when the command ends. Each isolate counts its own hits: across workers, `--hit-count 80` fires in the first isolate that runs the line 80 times, not after 80 hits in total. With `--hit-count`, `--condition` must be a single expression (no trailing `;`).

```bash
cf-inspector snapshot --port 9229 \
  --bp dist/handler.js:42 \
  --condition 'req.userId === "abc"' \
  --hit-count 5 \
  --capture 'req.body'
```

## Output Handling

Default command output is JSON except stream trailers:

- `snapshot`, `exception`, `eval`, `list-scripts`, and `attach` print formatted JSON to stdout.
- `log` and `watch` print one compact JSON object per event to stdout.
- `log` and `watch` write a JSON summary trailer to stderr in JSON mode, such as `{"stopped":"max-events","emitted":3}`. `stopped` is `duration`, `max-events`, `signal`, `transport-closed` (the connection went, for example because the target exited), or `output-closed` (the reader of stdout went away, as with `| head -n 1`).
- With `--ready-event`, `snapshot`, `watch`, `exception`, and `log` first write one versioned `{"event":"breakpoint-armed",...}` JSON line to stderr after arming. Treat it separately from stream summary trailers.
- `eval` exits non-zero when JSON output contains `exceptionDetails`.

For agent parsing, read stdout events line by line and parse the final stderr JSON trailer separately.

## Error Codes

Common `CfInspectorError.code` values:

- `MISSING_TARGET`: neither `--port` nor a complete `--region/--org/--space/--app` target was provided.
- `INVALID_ARGUMENT`: numeric flags are not positive integers.
- `INVALID_BREAKPOINT`: location is not `file:line`.
- `INVALID_REMOTE_ROOT`: remote-root regex failed to compile.
- `INVALID_EXPRESSION`: expression or condition did not compile.
- `INVALID_HIT_COUNT`: hit count is not a positive integer in API paths.
- `INVALID_PAUSE_TYPE`: `exception --type` is not `uncaught`, `caught`, or `all`.
- `INSPECTOR_DISCOVERY_FAILED`: `/json/list` did not expose a target.
- `INSPECTOR_CONNECTION_FAILED`: WebSocket handshake or transport failed.
- `TARGET_ALREADY_DEBUGGED`: another live local `cf-inspector` process owns the target; wait for it to finish.
- `CDP_REQUEST_FAILED`: CDP method failed. `Debugger.enable` fails only after 60 s without a new script, so a slow tunnel to a large app is waited out.
- `ABORTED`: a signal stopped a one-shot command; SIGINT, SIGTERM, and SIGHUP all stop any command cleanly and close its tunnel.
- `BREAKPOINT_NOT_HIT`: timeout while waiting for a matching pause.
- `UNRELATED_PAUSE`: target paused elsewhere and strict mode was enabled.
- `UNRELATED_PAUSE_TIMEOUT`: target stayed paused elsewhere until timeout.
