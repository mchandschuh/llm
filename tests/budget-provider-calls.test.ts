// Runs with and without a provider call (WI-0064): what the remaining cost of a budget is after them and what the
// `attempts` of their run records count. Every case is provider-free: scripted providers (llm/testing), in-memory run
// stores and budgets in temporary LLM_CONFIG directories.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LlmFailure } from '../src/errors.js';
import { complete, completeRequest, REQUEST_SCHEMA } from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import { createScriptedProvider, type ScriptFunction, type ScriptedProvider } from '../src/testing.js';
import type { LlmRequest, ProviderCompletionRequest } from '../src/types.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UNKNOWN_COST = { amount: null, currency: null, source: 'unknown' } as const;
const MINUTE = 60 * 1000;
/** How long a wait for a signal may take, so that a signal that is not passed on fails an assertion instead of hanging. */
const WAIT_LIMIT_MS = 2000;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

/** FIX-RECORDING-STORE: an in-memory run store with seeded records. */
class RecordingStore implements RunStore {
  readonly records: RunRecord[];
  private readonly seeded: number;

  constructor(seed: readonly RunRecord[] = []) {
    this.records = seed.map((entry) => structuredClone(entry));
    this.seeded = seed.length;
  }

  /** The records the calls under test appended. */
  get appended(): RunRecord[] {
    return this.records.slice(this.seeded);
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
    schema: 'https://schemas.handschuh.dev/llm/run-record/v1',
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

const reported = (amount: number) => ({ amount, currency: 'USD', source: 'reported' });

function request(overrides: Json = {}): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model', ...overrides } as unknown as LlmRequest;
}

const LOOKUP = { name: 'lookup', description: 'Look a record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const toolRequest = (autoInvoke = false, overrides: Json = {}): LlmRequest => request({ toolOptions: { tools: [LOOKUP], autoInvoke, maxRounds: 3, maxCalls: 4 }, ...overrides });
const LOOKUP_REPLY = { decision: 'continue' as const, toolCalls: [[{ id: 'c1', name: 'lookup', arguments: {} }]] };

/** A temporary directory that is removed after the operation. */
async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-budget-provider-calls-')));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** FIX-BUDGET-CONFIG: run `operation` with `budgets` in the config.json of a temporary LLM_CONFIG directory. */
function withBudgets<T>(budgets: unknown, operation: () => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    await writeFile(join(directory, 'config.json'), JSON.stringify({ budgets }));
    const previous = { LLM_CONFIG: process.env.LLM_CONFIG, HOME: process.env.HOME };
    process.env.LLM_CONFIG = directory;
    process.env.HOME = directory;
    try {
      return await operation();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

const ONE_USD = { spend: { period: '1d', maxCostUsd: 1 } };

/** FIX-REQUEST-BUNDLE: a temporary requests directory with the bundle `echo`, which has a parameter schema. */
function withBundle<T>(operation: (requestsDirectory: string) => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    const bundle = join(directory, 'echo');
    await mkdir(bundle, { recursive: true });
    await writeFile(join(bundle, 'echo.prompt.md'), 'Say hello.');
    await writeFile(join(bundle, 'echo.parameters.schema.json'), JSON.stringify({ type: 'object', additionalProperties: false, properties: { topic: { type: 'string' } } }));
    return operation(directory);
  });
}

/** One `completeRequest` call of the bundle `echo` with the scripted provider. */
function ask(requestsDirectory: string, extra: Json) {
  return completeRequest({ requestName: 'echo', requestsDirectory, settings: { provider: 'fake', model: 'test/model' }, parameters: { topic: 'alpha' }, ...extra } as never);
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/** A script that cancels the call by aborting `controller` while it is in flight, then rejects as an adapter does. */
function cancelInFlight(controller: AbortController): ScriptFunction {
  return async (received: ProviderCompletionRequest) => {
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error('the signal never aborted')), WAIT_LIMIT_MS);
      const finish = (): void => {
        clearTimeout(timer);
        done();
      };
      received.signal?.addEventListener('abort', finish, { once: true });
      controller.abort();
      if (received.signal?.aborted) finish();
    });
    throw abortError();
  };
}

/** One `complete` over `store` that must end with `status`. */
async function run(asked: LlmRequest, store: RunStore, provider: ScriptedProvider, status: string, extra: Json = {}): Promise<void> {
  const response = await complete(asked, { provider, runStore: store, ...extra } as never);
  assert.equal(response.status, status, JSON.stringify(response.errors));
}

/** The record that one `complete` appends, and the number of requests its provider received. */
async function recorded(asked: LlmRequest, provider: ScriptedProvider, status: string, extra: Json = {}): Promise<{ readonly record: RunRecord; readonly received: number }> {
  const store = new RecordingStore();
  await run(asked, store, provider, status, extra);
  assert.equal(store.appended.length, 1);
  return { record: store.appended[0]!, received: provider.requests.length };
}

/** The `remainingBudget` of the provider request of one further `complete` over `store`. */
async function nextRemaining(store: RunStore): Promise<unknown> {
  const provider = createScriptedProvider([{ content: 'hello' }]);
  await run(request(), store, provider, 'success');
  assert.equal(provider.requests.length, 1);
  return provider.requests[0]!.remainingBudget;
}

// ---------------------------------------------------------------------------------------------
// WI-0064_REQ_001: a run without a provider call costs nothing
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0064-10000000_TC-NO-CALL-REMAINING-COST
test('WI-0064-10000000_TC-NO-CALL-REMAINING-COST a run that made no provider call leaves the remaining cost as it was', async () => {
  await withBundle((requests) => withBudgets(ONE_USD, async () => {
    const history = new RecordingStore();
    const priced = createScriptedProvider([{ content: 'hello', cost: { amount: 0.25, currency: 'USD' } }]);
    await run(request(), history, priced, 'success');

    const unused = createScriptedProvider(() => ({ content: 'unused' }));
    await run(request(), history, unused, 'cancelled', { signal: AbortSignal.abort() });
    await run({ schema: REQUEST_SCHEMA } as never, history, unused, 'input_invalid');
    await assert.rejects(ask(requests, { provider: unused, runStore: history, parameters: { topic: 5 } }), LlmFailure);
    assert.equal(unused.requests.length, 0, 'none of the three runs hands anything to the provider');
    assert.deepEqual(history.appended.map((record) => record.attempts), [1, 0, 0, 0]);
    assert.deepEqual(history.appended.slice(1).map((record) => record.cost), [UNKNOWN_COST, UNKNOWN_COST, UNKNOWN_COST]);

    assert.deepEqual(await nextRemaining(new RecordingStore(history.appended)), { costUsd: 0.75 }, 'complete');
    const provider = createScriptedProvider([{ content: 'hello' }]);
    await ask(requests, { provider, runStore: new RecordingStore(history.appended) });
    assert.equal(provider.requests.length, 1);
    assert.deepEqual(provider.requests[0]!.remainingBudget, { costUsd: 0.75 }, 'completeRequest');
  }));
});

// SDLC-TEST-CASE: WI-0064-10000000_TC-SENT-COST-STAYS-UNKNOWN
test('WI-0064-10000000_TC-SENT-COST-STAYS-UNKNOWN a provider call without a reported cost keeps the remaining cost unknown', async () => {
  const inFlight = (asked: LlmRequest) => async (store: RunStore): Promise<ScriptedProvider> => {
    const controller = new AbortController();
    const provider = createScriptedProvider(cancelInFlight(controller));
    await run(asked, store, provider, 'cancelled', { signal: controller.signal });
    return provider;
  };
  const cases: Readonly<Record<string, (store: RunStore) => Promise<ScriptedProvider>>> = {
    'cancelled in flight, ordinary': inFlight(request()),
    'cancelled in flight, tool-capable': inFlight(toolRequest()),
    'answered without a cost': async (store) => {
      const provider = createScriptedProvider([{ content: 'hello' }]);
      await run(request(), store, provider, 'success');
      return provider;
    },
    'failed without a cost': async (store) => {
      const provider = createScriptedProvider(() => {
        throw new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', 'no answer');
      });
      await run(request({ maxFailedAttempts: 1 }), store, provider, 'attempts_exhausted');
      return provider;
    },
  };
  await withBudgets(ONE_USD, async () => {
    for (const [label, make] of Object.entries(cases)) {
      const store = new RecordingStore([seed({ cost: reported(0.25) })]);
      const provider = await make(store);
      assert.equal(provider.requests.length, 1, label);
      // Present, so a budget applied, and without `costUsd`.
      assert.deepEqual(await nextRemaining(store), {}, label);
    }
  });
});

// SDLC-TEST-CASE: WI-0064-10000000_TC-DOCUMENTATION
test('WI-0064-10000000_TC-DOCUMENTATION README.md and SKILL.md state the remaining-cost rule', async () => {
  const replaced = ['when a run counted toward one of those cost budgets has no reported USD cost', 'when a counted run has no reported USD cost'];
  for (const file of ['docs/budgets.md', 'SKILL.md']) {
    const text = (await readFile(join(repositoryRoot, file), 'utf8')).replace(/\s+/gu, ' ');
    assert.ok(text.includes('A run that made no provider call counts as zero cost.'), `${file} states the rule`);
    assert.ok(text.includes('made a provider call and has no reported USD cost'), `${file} states when costUsd is absent`);
  }
  for (const file of ['docs/budgets.md', 'README.md', 'SKILL.md']) {
    const text = (await readFile(join(repositoryRoot, file), 'utf8')).replace(/\s+/gu, ' ');
    for (const old of replaced) assert.ok(!text.includes(old), `${file} no longer states the old condition`);
  }
});

// Added during implementation: REQ_001 counts a run without a provider call as zero whether or not its record reports
// a cost, and the non-goal leaves what refuses a run as it was.
// SDLC-TEST-CASE: WI-0064-10000000_TC-UNSENT-REPORTED-COST
test('WI-0064-10000000_TC-UNSENT-REPORTED-COST a cost that a record with attempts 0 reports leaves the remaining cost as it was and still counts toward maxCostUsd', async () => {
  const history = (): RunRecord[] => [seed({ cost: reported(0.25) }), seed({ cost: reported(0.5), attempts: 0, status: 'cancelled' })];
  await withBudgets(ONE_USD, async () => {
    assert.deepEqual(await nextRemaining(new RecordingStore(history())), { costUsd: 0.75 });
  });
  await withBudgets({ spend: { period: '1d', maxCostUsd: 0.75 } }, async () => {
    const provider = createScriptedProvider([{ content: 'unused' }]);
    await run(request(), new RecordingStore(history()), provider, 'budget_exceeded');
    assert.equal(provider.requests.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0064_REQ_002: attempts counts every request handed to the provider
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0064-10000000_TC-CANCELLED-IN-FLIGHT-COUNTED
test('WI-0064-10000000_TC-CANCELLED-IN-FLIGHT-COUNTED a request in flight at the cancellation counts in attempts', async () => {
  const toolInvoker = { invoke: async () => ({ found: true }) };

  const ordinaryController = new AbortController();
  const ordinary = await recorded(request(), createScriptedProvider(cancelInFlight(ordinaryController)), 'cancelled', { signal: ordinaryController.signal });

  const roundController = new AbortController();
  const hang = cancelInFlight(roundController);
  let calls = 0;
  const roundProvider = createScriptedProvider((received) => {
    calls += 1;
    return calls === 1 ? LOOKUP_REPLY : hang(received);
  });
  const round = await recorded(toolRequest(true), roundProvider, 'cancelled', { signal: roundController.signal, toolInvoker });

  const unsignalled = await recorded(toolRequest(), createScriptedProvider(() => {
    throw abortError();
  }), 'cancelled', { signal: new AbortController().signal });

  const askedController = new AbortController();
  const asked = createScriptedProvider(cancelInFlight(askedController));
  const askedStore = new RecordingStore();
  await withBundle((requests) => assert.rejects(ask(requests, { provider: asked, runStore: askedStore, signal: askedController.signal })));
  assert.equal(askedStore.appended.length, 1);

  const results = [ordinary, round, unsignalled, { record: askedStore.appended[0]!, received: asked.requests.length }];
  assert.deepEqual(results.map((result) => result.received), [1, 2, 1, 1], 'requests the providers received');
  assert.deepEqual(results.map((result) => result.record.attempts), [1, 2, 1, 1], 'attempts of the records');
  assert.equal(ordinary.record.failedAttempts, 0);
});

// SDLC-TEST-CASE: WI-0064-10000000_TC-NEVER-HANDED-NOT-COUNTED
test('WI-0064-10000000_TC-NEVER-HANDED-NOT-COUNTED a request never handed to the provider does not count in attempts', async () => {
  for (const [label, asked] of [['ordinary', request()], ['tool-capable', toolRequest()]] as const) {
    const before = await recorded(asked, createScriptedProvider([{ content: 'unused' }]), 'cancelled', { signal: AbortSignal.abort() });
    assert.deepEqual([before.received, before.record.attempts], [0, 0], `${label}, aborted before the call`);

    const controller = new AbortController();
    const seen: string[] = [];
    const observer = async (event: Json) => {
      seen.push(event.type as string);
      if (event.type === 'attempt-started') controller.abort();
    };
    const held = await recorded(asked, createScriptedProvider([{ content: 'unused' }]), 'cancelled', { signal: controller.signal, observer });
    assert.ok(seen.includes('attempt-started'), label);
    assert.deepEqual([held.received, held.record.attempts], [0, 0], `${label}, aborted while attempt-started is held`);
  }

  const controller = new AbortController();
  let invoked = 0;
  const toolInvoker = {
    invoke: async () => {
      invoked += 1;
      controller.abort();
      return { found: true };
    },
  };
  const during = await recorded(toolRequest(true), createScriptedProvider(() => LOOKUP_REPLY), 'cancelled', { signal: controller.signal, toolInvoker });
  assert.equal(invoked, 1);
  assert.deepEqual([during.received, during.record.attempts], [1, 1], 'aborted during the tool invocation');
});

// ---------------------------------------------------------------------------------------------
// WI-0064_REQ_003: existing behavior
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0064-10000000_TC-MAX-RUNS-UNCHANGED
test('WI-0064-10000000_TC-MAX-RUNS-UNCHANGED runs without a provider call still count toward maxRuns and keep an unknown cost', async () => {
  await withBudgets({ spend: { period: '1d', maxRuns: 2, maxCostUsd: 1 } }, async () => {
    const store = new RecordingStore();
    const provider = createScriptedProvider(() => ({ content: 'unused' }));
    await run(request(), store, provider, 'cancelled', { signal: AbortSignal.abort() });
    await run(request(), store, provider, 'cancelled', { signal: AbortSignal.abort() });
    assert.deepEqual(store.appended.map((record) => [record.attempts, record.cost]), [[0, UNKNOWN_COST], [0, UNKNOWN_COST]]);

    const third = await complete(request(), { provider, runStore: store });
    assert.equal(third.status, 'budget_exceeded', JSON.stringify(third.errors));
    assert.match(third.errors[0]!.message, /maxRuns/u);
    assert.equal(provider.requests.length, 0);
  });
});
