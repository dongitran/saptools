import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, link, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import process from "node:process";

import {
  inspectProcessIdentity,
  readProcessIdentity,
} from "./debug-session/process-identity.js";
import { isUnreapedExit } from "./process-state.js";
import { CfDebuggerError } from "./types.js";

const DEFAULT_POLL_MS = 50;
const DEFAULT_STALE_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const FOREIGN_HOST_STALE_MULTIPLIER = 10;
const LEGACY_SAME_HOST_STALE_MULTIPLIER = 24 * 60;

interface FileLock {
  readonly token: string;
}

interface LockOwner {
  readonly hostname: string;
  readonly pid: number;
  readonly processIdentity?: string;
  readonly token: string;
  readonly version: "1";
}

interface MissingLockObservation {
  readonly status: "missing";
}

interface PresentLockObservation {
  readonly fingerprint: string;
  readonly owner: LockOwner | undefined;
  readonly stale: boolean;
  readonly status: "present";
}

type LockObservation = MissingLockObservation | PresentLockObservation;

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new CfDebuggerError("ABORTED", "State lock acquisition was aborted."));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CfDebuggerError("ABORTED", "State lock acquisition was aborted."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" ? code : undefined;
}

function field(value: object, key: string): unknown {
  return Reflect.get(value, key);
}

function parseLockOwner(raw: string): LockOwner | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const lockHostname = field(value, "hostname");
  const pid = field(value, "pid");
  const token = field(value, "token");
  const version = field(value, "version");
  const processIdentity = field(value, "processIdentity");
  if (typeof lockHostname !== "string" || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return undefined;
  }
  if (typeof token !== "string" || version !== "1") {
    return undefined;
  }
  if (
    processIdentity !== undefined &&
    (typeof processIdentity !== "string" || processIdentity.length === 0)
  ) {
    return undefined;
  }
  return {
    hostname: lockHostname,
    pid,
    ...(processIdentity === undefined ? {} : { processIdentity }),
    token,
    version,
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error: unknown) {
    return errorCode(error) !== "ESRCH";
  }
  // An owner that exited but was never reaped can never release its lock.
  return !isUnreapedExit(pid);
}

async function readLockOwner(lockPath: string): Promise<LockOwner | undefined> {
  try {
    await chmod(lockPath, 0o600);
    return parseLockOwner(await readFile(lockPath, "utf8"));
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function lockOwnerIsStale(
  owner: LockOwner | undefined,
  ageMs: number,
  staleMs: number,
): Promise<boolean> {
  if (owner?.hostname === hostname()) {
    if (!isProcessAlive(owner.pid)) {
      return true;
    }
    if (owner.processIdentity !== undefined) {
      const identity = await inspectProcessIdentity(owner.pid, owner.processIdentity);
      if (identity === "mismatch") {
        return true;
      }
      if (identity === "match") {
        return false;
      }
    }
    // Locks pre-dating the identity field retain PID-only compatibility, but
    // cannot deadlock a shared home forever after PID reuse.
    return ageMs > staleMs * LEGACY_SAME_HOST_STALE_MULTIPLIER;
  }
  if (owner === undefined) {
    return ageMs > staleMs;
  }
  return ageMs > staleMs * FOREIGN_HOST_STALE_MULTIPLIER;
}

async function inspectLockStaleness(
  lockPath: string,
  staleMs: number,
): Promise<LockObservation> {
  const owner = await readLockOwner(lockPath);
  try {
    const stats = await stat(lockPath);
    return {
      fingerprint: lockFingerprint(stats),
      owner,
      stale: await lockOwnerIsStale(owner, Date.now() - stats.mtimeMs, staleMs),
      status: "present",
    };
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return { status: "missing" };
    }
    throw error;
  }
}

function lockFingerprint(stats: Stats): string {
  return [
    stats.dev.toString(),
    stats.ino.toString(),
    stats.size.toString(),
    stats.mtimeMs.toString(),
  ].join(":");
}

async function removeObservedLock(
  lockPath: string,
  observation: PresentLockObservation,
): Promise<boolean> {
  if (observation.owner !== undefined) {
    return await removeOwnedLock(lockPath, observation.owner.token);
  }
  try {
    if (lockFingerprint(await stat(lockPath)) !== observation.fingerprint) {
      return false;
    }
    await unlink(lockPath);
    return true;
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function reclaimAbandonedRecoveryLock(
  recoveryPath: string,
  staleMs: number,
): Promise<void> {
  const observation = await inspectLockStaleness(recoveryPath, staleMs);
  if (observation.status !== "present" || !observation.stale) {
    return;
  }
  if (observation.owner !== undefined) {
    await removeOwnedLock(recoveryPath, observation.owner.token);
    return;
  }
  await reclaimOwnerlessRecoveryLock(recoveryPath, observation.fingerprint);
}

// Locks are published with their owner already written, so an owner-less recovery lock was left by
// a writer killed mid-way (or by an older release). Nothing serialises its reclaimers, so instead of
// a stat-then-unlink that could delete a lock published in between, the file is first moved aside
// atomically: only one reclaimer can take it, and one that took a newer lock puts it back.
async function reclaimOwnerlessRecoveryLock(recoveryPath: string, fingerprint: string): Promise<void> {
  const quarantinePath = `${recoveryPath}.${randomUUID()}.reclaim.tmp`;
  try {
    await rename(recoveryPath, quarantinePath);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (lockFingerprint(await stat(quarantinePath)) !== fingerprint) {
    // A fourth process publishing between the rename and this link-back would still displace the
    // newer lock; that window is far narrower than the stat-then-unlink it replaces.
    await link(quarantinePath, recoveryPath).catch(() => false);
  }
  await unlink(quarantinePath).catch(() => false);
}

async function reclaimStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  const recoveryPath = `${lockPath}.recovery`;
  let recoveryLock: FileLock;
  try {
    recoveryLock = await createFileLock(recoveryPath);
  } catch (error: unknown) {
    if (errorCode(error) === "EEXIST") {
      await reclaimAbandonedRecoveryLock(recoveryPath, staleMs);
      return false;
    }
    throw error;
  }
  try {
    const observation = await inspectLockStaleness(lockPath, staleMs);
    if (observation.status !== "present" || !observation.stale) {
      return false;
    }
    return await removeObservedLock(lockPath, observation);
  } finally {
    await releaseFileLock(recoveryPath, recoveryLock);
  }
}

async function removeOwnedLock(lockPath: string, token: string): Promise<boolean> {
  const owner = await readLockOwner(lockPath);
  if (owner?.token !== token) {
    return false;
  }
  return await unlink(lockPath).then(() => true).catch((error: unknown) => {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
    return false;
  });
}

async function writeExclusively(lockPath: string, content: string): Promise<void> {
  const handle = await open(lockPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
  } catch (error: unknown) {
    await handle.close();
    await unlink(lockPath).catch(() => false);
    throw error;
  }
  await handle.close();
}

// The owner is written before the lock appears: link() fails with EEXIST exactly like an exclusive
// open, so a writer killed mid-way leaves at most a stray temp file, never an empty lock that every
// later reclaim would have to wait out.
async function publishLock(lockPath: string, content: string, token: string): Promise<void> {
  const pendingPath = `${lockPath}.${token}.tmp`;
  try {
    await writeFile(pendingPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await link(pendingPath, lockPath);
    return;
  } catch (error: unknown) {
    // Only EEXIST means the lock is held. Any other failure, such as a filesystem without hard links
    // (EPERM, ENOTSUP, or EISDIR/UNKNOWN for FAT on Windows), falls back to an exclusive create.
    if (errorCode(error) === "EEXIST") {
      throw error;
    }
  } finally {
    await unlink(pendingPath).catch(() => false);
  }
  await writeExclusively(lockPath, content);
}

async function createFileLock(lockPath: string): Promise<FileLock> {
  const processIdentity = await readProcessIdentity(process.pid);
  const token = randomUUID();
  await publishLock(lockPath, `${JSON.stringify({
    hostname: hostname(),
    pid: process.pid,
    ...(processIdentity === undefined ? {} : { processIdentity }),
    token,
    version: "1",
  })}\n`, token);
  return { token };
}

async function acquireFileLock(
  lockPath: string,
  timeoutMs: number,
  pollMs: number,
  staleMs: number,
  signal: AbortSignal | undefined,
): Promise<FileLock> {
  const deadline = Date.now() + timeoutMs;
  const parentDir = dirname(lockPath);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });
  await chmod(parentDir, 0o700);

  for (;;) {
    if (signal?.aborted) {
      throw new CfDebuggerError("ABORTED", "State lock acquisition was aborted.");
    }
    try {
      return await createFileLock(lockPath);
    } catch (error: unknown) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
    }
    if (await reclaimStaleLock(lockPath, staleMs)) {
      continue;
    }
    if (Date.now() > deadline) {
      // Naming the holder lets a user see which process (perhaps a suspended one) blocks the state.
      let holder: LockOwner | undefined;
      try {
        holder = await readLockOwner(lockPath);
      } catch {
        // The holder only improves the message; an unreadable lock leaves it unnamed.
      }
      throw new CfDebuggerError(
        "STATE_LOCK_TIMEOUT",
        `Timed out acquiring debugger state lock at ${lockPath}` +
          `${holder === undefined ? "" : ` (held by PID ${holder.pid.toString()} on ${holder.hostname})`}. ` +
          "Keep ~/.saptools on a local filesystem and retry.",
      );
    }
    await sleep(pollMs, signal);
  }
}

async function releaseFileLock(lockPath: string, lock: FileLock): Promise<void> {
  await removeOwnedLock(lockPath, lock.token);
}

export interface WithLockOptions {
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
  readonly staleMs?: number;
  readonly timeoutMs?: number;
}

export async function withFileLock<T>(
  lockPath: string,
  work: () => Promise<T>,
  options?: WithLockOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options?.pollMs ?? DEFAULT_POLL_MS;
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS;
  const lock = await acquireFileLock(
    lockPath,
    timeoutMs,
    pollMs,
    staleMs,
    options?.signal,
  );
  try {
    return await work();
  } finally {
    await releaseFileLock(lockPath, lock);
  }
}
