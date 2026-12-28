import { boundedMessage, LlmFailure } from '../errors.js';
import { parseRunDuration, parseRunTime, selectRuns, type RunFilter } from '../run-filter.js';
import type { RunRecord } from '../run-record.js';
import type { Signal } from '../signal.js';
import { resolveRunStore, type InvalidRunRecordLine, type RunStore } from '../run-store.js';
import { resolveRunStoreRetention } from '../run-store-config.js';
import type { ErrorCode, ErrorPhase } from '../types.js';
import { RUNS_PRUNE_USAGE, type RunsFilterArguments, type RunsListArguments, type RunsPruneArguments } from './arguments.js';
import { printUsageError, type OutputWriter } from './output.js';

const TABLE_COLUMNS = ['RUN_ID', 'STARTED_AT', 'STATUS', 'REQUEST', 'PROVIDER', 'MODEL', 'DURATION_MS'] as const;

export interface RunsCommandOptions {
  /** The store to read; without one, the store the configuration selects. */
  readonly store?: RunStore;
  /** The time relative `--since` and `--until` values count back from; defaults to the current time. */
  readonly now?: Date;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
}

export interface RunsListCommandOptions extends RunsCommandOptions {
  readonly list: RunsListArguments;
}

export interface RunsPruneCommandOptions extends RunsCommandOptions {
  readonly prune: RunsPruneArguments;
}

export interface RunsShowCommandOptions extends RunsCommandOptions {
  readonly runId: string;
}

const stdoutWriter: OutputWriter = (text) => process.stdout.write(text);
const stderrWriter: OutputWriter = (text) => process.stderr.write(text);

export interface Failure {
  readonly code: ErrorCode;
  readonly phase: ErrorPhase;
  readonly message: string;
}

/** The status of the JSON error envelope for a failure code, as the other commands map it. */
function statusOf(code: ErrorCode): string {
  return code === 'REQUEST_INVALID' ? 'input_invalid' : 'configuration_error';
}

export function failureOf(error: unknown, fallback: Pick<Failure, 'code' | 'phase'>): Failure {
  if (error instanceof LlmFailure) return { code: error.code, phase: error.phase, message: boundedMessage(error.message) };
  return { ...fallback, message: boundedMessage(error instanceof Error ? error.message : 'The run store could not be read.') };
}

export function printFailure(failure: Failure, writeError: OutputWriter): number {
  writeError(`${JSON.stringify({ status: statusOf(failure.code), errors: [{ code: failure.code, phase: failure.phase, message: failure.message }] })}\n`);
  return 1;
}

export async function resolveStore(options: RunsCommandOptions): Promise<RunStore> {
  return options.store ?? await resolveRunStore();
}

export function filterOf(list: RunsFilterArguments, now: Date): RunFilter {
  return {
    ...(list.requestName === undefined ? {} : { requestName: list.requestName }),
    ...(list.variant === undefined ? {} : { variant: list.variant }),
    ...(list.model === undefined ? {} : { model: list.model }),
    ...(list.provider === undefined ? {} : { provider: list.provider }),
    ...(list.status === undefined ? {} : { status: list.status }),
    ...(list.parent === undefined ? {} : { parentRunId: list.parent }),
    ...(list.operation === undefined ? {} : { operationId: list.operation }),
    ...(list.tags === undefined ? {} : { tags: list.tags }),
    ...(list.metric === undefined ? {} : { metric: list.metric }),
    ...(list.since === undefined ? {} : { since: parseRunTime(list.since, now)! }),
    ...(list.until === undefined ? {} : { until: parseRunTime(list.until, now)! }),
    ...(list.limit === undefined ? {} : { limit: list.limit }),
  };
}

function cell(value: string | number | null | undefined): string {
  if (value === undefined || value === null || value === '') return '-';
  return String(value).replace(/[\u0000-\u001f\u007f]/gu, ' ');
}

function table(runs: readonly RunRecord[]): string {
  const rows = [
    [...TABLE_COLUMNS] as string[],
    ...runs.map((run) => [cell(run.runId), cell(run.startedAt), cell(run.status), cell(run.requestName), cell(run.provider), cell(run.model), cell(run.durationMs)]),
  ];
  // Two widths at a time: the store can list more runs than a call can take as arguments.
  const widths = TABLE_COLUMNS.map((_column, index) => rows.reduce((widest, row) => Math.max(widest, row[index]!.length), 0));
  return rows.map((row) => row.map((value, index) => (index === row.length - 1 ? value : value.padEnd(widths[index]!))).join('  ')).join('\n') + '\n';
}

/** Write each invalid stored record to stderr, naming where its store says it is; the exit status is 1 when there is one. */
export function reportInvalidLines(invalid: readonly InvalidRunRecordLine[], writeError: OutputWriter): number {
  for (const entry of invalid) {
    writeError(`Invalid run record line ${entry.location}: ${entry.reason}\n`);
  }
  return invalid.length === 0 ? 0 : 1;
}

/** `llm runs`: list the runs of the configured run store that match the filters, newest first. Reads only. */
export async function runRunsListCommand(options: RunsListCommandOptions): Promise<number> {
  const write = options.write ?? stdoutWriter;
  const writeError = options.writeError ?? stderrWriter;
  let selection;
  try {
    selection = await selectRuns(await resolveStore(options), filterOf(options.list, options.now ?? new Date()));
  } catch (error) {
    return printFailure(failureOf(error, { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution' }), writeError);
  }
  if (options.list.format === 'jsonl') {
    for (const run of selection.runs) write(`${JSON.stringify(run)}\n`);
  } else {
    write(table(selection.runs));
  }
  return reportInvalidLines(selection.invalid, writeError);
}

/**
 * `llm runs show <run-id>`: print one stored record, then the records of its child runs (the runs whose `parentRunId` is
 * that run, oldest first), then its signals, each as one line of JSON. Reads only.
 */
export async function runRunsShowCommand(options: RunsShowCommandOptions): Promise<number> {
  const write = options.write ?? stdoutWriter;
  const writeError = options.writeError ?? stderrWriter;
  let record: RunRecord | undefined;
  let children: readonly RunRecord[] = [];
  let signals: readonly Signal[] = [];
  try {
    const store = await resolveStore(options);
    record = await store.read(options.runId);
    // Nothing else is read for a run the store does not hold; a store without `readSignals` has no signals.
    if (record !== undefined) {
      // `selectRuns` lists the newest first; the children print oldest first, records that started together in store order.
      children = (await selectRuns(store, { parentRunId: options.runId })).runs.slice().reverse();
      if (typeof store.readSignals === 'function') signals = await store.readSignals(options.runId);
    }
  } catch (error) {
    return printFailure(failureOf(error, { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution' }), writeError);
  }
  if (record === undefined) {
    return printFailure({ code: 'REQUEST_INVALID', phase: 'request', message: boundedMessage(`No run record has the run ID ${JSON.stringify(options.runId)}.`) }, writeError);
  }
  write([record, ...children, ...signals].map((document) => `${JSON.stringify(document)}\n`).join(''));
  return 0;
}

/**
 * `llm runs prune`: remove the run records and signals older than the cutoff from the configured run store, or with
 * `--dry-run` only count them, and print one line with the counts. The duration is `--older-than`, otherwise the
 * configured `runStore.retention`; without either the command is a usage error. Nothing else ever removes data.
 */
export async function runRunsPruneCommand(options: RunsPruneCommandOptions): Promise<number> {
  const write = options.write ?? stdoutWriter;
  const writeError = options.writeError ?? stderrWriter;
  const failure = (error: unknown) => printFailure(failureOf(error, { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution' }), writeError);
  const now = options.now ?? new Date();
  let milliseconds: number | undefined;
  try {
    let text = options.prune.olderThan;
    if (text === undefined) {
      text = resolveRunStoreRetention();
      if (text === undefined) {
        return printUsageError(`Usage: ${RUNS_PRUNE_USAGE}: --older-than is required when the configuration sets no runStore.retention.`, writeError);
      }
    }
    milliseconds = parseRunDuration(text);
    if (milliseconds === undefined) {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(`runStore.retention must be a duration: a positive integer and one unit of s, m, h, d or w, for example 30d; it is ${JSON.stringify(text)}.`));
    }
  } catch (error) {
    return failure(error);
  }
  const cutoff = new Date(now.getTime() - milliseconds);
  if (Number.isNaN(cutoff.getTime())) {
    return failure(new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'The prune duration reaches back before the earliest representable time.'));
  }
  let result;
  try {
    const store = await resolveStore(options);
    if (typeof store.prune !== 'function') {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'The configured run store does not implement prune, so it cannot be pruned.');
    }
    result = await store.prune(cutoff, { dryRun: options.prune.dryRun });
  } catch (error) {
    return failure(error);
  }
  write(`${options.prune.dryRun ? 'Would remove' : 'Removed'} ${result.records} run records and ${result.signals} signals older than ${cutoff.toISOString()}.\n`);
  return 0;
}
