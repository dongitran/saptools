import { CLI_NAME } from "./config.js";
import type { CompactCsv, CompactedCell } from "./format.js";
import { createResultSession, tryCreateResultSession } from "./result-store.js";
import type { ResultSession } from "./result-store.js";
import type { HanaClientInfo, QueryResult } from "./types.js";

/** The `query` options that decide whether compact output keeps the exact rows. */
export interface CompactSaveOptions {
  readonly save: boolean;
  readonly autoSave: boolean;
  readonly resultTtlMinutes?: number;
}

export interface CompactSave {
  readonly session: ResultSession | undefined;
  /** Why an automatic save was attempted and failed; the hint must not then suggest --save. */
  readonly failure: string | undefined;
}

/**
 * Save the exact rows when `--save` asks for it (printing the `ref=` line
 * first), or automatically when compact output did not show every cell.
 */
export async function persistCompactResult(
  result: QueryResult,
  info: HanaClientInfo,
  opts: CompactSaveOptions,
  compact: { readonly truncatedCells: number; readonly cellLimit: number },
): Promise<CompactSave> {
  const { truncatedCells, cellLimit } = compact;
  const input = {
    result,
    info,
    cellLimit,
    ...(opts.resultTtlMinutes === undefined ? {} : { ttlMinutes: opts.resultTtlMinutes }),
  };
  if (opts.save) {
    const session = await createResultSession(input);
    process.stdout.write(`ref=${session.ref}\n`);
    return { session, failure: undefined };
  }
  if (!opts.autoSave || truncatedCells === 0) {
    return { session: undefined, failure: undefined };
  }
  const attempt = await tryCreateResultSession(input);
  return attempt.saved
    ? { session: attempt.session, failure: undefined }
    : { session: undefined, failure: attempt.message };
}

/** What compacting did to the cells: cut them, flattened their line breaks and tabs, or both. */
function compactionKind(cells: readonly CompactedCell[]): string {
  const cut = cells.some((cell) => cell.preview.truncated);
  const flattened = cells.some((cell) => cell.preview.flattened);
  if (!flattened) {
    return "";
  }
  return cut
    ? " (cut, or with line breaks or tabs shown as spaces)"
    : " (line breaks or tabs shown as spaces)";
}

/** The stderr note after compact output that did not show every cell exactly. */
export function printCompactionHint(compact: CompactCsv, save: CompactSave, explicitlySaved: boolean): void {
  // A larger cell limit only helps a cell that was cut, never a flattened one.
  const anyCut = compact.compactedCells.some((cell) => cell.preview.truncated);
  const prefix =
    `${CLI_NAME}: compacted ${String(compact.truncatedCells)} cell(s)` +
    `${compactionKind(compact.compactedCells)};`;
  const { session } = save;
  if (session === undefined && save.failure !== undefined) {
    // --save would fail for the same reason, so it is not suggested.
    process.stderr.write(
      `${prefix} exact values were not saved: ${save.failure}` +
        `${anyCut ? "; increase --cell-limit to show more of each cell" : ""}\n`,
    );
    return;
  }
  if (session === undefined) {
    process.stderr.write(`${prefix} rerun with --save${anyCut ? " or increase --cell-limit" : ""}\n`);
    return;
  }
  const saved = explicitlySaved ? "" : ` exact values auto-saved as ${session.ref};`;
  process.stderr.write(
    `${prefix}${saved} read a cell with ` +
      `'${CLI_NAME} result show ${session.ref} --row <r> --column <c> --length <n>'` +
      `${anyCut ? ", " : " or "}write one exactly with ` +
      `'${CLI_NAME} result export ${session.ref} --row <r> --column <c> --output <file>'` +
      `${anyCut ? ", or increase --cell-limit" : ""}\n`,
  );
}
