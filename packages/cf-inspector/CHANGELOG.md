# Changelog

## 0.10.0

### Fixed

- `log` no longer writes to the inspectee's stdout. Logpoint events used to be
  sent with `console.log`, so every hit also landed in the application's own
  log stream, along with the captured value, and kept firing until the
  breakpoint was removed. Events now go through a `Runtime.addBinding` binding,
  only to the inspector sessions that registered it.
- Logpoint expressions, and `snapshot`/`watch` `--condition` combined with
  `--hit-count`, are evaluated directly in the paused frame. Before, they ran
  inside a generated wrapper function, so:
  - `this` and `arguments` referred to the wrapper;
  - frame variables named `s`, `v`, or `r` (in a logpoint expression), or `m`
    or `k` (in a hit-count condition), were hidden by the wrapper's own
    variables. For example, `log --expr 'r.statusCode'` threw, and
    `--hit-count 2 --condition 'm === 7'` never paused.

  A logpoint `--condition` was not affected.
- Generated condition code no longer relies on global names that the paused
  frame can redefine. A frame variable named `console`, `JSON`, or `String`
  could break a logpoint, and one named `globalThis` kept `--hit-count` from
  ever counting. The code now reaches the global object through a plain
  function call.
- A trailing `//` comment no longer disables a logpoint `--expr` or
  `--condition`, or a `--condition` combined with `--hit-count`.
- User code that is embedded in generated code is validated as the single
  expression it must be. A statement such as `m;` used to pass validation and
  then silently disable the logpoint or hit-count condition; it is now rejected
  with `INVALID_EXPRESSION` before any breakpoint is set. A multi-property
  object literal such as `--expr '{ id: user.id, name: user.name }'` used to be
  rejected and now works.
- `snapshot` and `watch` `--hit-count` counters use a key that is new for every
  run. Before, a second run on the same `file:line` reused the first run's
  counter and paused too early. All hit counters, including those of `log`, are
  now removed from the inspectee when the command finishes.
- A logpoint value that starts with `!err:` is reported as a value. Errors now
  travel in their own field.
- `snapshot` removes its breakpoints before it resumes the winning isolate, and
  `exception` switches pause-on-exceptions off before it resumes. `watch` does
  the same before the resume after which it stops, whether on `--max-events`,
  `--duration`, or a signal. Before, a busy line could pause the target a
  second time, unobserved, before cleanup ran.
- `resume()` no longer marks a session as running when the next
  `Debugger.paused` arrives before the resume acknowledgement is handled.
  Cleanup now counts and resumes such a pause instead of leaving it until the
  session closes.
- `eval` connects without enabling the Debugger and Runtime domains.
  - A `debugger` statement in the expression no longer stops the target until
    the request times out a minute later.
  - `eval` no longer streams every loaded script and the console history
    before it evaluates.
- `watch` no longer ignores a SIGINT or SIGTERM that arrives while it is still
  connecting. Before, the signal was lost and `watch` ran until `--duration`
  ran out.
- The "did not bind to any loaded script" warning is printed once per location,
  and only when no isolate attached at start bound it. Before, it was printed
  for every worker that does not load the file.

### Changed

- **BEHAVIOR CHANGE:** `buildLogpointCondition` generates a condition that
  reports through the `__cfiLogpoint` binding (`LOGPOINT_BINDING_NAME`) instead
  of `console.log`.
  - Register the binding with `Runtime.addBinding` and read
    `Runtime.bindingCalled`; `streamLogpoint` does both.
  - The payload is JSON: `{ "s": tag, "t": epochMs, "v": text }`, where `v`
    is left out when the value has no JSON form (such as `undefined`), or
    `{ "s", "t", "e": message }` when the expression threw.
  - Without the binding, every evaluation throws and nothing is reported.
- Captures, stack captures, scopes, and the exception value are read
  concurrently while the V8 side-effect guard is on. The exception object's
  properties are read once instead of twice. On a high-latency tunnel this
  takes about one round trip per phase off the time the target is paused. With
  `--allow-mutation`, the phases keep their sequential order.
- Each capture runs in an object group of its own, released when the capture
  ends. A long `watch` therefore no longer keeps every captured value alive in
  the inspectee until the session ends.
- Capture evaluations and property reads no longer request object previews,
  which the output never used. Responses for arrays of objects shrink two to
  three times.
- Session setup sends independent CDP requests together, and the logpoint
  binding is registered in the same round trip as its breakpoint. The worker
  sessions of a fan-out close in parallel instead of one after another.
- Breakpoint cleanup sends the resume of a paused isolate right behind the
  breakpoint removals instead of waiting for their answers. Once the removals
  are answered, it checks again, so an isolate that hit a breakpoint while its
  removal was in flight is resumed too. A worker that attaches after the
  breakpoints were removed is no longer armed.
- Cleanup also sends one `Runtime.evaluate` per isolate that used
  `--hit-count`, to remove the counters. This is best effort: a counter created
  inside a `vm` context stays there.
- `pausedDurationMs` ends at the first answer to the requests sent with
  `Debugger.resume`, not at the resume's own answer. That keeps it close to the
  target's actual pause now that breakpoint removals are queued ahead of the
  resume.

### Added

- `connectInspector({ enableDomains: false })` for one-off global
  evaluations.
- `generatePreview` option for `evaluateOnFrame` and `getProperties`, with the
  `GetPropertiesOptions` type.
- `BreakpointHandle.hitCountKey` and `clearHitCounters(session, keys,
  globalName?)` for hit-count breakpoints set through the API, plus the
  `BREAKPOINT_HIT_COUNTERS`, `LOGPOINT_HIT_COUNTERS`, and
  `LOGPOINT_BINDING_NAME` constants.
- `LogpointConditionOptions.bindingName`, `WalkStackOptions.objectGroup`,
  `BreakpointFanout.disarm()`, and `CdpClient.nextResponseAt()`.

## 0.9.3

### Fixed

- Suppressed the CodeQL `js/regex-injection` alert on `check-breakpoint`'s `new RegExp(urlRegex, "u")` with an inline `codeql[js/regex-injection]` comment, backed by a code comment explaining why: `--remote-root`'s raw-regex mode is an intentional, already-hardened (0.9.2) escape hatch, and CodeQL's only recognized sanitizer for this query is escaping the input — which would defeat the feature outright. No behavior change.

## 0.9.2

### Fixed

- Hardened `--remote-root regex:...`/`/pattern/flags`: patterns are now capped at 200 characters and rejected outright if they contain a nested-quantifier shape (e.g. `(x+)+`), which can cause catastrophic regex backtracking. This mode intentionally lets an operator supply a raw regex (unlike every other path here, which already escapes user input), so the guard is defense-in-depth against a self-inflicted hang rather than a change in what the flag can express for any reasonable pattern.

## 0.9.1

- Accept the self-updating releases of `@saptools/cf-debugger` as dependencies (range widened, no behaviour change).

## 0.9.0

- **Self-updating.** Every command now checks npm for a newer `@saptools/cf-inspector` (at most once an hour)
  and, when one exists, installs that exact version and re-runs the command on it, announcing both steps
  on stderr. `SAPTOOLS_AUTO_UPDATE=on|notify|off` controls it (see the README's Updates section); it is
  off by itself in CI, in tests, from a source checkout and inside the re-run. New `cf-inspector self-update
  [--check]` forces the check and install now. `--version` now reads `package.json` at runtime. Both come
  from the private, build-time-bundled `@saptools/core` package; the published tarball gains no runtime
  dependency.


## 0.8.1 - 2026-07-30

### CDP request reliability

- Increased the default timeout for individual Chrome DevTools Protocol requests from 15 seconds
  to 60 seconds for main and worker inspector sessions. Explicit `requestTimeoutMs` overrides and
  command-level breakpoint/exception wait timeouts remain unchanged.

## 0.8.0 - 2026-07-23

### Machine-readable debugger readiness

- Added opt-in `--ready-event` support to `snapshot`, `watch`, `exception`, and
  `log`. Each command writes the same versioned `breakpoint-armed` JSON event
  to stderr after all initially/currently registered isolates finish arming and
  immediately before waiting or streaming.
- Kept default stdout, stderr, progress prose, and final JSON behavior
  unchanged when the new flag is absent. `snapshot --quiet --ready-event`
  suppresses progress lines while retaining the explicitly requested event.
- Gate `log --ready-event` output until aggregate arming completes, so no
  matching log event is emitted or counted ahead of the readiness marker.
- Added a local externally-triggered inspector fixture proving all four
  commands can synchronize without guessed startup delays.

### Isolate-aware script listing

- **BEHAVIOR CHANGE:** `list-scripts` now follows the normal implicit fan-out
  model, aggregating scripts from the main isolate and all current workers.
  JSON entries include an `isolate` tag; human rows append isolate as a third
  tab-separated column. Explicit isolate selectors still narrow the command.

## 0.7.1 - 2026-07-23

### Exclusive debugger sessions

- Refuse a second local `cf-inspector` session for the same inspector target
  before it opens a debugger WebSocket. The dedicated
  `TARGET_ALREADY_DEBUGGED` error identifies the live owner and explains the
  risk to application traffic.
- Added process-owned, target-scoped lock files under
  `~/.saptools/cf-inspector/locks`, with automatic dead-PID reclamation and
  ownership-safe cleanup on normal, error, timeout, and signal exits.
- Added local real-inspector coverage for deterministic CDP breakpoint-ID
  collisions, competing resume behavior, command-wide exclusion, first-session
  continuity, and SIGKILL stale-lock recovery.

## 0.7.0 - 2026-07-22

### Automatic isolate fan-out

- **BREAKING:** snapshot, watch, exception, and log now attach to the main
  isolate plus every current and newly-attached NodeWorker when no explicit
  isolate selector is passed. Results identify the winning/emitting isolate.
- Added stable `--worker-id <id>` selection and explicit `--main-only`; retained
  the existing meanings of `--worker <index>` and `--target <index>`.
- Added per-session breakpoint outcomes, first-pause racing, paused-loser resume,
  bounded explicit breakpoint cleanup, and dynamic late-worker arming.

### Tunnel and breakpoint reliability

- Reused Cloud Foundry tunnel ports must pass `/json/version` liveness polling
  before they are reported ready; stale/not-yet-ready ports now fail with an
  actionable error at tunnel acquisition.
- Long-running watch sessions probe tunnel liveness and fail after three
  consecutive unsuccessful probes instead of hanging indefinitely.
- Added `check-breakpoint`, which distinguishes unloaded/path-mismatched scripts
  from loaded scripts whose requested line is not breakable.

## 0.6.2 - 2026-07-20

- Require `@saptools/cf-debugger@^0.1.16` so consumers pick up the app-port Node process
  auto-selection when an instance runs several Node processes.

## 0.6.1 - 2026-07-20

### Async call stack depth

- Added `setAsyncCallStackDepth(session, maxDepth)` wrapping `Debugger.setAsyncCallStackDepth`, so
  consumers can request async stack frames on paused events and reset the depth during cleanup.

## 0.6.0 - 2026-07-19

### Exact function tracing primitives

- Added loaded script metadata and exact source retrieval through `Debugger.getScriptSource`.
- Added validated `Debugger.getPossibleBreakpoints` and exact-location breakpoint APIs with
  requested/actual location metadata.
- Exact-location setup now removes and rejects bindings that V8 relocates to another script, line,
  or zero-based column.
- Added step into/over/out and remote object/group release wrappers.
- Preserved rich pause frames, scopes, `this`, return values, script metadata, and async stack data.
- Remote descriptors now mark proxy values unavailable and internal-slot subtypes truncated when
  own-property traversal cannot represent their complete logical value.
- Made pause waits abortable without leaking event listeners or timers.
- Forwarded Cloud Foundry process, instance, and Node PID selectors through `openCfTunnel`.
- Added fail-closed `openOwnedCfTunnel` for consumers that must own cleanup. The existing
  `openCfTunnel` keeps its legacy same-machine port-reuse behavior for backward compatibility.

## 0.5.0 - 2026-07-13

### Deterministic Cloud Foundry targeting

- **BREAKING:** `--app` no longer fills missing selectors from ambient
  `cf target` state. Every command now requires explicit `--region`, `--org`,
  and `--space` alongside `--app`; `--port` behavior is unchanged.
- Missing selectors fail before any Cloud Foundry shell-out and name every
  required flag.

### Mutation guardrails

- **BREAKING:** `snapshot`, `watch`, and `exception` now evaluate both
  `--capture` and `--stack-captures` with V8's side-effect guard by default.
  Expressions V8 cannot prove side-effect-free return a blocked
  `CapturedExpression` with `blocked: true`, `mutationRisk: true`, and a
  `MUTATION_NOT_ALLOWED` error.
- Added `--allow-mutation` to those capture commands. Recognized mutation syntax
  runs under the opt-in and is annotated with `mutationRisk: true`.
- Added the optional `throwOnSideEffect` argument to the exported
  `evaluateOnFrame` API. Its programmatic default remains unrestricted for
  backward compatibility; the capture commands opt into the safe mode.
- Mutation-shaped native `snapshot`/`watch --condition` expressions require the
  same explicit opt-in. Mutation-capable `log`, `eval`, and `--setup-eval`
  surfaces remain executable and now emit advisory warnings.

### Worker sessions and diagnostics

- Added `--worker <index>` and Node's nested `NodeWorker` transport so snapshot,
  watch, exception, eval, log, and list-scripts can inspect a live worker
  beneath a raw inspector target.
- Extended `list-targets` with raw-target counts, worker labels, nested worker
  metadata, and actionable single-target guidance. Implicit target or worker
  selection and bound breakpoints that produce no hit now emit targeted hints.
- Preserved `--target <index>` for runtimes that publish workers as independent
  `/json/list` endpoints.
- Removed ignored `--target`/`--worker` options from `attach` and the ignored
  `--target` option from `list-targets`; those commands operate at the inspector
  port level or enumerate all raw targets, respectively.
- Verified the NodeWorker path with real Node.js 20, 22, 23, 24, and 25
  processes, including a worker alive before post-hoc `SIGUSR1` inspector
  activation, and added a real-inspector worker E2E fixture.

### Explicit truncation

- **BEHAVIOR CHANGE:** one-shot `snapshot` and `exception` captures now default
  to `131072` characters; repeated `watch` and `log` events retain the compact
  `4096`-character default.
- **BEHAVIOR CHANGE:** truncated JSON text is cut to exactly
  `--max-value-length` and no longer appends an in-band `...` suffix.
- Added optional `truncated: true` and exact `originalLength` metadata to text
  capture shapes. Added `omittedCount` for bounded object, scope, and frame
  expansion, plus field-local exception lengths and logpoint metadata.
- Untruncated output remains unchanged and omits all truncation fields.

### Reliability

- Inspector discovery now fails immediately on malformed JSON responses instead
  of retrying an invalid payload until the discovery timeout expires.
