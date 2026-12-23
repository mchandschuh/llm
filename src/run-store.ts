import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { boundedMessage, LlmFailure } from './errors.js';
import { resolveRunStoreConfig } from './run-store-config.js';
import { runRecordProblems, runRecordVersion, signalProblems } from './schema.js';
import { buildRunRecord, newRunTrace, type RunRecord } from './run-record.js';
import type { Signal } from './signal.js';
import type { LlmError } from './types.js';

export const DEFAULT_RUN_STORE_TYPE = 'jsonl' as const;
/** The default root of the `jsonl` store, below the home directory. */
export const DEFAULT_RUN_STORE_DIRECTORY = join('.llm', 'runs');
/** The directory of the `jsonl` store, below its root, that holds the signal files; reading run records never reads it. */
export const SIGNAL_DIRECTORY = 'signals';
const RUN_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RunStoreTimeRange {
  /** Inclusive lower bound for the `startedAt` of a record. */
  readonly from?: Date;
  /** Inclusive upper bound for the `startedAt` of a record. */
  readonly to?: Date;
}

/** A line of a store that is not a valid run record, reported in place of a record. */
export interface InvalidRunRecordLine {
  /** The file that holds the line. */
  readonly file: string;
  /** The 1-based number of the line in that file. */
  readonly line: number;
  readonly reason: string;
}

/** What `iterate` yields: a valid record, or the report of a line that is not one. */
export type RunStoreEntry =
  | { readonly record: RunRecord }
  | { readonly invalid: InvalidRunRecordLine };

/** The options of `RunStore.prune`. */
export interface RunStorePruneOptions {
  /** Only count what a removal would remove; change nothing. */
  readonly dryRun?: boolean;
}

/** What `RunStore.prune` removed, or with `dryRun` would remove. */
export interface RunStorePruneResult {
  readonly records: number;
  readonly signals: number;
}

/** An append-only store of run records: a record is never edited, and is deleted only by the optional `prune`. */
export interface RunStore {
  /** Validate the record against the run-record version its `schema` names (v1, v2, v3, v4 or v5) and append it; rejects an invalid record without writing. */
  append(record: RunRecord): Promise<void>;
  /** The valid record with that run ID, or undefined; rejects when the line that holds the run ID is not a valid record. */
  read(runId: string): Promise<RunRecord | undefined>;
  /** Every valid record whose `startedAt` lies within the range (all without one), and a report for each invalid line. */
  iterate(range?: RunStoreTimeRange): AsyncIterable<RunStoreEntry>;
  /**
   * Optional. Validate the signal against signal/v1 and append it as a record of its own, never changing a run
   * record; rejects an invalid signal without writing. A store without it receives no signals.
   */
  appendSignal?(signal: Signal): Promise<void>;
  /** Optional, with `appendSignal`. The signals of that run in the order they were appended; empty when there is none. */
  readSignals?(runId: string): Promise<readonly Signal[]>;
  /**
   * Optional. Remove every run record whose `startedAt` and every signal whose `recordedAt` lies before `cutoff`, and keep
   * everything else unchanged, lines that are not valid records or signals included; with `dryRun` change nothing. Resolves
   * the counts of what was (or would be) removed. A store without it cannot be pruned.
   */
  prune?(cutoff: Date, options?: RunStorePruneOptions): Promise<RunStorePruneResult>;
}

export interface RunStoreConfig {
  readonly type: string;
  readonly rootDirectory?: string;
}

export type RunStoreFactoryFunction = (config: RunStoreConfig) => RunStore;

function validateRange(range: RunStoreTimeRange | undefined): { readonly from?: number; readonly to?: number } {
  const from = range?.from?.getTime();
  const to = range?.to?.getTime();
  if (from !== undefined && Number.isNaN(from)) throw new LlmFailure('REQUEST_INVALID', 'request', 'The run store query start time must be a valid date.');
  if (to !== undefined && Number.isNaN(to)) throw new LlmFailure('REQUEST_INVALID', 'request', 'The run store query end time must be a valid date.');
  if (from !== undefined && to !== undefined && from > to) throw new LlmFailure('REQUEST_INVALID', 'request', 'The run store query start time must not be after its end time.');
  return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

/** The result of reading one line: a valid record, or why it is not one. */
function parseLine(text: string): { readonly record: RunRecord } | { readonly reason: string; readonly json?: unknown } {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { reason: 'the line is not valid JSON' };
  }
  const problems = runRecordProblems(value);
  return problems.length === 0 ? { record: value as RunRecord } : { reason: boundedMessage(`the line is not a valid run-record/${runRecordVersion(value)} document: ${problems.join('; ')}`), json: value };
}

function runIdOf(json: unknown): unknown {
  return json && typeof json === 'object' && !Array.isArray(json) ? (json as { runId?: unknown }).runId : undefined;
}

/** The `startedAt` time of a line that is a valid run record, otherwise undefined. */
function startedAtOf(text: string): number | undefined {
  const parsed = parseLine(text);
  return 'record' in parsed ? Date.parse(parsed.record.startedAt) : undefined;
}

/** The `recordedAt` time of a line that is a valid signal, otherwise undefined. */
function recordedAtOf(text: string): number | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  return signalProblems(value).length === 0 ? Date.parse((value as Signal).recordedAt) : undefined;
}

/** One file per UTC day of `startedAt`, one record per line, only ever appended to. */
class JsonlRunStore implements RunStore {
  constructor(private readonly rootDirectory: string) {}

  async append(record: RunRecord): Promise<void> {
    const problems = runRecordProblems(record);
    if (problems.length > 0) throw new LlmFailure('REQUEST_INVALID', 'request', boundedMessage(`The run record is not a valid run-record/${runRecordVersion(record)} document: ${problems.join('; ')}`));
    const day = new Date(record.startedAt).toISOString().slice(0, 10);
    await mkdir(this.rootDirectory, { recursive: true, mode: 0o700 });
    const path = join(this.rootDirectory, `${day}.jsonl`);
    // A line cut short by a crash must not swallow the next record: start a new line when the file does not end with one.
    const prefix = await this.endsMidLine(path) ? '\n' : '';
    await appendFile(path, `${prefix}${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    for (const file of await this.files()) {
      const lines = (await readFile(file.path, 'utf8')).split('\n');
      for (const [index, text] of lines.entries()) {
        if (text === '' && index === lines.length - 1) continue;
        const parsed = parseLine(text);
        if ('record' in parsed) {
          if (parsed.record.runId === runId) return parsed.record;
        } else if (parsed.json !== undefined && runIdOf(parsed.json) === runId) {
          throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', `The run record ${runId} in ${file.path} at line ${index + 1} is invalid: ${parsed.reason}.`);
        }
      }
    }
    return undefined;
  }

  async *iterate(range?: RunStoreTimeRange): AsyncGenerator<RunStoreEntry> {
    const bounds = validateRange(range);
    for (const file of await this.files()) {
      if (bounds.to !== undefined && file.dayStart > bounds.to) continue;
      if (bounds.from !== undefined && file.dayStart + DAY_MS <= bounds.from) continue;
      const lines = (await readFile(file.path, 'utf8')).split('\n');
      for (const [index, text] of lines.entries()) {
        if (text === '' && index === lines.length - 1) continue;
        const parsed = parseLine(text);
        if (!('record' in parsed)) {
          yield { invalid: { file: file.path, line: index + 1, reason: parsed.reason } };
          continue;
        }
        const startedAt = Date.parse(parsed.record.startedAt);
        if (bounds.from !== undefined && startedAt < bounds.from) continue;
        if (bounds.to !== undefined && startedAt > bounds.to) continue;
        yield { record: parsed.record };
      }
    }
  }

  async appendSignal(signal: Signal): Promise<void> {
    const problems = signalProblems(signal);
    if (problems.length > 0) throw new LlmFailure('REQUEST_INVALID', 'request', boundedMessage(`The signal is not a valid signal/v1 document: ${problems.join('; ')}`));
    // The file is named by the day of the append, not by `recordedAt`, so that files read back in append order.
    const directory = join(this.rootDirectory, SIGNAL_DIRECTORY);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    const prefix = await this.endsMidLine(path) ? '\n' : '';
    await appendFile(path, `${prefix}${JSON.stringify(signal)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  async readSignals(runId: string): Promise<readonly Signal[]> {
    const directory = join(this.rootDirectory, SIGNAL_DIRECTORY);
    const found: Signal[] = [];
    for (const file of await this.files(directory)) {
      const lines = (await readFile(file.path, 'utf8')).split('\n');
      for (const [index, text] of lines.entries()) {
        if (text === '' && index === lines.length - 1) continue;
        let value: unknown;
        try {
          value = JSON.parse(text) as unknown;
        } catch {
          continue;
        }
        if (runIdOf(value) !== runId) continue;
        const signalProblemsOfLine = signalProblems(value);
        if (signalProblemsOfLine.length > 0) {
          throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', boundedMessage(`The signal of run ${runId} in ${file.path} at line ${index + 1} is invalid: the line is not a valid signal/v1 document: ${signalProblemsOfLine.join('; ')}.`));
        }
        found.push(value as Signal);
      }
    }
    return found;
  }

  async prune(cutoff: Date, options: RunStorePruneOptions = {}): Promise<RunStorePruneResult> {
    const limit = cutoff.getTime();
    if (Number.isNaN(limit)) throw new LlmFailure('REQUEST_INVALID', 'request', 'The prune cutoff must be a valid date.');
    // Plan every file first, so that a file that cannot be read changes nothing.
    const plans: { readonly path: string; readonly kept: readonly string[] }[] = [];
    let records = 0;
    let signals = 0;
    for (const kind of ['record', 'signal'] as const) {
      const directory = kind === 'record' ? this.rootDirectory : join(this.rootDirectory, SIGNAL_DIRECTORY);
      for (const file of await this.files(directory)) {
        const lines = (await readFile(file.path, 'utf8')).split('\n');
        if (lines[lines.length - 1] === '') lines.pop();
        const kept = lines.filter((text) => {
          const time = kind === 'record' ? startedAtOf(text) : recordedAtOf(text);
          return time === undefined || Number.isNaN(time) || time >= limit;
        });
        const removed = lines.length - kept.length;
        if (removed === 0) continue;
        if (kind === 'record') records += removed;
        else signals += removed;
        plans.push({ path: file.path, kept });
      }
    }
    if (options.dryRun === true) return { records, signals };
    for (const plan of plans) {
      if (plan.kept.length === 0) {
        await rm(plan.path, { force: true });
        continue;
      }
      // Through a temporary file in the same directory and a rename, so a crash never leaves a half-written day file.
      const temporary = `${plan.path}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${plan.kept.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, plan.path);
    }
    return { records, signals };
  }

  private async files(directory: string = this.rootDirectory): Promise<readonly { readonly path: string; readonly dayStart: number }[]> {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (isMissing(error)) return [];
      throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', 'The run store directory could not be read.');
    }
    return names
      .map((name) => ({ name, match: RUN_FILE_PATTERN.exec(name) }))
      .filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      .map((entry) => ({ path: join(directory, entry.name), dayStart: Date.parse(`${entry.match[1]}T00:00:00.000Z`) }))
      .filter((entry) => !Number.isNaN(entry.dayStart));
  }

  private async endsMidLine(path: string): Promise<boolean> {
    let handle;
    try {
      handle = await open(path, 'r');
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      if (size === 0) return false;
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      return last[0] !== 0x0a;
    } finally {
      await handle.close();
    }
  }
}

function createJsonlStore(config: RunStoreConfig): RunStore {
  return new JsonlRunStore(resolve(config.rootDirectory ?? join(homedir(), DEFAULT_RUN_STORE_DIRECTORY)));
}

export class RunStoreFactory {
  private static readonly factories = new Map<string, RunStoreFactoryFunction>([[DEFAULT_RUN_STORE_TYPE, createJsonlStore]]);

  static register(type: string, factory: RunStoreFactoryFunction): void {
    if (!type) throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'A run store type is required.');
    RunStoreFactory.factories.set(type, factory);
  }

  static createRunStore(config: RunStoreConfig): RunStore {
    if (!config || typeof config.type !== 'string' || !config.type) {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'A run store type is required.');
    }
    const factory = RunStoreFactory.factories.get(config.type);
    if (!factory) {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `Unknown run store implementation: ${config.type}.`);
    }
    return factory(config);
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

/** The store a call without a `runStore` option appends to, from the layered configuration. */
export function resolveRunStore(): RunStore {
  return RunStoreFactory.createRunStore(resolveRunStoreConfig());
}

/**
 * Append one record to `runStore`, or to the configured store without one, and then, only when the record was
 * appended and the store implements `appendSignal`, each of `signals` in order, to the same store. The first
 * failure ends the call. A failure never throws: it is returned as the one response error that reports it.
 */
export async function appendRunRecord(record: RunRecord, runStore: RunStore | undefined, signals: readonly Signal[] = []): Promise<LlmError | undefined> {
  let store: RunStore;
  try {
    store = runStore ?? resolveRunStore();
  } catch (error) {
    return { code: 'CONFIGURATION_INVALID', phase: 'configuration', message: boundedMessage(`The run store could not be resolved: ${reasonOf(error)}`) };
  }
  try {
    await store.append(record);
  } catch (error) {
    return { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution', message: boundedMessage(`The run record could not be appended to the run store: ${reasonOf(error)}`) };
  }
  if (typeof store.appendSignal !== 'function') return undefined;
  for (const signal of signals) {
    try {
      await store.appendSignal(signal);
    } catch (error) {
      return { code: 'SOURCE_RESOLUTION_FAILED', phase: 'source-resolution', message: boundedMessage(`The signal ${signal.metric} could not be appended to the run store: ${reasonOf(error)}`) };
    }
  }
  return undefined;
}

/** The error list of a response with the store error added: at most 10 entries, the store error in the last place. */
export function withStoreError(errors: readonly LlmError[], storeError: LlmError | undefined): readonly LlmError[] {
  if (storeError === undefined) return errors;
  // The same failure is reported once: a budget check that could not resolve the store has already named it.
  if (errors.some((error) => error.code === storeError.code && error.phase === storeError.phase && error.message === storeError.message)) return errors;
  return errors.length >= 10 ? [...errors.slice(0, 9), storeError] : [...errors, storeError];
}

/**
 * Append the record of a CLI invocation that failed before it ran a call: the status and error codes of the JSON
 * error it prints, its tags and the request it names, and nothing else. A failure to record it is not reported.
 */
export async function recordInvocationFailure(input: {
  readonly status: string;
  readonly errorCodes: readonly string[];
  readonly tags?: Readonly<Record<string, string>>;
  readonly requestName?: string;
  readonly runStore?: RunStore;
}): Promise<void> {
  try {
    const record = buildRunRecord({
      fields: { runId: randomUUID(), provider: null, model: null, startedAt: new Date().toISOString(), durationMs: 0, usage: {}, cost: { amount: null, currency: null, source: 'unknown' } },
      status: input.status,
      errors: input.errorCodes.map((code) => ({ code })),
      attempts: 0,
      failedAttempts: 0,
      toolRounds: 0,
      toolCalls: 0,
      trace: newRunTrace(),
      schemaValid: null,
      tags: input.tags,
      ...(input.requestName === undefined ? {} : { requestName: input.requestName }),
    });
    await appendRunRecord(record, input.runStore);
  } catch {
    // The invocation reports its own failure; a failed record of it is not reported.
  }
}
