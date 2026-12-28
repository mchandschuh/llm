// The refusal order that docs/budgets.md states for the caller's limit (WI-0098): the two sentences of the section
// "A caller's limit for one call", checked as text, and the order they describe, checked against `complete` and
// `completeRequest`. Every case is provider-free: scripted providers (llm/testing), in-memory run stores and budgets
// in temporary LLM_CONFIG directories.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LlmFailure } from '../src/errors.js';
import { complete, completeRequest, REQUEST_SCHEMA } from '../src/index.js';
import type { CompletionOptions, RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import { createScriptedProvider } from '../src/testing.js';
import type { LlmRequest } from '../src/types.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

type CallerLimit = NonNullable<CompletionOptions['remainingBudget']>;
type Json = Record<string, any>;

/** The two sentences that docs/budgets.md must state in its caller-limit section. */
const ORDER_SENTENCE = 'A caller limit is checked before the `budgets` value of `config.json`: a `budgets` value that breaks the rules does not change how a call whose caller limit is used up or invalid ends.';
const CONFIG_SENTENCE = 'For `completeRequest`, a `config.json` that cannot be read, or that does not contain an object, is reported before the caller limit is checked: the call rejects with `CONFIGURATION_INVALID` whatever the caller limit is.';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

/** An in-memory run store: the records the calls append. */
class MemoryStore implements RunStore {
  readonly records: RunRecord[] = [];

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

function request(): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model' } as unknown as LlmRequest;
}

async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-budget-refusal-order-')));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** FIX-BUDGET-CONFIG: runs `operation` with `text` as the config.json of a temporary LLM_CONFIG directory. */
function withConfigText<T>(text: string, operation: () => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    await writeFile(join(directory, 'config.json'), text);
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

/** FIX-BUDGET-CONFIG: runs `operation` with `budgets` as the `budgets` member of the config.json of a temporary LLM_CONFIG directory. */
function withBudgets<T>(budgets: unknown, operation: () => Promise<T>): Promise<T> {
  return withConfigText(JSON.stringify({ budgets }), operation);
}

/** FIX-REQUEST-BUNDLE: runs `operation` with a temporary requests directory that holds the bundle `echo`. */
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

// ---------------------------------------------------------------------------------------------
// WI-0098_REQ_001 and WI-0098_REQ_002: the two sentences of the section are in the reference
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0098-10000000_TC-DOC-ORDER
test('WI-0098-10000000_TC-DOC-ORDER the budget reference states both orders in its caller-limit section', async () => {
  const text = await readFile(join(repositoryRoot, 'docs', 'budgets.md'), 'utf8');
  const heading = /^### A caller's limit for one call$/mu.exec(text);
  assert.ok(heading, 'the section "A caller\'s limit for one call" exists');
  const rest = text.slice(heading.index + heading[0].length);
  const next = /^#{1,6} /mu.exec(rest);
  const section = (next ? rest.slice(0, next.index) : rest).replace(/\s+/gu, ' ');
  for (const sentence of [ORDER_SENTENCE, CONFIG_SENTENCE]) {
    assert.ok(section.includes(sentence), `the section states: ${sentence}`);
  }
});

// ---------------------------------------------------------------------------------------------
// WI-0098_REQ_001: the caller limit is checked before a budgets value that breaks the rules
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0098-10000000_TC-BUDGETS-VALUE-ORDER
test('WI-0098-10000000_TC-BUDGETS-VALUE-ORDER a used-up or invalid caller limit decides the call under a budgets member that is not an object', async () => {
  const cases: readonly (readonly [string, CallerLimit, string, string])[] = [
    ['used up', { tokens: 0 }, 'budget_exceeded', 'BUDGET_EXCEEDED'],
    ['invalid', { tokens: Number.NaN }, 'input_invalid', 'REQUEST_INVALID'],
  ];
  await withBundle((requests) => withBudgets(5, async () => {
    for (const [label, limit, status, code] of cases) {
      const provider = createScriptedProvider([{ content: 'hello' }]);
      const response = await complete(request(), { provider, runStore: new MemoryStore(), remainingBudget: limit });
      assert.equal(response.status, status, `complete, ${label}: ${JSON.stringify(response.errors)}`);
      assert.deepEqual(response.errors.map((error) => error.code), [code], `complete, ${label}`);
      assert.equal(provider.requests.length, 0, `complete, ${label}: no provider request`);

      const asked = createScriptedProvider([{ content: 'hello' }]);
      await assert.rejects(
        ask(requests, { provider: asked, runStore: new MemoryStore(), remainingBudget: limit }),
        (error: unknown) => error instanceof LlmFailure && error.code === code,
        `completeRequest, ${label}`,
      );
      assert.equal(asked.requests.length, 0, `completeRequest, ${label}: no provider request`);
    }

    // Without a caller limit the broken budgets member is reported.
    const provider = createScriptedProvider([{ content: 'hello' }]);
    const response = await complete(request(), { provider, runStore: new MemoryStore() });
    assert.equal(response.status, 'configuration_error', JSON.stringify(response.errors));
    assert.deepEqual(response.errors.map((error) => error.code), ['CONFIGURATION_INVALID'], 'complete, no limit');
    const asked = createScriptedProvider([{ content: 'hello' }]);
    await assert.rejects(
      ask(requests, { provider: asked, runStore: new MemoryStore() }),
      (error: unknown) => error instanceof LlmFailure && error.code === 'CONFIGURATION_INVALID',
      'completeRequest, no limit',
    );
    assert.equal(asked.requests.length, 0, 'completeRequest, no limit: no provider request');
  }));
});

// ---------------------------------------------------------------------------------------------
// WI-0098_REQ_002: completeRequest reads config.json before the caller limit, and complete does not
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0098-10000000_TC-CONFIG-READ-ORDER
test('WI-0098-10000000_TC-CONFIG-READ-ORDER completeRequest reports an unreadable or non-object config.json before the caller limit, and complete does not', async () => {
  // A config.json that is not valid JSON, and one that holds a JSON array.
  const files = ['{ "budgets": ', '[]'];
  const limits: readonly (CallerLimit | undefined)[] = [{ tokens: 0 }, { tokens: Number.NaN }, undefined];
  await withBundle(async (requests) => {
    for (const text of files) {
      await withConfigText(text, async () => {
        for (const limit of limits) {
          const label = `${JSON.stringify(text)} ${JSON.stringify(limit)}`;
          const asked = createScriptedProvider([{ content: 'hello' }]);
          await assert.rejects(
            ask(requests, { provider: asked, runStore: new MemoryStore(), remainingBudget: limit }),
            (error: unknown) => error instanceof LlmFailure && error.code === 'CONFIGURATION_INVALID',
            `completeRequest, ${label}`,
          );
          assert.equal(asked.requests.length, 0, `completeRequest, ${label}: no provider request`);
        }
        const provider = createScriptedProvider([{ content: 'hello' }]);
        const response = await complete(request(), { provider, runStore: new MemoryStore(), remainingBudget: { tokens: 0 } });
        assert.equal(response.status, 'budget_exceeded', `complete, ${JSON.stringify(text)}: ${JSON.stringify(response.errors)}`);
        assert.deepEqual(response.errors.map((error) => error.code), ['BUDGET_EXCEEDED'], `complete, ${JSON.stringify(text)}`);
        assert.equal(provider.requests.length, 0, `complete, ${JSON.stringify(text)}: no provider request`);
      });
    }
  });
});
