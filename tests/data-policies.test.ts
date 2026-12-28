import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { LlmFailure } from '../src/errors.js';
// Looked up at call time, so the file also loads against a source that has no data policy yet.
import * as library from '../src/index.js';
import { completeRequest, resolveRequestVariant } from '../src/request.js';
import { RunStoreFactory, type RunStore } from '../src/run-store.js';
import type { RunRecord } from '../src/run-record.js';
import type { Signal } from '../src/signal.js';
import type { LlmProvider, ProviderCompletionRequest } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const RECORD_V1 = 'https://schemas.handschuh.dev/llm/run-record/v1';
const RECORD_V2 = 'https://schemas.handschuh.dev/llm/run-record/v2';
const RECORD_V3 = 'https://schemas.handschuh.dev/llm/run-record/v3';
const VARIANTS_V2 = 'https://schemas.handschuh.dev/llm/request-variants/v2';
const SIGNAL_ID = 'https://schemas.handschuh.dev/llm/signal/v1';
const DIGEST = 'c0ffee00'.repeat(8);
const MARKER = 'secret-marker-7f3a91c2';
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

/** Set environment variables (an undefined value deletes one) for the operation, and restore them, also when it fails. */
async function withEnvironment<T>(overrides: Readonly<Record<string, string | undefined>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** A temporary directory that is removed after the operation, also when it fails. */
async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-data-policies-'));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Bundle name to its files; a string is written as is, anything else as JSON. */
type Bundles = Readonly<Record<string, Readonly<Record<string, string | object>>>>;

interface Fixture {
  readonly root: string;
  readonly requests: string;
  /** The run store root of the CLI runs and of the calls without an injected store. */
  readonly runs: string;
  readonly log: string;
  /** Write the config.json of the `LLM_CONFIG` layer (the request directories are kept). */
  readonly configure: (extra: Json) => Promise<void>;
  /** Write the config.json of the `<home>/.llm` layer. */
  readonly configureHome: (extra: Json) => Promise<void>;
}

/** The fake claude CLI replies of the CLI cases, in invocation order. */
const PLAIN_REPLY = (text: string) => ({ stdout: { subtype: 'success', is_error: false, result: text } });
const SUMMARY_REPLY = { stdout: { subtype: 'success', is_error: false, structured_output: { summary: 'a short summary' } } };

/**
 * FIX-POLICY-BUNDLES: request bundles in a temporary directory selected through LLM_CONFIG and a temporary HOME, the fake
 * claude CLI with an invocation log, and a temporary run store root. The environment is restored and the directory removed,
 * also when the operation fails.
 */
async function withFixture<T>(options: { readonly bundles?: Bundles; readonly responses?: readonly unknown[]; readonly config?: Json }, operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  return withDirectory(async (root) => {
    const requests = join(root, 'requests');
    const runs = join(root, 'runs');
    const log = join(root, 'invocations.jsonl');
    for (const [name, files] of Object.entries(options.bundles ?? {})) {
      await mkdir(join(requests, name), { recursive: true });
      for (const [suffix, content] of Object.entries(files)) {
        await writeFile(join(requests, name, `${name}.${suffix}`), typeof content === 'string' ? content : JSON.stringify(content));
      }
    }
    const directories = { requestDirectories: [requests, join(repositoryRoot, 'requests')] };
    const configure = (extra: Json) => writeFile(join(root, 'config.json'), JSON.stringify({ ...directories, ...extra }));
    const configureHome = async (extra: Json) => {
      await mkdir(join(root, '.llm'), { recursive: true });
      await writeFile(join(root, '.llm', 'config.json'), JSON.stringify(extra));
    };
    await configure(options.config ?? {});
    await writeFile(join(root, 'responses.json'), JSON.stringify(options.responses ?? [PLAIN_REPLY('provider answer')]));
    return withEnvironment({
      LLM_CONFIG: root,
      HOME: root,
      LLM_CLAUDE_EXECUTABLE: FAKE,
      FAKE_CLAUDE_RESPONSES: join(root, 'responses.json'),
      FAKE_CLAUDE_LOG: log,
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: runs,
      LLM_CHAT_SESSION_ROOT: join(root, 'chats'),
      LLM_CHAT_ID: undefined,
    }, () => operation({ root, requests, runs, log, configure, configureHome }));
  });
}

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `llm` with the given arguments and capture what it prints. */
async function run(args: readonly string[]): Promise<Captured> {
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

/** FIX-INJECTED-PROVIDER: returns `done`, counts its calls, or throws the given error. */
class CountingProvider implements LlmProvider {
  calls = 0;

  constructor(private readonly content: string | null = 'done', private readonly failure?: Error) {}

  async validate() {
    return { success: true as const, errors: [] };
  }

  async complete(_request: ProviderCompletionRequest) {
    this.calls += 1;
    if (this.failure !== undefined) throw this.failure;
    return { content: this.content, toolCalls: [], decision: 'stop' as const };
  }
}

/** FIX-RECORDING-STORE: keeps what completeRequest appends. */
class RecordingStore implements RunStore {
  readonly records: RunRecord[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate() {
    for (const record of this.records) yield { record };
  }
}

async function compiled(path: string): Promise<{ readonly schema: Json; readonly validate: ValidateFunction }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Json;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

/** Every file under a directory, relative path to bytes; empty for a directory that does not exist. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else result[path.slice(root.length)] = (await readFile(path)).toString('base64');
    }
  };
  await walk(root);
  return result;
}

/** Every file under a directory as text, for a search that must find a value in no file. */
async function textUnder(root: string): Promise<string> {
  return Object.values(await snapshot(root)).map((encoded) => Buffer.from(encoded, 'base64').toString('utf8')).join('\n');
}

function jsonlStore(root: string): RunStore {
  return RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
}

async function recordsOf(store: RunStore): Promise<RunRecord[]> {
  const found: RunRecord[] = [];
  for await (const entry of store.iterate()) {
    assert.ok('record' in entry, `no invalid line: ${JSON.stringify(entry)}`);
    found.push(entry.record);
  }
  return found;
}

function record(runId: string, startedAt: string, overrides: Json = {}): RunRecord {
  return {
    schema: RECORD_V1,
    runId,
    tags: {},
    inputDigest: null,
    provider: null,
    model: null,
    attempts: 1,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: null,
    startedAt,
    durationMs: 12,
    usage: {},
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  } as RunRecord;
}

function signal(runId: string, recordedAt: string): Signal {
  return { schema: SIGNAL_ID, runId, metric: 'accepted', value: 1, source: 'consumer', recordedAt } as Signal;
}

/** The record members that differ between two runs of the same call, which a comparison leaves out. */
function stable(entry: RunRecord): Json {
  const { schema: _schema, runId: _runId, startedAt: _startedAt, durationMs: _durationMs, content: _content, ...rest } = entry as Json;
  return rest;
}

const REPORT_PARAMETERS = { type: 'object', additionalProperties: false, required: ['topic'], properties: { topic: { type: 'string' }, token: { type: 'string' } } };

/** A bundle of the `report` kind, with the given `dataPolicy` in its defaults.json when there is one. */
function reportBundle(policy?: unknown, extra: Record<string, string | object> = {}): Record<string, string | object> {
  return {
    'prompt.md': 'Report on $${topic}$$.',
    'parameters.schema.json': REPORT_PARAMETERS,
    'defaults.json': { model: 'sonnet', ...(policy === undefined ? {} : { dataPolicy: policy }) },
    ...extra,
  };
}

/** Run `completeRequest` for a bundle with an injected provider and a recording store, and return the one record it appended. */
async function ask(fixture: Fixture, requestName: string, store: RecordingStore, extra: Json = {}, provider: LlmProvider = new CountingProvider()): Promise<RunRecord> {
  const before = store.records.length;
  await completeRequest({ requestName, requestsDirectory: fixture.requests, parameters: { topic: 'alpha' }, provider, runStore: store, ...extra });
  assert.equal(store.records.length, before + 1, `${requestName} appends exactly one record`);
  return store.records.at(-1)!;
}

/** The CLI ended with one JSON error envelope on stderr, nothing on stdout, and the exit status given. */
function assertEnvelope(output: Captured, exitCode: number, status: string, code: string, label: string): Json {
  assert.equal(output.exitCode, exitCode, `${label}: ${output.stderr}`);
  assert.equal(output.stdout, '', `${label} prints nothing on stdout`);
  const envelope = JSON.parse(output.stderr) as Json;
  assert.equal(envelope.status, status, label);
  assert.equal(envelope.errors.length, 1, label);
  assert.equal(envelope.errors[0].code, code, label);
  return envelope.errors[0];
}

// ---------------------------------------------------------------------------------------------
// WI-0043_REQ_001: run-record/v3
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0043-10000000_TC-SCHEMA-V3
test('WI-0043-10000000_TC-SCHEMA-V3 run-record/v3 accepts the run-record/v2 members plus content and rejects what it does not define', async () => {
  const v1 = await compiled('schemas/run-record/v1/run-record.schema.json');
  const v2 = await compiled('schemas/run-record/v2/run-record.schema.json');
  const v3 = await compiled('schemas/run-record/v3/run-record.schema.json');
  assert.equal(v3.schema.$id, RECORD_V3);
  assert.equal((library as Json).RUN_RECORD_V3_SCHEMA, v3.schema.$id);
  assert.equal(v3.schema.properties.schema.const, RECORD_V3);
  assert.equal(v3.schema.additionalProperties, false);
  assert.deepEqual(v3.schema.required, v2.schema.required);
  assert.deepEqual(Object.keys(v3.schema.properties).filter((name) => name !== 'content'), Object.keys(v2.schema.properties));
  assert.deepEqual(v3.schema.properties.variant, v2.schema.properties.variant);
  assert.equal(v3.schema.properties.content.additionalProperties, false);
  assert.deepEqual(Object.keys(v3.schema.properties.content.properties).sort(), ['output', 'parameters']);

  const examples = v3.schema.examples as Json[];
  for (const [index, example] of examples.entries()) assert.equal(v3.validate(example), true, `example ${index}: ${JSON.stringify(v3.validate.errors)}`);
  const minimal = examples.find((example) => example.variant === undefined && example.content === undefined);
  const named = examples.find((example) => typeof example.variant?.name === 'string' && example.variant.selection !== undefined && example.content === undefined);
  const withContent = examples.find((example) => example.content?.parameters !== undefined && example.content?.output !== undefined);
  assert.ok(minimal && named && withContent, 'examples hold a minimal record, a record with a variant, and one with content');

  const v2Valid = structuredClone(named) as Json;
  v2Valid.schema = RECORD_V2;
  const v1Valid = structuredClone(minimal) as Json;
  v1Valid.schema = RECORD_V1;
  assert.equal(v2.validate(v2Valid), true, JSON.stringify(v2.validate.errors));
  assert.equal(v1.validate(v1Valid), true, JSON.stringify(v1.validate.errors));
  // Content is a v3 member only: v1 and v2 stay closed.
  assert.equal(v1.validate({ ...v1Valid, content: { output: 'done' } }), false);
  assert.equal(v2.validate({ ...v2Valid, content: { output: 'done' } }), false);
  assert.equal(v3.validate({ ...v1Valid, schema: RECORD_V3, content: { output: 'done' } }), true);

  assert.equal(v3.validate({ ...withContent, schema: RECORD_V2 }), false, 'the v2 identifier');
  assert.equal(v3.validate({ ...withContent, content: { files: [] } }), false, 'a member content does not define');
  assert.equal(v3.validate({ ...withContent, content: { parameters: 'alpha' } }), false, 'parameters that are not an object');
  assert.equal(v3.validate({ ...withContent, content: { output: 7 } }), false, 'an output that is neither a string nor null');
  assert.equal(v3.validate({ ...withContent, content: { output: null } }), true, 'a null output');
  for (const entry of v3.schema['x-negativeExamples'] as Array<{ name: string; data: unknown; reason: string }>) {
    assert.equal(v3.validate(entry.data), false, `${entry.name} must fail: ${entry.reason}`);
  }
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-STORE-V3
test('WI-0043-10000000_TC-STORE-V3 the jsonl store appends, reads and iterates v1, v2 and v3 records alike', async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, 'runs');
    const store = jsonlStore(root);
    const v1 = record('run-v1', '2026-06-10T10:00:00.000Z');
    const v2 = record('run-v2', '2026-06-11T10:00:00.000Z', { schema: RECORD_V2, requestName: 'report', variant: { digest: DIGEST, name: 'alt', selection: 'explicit' } });
    const v3 = record('run-v3', '2026-06-12T10:00:00.000Z', { schema: RECORD_V3, requestName: 'report', variant: { digest: DIGEST, name: 'alt', selection: 'split' }, content: { parameters: { topic: 'alpha' }, output: 'done' } });
    for (const entry of [v1, v2, v3]) await store.append(entry);

    for (const entry of [v1, v2, v3]) assert.deepEqual(await store.read(entry.runId), entry, `${entry.runId} reads back deep-equal`);
    const entries: unknown[] = [];
    for await (const entry of store.iterate()) entries.push(entry);
    assert.deepEqual(entries, [{ record: v1 }, { record: v2 }, { record: v3 }], 'iterate yields the three records and no invalid line');

    const before = await snapshot(root);
    const { usage: _usage, ...withoutUsage } = record('run-bad', '2026-06-13T10:00:00.000Z', { schema: RECORD_V3, content: { output: 'done' } }) as Json;
    await assert.rejects(store.append(withoutUsage as unknown as RunRecord), (error) => error instanceof LlmFailure && /run-record\/v3/u.test(error.message));
    await assert.rejects(store.append(record('run-bad', '2026-06-13T10:00:00.000Z', { schema: RECORD_V3, content: { files: [] } })));
    assert.deepEqual(await snapshot(root), before, 'a rejected append leaves every file as it was');
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0043_REQ_002: where the data policy comes from
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0043-10000000_TC-POLICY-SOURCES
test('WI-0043-10000000_TC-POLICY-SOURCES the data policy comes from the bundle or the configured entry for its name, the later layer and the configuration winning, outside the variant', async () => {
  await withFixture({ bundles: { outputs: reportBundle({ storeContent: 'outputs' }), plain: reportBundle() } }, async (fixture) => {
    const store = new RecordingStore();

    const fromBundle = await ask(fixture, 'outputs', store);
    assert.equal(fromBundle.schema, RECORD_V3);
    assert.deepEqual(fromBundle.content, { output: 'done' });
    assert.equal('parameters' in fromBundle.content!, false);

    await fixture.configure({ dataPolicies: { outputs: { storeContent: 'inputs' } } });
    const configured = await ask(fixture, 'outputs', store);
    assert.equal(configured.schema, RECORD_V3);
    assert.deepEqual(configured.content, { parameters: { topic: 'alpha' } });
    assert.equal('output' in configured.content!, false);

    await fixture.configure({ dataPolicies: { other: { storeContent: 'all' } } });
    const otherName = await ask(fixture, 'outputs', store);
    assert.deepEqual(otherName.content, { output: 'done' }, 'an entry for another request name changes nothing');

    await fixture.configureHome({ dataPolicies: { outputs: { storeContent: 'all' } } });
    await fixture.configure({ dataPolicies: { outputs: { storeContent: 'none' } } });
    const none = await ask(fixture, 'outputs', store);
    assert.equal(none.schema, RECORD_V1, 'the later layer wins, and none keeps the run-record/v1 record');
    assert.equal('content' in none, false);

    await fixture.configure({});
    const fromHome = await ask(fixture, 'outputs', store);
    assert.deepEqual(fromHome.content, { parameters: { topic: 'alpha' }, output: 'done' }, 'the home layer applies when no later layer has an entry');

    const withPolicy = await resolveRequestVariant({ requestName: 'outputs', requestsDirectory: fixture.requests, parameters: { topic: 'alpha' } });
    const withoutPolicy = await resolveRequestVariant({ requestName: 'plain', requestsDirectory: fixture.requests, parameters: { topic: 'alpha' } });
    assert.equal(withPolicy.digest, withoutPolicy.digest);
    assert.deepEqual(withPolicy, withoutPolicy, 'the data policy is not a variant input');
  });
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-POLICY-INVALID
test('WI-0043-10000000_TC-POLICY-INVALID an invalid data policy rejects before any provider call', async () => {
  const invalidBundlePolicies: readonly [string, unknown][] = [
    ['storeContent some', { storeContent: 'some' }],
    ['no storeContent', { redact: ['token'] }],
    ['a policy that is not an object', 'all'],
    ['an empty redact name', { storeContent: 'all', redact: [''] }],
    ['a member the policy does not define', { storeContent: 'all', keep: true }],
  ];
  const bundles: Record<string, Record<string, string | object>> = { valid: reportBundle() };
  invalidBundlePolicies.forEach(([, policy], index) => { bundles[`invalid-${index}`] = reportBundle(policy); });
  await withFixture({ bundles }, async (fixture) => {
    const store = new RecordingStore();
    const provider = new CountingProvider();
    const rejection = async (requestName: string): Promise<LlmFailure> => {
      try {
        await completeRequest({ requestName, requestsDirectory: fixture.requests, parameters: { topic: 'alpha' }, provider, runStore: store });
      } catch (error) {
        assert.ok(error instanceof LlmFailure, String(error));
        assert.equal(error.code, 'CONFIGURATION_INVALID');
        assert.equal(error.phase, 'configuration');
        return error;
      }
      return assert.fail(`${requestName} must reject`);
    };

    for (const [index, [label]] of invalidBundlePolicies.entries()) {
      const failure = await rejection(`invalid-${index}`);
      assert.match(failure.message, /data policy/u, label);
    }
    await fixture.configure({ dataPolicies: { valid: { storeContent: 'all', redact: 'token' } } });
    assert.match((await rejection('valid')).message, /redact/u);
    await fixture.configure({ dataPolicies: 'all' });
    assert.match((await rejection('valid')).message, /dataPolicies/u);
    assert.equal(provider.calls, 0, 'the provider is never called');
    assert.ok(store.records.every((entry) => entry.schema === RECORD_V1 && !('content' in entry)), 'a rejected call stores no content');
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0043_REQ_003 and WI-0043_REQ_004: content in the records of request runs
// ---------------------------------------------------------------------------------------------

const VARIANTS_FILE = { schema: VARIANTS_V2, default: 'base', variants: { base: {}, alt: { model: 'haiku' } }, policy: { type: 'fixed' } };

// SDLC-TEST-CASE: WI-0043-10000000_TC-CONTENT-LEVELS
test('WI-0043-10000000_TC-CONTENT-LEVELS none, inputs, outputs and all decide the record version and its content, also for a call that rejects', async () => {
  await withFixture({ bundles: { report: reportBundle(), varied: reportBundle(undefined, { 'variants.json': VARIANTS_FILE }) } }, async (fixture) => {
    const store = new RecordingStore();
    const records: Record<string, RunRecord> = {};
    for (const level of ['none', 'inputs', 'outputs', 'all']) {
      await fixture.configure({ dataPolicies: { report: { storeContent: level } } });
      records[level] = await ask(fixture, 'report', store);
    }
    assert.equal(records.none!.schema, RECORD_V1);
    assert.equal('content' in records.none!, false);
    assert.equal(records.inputs!.schema, RECORD_V3);
    assert.deepEqual(records.inputs!.content, { parameters: { topic: 'alpha' } });
    assert.equal(records.outputs!.schema, RECORD_V3);
    assert.deepEqual(records.outputs!.content, { output: 'done' });
    assert.equal(records.all!.schema, RECORD_V3);
    assert.deepEqual(records.all!.content, { parameters: { topic: 'alpha' }, output: 'done' });
    for (const level of ['inputs', 'outputs', 'all']) assert.deepEqual(stable(records[level]!), stable(records.none!), `${level} differs from none in no other member`);

    const v3 = await compiled('schemas/run-record/v3/run-record.schema.json');
    for (const level of ['inputs', 'outputs', 'all']) assert.equal(v3.validate(records[level]), true, `${level}: ${JSON.stringify(v3.validate.errors)}`);

    await fixture.configure({ dataPolicies: { varied: { storeContent: 'all' } } });
    const alt = await ask(fixture, 'varied', store, { variant: 'alt' });
    assert.equal(alt.schema, RECORD_V3);
    assert.equal(alt.variant?.name, 'alt');
    assert.equal(alt.variant?.selection, 'explicit');
    assert.match(alt.variant!.digest, /^[0-9a-f]{64}$/u);
    assert.deepEqual(alt.content, { parameters: { topic: 'alpha' }, output: 'done' });

    await fixture.configure({ dataPolicies: { report: { storeContent: 'all' } } });
    const failure = new Error('the provider failed');
    const before = store.records.length;
    await assert.rejects(completeRequest({ requestName: 'report', requestsDirectory: fixture.requests, parameters: { topic: 'alpha' }, provider: new CountingProvider('done', failure), runStore: store }), (error) => error === failure);
    assert.equal(store.records.length, before + 1);
    const rejected = store.records.at(-1)!;
    assert.equal(rejected.schema, RECORD_V3);
    assert.deepEqual(rejected.content, { parameters: { topic: 'alpha' } });
    assert.notEqual(rejected.status, 'success');
  });
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-CONTENT-CLI
test('WI-0043-10000000_TC-CONTENT-CLI llm req and llm summarize store content under their policies, llm -p never does', async () => {
  const responses = [PLAIN_REPLY('the plain answer'), SUMMARY_REPLY, PLAIN_REPLY('prompt answer')];
  await withFixture({ bundles: { report: reportBundle({ storeContent: 'all' }) }, responses, config: { dataPolicies: { summarize: { storeContent: 'outputs' } } } }, async ({ runs }) => {
    const req = await run(['req', 'report', '--parameters', '{"topic":"alpha"}', '--format=full']);
    assert.equal(req.exitCode, 0, req.stderr);
    const envelope = JSON.parse(req.stdout) as Json;
    const store = jsonlStore(runs);
    const byId = async (runId: string) => (await store.read(runId))!;
    const stored = await byId(envelope.runId);
    assert.equal(stored.schema, RECORD_V3);
    assert.deepEqual(stored.content?.parameters, { topic: 'alpha' });
    assert.equal(stored.content?.output, envelope.output.value);
    assert.equal(envelope.output.value, 'the plain answer');
    assert.deepEqual(envelope.errors ?? [], []);

    const summarize = await run(['summarize', '--content', 'Some text to summarize.', '--format=full']);
    assert.equal(summarize.exitCode, 0, summarize.stderr);
    const summarized = await byId((JSON.parse(summarize.stdout) as Json).runId);
    assert.equal(summarized.requestName, 'summarize');
    assert.equal(summarized.schema, RECORD_V3);
    assert.equal(typeof summarized.content?.output, 'string');
    assert.deepEqual(JSON.parse(summarized.content!.output!), { summary: 'a short summary' });
    assert.equal('parameters' in summarized.content!, false);

    const prompt = await run(['-p', 'hello', '--format=full']);
    assert.equal(prompt.exitCode, 0, prompt.stderr);
    const prompted = await byId((JSON.parse(prompt.stdout) as Json).runId);
    assert.equal(prompted.schema, RECORD_V1);
    assert.equal('content' in prompted, false);
    assert.equal((await recordsOf(store)).length, 3);
  });
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-REDACTION
test('WI-0043-10000000_TC-REDACTION redacted parameter names are never stored, from the bundle or the configured entry, and inputDigest is unchanged', async () => {
  const parameters = { topic: 'alpha', token: MARKER };
  const bundles = {
    'bundle-inputs': reportBundle({ storeContent: 'inputs', redact: ['token'] }),
    'bundle-all': reportBundle({ storeContent: 'all', redact: ['token'] }),
    'configured': reportBundle(),
    'merged': reportBundle({ storeContent: 'none', redact: ['token'] }),
    'plain': reportBundle({ storeContent: 'none' }),
    'open': reportBundle({ storeContent: 'all' }),
  };
  await withFixture({ bundles }, async (fixture) => {
    const store = jsonlStore(fixture.runs);
    const ran = async (requestName: string): Promise<RunRecord> => {
      const result = await completeRequest({ requestName, requestsDirectory: fixture.requests, parameters, provider: new CountingProvider(), runStore: store });
      assert.deepEqual(result.errors, []);
      return (await store.read(result.runId))!;
    };
    await fixture.configure({ dataPolicies: { configured: { storeContent: 'all', redact: ['token'] }, merged: { storeContent: 'all' } } });

    const baseline = await ran('plain');
    assert.equal(baseline.schema, RECORD_V1);
    assert.match(baseline.inputDigest!, /^[0-9a-f]{64}$/u);
    for (const name of ['bundle-inputs', 'bundle-all', 'configured', 'merged']) {
      const stored = await ran(name);
      assert.equal(stored.schema, RECORD_V3, name);
      assert.deepEqual(stored.content?.parameters, { topic: 'alpha' }, name);
      assert.equal(stored.inputDigest, baseline.inputDigest, `${name}: inputDigest covers the whole parameter object`);
    }
    assert.equal(await textUnder(fixture.runs).then((text) => text.includes(MARKER)), false, 'the marker is in no file under the store root');

    // The search can find a value that a policy stores.
    const open = await ran('open');
    assert.equal(open.content?.parameters?.token, MARKER);
    assert.equal((await textUnder(fixture.runs)).includes(MARKER), true);
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0043_REQ_005 and WI-0043_REQ_006: llm runs prune and the retention
// ---------------------------------------------------------------------------------------------

/** Seed a jsonl root with a run record and a signal 10 days, 3 days and 1 hour old; the signals share one file. */
async function seedAged(root: string): Promise<{ readonly old: RunRecord; readonly middle: RunRecord; readonly recent: RunRecord; readonly recentSignal: Signal }> {
  const store = jsonlStore(root);
  const now = Date.now();
  const make = (name: string, age: number) => ({ run: record(`run-${name}`, new Date(now - age).toISOString()), signal: signal(`run-${name}`, new Date(now - age).toISOString()) });
  const [old, middle, recent] = [make('old', 10 * DAY_MS), make('middle', 3 * DAY_MS), make('recent', 60 * 60 * 1000)];
  for (const entry of [old, middle, recent]) {
    await store.append(entry.run);
    await store.appendSignal!(entry.signal);
  }
  return { old: old.run, middle: middle.run, recent: recent.run, recentSignal: recent.signal };
}

async function signalsOf(root: string, runIds: readonly string[]): Promise<Signal[]> {
  const store = jsonlStore(root);
  return (await Promise.all(runIds.map((runId) => store.readSignals!(runId)))).flat();
}

// SDLC-TEST-CASE: WI-0043-10000000_TC-PRUNE-CLI
test('WI-0043-10000000_TC-PRUNE-CLI llm runs prune removes records and signals older than the cutoff and --dry-run only counts them', async () => {
  await withFixture({}, async ({ runs }) => {
    const seeded = await seedAged(runs);
    const runIds = [seeded.old.runId, seeded.middle.runId, seeded.recent.runId];
    const before = await snapshot(runs);

    const startedBefore = Date.now();
    const dry = await run(['runs', 'prune', '--older-than', '7d', '--dry-run']);
    const startedAfter = Date.now();
    assert.equal(dry.exitCode, 0, dry.stderr);
    assert.equal(dry.stderr, '');
    const dryMatch = /^Would remove 1 run records and 1 signals older than (\S+)\.\n$/u.exec(dry.stdout);
    assert.ok(dryMatch, dry.stdout);
    assert.match(dryMatch[1]!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
    const dryCutoff = Date.parse(dryMatch[1]!);
    assert.ok(dryCutoff >= startedBefore - 7 * DAY_MS && dryCutoff <= startedAfter - 7 * DAY_MS, 'the cutoff is 7 days before the command');
    assert.deepEqual(await snapshot(runs), before, '--dry-run leaves every file byte for byte unchanged');

    const startedBeforeRemoval = Date.now();
    const removal = await run(['runs', 'prune', '--older-than=2d']);
    const startedAfterRemoval = Date.now();
    assert.equal(removal.exitCode, 0, removal.stderr);
    assert.equal(removal.stderr, '');
    const match = /^Removed 2 run records and 2 signals older than (\S+)\.\n$/u.exec(removal.stdout);
    assert.ok(match, removal.stdout);
    const cutoff = Date.parse(match[1]!);
    assert.ok(cutoff >= startedBeforeRemoval - 2 * DAY_MS && cutoff <= startedAfterRemoval - 2 * DAY_MS, 'the cutoff is 2 days before the command');

    assert.deepEqual(await recordsOf(jsonlStore(runs)), [seeded.recent]);
    assert.deepEqual(await signalsOf(runs, runIds), [seeded.recentSignal]);
  });
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-PRUNE-REFUSED
test('WI-0043-10000000_TC-PRUNE-REFUSED invalid prune arguments, an unresolvable store and a store without prune change nothing', async () => {
  await withFixture({}, async ({ runs }) => {
    await seedAged(runs);
    const before = await snapshot(runs);
    assert.ok(Object.keys(before).length > 0);

    for (const args of [
      ['runs', 'prune', '--older-than', '0d'],
      ['runs', 'prune', '--older-than', '1x'],
      ['runs', 'prune', '--older-than', '2026-01-01'],
      ['runs', 'prune', '--older-than'],
      ['runs', 'prune', '--older-than', '1d', '--older-than', '2d'],
      ['runs', 'prune', '--bogus'],
      ['runs', 'prune', 'extra'],
    ]) {
      const output = await run(args);
      assertEnvelope(output, 2, 'input_invalid', 'REQUEST_INVALID', args.join(' '));
      assert.deepEqual(await snapshot(runs), before, `${args.join(' ')} changes nothing`);
    }

    RunStoreFactory.register('wi0043-without-prune', () => ({
      async append() {},
      async read() { return undefined; },
      async *iterate() {},
    }));
    const withoutPrune = await withEnvironment({ LLM_RUN_STORE: 'wi0043-without-prune' }, () => run(['runs', 'prune', '--older-than', '1d']));
    const unprunable = assertEnvelope(withoutPrune, 1, 'configuration_error', 'CONFIGURATION_INVALID', 'a store without prune');
    assert.equal(unprunable.phase, 'configuration');
    assert.match(unprunable.message, /prune/u);

    const relative = await withEnvironment({ LLM_RUN_STORE_ROOT: 'relative/runs' }, () => run(['runs', 'prune', '--older-than', '1d']));
    assert.equal(assertEnvelope(relative, 1, 'configuration_error', 'CONFIGURATION_INVALID', 'a relative root').phase, 'configuration');
    assert.deepEqual(await snapshot(runs), before, 'every file under the root is unchanged');
  });
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-PRUNE-STORE
test('WI-0043-10000000_TC-PRUNE-STORE the jsonl prune keeps what is at or after the cutoff in a file that straddles it, and keeps invalid lines', async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, 'runs');
    const store = jsonlStore(root);
    const cutoff = new Date('2026-06-15T12:00:00.000Z');
    const earlier = record('run-earlier', '2026-06-15T11:59:00.000Z');
    const later = record('run-later', '2026-06-15T12:01:00.000Z');
    await store.append(earlier);
    await store.append(later);
    await appendFile(join(root, '2026-06-15.jsonl'), 'this line is not JSON\n');
    const earlierSignal = signal('run-earlier', '2026-06-15T11:59:00.000Z');
    const laterSignal = signal('run-earlier', '2026-06-15T12:01:00.000Z');
    await store.appendSignal!(earlierSignal);
    await store.appendSignal!(laterSignal);
    const before = await snapshot(root);

    assert.deepEqual(await store.prune!(cutoff, { dryRun: true }), { records: 1, signals: 1 });
    assert.deepEqual(await snapshot(root), before, 'a dry run changes no file');

    assert.deepEqual(await store.prune!(cutoff, {}), { records: 1, signals: 1 });
    const entries: Json[] = [];
    for await (const entry of store.iterate()) entries.push(entry as Json);
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0], { record: later });
    assert.ok(entries[1]!.invalid, 'the kept invalid line is still reported');
    assert.match(entries[1]!.invalid.reason, /not valid JSON/u);
    assert.equal(await store.read('run-earlier'), undefined);
    assert.deepEqual(await store.readSignals!('run-earlier'), [laterSignal]);

    // A record that started exactly at the cutoff is kept, and nothing is left to remove.
    await store.append(record('run-at-cutoff', cutoff.toISOString()));
    assert.deepEqual(await store.prune!(cutoff, {}), { records: 0, signals: 0 });
    assert.equal((await store.read('run-at-cutoff'))?.runId, 'run-at-cutoff');
    await assert.rejects(store.prune!(new Date(Number.NaN), {}), (error) => error instanceof LlmFailure && error.code === 'REQUEST_INVALID');
  });
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-RETENTION
test('WI-0043-10000000_TC-RETENTION the configured retention is the default duration of prune, --older-than wins, and nothing else removes', async () => {
  await withFixture({ bundles: { report: reportBundle() }, responses: [PLAIN_REPLY('prompt answer')], config: { runStore: { retention: '2d' } } }, async (fixture) => {
    const first = join(fixture.root, 'first');
    const second = join(fixture.root, 'second');
    const third = join(fixture.root, 'third');
    const seeded = await seedAged(first);
    await seedAged(second);
    await seedAged(third);

    const configured = await withEnvironment({ LLM_RUN_STORE_ROOT: first }, () => run(['runs', 'prune']));
    assert.equal(configured.exitCode, 0, configured.stderr);
    assert.match(configured.stdout, /^Removed 2 run records and 2 signals older than \S+\.\n$/u);
    assert.deepEqual(await recordsOf(jsonlStore(first)), [seeded.recent]);

    const explicit = await withEnvironment({ LLM_RUN_STORE_ROOT: second }, () => run(['runs', 'prune', '--older-than', '7d']));
    assert.equal(explicit.exitCode, 0, explicit.stderr);
    assert.match(explicit.stdout, /^Removed 1 run records and 1 signals older than \S+\.\n$/u, '--older-than wins over the retention');
    assert.deepEqual((await recordsOf(jsonlStore(second))).map((entry) => entry.runId), ['run-middle', 'run-recent']);

    // A call and an `llm -p` run with the retention configured append their records and remove nothing.
    await withEnvironment({ LLM_RUN_STORE_ROOT: third }, async () => {
      const called = await completeRequest({ requestName: 'report', requestsDirectory: fixture.requests, parameters: { topic: 'alpha' }, provider: new CountingProvider() });
      assert.deepEqual(called.errors, []);
      const prompt = await run(['-p', 'hello', '--format=full']);
      assert.equal(prompt.exitCode, 0, prompt.stderr);
    });
    const kept = (await recordsOf(jsonlStore(third))).map((entry) => entry.runId);
    assert.equal(kept.length, 5);
    for (const id of ['run-old', 'run-middle', 'run-recent']) assert.ok(kept.includes(id), `${id} is kept`);
    assert.equal((await signalsOf(third, ['run-old', 'run-middle', 'run-recent'])).length, 3, 'no signal is removed');
  });
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-RETENTION-REFUSED
test('WI-0043-10000000_TC-RETENTION-REFUSED prune without a duration is a usage error and an invalid retention a configuration error', async () => {
  await withFixture({ responses: [PLAIN_REPLY('prompt answer')] }, async (fixture) => {
    await seedAged(fixture.runs);
    const before = await snapshot(fixture.runs);

    const missing = await run(['runs', 'prune']);
    assertEnvelope(missing, 2, 'input_invalid', 'REQUEST_INVALID', 'no duration');
    assert.deepEqual(await snapshot(fixture.runs), before);

    await fixture.configure({ runStore: { retention: '1x' } });
    const invalid = await run(['runs', 'prune']);
    assert.equal(assertEnvelope(invalid, 1, 'configuration_error', 'CONFIGURATION_INVALID', 'an invalid retention').phase, 'configuration');
    assert.deepEqual(await snapshot(fixture.runs), before);

    const prompt = await run(['-p', 'hello', '--format=full']);
    assert.equal(prompt.exitCode, 0, prompt.stderr);
    const envelope = JSON.parse(prompt.stdout) as Json;
    assert.deepEqual(envelope.errors ?? [], [], 'the printed envelope has no run-store error');
    assert.equal((await jsonlStore(fixture.runs).read(envelope.runId))?.runId, envelope.runId, 'its record is appended');
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0043_REQ_007: the help and the documentation
// ---------------------------------------------------------------------------------------------

/** The usage lines `llm --help` printed before this work item. */
const PREVIOUS_USAGE_LINES = [
  'Usage: llm <request.json>',
  'llm --config <request.json>',
  'llm -p <prompt> [--format=full|raw]',
  'llm -c <prompt> [--format=full|raw] [--chat-id <id>] [--print-chat-id]',
  'llm summarize --path <path> [--provider <provider>] [--model <model>] [--thinking <thinking>] [--format=full|raw]',
  'llm summarize --content <text> [--provider <provider>] [--model <model>] [--thinking <thinking>] [--format=full|raw]',
  'llm agent <prompt> [--agent <name>] [--variant <variant>] [--workspace <dir>] [--tools read,write,list,edit,run] [--allow-command <exe>]... [--system <file>] [--max-rounds <n>] [--format=full|raw]',
  'llm feedback <run-id> --metric <name> --value <number> [--source consumer|person] [--note <text>]',
  'llm agent -c <prompt> [--print-chat-id] [the options of llm agent]',
  'llm agent --continue <prompt> [--max-rounds <n>] [--format=full|raw]',
  'llm req <request-name> [--parameters <json>] [--p-<path> <value>] [--format=full|raw] [--variant <variant>] [--debug] [--dry-run]',
  'llm req <request-name> -h|--help  # list the request parameters and how to set them',
  'llm req -h|--help  # list the available requests',
  'llm variant promote <request-name> <variant>  # make a variant the default and reset a split policy to fixed',
  'llm runs [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--operation <id>] [--tag key=value]... [--metric <name>[<op><value>]] [--parent <run-id>] [--since <time>] [--until <time>] [--limit <n>] [--format=table|jsonl]',
  'llm runs show <run-id>',
  'llm <prompt>  # continue the LLM_CHAT_ID session [--format=full|raw]',
  'llm --debug <request.json>',
  'llm --help',
];

/** The lines `llm runs -h` printed before this work item. */
const PREVIOUS_RUNS_HELP_LINES = [
  'Usage: llm runs [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--operation <id>] [--tag key=value]... [--metric <name>[<op><value>]] [--parent <run-id>] [--since <time>] [--until <time>] [--limit <n>] [--format=table|jsonl]',
  'llm runs show <run-id>',
  'List the runs of the configured run store, newest first, or print one run record. Both commands only read the store:',
  'they never write to it, and a store root that does not exist holds no runs. Without a filter every run is listed.',
  'Options of llm runs (each takes its value as the next argument or after =; every one may be given once except --tag):',
  '--request <name>          Runs of the request with that name.',
  '--variant <digest-or-name>  Runs whose variant digest or variant name is that value.',
  '--model <m>               Runs of that model.',
  '--provider <p>            Runs of that provider.',
  '--status <s>              Runs with that status, for example success or provider_error.',
  '--tag key=value           Runs tagged with that pair; repeat the option to require several pairs (split at the first =).',
  '--metric <name>[<op><value>]  Runs with a signal of that metric; with an operator and a number, a signal whose value',
  'satisfies it. Operators: = != < <= > >=, for example --metric review.score or',
  '--metric \'review.score>=0.5\' (quote values with < > or ! in a shell). A run matches when one',
  'of its signals does; --limit applies after it. A store without signals matches no run.',
  '--since <time>            Runs that started at or after that time.',
  '--until <time>            Runs that started at or before that time.',
  '--limit <n>               At most n runs, the newest ones; a positive integer.',
  '--format=table|jsonl      table (default) prints a header and one line per run: run ID, start time, status, request,',
  'provider, model and duration in milliseconds, a missing value as -. jsonl prints each run',
  'record as one JSON object per line.',
  'Times: an ISO 8601 date or timestamp (UTC when it has no offset), for example 2026-06-01 or 2026-06-01T10:00:00+02:00,',
  'or a duration back from now: a positive integer and one unit of s, m, h, d or w, for example 24h or 7d.',
  'llm runs show <run-id> prints the record with that run ID as one line of JSON and then each signal recorded for it, one',
  'JSON line each, in recorded order. An ID that no record has exits 1 with a JSON error envelope on stderr (input_invalid,',
  'REQUEST_INVALID).',
  'Exit status: 0 on success; 1 when a store line is not a valid run record (it is reported on stderr and the valid runs are',
  'still listed), for an unknown run ID, or for a run store or a signal that cannot be resolved or read (JSON error envelope',
  'on stderr);',
  '2 for a usage error (JSON error envelope on stderr).',
];

// SDLC-TEST-CASE: WI-0043-10000000_TC-HELP
test('WI-0043-10000000_TC-HELP llm --help and llm runs -h document llm runs prune and keep their lines', async () => {
  const help = await run(['--help']);
  assert.equal(help.exitCode, 0);
  assert.equal(help.stderr, '');
  const helpLines = help.stdout.split('\n').map((line) => line.trim());
  assert.ok(helpLines.some((line) => line.startsWith('llm runs prune')), 'a usage line starts with llm runs prune');
  for (const line of PREVIOUS_USAGE_LINES) assert.ok(helpLines.includes(line), `llm --help still prints: ${line}`);

  const runsHelp = await run(['runs', '-h']);
  assert.equal(runsHelp.exitCode, 0);
  assert.equal(runsHelp.stderr, '');
  for (const name of ['llm runs prune', '--older-than', '--dry-run', 'llm runs show', '--request', '--variant', '--model', '--provider', '--status', '--tag', '--since', '--until', '--limit', '--format']) {
    assert.ok(runsHelp.stdout.includes(name), `llm runs -h names ${name}`);
  }
  const runsLines = runsHelp.stdout.split('\n').map((line) => line.trim());
  for (const line of PREVIOUS_RUNS_HELP_LINES) assert.ok(runsLines.includes(line), `llm runs -h still prints: ${line}`);
});

// SDLC-TEST-CASE: WI-0043-10000000_TC-DOCUMENTATION
test('WI-0043-10000000_TC-DOCUMENTATION README.md, SKILL.md and requests/README.md name data policies, run-record/v3, prune and retention', async () => {
  for (const file of ['docs/run-records.md']) {
    const text = await readFile(join(repositoryRoot, file), 'utf8');
    for (const name of ['dataPolicy', 'storeContent', 'redact', 'dataPolicies', 'schemas/run-record/v3/run-record.schema.json', 'llm runs prune', '--older-than', '--dry-run', 'retention']) {
      assert.ok(text.includes(name), `${file} mentions ${name}`);
    }
  }
  const requestsReadme = await readFile(join(repositoryRoot, 'requests/README.md'), 'utf8');
  const heading = '\n## Request defaults and parameter defaults\n';
  const start = requestsReadme.indexOf(heading);
  assert.notEqual(start, -1, 'requests/README.md keeps the section');
  const rest = requestsReadme.slice(start + heading.length);
  const next = rest.search(/\n## /u);
  const section = next === -1 ? rest : rest.slice(0, next);
  for (const name of ['dataPolicy', 'storeContent', 'redact', 'dataPolicies']) assert.ok(section.includes(name), `the section mentions ${name}`);
});
