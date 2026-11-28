import { readdir, stat, unlink } from "node:fs/promises";
import { hostname as getHostname } from "node:os";
import { join } from "node:path";

import {
  CF_DEBUGGER_LOCK_FILENAME,
  CF_DEBUGGER_STATE_FILENAME,
  saptoolsDir,
} from "../paths.js";
import { readAndPruneActiveSessions, readSessionSnapshot } from "../state.js";
import type { StateAccessOptions } from "../state.js";
import type { ActiveSession } from "../types.js";

import { discoverOrphanHomes } from "./doctor-homes.js";
import { recheckAndRemoveOrphanHome } from "./doctor.js";
import { tryRemoveOwnedSessionCfHome } from "./session-home.js";

const STALE_TEMP_AGE_MS = 24 * 60 * 60 * 1_000;
// A session writes its record before it creates its home, so an unclaimed home this old cannot
// belong to a session that is still registering.
const UNCLAIMED_HOME_GRACE_MS = 10 * 60 * 1_000;
// The sweep is opportunistic: a lock busy for longer than this leaves the homes for a later run.
const SWEEP_LOCK_WAIT_MS = 1_000;

export interface PruneCleanupResult {
  readonly sessions: readonly ActiveSession[];
  readonly removed: readonly ActiveSession[];
}

async function modifiedAt(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return undefined;
  }
}

async function cleanupStaleStateTemps(): Promise<void> {
  const root = saptoolsDir();
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const now = Date.now();
  for (const entry of entries) {
    const stateOrLockTemp = entry.name.startsWith(`${CF_DEBUGGER_STATE_FILENAME}.`) ||
      entry.name.startsWith(`${CF_DEBUGGER_LOCK_FILENAME}.`);
    if (!entry.isFile() || !stateOrLockTemp || !entry.name.endsWith(".tmp")) {
      continue;
    }
    const path = join(root, entry.name);
    const mtimeMs = await modifiedAt(path);
    if (mtimeMs !== undefined && now - mtimeMs >= STALE_TEMP_AGE_MS) {
      await unlink(path).catch(() => false);
    }
  }
}

// A repair drops the records it cannot read and keeps the original as a backup; restoring it would
// claim their homes again, so while one remains only `doctor --cleanup` decides about them.
async function hasInvalidStateBackup(): Promise<boolean> {
  const entries = await readdir(saptoolsDir()).catch((): readonly string[] => []);
  return entries.some((name) => name.startsWith(`${CF_DEBUGGER_STATE_FILENAME}.corrupt-`));
}

// A prune killed between rewriting the state and deleting a home leaves a credential-bearing home
// that no record claims; a later prune removes it instead of waiting for `doctor --cleanup`.
async function removeUnclaimedHomes(stateAccess?: StateAccessOptions): Promise<void> {
  if (await hasInvalidStateBackup()) {
    return;
  }
  // Every lock wait of the sweep, its snapshot read included, keeps the caller's signal but is
  // capped, so a busy lock costs list or status at most a second per wait.
  const sweepAccess: StateAccessOptions = {
    ...(stateAccess?.signal === undefined ? {} : { signal: stateAccess.signal }),
    timeoutMs: Math.min(stateAccess?.timeoutMs ?? SWEEP_LOCK_WAIT_MS, SWEEP_LOCK_WAIT_MS),
  };
  const { candidates } = await discoverOrphanHomes(await readSessionSnapshot(sweepAccess));
  const now = Date.now();
  for (const candidate of candidates) {
    // start passes its startup deadline: once it is over, the remaining homes wait for a later run.
    if (stateAccess?.signal?.aborted === true) {
      return;
    }
    if (!candidate.cleanupEligible) {
      continue;
    }
    const mtimeMs = await modifiedAt(candidate.path);
    if (mtimeMs !== undefined && now - mtimeMs >= UNCLAIMED_HOME_GRACE_MS) {
      // As in doctor, the claim is checked again under the state lock right before the removal,
      // so neither a stale snapshot nor clock skew between hosts can remove a claimed home. A lock
      // that stays busy ends the sweep, so it never waits once per remaining home; a home that
      // cannot be deleted does not, since homes are tried in name order and it would strand the rest.
      try {
        await recheckAndRemoveOrphanHome(candidate.sessionId, candidate.path, sweepAccess);
      } catch {
        return;
      }
    }
  }
}

export async function pruneAndCleanupOrphans(
  stateAccess?: StateAccessOptions,
): Promise<PruneCleanupResult> {
  const result = await readAndPruneActiveSessions(stateAccess);
  const host = getHostname();
  for (const removed of result.removed) {
    if (removed.hostname === host) {
      await tryRemoveOwnedSessionCfHome(removed.sessionId, removed.cfHomeDir);
    }
  }
  try {
    await removeUnclaimedHomes(stateAccess);
  } catch {
    // The prune already succeeded; `doctor` still reports any home this sweep could not reach.
  }
  await cleanupStaleStateTemps();
  return result;
}
