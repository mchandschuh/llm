import { selectRuns } from '../run-filter.js';
import { summarizeRuns, type RunSummary, type RunSummaryGroup } from '../run-summary.js';
import type { Signal } from '../signal.js';
import type { RunsSummaryArguments } from './arguments.js';
import type { OutputWriter } from './output.js';
import { failureOf, filterOf, printFailure, reportInvalidLines, resolveStore, type RunsCommandOptions } from './runs-command.js';

export interface RunsSummaryCommandOptions extends RunsCommandOptions {
  readonly summary: RunsSummaryArguments;
}

const stdoutWriter: OutputWriter = (text) => process.stdout.write(text);
const stderrWriter: OutputWriter = (text) => process.stderr.write(text);

const TABLE_COLUMNS = [
  'KEY', 'RUNS', 'FAILURES', 'FAILURE_RATE',
  'INPUT_SUM', 'INPUT_MEAN', 'OUTPUT_SUM', 'OUTPUT_MEAN', 'CACHE_READ_SUM', 'CACHE_READ_MEAN', 'CACHE_WRITE_SUM', 'CACHE_WRITE_MEAN',
  'COST', 'UNKNOWN_COST_RUNS', 'P50_MS', 'P90_MS', 'P99_MS', 'metrics',
] as const;

/** A number as the document writes it, a null value as `-`; control characters of a key become spaces. */
function cell(value: string | number | null): string {
  if (value === null || value === '') return '-';
  return String(value).replace(/[\u0000-\u001f\u007f]/gu, ' ');
}

/** The reported cost of a group as `<currency>=<sum>` entries joined by commas, in the order of the document; `-` when none. */
function costCell(group: RunSummaryGroup): string {
  const entries = Object.entries(group.cost.sums).map(([currency, sum]) => `${currency}=${sum}`);
  return entries.length === 0 ? '-' : entries.join(',');
}

/**
 * The metrics of a group as `<name>:count=<n>,mean=<n>,min=<n>,max=<n>,runShare=<n>` entries joined by semicolons, in the
 * order of the document, with the numbers written as the document writes them; `-` when the group has none.
 */
function metricsCell(group: RunSummaryGroup): string {
  const entries = Object.entries(group.metrics).map(([name, metric]) => `${name}:count=${metric.count},mean=${metric.mean},min=${metric.min},max=${metric.max},runShare=${metric.runShare}`);
  return entries.length === 0 ? '-' : entries.join(';');
}

function row(group: RunSummaryGroup): string[] {
  const { tokens, latencyMs } = group;
  return [
    cell(group.key), cell(group.runs), cell(group.failures), cell(group.failureRate),
    cell(tokens.input.sum), cell(tokens.input.mean), cell(tokens.output.sum), cell(tokens.output.mean),
    cell(tokens.cacheRead.sum), cell(tokens.cacheRead.mean), cell(tokens.cacheWrite.sum), cell(tokens.cacheWrite.mean),
    costCell(group), cell(group.cost.unknownRuns), cell(latencyMs.p50), cell(latencyMs.p90), cell(latencyMs.p99), metricsCell(group),
  ];
}

function table(summary: RunSummary): string {
  const rows = [[...TABLE_COLUMNS] as string[], ...summary.groups.map(row)];
  // Two widths at a time: a summary can have more groups than a call can take as arguments.
  const widths = TABLE_COLUMNS.map((_column, index) => rows.reduce((widest, entry) => Math.max(widest, entry[index]!.length), 0));
  return rows.map((entry) => entry.map((value, index) => (index === entry.length - 1 ? value : value.padEnd(widths[index]!))).join('  ')).join('\n') + '\n';
}

/**
 * `llm runs summary`: summarize the runs of the configured run store that match the filters, by a grouping, as a table or as
 * the run-summary/v2 document, with the signals of the summarized runs read from the store (none when it has no
 * `readSignals`). Reads only.
 */
export async function runRunsSummaryCommand(options: RunsSummaryCommandOptions): Promise<number> {
  const write = options.write ?? stdoutWriter;
  const writeError = options.writeError ?? stderrWriter;
  let selection;
  const signals: Signal[] = [];
  try {
    const store = await resolveStore(options);
    selection = await selectRuns(store, filterOf(options.summary, options.now ?? new Date()));
    if (typeof store.readSignals === 'function') {
      for (const run of selection.runs) {
        // One at a time: a run can have more signals than a call can take as arguments.
        for (const signal of await store.readSignals(run.runId)) signals.push(signal);
      }
    }
  } catch (error) {
    return printFailure(failureOf(error, { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution' }), writeError);
  }
  const summary = summarizeRuns(selection.runs, options.summary.by, signals);
  write(options.summary.format === 'json' ? `${JSON.stringify(summary, null, 2)}\n` : table(summary));
  return reportInvalidLines(selection.invalid, writeError);
}
