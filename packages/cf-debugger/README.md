# `@saptools/cf-debugger`

Open a verified Node.js inspector tunnel to an SAP BTP Cloud Foundry app from one
command. Each concurrent session has its own local port, isolated `CF_HOME`, and
lock-guarded state entry.

## Install

```bash
npm install -g @saptools/cf-debugger
```

Node.js 20+ and the official `cf` CLI are required. CF CLI v8 is recommended.
Non-`web` process targeting uses `cf ssh --process` and requires CF CLI v7+.
On macOS, `lsof` is a soft dependency used to prove which PID owns a local
listening port. Install it if `cf-debugger` reports `TUNNEL_OWNER_UNVERIFIED`.
Without it, an explicit stop refuses to signal a state-recorded PID whose port
ownership cannot be proved; teardown still completes when the spawned child is
independently confirmed dead.

## Updates

Every command first checks npm for a newer `@saptools/cf-debugger` (at most once an hour, one small request
with a 2-second timeout) and, when one exists, installs that exact version with the package manager
that owns the running binary and re-runs the command you typed on the new version. Both steps are
announced on stderr; nothing is printed when the install is already current:

```text
cf-debugger: updating 0.3.0 -> 0.4.0 ...
cf-debugger: updated to 0.4.0; re-running the command
```

If the install cannot complete, one stderr line gives the manual command and the command runs on the
installed version; that version is not retried for a day. `cf-debugger self-update` forces the check and
install now; `cf-debugger self-update --check` only reports.

| Control | Effect |
| --- | --- |
| `SAPTOOLS_AUTO_UPDATE=on\|notify\|off` | `on` (default) installs and re-runs; `notify` prints the manual command once per version; `off` never checks. Applies to every `@saptools` CLI. |
| `CF_DEBUGGER_AUTO_UPDATE` | same values, this CLI only; wins over the global variable |
| `SAPTOOLS_UPDATE_INTERVAL_MINUTES` | minutes between checks (default `60`; `0` checks on every run) |
| `SAPTOOLS_NPM_REGISTRY` | registry to check and install from (default: npm's configured registry, then npmjs) |
| `SAPTOOLS_UPDATE_DEBUG=1` | explain on stderr why nothing happened |

The updater switches itself off in CI (`CI` set), under `NODE_ENV=test` or `NO_UPDATE_NOTIFIER`, when
the binary runs from a source checkout, an `npm link` or an `npx` cache, and inside the re-run itself.
It never writes to stdout, never asks for input, never uses `sudo`, and never moves onto a prerelease.
Its state lives in `~/.saptools/updates/`.

## Quick start

```bash
export SAP_EMAIL="you@company.com"
export SAP_PASSWORD="your-sap-password"

cf-debugger start \
  --region eu10 \
  --org my-org \
  --space dev \
  --app my-app \
  --verbose
```

Successful output includes the complete attachment target:

```text
Debugger ready for my-app (eu10/my-org/dev).
  Process:     web
  Instance:    0
  Local port:  20142
  Remote port: 9229
  Session id:  550e8400-e29b-41d4-a716-446655440000
  Tunnel PID:  83421
  Node PID:    4312
Press Ctrl+C to stop.
```

Attach the IDE to `127.0.0.1:20142`. Node derives the advertised
`webSocketDebuggerUrl` from the incoming request's `Host` header, so a URL
returned through the forward already names the local forwarded port and is
directly usable. `cf-debugger` validates that the URL is well formed but does
not print or follow it.

## CLI

### `start`

```bash
cf-debugger start --region eu10 --org my-org --space dev --app my-app
cf-debugger start eu10/my-org/dev/my-app --remote-port 9230
cf-debugger start my-app --process worker --instance 2 --node-pid 4312
cf-debugger start my-app --startup-timeout 300 --timeout 180 --verbose
```

When region, org, or space is omitted, the current `cf target` supplies it. A
flag passed with an empty value, such as `--org "$ORG"` with `ORG` unset, or with
surrounding whitespace, fails with `UNSAFE_INPUT` instead, so an unset variable
cannot quietly mix the shell's own org or space into the target. For the same
reason the current target's org and space are borrowed only for a session on
its own API endpoint; a `--region` or `--api-endpoint` for another landscape
needs `--org` and `--space` too. Both rules apply to `stop` and `status` as well.

`start` stays in the foreground until it is stopped. `Ctrl+C`, `SIGTERM`, and
closing the terminal (`SIGHUP`) stop the session in order and remove its tunnel
and credential-bearing `CF_HOME`, even when its output can no longer be written
(for example `start … | head -1`). `nohup` cannot keep it running after the
terminal closes, because Node resets inherited signal handling at startup; run
it in `tmux`, `screen`, or under `setsid` to keep a session open without a
terminal. If the `--port` you asked for is busy, the session takes a free port
in `20000`–`20999` and prints a warning naming it.

| Flag | Meaning |
| --- | --- |
| `--region <key>` | SAP region key; defaults to the current CF target |
| `--api-endpoint <url>` | Absolute HTTPS endpoint override, including private/nonstandard hosts |
| `--org <name>`, `--space <name>`, `--app <name>` | CF target and app |
| `--process <name>` | CF process, default `web` |
| `-i, --instance <index>` | Zero-based process instance, default `0` |
| `--node-pid <pid>` | Exact remote Node PID |
| `--port <number>` | Preferred local port; otherwise choose from `20000–20999` |
| `--remote-port <number>` | Port where cf-debugger looks for an existing remote inspector, default `9229` |
| `--timeout <seconds>` | Local-tunnel and inspector-readiness budget, default `180` |
| `--startup-timeout <seconds>` | Overall startup deadline, default `300`, maximum `1800` |
| `--allow-ssh-enable-restart` | Permit app-level SSH enablement and one app restart |
| `--no-ssh-enable-restart` | Explicitly forbid that mutation, overriding flag/environment |
| `--verbose` | Print status, retry, and redacted tunnel transport diagnostics |

> [!IMPORTANT]
> App restart is opt-in in 0.2.0. By default, a disabled-SSH app fails with
> `SSH_NOT_ENABLED` and no deployment mutation. Use
> `--allow-ssh-enable-restart`, or set `CF_DEBUGGER_ALLOW_RESTART=1`, only when
> restarting the named app is acceptable. `CF_DEBUGGER_ALLOW_RESTART=0` keeps
> the guard enabled for a production shell and also vetoes a programmatic
> `allowSshEnableRestart: true`. The environment value `1` can opt in the CLI,
> but never grants permission to a programmatic caller by itself. CF CLI v7+
> used to reach this path as `SSH_PERMISSION_DENIED`, so an existing opt-in
> (flag, environment value, or programmatic option) could never restart an app
> with those CLIs; it now can, when `cf ssh-enabled` names the app itself as the
> layer that disables SSH.

`--api-endpoint` accepts arbitrary hostnames but requires an absolute `https:`
URL with no userinfo, query, fragment, or non-root path. Invalid values are
rejected before `cf api` or `cf auth`. Version 0.2.2 intentionally rejects
plaintext `http://` landscapes because credentials would be sent to that
endpoint. An accepted endpoint is recorded, compared, and passed to `cf api` in
one canonical spelling, so letter case, a default `:443` port, `https:/` with
one slash, a percent-encoded host, a root dot after the host name, a trailing
slash, or any other spelling that a WHATWG URL parser reads as the same https
host does not make a second session for the same app. `stop` and `status`
check their `--api-endpoint` the same way; a session recorded by an older
version under an endpoint this rejects is still selected by `--session-id`, by
its key without `--api-endpoint`, or by `stop --all`.

Even with permission, a restart occurs only when all of these are true:

1. the one-shot SSH attempt fails with the generic "not authorized" error that
   CF CLI v6.40+ and v7+ print for an app whose own SSH flag is off, or with an
   older "SSH support is disabled" diagnostic;
2. `cf ssh-enabled <app>` names the app itself as the layer that disables SSH
   (CF CLI v7+ prints that reason line);
3. this invocation runs `cf enable-ssh <app>`;
4. a second probe proves SSH is now enabled.

The CLI prints the same "not authorized" error for an app whose SSH flag is
off as for a user without the Space Developer role, so after any such failure
cf-debugger first runs the read-only `cf ssh-enabled <app>` probe, and only
then checks the restart permission:

| Probe result | Outcome |
| --- | --- |
| SSH enabled | `SSH_PERMISSION_DENIED` (after the older "SSH support is disabled" diagnostic too): check the role and the space policy, or restart an app whose SSH was enabled after it started |
| State unknown (probe failed) | `SSH_PERMISSION_DENIED` (or `SSH_STATE_UNKNOWN` after the older diagnostic), with the probe error |
| Disabled by a space or platform policy | `SSH_POLICY_DISABLED`; the app is never changed |
| Disabled, but no layer named (for example CF CLI v6) | `SSH_STATE_UNKNOWN`; the app is never changed |
| Disabled for the app itself | `SSH_NOT_ENABLED` with the opt-in hint, or the guarded enable and restart |

Copy-paste commands in these messages start with
`cf login -a <api> -o <org> -s <space> &&` for the session's API endpoint,
because cf-debugger uses its own `CF_HOME` and your shell may be logged in to
another landscape (`cf api` alone would log the CLI out, so one `cf login`
selects the API, org, and space before the command runs). Only Space Developers and admins may change an app's SSH feature
(Space Supporters may restart apps but not enable SSH), so a user without SSH
access is stopped at `cf enable-ssh` before any restart. If the confirming
probe fails after `cf enable-ssh`, startup fails with `SSH_STATE_UNKNOWN`
without a restart, and the app's SSH flag may already be on. Before an allowed
restart, stderr names the app and org/space. With an explicit `--node-pid`,
automatic restart is always rejected because the container replacement
invalidates that PID.

Read-only CF commands have a 60-second per-attempt cap and retry transient
transport errors with bounded exponential delays while the single overall
startup budget still has time. Deployment-mutating commands have a separate
180-second cap and are never retried: a timed-out enable/restart reports
`CF_MUTATION_TIMEOUT` because the server-side mutation may still be completing.
`cf auth` has no outer retry loop, and rejected credentials fail after one
attempt; repeated manual failures may count toward a tenant's identity-provider
lockout policy. The one-shot SSH signal and readiness wait are also clamped to
the same overall deadline. No retry configuration multiplies startup work past
`--startup-timeout`. After a timeout, fail-closed tunnel and state cleanup still
runs; that safety teardown can briefly extend the observed command wall time
rather than abandoning an unverified child.

### `stop`

```bash
cf-debugger stop --session-id 550e8400-e29b-41d4-a716-446655440000
cf-debugger stop eu10/my-org/dev/my-app
cf-debugger stop my-app --api-endpoint https://api.cf.eu10.hana.ondemand.com
cf-debugger stop my-app --node-pid 4312
cf-debugger stop --all
cf-debugger stop --session-id 550e8400-e29b-41d4-a716-446655440000 --force
```

`stop --all` attempts every local session, reports stopped, forced, stale,
pending, and failed outcomes separately, and exits `70` if any tunnel cleanup
failed or a stopped session's CF home could not be deleted (`1` for other
failures). It cannot
be combined with a positional selector, `--session-id`, or target selector
options; ambiguous scope is rejected instead of widening to every session.

`stop --force` means “forget safely,” not “kill harder.” It never signals a PID
whose tunnel ownership is unproven. It forgets the state record first, then
best-effort removes only the exact derived v2 `CF_HOME`. A deletion failure
leaves the record forgotten, warns that the retained path may contain a live
refresh token, and exits `70`; `doctor` then reports it as an orphan eligible
for `doctor --cleanup`. The
warning also names the abandoned PID and port for manual investigation. If a
damaged record names a non-owned home path, that path is left untouched while
the record is still forgotten.

### `list` and `status`

```bash
cf-debugger list
cf-debugger status --session-id 550e8400-e29b-41d4-a716-446655440000
cf-debugger status eu10/my-org/dev/my-app --api-endpoint https://api.example
```

`list` prunes only records proven stale. PID liveness is paired with an optional
OS process-start token to detect PID reuse; older records without the additive
token retain the compatible PID-only check. A ready record is healthy only when
the complete listener-owner set contains its recorded tunnel PID. Ownership
that cannot be inspected remains explicit rather than being guessed. Like
`start`, `list` and `status` remove the owned, credential-bearing `CF_HOME` of
each record they prune, any owned `CF_HOME` that no record from any host claims
once it is ten minutes old (left by an interrupted prune), and state and lock
temp files older than a day. Each unclaimed home is checked again under the
state lock right before its removal. Every lock wait of this sweep lasts at most
a second; a lock that stays busy leaves the remaining homes for a later run, and
a home that cannot be deleted is skipped. While a backup of an invalid state
file (`*.corrupt-*`) remains, unclaimed homes are left to `doctor --cleanup`,
because restoring that backup would claim them again; the sweep checks for one
again under the lock before each removal.

`status` prints `null` only when no exact session matches. Ambiguity is a coded
`SESSION_AMBIGUOUS` failure; refine with session ID, API endpoint, or Node PID.
A key given beside `--session-id` selects nothing. `status` and `stop` still
reject a bad value in it (an empty `--app`, a padded or empty scope option, an
invalid `--instance`, `--node-pid` or `--process`) and a scope without `--app`,
but never read the current `cf target` to complete it.

### `doctor`

```bash
cf-debugger doctor
cf-debugger doctor --cleanup
```

The default is read-only JSON reporting. It includes:

- every local state record with its health verdict and reason;
- v2 session homes with no state record;
- listeners in `20000–20999` that no state record claims;
- leftover state temp, lock, recovery, stop-intent, and corrupt-backup files;
- legacy v1 state/homes, home count, parseable claimed sessions, conservative
  PID liveness, and their credential-retention risk.

`--cleanup` removes only canonical orphan v2 homes and sufficiently old,
package-owned temp/lock/recovery/stop-intent artifacts. It revalidates orphan
homes against lock-guarded state immediately before deletion. It never signals
an unclaimed listener, removes corrupt evidence, or removes legacy v1 artifacts.
Corrupt backups include a manual-removal command in the report while remaining
ineligible for automatic cleanup. A symlinked v2 homes root is reported and
never traversed.

## Region resolution

Curated region keys are available from `listKnownRegionKeys()`. Keys matching
`aa00` or `aa00-000` also work before the curated table is updated:
`cf-debugger` synthesizes `https://api.cf.<key>.hana.ondemand.com`, or the
`.platform.sapcloud.cn` domain for `cn*`, and warns with the synthesized URL.
This supports new regions but makes a syntactically valid typo such as `eu99`
reach DNS; verify the warning or use `--api-endpoint`. Malformed keys fail early
with `UNKNOWN_REGION`.

## How it works

1. Resolve and validate the endpoint, deadline, target, and credentials.
2. Prune only provably stale state and register a unique session/port.
3. Run `cf api`, environment-only `cf auth`, `cf target`, and a GUID-only app
   existence check (`cf app <app> --guid`).
4. Probe the selected instance through one-shot `cf ssh`.
5. If an inspector already owns the remote port and is Node, reuse that PID.
6. Otherwise:
   - choose the sole Node PID when exactly one exists;
   - with several Node PIDs, use the app `$PORT` listener only as a tiebreaker;
   - otherwise fail `NODE_PROCESS_AMBIGUOUS`.
7. Send `SIGUSR1` when needed and prove the selected PID owns the configured
   remote inspector port.
8. Spawn detached `cf ssh -N -L <local>:localhost:<remote>`.
9. Prove the spawned PID is among all owners of the local listener.
10. Request `GET /json/list` through the tunnel and require HTTP 200 plus a
    non-empty target array whose first entry has a well-formed
    `webSocketDebuggerUrl`.
11. Persist `ready` state and return a `DebuggerHandle`.

Node's Linux `cluster` default can leave the app `$PORT` socket owned by the
cluster primary rather than a request-handling worker. When several Node
processes exist, inspect the reported candidates and pass `--node-pid`
explicitly if a worker is the intended target.

The remote probe reads `/proc/<pid>/exe`, not argv. Its marker lines are filtered
by a strict `saptools-inspector-*` prefix, so CF SSH banners cannot impersonate
results. GNU `find -lname` is capability-probed and is normally fast; the
portable fallback walks descriptors with `readlink` and can take roughly
10–12 seconds in a descriptor-heavy non-GNU container.

`--remote-port` does not choose the port opened by `SIGUSR1`. Node opens the
port from the app's own `--inspect-port` option (default `9229`, also settable
through `NODE_OPTIONS`), so a non-default value is for an app started with a
matching `--inspect=<port>` or `--inspect-port=<port>`. When the requested
port never opens but the selected process now listens on `9229`,
`INSPECTOR_NOT_READY` says so. That inspector stays open until the instance
restarts, and a start without `--remote-port` reuses it.

### Status sequence

The public `onStatus` sequence is:

```text
starting → logging-in → targeting → signaling
         → [ssh-enabling → ssh-restarting → signaling]
         → tunneling → ready → stopping → stopped
```

Verbose retries repeat the current phase with a message and remaining budget.
After `starting` is emitted, startup failure emits terminal `error` and never
follows it with `stopped`. Option/credential/region validation can reject before
the status stream begins, in which case no callback is emitted.
Unexpected tunnel failure after readiness likewise emits terminal `error`. The
CLI then cleans up without claiming a normal stop sequence; a library caller
gets that cleanup from `dispose()` (see [Programmatic API](#programmatic-api)).

## State and security

```text
~/.saptools/cf-debugger-state-v2.json
~/.saptools/cf-debugger-state-v2.lock
~/.saptools/cf-debugger-homes-v2/<sessionId>/
```

State is written as a `0600` temp file plus atomic rename while a token-owned
`open(..., "wx")` lock is held. The parent and session-home directories are
`0700`. Keep `~/.saptools` on a local filesystem: exclusive-create locking is
not reliably atomic on every NFS/SMB implementation. A generous age fallback
recovers foreign-host lock files, but it cannot make a network filesystem's
locking semantics safe.

Each isolated `CF_HOME` contains CF CLI credentials, including a live refresh
token. A clean stop removes it. If `TUNNEL_TERMINATION_FAILED` retains state and
the home, recover the process first, then run `stop --force`. If a record has
already disappeared but its canonical home remains, use `doctor --cleanup`.
Do not leave recovered homes indefinitely.

A damaged entry no longer erases healthy sessions. Invalid entries are dropped
individually, and the original state file is moved to a private
`.corrupt-<timestamp>-<uuid>` backup before any repair. Completely invalid JSON,
version, or root shape is likewise preserved before a fresh empty v2 file is
written.

During mixed-version use, an older cf-debugger sharing this v2 file may strip
optional fields it does not understand, including process-identity and startup
budget data. Newer code treats an absent/legacy identity as “cannot tell” and
retains the record with PID-only compatibility rather than pruning it; `doctor`
surfaces that degraded verdict. Updating every installed consumer is the only
way to restore the stronger identity check persistently.

Legacy `~/.saptools/cf-debugger-homes/` directories may still contain live
refresh and access tokens. `doctor` reports but never deletes them. After
confirming no v1 tunnel is running, remove them explicitly:

```bash
rm -rf "$HOME/.saptools/cf-debugger-homes" \
       "$HOME/.saptools/cf-debugger-state.json" \
       "$HOME/.saptools/cf-debugger-state.lock"
```

The v2 CLI never adopts or mutates v1 sessions. Prefer CLI/API operations over
editing the v2 JSON by hand.

Credentials are passed to `cf auth` as `CF_USERNAME` and `CF_PASSWORD` in the
child environment, never argv. Every other `cf` child, including the
long-lived tunnel, starts without `SAP_EMAIL`, `SAP_PASSWORD`, `CF_USERNAME`,
and `CF_PASSWORD` in its environment. An API endpoint shown in an error, whether
from `--api-endpoint` or from the current `cf target`, keeps at most its scheme and
host. A value containing `@` keeps only its scheme, and one that does not parse as a
URL with a host is not shown at all, so embedded credentials or tokens never reach
the error. CF command and tunnel diagnostics are bounded (a failing `cf`
command's error, including a failed `cf target` read, keeps at most 4096
characters of its output), and the `SAP_EMAIL` and `SAP_PASSWORD` values (and
those of `CF_USERNAME` and `CF_PASSWORD`) are masked in them, in any letter
case, before they reach errors or verbose output. SSH output is withheld
entirely when such a value is longer than 4 KiB or contains a line break, so it
cannot be masked reliably. Any other text a `cf` command or the tunnel prints is
shown as it is, within those bounds.
`CF_COLOR=false` is forced so ANSI escapes cannot corrupt output parsing.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `SAP_EMAIL`, `SAP_PASSWORD` | CF authentication credentials |
| `CF_DEBUGGER_ALLOW_RESTART=0\|1` | CLI default; `0` is also a hard veto for the programmatic API |
| `CF_DEBUGGER_CF_BIN` | Replace the `cf` executable; useful for wrappers and deterministic test stubs |

A caller-provided child environment cannot override the per-session `CF_HOME`.

## Errors and exit status

Documented domain failures use `Error [CODE]: ...`. An unexpected operating
system or filesystem failure can still surface as a plain `Error` without a
domain code; it is never converted into success.

| Code | Meaning |
| --- | --- |
| `UNKNOWN_REGION`, `UNSAFE_INPUT`, `MISSING_CREDENTIALS` | Invalid endpoint/key, selector, numeric input, or credentials |
| `CF_LOGIN_FAILED`, `CF_AUTH_FAILED`, `CF_TARGET_FAILED`, `CF_CLI_FAILED`, `CF_CLI_TIMEOUT` | CF command failure; rejected auth is not retried |
| `CF_MUTATION_TIMEOUT` | A deployment mutation timed out, was not retried, and may still be completing remotely |
| `STARTUP_TIMEOUT`, `ABORTED` | Overall deadline expired, or caller/stop intent cancelled startup |
| `APP_NOT_FOUND` | The targeted app does not exist in the selected org/space |
| `SSH_NOT_ENABLED`, `SSH_PERMISSION_DENIED`, `SSH_STATE_UNKNOWN` | SSH is off for the app itself, or enablement failed; `cf ssh-enabled` reports SSH as enabled (or cannot verify it) yet access is denied; or the probe could not prove which layer disables SSH, or could not confirm SSH after `cf enable-ssh` ran (the app's SSH flag may then be on; no restart was attempted) |
| `SSH_POLICY_DISABLED` | A space or platform policy disables SSH; cf-debugger never changes policy or the app, even with restart permission |
| `NODE_PID_RESTART_UNSAFE` | Explicit PID cannot survive an app restart |
| `NODE_PROCESS_NOT_FOUND`, `NODE_PROCESS_AMBIGUOUS`, `NODE_PID_INVALID` | Remote Node selection failed closed |
| `USR1_SIGNAL_FAILED`, `INSPECTOR_NOT_READY`, `INSPECTOR_OWNER_MISMATCH`, `INSPECTOR_OUTPUT_TOO_LARGE` | Remote signal/ownership protocol failed |
| `TUNNEL_NOT_READY` | The spawned local forward did not bind in time (the message names the budget it waited for), or its process exited first |
| `PORT_UNAVAILABLE`, `TUNNEL_PROCESS_MISSING` | Local port allocation failed, or the spawned tunnel exposed no PID |
| `TUNNEL_OWNER_UNVERIFIED`, `TUNNEL_OWNER_MISMATCH` | Local listener ownership could not be proved |
| `INSPECTOR_UNREACHABLE` | Local forward bound, but `/json/list` did not prove an attachable remote inspector |
| `TUNNEL_EXITED`, `TUNNEL_TERMINATION_FAILED`, `TUNNEL_OWNERSHIP_UNVERIFIED` | Tunnel died, cleanup could not terminate it, or stop could not safely signal it |
| `SESSION_ALREADY_RUNNING`, `SESSION_AMBIGUOUS`, `SESSION_NOT_FOUND` | Session selection conflict |
| `SESSION_STATE_LOST`, `SESSION_STATE_CONFLICT`, `STATE_LOCK_TIMEOUT` | Atomic state/lifecycle invariant failed |
| `CF_HOME_CLEANUP_FAILED` | Session state was removed but lifecycle cleanup could not remove its exact credential-bearing CF home |
| `PACKAGE_METADATA_INVALID` | Runtime package metadata has no usable version |
| `STOP_FAILED` | One entry in a batch stop failed with a non-coded internal error |

| Exit | Meaning |
| --- | --- |
| `0` | Clean completion |
| `1` | Coded operational/startup error, including `STARTUP_TIMEOUT` |
| `70` | Tunnel or lifecycle cleanup failed; ownership state or a credential-bearing home may remain, even when a signal started the stop, or after a `stop` that removed the record but not the home. The startup error is printed first, then each cleanup step that did not finish |
| SSH child's nonzero code | An unexpected numeric SSH exit is preserved, for example `255` |
| `128 + signal` | Tunnel child died from a signal, for example `137` for `SIGKILL` |
| `129`, `130`, `143` | Stopped by `SIGHUP` (terminal closed), `SIGINT`, or `SIGTERM` after an orderly stop. `start` also exits `130` (`Aborted: Operation aborted by caller`) when a `cf-debugger stop` from another terminal cancels it during startup; after `ready`, such a stop makes `start` exit `0`, or `70` when its cleanup is incomplete |

## Programmatic API

```ts
import {
  startDebugger,
  stopDebugger,
  stopAllDebuggers,
  listSessions,
  runDoctor,
} from "@saptools/cf-debugger";

const handle = await startDebugger({
  region: "eu10",
  org: "my-org",
  space: "dev",
  app: "my-app",
  startupTimeoutMs: 300_000,
  allowSshEnableRestart: false,
});

// Attach to handle.session.localPort.
await handle.dispose();

const summary = await stopAllDebuggers();
// Outcomes and counts distinguish stopped/forced/stale/pending/failed.
```

What the CLI does for you, a library caller does itself:

- **Signals.** The library installs no signal handlers. Call `handle.dispose()`
  on `SIGINT`, `SIGTERM`, and `SIGHUP`, and before your process exits.
  Otherwise the tunnel keeps forwarding the inspector port, and its record and
  credential-bearing `CF_HOME` remain until `cf-debugger stop` removes them.
- **Unexpected tunnel exit.** `waitForExit()` resolves with a nonzero code (the
  tunnel's own, `128` plus a signal number, or `1` for a clean exit) and
  `onStatus` emits `error`; the record and home are removed when you call
  `dispose()`, or by a later prune.
- **Cancellation.** `signal` aborts startup only; after `ready`, use `dispose()`.
- **Stop results.** A `stopDebugger()` result describes the removed record.
  `homeRetained: true` means the record was removed but its credential-bearing
  `CF_HOME` could not be (the CLI exits `70`).
- **Reads have side effects.** `listSessions()` and `getSession()` take the
  state lock (each wait for it ends after 10 seconds with `STATE_LOCK_TIMEOUT`),
  prune records proven stale, delete owned homes as `list` does, and back up a
  corrupt state file.
- **Incomplete cleanup.** A `startDebugger()` failure whose cleanup did not
  finish is an `AggregateError`: `errors[0]` is the original failure and the
  later entries are the cleanup steps that did not finish. `dispose()` rejects
  with the cleanup error itself, such as `CF_HOME_CLEANUP_FAILED`.
- **Output.** The library writes `[cf-debugger] warning: …` lines to
  `process.stderr`, for example for a busy preferred port, a synthesized region
  endpoint, the SSH restart notice, an `onStatus` callback that throws, and
  state repair; with `verbose`, also `[cf-debugger tunnel …]` lines with the
  tunnel's output.

Persisted schema additions in 0.2.0 are optional. Absence means compatible
fallback behavior because an older mixed-version writer may strip fields it
does not know. State remains version `"2"`.

## FAQ

### Does this modify the remote app?

Not by default. Inspector activation sends `SIGUSR1` to the verified Node
process, but app-level SSH enablement and `cf restart` require explicit
`--allow-ssh-enable-restart` permission. Even with permission, restart occurs
only after this run changes app SSH from proven disabled to proven enabled; an
already-enabled, unknown, permission-denied, or space/platform-policy result,
or a probe that does not name the app as the disabling layer, never restarts
the app. If `cf enable-ssh` ran but its effect could not be confirmed, startup
stops before the restart and says that the app's SSH flag may now be on.

The inspector that `SIGUSR1` opens listens on the container's loopback
interface and stays open after `stop`, which closes only the local tunnel. It
closes when that app instance restarts, and a later `start` reuses it without
another signal. Readiness checks only read `/json/list`; cf-debugger never
attaches a debugger session itself.

### How can I confirm what happened inside the app container?

Node writes its inspector events to the app's stderr, so they appear in the
app log stream:

| Log line | Meaning |
| --- | --- |
| `Debugger listening on ws://127.0.0.1:9229/<id>` | `SIGUSR1` opened the inspector |
| `Debugger attached.` | A debugger client connected through the tunnel |
| `Debugger ending on ws://127.0.0.1:9229/<id>` | The last client disconnected; the inspector keeps listening |

A busy app can push these lines out of `cf logs <app> --recent` within
seconds, so search a historical log backend (for example SAP Cloud Logging)
when you need them later.

### Is session state always removed when the CLI exits?

Only after cleanup is verified. `TUNNEL_TERMINATION_FAILED` deliberately retains
state and the isolated credential-bearing `CF_HOME`; recover it with `doctor`
and `stop --force` instead of assuming the next `start` can proceed.

## Development

```bash
pnpm --filter @saptools/cf-debugger lint
pnpm --filter @saptools/cf-debugger typecheck
pnpm --filter @saptools/cf-debugger test:unit
pnpm --filter @saptools/cf-debugger build
```

The fake-backed tests set `CF_DEBUGGER_CF_BIN`. Live E2E tests require a safe
non-production CF target and credentials; do not run them against production.
