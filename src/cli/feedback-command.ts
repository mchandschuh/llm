import { boundedMessage, LlmFailure } from '../errors.js';
import { failureStatus } from '../complete.js';
import { recordSignal, type RecordSignalInput } from '../signal.js';
import type { RunStore } from '../run-store.js';
import type { OutputWriter } from './output.js';

export interface FeedbackCommandOptions extends RecordSignalInput {
  /** Direct run-store injection is used by provider-free callers and tests. */
  readonly runStore?: RunStore;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
}

/**
 * `llm feedback`: record one signal for a run through `recordSignal`. The stored signal is printed as one JSON
 * line on stdout; a failure is printed as the JSON error object on stderr and exits 1. The command appends no
 * run record of its own.
 */
export async function runFeedbackCommand(options: FeedbackCommandOptions): Promise<number> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(text));
  const { runStore, write: _write, writeError: _writeError, ...input } = options;
  try {
    const signal = await recordSignal(input, runStore === undefined ? {} : { runStore });
    write(`${JSON.stringify(signal)}\n`);
    return 0;
  } catch (error) {
    const failure = error instanceof LlmFailure ? error : new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'The llm feedback command could not be completed.');
    writeError(`${JSON.stringify({ status: failureStatus(failure), errors: [{ code: failure.code, phase: failure.phase, message: boundedMessage(failure.message) }] })}\n`);
    return 1;
  }
}
