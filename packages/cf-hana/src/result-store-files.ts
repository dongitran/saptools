/**
 * How the saved-result store sits on disk, how one ref's files are read, and
 * the sweep over every ref that `result list`, `result prune` and the
 * housekeeping before every other store operation share.
 *
 * A ref is a directory named `q` plus 8 hex digits under
 * `~/.saptools/cf-hana/results/`, holding `manifest.json` (the exact rows) and
 * `summary.json` (what list and prune need). Refs saved before summaries
 * existed hold only the manifest.
 */
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { CfHanaError, errorMessage } from "./errors.js";
import { parseManifest, parseSummary, resolveExpiryMillis, toStoredSummary } from "./result-manifest.js";
import type { ManifestRead, StoredSummary } from "./result-manifest.js";

export const RESULT_REF_PATTERN = /^q[0-9a-f]{8}$/;
export const MANIFEST_FILE_NAME = "manifest.json";
export const SUMMARY_FILE_NAME = "summary.json";

export interface ResultSessionSummary {
  readonly ref: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly truncated: boolean;
}

/**
 * What one prune sweep did. `retained` counts sessions deliberately left behind
 * because this version could not read them — an unreadable, unrecognized or
 * corrupt manifest, a directory whose emptiness could not be established, or a
 * ref that is not a directory at all, such as a symbolic link — and `failed`
 * counts expired sessions that could not be deleted — both are silent by design
 * everywhere except `result prune`, the command whose job is to report on the
 * store.
 */
export interface PruneOutcome {
  readonly removed: number;
  readonly failed: number;
  /**
   * Refs left in place because this version could not read them. Carried as
   * refs rather than a count because a count is not actionable: a retained
   * session is omitted from `result list` and only `result clear` removes one,
   * so naming it is the only way a user can find the file and decide what to do
   * with it.
   */
  readonly retainedRefs: readonly string[];
}

export function resultsRoot(saptoolsRoot?: string): string {
  return join(saptoolsRoot ?? join(homedir(), ".saptools"), "cf-hana", "results");
}

export function sessionDirectory(ref: string, saptoolsRoot?: string): string {
  return join(resultsRoot(saptoolsRoot), ref);
}

export function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export function isMissingPathError(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * A system error as `CODE: description`, without the `, syscall 'path'` tail
 * its message repeats: every message here names the path itself, with what was
 * being done to it.
 */
export function systemErrorText(error: unknown): string {
  const message = errorMessage(error);
  if (!(error instanceof Error) || !("syscall" in error) || typeof error.syscall !== "string") {
    return message;
  }
  const path = "path" in error && typeof error.path === "string" ? ` '${error.path}'` : "";
  const destination = "dest" in error && typeof error.dest === "string" ? ` -> '${error.dest}'` : "";
  const tail = `, ${error.syscall}${path}${destination}`;
  return message.endsWith(tail) ? message.slice(0, -tail.length) : message;
}

/**
 * Why a stored session could not be returned. The distinction is load-bearing:
 * prune may delete on `absent`, but must never delete on `unreadable` (a
 * transient EACCES or EIO leaves the data itself intact), on `unrecognized`
 * (JSON with a version this one does not know, which a newer cf-hana wrote) or
 * on `corrupt` (not JSON, or not what this version writes: a partial write
 * worth keeping for inspection). Collapsing them into one "missing" answer is
 * what used to make a nominally read-only `result list` destroy a saved query
 * result.
 */
export type ManifestFileRead =
  | ManifestRead
  | { readonly ok: false; readonly failure: "absent" }
  | { readonly ok: false; readonly failure: "unreadable"; readonly cause: string };

export async function readManifestFile(path: string): Promise<ManifestFileRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return isMissingPathError(error)
      ? { ok: false, failure: "absent" }
      : { ok: false, failure: "unreadable", cause: systemErrorText(error) };
  }
  return parseManifest(text);
}

/** A summary that can stand in for the manifest, none at all, or one that cannot be used. */
type SummaryRead =
  | { readonly kind: "valid"; readonly summary: StoredSummary }
  | { readonly kind: "absent" | "unusable" };

async function readSummaryFile(directory: string): Promise<SummaryRead> {
  let text: string;
  try {
    text = await readFile(join(directory, SUMMARY_FILE_NAME), "utf8");
  } catch (error) {
    return { kind: isMissingPathError(error) ? "absent" : "unusable" };
  }
  const summary = parseSummary(text);
  return summary === undefined ? { kind: "unusable" } : { kind: "valid", summary };
}

/**
 * A ref directory with no manifest at all is either a crashed save or a layout
 * this version does not know. An empty one is safe to reclaim; one holding other
 * files is retained, so that a manifest stored under a different name — by a
 * future release, or by a newer binary on the same machine — can never be
 * mistaken for garbage and deleted.
 */
export async function isEmptyDirectory(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length === 0;
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export interface RefEntry {
  readonly ref: string;
  /** False for a symbolic link, which is never followed, and for anything else that is not a directory. */
  readonly isDirectory: boolean;
}

/** Every entry named like a ref, whatever it is: a symbolic link or a file is reported rather than skipped. */
export async function listRefEntries(root: string): Promise<readonly RefEntry[]> {
  let entries: readonly Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return [];
    }
    throw new CfHanaError(
      "RESULT_UNREADABLE",
      `Could not list saved results in ${root}: ${systemErrorText(error)}`,
      { cause: error },
    );
  }
  return entries
    .filter((entry) => RESULT_REF_PATTERN.test(entry.name))
    .map((entry) => ({ ref: entry.name, isDirectory: entry.isDirectory() }));
}

/**
 * `full` is `result list` and `result prune`, which also check that each
 * summarized ref still has its manifest. `light` is the housekeeping every
 * other operation does first, by summaries alone: parsing every saved
 * manifest — up to 256 MiB each — is what made a one-row `result show` take
 * seconds. In both, a ref without a usable summary has its manifest read once
 * to learn its expiry, and is given a summary then.
 */
export type SweepMode = "full" | "light";

export interface SweepOptions {
  readonly saptoolsRoot?: string;
  readonly now?: () => Date;
}

export interface SweepOutcome extends PruneOutcome {
  readonly active: readonly ResultSessionSummary[];
}

type RefState =
  | { readonly kind: "active"; readonly summary: ResultSessionSummary }
  | { readonly kind: "expired" | "empty" | "retained" };

const EXPIRED: RefState = { kind: "expired" };
const EMPTY: RefState = { kind: "empty" };
const RETAINED: RefState = { kind: "retained" };

function listedSummary(ref: string, from: StoredSummary): ResultSessionSummary {
  return {
    ref,
    createdAt: from.createdAt,
    expiresAt: from.expiresAt,
    rowCount: from.rowCount,
    columnCount: from.columnCount,
    truncated: from.truncated,
  };
}

async function summaryState(
  ref: string,
  summary: StoredSummary,
  directory: string,
  now: number,
  mode: SweepMode,
): Promise<RefState> {
  if (Date.parse(summary.expiresAt) <= now) {
    return EXPIRED;
  }
  // The summary vouches for the manifest's expiry, not for the manifest: a
  // manifest deleted since is kept and reported, as `result show` reports it.
  if (mode === "full" && !(await isFile(join(directory, MANIFEST_FILE_NAME)))) {
    return RETAINED;
  }
  return { kind: "active", summary: listedSummary(ref, summary) };
}

/**
 * Give a ref read through its manifest the summary it lacks, so no later sweep
 * has to parse that manifest again. Best effort: a store this process cannot
 * write keeps working, at the cost of the parse.
 */
async function backfillSummary(directory: string, summary: StoredSummary): Promise<void> {
  const temporary = join(directory, `.${SUMMARY_FILE_NAME}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(summary)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, join(directory, SUMMARY_FILE_NAME));
  } catch {
    try {
      await rm(temporary, { force: true });
    } catch {
      // Nothing to report: the summary only saves a later parse.
    }
  }
}

async function manifestState(ref: string, directory: string, now: number): Promise<RefState> {
  const read = await readManifestFile(join(directory, MANIFEST_FILE_NAME));
  if (read.ok) {
    const expiry = resolveExpiryMillis(read.session);
    if (expiry === undefined) {
      // Readable, but this version cannot establish an expiry: retain it like any other
      // manifest this version cannot fully interpret, rather than deleting
      // rows it can actually read.
      return RETAINED;
    }
    if (expiry <= now) {
      return EXPIRED;
    }
    // The expiry in effect, which differs from `expiresAt` when that could not be read.
    const summary = { ...toStoredSummary(read.session), ref, expiresAt: new Date(expiry).toISOString() };
    await backfillSummary(directory, summary);
    return { kind: "active", summary: listedSummary(ref, summary) };
  }
  if (read.failure !== "absent") {
    return RETAINED;
  }
  return (await isEmptyDirectory(directory)) ? EMPTY : RETAINED;
}

async function inspectRef(entry: RefEntry, root: string, now: number, mode: SweepMode): Promise<RefState> {
  if (!entry.isDirectory) {
    return RETAINED;
  }
  const directory = join(root, entry.ref);
  const summary = await readSummaryFile(directory);
  if (summary.kind === "valid") {
    return await summaryState(entry.ref, summary.summary, directory, now, mode);
  }
  if (summary.kind === "absent" && (await isEmptyDirectory(directory))) {
    return EMPTY;
  }
  // A ref without a usable summary (saved before summaries existed) is read
  // once, by whichever command touches the store first, and given a summary;
  // deferring it to list and prune kept an expired one on disk past its TTL.
  return await manifestState(entry.ref, directory, now);
}

async function removeSessionDirectory(path: string): Promise<boolean> {
  try {
    await rm(path, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove what has expired, and say what is left. Refs are inspected one at a
 * time: a ref without a summary is read whole, and reading every one at once
 * is what held all of them in memory together.
 *
 * Deletion is per session rather than letting one failure abort the sweep: a
 * single undeletable directory used to fail every save, read and list outright,
 * because all three prune first.
 */
export async function sweep(options: SweepOptions, mode: SweepMode): Promise<SweepOutcome> {
  const root = resultsRoot(options.saptoolsRoot);
  const entries = await listRefEntries(root);
  const now = (options.now?.() ?? new Date()).getTime();
  let removed = 0;
  let failed = 0;
  const retainedRefs: string[] = [];
  const active: ResultSessionSummary[] = [];
  for (const entry of entries) {
    const state = await inspectRef(entry, root, now, mode);
    switch (state.kind) {
      case "active":
        active.push(state.summary);
        break;
      case "retained":
        retainedRefs.push(entry.ref);
        break;
      case "expired":
      case "empty":
        if (await removeSessionDirectory(join(root, entry.ref))) {
          removed += 1;
        } else {
          failed += 1;
        }
        break;
    }
  }
  return { removed, failed, retainedRefs, active };
}
