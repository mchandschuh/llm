import { boundedMessage, LlmFailure } from './errors.js';
import { resolveRunStoreConfig } from './run-store-config.js';
import { RunStoreFactory, type RunStore } from './run-store.js';
import { signalProblems } from './schema.js';

/** @see schemas/signal/v1/signal.schema.json */
export const SIGNAL_SCHEMA = 'https://schemas.handschuh.dev/llm/signal/v1' as const;

/** What produced a signal. */
export type SignalSource = 'deterministic' | 'evaluator' | 'consumer' | 'person';

/**
 * One quality signal attached to a run by its run ID: a free-form dotted metric and a number. Signals are
 * appended to a run store as records of their own and never edit the run record they point to.
 * @see schemas/signal/v1/signal.schema.json
 */
export interface Signal {
  readonly schema: typeof SIGNAL_SCHEMA;
  readonly runId: string;
  readonly metric: string;
  readonly value: number;
  readonly source: SignalSource;
  readonly sourceId?: string;
  readonly recordedAt: string;
  readonly note?: string;
}

/** The deterministic metrics llm records itself; llm defines no other metric name. */
export const SCHEMA_VALID_METRIC = 'llm.schema_valid';
export const PARAMETERS_VALID_METRIC = 'llm.parameters_valid';

/** A signal llm records itself: source `deterministic`, no `sourceId` and no `note`, recorded now. */
export function deterministicSignal(runId: string, metric: typeof SCHEMA_VALID_METRIC | typeof PARAMETERS_VALID_METRIC, value: 0 | 1): Signal {
  return { schema: SIGNAL_SCHEMA, runId, metric, value, source: 'deterministic', recordedAt: new Date().toISOString() };
}

export interface RecordSignalInput {
  readonly runId: string;
  readonly metric: string;
  readonly value: number;
  /** Defaults to `consumer`. */
  readonly source?: SignalSource;
  readonly sourceId?: string;
  readonly note?: string;
}

export interface RecordSignalOptions {
  /** The store to record in; without it the store of the layered run store configuration. */
  readonly runStore?: RunStore;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/**
 * Record one quality signal for a run that the run store holds, and resolve the stored signal. Nothing is
 * written unless the signal is valid, the store supports signals and holds the run.
 */
export async function recordSignal(input: RecordSignalInput, options: RecordSignalOptions = {}): Promise<Signal> {
  const given = (input !== null && typeof input === 'object' ? input : {}) as Partial<RecordSignalInput>;
  const signal = {
    schema: SIGNAL_SCHEMA,
    runId: given.runId,
    metric: given.metric,
    value: given.value,
    source: given.source ?? 'consumer',
    ...(given.sourceId === undefined ? {} : { sourceId: given.sourceId }),
    recordedAt: new Date().toISOString(),
    ...(given.note === undefined ? {} : { note: given.note }),
  };
  const problems = signalProblems(signal);
  if (problems.length > 0) throw new LlmFailure('REQUEST_INVALID', 'request', boundedMessage(`The signal is not a valid signal/v1 document: ${problems.join('; ')}`));
  const valid = signal as Signal;

  let store: RunStore;
  try {
    store = options.runStore ?? RunStoreFactory.createRunStore(resolveRunStoreConfig());
  } catch (error) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(`The run store could not be resolved: ${reasonOf(error)}`));
  }
  if (typeof store.appendSignal !== 'function') {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'The run store does not support signals: it implements no appendSignal.');
  }

  let run;
  try {
    run = await store.read(valid.runId);
  } catch (error) {
    throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', boundedMessage(`The run ${valid.runId} could not be read from the run store: ${reasonOf(error)}`));
  }
  if (run === undefined) throw new LlmFailure('REQUEST_INVALID', 'request', boundedMessage(`The run ${valid.runId} is not recorded in the run store.`));

  try {
    await store.appendSignal(valid);
  } catch (error) {
    throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', boundedMessage(`The signal could not be appended to the run store: ${reasonOf(error)}`));
  }
  return valid;
}
