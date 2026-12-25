import { readFile } from 'node:fs/promises';
import { reportCacheReuse, type CacheReuse, type CacheReuseGroup } from '../cache-reuse.js';
import { boundedMessage, LlmFailure } from '../errors.js';
import { selectRuns } from '../run-filter.js';
import type { RunRecord } from '../run-record.js';
import type { RunStore, RunStoreEntry, RunStoreTimeRange } from '../run-store.js';
import { runRecordProblems, runRecordVersion, signalProblems } from '../schema.js';
import type { RunsCacheReuseArguments } from './arguments.js';
import type { OutputWriter } from './output.js';
import { failureOf, filterOf, printFailure, reportInvalidLines, resolveStore, type RunsCommandOptions } from './runs-command.js';

/** @see schemas/run-export/v1/run-export.schema.json */
const RUN_EXPORT_SCHEMA = 'https://schemas.handschuh.dev/llm/run-export/v1';

export interface RunsCacheReuseCommandOptions extends RunsCommandOptions {
  readonly cacheReuse: RunsCacheReuseArguments;
}

const stdoutWriter: OutputWriter = (text) => process.stdout.write(text);
const stderrWriter: OutputWriter = (text) => process.stderr.write(text);

const TABLE_COLUMNS = ['REQUEST', 'VARIANT', 'RUNS', 'MEASURED_RUNS', 'INPUT_TOKENS', 'CACHE_READ_TOKENS', 'CACHE_READ_PER_INPUT_TOKEN'] as const;

/** The run of a line of kind `run`, nothing for a line of kind `signal`, or why the line is not a run-export/v1 envelope. */
function parseExportLine(text: string): { readonly record?: RunRecord } | { readonly reason: string } {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { reason: 'the line is not valid JSON' };
  }
  const notAnEnvelope = (why: string) => ({ reason: boundedMessage(`the line is not a run-export/v1 envelope: ${why}`) });
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return notAnEnvelope('it is not a JSON object');
  const envelope = value as Readonly<Record<string, unknown>>;
  if (envelope.schema !== RUN_EXPORT_SCHEMA) return notAnEnvelope(`its schema is not ${RUN_EXPORT_SCHEMA}`);
  const { kind } = envelope;
  if (kind !== 'run' && kind !== 'signal') return notAnEnvelope('its kind is not run or signal');
  if (Object.keys(envelope).some((member) => member !== 'schema' && member !== 'kind' && member !== kind)) {
    return notAnEnvelope(`an envelope of kind ${kind} holds no member other than schema, kind and ${kind}`);
  }
  if (kind === 'signal') {
    const problems = signalProblems(envelope.signal);
    return problems.length === 0 ? {} : notAnEnvelope(`its signal is not a valid signal/v1 document: ${problems.join('; ')}`);
  }
  const problems = runRecordProblems(envelope.run);
  return problems.length === 0
    ? { record: envelope.run as RunRecord }
    : notAnEnvelope(`its run is not a valid run-record/${runRecordVersion(envelope.run)} document: ${problems.join('; ')}`);
}

function readOnly(): Promise<never> {
  return Promise.reject(new LlmFailure('REQUEST_INVALID', 'request', 'An export file is only read.'));
}

/** The runs of an export file as a store that `selectRuns` reads, so that a filter applies to them as to a store. */
function exportSource(file: string, text: string): RunStore {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return {
    append: readOnly,
    read: readOnly,
    async *iterate(range?: RunStoreTimeRange): AsyncGenerator<RunStoreEntry> {
      for (const [index, line] of lines.entries()) {
        const parsed = parseExportLine(line);
        if ('reason' in parsed) {
          yield { invalid: { location: `${file}:${index + 1}`, reason: parsed.reason } };
          continue;
        }
        if (parsed.record === undefined) continue;
        // `selectRuns` compares `since` and `until` only through the range it gives the store.
        const startedAt = Date.parse(parsed.record.startedAt);
        if (range?.from !== undefined && startedAt < range.from.getTime()) continue;
        if (range?.to !== undefined && startedAt > range.to.getTime()) continue;
        yield { record: parsed.record };
      }
    },
  };
}

/** A number as the document writes it, a null value as `-`; control characters of a name become spaces. */
function cell(value: string | number | null): string {
  if (value === null || value === '') return '-';
  return String(value).replace(/[\u0000-\u001f\u007f]/gu, ' ');
}

function row(group: CacheReuseGroup): string[] {
  return [
    cell(group.request), cell(group.variant), cell(group.runs), cell(group.measuredRuns),
    cell(group.inputTokens), cell(group.cacheReadTokens), cell(group.cacheReadPerInputToken),
  ];
}

function table(report: CacheReuse): string {
  const rows = [[...TABLE_COLUMNS] as string[], ...report.groups.map(row)];
  const widths = TABLE_COLUMNS.map((_column, index) => Math.max(...rows.map((entry) => entry[index]!.length)));
  return rows.map((entry) => entry.map((value, index) => (index === entry.length - 1 ? value : value.padEnd(widths[index]!))).join('  ')).join('\n') + '\n';
}

/**
 * `llm runs cache-reuse`: report the cache reads against the input tokens of the runs that match the filters, per request
 * and variant, as a table or as the cache-reuse/v1 document. The runs are those of the configured run store, or with
 * `--export` those of an export file, and then no store is resolved or read. Reads only.
 */
export async function runRunsCacheReuseCommand(options: RunsCacheReuseCommandOptions): Promise<number> {
  const write = options.write ?? stdoutWriter;
  const writeError = options.writeError ?? stderrWriter;
  const { exportFile, format } = options.cacheReuse;
  let selection;
  try {
    let source: RunStore;
    if (exportFile === undefined) {
      source = await resolveStore(options);
    } else {
      let text: string;
      try {
        text = await readFile(exportFile, 'utf8');
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'unknown error';
        return printFailure({ code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution', message: boundedMessage(`The export file ${exportFile} could not be read: ${reason}`) }, writeError);
      }
      source = exportSource(exportFile, text);
    }
    selection = await selectRuns(source, filterOf(options.cacheReuse, options.now ?? new Date()));
  } catch (error) {
    return printFailure(failureOf(error, { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution' }), writeError);
  }
  const report = reportCacheReuse(selection.runs);
  write(format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : table(report));
  if (exportFile === undefined) return reportInvalidLines(selection.invalid, writeError);
  for (const entry of selection.invalid) writeError(`Invalid run export line ${entry.location}: ${entry.reason}\n`);
  return selection.invalid.length === 0 ? 0 : 1;
}
