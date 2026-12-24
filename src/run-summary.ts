import type { RunRecord } from './run-record.js';
import type { Signal } from './signal.js';

/** @see schemas/run-summary/v2/run-summary.schema.json */
export const RUN_SUMMARY_SCHEMA = 'https://schemas.handschuh.dev/llm/run-summary/v2' as const;

/** What the runs of a summary are grouped by: a request name, a variant digest, a model, a provider, an operation ID, or one tag key. */
export type RunSummaryGrouping = 'request' | 'variant' | 'model' | 'provider' | 'operation' | `tag:${string}`;

/**
 * The sum of a token usage member over the runs that report it, and its mean over those runs; null when none does. A run
 * whose record is marked `aggregatesChildRuns` is not counted.
 */
export interface RunSummaryTokenTotal {
  readonly sum: number;
  readonly mean: number | null;
}

/** The signals of one metric recorded for the runs of a group. */
export interface RunSummaryMetric {
  /** The number of signals of the metric. */
  readonly count: number;
  readonly mean: number;
  readonly min: number;
  readonly max: number;
  /** The runs of the group with at least one such signal, divided by the runs of the group. */
  readonly runShare: number;
}

/** The summary of the runs of one group. */
export interface RunSummaryGroup {
  /** The value the runs share, or null for the runs that have none. */
  readonly key: string | null;
  readonly runs: number;
  /** The runs whose status is not `success`. */
  readonly failures: number;
  readonly failureRate: number;
  readonly tokens: {
    readonly input: RunSummaryTokenTotal;
    readonly output: RunSummaryTokenTotal;
    readonly cacheRead: RunSummaryTokenTotal;
    readonly cacheWrite: RunSummaryTokenTotal;
  };
  readonly cost: {
    /** The reported cost summed per currency, without the records marked `aggregatesChildRuns`. */
    readonly sums: Readonly<Record<string, number>>;
    /** The runs whose cost source is `unknown`, without the records marked `aggregatesChildRuns`. */
    readonly unknownRuns: number;
  };
  /** Nearest-rank percentiles of the run durations. */
  readonly latencyMs: { readonly p50: number; readonly p90: number; readonly p99: number };
  /** One entry for each metric of the signals recorded for the runs of the group, by metric name in ascending code-unit order. */
  readonly metrics: Readonly<Record<string, RunSummaryMetric>>;
}

/**
 * The summary of a list of runs by a grouping.
 * @see schemas/run-summary/v2/run-summary.schema.json
 */
export interface RunSummary {
  readonly schema: typeof RUN_SUMMARY_SCHEMA;
  readonly by: RunSummaryGrouping;
  readonly groups: readonly RunSummaryGroup[];
}

/**
 * The nearest-rank `p`-th percentile (0 < p <= 100) of `values`, given in any order: with the values sorted ascending, the
 * value at the 1-based rank `ceil(p * n / 100)`. Null for an empty list. `values` is not changed.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p * sorted.length) / 100)));
  return sorted[rank - 1]!;
}

/** `count` divided by `total`; null when `total` is 0. */
export function rate(count: number, total: number): number | null {
  return total === 0 ? null : count / total;
}

function keyOf(record: RunRecord, by: RunSummaryGrouping): string | null {
  if (by === 'request') return record.requestName ?? null;
  if (by === 'variant') return record.variant?.digest ?? null;
  if (by === 'model') return record.model;
  if (by === 'provider') return record.provider;
  if (by === 'operation') return record.operationId ?? null;
  const tag = by.slice('tag:'.length);
  return Object.prototype.hasOwnProperty.call(record.tags, tag) ? record.tags[tag]! : null;
}

function tokenTotal(values: readonly (number | undefined)[]): RunSummaryTokenTotal {
  const reported = values.filter((value): value is number => value !== undefined);
  const sum = reported.reduce((total, value) => total + value, 0);
  return { sum, mean: reported.length === 0 ? null : sum / reported.length };
}

function metricsOf(records: readonly RunRecord[], signals: readonly Signal[]): Readonly<Record<string, RunSummaryMetric>> {
  const runIds = new Set(records.map((record) => record.runId));
  const byMetric = new Map<string, { readonly values: number[]; readonly runs: Set<string> }>();
  for (const signal of signals) {
    if (!runIds.has(signal.runId)) continue;
    const entry = byMetric.get(signal.metric) ?? { values: [], runs: new Set<string>() };
    entry.values.push(signal.value);
    entry.runs.add(signal.runId);
    byMetric.set(signal.metric, entry);
  }
  const names = [...byMetric.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return Object.fromEntries(names.map((name) => {
    const { values, runs } = byMetric.get(name)!;
    return [name, {
      count: values.length,
      mean: values.reduce((total, value) => total + value, 0) / values.length,
      // Two values at a time: a metric can have more values than a call can take as arguments.
      min: values.reduce((smallest, value) => Math.min(smallest, value)),
      max: values.reduce((largest, value) => Math.max(largest, value)),
      runShare: rate(runs.size, runIds.size)!,
    }];
  }));
}

function summarizeGroup(key: string | null, records: readonly RunRecord[], signals: readonly Signal[]): RunSummaryGroup {
  const failures = records.filter((record) => record.status !== 'success').length;
  // A record marked `aggregatesChildRuns` (an agent run's own) repeats the tokens and cost of its child runs' records.
  const spending = records.filter((record) => record.aggregatesChildRuns !== true);
  const sums = new Map<string, number>();
  for (const record of spending) {
    if (record.cost.source === 'reported') sums.set(record.cost.currency, (sums.get(record.cost.currency) ?? 0) + record.cost.amount);
  }
  const durations = records.map((record) => record.durationMs);
  return {
    key,
    runs: records.length,
    failures,
    failureRate: rate(failures, records.length)!,
    tokens: {
      input: tokenTotal(spending.map((record) => record.usage.inputTokens)),
      output: tokenTotal(spending.map((record) => record.usage.outputTokens)),
      cacheRead: tokenTotal(spending.map((record) => record.usage.cacheReadTokens)),
      cacheWrite: tokenTotal(spending.map((record) => record.usage.cacheWriteTokens)),
    },
    cost: {
      sums: Object.fromEntries([...sums].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))),
      unknownRuns: spending.filter((record) => record.cost.source === 'unknown').length,
    },
    latencyMs: { p50: percentile(durations, 50)!, p90: percentile(durations, 90)!, p99: percentile(durations, 99)! },
    metrics: metricsOf(records, signals),
  };
}

/**
 * Group `records` by `by` and summarize each group: its run count, failures (a status other than `success`) and failure rate,
 * the token sums and means (over the runs that report the member), the reported cost per currency with the number of runs of
 * unknown cost, the latency percentiles and, from `signals`, the count, mean, min, max and run share of each metric that a
 * signal of a run of the group names (`metrics`, empty without such signals); a signal whose run is not among `records` is
 * ignored. A record marked `aggregatesChildRuns`, the record an `llm agent` run appends for itself with the sums of its
 * rounds, adds nothing to the token sums and means, the cost sums or the runs of unknown cost, so that an agent run's
 * tokens and cost are counted once, from its round records; it counts as a run in everything else.
 * The records without the grouping value form one group with the key null, listed last; the other groups are ordered by
 * key in ascending code-unit order. No records give no groups.
 */
export function summarizeRuns(records: readonly RunRecord[], by: RunSummaryGrouping, signals: readonly Signal[] = []): RunSummary {
  const groups = new Map<string | null, RunRecord[]>();
  for (const record of records) {
    const key = keyOf(record, by);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [record]);
    else group.push(record);
  }
  const named = [...groups.keys()].filter((key): key is string => key !== null).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const keys: (string | null)[] = groups.has(null) ? [...named, null] : named;
  return {
    schema: RUN_SUMMARY_SCHEMA,
    by,
    groups: keys.map((key) => summarizeGroup(key, groups.get(key)!, signals)),
  };
}
