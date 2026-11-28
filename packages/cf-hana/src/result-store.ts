import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  CLI_NAME,
  DEFAULT_CELL_LIMIT,
  DEFAULT_RESULT_TTL_MINUTES,
  MAX_RESULT_STORE_BYTES,
  MAX_RESULT_TTL_MINUTES,
} from "./config.js";
import { CfHanaError, errorMessage } from "./errors.js";
import { decodeResult, encodeResult, resolveExpiryMillis, toStoredSummary } from "./result-manifest.js";
import type { StoredResultSession } from "./result-manifest.js";
import {
  MANIFEST_FILE_NAME,
  RESULT_REF_PATTERN,
  SUMMARY_FILE_NAME,
  errnoCode,
  isEmptyDirectory,
  isMissingPathError,
  listRefEntries,
  readManifestFile,
  resultsRoot,
  sessionDirectory,
  sweep,
  systemErrorText,
} from "./result-store-files.js";
import type { ManifestFileRead, PruneOutcome, ResultSessionSummary } from "./result-store-files.js";
import type { HanaClientInfo, QueryResult } from "./types.js";

export type { PruneOutcome, ResultSessionSummary } from "./result-store-files.js";

const EXAMPLE_REF = "q7f3a9c2b";
const KIB = 1024;
const MIB = 1024 * KIB;

export interface CreateResultSessionInput {
  readonly result: QueryResult;
  readonly info: HanaClientInfo;
  readonly ttlMinutes?: number;
  /** The `--cell-limit` of the compact output the result was saved from; `DEFAULT_CELL_LIMIT` when omitted. */
  readonly cellLimit?: number;
}

export interface ResultStoreOptions {
  readonly saptoolsRoot?: string;
  readonly now?: () => Date;
  readonly ref?: string;
  readonly maxBytes?: number;
}

export interface ResultSession {
  readonly ref: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly ttlMinutes: number;
  /**
   * The cell limit of the compact output the result was saved from, so its
   * compacted cells can be counted again exactly; `DEFAULT_CELL_LIMIT` for a
   * session that did not record one.
   */
  readonly cellLimit: number;
  readonly info: HanaClientInfo;
  readonly result: QueryResult;
  readonly directory: string;
  readonly path: string;
}

/**
 * Why a save did not happen: the result is over the storage limit, the store
 * could not be written, or the result cannot be saved as it is (two columns of
 * one name). An explicit `--save` of the same result fails the same way.
 */
export type ResultSaveFailureReason = "too-large" | "storage" | "invalid";

export type ResultSaveAttempt =
  | { readonly saved: true; readonly session: ResultSession }
  | {
      readonly saved: false;
      readonly reason: ResultSaveFailureReason;
      /**
       * Why, worded to follow "not saved: ", for example "it needs 300.0 MiB
       * (314572800 bytes) and the storage limit is 256.0 MiB (268435456 bytes);
       * save fewer rows or columns".
       */
      readonly message: string;
    };

export interface ResultRemovalFailure {
  readonly ref: string;
  readonly path: string;
  /** The system error, such as `EACCES: permission denied`. */
  readonly message: string;
}

export interface ClearOutcome {
  readonly removed: number;
  readonly failures: readonly ResultRemovalFailure[];
}

/** A save that failed for a reason the caller can name; `message` keeps the "Could not save the result" frame. */
class ResultSaveError extends CfHanaError {
  readonly reason: Exclude<ResultSaveFailureReason, "invalid">;
  readonly detail: string;

  constructor(reason: Exclude<ResultSaveFailureReason, "invalid">, detail: string, cause?: unknown) {
    super("CONFIG", `Could not save the result: ${detail}`, { cause });
    this.name = "ResultSaveError";
    this.reason = reason;
    this.detail = detail;
  }
}

function manifestPath(ref: string, saptoolsRoot?: string): string {
  return join(sessionDirectory(ref, saptoolsRoot), MANIFEST_FILE_NAME);
}

function resolveRef(value: string | undefined): string {
  const ref = value ?? `q${randomBytes(4).toString("hex")}`;
  if (!RESULT_REF_PATTERN.test(ref)) {
    throw new CfHanaError(
      "CONFIG",
      `Invalid saved result ref ${JSON.stringify(ref)}: expected q followed by 8 lowercase hex digits, ` +
        `such as ${EXAMPLE_REF}, or the ref=${EXAMPLE_REF} line that --save prints`,
    );
  }
  return ref;
}

function resolveTtl(value: number | undefined): number {
  const ttl = value ?? DEFAULT_RESULT_TTL_MINUTES;
  if (!Number.isSafeInteger(ttl) || ttl <= 0) {
    throw new CfHanaError("CONFIG", "Result TTL must be a positive safe integer");
  }
  if (ttl > MAX_RESULT_TTL_MINUTES) {
    throw new CfHanaError(
      "CONFIG",
      `Result TTL must be at most ${String(MAX_RESULT_TTL_MINUTES)} minutes (365 days)`,
    );
  }
  return ttl;
}

function isCellLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function resolveCellLimit(value: number | undefined): number {
  const cellLimit = value ?? DEFAULT_CELL_LIMIT;
  if (!isCellLimit(cellLimit)) {
    throw new CfHanaError("CONFIG", "Saved result cell limit must be a positive safe integer");
  }
  return cellLimit;
}

function toStoredSession(
  input: CreateResultSessionInput,
  ref: string,
  now: Date,
): StoredResultSession {
  const ttlMinutes = resolveTtl(input.ttlMinutes);
  const cellLimit = resolveCellLimit(input.cellLimit);
  return {
    version: 1,
    ref,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMinutes * 60_000).toISOString(),
    ttlMinutes,
    cellLimit,
    info: input.info,
    result: encodeResult(input.result),
  };
}

/** A size as it reads best: bytes below 1 KiB, else KiB or MiB with the exact byte count. */
function byteSize(bytes: number): string {
  if (bytes < KIB) {
    return `${String(bytes)} bytes`;
  }
  const [amount, unit] = bytes < MIB ? [bytes / KIB, "KiB"] : [bytes / MIB, "MiB"];
  return `${amount.toFixed(1)} ${unit} (${String(bytes)} bytes)`;
}

function serializeWithinLimit(stored: StoredResultSession, maxBytes: number): string {
  const remedy = "save fewer rows or columns";
  let serialized: string;
  try {
    serialized = `${JSON.stringify(stored)}\n`;
  } catch (error) {
    // V8 refuses to build a string past about 512 MiB, far over any limit.
    if (error instanceof RangeError) {
      throw new ResultSaveError(
        "too-large",
        `it is too large to write out, and the storage limit is ${byteSize(maxBytes)}; ${remedy}`,
        error,
      );
    }
    throw error;
  }
  const bytes = Buffer.byteLength(serialized);
  if (bytes > maxBytes) {
    throw new ResultSaveError(
      "too-large",
      `it needs ${byteSize(bytes)} and the storage limit is ${byteSize(maxBytes)}; ${remedy}`,
    );
  }
  return serialized;
}

async function storeStep(action: string, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (error) {
    throw new ResultSaveError("storage", `could not ${action}: ${systemErrorText(error)}`, error);
  }
}

async function createStoreDirectory(root: string): Promise<void> {
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
  } catch (error) {
    const why = errnoCode(error) === "EEXIST" ? "it exists and is not a directory" : systemErrorText(error);
    throw new ResultSaveError("storage", `could not create the result store directory ${root}: ${why}`, error);
  }
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    // The save already failed, and that failure is the one worth reporting.
  }
}

/**
 * Both files are written into a temporary directory renamed into place, so a
 * ref appears with its manifest and its summary or not at all.
 */
async function writeSessionDirectory(
  ref: string,
  manifest: string,
  summary: string,
  saptoolsRoot?: string,
): Promise<void> {
  const root = resultsRoot(saptoolsRoot);
  const finalDirectory = sessionDirectory(ref, saptoolsRoot);
  const tempDirectory = `${finalDirectory}.tmp-${process.pid.toString()}`;
  const writePrivate = (name: string, text: string): Promise<void> =>
    writeFile(join(tempDirectory, name), text, { encoding: "utf8", mode: 0o600 });
  await createStoreDirectory(root);
  await storeStep(`remove the leftover temporary directory ${tempDirectory}`, () =>
    rm(tempDirectory, { recursive: true, force: true }),
  );
  await storeStep(`create the temporary directory ${tempDirectory}`, () => mkdir(tempDirectory, { mode: 0o700 }));
  try {
    await storeStep(`write ${MANIFEST_FILE_NAME} in ${tempDirectory}`, () => writePrivate(MANIFEST_FILE_NAME, manifest));
    await storeStep(`write ${SUMMARY_FILE_NAME} in ${tempDirectory}`, () => writePrivate(SUMMARY_FILE_NAME, summary));
    await storeStep(`move ${tempDirectory} to ${finalDirectory}`, () => rename(tempDirectory, finalDirectory));
  } catch (error) {
    await removeQuietly(tempDirectory);
    throw error;
  }
}

function notFoundError(ref: string): CfHanaError {
  return new CfHanaError(
    "QUERY",
    `Saved result "${ref}" not found or expired; list the saved results with: ${CLI_NAME} result list`,
  );
}

/** For a ref that is not a directory holding a manifest: what prune reports as left in place. */
function leftInPlaceError(ref: string, why: string): CfHanaError {
  return new CfHanaError("RESULT_UNREADABLE", `Saved result "${ref}" is unreadable or corrupt: ${why}. It has been left in place.`);
}

function unrecognizedError(ref: string, path: string): CfHanaError {
  return new CfHanaError(
    "RESULT_UNREADABLE",
    `Saved result "${ref}" is not in a format this version of cf-hana understands. ` +
      `It has been left in place at ${path} — a newer cf-hana may be able to read it.`,
  );
}

async function manifestFailureError(
  ref: string,
  directory: string,
  read: Exclude<ManifestFileRead, { readonly ok: true }>,
): Promise<CfHanaError> {
  const path = join(directory, MANIFEST_FILE_NAME);
  switch (read.failure) {
    case "absent":
      // An empty directory is what prune reclaims, so it reads as gone; anything else is what prune keeps.
      return (await isEmptyDirectory(directory))
        ? notFoundError(ref)
        : leftInPlaceError(ref, `${directory} has no ${MANIFEST_FILE_NAME}`);
    case "unreadable":
      return new CfHanaError(
        "RESULT_UNREADABLE",
        `Saved result "${ref}" exists but could not be read (${read.cause}); check permissions on ${path}`,
      );
    case "unrecognized":
      return unrecognizedError(ref, path);
    case "corrupt":
      return new CfHanaError(
        "RESULT_UNREADABLE",
        `Saved result "${ref}" is unreadable or corrupt. It has been left in place at ${path}.`,
      );
  }
}

/** A ref is read only through a real directory: a symbolic link is never followed, here or by prune. */
async function assertSessionDirectory(ref: string, directory: string): Promise<void> {
  let entry: Stats;
  try {
    entry = await lstat(directory);
  } catch (error) {
    if (isMissingPathError(error)) {
      throw notFoundError(ref);
    }
    throw new CfHanaError(
      "RESULT_UNREADABLE",
      `Saved result "${ref}" could not be read (${systemErrorText(error)}); check permissions on ${directory}`,
      { cause: error },
    );
  }
  if (entry.isSymbolicLink()) {
    throw leftInPlaceError(ref, `${directory} is a symbolic link, which ${CLI_NAME} does not follow`);
  }
  if (!entry.isDirectory()) {
    throw leftInPlaceError(ref, `${directory} is not a directory`);
  }
}

/**
 * `ref` is the directory name, not `stored.ref`. The two can disagree — only
 * the directory name is addressable, so deriving `directory`/`path` from the
 * manifest's own copy pointed them at a location that may not exist.
 *
 * `expiresAt` is the expiry in effect, which differs from the stored one when
 * that could not be read and was derived from `createdAt` and `ttlMinutes`.
 */
function toSession(
  stored: StoredResultSession,
  ref: string,
  expiryMillis: number,
  saptoolsRoot?: string,
): ResultSession {
  return {
    ...stored,
    ref,
    expiresAt: new Date(expiryMillis).toISOString(),
    cellLimit: isCellLimit(stored.cellLimit) ? stored.cellLimit : DEFAULT_CELL_LIMIT,
    result: decodeResult(stored.result),
    directory: sessionDirectory(ref, saptoolsRoot),
    path: manifestPath(ref, saptoolsRoot),
  };
}

/**
 * Housekeeping prune for the operations that are not *about* pruning. It goes
 * by summaries alone, so it never parses a manifest, and it swallows its own
 * failure on purpose: a results directory that cannot be listed must not stop
 * the user from saving or reading a session that is perfectly intact.
 * `result prune` calls the throwing form and reports what it found, so a broken
 * store stays diagnosable on demand.
 */
async function pruneBestEffort(options: ResultStoreOptions): Promise<void> {
  try {
    await sweep(options, "light");
  } catch {
    // Intentionally ignored; see the doc comment.
  }
}

/** Save one exact CLI SELECT result and return its temporary ref. */
export async function createResultSession(
  input: CreateResultSessionInput,
  options: ResultStoreOptions = {},
): Promise<ResultSession> {
  // Built and measured first, so a result that cannot be saved is refused before the store is touched.
  const ref = resolveRef(options.ref);
  const stored = toStoredSession(input, ref, options.now?.() ?? new Date());
  const manifest = serializeWithinLimit(stored, options.maxBytes ?? MAX_RESULT_STORE_BYTES);
  await pruneBestEffort(options);
  const summary = `${JSON.stringify(toStoredSummary(stored))}\n`;
  await writeSessionDirectory(ref, manifest, summary, options.saptoolsRoot);
  return toSession(stored, ref, Date.parse(stored.expiresAt), options.saptoolsRoot);
}

/**
 * Attempt an advisory result save without turning a successful query into a
 * failure, and say why one did not happen.
 */
export async function tryCreateResultSession(
  input: CreateResultSessionInput,
  options: ResultStoreOptions = {},
): Promise<ResultSaveAttempt> {
  try {
    return { saved: true, session: await createResultSession(input, options) };
  } catch (error) {
    return error instanceof ResultSaveError
      ? { saved: false, reason: error.reason, message: error.detail }
      : { saved: false, reason: "invalid", message: errorMessage(error) };
  }
}

/** Read one active saved result by ref, parsing no manifest but its own. */
export async function readResultSession(
  ref: string,
  options: ResultStoreOptions = {},
): Promise<ResultSession> {
  const resolvedRef = resolveRef(ref);
  await pruneBestEffort(options);
  const directory = sessionDirectory(resolvedRef, options.saptoolsRoot);
  await assertSessionDirectory(resolvedRef, directory);
  const read = await readManifestFile(join(directory, MANIFEST_FILE_NAME));
  if (!read.ok) {
    throw await manifestFailureError(resolvedRef, directory, read);
  }
  // Enforce the TTL here rather than trusting the prune above to have done it.
  // That prune is best-effort, so an expired session in a directory that cannot
  // be unlinked would otherwise still read back indefinitely.
  const now = (options.now?.() ?? new Date()).getTime();
  const expiry = resolveExpiryMillis(read.session);
  if (expiry === undefined) {
    // Readable rows, but no expiry this version can establish — the same
    // disposition prune gives it: reported, never served, never deleted.
    throw unrecognizedError(resolvedRef, join(directory, MANIFEST_FILE_NAME));
  }
  if (expiry <= now) {
    throw notFoundError(resolvedRef);
  }
  return toSession(read.session, resolvedRef, expiry, options.saptoolsRoot);
}

/** An unreadable creation time sorts last; ties go by ref, so the order never depends on the file system. */
function createdMillis(summary: ResultSessionSummary): number {
  const millis = Date.parse(summary.createdAt);
  return Number.isFinite(millis) ? millis : Number.NEGATIVE_INFINITY;
}

function newestFirst(left: ResultSessionSummary, right: ResultSessionSummary): number {
  const leftMillis = createdMillis(left);
  const rightMillis = createdMillis(right);
  if (leftMillis !== rightMillis) {
    return leftMillis < rightMillis ? 1 : -1;
  }
  return left.ref.localeCompare(right.ref);
}

/**
 * List active saved results, newest first, from their summaries. A ref saved
 * without one has its manifest read once, by the same sweep that prunes.
 */
export async function listResultSessions(
  options: ResultStoreOptions = {},
): Promise<readonly ResultSessionSummary[]> {
  const { active } = await sweep(options, "full");
  return [...active].sort(newestFirst);
}

/**
 * Remove expired saved result sessions.
 *
 * Only expired sessions and empty ref directories are removed. A manifest that
 * cannot be read or recognized, and a ref that is not a directory, is counted
 * in `retained` and left exactly where it is; deleting those was how a
 * downgrade, a stale global install or a momentary permission error silently
 * destroyed a saved query result.
 */
export async function pruneResultSessions(options: ResultStoreOptions = {}): Promise<PruneOutcome> {
  const { removed, failed, retainedRefs } = await sweep(options, "full");
  return { removed, failed, retainedRefs };
}

/**
 * Remove every saved result session, each on its own, so one that cannot be
 * removed is reported without stopping the rest. A ref that is a symbolic link
 * loses the link only: `rm` never follows one.
 */
export async function clearResultSessions(options: ResultStoreOptions = {}): Promise<ClearOutcome> {
  const root = resultsRoot(options.saptoolsRoot);
  const entries = await listRefEntries(root);
  let removed = 0;
  const failures: ResultRemovalFailure[] = [];
  for (const entry of entries) {
    const path = join(root, entry.ref);
    try {
      await rm(path, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      failures.push({ ref: entry.ref, path, message: systemErrorText(error) });
    }
  }
  return { removed, failures };
}
