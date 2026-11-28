# Changelog

## 0.3.4 — 2026-11-28

This patch closes the gaps found by independent verification of the published 0.3.3 package. Two
fixes change observable behavior; their bullets are marked **Behavior change**.

- **A failed `cf target` read no longer repeats credentials.** Its error text, which `start`,
  `stop` and `status` print when they read the current target, carried whatever `cf target`
  printed on stderr, unmasked and unbounded. The values of `SAP_EMAIL`, `SAP_PASSWORD`,
  `CF_USERNAME` and `CF_PASSWORD` are now masked in it, and it is capped at 4096 characters. A
  library caller's `env` passed to `readCurrentCfTarget` is kept out of the `cf target` child and
  masked the same way.
- **A failing `cf` command's output is bounded.** Its error carried the command's whole stderr, up
  to the 16 MiB output buffer, in the message and again in the transport details the CLI prints.
  Each now holds at most 4096 characters, masked before the cut.
- **Credential masking ignores letter case.** CF and tunnel diagnostics mask those four values in
  any letter case, in one pass, so a user name that `cf` prints in another case than the one
  configured is masked too.
- **`list` and `status` no longer wait ten seconds per leftover home while the state lock is
  busy.** Every lock wait of the unclaimed-home sweep, its snapshot read included, now lasts at
  most a second; `start`'s sweep gets the same cap within its startup deadline. A lock that stays
  busy ends the sweep and leaves the rest for a later run; a home that cannot be deleted is
  skipped, so it never strands the homes after it. Before, the sweep waited ten seconds at its
  snapshot read, or ten seconds per remaining old home once the lock turned busy after it.
- **The sweep never removes a home while a backup of an invalid state remains.** It now checks
  for that backup again under the lock before each removal. Before, a sweep whose own snapshot
  read repaired the state could remove the home of the record that repair dropped.
- **Behavior change: a key beside `--session-id` is checked without Cloud Foundry, and every key
  option is checked.**
  - `stop --session-id` and `status --session-id` no longer read the current `cf target` to
    complete a key that selects nothing. Before, `status --session-id <id> --app <app>` and the
    same `stop` failed with `CF_TARGET_FAILED` when no target was set, or with the borrow refusal
    when the target was on another landscape.
  - An invalid `--instance`, `--node-pid` or `--process` (not an integer, out of range, empty, or
    starting with a hyphen) given without `--app` now fails with `UNSAFE_INPUT` instead of being
    ignored. That applies beside `--session-id`, where `stop --session-id <id> --instance abc`
    used to stop the session anyway, and to a plain `stop`, which reported `SESSION_NOT_FOUND`.
    The 0.3.3 entry below already claimed this for `status --session-id`; it held only together
    with `--app`.
- **Behavior change: an empty query or fragment in `--api-endpoint` is rejected**
  (`https://host/?`, `https://host#`), as a non-empty one already was, by `start`, `stop`,
  `status` and the library's `startDebugger`. 0.3.3 accepted such a value and used the bare host.
  The rejected value is echoed with its bare `?` or `#`, so the message shows what is wrong.
- The README states which values CF and tunnel diagnostics mask and when SSH output is withheld
  instead. It lists the endpoint spellings that compare equal, and gives the exit status of
  `start` after another terminal's `stop` when cleanup is incomplete. The `stop` and `status` help
  describes `--api-endpoint` as checked and compared in canonical form.

## 0.3.3 — 2026-11-28

This patch closes gaps found by independent testing of the published 0.3.2 package. Two fixes
change observable behavior; their bullets are marked **Behavior change**.

- **API endpoints in errors never echo secrets.** 0.3.2 still leaked text in three places:
  - an unparseable `--api-endpoint` with an `@` in its query or fragment;
  - the refusal to borrow the current target's org and space, which printed both endpoints
    verbatim;
  - the error for a current `cf target` whose endpoint is no known SAP region.

  Errors now show at most the scheme and host of a URL that parses with a host. Any `@` hides the
  host too, because a password can contain `?`, `#`, `/`, or digits that parse as a port. A value
  that is not such a URL, such as a pasted token, is not shown at all.
- **Behavior change: `stop` exits `70` when a session's credential-bearing CF home could not be
  deleted.** The record was removed and a warning printed, but the exit status was `0`, unlike
  every other incomplete cleanup. `stop --all` and `stop --force` exit `70` for it too, and
  programmatic callers see `homeRetained: true` on the stop result.
- **Two spellings of one API endpoint are one landscape.** `start` used to open a second session
  for an app that already had one when the endpoint was spelled differently (letter case, a
  default `:443` port, `https:/` with one slash, a percent-encoded host, a root dot after the host
  name, or a trailing slash). `stop` then failed with `SESSION_AMBIGUOUS`, and a library caller
  such as cf-inspector could open a second tunnel where it now reuses the session. `:443`, `https:/`,
  a percent-encoded host, and a root dot also made `start`, `stop` and `status` refuse to borrow
  the current target's org and space, or miss its region.

  Endpoints are now compared, recorded, and passed to `cf api` in one canonical spelling, so `cf`
  receives exactly the URL that was validated. Records written by earlier versions still match;
  two that 0.3.2 opened for one app under two spellings now match together, so stop them by
  `--session-id`.
- **Behavior change: `stop` and `status` check `--api-endpoint` as `start` does.** A value
  `start` rejects (userinfo, a query, a path, a scheme other than https) now fails with
  `UNSAFE_INPUT` before any `cf` command runs, instead of matching no session or reaching the
  borrow refusal. A session that an older version recorded under such an endpoint is still
  selected by `--session-id`, by its key without `--api-endpoint`, or by `stop --all`.
- **A pruned record's CF home is no longer left behind by an interrupted prune.** `list`,
  `status` and `start` remove an owned CF home that no record (from any host) claims once it is
  ten minutes old, checking the claim again under the state lock right before each removal. A
  prune killed between rewriting the state and deleting the home used to leave a home that only
  `doctor --cleanup` removed. While a backup of an invalid state file remains, unclaimed homes are
  left to `doctor --cleanup`, because restoring that backup would claim them again. The sweep is
  best effort: if it cannot read the state or the homes, the command still succeeds.
- **A lock held by an exited but unreaped process no longer blocks every command.** An owner that
  exited while its parent was suspended counted as alive, so every command failed with
  `STATE_LOCK_TIMEOUT` while it remained. On Linux such an owner now counts as exited; a process
  whose main thread exited while other threads still run does not. The timeout message names the
  PID and host that hold the lock.
- `doctor` reports an unreadable CF homes directory as a warning instead of failing.
- `status --session-id` checks a key given beside it (an empty or padded `--region`, `--org` or
  `--space`, an empty `--app`, a non-integer `--instance`) exactly as `stop` does.
- Failures name their error code: `start` when stopping its session fails
  (`Error [CODE] during stop: …`), and `stop --all` on each failed entry
  (`Failed <id> (<app>) [CODE]: …`).
- `--help` names the `--startup-timeout` maximum (1800) and the busy `--port` fallback, and says
  that `list` prunes stale records and their CF homes.
- The README now says what a library caller must do itself: handle `SIGINT`, `SIGTERM` and
  `SIGHUP` by calling `dispose()`, and call it after an unexpected tunnel exit. It also covers what
  `listSessions()`/`getSession()` change, which lines the library writes to stderr, and that a
  `cf-debugger stop` cancelling a starting session makes `start` exit `130`.
- The agent skills explain how to keep a session open without a terminal, how to remove a tunnel
  that a signal-killed cf-inspector run left behind, and which message each SSH failure prints.
- Live E2E tests run only on chosen targets: pinned `CF_DEBUGGER_E2E_REGION`/`ORG`/`SPACE`/`APPS`,
  or the first running apps in the regions `CF_DEBUGGER_E2E_REGIONS` names. Without either they
  skip, and CI runs them again once one is set. Before, any run with `SAP_EMAIL` and
  `SAP_PASSWORD` set scanned every known region and signalled the Node processes of the first
  running apps it found, in whichever landscape that was.

## 0.3.2 — 2026-11-28

This patch closes gaps found by live and black-box testing of the published 0.3.1 package. Three
fixes change observable behavior; their bullets are marked **Behavior change**.

- **Behavior change: closing the terminal stops the session.** `SIGHUP` now stops a starting or
  ready session in order, like `SIGINT` and `SIGTERM`, and exits `129`. Before, the controller died
  on it without cleanup. The detached tunnel kept forwarding the inspector port with nobody to stop
  it, the session record still reported it as healthy, and its credential-bearing `CF_HOME` stayed
  on disk. `nohup` never prevented this, because Node resets inherited signal handling at startup.
  Output that can no longer be written, to a closed terminal or to a reader that went away as in
  `start … | head -1`, no longer crashes the controller before cleanup. A stop signal that arrives
  while the session is becoming ready still stops it, and when several stop signals arrive, the
  first decides the exit status.
- **A killed process can no longer lock the state.** A lock file was created first and its owner
  written second, so a process killed in between (`kill -9`, a CI timeout) left an empty lock. An
  empty recovery lock was never reclaimed, so every command failed with `STATE_LOCK_TIMEOUT` until
  the file was deleted by hand (or `doctor --cleanup` treated it as stale a day later). Locks are
  now published with their owner already written, falling back to an exclusive create on
  filesystems without hard links. Owner-less locks left by older releases are reclaimed once stale,
  and stray lock temp files are cleaned like state temp files.
- **Behavior change: explicit empty `--region`, `--org` or `--space` values are rejected.** An
  empty or whitespace-only value, such as `--org "$ORG"` with `ORG` unset, was treated as omitted
  and filled from the shell's current `cf target` one field at a time. That could debug, and with
  restart permission restart, an app in a mixed target. Such values now fail with `UNSAFE_INPUT`
  before any cf command runs, as do values with surrounding whitespace, which were trimmed
  silently. Omitted flags still fall back to the current target, but only for a session on that
  target's own API endpoint: a `--region` or `--api-endpoint` that points at another landscape
  now needs `--org` and `--space` too, instead of borrowing names that belong elsewhere.
- **Stops no longer get lost or fail in races.**
  - A `stop` that arrived just as a session became ready reported "Stop requested" but never took
    effect; it now stops the session.
  - When two stops race for one session, the second no longer exits `70` with
    `TUNNEL_TERMINATION_FAILED` after the first already removed everything.
  - A tunnel that exited while its controller was suspended (`Ctrl+Z`) is an unreaped zombie. It
    counted as alive, so `stop` failed and `stop --force` could only abandon the record; on Linux
    it now counts as exited.
- **`list` and `status` remove the CF homes of records they prune.** Pruning a stale record left
  its credential-bearing home on disk until a later `start` or `doctor --cleanup`.
- **SAP and CF credentials stay out of every cf child except `cf auth`.** The tunnel, the remote
  signal and every other cf command inherited `SAP_EMAIL`, `SAP_PASSWORD`, `CF_USERNAME` and
  `CF_PASSWORD` from the caller, and the long-lived tunnel kept them in its environment for the
  whole session. `cf auth` still receives the credentials explicitly through its environment.
- **Behavior change: a legacy "SSH support is disabled" error with SSH reported enabled is
  `SSH_PERMISSION_DENIED`.** It was `SSH_NOT_ENABLED` with "restarting it is not a remedy", which
  contradicted the documented meaning of both codes and ignored that SSH enabled after an app
  started needs a restart. It now gets the same guidance as the CF CLI v7+ case.
- **Every copy-paste command selects its target.** The `cf space-ssh-allowed` hint and the manual
  enable-and-restart command in `SSH_STATE_UNKNOWN` now also start with
  `cf login -a <api> -o <org> -s <space> &&`.
- **Older Cloud Controller wording is recognized.** `cf ssh-enabled` reasons phrased
  `Disabled globally`, `Disabled for space <name>` and `Disabled for app`, which Cloud Controller
  returned before October 2019, are classified like the current `ssh is disabled …` wording instead
  of failing as `SSH_STATE_UNKNOWN`.
- **Incomplete cleanup is reported in full.** A startup failure whose cleanup could not finish
  printed only "Debugger startup failed and resource cleanup was incomplete". It now prints the
  startup error and then each cleanup step that failed, such as a `CF_HOME_CLEANUP_FAILED` home
  path, and a failed stop lists its incomplete steps the same way. The failure now always exits
  `70`, which says a credential-bearing home may remain, including after the startup deadline
  (it was `1`) and when a signal started the stop (it was the signal's code).
- **Clearer tunnel and input errors.**
  - A tunnel that exits before binding says so, with its exit code, instead of reporting a bind
    timeout, and bind budgets under ten seconds are shown in milliseconds.
  - Numeric option errors name the flag and use seconds where the flag does, for example
    `--startup-timeout must be a whole number of seconds from 1 to 1800`.
  - A rejected `--api-endpoint` is echoed with only its scheme and host, so embedded credentials
    or tokens in its path, query, or fragment never reach the error.
  - A busy `--port` falls back to a free port with a warning instead of silently.
  - The `stop` and `status` selector flags have help text.
- **Exported types.** `SessionHealthStatus` and `SessionHealthVerdict`, used by
  `DoctorSessionFinding.health`, are exported.
- **Docs.**
  - The README covers terminal hangup, empty-value rejection, credential handling and exit
    status `129`.
  - The cf-debugger and cf-inspector agent skills tell agents to ask before enabling SSH or
    restarting an app, and describe how `start` stays in the foreground.

## 0.3.1 — 2026-11-28

This correctness patch classifies SSH failures correctly on current CF CLIs, makes every
copy-paste remediation command select its target, and shortens startup. Two fixes change observable
behavior, and their bullets below are marked **Behavior change**. Both concern the opt-in restart
path: it can now run on CF CLI v7+, and it requires `cf ssh-enabled` to name the app itself.

- **Disabled app SSH is no longer reported as a permission problem.** CF CLI v6.40+ and v7+ print
  the same "not authorized" error for an app whose own SSH flag is off as for a user without the
  Space Developer role. After any SSH access failure, a read-only `cf ssh-enabled` probe now runs
  before the restart permission is checked and tells them apart: a disabled app fails with
  `SSH_NOT_ENABLED` and the enable/restart guidance, and `SSH_PERMISSION_DENIED` now means
  `cf ssh-enabled` reports SSH as enabled (check the role and the space policy, or restart an app
  whose SSH was enabled after it started) or could not verify the SSH state, in which case the
  probe error is included.
- **Behavior change: an existing restart opt-in can now act on CF CLI v7+.** `--allow-ssh-enable-restart`,
  `CF_DEBUGGER_ALLOW_RESTART=1`, and a programmatic `allowSshEnableRestart: true` were unreachable
  with these CLIs because the failure was misclassified. They now enable SSH and restart the app once
  when `cf ssh-enabled` names the app itself as the disabling layer.
- **New `SSH_POLICY_DISABLED` code.** When `cf ssh-enabled` names a space or platform policy,
  startup fails with `SSH_POLICY_DISABLED` (with the `cf allow-space-ssh` hint for a space) and never
  runs `cf enable-ssh`, even with restart permission. Callers that special-case `SSH_NOT_ENABLED`
  keep meaning "the app's own SSH is off".
- **Behavior change: enablement requires a named app-level layer.** `cf enable-ssh` and the restart
  now run only when `cf ssh-enabled` names the app itself as the disabling layer, which CF CLI v7+
  does. A probe that names no layer, such as CF CLI v6 output, now fails as `SSH_STATE_UNKNOWN` with
  the manual commands instead of enabling SSH, because it cannot rule out a space or platform policy.
- **Copy-paste remediation commands select their target.** They start with
  `cf login -a <api> -o <org> -s <space> &&` for the session's API endpoint and shell-quote names
  that need it, because cf-debugger works in its own `CF_HOME` and the user's shell may be logged
  in to a different landscape. Refusals no longer suggest `--allow-ssh-enable-restart` when
  `CF_DEBUGGER_ALLOW_RESTART=0` or `--node-pid` would block it anyway.
- **Faster startup.** The app existence check runs `cf app <app> --guid`, one lookup instead of the
  full health summary; in one measurement against a remote landscape this saved about 2.4 seconds
  per start.
- **Clear `--remote-port` mismatches.** When the requested inspector port never opens but the
  selected Node process listens on the default port 9229, `INSPECTOR_NOT_READY` says so, notes that
  this inspector stays open until the instance restarts, and suggests `--inspect-port`.
- Startup timeouts during remote signalling and tunnel startup now name the configured duration,
  like CF command timeouts.
- `TUNNEL_NOT_READY` names the local-bind budget it actually waited for. A short `--timeout` leaves
  a sub-second share for the bind (250 ms with `--timeout 1`), which was previously rounded to `0s`.
- Live E2E discovery passes `cf auth` credentials through the environment instead of argv. Pinned
  `CF_DEBUGGER_E2E_REGION`/`ORG`/`SPACE`/`APPS` targets no longer fall back to scanning other
  regions, orgs, and spaces; setting only some of them, or failing to log in with them, fails
  instead of scanning or skipping.
- Docs describe the inspector's lifetime after `stop` and the Node log lines that confirm
  activation, attach, and detach.

## 0.3.0

- **Self-updating.** Every command now checks npm for a newer `@saptools/cf-debugger` (at most once an hour)
  and, when one exists, installs that exact version and re-runs the command on it, announcing both steps
  on stderr. `SAPTOOLS_AUTO_UPDATE=on|notify|off` controls it (see the README's Updates section); it is
  off by itself in CI, in tests, from a source checkout and inside the re-run. New `cf-debugger self-update
  [--check]` forces the check and install now. `--version` now reads `package.json` at runtime. Both come
  from the private, build-time-bundled `@saptools/core` package; the published tarball gains no runtime
  dependency.


## 0.2.2 — 2026-07-29

This security and correctness patch hardens endpoint validation, deployment
mutation retries, and forced-stop recovery while keeping state on additive
schema v2. **Security behavior change:** `--api-endpoint` and the corresponding
programmatic start option now reject plaintext or malformed endpoints that
older releases accepted, because authentication credentials would otherwise be
sent to that endpoint.

### P0 — mutation, recovery, and credential safety

1. **P0-1:** `cf enable-ssh` and `cf restart` are explicitly classified as
   non-retryable mutations. A timeout issues no second mutation and reports
   `CF_MUTATION_TIMEOUT`, warning that the platform operation may still be in
   flight; read-only transient failures retain bounded retries.
2. **P0-2:** `stop --force` now removes the state record before best-effort
   deletion of its exact owned `CF_HOME`. An undeletable home produces a
   token-risk warning and becomes visible to `doctor` instead of trapping the
   session in state forever.
3. **P0-3 (breaking):** API endpoint overrides must be absolute HTTPS URLs with
   no userinfo, query, fragment, or non-root path. Invalid CLI and library
   values fail as `UNSAFE_INPUT` before any `cf` invocation or authentication.

### P1 — ownership and cross-version resilience

4. **P1-4:** timed-out one-shot SSH commands can terminate a still-open child
   spawned by this process even when the OS cannot provide a birth token;
   forced escalation remains identity-gated.
5. **P1-5:** macOS process identities now force `TZ=UTC` and `LC_ALL=C` and use
   versioned tokens. Legacy, malformed, or future token formats degrade to an
   unverified/retain verdict instead of pruning a live session.
6. **P1-6:** expensive listener ownership probes run outside the global state
   lock on the normal path. A changed or stale candidate is revalidated under
   the persistence lock before any prune, closing the TOCTOU gap.
7. **P1-7:** `doctor --cleanup` refuses to traverse a symlinked or non-directory
   v2 homes root and reports non-directory entries; a symlinked parent
   `~/.saptools` remains supported.
8. **P1-8:** startup cancellation keeps the lock-free sidecar fast path and
   again treats state `stopRequestedAt` or a missing record as compatibility
   stop signals, at the existing 500 ms cadence.
9. **P1-9:** `doctor` now identifies PID-only fallback when a mixed-version
   writer stripped the optional process-identity token.

### P2 — platform and outcome correctness

10. **P2-1:** loopback inspector HTTP checks opt out of the process-wide HTTP
    agent, so environment proxy support cannot route `/json/list` away from
    `127.0.0.1`.
11. **P2-2:** inspector attempt timeouts grow from 2.5 to 5 to 10 seconds while
    preserving retry and overall-budget headroom, allowing slow healthy
    inspectors to prove readiness.
12. **P2-3:** tunnel readiness budgets local bind, both ownership checks, and
    the inspector phase inside one deadline. A slow ownership command can no
    longer consume the inspector's reserved HTTP window.
13. **P2-4:** socket error listeners are installed before timeout/connect and
    all derived TCP timeouts are clamped positive, preventing a negative-timeout
    process crash.
14. **P2-5:** lifecycle cleanup no longer treats missing `lsof` as proof that a
    confirmed-dead owned child survived; it reports the lost diagnostic without
    silently assuming termination.
15. **P2-6:** ready-session stop intents are cleared after use and the tunnel
    close handler cross-checks state, preventing stale sidecars from turning a
    later crash into exit 0.
16. **P2-7:** `stop --all` distinguishes forced outcomes and returns cleanup
    exit code `70` when any captured outcome contains
    `TUNNEL_TERMINATION_FAILED`.
17. **P2-8:** `CF_DEBUGGER_ALLOW_RESTART=0` is now a hard veto for library calls
    as well as the CLI; environment value `1` never grants a programmatic caller
    permission by itself.
18. **P2-9:** duplicate session IDs keep the first valid record and drop only
    later copies, preserving ownership evidence for a possibly live tunnel.
19. **P2-10:** stale main-lock and abandoned recovery-lock reclamation now
    compare-delete against the originally observed owner token (or a legacy
    file fingerprint), so a replacement lock is not blindly unlinked.
20. **P2-11:** corrupt-state backups remain ineligible for automatic deletion
    but now include an evidence warning and shell-quoted manual removal command.
21. **P2-12:** stop-intent inspection failures no longer turn an otherwise
    confirmed lifecycle shutdown into a false tunnel failure.
22. **P2-13:** `doctor --cleanup` reports eligible cleanup as `skipped`, rather
    than `not-requested`, when corrupt/incomplete state makes deletion unsafe.
23. **P2-14:** an unknown child signal maps to a stable nonzero fallback instead
    of producing `NaN` and a secondary range error.
24. **P2-15:** CLI and README wording now clarify that `--remote-port` selects
    where to find an inspector already opened with matching `--inspect=<port>`;
    `SIGUSR1` cannot choose a custom port.

### P3 — maintainability and diagnostics

25. **P3-1:** oversized lifecycle, startup, command-execution, process-stop, and
    CLI handlers were split into focused helpers without changing their
    fail-closed outcomes.
26. **P3-2:** one-shot SSH execution, shared bounded-output/redaction helpers,
    and persistent-tunnel diagnostics now live in separate modules, leaving
    every source file below the package limit.
27. **P3-3:** startup-age and recorded-process verdicts have one shared
    implementation for health pruning and explicit stop.
28. **P3-4:** obsolete single-PID ownership and identity helpers plus the unused
    inspector timeout constant were removed.
29. **P3-5:** readiness races dispose their losing child-close listeners instead
    of leaking two listeners per start.
30. **P3-6:** legacy-v1 doctor output now reports home counts and defensively
    parsed claimed sessions with conservative PID liveness, without adopting or
    mutating v1 state.
31. **P3-7:** missing-app failures consistently name `--app or selector`.
32. **P3-8:** `--version` reads the installed package metadata at runtime, so it
    cannot drift when packaging updates the version after compilation.
33. **P3-9:** documentation now calls out the descriptor-dependent cost of the
    non-GNU remote `/proc` fallback.
34. **P3-10:** ambiguous multi-Node selection now reports the discovered PID
    candidates so cluster users can choose a request-handling worker with
    `--node-pid`.
35. **P3-11:** automatic local-port scans start at a deterministic hash of the
    exact registration identity and wrap the full range, reducing concurrent
    first-candidate collisions while preserving preferred-port priority.

## 0.2.1 — 2026-07-27

- Re-verify the spawned one-shot SSH process identity immediately before both
  graceful termination and forced escalation. If Unix process ownership can no
  longer be proved, cf-debugger now refuses to signal the PID, releases its
  local stream handles, and preserves the existing timeout/abort result.

## 0.2.0 — 2026-07-27

This minor release intentionally changes observable safety behavior. Startup can
now reject a tunnel that 0.1.x reported as ready, app restart is opt-in, tunnel
signal death and failed cleanup use nonzero exit statuses, and new recovery
commands/flags are available. State remains additive schema v2.

1. Readiness now proves both local listener ownership and an attachable Node
   inspector response from `/json/list`. A bound forward with no working remote
   inspector fails as `INSPECTOR_UNREACHABLE`.
2. Automatic `cf enable-ssh` plus `cf restart` is now opt-in through
   `--allow-ssh-enable-restart` or `CF_DEBUGGER_ALLOW_RESTART=1`. Permission,
   already-enabled, space-policy, and unknown-probe failures never restart the
   app; an allowed restart is warned with its exact target.
3. Session recovery now detects PID reuse, bounds abandoned startup records, and
   provides `stop --force` to forget unverifiable state without signalling an
   unverified process. The public `stopAllDebuggers()` return value changes from
   a count to a `StopAllResult` containing every per-session outcome and summary
   count; CLI `stop --all` rejects any simultaneous selector instead of silently
   widening the requested scope.
4. Tunnel signal death maps to `128 + signal`; incomplete cleanup exits `70`.
   Cleanup ignores unrelated listeners that later occupy the old local port.
5. Region resolution includes all sibling-package regions and synthesizes valid
   new SAP keys with a warning. Malformed keys use `UNKNOWN_REGION`, and
   `--api-endpoint` is available for exact/nonstandard landscapes.
6. Startup has one configurable overall deadline (`--startup-timeout`, default
   five minutes). CF retries share that budget, rejected credentials are tried
   once, and verbose retry messages show the remaining time.
7. Bounded, redacted tunnel stdout/stderr tails now reach readiness and
   unexpected-exit diagnostics; verbose mode streams labelled redacted lines.
8. One corrupt session no longer erases healthy records. Invalid originals are
   preserved as private corrupt backups, and the new read-only `doctor` command
   reports orphan homes/ports/temp files and legacy credential artifacts;
   `doctor --cleanup` performs only guarded v2 cleanup.
9. Batch stop, Windows port parsing, multi-PID ownership, exact selectors,
   guarded home deletion, stream-specific truncation, macOS `lsof` diagnostics,
   configurable remote inspector ports, `--version`, color-free CF parsing, and
   immutable per-session `CF_HOME` behavior are corrected.
10. Remote listener ownership avoids one fork per file descriptor, startup stop
    polling is reduced to a proportionate cadence, port scans no longer hold the
    global lock, and no-op state writes/redundant reads are removed.
11. Dead CF table helpers are removed, bundles share split chunks, startup
    responsibilities are separated, foreign-host locks age out conservatively,
    failed status streams remain terminal at `error`, and selector/input errors
    consistently use coded failures.
