import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { connect as netConnect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cfApi, cfAuth, cfTargetSpace, resolveCfBin } from "../cf.js";
import type { CfExecContext } from "../cf.js";
import type { SapCredentials } from "../config.js";
import { CfHanaError, CredentialsNotFoundError } from "../errors.js";
import { interruptCleanup } from "../interrupt-cleanup.js";
import type { SelectorSource } from "../types.js";

import { tunnelProcessEnv } from "./environment.js";

const PORT_POLL_INTERVAL_MS = 100;
const DEFAULT_PORT_PROBE_TIMEOUT_MS = 500;

export interface TunnelTarget {
  readonly apiEndpoint: string;
  readonly orgName: string;
  readonly spaceName: string;
}

export interface TunnelChildProcess {
  readonly pid: number | undefined;
  on(event: "exit" | "error", listener: (...args: readonly unknown[]) => void): void;
  removeListener(event: "exit" | "error", listener: (...args: readonly unknown[]) => void): void;
  unref(): void;
  kill?(signal?: NodeJS.Signals): boolean;
}

export type SpawnTunnelStdio = "ignore" | readonly ["ignore", "ignore", number];

export type SpawnTunnelProcessFn = (
  command: string,
  args: readonly string[],
  options: { readonly detached: true; readonly stdio: SpawnTunnelStdio; readonly env: NodeJS.ProcessEnv },
) => TunnelChildProcess;

export interface SpawnTunnelParams {
  readonly cfHome: string | undefined;
  readonly app: string;
  readonly hanaHost: string;
  readonly hanaPort: number;
  readonly keepaliveSeconds: number;
  /** Absolute `Date.now()`-comparable wall-clock cutoff shared across every candidate. */
  readonly deadline: number;
  /** Secondary per-candidate ceiling; the remaining shared deadline still wins if smaller. */
  readonly candidateTimeoutMs: number;
}

interface TunnelReadiness {
  readonly localPort: number;
  readonly pid: number;
}

export interface SpawnTunnelResult extends TunnelReadiness {
  /**
   * Stop tracking the forward for interrupt cleanup. Call it once the forward
   * is recorded in the tunnel cache or stopped: until then an interrupted run
   * stops it, since nothing else would.
   */
  readonly release: () => void;
}

export interface SpawnTunnelDeps {
  readonly spawnProcess?: SpawnTunnelProcessFn;
  readonly probePort?: (port: number) => Promise<boolean>;
  readonly allocatePort?: () => Promise<number>;
  readonly killProcess?: (pid: number | undefined) => void;
  /**
   * Called with a short diagnostic (the failed candidate's captured stderr
   * tail) when this candidate fails to become ready. Never called on
   * success, or when the capture produced no content.
   */
  readonly onFailureDiagnostic?: (message: string) => void;
  /**
   * Defaults to a real mkdtemp+open-backed stderr capture. Inject a fast,
   * no-I/O override (e.g. `() => Promise.resolve(undefined)`) in tests that
   * don't exercise diagnostic capture, so their timing stays independent of
   * genuine filesystem I/O.
   */
  readonly openStderrCapture?: () => Promise<StderrCapture | undefined>;
  /** Defaults to the process-wide interrupt cleanup registry. */
  readonly trackProcess?: (stop: () => void) => () => void;
  /** Called once a forward process was started, whether or not it then becomes ready. */
  readonly onSpawn?: () => void;
}

function assertPositiveSafeInteger(label: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CfHanaError("CONFIG", `${label} must be a positive integer`);
  }
}

/** Ephemeral local TCP port: bound then released for a spawned listener to reclaim. */
export async function allocateLocalPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === "string") {
          reject(new CfHanaError("CONNECTION", "Could not allocate a local port for a tunnel"));
          return;
        }
        resolve(address.port);
      });
    });
  });
}

/** True once a TCP connection to `127.0.0.1:<port>` succeeds; bounded by a short timeout. */
export function probeLocalPort(
  port: number,
  timeoutMs: number = DEFAULT_PORT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = netConnect({ host: "127.0.0.1", port });
    const finish = (result: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    timer.unref();
    socket.once("connect", () => {
      finish(true);
    });
    socket.once("error", () => {
      finish(false);
    });
  });
}

type CommandRunner = (file: string, args: readonly string[]) => string;
type ProcFileReader = (path: string) => string;

const runCommand: CommandRunner = (file, args) =>
  execFileSync(file, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
    windowsHide: true,
  });

const readProcFile: ProcFileReader = (path) => readFileSync(path, "utf8");

function commandOutputLine(file: string, args: readonly string[], run: CommandRunner): string | undefined {
  try {
    const output = run(file, args).trim();
    return output === "" ? undefined : output;
  } catch {
    return undefined;
  }
}

function windowsCommandLine(pid: number, run: CommandRunner): string | undefined {
  return commandOutputLine(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${String(pid)}').CommandLine`,
    ],
    run,
  );
}

/** `-ww`: never cut the line to a terminal width, which would drop the `-L` spec at its end. */
function psCommandLine(pid: number, run: CommandRunner): string | undefined {
  return commandOutputLine("ps", ["-ww", "-p", String(pid), "-o", "command="], run);
}

/** NUL-terminated arguments, so one that contains a space stays whole. */
function procArguments(pid: number, readFile: ProcFileReader): readonly string[] | undefined {
  let raw: string;
  try {
    raw = readFile(`/proc/${String(pid)}/cmdline`);
  } catch {
    return undefined;
  }
  const args = raw.split("\0");
  if (args.at(-1) === "") {
    args.pop();
  }
  return args.length > 0 ? args : undefined;
}

/**
 * Splits a command line that `ps` or Windows prints as one string at
 * whitespace outside double quotes, dropping the quotes. An argument that
 * contains a space cannot be told apart from two arguments in `ps` output.
 */
function splitCommandLine(line: string): readonly string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2] ?? "");
}

/**
 * The arguments of a running process: exact from `/proc` on Linux, and split
 * from the one-line command line of `ps` elsewhere on POSIX or of
 * Win32_Process on Windows, which has neither. Undefined when they cannot be
 * read, so no caller signals a pid it could not identify; a pid that is not a
 * positive integer is never looked up, since signalling 0 or a negative pid
 * reaches a whole process group.
 */
export function processArguments(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  run: CommandRunner = runCommand,
  readFile: ProcFileReader = readProcFile,
): readonly string[] | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  if (platform === "win32") {
    const line = windowsCommandLine(pid, run);
    return line === undefined ? undefined : splitCommandLine(line);
  }
  const exact = procArguments(pid, readFile);
  if (exact !== undefined) {
    return exact;
  }
  const line = psCommandLine(pid, run);
  return line === undefined ? undefined : splitCommandLine(line);
}

/** The specs of every `-L <spec>` and `-L<spec>` argument. */
function forwardSpecs(args: readonly string[]): readonly string[] {
  return args.flatMap((arg, index) => {
    if (arg === "-L") {
      const next = args[index + 1];
      return next === undefined ? [] : [next];
    }
    return arg.startsWith("-L") ? [arg.slice(2)] : [];
  });
}

/**
 * Whether `args` are those of the `cf ssh ... -L <localPort>:<host>:<port>`
 * forward a tunnel record names: an `ssh` argument, and a forward of that
 * local port to that very host. Another forward of the same local port, or a
 * command that merely mentions `ssh` inside a longer argument, is not it.
 */
export function isTunnelCommandLine(args: readonly string[], localPort: number, host: string): boolean {
  const recordedForward = `${String(localPort)}:${host}:`;
  return args.includes("ssh") && forwardSpecs(args).some((spec) => spec.startsWith(recordedForward));
}

/**
 * Whether `pid` is still the forward that a tunnel record names. Records
 * outlive reboots, so before a recorded pid is signalled its arguments must
 * be that forward's own; unreadable ones never are.
 */
export function isRecordedTunnelProcess(pid: number, localPort: number, host: string): boolean {
  const args = processArguments(pid);
  return args !== undefined && isTunnelCommandLine(args, localPort, host);
}

function sendSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited, inaccessible, or a signal this platform lacks.
  }
}

/**
 * Best-effort termination of a tunnel process. A stopped process acts on
 * SIGTERM only once it runs again, so it is also continued: a hung forward
 * stopped with SIGSTOP would otherwise keep its port until someone resumed it.
 */
export function killTunnelProcess(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  sendSignal(pid, "SIGTERM");
  sendSignal(pid, "SIGCONT");
}

/**
 * Runs `work` with the CF execution context appropriate for the selector
 * source: `undefined` (ambient env, no override — mirrors `cfEnvDirect`) for
 * an ambient selector, or a fresh, isolated `CF_HOME` authenticated against
 * the resolved org/space for an explicit selector. Unlike `withCfSession`,
 * cleanup of the isolated `CF_HOME` is deferred until `work`'s returned
 * promise settles rather than run synchronously the instant a callback
 * returns — required because `work` here spawns a detached process expected
 * to keep running after this function returns.
 */
export async function withScopedCfSession<T>(
  selectorSource: SelectorSource,
  target: TunnelTarget,
  sapCredentials: SapCredentials | undefined,
  work: (ctx?: CfExecContext) => Promise<T>,
): Promise<T> {
  if (selectorSource === "ambient") {
    return await work();
  }
  if (sapCredentials === undefined) {
    throw new CredentialsNotFoundError(
      "SAP credentials are required to open a tunnel session for an explicit selector",
    );
  }
  const cfHome = await mkdtemp(join(tmpdir(), "saptools-cf-hana-tunnel-"));
  const untrack = interruptCleanup.trackDir(cfHome);
  try {
    const ctx: CfExecContext = { cfHome };
    await cfApi(target.apiEndpoint, ctx);
    await cfAuth(sapCredentials.email, sapCredentials.password, ctx);
    await cfTargetSpace(target.orgName, target.spaceName, ctx);
    return await work(ctx);
  } finally {
    await rm(cfHome, { recursive: true, force: true });
    untrack();
  }
}

function raceTunnelReadiness(
  child: TunnelChildProcess,
  localPort: number,
  boundMs: number,
  probePort: (port: number) => Promise<boolean>,
  killProcess: (pid: number | undefined) => void,
): Promise<TunnelReadiness | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    // Once the child has exited its pid is free for reuse, so it is never signalled again.
    let exited = false;
    const timers: { poll?: NodeJS.Timeout; deadline?: NodeJS.Timeout } = {};

    const finish = (result?: TunnelReadiness): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearInterval(timers.poll);
      clearTimeout(timers.deadline);
      child.removeListener("exit", onExit);
      child.removeListener("error", onAbort);
      if (result === undefined && !exited) {
        killProcess(child.pid);
      } else if (result !== undefined) {
        child.unref();
      }
      resolve(result);
    };

    function onAbort(): void {
      finish();
    }

    function onExit(): void {
      exited = true;
      finish();
    }

    // Attached synchronously, with no `await` since `spawn()` returned:
    // child_process.spawn reports a missing/unexecutable binary via an
    // async 'error' event, not a synchronous throw, and an EventEmitter
    // 'error' event with no listener throws uncaught.
    child.on("exit", onExit);
    child.on("error", onAbort);

    timers.poll = setInterval(() => {
      void probePort(localPort).then((open) => {
        if (open && child.pid !== undefined) {
          finish({ localPort, pid: child.pid });
        }
      });
    }, PORT_POLL_INTERVAL_MS);

    timers.deadline = setTimeout(finish, boundMs);
  });
}

const STDERR_TAIL_MAX_CHARS = 4096;

export interface StderrCapture {
  readonly path: string;
  readonly fd: number;
  close(): Promise<void>;
}

/**
 * A detached, cross-invocation-surviving process can't use a pipe for
 * stdio (an unread pipe would block the writer once the parent exits), so
 * a candidate's diagnostic output is instead redirected to a small temp
 * file - a file write has no such backpressure. Setup failures (e.g. no tmp
 * space) degrade to no capture rather than blocking the tunnel attempt.
 */
async function openStderrCapture(): Promise<StderrCapture | undefined> {
  try {
    const dir = await mkdtemp(join(tmpdir(), "saptools-cf-hana-tunnel-log-"));
    const untrack = interruptCleanup.trackDir(dir);
    const path = join(dir, "stderr.log");
    const handle = await open(path, "w");
    return {
      path,
      fd: handle.fd,
      close: async () => {
        await handle.close().catch(() => {
          // Best-effort cleanup.
        });
        await rm(dir, { recursive: true, force: true });
        untrack();
      },
    };
  } catch {
    return undefined;
  }
}

/** A bounded, whitespace-collapsed tail of the capture file, or `undefined` if empty/unreadable. */
async function readStderrTail(path: string): Promise<string | undefined> {
  try {
    const content = (await readFile(path, "utf8")).trim().replace(/\s+/g, " ");
    if (content.length === 0) {
      return undefined;
    }
    return content.length > STDERR_TAIL_MAX_CHARS
      ? content.slice(-STDERR_TAIL_MAX_CHARS)
      : content;
  } catch {
    return undefined;
  }
}

/**
 * Spawns a detached `cf ssh -L` forward and races "the local port becomes
 * connectable" against "the process exited/errored early" against the
 * remaining shared fallback deadline. Returns `undefined` on any failure —
 * the caller tries the next candidate, or gives up once the deadline is
 * spent. Never throws for a failed candidate; only configuration errors
 * (an invalid keepalive value) throw before anything is spawned.
 */
export async function spawnTunnel(
  params: SpawnTunnelParams,
  deps: SpawnTunnelDeps = {},
): Promise<SpawnTunnelResult | undefined> {
  assertPositiveSafeInteger("tunnel keepalive seconds", params.keepaliveSeconds);
  const remainingMs = params.deadline - Date.now();
  if (remainingMs <= 0) {
    return undefined;
  }
  const boundMs = Math.min(remainingMs, params.candidateTimeoutMs);
  const spawnProcess = deps.spawnProcess ?? (spawn as unknown as SpawnTunnelProcessFn);
  const probePort = deps.probePort ?? probeLocalPort;
  const allocatePort = deps.allocatePort ?? allocateLocalPort;
  const killProcess = deps.killProcess ?? killTunnelProcess;

  const localPort = await allocatePort();
  const { bin, argsPrefix } = resolveCfBin();
  const forward = `${String(localPort)}:${params.hanaHost}:${String(params.hanaPort)}`;
  const args = [
    ...argsPrefix,
    "ssh",
    params.app,
    "-L",
    forward,
    "-c",
    `sleep ${String(params.keepaliveSeconds)}`,
  ];
  const env = tunnelProcessEnv(process.env, params.cfHome);
  const openCapture = deps.openStderrCapture ?? openStderrCapture;
  const capture = await openCapture();
  const stdio: SpawnTunnelStdio = capture === undefined ? "ignore" : ["ignore", "ignore", capture.fd];
  const child = spawnProcess(bin, args, { detached: true, stdio, env });
  // Until the caller records it, an interrupted run would leave this
  // detached forward running with no record of it.
  const trackProcess = deps.trackProcess ?? interruptCleanup.trackProcess;
  const release = trackProcess(() => {
    child.kill?.("SIGTERM");
  });
  deps.onSpawn?.();

  const readiness = await raceTunnelReadiness(child, localPort, boundMs, probePort, killProcess);
  if (readiness === undefined) {
    release();
  }
  const result = readiness === undefined ? undefined : { ...readiness, release };
  if (capture !== undefined) {
    if (result === undefined) {
      try {
        const tail = await readStderrTail(capture.path);
        if (tail !== undefined) {
          deps.onFailureDiagnostic?.(tail);
        }
      } catch {
        // Diagnostic reporting is best-effort: a consumer-supplied
        // onFailureDiagnostic must never be able to leak the capture's temp
        // file (by skipping the close() below) or mask this candidate's
        // real (failed) outcome by throwing out of spawnTunnel instead.
      }
    }
    await capture.close();
  }
  return result;
}
