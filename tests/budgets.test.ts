import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { printHelp } from '../src/cli/help.js';
import { LlmFailure } from '../src/errors.js';
import { chatFactory, complete, completeRequest, REQUEST_SCHEMA, RESPONSE_SCHEMA } from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import type { LlmProvider, LlmRequest, ProviderCompletionRequest, ProviderCompletionResponse } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V2_ID = 'https://schemas.handschuh.dev/llm/response/v2';
const V3_ID = 'https://schemas.handschuh.dev/llm/response/v3';
const RUN_RECORD_ID = 'https://schemas.handschuh.dev/llm/run-record/v1';
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const UNKNOWN_COST = { amount: null, currency: null, source: 'unknown' } as const;
const MINUTE = 60 * 1000;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

async function compiled(path: string): Promise<{ readonly schema: Record<string, any>; readonly validate: ValidateFunction }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Record<string, any>;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

const v2 = await compiled('schemas/response/v2/response.schema.json');
const v3 = await compiled('schemas/response/v3/response.schema.json').catch(() => undefined);
const runRecordSchema = await compiled('schemas/run-record/v1/run-record.schema.json');
const runRecordV2 = await compiled('schemas/run-record/v2/run-record.schema.json');

function validatesV3(value: unknown): boolean {
  return v3 !== undefined && v3.validate(value) === true;
}

function assertV3(value: unknown, label = 'response'): void {
  assert.equal(validatesV3(value), true, `${label} must validate against response/v3: ${JSON.stringify(v3?.validate.errors ?? 'schemas/response/v3 is missing')}`);
}

function assertRecord(value: unknown, label = 'record'): void {
  assert.equal(runRecordSchema.validate(value), true, `${label} must validate against run-record/v1: ${JSON.stringify(runRecordSchema.validate.errors)}`);
}

/** A valid run record that started `minutesAgo` minutes ago. */
function record(minutesAgo: number, overrides: Record<string, unknown> = {}): RunRecord {
  return {
    schema: RUN_RECORD_ID,
    runId: `seed-${Math.random().toString(16).slice(2)}`,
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
    startedAt: new Date(Date.now() - minutesAgo * MINUTE).toISOString(),
    durationMs: 10,
    usage: {},
    cost: UNKNOWN_COST,
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  } as RunRecord;
}

const refusedRecord = (minutesAgo: number): RunRecord => record(minutesAgo, { status: 'budget_exceeded', errorCodes: ['BUDGET_EXCEEDED'], attempts: 0 });
const reportedCost = (amount: number) => ({ amount, currency: 'USD', source: 'reported' });

/** FIX-SEEDED-STORE: an in-memory store that holds seeded records, counts `iterate` calls and can fail them. */
class SeededStore implements RunStore {
  readonly records: RunRecord[];
  readonly seeded: number;
  iterations = 0;
  iterateFailure: Error | undefined;

  constructor(seed: readonly RunRecord[] = []) {
    this.records = [...seed];
    this.seeded = seed.length;
  }

  /** The records the calls under test appended. */
  get appended(): readonly RunRecord[] {
    return this.records.slice(this.seeded);
  }

  async append(next: RunRecord): Promise<void> {
    this.records.push(structuredClone(next));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((entry) => entry.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    this.iterations += 1;
    if (this.iterateFailure) throw this.iterateFailure;
    for (const entry of this.records) yield { record: entry };
  }
}

/** FIX-INJECTED-PROVIDER: counts `validate` and `complete` calls and records the provider requests. */
class CountingProvider implements LlmProvider {
  readonly requests: ProviderCompletionRequest[] = [];
  validations = 0;

  constructor(private readonly content = 'ok', private readonly report?: Record<string, unknown>) {}

  validate(): { readonly success: true; readonly errors: readonly [] } {
    this.validations += 1;
    return { success: true, errors: [] };
  }

  async complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse> {
    this.requests.push(request);
    return { content: this.content, toolCalls: [], decision: 'stop', ...(this.report === undefined ? {} : { report: this.report }) } as ProviderCompletionResponse;
  }

  /** Every provider call, validation or completion. */
  get calls(): number {
    return this.validations + this.requests.length;
  }
}

function ordinaryRequest(overrides: Record<string, unknown> = {}): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model', ...overrides } as LlmRequest;
}

function toolRequest(): LlmRequest {
  return ordinaryRequest({ toolOptions: { tools: [], autoInvoke: false, maxRounds: 3, maxCalls: 8 } });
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

/** Run `operation` with a new temporary directory, which is removed afterwards. */
async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-budgets-'));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface Layers {
  /** The `config.json` content of `<home>/.llm`: an object, or a string that is written as it is. */
  readonly home?: unknown;
  /** The `config.json` content of the `LLM_CONFIG` directory. */
  readonly environment?: unknown;
  /** Further environment variables. */
  readonly extra?: Readonly<Record<string, string | undefined>>;
}

async function writeConfig(directory: string, content: unknown): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'config.json'), typeof content === 'string' ? content : JSON.stringify(content));
}

/** FIX-TEMP-CONFIG: run `operation` with a temporary home and `LLM_CONFIG` whose config.json files hold `layers`. */
async function withLayers<T>(layers: Layers, operation: (directory: string) => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    const home = join(directory, 'home');
    const environment = join(directory, 'environment');
    await mkdir(home, { recursive: true });
    if (layers.home !== undefined) await writeConfig(join(home, '.llm'), layers.home);
    if (layers.environment !== undefined) await writeConfig(environment, layers.environment);
    return withEnvironment({ HOME: home, LLM_CONFIG: layers.environment === undefined ? undefined : environment, ...layers.extra }, () => operation(directory));
  });
}

/** FIX-TEMP-CONFIG: run `operation` with the budgets in `LLM_CONFIG` and an otherwise empty temporary home. */
function withBudgets<T>(budgets: unknown, operation: (directory: string) => Promise<T>): Promise<T> {
  return withLayers({ environment: { budgets } }, operation);
}

/** FIX-REQUEST-BUNDLES: the requests directory of `directory`, with one prompt-only request per name. */
async function requestBundles(directory: string, names: readonly string[] = ['alpha', 'beta']): Promise<string> {
  const requests = join(directory, 'requests');
  for (const name of names) {
    await mkdir(join(requests, name), { recursive: true });
    await writeFile(join(requests, name, `${name}.prompt.md`), `Say hello from ${name}.`);
  }
  return requests;
}

function requestCall(requests: string, requestName: string, provider: LlmProvider, runStore: RunStore) {
  return completeRequest({ requestName, requestsDirectory: requests, settings: { provider: 'fake', model: 'test/model' }, provider, runStore });
}

async function rejection(operation: () => Promise<unknown>): Promise<LlmFailure> {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof LlmFailure, `expected an LlmFailure, got ${String(error)}`);
    return error;
  }
  assert.fail('the call must reject');
}

const HOURLY = { hourly: { period: '1h', maxRuns: 2 } };
const DAILY_ONE = { period: '1d', maxRuns: 1 };

// ---------------------------------------------------------------------------------------------
// response/v3
// ---------------------------------------------------------------------------------------------

function refusedResponse(): Record<string, any> {
  return {
    schema: V3_ID,
    status: 'budget_exceeded',
    output: null,
    failedAttempts: 0,
    iterations: 0,
    toolRounds: 0,
    toolCalls: 0,
    toolResults: [],
    errors: [{ code: 'BUDGET_EXCEEDED', phase: 'budget', message: "Budget 'daily' (period 1d) refuses the run: maxRuns 1 is reached; current spend 1 runs." }],
    runId: 'run-0001',
    provider: 'claude',
    model: 'sonnet',
    startedAt: '2026-12-17T10:00:00.000Z',
    durationMs: 1,
    usage: {},
    cost: UNKNOWN_COST,
  };
}

// SDLC-TEST-CASE: WI-0042-10000000_TC-RESPONSE-V3-ACCEPTS
test('WI-0042-10000000_TC-RESPONSE-V3-ACCEPTS response/v3 accepts its examples, the response/v2 examples under the v3 identifier and a budget_exceeded response, and RESPONSE_SCHEMA names it', async () => {
  assert.ok(v3, 'schemas/response/v3/response.schema.json must exist and compile');
  assert.equal(v3.schema.$id, V3_ID);
  assert.ok(Array.isArray(v3.schema.examples) && v3.schema.examples.length >= 1);
  for (const example of v3.schema.examples as unknown[]) assertV3(example, 'a response/v3 example');
  assert.ok((v3.schema.examples as Record<string, any>[]).some((example) => example.status === 'budget_exceeded'), 'response/v3 has a budget_exceeded example');
  for (const example of v2.schema.examples as Record<string, any>[]) assertV3({ ...example, schema: V3_ID }, 'a response/v2 example under the v3 identifier');
  assertV3(refusedResponse(), 'a budget_exceeded response');
  for (const property of Object.keys(v2.schema.properties)) assert.ok(property in v3.schema.properties, `v3 must keep ${property}`);
  assert.deepEqual(v3.schema.required, v2.schema.required);

  const response = await withLayers({}, () => complete(ordinaryRequest(), { provider: new CountingProvider(), runStore: new SeededStore() }));
  assert.equal(response.status, 'success');
  assertV3(response, 'a response of complete');
  assert.equal(RESPONSE_SCHEMA, V3_ID);
});

// SDLC-TEST-CASE: WI-0042-10000000_TC-RESPONSE-V3-REJECTS
test('WI-0042-10000000_TC-RESPONSE-V3-REJECTS response/v3 rejects the v2 identifier, a missing runId and an unknown status, code or phase', () => {
  assert.ok(v3, 'schemas/response/v3/response.schema.json must exist and compile');
  assertV3(refusedResponse(), 'the unchanged document');
  const withoutRunId = refusedResponse();
  delete withoutRunId.runId;
  const copies: ReadonlyArray<readonly [string, Record<string, any>]> = [
    ['with the response/v2 identifier', { ...refusedResponse(), schema: V2_ID }],
    ['without runId', withoutRunId],
    ['with the status budget_refused', { ...refusedResponse(), status: 'budget_refused' }],
    ['with the error code BUDGET_REFUSED', { ...refusedResponse(), errors: [{ ...refusedResponse().errors[0], code: 'BUDGET_REFUSED' }] }],
    ['with the error phase limits', { ...refusedResponse(), errors: [{ ...refusedResponse().errors[0], phase: 'limits' }] }],
  ];
  for (const [label, document] of copies) assert.equal(validatesV3(document), false, `a response ${label} must be rejected`);
  assert.equal(v2.validate(refusedResponse()), false, 'response/v2 must not accept budget_exceeded, which is why response/v3 exists');
});

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0042-10000000_TC-BUDGET-LAYERS
test('WI-0042-10000000_TC-BUDGET-LAYERS a budget declared in the home layer is merged member by member with the LLM_CONFIG layer, the later layer winning', async () => {
  const layers: Layers = { home: { budgets: { daily: DAILY_ONE } }, environment: { budgets: { daily: { maxRuns: 2 } } } };
  await withLayers(layers, async () => {
    const provider = new CountingProvider();
    const one = await complete(ordinaryRequest(), { provider, runStore: new SeededStore([record(30)]) });
    assert.equal(one.status, 'success', JSON.stringify(one.errors));
    assert.equal(provider.requests.length, 1);

    const refusedProvider = new CountingProvider();
    const two = await complete(ordinaryRequest(), { provider: refusedProvider, runStore: new SeededStore([record(30), record(40)]) });
    assert.equal(two.status, 'budget_exceeded');
    assert.equal(refusedProvider.calls, 0);
    assert.match(two.errors[0]!.message, /daily/u);
  });
});

const INVALID_BUDGETS: ReadonlyArray<readonly [string, unknown]> = [
  ['a period in weeks', { bad: { period: '2w', maxRuns: 1 } }],
  ['a negative limit', { bad: { period: '1d', maxRuns: -1 } }],
  ['a string limit', { bad: { period: '1d', maxCostUsd: '5' } }],
  ['a limit without a period', { bad: { maxRuns: 1 } }],
  ['a period without a limit', { bad: { period: '1d' } }],
];

// SDLC-TEST-CASE: WI-0042-10000000_TC-BUDGET-INVALID
test('WI-0042-10000000_TC-BUDGET-INVALID an invalid budget makes complete return configuration_error and completeRequest reject before the provider', async () => {
  const layers: ReadonlyArray<readonly [string, Layers, boolean]> = [
    ...INVALID_BUDGETS.map(([label, budgets]) => [label, { environment: { budgets } }, true] as const),
    ['a config.json that is not JSON', { environment: 'this is not json' }, false],
  ];
  for (const [label, layer, single] of layers) {
    await withLayers(layer, async (directory) => {
      const requests = await requestBundles(directory);
      const provider = new CountingProvider();
      const store = new SeededStore([record(5)]);
      const response = await complete(ordinaryRequest(), { provider, runStore: store });
      assert.equal(response.status, 'configuration_error', label);
      assert.equal(response.errors[0]!.code, 'CONFIGURATION_INVALID', label);
      assert.match(response.errors[0]!.message, /budgets/u, label);
      if (single) assert.equal(response.errors.length, 1, label);
      assertV3(response, label);
      const failure = await rejection(() => requestCall(requests, 'alpha', provider, store));
      assert.equal(failure.code, 'CONFIGURATION_INVALID', label);
      assert.equal(provider.calls, 0, `${label}: the provider must not be validated or called`);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Spend
// ---------------------------------------------------------------------------------------------

/** Run one `complete` under `budgets` with a store seeded with `seed`. */
async function completeUnder(budgets: unknown, seed: readonly RunRecord[]) {
  return withBudgets(budgets, async () => {
    const provider = new CountingProvider();
    const store = new SeededStore(seed);
    const response = await complete(ordinaryRequest(), { provider, runStore: store });
    return { response, provider, store };
  });
}

// SDLC-TEST-CASE: WI-0042-10000000_TC-RUN-LIMIT-WINDOW
test('WI-0042-10000000_TC-RUN-LIMIT-WINDOW a run limit counts only the runs of its period and leaves out refused runs, refusing at the limit', async () => {
  const budgets = { hourly: { period: '1h', maxRuns: 3 } };
  const below = await completeUnder(budgets, [record(10), record(20), record(120), refusedRecord(15)]);
  assert.equal(below.response.status, 'success', JSON.stringify(below.response.errors));
  assert.equal(below.provider.requests.length, 1);

  const atLimit = await completeUnder(budgets, [record(10), record(20), record(30), record(120), refusedRecord(15)]);
  assert.equal(atLimit.response.status, 'budget_exceeded');
  assert.equal(atLimit.provider.calls, 0);
});

// SDLC-TEST-CASE: WI-0042-10000000_TC-TOKEN-AND-COST-LIMITS
test('WI-0042-10000000_TC-TOKEN-AND-COST-LIMITS token spend sums all four token counts and cost spend sums reported USD costs, each refusing at its limit', async () => {
  const tokens = { daily: { period: '1d', maxTokens: 100 } };
  const mix = (cacheWrite: number) => [record(10, { usage: { inputTokens: 40, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: cacheWrite } })];
  const atTokenLimit = await completeUnder(tokens, mix(10));
  assert.equal(atTokenLimit.response.status, 'budget_exceeded');
  assert.equal(atTokenLimit.provider.calls, 0);
  const belowTokenLimit = await completeUnder(tokens, mix(9));
  assert.equal(belowTokenLimit.response.status, 'success', JSON.stringify(belowTokenLimit.response.errors));
  assert.equal(belowTokenLimit.provider.requests.length, 1);

  const cost = { daily: { period: '1d', maxCostUsd: 1 } };
  const atCostLimit = await completeUnder(cost, [record(10, { cost: reportedCost(0.4) }), record(20, { cost: reportedCost(0.6) })]);
  assert.equal(atCostLimit.response.status, 'budget_exceeded');
  assert.equal(atCostLimit.provider.calls, 0);
  const belowCostLimit = await completeUnder(cost, [record(10, { cost: reportedCost(0.49) }), record(20, { cost: reportedCost(0.5) })]);
  assert.equal(belowCostLimit.response.status, 'success', JSON.stringify(belowCostLimit.response.errors));
  assert.equal(belowCostLimit.provider.requests.length, 1);
});

// SDLC-TEST-CASE: WI-0042-10000000_TC-UNKNOWN-COST
test('WI-0042-10000000_TC-UNKNOWN-COST runs of unknown cost count toward run and token limits only', async () => {
  const seed = () => [1, 2, 3].map((minutes) => record(minutes, { usage: { inputTokens: 60, outputTokens: 40 }, cost: UNKNOWN_COST }));
  const cost = await completeUnder({ spend: { period: '1d', maxCostUsd: 0.01 } }, seed());
  assert.equal(cost.response.status, 'success', JSON.stringify(cost.response.errors));
  assert.equal(cost.provider.requests.length, 1);
  const runs = await completeUnder({ spend: { period: '1d', maxRuns: 3 } }, seed());
  assert.equal(runs.response.status, 'budget_exceeded');
  assert.equal(runs.provider.calls, 0);
  const tokens = await completeUnder({ spend: { period: '1d', maxTokens: 300 } }, seed());
  assert.equal(tokens.response.status, 'budget_exceeded');
  assert.equal(tokens.provider.calls, 0);
});

// SDLC-TEST-CASE: WI-0042-10000000_TC-PER-REQUEST-BUDGET
test('WI-0042-10000000_TC-PER-REQUEST-BUDGET a per-request budget applies only to completeRequest for its request name and counts only its records, while a global budget counts all', async () => {
  await withDirectory(async (directory) => {
    const requests = await requestBundles(directory);
    const scoped = { alphaDaily: { request: 'alpha', ...DAILY_ONE } };
    const alphaRecord = () => [record(30, { requestName: 'alpha' })];
    const betaRecord = () => [record(30, { requestName: 'beta' })];

    await withBudgets(scoped, async () => {
      const alphaProvider = new CountingProvider('alpha content');
      const failure = await rejection(() => requestCall(requests, 'alpha', alphaProvider, new SeededStore(alphaRecord())));
      assert.equal(failure.code, 'BUDGET_EXCEEDED');
      assert.equal(alphaProvider.calls, 0);

      const betaProvider = new CountingProvider('beta content');
      const beta = await requestCall(requests, 'beta', betaProvider, new SeededStore(alphaRecord()));
      assert.equal(beta.content, 'beta content');
      assert.equal(betaProvider.requests.length, 1);

      const plainProvider = new CountingProvider();
      const plain = await complete(ordinaryRequest(), { provider: plainProvider, runStore: new SeededStore(alphaRecord()) });
      assert.equal(plain.status, 'success', JSON.stringify(plain.errors));
      assert.equal(plainProvider.requests.length, 1);

      const otherProvider = new CountingProvider('alpha content');
      const other = await requestCall(requests, 'alpha', otherProvider, new SeededStore(betaRecord()));
      assert.equal(other.content, 'alpha content');
      assert.equal(otherProvider.requests.length, 1);
    });

    await withBudgets({ everything: DAILY_ONE }, async () => {
      for (const name of ['alpha', 'beta']) {
        const provider = new CountingProvider();
        const failure = await rejection(() => requestCall(requests, name, provider, new SeededStore(betaRecord())));
        assert.equal(failure.code, 'BUDGET_EXCEEDED', name);
        assert.equal(provider.calls, 0, name);
      }
      const provider = new CountingProvider();
      const response = await complete(ordinaryRequest(), { provider, runStore: new SeededStore(betaRecord()) });
      assert.equal(response.status, 'budget_exceeded');
      assert.equal(provider.calls, 0);
    });
  });
});

// SDLC-TEST-CASE: WI-0042-10000000_TC-NO-BUDGET-NO-READ
test('WI-0042-10000000_TC-NO-BUDGET-NO-READ without budgets the run store is never read for spend and calls run as before', async () => {
  await withLayers({}, async (directory) => {
    const requests = await requestBundles(directory);
    const store = new SeededStore([record(5), record(6)]);
    const provider = new CountingProvider('the answer');
    const response = await complete(ordinaryRequest(), { provider, runStore: store });
    assert.equal(response.status, 'success', JSON.stringify(response.errors));
    assert.equal(provider.requests.length, 1);
    const result = await requestCall(requests, 'alpha', provider, store);
    assert.equal(result.content, 'the answer');
    assert.equal(provider.requests.length, 2);
    assert.equal(store.iterations, 0);
  });
});

// SDLC-TEST-CASE: WI-0042-10000000_TC-SPEND-UNREADABLE
test('WI-0042-10000000_TC-SPEND-UNREADABLE a run store that cannot be read stops a budgeted call before the provider, while a store root that does not exist yet has zero spend', async () => {
  await withBudgets({ daily: { period: '1d', maxRuns: 5 } }, async (directory) => {
    const requests = await requestBundles(directory);
    const store = new SeededStore();
    store.iterateFailure = new Error('disk unreadable');
    const provider = new CountingProvider();
    const response = await complete(ordinaryRequest(), { provider, runStore: store });
    assert.equal(response.status, 'configuration_error');
    assert.equal(response.errors.length, 1);
    assert.equal(response.errors[0]!.code, 'SOURCE_RESOLUTION_FAILED');
    assertV3(response);
    const failure = await rejection(() => requestCall(requests, 'alpha', provider, store));
    assert.equal(failure.code, 'SOURCE_RESOLUTION_FAILED');
    assert.equal(provider.calls, 0);

    const root = join(directory, 'runs-not-yet');
    const fresh = new CountingProvider();
    const created = await withEnvironment({ LLM_RUN_STORE: 'jsonl', LLM_RUN_STORE_ROOT: root }, () => complete(ordinaryRequest(), { provider: fresh }));
    assert.equal(created.status, 'success', JSON.stringify(created.errors));
    assert.equal(fresh.requests.length, 1);

    // A store that cannot be resolved stops the call too, with that failure named once.
    const unresolvedProvider = new CountingProvider();
    const unresolved = await withEnvironment({ LLM_RUN_STORE: 'no-such-store' }, () => complete(ordinaryRequest(), { provider: unresolvedProvider }));
    assert.equal(unresolved.status, 'configuration_error');
    assert.equal(unresolved.errors.length, 1);
    assert.equal(unresolved.errors[0]!.code, 'CONFIGURATION_INVALID');
    assert.match(unresolved.errors[0]!.message, /run store/u);
    assert.equal(unresolvedProvider.calls, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// Refusal
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0042-10000000_TC-LIBRARY-REFUSAL
test('WI-0042-10000000_TC-LIBRARY-REFUSAL a refused complete, tool-capable complete, chat turn and completeRequest make no provider call, end with budget_exceeded and are recorded', async () => {
  await withBudgets(HOURLY, async (directory) => {
    const requests = await requestBundles(directory);
    const seed = () => [record(5), record(10), record(15)];
    const refusals: Array<{ readonly label: string; readonly response: Record<string, any>; readonly store: SeededStore }> = [];
    const calls: ReadonlyArray<readonly [string, (provider: CountingProvider, store: SeededStore) => Promise<LlmResponseLike>]> = [
      ['an ordinary complete', (provider, store) => complete(ordinaryRequest(), { provider, runStore: store }) as Promise<LlmResponseLike>],
      ['a tool-capable complete', (provider, store) => complete(toolRequest(), { provider, runStore: store }) as Promise<LlmResponseLike>],
      ['a chat turn', async (provider, store) => (await chatFactory.createSession({ request: ordinaryRequest(), provider, runStore: store }).complete()).response as unknown as LlmResponseLike],
    ];
    for (const [label, call] of calls) {
      const provider = new CountingProvider();
      const store = new SeededStore(seed());
      const response = await call(provider, store);
      assert.equal(provider.calls, 0, `${label} must not validate or call the provider`);
      refusals.push({ label, response, store });
    }
    for (const { label, response, store } of refusals) {
      assertV3(response, label);
      assert.equal(response.status, 'budget_exceeded', label);
      assert.equal(response.output, null, label);
      for (const counter of ['failedAttempts', 'iterations', 'toolRounds', 'toolCalls']) assert.equal(response[counter], 0, `${label} ${counter}`);
      assert.deepEqual(response.toolResults, [], label);
      assert.deepEqual(response.usage, {}, label);
      assert.deepEqual(response.cost, UNKNOWN_COST, label);
      assert.equal(response.provider, 'fake', label);
      assert.equal(response.model, 'test/model', label);
      assert.equal(response.errors.length, 1, label);
      assertMessage(response.errors[0], label);
      assert.equal(store.appended.length, 1, `${label} must append exactly one record`);
      const stored = store.appended[0]!;
      assertRecord(stored, label);
      assert.equal(stored.status, 'budget_exceeded', label);
      assert.deepEqual(stored.errorCodes, ['BUDGET_EXCEEDED'], label);
      assert.equal(stored.attempts, 0, label);
      assert.deepEqual(stored.usage, {}, label);
      assert.deepEqual(stored.cost, UNKNOWN_COST, label);
      assert.equal(stored.runId, response.runId, label);
    }

    const provider = new CountingProvider();
    const store = new SeededStore(seed());
    const failure = await rejection(() => requestCall(requests, 'alpha', provider, store));
    assert.equal(provider.calls, 0, 'completeRequest must not validate or call the provider');
    assert.equal(failure.code, 'BUDGET_EXCEEDED');
    assertMessage({ code: failure.code, phase: failure.phase, message: failure.message }, 'completeRequest');
    assert.equal(store.appended.length, 1);
    const stored = store.appended[0]!;
    assertRecord(stored, 'the completeRequest record');
    assert.equal(stored.status, 'budget_exceeded');
    assert.deepEqual(stored.errorCodes, ['BUDGET_EXCEEDED']);
    assert.equal(stored.attempts, 0);
    assert.deepEqual(stored.usage, {});
    assert.deepEqual(stored.cost, UNKNOWN_COST);
    assert.equal(stored.requestName, 'alpha');
    assert.match(stored.variant?.digest ?? '', /^[0-9a-f]{64}$/u);
  });
});

// SDLC-TEST-CASE: WI-0042-10000000_TC-VARIANT-REFUSAL
test('WI-0042-10000000_TC-VARIANT-REFUSAL a refused completeRequest of a bundle with a variants file is recorded as one run-record/v2 record with the chosen variant and does not count toward spend', async () => {
  await withBudgets(HOURLY, async (directory) => {
    const requests = await requestBundles(directory);
    await writeFile(join(requests, 'alpha', 'alpha.variants.json'), JSON.stringify({
      schema: 'https://schemas.handschuh.dev/llm/request-variants/v1',
      default: 'base',
      variants: { base: {} },
    }));
    const provider = new CountingProvider();
    const store = new SeededStore([record(5), record(10), record(15)]);
    const failure = await rejection(() => requestCall(requests, 'alpha', provider, store));
    assert.equal(provider.calls, 0, 'completeRequest must not validate or call the provider');
    assert.equal(failure.code, 'BUDGET_EXCEEDED');
    assertMessage({ code: failure.code, phase: failure.phase, message: failure.message }, 'completeRequest with a variants file');
    assert.equal(store.appended.length, 1, 'the refusal is recorded once');
    const stored = store.appended[0]!;
    assert.equal(runRecordV2.validate(stored), true, `the record must validate against run-record/v2: ${JSON.stringify(runRecordV2.validate.errors)}`);
    assert.equal(stored.schema, 'https://schemas.handschuh.dev/llm/run-record/v2');
    assert.equal(stored.status, 'budget_exceeded');
    assert.deepEqual(stored.errorCodes, ['BUDGET_EXCEEDED']);
    assert.equal(stored.attempts, 0);
    assert.deepEqual(stored.usage, {});
    assert.deepEqual(stored.cost, UNKNOWN_COST);
    assert.equal(stored.requestName, 'alpha');
    assert.match(stored.variant?.digest ?? '', /^[0-9a-f]{64}$/u);
    assert.equal((stored.variant as { name?: string } | undefined)?.name, 'base');
    assert.equal((stored.variant as { selection?: string } | undefined)?.selection, 'fixed');

    // The refused record is left out of spend: the next call is refused with the same spend of three runs.
    const again = await rejection(() => requestCall(requests, 'alpha', new CountingProvider(), store));
    assertMessage({ code: again.code, phase: again.phase, message: again.message }, 'the second call');
    assert.match(again.message, /current spend 3 runs/u, 'the refused record must not count toward spend');
    assert.equal(store.appended.length, 2);
  });
});

interface LlmResponseLike extends Record<string, any> {}

function assertMessage(error: { readonly code: string; readonly phase: string; readonly message: string }, label: string): void {
  assert.equal(error.code, 'BUDGET_EXCEEDED', label);
  assert.equal(error.phase, 'budget', label);
  for (const part of ['hourly', '1h', 'maxRuns', '2', '3']) assert.ok(error.message.includes(part), `${label}: the message must contain ${part}: ${error.message}`);
}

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

const SUCCESS_ENVELOPE = { stdout: { subtype: 'success', is_error: false, result: 'model text', usage: { input_tokens: 11, output_tokens: 7 }, total_cost_usd: 0.0123 } };

interface CliFixture {
  readonly directory: string;
  readonly runs: string;
  readonly log: string;
}

/**
 * FIX-FAKE-CLAUDE-CLI, FIX-TEMP-CONFIG and FIX-REQUEST-BUNDLES: the CLI with the fake claude CLI logging its
 * invocations, requests `echo` and `summarize`, a temporary run store root, and `budgets` in `LLM_CONFIG`.
 */
async function withCli<T>(budgets: unknown, operation: (fixture: CliFixture) => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    const requests = await requestBundles(directory, ['echo']);
    await mkdir(join(requests, 'summarize'));
    await writeFile(join(requests, 'summarize', 'summarize.prompt.md'), 'Summarize: $${content}$$');
    await writeFile(join(requests, 'summarize', 'summarize.parameters.schema.json'), JSON.stringify({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      required: ['content'],
      properties: { content: { type: 'string' } },
    }));
    await writeConfig(directory, { requestsDirectory: requests, ...(budgets === undefined ? {} : { budgets }) });
    const responses = join(directory, 'responses.json');
    const log = join(directory, 'invocations.jsonl');
    const runs = join(directory, 'runs');
    await writeFile(responses, JSON.stringify([SUCCESS_ENVELOPE]));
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
    }, () => operation({ directory, runs, log }));
  });
}

async function invocationArguments(log: string): Promise<string[][]> {
  const text = await readFile(log, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { argv: string[] }).argv);
}

async function recordsUnder(root: string): Promise<Record<string, any>[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const names = entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  const records: Record<string, any>[] = [];
  for (const name of names) {
    for (const line of (await readFile(join(root, name), 'utf8')).split('\n').filter(Boolean)) records.push(JSON.parse(line) as Record<string, any>);
  }
  return records;
}

// SDLC-TEST-CASE: WI-0042-10000000_TC-CLI-REFUSAL
test('WI-0042-10000000_TC-CLI-REFUSAL llm -p, llm req and llm summarize refused by a budget print budget_exceeded, exit 1, start no provider and record the refusal', async () => {
  await withCli({ closed: { period: '1d', maxRuns: 0 } }, async ({ runs, log }) => {
    const prompt = await runCli(['-p', 'hello', '--format=full']);
    assert.equal(prompt.exitCode, 1, prompt.stderr);
    assert.equal(prompt.stdout, '');
    const response = JSON.parse(prompt.stderr) as Record<string, any>;
    assertV3(response, 'the llm -p response');
    assert.equal(response.status, 'budget_exceeded');
    assert.equal(response.errors[0].code, 'BUDGET_EXCEEDED');

    for (const args of [['req', 'echo'], ['summarize', '--content', 'some text']]) {
      const result = await runCli(args);
      assert.equal(result.exitCode, 1, result.stderr);
      assert.equal(result.stdout, '', args.join(' '));
      const error = JSON.parse(result.stderr) as Record<string, any>;
      assert.equal(error.status, 'budget_exceeded', args.join(' '));
      assert.equal(error.errors.length, 1, args.join(' '));
      assert.equal(error.errors[0].code, 'BUDGET_EXCEEDED', args.join(' '));
      assert.equal(error.errors[0].phase, 'budget', args.join(' '));
      assert.match(error.errors[0].message, /closed/u, args.join(' '));
    }

    assert.deepEqual(await invocationArguments(log), [], 'the fake claude CLI must not be invoked');
    const records = await recordsUnder(runs);
    assert.equal(records.length, 3, 'each refusal is recorded once');
    for (const stored of records) {
      assertRecord(stored);
      assert.equal(stored.status, 'budget_exceeded');
      assert.deepEqual(stored.errorCodes, ['BUDGET_EXCEEDED']);
    }
  });
});

/** The files directly under `root`, or none when it does not exist. */
async function filesUnder(root: string): Promise<string[]> {
  return (await readdir(root).catch(() => [])).sort();
}

// SDLC-TEST-CASE: WI-0042-10000000_TC-AGENT-REFUSAL
test('WI-0042-10000000_TC-AGENT-REFUSAL llm agent -c and llm agent --continue refused by a budget start no provider and save no session', async () => {
  await withCli({ closed: { period: '1d', maxRuns: 0 } }, async ({ directory, log }) => {
    const sessions = join(directory, 'chats');
    const workspace = join(directory, 'workspace');
    await mkdir(workspace);
    const replies = join(directory, 'agent-responses.json');
    await writeFile(replies, JSON.stringify([{ stdout: { subtype: 'success', is_error: false, structured_output: { decision: 'stop', output: 'done' } } }]));
    await withEnvironment({ LLM_CHAT_SESSION_STORE: 'tempFile', FAKE_CLAUDE_RESPONSES: replies }, async () => {
      // A refused first run creates no session and prints no handoff.
      const started = await runCli(['agent', 'hello', '-c', '--print-chat-id', '--workspace', workspace]);
      assert.equal(started.exitCode, 1, started.stderr);
      assert.equal(started.stdout, '', 'a refused run prints no LLM_CHAT_ID');
      assert.ok((JSON.parse(started.stderr) as { errors: { code: string }[] }).errors.some((error) => error.code === 'BUDGET_EXCEEDED'), started.stderr);
      assert.deepEqual(await invocationArguments(log), [], 'the refused first run starts no claude CLI');
      assert.deepEqual(await filesUnder(sessions), [], 'a refused run saves no session');

      // A session made without the budget is left byte for byte by a refused continuation.
      await writeConfig(directory, { requestsDirectory: join(directory, 'requests') });
      const created = await runCli(['agent', 'hello', '-c', '--print-chat-id', '--workspace', workspace]);
      assert.equal(created.exitCode, 0, created.stderr);
      const chatId = /LLM_CHAT_ID="([^"]+)"/u.exec(created.stdout)?.[1];
      assert.ok(chatId, `the created session prints its chat id: ${created.stdout}`);
      const files = await filesUnder(sessions);
      assert.equal(files.length, 1);
      const before = await readFile(join(sessions, files[0]!));
      const invocations = (await invocationArguments(log)).length;

      await writeConfig(directory, { requestsDirectory: join(directory, 'requests'), budgets: { closed: { period: '1d', maxRuns: 0 } } });
      const continued = await withEnvironment({ LLM_CHAT_ID: chatId }, () => runCli(['agent', '--continue', 'again']));
      assert.equal(continued.exitCode, 1, continued.stderr);
      assert.ok((JSON.parse(continued.stderr) as { errors: { code: string }[] }).errors.some((error) => error.code === 'BUDGET_EXCEEDED'), continued.stderr);
      assert.equal(continued.stdout, '', 'a refused continuation prints no handoff');
      assert.deepEqual(await filesUnder(sessions), files);
      assert.ok(before.equals(await readFile(join(sessions, files[0]!))), 'a refused continuation leaves the session byte for byte');
      assert.equal((await invocationArguments(log)).length, invocations, 'the refused runs start no claude CLI');
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Per-call cost cap
// ---------------------------------------------------------------------------------------------

function capOf(argv: readonly string[]): string | undefined {
  const index = argv.indexOf('--max-budget-usd');
  return index < 0 ? undefined : argv[index + 1];
}

// SDLC-TEST-CASE: WI-0042-10000000_TC-PER-CALL-CAP
test('WI-0042-10000000_TC-PER-CALL-CAP maxCallCostUsd reaches the claude CLI as --max-budget-usd, the smallest applicable value, and nothing is passed without it', async () => {
  const claudeRequest = () => ordinaryRequest({ provider: 'claude', model: 'sonnet' });
  const asking = (requests: string, name: string) => completeRequest({ requestName: name, requestsDirectory: requests, settings: { provider: 'claude', model: 'sonnet' }, runStore: new SeededStore() });
  const arguments_: Array<readonly [string, string | undefined]> = [];

  await withCli({ wide: { maxCallCostUsd: 0.5 }, narrow: { maxCallCostUsd: 0.25 } }, async ({ directory, log }) => {
    const response = await complete(claudeRequest(), { runStore: new SeededStore() });
    assert.equal(response.status, 'success', JSON.stringify(response.errors));
    const [argv] = await invocationArguments(log);
    arguments_.push(['complete under two global caps', capOf(argv!)]);
    assert.equal(argv!.filter((argument) => argument === '--max-budget-usd').length, 1);
  });

  await withCli({ capped: { request: 'capped', maxCallCostUsd: 0.3 } }, async ({ directory, log }) => {
    const requests = await requestBundles(directory, ['capped', 'other']);
    await asking(requests, 'capped');
    await asking(requests, 'other');
    await complete(claudeRequest(), { runStore: new SeededStore() });
    const calls = await invocationArguments(log);
    assert.equal(calls.length, 3);
    arguments_.push(['completeRequest for the capped request', capOf(calls[0]!)], ['completeRequest for another request', capOf(calls[1]!)], ['complete under a request budget', capOf(calls[2]!)]);
  });

  await withCli(undefined, async ({ directory, log }) => {
    const requests = await requestBundles(directory, ['capped']);
    await asking(requests, 'capped');
    await complete(claudeRequest(), { runStore: new SeededStore() });
    for (const call of await invocationArguments(log)) arguments_.push(['a call without any maxCallCostUsd budget', capOf(call)]);
  });

  assert.deepEqual(arguments_, [
    ['complete under two global caps', '0.25'],
    ['completeRequest for the capped request', '0.3'],
    ['completeRequest for another request', undefined],
    ['complete under a request budget', undefined],
    ['a call without any maxCallCostUsd budget', undefined],
    ['a call without any maxCallCostUsd budget', undefined],
  ]);
});

// ---------------------------------------------------------------------------------------------
// Documentation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0042-10000000_TC-DOCUMENTATION
test('WI-0042-10000000_TC-DOCUMENTATION README.md, SKILL.md, requests/README.md and llm --help describe budgets and response/v3', async () => {
  const [reference, skill, requestsReadme] = await Promise.all(['docs/budgets.md', 'SKILL.md', 'requests/README.md'].map((path) => readFile(join(repositoryRoot, path), 'utf8')));
  const terms = ['budgets', 'maxRuns', 'maxTokens', 'maxCostUsd', 'maxCallCostUsd', '--max-budget-usd', 'budget_exceeded', 'BUDGET_EXCEEDED', 'schemas/response/v3/response.schema.json', 'Runs of unknown cost count toward run and token limits only.'];
  for (const [name, text] of [['docs/budgets.md', reference!]] as const) {
    for (const term of terms) assert.ok(text.includes(term), `${name} must contain ${term}`);
  }
  const skillLines = skill!.split('\n').map((line) => line.trim());
  assert.ok(skillLines.includes(`"schema": "${V3_ID}",`), 'the SKILL.md response example must name response/v3');
  assert.equal(skillLines.includes(`"schema": "${V2_ID}",`), false, 'SKILL.md must not keep a response/v2 example');
  const responseLines = (await readFile(join(repositoryRoot, 'docs/requests-and-responses.md'), 'utf8')).split('\n').map((line) => line.trim());
  assert.equal(responseLines.includes(`"schema": "${V2_ID}",`), false, 'docs/requests-and-responses.md must not keep a response/v2 example');

  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  try {
    printHelp();
  } finally {
    console.log = originalLog;
  }
  const help = lines.join('\n');
  assert.ok(help.includes('schemas/response/v3/response.schema.json'));
  assert.ok(help.includes('budgets'));
  assert.equal(help.includes('response/v2'), false);

  const contract = requestsReadme!.split('\n');
  const start = contract.findIndex((line) => line.startsWith('llm req <request-name> '));
  assert.ok(start >= 0, 'requests/README.md has the llm req CLI form');
  const next = contract.findIndex((line, index) => index > start && line.startsWith('## '));
  const passage = contract.slice(start, next < 0 ? undefined : next);
  assert.ok(passage.some((line) => line.includes('budget_exceeded')), 'requests/README.md names budget_exceeded after the CLI form');
  assert.equal(passage.filter((line) => line.startsWith('llm req ')).length, 1, 'the budget passage adds no usage line');
});
