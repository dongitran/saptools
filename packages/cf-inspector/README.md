<div align="center">

# 🔍 `@saptools/cf-inspector`

**Set breakpoints, capture variable snapshots, and evaluate expressions on a remote Node.js process — over the Chrome DevTools Protocol, no IDE required.**

Built so an AI agent (or a CI job) can drive a debugger from a single shell command. Pairs with [`@saptools/cf-debugger`](https://www.npmjs.com/package/@saptools/cf-debugger) when the target lives behind a Cloud Foundry SSH tunnel.

[![npm version](https://img.shields.io/npm/v/@saptools/cf-inspector.svg?style=flat&color=CB3837&logo=npm)](https://www.npmjs.com/package/@saptools/cf-inspector)
[![license](https://img.shields.io/npm/l/@saptools/cf-inspector.svg?style=flat&color=blue)](./LICENSE)
[![node](https://img.shields.io/node/v/@saptools/cf-inspector.svg?style=flat&color=339933&logo=node.js&logoColor=white)](https://nodejs.org)

[Install](#-install) • [Quick Start](#-quick-start) • [CLI](#-cli) • [How it works](#-how-it-works)

</div>

---

> **Debug-session safety:** only one local `cf-inspector` process may actively
> debug a given target at a time. Concurrent CDP debugger clients can receive
> the same pause and race `Debugger.resume`, disrupting the target and real
> application traffic. A second local invocation now fails before connecting
> with `TARGET_ALREADY_DEBUGGED`; wait for the named owner process to finish.
> The lock covers the inspector target itself as well, by the id it lists, so
> another port, tunnel, or address that reaches the same inspector is refused
> too. Locks left by dead processes are reclaimed automatically; they live in
> `~/.saptools/cf-inspector/locks`, or under `CF_INSPECTOR_STATE_DIR` when set.
> Debuggers running on another machine or outside `cf-inspector` cannot be
> detected by this local guard and must still be coordinated operationally.
>
> **Workers and dropped connections:** Node keeps the breakpoints a debugger
> set in worker threads after its connection is gone. A `snapshot`, `watch`, or
> `exception` that ends without cleaning up, because it was killed with SIGKILL,
> ran out of memory, or lost its tunnel, leaves every worker that then hits one
> of its breakpoints, or throws under its pause on exceptions, paused until the
> app restarts. A later command reports such a pause as one of another debugger.
> `log` never pauses, so it is the safer choice for apps with workers over a
> connection that may drop; `--main-only` keeps the other commands out of the
> workers.

## ✨ Features

- 🎯 **One-shot snapshot** — `cf-inspector snapshot --bp src/handler.ts:42` sets the breakpoint, waits for it to hit, captures requested expressions, auto-resumes, prints JSON, exits
- ✅ **Conditional breakpoints** — `--condition 'req.userId === "abc"'` only pauses when the predicate is truthy
- 🔢 **Hit-count breakpoints** — `--hit-count 5` skips the first N − 1 hits and pauses on the Nth, on every command (snapshot, log, watch)
- 🎭 **Multi-breakpoint** — repeat `--bp` to race several locations; first hit wins
- 🪜 **Stack capture** — `--stack-depth N --stack-captures 'this, args'` walks call frames and evaluates expressions per frame
- 🔁 **Watch streaming** — `cf-inspector watch --bp file:line --capture user.id --duration 30` re-captures on every hit and emits JSON Lines (the streaming counterpart of `snapshot`)
- 💥 **Exception breakpoints** — `cf-inspector exception --type uncaught --capture err.message` pauses on the next thrown error and materializes the exception value
- 📡 **Non-pausing logpoints** — `cf-inspector log --at file:line --expr 'JSON.stringify({…})'` streams JSON Lines as the line executes without pausing the inspectee, with optional `--condition`, `--hit-count`, and `--max-events`
- 🛡️ **Read-only capture guard** — snapshot, watch, and exception captures use V8's side-effect analysis by default; `--allow-mutation` is an explicit escape hatch
- 🧵 **Automatic worker fan-out** — snapshot, watch, exception, and log attach to the main isolate plus every current or newly-spawned NodeWorker; explicit selectors remain available for pinning
- 🚦 **Machine-readable readiness** — opt into a versioned `breakpoint-armed` stderr event before triggering external traffic; no prose matching or guessed delay required
- 📜 **Isolate-aware script listing** — `list-scripts` aggregates the main isolate and every current worker, tagging every script with its isolate
- 🧠 **Agent-friendly** — JSON-by-default I/O, deterministic shapes, and explicit `truncated`/`originalLength`/`omittedCount` metadata for bounded values
- 🧭 **Path mapping** — local `src/handler.ts:42` is matched against the remote URL via a `urlRegex`, with optional `--remote-root` literal or regex (same DSL as `cds-debug`)
- 🔁 **Composes with `cf-debugger`** — pass `--app/--region/--org/--space` and the tunnel is opened automatically; pass `--port` to attach to anything CDP-speaking
- 🪶 **Tiny dependency footprint** — `@saptools/cf-debugger` + `commander` + `ws`, with no heavy CDP framework
- 🧩 **Typed API** — every CLI command has a programmatic equivalent with full TypeScript definitions

---

## 📦 Install

```bash
npm install -g @saptools/cf-inspector
# or
pnpm add @saptools/cf-inspector

cf-inspector --version
```

> [!NOTE]
> Requires **Node.js ≥ 20**.
> Cloud Foundry support uses [`@saptools/cf-debugger`](https://www.npmjs.com/package/@saptools/cf-debugger), which is installed automatically as a normal runtime dependency.

---

## Updates

Every command first checks npm for a newer `@saptools/cf-inspector` (at most once an hour, one small request
with a 2-second timeout) and, when one exists, installs that exact version with the package manager
that owns the running binary and re-runs the command you typed on the new version. Both steps are
announced on stderr; nothing is printed when the install is already current:

```text
cf-inspector: updating 0.9.0 -> 0.10.0 ...
cf-inspector: updated to 0.10.0; re-running the command
```

If the install cannot complete, one stderr line gives the manual command and the command runs on the
installed version; that version is not retried for a day. `cf-inspector self-update` forces the check and
install now; `cf-inspector self-update --check` only reports.

| Control | Effect |
| --- | --- |
| `SAPTOOLS_AUTO_UPDATE=on\|notify\|off` | `on` (default) installs and re-runs; `notify` prints the manual command once per version; `off` never checks. Applies to every `@saptools` CLI. |
| `CF_INSPECTOR_AUTO_UPDATE` | same values, this CLI only; wins over the global variable |
| `SAPTOOLS_UPDATE_INTERVAL_MINUTES` | minutes between checks (default `60`; `0` checks on every run) |
| `SAPTOOLS_NPM_REGISTRY` | registry to check and install from (default: npm's configured registry, then npmjs) |
| `SAPTOOLS_UPDATE_DEBUG=1` | explain on stderr why nothing happened |

The updater switches itself off in CI (`CI` set), under `NODE_ENV=test` or `NO_UPDATE_NOTIFIER`, when
the binary runs from a source checkout, an `npm link` or an `npx` cache, and inside the re-run itself.
It never writes to stdout, never asks for input, never uses `sudo`, and never moves onto a prerelease.
Its state lives in `~/.saptools/updates/`.

## 🚀 Quick Start

### Cloud Foundry app (auto-tunnel)

```bash
export SAP_EMAIL=...
export SAP_PASSWORD=...

cf-inspector snapshot \
  --region eu10 --org my-org --space dev --app my-srv \
  --bp src/handler.ts:42 \
  --remote-root 'regex:^/(home/vcap/app|example-root-.*)$'
```

This command internally calls `@saptools/cf-debugger` to open the SSH tunnel, runs the snapshot through it, and tears the tunnel down on exit.

Cloud Foundry targeting is deliberately deterministic: `--app` requires
`--region`, `--org`, and `--space`. The CLI never inherits missing selectors
from ambient `cf target` state. Use `--api-endpoint` only when the selected
region needs an explicit endpoint override.

### Worker behavior

When no isolate selector is passed, `snapshot`, `watch`, `exception`, `log`, and
`check-breakpoint` attach to the main isolate and every NodeWorker under the
selected raw target. Breakpoints are mirrored to workers that attach later, the
first matching pause wins, and JSON/human output identifies the winning
`isolate` as either `{"kind":"main"}` or
`{"kind":"worker","workerId":"…"}`. Losing isolates that also paused are
resumed before the command continues or exits. When several isolates paused
while `watch` captured an earlier hit, the one that paused first is served
next, so a worker that hits a line rarely still gets its turn beside one that
hits it all the time. The "did not bind to any loaded
script" warning considers every isolate attached at start: a location that
binds in one isolate is not reported for the isolates that never load its file.

Use `--worker-id <id>` to pin a live worker by the ID `list-targets` printed,
`--worker <index>` for the legacy positional selector, or `--main-only` to
deliberately ignore workers; these keep a command to one isolate. Node numbers
the workers anew for every connection, in the order it reports them, so an ID
names the same worker from one command to the next only while no worker has
started or ended in between: run `list-targets` right before, and check the
`isolate` field of the output.
`--target <index>` picks the raw inspector target, and the command still
attaches to its main isolate and every worker.

`--hit-count` is counted per isolate: across workers, `--hit-count 80` fires in
the first isolate that runs the line 80 times, not after 80 hits in total.

### Targets that wait for a debugger

A process started with `node --inspect-brk` or `--inspect-wait` waits for a
debugger before it runs. `snapshot`, `watch`, `exception`, and `log` let it run
once they are armed, with a notice on stderr, so a breakpoint in its startup
code is hit; the pause `--inspect-brk` then makes on its first statement is
resumed at once and is not reported. Its files load only once it runs, so no
"did not bind" warning is given then. Every worker of such a process waits as
well, and each one a command attaches to is let run once it is armed, also when
an earlier command started the process; a worker the app starts while no
command is attached waits for the next one. `list-scripts`, `check-breakpoint`,
and `eval` leave the target waiting and note that it has loaded only its first
scripts. With `--main-only`, `--worker-id`, or `--worker`, the isolates the
command does not attach to keep waiting. Code evaluated before such a target
runs, by `eval` or `--setup-eval`, runs before Node has finished starting up:
keep it to plain values, since timers and other Node APIs can fail there or
break the start.

### Automation readiness contract

Commands that arm debugger behavior before waiting (`snapshot`, `watch`,
`exception`, and `log`) accept `--ready-event`. The flag writes exactly one
compact JSON object to `stderr` after every session present during initial
arming has completed its CDP setup and immediately before the command waits or
streams:

```json
{"event":"breakpoint-armed","schemaVersion":1,"command":"snapshot","sessions":3,"resolvedLocations":2,"timeoutMs":30000}
```

This is the supported synchronization contract for callers that must start the
CLI before firing an HTTP request, queue job, or other external trigger. Parse
the JSON line and require `event === "breakpoint-armed"` plus
`schemaVersion === 1`, then confirm `command` matches the invocation; do not
poll prose such as `Waiting up to`.

| Field | Contract |
| --- | --- |
| `event` | Always `"breakpoint-armed"` |
| `schemaVersion` | Event schema version; currently `1` |
| `command` | `snapshot`, `watch`, `exception`, or `log` |
| `sessions` | Number of main/worker sessions whose initial arming completed before emission |
| `resolvedLocations` | Total locations V8 had already resolved, or `null` for `exception`; `0` can still represent an accepted URL breakpoint that may resolve when a script loads |
| `timeoutMs` | Snapshot/exception wait or watch per-hit timeout; `null` for log |

Workers attaching after this one-time event are still armed dynamically, but
are not included in its `sessions` or `resolvedLocations` totals. If initial
arming fails or the command is cancelled first, no readiness event is emitted.
With `log --ready-event`, matching events received while the remaining initial
sessions are still arming are neither emitted nor counted, so the log stream
cannot precede its readiness marker.
Without `--ready-event`, stderr/stdout behavior is unchanged. An explicitly
requested event is still emitted with `snapshot --quiet`.

---

## 🧰 CLI

### 📸 `cf-inspector snapshot`

Set one or more breakpoints, wait for any of them to hit, capture frame metadata and requested expressions, auto-resume, exit.

```bash
# Conditional snapshot — only pauses for the user we care about
cf-inspector snapshot --port 9229 \
  --bp src/handler.ts:42 \
  --condition 'req.userId === "abc"' \
  --capture 'req.body'

# Multi-breakpoint — first hit wins (useful when you don't know which path is taken)
cf-inspector snapshot --port 9229 \
  --bp src/auth.ts:120 \
  --bp src/auth.ts:155 \
  --bp src/auth.ts:180 \
  --capture 'req.url, this.user'
```

| Flag | Description |
| --- | --- |
| `--port <number>` | Local port the inspector or tunnel listens on. **Required** unless `--app/--region/--org/--space` are all set |
| `--region/--org/--space/--app` | Explicit Cloud Foundry target. All four are required when `--port` is omitted; ambient `cf target` is never consulted |
| `--api-endpoint <url>` | Override the API endpoint resolved from `--region` |
| `--target <index>` | Raw `/json/list` target index (default: `0`) |
| `--worker <index>` | Nested NodeWorker index reported under the selected raw target by `list-targets` |
| `--worker-id <id>` | Live NodeWorker ID reported by `list-targets`; Node numbers workers per connection |
| `--main-only` | Attach only to the main isolate and ignore NodeWorkers |
| `--bp <file:line>` | **Required.** Source location to break at. Pass multiple times to race several locations — the first one to hit wins |
| `--condition <expr>` | Native breakpoint condition. It is compile-checked before arming; mutation-shaped conditions require `--allow-mutation` because CDP provides no side-effect guard for native conditions |
| `--hit-count <n>` | Skip the first N − 1 hits and only pause on the Nth (combines with `--condition` via logical AND) |
| `--capture <expr,…>` | Top-level comma-separated expressions evaluated in the paused frame under V8's side-effect guard. Nested commas inside objects, arrays, calls, or strings are preserved. Objects are materialized to JSON strings when serializable |
| `--setup-eval <expr>` | Repeatable, order-preserving global expression evaluated before breakpoint setup. It is mutation-capable and only receives an advisory warning |
| `--stack-depth <n>` | Walk this many call frames per hit, at most 64 (default: `1`, top frame only). When `> 1`, the result includes a `stack` array, also when the stack has one frame, as on the first line after an `await` |
| `--stack-captures <expr,…>` | Expressions evaluated on each captured call frame under the same side-effect guard as `--capture` |
| `--allow-mutation` | Disable V8's capture side-effect guard and explicitly allow mutation-shaped native conditions. Heuristic matches are annotated with `mutationRisk: true` |
| `--timeout <seconds>` | How long to wait for the breakpoint to hit (default: `30`) |
| `--max-value-length <chars>` | Maximum characters per captured value before truncation (one-shot default: `131072`). Explicit values are honored exactly |
| `--remote-root <value>` | Optional path-mapping anchor: literal path or `regex:<pattern>` / `/pattern/flags` / `/pattern/`. Flags are ignored, because V8 matches script URLs case-sensitively; a path whose last segment looks like flags, such as `/app/node_modules/ms` or `/opt/ms`, stays a path. `/pattern/flags` is a regex only when the pattern uses regex syntax, such as `^`, `$`, `*`, `+`, `?`, `\|`, a group, a class, or an escape. Without flags, `/pattern/` is a regex only when it starts with `^`, ends with `$`, or holds an escape, such as `/^\/home\/vcap\/app$/`; a path that ends in a slash, such as `/home/vcap/app/` or `/c++/`, stays a path |
| `--include-scopes` | Include expanded paused-frame scopes under `topFrame.scopes`. Omitted by default to keep targeted captures concise |
| `--no-json` | Print a human-readable summary instead of JSON |
| `--quiet` | Suppress snapshot progress messages on stderr |
| `--ready-event` | Emit the versioned `breakpoint-armed` JSON event on stderr after every current isolate is armed |
| `--keep-paused` | Skip `Debugger.resume` after capture. Node resumes the target once no debugger is attached, so it stays paused after the command exits only while another debugger is attached |
| `--fail-on-unmatched-pause` | Fail immediately if the target pauses somewhere else instead of waiting cooperatively |

Snapshot progress is printed to `stderr` by default, including Cloud Foundry
login/tunnel setup, inspector connection, breakpoint binding, the breakpoint
wait, capture, resume, and cleanup phases. The final JSON document remains the
only content written to `stdout`, so piping it to `jq` or another parser stays
safe. Pass `--quiet` to suppress these progress lines; warnings and errors still
use `stderr`.

Snapshot JSON includes frame metadata and `captures` by default. `topFrame.scopes`
is only present with `--include-scopes` because scope objects can be large and
drown out targeted captures. Values are raw debugger values, so be careful when
sharing logs.

Capture expressions are read-only by default. `cf-inspector` sends
`throwOnSideEffect: true` to V8 for both `--capture` and `--stack-captures`.
Assignments, mutating methods such as `push`, and calls V8 cannot prove pure
are returned as a blocked capture with `blocked: true`, `mutationRisk: true`,
and a `MUTATION_NOT_ALLOWED` error. Pass `--allow-mutation` only when changing
the live inspectee is intentional. The opt-in disables the V8 guard and adds
`mutationRisk: true` when the advisory syntax scan recognizes a likely
mutation; arbitrary function calls can still mutate without being recognized.

`--condition` is different: V8 executes it internally as a native breakpoint
condition, where CDP has no `throwOnSideEffect` option. Mutation-shaped native
conditions are rejected unless `--allow-mutation` is present. `--setup-eval`
and the standalone `eval` command remain mutation-capable by design and emit
advisory warnings for recognizable mutation syntax.

A blocked capture remains a normal additive `CapturedExpression`, so one unsafe
expression does not corrupt the rest of the snapshot:

```json
{"expression":"items.push(1)","error":"MUTATION_NOT_ALLOWED: V8 blocked the capture expression ...","mutationRisk":true,"blocked":true}
```

With `--allow-mutation`, recognized mutation syntax runs and the result carries
`"mutationRisk": true`; ordinary reads do not gain the field.

#### Truncation contract

JSON truncation is always out-of-band. A text value longer than the effective
limit is cut to exactly that many JavaScript characters and gains
`"truncated": true` plus its full `"originalLength"`; no ellipsis is appended
to the JSON value. These fields are absent when no cut occurs. Human output may
add a visual ellipsis.

Expanded objects and scopes also report bounded structural capture. The
`VariableSnapshot`, `ScopeSnapshot`, or `FrameSnapshot` whose properties,
variables, or scopes were cut gains `truncated: true` and the exact direct
`omittedCount`. A serialized object capture propagates the aggregate known
omission count to its `CapturedExpression`. `ExceptionSnapshot` additionally
uses `valueOriginalLength` and `descriptionOriginalLength` so consumers can
identify which field was cut; its compatibility `originalLength` is the larger
reported field length.

One-shot `snapshot` and `exception` commands default to `131072` characters.
Repeated `watch` and `log` events default to `4096`. All four accept
`--max-value-length`, and an explicit limit is applied exactly.

```json
{"expression":"largeText","value":"exactly-N-characters","type":"string","truncated":true,"originalLength":250000}
```

`pausedDurationMs` measures the client-observed time from receiving the matching
pause event until the first answer to the requests sent with `Debugger.resume`.
With `--keep-paused`, it is `null` because resume is intentionally skipped. The
Node inspector socket can delay an event or an answer by a few tens of
milliseconds, so treat the number as an estimate of how long the target stayed
paused.

Before resuming the winning isolate, `snapshot` queues the removal of every
breakpoint it set ahead of `Debugger.resume`. V8 handles both while still
paused, so a busy line cannot pause the target again between the resume and
the cleanup. `watch` does the same before the resume after which it stops
(`--max-events`, `--duration`, or a signal), and `exception` switches
pause-on-exceptions off before it resumes.

Capture expressions run in a dedicated object group that is released after each
capture, so a long `watch` does not keep captured values alive in the
inspectee. With the V8 side-effect guard on, captures, stack captures, scopes,
and the exception value are read concurrently, which shortens the pause over a
high-latency tunnel. With `--allow-mutation` they keep their sequential order.

Arrays and typed arrays longer than 1000 elements are read only as far as they
are shown, and their size is taken from their description, so a capture of a
huge result set costs as much as a small one. Their `omittedCount` is therefore
based on the array's `length`: the holes of a sparse array count as omitted,
because counting only the present elements would mean walking all of them
while the target is paused. An array's own `length` property is not counted
as omitted. Arrays, typed arrays, and array subclasses render as JSON
arrays, and only while they are dense enough: an object keyed by numbers, and a
sparse array, keep their keys. A RegExp, Map, Set, WeakMap, WeakSet, Date, or
Promise renders as its description, such as `/ab/g` or `Map(2)`, at any depth:
its own properties say little about it, and one added to it, such as
`map[5] = "x"`, would otherwise stand in for the whole value. A boxed value,
such as `new Number(3)` or `new String("ab")`, renders as the primitive it
holds, and `NaN`, the infinities, and `-0` inside a value as text such as
`"-0"`, since JSON has no form for them. A capture that starts with `{` is evaluated as an
object literal. CDP messages up to 512 MiB are accepted, so even a very large
string capture is received and truncated rather than closing the connection.

Two shapes are still read in full: strings inside an array of 1000 elements or
fewer, or inside an object, and every property of an object, however many it
has. An array of a few hundred multi-megabyte strings, or an object with a
million keys, pauses the target for seconds and can exceed the 512 MiB message
limit, which closes the connection. Capture a narrower expression for such
values, such as `items.length`, `items.slice(0, 5)`, or `Object.keys(map).length`.

`--hit-count` counts hits inside the inspectee, in `globalThis.__CFI_HITS` (or
`globalThis.__CFI_LOG_HITS` for `log`), under a key that is new for every run,
so an earlier run never satisfies a later run's count. The counting code finds
the global object even in a frame that declares its own `globalThis`. When the
command finishes, it removes its keys from the main context of every isolate;
this is best effort, and a counter created inside a `vm` context stays there.
`--condition` is evaluated directly in the paused frame, with or without
`--hit-count`: `this`, `arguments`, and locals refer to the frame. With
`--hit-count`, the condition is embedded in generated code and must be a single
expression, so a statement or a trailing `;` is rejected with
`INVALID_EXPRESSION` before any breakpoint is set.

If the target pauses somewhere else first, for example another debugger's
breakpoint or a `debugger;` statement, `snapshot` does not resume it by default.
It warns once, waits for `Debugger.resumed`, then continues waiting for its own
breakpoint within the remaining timeout. Use `--fail-on-unmatched-pause` when a
strict immediate error is preferred. A `debugger;` statement pauses the app only
while a debugger is attached, and then nothing else resumes it: the app stays
paused until `snapshot` or `exception` times out, or until `watch` ends, which
does not warn about it. `log` skips such statements.

For Cloud Foundry targets, replace `--port` with
`--region/--org/--space/--app`. Cloud Foundry commands and tunnel readiness
allow up to 180 seconds by default. For commands without their own wait
semantics, `--timeout <seconds>` controls CF tunnel readiness. For breakpoint
and exception commands, `--timeout` is reserved for the command wait and tunnel
readiness keeps the 180-second default.

### 📡 `cf-inspector log`

Set a non-pausing logpoint and stream the evaluated expression each time the
line executes. The inspectee does not pause, but the expression and condition
still execute against live state and can mutate it.

A logpoint is not free for the app: V8 compiles its condition, about 5.6 KB of
generated code, on every hit. Measured on Node 22 and 24, each hit cost the app
about 0.33 ms, and about 0.19 ms while `--condition` was false, against
0.05–0.07 ms for a `watch --condition` that held its hits back. On a line hit
thousands of times a second, keep `--duration` short.

The expression and condition are evaluated in the frame at the logpoint
location: `this`, `arguments`, and locals refer to that frame, as with
`snapshot --capture`. Both must be a single expression; an object literal needs
no extra parentheses, and a statement or a trailing `;` is rejected with
`INVALID_EXPRESSION`. The code generated around them reaches the global object
without using a name, so a frame variable called `globalThis` or `JSON` cannot
break the logpoint.

Events are delivered through a CDP binding (`Runtime.addBinding`), only to the
inspector sessions that registered it, which is normally just this one; each
run filters its own events by a random tag. Nothing is written to the
inspectee's console or stdout, so logpoint values never appear in the
application's own log stream. The binding leaves a global function,
`__cfiLogpoint`, in every execution context of each isolate that ran a
logpoint. Once no session listens, calling it with a string does nothing.

Each event's `value` is what the expression returned:
- a string, exactly as returned, also repeated in `raw`;
- a number as JavaScript prints it, so `NaN`, `Infinity`, and `-0` survive;
- the JSON text of any other value. Inside it, a BigInt is written as
  `"<digits>n"`, `NaN`, the infinities, and `-0` as text such as `"NaN"`, and a
  reference back to an enclosing object as `"[Circular]"`;
- the `String()` text of a value with no JSON form, such as `"undefined"` or
  `"Symbol(tag)"`, and a BigInt as `"<digits>n"`. A BigInt with more than four
  times `--max-value-length` digits is written as
  `[BigInt of more than N digits]`, since its digits alone take long to
  compute. Telling one apart takes no time for a short BigInt, whatever the
  limit.

`type` is the value's `typeof`. A value or error message longer than
`--max-value-length` is cut inside the inspectee, before it crosses the tunnel,
and reported with `truncated: true` and its full `originalLength`. An object
or array is written by the logpoint's own serializer, which writes what
JSON.stringify writes but stops once the text passes the limit: a long string
or property name is cut before it is escaped, and an array or object is read
only as far as its entries still show, so the getters of the rest do not run.
A property whose name alone uses up the limit is not read either: its cut name
is shown even when its getter would return `undefined`, which JSON.stringify
leaves out. A Number, String, or Boolean object is written as its value, as
JSON.stringify writes it, also when it was made in another realm such as a
`vm` context, and a BigInt object as a BigInt. Objects and arrays nested more
than 500 deep are cut there with `"[Too deep]"`, where JSON.stringify would go
on. A Proxy is asked for its prototype, which JSON.stringify never does.
For a value longer than the limit, `originalLength` therefore counts what was
rendered rather than the whole value; a large value, a long nested string, or
a graph of shared references would otherwise be serialized in full on every
hit. Listing the property names of an object with hundreds of thousands of
properties still takes time on every hit, since V8 lists them all first. `at` is the
`--at` location as given; when V8 moves the breakpoint to another line, the
command warns about it once it is armed.

`log` also tells V8 to skip every pause on its sessions, before it enables the
Debugger domain. A `debugger` statement or an exception in the application
does not stop it while `log` is attached; breakpoint conditions still run, so
logpoints report as usual. Another debugger client can still pause the target.

```bash
# Stream user IDs hitting handler.ts:42 for 30 seconds
cf-inspector log \
  --port 9229 \
  --at src/handler.ts:42 \
  --expr 'JSON.stringify({ user: req.user, body: req.body })' \
  --duration 30
```

Output is **JSON Lines** on stdout (one event per line) plus a summary trailer on stderr:

```jsonc
{"ts":"2026-04-29T...","at":"src/handler.ts:42","value":"{\"user\":\"alice\",\"body\":{}}"}
{"ts":"2026-04-29T...","at":"src/handler.ts:42","value":"{\"user\":\"bob\",\"body\":{}}"}
// stderr:
{"stopped":"duration","emitted":2}
```

When the user expression throws, the event is emitted with `error` instead of `value` so the stream never silently gaps:

```jsonc
{"ts":"…","at":"src/handler.ts:42","error":"Cannot read properties of undefined (reading 'user')"}
```

A `--condition` that throws counts as false and is written the same way, with
its error after `--condition threw: `. In an isolate whose global object is
frozen, sealed, or not extensible, `log` cannot add the binding that carries its
events, and says so on stderr; use `watch` there. `--at` takes one location:
run one `log` per location.

| Flag | Description |
| --- | --- |
| `--port <number>` | Local port the inspector or tunnel listens on. **Required** unless `--app/--region/--org/--space` are all set |
| `--target <index>` | Raw `/json/list` target index (default: `0`); its isolates are still all attached |
| `--worker <index>` / `--worker-id <id>` | Pin one worker instead of automatic fan-out |
| `--main-only` | Ignore workers and attach only to the main isolate |
| `--at <file:line>` | **Required.** Source location to log at |
| `--expr <expression>` | **Required.** JavaScript expression evaluated at each hit, wrapped in try/catch on the inspectee side. It is mutation-capable; recognizable risks produce a warning |
| `--duration <seconds>` | Stop streaming after N seconds (default: run until SIGINT) |
| `--max-events <n>` | Stop streaming after emitting N log events. The trailer reports `stopped: "max-events"` |
| `--hit-count <n>` | Start emitting once the line has been hit N or more times |
| `--condition <expr>` | Mutation-capable native condition evaluated on the inspectee. Recognizable risks produce a warning. Composes with `--hit-count` via logical AND |
| `--max-value-length <chars>` | Maximum characters per log value (streaming default: `4096`). Truncated events include `truncated` and `originalLength` |
| `--remote-root <value>` | Optional path-mapping anchor (same DSL as `snapshot`) |
| `--no-json` | Print human-readable lines instead of JSON Lines |
| `--ready-event` | Emit the versioned `breakpoint-armed` JSON event on stderr after every current isolate is armed |

Native logpoint expressions and conditions have no V8 side-effect gate. The
CLI warns when its best-effort syntax scan recognizes assignments or common
mutating calls, but that scan cannot prove an arbitrary function is pure. Treat
logpoint expressions as executable live code.

### 🔁 `cf-inspector watch`

Stream a snapshot per breakpoint hit. The inspectee is paused briefly while
captures are evaluated, then resumed automatically; output is JSON Lines on
stdout with a trailer on stderr (same shape as `log`).

```bash
cf-inspector watch --port 9229 \
  --bp src/handler.ts:42 \
  --capture 'user.id, payload' \
  --condition 'user.id !== "system"' \
  --duration 30 \
  --max-events 50
```

Each event is a `WatchEvent`:

```jsonc
{"ts":"2026-04-29T...","at":"file:///app/src/handler.ts:42","hit":1,"reason":"other","hitBreakpoints":["..."],"captures":[{"expression":"user.id","value":"\"alice\""}]}
{"ts":"2026-04-29T...","at":"file:///app/src/handler.ts:42","hit":2,"reason":"other","hitBreakpoints":["..."],"captures":[{"expression":"user.id","value":"\"bob\""}]}
// stderr trailer:
{"stopped":"max-events","emitted":50}
```

On a line hit hundreds of times a second, a `watch --condition` with `--capture`
that runs for minutes makes the app pause at each full garbage collection,
longer each time: in tests, from about 0.15 s after 3.5 minutes to 1 s after 8
minutes and 5 s after 14. The pauses end when the command detaches. They come
from V8 handling conditions compiled on every hit together with
side-effect-checked captures. Keep such a watch to a few minutes, or use `log`.

| Flag | Description |
| --- | --- |
| `--port <number>` | Local port the inspector or tunnel listens on. Otherwise pass all explicit Cloud Foundry selectors |
| `--target <index>` | Raw `/json/list` target index (default: `0`); its isolates are still all attached |
| `--worker <index>` / `--worker-id <id>` | Pin one worker instead of automatic fan-out |
| `--main-only` | Ignore workers and attach only to the main isolate |
| `--bp <file:line>` | **Required.** Source location to capture on (repeatable) |
| `--capture <expr,…>` | Top-level comma-separated expressions evaluated per hit under V8's side-effect guard |
| `--setup-eval <expr>` | Repeatable mutation-capable global expression evaluated before breakpoint setup; recognizable risks produce a warning |
| `--condition <expr>` | Native condition; mutation-shaped conditions require `--allow-mutation` |
| `--hit-count <n>` | Start emitting once the line has been hit N or more times |
| `--remote-root <value>` | Path-mapping anchor (same DSL as `snapshot`) |
| `--duration <seconds>` | Stop streaming after N seconds (default: until SIGINT) |
| `--max-events <n>` | Stop streaming after emitting N events |
| `--timeout <seconds>` | How long each wait for a hit lasts before the stop conditions are checked again (default: `30`). It does not end the watch: `--duration`, `--max-events`, or a signal does |
| `--max-value-length <chars>` | Maximum characters per captured value (streaming default: `4096`) |
| `--stack-depth <n>` | Walk this many call frames per hit, at most 64 (default: `1`) |
| `--stack-captures <expr,…>` | Expressions evaluated on each call frame under the capture side-effect guard |
| `--allow-mutation` | Disable the capture side-effect guard and explicitly allow mutation-shaped native conditions |
| `--include-scopes` | Include expanded paused-frame scopes per hit |
| `--no-json` | Print human-readable lines instead of JSON Lines |
| `--ready-event` | Emit the versioned `breakpoint-armed` JSON event on stderr after every current isolate is armed |

### 💥 `cf-inspector exception`

Pause on a thrown exception, capture the exception value plus the paused
frame, then resume.

On Node 22, an app that handles `uncaughtException` aborts when a debugger reads
anything while it is paused at an uncaught error thrown by code run with
`vm.runInNewContext` ("async hook stack has become corrupted"); a bare pause and
resume is harmless, and Node 24 is not affected. `exception` always reads the
thrown value, so do not use `--type uncaught` there on such an app on Node 22.

```bash
cf-inspector exception --port 9229 \
  --type uncaught \
  --capture 'this' \
  --stack-depth 4 \
  --stack-captures 'arguments[0]' \
  --timeout 30
```

Result is a `SnapshotResult` with an extra `exception` field:

```jsonc
{
  "reason": "exception",
  "hitBreakpoints": [],
  "capturedAt": "2026-04-29T...",
  "pausedDurationMs": 0.5,
  "topFrame": {"functionName": "validate", "url": "...", "line": 42, "column": 5},
  "exception": {"value": "{\"message\":\"missing field\",\"name\":\"Error\"}", "type": "object", "description": "missing field"},
  "captures": [],
  "stack": [...]
}
```

| Flag | Description |
| --- | --- |
| `--port` or explicit `--region/--org/--space/--app` | Select the local inspector or deterministic Cloud Foundry target |
| `--target <index>` | Raw `/json/list` target index (default: `0`); its isolates are still all attached |
| `--worker <index>` / `--worker-id <id>` | Pin one worker instead of automatic fan-out |
| `--main-only` | Ignore workers and attach only to the main isolate |
| `--type <state>` | Pause on which exceptions: `uncaught` (default), `caught`, or `all` |
| `--capture <expr,…>` | Top-level expressions evaluated in the paused frame under V8's side-effect guard |
| `--stack-depth <n>` | Walk this many call frames, at most 64 (default: `1`) |
| `--stack-captures <expr,…>` | Expressions evaluated on each frame under V8's side-effect guard |
| `--allow-mutation` | Disable the capture side-effect guard; heuristic matches gain `mutationRisk: true` |
| `--include-scopes` | Include paused-frame scopes |
| `--remote-root <value>` | Path-mapping anchor (only used if you also wire snapshot helpers) |
| `--timeout <seconds>` | How long to wait for an exception (default: `30`) |
| `--max-value-length <chars>` | Maximum characters per captured value (one-shot default: `131072`) |
| `--keep-paused` | Skip `Debugger.resume` after capture. Node resumes the target once no debugger is attached, so it stays paused after the command exits only while another debugger is attached |
| `--no-json` | Print a human-readable summary instead of JSON |
| `--ready-event` | Emit the versioned `breakpoint-armed` JSON event on stderr after pause-on-exception is active in every current isolate |

### 🧮 `cf-inspector eval`

Evaluate one expression with `Runtime.evaluate` in the selected isolate's
global scope and print the result. `eval` is intentionally mutation-capable and
has no side-effect gate; recognizable mutation syntax emits an advisory warning
to `stderr`. For read-only paused-frame values, use `snapshot --capture` or call
the programmatic `evaluateOnFrame(..., { throwOnSideEffect: true })` API. Plain
`evaluateOnFrame(...)` remains unrestricted by default for backward
compatibility.

```bash
cf-inspector eval --port 9229 --expr 'process.uptime()'
```

`eval` connects without enabling the Debugger and Runtime domains, so it does
not stream the list of loaded scripts or the console history before it
evaluates. That saves seconds on a large application behind a tunnel, and a
`debugger` statement in the expression does not stop the target for this
session (another client with the Debugger domain enabled would still stop
there). Programmatic callers get the same connection with
`connectInspector({ port, enableDomains: false })`.

A promise the expression returns is awaited in the same request: `eval` prints
its value, and a rejection is reported as an exception, with exit code 1,
instead of reaching the app as an unhandled rejection that ends it. Node
answers such a request only when the target runs, so a target that another
debugger holds paused answers once it resumes, and after 5 seconds `eval` says
why it waits; Ctrl+C stops waiting. A promise that nothing in the app refers
to can never settle. Node 22 may collect it while `eval` waits, and `eval` then
fails with `EVALUATION_FAILED`; otherwise, and on Node 24, it waits until
Ctrl+C. A thrown or rejected
value that is no Error is shown after V8's text, as in
`Uncaught (in promise) "boom"`. A target that waits for a debugger
(`node --inspect-brk` or `--inspect-wait`) answers at once and is not started:
a promise comes back unsettled, with a rejection handler attached so that it
cannot end the target once it runs. `--setup-eval` behaves the same way.

### 📜 `cf-inspector list-scripts`

Print every script with a URL known by the main isolate and each currently
attached NodeWorker (useful for debugging path-mapping issues). Scripts without
one, mostly one per run of a breakpoint condition or an `eval`, are left out,
here and in the library's `listScripts()`: no breakpoint can refer to them,
and a logpoint on a busy line would add one per hit. Each JSON entry carries
`isolate: {"kind":"main"}` or
`isolate: {"kind":"worker","workerId":"…"}`, so duplicate per-isolate
`scriptId` values remain unambiguous. Add `--filter <pattern>` to narrow noisy
script lists with a literal/wildcard pattern; `|` separates alternatives and
`.*` / `.+` match variable text.

```bash
cf-inspector list-scripts --port 9229 --filter 'dist/.+\.js'
```

With `--no-json`, rows are
`scriptId<TAB>url<TAB>isolate`, where isolate is `main` or
`worker:<workerId>`. `--main-only`, `--worker-id`, and `--worker` narrow the
listing to one isolate; `--target` picks the raw target, whose isolates are all
listed.

A script whose source map is inline, a `data:` URL, carries
`inlineSourceMap: true` instead of the whole map in `sourceMapURL`: across an
app those maps add up to megabytes. The library's `listScripts()` still returns
the URL.

### 🎯 `cf-inspector list-targets`

Print raw `/json/list` inspector targets with stable `index` values, likely
worker labels, and the total target/worker counts on `stderr`. For each raw
target, the command also probes Node's `NodeWorker` CDP domain and lists live
nested workers with their own indexes.

```bash
cf-inspector list-targets --port 9229
cf-inspector snapshot --port 9229 --bp dist/worker.js:42
cf-inspector snapshot --port 9229 --worker-id 1 --bp dist/worker.js:42
# If a runtime publishes a worker as another raw /json/list target instead:
cf-inspector snapshot --port 9229 --target 1 --bp dist/worker.js:42
```

JSON output nests workers beneath their raw target:

```json
[
  {
    "index": 0,
    "description": "node.js instance",
    "id": "target-id",
    "type": "node",
    "title": "app.mjs",
    "url": "file:///app/app.mjs",
    "webSocketDebuggerUrl": "ws://127.0.0.1:9229/target-id",
    "likelyWorker": false,
    "workerDiscoverySupported": true,
    "workers": [
      {"index": 0, "workerId": "1", "type": "worker", "title": "jobs", "url": "file:///app/worker.mjs"}
    ]
  }
]
```

`--target` selects a complete raw inspector endpoint. `--worker-id` selects a
live nested worker by the ID Node gives it on that connection, while `--worker`
retains positional-index selection for compatibility. Modern Node.js 20–25 verification found workers on
the `NodeWorker` path, including workers already alive before post-hoc
`SIGUSR1` inspector activation; the raw-target selector remains supported for
runtimes that publish that shape.

When no selector is passed, breakpoint-oriented commands attach to raw target
`0` and automatically fan out across its main isolate and nested workers. If only one raw target
and no workers are visible, `list-targets` explains that the worker may have
exited, the runtime may not expose NodeWorker discovery, or a separate worker
port may be unreachable through the single Cloud Foundry tunnel. Rerun the
command while the worker is alive before pinning its `workerId`.

If `list-targets`, `attach`, or another command reports `ECONNREFUSED`, the local inspector or tunnel on that port is usually stale/closed. Restart the local Node inspector or tunnel and retry; for Cloud Foundry targets, pass the complete `--region/--org/--space/--app` selector so `cf-inspector` can open a fresh tunnel.

### ✅ `cf-inspector check-breakpoint`

Check whether a `file:line` can accept a breakpoint before arming one. The
command uses the same path mapping as `--bp` and checks every currently attached
isolate by default.

```bash
cf-inspector check-breakpoint --port 9229 --bp dist/handler.js:42
```

`status: "script-not-loaded"` means no loaded script matched the file/path
mapping; use `list-scripts`, adjust `--remote-root`, or trigger lazy loading.
`status: "unbreakable"` means the script is loaded but that exact line has no
V8 break location; choose a neighboring executable line. A breakpoint set
there anyway is moved by V8, and each script's `movedTo` names the line it
would bind to, as `snapshot`, `watch`, and `log` warn when they arm one.
`status: "breakable"` includes the concrete script IDs, isolate identities,
lines, and columns.

To find where a breakpoint binds, the check sets a breakpoint whose condition
is `false`, so it never pauses, and removes it at once. That also answers for
scripts whose break locations V8 cannot list, such as Node's own
`node:internal/*` modules. A script that cannot be checked at all carries an
`error`; the command fails only when no matching script could be checked.

### 🔗 `cf-inspector attach`

Connect, fetch the runtime version, print it, disconnect. Useful as a smoke-test that the tunnel is healthy.

```bash
cf-inspector attach --port 9229
```

`attach` checks the port-level `/json/version` endpoint, so raw-target and
worker selectors do not apply to this smoke test.

### Exact CDP tracing APIs

The library also exports lower-level, validated primitives for tools that need to plan and step an
exact loaded function instead of using a URL-regex breakpoint:

```ts
const scripts = listScripts(session);
const source = await getScriptSource(session, scripts[0].scriptId);
const locations = await getPossibleBreakpoints(session, {
  start: { scriptId: scripts[0].scriptId, lineNumber: 10 },
  restrictToFunction: true,
});
const breakpoint = await setBreakpointAtLocation(session, { location: locations[0] });
const pause = await waitForPause(session, {
  timeoutMs: 30_000,
  breakpointIds: [breakpoint.breakpointId],
  signal: abortController.signal,
});
await stepOver(session);
await releaseObject(session, objectId);
```

`ScriptLocation` and `BreakLocation` use CDP-native zero-based line and column numbers. Exact
breakpoint setup returns both the requested and actual location, then fails closed and removes the
breakpoint if V8 resolves a different script, line, or column. An omitted column means CDP column
zero. `RemoteObjectInfo.completeness` is `truncated` for logical values stored in internal slots
(including maps, sets, promises, and dates) and `unavailable` for proxies; it is omitted for
ordinary objects. `waitForPause` accepts an `AbortSignal` and cleans its event listener and timer
on success, timeout, abort, or session close. The same layer exports `stepInto`, `stepOver`,
`stepOut`, `releaseObject`, and `releaseObjectGroup` for bounded controllers.

`evaluateOnFrame` and `getProperties` accept `generatePreview: false` when the caller never reads
object previews, which keeps responses for arrays of objects two to three times smaller. A
`setBreakpoint` call with `hitCount` returns the counter's `hitCountKey`; after removing the
breakpoint, pass it to `clearHitCounters(session, [key])` to delete the counter from the inspectee.
`buildLogpointCondition` reports through the binding named by `LOGPOINT_BINDING_NAME`: register it
with `Runtime.addBinding` and read `Runtime.bindingCalled`, or let `streamLogpoint` do both. Its
payload is JSON, `{ "s": tag, "t": epochMs, "k": typeof value, "v": text }`, or
`{ "s", "t", "e": message }` when the expression threw. `v` is a string value itself, the JSON text
of another value, or its `String()` text when it has no JSON form. With the `maxValueLength`
option, a longer `v` is cut inside the inspectee and `"n"` carries its full length.

`connectInspector` and `connectInspectorGroup` accept an `AbortSignal` as `signal`. Aborting closes
the connection while it is being set up, which over a slow tunnel is mostly the time
`Debugger.enable` takes to list every loaded script, and rejects with `ABORTED`. `skipAllPauses:
true` makes V8 skip every pause on the connection's sessions, set before the Debugger domain is
enabled. A session closes its connection when its isolate's default context is destroyed, that is,
when the process or worker exits, because Node waits for attached clients before it lets the
process end.

Programmatic Cloud Foundry tunnels can select the same process instance and Node PID used for both
the remote signal and SSH forwarding:

```ts
const tunnel = await openCfTunnel({
  region: "eu10",
  org: "my-org",
  space: "dev",
  app: "orders-srv",
  process: "worker",
  instance: 2,
  nodePid: 4312,
});
```

`openCfTunnel` retains backward-compatible reuse when `cf-debugger` reports a healthy local port
for an existing session. Controllers that must prove they own and can dispose the tunnel should use
`openOwnedCfTunnel`; it propagates `SESSION_ALREADY_RUNNING` instead of parsing or borrowing a
pre-existing session.

---

## 🔭 How it works

```
┌──────────────────────┐   1. GET http://127.0.0.1:<port>/json/list
│ cf-inspector         │   2. Open the selected raw WebSocket target
│  snapshot --bp X:Y   │ ─►3. Auto-attach to current and future NodeWorker sub-sessions
└──────────────────────┘   4. Debugger.enable + Runtime.enable
            │              5. Debugger.setBreakpointByUrl({ urlRegex, lineNumber: Y - 1 })
            ▼              6. Wait for `Debugger.paused`
   JSON snapshot           7. Debugger.evaluateOnCallFrame({ throwOnSideEffect: true, ... })
                           8. Runtime.getProperties(...) when object/scopes are expanded
                           9. Debugger.removeBreakpoint + Debugger.resume   (unless --keep-paused)
```

Path mapping uses CDP's first-class `urlRegex`:

| `--remote-root` | Resulting urlRegex (line `42` of `dist/handler.js`) |
| --- | --- |
| _omitted_ | `(?:^|/)dist/handler\.(?:js\|mjs\|cjs)$` |
| `/home/vcap/app` (literal) | `^file:///home/vcap/app/dist/handler\.(?:js\|mjs\|cjs)$` |
| `regex:^/example-root-.*$` | `^file:///example-root-.*/dist/handler\.(?:js\|mjs\|cjs)$` |
| `regex:^/(home/vcap/app\|example-root-.*)$` | `^file:///(home/vcap/app\|example-root-.*)/dist/handler\.(?:js\|mjs\|cjs)$` |

Extensions fold within their language: `dist/handler.js` also matches `.mjs` and `.cjs`, and `src/handler.ts` matches `.ts`, `.mts`, and `.cts`. A `.ts` location never binds to the `.js` compiled from it: V8 lists the compiled file alone, with other line numbers, and cf-inspector reads no source map, so the line would be wrong. Set breakpoints on the compiled `.js` path and line that `list-scripts` shows. A `.ts` URL appears only for TypeScript that Node runs itself: with type stripping its lines are the source's, but `--experimental-transform-types` and loaders such as tsx or ts-node can shift them, so V8 may report a move to another line; `check-breakpoint` shows where a line binds.

Node percent-encodes spaces, non-ASCII letters, `#`, `%`, and a few other characters in the file URL of a script, so a path such as `my app/x.js` or `café/x.js`, and a literal `--remote-root` holding such characters, match both the encoded and the plain form. A literal root written as a file URL, such as `file:///srv/my%20app`, is decoded first, since the URL of a CommonJS module keeps some characters that the URL of an ES module encodes; a plain path is taken as written. A regex root is used as written, except that its `^` and `$` at the start or end of the pattern, of an alternative, or of a group are dropped, so `regex:^/(srv$|opt$)` matches both directories, and each top-level alternative loses a trailing slash, written `/` or `\/`.

A `--bp` path is read the way the URL holds it: `dist//x.js`, `dist/./x.js`, and `lib/../dist/x.js` all name `dist/x.js`. A column, as in `x.js:8:3`, is refused with `INVALID_BREAKPOINT`.

---

## ⚙️ Composing with `cf-debugger`

If `--port` is omitted, all of `--region/--org/--space/--app` are required. The
CLI does not read ambient `cf target` state. It calls `startDebugger(...)` from
`@saptools/cf-debugger`, attaches over the SSH tunnel, and disposes the tunnel
on exit. You get the same one-shot UX whether the target is local or in CF.

Every command handles SIGINT, SIGTERM, and SIGHUP (a closed terminal). The
first signal stops the command, including while it is still connecting or
reading `/json/list`. Later signals are ignored until the tunnel is closed and
the target lock released. `log` and `watch` end with their `{"stopped":"signal"}`
trailer and exit 0; the other commands report `ABORTED`. A signal cannot stop
an `eval` expression that is already running in the target, but `eval` stops
waiting for it at once.

When the reader of stdout goes away, as with `| head -n 1`, `log` and `watch`
stop the same way, with the trailer `{"stopped":"output-closed"}`, and resume
anything they paused. Any command ignores a write to a closed stdout or stderr
instead of crashing on it. A reader that stops reading without going away, as
`| sleep 600` does, counts as gone once 64 MiB of output wait unread; then, as
once a signal has stopped a command, output still unread a second later is
dropped so that the process can end.

On a large app, `Debugger.enable` streams every loaded script before it
answers, which over a slow tunnel can take well over a minute. The command
waits as long as scripts keep arriving, and fails only after 60 seconds without
one. `--timeout` and `--duration` start once the command is armed, so they do
not bound the connection: an inspector that accepts the connection and never
answers costs 60 seconds before the command fails with `CDP_REQUEST_FAILED`. If the target process exits while a command is attached, for example
during a restart, the command disconnects so that the process can end; Node
otherwise keeps it alive until every debugger client is gone. It first resumes
every worker it may have paused, because a paused worker keeps the process
alive for good, and `log` and `watch` end with `{"stopped":"transport-closed"}`.
A worker that ends on its own, as a pool recycles its workers, ends only that
worker's session, also while it is being armed; the command goes on with the
other isolates, and `--ready-event` leaves it out of its counts. A hit of a
worker that ends while `watch` or `snapshot` captures it, also one that the app
terminates with `worker.terminate()` while it is paused, is skipped, with a
notice on stderr, since its captures are incomplete; `snapshot` then waits for
the next hit, or, pinned to that worker, fails. Node aborts the whole process
when a debugger reads the objects of an isolate after an evaluation there ran
into such a termination, so once one has, the capture reads nothing more from
that isolate, and before reading objects it waits for the answers to the
evaluations it sent there.

Node can abort a process whose workers end within moments of a debugger
setting them up, all the more once a logpoint has added its binding to them:
on a pool that recycles its workers within milliseconds, that takes from
seconds to minutes. So once 10 workers that started while the command was
attached have ended within 10 seconds, each while being set up or within 250 ms
of it, the commands that attach to every isolate set up no worker that starts
later, and say so on stderr; the isolates already set up stay attached. In a
process started with `--inspect-brk` or `--inspect-wait`, whose workers all wait
for a debugger, such a worker is still let run, with that one message. Workers
that a pool keeps for longer, even ones ending many at once, never count, and
neither do the workers already running when the command connects. On such an app,
use `--main-only`, or `--worker-id` for one long-lived worker, and do not run
command after command against it, since every new connection sets its workers
up again. With `--worker-id` or `--worker`,
and for `eval`, Node itself reports that the process is waiting for the
debugger to disconnect, and the command releases its worker and disconnects
then, also while it is still attaching. `eval --expr 'process.exit(0)'` thus
lets the target exit at once and fails with "The target process is exiting".

The tunnel forwards one inspector port. Nested NodeWorker sessions carried by
that inspector connection are auto-attached by breakpoint-oriented commands and
can be pinned with `--worker-id`; a worker exposing
only an unrelated separate port is outside that tunnel's reach.

```bash
cf-inspector snapshot \
  --region eu10 --org my-org --space dev --app my-srv \
  --bp src/handler.ts:42 \
  --capture 'req.url, this.user'
```

---

## 🌐 Related

- 🐛 [`@saptools/cf-debugger`](https://www.npmjs.com/package/@saptools/cf-debugger) — opens the SSH inspector tunnel
- ☁️ [`@saptools/cf-sync`](https://www.npmjs.com/package/@saptools/cf-sync) — snapshot CF topology + DB bindings into JSON
- 🗂️ [saptools monorepo](https://github.com/dongitran/saptools) — the full toolbox

---

## 👨‍💻 Author

**dongtran** ✨

## 📄 License

MIT

---

Made with ❤️ to make your work life easier!
