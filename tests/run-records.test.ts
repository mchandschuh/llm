import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { printHelp } from '../src/cli/help.js';
import { LlmFailure } from '../src/errors.js';
import { resolveRequestVariant } from '../src/request.js';
// Looked up at call time, so the file also loads against a source that has no run records yet.
import * as library from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import type { LlmProvider, LlmRequest, ProviderCompletionRequest, ProviderCompletionResponse, ToolInvoker } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_RECORD_ID = 'https://schemas.handschuh.dev/llm/run-record/v1';
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const ORIGINAL_HOME = process.env.HOME;
const UNKNOWN_COST = { amount: null, currency: null, source: 'unknown' } as const;
const REQUIRED = ['schema', 'runId', 'tags', 'inputDigest', 'provider', 'model', 'attempts', 'failedAttempts', 'correctionRetries', 'toolRounds', 'toolCalls', 'stopReason', 'startedAt', 'durationMs', 'usage', 'cost', 'status', 'schemaValid', 'errorCodes'];
const DIGEST_A = 'a'.repeat(64);

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

async function compiled(path: string): Promise<{ readonly schema: Record<string, any>; readonly validate: ValidateFunction }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Record<string, any>;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

const runRecordSchema = await compiled('schemas/run-record/v1/run-record.schema.json').catch(() => undefined);
const responseSchema = await compiled('schemas/response/v2/response.schema.json');

function validatesRecord(value: unknown): boolean {
  return runRecordSchema !== undefined && runRecordSchema.validate(value) === true;
}

function assertRecord(value: unknown, label = 'record'): asserts value is RunRecord {
  assert.equal(validatesRecord(value), true, `${label} must validate against run-record/v1: ${JSON.stringify(runRecordSchema?.validate.errors ?? 'schemas/run-record/v1 is missing')}`);
}

function assertResponse(value: unknown, label = 'response'): void {
  assert.equal(responseSchema.validate(value), true, `${label} must validate against response/v2: ${JSON.stringify(responseSchema.validate.errors)}`);
}

/** A valid record that has only the required members. */
function minimalRecord(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    schema: RUN_RECORD_ID,
    runId: 'run-0001',
    tags: {},
    inputDigest: null,
    provider: null,
    model: null,
    attempts: 0,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: null,
    startedAt: '2026-01-01T10:00:00.000Z',
    durationMs: 0,
    usage: {},
    cost: UNKNOWN_COST,
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  };
}

/** An in-memory store that keeps what it is given and can be made to fail. */
class MemoryStore implements RunStore {
  readonly records: RunRecord[] = [];
  failure: Error | undefined;

  async append(record: RunRecord): Promise<void> {
    if (this.failure) throw this.failure;
    this.records.push(structuredClone(record));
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
  readonly gate?: Promise<void>;
  readonly started?: () => void;
}

/** An injected provider that plays its steps in order, repeating the last one. */
class ScriptedProvider implements LlmProvider {
  readonly calls: ProviderCompletionRequest[] = [];

  constructor(private readonly steps: readonly Step[], readonly validation?: LlmProvider['validate']) {
    if (validation) this.validate = validation;
  }

  validate?: LlmProvider['validate'];

  async complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse> {
    this.calls.push(request);
    const step = this.steps[Math.min(this.calls.length - 1, this.steps.length - 1)]!;
    step.started?.();
    if (step.gate) await step.gate;
    if (step.error) throw step.error;
    return step.result!;
  }
}

function reply(content: string | null, report?: Record<string, unknown>, extra: Partial<ProviderCompletionResponse> = {}): ProviderCompletionResponse {
  return { content, toolCalls: [], decision: 'stop', ...(report === undefined ? {} : { report }), ...extra } as ProviderCompletionResponse;
}

const REPORT = { usage: { inputTokens: 3, outputTokens: 2 }, cost: { amount: 0.5, currency: 'USD' }, model: 'reported-model' };

function ordinaryRequest(overrides: Record<string, unknown> = {}): LlmRequest {
  return { schema: library.REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model', ...overrides } as LlmRequest;
}

const OUTPUT_SCHEMA = { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } };
const TOOL = { name: 'lookup', description: 'Look one record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const CALL = { id: 'call-1', name: 'lookup', arguments: {} };

function toolRequest(autoInvoke: boolean, overrides: Record<string, unknown> = {}): LlmRequest {
  return ordinaryRequest({ toolOptions: { tools: [TOOL], autoInvoke, maxRounds: 3, maxCalls: 8 }, ...overrides });
}

const invoker: ToolInvoker = { async invoke() { return { found: true }; } };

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

/** Run `operation` with a new temporary directory, which is removed afterwards. */
async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-run-records-'));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** FIX-REQUEST-BUNDLE: a configuration root with the request `report`, which requires the parameter `topic`. */
async function bundleFixture(root: string, outputSchema = true): Promise<{ readonly requests: string; readonly bundle: string }> {
  const requests = join(root, 'requests');
  const bundle = join(requests, 'report');
  await mkdir(bundle, { recursive: true });
  await writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests }));
  await writeFile(join(bundle, 'report.prompt.md'), 'Write one sentence about $${topic}$$.');
  await writeFile(join(bundle, 'report.prompt.system.md'), 'You write about $${topic}$$.');
  if (outputSchema) await writeFile(join(bundle, 'report.outputSchema.json'), JSON.stringify({ type: 'string', description: 'A sentence about $${topic}$$.' }));
  await writeFile(join(bundle, 'report.parameters.schema.json'), JSON.stringify({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['topic'],
    properties: { topic: { type: 'string' } },
  }));
  return { requests, bundle };
}

async function filesUnder(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if ((await stat(join(root, name))).isFile()) files.set(name, await readFile(join(root, name)));
  }
  return files;
}

async function recordsUnder(root: string): Promise<Record<string, any>[]> {
  const records: Record<string, any>[] = [];
  for (const [, content] of [...await filesUnder(root)].sort(([left], [right]) => left.localeCompare(right))) {
    for (const line of content.toString('utf8').split('\n').filter(Boolean)) records.push(JSON.parse(line) as Record<string, any>);
  }
  return records;
}

async function collect(store: RunStore, range?: { from?: Date; to?: Date }): Promise<RunStoreEntry[]> {
  const entries: RunStoreEntry[] = [];
  for await (const entry of store.iterate(range)) entries.push(entry);
  return entries;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------------------------
// run-record/v1
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0033-10000000_TC-SCHEMA-ACCEPTS
test('WI-0033-10000000_TC-SCHEMA-ACCEPTS run-record/v1 accepts its examples, a minimal record, a record with every optional member and response/v2 usage and cost', () => {
  assert.ok(runRecordSchema, 'schemas/run-record/v1/run-record.schema.json must exist and compile');
  const { schema } = runRecordSchema;
  assert.ok(Array.isArray(schema.examples) && schema.examples.length >= 3);
  for (const example of schema.examples as unknown[]) assertRecord(example, 'a run-record/v1 example');
  assertRecord(minimalRecord(), 'a record with only the required members');
  assertRecord(minimalRecord({
    requestName: 'report',
    requestDirectory: '/requests/report',
    variant: { digest: DIGEST_A, name: 'concise' },
    parentRunId: 'run-0000',
    evaluationId: 'eval-1',
  }), 'a record with every optional member');
  assertRecord(minimalRecord({ requestDirectory: null, variant: { digest: DIGEST_A }, inputDigest: DIGEST_A, provider: 'claude', model: 'sonnet', schemaValid: true }), 'a record with a null directory');
  const response = (responseSchema.schema.examples as Record<string, any>[]).find((example) => example.cost?.source === 'reported');
  assert.ok(response, 'response/v2 has an example with a reported cost');
  assertRecord(minimalRecord({ usage: response.usage, cost: response.cost }), 'a record with the usage and cost of a response/v2 example');

  assert.equal(library.RUN_RECORD_SCHEMA, RUN_RECORD_ID);
  assert.equal(schema.$id, RUN_RECORD_ID);
  assert.equal(schema.properties.schema.const, RUN_RECORD_ID);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...schema.required].sort(), [...REQUIRED].sort());
  for (const optional of ['requestName', 'requestDirectory', 'variant', 'parentRunId', 'evaluationId']) {
    assert.ok(optional in schema.properties && !schema.required.includes(optional), `${optional} is an optional member`);
  }
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-SCHEMA-REJECTS
test('WI-0033-10000000_TC-SCHEMA-REJECTS run-record/v1 rejects a missing required member, an unknown member, an invalid variant, tag, count, cost and input digest', () => {
  assert.ok(runRecordSchema, 'schemas/run-record/v1/run-record.schema.json must exist and compile');
  assertRecord(minimalRecord(), 'the unmodified record');
  const rejected: Array<readonly [string, Record<string, any>]> = [];
  for (const member of REQUIRED) {
    const record = minimalRecord();
    delete record[member];
    rejected.push([`without ${member}`, record]);
  }
  rejected.push(
    ['with a parameters member', minimalRecord({ parameters: { topic: 'alpha' } })],
    ['with an output member', minimalRecord({ output: 'text' })],
    ['with a variant without digest', minimalRecord({ variant: { name: 'concise' } })],
    ['with a short variant digest', minimalRecord({ variant: { digest: 'abc' } })],
    ['with an upper-case variant digest', minimalRecord({ variant: { digest: 'A'.repeat(64) } })],
    ['with a tag whose value is not a string', minimalRecord({ tags: { run: 7 } })],
    ['with a tag without a name', minimalRecord({ tags: { '': 'x' } })],
    ['with a negative attempts', minimalRecord({ attempts: -1 })],
    ['with a reported cost without an amount', minimalRecord({ cost: { amount: null, currency: 'USD', source: 'reported' } })],
    ['with a short input digest', minimalRecord({ inputDigest: 'abc' })],
    ['with an upper-case input digest', minimalRecord({ inputDigest: 'A'.repeat(64) })],
    ['with an input digest that is not a string or null', minimalRecord({ inputDigest: 7 })],
    ['with another schema identifier', minimalRecord({ schema: 'https://schemas.handschuh.dev/llm/run-record/v2' })],
    ['with an empty status', minimalRecord({ status: '' })],
    ['with a started time that is not a date-time', minimalRecord({ startedAt: 'yesterday' })],
  );
  for (const [label, record] of rejected) assert.equal(validatesRecord(record), false, `a record ${label} must be rejected`);
});

// ---------------------------------------------------------------------------------------------
// Run store configuration
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0033-10000000_TC-STORE-CONFIGURATION
test('WI-0033-10000000_TC-STORE-CONFIGURATION resolveRunStoreConfig layers the config files and the environment, defaults to jsonl under ~/.llm/runs, and a registered type receives records', async () => {
  await withDirectory(async (directory) => {
    const home = join(directory, 'home');
    const environment = join(directory, 'environment');
    const [rootA, rootB, rootC] = ['a', 'b', 'c'].map((name) => join(directory, `root-${name}`));
    await mkdir(join(home, '.llm'), { recursive: true });
    await mkdir(environment, { recursive: true });
    await writeFile(join(home, '.llm', 'config.json'), JSON.stringify({ runStore: { rootDirectory: rootA } }));
    await writeFile(join(environment, 'config.json'), JSON.stringify({ runStore: { rootDirectory: rootB } }));
    const options = { workingDirectory: directory, homeDirectory: home };

    assert.deepEqual(library.resolveRunStoreConfig({ ...options, environment: { LLM_CONFIG: environment } }), { type: 'jsonl', rootDirectory: rootB });
    assert.deepEqual(library.resolveRunStoreConfig({ ...options, environment: { LLM_CONFIG: environment, LLM_RUN_STORE_ROOT: rootC } }), { type: 'jsonl', rootDirectory: rootC });
    assert.deepEqual(library.resolveRunStoreConfig({ ...options, environment: {} }), { type: 'jsonl', rootDirectory: rootA });
    const empty = join(directory, 'empty-home');
    await mkdir(empty);
    assert.deepEqual(library.resolveRunStoreConfig({ workingDirectory: directory, homeDirectory: empty, environment: {} }), { type: 'jsonl', rootDirectory: join(empty, '.llm', 'runs') });

    // A registered type named by the configuration is the store a call without a `runStore` option appends to.
    const store = new MemoryStore();
    library.RunStoreFactory.register('recording-test', () => store);
    await writeFile(join(environment, 'config.json'), JSON.stringify({ runStore: { type: 'recording-test' } }));
    const response = await withEnvironment({ HOME: home, LLM_CONFIG: environment, LLM_RUN_STORE: undefined, LLM_RUN_STORE_ROOT: undefined }, () =>
      library.complete(ordinaryRequest(), { provider: new ScriptedProvider([{ result: reply('hello') }]) }));
    assert.equal(response.status, 'success');
    assert.deepEqual(response.errors, []);
    assert.equal(store.records.length, 1);
    assert.equal(store.records[0]!.runId, response.runId);
  });
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-STORE-CONFIGURATION-INVALID
test('WI-0033-10000000_TC-STORE-CONFIGURATION-INVALID an invalid run-store configuration fails with CONFIGURATION_INVALID', async () => {
  await withDirectory(async (directory) => {
    const environment = join(directory, 'environment');
    await mkdir(environment);
    const options = { workingDirectory: directory, homeDirectory: join(directory, 'home') };
    const code = (operation: () => unknown): unknown => {
      try {
        operation();
      } catch (error) {
        assert.ok(error instanceof LlmFailure, `expected an LlmFailure, got ${String(error)}`);
        return error.code;
      }
      return assert.fail('the call was expected to throw');
    };
    assert.equal(code(() => library.resolveRunStoreConfig({ ...options, environment: { LLM_RUN_STORE_ROOT: 'relative/runs' } })), 'CONFIGURATION_INVALID');
    await writeFile(join(environment, 'config.json'), JSON.stringify({ runStore: { type: '' } }));
    assert.equal(code(() => library.resolveRunStoreConfig({ ...options, environment: { LLM_CONFIG: environment } })), 'CONFIGURATION_INVALID');
    await writeFile(join(environment, 'config.json'), JSON.stringify({ runStore: { type: 42 } }));
    assert.equal(code(() => library.resolveRunStoreConfig({ ...options, environment: { LLM_CONFIG: environment } })), 'CONFIGURATION_INVALID');
    const empty = join(directory, 'store');
    await mkdir(empty);
    assert.equal(code(() => library.RunStoreFactory.createRunStore({ type: 'unregistered-type', rootDirectory: empty })), 'CONFIGURATION_INVALID');
    assert.deepEqual(await readdir(empty), []);
  });
});

// ---------------------------------------------------------------------------------------------
// The jsonl store
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0033-10000000_TC-JSONL-APPEND-READ-ITERATE
test('WI-0033-10000000_TC-JSONL-APPEND-READ-ITERATE the jsonl store appends lines without rewriting, reads records by run ID and iterates a time range', async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, 'not', 'yet', 'runs');
    const store = library.RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
    await assert.rejects(() => stat(root), 'creating the store does not touch the file system');
    const records = [
      minimalRecord({ runId: 'run-a', startedAt: '2026-01-01T00:00:00.000Z', requestName: 'report' }),
      minimalRecord({ runId: 'run-b', startedAt: '2026-01-01T23:59:59.999Z', tags: { team: 'core' } }),
      minimalRecord({ runId: 'run-c', startedAt: '2026-01-02T00:00:00.000Z', inputDigest: DIGEST_A }),
    ] as unknown as RunRecord[];
    for (const record of records) {
      const before = await filesUnder(root);
      await store.append(record);
      const after = await filesUnder(root);
      for (const [name, content] of before) {
        assert.ok(after.get(name)?.subarray(0, content.length).equals(content), `${name} keeps the bytes it had before the append`);
      }
      assert.ok(after.size >= before.size);
    }
    assert.ok((await stat(root)).isDirectory());
    for (const record of records) assert.deepEqual(await store.read(record.runId), record);
    assert.equal(await store.read('unknown-run'), undefined);

    const firstDay = await collect(store, { from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-01-01T23:59:59.999Z') });
    assert.deepEqual(firstDay, [{ record: records[0] }, { record: records[1] }]);
    const all = await collect(store);
    assert.deepEqual(all.map((entry) => ('record' in entry ? entry.record.runId : 'invalid')).sort(), ['run-a', 'run-b', 'run-c']);
    assert.deepEqual(await collect(store, { from: new Date('2026-01-02T00:00:00Z') }), [{ record: records[2] }]);
  });
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-JSONL-INVALID-LINES
test('WI-0033-10000000_TC-JSONL-INVALID-LINES the jsonl store reports invalid lines with file and line number, rejects reading an invalid record, and refuses an invalid append', async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, 'runs');
    const store = library.RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
    const valid = [
      minimalRecord({ runId: 'run-a', startedAt: '2026-01-01T10:00:00.000Z' }),
      minimalRecord({ runId: 'run-b', startedAt: '2026-01-01T11:00:00.000Z' }),
    ] as unknown as RunRecord[];
    for (const record of valid) await store.append(record);
    const [name] = [...await filesUnder(root)].map(([file]) => file);
    assert.ok(name);
    const path = join(root, name);
    const { usage: _usage, ...withoutUsage } = minimalRecord({ runId: 'broken-run' });
    await appendFile(path, `not json\n${JSON.stringify(withoutUsage)}\n`);

    const entries = await collect(store);
    assert.deepEqual(entries.filter((entry) => 'record' in entry).map((entry) => (entry as { record: RunRecord }).record), valid);
    const invalid = entries.filter((entry) => 'invalid' in entry).map((entry) => (entry as { invalid: { file: string; line: number } }).invalid);
    assert.equal(invalid.length, 2);
    assert.deepEqual(invalid.map(({ file, line }) => [file, line]), [[path, 3], [path, 4]]);

    await assert.rejects(() => store.read('broken-run'), (error: Error) => error.message.includes(path) && /line 4\b/u.test(error.message));
    assert.deepEqual(await store.read('run-a'), valid[0]);

    const { runId: _runId, ...withoutRunId } = minimalRecord();
    const before = await filesUnder(root);
    await assert.rejects(() => store.append(withoutRunId as unknown as RunRecord));
    assert.deepEqual(await filesUnder(root), before, 'a refused append leaves every file byte for byte unchanged');
  });
});

// ---------------------------------------------------------------------------------------------
// Recording in complete and chat
// ---------------------------------------------------------------------------------------------

function assertMirrors(record: RunRecord, response: Record<string, any>): void {
  for (const member of ['runId', 'provider', 'model', 'startedAt', 'durationMs', 'usage', 'cost', 'status', 'failedAttempts', 'toolRounds', 'toolCalls'] as const) {
    assert.deepEqual(record[member], response[member], `the record's ${member} equals the response's`);
  }
  assert.deepEqual(record.errorCodes, response.errors.map((error: { code: string }) => error.code));
  for (const absent of ['requestName', 'requestDirectory', 'variant', 'parentRunId', 'evaluationId']) assert.equal(absent in record, false, `${absent} is not recorded by complete`);
}

// SDLC-TEST-CASE: WI-0033-10000000_TC-COMPLETE-RECORD
test('WI-0033-10000000_TC-COMPLETE-RECORD complete appends one record per call that matches the response on the ordinary and the tool-capable path', async () => {
  const store = new MemoryStore();
  const options = { runStore: store };

  // Ordinary path: a failed attempt, an output that fails the schema, a valid output.
  const flaky = new ScriptedProvider([
    { error: Object.assign(new Error('provider unavailable'), { report: REPORT }) },
    { result: reply('not json', REPORT) },
    { result: reply('{"ok":true}', REPORT) },
  ]);
  const first = await library.complete(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA, maxFailedAttempts: 2, maxIterations: 3 }), { ...options, provider: flaky, tags: { team: 'a' } });
  assert.equal(first.status, 'success');
  assert.equal(store.records.length, 1);
  const [recorded] = store.records;
  assertRecord(recorded, 'the ordinary record');
  assertMirrors(recorded, first as unknown as Record<string, any>);
  assert.equal(recorded.attempts, 3);
  assert.equal(recorded.failedAttempts, 1);
  assert.equal(recorded.correctionRetries, 1);
  assert.equal(recorded.stopReason, 'stop');
  assert.equal(recorded.schemaValid, true);
  assert.deepEqual(recorded.errorCodes, []);
  assert.deepEqual(recorded.tags, { team: 'a' });
  assert.equal(recorded.status, 'success');
  assert.notEqual(recorded.inputDigest, null);

  // Tool-capable path with autoInvoke: one tool round.
  const tooled = new ScriptedProvider([
    { result: reply(null, undefined, { toolCalls: [[CALL]], decision: 'continue' }) },
    { result: reply('done') },
  ]);
  const second = await library.complete(toolRequest(true), { ...options, provider: tooled, toolInvoker: invoker });
  assert.equal(second.status, 'success');
  assert.equal(store.records.length, 2);
  assertRecord(store.records[1], 'the autoInvoke record');
  assertMirrors(store.records[1]!, second as unknown as Record<string, any>);
  assert.equal(store.records[1]!.toolRounds, 1);
  assert.equal(store.records[1]!.toolCalls, 1);
  assert.equal(store.records[1]!.attempts, 2);
  assert.equal(store.records[1]!.stopReason, 'stop');

  // Tool-capable path without autoInvoke: the call ends with its tool calls pending.
  const pending = await library.complete(toolRequest(false), { ...options, provider: new ScriptedProvider([{ result: reply(null, undefined, { toolCalls: [[CALL]], decision: 'continue' }) }]) });
  assert.equal(pending.status, 'tool_calls_pending');
  assert.equal(store.records.length, 3);
  assertRecord(store.records[2], 'the pending record');
  assertMirrors(store.records[2]!, pending as unknown as Record<string, any>);
  assert.equal(store.records[2]!.stopReason, 'continue');

  // No output schema and no tags.
  const plain = await library.complete(ordinaryRequest(), { ...options, provider: new ScriptedProvider([{ result: reply('hello') }]) });
  assert.equal(store.records.length, 4);
  assertRecord(store.records[3], 'the plain record');
  assertMirrors(store.records[3]!, plain as unknown as Record<string, any>);
  assert.equal(store.records[3]!.schemaValid, null);
  assert.deepEqual(store.records[3]!.tags, {});
  assert.equal(new Set(store.records.map((record) => record.runId)).size, 4);
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-COMPLETE-FAILURE-RECORDS
test('WI-0033-10000000_TC-COMPLETE-FAILURE-RECORDS every failure outcome of complete appends exactly one matching record', async () => {
  const store = new MemoryStore();
  const run = async (request: unknown, provider: LlmProvider, extra: Record<string, unknown> = {}): Promise<{ readonly response: Record<string, any>; readonly record: RunRecord }> => {
    const before = store.records.length;
    const response = await library.complete(request, { runStore: store, provider, ...extra }) as unknown as Record<string, any>;
    assert.equal(store.records.length, before + 1, `${response.status} appends exactly one record`);
    const record = store.records.at(-1)!;
    assertRecord(record, `the ${response.status} record`);
    assert.equal(record.runId, response.runId);
    assert.equal(record.status, response.status);
    assert.deepEqual(record.errorCodes, response.errors.map((error: { code: string }) => error.code));
    return { response, record };
  };

  const never = new ScriptedProvider([{ result: reply('unused') }]);
  const invalid = await run({ schema: library.REQUEST_SCHEMA, task: 'x', unknownMember: 1 }, never);
  assert.equal(invalid.record.status, 'input_invalid');
  assert.equal(invalid.record.provider, null);
  assert.equal(invalid.record.model, null);
  assert.equal(invalid.record.inputDigest, null);
  assert.equal(invalid.record.stopReason, null);
  assert.equal(invalid.record.attempts, 0);

  const refusing = new ScriptedProvider([{ result: reply('unused') }], async () => ({ success: false, errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message: 'no credentials' }] }));
  const misconfigured = await run(ordinaryRequest(), refusing);
  assert.equal(misconfigured.record.status, 'configuration_error');
  assert.equal(misconfigured.record.attempts, 0);

  const throwing = new ScriptedProvider([{ error: new Error('down') }]);
  const exhausted = await run(ordinaryRequest({ maxFailedAttempts: 2 }), throwing);
  assert.equal(exhausted.record.status, 'attempts_exhausted');
  assert.equal(exhausted.record.attempts, 2);
  assert.equal(exhausted.record.failedAttempts, 2);

  const wrong = new ScriptedProvider([{ result: reply('{"ok":"yes"}') }]);
  const output = await run(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA, maxIterations: 2 }), wrong);
  assert.equal(output.record.status, 'output_invalid');
  assert.equal(output.record.schemaValid, false);
  assert.equal(output.record.attempts, 2);
  assert.equal(output.record.correctionRetries, 1);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await run(toolRequest(false), never, { signal: controller.signal });
  assert.equal(cancelled.record.status, 'cancelled');
  assert.equal(never.calls.length, 0, 'the validation and cancelled calls never reach the provider');
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-CHAT-TURN-RECORDS
test('WI-0033-10000000_TC-CHAT-TURN-RECORDS every chat turn, the blocked one included, appends exactly one record with the session tags', async () => {
  const store = new MemoryStore();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let started: () => void = () => undefined;
  const providerStarted = new Promise<void>((resolveStarted) => { started = resolveStarted; });
  const provider = new ScriptedProvider([
    { result: reply('one') },
    { result: reply('two') },
    { result: reply('three'), gate, started },
  ]);
  const session = library.chatFactory.createSession({ request: ordinaryRequest(), provider, runStore: store, tags: { session: 'x' } });
  const first = await session.sendUserMessage('first');
  const second = await session.sendUserMessage('second');
  const active = session.sendUserMessage('third');
  await providerStarted;
  const blocked = await session.sendUserMessage('fourth');
  assert.equal(blocked.blocked, true);
  release();
  const third = await active;

  assert.equal(store.records.length, 4);
  const turns = [first, second, blocked, third];
  assert.deepEqual([...store.records.map((record) => record.runId)].sort(), turns.map((turn) => turn.response.runId).sort());
  for (const record of store.records) {
    assertRecord(record, 'a chat turn record');
    assert.deepEqual(record.tags, { session: 'x' });
  }
  const blockedRecord = store.records.find((record) => record.runId === blocked.response.runId)!;
  assert.equal(blockedRecord.status, 'tool_calls_pending');
  assert.equal(blockedRecord.provider, null);
  assert.equal(blockedRecord.model, null);
  assert.equal(blockedRecord.attempts, 0);
  for (const turn of [first, second, third]) {
    const record = store.records.find((candidate) => candidate.runId === turn.response.runId)!;
    assert.equal(record.status, 'success');
    assertMirrors(record, turn.response as unknown as Record<string, any>);
  }
});

// ---------------------------------------------------------------------------------------------
// Recording in completeRequest
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0033-10000000_TC-COMPLETE-REQUEST-RECORD
test('WI-0033-10000000_TC-COMPLETE-REQUEST-RECORD completeRequest appends one record per call with request name, bundle directory, the dry-run variant digest and the input digest', async () => {
  await withDirectory(async (directory) => {
    const { requests, bundle } = await bundleFixture(directory);
    const store = new MemoryStore();
    const provider = new ScriptedProvider([{ result: reply('A sentence.', REPORT) }]);
    const base = { requestName: 'report', requestsDirectory: requests, provider, runStore: store, tags: { ci: '1' }, settings: { provider: 'fake', model: 'test/model' } };
    const alpha = await library.completeRequest({ ...base, parameters: { topic: 'alpha' } });
    const beta = await library.completeRequest({ ...base, parameters: { topic: 'beta' } });
    assert.deepEqual(alpha.errors, []);
    assert.equal(store.records.length, 2);

    const variant = await resolveRequestVariant({ ...base, parameters: { topic: 'alpha' } });
    for (const [record, result] of [[store.records[0]!, alpha], [store.records[1]!, beta]] as const) {
      assertRecord(record, 'a completeRequest record');
      for (const member of ['runId', 'provider', 'model', 'startedAt', 'durationMs', 'usage', 'cost'] as const) assert.deepEqual(record[member], result[member], member);
      assert.equal(record.status, 'success');
      assert.equal(record.attempts, 1);
      assert.equal(record.failedAttempts, 0);
      assert.equal(record.correctionRetries, 0);
      assert.equal(record.toolRounds, 0);
      assert.equal(record.toolCalls, 0);
      assert.equal(record.stopReason, 'stop');
      assert.equal(record.schemaValid, false);
      assert.deepEqual(record.errorCodes, []);
      assert.equal(record.requestName, 'report');
      assert.equal(record.requestDirectory, await realpath(bundle));
      assert.deepEqual(record.tags, { ci: '1' });
      assert.deepEqual(record.variant, { digest: variant.digest });
    }
    assert.notEqual(store.records[0]!.inputDigest, store.records[1]!.inputDigest);
    assert.notEqual(store.records[0]!.inputDigest, null);
  });
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-COMPLETE-REQUEST-FAILURE-RECORDS
test('WI-0033-10000000_TC-COMPLETE-REQUEST-FAILURE-RECORDS a rejected completeRequest still rejects as today and appends exactly one record', async () => {
  await withDirectory(async (directory) => {
    const { requests, bundle } = await bundleFixture(directory);
    const store = new MemoryStore();
    const settings = { provider: 'fake', model: 'test/model' };
    const rejection = async (options: Record<string, unknown>): Promise<LlmFailure> => {
      const before = store.records.length;
      try {
        await library.completeRequest({ requestName: 'report', requestsDirectory: requests, runStore: store, settings, ...options } as Parameters<typeof library.completeRequest>[0]);
      } catch (error) {
        assert.ok(error instanceof LlmFailure, `expected an LlmFailure, got ${String(error)}`);
        assert.equal(store.records.length, before + 1, 'the rejected call appends exactly one record');
        assertRecord(store.records.at(-1), 'the record of a rejected call');
        return error;
      }
      return assert.fail('the call was expected to reject');
    };

    const unused = new ScriptedProvider([{ result: reply('must not run') }]);
    const missing = await rejection({ provider: unused });
    assert.equal(missing.code, 'CONFIGURATION_INVALID');
    assert.match(missing.message, /topic/u);
    assert.equal(unused.calls.length, 0);
    const first = store.records[0]!;
    assert.equal(first.status, 'configuration_error');
    assert.deepEqual(first.errorCodes, ['CONFIGURATION_INVALID']);
    assert.equal(first.requestName, 'report');
    assert.equal(first.requestDirectory, await realpath(bundle));
    assert.equal(first.provider, null);
    assert.equal(first.model, null);
    assert.equal(first.inputDigest, null);
    assert.equal(first.attempts, 0);
    assert.notEqual(first.runId, '');

    const failure = new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', 'the provider is down');
    const thrown = await rejection({ parameters: { topic: 'alpha' }, provider: new ScriptedProvider([{ error: failure }]) });
    assert.equal(thrown, failure, 'the provider error is rethrown unchanged');
    const second = store.records[1]!;
    assert.equal(second.status, 'provider_error');
    assert.deepEqual(second.errorCodes, ['PROVIDER_REQUEST_FAILED']);
    assert.equal(second.attempts, 1);
    assert.equal(second.failedAttempts, 1);
    assert.match(second.variant?.digest ?? '', /^[0-9a-f]{64}$/u);
    assert.equal(second.provider, 'fake');
    assert.notEqual(second.runId, first.runId);

    await withEnvironment({ HOME: directory, LLM_CONFIG: directory }, async () => {
      const unknown = await rejection({ requestName: 'nothing-here', requestsDirectory: undefined, parameters: { topic: 'alpha' }, provider: unused });
      assert.equal(unknown.code, 'CONFIGURATION_INVALID');
    });
    const third = store.records[2]!;
    assert.equal(third.requestName, 'nothing-here');
    assert.equal(third.requestDirectory, null);
    assert.equal(third.status, 'configuration_error');
  });
});

// ---------------------------------------------------------------------------------------------
// Store failures
// ---------------------------------------------------------------------------------------------

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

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

const MODEL_TEXT = 'model text';
const CLI_ENVELOPE = { stdout: { subtype: 'success', is_error: false, result: MODEL_TEXT, usage: { input_tokens: 11, output_tokens: 7 }, total_cost_usd: 0.0123, modelUsage: { 'claude-sonnet-test-1': { inputTokens: 11, outputTokens: 7, costUSD: 0.0123 } } } };

interface CliFixture {
  readonly directory: string;
  /** The run store root of the invocations. */
  readonly runs: string;
  /** The log of the fake claude CLI: one line per invocation. */
  readonly log: string;
}

/** FIX-FAKE-CLAUDE and FIX-REQUEST-BUNDLE: the CLI with the fake claude CLI, a request directory and a temporary run store root. */
async function withCli<T>(operation: (fixture: CliFixture) => Promise<T>, extra: Readonly<Record<string, string | undefined>> = {}): Promise<T> {
  return withDirectory(async (directory) => {
    // The claude CLI is asked for structured output when there is an output schema, which the fake does not give.
    const { requests } = await bundleFixture(directory, false);
    await mkdir(join(requests, 'summarize'));
    await writeFile(join(requests, 'summarize', 'summarize.prompt.md'), 'Summarize: $${content}$$');
    await writeFile(join(requests, 'summarize', 'summarize.parameters.schema.json'), JSON.stringify({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: { content: { type: 'string' } },
    }));
    const responses = join(directory, 'responses.json');
    const log = join(directory, 'invocations.jsonl');
    const runs = join(directory, 'runs');
    await writeFile(responses, JSON.stringify([CLI_ENVELOPE]));
    return withEnvironment({
      HOME: directory,
      LLM_CONFIG: directory,
      LLM_CLAUDE_EXECUTABLE: FAKE,
      FAKE_CLAUDE_RESPONSES: responses,
      FAKE_CLAUDE_LOG: log,
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: runs,
      LLM_CHAT_SESSION_ROOT: join(directory, 'chats'),
      LLM_CHAT_ID: undefined,
      ...extra,
    }, () => operation({ directory, runs, log }));
  });
}

async function invocations(log: string): Promise<number> {
  return (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
}

// SDLC-TEST-CASE: WI-0033-10000000_TC-STORE-FAILURE-REPORTED
test('WI-0033-10000000_TC-STORE-FAILURE-REPORTED a failed append or an unresolvable store is reported in the response errors and keeps the result', async () => {
  const failing = new MemoryStore();
  failing.failure = new Error('disk full');
  const provider = () => new ScriptedProvider([{ result: reply('the answer') }]);

  const response = await library.complete(ordinaryRequest(), { provider: provider(), runStore: failing });
  assert.equal(response.status, 'success');
  assert.equal(response.output?.value, 'the answer');
  assert.equal(response.errors.length, 1);
  assert.equal(response.errors[0]!.code, 'SOURCE_RESOLUTION_FAILED');
  assert.equal(response.errors[0]!.phase, 'source-resolution');
  assert.match(response.errors[0]!.message, /run store/u);
  assertResponse(response, 'the response with a store error');

  await withDirectory(async (directory) => {
    const { requests } = await bundleFixture(directory);
    const base = { requestName: 'report', requestsDirectory: requests, parameters: { topic: 'alpha' }, settings: { provider: 'fake', model: 'test/model' } };
    const failed = await library.completeRequest({ ...base, provider: provider(), runStore: failing });
    assert.equal(failed.content, 'the answer');
    assert.equal(failed.errors.length, 1);
    assert.equal(failed.errors[0]!.code, 'SOURCE_RESOLUTION_FAILED');
    assert.match(failed.errors[0]!.message, /run store/u);
    const working = new MemoryStore();
    const succeeded = await library.completeRequest({ ...base, provider: provider(), runStore: working });
    assert.equal(succeeded.content, 'the answer');
    assert.deepEqual(succeeded.errors, []);
    assert.equal(working.records.length, 1);
  });

  const unresolved = await withEnvironment({ LLM_RUN_STORE: 'no-such-store' }, () => library.complete(ordinaryRequest(), { provider: provider() }));
  assert.equal(unresolved.status, 'success');
  assert.equal(unresolved.output?.value, 'the answer');
  assert.equal(unresolved.errors.length, 1);
  assert.equal(unresolved.errors[0]!.code, 'CONFIGURATION_INVALID');
  assert.equal(unresolved.errors[0]!.phase, 'configuration');
  assert.match(unresolved.errors[0]!.message, /run store/u);
  assertResponse(unresolved, 'the response of an unresolvable store');

  // Ten errors already: the store error takes the last place, and the response keeps validating.
  const tenErrors = Array.from({ length: 10 }, (_, index) => ({ code: 'CONFIGURATION_INVALID' as const, phase: 'configuration' as const, message: `problem ${index}` }));
  const crowded = await library.complete(ordinaryRequest(), { provider: new ScriptedProvider([{ result: reply('unused') }], async () => ({ success: false, errors: tenErrors })), runStore: failing });
  assert.equal(crowded.status, 'configuration_error');
  assert.equal(crowded.errors.length, 10);
  assert.equal(crowded.errors[9]!.code, 'SOURCE_RESOLUTION_FAILED');
  assert.equal(crowded.errors[8]!.message, 'problem 8');
  assertResponse(crowded, 'a response with ten errors');

  await withCli(async ({ directory }) => {
    const blocker = join(directory, 'a-regular-file');
    await writeFile(blocker, 'not a directory');
    const output = await withEnvironment({ LLM_RUN_STORE_ROOT: blocker }, () => runCli(['req', 'report', '--p-topic', 'alpha', '--format=full']));
    assert.equal(output.exitCode, 0, output.stderr);
    const envelope = JSON.parse(output.stdout) as Record<string, any>;
    assertResponse(envelope, 'the llm req envelope');
    assert.equal(envelope.status, 'success');
    assert.equal(envelope.output.value, MODEL_TEXT);
    assert.equal(envelope.errors.length, 1);
    assert.equal(envelope.errors[0].code, 'SOURCE_RESOLUTION_FAILED');
  });
});

// ---------------------------------------------------------------------------------------------
// The CLI
// ---------------------------------------------------------------------------------------------

const TAGS = ['--tag', 'team=core', '--tag', 'run=7'];

// SDLC-TEST-CASE: WI-0033-10000000_TC-CLI-RECORDS-AND-TAGS
test('WI-0033-10000000_TC-CLI-RECORDS-AND-TAGS each CLI completion command appends exactly one record with its --tag pairs and the printed run ID', async () => {
  await withCli(async ({ directory, runs }) => {
    const request = join(directory, 'request.json');
    await writeFile(request, JSON.stringify({ schema: library.REQUEST_SCHEMA, task: 'Say hello.' }));
    const chatId = 'run-records-chat';
    const invocationsToRun: ReadonlyArray<readonly [string, readonly string[], string | undefined]> = [
      ['llm <request.json>', [request], undefined],
      ['llm -p', ['-p', 'Say hello.'], undefined],
      ['llm -c', ['-c', '--chat-id', chatId, 'Say hello.'], undefined],
      ['llm <prompt>', ['Say more.'], chatId],
      ['llm req', ['req', 'report', '--p-topic', 'alpha'], undefined],
      ['llm summarize', ['summarize', '--content', 'Some text to summarize.'], undefined],
    ];
    const seen = new Set<string>();
    for (const [label, args, chat] of invocationsToRun) {
      const before = await recordsUnder(runs);
      const output = await withEnvironment({ LLM_CHAT_ID: chat }, () => runCli([...args, '--format=full', ...TAGS]));
      assert.equal(output.exitCode, 0, `${label}: ${output.stderr}`);
      const envelope = JSON.parse(output.stdout) as Record<string, any>;
      const after = await recordsUnder(runs);
      assert.equal(after.length, before.length + 1, `${label} appends exactly one record`);
      const record = after.find((candidate) => candidate.runId === envelope.runId);
      assert.ok(record, `${label}: a record carries the printed run ID`);
      assertRecord(record, `${label} record`);
      assert.deepEqual(record.tags, { team: 'core', run: '7' }, `${label} tags`);
      assert.equal(record.status, 'success');
      assert.equal(seen.has(record.runId), false);
      seen.add(record.runId);
      if (label === 'llm req') assert.equal(record.requestName, 'report');
      if (label === 'llm summarize') assert.equal(record.requestName, 'summarize');
      if (label !== 'llm req' && label !== 'llm summarize') assert.equal('requestName' in record, false);
    }
  });
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-CLI-FAILURE-RECORDS
test('WI-0033-10000000_TC-CLI-FAILURE-RECORDS failed CLI invocations append exactly one record, while help, dry-run and usage errors, a malformed --tag included, append none', async () => {
  await withCli(async ({ runs, log }) => {
    const failures: ReadonlyArray<readonly [readonly string[], string, string]> = [
      [['hello'], 'configuration_error', 'CONFIGURATION_INVALID'],
      [['missing.json'], 'input_invalid', 'REQUEST_INVALID'],
      [['req', 'report'], 'configuration_error', 'CONFIGURATION_INVALID'],
    ];
    for (const [args, status, code] of failures) {
      const before = (await recordsUnder(runs)).length;
      const output = await runCli(args);
      assert.equal(output.exitCode, 1, args.join(' '));
      const printed = JSON.parse(output.stderr) as Record<string, any>;
      assert.equal(printed.status, status);
      const records = await recordsUnder(runs);
      assert.equal(records.length, before + 1, `llm ${args.join(' ')} appends exactly one record`);
      const record = records.at(-1)!;
      assertRecord(record, `the record of llm ${args.join(' ')}`);
      assert.equal(record.status, status);
      assert.deepEqual(record.errorCodes, [code]);
      assert.deepEqual(record.errorCodes, printed.errors.map((error: { code: string }) => error.code));
    }

    const silent: ReadonlyArray<readonly [readonly string[], number]> = [
      [['--help'], 0],
      [['req', 'report', '--p-topic', 'alpha', '--dry-run'], 0],
      [['-p'], 2],
      [['-p', 'hello', '--tag', 'novalue'], 2],
      [['-p', 'hello', '--tag', '=x'], 2],
      [['-p', 'hello', '--tag', 'a=1', '--tag', 'a=2'], 2],
    ];
    for (const [args, exitCode] of silent) {
      const before = (await recordsUnder(runs)).length;
      const output = await runCli(args);
      assert.equal(output.exitCode, exitCode, args.join(' '));
      assert.equal((await recordsUnder(runs)).length, before, `llm ${args.join(' ')} appends no record`);
      assert.equal(await invocations(log), 0, `llm ${args.join(' ')} starts no provider`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Input digest and content
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0033-10000000_TC-INPUT-DIGEST
test('WI-0033-10000000_TC-INPUT-DIGEST inputDigest is the canonical digest of parameters and file content, stable for the same inputs and different for others', async () => {
  await withDirectory(async (directory) => {
    const { requests } = await bundleFixture(directory);
    const notes = join(directory, 'notes.md');
    const store = new MemoryStore();
    const call = async (topic: string, content: string): Promise<string | null> => {
      await writeFile(notes, content);
      await library.completeRequest({
        requestName: 'report',
        requestsDirectory: requests,
        parameters: { topic },
        files: [{ name: 'notes.md', path: notes, type: 'text/markdown', purpose: 'notes' }],
        provider: new ScriptedProvider([{ result: reply('ok') }]),
        runStore: store,
        settings: { provider: 'fake', model: 'test/model' },
      });
      return store.records.at(-1)!.inputDigest;
    };
    const first = await call('alpha', 'notes one');
    assert.equal(first, sha256(`{"files":[{"name":"notes.md","sha256":"${sha256('notes one')}"}],"parameters":{"topic":"alpha"}}`));
    assert.equal(await call('alpha', 'notes one'), first);
    const beta = await call('beta', 'notes one');
    const changed = await call('alpha', 'notes two');
    assert.notEqual(beta, first);
    assert.notEqual(changed, first);
    assert.notEqual(beta, changed);

    const digests: Array<string | null> = [];
    for (const task of ['Say hello.', 'Say hello.', 'Say goodbye.']) {
      await library.complete(ordinaryRequest({ task }), { provider: new ScriptedProvider([{ result: reply('ok') }]), runStore: store });
      digests.push(store.records.at(-1)!.inputDigest);
    }
    assert.match(digests[0] ?? '', /^[0-9a-f]{64}$/u);
    assert.equal(digests[0], digests[1]);
    assert.notEqual(digests[2], digests[0]);
  });
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-NO-CONTENT
test('WI-0033-10000000_TC-NO-CONTENT no parameter value, file content, output or credential reaches the store', async () => {
  await withDirectory(async (directory) => {
    const { requests } = await bundleFixture(directory);
    const root = join(directory, 'runs');
    const store = library.RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
    const markers = { parameter: 'MARKER-PARAMETER-7f3a', file: 'MARKER-FILE-91bc', output: 'MARKER-OUTPUT-c04d', credential: 'MARKER-CREDENTIAL-5e2f' };
    const notes = join(directory, 'notes.md');
    await writeFile(notes, `notes with ${markers.file}`);
    const provider = new ScriptedProvider([{ result: reply(`answer with ${markers.output}`, REPORT) }]);
    await library.completeRequest({
      requestName: 'report',
      requestsDirectory: requests,
      parameters: { topic: markers.parameter },
      files: [{ name: 'notes.md', path: notes, type: 'text/markdown', purpose: 'notes' }],
      provider,
      runStore: store,
      tags: { team: 'core' },
      settings: { provider: 'fake', model: 'test/model' },
    });
    const response = await library.complete(ordinaryRequest({ task: `Describe ${markers.parameter}.`, credentials: { apiKey: markers.credential } }), { provider, runStore: store });
    assert.equal(response.status, 'success');
    assert.equal(provider.calls.length, 2);
    assert.ok(provider.calls[0]!.llmPrompt.includes(markers.parameter), 'the markers do reach the provider');

    const files = await filesUnder(root);
    assert.ok(files.size > 0);
    const text = [...files.values()].map((content) => content.toString('utf8')).join('\n');
    assert.equal(text.split('\n').filter(Boolean).length, 2, 'the store holds two records');
    for (const [name, marker] of Object.entries(markers)) assert.equal(text.includes(marker), false, `the ${name} marker is not in the store`);
  });
});

// ---------------------------------------------------------------------------------------------
// Test isolation and documentation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0033-10000000_TC-TEST-STORE-ISOLATION
test('WI-0033-10000000_TC-TEST-STORE-ISOLATION npm test points the default run store at a temporary root outside HOME', async () => {
  assert.equal(process.env.HOME, ORIGINAL_HOME);
  assert.equal(process.env.LLM_RUN_STORE, 'jsonl');
  const root = process.env.LLM_RUN_STORE_ROOT;
  assert.ok(root && resolve(root) === root, 'LLM_RUN_STORE_ROOT is an absolute path');
  const temporary = await realpath(tmpdir());
  const physical = await realpath(root);
  assert.ok(physical.startsWith(`${temporary}${sep}`), `${physical} is below ${temporary}`);
  for (const home of [ORIGINAL_HOME, homedir()]) {
    if (home) assert.equal(physical.startsWith(`${resolve(home)}${sep}`), false, `${physical} is not below ${home}`);
  }
  assert.equal(library.resolveRunStoreConfig().rootDirectory, root);

  const response = await library.complete(ordinaryRequest(), { provider: new ScriptedProvider([{ result: reply('ok') }]) });
  assert.deepEqual(response.errors, []);
  assert.ok((await recordsUnder(root)).some((record) => record.runId === response.runId), 'the record is under the temporary root');
});

// SDLC-TEST-CASE: WI-0033-10000000_TC-DOCUMENTATION
test('WI-0033-10000000_TC-DOCUMENTATION README.md, SKILL.md, llm --help and requests/README.md describe run records and --tag', async () => {
  const [readme, skill, contract] = await Promise.all(['README.md', 'SKILL.md', 'requests/README.md'].map((path) => readFile(join(repositoryRoot, path), 'utf8')));
  for (const [name, surface] of [['README.md', readme], ['SKILL.md', skill]] as const) {
    for (const term of ['schemas/run-record/v1/run-record.schema.json', 'RunStore', 'runStore', 'LLM_RUN_STORE_ROOT', '~/.llm/runs', '--tag']) {
      assert.ok(surface!.includes(term), `${name} mentions ${term}`);
    }
  }
  assert.ok(readme!.includes('tags'), 'README.md mentions tags');

  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  try {
    printHelp();
  } finally {
    console.log = originalLog;
  }
  const help = lines.join('\n');
  assert.ok(help.includes('--tag'), 'llm --help names --tag');
  assert.ok(help.includes('run record'), 'llm --help names the run record');
  assert.ok(lines.every((line) => !/^llm /u.test(line) || !line.includes('--tag')), 'the --tag line does not start with llm');

  const requestLines = contract!.split('\n');
  const start = requestLines.findIndex((line) => line.startsWith('llm req <request-name> '));
  assert.notEqual(start, -1, 'requests/README.md has the llm req CLI form');
  const end = requestLines.findIndex((line, index) => index > start && line.startsWith('## '));
  const passage = requestLines.slice(start, end === -1 ? undefined : end).join('\n');
  assert.ok(passage.includes('--tag'), 'requests/README.md names --tag after the CLI form');
  assert.ok(passage.includes('run record'), 'requests/README.md names the run record after the CLI form');
});
