// The life of a call without its content (WI-0055): the events of a call and its provider attempts, its one final
// outcome, the operation ID and run-record/v5, the provider statement, cancellation, the remaining budget and the
// charging of an agent run. Every case is provider-free: scripted providers (llm/testing), in-memory or temporary run
// stores, budgets in temporary LLM_CONFIG directories and the fake claude CLI.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { runAgentSession } from '../src/agent.js';
import { main } from '../src/cli.js';
import { LlmFailure } from '../src/errors.js';
// Looked up at call time, so the file also loads against a source that has none of the new exports yet.
import * as library from '../src/index.js';
import { complete, completeRequest, REGISTERED_PROVIDERS, REQUEST_SCHEMA, RunStoreFactory } from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import { createScriptedProvider } from '../src/testing.js';
import type { LlmRequest, ProviderCompletionRequest } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const CALL_EVENT_ID = 'https://schemas.handschuh.dev/llm/call-event/v1';
const V1 = 'https://schemas.handschuh.dev/llm/run-record/v1';
const V4 = 'https://schemas.handschuh.dev/llm/run-record/v4';
const V5 = 'https://schemas.handschuh.dev/llm/run-record/v5';
const RUN_EXPORT = 'https://schemas.handschuh.dev/llm/run-export/v1';
const VARIANTS_V2 = 'https://schemas.handschuh.dev/llm/request-variants/v2';
const UNKNOWN_COST = { amount: null, currency: null, source: 'unknown' } as const;
const MINUTE = 60 * 1000;
/** How long a wait for a signal may take, so that a signal that is not passed on fails an assertion instead of hanging. */
const WAIT_LIMIT_MS = 2000;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

async function readJson(path: string): Promise<Json> {
  return JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Json;
}

/** A JSON Schema of the repository compiled with Ajv 2020 after the schemas it references were added. */
async function compiled(path: string, references: readonly string[] = []): Promise<{ readonly schema: Json; readonly validate: ValidateFunction }> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  for (const reference of references) ajv.addSchema(await readJson(reference));
  const schema = await readJson(path);
  return { schema, validate: ajv.compile(schema) };
}

const eventSchema = () => compiled('schemas/call-event/v1/call-event.schema.json');
const RECORD_SCHEMAS = ['v1', 'v2', 'v3', 'v4'].map((version) => `schemas/run-record/${version}/run-record.schema.json`);
const recordV5Schema = () => compiled('schemas/run-record/v5/run-record.schema.json', RECORD_SCHEMAS);

/** Every event validates against call-event/v1. */
async function assertValidEvents(events: readonly Json[]): Promise<void> {
  const { validate } = await eventSchema();
  for (const event of events) assert.equal(validate(event), true, `${JSON.stringify(event)}: ${JSON.stringify(validate.errors)}`);
}

interface Recorder {
  readonly events: Json[];
  readonly observer: (event: any) => void;
}

function recorder(): Recorder {
  const events: Json[] = [];
  return { events, observer: (event: Json) => { events.push(structuredClone(event)); } };
}

const types = (events: readonly Json[]): string[] => events.map((event) => event.type as string);
const only = (events: readonly Json[], type: string): Json[] => events.filter((event) => event.type === type);
function callEnded(events: readonly Json[]): Json {
  const found = only(events, 'call-ended');
  assert.equal(found.length, 1, `one call-ended: ${JSON.stringify(types(events))}`);
  return found[0]!;
}

/** FIX-RECORDING-STORE: an in-memory run store with seeded records. */
class RecordingStore implements RunStore {
  readonly records: RunRecord[];
  private readonly seeded: number;

  constructor(seed: readonly RunRecord[] = []) {
    this.records = [...seed];
    this.seeded = seed.length;
  }

  /** The records the calls under test appended. */
  get appended(): Json[] {
    return this.records.slice(this.seeded) as unknown as Json[];
  }

  async append(next: RunRecord): Promise<void> {
    this.records.push(structuredClone(next));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((entry) => entry.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const entry of this.records) yield { record: entry };
  }

  async appendSignal(): Promise<void> {}
}

let seeds = 0;
/** A valid run record that started a minute ago. */
function seed(overrides: Json = {}): RunRecord {
  seeds += 1;
  return {
    schema: V1,
    runId: `seed-${seeds}`,
    tags: {},
    inputDigest: null,
    provider: 'fake',
    model: 'test/model',
    attempts: 1,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: 'stop',
    startedAt: new Date(Date.now() - MINUTE).toISOString(),
    durationMs: 10,
    usage: {},
    cost: UNKNOWN_COST,
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  } as unknown as RunRecord;
}

const usd = (amount: number) => ({ amount, currency: 'USD' });
const reported = (amount: number) => ({ ...usd(amount), source: 'reported' });

function request(overrides: Json = {}): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model', ...overrides } as unknown as LlmRequest;
}

const LOOKUP = { name: 'lookup', description: 'Look a record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const toolRequest = (overrides: Json = {}, autoInvoke = false): LlmRequest => request({ toolOptions: { tools: [LOOKUP], autoInvoke, maxRounds: 3, maxCalls: 4 }, ...overrides });
const LOOKUP_REPLY = { decision: 'continue' as const, toolCalls: [[{ id: 'c1', name: 'lookup', arguments: {} }]] };

/** A temporary directory that is removed after the operation. */
async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-call-lifecycle-')));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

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

/** FIX-BUDGET-CONFIG: run `operation` with `budgets` in the config.json of a temporary LLM_CONFIG directory. */
function withBudgets<T>(budgets: unknown, operation: () => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    await writeFile(join(directory, 'config.json'), JSON.stringify({ budgets }));
    return withEnvironment({ LLM_CONFIG: directory, HOME: directory }, operation);
  });
}

type Bundles = Readonly<Record<string, Readonly<Record<string, string | object>>>>;

/** A temporary requests directory with the named bundles. */
function withBundles<T>(bundles: Bundles, operation: (requestsDirectory: string) => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    for (const [name, files] of Object.entries(bundles)) {
      await mkdir(join(directory, name), { recursive: true });
      for (const [suffix, content] of Object.entries(files)) {
        await writeFile(join(directory, name, `${name}.${suffix}`), typeof content === 'string' ? content : JSON.stringify(content));
      }
    }
    return operation(directory);
  });
}

const ECHO: Bundles = { echo: { 'prompt.md': 'Say hello.' } };
const PARAMETERS = { type: 'object', additionalProperties: false, properties: { topic: { type: 'string' }, token: { type: 'string' } } };

/** One `completeRequest` call of the bundle `name` with the scripted provider. */
function ask(requestsDirectory: string, extra: Json, name = 'echo') {
  return completeRequest({ requestName: name, requestsDirectory, settings: { provider: 'fake', model: 'test/model' }, ...extra } as never);
}

async function rejection(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail('the call must reject');
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/** Wait until `signal` aborts; reject with a plain Error when it has not after `WAIT_LIMIT_MS`. */
function aborted(signal: AbortSignal | undefined, trigger: () => void = () => undefined): Promise<void> {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error('the signal never aborted')), WAIT_LIMIT_MS);
    const finish = (): void => {
      clearTimeout(timer);
      done();
    };
    signal?.addEventListener('abort', finish, { once: true });
    trigger();
    if (signal?.aborted) finish();
  });
}

/** A script that waits for the call to be cancelled and then rejects as an adapter does; it aborts `controller` itself. */
function cancelInFlight(controller: AbortController) {
  return async (received: ProviderCompletionRequest) => {
    await aborted(received.signal, () => controller.abort());
    throw abortError();
  };
}

/** FIX-FAKE-CLAUDE: the fake claude CLI with the given replies, one per invocation, and a log of its arguments. */
async function withFakeClaude<T>(replies: readonly unknown[], operation: (directory: string, log: string) => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    const responses = join(directory, 'responses.json');
    const log = join(directory, 'invocations.jsonl');
    await writeFile(responses, JSON.stringify(replies));
    return withEnvironment({ LLM_CLAUDE_EXECUTABLE: FAKE, FAKE_CLAUDE_RESPONSES: responses, FAKE_CLAUDE_LOG: log }, () => operation(directory, log));
  });
}

async function invocationArguments(log: string): Promise<string[][]> {
  const text = await readFile(log, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { argv: string[] }).argv);
}

function without(record: Json, ...members: readonly string[]): Json {
  return Object.fromEntries(Object.entries(record).filter(([name]) => !members.includes(name)));
}

const comparable = (record: Json): Json => without(record, 'runId', 'startedAt', 'durationMs');

// ---------------------------------------------------------------------------------------------
// WI-0055_REQ_001: the events
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-EVENT-SCHEMA
test('WI-0055-10000000_TC-EVENT-SCHEMA call-event/v1 accepts the four event types and rejects content, a missing attempt and unknown results and outcomes', async () => {
  const { schema, validate } = await eventSchema();
  assert.equal(schema.$id, CALL_EVENT_ID);
  assert.equal((library as Json).CALL_EVENT_SCHEMA, schema.$id);
  const examples = schema.examples as Json[];
  assert.deepEqual([...new Set(examples.map((example) => example.type))].sort(), ['attempt-ended', 'attempt-started', 'call-ended', 'call-started']);
  for (const [index, example] of examples.entries()) assert.equal(validate(example), true, `example ${index + 1}: ${JSON.stringify(validate.errors)}`);
  const negatives = schema['x-negativeExamples'] as Json[];
  assert.ok(negatives.length > 0);
  for (const negative of negatives) assert.equal(validate(negative.data), false, `negative example ${negative.name}`);

  const byType = (type: string): Json => structuredClone(examples.find((example) => example.type === type)!);
  for (const type of ['call-started', 'attempt-started', 'attempt-ended', 'call-ended']) {
    for (const member of ['content', 'message', 'prompt']) assert.equal(validate({ ...byType(type), [member]: 'x' }), false, `${type} with ${member}`);
  }
  assert.equal(validate(without(byType('attempt-started'), 'attempt')), false, 'attempt-started without attempt');
  assert.equal(validate({ ...byType('attempt-ended'), result: 'lost' }), false, 'attempt-ended with result lost');
  assert.equal(validate({ ...byType('call-ended'), outcome: 'partial' }), false, 'call-ended with outcome partial');
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-EVENT-SEQUENCE
test('WI-0055-10000000_TC-EVENT-SEQUENCE a successful call delivers call-started, one attempt pair per provider call and a call-ended equal to its record', async () => {
  const usage = { inputTokens: 3, outputTokens: 2 };
  const assertSequence = async (events: Json[], store: RecordingStore, runId: string, attempts: number): Promise<void> => {
    const pairs = Array.from({ length: attempts }, () => ['attempt-started', 'attempt-ended']).flat();
    assert.deepEqual(types(events), ['call-started', ...pairs, 'call-ended']);
    await assertValidEvents(events);
    const numbers = Array.from({ length: attempts }, (_, index) => index + 1);
    assert.deepEqual(only(events, 'attempt-started').map((event) => event.attempt), numbers);
    assert.deepEqual(only(events, 'attempt-ended').map((event) => [event.attempt, event.result]), numbers.map((number) => [number, 'answered']));
    for (const event of events) assert.equal(event.runId, runId);
    for (let index = 1; index < events.length; index += 1) {
      assert.ok(Date.parse(events[index]!.at) >= Date.parse(events[index - 1]!.at), `at of event ${index + 1}`);
    }
    const ended = callEnded(events);
    assert.equal(ended.outcome, 'succeeded');
    assert.equal(ended.attempts, attempts);
    assert.equal(store.appended.length, 1);
    const [record] = store.appended;
    assert.equal(record!.runId, runId);
    for (const member of ['status', 'usage', 'cost', 'errorCodes', 'durationMs']) assert.deepEqual(ended[member], record![member], member);
  };

  {
    const events = recorder();
    const store = new RecordingStore();
    const response = await complete(request(), { provider: createScriptedProvider([{ content: 'hello', usage, cost: usd(0.01) }]), runStore: store, observer: events.observer } as never);
    assert.equal(response.status, 'success');
    await assertSequence(events.events, store, response.runId, 1);
  }
  {
    const events = recorder();
    const store = new RecordingStore();
    const provider = createScriptedProvider([{ ...LOOKUP_REPLY, usage, cost: usd(0.01) }, { content: 'done', usage, cost: usd(0.02) }]);
    const response = await complete(toolRequest({}, true), { provider, runStore: store, observer: events.observer, toolInvoker: { invoke: async () => ({ found: true }) } } as never);
    assert.equal(response.status, 'success', JSON.stringify(response.errors));
    assert.equal(response.toolRounds, 1);
    await assertSequence(events.events, store, response.runId, 2);
    assert.deepEqual(callEnded(events.events).usage, { inputTokens: 6, outputTokens: 4 }, 'the call usage sums both attempts');
  }
  await withBundles(ECHO, async (requests) => {
    const events = recorder();
    const store = new RecordingStore();
    const result = await ask(requests, { provider: createScriptedProvider([{ content: 'hello', usage }]), runStore: store, observer: events.observer });
    await assertSequence(events.events, store, result.runId, 1);
  });
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-EVENT-BEFORE-HANDOVER
test('WI-0055-10000000_TC-EVENT-BEFORE-HANDOVER the observer of attempt-started has settled before the attempt reaches the provider', async () => {
  const log: Json[] = [];
  const observer = (event: Json) => new Promise<void>((done) => {
    setTimeout(() => {
      log.push(event);
      done();
    }, 30);
  });
  const found: boolean[] = [];
  let attempt = 0;
  const script = (failFirst: boolean) => () => {
    attempt += 1;
    found.push(log.some((event) => event.type === 'attempt-started' && event.attempt === attempt));
    if (failFirst && attempt === 1) throw new Error('lost');
    return { content: 'hello' };
  };

  const response = await complete(request({ maxFailedAttempts: 2 }), { provider: createScriptedProvider(script(true)), runStore: new RecordingStore(), observer } as never);
  assert.equal(response.status, 'success', JSON.stringify(response.errors));
  assert.deepEqual(found, [true, true]);

  log.length = 0;
  found.length = 0;
  attempt = 0;
  await withBundles(ECHO, async (requests) => {
    await ask(requests, { provider: createScriptedProvider(script(false)), runStore: new RecordingStore(), observer });
  });
  assert.deepEqual(found, [true]);
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-EARLY-END
test('WI-0055-10000000_TC-EARLY-END a call that ends before the provider delivers call-started and one failed call-ended and no attempt event', async () => {
  const assertEarly = async (events: Json[]): Promise<void> => {
    await new Promise((done) => setTimeout(done, 10));
    assert.deepEqual(types(events), ['call-started', 'call-ended']);
    assert.equal(callEnded(events).outcome, 'failed');
    assert.equal(callEnded(events).attempts, 0);
    await assertValidEvents(events);
  };
  const provider = createScriptedProvider([{ content: 'unused' }]);

  const invalid = recorder();
  const response = await complete({ schema: REQUEST_SCHEMA } as never, { provider, runStore: new RecordingStore(), observer: invalid.observer } as never);
  assert.equal(response.status, 'input_invalid');
  await assertEarly(invalid.events);

  await withBudgets({ closed: { period: '1d', maxRuns: 0 } }, async () => {
    const refused = recorder();
    const refusal = await complete(request(), { provider, runStore: new RecordingStore(), observer: refused.observer } as never);
    assert.equal(refusal.status, 'budget_exceeded');
    await assertEarly(refused.events);
  });

  await withBundles(ECHO, async (requests) => {
    const unknown = recorder();
    let deliveredAtRejection = -1;
    await ask(requests, { provider, runStore: new RecordingStore(), observer: unknown.observer }, 'missing').then(
      () => assert.fail('the call must reject'),
      () => { deliveredAtRejection = only(unknown.events, 'call-ended').length; },
    );
    assert.equal(deliveredAtRejection, 1);
    await assertEarly(unknown.events);
  });
  assert.equal(provider.requests.length, 0);
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-OBSERVER-FAILURE
test('WI-0055-10000000_TC-OBSERVER-FAILURE an observer that throws or rejects changes neither the result nor the record and receives every event', async () => {
  const seen: Record<string, string[]> = { throwing: [], rejecting: [] };
  const observers = (): readonly (readonly [string, (event: Json) => unknown])[] => [
    ['recording', () => undefined],
    ['throwing', (event) => { seen.throwing!.push(event.type); throw new Error('the observer failed'); }],
    ['rejecting', (event) => { seen.rejecting!.push(event.type); return Promise.reject(new Error('the observer failed')); }],
  ];
  const script = () => {
    let calls = 0;
    return createScriptedProvider(() => {
      calls += 1;
      if (calls === 1) throw new Error('lost');
      return { content: 'hello', usage: { inputTokens: 1 }, cost: usd(0.01) };
    });
  };
  const all = ['call-started', 'attempt-started', 'attempt-ended', 'call-ended'];

  const completed: Json[] = [];
  for (const [, observer] of observers()) {
    const store = new RecordingStore();
    const response = await complete(request({ maxFailedAttempts: 2 }), { provider: script(), runStore: store, observer } as never);
    const { status, output, failedAttempts, iterations, toolRounds, toolCalls, errors } = response;
    completed.push({ status, output, failedAttempts, iterations, toolRounds, toolCalls, errors, records: store.appended.map(comparable) });
  }
  assert.equal(completed[0]!.status, 'success');
  assert.deepEqual(completed[1], completed[0]);
  assert.deepEqual(completed[2], completed[0]);
  for (const name of ['throwing', 'rejecting']) for (const type of all) assert.ok(seen[name]!.includes(type), `${name} saw ${type}`);

  seen.throwing!.length = 0;
  seen.rejecting!.length = 0;
  await withBundles(ECHO, async (requests) => {
    const asked: Json[] = [];
    for (const [, observer] of observers()) {
      const store = new RecordingStore();
      const result = await ask(requests, { provider: createScriptedProvider([{ content: 'hello', usage: { inputTokens: 1 } }]), runStore: store, observer });
      const { content, toolCalls, decision, errors, usage, cost } = result;
      asked.push({ content, toolCalls, decision, errors, usage, cost, records: store.appended.map(comparable) });
    }
    assert.equal(asked[0]!.content, 'hello');
    assert.deepEqual(asked[1], asked[0]);
    assert.deepEqual(asked[2], asked[0]);
  });
  for (const name of ['throwing', 'rejecting']) assert.deepEqual(seen[name], all, name);
});

// ---------------------------------------------------------------------------------------------
// WI-0055_REQ_002: results and outcomes
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-CANCEL-IN-FLIGHT
test('WI-0055-10000000_TC-CANCEL-IN-FLIGHT an attempt cancelled in flight is unknown, ends the call as unknown and is not retried', async () => {
  const assertUnknown = async (events: Json[]): Promise<void> => {
    assert.deepEqual(only(events, 'attempt-ended').map((event) => event.result), ['unknown']);
    assert.equal(callEnded(events).outcome, 'unknown');
    await assertValidEvents(events);
  };
  for (const [label, asked] of [['ordinary', request({ maxFailedAttempts: 3 })], ['tool-capable', toolRequest({ maxFailedAttempts: 3 })]] as const) {
    const controller = new AbortController();
    const events = recorder();
    const provider = createScriptedProvider(cancelInFlight(controller));
    const response = await complete(asked, { provider, runStore: new RecordingStore(), signal: controller.signal, observer: events.observer } as never);
    assert.equal(provider.requests.length, 1, label);
    assert.equal(response.status, 'cancelled', label);
    assert.deepEqual(response.errors.map((error) => [error.code, error.phase]), [['CANCELLED', 'cancellation']], label);
    await assertUnknown(events.events);
  }
  await withBundles(ECHO, async (requests) => {
    const controller = new AbortController();
    const events = recorder();
    const provider = createScriptedProvider(cancelInFlight(controller));
    await rejection(() => ask(requests, { provider, runStore: new RecordingStore(), signal: controller.signal, observer: events.observer }));
    assert.equal(provider.requests.length, 1);
    await assertUnknown(events.events);
  });
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-ANSWER-LOST
test('WI-0055-10000000_TC-ANSWER-LOST a lost answer and a provider request failure are unknown, a failure before sending is failed', async () => {
  const scripts: readonly (readonly [string, () => Error, 'unknown' | 'failed'])[] = [
    ['a plain Error', () => new Error('the answer was lost'), 'unknown'],
    ['PROVIDER_REQUEST_FAILED', () => new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', 'no answer'), 'unknown'],
    ['CONFIGURATION_INVALID', () => new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'no key'), 'failed'],
  ];
  await withBundles(ECHO, async (requests) => {
    for (const [label, failure, expected] of scripts) {
      const throwing = () => createScriptedProvider(() => { throw failure(); });

      const events = recorder();
      const provider = throwing();
      const response = await complete(request({ maxFailedAttempts: 1 }), { provider, runStore: new RecordingStore(), observer: events.observer } as never);
      assert.equal(response.status, 'attempts_exhausted', label);
      assert.equal(provider.requests.length, 1, label);
      assert.deepEqual(only(events.events, 'attempt-ended').map((event) => event.result), [expected], `complete, ${label}`);
      assert.equal(callEnded(events.events).outcome, expected, `complete, ${label}`);

      const asked = recorder();
      const askedProvider = throwing();
      await rejection(() => ask(requests, { provider: askedProvider, runStore: new RecordingStore(), observer: asked.observer }));
      assert.equal(askedProvider.requests.length, 1, label);
      assert.deepEqual(only(asked.events, 'attempt-ended').map((event) => event.result), [expected], `completeRequest, ${label}`);
      assert.equal(callEnded(asked.events).outcome, expected, `completeRequest, ${label}`);
    }
  });
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-ANSWERED-THEN-CANCELLED
test('WI-0055-10000000_TC-ANSWERED-THEN-CANCELLED a cancellation after the answer arrived is cancelled with an answered attempt', async () => {
  const controller = new AbortController();
  const events = recorder();
  const provider = createScriptedProvider(() => {
    controller.abort();
    return { content: 'done' };
  });
  const response = await complete(toolRequest(), { provider, runStore: new RecordingStore(), signal: controller.signal, observer: events.observer } as never);
  assert.equal(response.status, 'cancelled');
  assert.deepEqual(only(events.events, 'attempt-ended').map((event) => event.result), ['answered']);
  assert.equal(callEnded(events.events).outcome, 'cancelled');
  await assertValidEvents(events.events);
});

// ---------------------------------------------------------------------------------------------
// WI-0055_REQ_003: no content
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-NO-CONTENT
test('WI-0055-10000000_TC-NO-CONTENT no event holds a credential, a parameter value, a prompt, an answer or an error message', async () => {
  const markers = {
    apiKey: 'marker-api-key-91c2', task: 'marker-task-7f3a', answer: 'marker-answer-5d10', failure: 'marker-failure-2b8e',
    token: 'marker-token-c44d', topic: 'marker-topic-0aa7',
  };
  const events = recorder();
  let calls = 0;
  const provider = createScriptedProvider(() => {
    calls += 1;
    if (calls === 1) throw new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', markers.failure);
    return { content: markers.answer };
  });
  const response = await complete(
    request({ task: markers.task, credentials: { apiKey: markers.apiKey }, maxFailedAttempts: 2 }),
    { provider, runStore: new RecordingStore(), observer: events.observer } as never,
  );
  assert.equal(response.status, 'success', JSON.stringify(response.errors));
  assert.equal(response.output?.value, markers.answer);

  const report: Bundles = {
    report: {
      'prompt.md': 'Report on $${topic}$$ with $${token}$$.',
      'parameters.schema.json': PARAMETERS,
      'defaults.json': { dataPolicy: { storeContent: 'all', redact: ['token'] } },
    },
  };
  const asked = recorder();
  await withBundles(report, async (requests) => {
    const scripted = createScriptedProvider([{ content: markers.answer }]);
    await ask(requests, { provider: scripted, runStore: new RecordingStore(), observer: asked.observer, parameters: { topic: markers.topic, token: markers.token } }, 'report');
    assert.ok(scripted.requests[0]!.llmPrompt.includes(markers.token), 'the provider receives the parameters');
  });

  const serialized = [...events.events, ...asked.events].map((event) => JSON.stringify(event));
  assert.equal(serialized.length, 6 + 4);
  for (const [name, marker] of Object.entries(markers)) assert.equal(serialized.some((event) => event.includes(marker)), false, name);
  const failed = only(events.events, 'attempt-ended')[0]!;
  assert.equal(failed.result, 'unknown');
  assert.equal('message' in failed, false);
  await assertValidEvents([...events.events, ...asked.events]);
});

// ---------------------------------------------------------------------------------------------
// WI-0055_REQ_004: the operation ID and run-record/v5
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-OPERATION-RECORD
test('WI-0055-10000000_TC-OPERATION-RECORD operationId is in every event and a run-record/v5 record, and a call without it is recorded as before', async () => {
  const v5 = await recordV5Schema();
  const v1 = await compiled('schemas/run-record/v1/run-record.schema.json');
  const reply = { content: 'hello', usage: { inputTokens: 2 }, cost: usd(0.01) };
  const assertPair = async (run: (events: Recorder, store: RecordingStore, extra: Json) => Promise<unknown>): Promise<void> => {
    const withId = { events: recorder(), store: new RecordingStore() };
    await run(withId.events, withId.store, { operationId: 'op-42' });
    const withoutId = { events: recorder(), store: new RecordingStore() };
    await run(withoutId.events, withoutId.store, {});
    assert.ok(withId.events.events.length === 4 && withoutId.events.events.length === 4);
    for (const event of withId.events.events) assert.equal(event.operationId, 'op-42', event.type);
    for (const event of withoutId.events.events) assert.equal(event.operationId, null, event.type);
    await assertValidEvents([...withId.events.events, ...withoutId.events.events]);
    assert.equal(withId.store.appended.length, 1);
    assert.equal(withoutId.store.appended.length, 1);
    const [record] = withId.store.appended;
    const [plain] = withoutId.store.appended;
    assert.equal(v5.validate(record), true, JSON.stringify(v5.validate.errors));
    assert.equal(v1.validate(plain), true, JSON.stringify(v1.validate.errors));
    assert.equal(record!.schema, V5);
    assert.equal(record!.operationId, 'op-42');
    assert.deepEqual(record!.tags, { team: 'a' });
    assert.equal(plain!.schema, V1);
    assert.equal('operationId' in plain!, false);
    assert.deepEqual(without(comparable(record!), 'schema', 'operationId'), without(comparable(plain!), 'schema'));
  };

  await assertPair((events, store, extra) => complete(request(), { provider: createScriptedProvider([reply]), runStore: store, tags: { team: 'a' }, observer: events.observer, ...extra } as never));
  await withBundles(ECHO, async (requests) => {
    await assertPair((events, store, extra) => ask(requests, { provider: createScriptedProvider([reply]), runStore: store, tags: { team: 'a' }, observer: events.observer, ...extra }));
  });
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-OPERATION-RETRY
test('WI-0055-10000000_TC-OPERATION-RETRY operationId stays on every attempt of a retried call, which ends succeeded', async () => {
  const events = recorder();
  const store = new RecordingStore();
  let calls = 0;
  const provider = createScriptedProvider(() => {
    calls += 1;
    if (calls === 1) throw new Error('lost');
    return { content: 'hello' };
  });
  const response = await complete(request({ maxFailedAttempts: 2 }), { provider, runStore: store, operationId: 'op-42', observer: events.observer } as never);
  assert.equal(response.status, 'success', JSON.stringify(response.errors));
  assert.deepEqual(events.events.map((event) => [event.type, event.attempt, event.result]), [
    ['call-started', undefined, undefined],
    ['attempt-started', 1, undefined],
    ['attempt-ended', 1, 'unknown'],
    ['attempt-started', 2, undefined],
    ['attempt-ended', 2, 'answered'],
    ['call-ended', undefined, undefined],
  ]);
  for (const event of events.events) assert.equal(event.operationId, 'op-42', event.type);
  assert.equal(callEnded(events.events).outcome, 'succeeded');
  assert.equal(store.appended.length, 1);
  const [record] = store.appended;
  assert.deepEqual([record!.operationId, record!.attempts, record!.failedAttempts], ['op-42', 2, 1]);
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-OPERATION-INVALID
test('WI-0055-10000000_TC-OPERATION-INVALID an operationId that is not a non-empty string is refused before the provider and never stored', async () => {
  await withBundles(ECHO, async (requests) => {
    for (const operationId of ['', 42]) {
      const provider = createScriptedProvider([{ content: 'unused' }]);
      const store = new RecordingStore();
      const events = recorder();
      const response = await complete(request(), { provider, runStore: store, operationId, observer: events.observer } as never);
      assert.equal(response.status, 'input_invalid');
      assert.deepEqual(response.errors.map((error) => error.code), ['REQUEST_INVALID']);

      const failure = await rejection(() => ask(requests, { provider, runStore: store, operationId, observer: events.observer }));
      assert.ok(failure instanceof LlmFailure);
      assert.equal(failure.code, 'REQUEST_INVALID');

      assert.equal(provider.requests.length, 0);
      assert.equal(store.appended.length, 2);
      for (const record of store.appended) assert.equal('operationId' in record, false);
      for (const event of events.events) assert.equal(event.operationId, null);
      await assertValidEvents(events.events);
    }
  });
});

const DIGEST = 'c0ffee00'.repeat(8);

// SDLC-TEST-CASE: WI-0055-10000000_TC-RECORD-V5
test('WI-0055-10000000_TC-RECORD-V5 run-record/v5 holds every member, is stored beside run-record/v1 and is accepted by run-export/v1', async () => {
  const { schema, validate } = await recordV5Schema();
  assert.equal(schema.$id, V5);
  assert.equal((library as Json).RUN_RECORD_V5_SCHEMA, schema.$id);
  assert.ok(Array.isArray(schema.examples) && schema.examples.length > 0);
  for (const [index, example] of (schema.examples as Json[]).entries()) assert.equal(validate(example), true, `example ${index + 1}: ${JSON.stringify(validate.errors)}`);
  for (const negative of (schema['x-negativeExamples'] ?? []) as Json[]) assert.equal(validate(negative.data), false, `negative example ${negative.name}`);

  const full = {
    ...(seed() as unknown as Json),
    schema: V5,
    runId: 'full',
    requestName: 'report',
    requestDirectory: '/requests/report',
    variant: { digest: DIGEST, name: 'concise', selection: 'explicit' },
    parentRunId: 'parent',
    evaluationId: 'evaluation',
    operationId: 'op-42',
    aggregatesChildRuns: true,
    content: { parameters: { topic: 'alpha' }, output: 'done' },
    toolCallDetails: [{ name: 'read_file', argumentsDigest: DIGEST, outcome: 'ok', durationMs: 4 }],
  };
  assert.equal(validate(full), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...full, operationId: '' }), false, 'an empty operationId');
  assert.equal(validate({ ...full, aggregatesChildRuns: false }), false, 'aggregatesChildRuns false');
  assert.equal(validate({ ...full, prompt: 'x' }), false, 'a member it does not define');

  await withDirectory(async (directory) => {
    const store = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: directory });
    const v1 = seed({ runId: 'plain' });
    await store.append(full as unknown as RunRecord);
    await store.append(v1);
    assert.deepEqual(await store.read('full'), full);
    assert.deepEqual(await store.read('plain'), v1);
    const found: unknown[] = [];
    for await (const entry of store.iterate()) {
      assert.ok('record' in entry, JSON.stringify(entry));
      found.push(entry.record);
    }
    assert.deepEqual(found, [full, v1]);
  });

  const exported = await compiled('schemas/run-export/v1/run-export.schema.json', [...RECORD_SCHEMAS, 'schemas/run-record/v5/run-record.schema.json', 'schemas/signal/v1/signal.schema.json']);
  assert.equal(exported.validate({ schema: RUN_EXPORT, kind: 'run', run: full }), true, JSON.stringify(exported.validate.errors));
});

// ---------------------------------------------------------------------------------------------
// WI-0055_REQ_005: the provider statement
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-PROVIDER-RECOVERY
test('WI-0055-10000000_TC-PROVIDER-RECOVERY PROVIDER_RECOVERY and README.md state per registered provider that llm cannot look up a past call and that a repeat is not safe', async () => {
  const recovery = (library as Json).PROVIDER_RECOVERY as Json;
  assert.ok(recovery, 'the package root exports PROVIDER_RECOVERY');
  assert.deepEqual(Object.keys(recovery).sort(), [...REGISTERED_PROVIDERS]);
  assert.deepEqual([...REGISTERED_PROVIDERS], ['claude', 'openrouter']);
  for (const [name, entry] of Object.entries(recovery as Record<string, Json>)) {
    assert.deepEqual(Object.keys(entry).sort(), ['lookup', 'reason', 'repeatSafe'], name);
    assert.equal(entry.lookup, false, name);
    assert.equal(entry.repeatSafe, false, name);
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim().length > 0, name);
  }

  const reference = await readFile(join(repositoryRoot, 'docs/providers.md'), 'utf8');
  const start = reference.indexOf('\n## Providers\n');
  const section = reference.slice(start, reference.indexOf('\n## ', start + 1));
  const rows = section.split('\n').filter((line) => line.startsWith('|')).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
  assert.ok(rows.length >= 4, 'the section has a table');
  assert.match(rows[0]![1]!, /look up a past call/u);
  assert.match(rows[0]![2]!, /repeat/u);
  for (const name of REGISTERED_PROVIDERS) {
    const row = rows.filter((cells) => cells[0] === `\`${name}\``);
    assert.equal(row.length, 1, name);
    assert.match(row[0]![1]!, /^No\b/u, `${name}: no lookup`);
    assert.match(row[0]![2]!, /^No\b/u, `${name}: a repeat is not safe`);
  }
  assert.match(section.replace(/\s+/gu, ' '), /llm states nothing about a provider that the caller injects/u);
});

// ---------------------------------------------------------------------------------------------
// WI-0055_REQ_006: cancellation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-CANCEL-BEFORE-SEND
test('WI-0055-10000000_TC-CANCEL-BEFORE-SEND nothing is handed to the provider when the signal is aborted before the call', async () => {
  const signal = AbortSignal.abort();
  const assertNothingSent = async (events: Json[]): Promise<void> => {
    assert.deepEqual(types(events), ['call-started', 'call-ended']);
    assert.equal(callEnded(events).outcome, 'cancelled');
    await assertValidEvents(events);
  };
  for (const [label, asked] of [['ordinary', request()], ['tool-capable', toolRequest()]] as const) {
    const events = recorder();
    const provider = createScriptedProvider([{ content: 'unused' }]);
    const response = await complete(asked, { provider, runStore: new RecordingStore(), signal, observer: events.observer } as never);
    assert.equal(response.status, 'cancelled', label);
    assert.deepEqual(response.errors.map((error) => [error.code, error.phase]), [['CANCELLED', 'cancellation']], label);
    assert.equal(provider.requests.length, 0, label);
    await assertNothingSent(events.events);
  }
  await withBundles(ECHO, async (requests) => {
    const events = recorder();
    const store = new RecordingStore();
    const provider = createScriptedProvider([{ content: 'unused' }]);
    const failure = await rejection(() => ask(requests, { provider, runStore: store, signal, observer: events.observer }));
    assert.ok(failure instanceof LlmFailure);
    assert.deepEqual([failure.code, failure.phase], ['CANCELLED', 'cancellation']);
    assert.equal(provider.requests.length, 0);
    await assertNothingSent(events.events);
    assert.equal(store.appended.length, 1);
    assert.equal(store.appended[0]!.status, 'cancelled');
    assert.deepEqual(store.appended[0]!.errorCodes, ['CANCELLED']);
  });
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-AGENT-CANCEL
test('WI-0055-10000000_TC-AGENT-CANCEL the agent loop passes the caller signal to its rounds and tools and makes no provider call after an abort', async () => {
  const controller = new AbortController();
  const provider = createScriptedProvider([LOOKUP_REPLY, { content: 'done' }]);
  let abortedInTool: boolean | undefined;
  const result = await runAgentSession({
    task: 'Look it up.',
    history: [{ role: 'user', content: 'Look it up.' }],
    tools: [LOOKUP],
    invoker: {
      invoke: async (_call: unknown, context: { signal: AbortSignal }) => {
        await aborted(context.signal, () => controller.abort()).catch(() => undefined);
        abortedInTool = context.signal.aborted;
        return { found: true };
      },
    },
    settings: { provider: 'fake', model: 'test/model' },
    provider,
    runStore: new RecordingStore(),
    signal: controller.signal,
  } as never);
  assert.equal(provider.requests[0]!.signal, controller.signal);
  assert.equal(abortedInTool, true);
  assert.equal(provider.requests.length, 1);
  assert.equal(result.run.stopReason, 'error');
  assert.deepEqual(result.run.errors.map((error) => error.code), ['CANCELLED']);
});

// ---------------------------------------------------------------------------------------------
// WI-0055_REQ_007: the remaining budget and a missing cost
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-REMAINING-BUDGET
test('WI-0055-10000000_TC-REMAINING-BUDGET each provider request carries the smallest remaining tokens and cost, and no cost when one is missing', async () => {
  const budgets = { spend: { period: '1d', maxCostUsd: 1, maxTokens: 100 }, narrow: { period: '1d', maxCostUsd: 0.5 } };
  const records = (): RunRecord[] => [
    seed({ usage: { inputTokens: 10, outputTokens: 10 }, cost: reported(0.15) }),
    seed({ usage: { inputTokens: 10 }, cost: reported(0.1) }),
  ];
  const unknown = (): RunRecord => seed({ usage: { inputTokens: 10 }, cost: UNKNOWN_COST });

  await withBundles(ECHO, async (requests) => {
    /** The requests that `complete` and `completeRequest` hand to the provider, each with its own seeded store. */
    const sent = async (seeded: () => RunRecord[]): Promise<ProviderCompletionRequest[]> => {
      const provider = createScriptedProvider(() => ({ content: 'hello' }));
      const response = await complete(request(), { provider, runStore: new RecordingStore(seeded()) });
      assert.equal(response.status, 'success', JSON.stringify(response.errors));
      await ask(requests, { provider, runStore: new RecordingStore(seeded()) });
      assert.equal(provider.requests.length, 2);
      return [...provider.requests];
    };
    const remaining = (received: ProviderCompletionRequest[]): unknown[] => received.map((entry) => (entry as unknown as Json).remainingBudget);
    const members = (received: ProviderCompletionRequest[]): boolean[] => received.map((entry) => 'remainingBudget' in entry);

    await withBudgets(budgets, async () => {
      assert.deepEqual(remaining(await sent(records)), [{ costUsd: 0.25, tokens: 70 }, { costUsd: 0.25, tokens: 70 }]);
      assert.deepEqual(remaining(await sent(() => [...records(), unknown()])), [{ tokens: 60 }, { tokens: 60 }]);
    });
    assert.deepEqual(members(await sent(records)), [false, false], 'without budgets');
    await withBudgets({ runs: { period: '1d', maxRuns: 10 } }, async () => {
      assert.deepEqual(members(await sent(records)), [false, false], 'under maxRuns only');
    });
  });
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-CLAUDE-REMAINING-CAP
test('WI-0055-10000000_TC-CLAUDE-REMAINING-CAP the claude CLI is capped by the smaller of maxCallCostUsd and the remaining cost', async () => {
  const claude = () => request({ provider: 'claude', model: 'sonnet' });
  const capOf = (argv: readonly string[]): string | undefined => (argv.includes('--max-budget-usd') ? argv[argv.indexOf('--max-budget-usd') + 1] : undefined);
  const capped = async (budgets: unknown, records: readonly RunRecord[]): Promise<string | undefined> => withFakeClaude(
    [{ stdout: { subtype: 'success', is_error: false, result: 'ok' } }],
    async (_directory, log) => withBudgets(budgets, async () => {
      const response = await complete(claude(), { runStore: new RecordingStore(records) });
      assert.equal(response.status, 'success', JSON.stringify(response.errors));
      const calls = await invocationArguments(log);
      assert.equal(calls.length, 1);
      return capOf(calls[0]!);
    }),
  );
  const spent = () => [seed({ cost: reported(0.75) })];
  const period = { period: '1d', maxCostUsd: 1 };

  assert.deepEqual([
    await capped({ spend: period, call: { maxCallCostUsd: 0.5 } }, spent()),
    await capped({ spend: period, call: { maxCallCostUsd: 0.2 } }, spent()),
    await capped({ spend: period }, spent()),
    await capped({ spend: period }, [...spent(), seed({ cost: UNKNOWN_COST })]),
  ], ['0.25', '0.2', '0.25', undefined]);
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-MISSING-COST-EVENTS
test('WI-0055-10000000_TC-MISSING-COST-EVENTS a missing cost is unknown in the events, never 0', async () => {
  const events = recorder();
  let calls = 0;
  const provider = createScriptedProvider(() => {
    calls += 1;
    if (calls === 1) throw new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', 'no answer');
    return { content: 'hello', usage: { inputTokens: 5 }, cost: usd(0.1) };
  });
  const response = await complete(request({ maxFailedAttempts: 2 }), { provider, runStore: new RecordingStore(), observer: events.observer } as never);
  assert.equal(response.status, 'success', JSON.stringify(response.errors));
  assert.deepEqual(only(events.events, 'attempt-ended').map((event) => [event.usage, event.cost]), [
    [{}, UNKNOWN_COST],
    [{ inputTokens: 5 }, reported(0.1)],
  ]);
  const ended = callEnded(events.events);
  assert.deepEqual([ended.usage, ended.cost], [{ inputTokens: 5 }, UNKNOWN_COST]);
  for (const event of events.events) assert.notEqual(event.cost?.amount, 0);
  await assertValidEvents(events.events);
});

// ---------------------------------------------------------------------------------------------
// WI-0055_REQ_008: a parent and its child rounds are charged once
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-PARENT-CHILD-SPEND
test('WI-0055-10000000_TC-PARENT-CHILD-SPEND budget spend counts the agent rounds once, keeps the agent record as a run and charges an evaluator run', async () => {
  const records = (): RunRecord[] => [
    seed({ schema: V5, runId: 'agent', aggregatesChildRuns: true, usage: { inputTokens: 60 }, cost: reported(0.6) }),
    seed({ schema: V4, runId: 'round-1', parentRunId: 'agent', toolCallDetails: [], usage: { inputTokens: 30 }, cost: reported(0.3) }),
    seed({ schema: V4, runId: 'round-2', parentRunId: 'agent', toolCallDetails: [], usage: { inputTokens: 30 }, cost: reported(0.3) }),
    seed({ runId: 'evaluated', usage: { inputTokens: 10 }, cost: reported(0.1) }),
    seed({ runId: 'evaluator', parentRunId: 'evaluated', usage: { inputTokens: 10 }, cost: reported(0.1) }),
  ];
  const statusUnder = (limit: Json): Promise<string> => withBudgets({ daily: { period: '1d', ...limit } }, async () => {
    const response = await complete(request(), { provider: createScriptedProvider([{ content: 'hello' }]), runStore: new RecordingStore(records()) });
    return response.status;
  });
  const statuses: string[] = [];
  for (const limit of [{ maxTokens: 80 }, { maxTokens: 81 }, { maxCostUsd: 0.8 }, { maxCostUsd: 0.81 }, { maxRuns: 5 }, { maxRuns: 6 }]) statuses.push(await statusUnder(limit));
  assert.deepEqual(statuses, ['budget_exceeded', 'success', 'budget_exceeded', 'success', 'budget_exceeded', 'success']);
});

/** A reply envelope of the claude CLI for one agent round. */
const envelope = (structuredOutput: unknown, input: number, output: number, cost: number) => ({
  stdout: { subtype: 'success', is_error: false, structured_output: structuredOutput, usage: { input_tokens: input, output_tokens: output }, total_cost_usd: cost },
});

/** Run `llm` in `cwd` and return its exit status and what it printed. */
async function cli(args: readonly string[], cwd: string): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalDirectory = process.cwd();
  process.chdir(cwd);
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  try {
    const exitCode = await main(args);
    return { exitCode, stdout, stderr };
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
    process.chdir(originalDirectory);
  }
}

// SDLC-TEST-CASE: WI-0055-10000000_TC-AGENT-AGGREGATE-RECORD
test('WI-0055-10000000_TC-AGENT-AGGREGATE-RECORD the agent run record is marked aggregatesChildRuns and a later budget counts its rounds once', async () => {
  const call = (id: string) => ({ decision: 'continue', toolCalls: [{ id, name: 'list_directory', arguments: { path: '.' } }] });
  const replies = [envelope(call('c1'), 100, 10, 0.25), envelope(call('c2'), 200, 20, 0.5), envelope({ decision: 'stop', output: 'All done.' }, 300, 30, 0.125)];
  const v5 = await recordV5Schema();
  const v4 = await compiled('schemas/run-record/v4/run-record.schema.json');
  await withFakeClaude(replies, async (directory) => {
    const root = join(directory, 'runs');
    const workspace = join(directory, 'workspace');
    await mkdir(workspace);
    await withEnvironment({ LLM_RUN_STORE: 'jsonl', LLM_RUN_STORE_ROOT: root, HOME: directory, LLM_CONFIG: undefined, LLM_CHAT_ID: undefined }, async () => {
      const result = await cli(['agent', 'Look around.', '--workspace', workspace, '--format=full'], directory);
      assert.equal(result.exitCode, 0, result.stderr);
      const printed = JSON.parse(result.stdout) as Json;

      const store = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
      const records: Json[] = [];
      for await (const entry of store.iterate()) {
        assert.ok('record' in entry, JSON.stringify(entry));
        records.push(entry.record as unknown as Json);
      }
      assert.equal(records.length, 4);
      const agent = records.find((entry) => entry.runId === printed.runId)!;
      const rounds = records.filter((entry) => entry.parentRunId === printed.runId);
      assert.equal(rounds.length, 3);
      for (const round of rounds) {
        assert.equal(v4.validate(round), true, JSON.stringify(v4.validate.errors));
        assert.equal(round.schema, V4);
        assert.equal('aggregatesChildRuns' in round, false);
      }

      assert.equal(v5.validate(agent), true, JSON.stringify(v5.validate.errors));
      assert.equal(agent.schema, V5);
      assert.equal(agent.aggregatesChildRuns, true);
      assert.equal('parentRunId' in agent, false);
      assert.deepEqual(agent.usage, { inputTokens: 600, outputTokens: 60 });
      assert.deepEqual(agent.cost, { amount: 0.875, currency: 'USD', source: 'reported' });
      assert.deepEqual(
        [agent.status, agent.stopReason, agent.toolCalls, agent.toolRounds, agent.attempts, agent.failedAttempts, agent.schemaValid, agent.errorCodes, agent.tags],
        ['success', 'final_answer', 2, 2, 3, 0, null, [], {}],
      );
      assert.equal(agent.inputDigest, rounds[0]!.inputDigest);
      assert.deepEqual([agent.provider, agent.model], [rounds[2]!.provider, rounds[2]!.model]);

      const tokens = rounds.reduce((sum, round) => sum + round.usage.inputTokens + round.usage.outputTokens, 0);
      assert.equal(tokens, 660);
      const statusUnder = (maxTokens: number): Promise<string> => withBudgets({ daily: { period: '1d', maxTokens } }, async () => {
        const response = await complete(request(), { provider: createScriptedProvider([{ content: 'hello' }]), runStore: store });
        return response.status;
      });
      assert.equal(await statusUnder(tokens), 'budget_exceeded');
      assert.equal(await statusUnder(tokens + 1), 'success');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Added during implementation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0055-10000000_TC-CORRECTION-RETRY
test('WI-0055-10000000_TC-CORRECTION-RETRY a correction retry is its own attempt with the same operationId on both paths', async () => {
  const outputSchema = { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } };
  for (const [label, asked] of [['ordinary', request({ outputSchema, maxIterations: 2 })], ['tool-capable', toolRequest({ outputSchema, maxIterations: 2 })]] as const) {
    const events = recorder();
    const store = new RecordingStore();
    const provider = createScriptedProvider([{ content: 'not json' }, { content: '{"answer":"yes"}' }]);
    const response = await complete(asked, { provider, runStore: store, operationId: 'op-42', observer: events.observer } as never);
    assert.equal(response.status, 'success', `${label}: ${JSON.stringify(response.errors)}`);
    assert.deepEqual(events.events.map((event) => [event.type, event.attempt, event.result]), [
      ['call-started', undefined, undefined],
      ['attempt-started', 1, undefined],
      ['attempt-ended', 1, 'answered'],
      ['attempt-started', 2, undefined],
      ['attempt-ended', 2, 'answered'],
      ['call-ended', undefined, undefined],
    ], label);
    for (const event of events.events) assert.equal(event.operationId, 'op-42', label);
    assert.equal(callEnded(events.events).attempts, 2, label);
    assert.equal(store.appended[0]!.correctionRetries, 1, label);
    assert.equal(store.appended[0]!.operationId, 'op-42', label);
    await assertValidEvents(events.events);
  }
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-ABORT-BEFORE-HANDOVER
test('WI-0055-10000000_TC-ABORT-BEFORE-HANDOVER an abort while the observer holds attempt-started hands nothing to the provider', async () => {
  const run = async (call: (options: Json) => Promise<void>): Promise<void> => {
    const controller = new AbortController();
    const events: Json[] = [];
    const provider = createScriptedProvider([{ content: 'unused' }]);
    const store = new RecordingStore();
    const observer = async (event: Json) => {
      events.push(structuredClone(event));
      if (event.type === 'attempt-started') controller.abort();
    };
    await call({ provider, runStore: store, signal: controller.signal, observer });
    assert.equal(provider.requests.length, 0);
    assert.deepEqual(types(events), ['call-started', 'attempt-started', 'attempt-ended', 'call-ended']);
    assert.equal(only(events, 'attempt-ended')[0]!.result, 'failed');
    const ended = callEnded(events);
    assert.deepEqual([ended.outcome, ended.status, ended.attempts, ended.errorCodes], ['cancelled', 'cancelled', 1, ['CANCELLED']]);
    assert.equal(store.appended.length, 1);
    assert.deepEqual([store.appended[0]!.status, store.appended[0]!.attempts, store.appended[0]!.correctionRetries], ['cancelled', 0, 0]);
    await assertValidEvents(events);
  };
  await run(async (options) => { assert.equal((await complete(request(), options as never)).status, 'cancelled'); });
  await run(async (options) => { assert.equal((await complete(toolRequest(), options as never)).status, 'cancelled'); });
  await withBundles(ECHO, async (requests) => {
    await run(async (options) => {
      const failure = await rejection(() => ask(requests, options));
      assert.ok(failure instanceof LlmFailure);
      assert.equal(failure.code, 'CANCELLED');
    });
  });
});

// SDLC-TEST-CASE: WI-0055-10000000_TC-OPERATION-POLICY-RECORD
test('WI-0055-10000000_TC-OPERATION-POLICY-RECORD a record with a chosen variant and stored content stays run-record/v5 with operationId', async () => {
  const v5 = await recordV5Schema();
  const report: Bundles = {
    report: {
      'prompt.md': 'Report on $${topic}$$.',
      'parameters.schema.json': PARAMETERS,
      'defaults.json': { dataPolicy: { storeContent: 'all' } },
      'variants.json': { schema: VARIANTS_V2, default: 'base', variants: { base: {} }, policy: { type: 'fixed' } },
    },
  };
  await withBundles(report, async (requests) => {
    const store = new RecordingStore();
    const extra = { runStore: store, operationId: 'op-42', parameters: { topic: 'alpha' } };
    await ask(requests, { ...extra, provider: createScriptedProvider([{ content: 'done' }]) }, 'report');
    await rejection(() => ask(requests, { ...extra, provider: createScriptedProvider(() => { throw new Error('lost'); }) }, 'report'));
    assert.equal(store.appended.length, 2);
    for (const record of store.appended) {
      assert.equal(v5.validate(record), true, JSON.stringify(v5.validate.errors));
      assert.deepEqual([record.schema, record.operationId, record.variant.name, record.variant.selection], [V5, 'op-42', 'base', 'fixed']);
    }
    assert.deepEqual(store.appended.map((record) => record.content), [{ parameters: { topic: 'alpha' }, output: 'done' }, { parameters: { topic: 'alpha' } }]);
    await withDirectory(async (directory) => {
      const jsonl = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: directory });
      for (const record of store.appended) await jsonl.append(record as unknown as RunRecord);
    });
  });
});
