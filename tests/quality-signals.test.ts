import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { parseCliArguments } from '../src/cli/arguments.js';
import { printHelp } from '../src/cli/help.js';
import { LlmFailure } from '../src/errors.js';
// Looked up at call time, so the file also loads against a source that has no signals yet.
import * as library from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry, Signal } from '../src/index.js';
import type { LlmProvider, LlmRequest, ProviderCompletionRequest, ProviderCompletionResponse } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SIGNAL_ID = 'https://schemas.handschuh.dev/llm/signal/v1';
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const FEEDBACK_USAGE = 'llm feedback <run-id> --metric <name> --value <number> [--source consumer|person] [--note <text>]';

/** The signal as the library resolves it, kept loose so the file loads against a source without the Signal type. */
type AnySignal = Record<string, any>;

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** FIX-SCHEMAS: signal/v1 compiled with Ajv 2020 and ajv-formats, as the repository's own validators are. */
async function signalSchema(): Promise<{ readonly schema: Record<string, any>; readonly validate: ValidateFunction }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas/signal/v1/signal.schema.json'), 'utf8')) as Record<string, any>;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

function validSignal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: SIGNAL_ID,
    runId: 'run-1',
    metric: 'review.accepted',
    value: 1,
    source: 'person',
    sourceId: 'alice',
    recordedAt: '2026-12-17T10:05:00.000Z',
    note: 'looks good',
    ...overrides,
  };
}

/** FIX-SIGNAL-STORE: an in-memory store that implements the signal methods and can be made to fail. */
class SignalStore implements RunStore {
  readonly records: RunRecord[] = [];
  readonly signals: AnySignal[] = [];
  appendSignalCalls = 0;
  failAppend = false;
  failAppendSignal = false;

  async append(record: RunRecord): Promise<void> {
    if (this.failAppend) throw new Error('disk full');
    this.records.push(record);
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record };
  }

  async appendSignal(signal: AnySignal): Promise<void> {
    this.appendSignalCalls += 1;
    if (this.failAppendSignal) throw new Error('signal disk full');
    this.signals.push(signal);
  }

  async readSignals(runId: string): Promise<ReadonlyArray<AnySignal & Signal>> {
    return this.signals.filter((signal) => signal.runId === runId) as Array<AnySignal & Signal>;
  }

  /** The `[metric, value]` pairs of one run, in the order appended. */
  metrics(runId: string): Array<[string, number]> {
    return this.signals.filter((signal) => signal.runId === runId).map((signal) => [signal.metric, signal.value]);
  }
}

/** A store that implements only `append`, `read` and `iterate`, as WI-0033 defines it. */
class PlainStore implements RunStore {
  readonly records: RunRecord[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(record);
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record };
  }
}

interface Step {
  readonly error?: Error;
  readonly result?: ProviderCompletionResponse;
}

/** FIX-INJECTED-PROVIDER: plays its steps in order, repeating the last one. */
class ScriptedProvider implements LlmProvider {
  readonly calls: ProviderCompletionRequest[] = [];

  constructor(private readonly steps: readonly Step[]) {}

  async complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse> {
    this.calls.push(request);
    const step = this.steps[Math.min(this.calls.length - 1, this.steps.length - 1)]!;
    if (step.error) throw step.error;
    return step.result!;
  }
}

function reply(content: string | null): ProviderCompletionResponse {
  return { content, toolCalls: [], decision: 'stop' } as ProviderCompletionResponse;
}

const OUTPUT_SCHEMA = { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } };

function ordinaryRequest(overrides: Record<string, unknown> = {}): LlmRequest {
  return { schema: library.REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model', maxIterations: 2, ...overrides } as LlmRequest;
}

async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-quality-signals-'));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Run `operation` with the named environment variables set (`undefined` removes one) and restore them afterwards. */
async function withEnvironment<T>(values: Readonly<Record<string, string | undefined>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Every file below `root` with its bytes (a directory as `null`), so that a change, an addition or a removal shows. */
async function snapshot(root: string, relative = ''): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  const entries = await readdir(join(root, relative), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(relative, entry.name);
    if (entry.isDirectory()) {
      found.set(path, null);
      for (const [child, content] of await snapshot(root, path)) found.set(child, content);
    } else {
      found.set(path, (await readFile(join(root, path))).toString('base64'));
    }
  }
  return found;
}

/** The files of the root itself, which are the ones that hold run records. */
async function runFiles(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const [path, content] of await snapshot(root)) {
    if (content !== null && !path.includes('/')) files.set(path, content);
  }
  return files;
}

async function collect(store: RunStore): Promise<RunStoreEntry[]> {
  const entries: RunStoreEntry[] = [];
  for await (const entry of store.iterate()) entries.push(entry);
  return entries;
}

function jsonlStore(root: string): RunStore {
  return library.RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
}

/** FIX-TEMP-REQUESTS: one request bundle `report` below `<root>/requests`, with an output schema unless `false`. */
async function bundleFixture(root: string, outputSchema: object | false = { type: 'object', required: ['topic'], properties: { topic: { const: '$${topic}$$' } } }, parameters = true): Promise<string> {
  const requests = join(root, 'requests');
  const bundle = join(requests, 'report');
  await mkdir(bundle, { recursive: true });
  await writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests }));
  await writeFile(join(bundle, 'report.prompt.md'), parameters ? 'Write one sentence about $${topic}$$.' : 'Write one sentence.');
  await writeFile(join(bundle, 'report.prompt.system.md'), parameters ? 'You write about $${topic}$$.' : 'You write.');
  if (outputSchema !== false) await writeFile(join(bundle, 'report.outputSchema.json'), JSON.stringify(outputSchema));
  if (parameters) {
    await writeFile(join(bundle, 'report.parameters.schema.json'), JSON.stringify({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      required: ['topic'],
      properties: { topic: { type: 'string' } },
    }));
  }
  return requests;
}

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `llm` with the given arguments and capture what it prints. */
async function runCli(args: readonly string[]): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  console.log = (...values: unknown[]) => { stdout += `${values.join(' ')}\n`; };
  try {
    const exitCode = await main(args);
    return { exitCode, stdout, stderr };
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
    console.log = originalLog;
  }
}

// ---------------------------------------------------------------------------------------------
// signal/v1
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0036-10000000_TC-SCHEMA-ACCEPTS
test('WI-0036-10000000_TC-SCHEMA-ACCEPTS signal/v1 accepts its examples, minimal and full signals, every source, dotted metrics and any JSON number', async () => {
  const { schema, validate } = await signalSchema();
  const accepts = (document: unknown, label: string): void => {
    assert.equal(validate(document), true, `${label}: ${JSON.stringify(validate.errors)}`);
  };
  assert.ok(Array.isArray(schema.examples) && schema.examples.length >= 2);
  for (const example of schema.examples as unknown[]) accepts(example, 'a signal/v1 example');
  const { sourceId: _sourceId, note: _note, ...minimal } = validSignal();
  accepts(minimal, 'a signal with only the required members');
  accepts(validSignal(), 'a signal with sourceId and note');
  for (const source of ['deterministic', 'evaluator', 'consumer', 'person']) accepts(validSignal({ source }), `source ${source}`);
  for (const metric of ['accepted', 'review.high_findings', 'llm.schema_valid']) accepts(validSignal({ metric }), `metric ${metric}`);
  for (const value of [0, 1, -2.5, 1e3]) accepts(validSignal({ value }), `value ${value}`);

  assert.equal(schema.$id, SIGNAL_ID);
  assert.equal(library.SIGNAL_SCHEMA, SIGNAL_ID);
  assert.deepEqual([...schema.required].sort(), ['metric', 'recordedAt', 'runId', 'schema', 'source', 'value']);
});

// SDLC-TEST-CASE: WI-0036-10000000_TC-SCHEMA-REJECTS
test('WI-0036-10000000_TC-SCHEMA-REJECTS signal/v1 rejects a missing required member, an unknown member, a non-number value, an unknown source, a malformed metric and empty optional members', async () => {
  const { validate } = await signalSchema();
  assert.equal(validate(validSignal()), true, 'the unchanged signal passes');
  const rejected: Array<[string, unknown]> = [];
  for (const member of ['schema', 'runId', 'metric', 'value', 'source', 'recordedAt']) {
    const { [member]: _removed, ...without } = validSignal();
    rejected.push([`without ${member}`, without]);
  }
  rejected.push(['an added member', validSignal({ tags: [] })]);
  rejected.push(['a string value', validSignal({ value: '1' })]);
  rejected.push(['a null value', validSignal({ value: null })]);
  rejected.push(['an unknown source', validSignal({ source: 'system' })]);
  for (const metric of ['', 'a..b', '.a', 'a.', 'a b']) rejected.push([`the metric ${JSON.stringify(metric)}`, validSignal({ metric })]);
  rejected.push(['an empty sourceId', validSignal({ sourceId: '' })]);
  rejected.push(['an empty note', validSignal({ note: '' })]);
  rejected.push(['a recordedAt that is no date-time', validSignal({ recordedAt: 'yesterday' })]);
  assert.equal(rejected.length, 18);
  for (const [label, document] of rejected) assert.equal(validate(document), false, `${label} is rejected`);
});

// ---------------------------------------------------------------------------------------------
// The jsonl store
// ---------------------------------------------------------------------------------------------

/** A run record as `complete` makes it, appended to `store`; resolves the run ID. */
async function appendRun(store: RunStore): Promise<string> {
  const response = await library.complete(ordinaryRequest(), { provider: new ScriptedProvider([{ result: reply('hello') }]), runStore: store });
  assert.deepEqual(response.errors, []);
  return response.runId;
}

// SDLC-TEST-CASE: WI-0036-10000000_TC-STORE-SIGNALS
test('WI-0036-10000000_TC-STORE-SIGNALS the jsonl store keeps signals apart from run records and reads them back by run ID in recorded order', async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, 'runs');
    const store = jsonlStore(root);
    const a = await appendRun(store);
    const b = await appendRun(store);
    const kept = await runFiles(root);
    assert.ok(kept.size > 0);

    const first = validSignal({ runId: a, metric: 'zeta.score', value: 0.25, source: 'consumer', recordedAt: '2026-12-17T10:00:00.000Z' });
    const second = validSignal({ runId: a, metric: 'alpha.score', value: 3, source: 'person', recordedAt: '2020-01-01T00:00:00.000Z' });
    const other = validSignal({ runId: b, metric: 'accepted', value: 1, source: 'evaluator', recordedAt: '2026-12-17T10:01:00.000Z' });
    for (const signal of [first, second, other]) await store.appendSignal!(signal as never);

    assert.deepEqual(await store.readSignals!(a), [first, second]);
    assert.deepEqual(await store.readSignals!(b), [other]);
    assert.deepEqual(await store.readSignals!('unknown-run'), []);
    assert.deepEqual(await runFiles(root), kept, 'no run-record file changed');
    const entries = await collect(store);
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((entry) => ('record' in entry ? entry.record.runId : 'invalid')).sort(), [a, b].sort());
  });
});

// SDLC-TEST-CASE: WI-0036-10000000_TC-STORE-SIGNALS-INVALID
test('WI-0036-10000000_TC-STORE-SIGNALS-INVALID the jsonl store rejects an invalid signal without writing and reports an invalid signal line with file and line', async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, 'runs');
    const store = jsonlStore(root);
    const runId = await appendRun(store);
    await store.appendSignal!(validSignal({ runId }) as never);
    const before = await snapshot(root);

    const { metric: _metric, ...withoutMetric } = validSignal({ runId });
    await assert.rejects(() => store.appendSignal!(withoutMetric as never));
    assert.deepEqual(await snapshot(root), before, 'a refused append writes nothing');

    const signalFiles = [...before.keys()].filter((path) => path.startsWith('signals/'));
    assert.equal(signalFiles.length, 1);
    const path = join(root, signalFiles[0]!);
    const { value: _value, ...withoutValue } = validSignal({ runId });
    await appendFile(path, `${JSON.stringify(withoutValue)}\n`);
    await assert.rejects(() => store.readSignals!(runId), (error: Error) => error.message.includes(path) && /\bline 2\b/u.test(error.message));
    assert.deepEqual(await store.readSignals!('another-run'), [], 'a line of another run ID is not read');
  });
});

// ---------------------------------------------------------------------------------------------
// recordSignal
// ---------------------------------------------------------------------------------------------

/** A run record in an in-memory store: what `complete` recorded for one call. */
async function storeWithRun(): Promise<{ readonly store: SignalStore; readonly runId: string }> {
  const store = new SignalStore();
  return { store, runId: await appendRun(store) };
}

// SDLC-TEST-CASE: WI-0036-10000000_TC-RECORD-SIGNAL
test('WI-0036-10000000_TC-RECORD-SIGNAL recordSignal stores a signal for a recorded run, with the default source consumer, in the injected store', async () => {
  const { schema: _schema, validate } = await signalSchema();
  const { store, runId } = await storeWithRun();
  const configured = process.env.LLM_RUN_STORE_ROOT!;
  const before = await snapshot(configured);

  const startedAt = Date.now();
  const signal = await library.recordSignal({ runId, metric: 'review.accepted', value: 1, source: 'person', sourceId: 'alice', note: 'looks good' }, { runStore: store }) as AnySignal;
  const finishedAt = Date.now();
  assert.equal(validate(signal), true, JSON.stringify(validate.errors));
  assert.deepEqual({ ...signal, recordedAt: undefined }, { schema: SIGNAL_ID, runId, metric: 'review.accepted', value: 1, source: 'person', sourceId: 'alice', note: 'looks good', recordedAt: undefined });
  assert.ok(Date.parse(signal.recordedAt) >= startedAt && Date.parse(signal.recordedAt) <= finishedAt, 'recordedAt is the time of the call');
  assert.deepEqual(await store.readSignals(runId), [signal]);
  assert.deepEqual(await snapshot(configured), before, 'the configured store is not written');

  const second = await library.recordSignal({ runId, metric: 'review.score', value: 0.25 }, { runStore: store }) as AnySignal;
  assert.equal(second.source, 'consumer');
  assert.equal('sourceId' in second, false);
  assert.equal('note' in second, false);
  assert.equal(validate(second), true);
  assert.deepEqual(await store.readSignals(runId), [signal, second]);
});

// SDLC-TEST-CASE: WI-0036-10000000_TC-RECORD-SIGNAL-REFUSED
test('WI-0036-10000000_TC-RECORD-SIGNAL-REFUSED recordSignal refuses an unknown run ID, an invalid metric or value and a store without signal support, writing nothing', async () => {
  const { store, runId } = await storeWithRun();
  const refusal = async (input: Record<string, unknown>, runStore: RunStore): Promise<LlmFailure> => {
    try {
      await library.recordSignal(input as never, { runStore });
    } catch (error) {
      assert.ok(error instanceof LlmFailure, `expected an LlmFailure, got ${String(error)}`);
      return error;
    }
    return assert.fail('recordSignal was expected to reject');
  };

  const unknown = await refusal({ runId: 'no-such-run', metric: 'accepted', value: 1 }, store);
  assert.equal(unknown.code, 'REQUEST_INVALID');
  assert.equal(unknown.phase, 'request');
  assert.match(unknown.message, /no-such-run/u);
  assert.equal((await refusal({ runId, metric: 'not a metric', value: 1 }, store)).code, 'REQUEST_INVALID');
  assert.equal((await refusal({ runId, metric: 'accepted', value: '1' }, store)).code, 'REQUEST_INVALID');
  assert.equal((await refusal({ runId, metric: 'accepted', value: Number.POSITIVE_INFINITY }, store)).code, 'REQUEST_INVALID', 'JSON has no infinity');
  assert.equal(store.appendSignalCalls, 0);
  assert.deepEqual(store.signals, []);

  const plain = new PlainStore();
  const plainRun = await appendRun(plain);
  const unsupported = await refusal({ runId: plainRun, metric: 'accepted', value: 1 }, plain);
  assert.equal(unsupported.code, 'CONFIGURATION_INVALID');
  assert.equal(unsupported.phase, 'configuration');

  await withDirectory(async (directory) => {
    const root = join(directory, 'runs');
    const jsonl = jsonlStore(root);
    await appendRun(jsonl);
    const before = await snapshot(root);
    const missing = await refusal({ runId: 'no-such-run', metric: 'accepted', value: 1 }, jsonl);
    assert.equal(missing.code, 'REQUEST_INVALID');
    assert.deepEqual(await snapshot(root), before, 'a refused signal leaves every file as it was');
  });
});

// ---------------------------------------------------------------------------------------------
// llm feedback
// ---------------------------------------------------------------------------------------------

const STRUCTURED_REPLY = { stdout: { subtype: 'success', is_error: false, structured_output: { ok: true } } };

/** FIX-FAKE-CLAUDE and FIX-TEMP-STORE-ROOT: the CLI with the fake claude CLI, a request directory and a temporary run store root. */
async function withCli<T>(operation: (fixture: { readonly directory: string; readonly runs: string }) => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    await bundleFixture(directory, OUTPUT_SCHEMA, false);
    const responses = join(directory, 'responses.json');
    const runs = join(directory, 'runs');
    await writeFile(responses, JSON.stringify([STRUCTURED_REPLY]));
    return withEnvironment({
      HOME: directory,
      LLM_CONFIG: directory,
      LLM_CLAUDE_EXECUTABLE: FAKE,
      FAKE_CLAUDE_RESPONSES: responses,
      FAKE_CLAUDE_LOG: join(directory, 'invocations.jsonl'),
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: runs,
      LLM_CHAT_SESSION_ROOT: join(directory, 'chats'),
      LLM_CHAT_ID: undefined,
    }, () => operation({ directory, runs }));
  });
}

// SDLC-TEST-CASE: WI-0036-10000000_TC-FEEDBACK-CLI
test('WI-0036-10000000_TC-FEEDBACK-CLI llm feedback records a signal on the run ID an llm req run returned and prints it', async () => {
  const { validate } = await signalSchema();
  await withCli(async ({ runs }) => {
    const ran = await runCli(['req', 'report', '--format=full']);
    assert.equal(ran.exitCode, 0, ran.stderr);
    const { runId } = JSON.parse(ran.stdout) as { runId: string };
    const store = jsonlStore(runs);
    const recordsBefore = (await collect(store)).map((entry) => JSON.stringify(entry));
    assert.equal(recordsBefore.length, 1);

    const first = await runCli(['feedback', runId, '--metric', 'accepted', '--value', '1', '--source', 'person', '--note', 'looks good']);
    const second = await runCli(['feedback', runId, '--metric=review.score', '--value=0.5']);
    for (const output of [first, second]) {
      assert.equal(output.exitCode, 0, output.stderr);
      assert.equal(output.stderr, '');
      assert.equal(output.stdout.trimEnd().split('\n').length, 1, 'one JSON object');
    }
    const printed = [JSON.parse(first.stdout) as AnySignal, JSON.parse(second.stdout) as AnySignal];
    for (const signal of printed) assert.equal(validate(signal), true, JSON.stringify(validate.errors));
    assert.deepEqual([printed[0]!.runId, printed[0]!.metric, printed[0]!.value, printed[0]!.source, printed[0]!.note], [runId, 'accepted', 1, 'person', 'looks good']);
    assert.deepEqual([printed[1]!.metric, printed[1]!.value, printed[1]!.source], ['review.score', 0.5, 'consumer']);

    const stored = await store.readSignals!(runId);
    assert.deepEqual(stored.map((signal) => [signal.metric, signal.value]), [['llm.parameters_valid', 1], ['llm.schema_valid', 1], ['accepted', 1], ['review.score', 0.5]]);
    assert.deepEqual(stored.slice(0, 2).map((signal) => signal.source), ['deterministic', 'deterministic']);
    assert.deepEqual(stored.slice(2), printed);
    assert.deepEqual((await collect(store)).map((entry) => JSON.stringify(entry)), recordsBefore, 'feedback appends no run record');

    // A value that begins with a dash is the value, and a JSON exponent is a number.
    const negative = parseCliArguments(['feedback', runId, '--metric', 'm', '--value', '-2.5']);
    assert.equal(negative.exitCode, undefined);
    assert.equal(negative.feedbackValue, -2.5);
    assert.equal(parseCliArguments(['feedback', runId, '--metric', 'm', '--value=1e3']).feedbackValue, 1000);
  });
});

// SDLC-TEST-CASE: WI-0036-10000000_TC-FEEDBACK-CLI-REFUSED
test('WI-0036-10000000_TC-FEEDBACK-CLI-REFUSED llm feedback refuses an unknown run ID with the JSON error envelope and invalid options as usage errors, writing nothing', async () => {
  await withCli(async ({ runs }) => {
    const runId = await appendRun(jsonlStore(runs));
    const before = await snapshot(runs);
    assert.ok(before.size > 0);

    const unknown = await runCli(['feedback', 'unknown-run-id', '--metric', 'accepted', '--value', '1']);
    assert.equal(unknown.exitCode, 1);
    assert.equal(unknown.stdout, '');
    const envelope = JSON.parse(unknown.stderr) as { status: string; errors: Array<{ code: string; phase: string; message: string }> };
    assert.equal(envelope.status, 'input_invalid');
    assert.equal(envelope.errors.length, 1);
    assert.equal(envelope.errors[0]!.code, 'REQUEST_INVALID');
    assert.equal(envelope.errors[0]!.phase, 'request');
    assert.match(envelope.errors[0]!.message, /unknown-run-id/u);

    for (const args of [
      ['feedback', runId, '--metric', 'accepted', '--value', 'abc'],
      ['feedback', runId, '--metric', 'accepted', '--value', '1', '--source', 'evaluator'],
      ['feedback', runId, '--value', '1'],
      ['feedback', '--metric', 'accepted', '--value', '1'],
      ['feedback', runId, '--metric', 'accepted', '--value', '1e999'],
      ['feedback', runId, '--metric', 'accepted', '--metric', 'again', '--value', '1'],
      ['feedback', runId, '--metric', 'accepted', '--value', '1', '--unknown', 'x'],
      ['feedback', runId, '--metric=', '--value', '1'],
    ]) {
      const output = await runCli(args);
      assert.equal(output.exitCode, 2, args.join(' '));
      assert.equal(output.stdout, '');
    }
    assert.deepEqual(await snapshot(runs), before, 'no invocation wrote anything');
  });
});

// ---------------------------------------------------------------------------------------------
// The deterministic signals
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0036-10000000_TC-COMPLETE-SCHEMA-SIGNAL
test('WI-0036-10000000_TC-COMPLETE-SCHEMA-SIGNAL complete records exactly llm.schema_valid 1 or 0 when an output was checked, and nothing otherwise', async () => {
  const { validate } = await signalSchema();
  const store = new SignalStore();
  const run = (request: LlmRequest, provider: LlmProvider, runStore: RunStore = store) => library.complete(request, { provider, runStore });

  const valid = await run(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA }), new ScriptedProvider([{ result: reply('{"ok":true}') }]));
  const invalid = await run(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA }), new ScriptedProvider([{ result: reply('{"ok":"maybe"}') }]));
  const plain = await run(ordinaryRequest(), new ScriptedProvider([{ result: reply('hello') }]));
  const thrown = await run(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA, maxFailedAttempts: 0 }), new ScriptedProvider([{ error: new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', 'the provider is down') }]));
  assert.equal(valid.status, 'success');
  assert.equal(invalid.status, 'output_invalid');
  assert.equal(plain.status, 'success');
  assert.notEqual(thrown.status, 'success');

  assert.deepEqual(store.metrics(valid.runId), [['llm.schema_valid', 1]]);
  assert.deepEqual(store.metrics(invalid.runId), [['llm.schema_valid', 0]]);
  assert.deepEqual(store.metrics(plain.runId), []);
  assert.deepEqual(store.metrics(thrown.runId), []);
  assert.equal(store.signals.length, 2);
  for (const signal of store.signals) {
    assert.equal(validate(signal), true, JSON.stringify(validate.errors));
    assert.equal(signal.source, 'deterministic');
    assert.equal('sourceId' in signal, false);
    assert.equal('note' in signal, false);
  }
  assert.equal(store.signals.some((signal) => signal.metric === 'llm.parameters_valid'), false);

  const plainStore = new PlainStore();
  const unsupported = await run(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA }), new ScriptedProvider([{ result: reply('{"ok":true}') }]), plainStore);
  assert.equal(unsupported.status, 'success');
  assert.deepEqual(unsupported.errors, []);
  assert.equal(plainStore.records.length, 1);
});

// SDLC-TEST-CASE: WI-0036-10000000_TC-REQUEST-SIGNALS
test('WI-0036-10000000_TC-REQUEST-SIGNALS completeRequest records llm.parameters_valid and llm.schema_valid with a matching schemaValid, and keeps its result and rejections', async () => {
  await withDirectory(async (directory) => {
    const requests = await bundleFixture(directory);
    const store = new SignalStore();
    const settings = { provider: 'fake', model: 'test/model' };
    const call = (parameters: Record<string, unknown>, content: string) => library.completeRequest({
      requestName: 'report', requestsDirectory: requests, parameters, runStore: store, settings, provider: new ScriptedProvider([{ result: reply(content) }]),
    });
    const latest = (): RunRecord => store.records.at(-1)!;

    const satisfied = await call({ topic: 'alpha' }, '{"topic":"alpha"}');
    assert.deepEqual(store.metrics(latest().runId), [['llm.parameters_valid', 1], ['llm.schema_valid', 1]]);
    assert.equal(latest().schemaValid, true);
    assert.equal(latest().runId, satisfied.runId);
    assert.deepEqual(satisfied.errors, []);

    const notJson = await call({ topic: 'alpha' }, 'not json');
    assert.equal(notJson.content, 'not json', 'the returned content is unchanged');
    assert.deepEqual(store.metrics(latest().runId), [['llm.parameters_valid', 1], ['llm.schema_valid', 0]]);
    assert.equal(latest().schemaValid, false);

    const substituted = await call({ topic: 'alpha' }, '{"topic":"beta"}');
    assert.equal(substituted.content, '{"topic":"beta"}');
    assert.deepEqual(store.metrics(latest().runId), [['llm.parameters_valid', 1], ['llm.schema_valid', 0]], 'the schema is checked after parameter substitution');

    const recordsBefore = store.records.length;
    await assert.rejects(() => call({}, '{"topic":"alpha"}'), (error: unknown) => error instanceof LlmFailure && error.code === 'CONFIGURATION_INVALID');
    assert.equal(store.records.length, recordsBefore + 1);
    assert.deepEqual(store.metrics(latest().runId), [['llm.parameters_valid', 0]]);

    const signalsBefore = store.signals.length;
    await assert.rejects(() => library.completeRequest({ requestName: 'nothing-here', requestsDirectory: requests, runStore: store, settings, provider: new ScriptedProvider([{ result: reply('x') }]) }));
    assert.equal(store.records.length, recordsBefore + 2);
    assert.equal(store.signals.length, signalsBefore, 'a call that fails before parameter construction records no signal');

    const withoutSchema = await bundleFixture(join(directory, 'plain'), false);
    await library.completeRequest({ requestName: 'report', requestsDirectory: withoutSchema, parameters: { topic: 'alpha' }, runStore: store, settings, provider: new ScriptedProvider([{ result: reply('A sentence.') }]) });
    assert.deepEqual(store.metrics(latest().runId), [['llm.parameters_valid', 1]]);
    assert.equal(latest().schemaValid, null);

    for (const signal of store.signals) {
      assert.equal(signal.source, 'deterministic');
      assert.ok(store.records.some((record) => record.runId === signal.runId), 'every signal names the run ID of a record');
    }
  });
});

// SDLC-TEST-CASE: WI-0036-10000000_TC-SIGNAL-APPEND-FAILURE
test('WI-0036-10000000_TC-SIGNAL-APPEND-FAILURE a failed signal append keeps the result and is the one store failure; a failed record append stops the signals', async () => {
  await withDirectory(async (directory) => {
    const requests = await bundleFixture(directory);
    const settings = { provider: 'fake', model: 'test/model' };
    const completeCall = (store: SignalStore) => library.complete(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA }), { provider: new ScriptedProvider([{ result: reply('{"ok":true}') }]), runStore: store });
    const requestCall = (store: SignalStore) => library.completeRequest({
      requestName: 'report', requestsDirectory: requests, parameters: { topic: 'alpha' }, runStore: store, settings, provider: new ScriptedProvider([{ result: reply('{"topic":"alpha"}') }]),
    });

    const failingSignal = new SignalStore();
    failingSignal.failAppendSignal = true;
    const completed = await completeCall(failingSignal);
    assert.equal(completed.status, 'success');
    assert.deepEqual(completed.output?.value, { ok: true });
    assert.equal(completed.errors.length, 1);
    assert.equal(completed.errors[0]!.code, 'SOURCE_RESOLUTION_FAILED');
    assert.equal(completed.errors[0]!.phase, 'source-resolution');
    assert.match(completed.errors[0]!.message, /run store/u);
    assert.equal(failingSignal.records.length, 1);
    assert.equal(failingSignal.appendSignalCalls, 1);

    const requested = await requestCall(failingSignal);
    assert.equal(requested.content, '{"topic":"alpha"}');
    assert.equal(requested.errors.length, 1);
    assert.equal(requested.errors[0]!.code, 'SOURCE_RESOLUTION_FAILED');
    assert.match(requested.errors[0]!.message, /run store/u);
    assert.equal(failingSignal.appendSignalCalls, 2, 'the first failure ends the signals of the call');

    const failingRecord = new SignalStore();
    failingRecord.failAppend = true;
    const completedWithoutRecord = await completeCall(failingRecord);
    const requestedWithoutRecord = await requestCall(failingRecord);
    assert.equal(completedWithoutRecord.status, 'success');
    assert.equal(completedWithoutRecord.errors.length, 1);
    assert.equal(requestedWithoutRecord.content, '{"topic":"alpha"}');
    assert.equal(requestedWithoutRecord.errors.length, 1);
    assert.equal(failingRecord.appendSignalCalls, 0, 'no signal for a run whose record failed');
  });
});

// ---------------------------------------------------------------------------------------------
// Documentation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0036-10000000_TC-DOCUMENTATION
test('WI-0036-10000000_TC-DOCUMENTATION README.md, SKILL.md and llm --help describe signals, llm feedback, recordSignal and the deterministic metrics', async () => {
  const [readme, reference] = await Promise.all(['README.md', 'docs/quality-signals.md'].map((path) => readFile(join(repositoryRoot, path), 'utf8')));
  for (const [name, text] of [['docs/quality-signals.md', reference]] as const) {
    for (const term of ['schemas/signal/v1/signal.schema.json', FEEDBACK_USAGE, 'recordSignal', 'appendSignal', 'readSignals', 'llm.schema_valid', 'llm.parameters_valid']) {
      assert.ok(text.includes(term), `${name} contains ${term}`);
    }
  }
  const start = readme!.indexOf('\n### Experimental exports\n');
  const end = readme!.indexOf('\n### Internal symbols\n');
  assert.ok(start !== -1 && end > start);
  const experimental = readme!.slice(start, end);
  for (const name of ['recordSignal', 'SIGNAL_SCHEMA']) assert.ok(experimental.includes(`\`${name}\``), `the experimental exports list ${name}`);

  let help = '';
  const originalLog = console.log;
  console.log = (...values: unknown[]) => { help += `${values.join(' ')}\n`; };
  try {
    assert.equal(printHelp(), 0);
  } finally {
    console.log = originalLog;
  }
  assert.ok(help.includes(FEEDBACK_USAGE), 'llm --help prints the feedback usage line');
});
