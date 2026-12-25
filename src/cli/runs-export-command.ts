import { writeFile } from 'node:fs/promises';
import { boundedMessage } from '../errors.js';
import { selectRuns } from '../run-filter.js';
import type { RunRecord } from '../run-record.js';
import type { Signal } from '../signal.js';
import type { RunsExportArguments } from './arguments.js';
import type { OutputWriter } from './output.js';
import { failureOf, filterOf, printFailure, reportInvalidLines, resolveStore, type RunsCommandOptions } from './runs-command.js';

/** @see schemas/run-export/v1/run-export.schema.json */
const RUN_EXPORT_SCHEMA = 'https://schemas.handschuh.dev/llm/run-export/v1';

export interface RunsExportCommandOptions extends RunsCommandOptions {
  readonly export: RunsExportArguments;
}

const stdoutWriter: OutputWriter = (text) => process.stdout.write(text);
const stderrWriter: OutputWriter = (text) => process.stderr.write(text);

/** Newest `startedAt` first; runs that started at the same instant in ascending run ID order (UTF-16 code units). */
function compareRuns(left: RunRecord, right: RunRecord): number {
  const byTime = Date.parse(right.startedAt) - Date.parse(left.startedAt);
  if (byTime !== 0) return byTime;
  return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0;
}

function line(kind: 'run' | 'signal', member: RunRecord | Signal): string {
  return `${JSON.stringify({ schema: RUN_EXPORT_SCHEMA, kind, [kind]: member })}\n`;
}

/**
 * `llm runs export`: write the runs of the configured run store that match the filters, each followed by its signals, as
 * run-export/v1 envelopes, one JSON object per line, to stdout or to the `--output` file. Reads the store only.
 */
export async function runRunsExportCommand(options: RunsExportCommandOptions): Promise<number> {
  const write = options.write ?? stdoutWriter;
  const writeError = options.writeError ?? stderrWriter;
  const { output, ...filterArguments } = options.export;
  // The limit counts runs in the export order, not in the order `selectRuns` gives, so it is applied after sorting.
  const { limit, ...filter } = filterOf(filterArguments, options.now ?? new Date());
  let selection;
  let store;
  try {
    store = await resolveStore(options);
    selection = await selectRuns(store, filter);
  } catch (error) {
    return printFailure(failureOf(error, { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution' }), writeError);
  }
  const runs = [...selection.runs].sort(compareRuns).slice(0, limit ?? selection.runs.length);
  let text = '';
  let unreadable = 0;
  for (const run of runs) {
    text += line('run', run);
    if (typeof store.readSignals !== 'function') continue;
    let signals: readonly Signal[];
    try {
      signals = await store.readSignals(run.runId);
    } catch (error) {
      unreadable += 1;
      writeError(`Unreadable signals of run ${run.runId}: ${failureOf(error, { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution' }).message}\n`);
      continue;
    }
    for (const signal of signals) text += line('signal', signal);
  }
  if (output === undefined) {
    if (text !== '') write(text);
  } else {
    try {
      await writeFile(output, text, 'utf8');
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      return printFailure({ code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution', message: boundedMessage(`The export file ${output} could not be written: ${reason}`) }, writeError);
    }
  }
  return reportInvalidLines(selection.invalid, writeError) === 1 || unreadable > 0 ? 1 : 0;
}
