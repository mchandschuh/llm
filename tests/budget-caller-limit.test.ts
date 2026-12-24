// The caller's limit for one call (WI-0070): what the provider receives for the `remainingBudget` option of `complete`
// and `completeRequest`, and when the option refuses the call. Every case is provider-free: scripted providers
// (llm/testing), in-memory run stores and budgets in temporary LLM_CONFIG directories.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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

/** A store that fails when its records are read, for a call that must not read it. */
class UnreadableStore extends RecordingStore {
  override async *iterate(): AsyncGenerator<RunStoreEntry> {
    throw new Error('the store must not be read');
  }
}

let seeds = 0;
/** A valid run record of one provider call that started a minute ago. */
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
    startedAt: new Date(Date.now() - 60 * 1000).toISOString(),
    durationMs: 10,
    usage: {},
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  } as unknown as RunRecord;
}

/** A run that used 30 tokens and 0.25 USD. */
const spent = (): RunRecord => seed({ usage: { inputTokens: 20, outputTokens: 10 }, cost: { amount: 0.25, currency: 'USD', source: 'reported' } });
/** Leaves 70 tokens and 0.75 USD after `spent()`. */
const ROOM = { spend: { period: '1d', maxTokens: 100, maxCostUsd: 1 } };

function request(overrides: Json = {}): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model', ...overrides } as unknown as LlmRequest;
}

const LOOKUP = { name: 'lookup', description: 'Look a record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const toolRequest = (): LlmRequest => request({ toolOptions: { tools: [LOOKUP], autoInvoke: true, maxRounds: 3, maxCalls: 4 } });
const toolInvoker = { invoke: async () => ({ found: true }) };

async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-budget-caller-limit-')));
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

/** A scripted provider that also counts the validations it is asked for. */
function observed(script: readonly ScriptedResponse[] = [{ content: 'hello' }]): ScriptedProvider & { validations: number } {
  const scripted = createScriptedProvider(script);
  const provider = {
    requests: scripted.requests,
    complete: scripted.complete,
    validations: 0,
    validate() {
      provider.validations += 1;
      return { success: true, errors: [] };
    },
  };
  return provider;
}

/** The three kinds of call, each over a store of its own; each resolves once it succeeded. */
function calls(requestsDirectory: string): Readonly<Record<string, (provider: ScriptedProvider, store: RunStore, remainingBudget: CallerLimit) => Promise<void>>> {
  return {
    ordinary: async (provider, runStore, remainingBudget) => {
      const response = await complete(request(), { provider, runStore, remainingBudget });
      assert.equal(response.status, 'success', JSON.stringify(response.errors));
    },
    'tool-capable': async (provider, runStore, remainingBudget) => {
      const response = await complete(toolRequest(), { provider, runStore, remainingBudget, toolInvoker });
      assert.equal(response.status, 'success', JSON.stringify(response.errors));
    },
    completeRequest: async (provider, runStore, remainingBudget) => {
      await ask(requestsDirectory, { provider, runStore, remainingBudget });
    },
  };
}

/** The script of one successful call of `kind`: the tool-capable call makes one tool round first. */
function scriptOf(kind: string): ScriptedResponse[] {
  const final = { content: 'hello' };
  return kind === 'tool-capable' ? [{ decision: 'continue', toolCalls: [[{ id: 'c1', name: 'lookup', arguments: {} }]] }, final] : [final];
}

/** The `remainingBudget` of every provider request of one successful call of `kind` with `limit`. */
async function sent(requestsDirectory: string, kind: string, store: RunStore, limit: CallerLimit): Promise<unknown[]> {
  const provider = createScriptedProvider(scriptOf(kind));
  await calls(requestsDirectory)[kind]!(provider, store, limit);
  assert.equal(provider.requests.length, kind === 'tool-capable' ? 2 : 1, kind);
  return provider.requests.map((received) => received.remainingBudget);
}

const KINDS = ['ordinary', 'tool-capable', 'completeRequest'] as const;

// ---------------------------------------------------------------------------------------------
// WI-0070_REQ_001: the caller's limit reaches the provider
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0070-10000000_TC-SMALLEST-LIMIT
test('WI-0070-10000000_TC-SMALLEST-LIMIT the provider receives the smallest of the caller limit and the configured budgets', async () => {
  const deadline = new Date(Date.now() + HOUR);
  const cases: readonly (readonly [CallerLimit, CallerLimit])[] = [
    [{ tokens: 40, costUsd: 0.5 }, { tokens: 40, costUsd: 0.5 }],
    [{ tokens: 500, costUsd: 5 }, { tokens: 70, costUsd: 0.75 }],
    [{ tokens: 500, costUsd: 0.5 }, { tokens: 70, costUsd: 0.5 }],
    [{ deadline }, { tokens: 70, costUsd: 0.75, deadline }],
  ];
  await withBundle((requests) => withBudgets(ROOM, async () => {
    for (const kind of KINDS) {
      for (const [limit, expected] of cases) {
        for (const received of await sent(requests, kind, new RecordingStore([spent()]), limit)) {
          assert.deepStrictEqual(received, expected, `${kind} ${JSON.stringify(limit)}`);
        }
      }
    }
  }));
});

// SDLC-TEST-CASE: WI-0070-10000000_TC-CALLER-LIMIT-ALONE
test('WI-0070-10000000_TC-CALLER-LIMIT-ALONE the caller limit reaches the provider where no configured value is known', async () => {
  const limit: CallerLimit = { tokens: 40, costUsd: 0.5, deadline: new Date(Date.now() + HOUR) };
  await withBundle(async (requests) => {
    for (const kind of ['ordinary', 'completeRequest'] as const) {
      // Without any budget the store is not read.
      await withBudgets({}, async () => {
        const provider = createScriptedProvider(scriptOf(kind));
        await calls(requests)[kind]!(provider, new UnreadableStore(), limit);
        assert.deepStrictEqual(provider.requests.map((received) => received.remainingBudget), [limit], `${kind}, no budget`);
        assert.equal(provider.requests[0]!.maxCallCostUsd, undefined, `${kind}, no budget`);
      });
      await withBudgets({ call: { maxCallCostUsd: 0.2 } }, async () => {
        const provider = createScriptedProvider(scriptOf(kind));
        await calls(requests)[kind]!(provider, new UnreadableStore(), limit);
        assert.deepStrictEqual(provider.requests.map((received) => received.remainingBudget), [limit], `${kind}, call cap`);
        assert.equal(provider.requests[0]!.maxCallCostUsd, 0.2, `${kind}, call cap`);
      });
      // A counted run that was sent and reports no cost: what is left of the cost budget is not known.
      await withBudgets({ spend: { period: '1d', maxCostUsd: 1 } }, async () => {
        assert.deepStrictEqual(await sent(requests, kind, new RecordingStore([seed()]), { costUsd: 0.5 }), [{ costUsd: 0.5 }], `${kind}, unknown cost, costUsd`);
        assert.deepStrictEqual(await sent(requests, kind, new RecordingStore([seed()]), { tokens: 40 }), [{ tokens: 40 }], `${kind}, unknown cost, tokens`);
      });
    }
  });
});

// Added during implementation: every member of the option is optional, so an object can give no value.
// SDLC-TEST-CASE: WI-0070-10000000_TC-EMPTY-LIMIT
test('WI-0070-10000000_TC-EMPTY-LIMIT a caller limit without a value leaves the provider request as without one', async () => {
  const empty: readonly CallerLimit[] = [{}, { tokens: undefined, costUsd: undefined, deadline: undefined }];
  await withBundle(async (requests) => {
    for (const kind of ['ordinary', 'completeRequest'] as const) {
      for (const limit of empty) {
        await withBudgets({}, async () => {
          const provider = createScriptedProvider(scriptOf(kind));
          await calls(requests)[kind]!(provider, new UnreadableStore(), limit);
          assert.deepEqual(provider.requests.map((received) => 'remainingBudget' in received), [false], `${kind}, no budget`);
        });
        await withBudgets(ROOM, async () => {
          assert.deepStrictEqual(await sent(requests, kind, new RecordingStore([spent()]), limit), [{ tokens: 70, costUsd: 0.75 }], `${kind}, room left`);
        });
      }
    }
  });
});

// SDLC-TEST-CASE: WI-0070-10000000_TC-INVALID-LIMIT
test('WI-0070-10000000_TC-INVALID-LIMIT an invalid caller limit refuses the call before the provider', async () => {
  const invalid: Readonly<Record<string, Json>> = {
    tokens: { tokens: Number.NaN },
    costUsd: { costUsd: '1' },
    deadline: { deadline: new Date('not a date') },
  };
  await withBundle((requests) => withBudgets({}, async () => {
    for (const [member, limit] of Object.entries(invalid)) {
      for (const asked of [request(), toolRequest()]) {
        const provider = observed();
        const response = await complete(asked, { provider, runStore: new RecordingStore(), toolInvoker, remainingBudget: limit as CallerLimit });
        assert.equal(response.status, 'input_invalid', `${member} ${JSON.stringify(response.errors)}`);
        assert.deepEqual(response.errors.map((error) => error.code), ['REQUEST_INVALID'], member);
        assert.deepEqual([provider.validations, provider.requests.length], [0, 0], member);
      }
      const provider = observed();
      await assert.rejects(
        ask(requests, { provider, runStore: new RecordingStore(), remainingBudget: limit }),
        (error: unknown) => error instanceof LlmFailure && error.code === 'REQUEST_INVALID',
        member,
      );
      assert.deepEqual([provider.validations, provider.requests.length], [0, 0], member);
    }
  }));
});

// Added during implementation: a caller without types can pass something that is no limit at all, null included.
// SDLC-TEST-CASE: WI-0070-10000000_TC-NOT-AN-OBJECT
test('WI-0070-10000000_TC-NOT-AN-OBJECT a caller limit that is not an object refuses the call before the provider', async () => {
  await withBundle((requests) => withBudgets({}, async () => {
    for (const limit of [null, 5, 'unlimited', []]) {
      const label = JSON.stringify(limit);
      for (const asked of [request(), toolRequest()]) {
        const provider = observed();
        const response = await complete(asked, { provider, runStore: new RecordingStore(), toolInvoker, remainingBudget: limit as unknown as CallerLimit });
        assert.equal(response.status, 'input_invalid', `${label} ${JSON.stringify(response.errors)}`);
        assert.deepEqual(response.errors.map((error) => error.code), ['REQUEST_INVALID'], label);
        assert.deepEqual([provider.validations, provider.requests.length], [0, 0], label);
      }
      const provider = observed();
      await assert.rejects(
        ask(requests, { provider, runStore: new RecordingStore(), remainingBudget: limit }),
        (error: unknown) => error instanceof LlmFailure && error.code === 'REQUEST_INVALID',
        label,
      );
      assert.deepEqual([provider.validations, provider.requests.length], [0, 0], label);
    }
  }));
});

// ---------------------------------------------------------------------------------------------
// WI-0070_REQ_002: a used-up caller limit refuses the call
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0070-10000000_TC-USED-UP-REFUSED
test('WI-0070-10000000_TC-USED-UP-REFUSED a used-up caller limit refuses the call and records it as refused', async () => {
  const limits: readonly (readonly [string, CallerLimit])[] = [
    ['tokens', { tokens: 0 }],
    ['tokens', { tokens: -1 }],
    ['costUsd', { costUsd: 0 }],
    ['costUsd', { costUsd: -0.5 }],
    ['deadline', { deadline: new Date(Date.now() - 1000) }],
  ];
  const assertRecorded = (store: RecordingStore, label: string): void => {
    assert.deepEqual(store.appended.map((record) => [record.status, record.errorCodes, record.attempts]), [['budget_exceeded', ['BUDGET_EXCEEDED'], 0]], label);
  };
  await withBundle(async (requests) => {
    for (const [configured, budgets, history] of [['no budget', {}, () => []], ['room left', ROOM, () => [spent()]]] as const) {
      await withBudgets(budgets, async () => {
        for (const [member, limit] of limits) {
          const label = `${configured} ${JSON.stringify(limit)}`;
          for (const asked of [request(), toolRequest()]) {
            const provider = observed();
            const store = new RecordingStore(history());
            const response = await complete(asked, { provider, runStore: store, toolInvoker, remainingBudget: limit });
            assert.equal(response.status, 'budget_exceeded', `${label} ${JSON.stringify(response.errors)}`);
            assert.deepEqual(response.errors.map((error) => [error.code, error.phase]), [['BUDGET_EXCEEDED', 'budget']], label);
            assert.match(response.errors[0]!.message, new RegExp(`caller's limit is used up.*${member}`, 'u'), label);
            assert.deepEqual([provider.validations, provider.requests.length], [0, 0], label);
            assertRecorded(store, label);
          }
          const provider = observed();
          const store = new RecordingStore(history());
          await assert.rejects(
            ask(requests, { provider, runStore: store, remainingBudget: limit }),
            (error: unknown) => error instanceof LlmFailure && error.code === 'BUDGET_EXCEEDED' && error.phase === 'budget' && error.message.includes(member),
            label,
          );
          assert.deepEqual([provider.validations, provider.requests.length], [0, 0], label);
          assertRecorded(store, label);
        }
      });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0070_REQ_003: documentation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0070-10000000_TC-DOCUMENTATION
test('WI-0070-10000000_TC-DOCUMENTATION the budget reference and SKILL.md describe the caller limit', async () => {
  const read = async (path: string): Promise<string> => readFile(join(repositoryRoot, path), 'utf8');
  const collapsed = (text: string): string => text.replace(/\s+/gu, ' ');
  const moved = existsSync(join(repositoryRoot, 'docs', 'budgets.md'));
  const section = moved ? await read('docs/budgets.md') : /^## Budgets$[\s\S]*?(?=^## )/mu.exec(await read('README.md'))?.[0];
  assert.ok(section, 'the budget reference exists');
  const reference = collapsed(section);
  for (const expected of [
    '`remainingBudget`',
    '`tokens`',
    '`costUsd`',
    '`deadline`',
    "The smallest of the caller's limit and the configured budgets is sent to the provider.",
    'A caller limit that is used up refuses the call before the provider.',
    'llm does not stop a call in flight at the deadline.',
  ]) assert.ok(reference.includes(expected), `the budget reference contains ${expected}`);
  const skill = collapsed(await read('SKILL.md'));
  for (const expected of ['`remainingBudget`', '`deadline`']) assert.ok(skill.includes(expected), `SKILL.md contains ${expected}`);
});
