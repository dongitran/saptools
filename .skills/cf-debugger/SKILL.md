---
name: cf-debugger
description: Use when opening a Node.js inspector tunnel, debugging a SAP BTP CF app, or forwarding port 9229 from an app using the cf-debugger CLI.
---

# CF Debugger

## Purpose

Use `cf-debugger` to open an SSH tunnel to a Node.js inspector for a Cloud Foundry app. This is useful for attaching a debugger (like VSCode or Chrome DevTools) to a running SAP BTP Cloud Foundry app. It handles `cf auth`, selects and signals a verified Node PID, opens the port forward, proves the local listener belongs to the spawned tunnel, and verifies an attachable `/json/list` response through it.

App-level SSH enablement and restart are opt-in. Never add
`--allow-ssh-enable-restart` unless the user has confirmed that restarting the
named app in the named org/space is acceptable.

If `cf-debugger` is missing, install it: `npm install -g @saptools/cf-debugger`.

## First Steps

1. Identify the app the user wants to debug. The app must be running Node.js.
2. An app selector (either `<app>` or `<region>/<org>/<space>/<app>`) can be used as a positional argument. If the bare app name is used, the CLI will try to infer the region, org, and space from the current `cf target`. If that fails, ask the user for the full target or pass them explicitly.
3. `cf-debugger start` stays in the foreground and keeps the tunnel open until it is stopped with `Ctrl+C`, `cf-debugger stop`, or by closing its terminal; each removes the tunnel and its credential-bearing `CF_HOME`. A plain `&` or `nohup` job also stops when its terminal closes, because that sends `SIGHUP`. To keep a session open, run it in its own terminal, in `tmux` or `screen`, or detached with `setsid cf-debugger start app-demo > cf-debugger.log 2>&1 < /dev/null &` (an agent can also use its tool's own background mode), then confirm it is still `ready` and read the port with `cf-debugger list` or `cf-debugger status app-demo`. Stop it when the debugging is done.
4. Pass `--region`, `--org`, and `--space` with real values or leave them out. An empty value (for example from an unset shell variable) fails with `UNSAFE_INPUT` instead of falling back to the current `cf target`. The current target's org and space are borrowed only for a session on its own API endpoint; with a `--region` or `--api-endpoint` for another landscape, pass `--org` and `--space` too.
5. Ensure the credentials (`SAP_EMAIL` and `SAP_PASSWORD`) are available in the environment to perform `cf auth` if needed.

## Command Choice

Start a debug session:
```bash
cf-debugger start app-demo
# Or using the full selector if no current target is set:
cf-debugger start eu10/my-org/dev/app-demo
```
This will output the local port (e.g., `20142`) that the debugger is forwarded to. The user can then attach their IDE to `127.0.0.1:20142` (a client that resolves `localhost` to `::1` may not reach the forward).

List active sessions:
```bash
cf-debugger list
```

Check the status of a specific session:
```bash
cf-debugger status app-demo
```

Stop a specific session:
```bash
cf-debugger stop app-demo
```

Stop all active sessions:
```bash
cf-debugger stop --all
```

Inspect state, orphan homes/ports, and legacy token-bearing artifacts without
changing anything:

```bash
cf-debugger doctor
```

If ownership cannot be verified, `stop --force --session-id <id>` may forget the
record first and then best-effort delete only its exact owned v2 `CF_HOME`. It
never signals the unverified PID or the process currently holding the port. If
home deletion fails, warn that it may retain a refresh token and use
`cf-debugger doctor` to find the resulting orphan.

## Troubleshooting

- **Error: `CF_TARGET_FAILED` ("No current CF target")**: The user used a bare app name but hasn't run `cf target` recently. Use the full `<region>/<org>/<space>/<app>` selector.
- **Error: "SESSION_ALREADY_RUNNING"**: There is already an active debugger session for this app. Use `cf-debugger list` to see it.
- **Error: "SSH_NOT_ENABLED"**: No restart was performed. Usually SSH is off for the app itself; it can also mean `cf enable-ssh` failed. Ask the user before enabling SSH or restarting the app in any way, then either retry with `--allow-ssh-enable-restart` or run the copy-paste command from the message, which starts with the right `cf login -a <api> -o <org> -s <space>`.
- **Error: "SSH_POLICY_DISABLED"**: A space or platform policy disables SSH. Nothing was changed, and enabling app SSH or restarting cannot help; a space or org manager must allow SSH (`cf allow-space-ssh <space>` for a space). Do not retry with the restart flag.
- **Error: "SSH_PERMISSION_DENIED"**: `cf ssh-enabled` reports SSH as enabled, so check that the user has the Space Developer role and that the space allows SSH (`cf space-ssh-allowed <space>`; older CLIs report only the app flag). If SSH was enabled after the app last started, a restart applies it, but ask the user before restarting. If the message says the state could not be verified, check the role and the app, space, and platform SSH settings; do not assume either cause.
- **Error: "SSH_STATE_UNKNOWN"**: Either nothing was changed because `cf ssh-enabled` could not prove that only the app flag is off (for example CF CLI v6, which does not name the disabling layer; use CF CLI v7+ or the manual commands in the message), or `cf enable-ssh` ran but could not be confirmed, in which case the app's SSH flag may now be on and no restart was attempted. Tell the user which case the message describes.
- **Error: "INSPECTOR_NOT_READY" with `--remote-port`**: `SIGUSR1` opens the app's own `--inspect-port` (default 9229), never the `--remote-port` value. When the message says the process listens on 9229 instead, re-run without `--remote-port`.
- **Error: "CF_MUTATION_TIMEOUT"**: A permitted enable/restart was issued once and may still be completing on the platform. Check app state before retrying; cf-debugger deliberately does not repeat mutating commands.
- **Error: "UNSAFE_INPUT" for `--api-endpoint`**: Only an absolute HTTPS endpoint without userinfo, query, fragment, or non-root path is accepted. Do not bypass this guard for a plaintext landscape because CF credentials are sent to the selected endpoint.
- **Error: "TUNNEL_NOT_READY"**: The spawned local forward did not bind within the budget the message names, or its process exited first (the message gives its exit code). Use the retained/redacted CF SSH stderr to diagnose transport/authentication.
- **Error: "INSPECTOR_UNREACHABLE"**: The local forward bound, but `/json/list` did not prove an attachable remote inspector. The app/container may have restarted, the inspector may not have opened, or a different Node PID may own it.
- **Error: "TUNNEL_OWNERSHIP_UNVERIFIED"**: Do not kill the PID or port owner by guess. Use `cf-debugger doctor`, then `stop --force --session-id <id>` only to clear unrecoverable state.

On macOS, local ownership verification uses `lsof`. The CLI names this soft
dependency when it is unavailable.

## Remote Effects

- The inspector that `SIGUSR1` opens stays listening on the container's loopback interface after `stop`, which closes only the local tunnel, until that instance restarts. A later `start` reuses it without another signal. Tell the user when a session leaves an inspector open on an app they care about.
- cf-debugger's readiness check only reads `/json/list`; it never attaches a debugger session.
- The app log records the remote side: `Debugger listening on ws://127.0.0.1:9229/<id>` (inspector opened), `Debugger attached.` (a client connected), and `Debugger ending on ...` (the last client left; the inspector keeps listening). Busy apps can push these lines out of `cf logs --recent` within seconds; use `cf-log-search search --app <app> --query "Debugger" --since 1h` for history.
