# Changelog

## 0.10.5

### Fixed

- A worker that the app terminates while it is paused no longer makes Node abort the whole app. Once an evaluation in a paused isolate has run into the termination, Node aborts the process if a debugger then reads objects there, as a capture with `--include-scopes` or of an object does: with workers terminated 3 ms after they paused, `watch --include-scopes` took the app down in 2 of 3 runs, with 0.10.3 as with 0.10.4. A capture now waits for the answers to the evaluations it sent to a paused isolate before it reads objects there, and reads nothing more there in that pause once one of them reports the termination.
- On a process started with `--inspect-brk` or `--inspect-wait`, a worker that starts after the churn guard stepped in is let run, with that one message: every worker of such a process waits for a debugger, and these waited forever, so a pool stopped replacing its workers. In 10 s of `log`, a pool of 5 to 30 ms workers started 18 workers with 0.10.4 and 476 now. Once the command ends, a worker that starts waits for the next command, as before.
- `watch` serves the isolate that paused first, unless it ended meanwhile. When several isolates paused while an earlier hit was captured, the one set up first always won: of two workers on one line, one hitting it every 3 ms and one every 60 ms, one got all 59 events and the other none. Now they get about half each.
- A `--host` written as an IPv4-mapped IPv6 address, such as `[::ffff:127.0.0.1]`, shares the target lock with `127.0.0.1` instead of running beside a command there.
- A `snapshot` that skipped hits of terminated workers names its whole `--timeout` when it times out, instead of what was left of it for its last wait ("after 99ms").
- `eval` of a promise that can never settle, which Node 22 collects, fails with `EVALUATION_FAILED` and says why, instead of `CDP_REQUEST_FAILED` with "Promise was collected"; `--setup-eval` fails with `SETUP_EVAL_FAILED`.
- `eval --no-json` shows a thrown or rejected value that is no Error, as in `Uncaught (in promise) "boom"`; it printed "Uncaught (in promise)" alone.
- A literal `--remote-root` written as a percent-encoded file URL, such as `file:///srv/br%5Bx%5D`, matches the CommonJS scripts there as well: Node keeps `[`, `]`, `|`, and `~` in the URL of a CommonJS module.
- A regex `--remote-root` with anchors at the edges of a group, such as `regex:^/(srv$|opt$)`, matches those directories instead of nothing.
- A `--bp` path with doubled slashes or `.` and `..` segments, such as `dist//x.js` or `lib/../dist/x.js`, binds. `--bp x.js:8:3` is refused with `INVALID_BREAKPOINT` instead of looking for a file named `x.js:8`.
- An invalid `--host`, such as one with a space or a port in it, fails at once with `INVALID_ARGUMENT` instead of after 5 s with `ERR_INVALID_URL`; an IPv6 address may go without brackets.
- On a process whose workers wait for a debugger, a later command says once that it lets them run, instead of once per worker.
- A command run with another `TZ` or `LC_TIME` than the command holding the target lock no longer takes that command for a dead one, deletes its lock, and runs beside it: the start time that tells a live owner from a reused PID is read in UTC. Locks written by earlier versions are still read.
- The target lock covers the inspector target itself, by the id it lists. A command that reached the same inspector through another port, a tunnel next to a port, or another address of an inspector listening on every address ran beside the first, and both captured the same hits; it is now refused with `TARGET_ALREADY_DEBUGGED`.
- A `--condition` or `log --expr` that reads a private class field, such as `this.#count`, is accepted. The syntax check compiled it outside any class and refused it with `INVALID_EXPRESSION`, while V8 evaluates it in the method where the breakpoint stops.
- `log` writes an `error` event, "--condition threw: …", for a `--condition` that throws, as it does for an `--expr` that throws; such a condition counted as false and dropped every hit without a word.
- On an isolate whose global object is frozen, sealed, or not extensible, `log` says that it cannot add its binding there, where it wrote nothing at all, and `--hit-count` says that it cannot count there, where its breakpoint never fired.
- `--at`, `--expr`, and `--condition` given twice are refused with `INVALID_ARGUMENT` instead of keeping the last value; `--capture` and `--stack-captures` given twice add their expressions up.
- `--stack-depth` above 1 gives a `stack` also when only one frame is there, as on the first line after an `await`, so its `--stack-captures` are no longer dropped.
- `watch` and `exception` warn when an isolate is held paused by another debugger event, as `snapshot` does; the warning names a debugger that ended without removing its breakpoints as a possible cause.
- A lock file that names no process no longer refuses every command for good, and neither does one whose process, alive under its PID, is no cf-inspector process or started after the lock was written. An unusable lock directory gives `INVALID_ARGUMENT` naming `CF_INSPECTOR_STATE_DIR` instead of a raw `EACCES` or `ENOTDIR`.
- `list-scripts --filter '|'` filters nothing out, as an empty filter does; it matched nothing. The help says what the filter takes: text, `|`, and `.*` or `.+`, not regex.
- Library: `runSetupEvals` runs nothing once its signal has aborted.

### Documentation

- Node numbers workers anew for every connection, so a `--worker-id` names the same worker from one command to the next only while no worker started or ended in between. The help, README, and skill called the ID stable.
- The 0.10.4 notes said a Proxy is asked for its prototype once per value; it is asked twice, the second time when its properties are listed.
- `--stack-depth` walks at most 64 frames. `--timeout` and `--duration` start once a command is armed and do not bound the connection: an inspector that accepts it and never answers costs 60 seconds. The lock directory and `CF_INSPECTOR_STATE_DIR` are described.

### Known limitations

- Node keeps the breakpoints a debugger set in worker threads after its connection is gone, also after a clean close. A `snapshot`, `watch`, or `exception` that ends without removing them, because it was killed with SIGKILL, ran out of memory, or lost its tunnel, leaves every worker that then hits one, or throws under its pause on exceptions, paused until the app restarts; the main isolate is not affected. A raw CDP client shows the same. `log` never pauses, and `--main-only` keeps the other commands out of the workers.
- On Node 22, an app that handles `uncaughtException` aborts ("async hook stack has become corrupted") when a debugger reads anything while it is paused at an uncaught error thrown by code run with `vm.runInNewContext`; `exception --type uncaught` always reads the thrown value. Node 24 is not affected.

## 0.10.4

### Fixed

- Commands that attach to every isolate no longer risk aborting the debugged app when its workers recycle within moments. Node can abort a process whose workers end right after a debugger set them up, all the more once a logpoint added its binding to them: against a pool of workers living 5 to 30 ms, `log` from 0.10.3 made Node 22 abort within seconds, and runs of `watch`, `snapshot`, and `exception` did too after a while. Once 10 workers that started while the command was attached have ended within 10 seconds, each while being set up or within 250 ms of it, workers that start later are no longer set up, and a warning says so; the isolates already set up stay attached. Workers a pool keeps for longer never count, even many ending at once, and neither do the workers already running when the command connects. In the same setup, 55 runs of `log` in a row, and then 46 runs alternating `log` and `watch`, left the app running, while a pool of 300 to 900 ms workers stays fully debugged.
- A worker that the app terminates with `worker.terminate()` while it is paused at a breakpoint no longer yields an event or a snapshot whose captures failed with "Execution was terminated". `watch` skips the hit with a notice and resumes the worker so that it can end; `snapshot` waits for the next hit, or, pinned to that worker, fails with "The worker was terminated while its hit was being captured"; if it times out after skipping hits, its error says how many. In the main isolate, where a `vm` timeout gives the same answer, the hit is kept.
- Memory of the debugged app grows far less with a breakpoint condition or logpoint on a busy line. 0.10.3 let V8 keep 10 MB of compiled condition scripts, but that limit counts their source only, so a short condition still kept about 120 MB per isolate; now none is kept. On a line hit 1,800 times a second, the app levelled off at about 90 MB instead of 168 MB.
- Ctrl+C while the WebSocket handshake hangs stops every command at once instead of after up to 5 s. `list-targets` no longer then prints a listing with a false warning.
- `--remote-root`:
  - a regex ending in an escaped slash, such as `/^\/srv\/app\/$/` or `regex:^/srv/app\/$`, binds instead of making an invalid regex (a bug since 0.3.3);
  - each top-level alternative of a regex loses its anchors, so `regex:^/srv/app$|^/opt/app$` binds;
  - a path with spaces, non-ASCII letters, `#`, `%`, `[`, `]`, `^`, `|`, or `~`, in `--bp` or in a literal root, matches the percent-encoded file URL Node gives the script;
  - a regex root with `/`, the root directory, among its alternatives, such as `regex:^/$|^/srv$`, matches files there.
- On a pool that recycles its workers, the warning that a breakpoint "did not bind to any loaded script" while workers were still hitting it is now a note: the workers that had loaded the file can all have ended while they were armed.
- A command on `--host 127.1`, `0x7f.0.0.1`, `[::1]`, or another spelling of the loopback address no longer runs beside one on `127.0.0.1`: the target lock is the same.
- A reader of stdout that stops reading, as `| sleep 600` does, no longer makes `log` and `watch` keep events in memory without bound: once 64 MiB wait unread, they stop as for a closed output, and the process ends a second later. After a signal, the process ends a second later even when output is still unread; it used to wait for the reader.
- Logpoint values:
  - a BigInt object is written as a BigInt, as text such as `"1n"`, instead of `{}`;
  - a Proxy is asked for its prototype once instead of five times;
  - objects of another realm whose prototypes differ from one to the next no longer each cost thrown errors: 20,000 such objects took 6.7 times as long as ordinary ones;
  - an object nested more than 500 deep is cut there with `"[Too deep]"` instead of failing with "Maximum call stack size exceeded".
- Captures: a boxed value, such as `new Number(3)` or `new String("ab")`, shows the primitive it holds instead of `"Number"` or an object keyed by index; a Promise with an added property shows `Promise`; `-0` inside a value shows as `"-0"`.
- `eval` and `--setup-eval` wait for a promise the expression returns: `eval --expr 'Promise.resolve(42)'` prints 42, and a rejected promise is reported as an exception, with exit code 1. They used to print `Promise` and exit 0, while the rejection went unhandled in the app and ended it. In an isolate that is paused or waits for a debugger, where no promise can settle, the result comes back at once, unawaited, and a promise gets a rejection handler. `eval` says why it waits once an answer takes 5 s, as from a target that another debugger holds paused, and Ctrl+C stops a setup evaluation whose promise does not settle.
- A target started with `node --inspect-brk` or `--inspect-wait` runs: `snapshot`, `watch`, `exception`, and `log` let it start once they are armed, with a notice, and resume the pause `--inspect-brk` makes on its first statement. They used to wait for a hit that could not come while the target stayed blocked. Every worker of such a process waits as well and is let run once it is armed, also by a later command. `list-scripts`, `check-breakpoint`, and `eval` leave the target waiting and say so.
- A breakpoint on a `.ts`, `.mts`, or `.cts` file no longer binds to the JavaScript compiled from it, at the JavaScript line of that number: `snapshot`, `watch`, and `log` reported values from another line without a warning. TypeScript locations match only TypeScript URLs, which V8 reports for TypeScript that Node runs itself, and JavaScript locations only JavaScript ones.
- `log` no longer keeps the session of every worker that ended. On a pool ending about 0.6 workers a second, its heap grew from 11 to 21 MB in 4 minutes; it now stays at 11 MB.
- `--target <index>` picks the raw inspector target without turning off worker fan-out. Even `--target 0`, the default, made a command attach to the main isolate alone and warn that a breakpoint in a worker did not bind.
- With more than 10 workers, commands no longer print `MaxListenersExceededWarning` three times.
- `--timeout` and `--duration` above 2,147,483 seconds are rejected with `INVALID_ARGUMENT`: Node cannot hold such a timer and fired it at once, so the command ended right away.
- The same `--bp` twice, or two spellings of one location such as `a.js:8` and `./a.js:8`, sets one breakpoint instead of failing with `CDP_REQUEST_FAILED`.
- A literal `--remote-root` written as a file URL, such as `file:///home/vcap/app`, or without its leading slash now matches.
- Library:
  - `CdpClient` is exported at runtime: the type declarations already declared it as a value, so `import { CdpClient }` type-checked and then failed to load;
  - `setBreakpoint` rejects a line below 1 with `INVALID_BREAKPOINT`;
  - a port outside 1 to 65535 is rejected with `INVALID_ARGUMENT` instead of being retried until the timeout and failing with `ERR_INVALID_URL`;
  - the `failure` of `startInspectorKeepalive` no longer becomes an unhandled rejection when nothing awaits it.

### Added

- `InspectorConnectOptions.onWorkerChurn`, called when `connectInspectorGroup` stops setting up workers that end too fast, and `InspectorSessionGroup.workersLeftAlone`, true from then on.
- `CdpClientOptions.signal` and `CdpTransportFactoryOptions.signal`, which stop a connection while it is opened.
- `runIfWaitingForDebugger(session)`, which lets an isolate that waits for a debugger run, and `DebuggerState.waitingForDebugger` and `startedFromWait`.
- `runSetupEvals(session, expressions, signal)` takes an optional signal.

### Documentation

- `watch --timeout` sets how long each wait for a hit lasts; it does not end the watch, as the help said.
- `log` costs the app about 0.33 ms per hit, and 0.19 ms while `--condition` is false, because V8 compiles the logpoint condition on every hit; it was called the low-impact option.
- `--hit-count` is counted per isolate.
- `--keep-paused` keeps the target paused after the command exits only while another debugger is attached.

### Known limitations

- Running command after command against an app whose workers recycle within moments still sets its workers up again on every connection, and can still make Node abort it. Use `--main-only` or `--worker-id` there.
- A regex `--remote-root` must match the start of the path, slash included: `/tmp$/` matches nothing.
- `eval --worker <index> --expr 'process.exit(0)'` reports "Cannot find context with specified id" rather than that the worker exited.
- On a line hit hundreds of times a second, `watch --condition` with `--capture` running for minutes makes the app pause at each full garbage collection, longer each time: about 1 s after 8 minutes. The pauses end when the command detaches, and 0.10.3 behaves the same. Keep such a watch to a few minutes, or use `log`.
- A `debugger;` statement in the app pauses it while cf-inspector is attached, and nothing resumes it: `snapshot` and `exception` wait until their timeout, and `watch` until it ends, without a warning. `log` skips such statements.
- `waitForPause` does not return a pause that is still in progress once an earlier wait took its event.
- `streamLogpoint` does not check its expression and condition, and `setBreakpoint` does not check its condition: a syntax error gives no hits. The CLI checks them first.
- With `--main-only`, `--worker-id`, or `--worker`, the isolates of a process started with `--inspect-brk` or `--inspect-wait` that the command does not attach to keep waiting, and a worker such a process starts while no command is attached waits for the next one.
- Code that `eval` or `--setup-eval` runs before such a process has started runs before Node has finished starting up: timers and other Node APIs can fail there or break the start.
- `eval` against a target that another debugger holds paused answers only once the target resumes.

## 0.10.3

### Fixed

- A worker that ends while it is being armed, as a pool with short-lived workers recycles them, no longer fails `log`, `watch`, `snapshot`, or `exception` with `INSPECTOR_CONNECTION_FAILED` or `CDP_REQUEST_FAILED`. 0.10.2 kept going only for a worker that ended once armed; against a pool of workers living 20 to 120 ms, every run failed. The worker's own session ends, also when Node answers its pending requests with errors before it reports the worker detached, and `--ready-event` leaves it out of its counts instead of failing `log`. A command pinned to one worker still fails when that worker ends during setup.
- `watch` on such a pool no longer stops early with `transport-closed` and a last event from a worker that had already ended.
  - A worker that lost a race to another isolate was resumed, but its pause stayed buffered, and the next race returned that stale pause. A pause is now forgotten once its isolate resumes.
  - A hit whose worker ends while it is being captured is skipped, with a notice on stderr, since its captures are incomplete. A worker that ends after its hit was captured keeps the event, and `watch` goes on.
- Memory no longer grows on every logpoint or condition hit, in the target or in the CLI. Each run of a breakpoint condition compiles a new script, which V8 kept for good: a `log` on a line hit 900 times a second took the target from 51 to 229 MB in 20 s, and the CLI kept a record of each. V8 now keeps at most 10 MB of such scripts, as DevTools does, and the CLI keeps no script without a URL.
- With `--worker-id` or `--worker`, a target that exits while the command is still attaching to the worker is let go at once. The command asked Node to report the exit only once the attach had finished, and Node reports it only to clients that asked before; over a slow tunnel the target then waited until the command ended. The command now asks first, releases the worker as soon as its client exists, and fails with "The target process is exiting".
- `eval` of an expression that makes the target exit, such as `process.exit(0)`, lets it exit at once and fails with "The target process is exiting". The target used to wait 60 s, until the request timed out.
- A target that exits while the CLI connects no longer crashes the CLI with an uncaught error and a stack trace, without an `Error [CODE]` line or trailer and with its lock file left behind. The command fails with `INSPECTOR_CONNECTION_FAILED`.
- `list-targets` stops at once on a signal while an inspector accepts the WebSocket and never answers. It used to wait for the 60 s request timeout, then print a listing and exit 0.
- Logpoint values:
  - telling a BigInt that is too long to write apart costs nothing for a short one, whatever `--max-value-length`. The bound was `10n ** (4 × limit)`, built on every hit: 1.85 s per hit for a limit of 10 million, and an error above about 100 million;
  - a Number, String, or Boolean object made in another realm, such as a `vm` context, is written as its value instead of `{}` or an object keyed by index, and an object that only inherits from `Number.prototype` is written as a plain object instead of failing. As in JSON.stringify, a Number or String object goes through its own `valueOf` or `toString`;
  - a frame with a local named `undefined` no longer turns the values JSON leaves out into `{}`.
- Captures: a RegExp inside a captured object shows its source instead of `{"lastIndex":0}`, and a Map, Set, WeakMap, WeakSet, or Date shows its description at any depth even when a property was added to it. One such property used to stand in for the whole value, its entries and type gone.
- `--remote-root '/^\/srv\/app$/'`, a regex literal without flags, is a regex. Without flags, a value is a regex when it starts with `^`, ends with `$`, or holds an escape; a path such as `/home/vcap/app/`, `/app/`, or `/c++/` stays a path.

### Changed

- `list-scripts` and the library's `listScripts()` leave out scripts without a URL, mostly one per run of a breakpoint condition: no breakpoint can refer to them.

### Added

- `discoverNodeWorkerTargets` accepts an optional `signal`.
- `DebuggerState.isolateEnded` is set on a worker's session once the worker's own default context is destroyed.

### Known limitations

- A logpoint does not read a property whose name alone uses up `--max-value-length`, so its getter does not run. Its cut name is then shown, with `truncated: true`, even when the getter returns `undefined` and JSON.stringify would leave the property out.
- An array with a property besides its elements, such as a match result, renders as an object keyed by name, `length` included, so that no property is dropped.
- Strings inside an array of 1000 elements or fewer, or inside an object, are still read in full, as is every property of an object (see 0.10.2).

## 0.10.2

### Fixed

- A worker that ends on its own no longer ends `log`, `watch`, `snapshot`, or `exception` (a regression in 0.10.1).
  - When a pool recycled a worker, `log` stopped with `transport-closed`, and the other commands failed with `INSPECTOR_CONNECTION_FAILED` before their timeout.
  - Only the exit of the main isolate now closes the connection. A worker's own exit ends only that worker's session, also while the worker is still being attached.
- The target can exit while a command keeps one of its workers paused (a regression in 0.10.1).
  - The connection used to close with the worker still paused. Node then waited for that worker for good, and the process hung until it was killed.
  - The command now resumes every worker and makes it skip further pauses before it disconnects.
  - `watch` ends with its `transport-closed` trailer whether or not it had a worker paused, without a resume warning. Before, it failed with `INSPECTOR_CONNECTION_FAILED` and no trailer when nothing was paused.
- With `--worker-id` or `--worker`, the target can exit while the command runs. The process used to wait until the command ended on its own. Node now reports that it is waiting for the debugger to disconnect, and the command releases its worker and disconnects.
- `watch` and `log` no longer crash when the reader of stdout goes away, as with `| head -n 1`.
  - The next write failed with an unhandled `EPIPE`. Workers stayed paused, the target lock stayed in place, and in Cloud Foundry mode the tunnel stayed open.
  - They now stop as on a signal, resume what they paused, and end with `{"stopped":"output-closed"}`. Every command ignores a write to a closed stdout or stderr.
- After a signal during a slow connection, `log` and `watch` exit within about a second instead of 30 s. Closing the WebSocket no longer waits for an answer from an inspector that is still sending the scripts it has loaded.
- Signals are no longer ignored in two places:
  - while `/json/list` or `/json/version` gets no answer, for every command including `list-targets` and `attach`. Discovery kept retrying for 5 s and then failed with `INSPECTOR_DISCOVERY_FAILED`;
  - while `eval` waits for its expression. It now stops waiting at once and reports `ABORTED`; the expression may still run to its end in the target.
- `log` and `watch` write their trailer even when closing the tunnel fails after the stream ended, and then report that error.
- An array subclass longer than 1000 elements shows its first elements again (a regression in 0.10.1). Its bounded read used `Array.prototype.slice`, which the side-effect guard refuses for a subclass. Array subclasses now render as JSON arrays.
- `omittedCount` no longer counts an array's own `length` property. A 1000-element array with 20 elements shown reports 980, not 981.
- A thrown array renders as an array, as a captured one does, and a large one is read only as far as it is shown.
- `log` writes its trailer once it has released the target lock and closed the tunnel. A command started on the trailer used to get `TARGET_ALREADY_DEBUGGED`.
- `check-breakpoint`:
  - no longer fails as a whole on a script whose break locations V8 cannot list, such as `node:internal/timers`;
  - reports `movedTo` for a line without code: the line that V8 moves a breakpoint to, and where `log` and `snapshot` bind it;
  - fails with `INSPECTOR_CONNECTION_FAILED` when the connection is lost, rather than with a check error.
- Logpoint values:
  - `NaN`, `Infinity`, `-Infinity`, and `-0` arrive as such instead of `null` and `0`, also inside an object or array, where JSON has no form for them and they are written as text;
  - a BigInt inside an object is written as `"<digits>n"`, and a reference back to an enclosing object as `"[Circular]"`, instead of an error. A BigInt with more than four times `--max-value-length` digits is written as `[BigInt of more than N digits]`, since its digits alone take long to compute;
  - objects and arrays are written by a serializer of the logpoint's own that stops once the text passes `--max-value-length`. A long string or property name is cut before it is escaped, and an array, typed array, or object is read only as far as its entries still show, so the getters of the rest do not run. A large value, a long nested string, or a graph of shared references used to be serialized in full on every hit before it was cut. The text is otherwise what JSON.stringify writes. For a value longer than the limit, `originalLength` now counts what was rendered;
  - getters on the value run once;
  - error messages are cut to `--max-value-length` inside the inspectee, as values are.
- `--remote-root` paths of two segments, such as `/opt/ms`, `/srv/gm`, or `/data/v`, are paths. A `/pattern/flags` value is a regex only when the pattern uses regex syntax.
- "Preparing the Cloud Foundry debugger..." is printed once.
- `CdpClient` and `CdpSendOptions` are exported as types, as the 0.10.1 notes said.

### Changed

- `list-scripts` JSON reports an inline source map as `inlineSourceMap: true` instead of its `data:` URL, which can hold megabytes.
- `check-breakpoint` script entries can carry `movedTo` and `error`. The command fails only when no matching script could be checked.
- `log` and `watch` trailers can report `"stopped":"output-closed"`.
- The target-exit error reads "The target process is exiting; the inspector connection was closed to let it exit".

### Added

- `discoverInspectorTargets` and `fetchInspectorVersion` accept an optional `signal`.

### Known limitations

- Strings inside an array of 1000 elements or fewer, or inside an object, are still read in full, as is every property of an object. A capture of such a value can pause the target for seconds and can exceed the 512 MiB message limit. Capture a narrower expression for it, such as `items.length` or `items.slice(0, 5)`.
- A logpoint on an object with hundreds of thousands of properties still lists all their names on every hit, which V8 does before any of them can be read: about 30 ms for 200,000 names.

## 0.10.1

### Fixed

- `Debugger.enable` no longer fails on a large app behind a slow tunnel.
  - It answers only after one `Debugger.scriptParsed` per loaded script, which can be many megabytes.
  - The fixed 60 s request timeout used to cut it off while scripts were still arriving. `snapshot`, `watch`, `log`, `exception`, `list-scripts`, and `check-breakpoint` then failed with `CDP_REQUEST_FAILED`.
  - The timeout now restarts with every script, and fires only after 60 s without one.
- Signals stop every command cleanly.
  - A SIGINT or SIGTERM while the connection is still being set up stops the command at once. Before, it waited until `Debugger.enable` finished or timed out.
  - On such a signal, `snapshot` and `exception` report `ABORTED`, and `log` and `watch` end with their `{"stopped":"signal"}` trailer and exit 0.
  - Every command now handles SIGHUP, SIGINT, and SIGTERM, and ignores a repeated signal until it has closed the tunnel and released the target lock.
  - After SIGHUP, writes to the closed terminal no longer end the process before cleanup has finished.
  - Before, the process ended at once on a second Ctrl+C, on a closed terminal, or on any signal to `attach`, `list-targets`, `list-scripts`, `check-breakpoint`, or `eval`. In Cloud Foundry mode that left the tunnel and its `cf-debugger` session behind.
- A target that exits while a command is attached, for example during a restart, can now exit.
  - Node waits for every attached debugger client before it ends the process.
  - The command now disconnects when the isolate's default context is destroyed. `log` ends with its `"transport-closed"` trailer.
- Large values no longer break a capture.
  - Arrays and typed arrays longer than 1000 elements are read only as far as they are shown. Their `omittedCount` is based on `length`, so the holes of a sparse array count as omitted.
  - Before, every element was read. A million-element array kept the target paused for seconds, and its answer exceeded the WebSocket's 100 MiB limit, which closed the connection. The command still exited 0, the captures fell back to descriptions, and the resume failed. A paused worker thread stayed paused for good.
  - CDP messages up to 512 MiB are accepted, so a capture of a very large string is received and truncated instead of closing the connection.
  - An object keyed by numbers, or a sparse array, no longer turns into a JSON array filled with millions of `null` holes.
- Captures render the right value for several cases that used to render wrongly:

  | Value | Before | Now |
  | --- | --- | --- |
  | `null` | `"undefined"` | `null` |
  | top-level array | object keyed by index | array |
  | getter | `"undefined"` | `[getter]` |
  | RegExp | `{"lastIndex":0}` | its source |
  | thrown `null` or `undefined` | an error | the value |

  A capture that starts with `{` is evaluated as an object literal instead of failing with a `SyntaxError`.
- `log` no longer stops the app at a `debugger` statement in the application.
  - It sets `Debugger.setSkipAllPauses` before it enables the Debugger domain.
  - Breakpoint conditions still run, so logpoints report as before.
- Logpoint values are reported exactly.
  - A string that looked like JSON used to be re-parsed: `"1.50"` became `1.5`, and `"9007199254740993"` lost precision.
  - `undefined`, functions, and symbols used to arrive as an empty value, and a BigInt as an error.
  - Values are now also cut to `--max-value-length` inside the inspectee, so a large value no longer crosses the tunnel in full on every hit.
- `--remote-root` and breakpoint paths are read as written.
  - A literal root whose last segment looks like regex flags, such as `/home/vcap/app/node_modules/ms`, is a path again.
  - A regex root that does not compile is rejected with `INVALID_REMOTE_ROOT`.
  - Flags of a `/pattern/flags` root are reported as ignored.
  - `check-breakpoint` matches scripts without the unicode flag, as V8 does.
  - A breakpoint path such as `.next/server/page.js` keeps its leading dot.
- Messages:
  - When V8 moves a breakpoint to another line in every isolate, the command says which line.
  - The "no hit was observed" warning mentions conditions and hit counts.
  - `--port` outside 1–65535 fails at once with `INVALID_ARGUMENT`.
  - `--host` no longer shows its default twice in the help.
- The final error line shows the code of any error, such as `SSH_NOT_ENABLED` from the tunnel, and an `AggregateError` lists its cause and each nested error.
- A connection whose setup failed is reported at once. Before, the error waited for another request timeout on an inspector that had stopped answering.

### Changed

- **BEHAVIOR CHANGE for logpoint payloads:**
  - `buildLogpointCondition` now reports `{ "s", "t", "k": typeof value, "v": text }`, plus `"n"` (the full length) when `v` was cut, or `{ "s", "t", "e" }` on error.
  - `v` is always present: a string itself, the JSON text of another value, or its `String()` text when it has no JSON form. A BigInt is sent as `"<digits>n"`.
  - The new `maxValueLength` option cuts `v` in the inspectee.
- Log events gain a `type` field. `raw` is present exactly when the expression returned a string.

### Added

- `connectInspector` and `connectInspectorGroup` accept `signal` (an `AbortSignal`) and `skipAllPauses`.
- `CdpClient.send` accepts `{ progressEvents }`: events that restart the request timeout.
- `CdpClient.dispose` accepts the error that pending requests fail with.
- `GetPropertiesOptions.nonIndexedPropertiesOnly`.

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
