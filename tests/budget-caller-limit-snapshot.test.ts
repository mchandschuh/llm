// The copy of the caller's limit (WI-0079): `complete` and `completeRequest` take the values of `remainingBudget`, its
// `deadline` included, when the call is made, so a later change of the object has no effect. Every case is
// provider-free: scripted providers (llm/testing), in-memory run stores and budgets in temporary LLM_CONFIG directories.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LlmFailure } from '../src/errors.js';
import { complete, completeRequest, REQUEST_SCHEMA } from '../src/index.js';
import type { CompletionOptions, RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import { createScriptedProvider, type ScriptedProvider, type ScriptedResponse } from '../src/testing.js';
import type { LlmRequest } from '../src/types.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 60 * 60 * 1000;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;
type CallerLimit = NonNullable<CompletionOptions['remainingBudget']>;

/** An in-memory run store with seeded records that runs `onRead` while its records are being read. */
class ChangingStore implements RunStore {
  readonly records: RunRecord[];

  constructor(seed: readonly RunRecord[] = [], private readonly onRead: () => void = () => undefined) {
    this.records = seed.map((entry) => structuredClone(entry));
  }

  async append(next: RunRecord): Promise<void> {
    this.records.push(structuredClone(next));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((entry) => entry.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    await new Promise((done) => setImmediate(done));
    this.onRead();
    for (const entry of this.records) yield { record: entry };
  }

  async appendSignal(): Promise<void> {}
}

/** A valid run record of one provider call that started a minute ago and used 30 tokens and 0.25 USD. */
function spent(): RunRecord {
  return {
    schema: 'https://schemas.handschuh.dev/llm/run-record/v1',
    runId: 'seed-1',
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
    startedAt: new Date(Date.now() - 60 * 1000).toISOString(),
    durationMs: 10,
    usage: { inputTokens: 20, outputTokens: 10 },
    cost: { amount: 0.25, currency: 'USD', source: 'reported' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
  } as unknown as RunRecord;
}

/** Leaves 70 tokens and 0.75 USD after `spent()`. */
const ROOM = { spend: { period: '1d', maxTokens: 100, maxCostUsd: 1 } };

function request(overrides: Json = {}): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model', ...overrides } as unknown as LlmRequest;
}

const LOOKUP = { name: 'lookup', description: 'Look a record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const toolRequest = (): LlmRequest => request({ toolOptions: { tools: [LOOKUP], autoInvoke: true, maxRounds: 3, maxCalls: 4 } });
const toolInvoker = { invoke: async () => ({ found: true }) };

async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-budget-caller-limit-snapshot-')));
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

/** FIX-REQUEST-BUNDLE: a temporary requests directory with the bundle `echo`. */
function withBundle<T>(operation: (requestsDirectory: string) => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    const bundle = join(directory, 'echo');
    await mkdir(bundle, { recursive: true });
    await writeFile(join(bundle, 'echo.prompt.md'), 'Say hello.');
    await writeFile(join(bundle, 'echo.parameters.schema.json'), JSON.stringify({ type: 'object', additionalProperties: false, properties: {} }));
    return operation(directory);
  });
}

/** One `completeRequest` call of the bundle `echo`. */
function ask(requestsDirectory: string, extra: Json) {
  return completeRequest({ requestName: 'echo', requestsDirectory, settings: { provider: 'fake', model: 'test/model' }, parameters: {}, ...extra } as never);
}

const KINDS = ['ordinary', 'tool-capable', 'completeRequest'] as const;
type Kind = (typeof KINDS)[number];

/** The script of one successful call of `kind`: the tool-capable call makes one tool round first. */
function scriptOf(kind: Kind): ScriptedResponse[] {
  const final = { content: 'hello' };
  return kind === 'tool-capable' ? [{ decision: 'continue', toolCalls: [[{ id: 'c1', name: 'lookup', arguments: {} }]] }, final] : [final];
}

/** Make one call of `kind`; the returned promise resolves once the call succeeded. */
function call(kind: Kind, requestsDirectory: string, provider: ScriptedProvider, runStore: RunStore, remainingBudget: CallerLimit): Promise<void> {
  if (kind === 'completeRequest') return ask(requestsDirectory, { provider, runStore, remainingBudget }).then(() => undefined);
  const asked = kind === 'tool-capable' ? toolRequest() : request();
  return complete(asked, { provider, runStore, remainingBudget, toolInvoker }).then((response) => {
    assert.equal(response.status, 'success', `${kind} ${JSON.stringify(response.errors)}`);
  });
}

/** What the test changes a caller limit to: values that are each used up. */
interface Values {
  tokens: number;
  costUsd: number;
  deadline: Date;
}

/** A caller limit whose members are getters of its prototype, so a spread of it holds none of them. */
class GetterLimit {
  constructor(readonly values: Values) {}

  get tokens(): number {
    return this.values.tokens;
  }

  get costUsd(): number {
    return this.values.costUsd;
  }

  get deadline(): Date {
    return this.values.deadline;
  }
}

/** Change `values` and move its Date, the same instance, to the epoch. */
function useUp(values: Values): void {
  values.tokens = 0;
  values.costUsd = -1;
  values.deadline.setTime(0);
}

// ---------------------------------------------------------------------------------------------
// WI-0079_REQ_001: the provider receives the checked limit
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0079-10000000_TC-CHANGE-DURING-READ
test('WI-0079-10000000_TC-CHANGE-DURING-READ a change to the caller limit during the run store read has no effect', async () => {
  await withBundle((requests) => withBudgets(ROOM, async () => {
    for (const kind of KINDS) {
      const time = Date.now() + HOUR;
      const limit = { tokens: 40, costUsd: 0.5, deadline: new Date(time) };
      let changed = false;
      const store = new ChangingStore([spent()], () => {
        useUp(limit);
        changed = true;
      });
      const provider = createScriptedProvider(scriptOf(kind));
      await call(kind, requests, provider, store, limit);
      assert.equal(changed, true, kind);
      assert.equal(provider.requests.length, kind === 'tool-capable' ? 2 : 1, kind);
      for (const received of provider.requests) {
        assert.deepStrictEqual(received.remainingBudget, { tokens: 40, costUsd: 0.5, deadline: new Date(time) }, kind);
      }
    }
  }));
});

// SDLC-TEST-CASE: WI-0079-10000000_TC-CHANGE-AFTER-CALL
test('WI-0079-10000000_TC-CHANGE-AFTER-CALL a change to the caller limit right after the call is made has no effect', async () => {
  await withBundle((requests) => withBudgets({}, async () => {
    for (const kind of KINDS) {
      // A plain object, and, for one kind, an object that offers the same members through getters.
      for (const shape of ['object', 'getters'] as const) {
        const label = `${kind}, ${shape}`;
        const time = Date.now() + HOUR;
        const values = { tokens: 40, costUsd: 0.5, deadline: new Date(time) };
        const limit: CallerLimit = shape === 'object' ? values : new GetterLimit(values);
        const provider = createScriptedProvider(scriptOf(kind));
        const pending = call(kind, requests, provider, new ChangingStore(), limit);
        useUp(values);
        await pending;
        assert.equal(provider.requests.length, kind === 'tool-capable' ? 2 : 1, label);
        for (const received of provider.requests) {
          assert.deepStrictEqual(received.remainingBudget, { tokens: 40, costUsd: 0.5, deadline: new Date(time) }, label);
        }
      }
    }
  }));
});

// ---------------------------------------------------------------------------------------------
// WI-0079_REQ_002: the refusal order
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0079-10000000_TC-REFUSAL-ORDER
test('WI-0079-10000000_TC-REFUSAL-ORDER an invalid or used-up limit refuses the call under a budgets value that breaks the rules', async () => {
  const cases: readonly (readonly [CallerLimit | undefined, string, string])[] = [
    [undefined, 'configuration_error', 'CONFIGURATION_INVALID'],
    [{ tokens: Number.NaN }, 'input_invalid', 'REQUEST_INVALID'],
    [{ tokens: 0 }, 'budget_exceeded', 'BUDGET_EXCEEDED'],
  ];
  await withBundle((requests) => withBudgets('not an object', async () => {
    for (const [remainingBudget, status, code] of cases) {
      const provider = createScriptedProvider([{ content: 'hello' }]);
      for (const asked of [request(), toolRequest()]) {
        const response = await complete(asked, { provider, runStore: new ChangingStore(), toolInvoker, remainingBudget });
        assert.equal(response.status, status, `${code} ${JSON.stringify(response.errors)}`);
        assert.deepEqual(response.errors.map((error) => error.code), [code]);
      }
      await assert.rejects(
        ask(requests, { provider, runStore: new ChangingStore(), remainingBudget }),
        (error: unknown) => error instanceof LlmFailure && error.code === code,
        code,
      );
      assert.equal(provider.requests.length, 0, code);
    }
  }));
});

// SDLC-TEST-CASE: WI-0079-10000000_TC-DOCUMENTATION
test('WI-0079-10000000_TC-DOCUMENTATION the budget reference states that the caller limit is refused before the configuration is read', async () => {
  const document = await readFile(join(repositoryRoot, 'docs', 'budgets.md'), 'utf8');
  const heading = "\n### A caller's limit for one call\n";
  const start = document.indexOf(heading);
  assert.notEqual(start, -1, 'the section exists');
  const rest = document.slice(start + heading.length);
  const end = rest.search(/^#{1,6} /mu);
  const section = (end === -1 ? rest : rest.slice(0, end)).replace(/\s+/gu, ' ');
  const sentence = 'A caller limit that is invalid or used up refuses the call before the budget configuration is read.';
  assert.ok(section.includes(sentence), `the section contains ${sentence}`);
});

// ---------------------------------------------------------------------------------------------
// WI-0079_REQ_003: existing behavior unchanged
// ---------------------------------------------------------------------------------------------

// Added during implementation: the copy reads the members when the call is made, where nothing handled a member that
// cannot be read.
// SDLC-TEST-CASE: WI-0079-10000000_TC-UNREADABLE-LIMIT
test('WI-0079-10000000_TC-UNREADABLE-LIMIT a caller limit with a member that cannot be read ends the call as before', async () => {
  const thrown = new Error('the member cannot be read');
  const limit: CallerLimit = {
    get tokens(): number {
      throw thrown;
    },
  };
  await withBundle((requests) => withBudgets({}, async () => {
    const provider = createScriptedProvider([{ content: 'hello' }]);
    for (const asked of [request(), toolRequest()]) {
      const store = new ChangingStore();
      const response = await complete(asked, { provider, runStore: store, toolInvoker, remainingBudget: limit });
      assert.equal(response.status, 'configuration_error', JSON.stringify(response.errors));
      assert.deepEqual(response.errors.map((error) => error.code), ['CONFIGURATION_INVALID']);
      assert.deepEqual(store.records.map((record) => record.status), ['configuration_error']);
    }
    const store = new ChangingStore();
    await assert.rejects(ask(requests, { provider, runStore: store, remainingBudget: limit }), (error: unknown) => error === thrown);
    assert.deepEqual(store.records.map((record) => record.errorCodes), [['PROVIDER_REQUEST_FAILED']]);
    assert.equal(provider.requests.length, 0);
  }));
});
