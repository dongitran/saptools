import type { OpenSearchClient } from "@saptools/core";

import { DEFAULT_PIT_KEEP_ALIVE } from "./config.js";

export interface PitPage<TSource> {
  readonly hits: readonly { readonly id: string; readonly source: TSource }[];
  readonly totalHits: number;
  readonly truncated: boolean;
}

export interface NewestHitsOptions {
  readonly pageSize: number;
  readonly maxTotal: number;
  /**
   * Ask OpenSearch for only these `_source` fields. A full `logs-cfsyslog-*`
   * document is several times larger than what a log row is built from, and
   * moving it through the Dashboards console proxy, not the search on the
   * cluster, is most of what a page costs (verified live).
   */
  readonly sourceIncludes?: readonly string[];
  readonly keepAlive?: string;
}

const SORT_TIEBREAKER = [{ "@timestamp": "desc" }, { _doc: "asc" }] as const;

interface ParsedPage<TSource> {
  readonly hits: readonly { readonly id: string; readonly source: TSource }[];
  readonly rawCount: number;
  readonly total: number | undefined;
  readonly lastSort: readonly unknown[] | undefined;
  readonly pitId: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sourceFilter(sourceIncludes: readonly string[] | undefined): Record<string, unknown> {
  return sourceIncludes === undefined ? {} : { _source: { includes: [...sourceIncludes] } };
}

function parsePage<TSource>(response: unknown, description: string): ParsedPage<TSource> {
  if (!isRecord(response)) {
    throw new Error(`OpenSearch returned an unexpected response shape for ${description}`);
  }
  const hitsRecord = isRecord(response["hits"]) ? response["hits"] : undefined;
  const rawHitsValue: unknown = hitsRecord?.["hits"];
  const rawHits: readonly unknown[] = Array.isArray(rawHitsValue) ? rawHitsValue : [];
  const hits: { id: string; source: TSource }[] = [];
  for (const raw of rawHits) {
    if (isRecord(raw) && typeof raw["_id"] === "string") {
      hits.push({ id: raw["_id"], source: raw["_source"] as TSource });
    }
  }
  const total = hitsRecord?.["total"];
  const last = rawHits[rawHits.length - 1];
  const lastSort = isRecord(last) && Array.isArray(last["sort"]) ? last["sort"] : undefined;
  const pitId = response["pit_id"];
  return {
    hits,
    rawCount: rawHits.length,
    total: isRecord(total) && typeof total["value"] === "number" ? total["value"] : undefined,
    lastSort,
    pitId: typeof pitId === "string" && pitId.length > 0 ? pitId : undefined,
  };
}

async function openPit(client: OpenSearchClient, index: string, keepAlive: string): Promise<string> {
  const response = await client.raw(`${index}/_search/point_in_time?keep_alive=${encodeURIComponent(keepAlive)}`, "POST");
  const pitId = isRecord(response) ? response["pit_id"] : undefined;
  if (typeof pitId !== "string" || pitId.length === 0) {
    throw new Error(`OpenSearch did not return a pit_id when opening a Point-in-Time search on ${index}`);
  }
  return pitId;
}

async function closePit(client: OpenSearchClient, pitId: string): Promise<void> {
  try {
    await client.raw("_search/point_in_time", "DELETE", { pit_id: [pitId] });
  } catch {
    // Best effort: an unclosed PIT expires on its own after keep_alive elapses; a failed close must not fail the caller's query.
  }
}

async function pitPages<TSource>(client: OpenSearchClient, index: string, query: Record<string, unknown>, options: NewestHitsOptions): Promise<PitPage<TSource>> {
  const keepAlive = options.keepAlive ?? DEFAULT_PIT_KEEP_ALIVE;
  const pitId = await openPit(client, index, keepAlive);
  try {
    const hits: { id: string; source: TSource }[] = [];
    let currentPitId = pitId;
    let searchAfter: readonly unknown[] | undefined;
    let totalHits = 0;

    for (;;) {
      // The last page asks only for what is still needed, never a full page through the proxy.
      const size = Math.min(options.pageSize, options.maxTotal - hits.length);
      const response = await client.raw("_search", "POST", {
        size,
        query,
        pit: { id: currentPitId, keep_alive: keepAlive },
        sort: SORT_TIEBREAKER,
        track_total_hits: true,
        ...sourceFilter(options.sourceIncludes),
        ...(searchAfter === undefined ? {} : { search_after: searchAfter }),
      });
      const page = parsePage<TSource>(response, "a Point-in-Time search");
      currentPitId = page.pitId ?? currentPitId;
      totalHits = page.total ?? totalHits;
      hits.push(...page.hits);

      // Reaching `maxTotal` exactly at the last match is not a truncation. The
      // slice only guards against a server returning more hits than asked for.
      if (hits.length >= options.maxTotal) {
        return { hits: hits.slice(0, options.maxTotal), totalHits, truncated: Math.max(totalHits, hits.length) > options.maxTotal };
      }
      // The exact total is known (track_total_hits), so once every match is in
      // there is no point asking for a page that can only come back empty.
      const allFetched = page.total !== undefined && hits.length >= totalHits;
      if (allFetched || page.rawCount < size || page.lastSort === undefined) {
        return { hits, totalHits, truncated: hits.length < totalHits };
      }
      searchAfter = page.lastSort;
    }
  } finally {
    await closePit(client, pitId);
  }
}

/**
 * Fetch up to `maxTotal` hits for `query` against `index`, newest first,
 * using Point-in-Time + `search_after` — see the design doc for why
 * `@saptools/core`'s `searchAfterAll` cannot be reused for this index. The
 * PIT is always closed, including on error.
 */
export async function pitSearchAll<TSource>(
  client: OpenSearchClient,
  index: string,
  query: Record<string, unknown>,
  pageSize: number,
  maxTotal: number,
  keepAlive: string = DEFAULT_PIT_KEEP_ALIVE,
): Promise<PitPage<TSource>> {
  return await pitPages<TSource>(client, index, query, { pageSize, maxTotal, keepAlive });
}

/**
 * Up to `maxTotal` hits, newest first. When they fit in one page, a single
 * plain `_search` answers it: one request already sees one consistent
 * snapshot per shard, so a Point-in-Time adds only its own open and close
 * round trips, which through the console proxy cost several times the
 * search itself (verified live). Larger fetches page through
 * {@link pitSearchAll}'s Point-in-Time, which keeps each response bounded
 * to `pageSize` hits.
 */
export async function fetchNewestHits<TSource>(
  client: OpenSearchClient,
  index: string,
  query: Record<string, unknown>,
  options: NewestHitsOptions,
): Promise<PitPage<TSource>> {
  if (options.maxTotal > options.pageSize) {
    return await pitPages<TSource>(client, index, query, options);
  }
  const response = await client.raw(`${index}/_search`, "GET", {
    size: options.maxTotal,
    query,
    sort: SORT_TIEBREAKER,
    track_total_hits: true,
    ...sourceFilter(options.sourceIncludes),
  });
  const page = parsePage<TSource>(response, `a search on ${index}`);
  const totalHits = page.total ?? page.hits.length;
  return { hits: page.hits, totalHits, truncated: totalHits > page.hits.length };
}
