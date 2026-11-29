import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { CfInspectorError } from "../types.js";

import type { Target } from "./commandTypes.js";

const ELECTION_WINDOW_MS = 25;
const LOCK_FILE_SUFFIX = ".lock";

interface SessionLockMetadata {
  readonly pid: number;
  readonly processStart?: string;
  readonly state: "pending" | "owned";
  readonly startedAt: string;
  readonly token: string;
  readonly target: string;
}

export interface DebugSessionLock {
  readonly path: string;
  release(): Promise<void>;
}

export interface DebugSessionLockOptions {
  readonly stateRoot?: string;
  readonly pid?: number;
  readonly now?: () => Date;
  readonly token?: () => string;
  readonly isProcessAlive?: (pid: number) => boolean;
  /** When a process started, as `ps` prints it in UTC. */
  readonly getProcessStart?: (pid: number) => string | undefined;
  /** When a process started, as `ps` prints it in this process's time zone, as versions before 0.10.5 recorded it. */
  readonly getLegacyProcessStart?: (pid: number) => string | undefined;
  /** The command line of a process, to tell whether it can be a cf-inspector process. */
  readonly getProcessCommand?: (pid: number) => string | undefined;
}

interface ProcessProbe {
  readonly isProcessAlive: (pid: number) => boolean;
  readonly getProcessStart: (pid: number) => string | undefined;
  readonly getLegacyProcessStart: (pid: number) => string | undefined;
  readonly getProcessCommand: (pid: number) => string | undefined;
}

/**
 * An inspector target by the id it reports in `/json/list`, the same however
 * the inspector is reached: through a tunnel, another port that forwards to
 * it, or another address of an inspector listening on every address.
 */
export interface InspectorIdentity {
  readonly kind: "inspector";
  readonly id: string;
}

export async function acquireDebugSessionLock(
  target: Target | InspectorIdentity,
  options: DebugSessionLockOptions = {},
): Promise<DebugSessionLock> {
  const now = options.now ?? (() => new Date());
  const pid = options.pid ?? process.pid;
  const getProcessStart = options.getProcessStart ?? processStart;
  const ownerProcessStart = getProcessStart(pid);
  const token = options.token?.() ?? randomUUID();
  const targetIdentity = debugTargetIdentity(target);
  const key = createHash("sha256").update(targetIdentity).digest("hex");
  const lockRoot = options.stateRoot ?? defaultStateRoot();
  const lockDirectory = join(lockRoot, "cf-inspector", "locks");
  const ownPath = join(lockDirectory, `${key}.${pid.toString()}.${token}${LOCK_FILE_SUFFIX}`);
  const metadata: SessionLockMetadata = {
    pid,
    ...(ownerProcessStart === undefined ? {} : { processStart: ownerProcessStart }),
    state: "pending",
    startedAt: now().toISOString(),
    token,
    target: targetIdentity,
  };
  const handle = await openLockFile(lockDirectory, ownPath);
  try {
    await handle.writeFile(`${JSON.stringify(metadata)}\n`, "utf8");
  } finally {
    await handle.close();
  }

  try {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ELECTION_WINDOW_MS);
    });
    const contenders = await findLiveContenders(lockDirectory, key, ownPath, {
      isProcessAlive: options.isProcessAlive ?? processIsAlive,
      getProcessStart,
      getLegacyProcessStart: options.getLegacyProcessStart ?? legacyProcessStart,
      getProcessCommand: options.getProcessCommand ?? processCommand,
    });
    const owner = contenders.find((candidate) => candidate.state === "owned") ??
      contenders
        .filter((candidate) => candidate.state === "pending" && candidate.token < token)
        .sort((left, right) => left.token.localeCompare(right.token))[0];
    if (owner !== undefined) {
      throw alreadyDebuggedError(owner);
    }
    await writeLockMetadata(ownPath, { ...metadata, state: "owned" });
  } catch (error: unknown) {
    await unlink(ownPath).catch(() => {
      // Best-effort cleanup after a refused or failed acquisition.
    });
    throw error;
  }

  let released = false;
  return {
    path: ownPath,
    release: async (): Promise<void> => {
      if (released) {
        return;
      }
      released = true;
      const current = await readLockMetadata(ownPath);
      if (current?.token !== token || current.pid !== pid) {
        return;
      }
      await unlink(ownPath).catch((error: unknown) => {
        if (!isNodeError(error, "ENOENT")) {
          throw error;
        }
      });
    },
  };
}

export function debugTargetIdentity(target: Target | InspectorIdentity): string {
  if (target.kind === "inspector") {
    return JSON.stringify({ kind: "inspector", id: target.id });
  }
  const targetIndex = target.targetIndex ?? 0;
  if (target.kind === "port") {
    return JSON.stringify({
      kind: "port",
      host: normalizeHost(target.host),
      port: target.port,
      targetIndex,
    });
  }
  return JSON.stringify({
    kind: "cf",
    region: target.region,
    org: target.org,
    space: target.space,
    app: target.app,
    targetIndex,
  });
}

function defaultStateRoot(): string {
  const configured = process.env["CF_INSPECTOR_STATE_DIR"]?.trim();
  return configured === undefined || configured.length === 0
    ? join(homedir(), ".saptools")
    : configured;
}

/** Creates this process's lock file; a directory that cannot hold it is a coded error. */
async function openLockFile(lockDirectory: string, ownPath: string): ReturnType<typeof open> {
  try {
    await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
    return await open(ownPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  } catch (error: unknown) {
    throw lockDirectoryError(lockDirectory, error);
  }
}

/** Errors that say the lock directory itself cannot be used, which the user can fix. */
const UNUSABLE_DIRECTORY_CODES: ReadonlySet<string> = new Set(["EACCES", "EPERM", "ENOTDIR", "EROFS"]);

function lockDirectoryError(lockDirectory: string, error: unknown): unknown {
  if (!(error instanceof Error) || !("code" in error) || !UNUSABLE_DIRECTORY_CODES.has(String(error.code))) {
    return error;
  }
  return new CfInspectorError(
    "INVALID_ARGUMENT",
    `Cannot keep the target lock in ${lockDirectory}: ${error.message}. Set CF_INSPECTOR_STATE_DIR to a directory this user can write, or leave it unset for ~/.saptools.`,
  );
}

async function findLiveContenders(
  lockDirectory: string,
  key: string,
  ownPath: string,
  probe: ProcessProbe,
): Promise<readonly SessionLockMetadata[]> {
  const prefix = `${key}.`;
  const names = await readdir(lockDirectory).catch((error: unknown) => {
    throw lockDirectoryError(lockDirectory, error);
  });
  const contenders: SessionLockMetadata[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(LOCK_FILE_SUFFIX)) {
      continue;
    }
    const path = join(lockDirectory, name);
    if (path === ownPath) {
      continue;
    }
    const info = await stat(path).catch(() => {
      // The contender may have released between directory listing and stat.
    });
    const metadata = await readLockMetadata(path) ??
      (info === undefined ? undefined : metadataFromFilename(name, key, info.mtimeMs));
    // Every lock file cf-inspector writes names its process; one that names
    // none, and holds nothing readable, is no lock of a live command.
    if (metadata === undefined) {
      continue;
    }
    if (ownerIsAlive(metadata, probe)) {
      contenders.push(metadata);
    } else {
      await unlink(path).catch(() => {
        // Another contender may already have reclaimed this stale file.
      });
    }
  }
  return contenders;
}

async function readLockMetadata(path: string): Promise<SessionLockMetadata | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRecord(parsed)) {
      return undefined;
    }
    const pid = parsed["pid"];
    const processStart = parsed["processStart"];
    const state = parsed["state"];
    const startedAt = parsed["startedAt"];
    const token = parsed["token"];
    const target = parsed["target"];
    if (
      typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 ||
      (processStart !== undefined && typeof processStart !== "string") ||
      (state !== "pending" && state !== "owned") ||
      typeof startedAt !== "string" || Number.isNaN(Date.parse(startedAt)) ||
      typeof token !== "string" || token.length === 0 ||
      typeof target !== "string" || target.length === 0
    ) {
      return undefined;
    }
    return {
      pid,
      ...(typeof processStart === "string" ? { processStart } : {}),
      state,
      startedAt,
      token,
      target,
    };
  } catch {
    return undefined;
  }
}

async function writeLockMetadata(path: string, metadata: SessionLockMetadata): Promise<void> {
  await writeFile(path, `${JSON.stringify(metadata)}\n`, { encoding: "utf8", mode: 0o600 });
}

function metadataFromFilename(
  name: string,
  key: string,
  mtimeMs: number,
): SessionLockMetadata | undefined {
  const match = new RegExp(`^${key}\\.(\\d+)\\.(.+)\\${LOCK_FILE_SUFFIX}$`, "u").exec(name);
  const rawPid = match?.[1];
  const token = match?.[2];
  if (rawPid === undefined || token === undefined || token.length === 0) {
    return undefined;
  }
  const pid = Number.parseInt(rawPid, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  return {
    pid,
    state: "owned",
    startedAt: new Date(mtimeMs).toISOString(),
    token,
    target: "unknown",
  };
}

/**
 * Whether the process named by a lock can still own it. With a recorded
 * process start, the start must match, which tells a reused PID. Without one,
 * as for a lock file whose contents were cut off, the process must be able to
 * be a cf-inspector process, and must have started before the lock was
 * written; when that cannot be told, the lock is kept.
 */
function ownerIsAlive(metadata: SessionLockMetadata, probe: ProcessProbe): boolean {
  if (!probe.isProcessAlive(metadata.pid)) {
    return false;
  }
  const currentStart = probe.getProcessStart(metadata.pid);
  if (metadata.processStart !== undefined && currentStart !== undefined) {
    // A lock written before 0.10.5 holds the start in its writer's time zone.
    return metadata.processStart === currentStart ||
      metadata.processStart === probe.getLegacyProcessStart(metadata.pid);
  }
  const command = probe.getProcessCommand(metadata.pid);
  if (command !== undefined && !command.includes("cf-inspector")) {
    return false;
  }
  const startedAtMs = currentStart === undefined ? Number.NaN : Date.parse(`${currentStart} UTC`);
  const writtenAtMs = Date.parse(metadata.startedAt);
  // `ps` gives the start to the second.
  return Number.isNaN(startedAtMs) || Number.isNaN(writtenAtMs) || startedAtMs <= writtenAtMs + 1_000;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    const status = processStatus(pid);
    return !status?.startsWith("Z");
  } catch (error: unknown) {
    return isNodeError(error, "EPERM");
  }
}

function processStatus(pid: number): string | undefined {
  return runPs(pid, "stat=");
}

/**
 * When a process started, in UTC and the C locale: `ps` prints it in the
 * caller's time zone and language, and two commands with different `TZ` or
 * `LC_TIME` must read the same text for the same process.
 */
function processStart(pid: number): string | undefined {
  return runPs(pid, "lstart=", { TZ: "UTC", LC_ALL: "C" });
}

function legacyProcessStart(pid: number): string | undefined {
  return runPs(pid, "lstart=");
}

function processCommand(pid: number): string | undefined {
  return runPs(pid, "args=");
}

function runPs(pid: number, field: string, env: Readonly<Record<string, string>> = {}): string | undefined {
  try {
    const value = execFileSync("ps", ["-o", field, "-p", pid.toString()], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, ...env },
    }).trim();
    return value.length === 0 ? undefined : value;
  } catch {
    return undefined;
  }
}

function alreadyDebuggedError(owner: SessionLockMetadata): CfInspectorError {
  const ownerLabel = owner.pid > 0 ? `PID ${owner.pid.toString()}` : "an unknown process";
  return new CfInspectorError(
    "TARGET_ALREADY_DEBUGGED",
    `Another cf-inspector session (${ownerLabel}, started ${owner.startedAt}) is already actively debugging this target. Concurrent debugging sessions on the same isolate(s) can corrupt each other and disrupt real application traffic, so this attempt was refused rather than queued. Wait for the other session to finish, or confirm that it is gone before retrying; locks from dead processes are reclaimed automatically.`,
  );
}

/**
 * One spelling per address, as a URL parser reads it: `127.1` and
 * `0x7f.0.0.1` are `127.0.0.1`, and every form of the IPv6 loopback is `[::1]`.
 * Loopback names all map to `127.0.0.1`, and an IPv4-mapped IPv6 address,
 * which reaches a listener on its IPv4 address, to that address.
 */
function normalizeHost(host: string): string {
  const trimmed = host.trim().toLowerCase();
  const bracketed = trimmed.includes(":") && !trimmed.startsWith("[") ? `[${trimmed}]` : trimmed;
  let hostname = trimmed;
  try {
    hostname = new URL(`http://${bracketed}`).hostname;
  } catch {
    // Not a host a URL can hold: keep it as written.
  }
  const mapped = IPV4_MAPPED.exec(hostname);
  if (mapped?.[1] !== undefined && mapped[2] !== undefined) {
    hostname = dottedQuad(Number.parseInt(mapped[1], 16), Number.parseInt(mapped[2], 16));
  }
  return hostname === "localhost" || hostname === "[::1]" ? "127.0.0.1" : hostname;
}

/** An IPv4-mapped IPv6 address as a URL parser writes it, such as `[::ffff:7f00:1]`. */
const IPV4_MAPPED = /^\[::ffff:([\da-f]{1,4}):([\da-f]{1,4})\]$/u;

function dottedQuad(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].map((part) => part.toString()).join(".");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNodeError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
