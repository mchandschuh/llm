import type { RunRecord } from './run-record.js';

/** @see schemas/cache-reuse/v1/cache-reuse.schema.json */
export const CACHE_REUSE_SCHEMA = 'https://schemas.handschuh.dev/llm/cache-reuse/v1' as const;

/** The cache reads against the input tokens of the runs of one request and variant. */
export interface CacheReuseGroup {
  /** The `requestName` of the runs; null for the runs without one. */
  readonly request: string | null;
  /** The `variant.digest` of the runs; null for the runs without a variant. */
  readonly variant: string | null;
  readonly runs: number;
  /** The runs that report `usage.inputTokens` and `usage.cacheReadTokens` and are not marked `aggregatesChildRuns`. */
  readonly measuredRuns: number;
  /** `usage.inputTokens` summed over the measured runs. */
  readonly inputTokens: number;
  /** `usage.cacheReadTokens` summed over the measured runs. */
  readonly cacheReadTokens: number;
  /** `cacheReadTokens` divided by `inputTokens`; null when `inputTokens` is 0. */
  readonly cacheReadPerInputToken: number | null;
}

/** A cache-reuse/v1 document. */
export interface CacheReuse {
  readonly schema: typeof CACHE_REUSE_SCHEMA;
  readonly groups: readonly CacheReuseGroup[];
}

interface Totals {
  readonly request: string | null;
  readonly variant: string | null;
  runs: number;
  measuredRuns: number;
  inputTokens: number;
  cacheReadTokens: number;
}

/** Ascending code-unit order, null last. */
function compareKeys(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
}

/**
 * The cache-reuse/v1 report of the run records: one group for each pair of request name and variant digest, ordered by
 * request and then by variant. The token counts are the ones the records hold.
 */
export function reportCacheReuse(runs: readonly RunRecord[]): CacheReuse {
  const totals = new Map<string, Totals>();
  for (const run of runs) {
    const request = run.requestName ?? null;
    const variant = run.variant?.digest ?? null;
    const key = JSON.stringify([request, variant]);
    let group = totals.get(key);
    if (group === undefined) {
      group = { request, variant, runs: 0, measuredRuns: 0, inputTokens: 0, cacheReadTokens: 0 };
      totals.set(key, group);
    }
    group.runs += 1;
    const { inputTokens, cacheReadTokens } = run.usage;
    // The counts of a record that aggregates child runs are the sums of records that are counted themselves.
    if (run.aggregatesChildRuns === true || inputTokens === undefined || cacheReadTokens === undefined) continue;
    group.measuredRuns += 1;
    group.inputTokens += inputTokens;
    group.cacheReadTokens += cacheReadTokens;
  }
  const groups = [...totals.values()]
    .sort((left, right) => compareKeys(left.request, right.request) || compareKeys(left.variant, right.variant))
    .map((group) => ({ ...group, cacheReadPerInputToken: group.inputTokens === 0 ? null : group.cacheReadTokens / group.inputTokens }));
  return { schema: CACHE_REUSE_SCHEMA, groups };
}
