import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LlmFailure } from '../src/errors.js';
import { complete, completeRequest, REQUEST_SCHEMA } from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import type { LlmProvider, LlmRequest, ProviderCompletionRequest, ProviderCompletionResponse } from '../src/types.js';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

/** FIX-SCRIPTED-PROVIDER: counts the requests it receives. */
class CountingProvider implements LlmProvider {
  readonly requests: ProviderCompletionRequest[] = [];

  async complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse> {
    this.requests.push(request);
    return { content: 'ok', toolCalls: [], decision: 'stop' };
  }
}

/**
 * FIX-GATED-STORE: a run store whose `iterate` reports that it was entered and then waits until it is released, or
 * rejects; `append` records what it receives.
 */
class GatedStore implements RunStore {
  readonly appended: RunRecord[] = [];
  readonly entered: Promise<void>;
  private report!: () => void;
  private open!: () => void;
  private readonly gate: Promise<void>;

  constructor(private readonly failure?: Error) {
    this.entered = new Promise((resolve) => { this.report = resolve; });
    this.gate = new Promise((resolve) => { this.open = resolve; });
  }

  release(): void {
    this.open();
  }

  async append(record: RunRecord): Promise<void> {
    this.appended.push(structuredClone(record));
  }

  async read(): Promise<RunRecord | undefined> {
    return undefined;
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    this.report();
    if (this.failure) throw this.failure;
    await this.gate;
  }
}

async function withEnvironment<T>(values: Readonly<Record<string, string | undefined>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const apply = (entries: Readonly<Record<string, string | undefined>>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  try {
    return await operation();
  } finally {
    apply(previous);
  }
}

/**
 * FIX-BUDGET-CONFIG: run `operation` with a global budget of 5 runs a day in a temporary `LLM_CONFIG` file under an
 * empty temporary home, together with `config`, and with a requests directory that holds the request `echo`.
 */
async function withBudget<T>(config: Record<string, unknown>, operation: (requests: string, directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-budget-store-read-'));
  try {
    const home = join(directory, 'home');
    const requests = join(directory, 'requests');
    await mkdir(home);
    await mkdir(join(requests, 'echo'), { recursive: true });
    await writeFile(join(requests, 'echo', 'echo.prompt.md'), 'Say hello.');
    await writeFile(join(directory, 'config.json'), JSON.stringify({ budgets: { daily: { period: '1d', maxRuns: 5 } }, ...config }));
    return await withEnvironment({ HOME: home, LLM_CONFIG: directory, LLM_RUN_STORE: undefined, LLM_RUN_STORE_ROOT: undefined }, () => operation(requests, directory));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const REQUEST = { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model' } as LlmRequest;
const SETTINGS = { provider: 'fake', model: 'test/model' };

async function failureOf(operation: Promise<unknown>): Promise<LlmFailure> {
  try {
    await operation;
  } catch (error) {
    assert.ok(error instanceof LlmFailure, `expected an LlmFailure, got ${String(error)}`);
    return error;
  }
  assert.fail('the call must reject');
}

/** Let several turns of the event loop pass. */
async function turns(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------------------------
// Test cases
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0073-10000000_TC-BUDGET-STORE-UNAVAILABLE
test('WI-0073-10000000_TC-BUDGET-STORE-UNAVAILABLE a budgeted run is not started when its store cannot be resolved or read', async () => {
  await withBudget({}, async (requests, directory) => {
    await writeFile(join(directory, 'config.json'), JSON.stringify({
      budgets: { daily: { period: '1d', maxRuns: 5 } },
      runStore: { type: 'probe' },
      storeAdapters: { probe: { module: join(directory, 'absent.mjs') } },
    }));
    const provider = new CountingProvider();
    const unresolved = await complete(REQUEST, { provider });
    assert.equal(unresolved.status, 'configuration_error');
    assert.equal(unresolved.errors.length, 1, JSON.stringify(unresolved.errors));
    assert.equal(unresolved.errors[0]!.code, 'CONFIGURATION_INVALID');
    assert.match(unresolved.errors[0]!.message, /absent\.mjs/u, 'the adapter module is what cannot be loaded');
    assert.equal((await failureOf(completeRequest({ requestName: 'echo', requestsDirectory: requests, settings: SETTINGS, provider }))).code, 'CONFIGURATION_INVALID');

    const failing = new GatedStore(new Error('the store is down'));
    const unread = await complete(REQUEST, { provider, runStore: failing });
    assert.equal(unread.status, 'configuration_error');
    assert.equal(unread.errors.length, 1, JSON.stringify(unread.errors));
    assert.equal(unread.errors[0]!.code, 'SOURCE_RESOLUTION_FAILED');
    assert.equal((await failureOf(completeRequest({ requestName: 'echo', requestsDirectory: requests, settings: SETTINGS, provider, runStore: failing }))).code, 'SOURCE_RESOLUTION_FAILED');
    assert.equal(provider.requests.length, 0);
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-BUDGET-STORE-UNRESOLVED-ONCE
test('WI-0073-10000000_TC-BUDGET-STORE-UNRESOLVED-ONCE a store that fails to resolve with another message each time is reported once', async () => {
  await withBudget({}, async (_requests, directory) => {
    const module = join(directory, 'failing-adapter.mjs');
    await writeFile(module, 'let calls = 0; export function createRunStore() { calls += 1; throw new Error(`connection attempt ${calls} failed`); }');
    await writeFile(join(directory, 'config.json'), JSON.stringify({
      budgets: { daily: { period: '1d', maxRuns: 5 } },
      runStore: { type: 'failing' },
      storeAdapters: { failing: { module } },
    }));
    const provider = new CountingProvider();
    const response = await complete(REQUEST, { provider });
    assert.equal(response.status, 'configuration_error');
    assert.deepEqual(response.errors.map((error) => error.code), ['CONFIGURATION_INVALID'], JSON.stringify(response.errors));
    assert.match(response.errors[0]!.message, /connection attempt 1 failed/u, 'the failure that refused the run is the one reported');
    assert.equal(provider.requests.length, 0);
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-BUDGET-STORE-SLOW-WAITS
test('WI-0073-10000000_TC-BUDGET-STORE-SLOW-WAITS a budgeted run waits for a slow store and calls the provider only afterwards', async () => {
  await withBudget({}, async (requests) => {
    const calls = [
      (provider: LlmProvider, runStore: RunStore) => complete(REQUEST, { provider, runStore }).then((response) => ({ status: response.status, output: response.output, errors: response.errors })),
      (provider: LlmProvider, runStore: RunStore) => completeRequest({ requestName: 'echo', requestsDirectory: requests, settings: SETTINGS, provider, runStore })
        .then((result) => ({ content: result.content, decision: result.decision, toolCalls: result.toolCalls, errors: result.errors })),
    ];
    for (const call of calls) {
      const slow = new GatedStore();
      const provider = new CountingProvider();
      let settled = false;
      const pending = call(provider, slow).finally(() => { settled = true; });
      await slow.entered;
      await turns();
      assert.equal(settled, false, 'the call waits for the read');
      assert.equal(provider.requests.length, 0, 'the provider is not called while the read is pending');
      slow.release();
      const result = await pending;
      assert.equal(provider.requests.length, 1);

      const quick = new GatedStore();
      quick.release();
      assert.deepEqual(result, await call(new CountingProvider(), quick));
    }
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-BUDGET-STORE-SLOW-ABORT
test('WI-0073-10000000_TC-BUDGET-STORE-SLOW-ABORT aborting the call while the budget read is pending ends it without a provider call', { timeout: 10_000 }, async () => {
  await withBudget({}, async (requests) => {
    const provider = new CountingProvider();

    const first = new GatedStore();
    const firstController = new AbortController();
    const completing = complete(REQUEST, { provider, runStore: first, signal: firstController.signal });
    await first.entered;
    firstController.abort();
    const response = await completing;
    assert.equal(response.status, 'cancelled');
    assert.deepEqual(response.errors.map((error) => error.code), ['CANCELLED']);

    const second = new GatedStore();
    const secondController = new AbortController();
    const requesting = failureOf(completeRequest({ requestName: 'echo', requestsDirectory: requests, settings: SETTINGS, provider, runStore: second, signal: secondController.signal }));
    await second.entered;
    secondController.abort();
    assert.equal((await requesting).code, 'CANCELLED');

    assert.equal(provider.requests.length, 0);
    for (const store of [first, second]) {
      assert.deepEqual(store.appended.map((record) => ({ status: record.status, attempts: record.attempts })), [{ status: 'cancelled', attempts: 0 }]);
    }
  });
});
