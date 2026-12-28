// The tags of a call (WI-0080): `complete` and `completeRequest` refuse tags that no run record can hold before the
// provider is called, by the rule of `runAgent`, and record the refused call without them. Every case is provider-free:
// scripted providers (llm/testing), in-memory run stores that validate what they append, and temporary directories.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LlmFailure } from '../src/errors.js';
import { complete, completeRequest, REQUEST_SCHEMA, runAgent } from '../src/index.js';
import type { InlineAgentDefinition, RunRecord, RunStore } from '../src/index.js';
import { createMemoryRunStore, createScriptedProvider } from '../src/testing.js';
import type { ScriptedProvider } from '../src/testing.js';
import type { LlmRequest } from '../src/types.js';

/** Tags that no run record can hold. */
const INVALID_TAGS: readonly (readonly [string, unknown])[] = [
  ['an empty tag name', { '': 'core' }],
  ['a number as a tag value', { team: 1 }],
  ['a string', 'core'],
  ['an array', ['core']],
  ['null', null],
  ['a Map', new Map([['team', 'core']])],
];

/** Each accepted `tags` value, then the absent option, with the tags its records hold. */
const ACCEPTED_TAGS: readonly (readonly [string, Readonly<Record<string, string>> | undefined, Readonly<Record<string, string>>])[] = [
  ['an empty object', {}, {}],
  ['one tag', { team: 'core' }, { team: 'core' }],
  ['an empty tag value', { team: '' }, { team: '' }],
  ['an object with a null prototype', Object.assign(Object.create(null) as Record<string, string>, { team: 'core' }), { team: 'core' }],
  ['no tags', undefined, {}],
];

const SETTINGS = { provider: 'fake', model: 'test/model' };
const PLAIN = { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', ...SETTINGS } as unknown as LlmRequest;
const LOOKUP = { name: 'lookup', description: 'Look a record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const TOOL_CAPABLE = { ...PLAIN, toolOptions: { tools: [LOOKUP], autoInvoke: false, maxRounds: 3, maxCalls: 4 } } as LlmRequest;
const REQUESTS: readonly (readonly [string, LlmRequest])[] = [['ordinary', PLAIN], ['tool-capable', TOOL_CAPABLE]];

const AGENT: InlineAgentDefinition = { systemPrompt: 'You inspect the workspace.', tools: ['read'], allowCommands: [], maxRounds: 2, provider: 'fake', model: 'test/model' };

const answering = (): ScriptedProvider => createScriptedProvider([{ content: 'hello' }]);

/** Every record the store took. The in-memory store rejects a record its schema rejects, so such a record is not among them. */
async function records(store: RunStore): Promise<RunRecord[]> {
  const appended: RunRecord[] = [];
  for await (const entry of store.iterate({})) if ('record' in entry) appended.push(entry.record);
  return appended;
}

/** A temporary directory that is removed after the operation. */
async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-call-tags-')));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A temporary requests directory with the bundle `echo`, and `completeRequest` on it. */
function withBundle(operation: (ask: (options: Readonly<Record<string, unknown>>) => ReturnType<typeof completeRequest>) => Promise<void>): Promise<void> {
  return withDirectory(async (requestsDirectory) => {
    await mkdir(join(requestsDirectory, 'echo'));
    await writeFile(join(requestsDirectory, 'echo', 'echo.prompt.md'), 'Say hello.');
    await operation((options) => completeRequest({ requestName: 'echo', requestsDirectory, settings: SETTINGS, ...options } as never));
  });
}

async function rejection(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail('the call must reject');
}

function assertRefusal(error: unknown, label: string): LlmFailure {
  assert.ok(error instanceof LlmFailure, `${label}: ${String(error)}`);
  assert.equal(error.code, 'REQUEST_INVALID', label);
  return error;
}

/** The store holds exactly the record of one refused call, without the caller's tags and without an operation ID. */
async function assertRefusalRecord(store: RunStore, label: string): Promise<void> {
  const appended = await records(store);
  assert.equal(appended.length, 1, label);
  const [record] = appended;
  assert.equal(record!.status, 'input_invalid', label);
  assert.deepEqual(record!.errorCodes, ['REQUEST_INVALID'], label);
  assert.deepEqual(record!.tags, {}, label);
  assert.equal('operationId' in record!, false, label);
}

// SDLC-TEST-CASE: WI-0080-10000000_TC-COMPLETE-REFUSAL
test('WI-0080-10000000_TC-COMPLETE-REFUSAL complete refuses invalid tags before the provider and records the refusal without them', async () => {
  for (const [kind, request] of REQUESTS) {
    for (const [name, tags] of INVALID_TAGS) {
      const label = `${kind} request, ${name}`;
      const provider = answering();
      const runStore = createMemoryRunStore();
      const response = await complete(request, { provider, runStore, tags } as never);
      assert.equal(response.status, 'input_invalid', label);
      assert.deepEqual(response.errors.map((error) => error.code), ['REQUEST_INVALID'], label);
      assert.match(response.errors[0]!.message, /\btags\b/u, label);
      assert.equal(provider.requests.length, 0, label);
      await assertRefusalRecord(runStore, label);
    }

    const label = `${kind} request, an empty operationId and invalid tags`;
    const provider = answering();
    const runStore = createMemoryRunStore();
    const response = await complete(request, { provider, runStore, operationId: '', tags: { '': 'core' } });
    assert.equal(response.status, 'input_invalid', label);
    assert.deepEqual(response.errors.map((error) => error.code), ['REQUEST_INVALID'], label);
    assert.equal(provider.requests.length, 0, label);
    await assertRefusalRecord(runStore, label);

    // Only tags no record can hold are left out: a call refused for its operationId alone keeps its tags.
    const tagged = createMemoryRunStore();
    await complete(request, { provider, runStore: tagged, operationId: '', tags: { team: 'core' } });
    assert.deepEqual((await records(tagged)).map((record) => record.tags), [{ team: 'core' }], `${kind} request, valid tags`);
  }
});

// SDLC-TEST-CASE: WI-0080-10000000_TC-REQUEST-REFUSAL
test('WI-0080-10000000_TC-REQUEST-REFUSAL completeRequest rejects invalid tags before the provider and records the rejection without them', async () => {
  await withBundle(async (ask) => {
    for (const [name, tags] of INVALID_TAGS) {
      const provider = answering();
      const runStore = createMemoryRunStore();
      const error = assertRefusal(await rejection(() => ask({ provider, runStore, tags })), name);
      assert.match(error.message, /\btags\b/u, name);
      assert.equal(provider.requests.length, 0, name);
      await assertRefusalRecord(runStore, name);
    }

    const label = 'an empty operationId and invalid tags';
    const provider = answering();
    const runStore = createMemoryRunStore();
    assertRefusal(await rejection(() => ask({ provider, runStore, operationId: '', tags: { '': 'core' } })), label);
    assert.equal(provider.requests.length, 0, label);
    await assertRefusalRecord(runStore, label);

    const tagged = createMemoryRunStore();
    await rejection(() => ask({ provider, runStore: tagged, operationId: '', tags: { team: 'core' } }));
    assert.deepEqual((await records(tagged)).map((record) => record.tags), [{ team: 'core' }], 'valid tags');
  });
});

// SDLC-TEST-CASE: WI-0080-10000000_TC-SAME-RULE
test('WI-0080-10000000_TC-SAME-RULE complete, completeRequest and runAgent agree on which tags are valid, and valid tags are recorded as given', async () => {
  await withDirectory((workspace) => withBundle(async (ask) => {
    const run = (options: Readonly<Record<string, unknown>>) => runAgent({ agent: AGENT, prompt: 'Start.', workspace, ...options } as never);

    for (const [name, tags] of INVALID_TAGS) {
      const providers = { complete: answering(), completeRequest: answering(), runAgent: answering() };
      const response = await complete(PLAIN, { provider: providers.complete, runStore: createMemoryRunStore(), tags } as never);
      assert.deepEqual(response.errors.map((error) => error.code), ['REQUEST_INVALID'], `complete, ${name}`);
      assertRefusal(await rejection(() => ask({ provider: providers.completeRequest, runStore: createMemoryRunStore(), tags })), `completeRequest, ${name}`);
      const runStore = createMemoryRunStore();
      assertRefusal(await rejection(() => run({ provider: providers.runAgent, runStore, tags })), `runAgent, ${name}`);
      assert.deepEqual(await records(runStore), [], `runAgent, ${name}`);
      for (const [call, provider] of Object.entries(providers)) assert.equal(provider.requests.length, 0, `${call}, ${name}`);
    }

    for (const [name, tags, expected] of ACCEPTED_TAGS) {
      const option = tags === undefined ? {} : { tags };
      const assertAccepted = async (call: string, provider: ScriptedProvider, runStore: RunStore, errors: readonly unknown[]): Promise<void> => {
        const label = `${call}, ${name}`;
        assert.deepEqual(errors, [], label);
        assert.equal(provider.requests.length, 1, label);
        const appended = await records(runStore);
        assert.ok(appended.length >= 1, `${label}: a record`);
        for (const record of appended) assert.deepEqual(record.tags, expected, label);
      };

      for (const [kind, request] of REQUESTS) {
        const provider = answering();
        const runStore = createMemoryRunStore();
        const response = await complete(request, { provider, runStore, ...option });
        assert.equal(response.status, 'success', `complete ${kind}, ${name}`);
        await assertAccepted(`complete ${kind}`, provider, runStore, response.errors);
      }

      const asked = answering();
      const askedStore = createMemoryRunStore();
      const result = await ask({ provider: asked, runStore: askedStore, ...option });
      await assertAccepted('completeRequest', asked, askedStore, result.errors);

      const agentProvider = answering();
      const agentStore = createMemoryRunStore();
      const agentRun = await run({ provider: agentProvider, runStore: agentStore, ...option });
      assert.equal(agentRun.run.stopReason, 'final_answer', `runAgent, ${name}`);
      await assertAccepted('runAgent', agentProvider, agentStore, agentRun.run.errors);
    }
  }));
});
